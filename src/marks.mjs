import { randomBytes } from 'node:crypto';
import { figuresAsText } from '../public/figure.js';
import { LANGS } from '../public/langs.js';
import { UserError } from './library.mjs';
import { chat } from './llm.mjs';
import { estimateTokens } from './parse.mjs';
import * as P from './prompts.mjs';

const KINDS = ['bookmark', 'note', 'explain'];
const MAX_QUOTE = 3000, MAX_TEXT = 20000;

/** 取 text 里 quote 前后各 size 个字。同样的话出现多次时用离 near 最近的一处；找不到就从头取。 */
export function around(text, quote, size, near = 0) {
  let at = -1;
  for (let i = text.indexOf(quote); quote && i >= 0; i = text.indexOf(quote, i + 1)) if (at < 0 || Math.abs(i - near) < Math.abs(at - near)) at = i;
  return at < 0 ? text.slice(0, size * 2) : text.slice(Math.max(0, at - size), at + quote.length + size);
}

/**
 * 书签、笔记和精讲，存在各书自己的数据库里，只有本人能看到。
 * 位置：原文记第几页（段），课程记课的内容（sig），重新排课后序号变了也能跟上；句子用原句加大致位置来找。
 */
export class Marks {
  constructor(lib, { usage, retryDelayMs } = {}) {
    this.lib = lib;
    this.usage = usage;
    this.retryDelayMs = retryDelayMs;
    this.running = new Map(); // 笔记 id → { bookId, user, abort, promise }
  }

  #where(db, m) {
    if (m.place === 'source') return { n: Number(m.ref), where: m.title };
    const l = db.sql('SELECT n, title FROM lessons WHERE sig = ?').get(m.ref);
    return l ? { n: l.n, where: `第 ${l.n} 课 ${l.title}` } : { n: null, where: `${m.title}（课程已重新安排）` };
  }
  #view(db, { user, ref, title, ...m }, full = m) { return { ...m, ...this.#where(db, { ...full, ref, title }) }; }
  /** 一页原文或一节课里的。 */
  at(bookId, user, place, n) {
    const db = this.lib.bookDb(bookId);
    const ref = place === 'source' ? String(n) : db.sql('SELECT sig FROM lessons WHERE n = ?').get(n)?.sig;
    return db.sql('SELECT * FROM marks WHERE user = ? AND place = ? AND ref = ? ORDER BY start, created').all(user, place, ref ?? '').map((m) => this.#view(db, m));
  }
  /** 一本书的全部；课会连同里面各本书的一起列出。 */
  all(bookId, user) {
    const b = this.lib.book(bookId);
    return [b, ...this.lib.members(bookId)].flatMap((x) => {
      const db = this.lib.bookDb(x.id);
      return db.sql('SELECT * FROM marks WHERE user = ?').all(user).map((m) => ({ ...this.#view(db, m), book: x.id, bookTitle: x.title }))
        .sort((a, c) => a.place.localeCompare(c.place) || (a.n ?? 1e9) - (c.n ?? 1e9) || a.start - c.start);
    });
  }
  #own(bookId, user, id) {
    const m = this.lib.bookDb(bookId).sql('SELECT * FROM marks WHERE id = ? AND user = ?').get(id, user);
    if (!m) throw new UserError('没有这条记录', 404);
    return m;
  }

  add(bookId, user, b) {
    const db = this.lib.bookDb(bookId), n = Number(b.n);
    if (!KINDS.includes(b.kind)) throw new UserError('请求格式错误');
    const quote = String(b.quote ?? ''), text = String(b.text ?? '').trim(), ask = String(b.ask ?? '').trim().slice(0, 500);
    if (quote.length > MAX_QUOTE) throw new UserError(`选择的文字太长，最多 ${MAX_QUOTE} 字`);
    if (text.length > MAX_TEXT) throw new UserError(`笔记太长，最多 ${MAX_TEXT} 字`);
    if (b.kind === 'note' && !text) throw new UserError('请写下笔记内容');
    if (b.kind === 'explain' && !quote.trim()) throw new UserError('请先选择要精讲的文字');
    let ref, title;
    if (b.place === 'source') {
      const p = this.lib.read(bookId, n);
      ref = String(p.n);
      title = p.label;
    } else {
      const l = db.sql('SELECT sig, title FROM lessons WHERE n = ?').get(n);
      if (!l) throw new UserError('没有这节课', 404);
      ref = l.sig;
      title = `第 ${n} 课 ${l.title}`;
    }
    const start = Number.isInteger(b.start) && b.start >= 0 ? b.start : 0;
    if (b.kind === 'bookmark') { // 同一处不重复加
      const same = db.sql("SELECT id FROM marks WHERE user = ? AND kind = 'bookmark' AND place = ? AND ref = ? AND quote = ? AND start = ?").get(user, b.place, ref, quote, start);
      if (same) return { id: same.id };
    }
    if (b.kind === 'explain') this.#ready(user, b.modelId);
    const id = randomBytes(6).toString('hex'), now = new Date().toISOString();
    db.sql('INSERT INTO marks (id, user, kind, place, ref, title, start, quote, text, ask, model, status, created, updated, lang) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, user, b.kind, b.place === 'source' ? 'source' : 'lesson', ref, title, start, quote, b.kind === 'note' ? text : '', ask, b.kind === 'explain' ? String(b.modelId) : null, b.kind === 'explain' ? 'running' : null, now, now, Object.hasOwn(LANGS, b.lang) ? b.lang : null);
    if (b.kind === 'explain') this.#explain(bookId, user, id);
    return { id };
  }
  edit(bookId, user, id, text) {
    const m = this.#own(bookId, user, id);
    text = String(text ?? '').trim();
    if (m.kind !== 'note') throw new UserError('只有笔记可以修改');
    if (!text) throw new UserError('请写下笔记内容');
    if (text.length > MAX_TEXT) throw new UserError(`笔记太长，最多 ${MAX_TEXT} 字`);
    this.lib.bookDb(bookId).sql('UPDATE marks SET text = ?, updated = ? WHERE id = ?').run(text, new Date().toISOString(), id);
  }
  async remove(bookId, user, id) {
    this.#own(bookId, user, id);
    const r = this.running.get(id);
    if (r) { r.abort.abort(); await r.promise; }
    this.lib.bookDb(bookId).sql('DELETE FROM marks WHERE id = ?').run(id);
  }
  retry(bookId, user, id, modelId) {
    const m = this.#own(bookId, user, id);
    if (m.kind !== 'explain' || m.status === 'running') throw new UserError('正在精讲，请稍等', 409);
    modelId = modelId ? String(modelId) : m.model;
    this.#ready(user, modelId);
    this.lib.bookDb(bookId).sql("UPDATE marks SET status = 'running', error = NULL, model = ? WHERE id = ?").run(modelId, id);
    this.#explain(bookId, user, id);
  }
  /** 删除书、删除用户或退出程序前，停下还在写的精讲。 */
  async stop(match = () => true) {
    const list = [...this.running.values()].filter(match);
    for (const r of list) r.abort.abort();
    await Promise.all(list.map((r) => r.promise));
  }

  #ready(user, modelId) {
    if (!this.lib.models().some((m) => m.id === modelId)) throw new UserError('请选择模型');
    if ([...this.running.values()].filter((r) => r.user === user).length >= 3) throw new UserError('已有 3 处正在精讲，请等完成后再选', 429);
  }
  #explain(bookId, user, id) {
    const abort = new AbortController(), db = this.lib.bookDb(bookId);
    const done = (status, text, error) => db.sql('UPDATE marks SET status = ?, text = ?, error = ?, updated = ? WHERE id = ?').run(status, text, error, new Date().toISOString(), id);
    const promise = Promise.resolve().then(async () => {
      const m = this.#own(bookId, user, id), book = this.lib.book(bookId), cfg = this.lib.modelConfig(m.model);
      const room = Math.min(9000, cfg.contextTokens - cfg.maxOutputTokens - 1500 - estimateTokens(m.quote + m.ask));
      const context = m.place === 'source' ? this.#sourceContext(bookId, m, room) : this.#lessonContext(db, m, room);
      const r = await chat(cfg, P.explain({ bookTitle: book.title, where: m.title, quote: m.quote, ask: m.ask, lang: m.lang && m.lang !== 'zh' ? LANGS[m.lang][1] : null, ...context }), { signal: abort.signal, retryDelayMs: this.retryDelayMs, onUsage: (u) => this.usage?.add(book, cfg, u) });
      const text = r.text.replace(/\s*\[C\d{3,}(?:\s*[,，、]\s*C\d{3,})*\]/g, '').trim();
      if (!text) throw new Error('模型没有写出内容，可能全部用于思考。请调大最大输出，或换用不思考的模型');
      done('done', r.truncated ? `${text}\n\n（内容超过模型的输出上限，后面没有写完）` : text, null);
    }).catch((e) => done('failed', '', abort.signal.aborted ? '已中断，可以重试' : e.message))
      .catch((e) => console.error(e)).finally(() => this.running.delete(id));
    this.running.set(id, { bookId, user, abort, promise });
  }
  #sourceContext(bookId, m, room) {
    const other = this.#translated(this.lib.bookDb(bookId), m);
    if (other) return { source: around(other, m.quote.slice(0, 20), Math.floor(Math.min(2500, room / 3)), m.start) };
    const n = Number(m.ref), text = (k) => { try { return this.lib.read(bookId, k).blocks.map((b) => b.text).join(''); } catch { return ''; } };
    const before = text(n - 1).slice(-1500);
    let size = 2500, s;
    do { s = around(before + text(n) + text(n + 1).slice(0, 1500), m.quote, size, before.length + m.start); size = Math.floor(size * 0.7); } while (estimateTokens(s) > room && size > 100);
    return { source: s };
  }
  /** 选中的话出自译文时，返回那份译文。 */
  #translated(db, m) {
    const head = m.quote.slice(0, 20);
    return db.sql("SELECT text FROM translations WHERE place = ? AND ref = ? AND status = 'done'").all(m.place, m.ref).map((t) => t.text).find((t) => t.includes(head)) ?? null;
  }
  #lessonContext(db, m, room) {
    const l = db.sql('SELECT n FROM lessons WHERE sig = ?').get(m.ref), lesson = l && db.lesson(l.n);
    if (!lesson?.md) throw new Error('课程已重新安排，找不到这节课了');
    // 讲义里有加粗等记号，用选中文字的开头来找位置
    const part = around(this.#translated(db, m) ?? lesson.md, m.quote.slice(0, 8), 1500, m.start);
    room -= estimateTokens(part);
    const cited = part.match(/C\d{3,}/g) ?? [], ids = [...new Set([...cited, ...lesson.sources.map((s) => s.id)])];
    const out = [];
    for (const id of ids) {
      const c = db.chunk(id);
      if (!c) continue;
      const s = figuresAsText(c.text), t = estimateTokens(s);
      if (t > room) continue;
      room -= t;
      out.push(s);
    }
    return { lesson: part, source: out.join('\n\n') };
  }
}
