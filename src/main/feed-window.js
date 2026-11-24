'use strict';

/**
 * 快讯窗口 —— 一个普通的、非浮动的 BrowserWindow。
 *
 * 刻意不做花哨 UI：能读、能滚、能看出哪个源挂了即可。数据本身在主进程的
 * feed 引擎里，这里只负责显示 + 主动要一次刷新。
 *
 * 复用主进程已经建好的 PRELOAD / RENDERER_DIR，避免第二套路径常量走偏。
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
    width: 520,
    height: 660,
    title: '快讯 - 选股王桌面版',
    autoHideMenuBar: true,
    minimizable: false,
    maximizable: false,
    backgroundColor: '#f5f8fd',
    webPreferences: {
      preload: deps.preloadPath || path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(deps.rendererDir || path.join(__dirname, '..', 'renderer'), 'feed.html'));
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

function push(payload) {
  const w = getWindow();
  if (!w) return;
  w.webContents.send('feed', payload);
}

function destroy() {
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
}

module.exports = { open, getWindow, push, destroy };
