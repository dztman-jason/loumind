import { readFileSync } from 'node:fs';
import path from 'node:path';

// PP-OCRv6 small：先检测文字行的位置，再逐行识别。输入为 { data: RGB 像素, w, h }。
const DIR = path.join(import.meta.dirname, '..', 'models', 'ocr');
const DET_SIDE = 1280; // 检测时的长边像素
const REC_H = 48;
const MAX_W = 3200;

/** 模型自带的字表：YAML 列表，每行一个字。 */
export function readDict(yml) {
  const list = yml.slice(yml.indexOf('character_dict:')).split('\n').slice(1).filter((l) => /^ {2}- /.test(l));
  return ['', ...list.map((l) => {
    const s = l.slice(4).replace(/\r$/, '');
    if (s[0] === "'") return s.slice(1, -1).replaceAll("''", "'");
    if (s[0] === '"') return JSON.parse(s.replace(/\\U([\da-f]{8})/gi, (_, x) => String.fromCodePoint(parseInt(x, 16))).replace(/\\x([\da-f]{2})/gi, '\\u00$1'));
    return s;
  }), ' '];
}

export async function createEngine({ threads = 4, dir = DIR } = {}) {
  const ort = await import('onnxruntime-web');
  ort.env.wasm.numThreads = threads;
  ort.env.logLevel = 'error';
  const load = (name) => ort.InferenceSession.create(readFileSync(path.join(dir, name)), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  const det = await load('det.onnx');
  const rec = await load('rec.onnx');
  const dict = readDict(readFileSync(path.join(dir, 'rec.yml'), 'utf8'));
  const infer = async (session, data, dims) => {
    const out = (await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', data, dims) }))[session.outputNames[0]];
    return { data: out.data, dims: out.dims };
  };

  async function detect(img) {
    const k = Math.min(1, DET_SIDE / Math.max(img.w, img.h));
    const w = Math.max(32, Math.round(img.w * k / 32) * 32), h = Math.max(32, Math.round(img.h * k / 32) * 32);
    const small = resize(img, w, h);
    const n = w * h, x = new Float32Array(n * 3);
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) x[c * n + i] = (small[i * 3 + 2 - c] / 255 - mean[c]) / std[c]; // 模型要求 BGR 顺序
    const { data } = await infer(det, x, [1, 3, h, w]);
    const sx = img.w / w, sy = img.h / h;
    return textRegions(data, w, h).map((r) => scaleRect(r, sx, sy));
  }

  async function readLine(img, r) {
    const w = Math.min(MAX_W, Math.max(16, Math.ceil(REC_H * r.w / r.h)));
    const crop = sample(img, r, w, REC_H);
    const n = w * REC_H, x = new Float32Array(n * 3);
    for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) x[c * n + i] = crop[i * 3 + 2 - c] / 127.5 - 1;
    const { data, dims: [, steps, classes] } = await infer(rec, x, [1, 3, REC_H, w]);
    if (classes !== dict.length) throw new Error('识别模型和字表不匹配');
    let text = '', sum = 0, count = 0, prev = 0;
    for (let t = 0; t < steps; t++) {
      let best = 0, p = -1;
      for (let j = t * classes, e = j + classes, k = 0; j < e; j++, k++) if (data[j] > p) { p = data[j]; best = k; }
      if (best && best !== prev) { text += dict[best]; sum += p; count++; }
      prev = best;
    }
    return { text: text.trim(), score: count ? sum / count : 0 };
  }

  /** 返回文字行：{ x0, y0, x1, y1, text, score, vertical? }，坐标已按整页倾斜角度校正。 */
  async function recognize(img) {
    const regions = await detect(img);
    const wide = regions.filter((r) => r.w > r.h * 3);
    const angles = wide.map((r) => r.a).sort((a, b) => a - b);
    const tilt = angles.length ? angles[angles.length >> 1] : 0;
    const cos = Math.cos(-tilt), sin = Math.sin(-tilt), mx = img.w / 2, my = img.h / 2;
    const lines = [];
    for (const r of regions) {
      const vertical = r.h > r.w * 1.8;
      const got = vertical ? await readColumn(img, r) : await readLine(img, r);
      if (!got.text || got.score < 0.5) continue;
      const cx = mx + (r.cx - mx) * cos - (r.cy - my) * sin, cy = my + (r.cx - mx) * sin + (r.cy - my) * cos;
      lines.push({ x0: cx - r.w / 2, y0: cy - r.h / 2, x1: cx + r.w / 2, y1: cy + r.h / 2, ...got, ...(vertical ? { vertical } : {}) });
    }
    return lines;
  }

  /** 竖排：把一列切成单字，横着排成一行再识别。切不准时改为整列转 90 度识别。 */
  async function readColumn(img, r) {
    const row = layColumn(img, r);
    const turned = { cx: r.cx, cy: r.cy, w: r.h, h: r.w, a: r.a + Math.PI / 2 };
    const a = await readLine(row, { cx: row.w / 2, cy: row.h / 2, w: row.w, h: row.h, a: 0 });
    if (a.score > 0.93) return a;
    const b = await readLine(img, turned);
    return b.score > a.score ? b : a;
  }

  return { recognize, detect, readLine, async close() { await det.release(); await rec.release(); } };
}

// ---------- 图像处理 ----------

/** 按面积平均缩小，避免细笔画丢失。 */
export function resize({ data, w, h }, W, H) {
  const out = new Uint8Array(W * H * 3);
  const xs = Array.from({ length: W }, (_, x) => [Math.floor(x * w / W), Math.max(Math.floor(x * w / W) + 1, Math.ceil((x + 1) * w / W))]);
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor(y * h / H), y1 = Math.min(h, Math.max(y0 + 1, Math.ceil((y + 1) * h / H)));
    for (let x = 0; x < W; x++) {
      const x0 = xs[x][0], x1 = Math.min(w, xs[x][1]);
      let r = 0, g = 0, b = 0;
      for (let v = y0; v < y1; v++) for (let u = x0, p = (v * w + x0) * 3; u < x1; u++, p += 3) { r += data[p]; g += data[p + 1]; b += data[p + 2]; }
      const n = (x1 - x0) * (y1 - y0), o = (y * W + x) * 3;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n;
    }
  }
  return out;
}

/** 从原图取出一个（可能倾斜的）矩形，缩放成 W×H。缩小时在每个像素内多次取样。 */
function sample({ data, w, h }, r, W, H) {
  const out = new Uint8Array(W * H * 3);
  const cos = Math.cos(r.a), sin = Math.sin(r.a);
  const n = Math.min(4, Math.max(1, Math.round(r.h / H)));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let R = 0, G = 0, B = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const dx = ((x + (i + 0.5) / n) / W - 0.5) * r.w, dy = ((y + (j + 0.5) / n) / H - 0.5) * r.h;
      const u = Math.min(w - 1.001, Math.max(0, r.cx + dx * cos - dy * sin - 0.5)), v = Math.min(h - 1.001, Math.max(0, r.cy + dx * sin + dy * cos - 0.5));
      const u0 = u | 0, v0 = v | 0, fu = u - u0, fv = v - v0;
      const p = (v0 * w + u0) * 3, q = p + w * 3;
      const a = (1 - fu) * (1 - fv), b = fu * (1 - fv), c = (1 - fu) * fv, d = fu * fv;
      R += data[p] * a + data[p + 3] * b + data[q] * c + data[q + 3] * d;
      G += data[p + 1] * a + data[p + 4] * b + data[q + 1] * c + data[q + 4] * d;
      B += data[p + 2] * a + data[p + 5] * b + data[q + 2] * c + data[q + 5] * d;
    }
    const o = (y * W + x) * 3, m = n * n;
    out[o] = R / m; out[o + 1] = G / m; out[o + 2] = B / m;
  }
  return out;
}

function layColumn(img, r) {
  const S = REC_H, H = Math.max(S, Math.round(S * r.h / r.w));
  const col = sample(img, r, S, H);
  const ink = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    let lo = 255, hi = 0, sum = 0;
    for (let x = 4; x < S - 4; x++) { const v = col[(y * S + x) * 3 + 1]; lo = Math.min(lo, v); hi = Math.max(hi, v); sum += v; }
    ink[y] = hi - sum / (S - 8) + (hi - lo) / 4;
  }
  // 从上到下，每次在一个字高附近找笔画最少的位置切开
  const cuts = [0];
  while (H - cuts.at(-1) > S * 1.2) {
    const y = cuts.at(-1);
    let best = y + S, low = Infinity;
    for (let i = Math.round(y + S * 0.7); i <= Math.min(H - 1, y + S * 1.1); i++) { const v = ink[i] + Math.abs(i - y - S * 0.9) * 0.3; if (v < low) { low = v; best = i; } }
    cuts.push(best);
  }
  cuts.push(H);
  const out = { w: (cuts.length - 1) * S, h: S, data: new Uint8Array((cuts.length - 1) * S * S * 3).fill(col[0]) };
  for (let i = 0; i + 1 < cuts.length; i++) {
    const n = Math.min(S, cuts[i + 1] - cuts[i]), top = (S - n) >> 1;
    for (let y = 0; y < n; y++) out.data.set(col.subarray((cuts[i] + y) * S * 3, (cuts[i] + y + 1) * S * 3), ((top + y) * out.w + i * S) * 3);
  }
  return out;
}

const scaleRect = (r, sx, sy) => {
  const c = Math.abs(Math.cos(r.a)), s = Math.abs(Math.sin(r.a));
  return { cx: r.cx * sx, cy: r.cy * sy, w: r.w * (c * sx + s * sy), h: r.h * (c * sy + s * sx), a: r.a };
};

/** 从文字概率图中找出连通区域，取最小外接矩形并向外扩一点。 */
export function textRegions(prob, w, h, { thresh = 0.2, boxThresh = 0.45, unclip = 1.4 } = {}) {
  const seen = new Uint8Array(w * h), stack = new Int32Array(w * h), out = [];
  for (let s = 0; s < w * h; s++) {
    if (seen[s] || prob[s] <= thresh) continue;
    let top = 0, count = 0, sum = 0;
    const left = new Map(), right = new Map(); // 每一行的最左、最右点足够求外接矩形
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top], x = p % w, y = (p - x) / w;
      count++; sum += prob[p];
      if (!(left.get(y) <= x)) left.set(y, x);
      if (!(right.get(y) >= x)) right.set(y, x);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy, q = Y * w + X;
        if (X >= 0 && X < w && Y >= 0 && Y < h && !seen[q] && prob[q] > thresh) { seen[q] = 1; stack[top++] = q; }
      }
    }
    if (count < 10 || sum / count < boxThresh) continue;
    const pts = [];
    for (const [y, x] of left) pts.push([x, y], [x, y + 1]);
    for (const [y, x] of right) pts.push([x + 1, y], [x + 1, y + 1]);
    const r = minRect(pts);
    if (Math.min(r.w, r.h) < 3) continue;
    const d = r.w * r.h * unclip / (2 * (r.w + r.h));
    out.push({ ...r, w: r.w + 2 * d, h: r.h + 2 * d });
  }
  return out;
}

/** 最小外接矩形，角度取 ±45° 以内。 */
export function minRect(pts) {
  const p = pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => { const s = []; for (const q of list) { while (s.length > 1 && cross(s.at(-2), s.at(-1), q) <= 0) s.pop(); s.push(q); } s.pop(); return s; };
  const hull = [...half(p), ...half([...p].reverse())];
  let best;
  for (let i = 0; i < hull.length; i++) {
    const [x0, y0] = hull[i], [x1, y1] = hull[(i + 1) % hull.length];
    const a = Math.atan2(y1 - y0, x1 - x0), c = Math.cos(a), s = Math.sin(a);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of hull) { const u = x * c + y * s, v = y * c - x * s; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const W = u1 - u0, H = v1 - v0;
    if (!best || W * H < best.w * best.h - 1e-6) { const u = (u0 + u1) / 2, v = (v0 + v1) / 2; best = { cx: u * c - v * s, cy: u * s + v * c, w: W, h: H, a }; }
  }
  while (best.a > Math.PI / 4) best = { ...best, a: best.a - Math.PI / 2, w: best.h, h: best.w };
  while (best.a <= -Math.PI / 4) best = { ...best, a: best.a + Math.PI / 2, w: best.h, h: best.w };
  return best;
}
