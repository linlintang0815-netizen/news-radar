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
  /** 取一次题材排行快照：{ ok, rows, stats, at, ... } */
  themeList: (opts) => ipcRenderer.invoke('theme:list', opts || {}),
  /** 立刻重算一轮题材排行（含行情），返回新快照 */
  themeRefresh: () => ipcRenderer.invoke('theme:refresh'),
  /** 打开/聚焦题材排行窗口 */
  themeOpen: () => ipcRenderer.invoke('theme:open'),
  /** 主进程每轮主动推：题材排行快照 */
  onTheme: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('theme', handler);
    return () => ipcRenderer.removeListener('theme', handler);
  },
  /**
   * 热点池合并快照：{ ok, pool, ladder, meta, counts, breadth, billboard, sentiment, status, at, stale, errors }
   * opts.kind 可取 'pool' | 'billboard' | 'sentiment'（默认合并快照）。
   */
  hotpoolList: (opts) => ipcRenderer.invoke('hotpool:list', opts || {}),
  /** 立刻再抓一轮热点池（含龙虎榜 + 情绪），返回合并快照 */
  hotpoolRefresh: () => ipcRenderer.invoke('hotpool:refresh'),
  /** 只取龙虎榜：{ ok, billboardDate, rows, count, fromCache, stale, reason } */
  billboardList: (opts) => ipcRenderer.invoke('billboard:list', opts || {}),
  /** 只取情绪温度计：{ ok, report, fromCache, stale, errors, at } */
  sentimentGet: (opts) => ipcRenderer.invoke('sentiment:get', opts || {}),
  /** 打开/聚焦热点池窗口（四个入口共用一个窗口，tab 由主进程的 hotpool:switch 决定） */
  openHotpool: () => ipcRenderer.invoke('hotpool:open'),
  /** 主进程每轮抓完主动推：hotpool 合并快照 */
  onHotpool: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('hotpool', handler);
    return () => ipcRenderer.removeListener('hotpool', handler);
  },
  /** 主进程让窗口切 tab（菜单四个入口共用一个窗口） */
  onHotpoolSwitch: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('hotpool:switch', handler);
    return () => ipcRenderer.removeListener('hotpool:switch', handler);
  },
};

// 仅暴露白名单方法，避免渲染进程拿到 ipcRenderer 全量能力
contextBridge.exposeInMainWorld('nrDesktop', api);

// 供截图脚本在渲染进程里驱动搜索框
window.__nrCaptureSearch = null;
