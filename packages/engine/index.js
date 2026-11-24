'use strict';

/**
 * news-radar-engine —— 选股王桌面版的端侧数据引擎。
 *
 * 同一份代码同时供三个宿主使用：
 *   · Electron 桌面版（src/main.js）
 *   · npm CLI（bin/cli.js）
 *   · React Native 安卓版（注入 storage.setBackend）
 *
 * 这里只做汇总导出，不含业务逻辑。业务逻辑全部来自 src/main/，
 * 由 scripts/sync-engine.cjs 同步到 lib/（lib 是生成物，勿手改）。
 */

const storage = require('./lib/storage');
const http = require('./lib/http-utils');
const feedSources = require('./lib/feed-sources');
const feedDedup = require('./lib/feed-dedup');
const feedCore = require('./lib/feed');
const quotesCore = require('./lib/quotes');
const tencent = require('./lib/quotes-tencent');
const sina = require('./lib/quotes-sina');
const codetable = require('./lib/codetable');
const sectorCore = require('./lib/sector-engine');
const sectorRank = require('./lib/sector-rank');
const sectorSources = require('./lib/sector-sources');
const hotpool = require('./lib/hotpool-engine');
const sentiment = require('./lib/sentiment');
const billboard = require('./lib/billboard');
const theme = require('./lib/theme-rank');
const aiCore = require('./lib/ai');
const aiContext = require('./lib/ai-context');
const factories = require('./lib/factories');

module.exports = {
  version: require('./package.json').version,

  /** 平台适配：RN 里先 setBackend 再调用任何引擎。 */
  storage,

  /** HTTP + GBK + 熔断。 */
  http,

  /** 快讯：fetch + 去重 + 环形缓存。 */
  feed: {
    ...feedCore,
    sources: feedSources,
    dedup: feedDedup,
  },

  /** 行情：腾讯优先、新浪补漏。 */
  quotes: {
    ...quotesCore,
    tencent,
    sina,
  },

  /** 代码表：代码 / 名称 / 拼音首字母搜索。 */
  codetable,

  /** 板块：字典、成分股、资金流、强弱热度。 */
  sector: {
    ...sectorCore,
    rank: sectorRank,
    sources: sectorSources,
    /** 开箱即用的板块引擎（自动装配缓存/字典/资金流）。 */
    create: factories.createSector,
  },

  /** 热点池：涨停池 / 龙虎榜 / 热榜。 */
  hotpool: {
    ...hotpool,
    /** 开箱即用的热点池引擎。 */
    create: factories.createHotpool,
  },

  /** 情绪温度计。 */
  sentiment,

  /** 龙虎榜与席位。 */
  billboard,

  /** 题材排行。 */
  theme,

  /** AI 汇总上下文与 JSON 解析（不导入 Key，调用方自己注入）。 */
  ai: {
    ...aiCore,
    buildContext: aiContext.buildContext,
  },
};
