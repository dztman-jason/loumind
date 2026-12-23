// 把从网页或在线文档复制来的富文本转成纯文字，标题前加 "# "，这样能按原来的标题分章。
// DOMParser 生成的文档不会执行脚本，也不会加载图片。
const BLOCK = /^(?:P|DIV|LI|UL|OL|TABLE|TBODY|THEAD|TR|SECTION|ARTICLE|BLOCKQUOTE|PRE|H[1-6]|HR)$/;

/** 没有标题时返回 null，由浏览器按默认方式粘贴。 */
export function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,template,head').forEach((e) => e.remove());
  const heads = [...doc.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter((e) => e.textContent.trim());
  if (!heads.length) return null;
  const top = [...new Set(heads.map((e) => e.tagName))].sort().slice(0, 2);
  const lines = [''];
  const line = () => { if (lines.at(-1).trim()) lines.push(''); else lines[lines.length - 1] = ''; };
  const walk = (n) => {
    if (n.nodeType === 3) {
      const parts = n.data.split('\n');
      if (n.parentElement.closest('pre')) parts.forEach((t, i) => { if (i) line(); lines[lines.length - 1] += t; });
      else lines[lines.length - 1] += n.data.replace(/\s+/g, ' ');
      return;
    }
    if (n.nodeType !== 1) return;
    if (n.tagName === 'BR') { line(); return; }
    if (top.includes(n.tagName)) { line(); const t = n.textContent.replace(/\s+/g, ' ').trim(); if (t) lines[lines.length - 1] = `# ${t}`; line(); return; }
    const block = BLOCK.test(n.tagName);
    if (block) line();
    n.childNodes.forEach(walk);
    if (/^T[DH]$/.test(n.tagName) && n.nextElementSibling) lines[lines.length - 1] += ' | ';
    if (block) line();
  };
  walk(doc.body);
  return lines.map((l) => l.trimEnd()).filter((l) => l.trim()).join('\n');
}
