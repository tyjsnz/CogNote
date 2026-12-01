'use strict';
/* 测试公共库：临时实例、夹具生成、Playwright 解析 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function requirePlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    'playwright-core',
    '/Users/shanengzhi/.npm/_npx/e41f203b7505f1fb/node_modules/playwright-core',
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch { /* 继续找 */ }
  }
  throw new Error('找不到 playwright-core：请设置 PLAYWRIGHT_CORE 指向其目录');
}

function waitHttp(url, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() > deadline) reject(new Error('实例启动超时: ' + url));
        else setTimeout(tick, 150);
      });
      req.setTimeout(1000, () => req.destroy());
    };
    tick();
  });
}

/**
 * 启动临时实例。
 * opts: { port, notesDir?, auth?: {password}, cloud?: {url,token,dir}, notes?: boolean }
 */
async function startServer(opts = {}) {
  const port = opts.port || 8798;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognote-test-'));
  const notesDir = opts.notesDir || path.join(dir, 'notes');
  fs.mkdirSync(notesDir, { recursive: true });
  // 索引在启动时扫描，夹具必须在 spawn 之前生成
  if (typeof opts.prepare === 'function') opts.prepare(notesDir);
  const cfg = {
    port,
    host: '127.0.0.1',
    notesDir,
    notesDirs: [notesDir],
    reviewDirs: [],
    multiDirIndex: false,
    index: { maxFileSizeKb: 4096, ignoreDirs: ['.git', 'node_modules'] },
  };
  if (opts.auth) cfg.auth = { enabled: true, password: opts.auth.password, sessionDays: 30 };
  if (opts.cloud) cfg.cloud = { enabled: true, intervalSec: 3600, ...opts.cloud };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2));

  const logPath = path.join(dir, 'server.log');
  const out = fs.openSync(logPath, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, KB_DATA_DIR: dir, COGNOTE_DESKTOP: '1' },
    stdio: ['ignore', out, out],
  });
  let exited = false;
  child.on('exit', () => { exited = true; });

  const base = 'http://127.0.0.1:' + port;
  await waitHttp(base + (opts.auth ? '/api/auth' : '/api/status'), 30000);

  return {
    base,
    dir,
    notesDir,
    logPath,
    async stop() {
      if (!exited) {
        child.kill('SIGTERM');
        for (let i = 0; i < 30 && !exited; i++) await new Promise((r) => setTimeout(r, 100));
        if (!exited) child.kill('SIGKILL');
      }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    },
  };
}

function makeNotes(notesDir) {
  fs.mkdirSync(path.join(notesDir, '工作'), { recursive: true });
  fs.mkdirSync(path.join(notesDir, '学习'), { recursive: true });
  fs.writeFileSync(path.join(notesDir, '工作', '周报.md'),
    '# 2026 第 48 周周报\n\n## 完成\n\n- Cognote v1.1.6 发布\n- draw.io 多页支持\n\n## 下周\n\n1. PWA 移动端\n2. 索引体积优化\n\n```js\nconsole.log("hello mobile");\n```\n');
  fs.writeFileSync(path.join(notesDir, '学习', '算法.md'),
    '# 动态规划\n\n状态定义 + 转移方程 + 边界。\n\n| 题目 | 难度 |\n| --- | --- |\n| 背包 | 中 |\n| LIS | 中 |\n');
  fs.writeFileSync(path.join(notesDir, '随手记.md'), '# 随手记\n\n手机端也要能快速记录。\n');
  fs.writeFileSync(path.join(notesDir, '示例代码.js'), 'function hello(name) {\n  return "hi " + name;\n}\nconsole.log(hello("cognote"));\n');
}

function drawioModel(label) {
  return `<mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="${label}" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="120" y="80" width="160" height="60" as="geometry"/></mxCell><mxCell id="3" value="第二个节点" style="ellipse;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="360" y="80" width="120" height="60" as="geometry"/></mxCell><mxCell id="4" style="endArrow=classic;html=1;" edge="1" parent="1" source="2" target="3"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>`;
}
function compress(xml) {
  return zlib.deflateRawSync(Buffer.from(encodeURIComponent(xml), 'utf8')).toString('base64');
}

function makeDrawio(notesDir) {
  const dir = path.join(notesDir, '图表');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '压缩图.drawio'),
    `<mxfile host="drawio"><diagram id="p1" name="第一页">${compress(drawioModel('压缩页面节点'))}</diagram></mxfile>`);
  fs.writeFileSync(path.join(dir, '未压缩图.drawio'),
    `<mxfile host="drawio"><diagram id="p2" name="Page-1">${drawioModel('未压缩节点')}</diagram></mxfile>`);
  fs.writeFileSync(path.join(dir, '多页图.draw.io'),
    `<mxfile host="drawio"><diagram id="m1" name="页面一">${drawioModel('多页第一页节点')}</diagram>` +
    `<diagram id="m2" name="页面二">${compress(drawioModel('多页第二页节点'))}</diagram></mxfile>`);
  fs.writeFileSync(path.join(dir, '四页图.drawio'),
    `<mxfile host="drawio"><diagram id="q1" name="概览">${drawioModel('四页-概览')}</diagram>` +
    `<diagram id="q2" name="流程">${compress(drawioModel('四页-流程'))}</diagram>` +
    `<diagram id="q3" name="部署">${drawioModel('四页-部署')}</diagram>` +
    `<diagram id="q4" name="附录">${compress(drawioModel('四页-附录'))}</diagram></mxfile>`);
}

function reporter() {
  let pass = 0;
  let fail = 0;
  const failures = [];
  return {
    ok(cond, name, extra) {
      if (cond) {
        pass++;
        console.log('  ✅ ' + name);
      } else {
        fail++;
        failures.push(name + (extra !== undefined ? ' — ' + extra : ''));
        console.log('  ❌ ' + name + (extra !== undefined ? ' — ' + extra : ''));
      }
    },
    summary(title) {
      console.log(`\n========== ${title}: ${pass} 通过, ${fail} 失败 ==========`);
      if (fail) console.log('失败项:\n - ' + failures.join('\n - '));
      return fail;
    },
  };
}

module.exports = { ROOT, requirePlaywright, startServer, makeNotes, makeDrawio, reporter };
