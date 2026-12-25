// PC 版的后台程序：在单独的进程里运行和网页版相同的服务，只接受这台电脑自己的访问。
import { createApp } from '../src/server.mjs';

const { DATA_DIR: dataDir, TTS_DIR: modelDir } = process.env, HOST = '127.0.0.1';
// 固定端口，网页记住的设置（声音、语速等）才不会丢；被占用时换下一个
const PORTS = [48790, 48791, 48792, 48793, 48794];

let port;
const app = createApp({ dataDir, speechOpts: { modelDir }, allowHost: (h) => h === `${HOST}:${port}` });
const listen = (p) => new Promise((resolve, reject) => {
  app.server.once('error', reject);
  app.server.listen(p, HOST, () => { app.server.off('error', reject); resolve(p); });
});
for (const p of PORTS) {
  try { port = await listen(p); break; } catch (e) { if (!['EADDRINUSE', 'EACCES'].includes(e.code)) throw e; }
}
if (!port) throw new Error(`端口 ${PORTS[0]}～${PORTS.at(-1)} 都被占用`);
app.jobs.start();
app.lib.fillCovers().catch((e) => console.error(e));

process.parentPort.on('message', async ({ data }) => {
  if (data === 'busy') process.parentPort.postMessage({ busy: app.jobs.running.size });
  if (data === 'close') { try { await app.close(); } finally { process.exit(0); } }
});
process.parentPort.postMessage({ port });
