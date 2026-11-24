'use strict';

/**
 * AI 汇总模块：OpenAI 兼容 Chat Completions 调用。
 *
 * 设计要点：
 *   · 不引 npm 依赖，用 Node 22 内置 fetch + AbortController；
 *   · API Key 只存 userData/secrets.json，可用 Electron safeStorage 加密；
 *   · 绝不把 Key 塞进 config（会被广播给所有窗口）、IPC 返回值或日志；
 *   · 单飞 + 取消 + 超时 + 按「快照指纹 + 模型」缓存；
 *   · 模型返回必须是 JSON，股票代码必须在本地代码表校验通过才展示。
 */

const fs = require('./storage').fs;
const path = require('./storage').path;

const SECRET_FILE = 'secrets.json';
const CACHE_FILE = '.newsradar-ai-report.json';
const CHAT_FILE = '.newsradar-ai-chat.json';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_TIMEOUT = 300000;

const SYSTEM_PROMPT = [
  '你是 A 股盘面汇总助手。只能使用给定 JSON 上下文里的事实，不要使用外部知识，不要编造股票代码、数字或事件。',
  '上下文里缺失的字段是 null，必须原样当作「数据不可用」，不要推测，绝对不要用 0 代替。',
  '输出严格的 JSON 对象，不要 markdown 代码块，不要任何解释文字。结构如下：',
  '{',
  '  "headline": "一句话总结，不超过 60 字",',
  '  "market": { "tone": "偏强|偏弱|分化|不明", "evidence": ["数据源:字段"] },',
  '  "mainlines": [{ "theme": "题材名", "why": "为什么是主线", "stocks": [{ "name": "股票名", "code": "上下文出现过的代码或null", "reason": "理由" }], "evidence": ["数据源:字段"] }],',
  '  "funds": "资金面描述",',
  '  "watchlist": "自选股相关描述",',
  '  "risks": "风险点",',
  '  "unverified": ["拿不准、上下文证据不足的点"]',
  '}',
  '硬规则：',
  '1. stocks 的 code 必须是上下文中出现过的代码；拿不准就填 null，只保留 name。',
  '2. evidence 用「数据源:字段」形式，且必须能在上下文里找到对应数据。',
  '3. 每条结论都要有 evidence 支撑；支撑不了的写进 unverified，不要硬说。',
  '4. 不使用「建议买入/卖出」等投资建议措辞，只描述事实和影响方向。',
  '5. mainlines 最多 5 条，每条 stocks 最多 4 只；其他字符串字段不超过 200 字。',
].join('\n');

/** 多轮会话提示词：把同一份本地快照 + 已生成报告作为事实边界。 */
const CHAT_SYSTEM_PROMPT = [
  '你是 A 股盘面问答助手，回答必须基于随附的本地数据快照和已生成的汇总报告。',
  '只能使用给定 JSON 里的事实，不要使用外部知识，不要编造股票代码、数字或事件。',
  '快照里是 null 的字段代表数据不可用，不要推测、不要用 0 代替。',
  '用户追问时，如果问题超出给定数据范围，直接说明数据不足，不要硬答。',
  '不要给出「建议买入/卖出」等投资建议，只描述事实和影响方向。',
  '用中文简洁回答，必要时分点，整体不超过 500 字。',
].join('\n');

function text(value, max) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return max && s.length > max ? `${s.slice(0, max)}…` : s;
}

function list(value, max) {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => text(v, 160))
    .filter(Boolean)
    .slice(0, max || 20);
}

function loadSafeStorage() {
  // 延迟 require：让本模块能在纯 Node 测试里跑（没有 electron 时退回明文存储）。
  try {
    return require('electron').safeStorage || null;
  } catch (_) {
    return null;
  }
}

function secretPath(cacheDir) {
  return path.join(cacheDir, SECRET_FILE);
}

function readSecrets(cacheDir) {
  try {
    return JSON.parse(fs.readFileSync(secretPath(cacheDir), 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

function writeSecrets(cacheDir, secrets) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = secretPath(cacheDir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(secrets, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

function encodeSecret(value, safeStorage) {
  if (!value) return { value: null, encrypted: false };
  if (safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable()) {
    const buf = safeStorage.encryptString(String(value));
    return { value: `enc:${require('./storage').buffer.from(buf).toString('base64')}`, encrypted: true };
  }
  return { value: String(value), encrypted: false };
}

function decodeSecret(raw, safeStorage) {
  if (!raw || typeof raw !== 'string') return null;
  if (!raw.startsWith('enc:')) return raw;
  try {
    if (!safeStorage || !safeStorage.isEncryptionAvailable || !safeStorage.isEncryptionAvailable()) return null;
    const buf = require('./storage').buffer.from(raw.slice(4), 'base64');
    return safeStorage.decryptString(buf);
  } catch (_) {
    return null;
  }
}

function cachePath(cacheDir) {
  return path.join(cacheDir, CACHE_FILE);
}

function readCache(cacheDir) {
  try {
    const data = JSON.parse(fs.readFileSync(cachePath(cacheDir), 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch (_) {
    return null;
  }
}

function writeCache(cacheDir, data) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = cachePath(cacheDir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

function chatPath(cacheDir) {
  return path.join(cacheDir, CHAT_FILE);
}

function readChat(cacheDir) {
  try {
    const data = JSON.parse(fs.readFileSync(chatPath(cacheDir), 'utf8'));
    return Array.isArray(data) ? data.slice(-80) : [];
  } catch (_) {
    return [];
  }
}

function writeChat(cacheDir, messages) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = chatPath(cacheDir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(messages.slice(-80)), 'utf8');
  fs.renameSync(tmp, file);
}

const SUMMARY_KEYS = ['headline', 'market', 'mainlines', 'funds', 'watchlist', 'risks', 'unverified'];

/** 去掉推理模型的思考块、markdown 围栏与角色标记，只留可能的 JSON 文本。 */
function stripModelChatter(raw) {
  let s = String(raw).replace(/^\uFEFF/, '');
  s = s.replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, ' ');
  s = s.replace(/<\/?think\s*>/gi, ' ');
  s = s.replace(/【思考】[\s\S]*?【\/思考】/g, ' ');
  s = s.replace(/```(?:json|JSON)?/g, ' ');
  s = s.replace(/<\|im_start\|>[^\n<]*/g, ' ').replace(/<\|im_end\|>/g, ' ');
  return s;
}

/** 尝试直接解析；失败时按「尾随逗号 → 单引号键 → 单引号值 → 中文标点」逐级修复。 */
function tryJson(text, repair) {
  const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
  try {
    return asObject(JSON.parse(text));
  } catch (_) {
    if (!repair) return null;
  }
  const noTrailingComma = text.replace(/,\s*([}\]])/g, '$1');
  const quotedKeys = noTrailingComma.replace(/([{,]\s*)'([^']*)'\s*:/g, '$1"$2":');
  const quotedAll = noTrailingComma.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1"');
  const candidates = [noTrailingComma, quotedKeys, quotedAll];
  const chinese = (s) => s.replace(/[“”]/g, '"').replace(/：/g, ':').replace(/，/g, ',');
  for (const candidate of candidates) {
    for (const variant of [candidate, chinese(candidate)]) {
      try {
        const v = asObject(JSON.parse(variant));
        if (v) return v;
      } catch (_) {
        /* try next */
      }
    }
  }
  return null;
}

/** 从 start 处的 { 开始做括号配对；截断时补齐引号与右括号。 */
function parseObjectAt(s, start, allowRepair) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch);
      continue;
    }
    if (ch !== '}' && ch !== ']') continue;
    const top = stack.pop();
    if (!top || (top === '{' && ch !== '}') || (top === '[' && ch !== ']')) return null;
    if (stack.length) continue;
    return tryJson(s.slice(start, i + 1), true);
  }
  if (!allowRepair || !stack.length) return null;
  let fixed = s.slice(start);
  if (inString) fixed += '"';
  fixed = fixed.replace(/[\s,]+$/, '').replace(/:\s*$/, '');
  for (let i = stack.length - 1; i >= 0; i -= 1) fixed += stack[i] === '{' ? '}' : ']';
  const v = tryJson(fixed, true);
  return v && SUMMARY_KEYS.some((k) => Object.prototype.hasOwnProperty.call(v, k)) ? v : null;
}

/**
 * 从模型输出里抠出 JSON。
 * 容忍 markdown 围栏、前后寒暄、推理模型 <think> 包装、
 * 尾随逗号/单引号键/中文标点，以及 max_tokens 导致的尾部截断。
 */
function parseModelJson(raw, depth = 0) {
  if (typeof raw !== 'string' || depth > 2) return null;
  const s = stripModelChatter(raw).trim();
  if (!s) return null;
  // 有些网关会把整个 JSON 再编码成字符串返回。
  let whole = null;
  try {
    whole = JSON.parse(s);
  } catch (_) {
    /* ignore */
  }
  if (typeof whole === 'string') return parseModelJson(whole, depth + 1);
  if (whole && typeof whole === 'object' && !Array.isArray(whole)) return whole;

  let best = null;
  let bestScore = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '{') continue;
    const v = parseObjectAt(s, i, false) || parseObjectAt(s, i, true);
    if (!v) continue;
    const score = SUMMARY_KEYS.reduce((n, k) => n + (Object.prototype.hasOwnProperty.call(v, k) ? 1 : 0), 0);
    if (score > bestScore) {
      best = v;
      bestScore = score;
    }
    if (bestScore >= SUMMARY_KEYS.length) break;
  }
  return best;
}

/** OpenAI 兼容响应的 content 可能是字符串，也可能是多模态 part 数组。 */
function contentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : ''))
      .join('\n');
  }
  return null;
}

/** 推理模型可能把正文放在 reasoning_content，content 反而为空或只是思考。 */
function modelTextFrom(data) {
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const msg = choice && choice.message ? choice.message : {};
  const raw = msg.content !== undefined
    ? msg.content
    : (msg.text !== undefined ? msg.text : (choice && choice.text));
  return {
    content: contentText(raw),
    object: raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null,
    reasoning: contentText(msg.reasoning_content || msg.reasoning || (choice && choice.reasoning_content)),
    finishReason: choice ? choice.finish_reason || null : null,
  };
}

/**
 * @param {object} deps
 * @param {string} deps.cacheDir userData 目录
 * @param {function} deps.getConfig 返回当前 config（含 ai 子对象）
 * @param {function} deps.getSnapshot 返回 ai-context.buildContext(...) 的结果
 * @param {function} deps.isValidCode 校验股票代码是否在本地代码表
 * @param {function} [deps.onProgress] (stage) => void
 * @param {function} [deps.logger]
 * @param {function} [deps.fetchImpl] 测试注入；默认全局 fetch
 * @param {function} [deps.safeStorage] 测试注入；默认 Electron safeStorage
 */
function createAi(deps = {}) {
  const cacheDir = deps.cacheDir;
  const logger = typeof deps.logger === 'function' ? deps.logger : () => {};
  const fetchImpl = deps.fetchImpl || ((...args) => globalThis.fetch(...args));
  const safeStorage = deps.safeStorage || loadSafeStorage();
  const onProgress = typeof deps.onProgress === 'function' ? deps.onProgress : () => {};

  let inflight = null;
  let controller = null;
  let testController = null;
  let modelsController = null;
  let chatController = null;
  let chatInflight = null;
  let lastReport = null;
  let lastError = null;
  let lastAt = null;

  function aiConfig() {
    const cfg = deps.getConfig ? deps.getConfig() : {};
    const ai = cfg && cfg.ai && typeof cfg.ai === 'object' ? cfg.ai : {};
    return {
      baseUrl: text(ai.baseUrl, 300) || DEFAULT_BASE_URL,
      model: text(ai.model, 120) || DEFAULT_MODEL,
      temperature: Number.isFinite(ai.temperature) ? Math.min(1, Math.max(0, ai.temperature)) : 0.2,
      timeoutMs: Number.isFinite(ai.timeoutMs) ? Math.min(600000, Math.max(5000, ai.timeoutMs)) : DEFAULT_TIMEOUT,
      auto: Boolean(ai.auto),
    };
  }

  function secretInfo() {
    const secrets = readSecrets(cacheDir);
    const raw = secrets.AI_API_KEY;
    if (!raw) return { configured: false, storage: null, key: null };
    return {
      configured: true,
      storage: String(raw).startsWith('enc:') ? 'encrypted' : 'plain',
      key: decodeSecret(raw, safeStorage),
    };
  }

  function setApiKey(key) {
    const secrets = readSecrets(cacheDir);
    const value = key == null ? '' : String(key).trim();
    if (!value) {
      delete secrets.AI_API_KEY;
      writeSecrets(cacheDir, secrets);
      return { ok: true, configured: false, storage: null };
    }
    const encoded = encodeSecret(value, safeStorage);
    secrets.AI_API_KEY = encoded.value;
    writeSecrets(cacheDir, secrets);
    return { ok: true, configured: true, storage: encoded.encrypted ? 'encrypted' : 'plain' };
  }

  /**
   * 区分「用户主动取消」和「超时中止」：两者都会让 fetch 抛 AbortError，
   * 但只有真正点过取消按钮才是 CANCELLED。超时必须报 TIMEOUT 并给出
   * 可操作的提示，否则用户会以为自己误点了取消，也不知道该调大超时。
   */
  function failureOf(err, opts) {
    const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    if (aborted) {
      if (opts.timedOut) {
        return {
          code: 'TIMEOUT',
          message: `${opts.action}超时（${Math.round(opts.timeoutMs / 1000)} 秒），已自动中止。可在设置里调大超时，或换响应更快的模型 / 接口。`,
        };
      }
      return { code: 'CANCELLED', message: `${opts.action}已取消` };
    }
    return {
      code: (err && err.code) || opts.fallbackCode,
      message: err && err.message ? err.message : String(err),
    };
  }

  function cancel() {
    for (const c of [controller, testController, modelsController, chatController]) {
      if (c) {
        try {
          c.abort();
        } catch (_) {
          /* ignore */
        }
      }
    }
    return { ok: true };
  }

  function status() {
    const s = secretInfo();
    const cfg = aiConfig();
    const cached = readCache(cacheDir);
    return {
      ok: true,
      configured: s.configured && Boolean(s.key),
      storage: s.storage,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      temperature: cfg.temperature,
      auto: cfg.auto,
      running: Boolean(inflight),
      lastAt,
      lastError,
      cachedAt: cached ? cached.at : null,
      hasReport: Boolean(lastReport),
    };
  }

  /**
   * 连通性测试：用最小的 Chat Completions 请求一次验证 baseURL + Key + model。
   * overrides 允许 UI 传入尚未保存的输入；Key 只用于本次请求，不落盘、不回显、不进日志。
   */
  async function testConnection(overrides = {}) {
    const cfg = aiConfig();
    const secret = secretInfo();
    const baseUrl = text(overrides.baseUrl, 300) || cfg.baseUrl;
    const model = text(overrides.model, 120) || cfg.model;
    const apiKey = text(overrides.apiKey, 500) || secret.key;
    if (!apiKey) {
      return { ok: false, code: 'NO_API_KEY', error: '未配置 API Key' };
    }

    const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const ctrl = new AbortController();
    testController = ctrl;
    let timedOut = false;
    const limitMs = Math.min(cfg.timeoutMs, 20000);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        ctrl.abort();
      } catch (_) {
        /* ignore */
      }
    }, limitMs);
    const started = Date.now();

    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
        signal: ctrl.signal,
      });

      let data = null;
      try {
        data = await res.json();
      } catch (_) {
        // 2xx 即使不是 JSON 也说明地址 / Key 可用，模型名回退到配置值。
      }
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const rawDetail = data && data.error && data.error.message ? data.error.message : data && data.message;
        const detail = text(rawDetail, 160);
        return {
          ok: false,
          code: 'HTTP_ERROR',
          status: res.status,
          model,
          latencyMs,
          error: `模型接口返回 ${res.status}${detail ? `：${detail}` : ''}`,
        };
      }
      logger(`[ai] 连通性测试成功 model=${model} 耗时 ${latencyMs}ms`);
      return {
        ok: true,
        status: res.status,
        model: text(data && data.model, 120) || model,
        latencyMs,
        at: new Date().toISOString(),
      };
    } catch (err) {
      const { code, message } = failureOf(err, {
        timedOut,
        timeoutMs: limitMs,
        action: '连通性测试',
        fallbackCode: 'TEST_FAILED',
      });
      logger(`[ai] 连通性测试失败 code=${code}：${message}`);
      return { ok: false, code, model, latencyMs: Date.now() - started, error: message };
    } finally {
      clearTimeout(timer);
      if (testController === ctrl) testController = null;
    }
  }

  /**
   * 拉取 OpenAI 兼容 /models 列表，用于设置里的模型名联想。
   * 只返回 id 字符串，不返回上游原始响应（可能带org / 账号信息）。
   */
  async function listModels(overrides = {}) {
    const cfg = aiConfig();
    const secret = secretInfo();
    const baseUrl = text(overrides.baseUrl, 300) || cfg.baseUrl;
    const apiKey = text(overrides.apiKey, 500) || secret.key;
    if (!apiKey) return { ok: false, code: 'NO_API_KEY', error: '未配置 API Key' };

    const url = `${baseUrl.replace(/\/+$/, '')}/models`;
    const ctrl = new AbortController();
    modelsController = ctrl;
    let timedOut = false;
    const limitMs = Math.min(cfg.timeoutMs, 15000);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        ctrl.abort();
      } catch (_) {
        /* ignore */
      }
    }, limitMs);
    const started = Date.now();

    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => null);
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const rawDetail = data && data.error && data.error.message ? data.error.message : data && data.message;
        const detail = text(rawDetail, 160);
        return {
          ok: false,
          code: 'HTTP_ERROR',
          status: res.status,
          latencyMs,
          error: `模型列表接口返回 ${res.status}${detail ? `：${detail}` : ''}`,
        };
      }
      const ids = [];
      const seen = new Set();
      for (const row of Array.isArray(data && data.data) ? data.data : []) {
        const id = typeof (row && row.id) === 'string' ? text(row.id, 120) : null;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
      logger(`[ai] 拉取模型列表成功 count=${ids.length} 耗时 ${latencyMs}ms`);
      return { ok: true, models: ids, latencyMs, at: new Date().toISOString() };
    } catch (err) {
      const { code, message } = failureOf(err, {
        timedOut,
        timeoutMs: limitMs,
        action: '拉取模型列表',
        fallbackCode: 'MODELS_FAILED',
      });
      logger(`[ai] 拉取模型列表失败 code=${code}：${message}`);
      return { ok: false, code, latencyMs: Date.now() - started, error: message };
    } finally {
      clearTimeout(timer);
      if (modelsController === ctrl) modelsController = null;
    }
  }

  function sanitizeReport(raw, context) {
    const out = {
      headline: text(raw && raw.headline, 120),
      market: {
        tone: text(raw && raw.market && raw.market.tone, 24),
        summary: text(raw && raw.market && raw.market.summary, 240),
        evidence: list(raw && raw.market && raw.market.evidence, 8),
      },
      mainlines: [],
      funds: text(raw && raw.funds, 400),
      watchlist: text(raw && raw.watchlist, 400),
      risks: text(raw && raw.risks, 400),
      unverified: list(raw && raw.unverified, 8),
    };

    const lines = Array.isArray(raw && raw.mainlines) ? raw.mainlines.slice(0, 5) : [];
    for (const line of lines) {
      if (!line || typeof line !== 'object') continue;
      const stocks = [];
      for (const s of Array.isArray(line.stocks) ? line.stocks.slice(0, 4) : []) {
        if (!s || typeof s !== 'object') continue;
        const name = text(s.name, 32);
        const rawCode = text(s.code, 16);
        const code = rawCode && typeof deps.isValidCode === 'function' && deps.isValidCode(rawCode) ? rawCode : null;
        stocks.push({ name, code, reason: text(s.reason, 160) });
      }
      out.mainlines.push({
        theme: text(line.theme, 48),
        why: text(line.why, 300),
        stocks,
        evidence: list(line.evidence, 8),
      });
    }

    return {
      ...out,
      meta: {
        asOf: context.asOf,
        fingerprint: context.fingerprint,
        model: aiConfig().model,
        estimatedTokens: context.estimatedTokens,
        sources: context.sources,
        notes: context.notes || [],
      },
    };
  }

  async function callModel(context, cfg, apiKey, signal) {
    const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const payload = {
      model: cfg.model,
      temperature: cfg.temperature,
      // 推理模型的思考 token 也计入上限；给足预算，避免 JSON 被截断成 BAD_JSON。
      max_tokens: 16000,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: JSON.stringify({
            asOf: context.asOf,
            notes: context.notes,
            feed: context.feed,
            sectors: context.sectors,
            themes: context.themes,
            conceptAmounts: context.conceptAmounts,
            hotpool: context.hotpool,
            billboard: context.billboard,
            sentiment: context.sentiment,
            watchlist: context.watchlist,
          }),
        },
      ],
    };

    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.text();
        detail = text(body, 200) || '';
      } catch (_) {
        /* ignore */
      }
      // 只回状态码和上游错误片段，不回请求头（里面有 Key）。
      throw Object.assign(new Error(`模型接口返回 ${res.status}${detail ? `：${detail}` : ''}`), {
        code: 'HTTP_ERROR',
        status: res.status,
      });
    }

    const data = await res.json();
    const { content, object, reasoning, finishReason } = modelTextFrom(data);
    const parsed = object || parseModelJson(content) || parseModelJson(reasoning);
    if (!parsed) {
      // 只记结构与短片段，便于定位是推理包装还是截断，不回显 Key。
      const sample = text((content || reasoning || '').slice(0, 160), 160) || '空';
      logger(`[ai] BAD_JSON finish_reason=${finishReason} content=${content ? content.length : 0}字 reasoning=${reasoning ? reasoning.length : 0}字 片段=${sample}`);
      throw Object.assign(new Error('模型输出不是合法 JSON'), { code: 'BAD_JSON' });
    }
    return parsed;
  }

  function summary(opts = {}) {
    if (inflight) return inflight;
    inflight = runSummary(opts).then(
      (result) => {
        inflight = null;
        return result;
      },
      (err) => {
        inflight = null;
        throw err;
      },
    );
    return inflight;
  }

  async function runSummary(opts = {}) {
    lastError = null;
    const started = Date.now();
    let timedOut = false;
    try {
      onProgress('context');
      const context = deps.getSnapshot ? deps.getSnapshot() : null;
      if (!context || !context.fingerprint) {
        throw Object.assign(new Error('数据快照尚未就绪'), { code: 'NO_CONTEXT' });
      }
      const cfg = aiConfig();
      const secret = secretInfo();
      if (!secret.configured || !secret.key) {
        throw Object.assign(new Error('未配置 API Key：请在 AI 汇总窗口的设置里填写，或写入 userData/secrets.json 的 AI_API_KEY'), {
          code: 'NO_API_KEY',
        });
      }

      const cached = readCache(cacheDir);
      if (!opts.force && cached && cached.fingerprint === context.fingerprint && cached.model === cfg.model && cached.report) {
        lastReport = cached.report;
        lastAt = cached.at;
        onProgress('done');
        return { ok: true, fromCache: true, at: cached.at, report: lastReport };
      }

      onProgress('request');
      const ctrl = new AbortController();
      controller = ctrl;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          ctrl.abort();
        } catch (_) {
          /* ignore */
        }
      }, cfg.timeoutMs);

      let raw;
      try {
        raw = await callModel(context, cfg, secret.key, ctrl.signal);
      } finally {
        clearTimeout(timer);
        if (controller === ctrl) controller = null;
      }

      onProgress('parse');
      const report = sanitizeReport(raw, context);
      const at = new Date().toISOString();
      writeCache(cacheDir, { fingerprint: context.fingerprint, model: cfg.model, at, report });
      lastReport = report;
      lastAt = at;
      onProgress('done');
      logger(`[ai] 汇总生成成功 model=${cfg.model} tokens≈${context.estimatedTokens} 耗时 ${Date.now() - started}ms`);
      return { ok: true, fromCache: false, at, report };
    } catch (err) {
      const { code, message } = failureOf(err, {
        timedOut,
        timeoutMs: aiConfig().timeoutMs,
        action: '汇总请求',
        fallbackCode: 'AI_FAILED',
      });
      lastError = { code, message };
      logger(`[ai] 汇总失败 code=${code}：${message} 耗时 ${Date.now() - started}ms`);
      return { ok: false, code, error: message };
    }
  }

  function chatHistory() {
    return { ok: true, messages: readChat(cacheDir) };
  }

  function chatClear() {
    writeChat(cacheDir, []);
    return { ok: true };
  }

  function chat(opts = {}) {
    if (chatInflight) return chatInflight;
    chatInflight = runChat(opts).then(
      (result) => {
        chatInflight = null;
        return result;
      },
      (err) => {
        chatInflight = null;
        throw err;
      },
    );
    return chatInflight;
  }

  async function runChat(opts = {}) {
    const question = text(opts.message, 2000);
    if (!question) return { ok: false, code: 'EMPTY_MESSAGE', error: '问题不能为空' };

    const cfg = aiConfig();
    const secret = secretInfo();
    if (!secret.configured || !secret.key) {
      return { ok: false, code: 'NO_API_KEY', error: '未配置 API Key' };
    }

    const context = deps.getSnapshot ? deps.getSnapshot() : null;
    if (!context || !context.fingerprint) {
      return { ok: false, code: 'NO_CONTEXT', error: '数据快照尚未就绪' };
    }

    const history = readChat(cacheDir);
    const messages = [
      {
        role: 'system',
        content: `${CHAT_SYSTEM_PROMPT}\n\n本地数据快照：\n${JSON.stringify({
          asOf: context.asOf,
          notes: context.notes,
          feed: context.feed,
          sectors: context.sectors,
          themes: context.themes,
          conceptAmounts: context.conceptAmounts,
          hotpool: context.hotpool,
          billboard: context.billboard,
          sentiment: context.sentiment,
          watchlist: context.watchlist,
          report: lastReport,
        })}`,
      },
      ...history.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: text(m.content, 2000) })).filter((m) => m.content),
      { role: 'user', content: question },
    ];

    const ctrl = new AbortController();
    chatController = ctrl;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        ctrl.abort();
      } catch (_) {
        /* ignore */
      }
    }, cfg.timeoutMs);

    try {
      const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret.key}`,
        },
        body: JSON.stringify({ model: cfg.model, temperature: cfg.temperature, messages, max_tokens: 2000 }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        let detail = '';
        try {
          detail = text(await res.text(), 200) || '';
        } catch (_) {
          /* ignore */
        }
        throw Object.assign(new Error(`模型接口返回 ${res.status}${detail ? `：${detail}` : ''}`), {
          code: 'HTTP_ERROR',
          status: res.status,
        });
      }

      const data = await res.json();
      const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
      const reply = text(choice && choice.message ? choice.message.content : null, 4000);
      if (!reply) throw Object.assign(new Error('模型没有返回内容'), { code: 'EMPTY_REPLY' });

      const at = new Date().toISOString();
      writeChat(cacheDir, [
        ...history,
        { role: 'user', content: question, at },
        { role: 'assistant', content: reply, at },
      ]);
      logger(`[ai] 会话回答成功 model=${cfg.model} 历史 ${history.length + 2} 条`);
      return { ok: true, reply, at };
    } catch (err) {
      const { code, message } = failureOf(err, {
        timedOut,
        timeoutMs: cfg.timeoutMs,
        action: '会话回答',
        fallbackCode: 'CHAT_FAILED',
      });
      logger(`[ai] 会话回答失败 code=${code}：${message}`);
      return { ok: false, code, error: message };
    } finally {
      clearTimeout(timer);
      if (chatController === ctrl) chatController = null;
    }
  }

  function onConfigChanged() {
    // Key 不在 config 里；这里只清掉「模型变更」导致的过期缓存标记，不动缓存文件本身
    // （缓存命中判断同时比对 fingerprint 和 model，天然失效）。
    lastError = null;
  }

  return {
    summary,
    testConnection,
    listModels,
    chat,
    chatHistory,
    chatClear,
    cancel,
    status,
    setApiKey,
    onConfigChanged,
    getLastReport: () => lastReport,
  };
}

module.exports = { createAi, SYSTEM_PROMPT, parseModelJson };
