'use strict';

/**
 * 板块抓取的公用网络件：host 解析 + 双桶限速。
 *
 * 限速是「全局限流 + 单 host 限流」两个桶串起来：全局桶防止瞬时并发把上游打爆，
 * host 桶保证单个站点不超过约定速率。任务硬约束：qt.gtimg.cn ≤ 1 req/s，
 * 同花顺两个域名单独控速，别把 IP 打进限流。
 */

/** 'https://x.com/a?b' → 'x.com'（不带端口，便于按站点配速）。 */
function hostOf(url) {
  try {
    return new URL(String(url)).host;
  } catch {
    return '';
  }
}

/** 一个简单的令牌桶：maxPerSec 匀速补充，最多存 burst 个。 */
function createBucket(maxPerSec, burst) {
  let tokens = burst;
  let last = Date.now();
  return function acquire() {
    const now = Date.now();
    tokens = Math.min(burst, tokens + ((now - last) / 1000) * maxPerSec);
    last = now;
    if (tokens >= 1) {
      tokens -= 1;
      return { waitMs: 0 };
    }
    return { waitMs: Math.max(1, ((1 - tokens) / maxPerSec) * 1000) };
  };
}

const DEFAULT_HOST_LIMITS = Object.freeze({
  'proxy.finance.qq.com': { maxPerSec: 2, burst: 4 },
  // 同花顺两个域名单独控速，别把 IP 打进限流（实测 1 req/s 稳定，突发 2 会触发 401）。
  'data.10jqka.com.cn': { maxPerSec: 1, burst: 1 },
  'q.10jqka.com.cn': { maxPerSec: 2, burst: 2 },
  // 任务硬约束：qt.gtimg.cn ≤ 1 req/s
  'qt.gtimg.cn': { maxPerSec: 1, burst: 2 },
});

/**
 * @param {{maxPerSec?:number, burst?:number, hostLimits?:Record<string,{maxPerSec:number,burst:number}>}} [opts]
 */
function createRateLimiter(opts = {}) {
  const maxPerSec = Number(opts.maxPerSec) || 4;
  const burst = Number(opts.burst) || 8;
  // 默认带上站点级限速：同花顺两站点与腾讯代理必须分别控速，别把 IP 打进限流。
  const hostLimits = opts.hostLimits || DEFAULT_HOST_LIMITS;
  const globalBucket = createBucket(maxPerSec, burst);
  const hostBuckets = new Map();
  const stats = { acquires: 0, waitedMs: 0, byHost: {} };

  function bucketFor(host) {
    const lim = hostLimits[host];
    if (!lim) return null;
    let b = hostBuckets.get(host);
    if (!b) {
      b = createBucket(Number(lim.maxPerSec) || maxPerSec, Number(lim.burst) || burst);
      hostBuckets.set(host, b);
    }
    return b;
  }

  return {
    hostLimits,
    async acquire(urlOrHost) {
      const host = urlOrHost?.includes('://') ? hostOf(urlOrHost) : String(urlOrHost || '');
      // 两个桶都要「取一次」才会推进时间并给出等待时长；漏掉 host 桶会退化成不限速。
      const g = globalBucket();
      const h = bucketFor(host);
      const hv = h ? h() : { waitMs: 0 };
      const waitMs = Math.max(g.waitMs, hv.waitMs);
      stats.acquires += 1;
      stats.waitedMs += waitMs;
      stats.byHost[host] = (stats.byHost[host] || 0) + 1;
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      return waitMs;
    },
    stats() {
      return { ...stats, byHost: { ...stats.byHost } };
    },
  };
}

module.exports = { hostOf, createRateLimiter, DEFAULT_HOST_LIMITS };
