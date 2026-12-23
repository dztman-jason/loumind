// 讲义用的 Markdown 解析。输出节点树 [标签, 属性, ...子节点]，由界面代码创建元素，
// 不拼接 HTML，因此模型或书里的任何内容都只会显示成文字。

const INLINE = /(`+)([\s\S]+?)\1|\*\*(?=\S)([\s\S]+?)\*\*|\*(?=[^\s*])([^*]+?)\*|((?:\[C\d{3,}(?:\s*[,，、]\s*C\d{3,})*\]\s*)*\[C\d{3,}(?:\s*[,，、]\s*C\d{3,})*\])|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|<br\s*\/?>/g;

export function inline(s) {
  const out = [];
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    if (m.index > last) out.push(s.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1]) out.push(['code', {}, m[2]]);
    else if (m[3]) out.push(['strong', {}, ...inline(m[3])]);
    else if (m[4]) out.push(['em', {}, ...inline(m[4])]);
    else if (m[5]) for (const id of new Set(m[5].match(/C\d+/g))) out.push(['cite', { id }]);
    else if (m[6]) out.push(['a', { href: m[7] }, m[6]]);
    else out.push(['br', {}]);
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

const SYMBOLS = { times: '×', cdot: '·', div: '÷', pm: '±', approx: '≈', neq: '≠', ne: '≠', leq: '≤', le: '≤', geq: '≥', ge: '≥', infty: '∞', sum: '∑', int: '∫', to: '→', rightarrow: '→', Rightarrow: '⇒', leftarrow: '←', propto: '∝', angle: '∠', circ: '°', degree: '°', parallel: '∥', dots: '…', ldots: '…', cdots: '…', partial: '∂', in: '∈',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', eta: 'η', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', varphi: 'φ', omega: 'ω', Delta: 'Δ', Omega: 'Ω', Phi: 'Φ', Sigma: 'Σ', quad: ' ', qquad: ' ', left: '', right: '', displaystyle: '' };
const script = (chars, to, mark) => (s) => { const x = [...s].map((c) => to[chars.indexOf(c)]); return x.every(Boolean) && s ? x.join('') : s.length > 1 && !/^[A-Za-z]+$/.test(s) ? `${mark}(${s})` : mark + s; };
const sup = script('0123456789+-=()n', [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿ'], '^'), sub = script('0123456789+-=()', [...'₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎'], '_');
const group = (s) => (/^[\p{L}\p{N}_.%°]*$/u.test(s) ? s : `(${s})`);
function formula(s) {
  s = s.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|overline|bar)\s*\{([^{}]*)\}/g, '$1').replace(/\\([%$#&_{}])/g, (_, c) => (c === '{' || c === '}' ? '' : c)).replace(/\\[,;:! ]/g, ' ').replace(/\\\\/g, '；')
    .replace(/\\([a-zA-Z]+)(?![a-zA-Z])/g, (m, w) => (w === 'frac' || w === 'dfrac' || w === 'tfrac' || w === 'sqrt' ? `\\${w.replace(/^[dt]/, '')}` : Object.hasOwn(SYMBOLS, w) ? SYMBOLS[w] : w));
  for (let last; last !== s;) { // 从最里层的括号往外换
    last = s;
    s = s.replace(/\^\s*\{([^{}]*)\}/g, (_, x) => sup(x.trim())).replace(/_\s*\{([^{}]*)\}/g, (_, x) => sub(x.trim())).replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_, a, b) => `${group(a.trim())} / ${group(b.trim())}`).replace(/\\sqrt\s*\{([^{}]*)\}/g, (_, x) => `√${group(x.trim())}`);
  }
  return s.replace(/\^([0-9n])/g, (_, x) => sup(x)).replace(/_([0-9])/g, (_, x) => sub(x)).replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}
/** 模型有时用 LaTeX 写公式，换成普通文字。代码里的和单独的 $ 不动。 */
export const plainMath = (md) => md.replace(/```[\s\S]*?(?:```|$)|(`+)[\s\S]+?\1|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)|\$(?=\S)([^$\n`]+?)(?<=\S)\$(?!\d)/g,
  (m, _, a, b, c, d) => (a ?? b ?? c ?? ((d && /[\\^_{}=]|^(?=.*[A-Za-z])[\w+\-*/().<>]+$/.test(d)) ? d : undefined)) === undefined ? m : formula(a ?? b ?? c ?? d));

const ITEM = /^(\s*)([-*+]|\d{1,3}[.)、])\s+(.*)$/;
const indent = (s) => s.match(/^\s*/)[0].replace(/\t/g, '    ').length;
const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));

export function parseMd(md) {
  const lines = plainMath(md).replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;
  const special = (l) => /^\s*(?:#{1,6}\s|```|>|([-*_])(?:\s*\1){2,}\s*$)/.test(l) || ITEM.test(l);
  while (i < lines.length) {
    const l = lines[i];
    let m;
    if (!l.trim()) { i++; continue; }
    if ((m = l.match(/^\s*```/))) {
      const body = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(['pre', {}, ['code', {}, body.join('\n')]]);
    } else if ((m = l.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/))) { out.push([`h${m[1].length}`, {}, ...inline(m[2])]); i++; }
    else if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(l)) { out.push(['hr', {}]); i++; }
    else if (/^\s*>/.test(l)) {
      const body = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ''));
      out.push(['blockquote', {}, ...parseMd(body.join('\n'))]);
    } else if (l.includes('|') && /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) {
      const head = ['tr', {}, ...cells(l).map((c) => ['th', {}, ...c])];
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(['tr', {}, ...cells(lines[i]).map((c) => ['td', {}, ...c])]);
      out.push(['table', {}, ['thead', {}, head], ['tbody', {}, ...rows]]);
    } else if ((m = l.match(ITEM))) {
      const base = indent(l), ordered = /\d/.test(m[2]);
      const items = [];
      while (i < lines.length) {
        const it = lines[i].match(ITEM);
        if (!it || indent(lines[i]) !== base || /\d/.test(it[2]) !== ordered) break;
        const body = [];
        // 缩进更深的后续行属于本条，中间允许隔空行
        for (i++; i < lines.length; i++) {
          if (lines[i].trim() ? indent(lines[i]) <= base : !(lines[i + 1]?.trim() && indent(lines[i + 1]) > base)) break;
          body.push(lines[i]);
        }
        const strip = Math.min(...body.filter((x) => x.trim()).map(indent));
        items.push(['li', {}, ...inline(it[3]), ...(body.length ? parseMd(body.map((x) => x.replace(/\t/g, '    ').slice(strip)).join('\n')) : [])]);
        // 条目之间的空行不打断列表
        let j = i;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j > i && j < lines.length && indent(lines[j]) === base && ITEM.test(lines[j])) i = j;
      }
      out.push([ordered ? 'ol' : 'ul', ordered ? { start: parseInt(m[2], 10) } : {}, ...items]);
    } else {
      const body = [['', l.trim()]];
      for (i++; i < lines.length && lines[i].trim() && !special(lines[i]); i++) body.push(['br', lines[i].trim()]);
      out.push(['p', {}, ...body.flatMap(([br, t]) => [...(br ? [['br', {}]] : []), ...inline(t)])]);
    }
  }
  return out;
}
