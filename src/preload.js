'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function safeName(name) {
  return typeof name === 'string' ? name : '';
}

const api = {
  platform: process.platform,
  /** 拉取一次最新行情（返回 Promise） */
  refresh: () => ipcRenderer.invoke('quotes:refresh'),
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:patch', patch),
  searchCodes: (query, limit) => ipcRenderer.invoke('codetable:search', query, limit),
  lookupCodes: (keys) => ipcRenderer.invoke('codetable:lookup', keys),
  openManage: () => ipcRenderer.invoke('manage:open'),
  hideWidget: () => ipcRenderer.invoke('widget:hide'),
  setClickThrough: (value) => ipcRenderer.invoke('clickthrough:set', value),
  debugState: () => ipcRenderer.invoke('debug:state'),
  contentHeight: (height) => ipcRenderer.send('widget:content-height', height),
  onQuotes: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('quotes', handler);
    return () => ipcRenderer.removeListener('quotes', handler);
  },
  onConfig: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('config', handler);
    return () => ipcRenderer.removeListener('config', handler);
  },
  /** 任务栏行情条专用推送：{ config, edge, quotes, at, error, missing } */
  onTaskbar: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('taskbar', handler);
    return () => ipcRenderer.removeListener('taskbar', handler);
  },
};

// 仅暴露白名单方法，避免渲染进程拿到 ipcRenderer 全量能力
contextBridge.exposeInMainWorld('nrDesktop', api);

// 供截图脚本在渲染进程里驱动搜索框
window.__nrCaptureSearch = null;
