// 朗读：把页面上的正文分成句子，一句一句取声音、播放，并提前准备后面的句子。界面文字在 app.js 里。

const CJK = /[㐀-鿿]/g;
const cjk = (s) => (s.match(CJK) ?? []).length;
const solid = (s) => s.replace(/\s/g, '').length;
/** 大约有多长：一个汉字算 1，外文三个字母算 1。 */
export const weight = (s) => cjk(s) + (solid(s) - cjk(s)) / 3;
export const isChinese = (s) => cjk(s) > solid(s) * 0.2;

/** 一段文字 → 每句的起止位置 [[a, b], …]。太短的并到下一句，太长的在逗号处断开。 */
export function sentences(text, max = 70) {
  const cut = (s, re) => [...s.matchAll(re)].map((m) => m.index + m[0].length);
  const ends = [...new Set([...cut(text, /[。！？!?；;…]+[”’"'）)》」]*|\.[”’"')]*(?=\s)|\n/g), text.length])];
  const out = [];
  let from = 0;
  const push = (a, b) => {
    const part = text.slice(a, b);
    if (weight(part) > max) { // 找离中间最近的逗号；没有逗号就在空格处或直接断开
      const mid = part.length / 2, near = (list) => list.filter((x) => x > 4 && x < part.length - 4).sort((x, y) => Math.abs(x - mid) - Math.abs(y - mid))[0];
      const at = near(cut(part, /[，,：:、]/g)) ?? near(cut(part, /\s/g)) ?? Math.floor(mid);
      push(a, a + at); push(a + at, b);
      return;
    }
    const lead = part.length - part.trimStart().length, end = a + part.trimEnd().length;
    if (end > a + lead && /[\p{L}\p{N}]/u.test(part)) out.push([a + lead, end]);
  };
  for (const end of ends) {
    if (text[end - 1] !== '\n' && end < text.length && weight(text.slice(from, end)) < 5) continue;
    push(from, end);
    from = end;
  }
  return out;
}

/** 原书里听起来没有意义的段落：程序、公式和图里零散的文字。 */
export function noise(text, chinese) {
  const n = solid(text), c = cjk(text);
  if (!n) return true;
  if (!chinese) return (text.match(/\p{L}/gu) ?? []).length < n * 0.5;
  return c < 2 || c < (text.match(/[A-Za-z0-9]+/g) ?? []).length; // 程序和引脚名里，英文词和数字比汉字多
}

const SKIP = '.ann, .cite, pre, table, figure, button';
const BLOCK = 'p, li, h1, h2, h3, h4, blockquote';
/** 正文 → [{ text, range }]。original 表示原书，会略过零散文字；讲义只略过程序、表格和图片。 */
export function collect(root, original) {
  const blocks = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (x) => (x.nodeType === 1 ? (x.matches(SKIP) ? NodeFilter.FILTER_REJECT : x.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT));
  while (w.nextNode()) {
    const x = w.currentNode, box = (x.nodeType === 1 ? x : x.parentElement).closest(BLOCK);
    if (!box || !root.contains(box)) continue;
    if (blocks.at(-1)?.box !== box) blocks.push({ box, text: '', nodes: [] });
    const b = blocks.at(-1);
    if (x.nodeType === 1) b.text += '\n'; else { b.nodes.push([x, b.text.length]); b.text += x.data; }
  }
  const chinese = isChinese(blocks.map((b) => b.text).join(''));
  const out = [];
  for (const { box, text, nodes } of blocks) {
    if (original && !/^H\d$/.test(box.tagName) && noise(text, chinese)) continue;
    const at = (pos, end) => { const [n, from] = nodes.findLast(([, f]) => (end ? f < pos : f <= pos)); return [n, Math.min(n.length, pos - from)]; };
    for (const [a, b] of sentences(text)) {
      const range = document.createRange();
      range.setStart(...at(a, false));
      range.setEnd(...at(b, true));
      out.push({ text: text.slice(a, b), range });
    }
  }
  return out;
}

/** 生成时的语速：2 倍以上按 2 倍生成再加快播放，生成的时间短一半，才跟得上。 */
export const baseSpeed = (rate) => (rate >= 2 ? 2 : rate >= 1.5 ? 1.5 : 1);

/**
 * 播放器。load(text, voice, speed, signal) 返回一段声音的 Blob；change() 在状态变化时调用；end() 在读完最后一句后调用。
 * 一直用同一个 audio 元素：浏览器只允许用户点过的元素自动接着播放。
 */
export class Player {
  constructor({ load, change, end, fail, audio = new Audio() }) {
    Object.assign(this, { load, change, end, fail, audio, list: [], i: 0, rate: 1, voice: null, on: false, playing: false, waiting: false, cache: new Map(), turn: 0 });
    audio.addEventListener('ended', () => { if (this.on) this.#next(); });
    audio.addEventListener('pause', () => { if (this.on && this.playing && !audio.ended && !this.waiting) { this.playing = false; change(); } }); // 来电、拔耳机等
    audio.addEventListener('play', () => { if (this.on && !this.playing) { this.playing = true; change(); } });
  }
  /** 换一篇，从第 i 句开始读。 */
  start(list, i = 0) {
    this.#clear();
    this.list = list;
    this.on = true;
    return this.go(Math.max(0, Math.min(i, list.length - 1)));
  }
  async go(i) {
    if (!this.on || i < 0 || i >= this.list.length) return;
    const turn = ++this.turn;
    this.i = i;
    this.playing = this.waiting = true;
    this.audio.pause();
    this.change();
    // 跳走后，前后太远的不再需要
    for (const k of [...this.cache.keys()]) if (k < i - 1 || k > i + 12) this.#drop(k);
    try {
      const url = await this.#get(i).url;
      if (turn !== this.turn) return;
      this.audio.src = url;
      this.audio.defaultPlaybackRate = this.audio.playbackRate = this.rate / baseSpeed(this.rate);
      this.waiting = false;
      this.change();
      this.#ahead();
      if (this.playing) await this.audio.play();
    } catch (e) {
      if (turn !== this.turn || !this.on || e.name === 'AbortError') return;
      this.waiting = false;
      if (e.skip) { this.#next(); return; } // 这一句没有能读的文字
      this.playing = false;
      this.change();
      this.fail(e);
    }
  }
  #next() { if (this.i + 1 < this.list.length) this.go(this.i + 1); else { this.playing = false; this.change(); this.end(); } }
  toggle() {
    if (this.playing) { this.playing = false; this.audio.pause(); } else if (this.waiting) this.playing = true; else if (this.audio.src && !this.audio.ended && !this.audio.error) { this.playing = true; this.audio.play().catch(() => {}); } else { this.go(this.i); return; }
    this.change();
  }
  /** 改速度或声音。需要换声音时，当前这句从头读。 */
  set({ rate = this.rate, voice = this.voice }) {
    const again = voice !== this.voice || baseSpeed(rate) !== baseSpeed(this.rate), was = this.playing;
    this.rate = rate;
    this.voice = voice;
    if (!this.on || !again) { this.audio.playbackRate = this.audio.defaultPlaybackRate = rate / baseSpeed(rate); return; }
    this.#clear();
    if (was) this.go(this.i); else this.audio.removeAttribute('src');
  }
  stop() { this.on = this.playing = this.waiting = false; this.turn++; this.audio.pause(); this.audio.removeAttribute('src'); this.#clear(); this.list = []; this.change(); }

  #get(i) {
    let c = this.cache.get(i);
    if (!c) {
      const abort = new AbortController();
      c = { abort, done: false, url: this.load(this.list[i].text, this.voice, baseSpeed(this.rate), abort.signal).then((b) => { c.done = true; return (c.blob = URL.createObjectURL(b)); }) };
      c.url.catch(() => { c.done = true; if (this.cache.get(i) === c) this.cache.delete(i); });
      this.cache.set(i, c);
    }
    return c;
  }
  /** 提前准备后面大约 40 秒要读的内容，同时最多两句。 */
  #ahead() {
    const turn = this.turn;
    let need = 40 * this.rate * 5, busy = 0;
    for (let k = this.i + 1; k < this.list.length && k <= this.i + 12 && need > 0 && busy < 2; k++) {
      const c = this.#get(k);
      need -= weight(this.list[k].text);
      if (!c.done) { busy++; c.url.then(() => { if (turn === this.turn) this.#ahead(); }, () => {}); }
    }
  }
  #drop(k) { const c = this.cache.get(k); this.cache.delete(k); c.abort.abort(); if (c.blob) URL.revokeObjectURL(c.blob); }
  #clear() { for (const k of [...this.cache.keys()]) this.#drop(k); }
}
