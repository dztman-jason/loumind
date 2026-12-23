import { readZip } from './zip.mjs';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s) => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (m, x, d, n) => (n ? ENT[n] ?? m : String.fromCodePoint(x ? parseInt(x, 16) : Number(d))));
const val = (attrs, name) => { const m = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)); return m && unescape(m[1] ?? m[2]); };

/** 样式编号 → 标题级别（0 为最高）。样式可以继承自另一个样式。 */
function headingStyles(xml) {
  const styles = new Map();
  for (const [, attrs, body] of xml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const name = val(body.match(/<w:name\b([^>]*)>/)?.[1] ?? '', 'w:val') ?? '';
    const outline = val(body.match(/<w:outlineLvl\b([^>]*)>/)?.[1] ?? '', 'w:val');
    const named = name.match(/^(?:heading|标题|標題)\s*(\d)$/i);
    styles.set(val(attrs, 'w:styleId'), { level: named ? named[1] - 1 : outline == null ? null : Number(outline), base: val(body.match(/<w:basedOn\b([^>]*)>/)?.[1] ?? '', 'w:val') });
  }
  return (id) => {
    for (let n = 0; id && n < 10; n++) {
      const s = styles.get(id);
      if (!s) return null;
      if (s.level != null) return s.level < 9 ? s.level : null;
      id = s.base;
    }
    return null;
  };
}

/** 解析 Word 文档（.docx），返回 blocks。标题按文档里最高的两级划分章节。 */
export function parseDocx(buf) {
  if (buf.subarray(0, 4).toString('hex') === 'd0cf11e0') throw new Error('这是加密的文档或旧版 .doc 文件。请用 Word 或 WPS 打开，另存为没有密码的 .docx');
  let zip;
  try { zip = readZip(buf); } catch { throw new Error('不是有效的 Word 文档（.docx），文件可能已损坏'); }
  const main = [...zip.keys()].find((k) => /^word\/document\d*\.xml$/.test(k));
  if (!main) throw new Error('不是有效的 Word 文档（.docx）');
  const styleLevel = headingStyles(zip.get('word/styles.xml')?.().toString('utf8') ?? '');
  const xml = zip.get(main)().toString('utf8')
    .replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, '') // 同一内容给旧版软件的副本
    .replace(/<w:pPrChange\b[\s\S]*?<\/w:pPrChange>/g, ''); // 修订前的格式

  const out = [];
  let sink = out; // 当前段落输出到正文还是某个单元格
  const paras = [], tables = [];
  let inText = false, last = 0;
  for (const m of xml.matchAll(/<(\/?)([\w:]+)([^>]*?)(\/?)>/g)) {
    const [, close, tag, attrs, empty] = m;
    const p = paras.at(-1);
    if (inText && p) p.text += unescape(xml.slice(last, m.index));
    last = m.index + m[0].length;
    inText = false;
    if (tag === 'w:p') {
      if (empty) continue;
      if (!close) paras.push({ text: '', level: null });
      else if (paras.pop() && p.text.trim()) sink.push({ text: p.text.trim(), level: p.level });
    } else if (tag === 'w:tbl') {
      if (!close) { tables.push({ outer: sink, cells: null }); } else sink = tables.pop().outer;
    } else if (tag === 'w:tr') {
      const t = tables.at(-1);
      if (!t) continue;
      if (!close) { t.cells = []; continue; }
      // 只有一格的表格多为代码块或高亮块，按普通段落处理
      if (t.cells.length === 1) t.outer.push(...t.cells[0]);
      else {
        const row = t.cells.map((c) => c.map((x) => x.text).join(' '));
        if (row.some(Boolean)) t.outer.push({ text: row.join(' | '), level: null });
      }
    } else if (tag === 'w:tc') { if (!close && tables.length) tables.at(-1).cells.push(sink = []); }
    else if (p && !close) {
      if (tag === 'w:t' || tag === 'm:t') inText = !empty;
      else if (tag === 'w:tab') { if (p.text) p.text += ' '; }
      else if (tag === 'w:br' || tag === 'w:cr') p.text += '\n';
      else if (tag === 'w:pStyle') p.level ??= styleLevel(val(attrs, 'w:val'));
      else if (tag === 'w:outlineLvl') { const n = Number(val(attrs, 'w:val')); p.level = n < 9 ? n : null; }
    }
  }
  const levels = [...new Set(out.filter((b) => b.level != null).map((b) => b.level))].sort().slice(0, 2);
  return out.map((b) => (levels.includes(b.level) ? { text: b.text.replace(/\s+/g, ' '), heading: true } : { text: b.text }));
}
