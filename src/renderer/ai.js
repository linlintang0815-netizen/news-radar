'use strict';

/**
 * AI 汇总窗口渲染层。
 *
 * 只做两件事：把主进程算好的报告显示出来、把用户填的配置发回主进程。
 * 这里不抓数据、不碰 Key、不直接连模型 —— 全部走 window.nrDesktop 白名单 IPC。
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const stateEl = $('aiState');
  const metaEl = $('aiMeta');
  const reportEl = $('aiReport');
  const generateBtn = $('aiGenerate');
  const cancelBtn = $('aiCancel');
  const settingsToggle = $('aiSettingsToggle');
  const settingsEl = $('aiSettings');
  const saveBtn = $('aiSave');
  const testBtn = $('aiTest');
  const modelsBtn = $('aiModelsBtn');
  const modelList = $('aiModelList');
  const modelCandidates = $('aiModelCandidates');
  const settingsHint = $('aiSettingsHint');
  const baseUrlInput = $('aiBaseUrl');
  const modelInput = $('aiModel');
  const temperatureInput = $('aiTemperature');
  const timeoutInput = $('aiTimeout');
  const keyInput = $('aiKey');
  const autoInput = $('aiAuto');
  const viewReportBtn = $('aiViewReport');
  const viewChatBtn = $('aiViewChat');
  const chatEl = $('aiChat');
  const chatLog = $('aiChatLog');
  const chatInput = $('aiChatInput');
  const chatSendBtn = $('aiChatSend');
  const chatClearBtn = $('aiChatClear');
  const chatHint = $('aiChatHint');

  function api() {
    return window.nrDesktop || null;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function fmtTime(value) {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    const p = (n) => (n < 10 ? `0${n}` : String(n));
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function chips(items) {
    if (!Array.isArray(items) || !items.length) return '';
    return `<div class="ai-chips">${items
      .filter(Boolean)
      .map((x) => `<span class="ai-chip">${esc(x)}</span>`)
      .join('')}</div>`;
  }

  function field(label, value) {
    if (value == null || value === '') return '';
    return `<div class="ai-kv"><span class="ai-kv-k">${esc(label)}</span><span class="ai-kv-v">${esc(value)}</span></div>`;
  }

  function setState(message, busy) {
    stateEl.textContent = message || '';
    stateEl.classList.toggle('busy', Boolean(busy));
    generateBtn.disabled = Boolean(busy);
    cancelBtn.hidden = !busy;
  }

  function renderEmpty(message) {
    reportEl.innerHTML = `<div class="ai-empty">${esc(message)}</div>`;
  }

  function renderError(result) {
    const code = result && result.code ? result.code : 'AI_FAILED';
    const message = result && result.error ? result.error : 'AI 汇总未生成';
    const hint = code === 'NO_API_KEY' ? '（在「设置」里填 API Key，或写入 userData/secrets.json 的 AI_API_KEY）' : '';
    reportEl.innerHTML = [
      '<div class="ai-error">',
      `<div class="ai-error-title">AI 汇总未生成 <span class="ai-code">${esc(code)}</span></div>`,
      `<div class="ai-error-msg">${esc(message)} ${esc(hint)}</div>`,
      '</div>',
    ].join('');
  }

  function renderMeta(meta) {
    if (!meta) {
      metaEl.textContent = '';
      return;
    }
    const src = meta.sources || {};
    const bits = [];
    bits.push(field('数据时间', fmtTime(meta.asOf)));
    bits.push(field('模型', meta.model));
    if (meta.estimatedTokens != null) bits.push(field('预估 token', `≈${meta.estimatedTokens}`));
    const counts = [
      src.feed ? `快讯 ${src.feed.used ?? '—'}` : null,
      src.sector ? `板块 ${src.sector.used ?? '—'}` : null,
      src.theme ? `题材 ${src.theme.used ?? '—'}` : null,
      src.hotpool ? `涨停池 ${src.hotpool.used ?? '—'}` : null,
      src.billboard ? `龙虎榜 ${src.billboard.used ?? '—'}` : null,
      src.watchlist ? `自选 ${src.watchlist.count ?? '—'}` : null,
    ].filter(Boolean);
    if (counts.length) bits.push(field('送入数据', counts.join(' · ')));
    metaEl.innerHTML = bits.join('');
  }

  function renderStock(stock) {
    const code = stock.code ? `<code>${esc(stock.code)}</code>` : '';
    const reason = stock.reason ? `<span class="ai-stock-reason">${esc(stock.reason)}</span>` : '';
    return `<li><b>${esc(stock.name || '—')}</b>${code}${reason}</li>`;
  }

  function renderReport(result) {
    if (!result || result.ok === false) {
      renderError(result);
      renderMeta(null);
      return;
    }
    const r = result.report || {};
    renderMeta(r.meta);
    const parts = [];

    if (r.headline) {
      parts.push(`<div class="ai-headline">${esc(r.headline)}</div>`);
    }

    const market = r.market || {};
    parts.push([
      '<section class="ai-card">',
      '<h2>市场概况</h2>',
      `<p>${esc(market.tone || '—')}${market.summary ? ` · ${esc(market.summary)}` : ''}</p>`,
      chips(market.evidence),
      '</section>',
    ].join(''));

    const lines = Array.isArray(r.mainlines) ? r.mainlines : [];
    if (lines.length) {
      const cards = lines
        .map((line) => {
          const stocks = Array.isArray(line.stocks) && line.stocks.length
            ? `<ul class="ai-stocks">${line.stocks.map(renderStock).join('')}</ul>`
            : '';
          return [
            '<div class="ai-line">',
            `<h3>${esc(line.theme || '—')}</h3>`,
            line.why ? `<p>${esc(line.why)}</p>` : '',
            stocks,
            chips(line.evidence),
            '</div>',
          ].join('');
        })
        .join('');
      parts.push(`<section class="ai-card"><h2>主线题材</h2>${cards}</section>`);
    }

    const prose = [
      ['资金面', r.funds],
      ['自选股', r.watchlist],
      ['风险提示', r.risks],
    ]
      .filter(([, value]) => Boolean(value))
      .map(([label, value]) => `<div class="ai-prose"><b>${esc(label)}</b><p>${esc(value)}</p></div>`)
      .join('');
    if (prose) parts.push(`<section class="ai-card"><h2>要点</h2>${prose}</section>`);

    if (Array.isArray(r.unverified) && r.unverified.length) {
      parts.push([
        '<section class="ai-card ai-unverified">',
        '<h2>证据不足 / 待确认</h2>',
        `<ul>${r.unverified.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`,
        '</section>',
      ].join(''));
    }

    reportEl.innerHTML = parts.join('') || '<div class="ai-empty">模型没有返回可展示内容。</div>';
  }

  function switchView(view) {
    const chat = view === 'chat';
    reportEl.hidden = chat;
    chatEl.hidden = !chat;
    metaEl.hidden = chat;
    viewReportBtn.classList.toggle('active', !chat);
    viewChatBtn.classList.toggle('active', chat);
    generateBtn.hidden = chat;
    if (!chat) setState(stateEl.textContent || '', false);
  }

  function renderChat(messages) {
    if (!Array.isArray(messages) || !messages.length) {
      chatLog.innerHTML = '<div class="ai-empty">还没有对话。基于已汇总的本地数据追问，上下文不会重新抓取。</div>';
      return;
    }
    chatLog.innerHTML = messages
      .map((m) => {
        const role = m.role === 'user' ? 'user' : 'assistant';
        return `<div class="ai-msg ${role}"><div class="ai-msg-label">${role === 'user' ? '我' : 'AI'}</div><div class="ai-msg-text">${esc(m.content)}</div></div>`;
      })
      .join('');
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  async function loadChat() {
    const bridge = api();
    if (!bridge || typeof bridge.aiChatHistory !== 'function') return;
    try {
      const r = await bridge.aiChatHistory();
      renderChat(r && r.messages);
    } catch (_) {
      renderChat([]);
    }
  }

  function chatBusy(busy) {
    chatSendBtn.disabled = busy;
    chatClearBtn.disabled = busy;
    chatInput.disabled = busy;
    chatHint.textContent = busy ? '正在生成回答（可用「取消」中止）…' : '基于同一份本地快照回答，不抓取新数据';
  }

  async function sendChat() {
    const bridge = api();
    if (!bridge || typeof bridge.aiChat !== 'function') return;
    const message = chatInput.value.trim();
    if (!message) return;
    chatInput.value = '';
    chatBusy(true);
    setState('会话生成中…', true);
    let finalHint = null;
    try {
      const r = await bridge.aiChat({ message });
      if (r && r.ok) {
        await loadChat();
        finalHint = { cls: 'ai-chat-hint ok', text: '回答完成' };
      } else {
        const code = r && r.code ? r.code : 'CHAT_FAILED';
        finalHint = { cls: 'ai-chat-hint bad', text: `回答失败（${code}）：${r && r.error ? r.error : '未知错误'}` };
        chatInput.value = message;
      }
    } catch (e) {
      finalHint = { cls: 'ai-chat-hint bad', text: `回答失败：${e && e.message ? e.message : e}` };
      chatInput.value = message;
    } finally {
      chatBusy(false);
      setState('', false);
      if (finalHint) {
        chatHint.className = finalHint.cls;
        chatHint.textContent = finalHint.text;
      }
    }
  }

  async function clearChat() {
    const bridge = api();
    if (!bridge || typeof bridge.aiChatClear !== 'function') return;
    await bridge.aiChatClear();
    renderChat([]);
    chatHint.className = 'ai-chat-hint';
    chatHint.textContent = '已清空对话';
  }

  /** 把拉到的模型可见地列出来，点一下即填入模型名。 */
  function renderModelCandidates(models) {
    modelList.innerHTML = '';
    if (!Array.isArray(models) || !models.length) {
      modelCandidates.hidden = false;
      modelCandidates.innerHTML = '<span class="ai-model-none">接口没有返回可用模型，可手动填写模型名。</span>';
      return;
    }
    for (const id of models) {
      const option = document.createElement('option');
      option.value = id;
      modelList.appendChild(option);
    }
    const current = modelInput.value;
    modelCandidates.hidden = false;
    modelCandidates.innerHTML = [
      '<div class="ai-model-candidates-title">接口返回的模型（点击选用）</div>',
      '<div class="ai-model-candidates-list">',
      ...models.map(
        (id) =>
          `<button type="button" class="ai-model-chip${id === current ? ' selected' : ''}" data-model="${esc(id)}">${esc(id)}</button>`,
      ),
      '</div>',
    ].join('');
  }

  /** 拉取 /models 列表填进 datalist；需要先保存 baseURL / Key，但测试用当前输入覆盖。 */
  async function fetchModels() {
    const bridge = api();
    if (!bridge || typeof bridge.aiModels !== 'function') return;
    if (!(await save())) return;

    modelsBtn.disabled = true;
    settingsHint.className = 'ai-hint';
    settingsHint.textContent = '正在拉取模型列表…';
    try {
      const r = await bridge.aiModels({ baseUrl: baseUrlInput.value.trim() });
      settingsHint.dataset.edited = '1';
      if (r && r.ok) {
        renderModelCandidates(r.models);
        settingsHint.className = 'ai-hint ok';
        settingsHint.textContent = `已拉取 ${Array.isArray(r.models) ? r.models.length : 0} 个模型，点下方模型名即可选用。`;
      } else {
        settingsHint.className = 'ai-hint bad';
        const code = r && r.code ? r.code : 'MODELS_FAILED';
        settingsHint.textContent = `拉取失败（${code}）：${r && r.error ? r.error : '未知错误'}`;
      }
    } catch (e) {
      settingsHint.className = 'ai-hint bad';
      settingsHint.textContent = `拉取失败：${e && e.message ? e.message : e}`;
    } finally {
      modelsBtn.disabled = false;
    }
  }

  async function refreshStatus() {
    const bridge = api();
    if (!bridge || typeof bridge.aiStatus !== 'function') return;
    try {
      const s = await bridge.aiStatus();
      if (!s) return;
      const keyTip = s.configured
        ? `已配置 API Key（${s.storage === 'encrypted' ? '加密存储' : '明文存储'}）`
        : '未配置 API Key';
      if (settingsHint && !settingsHint.dataset.edited) {
        settingsHint.textContent = `${keyTip} · 模型 ${s.model || '—'}${s.cachedAt ? ` · 上次生成 ${fmtTime(s.cachedAt)}` : ''}`;
      }
      return s;
    } catch (e) {
      return null;
    }
  }

  async function loadConfig() {
    const bridge = api();
    if (!bridge || typeof bridge.getConfig !== 'function') return;
    try {
      const cfg = await bridge.getConfig();
      const ai = (cfg && cfg.ai) || {};
      baseUrlInput.value = ai.baseUrl || '';
      modelInput.value = ai.model || '';
      temperatureInput.value = ai.temperature == null ? '' : ai.temperature;
      timeoutInput.value = ai.timeoutMs == null ? '' : ai.timeoutMs;
      autoInput.checked = Boolean(ai.auto);
    } catch (_) {
      /* 配置读不到就留空，用户仍能手动填 */
    }
  }

  async function generate(force) {
    const bridge = api();
    if (!bridge || typeof bridge.aiSummary !== 'function') {
      setState('预加载接口不可用', false);
      return;
    }
    setState('正在汇总盘面数据…', true);
    try {
      const result = await bridge.aiSummary({ force: Boolean(force) });
      renderReport(result);
      const s = await refreshStatus();
      if (result && result.ok) {
        setState(result.fromCache ? '已返回缓存报告' : '汇总完成', false);
      } else {
        const code = result && result.code ? result.code : 'AI_FAILED';
        setState(code === 'CANCELLED' ? '已取消' : code === 'TIMEOUT' ? '生成超时' : `生成失败（${code}）`, false);
      }
      if (s && s.lastError) settingsHint.textContent = `${settingsHint.textContent} · 最近错误：${s.lastError.message}`;
    } catch (e) {
      renderError({ ok: false, code: 'IPC_FAILED', error: e && e.message ? e.message : String(e) });
      setState('生成失败', false);
    }
  }

  async function cancel() {
    const bridge = api();
    if (!bridge || typeof bridge.aiCancel !== 'function') return;
    await bridge.aiCancel();
    setState('正在取消…', true);
  }

  async function save() {
    const bridge = api();
    if (!bridge || typeof bridge.setConfig !== 'function') return false;
    const baseUrl = baseUrlInput.value.trim();
    const model = modelInput.value.trim();
    const temperature = Number(temperatureInput.value);
    const timeoutMs = Number(timeoutInput.value);
    const patch = {
      ai: {
        baseUrl: baseUrl || undefined,
        model: model || undefined,
        temperature: Number.isFinite(temperature) ? temperature : 0.2,
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 300000,
        auto: autoInput.checked,
      },
    };
    // undefined 字段交给 config-store 的 sanitizeAi 回退默认值。
    try {
      settingsHint.className = 'ai-hint';
      await bridge.setConfig(patch);
      const key = keyInput.value;
      if (key && typeof bridge.aiSetKey === 'function') {
        const r = await bridge.aiSetKey(key);
        keyInput.value = '';
        settingsHint.dataset.edited = '1';
        settingsHint.textContent = r && r.ok
          ? `API Key 已保存到本机（${r.storage === 'encrypted' ? '加密' : '明文'}）。`
          : 'API Key 保存失败。';
      } else {
        settingsHint.dataset.edited = '1';
        settingsHint.textContent = '设置已保存。';
      }
      await refreshStatus();
      await loadConfig();
      return true;
    } catch (e) {
      settingsHint.textContent = `保存失败：${e && e.message ? e.message : e}`;
      settingsHint.className = 'ai-hint bad';
      return false;
    }
  }

  /** 先落盘当前设置，再发一个最小 Chat 请求；结果直接显示在设置区。 */
  async function testConnection() {
    const bridge = api();
    if (!bridge || typeof bridge.aiTest !== 'function') return;
    if (!(await save())) return;

    testBtn.disabled = true;
    settingsHint.className = 'ai-hint';
    settingsHint.textContent = '正在测试连通性…';
    try {
      const r = await bridge.aiTest({
        baseUrl: baseUrlInput.value.trim(),
        model: modelInput.value.trim(),
      });
      settingsHint.dataset.edited = '1';
      if (r && r.ok) {
        settingsHint.className = 'ai-hint ok';
        settingsHint.textContent = `连接成功 · 模型 ${r.model || '—'} · 耗时 ${r.latencyMs}ms`;
      } else {
        settingsHint.className = 'ai-hint bad';
        const code = r && r.code ? r.code : 'TEST_FAILED';
        settingsHint.textContent = `连接失败（${code}）：${r && r.error ? r.error : '未知错误'}`;
      }
    } catch (e) {
      settingsHint.className = 'ai-hint bad';
      settingsHint.textContent = `连接失败：${e && e.message ? e.message : e}`;
    } finally {
      testBtn.disabled = false;
    }
  }

  settingsToggle.addEventListener('click', () => {
    const hidden = settingsEl.hasAttribute('hidden');
    if (hidden) settingsEl.removeAttribute('hidden');
    else settingsEl.setAttribute('hidden', '');
    settingsToggle.textContent = hidden ? '收起设置' : '设置';
  });
  generateBtn.addEventListener('click', () => void generate(false));
  cancelBtn.addEventListener('click', () => void cancel());
  saveBtn.addEventListener('click', () => void save());
  testBtn.addEventListener('click', () => void testConnection());
  modelsBtn.addEventListener('click', () => void fetchModels());
  modelCandidates.addEventListener('click', (e) => {
    const chip = e.target && e.target.closest ? e.target.closest('.ai-model-chip') : null;
    if (!chip) return;
    modelInput.value = chip.dataset.model;
    for (const btn of modelCandidates.querySelectorAll('.ai-model-chip')) {
      btn.classList.toggle('selected', btn === chip);
    }
    settingsHint.dataset.edited = '1';
    settingsHint.className = 'ai-hint';
    settingsHint.textContent = `已选择模型 ${chip.dataset.model}，记得点「保存设置」。`;
  });
  viewReportBtn.addEventListener('click', () => switchView('report'));
  viewChatBtn.addEventListener('click', () => {
    switchView('chat');
    void loadChat();
  });
  chatSendBtn.addEventListener('click', () => void sendChat());
  chatClearBtn.addEventListener('click', () => void clearChat());
  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void sendChat();
    }
  });
  keyInput.addEventListener('input', () => {
    settingsHint.dataset.edited = '1';
  });

  const bridge = api();
  if (bridge && typeof bridge.onAi === 'function') {
    bridge.onAi((payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.type === 'progress') {
        const stages = {
          context: '正在汇总盘面数据…',
          request: '模型生成中（约 30–60 秒）…',
          parse: '正在校验结果…',
          done: '',
        };
        if (payload.stage === 'done') setState('', false);
        else if (stages[payload.stage]) setState(stages[payload.stage], true);
      } else if (payload.type === 'result') {
        renderReport(payload.result);
        if (payload.result && payload.result.ok === false) {
          setState(`生成失败（${payload.result.code || 'AI_FAILED'}）`, false);
        }
      } else if (payload.type === 'chat') {
        if (payload.result && payload.result.ok === false) {
          chatHint.className = 'ai-chat-hint bad';
          chatHint.textContent = `回答失败（${payload.result.code || 'CHAT_FAILED'}）：${payload.result.error || '未知错误'}`;
        } else {
          void loadChat();
        }
      } else if (payload.type === 'status') {
        refreshStatus();
      }
    });
  }

  void loadConfig();
  void refreshStatus().then((s) => {
    if (!s || s.hasReport) return;
    setState('未生成汇总', false);
    renderEmpty('点击「生成汇总」开始。若提示未配置 Key，请先在「设置」里填写 OpenAI 兼容接口信息。');
  });
})();
