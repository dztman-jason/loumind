import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseDocx } from './docx.mjs';
import { readZip } from './zip.mjs';

// 解析结果统一为 { title, blocks }，block = { text, heading?: true }
export function parseBook(file) {
  const buf = readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  const fallback = path.basename(file, path.extname(file));
  let book;
  if (ext === '.epub') book = parseEpub(buf, fallback);
  else if (ext === '.txt' || ext === '.md') book = { title: fallback, blocks: parseText(decode(buf)) };
  else if (ext === '.docx') book = { title: fallback, blocks: byText(parseDocx(buf)) };
  else if (ext === '.webbook') { const w = JSON.parse(buf.toString('utf8')); book = { title: w.title, blocks: w.chapters.flatMap((c) => c.blocks) }; }
  else if (ext === '.pdf') throw new Error('命令行工具不支持 .pdf，请用网页版上传');
  else throw new Error(`只支持 .epub / .docx / .txt / .md 和网页链接导入的 .webbook，不支持 ${ext || '无扩展名文件'}`);
  if (!book.blocks.some((b) => !b.heading)) throw new Error('没有提取到正文，可能是扫描版或图片版书籍');
  return book;
}

export function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('gb18030').decode(buf); }
}

const CHAPTER = /^(?:第\s*[〇零一二三四五六七八九十百千两\d]+\s*[章回卷部篇编](?:[\s　:：、.．]|$)|chapter\s+(?:\d+|[ivxlc]+)\b)/i;

export function parseText(text) {
  const blocks = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const md = line.match(/^#{1,2}\s+(.+)$/);
    if (md) blocks.push({ text: md[1], heading: true });
    else if (line.length <= 50 && CHAPTER.test(line) && !/[。！？；，,]$/.test(line)) blocks.push({ text: line, heading: true });
    else blocks.push({ text: line });
  }
  return blocks;
}

/** 没有用标题格式分章时，改按“第 X 章”这样的文字识别。 */
export const byText = (blocks) => (blocks.filter((b) => b.heading).length > 1 ? blocks
  : blocks.flatMap((b) => (b.heading || b.text.includes('\n') ? [b] : parseText(b.text))));

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', copy: '©', times: '×' };
const unescape = (s) => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e] ?? m;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
});
export const plain = (s) => unescape(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
export const attr = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'));
  return m ? unescape(m[1] ?? m[2] ?? m[3]) : undefined;
};

export function parseHtml(html, toc = []) {
  let s = html.replace(/<!--[\s\S]*?-->/g, '')
    // 代码块要保留换行和缩进，先换成占位符，最后还原
    .replace(/(<pre\b[^>]*>)([\s\S]*?)(<\/pre>)/gi, (_, a, t, b) => a + t.replace(/<br\b[^>]*>/gi, '\n').replace(/<\/?(?:div|p|li|ol|ul)\b[^>]*>/gi, '').replace(/^\s*\n|\s+$/g, '').replace(/<[^>]+>|\r?\n|[ \t]/g, (c) => (c[0] === '<' ? c : c.endsWith('\n') ? '\u0002' : c === '\t' ? '\u0003\u0003\u0003\u0003' : '\u0003')) + b)
    .replace(/[\r\n]+/g, ' ')
    .replace(/<head[\s>][\s\S]*?<\/head>/gi, '')
    .replace(/<(script|style|rt|rp)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(?:script|style)\b[^>]*\/>/gi, '');
  // 没有标准标题标签时，用目录里的标题来划分章节
  if (!/<h[12]\b/i.test(s)) {
    let lead = '';
    for (const { label, fragment } of toc) {
      const tag = `\n\u0001${label}\n`;
      const hit = fragment && [...s.matchAll(/<[a-z][^>]*>/gi)].find((m) => attr(m[0], 'id') === fragment);
      if (hit) s = s.slice(0, hit.index) + tag + s.slice(hit.index);
      else if (!fragment) lead += tag;
    }
    s = lead + s;
  }
  s = s.replace(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi, (_, t) => `\n\u0001${plain(t)}\n`)
    .replace(/<\/?(?:p|div|br|li|ul|ol|tr|table|section|article|blockquote|h[3-6]|pre|dd|dt|dl|figure|figcaption|hr|body)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ');
  const blocks = [];
  for (const line of s.split('\n')) {
    const heading = line.trimStart().startsWith('\u0001');
    const text = plain(line.replace('\u0001', '')).replaceAll('\u0002', '\n').replaceAll('\u0003', ' ');
    if (text.trim()) blocks.push(heading ? { text, heading } : { text });
  }
  return blocks;
}

function openEpub(buf) {
  const zip = readZip(buf);
  const read = (name) => {
    const f = zip.get(name);
    if (!f) throw new Error(`EPUB 缺少文件 ${name}`);
    return decode(f());
  };
  if (zip.has('META-INF/encryption.xml') && /URI\s*=\s*["'][^"']+\.x?html?["']/i.test(read('META-INF/encryption.xml')))
    throw new Error('这本 EPUB 的正文有 DRM 加密，无法解析');
  const rootTag = read('META-INF/container.xml').match(/<(?:\w+:)?rootfile\b[^>]*>/i);
  const opfPath = rootTag && attr(rootTag[0], 'full-path');
  if (!opfPath) throw new Error('EPUB container.xml 无效');
  const opf = read(opfPath);
  const resolve = (base, href) => path.posix.normalize(path.posix.join(path.posix.dirname(base), safeDecode(href)));
  const items = new Map();
  for (const [tag] of opf.matchAll(/<(?:\w+:)?item\s[^>]*>/gi))
    items.set(attr(tag, 'id'), { path: resolve(opfPath, attr(tag, 'href') ?? ''), type: attr(tag, 'media-type'), props: attr(tag, 'properties') ?? '' });

  const all = [...items.values()];
  const nav = all.find((i) => i.props.split(/\s+/).includes('nav'));
  const ncx = all.find((i) => i.type === 'application/x-dtbncx+xml');
  const toc = new Map();
  const addToc = (base, href, label) => {
    const [file, fragment] = href.split('#');
    const key = file ? resolve(base, file) : base;
    if (!toc.has(key)) toc.set(key, []);
    if (label) toc.get(key).push({ label, fragment: fragment && safeDecode(fragment) });
  };
  if (ncx && zip.has(ncx.path)) {
    for (const m of read(ncx.path).matchAll(/<navLabel>\s*<text>([\s\S]*?)<\/text>\s*<\/navLabel>\s*(<content\b[^>]*>)/gi))
      addToc(ncx.path, attr(m[2], 'src') ?? '', plain(m[1]));
  } else if (nav && zip.has(nav.path)) {
    const t = read(nav.path).match(/<nav\b[^>]*epub:type\s*=\s*["']toc["'][^>]*>([\s\S]*?)<\/nav>/i);
    for (const m of (t?.[1] ?? '').matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)) addToc(nav.path, attr(m[1], 'href') ?? '', plain(m[2]));
  }

  const spine = [];
  for (const [tag] of opf.matchAll(/<(?:\w+:)?itemref\s[^>]*>/gi)) {
    const item = items.get(attr(tag, 'idref'));
    if (item && item !== nav && zip.has(item.path) && /html/i.test(item.type ?? '')) spine.push(item);
  }
  return { zip, read, resolve, opf, opfPath, items, toc, spine };
}

/** EPUB 自带的封面图片，没有则返回 null。 */
export function epubCover(buf) {
  const { zip, read, resolve, opf, opfPath, items, spine } = openEpub(buf);
  const get = (p) => (p && /\.(?:jpe?g|png|gif)$/i.test(p) && zip.has(p) ? zip.get(p)() : null);
  const inPage = (p) => {
    const tag = p && zip.has(p) && read(p).match(/<(?:img|image)\b[^>]*>/i)?.[0];
    return tag ? get(resolve(p, attr(tag, 'src') ?? attr(tag, 'xlink:href') ?? attr(tag, 'href') ?? '')) : null;
  };
  const tags = (name) => [...opf.matchAll(new RegExp(`<(?:\\w+:)?${name}\\s[^>]*>`, 'gi'))].map((m) => m[0]);
  const named = items.get(tags('meta').filter((t) => attr(t, 'name') === 'cover').map((t) => attr(t, 'content'))[0]);
  const guide = tags('reference').find((t) => attr(t, 'type') === 'cover');
  return get([...items.values()].find((i) => i.props.split(/\s+/).includes('cover-image'))?.path) ?? get(named?.path) ?? inPage(named?.path)
    ?? (guide ? inPage(resolve(opfPath, (attr(guide, 'href') ?? '').split('#')[0])) : null)
    // 没有注明时，开头只有一张图的那一页就是封面
    ?? (spine[0] && parseHtml(read(spine[0].path)).reduce((a, b) => a + b.text.length, 0) < 60 ? inPage(spine[0].path) : null);
}

/** 图片版 EPUB 的各页图片，按阅读顺序：[{ data, title? }]。有正常文字的书返回 null。 */
export function epubImages(buf) {
  const { zip, read, resolve, toc, spine } = openEpub(buf);
  const out = [], seen = new Set();
  let chars = 0;
  for (const item of spine) {
    const html = read(item.path);
    chars += parseHtml(html).reduce((a, b) => a + b.text.length, 0);
    let title = toc.get(item.path)?.find((t) => t.label)?.label;
    for (const [tag] of html.matchAll(/<(?:img|image)\b[^>]*>/gi)) {
      const p = resolve(item.path, attr(tag, 'src') ?? attr(tag, 'xlink:href') ?? attr(tag, 'href') ?? '');
      if (!/\.(?:jpe?g|png)$/i.test(p) || !zip.has(p) || seen.has(p)) continue;
      seen.add(p);
      const data = zip.get(p)();
      if (data.length < 8192) continue; // 小图标、分隔线
      out.push({ data, title });
      title = undefined;
    }
  }
  return out.length && chars < out.length * 30 ? out : null;
}

function parseEpub(buf, fallback) {
  const { read, opf, toc, spine } = openEpub(buf);
  const blocks = [];
  for (const item of spine) blocks.push(...parseHtml(read(item.path), toc.get(item.path)));
  const t = opf.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
  return { title: (t && plain(t[1])) || fallback, blocks };
}

const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

/** 偏保守的 token 估算：中日韩每字 1，其余每 3.5 字符 1。 */
export function estimateTokens(s) {
  const cjk = (s.match(/[　-鿿가-힯豈-﫿＀-￯]/g) ?? []).length;
  return Math.ceil(cjk + (s.length - cjk) / 3.5);
}

function splitLong(text, max) {
  if (estimateTokens(text) <= max) return [text];
  const out = [];
  let cur = '';
  for (let part of text.match(/[^。！？!?；;.]+[。！？!?；;.]*[”’"']?|[。！？!?；;.]+/g) ?? [text]) {
    while (estimateTokens(part) > max) {
      if (cur) { out.push(cur); cur = ''; }
      out.push(part.slice(0, max));
      part = part.slice(max);
    }
    if (cur && estimateTokens(cur + part) > max) { out.push(cur); cur = ''; }
    cur += part;
  }
  if (cur) out.push(cur);
  return out;
}

/** 按章节切块；很短的章节会并入同一块，避免碎片化。 */
export function chunkBook(blocks, max) {
  const chunks = [];
  let cur = null;
  let chapter = '正文前';
  let fresh = true; // 下一段正文是否是新章节的开头
  const flush = () => { if (cur) chunks.push(cur); cur = null; };
  for (const [i, b] of blocks.entries()) {
    if (b.heading) {
      // 连续标题（如"第一部"后接"第一章"）合并显示；纯目录式的空标题自然被覆盖
      chapter = blocks[i - 1]?.heading && !blocks[i - 2]?.heading ? `${blocks[i - 1].text} / ${b.text}` : b.text;
      fresh = true;
      continue;
    }
    for (const text of splitLong(b.text, max)) {
      const line = fresh ? `【${chapter}】\n${text}` : text;
      const t = estimateTokens(line) + 1;
      if (cur && (cur.tokens + t > max || (fresh && cur.tokens >= max * 0.4))) flush();
      cur ??= { id: '', chapters: [], startsChapter: fresh, text: '', tokens: 0 };
      if (cur.chapters.at(-1) !== chapter) cur.chapters.push(chapter);
      cur.text += (cur.text ? '\n' : '') + line;
      cur.tokens += t;
      fresh = false;
    }
  }
  flush();
  chunks.forEach((c, i) => { c.id = `C${String(i + 1).padStart(3, '0')}`; });
  return chunks;
}
