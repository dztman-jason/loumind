import { existsSync, readFileSync } from 'node:fs';
import { bookDir, safeName } from './store.mjs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chat } from './llm.mjs';
import { chunkBook, parseBook } from './parse.mjs';
import { run } from './pipeline.mjs';
import { importBook, preview } from './web.mjs';

const HELP = `用法：
  node src/cli.mjs import  <网页链接>           把网页版的书存到 books/，之后和普通书一样使用
  node src/cli.mjs inspect <书>                 只解析和切块，不调用模型
  node src/cli.mjs check   --profile <方案>     测试模型能否连通
  node src/cli.mjs run <书> --profile <方案>    分析并生成课程（可随时 Ctrl+C，重跑自动续上）

选项：
  --weeks 4           学习周数
  --days-per-week 5   每周几节
  --minutes 30        每节分钟数
  --lessons 3         实际生成前几节讲义（all 为全部）
  --max-chunks N      只分析前 N 块，快速试跑
  --config FILE       配置文件，默认 config.json

import 专用：
  --list              只显示识别到的章节，不下载
  --title 书名        自己指定书名
  --match 文字        只保留网址中含这段文字的章节链接（目录识别不准时用）
  --mode auto         toc 强制当目录页，single 强制当单页
  --max-chapters N    只导入前 N 章
  --delay 1           每次访问间隔秒数
  --allow-private     允许读取内网地址`;

const { values: o, positionals: [cmd, file] } = parseArgs({
  allowPositionals: true,
  options: {
    profile: { type: 'string', default: 'local' }, weeks: { type: 'string', default: '4' },
    'days-per-week': { type: 'string', default: '5' }, minutes: { type: 'string', default: '30' },
    lessons: { type: 'string', default: '3' }, 'max-chunks': { type: 'string' }, config: { type: 'string', default: 'config.json' },
    list: { type: 'boolean' }, title: { type: 'string' }, match: { type: 'string' }, mode: { type: 'string', default: 'auto' },
    'max-chapters': { type: 'string' }, delay: { type: 'string', default: '1' }, 'allow-private': { type: 'boolean' },
  },
});
const int = (name) => {
  const n = Number(o[name]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} 必须是正整数`);
  return n;
};

function loadConfig() {
  if (!existsSync(o.config)) throw new Error(`找不到 ${o.config}，请先复制 config.example.json 为 config.json 并按需修改`);
  return JSON.parse(readFileSync(o.config, 'utf8'));
}
function loadModels(cfg) {
  const roles = cfg.profiles?.[o.profile];
  if (!roles) throw new Error(`配置中没有方案 ${o.profile}，可选：${Object.keys(cfg.profiles ?? {}).join('、')}`);
  return Object.fromEntries(['extract', 'plan', 'write', ...(roles.verify ? ['verify'] : [])].map((r) => {
    const m = cfg.models?.[roles[r]];
    if (!m?.baseUrl || !m.model || !(m.contextTokens > 0) || !(m.maxOutputTokens > 0)) throw new Error(`方案 ${o.profile} 的 ${r} 模型配置不完整`);
    return [r, m];
  }));
}

async function importCommand() {
  if (!['auto', 'toc', 'single'].includes(o.mode)) throw new Error('--mode 只能是 auto、toc 或 single');
  if (!(Number(o.delay) >= 0.5)) throw new Error('--delay 不能小于 0.5 秒，以免给网站造成负担');
  const opts = { match: o.match, mode: o.mode, delayMs: Number(o.delay) * 1000, allowPrivate: o['allow-private'] };
  if (o.list) {
    const p = await preview(file, opts);
    console.log(`《${o.title ?? p.title}》：${{ toc: `目录页，${p.chapters?.length} 个章节`, page: '单页书', file: `${p.ext} 文件` }[p.kind]}`);
    for (const [i, c] of (p.chapters ?? []).entries()) console.log(`${String(i + 1).padStart(4)}  ${c.title}  ${c.url}`);
    return;
  }
  const r = await importBook(file, 'books', { ...opts, title: o.title, maxChapters: o['max-chapters'] ? int('max-chapters') : undefined, log: console.log });
  if (r.failed.length) {
    console.log(`\n有 ${r.failed.length} 章没有读到，重跑同一命令只会补读这些章节：\n${r.failed.map((c) => `  ${c.title}：${c.error}`).join('\n')}`);
    process.exitCode = 2;
  }
  console.log(`\n已保存《${r.title}》：${r.file}\n下一步：node src/cli.mjs inspect "${r.file}"`);
}

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  if (cmd === 'check') {
    const models = loadModels(loadConfig());
    for (const m of new Set(Object.values(models))) {
      const r = await chat(m, [{ role: 'user', content: '用一句话介绍你自己。' }], { maxTokens: 500 });
      console.log(`✓ ${m.model}：${r.text.slice(0, 100) || '（连通，但没有可见输出，可能全部用于思考）'}\n  ${(r.outputTokens / r.genSeconds).toFixed(1)} token/s`);
    }
    return;
  }
  if (cmd === 'import' && file) return importCommand();
  if (!['inspect', 'run'].includes(cmd) || !file) { console.log(HELP); process.exitCode = cmd ? 1 : 0; return; }

  const cfg = cmd === 'run' || existsSync(o.config) ? loadConfig() : {};
  const book = parseBook(file);
  const all = chunkBook(book.blocks, cfg.chunkTokens ?? 2000);
  console.log(`《${book.title}》：约 ${all.reduce((a, c) => a + c.tokens, 0)} token，切成 ${all.length} 块`);
  if (cmd === 'inspect') {
    for (const c of all) console.log(`${c.id}  ${String(c.tokens).padStart(5)}  ${c.chapters.join('、').slice(0, 60)}`);
    return;
  }
  const chunks = o['max-chunks'] ? all.slice(0, int('max-chunks')) : all;
  const dir = path.join(bookDir('output', file, book.title), safeName(o.profile));
  const { stats } = await run({
    book, chunks, totalChunks: all.length, models: loadModels(cfg), dir,
    weeks: int('weeks'), daysPerWeek: int('days-per-week'), minutes: int('minutes'),
    lessonsToWrite: o.lessons === 'all' ? Infinity : int('lessons'),
  });
  console.log(`\n完成。请看：\n  ${path.join(dir, 'outline.md')}\n  ${path.join(dir, 'lessons')}\n  ${path.join(dir, 'report.md')}`);
  if (stats.failed.length || stats.written.some((w) => !w.ok)) process.exitCode = 2;
}

main().catch((e) => { console.error(`错误：${e.message}`); process.exitCode = 1; });
