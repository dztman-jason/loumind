import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bookLang, search, split, terms } from '../src/ask.mjs';
import { createApp } from '../src/server.mjs';
import { mockServer } from './helpers.mjs';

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
  const model = async (s, extra) => (await api('POST', '/api/models', { name: '模拟', baseUrl: s.cfg.baseUrl, model: 'mock', contextTokens: 8192, maxOutputTokens: 2000, concurrency: 2, ...extra })).body.id;
  const book = async (name, text) => (await api('POST', `/api/books?name=${encodeURIComponent(`${name}.txt`)}`, text)).body.id;
  const ask = async (id, b, cookie) => {
    const r = await api('POST', `/api/books/${id}/asks`, b, cookie);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const list = await until(async () => (await api('GET', `/api/books/${id}/asks/${r.body.thread}`, undefined, cookie)).body.list, (l) => l.at(-1).status !== 'running');
    return { ...list.at(-1), count: list.length };
  };
  return { app, base, api, until, model, book, ask, close, dataDir };
}
/** 一本长书：第 k 章讲一种元件，其余是填充。 */
const long = (key, chapters = 30) => Array.from({ length: chapters }, (_, i) => `第${i + 1}章 标题${i + 1}\n` + (i === 17 ? `${key}的导通电压约为零点七伏。\n` : '') + Array.from({ length: 5 }, (_, j) => `第${i + 1}章第${j + 1}段，` + '用来填充篇幅的普通文字。'.repeat(20)).join('\n')).join('\n');
const kind = (p) => (p.includes('"queries"') ? 'plan' : p.includes('做笔记') ? 'notes' : 'answer');
const idOf = (p, key) => p.match(new RegExp(`\\[(C\\d+)\\]（[^\\n]*）\\n${key}的导通`))?.[1];

test('查找：中文词、简繁体、英文和型号', () => {
  const list = ['二极管具有单向导电性', '三極體可以放大電流', 'The basic idea of ICs', 'AT89C51 单片机的引脚', '天气很好'].map((text) => ({ chapter: '', text }));
  assert.equal(search(list, ['二极管'])[0], 0);
  assert.equal(search(list, ['放大电流'])[0], 1);
  assert.deepEqual(search(list, ['ic']), [2]);
  assert.deepEqual(search(list, ['at89c51']), [3]);
  assert.deepEqual(search(list, ['量子力学']), []);
  assert.ok(terms(['单向导电性']).has('单向') && terms(['单向导电性']).has('单向导电性'));
  const parts = split(`【甲】\n${'一'.repeat(400)}\n${'二'.repeat(400)}\n【乙】\n三`, '开头');
  assert.deepEqual(parts.map((p) => [p.chapter, p.text[0]]), [['甲', '一'], ['甲', '二'], ['乙', '三']]);
});

test('查找词用书的语言写；书名不参与查找', async (t) => {
  const as = (...text) => bookLang(text.map((x) => ({ text: x })));
  assert.deepEqual([as('项目风险的应对策略 PMP'), as('The risk is that of the project'), as('これはリスクの対応です'), as('위험 대응 전략'), as('Это стратегия'), as('Les risques dans le projet est une'), as('Das Risiko ist nicht mit der'), as('Los riesgos que para una'), as('123')], ['中文', '英文', '日文', '韩文', '俄文', '法文', '德文', '西班牙文', '中文']);
  let plan = '', last = '';
  const s = await mockServer((p) => {
    if (kind(p) === 'plan') { plan = p; return JSON.stringify({ question: '《Street Smarts》怎么讲转移风险', queries: ['transfer the risk', '转移风险'] }); }
    last = p;
    return '好';
  }); t.after(s.close);
  const a = await start(t), modelId = await a.model(s);
  const en = Array.from({ length: 30 }, (_, i) => `Chapter ${i + 1} Title\n` + (i === 17 ? 'Buying insurance will transfer the risk.\n' : '') + Array.from({ length: 6 }, () => 'Street Smarts is the ordinary filler text of this page and it is long. '.repeat(9)).join('\n')).join('\n');
  const x = await a.book('Street Smarts', en), y = await a.book('中文书', long('二极管'));
  await a.ask(x, { question: '怎么转移风险', modelId });
  assert.ok(plan.includes('书是英文写的') && plan.includes('英文查找词'), plan.slice(-900));
  assert.ok(last.includes('Buying insurance'));
  const r = (await a.api('POST', '/api/asks', { question: '怎么转移风险', modelId, books: [x, y] })).body;
  await a.until(async () => (await a.api('GET', `/api/asks/${r.thread}`)).body.list[0], (q) => q.status !== 'running');
  assert.ok(plan.includes('《Street Smarts》是英文') && plan.includes('《中文书》是中文') && last.includes('Buying insurance'));
});

test('对一本书提问：查找片段、标出处、追问、停止后重答、删除', async (t) => {
  const prompts = [];
  let hold = false, held;
  const s = await mockServer((p, n, res) => {
    prompts.push(p);
    if (kind(p) === 'plan') return JSON.stringify({ question: p.includes('它呢') ? '二极管的导通电压呢' : '二极管导通电压是多少', queries: ['二极管', '导通电压'] });
    if (hold) { held = res; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '<think>想</think>写了一半 [C0' } }] })}\n\n`); return undefined; }
    return `<think>想</think>约零点七伏 [${idOf(p, '二极管')}, C9999]。编造的 [C9998]`;
  }); t.after(s.close);
  const a = await start(t), modelId = await a.model(s), id = await a.book('电子', long('二极管'));
  assert.deepEqual((await a.api('GET', `/api/books/${id}/asks`)).body.threads, []);
  for (const b of [{ question: ' ', modelId }, { question: '问', modelId: 'x' }, { question: '问'.repeat(2001), modelId }]) assert.equal((await a.api('POST', `/api/books/${id}/asks`, b)).status, 400);

  const r = await a.ask(id, { question: '导通电压是多少？', modelId });
  assert.deepEqual([r.status, r.answer], ['done', '约零点七伏 [C001]。编造的'], r.error);
  assert.deepEqual(r.sources.map((x) => [x.id, x.book, x.chapter]), [['C001', id, '第18章 标题18']]);
  const src = (await a.api('GET', `/api/books/${id}/asks/${r.id}/sources/C001`)).body;
  assert.ok(src.text.includes('二极管的导通电压'));
  assert.ok((await a.api('GET', `/api/books/${id}/read/${src.n}`)).body.blocks.some((b) => b.text.includes('二极管的导通电压')), '能打开原文所在的位置');
  assert.equal((await a.api('GET', `/api/books/${id}/asks/${r.id}/sources/C002`)).status, 404);

  const f = await a.ask(id, { question: '它呢？', thread: r.thread, modelId });
  assert.equal(f.count, 2);
  assert.ok(prompts.at(-1).includes('问：导通电压是多少？\n答：约零点七伏') && prompts.at(-1).includes('二极管的导通电压呢'));

  hold = true;
  const p = (await a.api('POST', `/api/books/${id}/asks`, { question: '再问', thread: r.thread, modelId })).body;
  const last = async () => (await a.api('GET', `/api/books/${id}/asks/${r.thread}`)).body.list.at(-1);
  const half = await a.until(last, (x) => x.answer);
  assert.deepEqual([half.status, half.answer.trim(), half.progress.step], ['running', '写了一半', 'write'], '边写边显示，不露出没写完的编号');
  assert.equal((await a.api('POST', `/api/books/${id}/asks`, { question: '又问', thread: r.thread, modelId })).status, 409);
  await a.api('POST', `/api/books/${id}/asks/${p.id}/stop`, {});
  assert.deepEqual([(await last()).status, (await last()).error], ['failed', '已停止，可以重新回答']);
  hold = false;
  assert.equal((await a.api('POST', `/api/books/${id}/asks/${p.id}/retry`, {})).status, 200);
  await a.until(last, (x) => x.status === 'done');
  assert.ok((await a.api('GET', '/api/usage')).body.some((u) => u.item === id && u.input > 0), '计入用量');

  assert.deepEqual((await a.api('GET', `/api/books/${id}/asks`)).body.threads.map((x) => [x.question, x.count]), [['导通电压是多少？', 3]]);
  await a.api('DELETE', `/api/books/${id}/asks/${r.thread}`);
  assert.equal((await a.api('GET', `/api/books/${id}/asks/${r.thread}`)).status, 404);
  // 正在回答时删除书
  hold = true; held = null;
  await a.api('POST', `/api/books/${id}/asks`, { question: '问', modelId });
  await a.until(async () => held, Boolean);
  assert.equal((await a.api('DELETE', `/api/books/${id}`)).status, 200);
});

test('短书整本交给模型，不用查找；没有关键词也能回答', async (t) => {
  const prompts = [];
  const s = await mockServer((p) => { prompts.push(p); return kind(p) === 'plan' ? '不是 JSON' : '书里没有说明'; }); t.after(s.close);
  const a = await start(t), modelId = await a.model(s), short = await a.book('短', long('二极管', 2));
  const whole = await a.ask(short, { question: '讲了什么', modelId });
  assert.deepEqual([whole.sources, whole.mode], [[], 'deep']);
  assert.deepEqual(prompts.map(kind), ['answer']);
  assert.ok(prompts[0].includes('全部内容：'));
  const id = await a.book('长', long('二极管'));
  assert.equal((await a.ask(id, { question: '量子力学', modelId })).status, 'done', '想查找词失败时直接用问题去找');
  assert.ok(prompts.at(-1).includes('没有找到相关的片段'));
});

test('通读：分批记要点，个别失败跳过；中断后不重读；重启后可重试', async (t) => {
  let reads = 0, limit = Infinity, hang = false, last = '';
  const s = await mockServer((p, n, res) => {
    if (kind(p) === 'plan') return JSON.stringify({ question: '完整的问题', queries: ['二极管'] });
    if (kind(p) === 'notes') {
      if (reads >= limit) { hang = true; return undefined; }
      reads++;
      const id = idOf(p, '二极管');
      return JSON.stringify({ notes: [{ id: 'C9999', point: '编造', importance: 5 }, ...(id ? [{ id, point: '导通约零点七伏', importance: 5 }] : [])] });
    }
    last = p;
    return `结论 [${last.match(/<notes>\n\[(C\d+)\]/)?.[1]}]`;
  }); t.after(s.close);
  const a = await start(t), modelId = await a.model(s, { concurrency: 1 }), id = await a.book('长', long('二极管'));
  limit = 1;
  const r = (await a.api('POST', `/api/books/${id}/asks`, { question: '总结', mode: 'deep', modelId })).body;
  const get = (x = a) => async () => (await x.api('GET', `/api/books/${id}/asks/${r.thread}`)).body.list[0];
  await a.until(async () => hang, Boolean);
  const p = (await get()()).progress;
  assert.deepEqual([p.step, p.done], ['read', 1]);
  assert.ok(p.total > 1);
  await a.close();
  const b = await start(t, a.dataDir);
  assert.deepEqual([(await get(b)()).status, (await get(b)()).error], ['failed', '已停止，可以重新回答']);
  limit = Infinity;
  await b.api('POST', `/api/books/${id}/asks/${r.id}/retry`, {});
  const done = await b.until(get(b), (x) => x.status !== 'running');
  assert.deepEqual([done.status, done.answer, done.sources.length], ['done', '结论 [C001]', 1], done.error);
  assert.equal(reads, p.total, '读过的批次没有重读');
  assert.ok(last.includes('导通约零点七伏') && !last.includes('编造的') && !last.includes('C9999'));
});

test('对课提问：用到各本书，跳过没读完的；各用户分开', async (t) => {
  let last = '';
  const s = await mockServer((p) => {
    if (kind(p) === 'plan') return JSON.stringify({ question: '比较两种管子', queries: ['二极管', '三极管', '导通电压'] });
    last = p;
    return `甲 [${idOf(p, '二极管')}] 乙 [${idOf(p, '三极管')}]`;
  }); t.after(s.close);
  const a = await start(t), modelId = await a.model(s);
  const empty = (await a.api('POST', '/api/topics', { title: '空课' })).body.id;
  assert.equal((await a.api('POST', `/api/books/${empty}/asks`, { question: '问', modelId })).status, 409);
  const x = await a.book('甲书', long('二极管')), y = await a.book('乙书', long('三极管'));
  const z = a.app.lib.createBook('没读完', { type: 'pdf', name: 'z.pdf' });
  const id = (await a.api('POST', '/api/topics', { title: '电子课', books: [x, y, z] })).body.id;
  const r = await a.ask(id, { question: '比较一下', modelId }); // 还没有安排课程也可以问
  assert.deepEqual(r.sources.map((q) => [q.book, q.bookTitle]), [[x, '甲书'], [y, '乙书']], r.error);
  assert.ok(last.includes('（《甲书》第18章 标题18）'));
  const info = (await a.api('GET', `/api/books/${id}/asks`)).body;
  assert.deepEqual([info.topic, info.books, info.waiting], [true, 2, ['没读完']]);

  const boss = (await a.api('POST', '/api/setup', { name: 'boss', password: 'test-pass-1' })).cookie;
  assert.equal((await a.api('GET', `/api/books/${id}/asks`, undefined, boss)).body.threads.length, 1, '原来的提问归管理员');
  const u = (await a.api('POST', '/api/users', { name: 'amy', password: 'test-pass-2' }, boss)).body.id;
  const amy = (await a.api('POST', '/api/login', { name: 'amy', password: 'test-pass-2' })).cookie;
  assert.equal((await a.api('GET', `/api/books/${id}/asks`, undefined, amy)).body.threads.length, 0);
  assert.equal((await a.api('GET', `/api/books/${id}/asks/${r.thread}`, undefined, amy)).status, 404);
  assert.equal((await a.api('POST', `/api/books/${id}/asks`, { question: '问', thread: r.thread, modelId }, amy)).status, 404);
  assert.equal((await a.api('GET', `/api/books/${id}/asks/${r.id}/sources/C001`, undefined, amy)).status, 404);
  await a.ask(id, { question: '我的问题', modelId }, amy);
  await a.api('DELETE', `/api/users/${u}`, {}, boss);
  assert.equal(a.app.lib.bookDb(id).sql('SELECT count(*) n FROM asks').get().n, 1);
});

test('LaTeX 公式换成普通文字，代码和单独的 $ 不动', async () => {
  const { plainMath } = await import('../public/md.js');
  assert.equal(plainMath('最大值为$2^{16}=65536$，$X$ 是初值，计 $256-X$ 次'), '最大值为2¹⁶=65536，X 是初值，计 256-X 次');
  assert.equal(plainMath(String.raw`$$X = 256 - \frac{2^{SMOD} \times f_{osc}}{384 \times \text{波特率}}$$`), 'X = 256 - (2^SMOD × f_osc) / (384 × 波特率)');
  assert.equal(plainMath(String.raw`\(\sqrt{R_1^2+X^2} \le 10\,\Omega\)`), '√(R₁²+X²) ≤ 10 Ω');
  assert.equal(plainMath(String.raw`$\frac{f_{osc}}{12 \times (256-X)}$`), 'f_osc / (12 × (256-X))');
  for (const s of ['`SJMP $` 和 `LJMP $`', '```\nA $x^2$\n```', '花了 $5 和 $6', '价格 $100', 'costs $5 and $6 each']) assert.equal(plainMath(s), s);
});

test('首页提问：自己选几本书，每本都用到；追问、权限、删除书、用量', async (t) => {
  let last = '', hold = false, held = false;
  const s = await mockServer((p) => {
    if (kind(p) === 'plan') return JSON.stringify({ question: '导通电压是多少', queries: ['导通电压'] });
    last = p;
    if (hold) { held = true; return undefined; }
    return ['二极管', '三极管'].map((k) => (idOf(p, k) ? `${k} [${idOf(p, k)}]` : '')).join(' ');
  }); t.after(s.close);
  const a = await start(t), modelId = await a.model(s);
  // 第一本书里到处是要找的词，第二本只有一处，也要能用到
  const x = await a.book('甲书', long('二极管').replaceAll('普通文字', '导通电压')), y = await a.book('乙书', long('三极管')), z = await a.book('丙书', long('场效应管'));
  const raw = a.app.lib.createBook('没读完', { type: 'pdf', name: 'z.pdf' }), topic = (await a.api('POST', '/api/topics', { title: '课', books: [x] })).body.id;
  const post = (b, cookie) => a.api('POST', '/api/asks', { question: '问', modelId, ...b }, cookie);
  for (const [books, status] of [[undefined, 400], [[], 400], [[topic], 400], [['没有'], 404], [[raw], 409], [Array.from({ length: 21 }, (_, i) => `${i}`), 400]]) assert.equal((await post({ books })).status, status, String(books));
  const wait = (thread, cookie) => a.until(async () => (await a.api('GET', `/api/asks/${thread}`, undefined, cookie)).body, (b) => b.list.at(-1).status !== 'running');

  const r = (await post({ books: [x, y, raw, x] })).body, one = await wait(r.thread);
  assert.deepEqual([one.topic, one.books, one.waiting, one.picked.map((b) => b.title)], [true, 2, ['没读完'], ['甲书', '乙书', '没读完']]);
  assert.ok(one.list[0].sources.some((q) => q.book === y), one.list[0].error ?? '第二本书也要用到');
  assert.ok(last.includes('学习者选了这几本书：《甲书》《乙书》') && last.includes('（《乙书》') && !last.includes('丙书'));
  assert.ok((await a.api('GET', `/api/asks/${r.id}/sources/C001`)).body.text);
  assert.ok(!('books' in one.list[0]) && !('notes' in one.list[0]));

  await post({ thread: r.thread, books: [z] }); // 追问沿用原来的书
  assert.equal((await wait(r.thread)).list.length, 2);
  assert.ok(!last.includes('丙书'));
  const single = (await post({ books: [z] })).body;
  assert.equal((await wait(single.thread)).topic, false);
  assert.ok(last.includes('书名：《丙书》'));
  const home = (await a.api('GET', '/api/asks')).body;
  assert.deepEqual(home.threads.map((q) => [q.count, q.titles]).sort(), [[1, ['丙书']], [2, ['甲书', '乙书', '没读完']]]);
  assert.deepEqual(home.shelf.map((b) => [b.title, b.ready]).sort(), [['丙书', true], ['乙书', true], ['没读完', false], ['甲书', true]].sort());
  assert.equal((await a.api('GET', `/api/books/${x}/asks`)).body.threads.length, 0, '不混进书自己的提问');
  const use = (await a.api('GET', '/api/usage')).body;
  assert.ok(use.some((u) => u.kind === 'ask' && !u.deleted) && use.some((u) => u.item === z && u.kind === 'book'));

  const boss = (await a.api('POST', '/api/setup', { name: 'boss', password: 'test-pass-1' })).cookie;
  assert.equal((await a.api('GET', '/api/asks', undefined, boss)).body.threads.length, 2, '原来的提问归管理员');
  const u = (await a.api('POST', '/api/users', { name: 'amy', password: 'test-pass-2' }, boss)).body.id;
  const amy = (await a.api('POST', '/api/login', { name: 'amy', password: 'test-pass-2' })).cookie;
  assert.equal((await a.api('GET', '/api/asks', undefined, amy)).body.threads.length, 0);
  for (const [m, p, b] of [['GET', `/${r.thread}`], ['DELETE', `/${r.thread}`], ['POST', `/${r.id}/retry`, {}], ['POST', `/${r.id}/stop`, {}], ['GET', `/${r.id}/sources/C001`], ['POST', '', { question: '问', thread: r.thread, modelId }]]) assert.equal((await a.api(m, `/api/asks${p}`, b, amy)).status, 404, m + p);
  await wait((await post({ books: [y] }, amy)).body.thread, amy);
  await a.api('DELETE', `/api/users/${u}`, {}, boss);
  assert.equal(a.app.lib.db.prepare('SELECT count(*) n FROM asks').get().n, 3);

  hold = true; // 正在回答时删除其中一本：停下来，剩下的书还能重新回答
  const busy = (await post({ books: [x, y] }, boss)).body;
  await a.until(async () => held, Boolean);
  assert.equal((await a.api('DELETE', `/api/books/${x}`, undefined, boss)).status, 200);
  assert.equal((await wait(busy.thread, boss)).list[0].status, 'failed');
  hold = false;
  assert.equal((await a.api('POST', `/api/asks/${busy.id}/retry`, {}, boss)).status, 200);
  const again = await wait(busy.thread, boss);
  assert.deepEqual([again.list[0].status, again.gone, again.picked.map((b) => b.title)], ['done', 1, ['乙书']]);
  await a.api('DELETE', `/api/books/${y}`, undefined, boss);
  assert.equal((await a.api('POST', `/api/asks/${busy.id}/retry`, {}, boss)).status, 409);
  await a.api('DELETE', `/api/asks/${busy.thread}`, undefined, boss);
  assert.equal((await a.api('GET', `/api/asks/${busy.thread}`, undefined, boss)).status, 404);
});

test('导出提问：三种格式、出处、整段原文、只导出回答好的、别人不能导出', async (t) => {
  let fail = false;
  const s = await mockServer((p, n, res) => {
    if (kind(p) === 'plan') return JSON.stringify({ question: '导通电压是多少', queries: ['导通电压'] });
    if (fail) { res.writeHead(400).end('{}'); return undefined; }
    return `## 结论\n${['二极管', '三极管'].map((k) => (idOf(p, k) ? `${k}<b>约</b>零点七伏 [${idOf(p, k)}]` : '')).join('；')}`;
  }); t.after(s.close);
  const a = await start(t), modelId = await a.model(s);
  const x = await a.book('甲书', long('二极管')), y = await a.book('乙书', long('三极管'));
  const wait = async (thread) => a.until(async () => (await a.api('GET', `/api/asks/${thread}`)).body, (b) => b.list.at(-1).status !== 'running');
  const { thread } = (await a.api('POST', '/api/asks', { question: '导通电压：两本书/怎么讲？', modelId, books: [x, y] })).body;
  await wait(thread);
  const get = async (p, q) => { const r = await fetch(`${a.base}${p}/export?${q}`); return { status: r.status, type: r.headers.get('content-type'), name: decodeURIComponent(r.headers.get('content-disposition') ?? ''), data: Buffer.from(await r.arrayBuffer()) }; };
  const path1 = `/api/asks/${thread}`, md = async (q = '') => (await get(path1, `format=md${q}`)).data.toString();

  const one = await md();
  assert.ok(one.startsWith('# 2 本书的问答\n') && one.includes('- 《甲书》\n- 《乙书》') && one.includes('## 导通电压：两本书/怎么讲？') && one.includes('### 结论'), one);
  assert.ok(/二极管<b>约<\/b>零点七伏 \[1\]；三极管<b>约<\/b>零点七伏 \[2\]/.test(one) && !/\[C\d/.test(one), one);
  assert.match(one, /- \[1\] 《甲书》第18章 标题18：.+…\n- \[2\] 《乙书》第18章/);
  assert.ok(!one.includes('\n> ') && (await md('&full=1')).includes('\n> 二极管的导通电压约为零点七伏。'));
  assert.ok((await md('&lang=en')).startsWith('# Questions about 2 books\n'));

  // 追问也导出；没有回答成功的不导出
  await a.api('POST', '/api/asks', { question: '接着问', thread, modelId });
  await wait(thread);
  fail = true;
  await a.api('POST', '/api/asks', { question: '失败的问题', thread, modelId });
  assert.equal((await wait(thread)).list.at(-1).status, 'failed');
  const two = await md();
  assert.ok(two.includes('## 1. 导通电压') && two.includes('## 2. 接着问') && !two.includes('失败的问题'));

  const mupdf = await import('mupdf'), { readZip } = await import('../src/zip.mjs');
  const e = await get(path1, 'format=epub&full=1'), z = readZip(e.data);
  assert.equal(e.type, 'application/epub+zip');
  assert.match(e.name, /导通电压.*怎么讲.*-问答\.epub$/);
  assert.ok(!e.name.split("''")[1].includes('/') && !z.has('OEBPS/intro.xhtml'));
  const first = z.get('OEBPS/lesson-001.xhtml')().toString();
  assert.ok(first.includes('<h1>2 本书的问答</h1>') && first.includes('<sup>[1]</sup>') && first.includes('&lt;b&gt;约') && first.includes('<blockquote>'), first);
  assert.ok(!z.get('OEBPS/lesson-002.xhtml')().toString().includes('<h1>'));
  assert.deepEqual(mupdf.Document.openDocument(e.data, 'application/epub+zip').loadOutline().map((o) => o.title), ['1. 导通电压：两本书/怎么讲？', '2. 接着问']);
  const p = await get(path1, 'format=pdf'), d = mupdf.Document.openDocument(p.data, 'application/pdf'), outline = d.loadOutline();
  assert.equal(p.type, 'application/pdf');
  assert.deepEqual(outline.map((o) => [o.title, o.page]), [['1. 导通电压：两本书/怎么讲？', 0], ['2. 接着问', 1]]);
  assert.ok(d.loadPage(0).toStructuredText().asText().includes('依据的原文'));

  // 书里的提问；没有回答好的不能导出
  const bad = (await a.api('POST', `/api/books/${x}/asks`, { question: '问', modelId })).body.thread;
  await a.until(async () => (await a.api('GET', `/api/books/${x}/asks/${bad}`)).body.list[0], (q) => q.status === 'failed');
  assert.equal((await get(`/api/books/${x}/asks/${bad}`, 'format=pdf')).status, 404);
  fail = false;
  const good = await a.ask(x, { question: '问', modelId }), text = (await get(`/api/books/${x}/asks/${good.thread}`, '')).data.toString();
  assert.ok(text.startsWith('# 《甲书》问答\n') && text.includes('- [1] 第18章 标题18：') && !text.includes('根据这些书回答'), text);

  // 别的账号看不到
  const { cookie } = await a.api('POST', '/api/setup', { name: 'boss', password: 'test-pass-1' });
  await a.api('POST', '/api/users', { name: 'amy', password: 'test-pass-2' }, cookie);
  const amy = (await a.api('POST', '/api/login', { name: 'amy', password: 'test-pass-2' })).cookie;
  const as = (c) => fetch(`${a.base}${path1}/export?format=md`, { headers: { cookie: c } }).then((r) => r.status);
  assert.deepEqual([await as(''), await as(amy), await as(cookie)], [401, 404, 200]);
});
