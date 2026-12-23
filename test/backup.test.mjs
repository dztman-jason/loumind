import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../src/server.mjs';
import { mockServer, sampleText } from './helpers.mjs';

async function device(t) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'btk-'));
  const app = createApp({ dataDir, retryDelayMs: 1 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const d = { app, dataDir, cookie: '' };
  d.api = async (method, p, body, cookie = d.cookie) => {
    const r = await fetch(base + p, { method, headers: { 'x-btk': '1', cookie }, body: typeof body === 'string' || Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
    const x = { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie')?.split(';')[0] };
    return x;
  };
  d.ok = async (...a) => { const r = await d.api(...a); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  d.add = async (name, text) => (await d.ok('POST', `/api/books?name=${encodeURIComponent(name)}`, text)).id;
  d.make = async (id, model, x) => { await d.ok('POST', `/api/books/${id}/generate`, { weeks: 1, daysPerWeek: 2, minutes: 20, lessons: null, modelId: model, ...x }); for (;;) { const b = await d.ok('GET', `/api/books/${id}`); if (!['queued', 'running'].includes(b.job.status)) { assert.equal(b.job.status, 'done', b.job.error); return b; } await sleep(10); } };
  d.model = async (s) => (await d.ok('POST', '/api/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 2 })).id;
  d.save = async (ids, mine = true, cookie = d.cookie) => { const r = await fetch(`${base}/api/backup?ids=${ids}&name=${encodeURIComponent('备份')}${mine ? '&mine=1' : ''}`, { headers: { cookie } }); assert.equal(r.status, 200); const b = Buffer.from(await r.arrayBuffer()); assert.equal(b.length, Number(r.headers.get('content-length'))); return b; };
  d.open = (buf, name = '备份.btk') => d.api('POST', `/api/backup?name=${encodeURIComponent(name)}`, buf);
  d.load = async (buf, replace = []) => { const o = await d.open(buf); assert.equal(o.status, 200, JSON.stringify(o.body)); return { items: o.body.items, ...await d.ok('POST', `/api/backup/${o.body.token}`, { replace }) }; };
  d.tidy = () => assert.deepEqual(readdirSync(path.join(dataDir, 'tmp')), []);
  return d;
}
const note = (text) => ({ kind: 'note', place: 'lesson', n: 1, quote: '目标', start: 0, text });

test('一本书连同原书、课程和自己的记录搬到另一台设备', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const a = await device(t), b = await device(t);
  const model = await a.model(s), id = await a.add('甲.txt', sampleText(8));
  await a.make(id, model, { lessons: 1 });
  await a.ok('PUT', `/api/books/${id}/lessons/1`, { done: true });
  await a.ok('POST', `/api/books/${id}/marks`, note('我的笔记'));
  const file = await a.save(id);
  a.tidy();
  assert.ok(!file.includes(s.cfg.baseUrl), '不带走模型服务的地址');

  const r = await b.load(file);
  assert.deepEqual([r.added, r.replaced, r.kept, r.id], [1, 0, 0, id]);
  b.tidy();
  const x = await a.ok('GET', `/api/books/${id}`), y = await b.ok('GET', `/api/books/${id}`);
  assert.deepEqual([y.title, y.tokens, y.chunks, y.lessons, y.reading.status], [x.title, x.tokens, x.chunks, x.lessons, x.reading.status]);
  assert.deepEqual([y.lessons.ready, y.lessons.total, y.lessons.done, y.job], [1, 2, 1, null]);
  assert.equal((await b.ok('GET', `/api/books/${id}/lessons/1`)).md, (await a.ok('GET', `/api/books/${id}/lessons/1`)).md);
  assert.equal((await b.ok('GET', `/api/books/${id}/marks`)).marks[0].text, '我的笔记');
  for (const f of ['source.txt']) assert.deepEqual(readFileSync(path.join(b.dataDir, 'books', id, f)), readFileSync(path.join(a.dataDir, 'books', id, f)));

  // 模型设置相同时，接着写剩下的课，读过的不用再读
  const n = s.count, done = await b.make(id, await b.model(s));
  assert.equal(done.lessons.ready, 2);
  assert.equal(done.lessons.done, 1);
  assert.ok(s.count - n <= 2, `又请求了 ${s.count - n} 次`);
  assert.equal((await b.add('甲.txt', sampleText(8))), id); // 再上传原书会认出来
});

test('课和课里的书一起搬，编号不同也能对上', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const a = await device(t), b = await device(t);
  const model = await a.model(s), one = await a.add('甲.txt', sampleText(6)), two = await a.add('乙.txt', sampleText(5) + '另一本');
  const c = (await a.ok('POST', '/api/topics', { title: '我的课', intro: '简介', goal: '', books: [two, one] })).id;
  await a.make(c, model);
  const mine = await b.add('别名.txt', sampleText(6)); // 这台设备上已有同样的书，编号不同
  assert.notEqual(mine, one);
  const r = await b.load(await a.save(c));
  assert.deepEqual([r.added, r.kept, r.id, r.items.map((x) => [x.title, x.topic])], [2, 1, c, [['乙', false], ['甲', false], ['我的课', true]]]);
  const y = await b.ok('GET', `/api/books/${c}`);
  assert.deepEqual([y.source.books, y.changed, y.source.intro], [[two, mine], false, '简介']);
  const ids = new Set(b.app.lib.bookDb(c).chunks().map((x) => x.origin.book));
  assert.deepEqual(ids, new Set([two, mine]));
  const last = b.app.lib.bookDb(c).chunks().at(-1).id;
  assert.equal((await b.ok('GET', `/api/books/${c}/locate/${last}`)).book, mine);
  // 再导入一次：全部已有，默认都不动
  const again = await b.load(await a.save(`${c},${one}`));
  assert.deepEqual([again.added, again.replaced, again.kept], [0, 0, 3]);
});

test('替换已有的书：课程换掉，所有人的记录留下；只导出自己的记录', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const a = await device(t), b = await device(t);
  a.cookie = (await a.api('POST', '/api/setup', { name: '管理', password: 'x'.repeat(10) })).cookie;
  await a.ok('POST', '/api/users', { name: '家人', password: 'y'.repeat(10) });
  const other = (await a.api('POST', '/api/login', { name: '家人', password: 'y'.repeat(10) }, '')).cookie;
  const id = await a.add('甲.txt', sampleText(8));
  await a.make(id, await a.model(s));
  await a.ok('POST', `/api/books/${id}/marks`, note('管理员的笔记'));
  assert.equal((await a.api('POST', `/api/books/${id}/marks`, note('家人的笔记'), other)).status, 200);
  const file = await a.save(id);
  assert.ok(file.includes('管理员的笔记') && !file.includes('家人的笔记'));
  assert.ok(!(await a.save(id, false)).includes('管理员的笔记'));

  const mine = await b.add('旧名.txt', sampleText(8)); // 只有原书，没有课程
  await b.ok('POST', `/api/books/${mine}/marks`, { kind: 'note', place: 'source', n: 1, quote: '标题1', start: 0, text: '原文上的笔记' });
  const topic = (await b.ok('POST', '/api/topics', { title: '课', books: [mine] })).id;
  const r = await b.load(file, [id]);
  assert.deepEqual([r.replaced, r.id, r.items[0].existing], [1, mine, { title: '旧名', lessons: 0 }]);
  b.tidy();
  const y = await b.ok('GET', `/api/books/${mine}`);
  assert.deepEqual([y.title, y.lessons.ready, y.topics.map((x) => x.id)], ['甲', 2, [topic]]);
  assert.deepEqual((await b.ok('GET', `/api/books/${mine}/marks`)).marks.map((m) => m.text).sort(), ['原文上的笔记', '管理员的笔记'].sort());
  // 在原设备上恢复：别人的笔记不受影响，也不会变成我的
  await a.ok('PUT', `/api/books/${id}/lessons/1`, { done: true });
  await a.load(file, [id]);
  assert.deepEqual((await a.ok('GET', `/api/books/${id}/marks`)).marks.map((m) => m.text), ['管理员的笔记']);
  assert.deepEqual((await a.api('GET', `/api/books/${id}/marks`, undefined, other)).body.marks.map((m) => m.text), ['家人的笔记']);
  assert.equal((await a.ok('GET', `/api/books/${id}`)).lessons.done, 1);
});

test('损坏、不完整、伪造和过期的备份都不会改动书架', async (t) => {
  const a = await device(t), b = await device(t), id = await a.add('甲.txt', sampleText(6)), file = await a.save(id);
  const flip = Buffer.from(file); flip[file.indexOf('这是第3章')] ^= 1;
  const path2 = Buffer.from(file.toString('latin1').replaceAll('"source.txt"', '"../../.txt"'), 'latin1');
  for (const bad of [flip, file.subarray(0, file.length >> 1), file.subarray(0, file.length - 1024), Buffer.from('不是备份'), Buffer.alloc(0), path2]) {
    const r = await b.open(bad);
    assert.deepEqual([r.status, r.body.error], [400, '备份文件已损坏或不完整，请重新导出']);
  }
  assert.equal((await b.open(file, '甲.zip')).body.error, '请选择 .btk 备份文件');
  const o = await b.ok('POST', '/api/backup?name=a.btk', file);
  await b.ok('DELETE', `/api/backup/${o.token}`);
  assert.equal((await b.api('POST', `/api/backup/${o.token}`, { replace: [] })).status, 404);
  b.tidy();
  assert.equal((await b.ok('GET', '/api/state')).books.length, 0);
  assert.ok(!existsSync(path.join(b.dataDir, 'books', id)));
  assert.equal((await a.api('GET', '/api/backup?ids=&name=x')).status, 409);
  assert.equal((await a.api('GET', '/api/backup?ids=abc&name=x')).status, 404);
});
