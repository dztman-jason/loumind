import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chat } from '../src/llm.mjs';
import { chunkBook, parseText } from '../src/parse.mjs';
import { checkLesson, partition, run, selectSource } from '../src/pipeline.mjs';
import { applyVerdicts, MARK, quoteFound, splitUnits } from '../src/verify.mjs';
import { answer, mockServer, sampleText } from './helpers.mjs';

const go = (s, opts = {}) => {
  const chunks = opts.chunks ?? chunkBook(parseText(sampleText()), 800);
  return run({ book: { title: '样书' }, chunks, totalChunks: chunks.length, models: { extract: s.cfg, plan: s.cfg, write: s.cfg }, dir: mkdtempSync(path.join(tmpdir(), 'btk-')), weeks: 1, daysPerWeek: 4, minutes: 30, lessonsToWrite: 2, log() {}, retryDelayMs: 1, ...opts });
};

test('完整流程，重跑全部命中缓存', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const dir = mkdtempSync(path.join(tmpdir(), 'btk-'));
  const r = await go(s, { dir });
  assert.equal(r.lessons.length, 4);
  assert.equal(r.stats.goodQuotes, r.stats.quotes);
  assert.ok(r.stats.written.every((w) => w.ok));
  assert.ok(!readFileSync(path.join(dir, 'lessons/01.md'), 'utf8').includes('<think>'));
  const n = s.count;
  await go(s, { dir });
  assert.equal(s.count, n);
  await go(s, { dir, lessonsToWrite: 3 });
  assert.equal(s.count, n + 2); // 写课 + 核查
});

test('中途崩溃后续跑，只补未完成的部分', async (t) => {
  let down = true;
  const s = await mockServer((p, n, res) => (down && n > 3 ? void res.writeHead(400).end('boom') : answer(p))); t.after(s.close);
  s.cfg.concurrency = 1;
  const dir = mkdtempSync(path.join(tmpdir(), 'btk-'));
  await assert.rejects(go(s, { dir }), /boom/);
  down = false;
  const r = await go(s, { dir });
  assert.equal(r.stats.records.filter((x) => x.cached).length, 3);
});

test('坏 JSON 重试并带上原因；一直失败则保留该块', async (t) => {
  let bad = 0, hinted = false;
  const s = await mockServer((p, n) => {
    if (p.includes('请提取教学所需') && p.includes('第2章第1段')) { bad++; return '{坏的'; }
    if (n === 1) return '不是 JSON';
    hinted ||= p.includes('上一次输出不合格');
    return answer(p);
  }); t.after(s.close);
  const r = await go(s);
  assert.equal(bad, 3);
  assert.ok(hinted);
  assert.equal(r.stats.failed.length, 1);
  assert.ok(r.lessons.flatMap((l) => [...l.kept, ...l.skipped]).some((u) => u.id === r.stats.failed[0]));
});

test('无教学价值的块不进课程', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const r = await go(s, { chunks: chunkBook(parseText('版权所有，翻印必究。'.repeat(50) + '\n' + sampleText()), 800) });
  assert.equal(r.stats.skipped, 1);
  assert.ok(!r.lessons.flatMap((l) => l.kept).some((u) => u.id === 'C001'));
});

test('chat：5xx 与断流会重试，4xx 立即停止，截断能识别', async (t) => {
  const s = await mockServer((p, n, res) => {
    if (n === 1) return void res.writeHead(503).end();
    if (n === 2) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"choices":[{"delta":{"content":"半"}}]}\n\n');
    return '好';
  }); t.after(s.close);
  const m = [{ role: 'user', content: 'x' }];
  assert.equal((await chat(s.cfg, m, { retryDelayMs: 1 })).text, '好');
  assert.equal(s.count, 3);
  s.promptTokens = 500;
  await assert.rejects(chat(s.cfg, [{ role: 'user', content: '字'.repeat(4000) }]), /截断/);
  await assert.rejects(chat({ ...s.cfg, apiKeyEnv: 'BTK_NOPE' }, m), /BTK_NOPE/);
});

test('排课：全覆盖、有序、优先章节边界', () => {
  const u = Array.from({ length: 30 }, (_, i) => ({ id: i, tokens: 1000, importance: 3, startsChapter: i % 5 === 0 }));
  const g = partition(u, 6);
  assert.deepEqual(g.flat().map((x) => x.id), u.map((x) => x.id));
  assert.ok(g.every((x) => x.length === 5 && x[0].startsChapter));
  assert.equal(partition(u, 30).length, 30);
});

test('选材、引文与讲义校验', () => {
  const g = [2, 5].map((importance, i) => ({ id: `C00${i + 1}`, text: '原文', tokens: 900, importance, summary: '摘要', points: [] }));
  assert.deepEqual(selectSource(g, 1000).kept.map((x) => [x.id, x.full]), [['C001', false], ['C002', true]]);
  assert.deepEqual(selectSource(g, 2000).kept.map((x) => x.full), [true, true]);
  assert.deepEqual(selectSource(g, 20).skipped.map((x) => x.id), ['C001']);
  assert.ok(quoteFound('学而时习之，不亦说乎', '子曰：“学而时习之,不亦说乎？”'));
  assert.ok(quoteFound('故善战者，致人而不致于人', '故善戰者，致人而不致於人。'));
  assert.ok(!quoteFound('完全编造的一句话', '原文内容'));
  assert.ok(quoteFound('自我意象……可以改变...任何时候', '自我意象是可以改变的，任何时候都行'));
  assert.ok(!quoteFound('任何时候……自我意象', '自我意象是可以改变的，任何时候都行'));
  assert.ok(checkLesson('## 讲解\n[C009]', ['C001'], 1000).length >= 3);
});

test('试跑时课时按比例缩放', async (t) => {
  const s = await mockServer(); t.after(s.close);
  const chunks = chunkBook(parseText(sampleText()), 800);
  const r = await go(s, { chunks: chunks.slice(0, 6), totalChunks: 12, weeks: 2 });
  assert.equal(r.lessons.length, 4);
  assert.equal(r.stats.fullTotal, 8);
});

test('Ollama 原生接口：传上下文长度，解析流，识别中途断开', async (t) => {
  const s = await mockServer((p, n, res) => {
    const l = (o) => JSON.stringify(o) + '\n';
    const part = l({ message: { thinking: '想' } }) + l({ message: { content: '你' } });
    res.writeHead(200).end(n === 1 ? part : part + l({ message: { content: '好' }, done: true, done_reason: 'length', prompt_eval_count: 9, eval_count: 3 }));
  }); t.after(s.close);
  const cfg = { ...s.cfg, api: 'ollama', think: false };
  const r = await chat(cfg, [{ role: 'user', content: 'x' }], { json: true, retryDelayMs: 1 });
  assert.equal(s.count, 2);
  assert.deepEqual([r.text, r.truncated, r.promptTokens, r.outputTokens], ['你好', true, 9, 3]);
  assert.equal(s.body.options.num_ctx, 8192);
  assert.equal(s.body.think, false);
  assert.equal(s.body.format, 'json');
});

test('jsonMode=schema 时发送结构约束', async (t) => {
  const s = await mockServer(() => '{}'); t.after(s.close);
  const schema = { type: 'object' };
  await chat({ ...s.cfg, jsonMode: 'schema' }, [{ role: 'user', content: 'x' }], { json: true, schema });
  assert.deepEqual(s.body.response_format.json_schema.schema, schema);
  await chat(s.cfg, [{ role: 'user', content: 'x' }], { json: true, schema });
  assert.deepEqual(s.body.response_format, { type: 'json_object' });
});

test('核查：改正编号、改写编造内容、标记补充，格式不变', () => {
  const chunks = [{ id: 'C001', text: '橡皮圈稍一松懈就会恢复原状，这就是反弹效应。' }, { id: 'C002', text: '后面会读到大鼻子推销员的案例，请耐心等待。' }];
  const md = ['## 学习目标', '1. 能解释 [C001]。', '## 讲解', '*   **反弹**：像橡皮筋一样恢复 [C002]。第二句没有问题 [C001]。', '## 例子', '大鼻子推销员改变后业绩大涨 [C001]。', '火星上也发现了这个效应 [C002]', '## 练习', '题目：小明为什么失败？', '## 小结', '好'].join('\n');
  const parsed = splitUnits(md);
  assert.deepEqual(parsed.units.map((u) => u.text), ['**反弹**：像橡皮筋一样恢复', '第二句没有问题', '大鼻子推销员改变后业绩大涨', '火星上也发现了这个效应']);
  const v = (n, verdict, evidence, fix = '') => [n, { n, verdict, evidence, fix, problem: '' }];
  const r = applyVerdicts(parsed, new Map([
    v(1, 'supported', ['橡皮圈稍一松懈就会恢复原状']),
    v(2, 'supported', ['这就是反弹效应']),
    v(3, 'unsupported', ['后面会读到大鼻子推销员的案例'], '**案例**：书中后面会讲到大鼻子推销员的案例。[C001]'),
    v(4, 'unsupported', []),
  ]), chunks);
  const out = r.md.split('\n');
  assert.equal(out[1], '1. 能解释。');
  assert.equal(out[3], '*   **反弹**：像橡皮筋一样恢复 [C001]。第二句没有问题 [C001]。');
  assert.equal(out[5], '书中后面会讲到大鼻子推销员的案例 [C002]。');
  assert.equal(out[6], '火星上也发现了这个效应' + MARK);
  assert.deepEqual(r.log.map((x) => x.kind), ['改正编号', '通过', '改写内容', '标为补充']);
});
test('核查：依据在原文中找不到时不算通过', () => {
  const r = applyVerdicts(splitUnits('## 讲解\n某个说法 [C001]'), new Map([[1, { n: 1, verdict: 'supported', evidence: ['这句话原文里根本没有出现'], fix: '', problem: '' }]]), [{ id: 'C001', text: '完全无关的内容。' }]);
  assert.equal(r.log[0].kind, '未核实');
});
test('核查：改写时去掉抄进来的标记，保留加粗小标题', () => {
  const r = applyVerdicts(splitUnits('## 练习\n* **主动**：原来的说法有些问题 [C001]'), new Map([[1, { n: 1, verdict: 'partial', evidence: ['掌握主动权的人会胜利'], fix: '（练习）主动：改好的说法', problem: '' }]]), [{ id: 'C001', text: '掌握主动权的人会胜利。' }]);
  assert.equal(r.md.split('\n')[1], '* **主动**：改好的说法 [C001]');
});
