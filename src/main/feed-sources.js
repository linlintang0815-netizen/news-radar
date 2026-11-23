'use strict';

/**
 * 快讯源适配层 —— 5 个中文财经 7x24 快讯源，全部只用 Node 内置 fetch。
 * 移植自 _nr-core-ref/core/sources.js（2026-11-23 逐字段对照，逻辑未改）。
 *
 * 每个适配器导出 { id, name, url, headers?, pick(json) }，
 * pick() 负责把各家五花八门的 JSON 归一化成统一的 NewsItem：
 *
 *   { id, time (ISO 或 'YYYY-MM-DD HH:mm:ss'), source, sourceId, title, content, important, url }
 *
 * 源可用性（2026-11-23 本机实测，见 docs/reports/端侧快讯数据层.md）：
 *   jin10   金十快讯      200  最快、自带 important 标记
 *   ths     同花顺快讯    200  延迟 <1 分钟
 *   eastmoney 东财7x24    200  必须带 req_trace 参数
 *   wallstcn 华尔街见闻   200
 *   sina    新浪财经直播  200
 *   财联社 telegraphList  404 需签名，未纳入
 *
 * 治理改造（对齐线上 core/sources.js）：
 *  · fetchAllSources 改 Promise.allSettled：任一源出意外异常不会带走其它源。
 *  · 单源失败只让该源缺失（ok:false + 中文 error），整轮不挂。
 *  · 新增「一轮拉取总预算」deadline：超时的源直接标记 skipped，不发请求。
 *  · 新增上游健康度 guard：同一源连续失败 3 次进入冷却（60s 起、指数退避、封顶 15min）。
 *  · error 只放给用户看的中文（userMessage 拦掉英文内建错误），技术细节放 detail。
 *
 * 为什么这里保留原生 fetch 而不用 http-utils 的 fetchText：
 *   快讯源需要把「HTTP 5xx」和「网络断了」分成两种 detail 写进日志，
 *   fetchText 把两者都收敛成 null，会丢掉这个区分。
 */

const { feedError, errorDetail, userMessage, createUpstreamGuard } = require('./http-utils');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function stripHtml(s) {
  return String(s == null ? '' : s)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把各种时间表示归一化成 'YYYY-MM-DD HH:mm:ss'（本地时区）。 */
function normalizeTime(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number' || /^\d{9,13}$/.test(String(v))) {
    let n = Number(v);
    if (n < 1e12) n *= 1000; // 秒 → 毫秒
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  return String(v).replace('T', ' ').replace(/\.\d+.*$/, '').replace(/([+-]\d{2}:?\d{2}|Z)$/, '').trim().slice(0, 19);
}

/** 从正文里抽 【标题】，返回 { title, content }。 */
function splitTitle(text) {
  const s = stripHtml(text);
  const m = s.match(/^\s*[【\[]([^】\]]{2,80})[】\]]\s*([\s\S]*)$/);
  if (m) return { title: m[1].trim(), content: m[2].trim() };
  const cut = s.slice(0, 60);
  return { title: s.length > 60 ? `${cut}…` : s, content: s };
}

function firstOf(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (v != null && v !== '') return v;
  }
  return '';
}

/** 让一个「列表型」适配器只写 pick。 */
function listAdapter({ id, name, url, headers, listPath, map }) {
  return {
    id,
    name,
    url: typeof url === 'function' ? url : () => url,
    headers,
    listPath,
    map,
  };
}

const SOURCES = [
  listAdapter({
    id: 'jin10',
    name: '金十快讯',
    url: 'https://flash-api.jin10.com/get_flash_list?channel=-8200&vip=1',
    headers: {
      Referer: 'https://www.jin10.com/',
      'x-app-id': 'bVBF4FyRTn5NJF5n',
      'x-version': '1.0.0',
    },
    listPath: (j) => (Array.isArray(j?.data) ? j.data : []),
    map: (it) => {
      const raw = it?.data?.content || it?.content || it?.data?.title || '';
      const { title, content } = splitTitle(raw);
      return {
        sourceId: String(firstOf(it, ['id']) || ''),
        time: normalizeTime(firstOf(it, ['time', 'display_time', 'created_at'])),
        title: stripHtml(it?.data?.title || '') || title,
        content,
        important: Number(it?.important) === 1 || it?.important === true,
        url: '',
      };
    },
  }),

  listAdapter({
    id: 'ths',
    name: '同花顺快讯',
    url: 'https://news.10jqka.com.cn/tapp/news/push/stock/?page=1&tag=&track=website&pagesize=40',
    headers: { Referer: 'https://news.10jqka.com.cn/realtimenews.html' },
    listPath: (j) => (Array.isArray(j?.data?.list) ? j.data.list : []),
    map: (it) => ({
      sourceId: String(firstOf(it, ['id', 'seq']) || ''),
      time: normalizeTime(firstOf(it, ['ctime', 'rtime', 'time'])),
      title: stripHtml(firstOf(it, ['title', 'digest'])),
      content: stripHtml(firstOf(it, ['digest', 'content'])),
      important: Number(it?.important) === 1 || it?.isImportant === true,
      url: firstOf(it, ['url', 'appUrl']) || '',
    }),
  }),

  listAdapter({
    id: 'eastmoney',
    name: '东方财富 7x24',
    // req_trace 是必填参数，缺了会返回 "Required String parameter 'req_trace' is not present"
    url: () => `https://np-listapi.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=40&req_trace=${Date.now()}`,
    headers: { Referer: 'https://kuaixun.eastmoney.com/' },
    listPath: (j) => (Array.isArray(j?.data?.fastNewsList) ? j.data.fastNewsList : []),
    map: (it) => {
      const raw = firstOf(it, ['summary', 'digest', 'content']);
      const { title, content } = splitTitle(raw);
      return {
        sourceId: String(firstOf(it, ['code', 'id', 'newsId']) || ''),
        time: normalizeTime(firstOf(it, ['showTime', 'time', 'pushTime'])),
        title: stripHtml(firstOf(it, ['title'])) || title,
        content,
        important: Number(it?.important) === 1,
        url: firstOf(it, ['url_unique', 'url', 'uniqueUrl']) || '',
      };
    },
  }),

  listAdapter({
    id: 'wallstcn',
    name: '华尔街见闻',
    url: 'https://api-one.wallstcn.com/apiv1/content/lives?channel=global-channel&limit=40',
    headers: { Referer: 'https://wallstreetcn.com/live/global' },
    listPath: (j) => (Array.isArray(j?.data?.items) ? j.data.items : []),
    map: (it) => {
      const raw = firstOf(it, ['content_text', 'content', 'title']);
      const { title, content } = splitTitle(raw);
      return {
        sourceId: String(firstOf(it, ['id']) || ''),
        time: normalizeTime(firstOf(it, ['display_time', 'created_at', 'time'])),
        title: stripHtml(firstOf(it, ['title'])) || title,
        content,
        important: Number(it?.importance) >= 2,
        url: firstOf(it, ['uri', 'url']) || '',
      };
    },
  }),

  listAdapter({
    id: 'sina',
    name: '新浪财经直播',
    url: 'https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=40&zhibo_id=152&tag_id=0&dire=f&dpc=1',
    headers: { Referer: 'https://finance.sina.com.cn/7x24/' },
    listPath: (j) => (Array.isArray(j?.result?.data?.feed?.list) ? j.result.data.feed.list : []),
    map: (it) => {
      const raw = firstOf(it, ['rich_text', 'text', 'content']);
      const { title, content } = splitTitle(raw);
      return {
        sourceId: String(firstOf(it, ['id', 'zhibo_id']) || ''),
        time: normalizeTime(firstOf(it, ['create_time', 'update_time', 'time'])),
        title,
        content,
        important: Number(it?.is_focus) === 1 || Number(it?.tag) === 1,
        url: firstOf(it, ['docurl', 'url']) || '',
      };
    },
  }),
];

/** 单源失败时给用户看的一句话（userMessage 还会再兜一层，双保险）。 */
const SOURCE_FAIL_MESSAGE = '这个快讯源暂时取不到，请稍后重试';

/**
 * 拉取单个源。**不抛异常** —— 失败以 ok:false 返回，让上层决定怎么降级。
 *
 * @returns {Promise<{id,name,ok,ms,items,error,detail?,skipped?}>}
 *   skipped=true 表示「这一轮根本没发请求」（预算耗尽 / 上游冷却），
 *   与 ok:false 的「发了请求但失败」是两回事，status 里分开统计。
 */
async function fetchSource(src, { timeoutMs = 9000, guard = null, deadline = 0 } = {}) {
  const t0 = Date.now();
  // 预算已耗尽：直接跳过。deadline 由 feed 在一轮开始时按 POLL_FETCH_BUDGET_MS 算好。
  if (deadline && t0 >= deadline) {
    return { id: src.id, name: src.name, ok: false, skipped: true, ms: 0, items: [], error: '本轮抓取预算已用完', detail: 'poll budget exhausted' };
  }
  // 上游冷却中：不发请求。冷却期结束后下一轮自动恢复（成功一次即复位）。
  if (guard?.cooling(src.id, t0)) {
    return { id: src.id, name: src.name, ok: false, skipped: true, ms: 0, items: [], error: '该源正在限流冷却，本轮跳过', detail: 'upstream guard cooldown' };
  }
  try {
    // 剩余预算不足时把本次超时压到剩余时间，避免「预算 20s、单个源还要等 9s」。
    const budget = deadline ? Math.max(1000, deadline - t0) : timeoutMs;
    const res = await fetch(src.url(), {
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', ...(src.headers || {}) },
      signal: AbortSignal.timeout(Math.min(budget, timeoutMs)),
    });
    if (!res.ok) throw feedError(SOURCE_FAIL_MESSAGE, `HTTP ${res.status} ${src.url()}`);
    const j = await res.json();
    const list = src.listPath(j);
    if (!Array.isArray(list)) throw feedError(SOURCE_FAIL_MESSAGE, `响应结构不符合预期 ${src.url()}`);
    const items = [];
    for (const raw of list) {
      let m;
      try {
        m = src.map(raw);
      } catch {
        continue;
      }
      if (!m || !(m.title || m.content)) continue;
      items.push({
        id: `${src.id}:${m.sourceId || `${m.time}|${(m.title || m.content).slice(0, 40)}`}`,
        source: src.id,
        sourceName: src.name,
        time: m.time || '',
        title: m.title || '',
        content: m.content || '',
        important: !!m.important,
        url: m.url || '',
      });
    }
    // 拿到真数据（哪怕是空列表）就算这个源活着 —— 空列表是合法的（源真的没更新）。
    guard?.ok(src.id);
    return { id: src.id, name: src.name, ok: true, ms: Date.now() - t0, items };
  } catch (e) {
    guard?.fail(src.id);
    const err = e instanceof Error ? e : new Error(String(e));
    const raw = String(err?.message || err);
    return {
      id: src.id,
      name: src.name,
      ok: false,
      ms: Date.now() - t0,
      items: [],
      // 给用户看的：中文。英文内建错误（fetch failed / ENOTFOUND）会被 userMessage 换掉。
      error: userMessage(err, SOURCE_FAIL_MESSAGE),
      // 只进日志：原始错误 + URL。
      detail: [errorDetail(err) || raw, src.url()].filter(Boolean).join(' | '),
    };
  }
}

/**
 * 并发拉取全部源（互不影响，单源失败只记录错误）。
 * allSettled 而不是 all：fetchSource 自身已 catch，这里是第二道保险 ——
 * 哪怕某个适配器在 try 之外抛出（例如 url() 工厂本身出错），其它源的数据也要保住。
 */
async function fetchAllSources(opts = {}) {
  const settled = await Promise.allSettled(SOURCES.map((s) => fetchSource(s, opts)));
  return settled.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    return {
      id: SOURCES[i].id,
      name: SOURCES[i].name,
      ok: false,
      ms: 0,
      items: [],
      error: SOURCE_FAIL_MESSAGE,
      detail: String(r.reason?.message || r.reason),
    };
  });
}

module.exports = {
  UA,
  stripHtml,
  normalizeTime,
  splitTitle,
  SOURCES,
  SOURCE_FAIL_MESSAGE,
  fetchSource,
  fetchAllSources,
};
