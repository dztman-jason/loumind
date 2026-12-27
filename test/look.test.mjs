import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import '../public/look.js';

const { look } = globalThis;
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const vars = (block) => Object.fromEntries([...block.matchAll(/(--[\w-]+): (#[0-9a-f]{3,6})/g)].map(([, k, v]) => [k, v.length === 4 ? `#${[...v.slice(1)].map((c) => c + c).join('')}` : v]));
const base = vars(css.match(/^:root \{[^}]*\}/)[0]);

test('外观：每种背景上的文字都看得清', () => {
  for (const t of look.THEMES) {
    const v = { ...base, ...(t && vars(css.match(new RegExp(`\\[data-theme=${t}\\] \\{[^}]*\\}`))[0])) };
    for (const text of ['--ink', '--muted', '--accent']) for (const bg of ['--bg-from', '--bg-mid', '--bg-to', '--surface', '--page', '--tint']) assert.ok(look.contrast(v[text], v[bg]) >= 4.5, `${t || '默认'} ${text} 在 ${bg} 上：${look.contrast(v[text], v[bg]).toFixed(2)}`);
    for (const [a, b] of [['--on-accent', '--accent'], ['--warn', '--warn-bg'], ['--bad', '--bad-bg'], ['--bad', '--surface']]) assert.ok(look.contrast(v[a], v[b]) >= 4.5, `${t} ${a} ${b}`);
    if (t === '' || t === 'dark') assert.deepEqual(look.TEXT[t || 'light'], [v['--ink'], v['--muted'], v['--accent']], 'look.js 里的文字颜色要和样式一致');
  }
});

test('外观：自选颜色太接近文字时自动调整', () => {
  assert.deepEqual(look.fit('#ffffff'), { dark: false, color: '#ffffff' });
  assert.deepEqual(look.fit('#000000'), { dark: true, color: '#000000' });
  for (let r = 0; r < 256; r += 51) for (let g = 0; g < 256; g += 51) for (let b = 0; b < 256; b += 51) {
    const c = `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`, f = look.fit(c);
    for (const text of look.TEXT[f.dark ? 'dark' : 'light']) assert.ok(look.contrast(f.color, text) >= 4.5, `${c} → ${f.color}`);
  }
});
