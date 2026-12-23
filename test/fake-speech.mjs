import { parentPort } from 'node:worker_threads';
parentPort.on('message', ({ text, sid, speed }) => {
  if (text.includes('崩溃')) process.exit(1);
  setTimeout(() => parentPort.postMessage(text.includes('失败') ? { error: 'x' } : { audio: Buffer.from(JSON.stringify({ text, sid, speed })) }), text.includes('慢') ? 150 : 1);
});
