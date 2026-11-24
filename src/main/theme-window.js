'use strict';

/**
 * 「题材排行」窗口 —— 普通 BrowserWindow，形状照 src/main/sector-window.js。
 *
 * 宽度给到 900（比板块的 820 宽）：表格有 # / 题材 / 板块涨幅 / 锚定板块 /
 * 池均涨幅 / 成分只数 / top3 共 7 列，窄了会挤。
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
    width: 900,
    height: 660,
    title: '题材排行 - 选股王桌面版',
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
  win.loadFile(path.join(deps.rendererDir || DEFAULT_RENDERER_DIR, 'theme.html'));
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
  w.webContents.send('theme', payload);
}

function destroy() {
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
}

module.exports = { open, getWindow, push, destroy };
