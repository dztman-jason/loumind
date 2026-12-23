import path from 'node:path';
import { figuresAsText } from '../public/figure.js';
import { UserError } from './library.mjs';
import { run } from './pipeline.mjs';
import { PdfTool } from './pdf.mjs';
import { importBook } from './web.mjs';

/**
 * 后台任务。导入、读取页面（PDF 和图片）、生成各自排队，互不等待；生成一次只跑一本书，避免压垮本地模型。
 * 状态：queued → running → done / failed / paused。程序重启后，未完成的任务自动续上。
 */
export class Jobs {
  constructor(lib, { importOpts = {}, retryDelayMs, usage, giveWay, vision } = {}) {
    this.eyes = vision;
    this.giveWay = giveWay;
    this.lib = lib;
    this.usage = usage;
    this.importOpts = importOpts;
    this.retryDelayMs = retryDelayMs;
    this.running = new Map(); // type → { bookId, abort, promise }
    this.stopped = false;
    lib.db.exec("UPDATE jobs SET status = 'queued' WHERE status = 'running'");
  }
  start() { this.tick('import'); this.tick('scan'); this.tick('vision'); this.tick('generate'); }

  enqueue(bookId, type, params) {
    const old = this.lib.job(bookId);
    if (old && ['queued', 'running'].includes(old.status)) throw new UserError('这本书已有任务在进行，请先暂停', 409);
    this.lib.saveJob({ book_id: bookId, type, params, status: 'queued', progress: null, seq: this.lib.nextSeq() });
    this.tick(type);
  }
  resume(bookId) {
    const j = this.lib.job(bookId);
    if (!j) throw new UserError('没有可继续的任务', 404);
    this.enqueue(bookId, j.type, j.params);
  }
  /** 还没读完的书排队读取页面，由用户手动开始。 */
  read(bookId) {
    const j = this.lib.job(bookId), db = this.lib.bookDb(bookId);
    if (j && ['queued', 'running'].includes(j.status)) return false;
    if (j && !['generate', 'vision'].includes(j.type) && ['paused', 'failed'].includes(j.status)) this.enqueue(bookId, j.type, j.params);
    else if (db.get('pageCount') && db.pageNumbers().length < db.get('pageCount')) this.enqueue(bookId, 'scan', {});
    else return false;
    return true;
  }
  /** 停止：结束任务并移出队列。已经读好的页、写好的课都保留，再开始时接着用。 */
  async cancel(bookId) {
    const j = this.lib.job(bookId);
    if (j?.type === 'import') throw new UserError('下载网页只能暂停；不需要这本书时可以删除');
    await this.pause(bookId);
    this.lib.removeJob(bookId);
  }
  /** 停下并等待当前请求真正结束，之后才能安全地删除或修改。 */
  async pause(bookId) {
    const j = this.lib.job(bookId);
    if (j && ['queued', 'running'].includes(j.status)) this.lib.saveJob({ ...j, status: 'paused' });
    for (const r of this.running.values()) if (r.bookId === bookId) { r.abort.abort(); await r.promise; }
  }
  /** 程序退出：任务留在 running，下次启动自动续上。 */
  async stop() {
    this.stopped = true;
    const all = [...this.running.values()];
    for (const r of all) r.abort.abort();
    await Promise.all(all.map((r) => r.promise));
  }

  tick(type) {
    if (this.stopped || this.running.has(type)) return;
    const job = this.lib.nextJob(type);
    if (!job) return;
    const abort = new AbortController();
    const save = (patch) => {
      const cur = this.lib.job(job.book_id);
      if (cur?.seq === job.seq) this.lib.saveJob({ ...cur, ...patch });
    };
    save({ status: 'running', error: null });
    const progress = (p) => { if (!abort.signal.aborted) save({ progress: p }); };
    const entry = { bookId: job.book_id, abort };
    this.running.set(type, entry);
    entry.promise = Promise.resolve()
      .then(() => this[type](job, abort.signal, progress, save))
      .then(() => save({ status: 'done' }), (e) => {
        if (abort.signal.aborted) return;
        console.error(`任务失败（${type} ${job.book_id}）：${e.message}`);
        save({ status: 'failed', error: e.message });
      })
      .catch((e) => console.error(e))
      .finally(() => { this.running.delete(type); this.tick(type); });
  }

  async import({ book_id: id, params }, signal, progress) {
    const r = await importBook(params.url, this.lib.bookDir(id), {
      ...this.importOpts, ...params, signal,
      onProgress: (done, total) => progress({ step: 'import', done, total }),
    });
    signal.throwIfAborted();
    const b = this.lib.book(id);
    if (r.file.endsWith('.pdf')) {
      await this.lib.attachPdf(id, path.resolve(r.file));
      if (!b.chunks && !params.title) this.lib.rename(id, r.title);
      return;
    }
    this.lib.ingest(id, path.resolve(r.file), b.chunks ? b.title : params.title || r.title);
    this.lib.updateSource(id, { type: 'web', ...params, failed: r.failed.map(({ title, url, error }) => ({ title, url, error })) });
    await this.lib.findCover(id);
  }

  /** 逐页读取 PDF：有文字直接取，扫描页做 OCR。每页读完就存，中断后从没读的页继续。 */
  async scan({ book_id: id, params }, signal, progress) {
    const db = this.lib.bookDb(id), file = this.lib.pdfFile(id), total = db.get('pageCount');
    const tool = new PdfTool();
    signal.addEventListener('abort', () => tool.close());
    const done = new Set(db.pageNumbers());
    let seconds = 0, slow = 0;
    const report = () => progress({ step: 'scan', done: done.size, total, eta: slow ? Math.round(seconds / slow * (total - done.size)) : null });
    report();
    try {
      for (let n = 1; n <= total; n++) {
        if (done.has(n)) continue;
        await this.giveWay?.(signal);
        signal.throwIfAborted();
        const t = performance.now();
        let p, error;
        for (let i = 0; i < 2 && !p; i++) {
          try { p = await tool.page(file, n, params.force || !!db.get('force')); } catch (e) { signal.throwIfAborted(); error = e; if (!e.crashed) break; }
        }
        signal.throwIfAborted();
        if (!p) { console.error(`第 ${n} 页读取失败：${error.message}`); p = { kind: 'error', lines: [], h: 0, score: 0 }; }
        db.savePage(n, p);
        done.add(n);
        if (p.kind === 'ocr') { seconds += (performance.now() - t) / 1000; slow++; }
        report();
        if (n % 200 === 0) await tool.close(); // 定期换新线程，防止大书越读越占内存
      }
    } finally { await tool.close(); }
    db.set('force', false);
    db.composePages();
    if (db.counts().total) db.set('dirty', true); else this.lib.buildScan(id);
  }

  /** 用能看图的模型重新识别一批页面。每页做完就存，剩下的页记在任务里，中断后接着做。 */
  async vision({ book_id: id, params }, signal, progress, save) {
    const db = this.lib.bookDb(id), { modelId, count } = params, left = [...params.pages], key = `vision:${modelId}`;
    await this.eyes.require(modelId, signal);
    const speed = () => (this.lib.setting('speed') ?? {})[key];
    const report = () => progress({ step: 'vision', done: count - left.length, total: count, eta: speed() ? Math.round(speed() * left.length) : null });
    report();
    if (left.length === count) { db.set('visionFailed', []); db.composePages(); }
    const queue = [...left];
    let last = performance.now(), fatal;
    const worker = async () => {
      while (queue.length && !fatal) {
        const n = queue.shift();
        await this.giveWay?.(signal);
        signal.throwIfAborted();
        try { if (!db.page(n)?.edited) await this.eyes.read(id, n, modelId, { signal }); } catch (e) {
          signal.throwIfAborted();
          if (!(e instanceof UserError) || e.status === 409) { fatal ??= e; return; } // 模型连不上或不能看图，后面的页也做不了
          db.set('visionFailed', [...db.get('visionFailed') ?? [], n].sort((a, b) => a - b));
        }
        const sec = (performance.now() - last) / 1000, old = speed();
        last = performance.now();
        if (sec > 0.5) this.lib.saveSetting('speed', { ...this.lib.setting('speed'), [key]: old ? old * 0.8 + sec * 0.2 : sec });
        left.splice(left.indexOf(n), 1);
        db.set('dirty', true);
        save({ params: { ...params, pages: left } });
        report();
      }
    };
    const all = await Promise.allSettled(Array.from({ length: Math.min(this.lib.modelConfig(modelId).concurrency ?? 1, queue.length) }, worker));
    signal.throwIfAborted();
    const bad = fatal ?? all.find((r) => r.reason)?.reason;
    if (bad) throw bad;
    if (!db.started()) this.lib.buildScan(id);
  }

  async generate({ book_id: id, params }, signal, progress) {
    const db = this.lib.bookDb(id);
    const model = this.lib.modelConfig(params.modelId);
    const writerId = params.writeModelId ?? params.modelId;
    const writer = writerId === params.modelId ? model : this.lib.modelConfig(writerId);
    const chunks = db.chunks().map((c) => ({ ...c, text: figuresAsText(c.text) }));
    const book = this.lib.book(id), goal = book.source.goal || '';

    // 记住每个模型的实测速度，用来估计剩余时间
    const speed = this.lib.setting('speed') ?? {};
    const learn = (key, sec) => { speed[key] = speed[key] ? speed[key] * 0.7 + sec * 0.3 : sec; this.lib.saveSetting('speed', speed); };
    const kx = `extract:${params.modelId}`, kl = `lesson:${writerId}`;
    const eta = (extractsLeft, lessonsLeft) => {
      const x = speed[kx];
      const l = speed[kl] ?? (x && x * 12); // 没写过课时，按实测比例估算
      return x && l ? Math.round(extractsLeft * x + lessonsLeft * l) : null;
    };
    const limit = params.lessons ?? Infinity;
    let todo = Math.min(limit, params.weeks * params.daysPerWeek, chunks.length);
    let last = performance.now(), finished = 0;
    const started = new Map();

    const on = {
      extract: (e) => {
        const s = (performance.now() - last) / 1000;
        last = performance.now();
        if (s > 0.5) learn(kx, s); // 已有结果几乎不耗时，不计入
        progress({ step: 'extract', done: e.done, total: e.total, eta: eta(e.total - e.done, todo) });
      },
      overview: () => progress({ step: 'plan', done: 0, total: null, eta: eta(0, todo) }),
      plan: (e) => progress({ step: 'plan', done: e.done, total: e.total, eta: eta(0, todo) }),
      outline: (e) => {
        todo = Math.min(limit, e.lessons.length);
        db.saveOutline({
          course: { ...params, goal, chars: e.chars, writer: [writer.baseUrl, writer.model], overview: e.top.overview, themes: e.top.themes, wanted: e.wanted },
          lessons: e.lessons,
        });
        progress({ step: 'write', done: 0, total: todo, eta: eta(0, todo) });
      },
      'lesson-start': (e) => { started.set(e.n, performance.now()); db.lessonStatus(e.n, 'writing'); },
      lesson: (e) => {
        db.saveLesson(e.n, e.md, e.audit);
        const s = (performance.now() - started.get(e.n)) / 1000;
        if (s > 5) learn(kl, s / writer.concurrency);
        progress({ step: 'write', done: ++finished, total: todo, eta: eta(0, todo - finished) });
      },
    };
    progress({ step: 'extract', done: 0, total: chunks.length, eta: eta(chunks.length, todo) });
    db.resetWriting();
    try {
      await run({
        book: { title: db.get('title'), goal }, chunks, totalChunks: chunks.length,
        models: { extract: model, plan: model, write: writer, verify: writer },
        weeks: params.weeks, daysPerWeek: params.daysPerWeek, minutes: params.minutes, lessonsToWrite: limit,
        store: this.lib.storeFor(id), signal, retryDelayMs: this.retryDelayMs, log() {},
        onEvent: (e) => { if (!signal.aborted) on[e.type](e); },
        onUsage: (cfg, u) => this.usage?.add(book, cfg, u),
      });
    } finally { db.resetWriting(); }
  }
}
