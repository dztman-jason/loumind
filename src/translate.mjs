import { createHash } from 'node:crypto';
import { figureLine, parseFigure } from '../public/figure.js';
import { LANGS } from '../public/langs.js';
import { UserError } from './library.mjs';
import { chat, parseJson } from './llm.mjs';
import { estimateTokens } from './parse.mjs';
import * as P from './prompts.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const ids = (s) => new Set(s.match(/C\d{3,}/g) ?? []);

/** 按空行（代码块内除外）或按行切成不超过 limit 个 token 的几份；图片行单独一份，不翻译。 */
export function pieces(text, limit, byLine) {
  const units = [];
  let fence = false;
  for (const line of text.split('\n')) {
    const inside = fence;
    if (/^\s*```/.test(line)) fence = !fence;
    if (byLine ? true : !inside && (!units.length || !line.trim())) units.push(line); else units[units.length - 1] += `\n${line}`;
  }
  const out = [];
  let size = 0;
  for (const u of units) {
    const keep = !!parseFigure(u), t = estimateTokens(u);
    if (!out.length || keep || out.at(-1).keep || size + t > limit) { out.push({ text: u, keep }); size = t; } else { out.at(-1).text += `\n${u}`; size += t; }
  }
  return out.filter((p) => p.text.trim());
}

/**
 * 讲义、原文页和课程目录的译文，存在各书自己的数据库里，所有用户共用。
 * src 是译文所依据内容的哈希；讲义重写或原文校对后对不上，就当作还没翻译。
 */
export class Translations {
  constructor(lib, { usage, retryDelayMs } = {}) {
    Object.assign(this, { lib, usage, retryDelayMs, queue: [], running: new Set() });
  }

  #item(bookId, place, n) {
    const db = this.lib.bookDb(bookId);
    if (place === 'source') {
      const r = this.lib.read(bookId, n);
      if (!r.blocks) throw new UserError('这一页还没有读取，不能翻译', 409);
      const text = r.blocks.map((b) => (b.figure ? figureLine({ caption: b.text, ...b.figure }) : b.heading ? `# ${b.text}` : b.text)).join('\n');
      return { ref: String(n), text, src: hash(text), byLine: true };
    }
    if (place === 'lesson') {
      const l = db.sql('SELECT sig, title, md FROM lessons WHERE n = ?').get(n);
      if (!l?.md) throw new UserError('这节课还没有写好', 409);
      const text = `# ${l.title}\n\n${l.md}`;
      return { ref: l.sig, text, src: hash(text) };
    }
    const c = db.get('course');
    if (place !== 'course' || !c) throw new UserError('课程还没有生成', 404);
    const items = [c.overview, ...c.themes, ...db.sql('SELECT title FROM lessons ORDER BY n').all().map((l) => l.title)];
    return { ref: '', items, src: hash(JSON.stringify(items)) };
  }
  #row(bookId, place, lang, it) {
    return this.lib.bookDb(bookId).sql('SELECT * FROM translations WHERE place = ? AND ref = ? AND lang = ? AND src = ?').get(place, it.ref, lang, it.src);
  }
  /** 一节课或一页原文的译文；没有翻译过时返回 null。 */
  view(bookId, place, n, lang) {
    if (!Object.hasOwn(LANGS, lang)) return null;
    let it;
    try { it = this.#item(bookId, place, n); } catch { return null; }
    const r = this.#row(bookId, place, lang, it);
    return r ? { lang, status: r.status, error: r.error, title: r.title, text: r.text } : null;
  }
  /** 课程页要显示的：目录的译文，以及每节课翻译好了没有。 */
  course(bookId, lang) {
    if (!Object.hasOwn(LANGS, lang)) return null;
    const db = this.lib.bookDb(bookId), c = db.get('course');
    if (!c) return null;
    const v = this.view(bookId, 'course', 0, lang), ready = db.sql("SELECT n FROM lessons WHERE status = 'ready'").all();
    const list = ready.map(({ n }) => this.view(bookId, 'lesson', n, lang)?.status);
    const count = (s) => list.filter((x) => x === s).length;
    const items = v?.status === 'done' ? JSON.parse(v.text) : null, k = 1 + c.themes.length;
    return {
      lang, total: ready.length, done: count('done'), failed: count('failed') + (v?.status === 'failed'), working: count('queued') + count('running') + ['queued', 'running'].includes(v?.status),
      error: v?.error ?? null, overview: items?.[0] ?? null, themes: items?.slice(1, k) ?? null, titles: items?.slice(k) ?? null,
    };
  }

  /** place：lesson、source 翻译一节（页）；course 翻译目录；all 翻译目录和所有写好的课，已有译文的跳过。 */
  start(bookId, { place, n, lang, modelId, force }) {
    this.lib.book(bookId);
    if (!Object.hasOwn(LANGS, lang)) throw new UserError('不支持这种语言');
    modelId = String(modelId ?? '');
    if (!this.lib.models().some((m) => m.id === modelId)) throw new UserError('请选择模型');
    const db = this.lib.bookDb(bookId);
    const todo = place === 'all' ? [['course', 0], ...db.sql("SELECT n FROM lessons WHERE status = 'ready' ORDER BY n").all().map((l) => ['lesson', l.n])] : [[place, Number(n) || 0]];
    const jobs = [];
    for (const [p, k] of todo) {
      const it = this.#item(bookId, p, k), old = this.#row(bookId, p, lang, it);
      if (['queued', 'running'].includes(old?.status) || (old?.status === 'done' && !force)) continue;
      db.sql("INSERT OR REPLACE INTO translations VALUES (?, ?, ?, ?, NULL, NULL, 'queued', NULL, ?)").run(p, it.ref, lang, it.src, new Date().toISOString());
      jobs.push({ bookId, place: p, lang, modelId, it, abort: new AbortController() });
    }
    if (place === 'all') this.queue.push(...jobs); else this.queue.unshift(...jobs); // 正在看的先翻
    this.#tick();
    return { count: jobs.length };
  }
  /** 停下一本书的翻译，翻好的保留。 */
  async cancel(bookId) {
    this.lib.book(bookId);
    const drop = (j) => this.lib.bookDb(bookId).sql("DELETE FROM translations WHERE place = ? AND ref = ? AND lang = ? AND status != 'done'").run(j.place, j.it.ref, j.lang);
    const mine = (j) => j.bookId === bookId;
    for (const j of [...this.queue.filter(mine), ...await this.stop(mine)]) drop(j);
  }
  /** 删除书或退出程序前停下。返回被中断的。 */
  async stop(match = () => true) {
    this.queue = this.queue.filter((j) => !match(j));
    const list = [...this.running].filter(match);
    for (const j of list) j.abort.abort();
    await Promise.all(list.map((j) => j.promise));
    return list;
  }

  #tick() {
    for (const j of [...this.queue]) {
      const cap = this.lib.models().find((m) => m.id === j.modelId)?.concurrency ?? 1;
      if ([...this.running].filter((r) => r.modelId === j.modelId).length >= cap) continue;
      this.queue.splice(this.queue.indexOf(j), 1);
      this.running.add(j);
      const db = this.lib.bookDb(j.bookId);
      const save = (status, title, text, error) => db.sql('UPDATE translations SET status = ?, title = ?, text = ?, error = ?, updated = ? WHERE place = ? AND ref = ? AND lang = ? AND src = ?')
        .run(status, title, text, error, new Date().toISOString(), j.place, j.it.ref, j.lang, j.it.src);
      save('running', null, null, null);
      j.promise = Promise.resolve().then(() => this.#translate(j)).then(([title, text]) => save('done', title, text, null))
        .catch((e) => save('failed', null, null, j.abort.signal.aborted ? '已中断，可以重试' : e.message))
        .catch((e) => console.error(e)).finally(() => { this.running.delete(j); this.#tick(); });
    }
  }
  async #translate({ bookId, place, lang, modelId, it, abort }) {
    const book = this.lib.book(bookId), cfg = this.lib.modelConfig(modelId), name = LANGS[lang][1];
    const opts = { signal: abort.signal, retryDelayMs: this.retryDelayMs, onUsage: (u) => this.usage?.add(book, cfg, u) };
    if (it.items) {
      const out = [];
      for (let i = 0; i < it.items.length; i += 30) {
        const part = it.items.slice(i, i + 30);
        for (let k = 1; ; k++) {
          try {
            const { items } = parseJson((await chat(cfg, P.translateList(name, part), { ...opts, json: true, schema: P.translateSchema(part.length) })).text);
            if (!Array.isArray(items) || items.length !== part.length || !items.every((x) => typeof x === 'string' && x.trim())) throw new Error('译文条数不对');
            out.push(...items.map((x) => x.trim()));
            break;
          } catch (e) { abort.signal.throwIfAborted(); if (k >= 3) throw e; }
        }
      }
      return [null, JSON.stringify(out)];
    }
    const limit = Math.max(500, Math.min(1800, Math.floor(cfg.maxOutputTokens / 2.5)));
    const piece = async (text, size) => {
      for (let k = 1; ; k++) {
        const r = await chat(cfg, P.translate(book.title, name, text), opts);
        let s = r.text.trim();
        if (!/^\s*```/.test(text)) s = s.replace(/^```(?:markdown|md)?\n([\s\S]*)\n```$/, '$1').trim();
        if (r.truncated || !s) {
          const half = pieces(text, size / 2, it.byLine);
          if (half.length > 1) { const list = []; for (const h of half) list.push(await piece(h.text, size / 2)); return list.join(it.byLine ? '\n' : '\n\n'); }
          if (k >= 2) throw new Error(r.truncated ? '译文超过模型的输出上限，请调大最大输出' : '模型没有写出内容，可能全部用于思考。请调大最大输出，或换用不思考的模型');
          continue;
        }
        const missing = [...ids(text)].filter((x) => !ids(s).has(x));
        if (missing.length && k < 2) continue;
        return missing.length && place === 'lesson' ? `${s} ${missing.map((x) => `[${x}]`).join('')}` : s; // 出处不能丢
      }
    };
    const out = [];
    for (const p of pieces(it.text, limit, it.byLine)) out.push(p.keep ? p.text.trim() : await piece(p.text, limit));
    const text = out.join(it.byLine ? '\n' : '\n\n');
    if (place === 'source') return [null, text];
    const m = text.match(/^\s*#\s+(.+)\n+([\s\S]+)$/);
    if (!m) throw new Error('译文缺少标题，请重试');
    return [m[1].trim(), m[2].trim()];
  }
}
