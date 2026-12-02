// Cognote 桌面版 PDF 导出
//
// 旧方案依赖 window.open() 打开新窗口再 window.print()，打包后的 Electron 主进程
// 会拦截新窗口（setWindowOpenHandler 返回 deny），所以总是提示“浏览器拦截了弹出窗口”。
// 这里改用 Electron 自带的 webContents.printToPDF()：在隐藏窗口里渲染打印页，
// 直接生成 PDF 文件并用系统保存对话框落盘，全程不经过弹窗 / 浏览器打印对话框。
'use strict';

const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

const MAX_HTML_BYTES = 80 * 1024 * 1024;

function sanitizeFileName(name) {
  const base = String(name || 'Cognote 笔记')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120);
  return base || 'Cognote 笔记';
}

// 等待字体与图片加载完成（最多约 15 秒，避免坏图/外链卡死导出）
async function waitForAssets(win) {
  const script = `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      if (document.fonts && document.fonts.ready) {
        await Promise.race([document.fonts.ready, wait(6000)]);
      }
    } catch (e) { /* 忽略 */ }
    const imgs = Array.from(document.images || []);
    const pending = imgs.map((img) => {
      if (img.complete) return Promise.resolve();
      return new Promise((resolve) => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      });
    });
    await Promise.race([Promise.all(pending), wait(9000)]);
    return { images: imgs.length };
  })()`;
  try {
    await win.webContents.executeJavaScript(script, true);
  } catch {
    /* 页面脚本异常不影响导出，继续用当前状态打印 */
  }
}

// 同源加载空白壳页面后写入打印 HTML，保证 KaTeX 字体、/api/file 图片都能加载。
async function loadPrintDocument(win, html, baseUrl) {
  if (baseUrl) {
    try {
      const shellUrl = new URL('print-shell.html', baseUrl).href;
      await win.loadURL(shellUrl);
      await win.webContents.executeJavaScript(
        'document.open();document.write(' + JSON.stringify(html) + ');document.close();',
        true
      );
      return;
    } catch {
      /* 内部服务不可用时退回 file:// 方案 */
    }
  }
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cognote-pdf-'));
  const htmlPath = path.join(tmpDir, 'print.html');
  await fsp.writeFile(htmlPath, html, 'utf8');
  try {
    await win.loadFile(htmlPath);
  } finally {
    // loadFile 完成后即可删除临时文件（页面已载入内存）
    fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 把完整 HTML 渲染成 PDF Buffer。
 * 打印 HTML 必须自带 <base href="服务地址/">，这样 /api/file 等图片地址才能加载。
 */
async function renderHtmlToPdf(html, baseUrl) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('导出内容为空');
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) throw new Error('导出内容过大');

  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  try {
    await loadPrintDocument(win, html, baseUrl);
    await waitForAssets(win);
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
    });
    if (!pdf || pdf.length < 5 || pdf.subarray(0, 5).toString() !== '%PDF-') {
      throw new Error('生成的 PDF 无效');
    }
    return pdf;
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/**
 * 渲染并保存 PDF。返回 { ok, path } / { ok:false, canceled } / { ok:false, error }。
 * parentWindow 用于保存对话框的父窗口（可为空）。
 */
async function exportNotePdf({ html, title, baseUrl, parentWindow } = {}) {
  const pdf = await renderHtmlToPdf(html, baseUrl);
  const safeName = sanitizeFileName(title);
  let defaultDir = '';
  try { defaultDir = app.getPath('documents'); } catch { defaultDir = os.homedir(); }

  const result = await dialog.showSaveDialog(parentWindow || undefined, {
    title: '导出笔记为 PDF',
    defaultPath: path.join(defaultDir, safeName + '.pdf'),
    buttonLabel: '保存 PDF',
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };

  await fsp.writeFile(result.filePath, pdf);
  return { ok: true, path: result.filePath, bytes: pdf.length };
}

module.exports = {
  sanitizeFileName,
  renderHtmlToPdf,
  exportNotePdf,
  MAX_HTML_BYTES,
};
