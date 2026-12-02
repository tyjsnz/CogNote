'use strict';
/* 索引缓存回归：v3 分片保存/加载、增量更新、缓存文件不被索引 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Indexer } = require('../src/indexer');
const { SearchEngine } = require('../src/search');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognote-indexer-'));
  const notes = path.join(dir, 'notes');
  fs.mkdirSync(notes, { recursive: true });
  const indexPath = path.join(notes, 'index.json'); // 故意放在笔记目录里，验证不会被再次索引
  const a = path.join(notes, 'a.md');
  const b = path.join(notes, 'b.md');
  fs.writeFileSync(a, '# A\n\nalphaunique 苹果\n');
  fs.writeFileSync(b, '---\ntags: [回归]\n---\n# B\n\nbetaunique 香蕉\n');

  try {
    const idx = new Indexer(notes, { scope: [notes], indexPath });
    await idx.scanAsync();
    assert.strictEqual(idx.docs.size, 2);
    const saved = await idx.saveAsync(indexPath);
    assert.strictEqual(saved.ok, true);

    const manifest = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.strictEqual(manifest.version, 3);
    assert.ok(manifest.shardCount > 1);
    assert.ok(manifest.docShardCount > 1);

    const idx2 = new Indexer(notes, { scope: [notes], indexPath });
    const loaded = await idx2.loadAsync(indexPath);
    assert.strictEqual(loaded.ok, true);
    assert.strictEqual(loaded.legacy, false);
    assert.strictEqual(idx2.docs.size, 2);
    assert.ok(idx2.docs.get('a.md').tokens.size > 0);

    const search = new SearchEngine(idx2);
    assert.strictEqual(search.query('alphaunique').total, 1);
    assert.strictEqual(search.query('betaunique').total, 1);

    // 增量更新：只重建变更文件
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(a, '# A\n\ngammaunique 苹果\n');
    const info = await idx2.incrementalScanAsync();
    assert.strictEqual(info.updated, 1);
    assert.strictEqual(new SearchEngine(idx2).query('alphaunique').total, 0);
    assert.strictEqual(new SearchEngine(idx2).query('gammaunique').total, 1);

    // 删除文件后索引同步移除
    fs.rmSync(a);
    const del = await idx2.incrementalScanAsync();
    assert.strictEqual(del.removed, 1);
    assert.strictEqual(new SearchEngine(idx2).query('gammaunique').total, 0);
    assert.strictEqual(idx2.docs.size, 1);

    // 缓存分片文件不应出现在索引里
    assert.ok(!idx2.docs.has('index.json'));
    assert.ok(![...idx2.docs.keys()].some((k) => /\.(docs|postings)-\d+\.json$/.test(k)));

    console.log('========== 索引缓存回归: 全部通过 ==========');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('❌ ' + (err && err.stack || err));
  process.exit(1);
});
