import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { estimateTokens } from './parse.mjs';

/** 重试也没用的错误（配置、密钥、上下文长度），应立即停止整个流程。 */
export class FatalError extends Error {}

// 各家接口支持的参数不同：遇到 400 时按报错去掉或换掉不支持的参数，并记住，之后的请求不再试错
const quirks = new WeakMap();
const FIXES = [
  ['max_completion_tokens', /max_completion_tokens/, (b) => { if (b.max_tokens) { b.max_completion_tokens = b.max_tokens; delete b.max_tokens; } }],
  ['temperature', /temperature/, (b) => { delete b.temperature; }],
  ['json_schema', /response_format|json_schema/, (b) => { if (b.response_format?.type === 'json_schema') b.response_format = { type: 'json_object' }; }],
  ['no_json', /response_format|json_object/, (b) => { delete b.response_format; }],
];

/**
 * 调用 OpenAI 兼容接口，或 Ollama 原生接口（配置 api: "ollama"，可逐次指定上下文长度、关闭思考）。
 * 用 node:http 而不是 fetch，
 * 因为 fetch 默认 5 分钟收不到响应头就断开，慢速本地模型会误伤。
 */
export async function chat(cfg, messages, { json = false, schema, maxTokens, retryDelayMs = 2000, signal, onUsage, onText, tries } = {}) {
  const ollama = cfg.api === 'ollama';
  // 带图片的消息：images 是 JPEG 的 base64，两种接口写法不同
  const sent = messages.map(({ images, ...m }) => (!images ? m : ollama ? { ...m, images } : { ...m, content: [...images.map((x) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${x}` } })), { type: 'text', text: m.content }] }));
  const limit = Math.min(maxTokens ?? Infinity, cfg.maxOutputTokens);
  const body = ollama ? {
    model: cfg.model,
    messages: sent,
    stream: true,
    options: { num_ctx: cfg.contextTokens, num_predict: limit, temperature: cfg.temperature ?? 0.3 },
    ...(cfg.think === undefined ? {} : { think: cfg.think }),
    ...(json && cfg.jsonMode ? { format: cfg.jsonMode === 'schema' && schema ? schema : 'json' } : {}),
    ...cfg.extraBody,
  } : {
    model: cfg.model,
    messages: sent,
    stream: true,
    stream_options: { include_usage: true },
    temperature: cfg.temperature ?? 0.3,
    max_tokens: limit,
    ...(json && cfg.jsonMode ? { response_format: cfg.jsonMode === 'schema' && schema ? { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } } : { type: 'json_object' } } : {}),
    ...cfg.extraBody,
  };
  for (const [k, v] of Object.entries(body)) if (v === null) delete body[k]; // extraBody 里写 null 可去掉某个参数
  // Ollama 每次重试都会重新加载模型；若是内存不足导致的崩溃，反复重试会拖垮整台机器
  const known = quirks.get(cfg) ?? new Set();
  quirks.set(cfg, known);
  for (const [name, , fix] of FIXES) if (known.has(name)) fix(body);
  tries ??= ollama ? 2 : 4;
  for (let i = 1; ; i++) {
    try {
      const res = await request(cfg, body, signal, onText);
      // 回答不合格也照样计入；服务没有报告用量时用估算值
      onUsage?.({ input: res.promptTokens || estimateTokens(messages.map((m) => m.content).join('\n')), output: res.outputTokens, estimated: !res.reported });
      return checkContext(res, messages, cfg);
    }
    catch (e) {
      signal?.throwIfAborted();
      const fix = !ollama && e.status === 400 && FIXES.find(([name, re]) => !known.has(name) && re.test(e.message));
      if (fix) { known.add(fix[0]); fix[2](body); i--; continue; }
      if (e instanceof FatalError) throw e;
      if (i === tries) throw new FatalError(`模型服务 ${cfg.baseUrl} 连续 ${tries} 次失败：${e.message || e.code}`);
      await sleep(e.retryAfterMs ?? retryDelayMs * 2 ** (i - 1), undefined, { signal });
    }
  }
}

function checkContext(res, messages, cfg) {
  // Ollama 等服务在上下文不够时会静默截断输入，这里靠实际 token 数识别
  const est = estimateTokens(messages.map((m) => m.content).join('\n'));
  if (est > 1000 && res.promptTokens && res.promptTokens < est * 0.4)
    throw new FatalError(`输入疑似被模型服务截断（估算约 ${est} token，实际只处理 ${res.promptTokens}）。请调大服务端上下文，例如 Ollama 设置 OLLAMA_CONTEXT_LENGTH=${cfg.contextTokens} 后重启`);
  return res;
}

/** onText：边生成边给出目前写好的全部文字（不含思考）。 */
function request(cfg, body, signal, onText) {
  return new Promise((resolve, reject) => {
    const ollama = cfg.api === 'ollama';
    const url = new URL(cfg.baseUrl.replace(/\/+$/, '') + (ollama ? '/api/chat' : '/chat/completions'));
    const key = cfg.apiKey || (cfg.apiKeyEnv && process.env[cfg.apiKeyEnv]);
    if (cfg.apiKeyEnv && !key) return reject(new FatalError(`没有设置环境变量 ${cfg.apiKeyEnv}（可写在 .env 里）`));
    const data = JSON.stringify(body);
    const t0 = performance.now();
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(key ? { authorization: `Bearer ${key}` } : {}) },
      timeout: (cfg.idleTimeoutSec ?? 1800) * 1000,
    }, (res) => {
      res.setEncoding('utf8');
      let raw = '', buf = '', text = '', thinking = '', finish = null, usage = null, first = 0, sse = false, streamError = null;
      const visible = () => text.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '').trim();
      const take = (j) => {
        if (j.error) streamError = j.error.message ?? JSON.stringify(j.error);
        if (ollama) {
          if ((j.message?.content || j.message?.thinking) && !first) first = performance.now();
          text += j.message?.content ?? '';
          thinking += j.message?.thinking ?? '';
          if (j.done) {
            finish = j.done_reason ?? 'stop';
            usage = { prompt_tokens: j.prompt_eval_count, completion_tokens: j.eval_count };
          }
          return;
        }
        const c = j.choices?.[0];
        const d = c?.delta ?? c?.message;
        const r = d?.reasoning_content ?? d?.reasoning;
        if ((d?.content || r) && !first) first = performance.now();
        if (d?.content) text += d.content;
        if (r) thinking += r;
        if (c?.finish_reason) finish = c.finish_reason;
        if (j.usage) usage = j.usage;
      };
      const line = (l) => {
        if (ollama) { if (l.trim()) { sse = true; take(JSON.parse(l)); } return; }
        if (!l.startsWith('data:')) return;
        sse = true;
        const p = l.slice(5).trim();
        if (p && p !== '[DONE]') take(JSON.parse(p));
      };
      res.on('data', (d) => {
        if (res.statusCode !== 200) { raw += d; return; }
        if (!sse) raw += d;
        buf += d;
        const lines = buf.split('\n');
        buf = lines.pop();
        try { lines.forEach(line); } catch { req.destroy(new Error('响应流格式错误')); }
        if (onText && text) onText(visible());
      });
      res.on('error', reject);
      res.on('end', () => {
        const code = res.statusCode;
        if (code !== 200) {
          const msg = `HTTP ${code}: ${raw.slice(0, 500)}`;
          if (code !== 408 && code !== 429 && code < 500) return reject(Object.assign(new FatalError(msg), { status: code }));
          const e = new Error(msg);
          const ra = Number(res.headers['retry-after']);
          if (ra > 0) e.retryAfterMs = Math.min(ra, 120) * 1000;
          return reject(e);
        }
        try { line(buf); if (!sse) take(JSON.parse(raw)); } catch { return reject(new Error('响应格式错误')); }
        if (streamError) return reject(new Error(streamError));
        if (!finish) return reject(new Error('响应中途断开'));
        const end = performance.now();
        resolve({
          text: visible(),
          truncated: finish === 'length',
          reported: !!usage?.prompt_tokens && usage.completion_tokens !== undefined,
          promptTokens: usage?.prompt_tokens ?? 0,
          outputTokens: usage?.completion_tokens ?? estimateTokens(text + thinking),
          seconds: (end - t0) / 1000,
          genSeconds: (end - (first || t0)) / 1000,
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('等待模型响应超时')));
    req.on('error', reject);
    req.end(data);
  });
}

export function parseJson(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('输出中没有 JSON 对象');
  return JSON.parse(text.slice(a, b + 1));
}
