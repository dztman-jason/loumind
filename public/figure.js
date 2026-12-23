// 原页截图在文字里的写法，单独一行：![说明](crop:页码:左-上-右-下-旋转)
// 位置是占页面宽高的千分比，旋转是顺时针角度。图片不另存，显示时从原页现截。网页和服务器共用。

const LINE = /^!\[([^\]]*)\]\(crop:(\d+):(\d{1,4}-\d{1,4}-\d{1,4}-\d{1,4}-(?:0|90|180|270))\)$/;

export function parseFigure(line) {
  const m = line.trim().match(LINE);
  return m && { caption: m[1], page: Number(m[2]), spec: m[3] };
}
export const figureLine = ({ caption = '', page, spec }) => `![${caption.replace(/[[\]]/g, (c) => (c === '[' ? '（' : '）')).replace(/\s+/g, ' ').trim().slice(0, 100)}](crop:${page}:${spec})`;
/** 交给模型的文字：只留图的说明。 */
export const figuresAsText = (text) => text.split('\n').map((l) => { const f = parseFigure(l); return f ? (f.caption ? `（此处有图：${f.caption}）` : '（此处有一幅图）') : l; }).join('\n');

// 表格写成连续几行 Markdown：| a | b |，第二行是 | --- | --- |
/** 一行里的各格。\\| 是格子里的竖线。 */
export const tableCells = (line) => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replaceAll('\\|', '|'));
const divider = (line) => /^\|(?:\s*:?-{2,}:?\s*\|)+$/.test(line?.trim() ?? '');
/** 把文字行分成普通行和表格：{ line } 或 { rows, text }。 */
export function withTables(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('|') || !divider(lines[i + 1])) { out.push({ line: lines[i] }); continue; }
    const from = i;
    for (i += 2; lines[i]?.trim().startsWith('|') && !divider(lines[i + 1]);) i++;
    const part = lines.slice(from, i--);
    out.push({ rows: part.filter((_, k) => k !== 1).map(tableCells), text: part.join('\n') });
  }
  return out;
}

const norm = (s) => s.replace(/^#+\s/, '').replace(/\s/g, '');
/** s 能不能完全由这些片段拼成。 */
function madeOf(s, parts) {
  const ok = [true];
  for (let i = 0; i < s.length; i++) if (ok[i]) for (const p of parts) if (p && s.startsWith(p, i)) ok[i + p.length] = true;
  return !!ok[s.length];
}
/**
 * 用图片代替框内识别出的文字：整段都来自框内的才去掉，正文里碰巧相同的字不动。
 * lines：识别出的每一行 { text, inside, above }，above 表示在框的上方。返回新文字。
 */
export function replaceInside(text, lines, figure) {
  const list = text.split('\n'), pick = (k) => lines.filter(k).map((l) => norm(l.text));
  const inside = pick((l) => l.inside), outside = pick((l) => !l.inside), above = pick((l) => l.above).filter((t) => t.length > 3);
  // 框内框外都有的字（null）分不清是哪一处：前后都是框内文字时才去掉
  const drop = list.map((l) => { const s = norm(l); return !s || parseFigure(l) || !madeOf(s, inside) ? false : madeOf(s, outside) ? null : true; });
  for (let i = 0; i < drop.length; i++) if (drop[i] === null) {
    let j = i;
    while (drop[j] === null) j++;
    drop.fill(drop[i - 1] === true && drop[j] === true, i, j);
  }
  let at = drop.indexOf(true);
  if (at < 0) at = list.findLastIndex((l) => above.some((t) => norm(l).includes(t))) + 1;
  return [...list.slice(0, at), figure, ...list.slice(at).filter((l, i) => !drop[at + i])].join('\n').trim();
}
