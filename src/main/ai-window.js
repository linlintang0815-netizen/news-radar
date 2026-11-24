'use strict';

/**
 * AI 汇总窗口 —— 独立的普通 BrowserWindow（不是浮窗，也不复用板块/热点池窗口）。
 *
 * 和快讯 / 热点池窗口同构：主进程持有数据，这里只负责装载 + 推送进度 / 结果。
 * 复用 PRELOAD / RENDERER_DIR，避免第二套路径常量走偏。
 */

const path = require('path');
const { BrowserWindow } = require('electron');

let win = null;

function open(deps = {}) {
  if (win && !win.isDestroyed()) {
    win.focus();
    return win;
  }
  win = new BrowserWindow({
    width: 820,
    height: 720,
    minWidth: 640,
    minHeight: 520,
    title: 'AI 汇总 - 选股王桌面版',
    autoHideMenuBar: true,
    minimizable: true,
    maximizable: true,
    backgroundColor: '#f5f8fd',
    webPreferences: {
      preload: deps.preloadPath || path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(deps.rendererDir || path.join(__dirname, '..', 'renderer'), 'ai.html'));
  win.on('closed', () => {
    win = null;
  });
  win.webContents.on('did-finish-load', () => {
    if (typeof deps.push === 'function') deps.push();
  });
  return win;
}

function getWindow() {
  return win && !win.isDestroyed() ? win : null;
}

/** 推送进度 / 结果：payload = { type: 'progress'|'result', ... } */
function push(payload) {
  const w = getWindow();
  if (!w) return;
  w.webContents.send('ai', payload);
}

function destroy() {
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
}

module.exports = { open, getWindow, push, destroy };
