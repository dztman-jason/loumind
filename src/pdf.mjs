import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';

/** 调用 PDF/OCR 线程。空闲一会儿后自动结束线程以释放内存，下次使用时重新打开。 */
export class PdfTool {
  constructor({ idleMs = 60000 } = {}) { this.idleMs = idleMs; this.waiting = new Map(); this.seq = 0; }

  start() {
    // stdout/stderr 单独接管：MuPDF 会把字体等无关紧要的警告打到日志里
    const w = this.worker = new Worker(new URL('./pdf-worker.mjs', import.meta.url), {
      workerData: { threads: Number(process.env.OCR_THREADS) || Math.min(8, Math.max(1, availableParallelism() >> 1)) }, stdout: true, stderr: true,
    });
    w.stdout.resume(); w.stderr.resume();
    w.on('message', ({ id, result, error }) => {
      const p = this.waiting.get(id);
      this.waiting.delete(id);
      if (error === undefined) p?.resolve(result); else p?.reject(new Error(error));
      this.rest();
    });
    const died = (e) => { if (this.worker === w) this.drop(Object.assign(new Error(`读取页面的线程异常退出${e?.message ? `：${e.message}` : ''}`), { crashed: true })); };
    w.on('error', died);
    w.on('exit', () => died());
  }
  drop(e) {
    this.worker = null;
    clearTimeout(this.timer);
    const list = [...this.waiting.values()];
    this.waiting.clear();
    for (const p of list) p.reject(e);
  }
  rest() {
    clearTimeout(this.timer);
    if (!this.waiting.size) { this.timer = setTimeout(() => this.close(), this.idleMs); this.timer.unref(); }
  }
  call(action, args) {
    if (!this.worker) this.start();
    clearTimeout(this.timer);
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.waiting.set(id, { resolve, reject }); this.worker.postMessage({ id, action, args }); });
  }
  async close() {
    const w = this.worker;
    if (!w) return;
    this.drop(new Error('已停止'));
    await w.terminate();
  }

  // 每个请求都带上文件，由线程按需切换。这样同时看两本书时不会拿错页面
  open(file) { return this.call('open', { file }); }
  page(file, n, force = false) { return this.call('page', { file, n, force }); }
  image(file, n, side = 1600) { return this.call('image', { file, n, side }); }
  htmlPdf(parts) { return this.call('htmlPdf', parts); }
  /** 写着几个字的小图，用来检查模型能不能看图。 */
  card(text) { return this.call('card', { text }); }
  figure(file, n, box, rotate) { return this.call('figure', { file, n, box, rotate }); }
  /** 封面小图。不给 n 时自动取开头第一张不是空白的页，没有则返回 null。 */
  cover(file, n) { return this.call('cover', { file, n }); }
  thumb(data) { return this.call('thumb', { data }); }
  combine(items, out) { return this.call('combine', { items, out }); }
}
