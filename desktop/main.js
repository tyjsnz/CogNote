// Cognote 桌面版（Electron 主进程）
// 职责：启动内置 Node 服务 → 原生窗口加载本地页面 → 原生菜单/单实例/窗口状态记忆
// 现有 Web 端功能（笔记/搜索/双链/AI/同步/分享）完全复用，无需改动前端
const { app, BrowserWindow, Menu, shell, dialog, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const { exportNotePdf } = require('./pdf-export');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

app.setName('Cognote'); // 需在 ready 前设置，保证 userData 路径稳定

const SMOKE = process.argv.includes('--smoke');
const DEV = !app.isPackaged;

// 打包后应用文件位于 resources/app（asar 关闭，便于读取/更新）
const APP_ROOT = app.isPackaged ? path.join(process.resourcesPath, 'app') : path.join(__dirname, '..');

let mainWindow = null;
let serverChild = null;
let quitting = false;
let serverUrl = '';

// ---------- 窗口尺寸记忆 ----------
function statePath() { return path.join(app.getPath('userData'), 'window-state.json'); }

function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    if (Number.isFinite(s.width) && Number.isFinite(s.height)) return s;
  } catch { /* 首次运行 */ }
  return { width: 1280, height: 860 };
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  try {
    const b = mainWindow.getBounds();
    fs.writeFileSync(statePath(), JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height }), 'utf8');
  } catch { /* 忽略 */ }
}

// ---------- 内置服务 ----------
// 启动日志：写到 <userData>/logs/server.log，启动超时/崩溃时可据此定位
function logFilePath() {
  const dir = path.join(app.getPath('userData'), 'logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return path.join(dir, 'server.log');
}

function startServer() {
  return new Promise((resolve, reject) => {
    const dataDir = app.getPath('userData');
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* ignore */ }
    const logPath = logFilePath();
    const logTail = [];
    try { fs.writeFileSync(logPath, `[${new Date().toISOString()}] Cognote ${app.getVersion()} 启动\n`); } catch {}
    const recordLog = (text) => {
      logTail.push(text);
      if (logTail.length > 300) logTail.shift();
      try { fs.appendFileSync(logPath, text); } catch {}
    };
    const logSnippet = () => logTail.slice(-25).join('').trim();
    const child = spawn(process.execPath, [path.join(APP_ROOT, 'server.js')], {
      cwd: APP_ROOT,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',   // 用 Electron 自带 Node 运行现有服务端
        COGNOTE_DESKTOP: '1',        // 数据写用户目录、不弹浏览器
        KB_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    serverChild = child;

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const tail = logSnippet();
      reject(new Error('服务启动超时（90 秒）\n\n日志文件：' + logPath + (tail ? '\n\n最近日志：\n' + tail : '')));
    }, 90000);

    const onLine = (buf) => {
      const text = String(buf);
      process.stdout.write(text);
      recordLog(text);
      const m = text.match(/已启动:\s*(http:\/\/[^\s]+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        serverUrl = m[1];
        resolve(serverUrl);
      }
    };
    child.stdout.on('data', onLine);
    child.stderr.on('data', (buf) => {
      const text = String(buf);
      process.stderr.write(text);
      recordLog('[stderr] ' + text);
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const tail = logSnippet();
        reject(new Error('服务进程退出（code=' + code + '）\n\n日志文件：' + logPath + (tail ? '\n\n最近日志：\n' + tail : '')));
      } else if (!quitting) {
        dialog.showErrorBox('Cognote 服务已停止', '内置服务异常退出（code=' + code + '），应用将关闭。');
        app.quit();
      }
    });
  });
}

function stopServer() {
  if (!serverChild || serverChild.killed) return;
  try { serverChild.kill(); } catch { /* ignore */ }
}

// ---------- 自动更新（electron-updater，generic 更新源） ----------
const DOWNLOAD_PAGE = 'https://cognote.flacn.net/#download';
let manualUpdateCheck = false;
let updaterReady = false;

function showUpdateError(err) {
  const msg = String((err && err.message) || err || '未知错误');
  const unsigned = /code signature|not signed|Could not get code signature/i.test(msg);
  dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '自动更新不可用',
    message: unsigned ? '当前版本未签名，无法自动更新' : '检查更新失败',
    detail: unsigned
      ? 'macOS 自动更新要求应用签名。请到官网下载新版安装包手动覆盖安装。'
      : msg + '\n\n你也可以到官网下载新版安装包。',
    buttons: ['打开下载页', '关闭'],
    defaultId: 0,
    cancelId: 1,
  }).then(({ response }) => { if (response === 0) shell.openExternal(DOWNLOAD_PAGE); });
}

function setupAutoUpdater() {
  if (!app.isPackaged || SMOKE || updaterReady) return;
  updaterReady = true;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', (info) => {
    if (SMOKE) return;
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: '发现新版本',
      message: `Cognote v${info.version} 已发布`,
      detail: '是否现在下载更新？下载完成后重启应用即可完成安装。',
      buttons: ['下载更新', '稍后'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) autoUpdater.downloadUpdate().catch(showUpdateError);
    });
  });

  autoUpdater.on('update-not-available', () => {
    if (!manualUpdateCheck) return;
    manualUpdateCheck = false;
    dialog.showMessageBox(mainWindow, {
      type: 'info', title: '检查更新', message: `当前已是最新版本 v${app.getVersion()}`,
    });
  });

  autoUpdater.on('error', (err) => {
    if (SMOKE) return;
    if (manualUpdateCheck) { manualUpdateCheck = false; showUpdateError(err); }
    else console.error('[update] ' + ((err && err.message) || err));
  });

  autoUpdater.on('update-downloaded', (info) => {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: '更新已就绪',
      message: `Cognote v${info.version} 已下载完成`,
      detail: '重启应用即可完成更新。',
      buttons: ['立即重启', '稍后'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) { quitting = true; autoUpdater.quitAndInstall(); }
    });
  });

  // 启动后稍候静默检查一次
  setTimeout(() => autoUpdater.checkForUpdates().catch(showUpdateError), 3000);
}

function checkForUpdatesManually() {
  if (!app.isPackaged) {
    dialog.showMessageBox(mainWindow, { type: 'info', title: '检查更新', message: '开发模式下不检查更新' });
    return;
  }
  manualUpdateCheck = true;
  autoUpdater.checkForUpdates().catch((err) => { manualUpdateCheck = false; showUpdateError(err); });
}

// ---------- 菜单（保证 Cmd/Ctrl+C/V 等原生编辑快捷键可用） ----------
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: '关于 Cognote' },
        { label: '检查更新…', click: checkForUpdatesManually },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 Cognote' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出 Cognote' },
      ],
    }] : []),
    {
      label: '文件',
      submenu: [
        {
          label: '锁定 Cognote',
          accelerator: 'CmdOrCtrl+L',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.webContents.executeJavaScript(`
              (async () => {
                const btn = document.getElementById('btn-lock');
                if (btn && !btn.classList.contains('hidden')) { btn.click(); return; }
                // 未启用锁定时提示
                if (window.toast) window.toast('请先在设置中启用访问口令后再使用锁定', true);
                const s = document.getElementById('btn-settings'); if (s) s.click();
              })().catch(()=>{})
            `).catch(() => {});
          },
        },
        { type: 'separator' },
        ...(isMac ? [] : [{ role: 'quit', label: '退出' }]),
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        ...(DEV ? [{ role: 'toggleDevTools', label: '开发者工具' }] : []),
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '检查更新…', click: checkForUpdatesManually },
        { label: '打开官网 / 下载页', click: () => shell.openExternal('https://cognote.flacn.net/') },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭' },
        ...(isMac ? [{ role: 'front', label: '前置全部窗口' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- 主窗口 ----------
function createWindow() {
  const st = loadWindowState();
  mainWindow = new BrowserWindow({
    width: st.width,
    height: st.height,
    x: st.x,
    y: st.y,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Cognote',
    backgroundColor: '#f6f8fa',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => { mainWindow.show(); });

  // 站外链接交给系统浏览器；站内导航保持在应用内
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (serverUrl && url.startsWith(serverUrl)) return;
    if (/^https?:/i.test(url)) { event.preventDefault(); shell.openExternal(url); }
  });

  mainWindow.on('close', saveWindowState);
  mainWindow.on('closed', () => { mainWindow = null; });

  // 已有服务地址时（mac 上重新打开窗口）直接加载
  if (serverUrl) mainWindow.loadURL(serverUrl);

  return mainWindow;
}

// ---------- 内置 PDF 导出（IPC） ----------
// 前端通过 preload 暴露的 cognoteDesktop.exportPdf 调用；主进程用隐藏窗口 printToPDF
// 生成文件，再弹系统保存对话框。只接受主窗口发来的请求。
ipcMain.handle('cognote:export-pdf', async (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    return { ok: false, error: '无效的导出请求' };
  }
  try {
    return await exportNotePdf({
      html: payload && payload.html,
      title: payload && payload.title,
      baseUrl: serverUrl,
      parentWindow: mainWindow,
    });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// ---------- 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    buildMenu();
    const win = createWindow();
    // 先显示一个轻量启动页，服务就绪后切换
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<html><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;' +
      'font:14px -apple-system,BlinkMacSystemFont,\'PingFang SC\',sans-serif;color:#57606a;background:#f6f8fa">' +
      '正在启动 Cognote…</body></html>'));
    try {
      const url = await startServer();
      await win.loadURL(url);
      setupAutoUpdater();
      if (SMOKE) {
        const title = await win.webContents.executeJavaScript('document.title').catch(() => '');
        const hasApp = await win.webContents.executeJavaScript('!!document.querySelector("#topbar")').catch(() => false);
        const hasPdfApi = await win.webContents.executeJavaScript(
          '!!(window.cognoteDesktop && typeof window.cognoteDesktop.exportPdf === "function")'
        ).catch(() => false);
        console.log('SMOKE_RESULT ' + JSON.stringify({ url, title, hasApp, hasPdfApi }));
        setTimeout(() => app.quit(), 300);
      }
    } catch (e) {
      const detail = String((e && e.message) || e);
      dialog.showMessageBox({
        type: 'error',
        title: 'Cognote 启动失败',
        message: '内置服务未能启动',
        detail: detail.length > 1200 ? detail.slice(0, 1200) + '…' : detail,
        buttons: ['打开日志目录', '退出'],
        defaultId: 0,
        cancelId: 1,
      }).then(({ response }) => {
        if (response === 0) shell.openPath(path.join(app.getPath('userData'), 'logs'));
        app.quit();
      }).catch(() => app.quit());
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => { quitting = true; saveWindowState(); stopServer(); });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  process.on('exit', stopServer);
}
