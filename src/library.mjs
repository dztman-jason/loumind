import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FatalError } from './llm.mjs';
import { parseFigure, withTables } from '../public/figure.js';
import { composePages, joinPages } from './layout.mjs';
import { chunkBook, epubCover, epubImages, parseBook, parseText } from './parse.mjs';
import { PdfTool } from './pdf.mjs';

const CHUNK_TOKENS = 2000;
const newId = () => randomBytes(6).toString('hex');
const J = JSON.stringify;
const scanType = (name) => (/\.pdf$/i.test(name) ? 'pdf' : /\.(?:jpe?g|png)$/i.test(name) ? 'image' : null);
const parse = (s) => (s == null ? null : JSON.parse(s));

/** 面向用户的错误，接口会原样返回文字和状态码。 */
export class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

function transaction(db, fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const textOrFigure = (l) => { const f = parseFigure(l); return f ? { text: f.caption, figure: { page: f.page, spec: f.spec } } : { text: l }; };

/** 一页的文字 → 段落、标题、图片和表格。 */
export const toBlocks = (text) => withTables(text.split('\n').filter((l) => l.trim())).map(({ line: l, rows, text: t }) => (rows ? { text: t, rows } : /^#+\s/.test(l) ? { heading: true, text: l.replace(/^#+\s+/, '') } : textOrFigure(l)));

/** 一本书自己的数据库，与其他书完全隔离。 */
export class BookDb {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks (id TEXT PRIMARY KEY, pos INTEGER, chapters TEXT, text TEXT, tokens INTEGER, starts INTEGER);
      CREATE TABLE IF NOT EXISTS tasks (hash TEXT PRIMARY KEY, step TEXT, rec TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rejected (id INTEGER PRIMARY KEY, step TEXT, attempt INTEGER, text TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS lessons (n INTEGER PRIMARY KEY, sig TEXT, title TEXT, objectives TEXT, sources TEXT, skipped TEXT, status TEXT, md TEXT, audit TEXT, done_at TEXT);
      CREATE TABLE IF NOT EXISTS pages (n INTEGER PRIMARY KEY, kind TEXT, h REAL, lines TEXT, score REAL, text TEXT, edited INTEGER DEFAULT 0);
    `);
    if (!this.db.prepare('PRAGMA table_info(chunks)').all().some((c) => c.name === 'origin')) this.db.exec('ALTER TABLE chunks ADD COLUMN origin TEXT');
    // 学习记录按用户存放，以课的内容（sig）为准：重新排课后内容没变的课仍算学完。旧版本没有用户，先记在空用户名下
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'progress'").get()) transaction(this.db, () => {
      this.db.exec("CREATE TABLE progress (user TEXT, sig TEXT, at TEXT, PRIMARY KEY (user, sig)); INSERT OR IGNORE INTO progress SELECT '', sig, done_at FROM lessons WHERE done_at IS NOT NULL AND sig IS NOT NULL");
    });
    this.db.exec(`CREATE TABLE IF NOT EXISTS marks (id TEXT PRIMARY KEY, user TEXT, kind TEXT, place TEXT, ref TEXT, title TEXT, start INTEGER, quote TEXT, text TEXT, ask TEXT, model TEXT, status TEXT, error TEXT, created TEXT, updated TEXT);
      UPDATE marks SET status = 'failed', error = '程序重启时中断，可以重试' WHERE status = 'running';
      CREATE TABLE IF NOT EXISTS translations (place TEXT, ref TEXT, lang TEXT, src TEXT, title TEXT, text TEXT, status TEXT, error TEXT, updated TEXT, PRIMARY KEY (place, ref, lang));
      UPDATE translations SET status = 'failed', error = '程序重启时中断，可以重试' WHERE status IN ('queued', 'running');
      CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, user TEXT, thread TEXT, question TEXT, mode TEXT, model TEXT, status TEXT, answer TEXT, sources TEXT, notes TEXT, error TEXT, created TEXT);
      UPDATE asks SET status = 'failed', error = '程序重启时中断，可以重试' WHERE status = 'running'`);
    if (!this.db.prepare('PRAGMA table_info(marks)').all().some((c) => c.name === 'lang')) this.db.exec('ALTER TABLE marks ADD COLUMN lang TEXT');
    this.cache = new Map();
  }
  sql(q) { let s = this.cache.get(q); if (!s) this.cache.set(q, s = this.db.prepare(q)); return s; }
  close() { this.cache.clear(); this.db.close(); }

  get(key) { return parse(this.sql('SELECT value FROM meta WHERE key = ?').get(key)?.value); }
  set(key, value) { this.sql('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, J(value)); }

  saveChunks(chunks) {
    transaction(this.db, () => {
      this.db.exec('DELETE FROM chunks');
      for (const [i, c] of chunks.entries()) this.sql('INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?, ?)').run(c.id, i, J(c.chapters), c.text, c.tokens, c.startsChapter ? 1 : 0, c.origin ? J(c.origin) : null);
      this.set('rev', this.#rev(chunks));
    });
  }
  #rev(chunks) { return createHash('sha256').update(J(chunks.map((c) => [c.chapters, c.text]))).digest('hex').slice(0, 16); }
  /** 内容版本，用来发现课里的书有没有变动。 */
  rev() { const r = this.get('rev') ?? this.#rev(this.chunks()); this.set('rev', r); return r; }
  chunks() { return this.sql('SELECT * FROM chunks ORDER BY pos').all().map((c) => ({ id: c.id, chapters: parse(c.chapters), text: c.text, tokens: c.tokens, startsChapter: !!c.starts, ...(c.origin ? { origin: parse(c.origin) } : {}) })); }
  /** book：课里的片段来自哪本书。 */
  chunk(id) { const c = this.sql('SELECT * FROM chunks WHERE id = ?').get(id); return c && { id: c.id, chapters: parse(c.chapters), text: c.text, book: parse(c.origin)?.book }; }

  // ---------- PDF 和图片书的每一页 ----------
  savePage(n, p) { this.sql('INSERT OR REPLACE INTO pages (n, kind, h, lines, score) VALUES (?, ?, ?, ?, ?)').run(n, p.kind, p.h, J(p.lines), p.score); }
  pageNumbers() { return this.sql('SELECT n FROM pages').all().map((p) => p.n); }
  pages() { return this.sql('SELECT n, kind, score, edited, length(text) AS chars FROM pages ORDER BY n').all(); }
  page(n) { const p = this.sql('SELECT * FROM pages WHERE n = ?').get(n); return p && { ...p, lines: parse(p.lines) }; }
  editPage(n, text) { this.sql('UPDATE pages SET text = ?, edited = 1 WHERE n = ?').run(text, n); }
  /** 已经开始排课：这时不重新分段，免得讲义引用的原文编号错位。 */
  started() { return !!(this.counts().total || this.sql('SELECT 1 FROM tasks LIMIT 1').get()); }
  // AI 看原页识别的：只换文字，原来读到的各行还在，随时可以恢复
  saveVision(n, text, score) { this.sql("UPDATE pages SET kind = 'ai', text = ?, score = ?, edited = 0 WHERE n = ?").run(text, score, n); }
  restorePage(n) {
    const lines = this.page(n).lines, ocr = lines.some((l) => l.score !== undefined), chars = lines.reduce((a, l) => a + l.text.length, 0);
    this.sql('UPDATE pages SET kind = ?, score = ?, edited = 0 WHERE n = ?').run(!lines.length ? 'error' : ocr ? 'ocr' : 'text', !lines.length ? 0 : ocr && chars ? lines.reduce((a, l) => a + (l.score ?? 1) * l.text.length, 0) / chars : 1, n);
    this.composePages();
  }
  /** 前后各 12 页的原始各行，用来认出页眉页脚。 */
  linesAround(n) { return this.sql('SELECT n, h, lines FROM pages WHERE n BETWEEN ? AND ?').all(n - 12, n + 12).map((p) => ({ ...p, lines: parse(p.lines) })); }
  clearPages() { this.db.exec('DELETE FROM pages'); }
  /** 重新排版所有页。改过的页保持不变。 */
  composePages() {
    const list = this.sql('SELECT * FROM pages ORDER BY n').all().map((p) => ({ ...p, lines: parse(p.lines) }));
    const texts = composePages(list, this.get('marks') ?? []);
    transaction(this.db, () => { for (const [i, p] of list.entries()) if (!p.edited && p.kind !== 'ai') this.sql('UPDATE pages SET text = ? WHERE n = ?').run(texts[i], p.n); });
  }
  pageStats() {
    const s = this.sql("SELECT count(*) AS read, coalesce(sum(kind = 'ocr'), 0) AS ocr, coalesce(sum(kind = 'ai'), 0) AS ai, coalesce(sum(edited = 0 AND (kind = 'error' OR score < 0.9)), 0) AS low FROM pages").get();
    return { ...s, total: this.get('pageCount') ?? 0, dirty: !!this.get('dirty') };
  }

  /** 生成流程用的结果存储，接口与 fileStore 相同。大纲和讲义另由事件写入，这里不重复存。 */
  result(hash) { return this.sql('SELECT rec FROM tasks WHERE hash = ?').get(hash)?.rec ?? null; }
  store() {
    return {
      get: (step, hash) => this.result(hash),
      put: (step, hash, rec) => { this.sql('INSERT OR REPLACE INTO tasks VALUES (?, ?, ?)').run(hash, step, rec); },
      reject: (step, attempt, text) => { this.sql('INSERT INTO rejected (step, attempt, text) VALUES (?, ?, ?)').run(step, attempt, text); },
      write() {},
    };
  }

  /** 写入新大纲。内容没变的课保留讲义。 */
  saveOutline({ course, lessons }) {
    transaction(this.db, () => {
      const old = new Map(this.sql('SELECT * FROM lessons').all().map((l) => [l.n, l]));
      this.db.exec('DELETE FROM lessons');
      for (const l of lessons) {
        const src = (u) => ({ id: u.id, chapters: u.chapters, full: u.full });
        const sig = createHash('sha256').update(J([course.writer, course.chars, l.plan, l.kept.map((u) => [u.text, u.full]), ...(course.goal ? [course.goal] : [])])).digest('hex');
        const o = old.get(l.n)?.sig === sig ? old.get(l.n) : null;
        this.sql('INSERT INTO lessons VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(l.n, sig, l.plan.title, J(l.plan.objectives), J(l.kept.map(src)), J(l.skipped.map(src)), o?.status === 'ready' ? 'ready' : 'pending', o?.md ?? null, o?.audit ?? null, null);
      }
      this.set('course', course);
    });
  }
  saveLesson(n, md, audit) {
    const items = audit.map((x) => ({ kind: x.kind, before: x.u.text, ids: x.u.ids, after: x.after, note: x.note, evidence: x.evidence }));
    this.sql('UPDATE lessons SET status = ?, md = ?, audit = ? WHERE n = ?').run(md ? 'ready' : 'failed', md, J(items), n);
  }
  lessonStatus(n, status) { this.sql("UPDATE lessons SET status = ? WHERE n = ? AND status != 'ready'").run(status, n); }
  resetWriting() { this.db.exec("UPDATE lessons SET status = 'pending' WHERE status = 'writing'"); }
  lessons(user = '') {
    return this.sql('SELECT n, title, objectives, status, skipped, length(md) AS chars, p.at AS done_at FROM lessons l LEFT JOIN progress p ON p.sig = l.sig AND p.user = ? ORDER BY n').all(user)
      .map((l) => ({ ...l, objectives: parse(l.objectives), skipped: parse(l.skipped) }));
  }
  lesson(n, user = '') {
    const l = this.sql('SELECT * FROM lessons WHERE n = ?').get(n);
    if (!l) return null;
    const { sig, ...rest } = l;
    return { ...rest, done_at: this.sql('SELECT at FROM progress WHERE user = ? AND sig = ?').get(user, sig)?.at ?? null, objectives: parse(l.objectives), sources: parse(l.sources), skipped: parse(l.skipped), audit: parse(l.audit) ?? [] };
  }
  finish(n, done, user = '') {
    if (done) this.sql('INSERT OR REPLACE INTO progress SELECT ?, sig, ? FROM lessons WHERE n = ?').run(user, new Date().toISOString(), n);
    else this.sql('DELETE FROM progress WHERE user = ? AND sig = (SELECT sig FROM lessons WHERE n = ?)').run(user, n);
  }
  /** 设置管理员之前的学习记录、笔记和提问归管理员。 */
  claim(user) { for (const t of ['progress', 'marks', 'asks']) this.sql(`UPDATE OR REPLACE ${t} SET user = ? WHERE user = ''`).run(user); }
  forget(user) { for (const t of ['progress', 'marks', 'asks']) this.sql(`DELETE FROM ${t} WHERE user = ?`).run(user); }
  counts(user = '') {
    return { ...this.sql("SELECT count(*) AS total, coalesce(sum(status = 'ready'), 0) AS ready, coalesce(sum(status = 'failed'), 0) AS failed, coalesce(sum(p.at IS NOT NULL), 0) AS done FROM lessons l LEFT JOIN progress p ON p.sig = l.sig AND p.user = ?").get(user) };
  }
}

const MODEL_FIELDS = ['api', 'baseUrl', 'model', 'apiKey', 'apiKeyEnv', 'contextTokens', 'maxOutputTokens', 'concurrency', 'jsonMode', 'think'];

/** 书架、模型设置和任务队列在 app.db；书的内容只在各书自己的目录里。 */
export class Library {
  constructor(dir) {
    this.dir = dir;
    this.tmp = path.join(dir, 'tmp');
    rmSync(this.tmp, { recursive: true, force: true }); // 上次中断的上传
    mkdirSync(path.join(dir, 'books'), { recursive: true });
    mkdirSync(this.tmp, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'app.db'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, title TEXT, source TEXT, sha256 TEXT, tokens INTEGER, chunks INTEGER, created TEXT);
      CREATE TABLE IF NOT EXISTS models (id TEXT PRIMARY KEY, name TEXT, config TEXT);
      CREATE TABLE IF NOT EXISTS jobs (book_id TEXT PRIMARY KEY, type TEXT, params TEXT, status TEXT, progress TEXT, error TEXT, seq INTEGER);
      CREATE TABLE IF NOT EXISTS reading (user TEXT, book TEXT, status TEXT, opened TEXT, PRIMARY KEY (user, book));
      CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, user TEXT, thread TEXT, question TEXT, mode TEXT, model TEXT, status TEXT, answer TEXT, sources TEXT, notes TEXT, error TEXT, created TEXT, books TEXT);
      UPDATE asks SET status = 'failed', error = '程序重启时中断，可以重试' WHERE status = 'running';
    `);
    this.open = new Map();
    this.owner = ''; // 管理员的用户 ID，由 Users 设置
    this.pdf = new PdfTool();
  }
  async close() { this.closed = true; await this.pdf.close(); for (const b of this.open.values()) b.close(); this.open.clear(); this.db.close(); }

  setting(key, make) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (row) return JSON.parse(row.value);
    const v = make?.();
    if (v !== undefined) this.saveSetting(key, v);
    return v;
  }
  saveSetting(key, v) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, J(v)); }

  // ---------- 书 ----------
  books() { return this.db.prepare('SELECT * FROM books ORDER BY created DESC, rowid DESC').all().map((b) => ({ ...b, source: parse(b.source) })); }
  book(id) {
    const b = this.db.prepare('SELECT * FROM books WHERE id = ?').get(id);
    if (!b) throw new UserError('没有这本书', 404);
    return { ...b, source: parse(b.source) };
  }
  bookDir(id) { return path.join(this.dir, 'books', this.book(id).id); }
  bookDb(id) {
    let b = this.open.get(id);
    if (!b) {
      const dir = this.bookDir(id);
      mkdirSync(dir, { recursive: true });
      this.open.set(id, b = new BookDb(path.join(dir, 'book.db')));
      if (this.owner) b.claim(this.owner);
    }
    return b;
  }
  // ---------- 未读、正在读、已读：按用户分开 ----------
  /** 用户自己选过的优先；没选过时看学习进度和有没有打开过。 */
  readingOf(id, user, { total, done }) {
    const r = this.db.prepare('SELECT status, opened FROM reading WHERE user = ? AND book = ?').get(user, id);
    return { status: r?.status ?? (total > 0 && done >= total ? 'read' : done > 0 || r?.opened ? 'reading' : 'unread'), opened: r?.opened ?? null };
  }
  setReading(id, user, status) {
    if (!['unread', 'reading', 'read'].includes(status)) throw new UserError('请求格式错误');
    this.db.prepare('INSERT INTO reading (user, book, status) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET status = excluded.status').run(user, this.book(id).id, status);
  }
  /** 打开了原文或讲义。标为未读的书再打开，就算正在读。 */
  touch(id, user) {
    this.db.prepare("INSERT INTO reading (user, book, opened) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET opened = excluded.opened, status = nullif(status, 'unread')").run(user, id, new Date().toISOString());
  }
  setOwner(id) { for (const t of ['reading', 'asks']) this.db.prepare(`UPDATE OR REPLACE ${t} SET user = ? WHERE user = ''`).run(id); this.owner = id; for (const b of this.open.values()) b.claim(id); }
  createBook(title, source) {
    const id = newId();
    this.db.prepare('INSERT INTO books (id, title, source, created) VALUES (?, ?, ?, ?)').run(id, title, J(source), new Date().toISOString());
    mkdirSync(this.bookDir(id), { recursive: true });
    return id;
  }
  updateSource(id, source) { this.db.prepare('UPDATE books SET source = ? WHERE id = ?').run(J(source), id); }

  /** 解析原书并写入该书数据库。file 会被移动成书目录里的 source.*。 */
  ingest(id, file, title) {
    const ext = path.extname(file).toLowerCase();
    const chunks = chunkBook(parseBook(file).blocks, CHUNK_TOKENS);
    const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
    renameSync(file, path.join(this.bookDir(id), `source${ext}`));
    const db = this.bookDb(id);
    db.saveChunks(chunks);
    if (!db.get('title')) db.set('title', title);
    this.db.prepare('UPDATE books SET title = ?, sha256 = ?, tokens = ?, chunks = ? WHERE id = ?').run(title, sha256, chunks.reduce((a, c) => a + c.tokens, 0), chunks.length, id);
  }
  sameBook(sha256) { const b = this.db.prepare('SELECT id FROM books WHERE sha256 = ?').get(sha256); return b && { id: b.id, existed: true }; }

  // ---------- PDF 和图片：先逐页读取（必要时 OCR），全部读完再切块 ----------
  /** 放进书架，返回 scan: true 表示还需要排队读取页面。 */
  async addPdf(file, name, { title, marks, sha256 = createHash('sha256').update(readFileSync(file)).digest('hex') } = {}) {
    const same = this.sameBook(sha256);
    if (same) return same;
    const id = this.createBook(title ?? path.basename(name, path.extname(name)), { type: 'pdf', name });
    try { await this.attachPdf(id, file, { marks, sha256 }); } catch (e) { this.removeBook(id); throw new UserError(e.message); }
    return { id, existed: false, scan: true };
  }
  async attachPdf(id, file, { marks, sha256 } = {}) {
    const info = await this.pdf.open(file);
    renameSync(file, path.join(this.bookDir(id), 'source.pdf'));
    const db = this.bookDb(id);
    db.clearPages();
    db.set('pageCount', info.pages);
    db.set('marks', marks ?? info.marks);
    if (sha256) this.db.prepare('UPDATE books SET sha256 = ? WHERE id = ?').run(sha256, id);
    await this.findCover(id);
  }
  // ---------- 封面：每本书目录里的 cover.jpg ----------
  // 记录 { kind, v }：kind 是 auto（原书自带）、page、upload、book（课用某本书的）或 none（不用图片）；v 是版本，没有图片时为 null
  /** 要显示的封面：{ book, v, kind }。课没有自己的封面时用第一本有封面的书。 */
  coverOf(b) {
    const own = this.bookDb(b.id).get('cover');
    if (own?.v) return { book: b.id, v: own.v, kind: own.kind };
    if (own?.kind === 'none' || b.source.type !== 'topic') return null;
    const list = this.members(b.id).map((x) => ({ book: x.id, v: this.bookDb(x.id).get('cover')?.v, kind: own?.kind ?? 'auto' })).filter((x) => x.v);
    return list.find((x) => x.book === own?.book) ?? list[0] ?? null;
  }
  coverFile(id) { return path.join(this.bookDir(id), 'cover.jpg'); }
  putCover(id, kind, img) {
    if (img) writeFileSync(this.coverFile(id), img);
    this.bookDb(id).set('cover', { kind, v: img ? newId() : null });
  }
  /** 从原书取封面。用户自己选过的不动；失败时只是没有封面，不影响这本书。 */
  async findCover(id) {
    const now = () => { const b = this.db.prepare('SELECT id FROM books WHERE id = ?').get(id); return b && J(this.bookDb(id).get('cover')); };
    const before = now();
    if (!before || !['auto', undefined].includes(parse(before)?.kind)) return;
    try {
      const at = (ext) => { const f = path.join(this.bookDir(id), `source.${ext}`); return existsSync(f) && f; };
      let img = null;
      if (at('pdf')) img = await this.pdf.cover(at('pdf'));
      else if (at('epub')) { const data = epubCover(readFileSync(at('epub'))); if (data) img = await this.pdf.thumb(data); }
      if (!this.closed && now() === before) this.putCover(id, 'auto', img);
    } catch (e) {
      if (this.closed || now() !== before) return;
      console.error(`取封面失败（${id}）：${e.message}`);
      this.putCover(id, 'auto', null);
    }
  }
  /** 给加入封面功能之前就在书架上的书补封面。 */
  async fillCovers() { for (const b of this.books()) if (!this.closed && b.source.type !== 'topic' && (b.chunks || this.bookDb(b.id).get('pageCount')) && !this.bookDb(b.id).get('cover')) await this.findCover(b.id); }
  /** input：{ kind: 'auto' | 'none' | 'page' | 'book', n?, book? } */
  async chooseCover(id, { kind, n, book }) {
    const topic = this.book(id).source.type === 'topic', db = this.bookDb(id);
    if (kind === 'none' || (topic && kind === 'auto')) { db.set('cover', { kind, v: null }); return; }
    if (topic && kind === 'book') {
      if (!this.members(id).some((b) => b.id === book && this.coverOf(b))) throw new UserError('这本书没有封面');
      db.set('cover', { kind, book, v: null });
      return;
    }
    if (kind === 'page' && !topic) {
      if (!Number.isInteger(n) || n < 1 || n > db.get('pageCount')) throw new UserError('没有这一页', 404);
      this.putCover(id, kind, await this.pdf.cover(this.pdfFile(id), n));
      return;
    }
    if (kind !== 'auto') throw new UserError('请求格式错误');
    db.set('cover', { kind, v: null });
    await this.findCover(id);
    if (!db.get('cover').v) throw new UserError('原书里没有找到封面，可以自己上传一张');
  }
  async uploadCover(id, file) {
    let img;
    try { img = await this.pdf.thumb(readFileSync(file)); } catch { throw new UserError('图片打不开，请换成 JPG 或 PNG 图片'); }
    this.putCover(id, 'upload', img);
  }

  pdfFile(id) {
    const f = path.join(this.bookDir(id), 'source.pdf');
    if (!existsSync(f)) throw new UserError('这本书没有可以查看的页面', 404);
    return f;
  }
  /** items：[{ file, type: 'pdf' | 'image', name, title? }]，合成一个 PDF 后加入书架。 */
  async addScans(items, name, title) {
    const hash = createHash('sha256');
    for (const it of items) hash.update(it.title ?? '').update(readFileSync(it.file));
    const sha256 = hash.digest('hex');
    const same = this.sameBook(sha256);
    if (same) return same;
    const out = path.join(this.tmp, `${newId()}.pdf`);
    try {
      let marks;
      try { ({ marks } = await this.pdf.combine(items, out)); } catch (e) { throw new UserError(e.message); }
      return await this.addPdf(out, name, { title, marks, sha256 });
    } finally { rmSync(out, { force: true }); }
  }
  // ---------- 阅读原文：PDF 和图片书按页，其他按段 ----------
  /** blocks：[{ heading, text }]；PDF 还没读取的页 blocks 为 null，只能看原页。 */
  read(id, n) {
    const b = this.book(id), db = this.bookDb(id), pages = db.get('pageCount');
    if (b.source.type === 'topic') throw new UserError('请从课里的某一本书打开原文');
    const total = pages ?? b.chunks ?? 0;
    if (!total) throw new UserError('这本书还没有导入完成', 409);
    if (!Number.isInteger(n) || n < 1 || n > total) throw new UserError('没有这一页', 404);
    if (pages) {
      const p = db.page(n);
      const text = p && (p.text ?? composePages([p], db.get('marks') ?? [])[0]);
      return { n, total, unit: '页', label: `第 ${n} 页`, blocks: p ? toBlocks(text) : null };
    }
    const c = db.sql('SELECT chapters, text FROM chunks ORDER BY pos LIMIT 1 OFFSET ?').get(n - 1), chapters = parse(c.chapters);
    const blocks = c.text.split('\n').filter((l) => l.trim()).map((l) => { const m = l.match(/^【(.*)】$/); return m && chapters.includes(m[1]) ? { heading: true, text: m[1] } : { text: l }; });
    return { n, total, unit: '段', label: `第 ${n} 段 ${chapters[0]}`, chapter: chapters[0], blocks };
  }
  contents(id) {
    const db = this.bookDb(id), out = [];
    if (db.get('pageCount')) {
      for (const p of db.sql("SELECT n, text FROM pages WHERE text LIKE '%#%' ORDER BY n").all()) for (const [, title] of p.text.matchAll(/^#+\s+(.+)$/gm)) out.push({ n: p.n, title });
      return out.length ? out : (db.get('marks') ?? []).map((m) => ({ n: m.page, title: m.title }));
    }
    for (const [i, c] of db.sql('SELECT chapters FROM chunks ORDER BY pos').all().entries()) for (const title of parse(c.chapters)) if (out.at(-1)?.title !== title) out.push({ n: i + 1, title });
    return out;
  }
  /** 讲义引用的片段在哪本书的第几页（段）。 */
  locate(id, cid) {
    const c = this.bookDb(id).chunk(cid);
    if (!c) throw new UserError('没有这段原文', 404);
    for (const b of this.book(id).source.type === 'topic' ? this.members(id) : [this.book(id)]) {
      const db = this.bookDb(b.id);
      const at = db.sql('SELECT pos FROM chunks WHERE text = ?').get(c.text);
      if (at) return { book: b.id, n: this.pageAt(b.id, at.pos, c.text) };
    }
    throw new UserError('这段原文所在的书已经移出或有改动', 404);
  }
  /** 第 pos 段里的这些文字在第几页；不分页的书就是第几段。 */
  pageAt(id, pos, text) {
    const db = this.bookDb(id);
    if (!db.get('pageCount')) return pos + 1;
    const norm = (s) => s.replace(/\s/g, '');
    const body = norm(text.split('\n').filter((l) => !/^(?:【.*】|（此处有.*）)$/.test(l)).join(''));
    const pages = db.sql('SELECT n, text FROM pages ORDER BY n').all().map((p) => ({ n: p.n, text: norm(p.text ?? '') }));
    const guess = 1 + pos / (this.book(id).chunks || 1) * pages.length; // 同样的话出现多次时，取离估计位置最近的
    for (const from of [0, 20, 60]) {
      const probe = body.slice(from, from + 14);
      const hit = probe && pages.filter((p) => p.text.includes(probe)).sort((x, y) => Math.abs(x.n - guess) - Math.abs(y.n - guess))[0];
      if (hit) return hit.n;
    }
    return Math.min(pages.length, Math.round(guess));
  }
  /** 把各页文字切块成书。还有页面没读完时返回 false。 */
  buildScan(id) {
    const db = this.bookDb(id);
    if (db.pageNumbers().length < (db.get('pageCount') ?? Infinity)) return false;
    const texts = db.sql('SELECT text FROM pages ORDER BY n').all().map((p) => p.text ?? '');
    const chunks = chunkBook(parseText(joinPages(texts)), CHUNK_TOKENS);
    if (!chunks.length) throw new UserError('没有识别到文字。请确认页面清晰、方向正确');
    db.saveChunks(chunks);
    db.set('dirty', false);
    if (!db.get('title')) db.set('title', this.book(id).title);
    this.db.prepare('UPDATE books SET tokens = ?, chunks = ? WHERE id = ?').run(chunks.reduce((a, c) => a + c.tokens, 0), chunks.length, id);
    return true;
  }
  /** 页面文字有改动。已经开始排课的书先不动，免得讲义引用的原文编号错位，等重新安排课程时再更新。 */
  pagesChanged(id) {
    const db = this.bookDb(id);
    const used = db.started() || ['queued', 'running'].includes(this.job(id)?.status);
    if (used) db.set('dirty', true); else this.buildScan(id);
  }

  async addFile(tmpFile, name, title) {
    const type = scanType(name);
    if (type === 'pdf') return this.addPdf(tmpFile, name, { title });
    if (type) return this.addScans([{ file: tmpFile, type, name }], name, title);
    const sha256 = createHash('sha256').update(readFileSync(tmpFile)).digest('hex');
    const same = this.sameBook(sha256);
    if (same) return same;
    if (/\.epub$/i.test(name)) {
      const images = this.epubScans(tmpFile, name);
      if (images) { try { return await this.addScans(images, name, title); } finally { for (const i of images) rmSync(i.file, { force: true }); } }
    }
    const id = this.createBook(name, { type: 'file', name });
    try {
      // parseBook 在没有书名时返回（临时）文件名，此时改用上传时的文件名
      const inner = parseBook(tmpFile).title;
      const base = (f) => path.basename(f, path.extname(f));
      this.ingest(id, tmpFile, title ?? (inner === base(tmpFile) ? base(name) : inner));
    } catch (e) { this.removeBook(id); throw new UserError(e.message); }
    await this.findCover(id);
    return { id, existed: false };
  }
  /** 图片版 EPUB：正文几乎没有字、每页是一张图时，取出图片去做 OCR；否则返回 null。 */
  epubScans(file, name) {
    let found;
    try { found = epubImages(readFileSync(file)); } catch { return null; } // 真正的错误由正常解析报告
    if (!found) return null;
    return found.map(({ data, title }) => {
      const f = path.join(this.tmp, newId());
      writeFileSync(f, data);
      return { file: f, type: 'image', name, title };
    });
  }
  // ---------- 多个文件合成一本书：先逐个上传解析成 part，再按顺序合并 ----------
  partFile(part) {
    if (!/^[\da-f]{12}$/.test(part)) throw new UserError('文件编号无效');
    return path.join(this.tmp, `part-${part}.json`);
  }
  addPart(tmpFile, name) {
    for (const f of readdirSync(this.tmp)) {
      const full = path.join(this.tmp, f);
      if (f.startsWith('part-') && Date.now() - statSync(full).mtimeMs > 86400000) rmSync(full, { force: true }); // 上传后没有合并的
    }
    const type = scanType(name);
    if (type) {
      const part = newId(), title = path.basename(name, path.extname(name));
      renameSync(tmpFile, path.join(this.tmp, `part-${part}.bin`));
      writeFileSync(this.partFile(part), J({ title, name, scan: type }));
      return { part, title };
    }
    let blocks;
    try { blocks = parseBook(tmpFile).blocks; } catch (e) { throw new UserError(`《${name}》：${e.message}`); }
    const part = newId();
    const title = path.basename(name, path.extname(name));
    writeFileSync(this.partFile(part), J({ title, blocks }));
    return { part, title };
  }
  async mergeParts(title, parts) {
    title = String(title ?? '').trim().slice(0, 200);
    if (!title) throw new UserError('请填写书名');
    if (!Array.isArray(parts) || !parts.length) throw new UserError('没有可以合并的文件');
    const files = parts.map((p) => this.partFile(String(p)));
    if (!files.every((f) => existsSync(f))) throw new UserError('上传的文件已过期，请重新选择文件');
    const list = files.map((f) => JSON.parse(readFileSync(f, 'utf8')));
    if (list.some((c) => c.scan)) {
      if (!list.every((c) => c.scan)) throw new UserError('PDF 和图片不能与其他格式的文件合在一起，请分开添加');
      const items = list.map((c, i) => ({ file: files[i].replace(/json$/, 'bin'), type: c.scan, name: c.name, title: c.scan === 'pdf' ? c.title : undefined }));
      const r = await this.addScans(items, `${title}.pdf`, title);
      for (const f of [...files, ...items.map((i) => i.file)]) rmSync(f, { force: true });
      return r;
    }
    const same = (a, b) => a.replace(/\s/g, '') === b.replace(/\s/g, '');
    const chapters = list.map((c) => {
      const dup = c.blocks[0] && same(c.blocks[0].text, c.title); // 正文开头已有同名标题
      return { title: c.title, blocks: [{ text: c.title, heading: true }, ...c.blocks.slice(dup ? 1 : 0)] };
    });
    const tmp = path.join(this.tmp, `${newId()}.webbook`);
    writeFileSync(tmp, J({ title, chapters }));
    try { return await this.addFile(tmp, `${title}.webbook`, title); }
    finally { for (const f of [tmp, ...files]) rmSync(f, { force: true }); }
  }
  rename(id, title) {
    title = String(title ?? '').trim().slice(0, 200);
    if (!title) throw new UserError('书名不能为空');
    this.db.prepare('UPDATE books SET title = ? WHERE id = ?').run(title, this.book(id).id);
    // 书名会写进提示词。已开始生成后只改显示名，否则之前的结果会全部失效
    const db = this.bookDb(id);
    if (!db.sql('SELECT 1 FROM tasks LIMIT 1').get()) db.set('title', title);
  }
  removeBook(id) {
    for (const topic of this.topicsOf(id)) this.updateSource(topic.id, { ...topic.source, books: topic.source.books.filter((x) => x !== id) });
    const dir = this.bookDir(id);
    this.open.get(id)?.close();
    this.open.delete(id);
    this.db.prepare('DELETE FROM jobs WHERE book_id = ?').run(id);
    this.db.prepare('DELETE FROM books WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM reading WHERE book = ?').run(id);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }

  // ---------- 课：自己建立，放进一本或几本书，按顺序排成一套课程（内部类型名 topic） ----------
  // 课也是书架上的一项，有自己的目录和数据库；里面的书各自独立，可以同时用在几门课里，删除课不影响书。
  members(id) {
    const all = new Map(this.books().map((b) => [b.id, b]));
    return (this.book(id).source.books ?? []).map((x) => all.get(x)).filter(Boolean);
  }
  topicsOf(id) { return this.books().filter((b) => b.source.type === 'topic' && b.source.books.includes(id)); }
  /** input：{ title, intro, goal, books }，修改时只需给出要改的项。 */
  saveTopic(input, id) {
    const old = id ? this.book(id) : null;
    if (old && old.source.type !== 'topic') throw new UserError('这不是一门课');
    const v = { title: old?.title, intro: '', goal: '', books: [], ...old?.source, ...input };
    const title = String(v.title ?? '').trim().slice(0, 200);
    if (!title) throw new UserError('请填写课的名称');
    const text = (s, label, max) => { s = String(s ?? '').trim(); if (s.length > max) throw new UserError(`${label}最多 ${max} 字`); return s; };
    if (!Array.isArray(v.books)) throw new UserError('请求格式错误');
    const books = [...new Set(v.books.map(String))];
    for (const x of books) if (this.book(x).source.type === 'topic') throw new UserError('课里只能放书，不能放另一门课');
    const source = { type: 'topic', intro: text(v.intro, '简介', 1000), goal: text(v.goal, '学习要求', 300), books };
    if (!id) { id = this.createBook(title, source); this.bookDb(id).set('title', title); return id; }
    this.updateSource(id, source);
    if (old.title !== title) this.rename(id, title);
    return id;
  }
  addToTopic(id, books) {
    if (!Array.isArray(books)) throw new UserError('请求格式错误');
    return this.saveTopic({ books: [...(this.book(id).source.books ?? []), ...books] }, id);
  }
  topicSig(id) { return J([this.book(id).source.goal, ...this.members(id).map((b) => [b.id, b.title, b.chunks ? this.bookDb(b.id).rev() : null])]); }
  topicInfo(id) {
    const list = this.members(id), built = this.bookDb(id).get('built');
    const sum = (k) => list.reduce((a, b) => a + (b[k] ?? 0), 0);
    return { tokens: sum('tokens'), chunks: sum('chunks'), waiting: list.filter((b) => !b.chunks).length, changed: !!built && list.length > 0 && built !== this.topicSig(id) };
  }
  /** 把各册的片段按顺序复制过来，重新编号。 */
  buildTopic(id) {
    const list = this.members(id);
    if (!list.length) throw new UserError('这门课里还没有书，请先加入书', 409);
    const wait = list.filter((b) => !b.chunks);
    if (wait.length) throw new UserError(`还没有导入完成：${wait.map((b) => `《${b.title}》`).join('、')}`, 409);
    const out = [];
    for (const b of list) {
      const db = this.bookDb(b.id), title = db.get('title');
      for (const c of db.chunks()) {
        out.push({ ...c, id: `C${String(out.length + 1).padStart(3, '0')}`, chapters: c.chapters.map((x) => `${b.title} / ${x}`), origin: { title, chapters: c.chapters, volume: b.title, book: b.id } });
      }
    }
    const db = this.bookDb(id);
    db.saveChunks(out);
    db.set('built', this.topicSig(id));
    this.db.prepare('UPDATE books SET tokens = ?, chunks = ? WHERE id = ?').run(out.reduce((a, c) => a + c.tokens, 0), out.length, id);
  }
  /** 生成用的结果存储。课会先看各册自己读过的结果，读过的就不再读一遍。 */
  storeFor(id) {
    const store = this.bookDb(id).store();
    if (this.book(id).source.type !== 'topic') return store;
    return { ...store, get: (step, hash) => {
      const own = store.get(step, hash);
      if (own || !step.startsWith('1-extract')) return own;
      for (const b of this.members(id)) { const r = this.bookDb(b.id).result(hash); if (r) { store.put(step, hash, r); return r; } }
      return null;
    } };
  }

  // ---------- 模型 ----------
  models() { return this.db.prepare('SELECT * FROM models ORDER BY rowid').all().map((m) => ({ id: m.id, name: m.name, ...parse(m.config) })); }
  /** 给网页看的版本：不含密钥，只说明有没有。 */
  publicModels() { return this.models().map(({ apiKey, apiKeyEnv, ...m }) => ({ ...m, hasKey: !!apiKey || !!(apiKeyEnv && process.env[apiKeyEnv]) })); }
  modelConfig(id) {
    const m = this.models().find((x) => x.id === id);
    if (!m) throw new FatalError('所选模型已被删除，请重新选择模型');
    const { name, id: _, ...cfg } = m;
    return cfg;
  }
  /** 合并表单与已存配置。换了服务地址就不沿用旧密钥，防止密钥被发到别处。 */
  mergeModel(input, id) {
    const old = id ? this.models().find((m) => m.id === id) : null;
    if (id && !old) throw new UserError('没有这个模型', 404);
    const bad = (msg) => { throw new UserError(msg); };
    const int = (k, label, min, max) => {
      const n = Number(input[k]);
      return Number.isInteger(n) && n >= min && n <= max ? n : bad(`${label}应为 ${min}～${max} 的整数`);
    };
    let url;
    try { url = new URL(String(input.baseUrl ?? '').trim()); } catch { bad('服务地址格式不正确，例如 http://192.168.1.10:8080/v1'); }
    if (!/^https?:$/.test(url.protocol)) bad('服务地址需要以 http:// 或 https:// 开头');
    const c = {
      name: String(input.name ?? '').trim().slice(0, 60) || bad('请填写名称'),
      baseUrl: url.href.replace(/\/+$/, ''),
      model: String(input.model ?? '').trim() || bad('请填写模型名'),
      contextTokens: int('contextTokens', '上下文长度', 4096, 4000000),
      maxOutputTokens: int('maxOutputTokens', '最大输出', 1000, 200000),
      concurrency: int('concurrency', '同时请求数', 1, 16),
      jsonMode: 'schema',
    };
    if (c.contextTokens - c.maxOutputTokens - 1500 < CHUNK_TOKENS + 100) bad('上下文长度太小：减去最大输出后，至少要留 3600 给书的原文');
    if (input.api === 'ollama') { c.api = 'ollama'; c.think = false; }
    const key = String(input.apiKey ?? '').trim();
    if (key) c.apiKey = key;
    else if (old && old.baseUrl === c.baseUrl) {
      if (old.apiKey) c.apiKey = old.apiKey;
      if (old.apiKeyEnv) c.apiKeyEnv = old.apiKeyEnv;
    }
    return c;
  }
  saveModel(cfg, id = newId()) {
    const config = Object.fromEntries(MODEL_FIELDS.filter((k) => cfg[k] !== undefined).map((k) => [k, cfg[k]]));
    this.db.prepare('INSERT INTO models VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, config = excluded.config').run(id, cfg.name, J(config));
    return id;
  }
  removeModel(id) { this.db.prepare('DELETE FROM models WHERE id = ?').run(id); }

  // ---------- 任务 ----------
  job(bookId) {
    const j = this.db.prepare('SELECT * FROM jobs WHERE book_id = ?').get(bookId);
    return j ? { ...j, params: parse(j.params), progress: parse(j.progress) } : null;
  }
  saveJob(j) {
    this.db.prepare('INSERT OR REPLACE INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?)').run(j.book_id, j.type, J(j.params), j.status, J(j.progress ?? null), j.error ?? null, j.seq);
  }
  removeJob(bookId) { this.db.prepare('DELETE FROM jobs WHERE book_id = ?').run(bookId); }
  nextJob(type) {
    const j = this.db.prepare("SELECT book_id FROM jobs WHERE type = ? AND status = 'queued' ORDER BY seq LIMIT 1").get(type);
    return j && this.job(j.book_id);
  }
  nextSeq() { return this.db.prepare('SELECT coalesce(max(seq), 0) + 1 AS n FROM jobs').get().n; }
}
