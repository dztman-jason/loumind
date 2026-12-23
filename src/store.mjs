import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const safeName = (s) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || '_';

/**
 * 每本书独占一个目录，用 book.json 里的内容哈希确认身份。
 * 文件名相同但内容不同的书会另建目录，不会混在一起。
 */
export function bookDir(root, file, title) {
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  const name = safeName(path.basename(file, path.extname(file)));
  for (const dir of [path.join(root, name), path.join(root, `${name}-${sha256.slice(0, 8)}`)]) {
    const meta = path.join(dir, 'book.json');
    if (existsSync(meta)) {
      if (JSON.parse(readFileSync(meta, 'utf8')).sha256 === sha256) return dir;
      continue;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(meta, JSON.stringify({ title, file: path.basename(file), sha256 }, null, 2));
    return dir;
  }
  throw new Error(`无法为 ${file} 建立独立目录`);
}

/** 命令行用的结果存储：每个结果一个文件。网页版用数据库实现同样的四个方法。 */
export function fileStore(dir) {
  const write = (name, data) => {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file + '.tmp', data);
    renameSync(file + '.tmp', file);
  };
  const cache = (step, hash) => `cache/${step}-${hash}.json`;
  return {
    write,
    get: (step, hash) => { const f = path.join(dir, cache(step, hash)); return existsSync(f) ? readFileSync(f, 'utf8') : null; },
    put: (step, hash, rec) => write(cache(step, hash), rec),
    reject: (step, attempt, text) => write(`rejected/${step}-${attempt}.txt`, text),
  };
}
