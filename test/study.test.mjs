import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import en, { server as enServer } from '../public/en.js';
import { fill, translator } from '../public/i18n.js';
import { createApp } from '../src/server.mjs';
import { pieces } from '../src/translate.mjs';
import { answer, mockServer, sampleText } from './helpers.mjs';
import { scan } from './strings.mjs';

const ROOT = path.join(import.meta.dirname, '..');
async function start(t, dataDir = mkdtempSync(path.join(tmpdir(), 'btk-'))) {
  const app = createApp({ dataDir, retryDelayMs: 1 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(close);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = async (method, p, body, cookie = '') => {
    const r = await fetch(base + p, { method, headers: { 'x-btk': '1', cookie }, body: typeof body === 'string' ? body : body && JSON.stringify(body) });
    return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const until = async (get, ok) => { for (let i = 0; i < 500; i++) { const v = await get(); if (ok(v)) return v; await sleep(10); } throw new Error('等待超时'); };
  /** 上传一本书并写好课。 */
  const course = async (s, extra) => {
    const model = (await api('POST', '/api/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 16384, maxOutputTokens: 3000, concurrency: 2, ...extra })).body.id;
    const id = (await api('POST', `/api/books?name=${encodeURIComponent('样书.txt')}`, sampleText(6))).body.id;
    await api('POST', `/api/books/${id}/generate`, { weeks: 1, daysPerWeek: 2, minutes: 20, lessons: null, modelId: model });
    await until(async () => (await api('GET', `/api/books/${id}`)).body, (b) => b.job.status === 'done');
    return { id, model };
  };
  return { app, api, until, course, close, dataDir, base };
}
/** 会翻译的模拟模型：译文是原文前面加 EN。 */
const bilingual = (p, n, res) => {
  const text = p.match(/<text>\n([\s\S]*?)\n<\/text>/)?.[1];
  if (!text) return answer(p, n, res);
  if (p.includes('逐条翻译')) return JSON.stringify({ items: text.split('\n').map((l) => l.replace(/^\d+\. /, 'EN ')) });
  return text.replace(/^(#+ )?(?=\S)/gm, '$1EN ');
};

test('界面文字都有英文译文，占位符一致', () => {
  const { found } = scan(readFileSync(path.join(ROOT, 'public/app.js'), 'utf8'));
  const keys = new Set(found.map((f) => f.key));
  assert.ok(keys.size > 400);
  assert.deepEqual([...keys].filter((k) => !en[k]), [], '这些文字还没有英文译文，请加到 public/en.js');
  assert.deepEqual(Object.keys(en).filter((k) => !keys.has(k)), [], '这些译文已经没有用到');
  const slots = (s) => [...new Set(s.match(/\{\d+/g) ?? [])].sort().join();
  for (const [k, v] of [...Object.entries(en), ...Object.entries(enServer)]) assert.equal(slots(k), slots(v), k);
  // 直接写进代码、没有经过 L() 的中文
  assert.deepEqual(found.filter((f) => !/L\(?$/.test(f.before)).map((f) => f.key), []);
});
test('服务器的错误提示都有英文译文', () => {
  const missing = [];
  for (const f of readdirSync(path.join(ROOT, 'src')).filter((x) => !/^(?:cli|prompts|pipeline)/.test(x))) {
    for (const x of scan(readFileSync(path.join(ROOT, 'src', f), 'utf8')).found) if (/(?:Error|bad)\($/.test(x.before) && !enServer[x.key] && !x.key.startsWith('命令行')) missing.push(`${f}: ${x.key}`);
  }
  assert.deepEqual(missing, []);
  const tr = translator(enServer);
  assert.equal(tr('《甲》：PDF 文件已损坏，无法打开'), '“甲”: The PDF is damaged and can\'t be opened.');
  assert.equal(tr('周数应为 1～52 的整数'), 'Weeks must be a whole number from 1 to 52.');
  assert.equal(tr('第 3 课 虚实'), 'Lesson 3: 虚实');
  assert.equal(tr('HTTP 500'), 'HTTP 500');
  assert.equal(fill('{0} {0|book|books}', [1]), '1 book');
  assert.equal(fill('{0} {0|book|books}', [11]), '11 books');
});

test('翻译时的切分：不拆代码块，图片行单独保留', () => {
  const md = `# 题\n\n${'字'.repeat(300)}\n\n\`\`\`\na\n\nb\n\`\`\`\n\n${'文'.repeat(300)}`;
  const p = pieces(md, 310, false);
  assert.equal(p.length, 2);
  assert.ok(p.some((x) => x.text.includes('```\na\n\nb\n```')));
  assert.equal(p.map((x) => x.text).join('\n').replace(/\s/g, ''), md.replace(/\s/g, ''));
  const fig = '![图](crop:2:0-0-500-500-0)';
  assert.deepEqual(pieces(`甲\n乙\n${fig}\n丙`, 100, true), [{ text: '甲\n乙', keep: false }, { text: fig, keep: true }, { text: '丙', keep: false }]);
});

test('讲义翻译：单节、全部、目录、重译、导出；精讲可选语言', async (t) => {
  let bad = 0, last = '';
  const s = await mockServer((p, n, res) => { last = p; const r = bilingual(p, n, res); return bad && p.includes('<text>') && bad-- ? r.replace(/\[C\d+\]/g, '') : r; }); t.after(s.close);
  const a = await start(t), { id, model } = await a.course(s);
  const lesson = async (n = 1) => (await a.api('GET', `/api/books/${id}/lessons/${n}?lang=en`)).body;
  assert.equal((await lesson()).translation, null);
  assert.equal((await a.api('POST', `/api/books/${id}/translate`, { place: 'lesson', n: 1, lang: 'xx', modelId: model })).status, 400);
  assert.equal((await a.api('POST', `/api/books/${id}/translate`, { place: 'lesson', n: 9, lang: 'en', modelId: model })).status, 409);

  bad = 2; // 两次都丢了出处编号，要补回来
  await a.api('POST', `/api/books/${id}/translate`, { place: 'lesson', n: 1, lang: 'en', modelId: model });
  const l = await a.until(lesson, (x) => x.translation.status === 'done');
  assert.match(l.translation.title, /^EN 课题/);
  assert.match(l.translation.text, /^## EN 学习目标/m);
  assert.match(l.translation.text, /\[C\d+\]/);
  assert.ok(l.md.includes('## 学习目标'), '原稿不变');
  assert.equal((await a.api('GET', `/api/books/${id}/lessons/1?lang=ja`)).body.translation, null);

  assert.equal((await a.api('POST', `/api/books/${id}/translate`, { place: 'all', lang: 'en', modelId: model })).body.count, 2); // 目录和第 2 课
  const book = async () => (await a.api('GET', `/api/books/${id}?lang=en`)).body;
  const b = await a.until(book, (x) => !x.translation.working);
  assert.deepEqual([b.translation.total, b.translation.done, b.translation.failed], [2, 2, 0]);
  assert.deepEqual([b.translation.overview, b.translation.themes, b.translation.titles.length], ['EN 全书概览', ['EN 主题一'], 2]);
  assert.equal((await a.api('POST', `/api/books/${id}/translate`, { place: 'all', lang: 'en', modelId: model })).body.count, 0);
  assert.equal((await a.api('POST', `/api/books/${id}/translate`, { place: 'lesson', n: 1, lang: 'en', modelId: model, force: true })).body.count, 1);
  await a.until(book, (x) => !x.translation.working);
  const md = await (await fetch(`${a.base}/api/books/${id}/export?lang=en`)).text();
  assert.ok(md.includes('EN 全书概览') && md.includes('## 1. EN 课题') && !/\[C\d+\]/.test(md));

  // 选中译文里的话，用英文精讲，并带上译文作上下文
  const m = (await a.api('POST', `/api/books/${id}/marks`, { kind: 'explain', place: 'lesson', n: 1, start: 0, quote: 'EN 讲解内容。', modelId: model, lang: 'en' })).body.id;
  await a.until(async () => (await lesson()).marks, (x) => x.find((k) => k.id === m).status === 'done');
  assert.ok(last.includes('全文用英文（English）写') && last.includes('## EN 讲解'));
});

test('原文翻译、失败后重试、停止', async (t) => {
  let mode = 'fail', hold;
  const s = await mockServer((p, n, res) => {
    if (!p.includes('<text>')) return answer(p, n, res);
    if (mode === 'fail') { res.writeHead(401).end('bad key'); return undefined; }
    if (mode === 'hold') { hold = res; return undefined; }
    return bilingual(p, n, res);
  }); t.after(s.close);
  const a = await start(t), { id, model } = await a.course(s);
  const page = async () => (await a.api('GET', `/api/books/${id}/read/1?lang=en`)).body;
  const go = (x = { place: 'source', n: 1 }) => a.api('POST', `/api/books/${id}/translate`, { lang: 'en', modelId: model, ...x });
  await go();
  const f = await a.until(page, (p) => p.translation?.status === 'failed');
  assert.match(f.translation.error, /401/);
  mode = 'ok';
  await go();
  const p = await a.until(page, (x) => x.translation.status === 'done');
  assert.ok(p.translation.blocks.length > 1 && p.translation.blocks.every((x) => x.text.startsWith('EN ')) && p.translation.blocks[0].heading);
  assert.ok(!p.blocks[0].text.startsWith('EN'));

  mode = 'hold';
  await go({ place: 'all' });
  await a.until(async () => hold, Boolean);
  assert.equal((await a.api('DELETE', `/api/books/${id}/translate`)).status, 200);
  const b = (await a.api('GET', `/api/books/${id}?lang=en`)).body.translation;
  assert.deepEqual([b.working, b.done, b.failed], [0, 0, 0]);
  assert.equal((await page()).translation.status, 'done', '翻好的保留');
  // 翻译中途退出程序，重启后可以重试
  hold = null;
  await go({ place: 'all' });
  await a.until(async () => hold, Boolean);
  await a.close();
  const c = await start(t, a.dataDir);
  const v = (await c.api('GET', `/api/books/${id}?lang=en`)).body.translation;
  assert.deepEqual([v.working, v.failed > 0], [0, true]);
  assert.equal((await c.api('DELETE', `/api/books/${id}`)).status, 200);
});

test('未读、正在读、已读：自动判断、手动设置、各用户分开', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const a = await start(t), { id } = await a.course(s);
  let cookie = '';
  const state = async (c = cookie) => (await a.api('GET', '/api/state', undefined, c)).body.books.find((b) => b.id === id).reading;
  const set = (status, c = cookie) => a.api('PUT', `/api/books/${id}/reading`, { status }, c);
  assert.deepEqual(await state(), { status: 'unread', opened: null });
  await a.api('GET', `/api/books/${id}/read/1`);
  assert.equal((await state()).status, 'reading');
  for (const n of [1, 2]) await a.api('PUT', `/api/books/${id}/lessons/${n}`, { done: true });
  assert.equal((await state()).status, 'read');
  await set('unread');
  assert.equal((await state()).status, 'unread');
  await a.api('GET', `/api/books/${id}/lessons/1`);
  assert.equal((await state()).status, 'read'); // 再打开后恢复自动判断
  await set('reading');
  assert.equal((await set('x')).status, 400);
  assert.equal((await state()).status, 'reading');

  cookie = (await a.api('POST', '/api/setup', { name: 'boss', password: 'test-pass-1' })).cookie;
  assert.equal((await state()).status, 'reading', '原来的状态归管理员');
  const u = (await a.api('POST', '/api/users', { name: 'amy', password: 'test-pass-2' }, cookie)).body.id;
  const amy = (await a.api('POST', '/api/login', { name: 'amy', password: 'test-pass-2' })).cookie;
  assert.equal((await state(amy)).status, 'unread');
  await set('read', amy);
  assert.deepEqual([(await state(amy)).status, (await state()).status], ['read', 'reading']);
  await a.api('DELETE', `/api/users/${u}`, {}, cookie);
  assert.equal(a.app.lib.db.prepare('SELECT count(*) n FROM reading').get().n, 1);
});
