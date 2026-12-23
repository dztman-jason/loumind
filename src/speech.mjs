import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { UserError } from './library.mjs';
import { speakable, spoken } from './speech-text.mjs';

// sid 是 Kokoro v1.1 的声音编号
const VOICES = { f1: 22, f2: 3, f3: 52, f4: 42, m1: 62, m2: 58, m3: 94, m4: 82, e1: 0, e2: 1, e3: 2 };
const SPEEDS = [1, 1.5, 2];
const MAX_TEXT = 400, CACHE = 500 * 1048576;

/** 朗读：在单独的线程里一句一句生成语音。模型约占 1.5 GB 内存，闲置一会儿后结束线程来释放。读过的句子存在 data/speech，超过上限时删掉最久没用的。 */
export class Speech {
  constructor(dataDir, { modelDir = path.join(import.meta.dirname, '..', 'models', 'tts'), worker = new URL('./speech-worker.mjs', import.meta.url), idleMs = 600000, cacheBytes = CACHE } = {}) {
    Object.assign(this, { modelDir, worker, idleMs, cacheBytes, dir: path.join(dataDir, 'speech'), queue: [], current: null, thread: null });
    this.ready = existsSync(path.join(modelDir, 'model.onnx'));
    if (!this.ready) return;
    mkdirSync(this.dir, { recursive: true });
    this.size = readdirSync(this.dir).reduce((a, f) => a + statSync(path.join(this.dir, f)).size, 0);
  }
  /** 没有安装语音模型时为 null，网页不显示朗读按钮。 */
  info() { return this.ready ? { voices: Object.keys(VOICES) } : null; }

  /** 返回 WAV。signal 中止时，还没轮到的就不再生成。 */
  async say({ text, voice, speed }, signal) {
    if (!this.ready) throw new UserError('没有安装语音模型', 409);
    text = String(text ?? '').trim();
    speed = Number(speed) || 1;
    if (!text || text.length > MAX_TEXT || !Object.hasOwn(VOICES, voice) || !SPEEDS.includes(speed)) throw new UserError('请求格式错误');
    if (!speakable(text)) throw new UserError('目前只能朗读中文和英文');
    const say = spoken(text);
    if (!/[\p{L}\p{N}]/u.test(say)) throw new UserError('这句没有可以朗读的文字');
    const file = path.join(this.dir, `${createHash('sha256').update(JSON.stringify([say, VOICES[voice], speed])).digest('hex').slice(0, 32)}.wav`);
    if (existsSync(file)) { const now = new Date(); utimesSync(file, now, now); return readFileSync(file); }
    return new Promise((resolve, reject) => {
      this.used = Date.now();
      const waiter = { resolve, reject };
      let job = [this.current, ...this.queue].find((j) => j?.file === file);
      if (!job) this.queue.push(job = { file, args: { text: say, sid: VOICES[voice], speed }, waiters: [] });
      job.waiters.push(waiter);
      signal?.addEventListener('abort', () => {
        job.waiters = job.waiters.filter((w) => w !== waiter);
        if (!job.waiters.length) this.queue = this.queue.filter((j) => j !== job);
        reject(new UserError('已停止'));
      }, { once: true });
      this.#next();
    });
  }

  /** 有人在听时先不做识别等重活，免得声音断断续续。最多等一分钟，所以识别只是变慢，不会停住。 */
  async idle(signal, { quietMs = 15000, maxMs = 60000 } = {}) {
    const start = Date.now();
    while (!signal?.aborted && !this.closed && this.used && Date.now() - start < maxMs && (this.current || Date.now() - this.used < quietMs)) await sleep(Math.min(500, quietMs));
  }

  #next() {
    if (this.current || !this.queue.length || this.closed) return;
    clearTimeout(this.timer);
    if (!this.thread) this.#start();
    this.current = this.queue.shift();
    this.thread.postMessage(this.current.args);
  }
  #start() {
    const t = this.thread = new Worker(this.worker, { workerData: { dir: this.modelDir, threads: Number(process.env.TTS_THREADS) || Math.min(8, Math.max(1, availableParallelism() >> 1)) }, stdout: true, stderr: true });
    t.stdout.resume(); t.stderr.resume();
    t.on('message', ({ audio, error }) => {
      const j = this.current;
      this.current = null;
      if (error) { console.error(`朗读失败：${error}`); j.waiters.forEach((w) => w.reject(new UserError('这句没有读成功', 500))); } else {
        const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
        try { this.#keep(j.file, data); } catch (e) { console.error(e); } // 磁盘写不进去也能听
        j.waiters.forEach((w) => w.resolve(data));
      }
      if (this.queue.length) this.#next(); else { this.timer = setTimeout(() => this.#stop(), this.idleMs); this.timer.unref(); }
    });
    const died = (e) => {
      if (this.thread !== t) return;
      if (e) console.error('朗读线程出错：', e.message ?? e);
      this.thread = null;
      const list = [this.current, ...this.queue].filter(Boolean);
      this.current = null; this.queue = [];
      for (const j of list) j.waiters.forEach((w) => w.reject(new UserError('朗读程序没有启动成功，请查看日志', 500)));
    };
    t.on('error', died);
    t.on('exit', () => died());
  }
  #keep(file, data) {
    writeFileSync(file, data);
    this.size += data.length;
    if (this.size <= this.cacheBytes) return;
    const all = readdirSync(this.dir).map((f) => { const p = path.join(this.dir, f), s = statSync(p); return { p, at: s.mtimeMs, size: s.size }; }).sort((a, b) => a.at - b.at);
    for (const x of all) { if (this.size <= this.cacheBytes * 0.8) break; if (x.p !== file) { rmSync(x.p, { force: true }); this.size -= x.size; } }
  }
  async #stop() { const t = this.thread; this.thread = null; await t?.terminate(); }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const j of [this.current, ...this.queue].filter(Boolean)) j.waiters.forEach((w) => w.reject(new UserError('已停止')));
    this.current = null; this.queue = [];
    await this.#stop();
  }
}
