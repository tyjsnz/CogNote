// Cognote 桌面版预加载脚本（contextIsolation = true）
// 只暴露必要的原生能力给前端页面，不开启 Node 集成。
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cognoteDesktop', {
  isDesktop: true,
  // 将前端生成的打印 HTML 交给主进程，用 Electron 内置 printToPDF 生成 PDF 并弹出保存对话框
  exportPdf: (payload) => ipcRenderer.invoke('cognote:export-pdf', payload),
});
