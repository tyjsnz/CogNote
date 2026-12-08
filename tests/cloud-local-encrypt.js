'use strict';
/* 本地加密存储（云端同步目录）回归：落盘密文、扫描解密、与云端E2EE独立 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CloudSync } = require('../src/cloudsync');
const e2ee = require('../src/e2ee');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognote-localenc-'));
  const cloudDir = path.join(dir, 'cloud');
  fs.mkdirSync(cloudDir, { recursive: true });
  const cfg = { enabled: true, url: 'http://x', token: 't', intervalSec: 60, encrypt: false, passphrase: 'p@ss-123', localEncrypt: true };
  const sync = new CloudSync({ getCloudDir: () => cloudDir, getConfig: () => cfg });

  try {
    // 写入应为本地密文
    await sync.writeLocalFile(path.join(cloudDir, 'a.md'), Buffer.from('# Hello\n\nsecret'), 'a.md');
    const raw = fs.readFileSync(path.join(cloudDir, 'a.md'));
    assert.ok(e2ee.isEncrypted(raw), '本地应存为密文');
    const plain = e2ee.decrypt(e2ee.deriveKey(cfg.passphrase), raw, 'a.md').toString('utf8');
    assert.ok(plain.includes('secret'));

    // 扫描应得到明文口径 hash（云端E2EE关闭时=明文hash）且不改写文件
    const scanned = await sync.scanLocal();
    assert.strictEqual(scanned.length, 1);
    assert.strictEqual(scanned[0].path, 'a.md');
    assert.strictEqual(scanned[0]._plain.toString('utf8').includes('secret'), true);
    const raw2 = fs.readFileSync(path.join(cloudDir, 'a.md'));
    assert.ok(e2ee.isEncrypted(raw2), '扫描后仍应保持本地密文');

    // 关闭本地加密后扫描应自愈为明文（兼容迁移/旧事故）
    cfg.localEncrypt = false;
    const scanned2 = await sync.scanLocal();
    assert.strictEqual(scanned2.length, 1);
    const healed = fs.readFileSync(path.join(cloudDir, 'a.md'), 'utf8');
    assert.ok(!e2ee.isEncrypted(Buffer.from(healed)), '关闭本地加密后应自愈为明文');
    assert.ok(healed.includes('secret'));

    console.log('========== 本地加密存储回归: 全部通过 ==========');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
