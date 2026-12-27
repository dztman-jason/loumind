import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseFigure } from '../public/figure.js';
import { Asks } from './ask.mjs';
import { exportBooks, Imports } from './backup.mjs';
import { askBook, askMd, askPages, courseBook, epub, pdfParts } from './ebook.mjs';
import { Jobs } from './jobs.mjs';
import { edgeLines } from './layout.mjs';
import { Library, toBlocks, UserError } from './library.mjs';
import { LANGS } from '../public/langs.js';
import { compare, hasTable, pageList, Vision } from './vision.mjs';
import { chat, FatalError } from './llm.mjs';
import { Marks } from './marks.mjs';
import brand from '../public/brand.js';
import { Speech } from './speech.mjs';
import { safeName } from './store.mjs';
import { Translations } from './translate.mjs';
import { Usage } from './usage.mjs';
import { Users } from './users.mjs';
import { preview } from './web.mjs';

const PUBLIC = path.join(import.meta.dirname, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/look.js': ['look.js', 'text/javascript'], '/md.js': ['md.js', 'text/javascript'], '/anchor.js': ['anchor.js', 'text/javascript'], '/figure.js': ['figure.js', 'text/javascript'], '/paste.js': ['paste.js', 'text/javascript'], '/speech.js': ['speech.js', 'text/javascript'], '/langs.js': ['langs.js', 'text/javascript'], '/i18n.js': ['i18n.js', 'text/javascript'], '/en.js': ['en.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'], '/brand.js': ['brand.js', 'text/javascript'], 
  ...Object.fromEntries([['/logo', brand.logo], ['/logo-small', brand.logoSmall], ['/logo-full', brand.logoFull]].map(([url, f = brand.logo]) => [url, [f, f.endsWith('.png') ? 'image/png' : 'image/svg+xml']])),
};
const HEADERS = {
  'content-security-policy': "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache',
};
const MAX_UPLOAD = 300 * 1048576, MAX_BACKUP = 20 * 1073741824;

async function readJson(req) {
  let size = 0;
  const parts = [];
  for await (const d of req) {
    size += d.length;
    if (size > 2 * 1048576) throw new UserError('请求内容过大', 413);
    parts.push(d);
  }
  let v;
  try { v = JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch { /* 下面统一报错 */ }
  if (!v || typeof v !== 'object') throw new UserError('请求格式错误');
  return v;
}
const int = (v, label, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${label}应为 ${min}～${max} 的整数`);
  return n;
};

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export function createApp({ dataDir, password = '', importOpts = {}, retryDelayMs, speechOpts, allowHost }) {
  const lib = new Library(dataDir);
  const users = new Users(lib, password);
  const usage = new Usage(lib);
  const speech = new Speech(dataDir, speechOpts);
  const vision = new Vision(lib, { usage, retryDelayMs });
  const jobs = new Jobs(lib, { importOpts, retryDelayMs, usage, vision, giveWay: (signal) => speech.idle(signal) });
  const marks = new Marks(lib, { usage, retryDelayMs });
  const trans = new Translations(lib, { usage, retryDelayMs });
  const asks = new Asks(lib, { usage, retryDelayMs });
  const imports = new Imports(lib);
  /** 停下和这本书有关的所有事情，之后才能删除或替换。 */
  const halt = async (id) => { await jobs.pause(id); await marks.stop((r) => r.bookId === id); await trans.stop((r) => r.bookId === id); await asks.stop((r) => r.bookId === id || r.books?.includes(id)); };

  // ---------- 业务 ----------
  const summary = (b, user) => {
    const job = lib.job(b.id);
    const db = lib.bookDb(b.id);
    const topic = b.source.type === 'topic', lessons = db.counts(user.id);
    return {
      id: b.id, title: b.title, cover: lib.coverOf(b), tokens: b.tokens, chunks: b.chunks, ...(topic ? lib.topicInfo(b.id) : {}), created: b.created, source: b.source,
      job: job && { type: job.type, status: job.status, progress: job.progress, error: job.error },
      lessons, reading: lib.readingOf(b.id, user.id, lessons),
      pages: db.get('pageCount') ? { ...db.pageStats(), failed: db.get('visionFailed') ?? [] } : null,
    };
  };

  async function upload(req, name, add, max = MAX_UPLOAD, exts = ['.pdf', '.epub', '.docx', '.txt', '.md', '.jpg', '.jpeg', '.png']) {
    name = path.basename(String(name ?? '').replaceAll('\\', '/')).slice(-200);
    const ext = path.extname(name).toLowerCase();
    if (ext === '.doc') throw new UserError('不支持旧版 .doc，请用 Word 或 WPS 另存为 .docx');
    if (!exts.includes(ext)) throw new UserError(exts.includes('.btk') ? '请选择 .btk 备份文件' : exts.includes('.pdf') ? '支持 PDF、EPUB、Word（.docx）、TXT、MD 和 JPG、PNG 图片' : '封面请用 JPG 或 PNG 图片');
    const tmp = path.join(lib.tmp, randomBytes(8).toString('hex') + ext);
    let size = 0;
    const limit = new Transform({ transform(d, _, cb) { size += d.length; if (size > max) cb(new UserError(`文件超过 ${max / 1048576} MB`, 413)); else cb(null, d); } });
    try {
      await pipeline(req, limit, createWriteStream(tmp));
      return await add(tmp, name);
    } finally { rmSync(tmp, { force: true }); }
  }

  /** scan：这本书要逐页读取，由用户手动开始。 */
  const added = (r) => r;
  const pageOf = (id, n) => { const p = lib.bookDb(id).page(Number(n)); if (!p) throw new UserError('这一页还没有读取', 404); return p; };
  const idle = (id) => { if (['queued', 'running'].includes(lib.job(id)?.status) && lib.job(id).type === 'scan') throw new UserError('正在读取页面，请等完成后再改', 409); };

  /** 哪些页可以让 AI 重新识别。校对过的不动，已经用 AI 识别过的只在指定页码时重做。 */
  const choose = (id) => {
    lib.pdfFile(id);
    const db = lib.bookDb(id), total = db.get('pageCount');
    if (db.pageNumbers().length < total) throw new UserError('请先读取完所有页面', 409);
    const list = db.sql('SELECT n, kind, score, edited, lines FROM pages ORDER BY n').all(), fresh = list.filter((p) => !p.edited && p.kind !== 'ai');
    const ns = (l) => l.map((p) => p.n);
    return {
      total, done: new Set(ns(list.filter((p) => p.edited))), edited: list.filter((p) => p.edited).length, ai: list.filter((p) => p.kind === 'ai').length,
      all: ns(fresh), low: ns(fresh.filter((p) => p.kind === 'error' || p.score < 0.9)), table: ns(fresh.filter((p) => hasTable(JSON.parse(p.lines)))),
    };
  };

  const importParams = (b) => {
    const p = { url: String(b.url ?? '').trim(), mode: ['toc', 'single'].includes(b.mode) ? b.mode : 'auto' };
    if (b.match) p.match = String(b.match).slice(0, 200);
    return p;
  };

  async function testModel(body) {
    const cfg = lib.mergeModel({ name: '测试', ...body }, body.id || undefined);
    const t = performance.now();
    const signal = AbortSignal.timeout(180000);
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
    try {
      const r = await chat(cfg, [{ role: 'user', content: '请用 JSON 回答：{"ok": true}' }], { json: true, schema, maxTokens: 1000, retryDelayMs: 500, signal, onUsage: (u) => usage.add(null, cfg, u) });
      if (!r.text) throw new Error('连通了，但没有可见输出，可能全部用于思考。请调大最大输出，或换用不思考的模型');
      const seconds = (performance.now() - t) / 1000;
      return { reply: r.text.slice(0, 200), seconds, vision: await vision.check(cfg, { signal }).catch(() => null) };
    } catch (e) { throw new UserError(signal.aborted ? '模型 3 分钟没有回答' : e.message, 502); }
  }

  const exportMd = (id, lang) => {
    const db = lib.bookDb(id), course = db.get('course');
    if (!course) throw new UserError('课程还没有生成', 404);
    const clean = (md) => md.replace(/\s*\[C\d{3,}\]/g, '').replace(/^##/gm, '###');
    const t = lang && trans.course(id, lang);
    const lessons = db.lessons().filter((l) => l.status === 'ready').map((l) => {
      const x = t && trans.view(id, 'lesson', l.n, lang);
      return x?.status === 'done' ? `## ${l.n}. ${x.title}\n\n${clean(x.text)}` : `## 第 ${l.n} 课：${l.title}\n\n${clean(db.lesson(l.n).md)}`;
    });
    return `# ${t ? lib.book(id).title : `《${lib.book(id).title}》课程`}\n\n${t?.overview ?? course.overview}\n\n${lessons.join('\n\n')}\n`;
  };

  const BRAND = brand.zh === brand.en ? brand.en : `${brand.zh} ${brand.en}`;
  const TYPES = { md: 'text/markdown; charset=utf-8', pdf: 'application/pdf', epub: 'application/epub+zip' };
  const sendFile = (res, name, format, data) => {
    data = Buffer.from(data);
    res.writeHead(200, { ...HEADERS, 'content-type': TYPES[format], 'content-length': data.length, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.${format}`).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}` }).end(data);
  };
  const formatOf = (q) => (['pdf', 'epub'].includes(q.format) ? q.format : 'md');
  const layOut = async (c, format) => (format === 'epub' ? epub(c) : lib.pdf.htmlPdf(pdfParts(c)));
  // 提问：full=1 附上引用的整段原文；lang 是标题等文字用的语言，问题和回答保持原样
  const exportAsk = async (bookId, user, thread, q, res) => {
    const b = askBook(asks.answers(bookId, user, thread), { lang: q.lang, full: q.full === '1', brand: BRAND }), format = formatOf(q);
    const name = `${safeName([...b.qa[0].question.replace(/\s+/g, ' ')].slice(0, 50).join(''))}-${q.lang === 'en' ? 'answers' : '问答'}`;
    sendFile(res, name, format, format === 'md' ? askMd(b) : await layOut(askPages(b), format));
  };

  // [方法, 路径, 处理函数(路径参数, 请求体, 响应, 当前用户), 'admin' 表示只有管理员能用]
  const routes = [
    ['GET', '/api/state', (p, b, res, me) => ({ books: lib.books().map((x) => summary(x, me)), models: lib.publicModels().map((m) => ({ ...m, vision: vision.known(m) ?? null })), speed: lib.setting('speed') ?? {}, version: VERSION, speech: speech.info(), user: users.view(me) })],
    ['GET', '/api/users', () => users.list(), 'admin'],
    ['POST', '/api/users', async (p, b) => users.view(await users.add(b.name, b.password)), 'admin'],
    ['PUT', '/api/users/:id/password', async ({ id }, b) => { await users.reset(id, b.password); return {}; }, 'admin'],
    ['DELETE', '/api/users/:id', async ({ id }) => { await marks.stop((r) => r.user === id); await asks.stop((r) => r.user === id); users.remove(id); return {}; }, 'admin'],
    ['POST', '/api/setup', async (p, b, res) => { const u = await users.setup(b.name, b.password); res.setHeader('set-cookie', users.cookie(u)); return users.view(u); }],
    ['POST', '/api/password', async (p, b, res, me) => { res.setHeader('set-cookie', users.cookie(await users.changePassword(me, b.old, b.password))); return {}; }],
    ['POST', '/api/logout', (p, b, res) => { res.setHeader('set-cookie', 'btk=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'); return {}; }],
    ['POST', '/api/import/preview', async (p, b) => {
      const q = importParams(b);
      let r;
      try { r = await preview(q.url, { ...importOpts, ...q }); } catch (e) { throw new UserError(e.message); }
      return { kind: r.kind, title: r.title, url: r.url, chapters: r.chapters ?? null, chars: r.blocks?.reduce((a, x) => a + x.text.length, 0) ?? null, ext: r.ext ?? null };
    }],
    ['POST', '/api/import', (p, b) => {
      const q = importParams(b);
      if (!URL.canParse(q.url)) throw new UserError('链接格式不正确');
      if (Array.isArray(b.skip) && b.skip.length) q.skip = b.skip.map(String);
      const title = String(b.title ?? '').trim().slice(0, 100);
      if (title) q.title = title;
      const id = lib.createBook(title || q.url, { type: 'web', ...q });
      jobs.enqueue(id, 'import', q);
      return { id };
    }],
    ['POST', '/api/merge', async (p, b) => added(await lib.mergeParts(b.title, b.parts))],
    ['POST', '/api/topics', (p, b) => ({ id: lib.saveTopic(b) })],
    ['POST', '/api/topics/:id/books', ({ id }, b) => ({ id: lib.addToTopic(id, b.books) })],
    ['PUT', '/api/topics/:id', ({ id }, b) => ({ id: lib.saveTopic(b, id) })],
    ['GET', '/api/books/:id', ({ id }, b, res, me) => ({ ...summary(lib.book(id), me), translation: trans.course(id, b.lang), topics: lib.topicsOf(id).map((t) => ({ id: t.id, title: t.title })), course: lib.bookDb(id).get('course'), lessonList: lib.bookDb(id).lessons(me.id) })],
    ['GET', '/api/books/:id/cover', ({ id }, b, res) => {
      const f = lib.coverFile(id);
      if (!existsSync(f)) throw new UserError('没有封面', 404);
      res.writeHead(200, { ...HEADERS, 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000' }).end(readFileSync(f)); // 网址带版本号，换封面后网址会变
    }],
    ['PUT', '/api/books/:id/cover', async ({ id }, b) => { await lib.chooseCover(id, { kind: b.kind, n: Number(b.n), book: b.book }); return {}; }],
    ['PATCH', '/api/books/:id', ({ id }, b) => { lib.rename(id, b.title); return {}; }],
    ['DELETE', '/api/books/:id', async ({ id }) => { lib.book(id); await halt(id); lib.removeBook(id); return {}; }],
    ['POST', '/api/books/:id/generate', ({ id }, b) => {
      const topic = lib.book(id).source.type === 'topic';
      if (!topic && !lib.book(id).chunks) throw new UserError('这本书还没有导入完成', 409);
      const params = {
        weeks: int(b.weeks, '周数', 1, 52), daysPerWeek: int(b.daysPerWeek, '每周节数', 1, 7), minutes: int(b.minutes, '每节分钟数', 10, 120),
        lessons: b.lessons == null ? null : int(b.lessons, '节数', 1, 364), modelId: String(b.modelId ?? ''), writeModelId: b.writeModelId ? String(b.writeModelId) : null,
      };
      for (const m of [params.modelId, params.writeModelId]) if (m !== null && !lib.models().some((x) => x.id === m)) throw new UserError('请选择模型');
      const free = !['queued', 'running'].includes(lib.job(id)?.status);
      if (free && topic) lib.buildTopic(id); else if (free && lib.bookDb(id).get('dirty')) lib.buildScan(id);
      jobs.enqueue(id, 'generate', params);
      return {};
    }],
    ['POST', '/api/books/:id/pause', async ({ id }) => { lib.book(id); await jobs.pause(id); return {}; }],
    ['POST', '/api/books/:id/stop', async ({ id }) => { lib.book(id); await jobs.cancel(id); return {}; }],
    ['POST', '/api/books/:id/read', ({ id }) => { lib.book(id); if (!jobs.read(id)) throw new UserError('这本书已经读完，或者正在读取', 409); return {}; }],
    ['POST', '/api/topics/:id/read', async ({ id }, b) => {
      const list = lib.members(id);
      if (b.action === 'start') return { count: list.filter((x) => jobs.read(x.id)).length };
      if (!['pause', 'stop'].includes(b.action)) throw new UserError('请求格式错误');
      // 先停排队的，再停正在读的，否则后一本会立刻接上
      const busy = list.filter((x) => { const j = lib.job(x.id); return j?.type === 'scan' && (['queued', 'running'].includes(j.status) || (b.action === 'stop' && j.status === 'paused')); });
      busy.sort((x, y) => (lib.job(x.id).status === 'running') - (lib.job(y.id).status === 'running'));
      for (const x of busy) await (b.action === 'stop' ? jobs.cancel(x.id) : jobs.pause(x.id));
      return { count: busy.length };
    }],
    ['GET', '/api/books/:id/read/:n', ({ id, n }, b, res, me) => {
      const r = { title: lib.book(id).title, ...lib.read(id, Number(n)), marks: marks.at(id, me.id, 'source', Number(n)) }, t = trans.view(id, 'source', Number(n), b.lang);
      lib.touch(id, me.id);
      return { ...r, translation: t && { lang: t.lang, status: t.status, error: t.error, blocks: t.text === null ? null : toBlocks(t.text) } };
    }],
    ['PUT', '/api/books/:id/reading', ({ id }, b, res, me) => { lib.setReading(id, me.id, b.status); return {}; }],
    ['POST', '/api/books/:id/translate', ({ id }, b) => trans.start(id, b)],
    ['DELETE', '/api/books/:id/translate', async ({ id }) => { await trans.cancel(id); return {}; }],
    ['GET', '/api/books/:id/contents', ({ id }) => lib.contents(id)],
    ['GET', '/api/books/:id/locate/:c', ({ id, c }) => lib.locate(id, c)],
    ['GET', '/api/books/:id/marks', ({ id }, _, res, me) => ({ title: lib.book(id).title, marks: marks.all(id, me.id) })],
    ['POST', '/api/books/:id/marks', ({ id }, b, res, me) => marks.add(lib.book(id).id, me.id, b)],
    ['PUT', '/api/books/:id/marks/:m', ({ id, m }, b, res, me) => { marks.edit(id, me.id, m, b.text); return {}; }],
    ['DELETE', '/api/books/:id/marks/:m', async ({ id, m }, b, res, me) => { await marks.remove(id, me.id, m); return {}; }],
    ['POST', '/api/books/:id/marks/:m/retry', ({ id, m }, b, res, me) => { marks.retry(id, me.id, m, b.modelId); return {}; }],
    // 在首页提问：自己选一本或几本书
    ['GET', '/api/asks', (p, b, res, me) => asks.list(null, me.id)],
    ['POST', '/api/asks', (p, b, res, me) => asks.add(null, me.id, b)],
    ['GET', '/api/asks/:t', ({ t }, _, res, me) => asks.thread(null, me.id, t)],
    ['DELETE', '/api/asks/:t', async ({ t }, b, res, me) => { await asks.remove(null, me.id, t); return {}; }],
    ['POST', '/api/asks/:a/retry', ({ a }, b, res, me) => { asks.retry(null, me.id, a, b); return {}; }],
    ['POST', '/api/asks/:a/stop', async ({ a }, b, res, me) => { await asks.cancel(null, me.id, a); return {}; }],
    ['GET', '/api/asks/:t/export', ({ t }, b, res, me) => exportAsk(null, me.id, t, b, res)],
    ['GET', '/api/asks/:a/sources/:c', ({ a, c }, _, res, me) => asks.source(null, me.id, a, c)],
    ['GET', '/api/books/:id/asks', ({ id }, _, res, me) => asks.list(id, me.id)],
    ['POST', '/api/books/:id/asks', ({ id }, b, res, me) => asks.add(id, me.id, b)],
    ['GET', '/api/books/:id/asks/:t', ({ id, t }, _, res, me) => asks.thread(id, me.id, t)],
    ['DELETE', '/api/books/:id/asks/:t', async ({ id, t }, b, res, me) => { await asks.remove(id, me.id, t); return {}; }],
    ['POST', '/api/books/:id/asks/:a/retry', ({ id, a }, b, res, me) => { asks.retry(id, me.id, a, b); return {}; }],
    ['POST', '/api/books/:id/asks/:a/stop', async ({ id, a }, b, res, me) => { await asks.cancel(id, me.id, a); return {}; }],
    ['GET', '/api/books/:id/asks/:t/export', ({ id, t }, b, res, me) => exportAsk(id, me.id, t, b, res)],
    ['GET', '/api/books/:id/asks/:a/sources/:c', ({ id, a, c }, _, res, me) => asks.source(id, me.id, a, c)],
    ['POST', '/api/books/:id/resume', ({ id }) => { lib.book(id); jobs.resume(id); return {}; }],
    ['POST', '/api/books/:id/reimport', ({ id }) => {
      const { type, failed, ...params } = lib.book(id).source;
      if (type !== 'web') throw new UserError('这本书不是从网页导入的');
      jobs.enqueue(id, 'import', params);
      return {};
    }],
    // format：md、pdf 或 epub；figures=0 不放原书插图
    ['GET', '/api/books/:id/export', async ({ id }, b, res) => {
      const format = formatOf(b), lang = Object.hasOwn(LANGS, b.lang) ? b.lang : '';
      sendFile(res, `${safeName(lib.book(id).title.slice(0, 120))}-${lang ? 'course' : '课程'}`, format, format === 'md' ? exportMd(id, lang) : await layOut(await courseBook(lib, trans, id, { lang, figures: b.figures !== '0', brand: BRAND }), format));
    }],
    // 备份：ids 是用逗号分开的编号；mine=1 时带上自己的学习进度、书签、笔记和提问
    ['GET', '/api/backup', async (p, b, res, me) => {
      const out = await exportBooks(lib, String(b.ids ?? '').split(',').filter(Boolean), b.mine === '1' ? me.id : null, VERSION);
      try {
        if (res.destroyed) return;
        const name = encodeURIComponent(`${safeName(String(b.name ?? '').slice(0, 120))}.btk`).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
        res.writeHead(200, { ...HEADERS, 'content-type': 'application/octet-stream', 'content-length': out.size, 'content-disposition': `attachment; filename*=UTF-8''${name}` });
        await out.write(res);
      } catch (e) { if (!res.destroyed) console.error(`导出没有完成：${e.message}`); res.destroy(); } finally { out.clean(); }
    }],
    ['POST', '/api/backup/:token', async ({ token }, b, res, me) => {
      const r = await imports.run(token, me.id, b.replace, async (id) => { await halt(id); lib.removeJob(id); });
      await lib.pdf.close(); // 读页面的线程会记住打开过的文件，换过的书要重新打开
      return r;
    }],
    ['DELETE', '/api/backup/:token', ({ token }) => { imports.drop(token); return {}; }],
    ['GET', '/api/books/:id/pages', ({ id }) => { const b = lib.book(id), db = lib.bookDb(id); return { title: b.title, ...db.pageStats(), hasCourse: db.counts().total > 0, list: db.pages() }; }],
    ['GET', '/api/books/:id/pages/:n', ({ id, n }) => {
      const b = lib.book(id), { lines, ...p } = pageOf(id, n);
      return { ...p, diff: p.kind === 'ai' && !p.edited ? compare(p.text ?? '', lines, edgeLines(lib.bookDb(id).linesAround(Number(n)), Number(n))) : null, lines: lines.map(({ text, x0, y0, x1, y1, vertical }) => ({ text, x0, y0, x1, y1, vertical })), title: b.title, doubt: p.edited || p.kind === 'ai' ? [] : lines.filter((l) => l.score < 0.9).map((l) => l.text) };
    }],
    ['GET', '/api/books/:id/pages/:n/image', async ({ id, n }, b, res) => {
      const file = lib.pdfFile(id);
      if (!(Number(n) >= 1 && Number(n) <= lib.bookDb(id).get('pageCount'))) throw new UserError('没有这一页', 404);
      const img = await lib.pdf.image(file, Number(n));
      res.writeHead(200, { ...HEADERS, 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' }).end(img);
    }],
    ['GET', '/api/books/:id/pages/:n/figure/:spec', async ({ id, n, spec }, b, res) => {
      const file = lib.pdfFile(id), f = parseFigure(`![](crop:${n}:${spec})`), [l, t, r, d, rotate] = spec.split('-').map(Number);
      if (!f || f.page < 1 || f.page > lib.bookDb(id).get('pageCount') || r > 1000 || d > 1000 || r - l < 5 || d - t < 5) throw new UserError('没有这张图', 404);
      const img = await lib.pdf.figure(file, f.page, [l, t, r, d], rotate);
      res.writeHead(200, { ...HEADERS, 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' }).end(img);
    }],
    ['PUT', '/api/books/:id/pages/:n', ({ id, n }, b) => {
      idle(id); pageOf(id, n);
      lib.bookDb(id).editPage(Number(n), String(b.text ?? '').slice(0, 100000));
      lib.pagesChanged(id);
      return {};
    }],
    ['POST', '/api/books/:id/pages/:n/ocr', async ({ id, n }) => {
      idle(id); pageOf(id, n);
      let p;
      try { p = await lib.pdf.page(lib.pdfFile(id), Number(n), true); } catch (e) { throw new UserError(`这一页识别失败：${e.message}`); }
      idle(id);
      const db = lib.bookDb(id);
      db.savePage(Number(n), p);
      db.composePages();
      lib.pagesChanged(id);
      return {};
    }],
    // ---------- 用 AI 看原页识别 ----------
    ['POST', '/api/models/:id/vision', async ({ id }) => {
      const signal = AbortSignal.timeout(180000);
      try { return { vision: await vision.check(lib.modelConfig(id), { signal }) }; } catch (e) { throw signal.aborted ? new UserError('模型 3 分钟没有回答', 502) : e instanceof FatalError ? new UserError(e.message) : e; }
    }],
    ['POST', '/api/books/:id/pages/:n/vision', async ({ id, n }, b) => {
      idle(id); pageOf(id, n);
      const modelId = String(b.modelId ?? '');
      await vision.require(modelId);
      try { await vision.read(id, Number(n), modelId, { force: true }); } catch (e) { throw e instanceof UserError ? e : new UserError(`这一页识别失败：${e.message}`, 502); }
      lib.pagesChanged(id);
      return {};
    }],
    ['POST', '/api/books/:id/pages/:n/restore', ({ id, n }) => { idle(id); pageOf(id, n); lib.bookDb(id).restorePage(Number(n)); lib.pagesChanged(id); return {}; }],
    ['GET', '/api/books/:id/vision', ({ id }) => {
      const w = choose(id);
      return { total: w.total, edited: w.edited, ai: w.ai, all: w.all.length, table: w.table.length, low: w.low.length };
    }],
    ['POST', '/api/books/:id/vision', async ({ id }, b) => {
      const w = choose(id), modelId = String(b.modelId ?? '');
      let pages = w[['all', 'table', 'low'].includes(b.which) ? b.which : ''];
      if (b.which === 'pick') pages = pageList(b.pages, w.total).filter((n) => !w.done.has(n));
      if (!pages) throw new UserError('请求格式错误');
      if (!pages.length) throw new UserError('没有需要识别的页。校对过的页不会重新识别');
      await vision.require(modelId);
      jobs.enqueue(id, 'vision', { modelId, pages, count: pages.length });
      return { count: pages.length };
    }],
    ['POST', '/api/books/:id/rescan', ({ id }) => {
      lib.pdfFile(id);
      jobs.enqueue(id, 'scan', { force: true });
      lib.bookDb(id).set('force', true); // 停止后再开始时仍然全部重新识别
      lib.bookDb(id).clearPages();
      return {};
    }],
    ['GET', '/api/books/:id/lessons/:n', ({ id, n }, q, res, me) => {
      const b = lib.book(id), db = lib.bookDb(id), l = db.lesson(Number(n), me.id);
      if (!l) throw new UserError('没有这节课', 404);
      lib.touch(id, me.id);
      return { ...l, translation: trans.view(id, 'lesson', Number(n), q.lang), bookTitle: b.title, total: db.counts().total, daysPerWeek: db.get('course').daysPerWeek, marks: marks.at(id, me.id, 'lesson', Number(n)),
        figures: l.sources.flatMap((s) => { const c = db.chunk(s.id); return c ? c.text.split('\n').map(parseFigure).filter(Boolean).map((f) => ({ ...f, book: c.book ?? id })) : []; }) };
    }],
    ['PUT', '/api/books/:id/lessons/:n', ({ id, n }, b, res, me) => { lib.bookDb(id).finish(Number(n), !!b.done, me.id); return {}; }],
    ['GET', '/api/books/:id/chunks/:c', ({ id, c }) => {
      const x = lib.bookDb(id).chunk(c);
      if (!x) throw new UserError('没有这段原文', 404);
      return { ...x, book: x.book ?? id };
    }],
    ['POST', '/api/speech', async (p, b, res) => {
      const gone = new AbortController();
      res.on('close', () => gone.abort()); // 用户停下或跳走了，还没轮到的不用生成
      const audio = await speech.say(b, gone.signal);
      if (!res.destroyed) res.writeHead(200, { ...HEADERS, 'content-type': 'audio/wav', 'content-length': audio.length }).end(audio);
    }],
    ['GET', '/api/usage', () => usage.list()],
    ['POST', '/api/models/test', (p, b) => testModel(b)],
    ['POST', '/api/models', (p, b) => ({ id: lib.saveModel(lib.mergeModel(b)) })],
    ['PUT', '/api/models/:id', ({ id }, b) => ({ id: lib.saveModel(lib.mergeModel(b, id), id) })],
    ['DELETE', '/api/models/:id', ({ id }) => { lib.removeModel(id); return {}; }],
  ].map(([method, pattern, fn, role]) => ({ method, fn, role, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[\\w-]+)')}$`) }));

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      if (res.headersSent) { res.end(); return; }
      res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    };
    try {
      // PC 版只认本机地址，别的网站不能借域名指向本机来读取
      if (allowHost && !allowHost(req.headers.host)) throw new UserError('请求被拒绝', 403);
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
        res.writeHead(200, { ...HEADERS, 'content-type': type.startsWith('image/') ? type : `${type}; charset=utf-8` }).end(readFileSync(path.join(PUBLIC, file)));
        return;
      }
      if (url.pathname === '/api/health') return send(200, { ok: true });
      // 其他网站的页面无法带上这个自定义头，用来防止跨站请求
      if (req.method !== 'GET' && req.headers['x-btk'] !== '1') throw new UserError('请求被拒绝', 403);
      if (req.method === 'POST' && url.pathname === '/api/login') {
        const b = await readJson(req);
        const u = await users.login(b.name, b.password);
        res.setHeader('set-cookie', users.cookie(u));
        return send(200, users.view(u));
      }
      const me = users.who(req);
      if (!me) throw new UserError('请先登录', 401);
      if (req.method === 'POST' && url.pathname === '/api/books') return send(200, await upload(req, url.searchParams.get('name'), async (f, n) => added(await lib.addFile(f, n))));
      if (req.method === 'POST' && url.pathname === '/api/parts') return send(200, await upload(req, url.searchParams.get('name'), (f, n) => lib.addPart(f, n)));
      if (req.method === 'POST' && url.pathname === '/api/backup') return send(200, await upload(req, url.searchParams.get('name'), (f) => imports.open(f, me.id), MAX_BACKUP, ['.btk']));
      const cover = req.method === 'POST' && url.pathname.match(/^\/api\/books\/([\w-]+)\/cover$/);
      if (cover) { lib.book(cover[1]); await upload(req, url.searchParams.get('name'), (f) => lib.uploadCover(cover[1], f), 20 * 1048576, ['.jpg', '.jpeg', '.png']); return send(200, {}); }
      for (const r of routes) {
        const m = req.method === r.method && url.pathname.match(r.re);
        if (!m) continue;
        if (r.role === 'admin' && !me.admin) throw new UserError('只有管理员可以管理用户', 403);
        const out = await r.fn(m.groups ?? {}, req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(req), res, me);
        if (out !== undefined) send(200, out);
        return;
      }
      throw new UserError('没有这个页面', 404);
    } catch (e) {
      const known = e instanceof UserError;
      if (!known && !res.destroyed) console.error(e);
      send(known ? e.status : 500, { error: known ? e.message : '服务器内部错误，请查看日志' });
    }
  });
  server.requestTimeout = 0; // 大文件上传可能较慢

  return { lib, jobs, users, server, async close() { server.close(); server.closeAllConnections(); await marks.stop(); await trans.stop(); await asks.stop(); await speech.close(); await jobs.stop(); await lib.close(); } };
}

/** 首次启动时，按环境变量加入一个本地模型，省去手动填写。 */
function seedModel(lib) {
  const { LOCAL_MODEL_URL: url, LOCAL_MODEL_NAME: model } = process.env;
  if (!url || !model || lib.setting('seeded')) return;
  lib.saveModel({
    name: `本地 ${model}`, baseUrl: url.replace(/\/+$/, ''), model, apiKeyEnv: process.env.LLAMA_API_KEY ? 'LLAMA_API_KEY' : undefined,
    contextTokens: Number(process.env.LOCAL_MODEL_CONTEXT) || 32768, maxOutputTokens: 6000, concurrency: 1, jsonMode: 'schema',
  });
  lib.saveSetting('seeded', true);
}

if (process.argv[1] && !process.versions.electron && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const app = createApp({ dataDir: process.env.DATA_DIR || 'data', password: process.env.APP_PASSWORD });
  seedModel(app.lib);
  app.jobs.start();
  app.lib.fillCovers().catch((e) => console.error(e));
  const port = Number(process.env.PORT) || 8790;
  app.server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`已启动：http://localhost:${port}`);
    if (!app.users.owner()) console.log('提醒：还没有管理员账号，能连到这个地址的人都可以打开。可在网页的“账号”里设置');
  });
  let closing = false;
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, async () => { if (closing) return; closing = true; await app.close(); process.exit(0); });
}
