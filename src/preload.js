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
  /** 取一次端侧快讯快照（主进程抓好的，不连服务器） */
  feedList: (opts) => ipcRenderer.invoke('feed:list', opts || {}),
  /** 立刻再抓一轮，返回新快照 */
  feedRefresh: () => ipcRenderer.invoke('feed:refresh'),
  /** 打开/聚焦快讯窗口 */
  feedOpen: () => ipcRenderer.invoke('feed:open'),
  /** 主进程每轮抓完主动推：{ items, sources, status, at } */
  onFeed: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('feed', handler);
    return () => ipcRenderer.removeListener('feed', handler);
  },
  /** 取一次板块快照：{ tabs, fund, members, status, at, tokenOk } */
  sectorList: (opts) => ipcRenderer.invoke('sector:list', opts || {}),
  /** 立刻再抓一轮，返回新快照 */
  sectorRefresh: () => ipcRenderer.invoke('sector:refresh'),
  /** 打开/聚焦板块窗口 */
  sectorOpen: () => ipcRenderer.invoke('sector:open'),
  /** 主进程每轮抓完主动推：{ tabs, fund, members, status, at } */
  onSector: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('sector', handler);
    return () => ipcRenderer.removeListener('sector', handler);
  },
};

// 仅暴露白名单方法，避免渲染进程拿到 ipcRenderer 全量能力
contextBridge.exposeInMainWorld('nrDesktop', api);

// 供截图脚本在渲染进程里驱动搜索框
window.__nrCaptureSearch = null;
