import { createHash, randomBytes } from 'node:crypto';
import { figuresAsText } from '../public/figure.js';
import { simplify } from './hans.mjs';
import { UserError } from './library.mjs';
import { chat, FatalError, parseJson } from './llm.mjs';
import { estimateTokens } from './parse.mjs';
import * as P from './prompts.mjs';

const PASSAGE = 600; // 每个片段大约多少 token
const MAX_QUESTION = 2000;
const MAX_BOOKS = 20;
const CITE = /\[\s*C\d{3,}(?:\s*[,，、;；]\s*C\d{3,})*\s*\]/g;
const J = JSON.stringify, parse = (s) => JSON.parse(s ?? '[]');
const cid = (i) => `C${String(i + 1).padStart(3, '0')}`;

/** 一段书的文字 → 较小的片段，便于查找。每个片段带上所在章节。 */
export function split(text, chapter, max = PASSAGE) {
  const out = [];
  let cur = [], size = 0, at = chapter;
  const push = () => { if (cur.length) out.push({ chapter: at, text: cur.join('\n') }); cur = []; size = 0; };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const head = line.match(/^【(.*)】$/);
    if (head) { push(); at = head[1]; continue; }
    const n = estimateTokens(line);
    if (size && size + n > max) push();
    cur.push(line);
    size += n;
  }
  push();
  return out;
}

const COMMON = { 英文: 'the of and is that with for this', 法文: 'le les des est une dans pour que', 德文: 'der die und das ist nicht mit ein', 西班牙文: 'el los las que una para con por' };
/** 书是用什么语言写的。查找词要用同一种语言，否则一个也找不到。 */
export function bookLang(list) {
  const step = Math.max(1, Math.floor(list.length / 40));
  const text = list.filter((_, i) => i % step === 0).map((p) => p.text).join('\n').slice(0, 60000).toLowerCase(), n = (re) => text.match(re)?.length ?? 0;
  const kana = n(/[぀-ヿ]/g), han = n(/[㐀-鿿]/g), hangul = n(/[가-힯]/g), cyr = n(/\p{Script=Cyrillic}/gu), latin = n(/\p{Script=Latin}/gu) / 4; // 四个字母约等于一个汉字
  const top = Math.max(kana + han, hangul, cyr, latin);
  if (!top) return '中文';
  if (top === hangul) return '韩文';
  if (top === cyr) return '俄文';
  if (top !== latin) return kana > han / 10 ? '日文' : '中文';
  const words = Map.groupBy(text.match(/\p{Script=Latin}+/gu), (w) => w), score = (s) => s.split(' ').reduce((k, w) => k + (words.get(w)?.length ?? 0), 0);
  return Object.entries(COMMON).map(([k, s]) => [score(s), k]).sort((a, b) => b[0] - a[0])[0][1];
}

const norm = (s) => simplify(s).toLowerCase();
/** 查找词 → 词和权重。中文按相邻两字拆开，整个词命中时分数更高；英文和型号按整词。 */
export function terms(queries) {
  const out = new Map(), add = (t, w) => out.set(t, Math.max(out.get(t) ?? 0, w));
  for (const q of queries) {
    for (const run of norm(q).match(/[぀-ヿ㐀-鿿가-힯]+|[\p{L}\p{N}]+(?:[.\-_/+#][\p{L}\p{N}]+)*/gu) ?? []) {
      if (!/[぀-ヿ㐀-鿿가-힯]/.test(run)) { if (run.length > 1) add(run, 2); continue; }
      if (run.length <= 8) add(run, run.length === 1 ? 0.5 : 2);
      for (let i = 0; run.length > 2 && i + 2 <= run.length; i++) add(run.slice(i, i + 2), 0.6);
    }
  }
  return out;
}
function count(text, t) {
  const word = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{N}]/u.test(t); // 外文要从词头开始算，ic 不应命中 basic
  let n = 0;
  for (let i = text.indexOf(t); i >= 0; i = text.indexOf(t, i + t.length)) if (!word || !i || !/[\p{Script=Latin}\p{Script=Cyrillic}\p{N}]/u.test(text[i - 1])) n++;
  return n;
}
/** 按 BM25 给片段打分，返回有命中的下标，从最相关到最不相关。 */
export function search(list, queries) {
  const texts = list.map((p) => norm(`${p.chapter}\n${p.text}`)), score = new Array(list.length).fill(0);
  const avg = texts.reduce((a, t) => a + t.length, 0) / (texts.length || 1);
  for (const [t, w] of terms(queries)) {
    const hits = texts.map((x) => count(x, t)), df = hits.filter(Boolean).length;
    if (!df) continue;
    const idf = Math.log(1 + (list.length - df + 0.5) / (df + 0.5));
    hits.forEach((n, i) => { if (n) score[i] += w * idf * n * 2.2 / (n + 1.2 * (0.25 + 0.75 * texts[i].length / avg)); });
  }
  return score.map((s, i) => [s, i]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map(([, i]) => i);
}

/**
 * 对一本书或一门课提问。记录存在这本书（课）自己的数据库里，只有本人能看到；连续的问答归在同一个 thread。
 * bookId 为 null 时是在首页提问：书由用户自己选，记录存在 app.db，每条都记着选了哪些书。
 * quick：先让模型想好查找词，在书里找出相关片段再回答。deep：一批一批读完全部内容、记下要点再回答。
 */
export class Asks {
  constructor(lib, { usage, retryDelayMs } = {}) {
    this.lib = lib;
    this.usage = usage;
    this.retryDelayMs = retryDelayMs;
    this.running = new Map(); // id → { bookId, books, user, abort, promise, step, done, total, text }
  }

  #db(bookId) { return bookId === null ? { sql: (s) => this.lib.db.prepare(s) } : this.lib.bookDb(bookId); }
  #view({ user, notes, sources, history, books, ...a }) {
    const r = this.running.get(a.id);
    return { ...a, sources: JSON.parse(sources ?? '[]').map(({ text, ...s }) => ({ ...s, head: text.replace(/\s+/g, ' ').slice(0, 40) })), progress: r ? { step: r.step, done: r.done, total: r.total, eta: r.step === 'read' && r.took ? Math.round(r.took * (r.total - r.done)) : null } : null, ...(r?.text ? { answer: r.text } : {}) };
  }
  /** 首页提问时选的书。已经删除的不算。 */
  #picked(ids) { const all = new Map(this.lib.books().map((b) => [b.id, b])); return ids.map((id) => all.get(id)).filter(Boolean); }
  /** 能提问的内容：读完了多少本，还有哪些没读完。ids 只在首页提问时用。 */
  scope(bookId, ids = []) {
    if (bookId === null) {
      const list = this.#picked(ids), ready = list.filter((x) => x.chunks);
      return { topic: ids.length > 1, picked: list.map(({ id, title }) => ({ id, title })), gone: ids.length - list.length, books: ready.length, tokens: ready.reduce((a, x) => a + (x.tokens ?? 0), 0), waiting: list.filter((x) => !x.chunks).map((x) => x.title) };
    }
    const b = this.lib.book(bookId), list = b.source.type === 'topic' ? this.lib.members(bookId) : [b], ready = list.filter((x) => x.chunks);
    return { topic: b.source.type === 'topic', title: b.title, books: ready.length, tokens: ready.reduce((a, x) => a + (x.tokens ?? 0), 0), waiting: list.filter((x) => !x.chunks).map((x) => x.title) };
  }
  list(bookId, user) {
    const all = this.#db(bookId).sql(`SELECT id, thread, question, status, created${bookId === null ? ', books' : ''} FROM asks WHERE user = ? ORDER BY created, rowid`).all(user);
    const titles = bookId === null && new Map(this.lib.books().map((b) => [b.id, b.title]));
    const about = bookId === null ? { shelf: this.lib.books().filter((b) => b.source.type !== 'topic').map((b) => ({ id: b.id, title: b.title, tokens: b.tokens ?? 0, ready: !!b.chunks })), max: MAX_BOOKS } : this.scope(bookId);
    return { ...about, threads: [...Map.groupBy(all, (a) => a.thread).values()].map((g) => ({ id: g[0].thread, ...(titles && { titles: parse(g[0].books).map((x) => titles.get(x)).filter(Boolean) }), question: g[0].question, count: g.length, status: g.at(-1).status, updated: g.at(-1).created })).sort((a, b) => b.updated.localeCompare(a.updated)) };
  }
  thread(bookId, user, thread) {
    const list = this.#db(bookId).sql('SELECT * FROM asks WHERE user = ? AND thread = ? ORDER BY created, rowid').all(user, thread);
    if (!list.length) throw new UserError('没有这条记录', 404);
    return { ...this.scope(bookId, parse(list[0].books)), list: list.map((a) => this.#view(a)) };
  }
  /** 导出用：回答好的问题，带完整的原文。 */
  answers(bookId, user, thread) {
    const { list, ...about } = this.thread(bookId, user, thread), done = list.filter((a) => a.status === 'done' && a.answer);
    if (!done.length) throw new UserError('还没有可以导出的回答', 404);
    return { ...about, list: done.map((a) => ({ ...a, sources: JSON.parse(this.#own(bookId, user, a.id).sources ?? '[]') })) };
  }
  #own(bookId, user, id) {
    const a = this.#db(bookId).sql('SELECT * FROM asks WHERE id = ? AND user = ?').get(id, user);
    if (!a) throw new UserError('没有这条记录', 404);
    return a;
  }
  source(bookId, user, id, c) {
    const s = JSON.parse(this.#own(bookId, user, id).sources ?? '[]').find((x) => x.id === c);
    if (!s) throw new UserError('没有这段原文', 404);
    return s;
  }

  /** books：首页提问时选的书。追问沿用第一次选的。 */
  #choose(books) {
    const ids = Array.isArray(books) ? [...new Set(books.map(String))] : [];
    if (!ids.length) throw new UserError('请至少选一本书');
    if (ids.length > MAX_BOOKS) throw new UserError(`一次最多选 ${MAX_BOOKS} 本书`);
    for (const id of ids) if (this.lib.book(id).source.type === 'topic') throw new UserError('这里只能选书，不能选课');
    return ids;
  }
  add(bookId, user, { question, thread, mode, modelId, books }) {
    const db = this.#db(bookId);
    question = String(question ?? '').trim();
    if (!question) throw new UserError('请写下问题');
    if (question.length > MAX_QUESTION) throw new UserError(`问题太长，最多 ${MAX_QUESTION} 字`);
    if (thread) {
      const last = this.thread(bookId, user, String(thread)).list.at(-1);
      if (last.status === 'running') throw new UserError('上一个问题还在回答，请稍等', 409);
    }
    const ids = bookId !== null ? null : thread ? parse(db.sql('SELECT books FROM asks WHERE user = ? AND thread = ? ORDER BY created, rowid').get(user, String(thread)).books) : this.#choose(books);
    this.#ready(bookId, user, modelId, ids);
    const id = randomBytes(6).toString('hex');
    db.sql("INSERT INTO asks (id, user, thread, question, mode, model, status, created) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)")
      .run(id, user, thread ? String(thread) : id, question, mode === 'deep' ? 'deep' : 'quick', String(modelId), new Date().toISOString());
    if (ids) db.sql('UPDATE asks SET books = ? WHERE id = ?').run(J(ids), id);
    this.#start(bookId, user, id, ids);
    return { id, thread: thread ?? id };
  }
  /** 重新回答，可以换模型或换成通读。 */
  retry(bookId, user, id, { mode, modelId }) {
    const a = this.#own(bookId, user, id);
    if (a.status === 'running') throw new UserError('正在回答，请稍等', 409);
    modelId = modelId ? String(modelId) : a.model;
    const ids = bookId === null ? parse(a.books) : null;
    this.#ready(bookId, user, modelId, ids);
    this.#db(bookId).sql("UPDATE asks SET status = 'running', error = NULL, answer = NULL, sources = NULL, model = ?, mode = ? WHERE id = ?").run(modelId, ['quick', 'deep'].includes(mode) ? mode : a.mode, id);
    this.#start(bookId, user, id, ids);
  }
  async cancel(bookId, user, id) { this.#own(bookId, user, id); await this.stop((r) => r.id === id); }
  async remove(bookId, user, thread) {
    const ids = this.thread(bookId, user, thread).list.map((a) => a.id);
    await this.stop((r) => ids.includes(r.id));
    this.#db(bookId).sql('DELETE FROM asks WHERE user = ? AND thread = ?').run(user, thread);
  }
  async stop(match = () => true) {
    const list = [...this.running.values()].filter(match);
    for (const r of list) r.abort.abort();
    await Promise.all(list.map((r) => r.promise));
  }

  #ready(bookId, user, modelId, ids) {
    const s = this.scope(bookId, ids ?? undefined);
    if (!s.books && ids) throw new UserError(s.picked.length ? '选的书都还没有读取完成，读完后就可以提问' : '选的书都已经删除，不能再回答', 409);
    if (!s.books) throw new UserError(s.topic ? '课里还没有读完的书，读完一本后就可以提问' : '这本书还没有读取完成，读完后就可以提问', 409);
    if (!this.lib.models().some((m) => m.id === modelId)) throw new UserError('请选择模型');
    if ([...this.running.values()].filter((r) => r.user === user).length >= 2) throw new UserError('已有 2 个问题正在回答，请等完成后再问', 429);
  }
  #start(bookId, user, id, books) {
    const run = { id, bookId, books, user, abort: new AbortController(), step: 'find', done: 0, total: 0, text: '' }, db = this.#db(bookId);
    const save = (status, answer, sources, error) => db.sql('UPDATE asks SET status = ?, answer = ?, sources = ?, error = ?, notes = CASE WHEN ? = \'done\' THEN NULL ELSE notes END WHERE id = ?').run(status, answer, sources && J(sources), error, status, id);
    this.running.set(id, run);
    run.promise = Promise.resolve().then(() => this.#answer(run)).then(({ text, sources }) => save('done', text, sources, null))
      .catch((e) => save('failed', null, null, run.abort.signal.aborted ? '已停止，可以重新回答' : e.message))
      .catch((e) => console.error(e)).finally(() => this.running.delete(id));
  }

  /** 全部内容切成的片段，以及给模型看的目录。 */
  #material(bookId, ids) {
    let b, books;
    if (bookId === null) {
      books = this.#picked(ids).filter((x) => x.chunks);
      b = books.length === 1 ? books[0] : { id: 'asks', kind: 'ask', title: books.map((x) => x.title).join('》《') };
    } else { b = this.lib.book(bookId); books = b.source.type === 'topic' ? this.lib.members(bookId) : [b]; }
    const topic = bookId === null ? books.length > 1 : b.source.type === 'topic', list = [], outline = [];
    for (const x of books) {
      if (!x.chunks) continue;
      for (const [pos, c] of this.lib.bookDb(x.id).chunks().entries()) for (const p of split(figuresAsText(c.text), c.chapters[0] ?? '')) list.push({ ...p, book: x.id, bookTitle: x.title, pos });
      outline.push({ id: x.id, title: x.title, items: [...new Set(this.lib.contents(x.id).map((c) => c.title))] });
    }
    list.forEach((p, i) => { p.id = cid(i); p.tokens = estimateTokens(p.text) + 30; });
    return { book: b, topic, list, outline };
  }
  async #answer(run) {
    const { bookId, user, id, abort: { signal } } = run;
    const db = this.#db(bookId), a = this.#own(bookId, user, id), cfg = this.lib.modelConfig(a.model);
    const { book, topic, list, outline } = this.#material(bookId, run.books), picked = bookId === null && topic;
    const opts = { signal, retryDelayMs: this.retryDelayMs, onUsage: (u) => this.usage?.add(book, cfg, u) };
    const plain = (s) => s.replace(CITE, '');
    const past = db.sql("SELECT question, answer FROM asks WHERE user = ? AND thread = ? AND status = 'done' AND rowid < (SELECT rowid FROM asks WHERE id = ?) ORDER BY rowid DESC LIMIT 3").all(user, a.thread, id).reverse()
      .map((x) => ({ question: x.question.slice(0, 500), answer: plain(x.answer).slice(0, 700) }));
    // 目录可能很长，各本书平分篇幅，放不下时均匀抽取
    const budget = Math.min(1500, Math.floor((cfg.contextTokens - cfg.maxOutputTokens) / 8)) / outline.length;
    const contents = outline.map(({ title, items }) => {
      const keep = Math.max(1, Math.floor(items.length * Math.min(1, budget / (estimateTokens(items.join('\n')) || 1)))), step = items.length / keep;
      return `${topic ? `《${title}》：` : ''}${Array.from({ length: Math.min(keep, items.length) }, (_, i) => items[Math.floor(i * step)].slice(0, 60)).join('；')}`;
    }).join('\n');
    const base = { bookTitle: book.title, topic, picked, contents, past, question: a.question };
    const room = cfg.contextTokens - cfg.maxOutputTokens - 1500 - estimateTokens(contents + a.question + past.map((x) => x.question + x.answer).join(''));
    const cap = Math.min(room, 16000), total = list.reduce((s, p) => s + p.tokens, 0);
    const label = (p) => `[${p.id}]（${topic ? `《${p.bookTitle}》` : ''}${p.chapter}）\n${p.text}`;
    const fill = (order, size) => { const out = []; for (const p of order) if (p.tokens <= size) { size -= p.tokens; out.push(p); } return out.sort((x, y) => list.indexOf(x) - list.indexOf(y)); };

    // 首页选的几本书：先给每本书留一份篇幅，免得只引用用词最接近的那一本
    const fair = (hits, size) => {
      if (!picked) return hits;
      const first = [];
      for (const { id: x } of this.#picked(run.books)) { let left = size / 2 / outline.length; for (const p of hits) if (p.book === x && p.tokens <= left) { left -= p.tokens; first.push(p); } }
      return [...new Set([...first, ...hits])];
    };

    const langs = Map.groupBy(outline, (o) => bookLang(list.filter((p) => p.book === o.id)));
    base.langs = [...langs].map(([lang, books]) => ({ lang, titles: books.map((o) => o.title) }));
    // 书名不是要找的内容，去掉它，免得只找到封面和版权页
    const bare = (q) => outline.reduce((s, o) => s.replaceAll(o.title, ' '), q);

    let used, notes;
    if (total <= cap) { // 整本都放得下，不用找，也就等于通读了
      used = list;
      db.sql("UPDATE asks SET mode = 'deep' WHERE id = ?").run(id);
    }
    else {
      // 追问里的“它”“这个”要先换成具体的说法，再想出书里可能用的词
      const plan = await this.#json(cfg, P.askPlan(base), P.askPlanSchema(base.langs.length), opts, (r) => typeof r.question === 'string' && Array.isArray(r.queries)).catch((e) => { if (e instanceof FatalError || signal.aborted) throw e; return { question: a.question, queries: [] }; });
      base.resolved = plan.question.trim() || a.question;
      if (a.mode === 'deep') {
        notes = await this.#readAll(run, db, cfg, opts, base, list, Math.max(800, Math.min(room, 12000)), label);
        if (!notes.length) notes = null;
      }
      const byId = new Map(list.map((p) => [p.id, p]));
      if (notes) {
        // 要点最多占六成，最重要的要点附上原文
        let left = cap * 0.6;
        const top = [...notes].sort((x, y) => y.importance - x.importance).filter((n) => { const t = estimateTokens(n.point) + 15; if (t > left) return false; left -= t; return true; });
        notes = notes.filter((n) => top.includes(n));
        used = fill([...new Set(top.map((n) => byId.get(n.id)))], cap * 0.4 + left);
      } else used = fill(fair(search(list, [base.resolved, a.question, ...plan.queries.filter((q) => typeof q === 'string').slice(0, 24)].map(bare)).map((i) => list[i]), cap), cap);
    }
    run.step = 'write';
    const known = new Set([...used.map((p) => p.id), ...(notes ?? []).map((n) => n.id)]);
    const r = await chat(cfg, P.askAnswer({ ...base, whole: used === list, notes, source: used.map(label).join('\n\n') }), { ...opts, onText: (t) => { run.text = plain(t).replace(/\[\s*C?[\dC,，、\s]*$/, ''); } });
    run.text = '';
    if (!r.text) throw new Error('模型没有写出内容，可能全部用于思考。请调大最大输出，或换用不思考的模型');
    // 去掉不存在的编号，其余按出现顺序重新编号，只保存用到的原文
    const order = [], all = new Map(list.map((p) => [p.id, p]));
    const text = r.text.replace(new RegExp(`[ \\t]*${CITE.source}`, 'g'), (m) => [...new Set(m.match(/C\d+/g))].filter((x) => known.has(x)).map((x) => { if (!order.includes(x)) order.push(x); return `[${cid(order.indexOf(x))}]`; }).join('').replace(/^(?=.)/, /^\s/.test(m) ? ' ' : ''));
    const sources = order.map((x, i) => { const p = all.get(x); return { id: cid(i), book: p.book, bookTitle: p.bookTitle, chapter: p.chapter, n: this.lib.pageAt(p.book, p.pos, p.text), paged: !!this.lib.bookDb(p.book).get('pageCount'), text: p.text }; });
    return { text: r.truncated ? `${text}\n\n（内容超过模型的输出上限，后面没有写完）` : text, sources };
  }
  /** 一批一批读完全部内容，记下和问题有关的要点。中断后重新回答时，读过的批次不再读。 */
  async #readAll(run, db, cfg, opts, base, list, size, label) {
    const batches = [[]];
    let n = 0;
    for (const p of list) { if (n && n + p.tokens > size) { batches.push([]); n = 0; } batches.at(-1).push(p); n += p.tokens; }
    const key = createHash('sha256').update(J([base.question, base.past, cfg.model, size, list.map((p) => p.text)])).digest('hex').slice(0, 16);
    const old = JSON.parse(db.sql('SELECT notes FROM asks WHERE id = ?').get(run.id).notes ?? '{}'), done = old.key === key ? old : { key, batches: {} };
    Object.assign(run, { step: 'read', total: batches.length, done: Object.keys(done.batches).length });
    const t0 = Date.now(), before = run.done;
    const next = () => { run.done++; run.took = (Date.now() - t0) / 1000 / (run.done - before); };
    const todo = batches.map((b, i) => [b, i]).filter(([, i]) => !done.batches[i]);
    const stop = new AbortController(), o = { ...opts, signal: AbortSignal.any([opts.signal, stop.signal]) };
    const errors = [];
    await Promise.all(Array.from({ length: Math.min(cfg.concurrency ?? 1, todo.length) }, async () => {
      for (let t = todo.shift(); t; t = todo.shift()) {
        const [batch, i] = t, ids = new Set(batch.map((p) => p.id));
        let notes = [];
        try {
          ({ notes } = await this.#json(cfg, P.askNotes({ ...base, source: batch.map(label).join('\n\n') }), P.askNotesSchema, o, (r) => Array.isArray(r.notes)));
        } catch (e) {
          if (o.signal.aborted || e instanceof FatalError) { stop.abort(); throw e; }
          errors.push(e); // 个别批次答不好就跳过，太多才算失败
          if (errors.length > batches.length / 5) { stop.abort(); throw e; }
          next();
          continue;
        }
        done.batches[i] = notes.filter((x) => ids.has(x?.id) && typeof x.point === 'string' && x.point.trim()).map((x) => ({ id: x.id, point: x.point.trim().slice(0, 300), importance: Number(x.importance) || 1 }));
        db.sql('UPDATE asks SET notes = ? WHERE id = ?').run(J(done), run.id);
        next();
      }
    }));
    return batches.flatMap((_, i) => done.batches[i] ?? []);
  }
  async #json(cfg, messages, schema, opts, ok) {
    for (let k = 1; ; k++) {
      try {
        const r = parseJson((await chat(cfg, messages, { ...opts, json: true, schema })).text);
        if (!ok(r)) throw new Error('输出中没有 JSON 对象');
        return r;
      } catch (e) { if (opts.signal.aborted || e instanceof FatalError || k >= 3) throw e; }
    }
  }
}
