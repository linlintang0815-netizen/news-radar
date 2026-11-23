'use strict';

/**
 * 「板块」窗口 —— 普通 BrowserWindow（非浮窗），照 src/main/feed-window.js 的形状。
 *
 * 与快讯窗口的区别：宽一点（820×640），因为要并排列出 6 列指标。
 */

const path = require('path');
const { BrowserWindow } = require('electron');

const DEFAULT_PRELOAD = path.join(__dirname, '..', 'preload.js');
const DEFAULT_RENDERER_DIR = path.join(__dirname, '..', 'renderer');

let win = null;

function open(deps = {}) {
  if (win && !win.isDestroyed()) {
    win.focus();
    if (deps.push) deps.push();
    return win;
  }
  win = new BrowserWindow({
    width: 820,
    height: 640,
    title: '板块 - 选股王桌面版',
    autoHideMenuBar: true,
    minimizable: false,
    maximizable: false,
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: deps.preloadPath || DEFAULT_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(deps.rendererDir || DEFAULT_RENDERER_DIR, 'sector.html'));
  win.on('closed', () => {
    win = null;
  });
  win.webContents.on('did-finish-load', () => {
    if (deps.push) deps.push();
  });
  return win;
}

function getWindow() {
  return win && !win.isDestroyed() ? win : null;
}

function push(payload) {
  const w = getWindow();
  if (!w) return;
  w.webContents.send('sector', payload);
}

function destroy() {
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
}

module.exports = { open, getWindow, push, destroy };
