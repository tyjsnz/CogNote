'use strict';
/* 保存写回规范化回归：PUT /api/note 落盘前拆分粘连围栏，且二次保存零字节变化（云同步不产生无意义 diff） */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, reporter } = require('./lib');

const GLUED = [
  '# 测试文档', '',
  '```sql',
  'CREATE TABLE t (id INT);',
  ');',
  '```## 7.2 family_spaces 家庭空间表', // 粘连的闭合围栏 + 标题
  '',
  '```sql',
  'CREATE TABLE u (id INT);',
  ');',
  '```',
  '',
].join('\n');

const FIXED = [
  '# 测试文档', '',
  '```sql',
  'CREATE TABLE t (id INT);',
  ');',
  '```',
  '## 7.2 family_spaces 家庭空间表',
  '',
  '```sql',
  'CREATE TABLE u (id INT);',
  ');',
  '```',
  '',
].join('\n');

(async () => {
  const r = reporter();
  const srv = await startServer({ port: 8811 });
  const rel = '粘连测试.md';
  const abs = path.join(srv.notesDir, rel);

  const put = async (content) => {
    const res = await fetch(srv.base + '/api/note', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel, content }),
    });
    assert.strictEqual(res.status, 200, 'PUT /api/note 应为 200');
    return res.json();
  };

  try {
    // 1. 首次保存：落盘内容应为规范化后的明文
    await put(GLUED);
    const onDisk = fs.readFileSync(abs, 'utf8');
    r.ok(onDisk === FIXED, '落盘内容为拆分后的规范化结果', JSON.stringify(onDisk));

    // 2. 二次保存：落盘字节零变化（幂等 → 云同步不产生 diff）
    await put(FIXED);
    const onDisk2 = fs.readFileSync(abs, 'utf8');
    r.ok(onDisk2 === onDisk, '二次保存后内容零变化');

    // 3. 已规范化内容再次保存：原样返回（服务端不再改动）
    const res3 = await put(FIXED);
    r.ok(res3.content === FIXED, '服务端返回的 content 即规范化结果', JSON.stringify(res3.content));

    console.log('========== 保存写回规范化回归: 全部通过 ==========');
  } finally {
    await srv.stop();
  }
})().catch((err) => {
  console.error('❌ ' + ((err && err.stack) || err));
  process.exit(1);
});
