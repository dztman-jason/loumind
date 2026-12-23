import http from 'node:http';
import { deflateRawSync } from 'node:zlib';

export function makeZip(files) {
  const locals = [], central = [];
  let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const n = Buffer.from(name), raw = Buffer.from(content), data = deflateRawSync(raw);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(8, 8); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    locals.push(l, n, data); central.push(c, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 8); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

/** 按提示词类型给出合格回答的模拟模型。 */
export function answer(prompt) {
  if (typeof prompt !== 'string') return '看不到'; // 带图片的请求
  if (prompt.includes('请提取教学所需')) {
    const text = prompt.match(/<book>\n([\s\S]*?)\n<\/book>/)[1];
    return JSON.stringify({ teachable: !text.includes('版权所有'), importance: 4, summary: '本段摘要', points: [{ name: '要点', explanation: '解释', quote: text.split('\n').at(-1).slice(0, 15) }], examples: [] });
  }
  if (prompt.includes('综合成全书概览')) return '```json\n{"overview":"全书概览","themes":["主题一"]}\n```';
  if (prompt.includes('现在设计第')) return JSON.stringify({ title: '课题', objectives: ['能够说明'], focus: '重点' });
  if (prompt.includes('事实核查员')) {
    const line = prompt.match(/<book>\n\[C\d+\]\n(?:【.*】\n)?(.{12})/)[1];
    return JSON.stringify({ results: [...prompt.matchAll(/^(\d+)\. （/gm)].map((m) => ({ n: Number(m[1]), evidence: [line], verdict: 'supported', problem: '', fix: '' })) });
  }
  const id = prompt.match(/\[(C\d+)\]/)?.[1];
  if (!id) return '你好';
  return `<think>想一想</think>## 学习目标\n目标\n## 讲解\n${'讲解内容。'.repeat(200)}[${id}]\n## 例子\n例\n## 练习\n题\n## 小结\n结`;
}

/** handler(prompt, 第几次请求, res) 返回字符串作为回答；自行处理 res 时返回 undefined。 */
export async function mockServer(handler = answer) {
  const s = { count: 0 };
  const server = http.createServer(async (req, res) => {
    let d = '';
    for await (const x of req) d += x;
    s.body = JSON.parse(d);
    const prompt = s.body.messages.at(-1).content;
    const text = handler(prompt, ++s.count, res);
    if (text === undefined) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < text.length; i += 50) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 50) } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: s.promptTokens ?? prompt.length, completion_tokens: text.length } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  s.cfg = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'mock', contextTokens: 8192, maxOutputTokens: 3000, concurrency: 2, jsonMode: true };
  s.close = () => server.close();
  return s;
}

export const sampleText = (chapters = 6) => Array.from({ length: chapters }, (_, i) => `第${i + 1}章 标题${i + 1}\n` + Array.from({ length: 8 }, (_, j) => `这是第${i + 1}章第${j + 1}段的正文，` + '用来模拟书中的内容。'.repeat(15)).join('\n')).join('\n');
