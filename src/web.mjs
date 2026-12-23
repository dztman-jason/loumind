import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { download, PageError } from './fetch.mjs';
import { attr, byText, decode, estimateTokens, parseHtml, plain } from './parse.mjs';
import { safeName } from './store.mjs';

// ---------- 轻量 HTML 树，只用来判断哪一块是正文 ----------

const VOID = new Set('area base br col embed hr img input link meta source track wbr'.split(' '));
const DROP = new Set('script style noscript template svg iframe form button select nav aside footer'.split(' '));
const BOX = new Set('root html body div section article main table tbody tr td center'.split(' '));
const BLOCK = /^(?:div|p|ul|ol|table|section|article|h[1-6]|blockquote|pre|dl|hr)$/;
// 遇到这些开始标签时，前一个没写结束标签的同类元素自动结束
const CLOSES = { li: ['li'], dt: ['dt', 'dd'], dd: ['dt', 'dd'], tr: ['tr', 'td', 'th'], td: ['td', 'th'], th: ['td', 'th'], option: ['option'] };
const SCOPE = new Set('ul ol dl table select'.split(' '));
const JUNK = /(?:^|[\s_-])(?:nav|navbar|navbox|navigation|menu|sidebar|breadcrumbs?|footer|comments?|share|social|toolbar|related|recommend|advert|ads?|banner|copyright|pager|pagination|noprint|editsection|popup|modal|overlay|cookie|headerlink|metadata)(?:$|[\s_-])/i;

export function buildTree(html) {
  const src = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|template|svg|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const root = { tag: 'root', attrs: '', kids: [] };
  const stack = [root];
  const closeTo = (i) => { stack.length = i; };
  const addText = (t) => { if (t) stack.at(-1).kids.push(t); };
  let last = 0;
  for (const m of src.matchAll(/<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|<![^>]*>/gi)) {
    addText(src.slice(last, m.index));
    last = m.index + m[0].length;
    const tag = m[2]?.toLowerCase();
    if (!tag) continue;
    if (m[1]) {
      const i = stack.findLastIndex((n) => n.tag === tag);
      if (i > 0) closeTo(i);
      continue;
    }
    if (BLOCK.test(tag) && stack.at(-1).tag === 'p') closeTo(stack.length - 1);
    if (CLOSES[tag]) {
      for (let i = stack.length - 1; i > 0 && !SCOPE.has(stack[i].tag); i--) if (CLOSES[tag].includes(stack[i].tag)) closeTo(i);
    }
    const node = { tag, attrs: m[3], kids: [] };
    stack.at(-1).kids.push(node);
    if (!VOID.has(tag) && !m[3].endsWith('/')) stack.push(node);
  }
  addText(src.slice(last));
  return root;
}

const toHtml = (n) => typeof n === 'string' ? n : VOID.has(n.tag) ? `<${n.tag}${n.attrs}>` : `<${n.tag}${n.attrs}>${n.kids.map(toHtml).join('')}</${n.tag}>`;
const find = (n, test) => typeof n === 'string' ? [] : [...(test(n) ? [n] : []), ...n.kids.flatMap((k) => find(k, test))];

/** 统计每个节点的文字量 size 和其中的链接文字量 links。 */
function measure(n, inLink = false) {
  n.size = 0; n.links = 0;
  const link = inLink || n.tag === 'a';
  for (const k of n.kids) {
    if (typeof k === 'string') { const l = plain(k).length; n.size += l; if (link) n.links += l; }
    else { measure(k, link); n.size += k.size; n.links += k.links; }
  }
}

function prune(n, total) {
  n.kids = n.kids.filter((k) => {
    if (typeof k === 'string') return true;
    if (DROP.has(k.tag) || k.tag === 'head') return false;
    if (/display\s*:\s*none/i.test(attr(k.attrs, 'style') ?? '') || /(?:^|\s)hidden(?:$|[\s=])/i.test(k.attrs.replace(/"[^"]*"|'[^']*'/g, '""'))) return false;
    const share = k.size / total;
    // 按名字或链接密度判断导航、评论等；占全页文字较多的不按名字删，防止误删正文
    if (share < 0.3 && JUNK.test(`${attr(k.attrs, 'class') ?? ''} ${attr(k.attrs, 'id') ?? ''}`)) return false;
    if (/^(?:div|ul|ol|table|p|section|header|dl)$/.test(k.tag) && k.size > 0 && k.links / k.size > 0.7 && find(k, (x) => /^h[1-3]$/.test(x.tag)).length === 0) return false;
    prune(k, total);
    return true;
  });
}

// 整行只有翻页、目录之类的按钮文字
const PAGER = /^(?:(?:上一|下一)[页頁章节節篇回]|返回?目[录錄]|目[录錄]|返回(?:书页|首页|顶部)|加入书签|next|prev(?:ious)?|contents|[\s|/<>«»←→·-])+$/i;

/** 从网页中找出正文，返回 blocks。 */
export function extractMain(html) {
  const root = buildTree(html);
  measure(root);
  prune(root, root.size || 1);
  measure(root);
  let node = root;
  const body = (n) => n.size - n.links;
  for (;;) {
    const next = node.kids.find((k) => k.tag && BOX.has(k.tag) && body(k) >= 0.9 * body(node));
    if (!next || !body(node)) break;
    node = next;
  }
  return parseHtml(toHtml(node)).filter((b) => !PAGER.test(b.text));
}

// ---------- 目录识别 ----------

const NEXT_PAGE = /^(?:下一[页頁]|next\s*page)\s*[>»→]*$/i;
const NOT_PAGE = /\.(?:pdf|epub|mobi|azw3?|zip|rar|7z|gz|jpe?g|png|gif|svg|webp|mp[34]|css|js|xml|json|exe|apk)$/i;

function links(html, base) {
  const tree = buildTree(html);
  const baseTag = find(tree, (n) => n.tag === 'base')[0];
  if (baseTag) { try { base = new URL(attr(baseTag.attrs, 'href') ?? '', base); } catch { /* 忽略无效的 base */ } }
  return find(tree, (n) => n.tag === 'a').flatMap((a) => {
    const href = attr(a.attrs, 'href');
    if (!href || href.startsWith('#')) return [];
    try { return [{ url: new URL(href, base), text: plain(toHtml(a)) }]; } catch { return []; }
  });
}

const key = (u) => { const x = new URL(u); x.hash = ''; return x.href; };
const dirOf = (p) => p.slice(0, p.lastIndexOf('/') + 1);

/** 找出目录页上的章节链接；不像目录页时返回 []。 */
export function findChapters(html, base, { match, force } = {}) {
  const self = key(base);
  const all = links(html, base);
  const cand = all.map((l, i) => ({ ...l, i, id: key(l.url) }))
    .filter((l) => l.text && l.url.origin === base.origin && l.id !== self && !NOT_PAGE.test(l.url.pathname) && !NEXT_PAGE.test(l.text));
  const count = (list) => new Set(list.map((l) => l.id)).size;
  const under = (prefix) => cand.filter((l) => l.url.pathname.startsWith(prefix));

  let pick;
  if (match) pick = cand.filter((l) => safeHref(l.url).includes(match));
  else {
    const own = under(`${base.pathname.replace(/\/$|\.\w+$/, '')}/`);
    if (base.pathname !== '/' && count(own) >= 3) pick = own;
    else {
      const groups = Map.groupBy(cand, (l) => dirOf(l.url.pathname));
      const big = [...groups.values()].sort((a, b) => count(b) - count(a))[0] ?? [];
      const here = dirOf(base.pathname);
      const near = here === '/' ? [] : under(here);
      pick = count(near) * 2 >= count(big) ? near : big;
    }
  }
  // 小说站常在顶部重复列出“最新章节”：同一链接保留位于最长连续链接段里的那次，
  // 同段内优先不带锚点的（带锚点的是小节），再取最后一次
  let run = 0, prev = -2;
  const len = new Map();
  for (const l of pick) { if (l.i !== prev + 1) run++; l.run = run; prev = l.i; len.set(run, (len.get(run) ?? 0) + 1); }
  const best = new Map();
  for (const l of pick) { const b = best.get(l.id); if (!b || (len.get(l.run) - len.get(b.run) || !l.url.hash - !b.url.hash) >= 0) best.set(l.id, l); }
  const out = pick.filter((l) => best.get(l.id) === l).map((l) => ({ title: l.text.slice(0, 100), url: l.id }));
  if (match || force) return out;
  if (out.length < 3) return [];

  // 正文很多而链接很少的是文章，不是目录
  const prose = extractMain(html).filter((b) => b.text.length >= 40).reduce((a, b) => a + estimateTokens(b.text), 0);
  const linkTokens = out.reduce((a, c) => a + estimateTokens(c.title), 0);
  return (prose > 3000 && prose > linkTokens * 2) || (out.length < 6 && prose > 500) ? [] : out;
}
const safeHref = (u) => { try { return decodeURI(u.href); } catch { return u.href; } };

// ---------- robots.txt ----------

export function parseRobots(text) {
  const rules = [];
  let mine = false, inAgents = false, delay = 0;
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.replace(/#.*/, '').match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (!m) continue;
    const k = m[1].toLowerCase();
    if (k === 'user-agent') { mine = (inAgents && mine) || m[2] === '*'; inAgents = true; continue; }
    inAgents = false;
    if (!mine) continue;
    if (k === 'crawl-delay') delay = Number(m[2]) || 0;
    if ((k === 'allow' || k === 'disallow') && m[2]) rules.push({ allow: k === 'allow', len: m[2].length, re: new RegExp('^' + m[2].replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\$(?!$)/g, '\\$')) });
  }
  return {
    delay,
    allowed: (u) => {
      const p = u.pathname + u.search;
      const hit = rules.filter((r) => r.re.test(p)).sort((a, b) => b.len - a.len || b.allow - a.allow)[0];
      return hit?.allow ?? true;
    },
  };
}

// ---------- 导入 ----------

function pageTitle(html) {
  const tree = buildTree(html);
  const meta = (name) => { const m = find(tree, (n) => n.tag === 'meta' && (attr(n.attrs, 'property') ?? attr(n.attrs, 'name')) === name)[0]; return m && attr(m.attrs, 'content'); };
  const text = (tag) => { const l = find(tree, (n) => n.tag === tag); return l.length === 1 ? plain(toHtml(l[0])) : ''; };
  return (meta('og:novel:book_name') || text('h1') || meta('og:title') || text('title').split(/\s+[-|–—_]\s+|[_|]/)[0] || '').replace(/[¶\s]+$/, '').trim().slice(0, 80);
}

function pageText({ headers, buf }) {
  const named = headers['content-type']?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? buf.subarray(0, 4096).toString('latin1').match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1];
  if (named && !/^utf-?8$/i.test(named)) { try { return new TextDecoder(/^gb/i.test(named) ? 'gb18030' : named).decode(buf); } catch { /* 写错的编码名，改为自动判断 */ } }
  return decode(buf);
}

const sha = (s) => createHash('sha256').update(s).digest('hex');
const textLength = (blocks) => blocks.reduce((a, b) => a + (b.heading ? 0 : b.text.length), 0);

/** 建立一个按站点限速、遵守 robots.txt 的读取器。 */
function reader({ delayMs = 1000, ...opts }) {
  const sites = new Map();
  const polite = async (url) => {
    const site = sites.get(url.origin);
    const wait = site.next - Date.now();
    if (wait > 0) await sleep(wait);
    site.next = Date.now() + Math.max(delayMs, Math.min(site.robots.delay, 30) * 1000);
  };
  const enter = async (url) => {
    if (!sites.has(url.origin)) {
      let robots = parseRobots('');
      if (/^https?:$/.test(url.protocol)) {
        try { robots = parseRobots(decode((await download(new URL('/robots.txt', url), { ...opts, maxBytes: 1048576 })).buf)); }
        catch (e) { if (/内网/.test(e.message)) throw e; /* 没有 robots.txt 视为允许 */ }
      }
      sites.set(url.origin, { robots, next: Date.now() + delayMs });
    }
    if (!sites.get(url.origin).robots.allowed(url)) throw new PageError('这个网站不允许程序自动读取这个页面（robots.txt 规则）');
    await polite(url);
  };
  return (url) => download(url, { ...opts, onRequest: enter });
}

/**
 * 查看链接内容，不抓取章节。返回
 *   { kind: 'file', title, ext, buf } | { kind: 'page', title, url, blocks } | { kind: 'toc', title, url, chapters }
 */
export async function preview(link, opts) {
  try { return await look(link, opts); }
  catch (e) { throw new Error(`${e.message.replace(/。$/, '')}。${advice(link)}`, { cause: e }); }
}

// 这些在线文档都不能直接抓取，但自带导出功能
const EXPORTERS = [
  [/(?:^|\.)(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/, '飞书文档', 'Word'],
  [/(?:^|\.)docs\.qq\.com$/, '腾讯文档', 'Word'],
  [/(?:^|\.)(?:kdocs\.cn|wps\.cn)$/, '金山文档', 'Word'],
  [/(?:^|\.)shimo\.im$/, '石墨文档', 'Word'],
  [/(?:^|\.)docs\.google\.com$/, 'Google 文档', 'Word（.docx）'],
  [/(?:^|\.)yuque\.com$/, '语雀', 'Word 或 Markdown'],
  [/(?:^|\.)(?:notion\.so|notion\.site)$/, 'Notion', 'Markdown'],
];
function advice(link) {
  let host;
  try { host = new URL(link).hostname; } catch { return ''; }
  const x = EXPORTERS.find(([re]) => re.test(host));
  return x ? `${x[1]}需要先导出：打开文档，在菜单里选择下载或导出为 ${x[2]}，再回到书架点“上传书”。有多篇时可以一次选中，合成一本书。没有导出选项时，复制正文后用“粘贴文字”`
    : '你可以在浏览器里打开它，复制正文后用“粘贴文字”加入';
}

async function look(link, { match, mode = 'auto', get, ...opts }) {
  get ??= reader(opts);
  let start;
  try { start = new URL(link); } catch { throw new Error('链接格式不正确，需要以 http:// 或 https:// 开头'); }
  const page = await get(start);
  const type = page.headers['content-type'] ?? '';
  const name = path.posix.basename(page.url.pathname);
  const pdf = page.buf.subarray(0, 5).toString('latin1') === '%PDF-' ? '.pdf' : null;
  const zipped = page.buf.subarray(0, 4).toString('latin1') === 'PK\x03\x04';
  const packed = !zipped ? pdf : /epub/i.test(type) || /\.epub/i.test(name) ? '.epub' : /wordprocessingml/i.test(type) || /\.docx$/i.test(name) ? '.docx' : null;
  if (packed || /text\/(?:plain|markdown)/i.test(type)) {
    let title = name; try { title = decodeURIComponent(name); } catch { /* 保留原名 */ }
    const ext = packed ?? (/\.md$/i.test(title) ? '.md' : '.txt');
    return { kind: 'file', title: title.replace(/\.(?:pdf|epub|docx|txt|md|images|noimages)/gi, '') || page.url.hostname, ext, buf: packed ? page.buf : Buffer.from(pageText(page)), url: page.url.href };
  }
  if (!/html/i.test(type)) throw new Error(`不支持这种链接内容（${type || '未知类型'}），目前支持网页、PDF、EPUB、Word 和 TXT`);
  const html = pageText(page);
  const title = pageTitle(html) || page.url.hostname;
  let chapters = [];
  if (mode !== 'single') {
    // mdBook 等工具把目录放在单独的 toc.html 里，用脚本或 iframe 载入
    const frame = html.match(/<iframe\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]*toc\.html)/i);
    if (frame) {
      try { const toc = await get(new URL(frame[1], page.url)); chapters = findChapters(pageText(toc), toc.url, { match, force: true }); }
      catch { /* 读不到就按普通页面处理 */ }
    }
    if (!chapters.length) chapters = findChapters(html, page.url, { match, force: mode === 'toc' });
  }
  if (chapters.length) return { kind: 'toc', title, url: page.url.href, chapters };
  if (mode === 'toc' || match) throw new Error('在这个页面上没有找到符合条件的章节链接');
  let blocks = extractMain(html);
  blocks = byText(blocks);
  if (textLength(blocks) < 200) throw new Error('这个页面读不到正文。它可能需要登录，或内容由脚本动态加载');
  return { kind: 'page', title, url: page.url.href, blocks };
}

const norm = (s) => s.replace(/[\s　:：、.．]/g, '');

async function readChapter(get, chapter, known) {
  const blocks = [], seen = new Set();
  let url = chapter.url;
  for (let n = 0; n < 30 && url; n++) {
    seen.add(url);
    const page = await get(new URL(url));
    if (!/html/i.test(page.headers['content-type'] ?? '')) throw new PageError('不是网页');
    const html = pageText(page);
    blocks.push(...extractMain(html));
    // 一章分多页时接着读；“下一页”指向另一章则停止
    const next = links(html, page.url).find((l) => NEXT_PAGE.test(l.text) && l.url.origin === page.url.origin);
    url = next && key(next.url);
    if (url && (known.has(url) || seen.has(url) || dirOf(new URL(url).pathname) !== dirOf(page.url.pathname))) url = null;
  }
  if (textLength(blocks) < 20) throw new PageError('没有读到正文');
  const t = norm(chapter.title);
  return [{ text: chapter.title, heading: true }, ...blocks.filter((b, i) => !(i < (b.heading ? 15 : 5) && norm(b.text) === t))];
}

/** 抓取整本书并保存到 dir，返回 { file, title, chapters, failed }。中断后重跑会跳过已读章节。 */
export async function importBook(link, dir, { title, maxChapters = Infinity, skip = [], signal, onProgress = () => {}, log = () => {}, delayMs = 1000, ...opts } = {}) {
  const get = reader({ delayMs, allowPrivate: opts.allowPrivate, retryDelayMs: opts.retryDelayMs });
  const p = await preview(link, { ...opts, get });
  title ||= p.title;
  if (p.kind === 'file') return { file: save(dir, title, p.ext, p.buf), title, chapters: 0, failed: [] };

  const cache = path.join(dir, '.web-cache', sha(p.url).slice(0, 16));
  const chapters = [], failed = [];
  if (p.kind === 'page') chapters.push({ title, url: p.url, blocks: p.blocks });
  else {
    const skipped = new Set(skip);
    const list = p.chapters.filter((c) => !skipped.has(c.url)).slice(0, maxChapters);
    const known = new Set([p.url, ...p.chapters.map((c) => c.url)]);
    mkdirSync(cache, { recursive: true });
    let streak = 0;
    for (const [i, c] of list.entries()) {
      signal?.throwIfAborted();
      onProgress(i, list.length);
      const f = path.join(cache, `${sha(c.url).slice(0, 24)}.json`);
      try {
        let blocks;
        if (existsSync(f)) blocks = JSON.parse(readFileSync(f, 'utf8'));
        else { blocks = await readChapter(get, c, known); writeFileSync(f, JSON.stringify(blocks)); }
        chapters.push({ ...c, blocks });
        streak = 0;
        log(`[${i + 1}/${list.length}] ${c.title}（${textLength(blocks)} 字符）`);
      } catch (e) {
        failed.push({ ...c, error: e.message });
        log(`[${i + 1}/${list.length}] ✗ ${c.title}：${e.message}`);
        if (++streak >= 5) throw new Error(`连续 5 章读取失败，已停止：${e.message}。已读章节保留，稍后重跑会接着读`);
      }
    }
    if (!chapters.length) throw new Error('没有读到任何章节');
  }
  const file = save(dir, title, '.webbook', JSON.stringify({ title, url: p.url, chapters }, null, 1), p.url);
  if (!failed.length) rmSync(cache, { recursive: true, force: true });
  return { file, title, chapters: chapters.length, failed };
}

/** 同一链接重新导入时更新原文件；不同来源重名时另存，不覆盖。 */
function save(dir, title, ext, data, url) {
  mkdirSync(dir, { recursive: true });
  const same = (f) => {
    const old = readFileSync(f);
    if (old.equals(Buffer.from(data))) return true;
    try { return !!url && JSON.parse(old).url === url; } catch { return false; }
  };
  const base = path.join(dir, safeName(title));
  let f = base + ext;
  if (existsSync(f) && !same(f)) f = `${base}-${sha(url ?? data).slice(0, 8)}${ext}`;
  writeFileSync(f, data);
  return f;
}
