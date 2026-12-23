import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseMd } from '../public/md.js';
import { chat } from '../src/llm.mjs';
import { parseDocx } from '../src/docx.mjs';
import { createApp } from '../src/server.mjs';
import { preview } from '../src/web.mjs';
import { answer, makeZip, mockServer, sampleText } from './helpers.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'btk-'));
async function start(t, opts = {}) {
  const app = createApp({ dataDir: tmp(), retryDelayMs: 1, importOpts: { allowPrivate: true, delayMs: 0, retryDelayMs: 1 }, ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(close);
  const api = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { 'x-btk': '1', ...headers }, body: typeof body === 'string' || Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
    return { status: r.status, headers: r.headers, body: await r.json() };
  };
  const upload = (name, text) => api('POST', `/api/books?name=${encodeURIComponent(name)}`, text);
  const wait = async (id, ok = (b) => !['queued', 'running'].includes(b.job?.status)) => {
    for (let i = 0; i < 500; i++) { const { body } = await api('GET', `/api/books/${id}`); if (ok(body)) return body; await sleep(10); }
    throw new Error('等待超时');
  };
  const addModel = async (s, extra) => (await api('POST', '/api/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 2, ...extra })).body.id;
  return { app, base, api, upload, wait, addModel, close };
}
const course = (modelId, x = {}) => ({ weeks: 1, daysPerWeek: 3, minutes: 20, lessons: null, modelId, ...x });

test('上传、生成、阅读、标记学完、导出、删除', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const a = await start(t);
  const model = await a.addModel(s);
  const id = (await a.upload('样书.txt', sampleText(12))).body.id;
  assert.equal((await a.upload('换个名.txt', sampleText(12))).body.existed, true);
  assert.equal((await a.api('POST', `/api/books/${id}/generate`, course(model, { lessons: 1 }))).status, 200);
  let b = await a.wait(id);
  assert.deepEqual([b.title, b.job.status, b.lessons.total, b.lessons.ready], ['样书', 'done', 3, 1]);

  await a.api('PUT', `/api/books/${id}/lessons/1`, { done: true });
  const n = s.count;
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  b = await a.wait(id);
  assert.deepEqual([b.lessons.ready, b.lessons.done], [3, 1]); // 已学完的标记保留
  assert.ok(s.count - n <= 6, '读书和排课的结果应重复利用');

  const l = (await a.api('GET', `/api/books/${id}/lessons/1`)).body;
  assert.ok(l.md.includes('## 讲解') && l.audit.length && l.sources.length);
  const c = (await a.api('GET', `/api/books/${id}/chunks/${l.sources[0].id}`)).body;
  assert.ok(c.text.includes('正文'));
  const exp = await fetch(`${a.base}/api/books/${id}/export`);
  assert.ok(!/\[C\d+\]/.test(await exp.text()));

  const dir = path.join(a.app.lib.dir, 'books', id);
  assert.deepEqual(readdirSync(dir).sort(), ['book.db', 'source.txt']);
  assert.equal((await a.api('DELETE', `/api/books/${id}`)).status, 200);
  assert.ok(!existsSync(dir));
  assert.equal((await a.api('GET', `/api/books/${id}`)).status, 404);
});

test('两本书的数据互相独立', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const a = await start(t);
  const model = await a.addModel(s);
  const x = (await a.upload('甲.txt', sampleText(6))).body.id, y = (await a.upload('乙.txt', sampleText(8))).body.id;
  await a.api('POST', `/api/books/${x}/generate`, course(model));
  await a.api('POST', `/api/books/${y}/generate`, course(model));
  await a.wait(x); const b = await a.wait(y);
  assert.equal(b.lessons.ready, 3);
  await a.api('DELETE', `/api/books/${x}`);
  assert.equal((await a.api('GET', `/api/books/${y}/lessons/1`)).status, 200);
});

test('暂停后继续、运行中删除、重启后自动续上', async (t) => {
  let slow = true;
  const s = await mockServer((p, n, res) => {
    if (slow && n > 2) return undefined; // 一直不回答
    return answer(p);
  }); t.after(s.close);
  const dataDir = tmp();
  const a = await start(t, { dataDir });
  const model = await a.addModel(s, { concurrency: 1 });
  const id = (await a.upload('样书.txt', sampleText(12))).body.id;
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  await a.wait(id, (b) => b.job.progress?.done === 2);
  assert.equal((await a.api('POST', `/api/books/${id}/generate`, course(model))).status, 409);
  await a.api('POST', `/api/books/${id}/pause`);
  assert.equal((await a.wait(id)).job.status, 'paused');
  await a.api('POST', `/api/books/${id}/resume`);
  await a.wait(id, (b) => b.job.status === 'running' && b.job.progress?.done === 2);

  const other = (await a.upload('另一本.txt', sampleText(5))).body.id;
  await a.api('POST', `/api/books/${other}/generate`, course(model));
  assert.equal((await a.api('GET', `/api/books/${other}`)).body.job.status, 'queued');
  assert.equal((await a.api('DELETE', `/api/books/${other}`)).status, 200);

  await a.close();
  slow = false;
  const before = s.count;
  const b = await start(t, { dataDir });
  b.app.jobs.start();
  const done = await b.wait(id);
  assert.deepEqual([done.job.status, done.lessons.ready], ['done', 3]);
  assert.ok(s.count > before);
});

test('模型出错时任务失败并说明原因，修好后可接着做', async (t) => {
  let down = true;
  const s = await mockServer((p, n, res) => (down ? void res.writeHead(401).end('bad key') : answer(p))); t.after(s.close);
  const a = await start(t);
  const model = await a.addModel(s);
  const id = (await a.upload('样书.txt', sampleText())).body.id;
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  const b = await a.wait(id);
  assert.equal(b.job.status, 'failed');
  assert.match(b.job.error, /401/);
  down = false;
  await a.api('POST', `/api/books/${id}/resume`);
  assert.equal((await a.wait(id)).job.status, 'done');
});

test('网页导入：预览、去掉不要的章节、补下失败章节', async (t) => {
  let down = true;
  const site = http.createServer((req, res) => {
    const n = req.url.match(/^\/b\/(\d)\.html$/)?.[1];
    if (req.url !== '/b/' && (!n || (n === '2' && down))) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(n ? `<p>${`第${n}页的正文内容。`.repeat(40)}</p>` : `<h1>网页书</h1>${[1, 2, 3, 4].map((i) => `<a href="${i}.html">第${i}章</a>`).join('')}`);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => site.close());
  const url = `http://127.0.0.1:${site.address().port}/b/`;
  const a = await start(t);
  const p = (await a.api('POST', '/api/import/preview', { url })).body;
  assert.deepEqual([p.kind, p.title, p.chapters.length], ['toc', '网页书', 4]);
  const id = (await a.api('POST', '/api/import', { url, title: '我的书', skip: [p.chapters[3].url] })).body.id;
  let b = await a.wait(id);
  assert.deepEqual([b.title, b.job.status, b.source.failed.map((f) => f.title)], ['我的书', 'done', ['第2章']]);
  down = false;
  await a.api('POST', `/api/books/${id}/reimport`);
  b = await a.wait(id);
  assert.equal(b.source.failed.length, 0);
  const text = a.app.lib.bookDb(id).chunks().map((c) => c.text).join('');
  assert.ok(text.includes('第2页') && !text.includes('第4页'));
  assert.deepEqual(readdirSync(path.join(a.app.lib.dir, 'books', id)).filter((f) => f !== '.web-cache').sort(), ['book.db', 'source.webbook']);
});

test('默认不允许通过导入功能读取内网', async (t) => {
  const a = await start(t, { importOpts: {} });
  const r = await a.api('POST', '/api/import/preview', { url: a.base });
  assert.deepEqual([r.status, /内网/.test(r.body.error)], [400, true]);
});

test('登录保护、跨站保护和输错次数限制', async (t) => {
  const a = await start(t, { password: '测试口令' });
  assert.equal((await a.api('GET', '/api/state')).status, 401);
  assert.equal((await fetch(a.base)).status, 200);
  assert.equal((await fetch(`${a.base}/api/login`, { method: 'POST', body: '{}' })).status, 403);
  const ok = await a.api('POST', '/api/login', { name: 'Admin', password: '测试口令' });
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await a.api('GET', '/api/state', undefined, { cookie })).status, 200);
  assert.equal((await a.api('GET', '/api/state', undefined, { cookie: cookie.replace(/\.\d/, '.9') })).status, 401);
  for (let i = 0; i < 10; i++) assert.equal((await a.api('POST', '/api/login', { name: 'admin', password: 'x' })).status, 401);
  assert.equal((await a.api('POST', '/api/login', { name: 'admin', password: '测试口令' })).status, 429);
  assert.equal((await a.api('POST', '/api/login', { name: '没有这个人', password: '测试口令' })).status, 401);
});

test('密钥不会返回给网页，换了服务地址就不沿用', async (t) => {
  const s = await mockServer(() => '{"ok": true}'); t.after(s.close);
  const a = await start(t);
  const id = await a.addModel(s, { apiKey: 'fake-key-for-test' });
  const state = (await a.api('GET', '/api/state')).body;
  assert.equal(state.models[0].hasKey, true);
  assert.ok(!JSON.stringify(state).includes('fake-key'));
  const form = { name: 'x', model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 1 };
  await a.api('PUT', `/api/models/${id}`, { ...form, baseUrl: s.cfg.baseUrl });
  assert.equal(a.app.lib.modelConfig(id).apiKey, 'fake-key-for-test');
  assert.equal((await a.api('POST', '/api/models/test', { ...form, id, baseUrl: s.cfg.baseUrl })).status, 200);
  await a.api('PUT', `/api/models/${id}`, { ...form, baseUrl: 'http://other.example/v1' });
  assert.equal(a.app.lib.modelConfig(id).apiKey, undefined);
  assert.equal((await a.api('POST', '/api/models', { ...form, baseUrl: s.cfg.baseUrl, contextTokens: 5000 })).status, 400);
});

test('上传：不支持的格式和空书会说明原因，不留下垃圾', async (t) => {
  const a = await start(t);
  assert.match((await a.upload('a.pdf', 'x')).body.error, /PDF/);
  assert.match((await a.upload('../../a.txt', '第一章')).body.error, /没有提取到正文/);
  assert.equal((await a.api('GET', '/api/state')).body.books.length, 0);
  assert.deepEqual(readdirSync(path.join(a.app.lib.dir, 'books')), []);
  assert.deepEqual(readdirSync(a.app.lib.tmp), []);
});

test('模型接口不支持某些参数时自动调整', async (t) => {
  const s = await mockServer((p, n, res) => {
    const bad = (m) => void res.writeHead(400).end(m);
    if (s.body.max_tokens) return bad("Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.");
    if ('temperature' in s.body) return bad("'temperature' does not support 0.3");
    if (s.body.response_format?.type === 'json_schema') return bad('This response_format type is unavailable now');
    return '{}';
  }); t.after(s.close);
  const cfg = { ...s.cfg, jsonMode: 'schema' };
  const ask = () => chat(cfg, [{ role: 'user', content: 'x' }], { json: true, schema: {} });
  await ask();
  assert.deepEqual([s.count, s.body.response_format.type, s.body.max_completion_tokens], [4, 'json_object', 3000]);
  await ask();
  assert.equal(s.count, 5);
});

test('讲义 Markdown：列表嵌套、引用编号、换行，HTML 只当文字', () => {
  const md = '## 练习\n**题目**：甲 [C001][C002]\n**答案**：乙\n\n1.  **一**：x\n    *   子项 [C003]。\n\n2.  二\n\n> 引\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<img src=x onerror=alert(1)> [坏](javascript:alert(1))';
  assert.deepEqual(parseMd(md), [
    ['h2', {}, '练习'],
    ['p', {}, ['strong', {}, '题目'], '：甲 ', ['cite', { id: 'C001' }], ['cite', { id: 'C002' }], ['br', {}], ['strong', {}, '答案'], '：乙'],
    ['ol', { start: 1 }, ['li', {}, ['strong', {}, '一'], '：x', ['ul', {}, ['li', {}, '子项 ', ['cite', { id: 'C003' }], '。']]], ['li', {}, '二']],
    ['blockquote', {}, ['p', {}, '引']],
    ['table', {}, ['thead', {}, ['tr', {}, ['th', {}, 'a'], ['th', {}, 'b']]], ['tbody', {}, ['tr', {}, ['td', {}, '1'], ['td', {}, '2']]]],
    ['p', {}, '<img src=x onerror=alert(1)> [坏](javascript:alert(1))'],
  ]);
});

const docx = (body, extra = {}) => makeZip({
  'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`,
  'word/styles.xml': '<w:styles><w:style w:styleId="1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="2"><w:name w:val="heading 2"/></w:style><w:style w:styleId="3"><w:name w:val="heading 3"/></w:style><w:style w:styleId="my"><w:name w:val="我的标题"/><w:basedOn w:val="1"/></w:style></w:styles>',
  ...extra,
});
const wp = (text, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

test('Word：标题、表格、换行、修订和文本框', () => {
  const tc = (s) => `<w:tc>${s}</w:tc>`;
  const b = parseDocx(docx(wp('甲 &amp; 乙', '1') + '<w:p w:x="1"><w:r><w:t>一</w:t></w:r><w:del><w:r><w:delText>删掉</w:delText></w:r></w:del><w:r><w:br/><w:t>二</w:t></w:r></w:p><w:p/>'
    + wp('小节', '2') + wp('更小', '3') + wp('继承', 'my')
    + `<w:tbl><w:tblPr/><w:tr>${tc(wp('a'))}${tc(wp('b') + wp('c'))}</w:tr></w:tbl><w:tbl><w:tr>${tc(wp('x = 1') + wp('y = 2'))}</w:tr></w:tbl>`
    + '<w:p><w:r><mc:AlternateContent><mc:Choice><w:txbxContent><w:p><w:r><w:t>框</w:t></w:r></w:p></w:txbxContent></mc:Choice><mc:Fallback><w:p><w:r><w:t>框</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>外</w:t></w:r></w:p>'));
  assert.deepEqual(b.map((x) => (x.heading ? '#' : '') + x.text), ['#甲 & 乙', '一\n二', '#小节', '更小', '#继承', 'a | b c', 'x = 1', 'y = 2', '框', '外']);
  assert.throws(() => parseDocx(Buffer.from('d0cf11e0a1b1', 'hex')), /加密/);
  assert.throws(() => parseDocx(Buffer.from('abc')), /损坏/);
});

test('多个文件按顺序合成一本书，坏文件说明原因', async (t) => {
  const a = await start(t);
  const part = (name, data) => a.api('POST', `/api/parts?name=${encodeURIComponent(name)}`, data);
  const one = (await part('第一篇.docx', docx(wp('第一篇', '1') + wp('甲的内容')))).body;
  const two = (await part('第二篇.txt', '乙的内容')).body;
  assert.match((await part('坏.docx', 'zzz')).body.error, /坏\.docx.*损坏/);
  assert.match((await part('旧.doc', 'zzz')).body.error, /docx/);
  assert.equal((await a.api('POST', '/api/merge', { title: '', parts: [one.part] })).status, 400);
  assert.equal((await a.api('POST', '/api/merge', { title: 'x', parts: ['../../app'] })).status, 400);
  const { id } = (await a.api('POST', '/api/merge', { title: '合集', parts: [two.part, one.part] })).body;
  assert.equal((await a.api('GET', `/api/books/${id}`)).body.title, '合集');
  assert.equal(a.app.lib.bookDb(id).chunks().map((c) => c.text).join('\n'), '【第二篇】\n乙的内容\n【第一篇】\n甲的内容');
  assert.deepEqual(readdirSync(a.app.lib.tmp), []);
});

test('读不了的链接：提示导出或粘贴', async (t) => {
  const get = async () => { throw new Error('这个网站不允许'); };
  await assert.rejects(preview('https://x.feishu.cn/wiki/abc', { get }), /不允许。飞书文档需要先导出.*Word/);
  await assert.rejects(preview('https://notfeishu.cn/a', { get }), /复制正文后用“粘贴文字”/);
});

test('课：多册排成一套课程，复用单册结果，各册保持独立', async (t) => {
  const prompts = [];
  const s = await mockServer((p) => { prompts.push(p); return answer(p); }); t.after(s.close);
  const a = await start(t);
  const model = await a.addModel(s);
  const [x, y, z] = await Promise.all(['甲', '乙', '丙'].map(async (w) => (await a.upload(`书${w}.txt`, sampleText(6).replaceAll('正文', `${w}册正文`))).body.id));
  const extracts = () => prompts.filter((p) => p.includes('请提取教学所需')).length;
  await a.api('POST', `/api/books/${x}/generate`, course(model));
  const single = await a.wait(x);
  const n = extracts();
  assert.equal(n, single.chunks);

  assert.match((await a.api('POST', '/api/topics', { title: ' ' })).body.error, /名称/);
  const id = (await a.api('POST', '/api/topics', { title: '全套', intro: '简介文字', goal: '我是初学者' })).body.id;
  assert.match((await a.api('POST', `/api/books/${id}/generate`, course(model))).body.error, /还没有书/);
  await a.api('POST', `/api/topics/${id}/books`, { books: [x] });
  await a.api('POST', `/api/topics/${id}/books`, { books: [y, x] }); // 重复加入不会出现两次
  await a.api('PUT', `/api/topics/${id}`, { books: [y, x] });
  const info = (await a.api('GET', `/api/books/${id}`)).body;
  assert.deepEqual([info.title, info.source.intro, info.source.books], ['全套', '简介文字', [y, x]]);
  const other = (await a.api('POST', '/api/topics', { title: '另一门', books: [x] })).body.id; // 一本书可以用在几门课里
  assert.equal((await a.api('GET', `/api/books/${x}`)).body.topics.length, 2);
  assert.match((await a.api('POST', `/api/topics/${id}/books`, { books: [other] })).body.error, /不能放另一门课/);
  await a.api('DELETE', `/api/books/${other}`);
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  let b = await a.wait(id);
  assert.deepEqual([b.job.status, b.lessons.ready, b.chunks, b.changed], ['done', 3, single.chunks * 2, false]);
  assert.equal(extracts(), n * 2, '甲册读过的内容不应重读');
  const chunks = a.app.lib.bookDb(id).chunks();
  assert.ok(chunks[0].chapters[0].startsWith('书乙 / ') && chunks.at(-1).chapters[0].startsWith('书甲 / '));
  assert.equal(new Set(chunks.map((c) => c.id)).size, chunks.length);
  assert.ok(prompts.some((p) => p.includes('请撰写') && p.includes('（出自《书甲》）')));
  for (const w of ['现在设计第', '请撰写']) assert.ok(prompts.some((p) => p.includes(w) && p.includes('我是初学者')));
  assert.ok(!prompts.some((p) => p.includes('请撰写《书甲》') && p.includes('学习者对这门课的要求')));
  assert.equal((await a.api('GET', `/api/books/${x}`)).body.lessons.ready, single.lessons.ready);

  await a.api('PUT', `/api/topics/${id}`, { title: '全套新版', books: [x, y, z] });
  b = (await a.api('GET', `/api/books/${id}`)).body;
  assert.deepEqual([b.title, b.changed], ['全套新版', true]);
  await a.api('DELETE', `/api/books/${z}`);
  assert.deepEqual((await a.api('GET', `/api/books/${id}`)).body.source.books, [x, y]);
  await a.api('DELETE', `/api/books/${id}`);
  const left = (await a.api('GET', '/api/state')).body.books;
  assert.deepEqual(left.map((q) => q.id).sort(), [x, y].sort());
  assert.equal((await a.api('GET', `/api/books/${x}`)).body.lessons.ready, single.lessons.ready);
});

test('用户：设置管理员、增加用户、权限、各自的学习进度', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const a = await start(t);
  const model = await a.addModel(s);
  const id = (await a.upload('书.txt', sampleText(6))).body.id;
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  await a.wait(id);
  await a.api('PUT', `/api/books/${id}/lessons/1`, { done: true }); // 没有账号时的记录，之后归管理员
  assert.equal((await a.api('POST', '/api/users', { name: '小明', password: 'test-pass-1' })).status, 409);
  assert.equal((await a.api('POST', '/api/setup', { name: 'boss', password: '短' })).status, 400);

  const as = (r) => ({ cookie: r.headers.get('set-cookie').split(';')[0] });
  const boss = as(await a.api('POST', '/api/setup', { name: 'boss', password: 'test-pass-0' }));
  assert.equal((await a.api('GET', '/api/state')).status, 401);
  assert.equal((await a.api('POST', '/api/setup', { name: 'x', password: 'test-pass-x' }, boss)).status, 409);
  const u = (await a.api('POST', '/api/users', { name: '小明', password: 'test-pass-1' }, boss)).body;
  assert.match((await a.api('POST', '/api/users', { name: ' 小明 ', password: 'test-pass-1' }, boss)).body.error, /已经有/);
  assert.ok(!JSON.stringify((await a.api('GET', '/api/users', undefined, boss)).body).includes('pass'));

  const ming = as(await a.api('POST', '/api/login', { name: '小明', password: 'test-pass-1' }));
  for (const [m, p, b] of [['GET', '/api/users'], ['POST', '/api/users', { name: 'z', password: 'test-pass-z' }], ['PUT', `/api/users/${u.id}/password`, { password: 'test-pass-z' }], ['DELETE', `/api/users/${u.id}`, {}]])
    assert.equal((await a.api(m, p, b, ming)).status, 403);
  const done = async (h) => (await a.api('GET', `/api/books/${id}`, undefined, h)).body;
  assert.deepEqual([(await done(boss)).lessons.done, (await done(ming)).lessons.done], [1, 0]);
  await a.api('PUT', `/api/books/${id}/lessons/2`, { done: true }, ming);
  assert.deepEqual((await done(ming)).lessonList.map((l) => !!l.done_at), [false, true, false]);
  assert.ok((await a.api('GET', `/api/books/${id}/lessons/1`, undefined, boss)).body.done_at);
  assert.equal((await a.api('POST', `/api/books/${id}/generate`, course(model), ming)).status, 200); // 其他权限相同
  for (let i = 0; i < 200 && (await done(ming)).job.status !== 'done'; i++) await sleep(10);
  assert.deepEqual([(await done(boss)).lessons.done, (await done(ming)).lessons.done], [1, 1]);

  assert.equal((await a.api('POST', '/api/password', { old: '错', password: 'test-pass-2' }, ming)).status, 400);
  const ming2 = as(await a.api('POST', '/api/password', { old: 'test-pass-1', password: 'test-pass-2' }, ming));
  assert.equal((await a.api('GET', '/api/state', undefined, ming)).status, 401); // 旧登录失效
  assert.equal((await a.api('GET', '/api/state', undefined, ming2)).body.user.name, '小明');
  await a.api('PUT', `/api/users/${u.id}/password`, { password: 'test-pass-3' }, boss);
  assert.equal((await a.api('GET', '/api/state', undefined, ming2)).status, 401);
  const admin = (await a.api('GET', '/api/state', undefined, boss)).body.user;
  assert.equal((await a.api('DELETE', `/api/users/${admin.id}`, {}, boss)).status, 400);
  assert.equal((await a.api('DELETE', `/api/users/${u.id}`, {}, boss)).status, 200);
  assert.equal((await a.api('POST', '/api/login', { name: '小明', password: 'test-pass-3' })).status, 401);
  assert.equal(a.app.lib.bookDb(id).sql('SELECT count(*) AS n FROM progress WHERE user = ?').get(u.id).n, 0);
});

test('APP_PASSWORD 是管理员初始密码：网页改过后重启不覆盖，改了环境变量才重设', async (t) => {
  const dataDir = tmp();
  const ok = async (a, password) => (await a.api('POST', '/api/login', { name: 'admin', password })).status === 200;
  let a = await start(t, { dataDir, password: 'first-pass' });
  const cookie = (await a.api('POST', '/api/login', { name: 'admin', password: 'first-pass' })).headers.get('set-cookie').split(';')[0];
  await a.api('POST', '/api/password', { old: 'first-pass', password: 'web-pass-1' }, { cookie });
  await a.close();
  a = await start(t, { dataDir, password: 'first-pass' });
  assert.deepEqual([await ok(a, 'web-pass-1'), await ok(a, 'first-pass')], [true, false]);
  await a.close();
  a = await start(t, { dataDir, password: 'second-pass' });
  assert.equal(await ok(a, 'second-pass'), true);
  await a.close();
  a = await start(t, { dataDir }); // 去掉环境变量也不会变成免登录
  assert.equal((await a.api('GET', '/api/state')).status, 401);
});

test('token 用量：按书、课、模型记录，包括重试；补算旧数据不重复，删除后仍保留', async (t) => {
  let bad = true;
  const s = await mockServer((p, n, res) => { if (bad && p.includes('请撰写')) { bad = false; return '不合格'; } return answer(p, n, res); }); t.after(s.close);
  const dataDir = tmp();
  let a = await start(t, { dataDir });
  const model = await a.addModel(s), second = await a.addModel(s, { name: '第二个', model: 'mock-2' });
  const book = (await a.upload('书.txt', sampleText(6))).body.id;
  await a.api('POST', `/api/books/${book}/generate`, course(model, { writeModelId: second }));
  await a.wait(book);
  const list = async () => (await a.api('GET', '/api/usage')).body;
  const sum = (rows, k = 'calls') => rows.reduce((x, r) => x + r[k], 0);
  let rows = await list();
  assert.equal(sum(rows), s.count);
  assert.deepEqual([...new Set(rows.map((r) => r.model))].sort(), ['模拟', '第二个']);
  assert.ok(rows.every((r) => r.item === book && r.kind === 'book' && r.title === '书' && r.input > 0 && r.output > 0 && !r.estimated && r.at > Date.now() - 3600000));

  const c = (await a.api('POST', '/api/topics', { title: '我的课', books: [book] })).body.id;
  const before = s.count;
  await a.api('POST', `/api/books/${c}/generate`, course(model));
  await a.wait(c);
  assert.equal(sum((await list()).filter((r) => r.kind === 'course')), s.count - before);
  await a.api('POST', '/api/models/test', { name: 'x', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 1 });
  assert.equal(sum((await list()).filter((r) => r.kind === 'test')), 3); // 一次文字，两次看图检查

  // 旧版本没有用量表：从保存的结果补算，课里复制来的结果不重复计入
  rows = (await list()).filter((r) => r.kind !== 'test');
  const total = [sum(rows, 'input'), sum(rows, 'output'), sum(rows)];
  a.app.lib.db.exec('DROP TABLE usage');
  await a.close();
  a = await start(t, { dataDir });
  rows = await list();
  assert.deepEqual([sum(rows, 'input'), sum(rows, 'output'), sum(rows)], total);
  assert.ok(rows.every((r) => r.at === 0));
  await a.api('DELETE', `/api/books/${book}`);
  assert.ok((await list()).some((r) => r.item === book && r.deleted && r.title === '书'));
});

test('token 用量：服务不报告用量时用估算值', async (t) => {
  const s = await mockServer((p, n, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`); }); t.after(s.close);
  let u;
  await chat(s.cfg, [{ role: 'user', content: '请介绍一下你自己' }], { onUsage: (x) => { u = x; } });
  assert.ok(u.estimated && u.input > 0 && u.output > 0);
});

test('原文、书签、笔记和精讲：各人独立，重排后跟着内容走', async (t) => {
  let hold, seen = '';
  const s = await mockServer((p, n, res) => {
    if (!p.includes('选中了下面这段话')) return answer(p, n, res);
    seen = p;
    if (p.includes('等一等')) { hold = res; return undefined; }
    return '### 意思\n这是讲解 [C001]。';
  }); t.after(s.close);
  const a = await start(t);
  const model = await a.addModel(s);
  const id = (await a.upload('书.txt', sampleText(6))).body.id;
  const read = (await a.api('GET', `/api/books/${id}/read/1`)).body;
  assert.deepEqual([read.unit, read.n, read.blocks[0]], ['段', 1, { heading: true, text: '第1章 标题1' }]);
  assert.ok(read.total > 1 && !read.blocks.some((b) => b.text.includes('【')));
  assert.equal((await a.api('GET', `/api/books/${id}/read/999`)).status, 404);
  assert.equal((await a.api('GET', `/api/books/${id}/contents`)).body[0].title, '第1章 标题1');
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  await a.wait(id);
  assert.deepEqual((await a.api('GET', `/api/books/${id}/locate/C002`)).body, { book: id, n: 2 });

  const add = (b, h) => a.api('POST', `/api/books/${id}/marks`, { place: 'source', n: 1, ...b }, h);
  const quote = read.blocks[1].text.slice(0, 10);
  const mark = (await add({ kind: 'bookmark' })).body.id;
  assert.equal((await add({ kind: 'bookmark' })).body.id, mark); // 不重复
  assert.equal((await add({ kind: 'note', text: ' ' })).status, 400);
  assert.equal((await add({ kind: 'explain', modelId: model })).status, 400);
  assert.equal((await add({ kind: 'explain', quote, modelId: '没有' })).status, 400);
  const note = (await add({ kind: 'note', place: 'lesson', n: 2, quote: '讲解内容', start: 5, text: '我的心得' })).body.id;
  await a.api('PUT', `/api/books/${id}/marks/${note}`, { text: '改过的心得' });
  const lesson = (await a.api('GET', `/api/books/${id}/lessons/2`)).body;
  assert.deepEqual(lesson.marks.map((m) => [m.kind, m.text, m.start, m.n]), [['note', '改过的心得', 5, 2]]);

  const until = async (mid, st) => { for (let i = 0; i < 300; i++) { const m = (await a.api('GET', `/api/books/${id}/marks`)).body.marks.find((x) => x.id === mid); if (m?.status === st) return m; await sleep(10); } throw new Error('等待超时'); };
  const calls = s.count;
  const ex = (await add({ kind: 'explain', quote, start: 8, ask: '为什么', modelId: model })).body.id;
  assert.equal((await until(ex, 'done')).text, '### 意思\n这是讲解。');
  assert.ok(seen.includes(quote) && seen.includes('为什么') && seen.includes('原文里的上下文'));
  const ex2 = (await add({ kind: 'explain', place: 'lesson', n: 1, quote: '讲解内容', modelId: model })).body.id;
  await until(ex2, 'done');
  assert.ok(seen.includes('它出自这段讲义') && seen.includes('讲义依据的原文'));
  assert.equal(s.count, calls + 2);
  const usage = (await a.api('GET', '/api/usage')).body.reduce((x, r) => x + r.calls, 0);
  assert.equal(usage, s.count); // 精讲也计入用量
  const slow = (await add({ kind: 'explain', quote, ask: '等一等', modelId: model })).body.id;
  for (let i = 0; i < 200 && !hold; i++) await sleep(5);
  assert.equal((await a.api('DELETE', `/api/books/${id}/marks/${slow}`)).status, 200); // 可以取消

  // 课会列出里面各本书的记录
  const c = (await a.api('POST', '/api/topics', { title: '我的课', books: [id] })).body.id;
  assert.equal((await a.api('GET', `/api/books/${c}/marks`)).body.marks.length, 4);
  assert.equal((await a.api('GET', `/api/books/${c}/read/1`)).status, 400);

  // 重新安排课程：内容变了的课，记录仍保留并说明
  await a.api('POST', `/api/books/${id}/generate`, course(model, { daysPerWeek: 2, minutes: 40 }));
  await a.wait(id);
  const old = (await a.api('GET', `/api/books/${id}/marks`)).body.marks.find((m) => m.id === note);
  assert.deepEqual([old.n, old.text], [null, '改过的心得']);
  assert.match(old.where, /已重新安排/);

  // 原有记录归管理员，其他用户看不到也改不了
  const as = (r) => ({ cookie: r.headers.get('set-cookie').split(';')[0] });
  const boss = as(await a.api('POST', '/api/setup', { name: 'boss', password: 'test-pass-0' }));
  await a.api('POST', '/api/users', { name: '小明', password: 'test-pass-1' }, boss);
  const ming = as(await a.api('POST', '/api/login', { name: '小明', password: 'test-pass-1' }));
  const count = async (h) => (await a.api('GET', `/api/books/${id}/marks`, undefined, h)).body.marks.length;
  assert.deepEqual([await count(boss), await count(ming)], [4, 0]);
  assert.equal((await a.api('DELETE', `/api/books/${id}/marks/${note}`, {}, ming)).status, 404);
  assert.equal((await a.api('PUT', `/api/books/${id}/marks/${note}`, { text: 'x' }, ming)).status, 404);
});

test('停止生成：移出队列，写好的课保留，可以重新开始', async (t) => {
  let hold = true;
  const s = await mockServer((p, n, res) => { if (hold && p.includes('请撰写') && p.includes('第 2/')) return undefined; return answer(p, n, res); }); t.after(s.close);
  const a = await start(t);
  const model = await a.addModel(s, { concurrency: 1 });
  const id = (await a.upload('书.txt', sampleText(6))).body.id;
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  await a.wait(id, (b) => b.lessons.ready === 1);
  await a.api('POST', `/api/books/${id}/stop`);
  const b = (await a.api('GET', `/api/books/${id}`)).body;
  assert.deepEqual([b.job, b.lessons.ready], [null, 1]);
  hold = false;
  await a.api('POST', `/api/books/${id}/generate`, course(model));
  assert.equal((await a.wait(id)).lessons.ready, 3);
});
