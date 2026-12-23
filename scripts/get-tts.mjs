// 下载朗读用的语音模型到 models/tts：npm run get-tts
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const URL_ = process.argv[2] ?? 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2';
const SHA256 = '99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f'; // model.onnx
const models = path.join(import.meta.dirname, '..', 'models'), to = path.join(models, 'tts');

if (existsSync(path.join(to, 'model.onnx'))) { console.log('语音模型已经在 models/tts 里了'); process.exit(); }
mkdirSync(models, { recursive: true });
const dir = mkdtempSync(path.join(models, '.tts-')), clean = () => rmSync(dir, { recursive: true, force: true });
process.on('SIGINT', () => { clean(); process.exit(1); });
try {
  const r = await fetch(URL_);
  if (!r.ok) throw new Error(`下载失败：HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length'));
  let done = 0, shown = -1;
  await pipeline(Readable.fromWeb(r.body), async function* (s) {
    for await (const d of s) { done += d.length; const p = total ? Math.floor(done / total * 20) * 5 : 0; if (p !== shown) console.log(`正在下载 ${shown = p}%`); yield d; }
  }, createWriteStream(path.join(dir, 'a.tar.bz2')));
  mkdirSync(path.join(dir, 'tts'));
  // 用相对路径：有的 tar 会把 D: 当成主机名
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  const t = spawnSync(tar, ['-xjf', 'a.tar.bz2', '-C', 'tts', '--strip-components=1'], { cwd: dir, stdio: 'inherit' });
  if (t.status !== 0) throw new Error(`解压失败${t.error ? `：${t.error.message}` : '，Linux 上请先安装 tar 和 bzip2'}`);
  const h = createHash('sha256');
  for await (const d of createReadStream(path.join(dir, 'tts', 'model.onnx'))) h.update(d);
  if (h.digest('hex') !== SHA256) throw new Error('下载的文件不对，请重试');
  rmSync(to, { recursive: true, force: true });
  renameSync(path.join(dir, 'tts'), to);
  console.log('完成，重新启动程序后就能朗读');
} catch (e) { console.error(e.message); process.exitCode = 1; } finally { clean(); }
