'use strict';

/**
 * 引擎装配工厂 —— 把「需要手动接线」的模块组装成开箱即用的引擎。
 *
 * src/main.js 里 createSectorEngine() 手工 new 了 5 个依赖（cache/client/fundflow/
 * directory/limiter），CLI 和 RN 没有那段代码，所以把同样的装配挪到这里，
 * 保证桌面版和公开版拿到的是同一种行为，而不是两套分叉的实现。
 */

const sectorNet = require('./sector-net');
const sectorCache = require('./sector-cache');
const sectorThs = require('./sector-ths');
const sectorSources = require('./sector-sources');
const sectorEngine = require('./sector-engine');
const hotpoolEngine = require('./hotpool-engine');

function env(name) {
  try {
    return (process.env && process.env[name]) || '';
  } catch {
    return '';
  }
}

/** 板块引擎：缓存 + 腾讯字典 + 同花顺成分股/资金流，和桌面版 main.js 的装配一致。 */
function createSector(options = {}) {
  const cacheDir = options.cacheDir || null;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const limiter = options.limiter || sectorNet.createRateLimiter({ maxPerSec: 4, burst: 8 });
  const cache = options.cache || sectorCache.createSectorCache({ dir: cacheDir, logger });
  const client = options.client || sectorThs.createThsClient({ logger });
  const fundflow =
    options.fundflow ||
    sectorThs.createThsFundFlow({ cacheDir, logger, limiter, client });
  const directory =
    options.directory ||
    sectorSources.createSectorDirectory({
      cache,
      limiter,
      logger,
      token: options.token || env('TENCENT_WESK_TOKEN'),
      devId: options.devId || env('TENCENT_WESK_DEV_ID'),
    });

  return sectorEngine.createSectorEngine({
    ...options,
    cacheDir,
    logger,
    limiter,
    cache,
    client,
    fundflow,
    directory,
  });
}

/** 热点池引擎：内部自己串 getBillboard → getPool → getSentiment。 */
function createHotpool(options = {}) {
  return hotpoolEngine.createHotpoolEngine(options);
}

module.exports = { createSector, createHotpool };
