import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BookDb, UserError } from './library.mjs';

/**
 * 备份文件（.btk）：一个普通的 tar 包，先是 manifest.json，再是每本书的 book.db、原书和封面。
 * 用 tar 是因为可以边读边传、没有 4 GB 限制，必要时用系统自带的工具也能打开取出原书。
 */
const FORMAT = 'book-to-knowledge', VERSION = 1, KEEP = 86400000;
const PERSONAL = ['progress', 'marks', 'asks'];
const TABLES = ['meta', 'chunks', 'tasks', 'lessons', 'pages', 'translations', ...PERSONAL];
const ID = /^[\da-f]{12}$/, SOURCE = /^source\.[a-z\d]{1,10}$/;
const damaged = () => new UserError('备份文件已损坏或不完整，请重新导出');
const J = JSON.stringify;

function header(name, size) {
  const b = Buffer.alloc(512);
  b.write(name, 0); b.write('0000644\0', 100); b.write('0000000\0', 108); b.write('0000000\0', 116);
  b.write(`${size.toString(8).padStart(11, '0')}\0`, 124); b.write('00000000000\0', 136);
  b.write('        ', 148); b.write('0', 156); b.write('ustar\x0000', 257);
  b.write(`${b.reduce((a, x) => a + x, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return b;
}
const padding = (size) => Buffer.alloc((512 - size % 512) % 512);

/** 文件名 → { start, size }。 */
async function entries(file) {
  const f = await open(file), total = (await f.stat()).size, out = new Map(), b = Buffer.alloc(512);
  try {
    for (let at = 0; at + 512 <= total;) {
      await f.read(b, 0, 512, at);
      if (b.every((x) => !x)) return out; // 结尾的空块，说明文件是完整的
      const text = (a, n) => b.toString('utf8', a, a + n).replace(/\0.*$/s, ''), size = parseInt(text(124, 12), 8);
      if (text(257, 5) !== 'ustar' || !(size >= 0) || at + 512 + size > total) break;
      out.set(text(0, 100), { start: at + 512, size });
      at += 512 + Math.ceil(size / 512) * 512;
    }
  } finally { await f.close(); }
  throw damaged();
}
const part = (file, { start, size }) => (size ? createReadStream(file, { start, end: start + size - 1 }) : Readable.from([]));
async function sha256(stream) { const h = createHash('sha256'); for await (const d of stream) h.update(d); return h.digest('hex'); }

/** 把一本书的内容抄进新的数据库。只认识已知的表和列，个人记录只抄 from 这个用户的，记到 to 名下；from 为 null 时不抄。 */
function copyBook(src, dst, from, to) {
  const tables = new Set(src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
  dst.exec('BEGIN');
  for (const t of TABLES) {
    const personal = PERSONAL.includes(t);
    if (!tables.has(t) || (personal && from === null)) continue;
    const has = new Set(src.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
    const cols = dst.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name).filter((c) => has.has(c) && !(t === 'lessons' && c === 'done_at'));
    const put = dst.prepare(`INSERT OR REPLACE INTO ${t} (${cols.join()}) VALUES (${cols.map(() => '?').join()})`);
    const where = personal ? ' WHERE user = ?' : t === 'translations' ? " WHERE status = 'done'" : '';
    for (const r of src.prepare(`SELECT ${cols.join()} FROM ${t}${where}`).iterate(...(personal ? [from] : []))) put.run(...cols.map((c) => (c === 'user' ? to : r[c])));
  }
  dst.exec("UPDATE lessons SET status = 'pending' WHERE status = 'writing'");
  dst.exec('COMMIT');
}

/** 这本书能不能导出：至少已经有文字或页面。 */
const ready = (lib, b) => b.source.type === 'topic' || !!b.chunks || !!lib.bookDb(b.id).get('pageCount');

/**
 * 准备导出。ids 里有课时，课里的书也一起带上。user 为 null 时不带个人记录。
 * 返回 { size, write(res), clean() }；数据库先抄一份，导出期间这本书可以照常使用。
 */
export async function exportBooks(lib, ids, user, app) {
  const want = new Map();
  for (const b of ids.map((id) => lib.book(id))) for (const x of b.source.type === 'topic' ? [...lib.members(b.id), b] : [b]) if (ready(lib, x)) want.set(x.id, x);
  if (!want.size) throw new UserError('这些书还没有导入完成，不能导出', 409);
  const list = [...want.values()].sort((a, b) => (a.source.type === 'topic') - (b.source.type === 'topic')); // 书在前，课在后
  const dir = path.join(lib.tmp, `export-${randomBytes(6).toString('hex')}`), clean = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(dir);
  try {
    const files = [], items = [];
    for (const b of list) {
      const live = lib.bookDb(b.id), topic = b.source.type === 'topic', snap = path.join(dir, `${b.id}.db`), db = new BookDb(snap);
      try {
        copyBook(live.db, db.db, user, '');
        const course = db.get('course');
        if (course?.writer) db.set('course', { ...course, writer: [null, course.writer[1]] }); // 模型服务的地址不带走
      } finally { db.close(); }
      const read = user !== null && lib.db.prepare('SELECT status, opened FROM reading WHERE user = ? AND book = ?').get(user, b.id);
      const item = { id: b.id, title: b.title, source: topic ? { ...b.source, books: b.source.books.filter((x) => want.has(x)) } : b.source, sha256: b.sha256, tokens: b.tokens, chunks: b.chunks, files: [], ...(read ? { reading: { ...read } } : {}) };
      if (topic) item.fresh = live.get('built') === lib.topicSig(b.id); else if (b.chunks) item.rev = live.rev();
      const home = lib.bookDir(b.id);
      for (const [name, file] of [['book.db', snap], ...readdirSync(home).filter((f) => SOURCE.test(f) || f === 'cover.jpg').map((f) => [f, path.join(home, f)])]) {
        item.files.push({ name, size: statSync(file).size, sha256: await sha256(createReadStream(file)) });
        files.push({ name: `books/${b.id}/${name}`, file, size: item.files.at(-1).size });
      }
      items.push(item);
    }
    const manifest = Buffer.from(J({ format: FORMAT, version: VERSION, app, created: new Date().toISOString(), items }, null, 1));
    const padded = (n) => 512 + Math.ceil(n / 512) * 512;
    async function* body() {
      yield Buffer.concat([header('manifest.json', manifest.length), manifest, padding(manifest.length)]);
      for (const f of files) {
        yield header(f.name, f.size);
        if (f.size) yield* createReadStream(f.file, { end: f.size - 1 });
        yield padding(f.size);
      }
      yield Buffer.alloc(1024);
    }
    return { size: padded(manifest.length) + files.reduce((a, f) => a + padded(f.size), 1024), write: (res) => pipeline(Readable.from(body(), { objectMode: false }), res), clean };
  } catch (e) { clean(); throw e; }
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
/** 备份文件可能是别人给的，只取认识的内容。 */
function checkSource(s) {
  if (s?.type === 'topic') return { type: 'topic', intro: str(s.intro, 1000) ?? '', goal: str(s.goal, 300) ?? '', books: (Array.isArray(s.books) ? s.books : []).filter((x) => ID.test(x)) };
  if (s?.type === 'web') {
    return { type: 'web', url: str(s.url, 4000) ?? '', mode: ['toc', 'single'].includes(s.mode) ? s.mode : 'auto', ...(str(s.match, 200) ? { match: s.match.slice(0, 200) } : {}), ...(str(s.title, 100) ? { title: s.title.slice(0, 100) } : {}),
      ...(Array.isArray(s.skip) ? { skip: s.skip.map(String) } : {}), ...(Array.isArray(s.failed) ? { failed: s.failed.map((f) => ({ title: String(f?.title ?? ''), url: String(f?.url ?? ''), error: String(f?.error ?? '') })) } : {}) };
  }
  if (['pdf', 'file'].includes(s?.type)) return { type: s.type, name: str(s.name, 200) ?? '' };
  throw damaged();
}
function checkItem(x) {
  if (!ID.test(x?.id) || !str(x.title, 200) || !Array.isArray(x.files) || !x.files.some((f) => f.name === 'book.db')) throw damaged();
  for (const f of x.files) if (!(f.name === 'book.db' || f.name === 'cover.jpg' || SOURCE.test(f.name)) || !/^[\da-f]{64}$/.test(f.sha256)) throw damaged();
  return { id: x.id, title: x.title.slice(0, 200), source: checkSource(x.source), sha256: /^[\da-f]{64}$/.test(x.sha256) ? x.sha256 : null, tokens: count(x.tokens), chunks: count(x.chunks), files: x.files, fresh: !!x.fresh, rev: str(x.rev, 64) ?? null,
    reading: x.reading && { status: ['unread', 'reading', 'read'].includes(x.reading.status) ? x.reading.status : null, opened: str(x.reading.opened, 40) ?? null } };
}
/** 数据库里的内容要能正常读出，否则会影响整个书架。 */
function checkDb(db) {
  const bad = [['meta', ['value']], ['chunks', ['chapters', 'origin']], ['lessons', ['objectives', 'sources', 'skipped', 'audit']], ['pages', ['lines']], ['asks', ['sources']], ['tasks', ['rec']]]
    .some(([t, cols]) => db.sql(`SELECT 1 FROM ${t} WHERE ${cols.map((c) => `(${c} IS NOT NULL AND NOT json_valid(${c}))`).join(' OR ')} LIMIT 1`).get());
  const c = bad || db.get('course'), n = bad || db.get('pageCount');
  if (bad || (c && (typeof c.overview !== 'string' || !Array.isArray(c.themes) || !(c.daysPerWeek > 0))) || (n !== null && !count(n)) || (!c && db.counts().total)) throw damaged();
}

/** 导入分两步：先上传并查看里面有什么，用户对已有的书选择保留或替换后，再真正导入。 */
export class Imports {
  constructor(lib) { this.lib = lib; this.list = new Map(); }

  drop(token) { const p = this.list.get(token); this.list.delete(token); if (p) rmSync(p.dir, { recursive: true, force: true, maxRetries: 5 }); }
  #get(token, user) { const p = this.list.get(token); if (!p || p.user !== user) throw new UserError('上传的备份已过期，请重新选择文件', 404); return p; }
  /** 这台设备上的同一本书：原书内容相同，或编号相同。 */
  #same(x) {
    const id = (x.source.type !== 'topic' && x.sha256 && this.lib.sameBook(x.sha256)?.id) || x.id, b = this.lib.db.prepare('SELECT id, source FROM books WHERE id = ?').get(id);
    return b && (JSON.parse(b.source).type === 'topic') === (x.source.type === 'topic') ? this.lib.book(id) : null;
  }

  async open(tmpFile, user) {
    for (const [t, p] of this.list) if (Date.now() - p.at > KEEP) this.drop(t);
    const found = await entries(tmpFile), m = found.get('manifest.json');
    if (!m || m.size > 50 * 1048576) throw damaged();
    let manifest;
    try { manifest = JSON.parse(Buffer.concat(await part(tmpFile, m).toArray())); } catch { throw damaged(); }
    if (manifest?.format !== FORMAT) throw damaged();
    if (manifest.version > VERSION) throw new UserError('这个备份是用更新的版本导出的，请先更新这台设备上的软件');
    const items = (Array.isArray(manifest.items) ? manifest.items : []).map(checkItem);
    if (!items.length || new Set(items.map((x) => x.id)).size !== items.length) throw damaged();

    const token = randomBytes(16).toString('hex'), dir = path.join(this.lib.tmp, `import-${token}`);
    mkdirSync(dir);
    try {
      for (const x of items) {
        x.dir = path.join(dir, x.id);
        mkdirSync(x.dir);
        for (const f of x.files) {
          const e = found.get(`books/${x.id}/${f.name}`), to = path.join(x.dir, f.name === 'book.db' ? 'raw.db' : f.name), h = createHash('sha256');
          if (!e || e.size !== f.size) throw damaged();
          await pipeline(part(tmpFile, e), async function* (s) { for await (const d of s) { h.update(d); yield d; } }, createWriteStream(to));
          if (h.digest('hex') !== f.sha256) throw damaged();
        }
        this.#rebuild(x, user);
      }
    } catch (e) { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); throw e; }
    this.list.set(token, { user, dir, items, at: Date.now() });
    return {
      token, created: str(manifest.created, 40) ?? null,
      items: items.map((x) => { const b = this.#same(x); return { id: x.id, title: x.title, topic: x.source.type === 'topic', lessons: x.lessons, existing: b && { title: b.title, lessons: this.lib.bookDb(b.id).counts().total } }; }),
    };
  }
  /** 不直接使用备份里的数据库文件，把内容抄进新建的数据库并检查。 */
  #rebuild(x, user) {
    const raw = path.join(x.dir, 'raw.db');
    let src, db;
    try {
      src = new DatabaseSync(raw, { readOnly: true });
      src.exec('PRAGMA trusted_schema = OFF');
      db = new BookDb(path.join(x.dir, 'book.db'));
      copyBook(src, db.db, '', user);
      checkDb(db);
      const cover = db.get('cover');
      if (cover?.v && !(/^[\da-f]{12}$/.test(cover.v) && existsSync(path.join(x.dir, 'cover.jpg')))) db.set('cover', { kind: 'auto', v: null });
      x.lessons = db.counts().total;
      x.chunks = db.chunks().length || null; // 以实际内容为准
    } catch (e) { if (!(e instanceof UserError)) console.error(`备份内容读取失败：${e.message}`); throw damaged(); } finally { src?.close(); db?.close(); }
    rmSync(raw, { force: true });
  }

  /** replace：要用备份替换的书（备份里的编号），其余已有的保留不动。halt(id)：停下这本书正在做的事。 */
  async run(token, user, replace, halt) {
    const p = this.#get(token, user), { lib } = this;
    if (!Array.isArray(replace)) throw new UserError('请求格式错误');
    this.list.delete(token); // 同一份备份不会被同时导入两次
    try {
      for (const x of p.items) { const b = replace.includes(x.id) && this.#same(x); if (b) await halt(b.id); }
      const ids = new Map(), r = { added: 0, replaced: 0, kept: 0 };
      // 从这里开始没有等待，不会有别的操作插进来。书架按加入时间倒序，所以倒着加，保持原来的先后
      const books = p.items.filter((x) => x.source.type !== 'topic').reverse(), topics = p.items.filter((x) => x.source.type === 'topic').reverse();
      for (const x of [...books, ...topics]) {
        const old = this.#same(x);
        if (old && !replace.includes(x.id)) { ids.set(x.id, old.id); r.kept++; continue; }
        const id = old?.id ?? (lib.db.prepare('SELECT 1 FROM books WHERE id = ?').get(x.id) ? randomBytes(6).toString('hex') : x.id);
        ids.set(x.id, id);
        if (x.source.type === 'topic') x.source.books = [...new Set(x.source.books.map((b) => ids.get(b)).filter(Boolean))];
        this.#place(x, id, old, user);
        if (x.source.type === 'topic') this.#relink(x, id, ids, p.items);
        r[old ? 'replaced' : 'added']++;
      }
      return { ...r, id: p.items.length === 1 || topics.length === 1 ? ids.get((topics[0] ?? p.items[0]).id) : null, course: topics.length > 0 };
    } finally { rmSync(p.dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
  #place(x, id, old, user) {
    const { lib } = this, home = path.join(lib.dir, 'books', id), aside = path.join(x.dir, '..', `old-${id}`);
    if (old) {
      // 换掉书和课程，但所有人在这台设备上的学习记录、笔记和提问都留下
      const cur = lib.bookDb(id), db = new BookDb(path.join(x.dir, 'book.db'));
      try { keepPersonal(cur, db); } finally { db.close(); }
      cur.close();
      lib.open.delete(id);
      renameSync(home, aside);
    } else rmSync(home, { recursive: true, force: true }); // 编号没有在用，有的话是以前残留的
    try {
      renameSync(x.dir, home);
      if (old) lib.db.prepare('UPDATE books SET title = ?, source = ?, sha256 = ?, tokens = ?, chunks = ? WHERE id = ?').run(x.title, J(x.source), x.sha256, x.tokens, x.chunks, id);
      else lib.db.prepare('INSERT INTO books (id, title, source, sha256, tokens, chunks, created) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, x.title, J(x.source), x.sha256, x.tokens, x.chunks, new Date().toISOString());
    } catch (e) {
      if (old) { if (existsSync(home)) rmSync(home, { recursive: true, force: true, maxRetries: 5 }); renameSync(aside, home); }
      throw e;
    }
    if (x.reading) lib.db.prepare('INSERT OR IGNORE INTO reading (user, book, status, opened) VALUES (?, ?, ?, ?)').run(user, id, x.reading.status, x.reading.opened);
  }
  /** 书在这台设备上的编号可能不同，把课里记的编号换过来。 */
  #relink(x, id, ids, items) {
    const { lib } = this, db = lib.bookDb(id), cover = db.get('cover');
    if (cover?.book) db.set('cover', { ...cover, book: ids.get(cover.book) ?? cover.book });
    for (const c of db.sql('SELECT id, origin FROM chunks WHERE origin IS NOT NULL').all()) {
      const o = JSON.parse(c.origin);
      if (ids.has(o?.book) && ids.get(o.book) !== o.book) db.sql('UPDATE chunks SET origin = ? WHERE id = ?').run(J({ ...o, book: ids.get(o.book) }), c.id);
    }
    const same = items.every((b) => b.source.type === 'topic' || !b.rev || !x.source.books.includes(ids.get(b.id)) || lib.bookDb(ids.get(b.id)).rev() === b.rev);
    if (db.get('built')) db.set('built', x.fresh && same ? lib.topicSig(id) : 'old'); // 内容不一样时提示重新安排课程
  }
}

/** 把原来数据库里的个人记录并进新的。同一条两边都有时，留较新的；别人的总是保留。 */
function keepPersonal(cur, db) {
  const at = { marks: 'updated', asks: 'created', progress: 'at' };
  db.db.exec('BEGIN');
  for (const t of PERSONAL) {
    const key = t === 'progress' ? ['user', 'sig'] : ['id'], find = db.sql(`SELECT * FROM ${t} WHERE ${key.map((k) => `${k} = ?`).join(' AND ')}`);
    for (const r of cur.sql(`SELECT * FROM ${t}`).all()) {
      const x = find.get(...key.map((k) => r[k]));
      if (x && x.user === r.user && (x[at[t]] ?? '') > (r[at[t]] ?? '')) continue;
      const cols = Object.keys(r);
      db.sql(`INSERT OR REPLACE INTO ${t} (${cols.join()}) VALUES (${cols.map(() => '?').join()})`).run(...Object.values(r));
    }
  }
  db.db.exec('COMMIT');
}
