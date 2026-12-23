import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { download, isPrivate } from '../src/fetch.mjs';
import { parseBook } from '../src/parse.mjs';
import { extractMain, findChapters, importBook, parseRobots, preview } from '../src/web.mjs';

const para = (s) => `<p>${s}${'这是书里的一句正文。'.repeat(12)}</p>`;
async function site(t, pages) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    let p = pages[req.url];
    if (typeof p === 'function') p = p();
    if (p === undefined) { res.writeHead(404).end(); return; }
    if (typeof p === 'string') p = { body: p };
    res.writeHead(p.status ?? 200, { 'content-type': 'text/html; charset=utf-8', ...p.headers }).end(p.body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}`, hits };
}
const opts = { allowPrivate: true, delayMs: 0, retryDelayMs: 1 };
const tmp = () => mkdtempSync(path.join(tmpdir(), 'btk-'));

test('内网地址默认拒绝，包括跳转和域名解析', async (t) => {
  for (const ip of ['127.0.0.1', '192.168.1.1', '10.0.0.2', '172.20.0.1', '::1', 'fd00::1', '::ffff:192.168.1.1']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111', '198.18.0.5']) assert.ok(!isPrivate(ip), ip);
  const s = await site(t, { '/a': 'x' });
  await assert.rejects(download(`${s.base}/a`), /内网/);
  await assert.rejects(download(s.base.replace('127.0.0.1', 'localhost')), /内网/);
  await assert.rejects(download('file:///etc/passwd', opts), /http/);
  assert.equal(s.hits.length, 0);
});

test('目录识别：去掉最新章节重复、推荐书和导航', () => {
  const ch = (n) => `<li><a href="/read/12/${n}.html">第${n}章 标题${n}</a></li>`;
  const html = `<nav><a href="/">首页</a><a href="/top">排行</a></nav><div>最新：${ch(6)}${ch(5)}</div><a href="/book/99.html">推荐书</a><ul>${[1, 2, 3, 4, 5, 6].map(ch).join('')}</ul><a href="/book/77.html">另一本</a>`;
  assert.deepEqual(findChapters(html, new URL('http://x.com/book/12.html')).map((c) => c.title), [1, 2, 3, 4, 5, 6].map((n) => `第${n}章 标题${n}`));
  const wiki = `<a href="/wiki/A">a</a><a href="/wiki/B">b</a><a href="/wiki/C">c</a><a href="/wiki/D">d</a><a href="/wiki/Book/1">一</a><a href="/wiki/Book/2#x">二</a><a href="/wiki/Book/3">三</a>`;
  assert.deepEqual(findChapters(wiki, new URL('http://x.com/wiki/Book')).map((c) => c.title), ['一', '二', '三']);
  const article = para('甲').repeat(40) + [1, 2, 3, 4].map((n) => `<a href="/wiki/${n}">词${n}</a>`).join('');
  assert.deepEqual(findChapters(article, new URL('http://x.com/wiki/Z')), []);
});

test('正文提取：去掉导航、评论、隐藏内容，标签不闭合也不丢字', () => {
  const b = extractMain(`<html><head><title>t</title></head><body><header><a href="/">首页</a><a href="/b">书库</a></header><div id="wrap"><div class="sidebar">热门推荐</div><div id="content"><h1>第一章</h1><p title="a hidden b">甲${'文'.repeat(200)}<p>乙<b>重点</b>尾<div style="display:none">防盗字</div></div><div class="comments">写得好</div></div><footer>版权</footer></body></html>`);
  assert.deepEqual(b.map((x) => x.text), ['第一章', `甲${'文'.repeat(200)}`, '乙重点尾']);
});

test('robots.txt：最长规则优先，支持通配符', () => {
  const r = parseRobots('User-agent: Bad\nDisallow: /\n\nUser-agent: *\nCrawl-delay: 2\nDisallow: /private/\nAllow: /private/ok\nDisallow: /*.php$');
  const ok = (p) => r.allowed(new URL(p, 'http://x.com'));
  assert.equal(r.delay, 2);
  assert.deepEqual(['/a', '/private/x', '/private/ok1', '/a.php', '/a.php5'].map(ok), [true, false, true, false, true]);
});

test('导入：分页合并、GBK、gzip、断点补读，结果可直接解析', async (t) => {
  let down = true;
  const gbk = Buffer.concat([Buffer.from('<html><head><meta charset="gb2312"></head><body><p>'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), Buffer.from(' abcdefghijklmnopqrstuvwxyz</p></body></html>')]);
  const s = await site(t, {
    '/b/': { status: 302, headers: { location: '/b/index.html' } },
    '/b/index.html': `<title>网页书 - 某站</title><h1>网页书</h1>${[1, 2, 3].map((n) => `<a href="${n}.html">第${n}章</a>`).join(' ')}`,
    '/b/1.html': `<h1>第1章</h1>${para('一甲')}<a href="1_2.html">下一页</a>`,
    '/b/1_2.html': `${para('一乙')}<a href="2.html">下一页</a>`,
    '/b/2.html': { headers: { 'content-type': 'text/html' }, body: gbk },
    '/b/3.html': () => down ? { status: 500, body: '' } : { headers: { 'content-encoding': 'gzip' }, body: gzipSync(para('三')) },
  });
  const dir = tmp();
  const a = await importBook(`${s.base}/b/`, dir, opts);
  assert.deepEqual([a.title, a.chapters, a.failed.map((c) => c.title)], ['网页书', 2, ['第3章']]);
  down = false; s.hits.length = 0;
  const b = await importBook(`${s.base}/b/`, dir, opts);
  assert.deepEqual([b.chapters, b.failed.length, b.file], [3, 0, a.file]);
  assert.ok(!s.hits.includes('/b/1.html'));
  assert.ok(!existsSync(path.join(dir, '.web-cache', 'x')));
  const book = parseBook(b.file);
  assert.equal(book.title, '网页书');
  assert.deepEqual(book.blocks.map((x) => (x.heading ? '#' : '') + x.text.slice(0, 3)), ['#第1章', '一甲这', '一乙这', '#第2章', '你好 ', '#第3章', '三这是']);
  const before = readFileSync(b.file);
  await importBook(`${s.base}/b/`, dir, opts);
  assert.deepEqual(readFileSync(b.file), before);
});

test('导入：单页书、TXT 直链、空壳页、拒绝访问', async (t) => {
  const s = await site(t, {
    '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /no' },
    '/one': `<h1>单页书</h1><h2>上篇</h2>${para('上').repeat(3)}<h2>下篇</h2>${para('下').repeat(3)}`,
    '/%E4%B9%A6.txt': { headers: { 'content-type': 'text/plain; charset=utf-8' }, body: '第一章 起点\n正文内容' },
    '/spa': '<title>x</title><div id="app"></div><script>1</script>',
    '/403': { status: 403, body: '' }, '/no/1': 'x',
  });
  const dir = tmp();
  const one = await importBook(`${s.base}/one`, dir, opts);
  assert.deepEqual(parseBook(one.file).blocks.filter((b) => b.heading).map((b) => b.text), ['单页书', '上篇', '下篇']);
  const txt = await importBook(`${s.base}/书.txt`, dir, opts);
  assert.deepEqual([txt.title, parseBook(txt.file).blocks.length], ['书', 2]);
  await assert.rejects(preview(`${s.base}/spa`, opts), /脚本动态加载/);
  await assert.rejects(preview(`${s.base}/403`, opts), /拒绝访问/);
  await assert.rejects(preview(`${s.base}/no/1`, opts), /robots/);
  await assert.rejects(preview('abc', opts), /链接格式/);
});

test('代码块保留换行和缩进，单页书按文字识别章节', async (t) => {
  const b = extractMain('<body><p>例子：</p><pre><span>def</span> f():\n    <b>return</b> 1 &lt; 2\n</pre></body>');
  assert.deepEqual(b.map((x) => x.text), ['例子：', 'def f():\n    return 1 < 2']);
  const s = await site(t, { '/one': `<h1>书</h1><p>第一回 起</p>${para('甲').repeat(3)}<p>第二回 承</p>${para('乙').repeat(3)}` });
  const p = await preview(`${s.base}/one`, opts);
  assert.deepEqual(p.blocks.filter((x) => x.heading).map((x) => x.text), ['书', '第一回 起', '第二回 承']);
});
