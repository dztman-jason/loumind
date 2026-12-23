import { parseFigure } from '../public/figure.js';
// 把一页里带坐标的文字行整理成段落。行：{ x0, y0, x1, y1, text, size?, vertical? }，原点在左上角。
const CJK = /[　-鿿豈-﫿＀-￯“”‘’…—]/;
const END = /[。！？!?：:；;…”’」』）)]$|[a-z\d]\.$/i;
export const squash = (s) => s.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
const median = (list) => { const s = [...list].sort((a, b) => a - b); return s[s.length >> 1] ?? 0; };
const height = (l) => l.size ?? l.y1 - l.y0;

const join = (a, b) => {
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b;
  return CJK.test(a.at(-1)) || CJK.test(b[0]) ? a + b : `${a} ${b}`;
};

/** 竖排页转成等价的横排坐标：从右到左的列，变成从上到下的行。 */
function turn(lines) {
  const n = lines.reduce((a, l) => a + l.text.length, 0), v = lines.filter((l) => l.vertical).reduce((a, l) => a + l.text.length, 0);
  if (v <= n / 2) return lines;
  return lines.filter((l) => l.vertical).map((l) => ({ ...l, x0: l.y0, x1: l.y1, y0: -l.x1, y1: -l.x0 }));
}

/** 按分栏排出阅读顺序。跨栏的行（如大标题）把页面分成上下几段。 */
function columns(lines) {
  if (lines.length < 8) return [lines];
  const x0 = Math.min(...lines.map((l) => l.x0)), x1 = Math.max(...lines.map((l) => l.x1)), W = x1 - x0;
  let best;
  for (let g = x0 + W * 0.3; g <= x0 + W * 0.7; g += W * 0.01) {
    const L = lines.filter((l) => l.x1 <= g), R = lines.filter((l) => l.x0 >= g), over = lines.length - L.length - R.length;
    const wide = (a) => median(a.map((l) => l.x1 - l.x0)) > W * 0.2;
    if (L.length < 4 || R.length < 4 || over > lines.length * 0.25 || !wide(L) || !wide(R)) continue;
    if (!best || over < best.over) best = { g, over };
  }
  if (!best) return [lines];
  const span = lines.filter((l) => l.x0 < best.g && l.x1 > best.g).sort((a, b) => a.y0 - b.y0);
  const mid = (l) => (l.y0 + l.y1) / 2, out = [];
  let top = -Infinity;
  for (const s of [...span, null]) {
    const part = lines.filter((l) => !span.includes(l) && mid(l) > top && (!s || mid(l) <= mid(s)));
    out.push(part.filter((l) => l.x1 <= best.g), part.filter((l) => l.x0 >= best.g));
    if (s) { out.push([s]); top = mid(s); }
  }
  return out.filter((c) => c.length);
}

/** 同一行被拆成几段时拼回一行。 */
function rows(lines) {
  const out = [];
  for (const l of [...lines].sort((a, b) => a.y0 + a.y1 - b.y0 - b.y1)) {
    const r = out.findLast((o) => Math.min(o.y1, l.y1) - Math.max(o.y0, l.y0) > 0.5 * Math.min(o.y1 - o.y0, l.y1 - l.y0));
    if (r) { r.parts.push(l); r.y0 = Math.min(r.y0, l.y0); r.y1 = Math.max(r.y1, l.y1); } else out.push({ y0: l.y0, y1: l.y1, parts: [l] });
  }
  return out.map(({ y0, y1, parts }) => {
    parts.sort((a, b) => a.x0 - b.x0);
    let text = '';
    for (const [i, p] of parts.entries()) text += (i && p.x0 - parts[i - 1].x1 > 0.3 * height(p) ? ' ' : '') + p.text;
    return { x0: parts[0].x0, x1: Math.max(...parts.map((p) => p.x1)), y0, y1, size: Math.max(...parts.map(height)), text: text.trim() };
  }).filter((r) => r.text);
}

/** 返回 [{ text, size }]。 */
export function paragraphs(lines) {
  const out = [];
  for (const col of columns(turn(lines))) {
    const rs = rows(col);
    const left = Math.min(...rs.map((r) => r.x0)), right = Math.max(...rs.map((r) => r.x1));
    const pitch = median(rs.slice(1).map((r, i) => r.y0 - rs[i].y0));
    for (const [i, r] of rs.entries()) {
      const p = rs[i - 1];
      const unit = r.size;
      const cjk = p && CJK.test(p.text);
      const fresh = !p
        || Math.abs(r.size - p.size) > 0.3 * Math.min(r.size, p.size)
        || r.y0 - p.y0 > pitch * 1.45
        || (r.x0 - left > unit * 1.2 && r.x0 - p.x0 > unit * 0.8)
        || right - p.x1 > (cjk ? unit * 2.5 : (right - left) * 0.3);
      if (fresh) out.push({ text: r.text, size: r.size }); else out.at(-1).text = join(out.at(-1).text, r.text);
    }
  }
  return out;
}

const PAGE_NO = /^[\s\-–—·.|/第页頁共]*(?:\d{1,4}|[ivxlc]{1,7})[\s\-–—·.|/第页頁共\d]*$/i;

/** 去掉页码，以及在多页的页眉页脚处重复出现的文字。 */
function trimEdges(pages) {
  const edge = (p, l) => !l.vertical && (l.y1 < p.h * 0.12 || l.y0 > p.h * 0.88);
  const key = (l) => squash(l.text).replace(/\d+/g, '');
  const seen = new Map();
  for (const p of pages) for (const k of new Set(p.lines.filter((l) => edge(p, l)).map(key))) if (k) seen.set(k, (seen.get(k) ?? 0) + 1);
  return pages.map((p) => {
    const body = median(p.lines.map(height));
    return { ...p, lines: p.lines.filter((l) => !edge(p, l) || !(PAGE_NO.test(l.text) || (seen.get(key(l)) >= 3 && height(l) < body * 1.35))) };
  });
}

export const alike = (a, b) => {
  if (!a || !b || Math.abs(a.length - b.length) > 6) return a === b;
  const n = [...a].filter((c) => b.includes(c)).length;
  return n / Math.max(a.length, b.length) >= 0.75;
};

/** 这一页上被当作页眉、页脚、页码去掉的文字。pages 要带上前后几页，才看得出哪些是重复的。 */
export function edgeLines(pages, n) {
  const p = pages.find((x) => x.n === n), kept = new Set(trimEdges(pages).find((x) => x.n === n)?.lines);
  return p ? p.lines.filter((l) => !kept.has(l)).map((l) => l.text) : [];
}
export const pageHeads = (text) => [...text.matchAll(/^#+\s+(.+)$/gm)].map((m) => m[1].trim());

/** 有些 PDF 的连字和标题字距会读成 “fl ow”“TA B L E 1. 4”，接回去。 */
export const mend = (s) => s
  .replace(/(?<!\w|\b[WwHh]i-)(ffi|ffl|fi|fl) (?=[a-z])/g, '$1')
  .replace(/(?<!\w)([A-Za-z]+(?:ffi|ffl|fl|fi)) (?=[a-z])/g, (m, w) => (/^(?:wi|hi|sci|lo)fi$/i.test(w) ? m : w))
  .replace(/\bTA B L E ?(\d) ?([.\-–]) ?(\d)(?: ?(\d))?(?: {2,}|(?=\s|$))/g, (m, a, dot, b, c) => `TABLE ${a}${dot}${b}${c ?? ''} `).replace(/(TABLE \d[.\-–]\d+) {2,}/g, '$1 ');

/**
 * 整本书各页的文字。页：{ n, kind, h, lines }；marks：[{ page, title }] 是文件自带目录或合并时的文件名。
 * 每页返回一段文本：一行一段，标题以“# ”开头。
 */
export function composePages(pages, marks = []) {
  pages = trimEdges(pages);
  const texts = pages.map((p) => paragraphs(p.lines));
  const weight = new Map(); // 正文字号：按字数加权
  for (const p of texts.flat()) { const s = Math.round(p.size); weight.set(s, (weight.get(s) ?? 0) + p.text.length); }
  const body = [...weight].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const title = (p) => p.size > body * 1.4 && p.text.length >= 2 && p.text.length <= 40 && !/[。，；,;]$/.test(p.text) && /\p{L}/u.test(p.text);
  const guess = !marks.length && texts.flat().filter(title).length <= Math.max(3, pages.length * 0.7);
  return pages.map((p, i) => {
    const list = texts[i].map((x) => ({ text: mend(x.text.replace(/^#+\s/, '')), head: guess && title(x) }));
    let at = 0;
    for (const m of marks.filter((x) => x.page === p.n)) {
      const hit = list.findIndex((x, j) => j >= at && !x.head && alike(squash(x.text), squash(m.title)));
      if (hit >= 0) { list[hit] = { text: m.title, head: true }; at = hit + 1; } else list.splice(at++, 0, { text: m.title, head: true });
    }
    return list.map((x) => (x.head ? '# ' : '') + x.text).join('\n');
  });
}

/** 目录页：大部分行以页码结尾。这样的页不编入课程。 */
export function isToc(text) {
  const lines = text.split('\n').filter(Boolean);
  return lines.length >= 5 && lines.filter((l) => /(?:[.…·。・\s]{2,}|\s)\(?\d{1,4}\)?$/.test(l)).length >= lines.length * 0.6;
}

/** 把各页接成全书文本，被翻页切断的段落接回去。 */
export function joinPages(texts) {
  const out = [];
  let open = false; // 上一页最后一段可能还没完
  for (const t of texts) {
    if (isToc(t)) continue;
    const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (open && !/^(?:#{1,2}\s|\|)/.test(lines[0]) && !parseFigure(lines[0])) out[out.length - 1] = join(out.at(-1), lines.shift());
    out.push(...lines);
    const last = out.at(-1);
    open = last.length > 15 && !END.test(last) && !/^[#|]/.test(last) && !parseFigure(last);
  }
  return out.join('\n');
}
