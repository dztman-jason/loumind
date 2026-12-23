import { createHash } from 'node:crypto';
import { chat, FatalError, parseJson } from './llm.mjs';
import { estimateTokens } from './parse.mjs';
import * as P from './prompts.mjs';
import { fileStore } from './store.mjs';
import { applyVerdicts, quoteFound, splitUnits, verifyLogMd } from './verify.mjs';

const ATTEMPTS = 3;

/**
 * 带缓存、校验和重试的一次模型任务。每个结果立即存入 ctx.store，键为“模型 + 提示词”的哈希：
 * 中断后重跑会直接命中；模型、提示词或原文变化时自动失效。
 */
async function task(ctx, { step, role, messages, json, schema, maxTokens, check }) {
  const cfg = ctx.models[role];
  const hash = createHash('sha256').update(JSON.stringify([cfg.model, cfg.baseUrl, cfg.temperature, cfg.maxOutputTokens, cfg.jsonMode, schema, cfg.think, cfg.extraBody, json, maxTokens, messages])).digest('hex').slice(0, 16);
  ctx.signal?.throwIfAborted();
  const saved = ctx.store.get(step, hash);
  if (saved) {
    const rec = JSON.parse(saved);
    ctx.records.push({ ...rec, cached: true });
    return rec.value;
  }
  const rec = { step, role, model: cfg.model, attempts: 0, seconds: 0, genSeconds: 0, promptTokens: 0, outputTokens: 0, errors: [], value: null };
  let convo = messages;
  while (rec.attempts < ATTEMPTS) {
    rec.attempts++;
    const res = await chat(cfg, convo, { json, schema, maxTokens, retryDelayMs: ctx.retryDelayMs, signal: ctx.signal, onUsage: (u) => ctx.onUsage(cfg, u) });
    for (const k of ['seconds', 'genSeconds', 'promptTokens', 'outputTokens']) rec[k] += res[k];
    let problems, value;
    try {
      value = json ? parseJson(res.text) : res.text;
      problems = check(value);
    } catch (e) { problems = [`JSON 无效：${e.message}`]; }
    if (res.truncated) problems = ['输出超过长度上限被截断，请写得更简短', ...problems];
    if (!problems.length) { rec.value = value; break; }
    rec.errors.push(problems.join('；'));
    ctx.store.reject(step, rec.attempts, `${problems.join('；')}\n\n${res.text}`);
    // 不带上次的错误输出，避免撑爆小模型上下文
    convo = [...messages.slice(0, -1), { role: 'user', content: `${messages.at(-1).content}\n\n注意，上一次输出不合格：${problems.join('；')}。请改正后重新完整输出。` }];
  }
  ctx.records.push(rec);
  if (rec.value === null) {
    ctx.log(`  ✗ ${step} 尝试 ${ATTEMPTS} 次仍不合格：${rec.errors.at(-1)}`);
    return null; // 失败不写缓存，下次重跑会再试
  }
  ctx.store.put(step, hash, JSON.stringify(rec, null, 2));
  return rec.value;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0, failed = false;
  const results = await Promise.allSettled(Array.from({ length: Math.min(size ?? 1, items.length) }, async () => {
    while (i < items.length && !failed) {
      const k = i++;
      try { out[k] = await fn(items[k], k); } catch (e) { failed = true; throw e; }
    }
  }));
  const bad = results.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  return out;
}

const str = (v) => typeof v === 'string' && v.trim().length > 0;

export function checkExtract(v) {
  const e = [];
  if (typeof v.teachable !== 'boolean') e.push('teachable 必须是布尔值');
  if (!Number.isInteger(v.importance) || v.importance < 1 || v.importance > 5) e.push('importance 必须是 1～5 的整数');
  if (!str(v.summary)) e.push('缺少 summary');
  if (!Array.isArray(v.points) || v.points.some((p) => !str(p?.name) || !str(p?.explanation) || typeof p?.quote !== 'string')) e.push('points 必须是数组，每项包含 name、explanation、quote');
  else if (v.teachable && !v.points.length) e.push('points 不能为空');
  if (!Array.isArray(v.examples)) e.push('examples 必须是数组');
  return e;
}
const checkMerge = (v) => [...(str(v.overview) ? [] : ['缺少 overview']), ...(Array.isArray(v.themes) && v.themes.length && v.themes.every(str) ? [] : ['themes 必须是非空字符串数组'])];
const checkPlan = (v) => [...(str(v.title) ? [] : ['缺少 title']), ...(str(v.focus) ? [] : ['缺少 focus']), ...(Array.isArray(v.objectives) && v.objectives.length && v.objectives.every(str) ? [] : ['objectives 必须是非空字符串数组'])];

const VERDICTS = ['supported', 'partial', 'unsupported', 'teaching'];
export function checkVerify(v, units) {
  if (!Array.isArray(v.results)) return ['缺少 results 数组'];
  const e = [];
  const missing = units.filter((u) => !v.results.some((r) => r.n === u.n)).map((u) => u.n);
  if (missing.length) e.push(`缺少编号 ${missing.join('、')} 的结果`);
  if (v.results.some((r) => !VERDICTS.includes(r.verdict) || !Array.isArray(r.evidence) || !r.evidence.every((x) => typeof x === 'string') || typeof r.fix !== 'string')) e.push('每项必须包含 n、evidence、verdict、problem、fix');
  return e;
}

/** 逐条核查一节讲义，返回改正后的讲义和记录。 */
async function verifyLesson(ctx, book, lesson, md) {
  const cfg = ctx.models.verify;
  const maxTokens = Math.min(4000, cfg.maxOutputTokens);
  const parsed = splitUnits(md);
  // 核查尽量用完整原文；放不下时退回写课时用的材料
  const room = cfg.contextTokens - maxTokens - 2500;
  const full = lesson.kept.reduce((a, u) => a + u.tokens, 0) <= room;
  const sources = lesson.kept.map((u) => ({ id: u.id, text: full ? u.text : u.source }));
  const verdicts = new Map();
  const size = 15;
  const groups = Array.from({ length: Math.ceil(parsed.units.length / size) }, (_, i) => parsed.units.slice(i * size, (i + 1) * size));
  await pool(groups, cfg.concurrency, async (g, i) => {
    const v = await task(ctx, { step: `5-verify-${lesson.n}-${i + 1}`, role: 'verify', messages: P.verify(book.title, sources, g), json: true, schema: P.verifySchema(g.length), maxTokens, check: (x) => checkVerify(x, g) });
    for (const r of v?.results ?? []) if (g.some((u) => u.n === r.n)) verdicts.set(r.n, r);
  });
  return applyVerdicts(parsed, verdicts, sources);
}

const citations = (md) => new Set(md.match(/C\d{3,}/g) ?? []);
export function checkLesson(md, ids, chars) {
  const e = [];
  const heads = [...md.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1]);
  const missing = P.SECTIONS.filter((s) => !heads.includes(s));
  if (missing.length) e.push(`缺少二级标题：${missing.join('、')}`);
  const cited = [...citations(md)];
  if (!cited.length) e.push('没有标注任何来源编号');
  const fake = cited.filter((c) => !ids.includes(c));
  if (fake.length) e.push(`引用了不存在的编号：${fake.join('、')}`);
  if (md.length < chars * 0.4) e.push(`内容太短，只有 ${md.length} 字，要求约 ${chars} 字`);
  return e;
}

/**
 * 把内容块连续划分成 n 节课：工作量尽量均衡，并优先在章节边界断开。
 * 由程序而不是模型决定，保证任何模型都不会漏掉书的内容。
 */
export function partition(units, n) {
  const weights = units.map((u) => u.tokens * u.importance / 3);
  const sum = [0];
  for (const w of weights) sum.push(sum.at(-1) + w);
  const target = sum.at(-1) / n;
  const N = units.length;
  let prev = new Array(N + 1).fill(Infinity);
  prev[0] = 0;
  const back = [];
  for (let k = 1; k <= n; k++) {
    const cur = new Array(N + 1).fill(Infinity);
    const b = new Array(N + 1).fill(0);
    for (let j = k; j <= N - (n - k); j++) {
      for (let i = k - 1; i < j; i++) {
        if (prev[i] === Infinity) continue;
        const c = prev[i] + ((sum[j] - sum[i]) / target - 1) ** 2 + (i > 0 && !units[i].startsChapter ? 0.3 : 0);
        if (c < cur[j]) { cur[j] = c; b[j] = i; }
      }
    }
    back.push(b);
    prev = cur;
  }
  const groups = [];
  for (let k = n, j = N; k > 0; k--) { const i = back[k - 1][j]; groups.unshift(units.slice(i, j)); j = i; }
  return groups;
}

const digest = (u) => clip(`（本片段为要点摘录）${u.summary}\n${u.points.map((p) => `- ${p.name}：${p.explanation}`).join('\n')}`, 600);

/**
 * 一节课的原文放不下时：先保证每块至少有要点，再按重要性把要点换成原文。
 * 连要点都放不下的才列为选读。kept 中的 source 是实际交给模型的文字。
 */
export function selectSource(group, budget) {
  const order = [...group].sort((a, b) => b.importance - a.importance);
  const picked = new Map();
  let used = 0;
  for (const u of order) {
    const source = digest(u);
    const tokens = Math.min(u.tokens, estimateTokens(source));
    if (picked.size && used + tokens > budget) continue;
    picked.set(u.id, { source, tokens, full: false });
    used += tokens;
  }
  for (const u of order) {
    const p = picked.get(u.id);
    if (!p || used - p.tokens + u.tokens > budget) continue;
    used += u.tokens - p.tokens;
    picked.set(u.id, { source: u.text, tokens: u.tokens, full: true });
  }
  return {
    kept: group.filter((u) => picked.has(u.id)).map((u) => ({ ...u, source: picked.get(u.id).source, full: picked.get(u.id).full })),
    skipped: group.filter((u) => !picked.has(u.id)),
  };
}

function batches(parts, budget) {
  const out = [[]];
  let used = 0;
  for (const p of parts) {
    const t = estimateTokens(p);
    if (out.at(-1).length && used + t > budget) { out.push([]); used = 0; }
    out.at(-1).push(p);
    used += t;
  }
  return out;
}

const clip = (s, max) => (s.length > max ? s.slice(0, max) + '…' : s);

export async function run({ book, chunks, models: given, dir, weeks, daysPerWeek, minutes, lessonsToWrite, totalChunks, log = console.log, retryDelayMs, store = fileStore(dir), signal, onEvent = () => {}, onUsage = () => {} }) {
  const models = { ...given, verify: given.verify ?? given.write };
  const ctx = { models, store, records: [], log, retryDelayMs, signal, onUsage };
  const chars = Math.min(4000, Math.max(800, minutes * 60));
  const writer = models.write;
  const OVERHEAD = 1500; // 提示词、概览等固定部分
  const goalTokens = estimateTokens(book.goal ?? '');
  const sourceBudget = writer.contextTokens - writer.maxOutputTokens - OVERHEAD - goalTokens;
  const biggest = Math.max(...chunks.map((c) => c.tokens));
  if (sourceBudget < biggest) throw new FatalError(`写作模型上下文太小：留给原文 ${sourceBudget} token，最大的块有 ${biggest}。请调大 contextTokens 或调小 chunkTokens`);
  const extractor = models.extract;
  const extractRoom = extractor.contextTokens - Math.min(2000, extractor.maxOutputTokens) - 800;
  if (extractRoom < biggest) throw new FatalError(`提取模型上下文太小：留给原文 ${extractRoom} token，最大的块有 ${biggest}`);
  const started = performance.now();

  // 1. 逐块提取
  let done = 0;
  const infos = await pool(chunks, models.extract.concurrency, async (c) => {
    const v = await task(ctx, { step: `1-extract-${c.id}`, role: 'extract', messages: P.extract(c.origin?.title ?? book.title, c.origin ? { ...c, chapters: c.origin.chapters } : c), json: true, schema: P.extractSchema, maxTokens: 2000, check: checkExtract });
    onEvent({ type: 'extract', done: ++done, total: chunks.length });
    log(`[提取 ${done}/${chunks.length}] ${c.id} ${c.chapters.join('、').slice(0, 40)}`);
    return v;
  });
  const failed = chunks.filter((_, i) => !infos[i]);
  if (failed.length === chunks.length) throw new FatalError('所有片段都提取失败，这个模型不适合该任务，或参数配置有误');
  let quotes = 0, goodQuotes = 0;
  const units = chunks.map((c, i) => {
    const v = infos[i];
    // 提取失败的块仍保留在课程里，用原文开头代替摘要
    if (!v) return { ...c, teachable: true, importance: 3, summary: clip(c.text, 200), points: [], examples: [] };
    for (const p of v.points) { quotes++; if (quoteFound(p.quote, c.text)) goodQuotes++; }
    return { ...c, ...v };
  });
  // 跳过的块之后，章节起点标记要顺延给下一块
  const content = [];
  let carry = false;
  for (const u of units) {
    carry ||= u.startsChapter;
    if (u.teachable) { content.push({ ...u, startsChapter: carry }); carry = false; }
  }
  if (!content.length) throw new FatalError('模型认为全书都没有教学价值，请检查解析结果或更换模型');

  // 2. 分层汇总全书概览
  const planner = models.plan;
  const mergeBudget = Math.max(1000, planner.contextTokens - Math.min(1500, planner.maxOutputTokens) - 600);
  let parts = content.map((u) => `${u.chapters.join('、')}：${clip(u.summary, 400)}`);
  let top;
  for (let level = 1; !top; level++) {
    const groups = batches(parts, mergeBudget);
    const res = await pool(groups, planner.concurrency, (g, i) => task(ctx, { step: `2-merge-L${level}-${i + 1}`, role: 'plan', messages: P.merge(book.title, g), json: true, schema: P.mergeSchema, maxTokens: 1500, check: checkMerge }));
    if (res.some((r) => !r)) throw new FatalError('全书概览生成失败，请重跑或更换规划模型');
    if (res.length === 1) top = res[0];
    else {
      const next = res.map((r, i) => `第 ${i + 1} 部分：${clip(r.overview, 500)} 主题：${clip(r.themes.join('；'), 300)}`);
      if (next.length >= parts.length) throw new FatalError('规划模型上下文太小，无法汇总全书');
      parts = next;
    }
  }
  const overview = clip(top.overview, 500);
  onEvent({ type: 'overview' });
  log(`[概览] ${overview.slice(0, 60)}…`);

  // 3. 排课
  // 试跑部分内容时按比例减少课时，使每节课的内容量与跑全书时一致
  const scale = totalChunks / chunks.length;
  const wanted = Math.max(1, Math.round(weeks * daysPerWeek / scale));
  const total = Math.min(wanted, content.length);
  const groups = partition(content, total);
  const lessons = [];
  for (const [i, group] of groups.entries()) {
    const { kept, skipped } = selectSource(group, sourceBudget);
    const notes = batches(kept.map((u) => `[${u.id}] ${u.chapters.join('、')}\n${clip(u.summary, 400)}\n知识点：${clip(u.points.map((p) => p.name).join('；'), 200)}`), Math.max(1000, mergeBudget - 800 - goalTokens))[0].join('\n\n');
    const p = await task(ctx, { step: `3-plan-${i + 1}`, role: 'plan', messages: P.plan(book.title, overview, i + 1, total, notes, lessons.at(-1)?.plan.title, book.goal), json: true, schema: P.planSchema, maxTokens: 1000, check: checkPlan });
    lessons.push({ n: i + 1, kept, skipped, plan: p ?? { title: clip(kept[0].chapters[0], 20), objectives: ['能够概述本节主要内容'], focus: '本节主要内容' } });
    onEvent({ type: 'plan', done: i + 1, total });
    log(`[排课 ${i + 1}/${total}] ${lessons.at(-1).plan.title}`);
  }
  store.write('outline.md', outlineMd({ book, top, lessons, wanted, daysPerWeek, minutes, chunks, totalChunks }));

  onEvent({ type: 'outline', top, lessons, wanted, chars });

  // 4. 写课（阶段 0 默认只写前几节）
  const todo = lessons.slice(0, lessonsToWrite);
  const written = await pool(todo, writer.concurrency, async (l) => {
    const ids = l.kept.map((u) => u.id);
    onEvent({ type: 'lesson-start', n: l.n });
    let md = await task(ctx, {
      step: `4-lesson-${l.n}`, role: 'write', json: false,
      messages: P.lesson({ bookTitle: book.title, goal: book.goal, overview, plan: l.plan, n: l.n, total, prev: lessons[l.n - 2]?.plan.title, next: lessons[l.n]?.plan.title, chunks: l.kept, chars }),
      check: (t) => checkLesson(t, ids, chars),
    });
    let audit = [];
    if (md) {
      const r = await verifyLesson(ctx, book, l, md);
      md = r.md;
      audit = r.log;
      store.write(`verify/${String(l.n).padStart(2, '0')}.md`, verifyLogMd(l.n, l.plan.title, audit));
    }
    onEvent({ type: 'lesson', n: l.n, md, audit });
    const src = l.kept.map((u) => `- [${u.id}] ${u.chapters.join('、')}${u.full ? '' : '（依据要点）'}`).join('\n');
    store.write(`lessons/${String(l.n).padStart(2, '0')}.md`, `# 第 ${l.n} 课：${l.plan.title}\n\n${md ?? `> 本节没有通过校验，重新运行会再次尝试。不合格的原稿在 rejected/4-lesson-${l.n}-*.txt。`}\n\n---\n本课来源：\n${src}\n`);
    log(`[写课 ${l.n}/${todo.length}] ${md ? `${md.length} 字` : '失败'}`);
    return { n: l.n, ok: !!md, chars: md?.length ?? 0, cited: md ? citations(md).size : 0, sources: ids.length, audit };
  });

  const stats = { wallSeconds: (performance.now() - started) / 1000, records: ctx.records, chunks: chunks.length, totalChunks, failed: failed.map((c) => c.id), skipped: units.length - content.length, quotes, goodQuotes, total, fullTotal: Math.min(weeks * daysPerWeek, Math.round(content.length * scale)), written };
  store.write('report.md', reportMd(book, stats));
  return { lessons, units, stats };
}

function outlineMd({ book, top, lessons, wanted, daysPerWeek, minutes, chunks, totalChunks }) {
  const notes = [];
  if (chunks.length < totalChunks) notes.push(`这是试跑结果，只分析了全书 ${totalChunks} 块中的前 ${chunks.length} 块。`);
  if (lessons.length < wanted) notes.push(`所选周期可排 ${wanted} 节，但内容只够 ${lessons.length} 节。`);
  const sk = lessons.reduce((a, l) => a + l.skipped.length, 0);
  if (sk) notes.push(`有 ${sk} 个较次要的片段放不进课程，已列为选读。延长周期或使用上下文更大的模型可以减少。`);
  return `# 《${book.title}》课程大纲

${top.overview}

${top.themes.map((t) => `- ${t}`).join('\n')}

共 ${lessons.length} 节，每周 ${daysPerWeek} 节，每节约 ${minutes} 分钟。
${notes.map((n) => `\n> ${n}\n`).join('')}
${lessons.map((l, i) => `${i % daysPerWeek === 0 ? `## 第 ${i / daysPerWeek + 1} 周\n\n` : ''}### 第 ${l.n} 课：${l.plan.title}

${l.plan.objectives.map((o) => `- ${o}`).join('\n')}

来源：${l.kept.map((u) => `${u.id}（${u.chapters.join('、')}${u.full ? '' : '，依据要点'}）`).join('；')}${l.skipped.length ? `\n\n选读：${l.skipped.map((u) => `${u.id}（${u.chapters.join('、')}）`).join('；')}` : ''}
`).join('\n')}`;
}

const dur = (s) => (s < 90 ? `${s.toFixed(0)} 秒` : s < 5400 ? `${(s / 60).toFixed(1)} 分钟` : `${(s / 3600).toFixed(1)} 小时`);

function reportMd(book, s) {
  const names = { 1: '提取', 2: '汇总', 3: '排课', 4: '写课', 5: '核查' };
  const by = (k) => s.records.filter((r) => r.step[0] === k);
  const sum = (rs, k) => rs.reduce((a, r) => a + r[k], 0);
  const rows = Object.entries(names).map(([k, name]) => {
    const rs = by(k);
    const gen = sum(rs, 'genSeconds');
    return `| ${name} | ${[...new Set(rs.map((r) => r.model))].join(', ') || '-'} | ${rs.length} | ${rs.filter((r) => r.attempts === 1 && r.value !== null).length} | ${rs.filter((r) => r.value === null).length} | ${sum(rs, 'promptTokens')} / ${sum(rs, 'outputTokens')} | ${gen > 0 ? (sum(rs, 'outputTokens') / gen).toFixed(1) : '-'} | ${dur(sum(rs, 'seconds'))} |`;
  });
  const scale = s.totalChunks / s.chunks;
  const est = (sum(by('1'), 'seconds') + sum(by('2'), 'seconds')) * scale + sum(by('3'), 'seconds') / s.total * s.fullTotal + (s.written.length ? (sum(by('4'), 'seconds') + sum(by('5'), 'seconds')) / s.written.length * s.fullTotal : 0);
  const errors = s.records.flatMap((r) => r.errors.map((e) => `- ${r.step}：${e}`));
  return `# 验证报告：《${book.title}》

| 步骤 | 模型 | 任务数 | 一次成功 | 最终失败 | token 入/出 | 生成 token/s | 模型耗时 |
|---|---|---|---|---|---|---|---|
${rows.join('\n')}

- 分析范围：${s.chunks} / ${s.totalChunks} 块，其中 ${s.skipped} 块被判为无教学价值
- 提取失败的块：${s.failed.join('、') || '无'}
- **原文引用可核实率：${s.quotes ? `${(s.goodQuotes / s.quotes * 100).toFixed(0)}%（${s.goodQuotes}/${s.quotes}）` : '无引用'}**（偏低说明模型在编造）
- 本次运行耗时：${dur(s.wallSeconds)}（含缓存命中 ${s.records.filter((r) => r.cached).length} 个任务）
- **推算全书全部课程耗时：${dur(est)}**（按逐个执行计算，并发时更短；按全书 ${s.fullTotal} 节课算）

## 课程

| 课 | 状态 | 字数 | 引用片段数 |
|---|---|---|---|
${s.written.map((w) => `| ${w.n} | ${w.ok ? '成功' : '失败'} | ${w.chars} | ${w.cited}/${w.sources} |`).join('\n')}

## 核查

逐条对照原文的结果，改动明细见 verify 文件夹。

| 课 | 说法 | 通过 | 改正编号 | 改写内容 | 标为补充 | 未核实 |
|---|---|---|---|---|---|---|
${s.written.map((w) => `| ${w.n} | ${w.audit.length} | ${['通过', '改正编号', '改写内容', '标为补充', '未核实'].map((k) => w.audit.filter((x) => x.kind === k).length).join(' | ')} |`).join('\n')}

## 人工评分（1～5）

程序只能检查格式和引用编号，讲得好不好需要你来判断。

| 课 | 准确 | 讲得清楚 | 像教学而非摘要 | 练习有用 | 愿意继续学 |
|---|---|---|---|---|---|
${s.written.map((w) => `| ${w.n} | | | | | |`).join('\n')}

## 不合格输出记录

${errors.join('\n') || '无'}
`;
}
