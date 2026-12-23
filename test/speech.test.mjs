import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { baseSpeed, noise, Player, sentences } from '../public/speech.js';
import { createApp } from '../src/server.mjs';
import { Speech } from '../src/speech.mjs';
import { speakable, spoken } from '../src/speech-text.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'btk-'));
function fake(opts) {
  const modelDir = tmp();
  writeFileSync(path.join(modelDir, 'model.onnx'), '');
  return { modelDir, worker: new URL('./fake-speech.mjs', import.meta.url), ...opts };
}

test('朗读前改写单位、公式、型号', () => {
  assert.equal(spoken('频率为12MHz，SMOD=1'), '频率为12兆赫， S M O D 等于1');
  assert.equal(spoken('2¹⁶=65536'), '2 to the power of 16 equals 65536');
  assert.equal(spoken('最大值2¹⁶=65536'), '最大值2的16次方等于65536');
  assert.match(spoken('AT89C51单片机'), /^A T 八九 C 五一 ?单片机$/);
  assert.equal(spoken('误差±5%，5ms~10ms'), '误差正负百分之5，5毫秒到10毫秒');
  assert.equal(spoken('用 Protel 画图'), '用 Protel 画图');
  assert.equal(spoken('NASA, the CPU & an LED'), 'NASA, the CPU and an L E D');
  assert.ok(speakable('中文 and English') && !speakable('これはひらがなです') && !speakable('Это русский текст'));
});

test('分句：不丢字，短句合并，长句断开', () => {
  const cut = (s) => sentences(s).map(([a, b]) => s.slice(a, b));
  assert.deepEqual(cut('孙子曰：兵者，国之大事。死生之地，存亡之道，不可不察也。'), ['孙子曰：兵者，国之大事。', '死生之地，存亡之道，不可不察也。']);
  assert.deepEqual(cut('好。今天我们学习二极管。'), ['好。今天我们学习二极管。']);
  assert.deepEqual(cut('The voltage is 3.14 volts in total. It is stable and safe.'), ['The voltage is 3.14 volts in total.', 'It is stable and safe.']);
  const long = '很长的句子没有句号，'.repeat(40);
  assert.equal(cut(long).join(''), long);
  assert.ok(cut(long).every((x) => x.length <= 70));
  assert.equal(cut('字'.repeat(300)).join('').length, 300);
  assert.deepEqual(cut('  \n ——\n'), []);
});

test('读原文时略过程序和零散文字', () => {
  for (const s of ['MOV A, #0FFH', 'R1 10k', 'X = 256 - f/384', 'P1.0 ~ P1.7', 'MOV A,30H ;A←(30H),暂存', 'RXD/P3.0 19 -P1.7']) assert.ok(noise(s, true), s);
  for (const s of ['第二章 单片机的结构', 'AT89C51是常用的单片机，由CPU执行程序。', '兵者，国之大事', '2051/1051 有 DIP 和 SOIC 封装等。', '(3)内含128B 的 RAM;', '4)89 系列']) assert.ok(!noise(s, true), s);
  assert.ok(!noise('War is a matter of vital importance.', false));
});

test('生成语音：缓存、合并、排队、出错后恢复、清理', async (t) => {
  const dir = tmp(), sp = new Speech(dir, fake());
  t.after(() => sp.close());
  const say = (text, x, signal) => sp.say({ text, voice: 'f2', speed: 1, ...x }, signal).then((b) => JSON.parse(b));
  assert.deepEqual(await say('你好'), { text: '你好', sid: 3, speed: 1 });
  await Promise.all([say('你好'), say('一起'), say('一起')]);
  assert.equal(readdirSync(path.join(dir, 'speech')).length, 2);
  for (const x of [{ voice: 'constructor' }, { speed: 9 }, { text: '' }, { text: '长'.repeat(401) }, { text: '……' }, { text: 'ひらがなです' }]) await assert.rejects(say('你好', x), (e) => e.constructor.name === 'UserError');
  // 跳走后，还没轮到的不再生成
  const slow = say('慢的'), gone = new AbortController(), dropped = say('不要了', {}, gone.signal);
  gone.abort();
  await assert.rejects(dropped, /已停止/);
  await slow;
  assert.equal(readdirSync(path.join(dir, 'speech')).length, 3);
  await assert.rejects(say('失败'), /没有读成功/);
  await assert.rejects(say('崩溃'), /没有启动成功/);
  assert.equal((await say('又好了')).text, '又好了');
  // 有人在听时，识别先等一等，但不会一直等
  const t0 = Date.now();
  say('慢慢说');
  await sp.idle(undefined, { quietMs: 50, maxMs: 5000 });
  assert.ok(Date.now() - t0 >= 140 && !sp.current);
  await sp.idle(undefined, { quietMs: 60000, maxMs: 30 });
  const small = new Speech(tmp(), fake({ cacheBytes: 120 }));
  t.after(() => small.close());
  for (const x of ['甲甲', '乙乙', '丙丙', '丁丁', '戊戊']) await small.say({ text: x, voice: 'm1', speed: 1 });
  assert.ok(readdirSync(small.dir).length < 5 && small.size <= 120);
});

test('朗读接口：要登录，没有模型时不显示', async (t) => {
  const run = async (speechOpts, password) => {
    const app = createApp({ dataDir: tmp(), speechOpts, password });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    t.after(() => app.close());
    return (p, body) => fetch(`http://127.0.0.1:${app.server.address().port}${p}`, body ? { method: 'POST', headers: { 'x-btk': '1' }, body: JSON.stringify(body) } : {});
  };
  const a = await run(fake());
  assert.equal((await (await a('/api/state')).json()).speech.voices.length, 11);
  assert.equal((await (await a('/api/state')).json()).version, '1.6.0');
  const r = await a('/api/speech', { text: '你好', voice: 'm1', speed: 2 });
  assert.equal(r.headers.get('content-type'), 'audio/wav');
  assert.deepEqual(await r.json(), { text: '你好', sid: 62, speed: 2 });
  const b = await run({ modelDir: tmp() });
  assert.equal((await (await b('/api/state')).json()).speech, null);
  assert.equal((await b('/api/speech', { text: '你好', voice: 'm1' })).status, 409);
});

test('播放器：接着读、跳句、跳过没有文字的句子、换速度、停止', async () => {
  class FakeAudio extends EventTarget { src = ''; play() { this.dispatchEvent(new Event('play')); return Promise.resolve(); } pause() { this.dispatchEvent(new Event('pause')); } removeAttribute() { this.src = ''; } }
  const audio = new FakeAudio(), log = [];
  let ended = 0;
  const p = new Player({ audio, load: async (text, voice, speed) => { log.push([text, voice, speed]); if (text === '空') throw Object.assign(new Error('x'), { skip: true }); return new Blob([text]); }, change() {}, end: () => { ended++; }, fail: assert.fail });
  const tick = () => new Promise((r) => setTimeout(r, 10)), done = async () => { audio.dispatchEvent(new Event('ended')); await tick(); };
  p.voice = 'f2'; p.rate = 3;
  p.start(['一', '空', '三', '四'].map((text) => ({ text })));
  await tick();
  assert.deepEqual([p.i, p.playing, audio.playbackRate], [0, true, 1.5]);
  await done();
  assert.equal(p.i, 2);
  p.toggle(); assert.equal(p.playing, false);
  p.toggle(); assert.equal(p.playing, true);
  p.set({ rate: 2 }); assert.equal(audio.playbackRate, 1);
  const n = log.length;
  p.set({ rate: 1.5 }); await tick();
  assert.deepEqual(log[n], ['三', 'f2', 1.5]);
  await done(); await done();
  assert.deepEqual([ended, p.playing], [1, false]);
  p.stop(); await done();
  assert.equal(ended, 1);
  assert.deepEqual([1, 1.5, 2, 2.5, 3].map(baseSpeed), [1, 1.5, 2, 2, 2]);
});
