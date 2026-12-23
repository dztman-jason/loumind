// 选中文字与笔记位置的换算。位置 = 在正文里的字数 + 原句；笔记卡片和“原文”按钮不算正文。

const SKIP = '.ann, .cite';
function textNodes(root) {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, (t) => (t.parentElement.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT));
  const out = [];
  while (w.nextNode()) out.push(w.currentNode);
  return out;
}

/** 当前选中的文字：{ start, quote, rect }；没有选中正文时返回 null。 */
export function selected(root) {
  const s = getSelection();
  if (!s.rangeCount || s.isCollapsed) return null;
  const r = s.getRangeAt(0);
  if (!root.contains(r.commonAncestorContainer)) return null;
  let pos = 0, start = -1, quote = '';
  for (const t of textNodes(root)) {
    if (r.intersectsNode(t)) {
      const a = t === r.startContainer ? r.startOffset : 0, b = t === r.endContainer ? r.endOffset : t.length;
      if (b > a) { if (start < 0) start = pos + a; quote += t.data.slice(a, b); }
    }
    pos += t.length;
  }
  const lead = quote.length - quote.trimStart().length;
  quote = quote.trim();
  return quote ? { start: start + lead, quote, rect: r.getBoundingClientRect() } : null;
}

/** 原句现在的位置：先看原来的位置，正文有改动时找最近的一处。 */
function locate(text, { start, quote }) {
  if (text.startsWith(quote, start)) return start;
  let best = -1;
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) if (best < 0 || Math.abs(i - start) < Math.abs(best - start)) best = i;
  return best;
}

/** 标出有记录的句子，并把 card(mark) 插在那一段后面。返回找不到位置的记录。 */
export function paint(root, marks, card) {
  const lost = [];
  for (const m of marks) {
    const nodes = textNodes(root);
    const at = locate(nodes.map((t) => t.data).join(''), m);
    if (at < 0) { lost.push(m); continue; }
    let pos = 0, last;
    for (let t of nodes) {
      const a = Math.max(0, at - pos), b = Math.min(t.length, at + m.quote.length - pos);
      pos += t.length;
      if (a >= b) continue;
      if (b < t.length) t.splitText(b);
      if (a > 0) t = t.splitText(a);
      if (!t.data.trim()) continue;
      last = document.createElement('mark');
      last.className = `k-${m.kind}`;
      last.dataset.mark = m.id;
      t.replaceWith(last);
      last.append(t);
    }
    if (!last) { lost.push(m); continue; }
    const c = card(m), box = last.closest('table') ?? last.closest('li, p, figure, h1, h2, h3, h4, pre') ?? root.lastElementChild;
    if (box.tagName === 'LI') box.append(c);
    else {
      let after = box;
      while (after.nextElementSibling?.matches('.ann')) after = after.nextElementSibling;
      after.after(c);
    }
  }
  return lost;
}
