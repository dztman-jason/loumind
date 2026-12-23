// 界面语言。代码里直接写中文：L('文字') 或 L`共 ${n} 页`；英文界面按中文原文到 en.js 里查译文，查不到就显示中文。
// 译文里 {0} 是第几个值，{0|page|pages} 按这个值是不是 1 选单数或复数。

const stored = globalThis.localStorage?.getItem('lang');
export const lang = stored === 'zh' || stored === 'en' ? stored : /^zh/i.test(globalThis.navigator?.language ?? 'zh') ? 'zh' : 'en';
export const setLang = (l) => localStorage.setItem('lang', l);
const dict = lang === 'en' ? (await import('./en.js')).default : {};

export const fill = (s, v) => s.replace(/\{(\d+)(?:\|([^|}]*)\|([^}]*))?\}/g, (_, i, one, many) => (one === undefined ? v[i] : /^1$|(?:^|\/)1$/.test(String(v[i])) ? one : many));

export function L(s, ...v) {
  if (typeof s === 'string') return dict[s] ?? s;
  return fill(dict[s.reduce((a, x, i) => `${a}{${i - 1}}${x}`)] ?? s.reduce((a, x, i) => `${a}{${i - 1}}${x}`), v);
}

/** 翻译服务器给出的中文提示。里面带的数字、书名等原样保留。 */
export function translator(d) {
  const patterns = Object.entries(d).filter(([k]) => /\{\d+\}/.test(k)).sort(([a], [b]) => b.replace(/\{\d+\}/g, '').length - a.replace(/\{\d+\}/g, '').length)
    .map(([k, to]) => [new RegExp(`^${k.split(/\{\d+\}/).map((x) => x.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('([\\s\\S]*?)')}$`), to]);
  const find = (s, deep = 0) => {
    if (typeof s !== 'string' || !/[\u4e00-\u9fff]/.test(s)) return s;
    if (d[s]) return d[s];
    if (deep < 3) for (const [re, to] of patterns) { const m = s.match(re); if (m) return fill(to, m.slice(1).map((x) => find(x, deep + 1))); }
    return s;
  };
  return find;
}
export const tr = lang === 'en' ? translator((await import('./en.js')).server) : (s) => s;
