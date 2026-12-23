import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as mupdf from 'mupdf';
import { figureLine, figuresAsText, parseFigure, replaceInside } from '../public/figure.js';
import { composePages, isToc, joinPages, paragraphs } from '../src/layout.mjs';
import { minRect } from '../src/ocr.mjs';
import { createApp } from '../src/server.mjs';
import { answer, makeZip, mockServer } from './helpers.mjs';

const PARA = '学习的关键在于反复练习和及时反馈，只有把知识用到实际问题里，才能真正理解它的含义。';
const html = (title, body) => mupdf.Document.openDocument(Buffer.from(`<html><body><h1>${title}</h1>${body}</body></html>`), 'text/html');
const content = (n) => Array.from({ length: n }, () => `<p>${PARA}</p>`).join('');
/** 带文字的 PDF，每章一页。 */
function textPdf(titles, n = 5) {
  const buf = new mupdf.Buffer(), w = new mupdf.DocumentWriter(buf, 'pdf', '');
  for (const t of titles) { const p = html(t, content(n)).loadPage(0); p.run(w.beginPage(p.getBounds()), mupdf.Matrix.identity); w.endPage(); }
  w.close();
  return Buffer.from(buf.asUint8Array());
}
/** 同样内容的图片。 */
const photo = (title, n = 2) => Buffer.from(html(title, content(n)).loadPage(0).toPixmap([2.5, 0, 0, 2.5, 0, 0], mupdf.ColorSpace.DeviceRGB, false).asJPEG(80));

async function start(t) {
  const app = createApp({ dataDir: mkdtempSync(path.join(tmpdir(), 'btk-')), retryDelayMs: 1 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'x-btk': '1' }, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const upload = (name, buf, to = 'books') => api('POST', `/api/${to}?name=${encodeURIComponent(name)}`, buf);
  const read = (id) => api('POST', `/api/books/${id}/read`);
  const wait = async (id) => {
    for (let i = 0; i < 1200; i++) { const { body } = await api('GET', `/api/books/${id}`); if (!['queued', 'running'].includes(body.job?.status)) return body; await sleep(50); }
    throw new Error('等待超时');
  };
  return { app, base, api, upload, read, wait };
}
const line = (text, y, x0 = 100, x1 = 500, size = 20) => ({ text, x0, x1, y0: y, y1: y + size });

test('版面：折行合并、缩进分段、英文断词、分栏顺序', () => {
  const p = paragraphs([line('　第一段的第一行文字很长很长', 100, 140), line('第一段的第二行', 130, 100, 300), line('第二段开头在这里继续写下去', 160, 140), line('结束。', 190, 100, 160)]);
  assert.deepEqual(p.map((x) => x.text.trim()), ['第一段的第一行文字很长很长第一段的第二行', '第二段开头在这里继续写下去结束。']);
  assert.equal(paragraphs([line('This is an exam-', 100), line('ple of text', 130)])[0].text, 'This is an example of text');
  const two = ['左', '右'].flatMap((s, i) => Array.from({ length: 5 }, (_, k) => line(`${s}${k}`, 200 + k * 30, 100 + i * 300, 350 + i * 300)));
  assert.equal(paragraphs([...two, line('跨栏大标题', 100, 100, 650)]).map((x) => x.text).join(''), '跨栏大标题左0左1左2左3左4右0右1右2右3右4');
});
test('版面：竖排从右到左', () => {
  const v = (text, x) => ({ text, x0: x, x1: x + 20, y0: 100, y1: 500, vertical: true });
  assert.equal(paragraphs([v('第二列', 300), v('第三列', 270), v('第一列', 330)])[0].text, '第一列第二列第三列');
});
test('整书：去页眉页码、接跨页段落、目录页不编入、标题匹配', () => {
  const page = (n, lines) => ({ n, kind: 'ocr', h: 1000, lines: [line('某某书 页眉', 30), ...lines, line(`- ${n} -`, 960, 280, 320)] });
  const pages = [page(1, [line('第一章起源', 200, 100, 250, 40), line('这一段话很长很长写到了这一页的最后一行', 300)]), page(2, [line('下一页接着写完。', 200)]), page(3, [line('新的一页。', 200)])];
  const texts = composePages(pages, [{ page: 1, title: '第一章 起源' }]);
  assert.deepEqual(texts, ['# 第一章 起源\n这一段话很长很长写到了这一页的最后一行', '下一页接着写完。', '新的一页。']);
  assert.equal(joinPages(texts), '# 第一章 起源\n这一段话很长很长写到了这一页的最后一行下一页接着写完。\n新的一页。');
  assert.ok(isToc(Array.from({ length: 6 }, (_, i) => `第${i}章 名称……${i * 10 + 1}`).join('\n')));
  assert.ok(!isToc(`${PARA}\n`.repeat(6)));
});
test('最小外接矩形：倾斜的文字行', () => {
  const a = 0.1, pts = [[0, 0], [200, 0], [200, 20], [0, 20]].map(([x, y]) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]);
  const r = minRect(pts);
  assert.deepEqual([r.w, r.h, r.a].map((v) => Math.round(v * 100) / 100), [200, 20, 0.1]);
});

test('文字版 PDF：直接提取、校对、排课后改动延迟生效', async (t) => {
  const s = await mockServer(answer); t.after(s.close);
  const a = await start(t);
  const pdf = textPdf(['第一章 开始', '第二章 深入', '第三章 总结']);
  const { id } = (await a.upload('教程.pdf', pdf)).body;
  let b = (await a.api('GET', `/api/books/${id}`)).body;
  assert.deepEqual([b.job, b.pages.read, b.pages.total], [null, 0, 3]); // 不会自动开始
  const before = (await a.api('GET', `/api/books/${id}/read/2`)).body;
  assert.deepEqual([before.blocks, before.total], [null, 3]);
  assert.equal((await fetch(`${a.base}/api/books/${id}/pages/2/image`)).status, 200); // 读取前也能看原页
  await a.read(id);
  b = await a.wait(id);
  assert.equal(b.job.status, 'done', b.job.error);
  assert.deepEqual([b.title, b.pages.total, b.pages.ocr, b.pages.low], ['教程', 3, 0, 0]);
  assert.equal((await a.upload('换名.pdf', pdf)).body.existed, true);
  const p1 = (await a.api('GET', `/api/books/${id}/pages/1`)).body;
  assert.ok(p1.text.startsWith('# 第一章 开始\n') || p1.text.startsWith('第一章 开始\n'), p1.text);
  assert.equal(p1.text.split(PARA).length, 6);
  const img = await fetch(`${a.base}/api/books/${id}/pages/1/image`);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.ok((await img.arrayBuffer()).byteLength > 1000);

  await a.api('PUT', `/api/books/${id}/pages/1`, { text: `# 改过的标题\n${PARA}校对过。` });
  assert.match(a.app.lib.bookDb(id).chunks()[0].text, /【改过的标题】[\s\S]*校对过/);
  const model = (await a.api('POST', '/api/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 1 })).body.id;
  const plan = { weeks: 1, daysPerWeek: 1, minutes: 10, lessons: null, modelId: model };
  await a.api('POST', `/api/books/${id}/generate`, plan);
  assert.equal((await a.wait(id)).lessons.ready, 1);
  await a.api('PUT', `/api/books/${id}/pages/2`, { text: `${PARA}再次修改。` });
  assert.ok(!a.app.lib.bookDb(id).chunks().some((c) => c.text.includes('再次修改')));
  assert.equal((await a.api('GET', `/api/books/${id}`)).body.pages.dirty, true);
  await a.api('POST', `/api/books/${id}/generate`, plan);
  b = await a.wait(id);
  assert.equal(b.pages.dirty, false);
  assert.ok(a.app.lib.bookDb(id).chunks().some((c) => c.text.includes('再次修改')));
});

test('OCR：图片合成一本书、暂停后继续、单页重新识别', async (t) => {
  const a = await start(t);
  const parts = [];
  for (const [i, title] of ['第一章 山川', '第二章 河流'].entries()) parts.push((await a.upload(`照片${i + 1}.jpg`, photo(title), 'parts')).body.part);
  const { id } = (await a.api('POST', '/api/merge', { title: '照片书', parts })).body;
  await a.read(id);
  await a.api('POST', `/api/books/${id}/pause`);
  assert.equal((await a.api('GET', `/api/books/${id}`)).body.job.status, 'paused');
  await a.api('POST', `/api/books/${id}/resume`);
  const b = await a.wait(id);
  assert.equal(b.job.status, 'done', b.job.error);
  assert.deepEqual([b.pages.read, b.pages.ocr, b.pages.low], [2, 2, 0]);
  const all = a.app.lib.bookDb(id).chunks().map((c) => c.text).join('\n');
  assert.ok(all.includes(PARA) && all.includes('第一章') && all.includes('第二章'), all);

  await a.api('PUT', `/api/books/${id}/pages/2`, { text: '错误内容' });
  assert.equal((await a.api('POST', `/api/books/${id}/pages/2/ocr`)).status, 200);
  const p = (await a.api('GET', `/api/books/${id}/pages/2`)).body;
  assert.ok(p.text.includes(PARA) && !p.edited);
  assert.deepEqual(readdirSync(a.app.lib.tmp), []);
});

test('图片版 EPUB 自动识别；不能混合的格式会说明', async (t) => {
  const a = await start(t);
  const epub = makeZip({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>',
    'c.opf': '<package><metadata/><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
    'a.xhtml': '<html><body><img src="a.jpg"/></body></html>', 'a.jpg': photo('封面标题', 4),
  });
  const { id } = (await a.upload('图片书.epub', epub)).body;
  await a.read(id);
  const b = await a.wait(id);
  assert.deepEqual([b.title, b.job.status, b.pages.ocr], ['图片书', 'done', 1]);
  const parts = [(await a.upload('a.jpg', photo('甲'), 'parts')).body.part, (await a.upload('b.txt', Buffer.from(PARA), 'parts')).body.part];
  assert.match((await a.api('POST', '/api/merge', { title: 'x', parts })).body.error, /不能与其他格式/);
  assert.match((await a.upload('坏.pdf', Buffer.from('x'))).body.error, /损坏/);
  assert.match((await a.upload('坏.jpg', Buffer.from('x'))).body.error, /图片/);
});

test('课里的书一起开始、暂停、停止；停止后保留读好的页', async (t) => {
  const a = await start(t);
  const ids = [];
  for (const n of ['甲', '乙']) ids.push((await a.upload(`${n}.jpg`, photo(`第一章 ${n}`))).body.id);
  const c = (await a.api('POST', '/api/topics', { title: '课', books: ids })).body.id;
  const all = (action) => a.api('POST', `/api/topics/${c}/read`, { action });
  const status = async () => Promise.all(ids.map(async (id) => (await a.api('GET', `/api/books/${id}`)).body.job?.status ?? null));
  assert.equal((await all('start')).body.count, 2);
  assert.deepEqual(await status(), ['running', 'queued']);
  await all('pause');
  assert.deepEqual(await status(), ['paused', 'paused']); // 暂停第一本时第二本不会接上
  await all('stop');
  assert.deepEqual(await status(), [null, null]);
  await all('start');
  for (const id of ids) { const b = await a.wait(id); assert.equal(b.pages.read, 1, b.job?.error); assert.ok(b.chunks > 0); }
  const loc = (await a.api('GET', `/api/books/${ids[0]}/locate/C001`)).body;
  assert.deepEqual(loc, { book: ids[0], n: 1 });
});

test('图片代替文字：写法、去掉框内文字、截图、分段和提示词', async (t) => {
  const line1 = figureLine({ caption: '图 1 [实验板]', page: 2, spec: '100-100-900-500-90' });
  assert.equal(line1, '![图 1 （实验板）](crop:2:100-100-900-500-90)');
  assert.deepEqual(parseFigure(line1), { caption: '图 1 （实验板）', page: 2, spec: '100-100-900-500-90' });
  assert.equal(parseFigure('![x](http://a/b.png)'), null);
  assert.equal(figuresAsText(`前\n${line1}`), '前\n（此处有图：图 1 （实验板））');
  const frag = [{ text: '正文里说到K4和本书的内容', above: true }, { text: 'K4', inside: true }, { text: '本', inside: true }, { text: 'S8×0502', inside: true }, { text: '图的后面一段' }];
  assert.equal(replaceInside('正文里说到K4和本书的内容\n# 本 K4\nS8×0502\n图的后面一段', frag, 'F'), '正文里说到K4和本书的内容\nF\n图的后面一段');
  assert.equal(replaceInside('正文里说到K4和本书的内容\n图的后面一段', frag, 'F'), '正文里说到K4和本书的内容\nF\n图的后面一段');
  const same = [{ text: 'one.asm' }, { text: '甲', inside: true }, { text: 'one.asm', inside: true }, { text: '乙', inside: true }];
  assert.equal(replaceInside('one.asm\n甲\none. asm\n乙\n图', same, 'F'), 'one.asm\nF\n图');
  assert.equal(joinPages(['这一段话很长很长写到了这一页的最后一行', line1, '新的一页开始']), `这一段话很长很长写到了这一页的最后一行\n${line1}\n新的一页开始`);

  let seen = '';
  const s = await mockServer((p, n, res) => { seen += p; return answer(p, n, res); }); t.after(s.close);
  const a = await start(t);
  const { id } = (await a.upload('教程.pdf', textPdf(['第一章 开始', '第二章 深入']))).body;
  await a.read(id);
  await a.wait(id);
  const p2 = (await a.api('GET', `/api/books/${id}/pages/2`)).body;
  assert.ok(p2.lines.length > 1 && p2.lines[0].x1 > 0);
  const size = async (spec) => { const r = await fetch(`${a.base}/api/books/${id}/pages/2/figure/${spec}`); if (r.status !== 200) return r.status; const i = new mupdf.Image(new Uint8Array(await r.arrayBuffer())); return i.getWidth() / i.getHeight(); };
  const wide = await size('0-0-1000-500-0'), tall = await size('0-0-1000-500-90');
  assert.ok(wide > 1 && Math.abs(wide * tall - 1) < 0.01, `${wide} ${tall}`);
  assert.deepEqual([await size('0-0-2000-500-0'), await size('500-0-400-500-0'), await size('0-0-100-500-45')], [404, 404, 404]);

  await a.api('PUT', `/api/books/${id}/pages/2`, { text: `${p2.text}\n${line1}` });
  const blocks = (await a.api('GET', `/api/books/${id}/read/2`)).body.blocks;
  assert.deepEqual(blocks.at(-1), { text: '图 1 （实验板）', figure: { page: 2, spec: '100-100-900-500-90' } });
  const c = (await a.api('POST', '/api/topics', { title: '课', books: [id] })).body.id;
  const model = (await a.api('POST', '/api/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 1 })).body.id;
  await a.api('POST', `/api/books/${c}/generate`, { weeks: 1, daysPerWeek: 1, minutes: 10, lessons: null, modelId: model });
  assert.equal((await a.wait(c)).lessons.ready, 1);
  assert.ok(seen.includes('此处有图：图 1') && !seen.includes('crop:'));
  const l = (await a.api('GET', `/api/books/${c}/lessons/1`)).body;
  assert.deepEqual(l.figures, [{ caption: '图 1 （实验板）', page: 2, spec: '100-100-900-500-90', book: id }]);
});

test('封面：PDF 跳过空白页、EPUB 自带、上传、选页、课用书的封面', async (t) => {
  const a = await start(t);
  const cover = async (id) => (await a.api('GET', `/api/books/${id}`)).body.cover;
  const size = async (c) => { const r = await fetch(`${a.base}/api/books/${c.book}/cover?v=${c.v}`); assert.equal(r.status, 200); const i = new mupdf.Image(new Uint8Array(await r.arrayBuffer())); return [i.getWidth(), i.getHeight()]; };
  const solid = (w, h) => { const p = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false); p.clear(90); return Buffer.from(p.asJPEG(80)); };
  const set = (id, body) => a.api('PUT', `/api/books/${id}/cover`, body);

  const empty = new mupdf.PDFDocument();
  for (let i = 0; i < 4; i++) empty.insertPage(-1, empty.addPage([0, 0, 300, 400], 0, empty.newDictionary(), i === 1 ? '0 0 150 400 re f' : ''));
  const two = (await a.upload('空白首页.pdf', Buffer.from(empty.saveToBuffer('').asUint8Array()))).body.id;
  const px = new mupdf.Image(new Uint8Array(await (await fetch(`${a.base}/api/books/${two}/cover`)).arrayBuffer())).toPixmap().getPixels();
  assert.ok(px[0] < 40, '应取第 2 页');
  assert.equal((await set(two, { kind: 'page', n: 9 })).status, 404);
  const first = await cover(two);
  assert.equal((await set(two, { kind: 'page', n: 1 })).status, 200);
  assert.ok((await cover(two)).v !== first.v && (await cover(two)).kind === 'page');

  const epub = (await a.upload('书.epub', makeZip({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="O/c.opf"/></rootfiles></container>',
    'O/c.opf': '<package><metadata><meta name="cover" content="p"/></metadata><manifest><item id="p" href="i/c.jpg" media-type="image/jpeg"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
    'O/a.xhtml': `<html><body><h1>第一章</h1>${content(4)}</body></html>`, 'O/i/c.jpg': solid(900, 1280),
  }))).body.id;
  assert.deepEqual(await size(await cover(epub)), [450, 640]);

  const txt = (await a.upload('文.txt', Buffer.from(PARA))).body.id;
  assert.equal(await cover(txt), null);
  assert.match((await set(txt, { kind: 'auto' })).body.error, /没有找到封面/);
  assert.match((await a.upload('x.txt', Buffer.from('x'), `books/${txt}/cover`)).body.error, /JPG/);
  assert.match((await a.upload('x.jpg', Buffer.from('x'), `books/${txt}/cover`)).body.error, /打不开/);

  const c = (await a.api('POST', '/api/topics', { title: '课', books: [txt, epub, two] })).body.id;
  assert.equal((await cover(c)).book, epub);
  await set(c, { kind: 'book', book: two });
  assert.equal((await cover(c)).book, two);
  assert.equal((await set(c, { kind: 'book', book: txt })).status, 400);
  await set(c, { kind: 'none' });
  assert.equal(await cover(c), null);
  assert.equal((await a.upload('x.png', solid(200, 100), `books/${c}/cover`)).status, 200);
  assert.deepEqual([(await cover(c)).book, (await cover(c)).kind, await size(await cover(c))], [c, 'upload', [200, 100]]);

  // 旧书补封面；自己换过的不动
  a.app.lib.bookDb(epub).db.exec("DELETE FROM meta WHERE key = 'cover'");
  const kept = await cover(two);
  await a.app.lib.fillCovers();
  assert.equal((await cover(epub)).kind, 'auto');
  assert.deepEqual(await cover(two), kept);
  assert.deepEqual(readdirSync(a.app.lib.tmp), []);

  // 同时看两本书，不会拿到另一本的页面
  const other = (await a.upload('横.pdf', textPdf(['第一章']))).body.id;
  const ratio = async (id) => { const i = new mupdf.Image(new Uint8Array(await (await fetch(`${a.base}/api/books/${id}/pages/1/image`)).arrayBuffer())); return (i.getWidth() / i.getHeight()).toFixed(2); };
  const want = [await ratio(two), await ratio(other)];
  assert.notEqual(want[0], want[1]);
  assert.deepEqual(await Promise.all([two, other, two, other].map(ratio)), [...want, ...want]);
});
