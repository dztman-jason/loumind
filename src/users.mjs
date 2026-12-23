import { createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { UserError } from './library.mjs';

const derive = promisify(scrypt);
const DAYS = 30;
const WINDOW = 600000;
const pack = (salt, key) => `${salt.toString('hex')}:${key.toString('hex')}`;
const hash = async (pw) => { const salt = randomBytes(16); return pack(salt, await derive(pw, salt, 32)); };
const hashSync = (pw) => { const salt = randomBytes(16); return pack(salt, scryptSync(pw, salt, 32)); };
const parts = (stored) => stored.split(':').map((x) => Buffer.from(x, 'hex'));
const DUMMY = hashSync(randomBytes(16).toString('hex')); // 用户不存在时也花同样的时间，避免被试出用户名
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const checkPassword = (pw) => { pw = String(pw ?? ''); if (pw.length < 8 || pw.length > 200) throw new UserError('密码至少 8 位'); return pw; };

/**
 * 账号。只有管理员能增加、删除用户和重设别人的密码，其他权限所有人相同。
 * 一个账号都没有时不需要登录，所有操作记在空用户名下；建立管理员后归管理员。
 */
export class Users {
  constructor(lib, envPassword) {
    this.lib = lib;
    this.db = lib.db;
    this.db.exec('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, pass TEXT NOT NULL, admin INTEGER NOT NULL DEFAULT 0, created TEXT)');
    this.secret = lib.setting('secret', () => randomBytes(32).toString('hex'));
    this.fails = [];
    if (envPassword) this.#applyEnv(envPassword);
    if (this.owner()) lib.setOwner(this.owner().id);
  }
  /** APP_PASSWORD 是管理员的初始密码；以后改了它再重启，就会重设管理员密码（忘记密码时用）。 */
  #applyEnv(pw) {
    const old = this.lib.setting('envPassword');
    if (old && this.owner()) { const [salt, key] = parts(old); if (timingSafeEqual(scryptSync(pw, salt, 32), key)) return; }
    const h = hashSync(pw), owner = this.owner();
    if (owner) this.#setHash(owner.id, h); else this.#insert('admin', h, true);
    this.lib.saveSetting('envPassword', hashSync(pw));
  }
  #insert(name, h, admin) {
    const id = randomBytes(6).toString('hex');
    this.db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run(id, name, h, admin ? 1 : 0, new Date().toISOString());
    return this.get(id);
  }
  #setHash(id, h) { this.db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(h, id); }
  owner() { return this.db.prepare('SELECT * FROM users WHERE admin = 1 LIMIT 1').get(); }
  get(id) { return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id); }
  find(name) { return this.db.prepare('SELECT * FROM users WHERE name = ?').get(name); }
  list() { return this.db.prepare('SELECT id, name, admin, created FROM users ORDER BY admin DESC, created').all().map((u) => ({ ...u, admin: !!u.admin })); }
  view(u) { return u.id ? { id: u.id, name: u.name, admin: !!u.admin } : null; }

  async #verify(u, pw) {
    const [salt, key] = parts(u?.pass ?? DUMMY);
    return timingSafeEqual(await derive(String(pw ?? '').slice(0, 1000), salt, 32), key) && !!u;
  }
  /** 验证密码，并限制试错次数。先记一次失败，成功后再去掉，这样同时发来的请求也算数。 */
  async #attempt(name, u, pw, msg) {
    const key = name.toLowerCase();
    this.fails = this.fails.filter((f) => f.at > Date.now() - WINDOW);
    if (this.fails.length >= 200 || this.fails.filter((f) => f.key === key).length >= 10) throw new UserError('密码错误次数过多，请 10 分钟后再试', 429);
    const mark = { key, at: Date.now() };
    this.fails.push(mark);
    if (!await this.#verify(u, pw)) throw new UserError(msg, 401);
    this.fails = this.fails.filter((f) => f.key !== key);
  }

  // ---------- 登录状态：cookie 的签名包含密码哈希，改密码或删除用户后立即失效 ----------
  #sign(u, exp) { return createHmac('sha256', this.secret).update(`${u.id}.${exp}.${u.pass}`).digest('hex'); }
  cookie(u) { const exp = Date.now() + DAYS * 86400000; return `btk=${u.id}.${exp}.${this.#sign(u, exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DAYS * 86400}`; }
  /** 当前请求是谁；没有登录返回 null。 */
  who(req) {
    if (!this.owner()) return { id: '', name: '', admin: 1 };
    const [id, exp, sig] = (req.headers.cookie?.match(/(?:^|;\s*)btk=([^;]+)/)?.[1] ?? '').split('.');
    const u = id && this.get(id);
    return u && sig && Number(exp) > Date.now() && same(sig, this.#sign(u, exp)) ? u : null;
  }
  async login(name, pw) {
    name = String(name ?? '').trim().slice(0, 100);
    const u = this.find(name);
    await this.#attempt(name, u, pw, '用户名或密码不正确');
    return u;
  }

  #name(name) {
    name = String(name ?? '').trim();
    if (!name || name.length > 30 || /[\p{C}]/u.test(name)) throw new UserError('用户名需要 1～30 个字');
    if (this.find(name)) throw new UserError('已经有这个用户名');
    return name;
  }
  async setup(name, pw) {
    if (this.owner()) throw new UserError('已经有管理员了', 409);
    name = this.#name(name);
    const h = await hash(checkPassword(pw));
    if (this.owner()) throw new UserError('已经有管理员了', 409);
    const u = this.#insert(name, h, true);
    this.lib.setOwner(u.id);
    return u;
  }
  async add(name, pw) {
    if (!this.owner()) throw new UserError('请先设置管理员', 409);
    this.#name(name);
    const h = await hash(checkPassword(pw));
    return this.#insert(this.#name(name), h, false); // 计算期间可能有同名用户加入，再查一次
  }
  #other(id) {
    const u = this.get(id);
    if (!u) throw new UserError('没有这个用户', 404);
    if (u.admin) throw new UserError('不能对管理员这样做');
    return u;
  }
  async reset(id, pw) {
    this.#other(id);
    const h = await hash(checkPassword(pw));
    this.#setHash(this.#other(id).id, h);
  }
  remove(id) {
    this.#other(id);
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
    for (const t of ['reading', 'asks']) this.db.prepare(`DELETE FROM ${t} WHERE user = ?`).run(id);
    for (const b of this.lib.books()) this.lib.bookDb(b.id).forget(id);
  }
  async changePassword(u, old, pw) {
    if (!u.id) throw new UserError('请先设置管理员', 409);
    checkPassword(pw);
    try { await this.#attempt(u.name, u, old, '原来的密码不正确'); } catch (e) { if (e.status === 401) e.status = 400; throw e; } // 401 会让网页回到登录页
    this.#setHash(u.id, await hash(pw));
    return this.get(u.id);
  }
}
