import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bookDir } from '../src/store.mjs';

test('每本书目录独立：同一本书固定，同名不同内容分开', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'btk-'));
  const a = path.join(root, '书.txt'), b = path.join(root, '书.md');
  writeFileSync(a, '甲'); writeFileSync(b, '乙');
  const out = path.join(root, 'out');
  const da = bookDir(out, a, '书'), db = bookDir(out, b, '书');
  assert.notEqual(da, db);
  assert.equal(bookDir(out, a, '书'), da);
  assert.equal(bookDir(out, b, '书'), db);
});
