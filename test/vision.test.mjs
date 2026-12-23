import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as mupdf from 'mupdf';
import { tableCells, withTables } from '../public/figure.js';
import { joinPages, mend } from '../src/layout.mjs';
import { chat } from '../src/llm.mjs';
import { createApp } from '../src/server.mjs';
import { compare, hasTable, pageList, tidy } from '../src/vision.mjs';
import { answer, mockServer } from './helpers.mjs';

const PARA = '学习的关键在于反复练习和及时反馈，只有把知识用到实际问题里，才能真正理解它的含义。';
function pdf(pages) {
  const buf = new mupdf.Buffer(), w = new mupdf.DocumentWriter(buf, 'pdf', '');
  for (const body of pages) { const p = mupdf.Document.openDocument(Buffer.from(`<html><body>${body}</body></html>`), 'text/html').loadPage(0); p.run(w.beginPage(p.getBounds()), mupdf.Matrix.identity); w.endPage(); }
  w.close();
  return Buffer.from(buf.asUint8Array());
}
/** 每页文字不同，免得被当成重复的页眉。 */
const body = (n) => Array.from({ length: n }, (_, i) => `<p style="margin-top:250pt">${'甲乙丙丁'[i]}页。${PARA}</p>`);
const isImage = (c) => Array.isArray(c) && c[0].image_url.url.startsWith('data:image/jpeg;base64,');

async function start(t, reply, sees = true) {
  let code = '', calls = 0;
  const s = await mockServer((c, n, res) => {
    if (!isImage(c)) return answer(c, n, res);
    if (c.at(-1).text.includes('六位数字')) return sees ? `是 ${code}` : '看不到';
    calls++;
    return reply(calls, res);
  });
  t.after(s.close);
  const app = createApp({ dataDir: mkdtempSync(path.join(tmpdir(), 'btk-')), retryDelayMs: 1 });
  const card = app.lib.pdf.card.bind(app.lib.pdf);
  app.lib.pdf.card = async (x) => { code = x; return card(x); };
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.close());
  const api = async (method, p, body) => { const r = await fetch(`http://127.0.0.1:${app.server.address().port}/api${p}`, { method, headers: { 'x-btk': '1' }, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const wait = async (id) => { for (let i = 0; i < 600; i++) { const { body } = await api('GET', `/books/${id}`); if (!['queued', 'running'].includes(body.job?.status)) return body; await sleep(50); } throw new Error('等待超时'); };
  const model = (await api('POST', '/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 1 })).body.id;
  const add = async (pages) => { const { id } = (await api('POST', `/books?name=${encodeURIComponent('书.pdf')}`, pdf(pages))).body; await api('POST', `/books/${id}/read`); await wait(id); return id; };
  return { app, api, wait, model, add, calls: () => calls };
}

test('整理模型的回答：页眉、标题、表格、公式', () => {
  const raw = '```markdown\n12 Phase 1 • Initiating Process\n\n# Wrong Heading\nChapter One: Start\n\n| a | b |\n|---|---|---|\n| $1 | | x |\n正文 \\(x^2\\) 和 **粗体**\n\nPage 12\n```';
  assert.equal(tidy(raw, { heads: ['Chapter One Start'], edges: ['12', 'Phase 1 • Initiating Process'] }),
    'Wrong Heading\n# Chapter One Start\n| a | b |  |\n| --- | --- | --- |\n| $1 |  | x |\n正文 x² 和 粗体\nPage 12');
  assert.equal(tidy('# 第一章\n内容'), '# 第一章\n内容');
  assert.equal(tidy('（空白页）'), '');
});
test('表格：分段、显示、跨页不误接；连字修复；页码写法', () => {
  const t = '前\n| a | b \\| c |\n| --- | --- |\n| 1 | |\n| d | e |\n| --- | --- |\n| 2 | 3 |\n后';
  const list = withTables(t.split('\n'));
  assert.deepEqual(list.map((x) => x.line ?? x.rows), ['前', [['a', 'b | c'], ['1', '']], [['d', 'e'], ['2', '3']], '后']);
  assert.deepEqual(tableCells('| | x |'), ['', 'x']);
  assert.equal(joinPages(['| 项目名称 | 一共多少钱呢 |', '| 1 | 2 |']), '| 项目名称 | 一共多少钱呢 |\n| 1 | 2 |');
  assert.equal(mend('the fi rst cash fl ow, effi cient profi t defi ned; wifi is on; off the'), 'the first cash flow, efficient profit defined; wifi is on; off the');
  assert.equal(mend('TA B L E 1. 4   Present'), 'TABLE 1.4 Present');
  assert.equal(mend('Yes TA B L E 1. 3 6   Project'), 'Yes TABLE 1.36 Project');
  assert.equal(mend('TABLE 1.4 2 rows'), 'TABLE 1.4 2 rows');
  assert.deepEqual(pageList('3-5，9 4', 10), [3, 4, 5, 9]);
  assert.throws(() => pageList('9-11', 10), /最大 10/);
  const row = (y, n) => Array.from({ length: n }, (_, i) => ({ text: 'x', x0: i * 50, x1: i * 50 + 20, y0: y, y1: y + 10 }));
  assert.ok(hasTable([...row(0, 3), ...row(20, 4), ...row(40, 3)]));
  assert.ok(!hasTable([...row(0, 1), ...row(20, 2), ...row(40, 3)]));
  assert.ok(hasTable([{ text: 'TA B L E 1.6', x0: 0, x1: 1, y0: 0, y1: 1 }]));
});
test('和原来的文字核对：少数字、多数字、漏内容', () => {
  const lines = [{ text: 'The initial investment is $12,337 and 10%' }, { text: 'total 5,000 in year 2' }];
  assert.deepEqual(compare('The initial investment is $12,337 and 10%\ntotal 5000 in year 2', lines), { missing: [], extra: [], short: false });
  assert.deepEqual(compare('The initial investment is $12,387 and 10%', lines), { missing: ['12337', '5000'], extra: ['12387'], short: true });
});
test('Ollama 的图片写法不同', async (t) => {
  const s = await mockServer(() => 'x'); t.after(s.close);
  await chat(s.cfg, [{ role: 'user', content: '看', images: ['QUJD'] }]);
  assert.equal(s.body.messages[0].content[0].image_url.url, 'data:image/jpeg;base64,QUJD');
  assert.equal(s.body.messages[0].images, undefined);
  await chat({ ...s.cfg, api: 'ollama' }, [{ role: 'user', content: '看', images: ['QUJD'] }]).catch(() => {});
  assert.deepEqual(s.body.messages[0], { role: 'user', content: '看', images: ['QUJD'] });
});

test('单页识别、恢复、批量识别、跳过校对过的页、失败的页保留原文', async (t) => {
  const a = await start(t, (n) => (n === 4 ? '```\n```' : `${PARA}\n| 期 | 钱 |\n|---|---|\n| 1 | ${90 + n} |`));
  const id = await a.add(body(4));
  assert.equal((await a.api('POST', `/models/${a.model}/vision`)).body.vision, true);
  assert.equal((await a.api('GET', '/state')).body.models[0].vision, true);
  assert.equal((await a.api('POST', `/books/${id}/pages/1/vision`, { modelId: a.model })).status, 200);
  let p = (await a.api('GET', `/books/${id}/pages/1`)).body;
  assert.deepEqual([p.kind, p.text.includes('| 1 | 91 |'), p.diff], ['ai', true, { missing: [], extra: ['91'], short: false }]);
  assert.ok((await a.api('GET', `/books/${id}/read/1`)).body.blocks.some((b) => b.rows?.[1][1] === '91'));
  assert.ok(a.app.lib.bookDb(id).chunks()[0].text.includes('| 1 | 91 |'));
  await a.api('POST', `/books/${id}/pages/1/restore`);
  p = (await a.api('GET', `/books/${id}/pages/1`)).body;
  assert.deepEqual([p.kind, p.score, p.text.trim()], ['text', 1, `甲页。${PARA}`]);

  await a.api('PUT', `/books/${id}/pages/2`, { text: '我校对过的文字' });
  const w = (await a.api('GET', `/books/${id}/vision`)).body;
  assert.deepEqual([w.total, w.edited, w.ai, w.all], [4, 1, 0, 3]);
  assert.equal((await a.api('POST', `/books/${id}/vision`, { modelId: a.model, which: 'pick', pages: '1-4' })).body.count, 3);
  const b = await a.wait(id);
  assert.equal(b.job.status, 'done', b.job.error);
  assert.deepEqual([b.pages.ai, b.pages.failed, b.pages.dirty], [2, [4], false]);
  assert.equal((await a.api('GET', `/books/${id}/pages/2`)).body.text, '我校对过的文字');
  assert.equal((await a.api('GET', `/books/${id}/pages/4`)).body.text.trim(), `丁页。${PARA}`);
  assert.match((await a.api('POST', `/books/${id}/vision`, { modelId: a.model, which: 'low' })).body.error ?? '', /没有需要识别|^$/);
  assert.ok((await a.api('GET', '/usage')).body.some((u) => u.item === id));
});

test('模型不能看图：提醒，不改文字，不开始任务', async (t) => {
  const a = await start(t, () => '编造的内容', false);
  const id = await a.add([`<p>${PARA}</p>`]);
  assert.equal((await a.api('POST', `/models/${a.model}/vision`)).body.vision, false);
  for (const p of [`/books/${id}/pages/1/vision`, `/books/${id}/vision`]) assert.match((await a.api('POST', p, { modelId: a.model, which: 'all' })).body.error, /“模拟”没有 OCR（看图）功能/);
  assert.equal(a.calls(), 0);
  assert.equal((await a.api('GET', `/books/${id}/pages/1`)).body.kind, 'text');
  const m = { name: 'x', baseUrl: (await a.api('GET', '/state')).body.models[0].baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 1 };
  assert.equal((await a.api('POST', '/models/test', m)).body.vision, false);
});

test('批量识别：暂停后接着做，不重复', async (t) => {
  let hold;
  const a = await start(t, (n, res) => { if (n === 2) { hold = res; return undefined; } return PARA; });
  const id = await a.add(body(3));
  await a.api('POST', `/books/${id}/vision`, { modelId: a.model, which: 'all' });
  while (!hold) await sleep(20);
  await a.api('POST', `/books/${id}/pause`);
  assert.deepEqual(a.app.lib.job(id).params.pages, [2, 3]);
  assert.equal((await a.api('GET', `/books/${id}`)).body.job.status, 'paused');
  await a.api('POST', `/books/${id}/resume`);
  const b = await a.wait(id);
  assert.deepEqual([b.job.status, b.pages.ai, a.calls()], ['done', 3, 4]);
});

test('导出 PDF 和 EPUB：目录、插图、出处编号去掉、译文', async (t) => {
  const s = await mockServer(answer); t.after(s.close);
  const app = createApp({ dataDir: mkdtempSync(path.join(tmpdir(), 'btk-')), retryDelayMs: 1 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}/api`;
  const api = async (method, p, body) => (await fetch(base + p, { method, headers: { 'x-btk': '1' }, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) })).json();
  const wait = async (id) => { for (let i = 0; i < 600; i++) { const b = await api('GET', `/books/${id}`); if (!['queued', 'running'].includes(b.job?.status)) return b; await sleep(50); } throw new Error('等待超时'); };
  const { id } = await api('POST', `/books?name=${encodeURIComponent('书.pdf')}`, pdf(body(3).map((p, i) => `<h1>第${i + 1}章 标题</h1>${p.repeat(6)}`)));
  await api('POST', `/books/${id}/read`); await wait(id);
  const p1 = await api('GET', `/books/${id}/pages/1`);
  await api('PUT', `/books/${id}/pages/1`, { text: `${p1.text}\n![图 1 示意图](crop:1:0-0-1000-400-0)` });
  const model = (await api('POST', '/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 1 })).id;
  await api('POST', `/books/${id}/generate`, { weeks: 1, daysPerWeek: 2, minutes: 10, lessons: null, modelId: model });
  const b = await wait(id);
  assert.ok(b.lessons.ready >= 1, JSON.stringify(b.job));
  const get = async (q) => { const r = await fetch(`${base}/books/${id}/export?${q}`); return { type: r.headers.get('content-type'), name: decodeURIComponent(r.headers.get('content-disposition')), data: Buffer.from(await r.arrayBuffer()) }; };

  const e = await get('format=epub');
  assert.equal(e.type, 'application/epub+zip');
  assert.match(e.name, /书-课程\.epub$/);
  assert.equal(e.data.subarray(30, 58).toString(), 'mimetypeapplication/epub+zip');
  const { readZip } = await import('../src/zip.mjs'), z = readZip(e.data);
  const lesson = z.get('OEBPS/lesson-001.xhtml')().toString();
  assert.ok(lesson.includes('<h2 id="l1">第 1 课') && !/\[C\d+\]/.test(lesson), lesson.slice(0, 300));
  assert.ok(z.has('OEBPS/img/f1.jpg') && z.get('OEBPS/content.opf')().toString().includes('img/f1.jpg') && lesson.includes('图 1 示意图'));
  const book = mupdf.Document.openDocument(e.data, 'application/epub+zip');
  assert.ok(book.loadOutline().some((o) => o.title === '课程简介'));
  assert.ok(!z.has('OEBPS/img/f2.jpg') || (await get('format=epub&figures=0')).data.length < e.data.length);
  assert.ok(!readZip((await get('format=epub&figures=0')).data).has('OEBPS/img/f1.jpg'));

  const p = await get('format=pdf');
  assert.equal(p.type, 'application/pdf');
  const d = mupdf.Document.openDocument(p.data, 'application/pdf'), outline = d.loadOutline();
  assert.deepEqual(outline.map((o) => o.title).slice(0, 2), ['课程简介', '第 1 课　课题']);
  assert.equal(outline[1].page, 2); // 封面、简介之后
  const text = d.loadPage(2).toStructuredText().asText();
  assert.ok(text.includes('学习目标') && !/\[C\d+\]/.test(text), text.slice(0, 200));
  assert.ok((await get('format=md')).data.toString().startsWith('# 《书》课程'));
});
