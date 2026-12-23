import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import zlib from 'node:zlib';

// 应用会部署在家庭服务器上，默认禁止链接指向内网，避免借它读取路由器、NAS 等内部服务。
// 198.18.0.0/15 不拦：Clash 等代理的 fake-ip 模式会把所有公网域名解析到这里。
const PRIVATE = new BlockList();
for (const [ip, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['224.0.0.0', 3]]) PRIVATE.addSubnet(ip, n, 'ipv4');
for (const [ip, n] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(ip, n, 'ipv6');
export const isPrivate = (ip) => PRIVATE.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

// 在连接时检查实际解析到的地址，而不是先查后连，避免两次解析结果不同
function guardedLookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = list.filter((a) => !isPrivate(a.address));
    if (!ok.length) return cb(new PageError(`${host} 指向内网地址，已拒绝访问`));
    if (opts.all) cb(null, ok); else cb(null, ok[0].address, ok[0].family);
  });
}

/** 重试也没有用的错误（拒绝访问、不存在等）。 */
export class PageError extends Error {}

const UA = 'Mozilla/5.0 (compatible; PersonalReader/1.0)';

function once(url, { allowPrivate, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!/^https?:$/.test(url.protocol)) throw new PageError('只支持 http 和 https 链接');
    if (!allowPrivate && isIP(host) && isPrivate(host)) throw new PageError(`${host} 是内网地址，已拒绝访问`);
    const req = (url.protocol === 'https:' ? https : http).get(url, {
      signal: AbortSignal.timeout(timeoutMs),
      ...(allowPrivate ? {} : { lookup: guardedLookup }),
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,application/epub+zip;q=0.9,*/*;q=0.5', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', 'accept-encoding': 'gzip, deflate, br' },
    }, (res) => {
      const make = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress }[res.headers['content-encoding']];
      const body = make ? res.pipe(make()) : res;
      const parts = [];
      let size = 0;
      const fail = (e) => { req.destroy(); reject(e); };
      body.on('data', (d) => {
        size += d.length;
        if (size > maxBytes) fail(new PageError(`内容超过 ${Math.round(maxBytes / 1048576)} MB`));
        else parts.push(d);
      });
      body.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(parts) }));
      body.on('error', fail);
      res.on('error', fail);
    });
    req.on('error', reject);
  });
}

/** 下载一个网址，返回 { url, headers, buf }；url 为跳转后的最终地址。 */
export async function download(start, { allowPrivate = false, timeoutMs = 30000, maxBytes = 50 * 1048576, retryDelayMs = 3000, onRequest } = {}) {
  for (let attempt = 1; ; attempt++) {
    let wait = retryDelayMs * attempt;
    try {
      let url = new URL(start);
      for (let hop = 0; ; hop++) {
        if (hop > 5) throw new PageError('跳转次数过多');
        await onRequest?.(url);
        const r = await once(url, { allowPrivate, timeoutMs, maxBytes });
        if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location) { url = new URL(r.headers.location, url); continue; }
        if (r.status === 200) return { url, headers: r.headers, buf: r.buf };
        if ([401, 402, 403, 451].includes(r.status)) throw new PageError(`网站拒绝访问（HTTP ${r.status}），可能需要登录、付费或不允许程序读取`);
        if (r.status === 404 || r.status === 410) throw new PageError(`网页不存在（HTTP ${r.status}）`);
        const after = Number(r.headers['retry-after']);
        if (after > 0) wait = Math.min(after, 60) * 1000;
        throw new Error(`HTTP ${r.status}`);
      }
    } catch (e) {
      if (e instanceof PageError) throw e;
      if (attempt >= 3) throw new Error(`下载失败：${e.name === 'TimeoutError' || e.name === 'AbortError' ? '超时' : e.message || e.code}`);
      await sleep(wait);
    }
  }
}
