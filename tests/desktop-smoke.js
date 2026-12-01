'use strict';
/* 桌面端冒烟回归：鉴权关闭时保持原有体验 + draw.io 未受影响 */
const { requirePlaywright, startServer, makeNotes, makeDrawio, reporter } = require('./lib');

const PORT = Number(process.env.PORT || 8799);

(async () => {
  const srv = await startServer({
    port: PORT,
    prepare: (notesDir) => { makeNotes(notesDir); makeDrawio(notesDir); },
  });
  const t = reporter();
  const { chromium } = requirePlaywright();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const page = await ctx.newPage();
  const errs = [];
  const notFound = [];
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message.slice(0, 160)));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('[console] ' + m.text().slice(0, 160)); });
  page.on('response', (r) => { if (r.status() === 404) notFound.push(r.url()); });
  const api = (p, opts) => page.evaluate(async ([url, o]) => {
    const res = await fetch(url, o || {});
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }, [srv.base + p, opts]);

  try {
    await page.goto(srv.base + '/', { waitUntil: 'domcontentloaded' });
    // 等索引就绪
    for (let i = 0; i < 100; i++) {
      const st = await api('/api/status');
      if (st.data && st.data.indexing === false) break;
      await page.waitForTimeout(200);
    }

    await page.waitForSelector('.tree-node.file', { timeout: 20000 });
    t.ok(await page.isVisible('#topbar'), '未开启鉴权时直接进入应用');
    t.ok(!(await page.isVisible('#login-form')), '不显示登录页');
    t.ok((await api('/api/tree')).status === 200, 'GET /api/tree 免登录可用');

    // 登录页在未启用鉴权时重定向
    const nav = await page.goto(srv.base + '/login.html', { waitUntil: 'domcontentloaded' });
    t.ok(page.url().endsWith('/'), '/login.html 在未开启鉴权时跳回首页', page.url());

    // 打开笔记
    await page.click('.tree-node.file[data-rel="工作/周报.md"]');
    await page.waitForFunction(() => /第 48 周/.test(document.getElementById('note-body').textContent), null, { timeout: 15000 });
    t.ok(true, '打开笔记显示正文');
    t.ok(await page.isVisible('#btn-cover'), '桌面端仍显示「目录」按钮');

    // 桌面侧栏收起 / 展开
    await page.click('#btn-toggle-sidebar');
    await page.waitForTimeout(300);
    t.ok(await page.evaluate(() => document.getElementById('layout').classList.contains('sidebar-collapsed')), '桌面端侧栏可收起');
    await page.click('#btn-toggle-sidebar');
    await page.waitForTimeout(300);
    t.ok(!(await page.evaluate(() => document.getElementById('layout').classList.contains('sidebar-collapsed'))), '桌面端侧栏可展开');

    // 搜索
    await page.fill('#search-input', '索引体积');
    await page.click('#search-btn');
    await page.waitForSelector('#search-results:not(.hidden)', { timeout: 15000 });
    await page.waitForFunction(() => /周报/.test(document.getElementById('results-list').textContent), null, { timeout: 15000 });
    t.ok(true, '全文搜索可用');
    await page.click('#btn-clear-search');

    // 编辑：桌面双栏
    await page.click('.tree-node.file[data-rel="工作/周报.md"]');
    await page.waitForSelector('#viewer:not(.hidden)');
    await page.click('#btn-edit');
    await page.waitForSelector('#vditor-wrap .cherry', { timeout: 40000 });
    await page.waitForTimeout(1000);
    const panes = await page.evaluate(() => {
      const w = (sel) => {
        const el = document.querySelector(sel);
        return el && el.offsetParent !== null ? Math.round(el.getBoundingClientRect().width) : 0;
      };
      return { editor: w('#vditor-wrap .cherry-editor'), preview: w('#vditor-wrap .cherry-previewer') };
    });
    t.ok(panes.editor > 0 && panes.preview > 0, '桌面编辑保持双栏（编辑+预览）', JSON.stringify(panes));
    await page.click('#btn-cancel-edit');
    await page.waitForTimeout(300);

    // 代码文件：highlight.js 按需加载
    await page.click('.tree-node.file[data-rel="示例代码.js"]');
    await page.waitForSelector('.code-viewer', { timeout: 20000 });
    await page.waitForFunction(() => typeof window.hljs !== 'undefined', null, { timeout: 30000 });
    const codeText = await page.evaluate(() => document.querySelector('.code-viewer').innerText);
    t.ok(/hello/.test(codeText), '代码文件按需加载高亮并显示内容');

    // 笔记 CRUD
    let r = await api('/api/note', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: '回归测试/回归笔记.md', content: '# 回归笔记\n\n内容 REG-OK\n' }),
    });
    t.ok(r.status === 200 && r.data.ok, '创建笔记', JSON.stringify(r.data));
    r = await api('/api/note?rel=' + encodeURIComponent('回归测试/回归笔记.md'));
    t.ok(r.status === 200 && /REG-OK/.test(r.data.content || ''), '读取笔记');
    r = await api('/api/note', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: '回归测试/回归笔记.md', content: '# 回归笔记\n\n内容 REG-UPDATED\n' }),
    });
    t.ok(r.status === 200 && r.data.ok, '保存修改');
    r = await api('/api/note?rel=' + encodeURIComponent('回归测试/回归笔记.md'));
    t.ok(/REG-UPDATED/.test(r.data.content || ''), '修改生效');
    r = await api('/api/note/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: '回归测试/回归笔记.md' }),
    });
    t.ok(r.status === 200 && r.data.ok, '删除笔记');

    // draw.io
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tree-node.file[data-rel="图表/压缩图.drawio"]', { timeout: 20000 });
    await page.click('.tree-node.file[data-rel="图表/压缩图.drawio"]');
    await page.waitForSelector('.drawio-file-viewer iframe', { timeout: 20000 });
    let frame = await (async () => {
      for (;;) {
        const f = page.frames().find((x) => x.url().includes('drawio_demo.html'));
        if (f) return f;
        await page.waitForTimeout(200);
      }
    })();
    await frame.waitForFunction(() => !!window.editorUIInstance, null, { timeout: 30000 });
    await page.waitForTimeout(1000);
    const countVertices = () => frame.evaluate(() => {
      const model = window.editorUIInstance.editor.graph.getModel();
      let n = 0;
      const walk = (c) => {
        for (let i = 0; i < model.getChildCount(c); i++) {
          const ch = model.getChildAt(c, i);
          if (model.isVertex(ch)) n++;
          walk(ch);
        }
      };
      walk(model.getRoot());
      return n;
    });
    t.ok((await countVertices()) >= 2, 'draw.io 压缩文件画布有图形');

    // 四页：标签切换
    await page.click('.tree-node.file[data-rel="图表/四页图.drawio"]');
    await page.waitForSelector('.drawio-file-viewer iframe', { timeout: 20000 });
    frame = await (async () => {
      for (;;) {
        const f = page.frames().find((x) => x.url().includes('drawio_demo.html'));
        if (f) return f;
        await page.waitForTimeout(200);
      }
    })();
    await frame.waitForFunction(() => !!window.editorUIInstance, null, { timeout: 30000 });
    const uiFrame = await (await page.$('.drawio-file-viewer iframe')).contentFrame();
    await uiFrame.waitForSelector('.tab', { timeout: 20000 });
    const tabs = await uiFrame.$$eval('.tab', (els) => els.map((e) => e.textContent.trim()));
    t.ok(tabs.length === 4 && tabs[1] === '流程', '多页文件显示 4 个页面标签', JSON.stringify(tabs));
    await uiFrame.click('.tab[data-index="1"]');
    await page.waitForTimeout(1200);
    const switched = await frame.evaluate(() => {
      const model = window.editorUIInstance.editor.graph.getModel();
      let found = false;
      const walk = (c) => {
        for (let i = 0; i < model.getChildCount(c); i++) {
          const ch = model.getChildAt(c, i);
          if (String(ch.value || '').includes('四页-流程')) found = true;
          walk(ch);
        }
      };
      walk(model.getRoot());
      return found;
    });
    t.ok(switched, '切换到第 2 页画布内容正确');

    // PWA 资产
    const man = await page.evaluate(async () => {
      const res = await fetch('/manifest.webmanifest');
      return { status: res.status, json: await res.json() };
    });
    t.ok(man.status === 200 && man.json.display === 'standalone', 'manifest 可访问', man.status);
    t.ok(await page.evaluate(async () => (await fetch('/sw.js')).status === 200), 'sw.js 可访问');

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
  process.exit(t.summary('桌面端冒烟回归') ? 1 : 0);
})();
