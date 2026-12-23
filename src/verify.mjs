import { simplify } from './hans.mjs';

// 讲义核查：模型负责为每条说法找原文依据，来源编号由程序按依据所在的片段确定。
const CITES = /(?:\s*\[C\d{3,}(?:\s*[,，、]\s*C\d{3,})*\])+/g;
const CHECKED = ['讲解', '例子', '练习', '小结'];

// 模型常把繁体原文摘成简体，统一成简体再比对
export const norm = (s) => simplify(s.normalize('NFKC')).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** 引文是否在原文中；模型常用省略号跳着摘抄，各段按顺序都出现才算。 */
export function quoteFound(quote, source) {
  const src = norm(source);
  const parts = quote.split(/…+|\.{3,}/).map(norm).filter(Boolean);
  if (parts.join('').length < 6) return false;
  let from = 0;
  return parts.every((p) => {
    const i = src.indexOf(p, from);
    from = i + p.length;
    return i >= 0;
  });
}

/** 依据所在的片段编号。先整句匹配，抄错个别字时退而匹配连续 10 个字。 */
export function locate(evidence, chunks) {
  const exact = chunks.filter((c) => quoteFound(evidence, c.text)).map((c) => c.id);
  if (exact.length) return exact;
  const q = norm(evidence);
  for (let i = 0; i + 10 <= q.length; i++) {
    const hit = chunks.filter((c) => norm(c.text).includes(q.slice(i, i + 10))).map((c) => c.id);
    if (hit.length) return hit;
  }
  return [];
}

/** 把讲义拆成待核查的说法，每条通常以来源编号结尾。学习目标不是事实陈述，只去掉其中的编号。 */
export function splitUnits(md) {
  const lines = md.split('\n');
  const units = [];
  let section = '';
  lines.forEach((line, row) => {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { section = h[1]; return; }
    if (section === '学习目标') { lines[row] = line.replace(CITES, ''); return; }
    if (!CHECKED.includes(section) || /^#/.test(line)) return;
    const add = (from, to, citeEnd) => {
      const raw = line.slice(from, to);
      const start = from + raw.match(/^[\s。；，、：:.]*(?:(?:[-*+>]|\d+[.、])\s+)*/)[0].length;
      const text = line.slice(start, to);
      const cites = line.slice(to, citeEnd);
      // 没有编号的短句、练习题干多为过渡或假设情境，不必核查
      if (!text || (!cites && (norm(text).length < 15 || section === '练习'))) return;
      units.push({ n: units.length + 1, row, start, end: to, citeEnd, section, text, ids: cites.match(/C\d{3,}/g) ?? [] });
    };
    let pos = 0;
    for (const m of line.matchAll(CITES)) { add(pos, m.index, m.index + m[0].length); pos = m.index + m[0].length; }
    add(pos, line.length, line.length);
  });
  return { lines, units };
}

export const MARK = '（补充说明，非原书内容）';

/** 按核查结果改写讲义，返回新讲义和改动记录。 */
export function applyVerdicts({ lines, units }, verdicts, chunks) {
  const out = [...lines];
  const log = [];
  for (const u of [...units].reverse()) {
    const v = verdicts.get(u.n);
    if (!v) { log.unshift({ kind: '未核实', u, note: '核查没有返回结果' }); continue; }
    const found = [...new Set(v.evidence.flatMap((e) => { const ids = locate(e, chunks); const kept = ids.filter((x) => u.ids.includes(x)); return kept.length ? kept : ids.slice(0, 1); }))];
    let text = u.text;
    let ids = u.ids;
    let mark = '';
    // 模型会把清单里的“（练习）”等标记抄进改写结果
    let fix = v.fix.replace(CITES, '').trim().replace(/^（(?:讲解|例子|练习|小结)）\s*/, '');
    const label = u.text.match(/^\*\*([^*]+)\*\*/);
    if (label && fix.startsWith(label[1])) fix = label[0] + fix.slice(label[1].length);
    // 原稿没有加粗小标题时，去掉模型擅自加上的
    if (!u.text.startsWith('**')) fix = fix.replace(/^\*\*[^*]+\*\*\s*[：:]\s*/, '');
    if (v.verdict === 'teaching') {
      if (u.ids.length && found.length) ids = found;
    } else if (v.verdict === 'supported') {
      if (found.length) { if (u.ids.length) ids = found; }
      else { log.unshift({ kind: '未核实', u, note: '模型认为有依据，但给出的依据在原文中找不到' }); continue; }
    } else if (fix && found.length) { text = fix; ids = found; }
    else { mark = MARK; ids = []; }
    const same = text === u.text && !mark && [...ids].sort().join() === [...u.ids].sort().join();
    if (same) { log.unshift({ kind: '通过', u }); continue; }
    const line = out[u.row];
    // 改写后的句子如自带句末标点，避免与后文标点重复
    const rest = line.slice(u.citeEnd);
    if (text !== u.text && /^[。！？；]/.test(rest)) text = text.replace(/[。！？；]+$/, '');
    const after = `${text}${mark}${ids.length ? ' ' + ids.map((i) => `[${i}]`).join('') : ''}`;
    out[u.row] = line.slice(0, u.start) + after + rest;
    log.unshift({ kind: mark ? '标为补充' : text !== u.text ? '改写内容' : '改正编号', u, after, note: v.problem, evidence: v.evidence });
  }
  return { md: out.join('\n'), log };
}

export function verifyLogMd(n, title, log) {
  const count = (k) => log.filter((x) => x.kind === k).length;
  const changed = log.filter((x) => x.kind !== '通过');
  return `# 第 ${n} 课核查记录：${title}

共 ${log.length} 条说法：通过 ${count('通过')}，改正编号 ${count('改正编号')}，改写内容 ${count('改写内容')}，标为补充 ${count('标为补充')}，未核实 ${count('未核实')}

${changed.map((x) => `## ${x.kind}

- 原稿：${x.u.text} ${x.u.ids.join('、')}${x.after ? `\n- 改为：${x.after}` : ''}${x.note ? `\n- 说明：${x.note}` : ''}${x.evidence?.length ? `\n- 依据：${x.evidence.join(' ／ ')}` : ''}`).join('\n\n') || '没有需要改动的内容。'}
`;
}
