import { createRequire } from 'node:module';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

// 运行库打不开含中文的路径，也会把逗号当分隔符，所以尽量用相对路径
const { dir, threads } = workerData, f = (x) => path.relative(process.cwd(), path.join(dir, x));
const { OfflineTts } = createRequire(import.meta.url)('sherpa-onnx-node');
const tts = new OfflineTts({
  model: { kokoro: { model: f('model.onnx'), voices: f('voices.bin'), tokens: f('tokens.txt'), dataDir: f('espeak-ng-data'), dictDir: f('dict'), lexicon: `${f('lexicon-us-en.txt')},${f('lexicon-zh.txt')}` }, numThreads: threads, provider: 'cpu', debug: false },
  maxNumSentences: 1, ruleFsts: ['date-zh.fst', 'phone-zh.fst', 'number-zh.fst'].map(f).join(','),
});

function wav(samples, rate) {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return b;
}

parentPort.on('message', ({ text, sid, speed }) => {
  try {
    const r = tts.generate({ text, sid, speed, enableExternalBuffer: false });
    if (!r.samples.length) throw new Error('empty');
    parentPort.postMessage({ audio: wav(r.samples, r.sampleRate) });
  } catch (e) { parentPort.postMessage({ error: e.message }); }
});
