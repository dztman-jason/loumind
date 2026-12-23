const SLOT = 1800000; // 每半小时合成一行；按日、周、月汇总时由网页按用户所在时区换算

/**
 * 每个模型、每本书或课用掉的 token，存在 app.db。删除书或模型后记录仍保留，总数不会变少。
 * slot = 0 表示加入统计之前的用量，不知道具体日期。
 */
export class Usage {
  constructor(lib) {
    this.lib = lib;
    this.db = lib.db;
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'usage'").get()) return;
    this.db.exec('BEGIN');
    try {
      this.db.exec(`CREATE TABLE usage (slot INTEGER, item TEXT, kind TEXT, title TEXT, model TEXT, base_url TEXT,
        input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, estimated INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (slot, item, model, base_url))`);
      this.#backfill();
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  /** 从各书保存的结果里补上以前的用量。课会复制单册的结果，同一个结果只算一次，记在书上。 */
  #backfill() {
    const urls = new Map(this.lib.models().map((m) => [m.model, m.baseUrl]));
    const seen = new Set();
    for (const b of this.lib.books().sort((x, y) => (x.source.type === 'topic') - (y.source.type === 'topic'))) {
      for (const { hash, rec } of this.lib.bookDb(b.id).sql('SELECT hash, rec FROM tasks').all()) {
        if (seen.has(hash)) continue;
        seen.add(hash);
        const r = JSON.parse(rec);
        this.#save(0, b, { model: r.model, baseUrl: urls.get(r.model) ?? '' }, { input: r.promptTokens, output: r.outputTokens, calls: r.attempts, estimated: false });
      }
    }
  }
  #save(slot, b, cfg, u) {
    this.db.prepare(`INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET
      title = excluded.title, input = input + excluded.input, output = output + excluded.output, calls = calls + excluded.calls, estimated = max(estimated, excluded.estimated)`)
      .run(slot, b?.id ?? '', b ? b.kind ?? (b.source.type === 'topic' ? 'course' : 'book') : 'test', b?.title ?? '', cfg.model, cfg.baseUrl, u.input || 0, u.output || 0, u.calls ?? 1, u.estimated ? 1 : 0);
  }
  /** 一次请求的用量。book 为空表示测试连接；几本书一起提问时是 { id, title, kind: 'ask' }。 */
  add(book, cfg, u) { this.#save(Math.floor(Date.now() / SLOT) * SLOT, book, cfg, u); }

  list() {
    const titles = new Map(this.lib.books().map((b) => [b.id, b.title]));
    const names = new Map(this.lib.models().reverse().map((m) => [`${m.model}\n${m.baseUrl}`, m.name]));
    return this.db.prepare('SELECT * FROM usage ORDER BY slot').all().map(({ slot, item, kind, title, model, base_url: url, ...n }) => ({
      at: slot, item, kind, title: titles.get(item) ?? title, deleted: !!item && kind !== 'ask' && !titles.has(item),
      key: `${model}\n${url}`, model: names.get(`${model}\n${url}`) ?? model, ...n, estimated: !!n.estimated,
    }));
  }
}
