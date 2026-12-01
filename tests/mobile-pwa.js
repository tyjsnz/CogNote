'use strict';
/* 移动端 / PWA E2E：登录、抽屉、阅读、编辑、新建、manifest、SW、离线外壳、退出 */
const { requirePlaywright, startServer, makeNotes, reporter } = require('./lib');

const PORT = Number(process.env.PORT || 8798);
const PASSWORD = '9073';

(async () => {
  const srv = await startServer({
    port: PORT,
    auth: { password: PASSWORD },
    prepare: (notesDir) => makeNotes(notesDir),
  });
  const t = reporter();
  const { chromium } = requirePlaywright();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    locale: 'zh-CN',
  });
  const page = await ctx.newPage();
  const errs = [];
  const notFound = [];
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message.slice(0, 160)));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('[console] ' + m.text().slice(0, 160)); });
  page.on('response', (r) => { if (r.status() === 404) notFound.push(r.url()); });

  try {
    // 1. 未登录 → 登录页
    await page.goto(srv.base + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#login-form', { timeout: 10000 });
    t.ok(true, '未登录访问首页显示登录页');
    t.ok(await page.isVisible('#password'), '登录页有口令输入框');

    // 2. 错误口令
    await page.fill('#password', '0000');
    await page.click('#submit-btn');
    await page.waitForFunction(() => /口令不正确/.test(document.getElementById('err').textContent), null, { timeout: 8000 });
    t.ok(true, '错误口令提示');

    // 3. 正确口令
    await page.fill('#password', PASSWORD);
    await page.click('#submit-btn');
    await page.waitForSelector('.tree-node.file', { timeout: 20000 });
    t.ok(page.url().endsWith('/'), '登录成功跳转首页', page.url());
    const auth = await page.evaluate(() => fetch('/api/auth').then((r) => r.json()));
    t.ok(auth.enabled && auth.authenticated, '鉴权状态接口正确', JSON.stringify(auth));

    // 4. 移动端布局
    const vp = page.viewportSize();
    t.ok(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 1, '无横向溢出');
    t.ok(!(await page.evaluate(() => document.getElementById('layout').classList.contains('sidebar-collapsed'))), '移动端忽略桌面收起状态');
    let box = await (await page.$('#sidebar')).boundingBox();
    t.ok(box.x < -10, '侧栏默认隐藏（抽屉关闭）', 'x=' + box.x);

    // 默认分类列表在手机上不应横向裁切
    await page.waitForSelector('.file-list table', { timeout: 20000 });
    const listInfo = await page.evaluate(() => {
      const box = document.querySelector('.file-list');
      const style = getComputedStyle(document.querySelector('.file-list th:nth-child(3)'));
      return { ow: box.scrollWidth, cw: box.clientWidth, third: style.display };
    });
    t.ok(listInfo.ow <= listInfo.cw + 1, '分类列表无横向裁切', JSON.stringify(listInfo));
    t.ok(listInfo.third === 'none', '手机端隐藏修改时间列');

    await page.click('#btn-toggle-sidebar');
    await page.waitForTimeout(400);
    box = await (await page.$('#sidebar')).boundingBox();
    t.ok(box.x >= -1 && box.width > 200, '☰ 打开抽屉', JSON.stringify(box));
    t.ok(await page.evaluate(() => document.body.classList.contains('sidebar-open')), 'body.sidebar-open 生效');

    await page.click('.tree-node.file[data-rel="工作/周报.md"]');
    await page.waitForSelector('#viewer:not(.hidden)', { timeout: 15000 });
    await page.waitForFunction(() => /第 48 周/.test(document.getElementById('note-body').textContent), null, { timeout: 15000 });
    t.ok(true, '打开笔记显示正文');
    await page.waitForTimeout(400);
    box = await (await page.$('#sidebar')).boundingBox();
    t.ok(box.x < -10, '打开笔记后抽屉自动关闭', 'x=' + box.x);
    t.ok(!(await page.isVisible('#viewer-cover')), '移动端隐藏标题目录');
    const actBox = await (await page.$('.note-toolbar .note-actions')).boundingBox();
    t.ok(actBox.x + actBox.width <= vp.width + 1, '笔记操作按钮不超出屏幕', JSON.stringify(actBox));
    t.ok(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 1, '阅读页无横向溢出');

    // 5. 编辑：单栏 + 高度适配
    await page.click('#btn-edit');
    await page.waitForSelector('#editor:not(.hidden)', { timeout: 15000 });
    await page.waitForSelector('#vditor-wrap .cherry', { timeout: 40000 });
    await page.waitForTimeout(1000);
    const edInfo = await page.evaluate(() => {
      const el = document.querySelector('#vditor-wrap .cherry');
      const r = el.getBoundingClientRect();
      const ed = document.querySelector('#vditor-wrap .cherry-editor');
      const pv = document.querySelector('#vditor-wrap .cherry-previewer');
      const w = (n) => (n && n.offsetParent !== null ? Math.round(n.getBoundingClientRect().width) : 0);
      return { h: Math.round(r.height), w: Math.round(r.width), vw: window.innerWidth, vh: window.innerHeight, editor: w(ed), preview: w(pv) };
    });
    t.ok(edInfo.h > 180 && edInfo.h <= edInfo.vh, '编辑器高度适配屏幕', JSON.stringify(edInfo));
    t.ok(edInfo.w <= edInfo.vw + 1, '编辑器宽度不溢出', JSON.stringify(edInfo));
    t.ok(edInfo.editor > 0 && edInfo.preview === 0, '手机编辑默认为单栏（编辑区）', JSON.stringify(edInfo));
    t.ok(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 1, '编辑页无横向溢出');
    await page.click('#btn-cancel-edit');
    await page.waitForTimeout(300);

    // 6. 新建 + 保存链路
    const created = await page.evaluate(async () => {
      const res = await fetch('/api/note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel: '手机新建.md', content: '# 手机新建\n\n在手机上创建的第一条笔记。\n' }),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    });
    t.ok(created.status === 200, '手机端新建笔记成功', JSON.stringify(created));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tree-node.file[data-rel="手机新建.md"]', { timeout: 20000 });
    t.ok(true, '新建笔记出现在目录树');
    const saved = await page.evaluate(() => fetch('/api/note?rel=' + encodeURIComponent('手机新建.md')).then((r) => r.json()));
    t.ok(/手机上创建的第一条笔记/.test(saved.content || ''), '新建内容写盘正确');

    await page.click('#btn-new');
    await page.waitForSelector('#editor:not(.hidden)', { timeout: 15000 });
    await page.waitForSelector('#vditor-wrap .cherry', { timeout: 40000 });
    t.ok(true, '「新建」进入编辑器且编辑器可用');
    await page.click('#btn-cancel-edit');
    await page.waitForTimeout(300);

    // 7. PWA
    const man = await page.evaluate(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      const res = await fetch(link.href);
      return { href: link.getAttribute('href'), status: res.status, json: await res.json() };
    });
    t.ok(man.status === 200 && man.json.name && man.json.icons.length >= 2, 'manifest 可访问且有效', man.json.name);
    t.ok(man.json.display === 'standalone', 'manifest display=standalone', man.json.display);
    const swReady = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { ok: false, reason: 'no-sw' };
      return Promise.race([
        navigator.serviceWorker.ready.then((r) => ({ ok: true, scope: r.scope })),
        new Promise((r) => setTimeout(() => r({ ok: false, reason: 'timeout' }), 15000)),
      ]);
    });
    t.ok(swReady.ok, 'Service Worker 已激活', JSON.stringify(swReady));
    const icons = await page.evaluate(async () => {
      const out = [];
      for (const p of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png']) {
        out.push(p + ':' + (await fetch(p)).status);
      }
      return out;
    });
    t.ok(icons.every((x) => x.endsWith(':200')), 'PWA 图标可访问', icons.join(' '));

    // 8. 离线外壳
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tree-node.file', { timeout: 20000 });
    await ctx.setOffline(true);
    try {
      await page.goto(srv.base + '/', { waitUntil: 'domcontentloaded', timeout: 15000 });
      t.ok(await page.evaluate(() => !!document.getElementById('topbar')), '离线时仍能打开应用外壳');
    } catch (e) {
      t.ok(false, '离线时仍能打开应用外壳', e.message.slice(0, 100));
    }
    await ctx.setOffline(false);

    // 9. 退出登录
    await page.goto(srv.base + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tree-node.file', { timeout: 20000 });
    await page.click('#btn-settings');
    await page.waitForSelector('#dialog-settings:not(.hidden)');
    await page.waitForTimeout(300);
    t.ok(await page.isVisible('#btn-logout'), '设置里显示「退出登录」');
    await page.click('#btn-logout');
    await page.waitForSelector('#login-form', { timeout: 15000 });
    t.ok(true, '退出登录回到登录页');
    const after = await page.evaluate(() => fetch('/api/auth').then((r) => r.json()));
    t.ok(after.enabled && !after.authenticated, '退出后会话失效', JSON.stringify(after));
    t.ok((await page.evaluate(() => fetch('/api/tree').then((r) => r.status))) === 401, '退出后 API 返回 401');

    const realErrs = errs.filter((e) => !/401|Failed to load resource|ERR_INTERNET_DISCONNECTED|Failed to fetch/.test(e));
    t.ok(realErrs.length === 0, '无异常脚本错误', realErrs.slice(0, 4).join(' | '));
    t.ok(notFound.length === 0, '没有 404 资源', notFound.slice(0, 5).join(' '));
  } catch (e) {
    console.error('FATAL', e);
    t.ok(false, '测试执行异常', e.message.slice(0, 200));
  } finally {
    await browser.close();
    await srv.stop();
  }
  process.exit(t.summary('移动端/PWA E2E') ? 1 : 0);
})();
