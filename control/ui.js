(() => {
  'use strict';

  const TOKEN = window.__BRIDGE_TOKEN__ || '';
  const PORT = window.__BRIDGE_PORT__ || location.port;
  // In magpie web the console is served through the plugin page's proxied
  // service path (/_magpie/plugin/<token>/_magpie/service/), so every API
  // call has to stay under that prefix instead of the server's root.
  const SERVICE_BASE = (() => {
    const marker = '/_magpie/service/';
    const path = location.pathname || '';
    const at = path.indexOf(marker);
    return at >= 0 ? path.slice(0, at + marker.length) : '/';
  })();
  const apiPath = (pathname) => SERVICE_BASE + String(pathname).replace(/^\/+/, '');
  const $ = (id) => document.getElementById(id);
  const tokenHeader = 'x-magpiebridge-token';
  const STATES = {
    connected: {label: '已连接', kind: 'connected'},
    standby: {label: '等待模型', kind: 'standby'},
    disconnected: {label: '未连接', kind: 'idle'},
    paused: {label: '已暂停', kind: 'paused'},
    error: {label: '错误', kind: 'error'},
    stopped: {label: '已停止', kind: 'idle'}
  };
  const MODES = {default: '默认模式', lite: '轻量模式'};
  const HTTP_PROTOCOLS = {
    auto: '自动（跟随 Grok Build 默认，不改写设置）',
    'http1.1': 'HTTP/1.1（SSE，兜底）',
    'http1.0': 'HTTP/1.0（轮询）',
    http2: 'HTTP/2'
  };
  const NETWORK_SOURCES = {
    'cursor-structured-log': 'Cursor 结构化日志',
    'daemon-log': 'grok-agents daemon 日志',
    'legacy-network-log': '旧版 Agent Host 网络日志'
  };
  // Mirrors lib/bridge-settings.js `modelPresetContexts` / `modelPresetEfforts`
  // and the native catalogue rule: standard Context values plus the model's
  // declared window numeric value.
  const PRESET_CONTEXTS = Object.freeze({'200k': 200000, '356k': 356000, '500k': 500000, '800k': 800000, '1m': 1000000});
  const PRESET_EFFORTS = Object.freeze({low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max'});
  const PRESET_FASTS = Object.freeze([['true', '开启（Fast）'], ['false', '关闭']]);
  // Stored presets use real booleans; the select uses strings so an explicit
  // "关闭" stays distinguishable from "跟随默认" (absent).
  function savedPresetFastValue(savedPreset) {
    if (savedPreset?.fast === true) return 'true';
    if (savedPreset?.fast === false) return 'false';
    return '';
  }
  function presetFastSetting(value) {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return undefined;
  }
  function presetContextLabel(value) {
    const key = String(value || '').toLowerCase();
    if (Object.hasOwn(PRESET_CONTEXTS, key)) return key.toUpperCase();
    return String(value || '');
  }
  function presetContextsFor(model) {
    const values = [...Object.keys(PRESET_CONTEXTS)];
    const declared = Number(model?.context);
    if (Number.isFinite(declared) && declared > 0 && !Object.values(PRESET_CONTEXTS).includes(declared)) {
      values.push(String(declared));
    }
    return values;
  }
  // Mirrors the engine's short_name(): keep Magpie's full "model · provider"
  // label and only strip a trailing " · <id>" left by older catalogues, so the
  // quick-fill default matches what an empty display-name input shows.
  function defaultModelLabel(model) {
    const id = String(model?.id || '');
    const name = String(model?.name || '').trim() || id;
    const suffix = id ? ` · ${id}` : '';
    const stripped = suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length).trim() : '';
    return stripped || name;
  }
  const AGENT_REVIEW_BUDGETS = Object.freeze({
    economy: '省（约 50K）',
    standard: '标准（约 100K）',
    deep: '深入（约 200K）'
  });
  // Keep in sync with lib/bridge-settings.js (AUTO_REVIEW_TIMEOUT_*).
  const AUTO_REVIEW_TIMEOUT_MIN = 5;
  const AUTO_REVIEW_TIMEOUT_MAX = 120;
  // Keep verbatim in sync with REVIEW_INSTRUCTIONS in the engine
  // (server/src/api/cursor/bugbot.rs); it is only used to seed the editor and
  // to recognise "unchanged default".
  const DEFAULT_AGENT_REVIEW_INSTRUCTIONS = `You are a senior code reviewer. Review the provided git diff for real defects: correctness bugs, security issues, resource leaks, race conditions, broken error handling, and violations of the surrounding code's contracts.

You work in rounds and reply with exactly one JSON object per round:
- To inspect the repository (read-only): {"action":"tool","tool":"read|grep|ls","path":"relative/path","pattern":"regex","glob":"*.rs"}
  Use it only when the diff and context files are not enough. Prefer read on files that appear in the diff.
- To finish: {"action":"final","summary":"one sentence summary","issues":[{"title":"short title","description":"what is wrong and why it matters","severity":"high|medium|low","category":"correctness|security|performance|reliability|other","confidence":0.0,"file":"relative path","start_line":1,"end_line":1}]}

Rules:
- Only report issues you can point at in the diff, the context files, or a tool result.
- Do not report style preferences, naming, formatting, or speculative concerns.
- Prefer a few high-confidence findings over many weak ones.
- Use an empty issues array when you find nothing. Do not wrap the JSON in markdown fences.`;
  const AGENT_REVIEW_INSTRUCTIONS_LIMIT = 16000;
  // Remote control AI helper prompts (优化提示词 / 生成提交信息). The built-in
  // defaults are supplied by the control server (`settings.promptDefaults`) so
  // this file never duplicates them; an empty saved value means "use default".
  const AI_ASSIST_INSTRUCTIONS_LIMIT = 16000;
  let aiAssistPromptDefaults = null;

  // Two different locks: `busy` is this page's own request, `serverBusy` is
  // the control server's exclusive job. The server lock is authoritative and
  // survives reloads and other panels, so both disable the same controls.
  // `cleanupJob` tracks a detached cleanup whose HTTP request already ended;
  // it keeps this page locked while the worker reports progress.
  let busy = null;
  let serverBusy = null;
  let cleanupJob = null;
  let activeJob = null;
  let jobPollTimer = null;
  let jobReportedKey = '';
  let updatePollTimer = null;
  let updatePollFailures = 0;
  const CLEANUP_SEEN = 'cursor-bridge.cleanupSeen';

  function isBusy() {
    return !!(busy || serverBusy || cleanupJob || activeJob);
  }

  const CLEANUP_PHASES = {
    starting: '正在启动清理',
    stopping: '正在暂停桥接',
    cleaning: '正在清理数据',
    backup: '正在备份数据库',
    deleting: '正在删除数据',
    vacuum: '正在压缩数据库',
    check: '正在校验数据库',
    restarting: '正在重启桥接',
    done: '清理完成',
    failed: '清理失败'
  };

  function cleanupPhaseText(phase) {
    return CLEANUP_PHASES[phase] || (phase ? `正在执行 ${phase}` : '正在清理');
  }

  function cleanupElapsed(startedAt) {
    const from = Number.isFinite(startedAt) ? startedAt : Date.now();
    const total = Math.max(0, Math.round((Date.now() - from) / 1000));
    const minutes = Math.floor(total / 60);
    return minutes ? `${minutes} 分 ${total % 60} 秒` : `${total} 秒`;
  }
  let serviceSupported = true;
  let settingsFilled = false;
  let httpProtocolDirty = false;
  let executionDirty = false;
  let executionServiceData = null;
  let executionServiceLoading = false;
  let executionServiceBusy = '';
  let executionTunnelData = null;
  // After a tunnel-field edit, background status refreshes must not overwrite
  // the form with slightly older saved values while the save is in flight.
  let executionTunnelFormDirtyUntil = 0;
  // The notify form saves through its own button, so background refreshes
  // leave its inputs alone once the user has typed into them.
  let executionNotifyDirty = false;
  let hostLabelDirty = false;
  let executionTunnelBusy = '';
  let executionTunnelInstallTimer = null;
  let executionTunnelPoll = null;
  let htmlPreviewTunnelData = null;
  // Same dirty window as the execution tunnel: a field edit saves in place and
  // the 4s status poll must not overwrite the input mid-save.
  let htmlPreviewTunnelFormDirtyUntil = 0;
  let htmlPreviewTunnelBusy = '';
  let htmlPreviewTunnelInstallTimer = null;
  let executionKeyPanelOpen = false;
  let executionRevealKeys = new Set();
  // Secret-free TOTP binding status per connection key ({keyId: {bound,
  // boundAt, recoveryRemaining, pending}}); comes from the overview snapshot
  // and from every /api/execution-totp response. Secrets never live here.
  let executionTotpState = {};
  let executionTotpEntry = null;
  // Dialog lifecycle guards: a request generation (stale responses are
  // dropped), the pending cancel (the next begin waits for it so the server
  // sees cancel → begin in order), and a busy flag so closing / Esc / Enter
  // cannot race an in-flight confirm that is about to reveal recovery codes.
  let executionTotpSeq = 0;
  let executionTotpCancelInFlight = Promise.resolve();
  let executionTotpBusy = false;
  let modelNamesFilled = false;
  let modelNamesLoading = false;
  let modelNamesRetryAt = 0;
  let dragRow = null;
  let dragSnapshot = null;
  let pollTimer = null;
  let lastOverview = null;
  let dbData = null;
  let dbOccupancy = null;
  let dbLoading = false;
  let agentModels = {at: 0, models: null, connected: null};
  let pendingClean = null;
  let cleaning = false;
  let agentCli = {at: 0, data: null, loading: false};
  let remoteSsh = {at: 0, data: null, loading: false};
  let grokCli = {at: 0, data: null, loading: false};

  // The console runs in the same sandboxed frame Magpie opened for the plugin
  // page: console-page.js navigates that frame here, and Magpie keeps posting
  // {magpie:1, event:"theme"} to the frame on every appearance change (the
  // frame's window is the same across navigations). Those pushes and the
  // host's "theme" query apply live, without a reload, so expanded panels and
  // unsaved edits survive a switch; asking the host on load also keeps 刷新页面
  // from depending on query parameters written at the first navigation.
  const urlTheme = (() => {
    const value = new URLSearchParams(location.search).get('theme');
    return value === 'dark' || value === 'light' ? value : null;
  })();
  let appliedTokens = new Set();
  let hostThemeSource = null;
  let hostConnected = false;
  let themeRequestSeq = 0;
  const themeRequests = new Set();

  function applyTokens(tokens) {
    const root = document.documentElement;
    const next = tokens && typeof tokens === 'object' && !Array.isArray(tokens) ? tokens : {};
    for (const key of appliedTokens) {
      if (!(key in next)) root.style.removeProperty(`--magpie-${key}`);
    }
    const kept = new Set();
    for (const [key, value] of Object.entries(next)) {
      const text = String(value ?? '').trim();
      if (!text) {
        root.style.removeProperty(`--magpie-${key}`);
        continue;
      }
      root.style.setProperty(`--magpie-${key}`, text);
      kept.add(key);
    }
    appliedTokens = kept;
  }

  function paintTheme(dark, tokens) {
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    // Match Magpie's own bridge: native controls and the frame's canvas follow
    // the window's appearance instead of a white sheet in dark.
    root.style.colorScheme = dark ? 'dark' : 'light only';
    applyTokens(tokens);
  }

  function encodeTokens(tokens) {
    try { return btoa(unescape(encodeURIComponent(JSON.stringify(tokens)))); }
    catch { return ''; }
  }

  function rememberThemeInUrl(dark, tokens) {
    try {
      const url = new URL(location.href);
      url.searchParams.set('theme', dark ? 'dark' : 'light');
      const raw = encodeTokens(tokens);
      if (raw) url.searchParams.set('tokens', raw);
      else url.searchParams.delete('tokens');
      history.replaceState(history.state, '', url.href);
    } catch { /* history is optional in the sandboxed frame */ }
  }

  function applyHostTheme(theme) {
    if (!theme || typeof theme !== 'object') return;
    const dark = typeof theme.dark === 'boolean'
      ? theme.dark
      : document.documentElement.dataset.theme === 'dark';
    const tokens = theme.tokens && typeof theme.tokens === 'object' && !Array.isArray(theme.tokens)
      ? theme.tokens
      : {};
    hostConnected = true;
    paintTheme(dark, tokens);
    rememberThemeInUrl(dark, tokens);
  }

  function requestHostTheme() {
    if (!hostThemeSource) return;
    const id = ++themeRequestSeq;
    themeRequests.add(id);
    try { hostThemeSource.postMessage({magpie: 1, id, method: 'theme'}, '*'); }
    catch { themeRequests.delete(id); }
  }

  function applyTheme() {
    const params = new URLSearchParams(location.search);
    let tokens = null;
    const raw = params.get('tokens');
    if (raw) {
      try {
        const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
        tokens = JSON.parse(new TextDecoder().decode(bytes));
      } catch { /* keep the built-in palette */ }
    }
    const dark = urlTheme ? urlTheme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    paintTheme(dark, tokens);

    try {
      if (window.parent !== window) hostThemeSource = window.parent;
    } catch { /* no parent channel */ }
    if (hostThemeSource) {
      addEventListener('message', (event) => {
        if (event.source !== hostThemeSource) return;
        const message = event.data;
        if (!message || typeof message !== 'object' || message.magpie !== 1) return;
        if (message.event === 'theme') {
          // A later push is fresher than any query reply still in flight.
          themeRequests.clear();
          applyHostTheme(message.data);
          return;
        }
        if (message.id === undefined || !themeRequests.has(message.id)) return;
        themeRequests.delete(message.id);
        if (!message.error) applyHostTheme(message.result);
      });
      requestHostTheme();
      addEventListener('pageshow', requestHostTheme);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') requestHostTheme();
      });
    }
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener?.('change', (event) => {
      // Only when neither the URL nor the host has told us a theme: a
      // standalone browser open (no query parameters) follows the OS.
      if (hostConnected || urlTheme) return;
      paintTheme(event.matches, null);
    });
  }

  // The token is minted once per control-service process (see
  // control/server.js) and inlined into the HTML only. When Magpie restarts
  // the plugin host, rebinds the port, or the plugin is reloaded, a console
  // page that is already open keeps the old token and every /api call is
  // refused with 403 「控制口令无效」. Reloading the page fetches the HTML —
  // and with it the current token — again. A short cooldown keeps a second
  // 403 (e.g. a proxy in between) from looping reloads forever.
  const RELOAD_MARK = 'bridge-token-reload-at';
  const RELOAD_COOLDOWN = 15000;

  function reloadForStaleToken() {
    const now = Date.now();
    let last = 0;
    try { last = Number(sessionStorage.getItem(RELOAD_MARK)) || 0; } catch { /* storage is optional */ }
    if (now - last < RELOAD_COOLDOWN) return false;
    try { sessionStorage.setItem(RELOAD_MARK, String(now)); } catch { /* storage is optional */ }
    location.reload();
    return true;
  }

  async function api(pathname, {method = 'GET', body} = {}) {
    const response = await fetch(apiPath(pathname), {
      method,
      headers: {'content-type': 'application/json', [tokenHeader]: TOKEN},
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store'
    });
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok || !data || data.ok === false) {
      const stale = response.status === 403 && data?.error === '控制口令无效';
      if (stale && reloadForStaleToken()) {
        // The page is about to be replaced; hold the caller instead of
        // flashing a failure the user cannot act on.
        return new Promise(() => {});
      }
      const error = new Error(stale
        ? '控制口令已过期：请点击「刷新页面」重新加载控制台'
        : (data?.error || `HTTP ${response.status}`));
      error.stale = stale;
      // A 409 busy response is not a failure to alarm about: callers use the
      // structured lock info to explain what is running and when to retry.
      error.status = response.status;
      error.code = data?.code || null;
      error.payload = data;
      throw error;
    }
    return data;
  }

  function timeText(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function shorten(value, most = 44) {
    const text = String(value || '');
    return text.length > most ? `…${text.slice(-(most - 1))}` : text;
  }

  // The overview shows endpoints as 127.0.0.1:58160; the full URL stays in
  // the hover title so the grid never truncates "http://..." mid-address.
  function endpointText(value) {
    return String(value || '').replace(/^https?:\/\//, '') || '—';
  }

  // The release directory is .../releases/0.2.85-TvWzm4; only the basename
  // changes between installs. The absolute path stays in the hover title.
  function releaseName(value) {
    return String(value || '').split(/[\\/]/).filter(Boolean).pop() || '';
  }

  function uptimeText(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (total < 60) return `${total} 秒`;
    if (total < 3600) return `${Math.floor(total / 60)} 分钟`;
    const hours = Math.floor(total / 3600);
    // One column fits "PID 92888 · 2 小时"; minute precision stays in the tooltip.
    if (hours < 24) return `${hours} 小时`;
    return `${Math.floor(hours / 24)} 天`;
  }

  // Never surface the account name in the console: every absolute path from
  // the server is shown with its home directory collapsed to "~".
  function prettyPath(value) {
    return String(value || '')
      .replace(/^\/(?:Users|home)\/[^/\s]+\//, '~/')
      .replace(/^[A-Za-z]:\\Users\\[^\\\s]+\\/i, '~\\');
  }

  function prettyText(value) {
    return String(value || '')
      .replace(/\/(?:Users|home)\/[^/\s]+\//g, '~/')
      .replace(/[A-Za-z]:\\Users\\[^\\\s]+\\/gi, '~\\');
  }

  function bytes(value) {
    if (!Number.isFinite(value)) return '—';
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function progressText(progress) {
    if (!progress) return '';
    const bytesText = Number.isFinite(progress.bytes) ? bytes(progress.bytes) : '';
    const totalText = Number.isFinite(progress.total) && progress.total > 0 ? bytes(progress.total) : '';
    if (Number.isFinite(progress.percent)) {
      const detail = bytesText ? `（${bytesText}${totalText ? ` / ${totalText}` : ''}）` : '';
      return `引擎下载 ${progress.percent}%${detail}`;
    }
    return bytesText ? `已下载 ${bytesText}` : '';
  }

  function setBusy(value) {
    const locked = !!(value || isBusy());
    for (const id of ['start', 'stop', 'status', 'restart', 'forceReset', 'agentConnect', 'agentReconnect', 'engineImport', 'certInstall', 'saveModelNames', 'updateRun']) {
      if ($(id)) $(id).disabled = locked;
    }
    for (const button of document.querySelectorAll('.row-save')) button.disabled = locked;
    if (!serviceSupported) {
      $('start').disabled = true;
      $('restart').disabled = true;
    }
    $('busy').hidden = !locked;
    const progress = progressText(serverBusy?.progress);
    if (!locked) {
      $('busy').textContent = '';
    } else if (serverBusy && !busy) {
      $('busy').textContent = serverBusy.label === '数据库清理'
        ? `正在执行「数据库清理」${serverBusy.phase ? ` · ${cleanupPhaseText(serverBusy.phase)}` : ''} · 已耗时 ${cleanupElapsed(Date.now() - (serverBusy.elapsedMs || 0))}…`
        : `正在执行「${serverBusy.label}」${progress ? ` · ${progress}` : ''}，请稍候…`;
    } else {
      $('busy').textContent = progress ? `执行中 · ${progress}，请稍候…` : '执行中，请稍候…';
    }
    updateDbControls();
  }

  function numberText(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
  }

  function dbTable(headers, rows) {
    const table = document.createElement('table');
    table.className = 'db-table';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const text of headers) {
      const th = document.createElement('th');
      th.textContent = text;
      headRow.append(th);
    }
    head.append(headRow);
    const body = document.createElement('tbody');
    for (const cells of rows) {
      const row = document.createElement('tr');
      for (const cell of cells) {
        const td = document.createElement('td');
        if (cell && typeof cell === 'object') {
          td.textContent = String(cell.text ?? '');
          if (cell.mono) td.className = 'mono';
          if (cell.title) td.title = cell.title;
        } else {
          td.textContent = String(cell ?? '');
        }
        row.append(td);
      }
      body.append(row);
    }
    table.append(head, body);
    return table;
  }

  function updateDbControls() {
    const unavailable = dbLoading || isBusy() || !dbData?.exists;
    const locked = cleaning || !!cleanupJob;
    for (const button of document.querySelectorAll('[data-clean]')) button.disabled = unavailable;
    if ($('dbRefresh')) $('dbRefresh').disabled = dbLoading || isBusy();
    if ($('dbDeep')) $('dbDeep').disabled = dbLoading || isBusy();
    if ($('cleanDays')) $('cleanDays').disabled = locked;
    if ($('dbVacuum')) $('dbVacuum').disabled = locked;
    if ($('dbBackup')) $('dbBackup').disabled = locked;
    if ($('dbConfirmType')) $('dbConfirmType').disabled = locked;
    if ($('dbConfirmGo')) {
      $('dbConfirmGo').disabled = locked || !pendingClean
        || (pendingClean.scope === 'all' && $('dbConfirmType').value.trim() !== '清空全部');
    }
    if ($('dbConfirmCancel')) $('dbConfirmCancel').disabled = locked;
  }

  function notice(message, kind = 'ok') {
    const box = $('notice');
    delete box.dataset.auto;
    if (!message) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    box.dataset.kind = kind;
    box.textContent = message;
    // 成功提示是几秒后自动消失的胶囊：连续两条提示时把动画拨回起点，让后一条也完整显示
    for (const animation of box.getAnimations?.() || []) { animation.currentTime = 0; animation.play(); }
  }

  // Request formats feed the engine's model hash, so a format change retires
  // the old model id. A dialog is used instead of the toast because the next
  // step (refresh Cursor's model list and pick again) is easy to miss.
  function showEndpointSavedDialog() {
    const dialog = $('modelEndpointDialog');
    if (dialog && !dialog.open) dialog.showModal();
  }

  async function loadAgentModels({force = false} = {}) {
    if (!force && agentModels.models && Date.now() - agentModels.at < 30000) return;
    $('agentHint').textContent = '正在读取 Magpie 模型目录…';
    try {
      const data = await api('/api/agent/models');
      const select = $('agentModel');
      const previous = select.value;
      select.replaceChildren(...data.models.map((model) => new Option(model.name || model.id, model.id)));
      const blank = lastOverview?.connection?.blank === true;
      const lastModel = lastOverview?.lastModel || null;
      if (data.current) select.value = data.current;
      else if (previous) select.value = previous;
      else if (blank && lastModel && data.models.some((model) => model.id === lastModel)) select.value = lastModel;
      agentModels = {at: Date.now(), models: data.models, connected: Array.isArray(data.connected) ? data.connected : null};
      $('agentHint').textContent = blank
        ? `Magpie 连接配置为空（connection.json 为空对象）；请在 Magpie → Agents 重新选择模型${lastModel ? '，或点「重连上次模型」' : ''}`
        : (data.models.length
          ? '连接后模型会自动同步到 Grok Build 菜单'
          : 'Magpie 里还没有可用的模型；可在 Magpie 添加供应商或模型后再连接');
    } catch (error) {
      agentModels = {at: 0, models: null, connected: null};
      $('agentHint').textContent = `读取模型失败：${error.message}`;
    }
  }

  async function connectAgent(modelOverride) {
    if (isBusy()) return;
    const model = typeof modelOverride === 'string' && modelOverride ? modelOverride : $('agentModel').value;
    if (!model) {
      notice('请先选择一个模型', 'warning');
      return;
    }
    busy = '连接模型';
    setBusy(true);
    $('agentHint').textContent = '正在通过 Magpie 连接模型…';
    try {
      const result = await api('/api/agent/connect', {method: 'POST', body: {model}});
      if (result.overview) render(result.overview);
      notice('已连接模型，模型会自动同步到 Grok Build 菜单；重启 Grok Build 后代理设置生效。', 'ok');
      $('agentHint').textContent = '';
      agentModels = {at: 0, models: null, connected: null};
    } catch (error) {
      $('agentHint').textContent = `连接失败：${error.message}`;
      notice(`连接失败：${error.message}`, 'error');
    } finally {
      busy = null;
      setBusy(false);
      loadStatus({quiet: true});
    }
  }

  function item(label, value, {mono = false, tone = '', title = ''} = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'item';
    const key = document.createElement('span');
    key.className = 'k';
    key.textContent = label;
    const val = document.createElement('span');
    val.className = `v${mono ? ' mono' : ''}${tone ? ` ${tone}` : ''}`;
    val.textContent = value;
    if (title) val.title = title;
    wrap.append(key, val);
    return wrap;
  }

  // The overview carries twenty-ish fields now; one flat list turned into a
  // wall of numbers. It stays a single .grid card: each row has its section
  // head in the first column and the fields in a subgrid spanning the rest,
  // so narrow panels wrap fields under the field columns, not under the head.
  function overviewSection(title, entries) {
    const row = document.createElement('div');
    row.className = 'overview-row';
    const head = document.createElement('div');
    head.className = 'overview-section-head';
    head.textContent = title;
    const items = document.createElement('div');
    items.className = 'overview-section-items';
    items.append(...entries);
    row.append(head, items);
    return row;
  }

  // The CLI cards follow the settings-card layout: a short label with a "?"
  // tip, and a read-only value. Long explanations live in the tip so the two
  // cards stay scannable and the buttons keep the visual weight.
  function statusItem(label, value, {mono = false, tone = '', tip = ''} = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'setting';
    const key = document.createElement('span');
    key.className = 'label';
    key.append(document.createTextNode(label));
    if (tip) {
      const mark = document.createElement('span');
      mark.className = 'tip';
      mark.setAttribute('role', 'button');
      mark.tabIndex = 0;
      mark.setAttribute('aria-label', `${label}说明`);
      mark.dataset.tip = tip;
      mark.textContent = '?';
      key.append(mark);
    }
    const val = document.createElement('span');
    val.className = `field-value${mono ? ' mono' : ''}${tone ? ` ${tone}` : ''}`;
    val.textContent = value;
    wrap.append(key, val);
    return wrap;
  }

  function render(overview, {quiet = false} = {}) {
    lastOverview = overview;
    if (overview.executionTotp?.keys) executionTotpState = overview.executionTotp.keys;
    if (overview.host) renderHostIdentity(overview.host);
    const runtime = overview.runtime;
    const state = STATES[runtime?.state] || {label: runtime?.state || '未运行', kind: 'idle'};
    $('dot').dataset.state = state.kind === 'idle' ? 'unknown' : state.kind;
    $('port').textContent = PORT;
    const model = runtime?.model || overview.connection?.model || '';
    const models = runtime?.models ?? overview.connection?.models ?? 0;
    $('stateText').textContent = runtime
      ? `${state.label}${model ? ` · ${model}` : ''}${models ? ` · ${models} 个模型` : ''}`
      : (overview.autoSetup?.state === 'running'
        ? '正在自动初始化…'
        : (overview.connection?.exists ? '后台未运行' : '尚未连接'));

    // A missing connection is normal right after install: without provider
    // models the engine runs in standby (等待模型), and connecting a model later
    // syncs it into the menu without pressing 启动.
    const needsModel = overview.serviceSupported !== false && (!overview.connection?.exists || !overview.connection?.enabled);
    $('agentCard').hidden = !needsModel;
    if (needsModel) loadAgentModels();
    const lastModel = overview.lastModel || null;
    const reconnect = $('agentReconnect');
    if (reconnect) {
      reconnect.hidden = !(needsModel && lastModel);
      reconnect.dataset.model = lastModel || '';
      const label = $('agentReconnectModel');
      if (label) label.textContent = lastModel || '';
    }

    const autoSetup = overview.autoSetup;
    const download = overview.engineDownload;
    const progress = download && !download.failed ? progressText(download) : '';
    const packageVersion = overview.packageVersion || null;
    const installedVersion = overview.version || overview.installation?.version || null;
    const upgradePending = typeof overview.upgradePending === 'boolean'
      ? overview.upgradePending
      : (!!packageVersion && packageVersion !== installedVersion);
    const consoleStale = overview.consoleStale === true;
    const engineVersion = overview.engine?.version || null;
    const targetEngineVersion = overview.targetEngineVersion || overview.engine?.targetVersion || null;
    const engineText = engineVersion
      ? `${engineVersion}${targetEngineVersion && targetEngineVersion !== engineVersion ? ` → ${targetEngineVersion}` : ''}`
      : (targetEngineVersion ? `— → ${targetEngineVersion}` : '—');
    const upgradeSummary = `插件包 v${packageVersion || '未知'}，已安装后台 v${installedVersion || '未安装'}，引擎 ${engineVersion || '—'}${targetEngineVersion && targetEngineVersion !== engineVersion ? ` → ${targetEngineVersion}` : ''}`;
    const certFailureHint = /证书|信任|certutil/i.test(String(autoSetup?.error || ''))
      ? '；若提示证书未受信任，可点「安装证书」单独重试，或按提示手动导入证书'
      : '';
    const autoText = autoSetup?.state === 'running'
      ? `正在自动初始化桥接后台（v${packageVersion || autoSetup.version || '…'}）${progress ? ` · ${progress}` : ''}…`
      : (autoSetup?.state === 'failed'
        ? `后台初始化失败（升级未完成：${upgradeSummary}）：${autoSetup.error || '未知错误'}。恢复步骤：检查网络或代理后点「启动」重试；或点「手动导入引擎」选择已下载的 Release 资产；也可把引擎文件放到 CURSOR_BRIDGE_ENGINE_ASSET_DIR 目录后重试${certFailureHint}。`
        : '');
    const connectionBlank = overview.connection?.blank === true;
    const jobRunning = overview.installJob?.state === 'running';
    const warning = runtime?.warning || runtime?.reason || '';
    if (warning) notice(warning, runtime?.state === 'error' ? 'error' : 'warning');
    else if (autoText) {
      notice(autoText, autoSetup.state === 'failed' ? 'error' : 'info');
      $('notice').dataset.auto = autoSetup.state;
    } else if (consoleStale && !jobRunning) {
      notice(`控制台来自较旧的插件副本（v${packageVersion || '未知'}），后台已安装 v${installedVersion || '未知'}；重启 Magpie 可刷新控制台，控制台操作会优先使用已安装的较新源码。`, 'warning');
    } else if (upgradePending && !jobRunning) {
      notice(`升级未完成：${upgradeSummary}。请点「启动」重试，或点「手动导入引擎」选择已下载的 Release 资产。`, 'warning');
    } else if (connectionBlank) {
      notice(`Magpie 连接配置为空（connection.json 为空对象）：请在 Magpie → Agents 重新选择模型${lastModel ? '，或点「重连上次模型」' : ''}。`, 'warning');
    } else if (!quiet || $('notice').dataset.kind === 'warning' || $('notice').dataset.auto) notice('');

    const importButton = $('engineImport');
    if (importButton) importButton.hidden = !(upgradePending || autoSetup?.state === 'failed' || overview.engineDownload?.failed === true);
    const certButton = $('certInstall');
    if (certButton) {
      certButton.hidden = (overview.platform || '') !== 'win32';
      certButton.disabled = isBusy();
    }
    const installLog = $('installLog');
    if (installLog) {
      const logText = autoSetup?.state === 'failed' && autoSetup.logTail ? autoSetup.logTail : '';
      installLog.hidden = !logText;
      if (logText) $('installLogText').textContent = prettyText(logText);
    }

    serviceSupported = overview.serviceSupported !== false;
    for (const id of ['start', 'restart']) {
      $(id).disabled = isBusy() || !serviceSupported;
      $(id).title = serviceSupported ? '' : '当前平台暂不支持自动安装后台服务';
    }
    const active = !!overview.supervisor?.alive || !!overview.engine?.alive;
    $('stop').disabled = isBusy() || !serviceSupported || !active;
    $('stop').title = active ? '停止后台并还原 Grok Build 代理' : '后台未运行';

    const configuredMode = runtime?.mode || overview.settings?.values?.runMode || 'default';
    const engineMode = runtime?.engineMode || null;
    const switching = engineMode && engineMode !== configuredMode;
    const engineModeText = MODES[engineMode || configuredMode] || configuredMode;
    // null means no engine is running yet; the flag is only known once it starts.
    const engineOfficialModels = runtime?.engineOfficialModels ?? null;
    // The catalogue mode is applied by restarting the engine, so show the
    // pending state while the saved value and the running engine disagree.
    const configuredOfficialModels = overview.settings?.values?.showOfficialModels;
    const officialSwitching = engineOfficialModels !== null
      && typeof configuredOfficialModels === 'boolean'
      && engineOfficialModels !== configuredOfficialModels;
    const officialModelsText = engineOfficialModels === null
      ? '—'
      : `${engineOfficialModels ? '官方 + Magpie' : '仅 Magpie'}${officialSwitching ? ' · 切换中' : ''}`;
    // A background process started by an older plugin build ignores settings
    // fields it does not know about. Make that visible instead of letting a
    // save look applied when the running supervisor cannot see it.
    const runtimeVersion = runtime?.version || null;
    const versionMismatch = !!(installedVersion && runtimeVersion && runtimeVersion !== installedVersion);
    const versionText = installedVersion || '—';
    const databaseText = engineMode === 'lite'
      ? '内存 · 不落盘'
      : (overview.database ? `${bytes(overview.database.size)} · bridge.db` : '未创建');
    const retention = overview.retention;
    const retentionTitle = !retention
      ? '尚未运行'
      : (retention.error
        ? `上次失败 · ${shorten(retention.error)}`
        : `上次 ${timeText(retention.at)} · 调用 ${numberText(retention.calls)} / 会话 ${numberText(retention.sessions)}`);
    const retentionText = retention && !retention.error ? timeText(retention.at) : '—';
    const cursor = overview.cursor;
    const cursorText = cursor?.version
      ? `${cursor.version}${cursor.tested ? ' · 已实测' : ' · 未验证'}`
      : '未检测到';
    // Cursor's Agent Host log tells why it picked HTTP/1.1 or HTTP/2; without
    // it the console would have to guess whether the proxy settings or Cursor
    // itself forced the downgrade.
    const network = overview.cursorNetwork;
    const configuredProtocol = overview.settings?.values?.httpProtocol || 'auto';
    const configuredProtocolLabel = HTTP_PROTOCOLS[configuredProtocol] || configuredProtocol;
    const expectedProtocol = configuredProtocol === 'http1.1' ? 'http1_sse'
      : configuredProtocol === 'http1.0' ? 'http1_poll'
      : configuredProtocol === 'http2' ? 'http2'
      : null;
    const protocolMismatch = !!(network && expectedProtocol && network.protocol && network.protocol !== expectedProtocol);
    const networkText = network?.label || '未检测到';
    const networkSource = network?.source ? `数据来源：${NETWORK_SOURCES[network.source] || network.source}` : '';
    const networkTitle = `${network?.detail
      || '尚未读到 Grok Build 的协议日志（支持 3.34+ 结构化日志、grok-agents daemon 日志与旧版 Agent Host 网络日志）；启动 Grok Build 并产生一次请求后，这里会显示实际协议与原因。'}`
      + ` 控制台「请求协议选择」：${configuredProtocolLabel}。${networkSource ? ` ${networkSource}。` : ''}`
      + (protocolMismatch ? ' 当前实际协议与所选协议不一致：桥接正在自动重载 Grok Build Agent Host 完成切换（约 2–4 秒）；若长时间未变化，请查看后台日志。' : '');

    const overviewRoot = $('overview');
    overviewRoot.replaceChildren(
      overviewSection('运行状态', [
        item('后台服务', overview.serviceSupported === false
          ? `当前平台（${overview.platform || '未知'}）不支持`
          : (overview.launchAgent?.registered ? (overview.launchAgent.state || '已加载') : '未加载'),
          {tone: overview.serviceSupported === false || !overview.launchAgent?.registered ? 'warn' : 'ok'}),
        item('后台监视器', overview.supervisor.alive
          ? `运行中 · PID ${overview.supervisor.pid}`
          : '未运行', {tone: overview.supervisor.alive ? 'ok' : 'warn'}),
        item('原生引擎', overview.engine.alive
          ? `运行中 · PID ${overview.engine.pid}`
          : (runtime?.state === 'error'
            ? '启动失败'
            : (runtime?.state === 'connected' || runtime?.state === 'standby'
              ? '启动中…'
              : (overview.supervisor?.alive ? '等待连接' : '未运行'))), {
          tone: overview.engine.alive ? 'ok' : (runtime?.state === 'error' || runtime?.state === 'connected' || runtime?.state === 'standby' ? 'warn' : ''),
          title: !overview.engine.alive && !overview.connection?.exists ? '无模型时引擎会以待机模式启动；配置并连接模型后自动生效' : ''
        }),
        item('控制服务', overview.control.uptime === undefined || overview.control.uptime === null
          ? `PID ${overview.control.pid}`
          : `PID ${overview.control.pid} · ${uptimeText(overview.control.uptime)}`, {
          mono: true,
          title: overview.control.uptime === undefined || overview.control.uptime === null
            ? `PID ${overview.control.pid}`
            : `PID ${overview.control.pid} · 已运行 ${uptimeText(overview.control.uptime)}`
        }),
        item('请求协议', networkText, {
          tone: network?.reason === 'client_session_fallback' || protocolMismatch ? 'warn' : '',
          title: networkTitle
        }),
        item('状态更新', timeText(runtime?.updated))
      ]),
      overviewSection('连接与模型', [
        item('当前模型', model || '—', {title: model || ''}),
        item('模型数', models ? String(models) : '—'),
        item('模型目录', officialModelsText, {tone: officialSwitching ? 'warn' : (engineOfficialModels ? 'ok' : '')}),
        item('运行模式', `${engineModeText}${switching ? ' · 切换中' : ''}`, {tone: switching ? 'warn' : ''}),
        item('Grok Build', cursorText, {tone: cursor?.version && !cursor.tested ? 'warn' : '', title: cursor?.hint || ''}),
        item('代理端口', endpointText(runtime?.proxy), {mono: true, title: runtime?.proxy || ''}),
        item('后端端口', endpointText(runtime?.backend), {mono: true, title: runtime?.backend || ''})
      ]),
      overviewSection('版本与环境', [
        item('插件包', packageVersion || '—', {
          mono: true,
          title: packageVersion ? '当前加载的插件包版本（version.js / package.json）' : ''
        }),
        item('已安装后台', `${versionText}${upgradePending ? ' · 升级未完成' : ''}${versionMismatch ? ` · 运行中 ${runtimeVersion}` : ''}`, {
          mono: true,
          tone: upgradePending || versionMismatch ? 'warn' : '',
          title: upgradePending
            ? `插件包为 v${packageVersion || '未知'}，已安装后台仍为 v${installedVersion || '未安装'}；请点「启动」重试，或「手动导入引擎」。`
            : (versionMismatch ? '后台进程仍在运行旧版本：重启后台后，新参数才会生效' : '')
        }),
        item('引擎版本', engineVersion
          ? `${engineVersion}${targetEngineVersion && targetEngineVersion !== engineVersion ? ` → ${targetEngineVersion}` : ''}`
          : (targetEngineVersion ? `— → ${targetEngineVersion}` : '—'), {
          mono: true,
          tone: targetEngineVersion && engineVersion && targetEngineVersion !== engineVersion ? 'warn' : '',
          title: engineVersion
            ? '随当前安装发布的底层原生引擎版本（integrity.json 的 engineVersion）；箭头后为插件包要求的目标版本'
            : ''
        }),
        item('release', overview.installation?.release
          ? (releaseName(overview.installation.release) || shorten(prettyPath(overview.installation.release)))
          : '—', {mono: true, title: prettyPath(overview.installation?.release || '')}),
        item('数据库', databaseText, {tone: engineMode === 'lite' ? 'ok' : ''}),
        item('自动清理', retentionText, {tone: retention?.error ? 'warn' : '', title: retentionTitle}),
        item('安装时间', timeText(overview.installation?.installed))
      ])
    );

    const savedSettings = overview.settings?.values;
    aiAssistPromptDefaultsFrom(overview.settings);
    if (!settingsFilled && savedSettings) {
      fillSettings(savedSettings);
      settingsFilled = true;
    } else if (savedSettings?.httpProtocol !== undefined && !httpProtocolDirty) {
      // A protocol switch made inside Grok Build is adopted into
      // bridge-settings.json by the supervisor; mirror it unless the user is
      // mid-edit on this select.
      const select = $('httpProtocol');
      if (select && select.value !== savedSettings.httpProtocol) select.value = savedSettings.httpProtocol;
    }
    renderSettingsState();
    applyExecutionSettings(savedSettings);
    // The card is collapsed by default; only load the catalogue once opened.
    if ($('modelNamesCard')?.open && !modelNamesFilled) loadModelNames(overview);
  }

  function fillSettings(values) {
    if (values?.runMode !== undefined) $('runMode').value = values.runMode;
    if (values?.subagentMode !== undefined) $('subagentMode').value = values.subagentMode;
    if (values?.httpProtocol !== undefined) $('httpProtocol').value = values.httpProtocol;
    if (values?.orcaTakeover !== undefined) $('orcaTakeover').value = values.orcaTakeover;
    if (values?.showOfficialModels !== undefined) $('showOfficialModels').value = values.showOfficialModels ? 'on' : 'off';
    fillAgentReview(values?.agentReview);
    fillAutoReview(values?.autoReview);
    fillAiAssist(values?.aiAssist);
    for (const key of ['refreshSeconds', 'gatewayGraceSeconds', 'logLimitMB', 'logsMaxMB', 'diagnosticsKeep', 'diagnosticsMaxMB', 'databaseSoftLimitMB', 'tracesRetentionDays', 'sessionsRetentionDays']) {
      if (values?.[key] !== undefined) $(key).value = values[key];
    }
  }

  // 远程控制 card: the page itself runs on a separate service
  // (control/execution-server.js, bound to 0.0.0.0 by default for LAN access);
  // the console stores the connection keys, tunnel provider and port, and
  // opens the configured target. Links and QR codes stay plain — the gate
  // asks for the connection key or the dynamic code in an input box.
  function executionValues(values) {
    const rawPort = Number(values?.executionPort);
    const port = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 3590;
    const remote = typeof values?.executionRemoteUrl === 'string' ? values.executionRemoteUrl.trim() : '';
    const keys = Array.isArray(values?.executionAccessKeys) ? values.executionAccessKeys : [];
    const required = values?.executionAccessRequired === true;
    const enabled = keys.filter((entry) => entry && entry.enabled === true);
    const defaultKey = required ? (enabled.find((entry) => entry.id === values?.executionDefaultKeyId) || enabled[0] || null) : null;
    const tunnelOn = values?.executionTunnel === 'on';
    const provider = ['quick', 'named-token', 'named-config'].includes(values?.executionTunnelProvider) ? values.executionTunnelProvider : 'quick';
    const hostname = typeof values?.executionTunnelHostname === 'string' ? values.executionTunnelHostname : '';
    const configPath = typeof values?.executionTunnelConfigPath === 'string' ? values.executionTunnelConfigPath : '';
    const notifyEmail = values?.executionNotifyEmail === 'on';
    const notifySmtpHost = typeof values?.executionNotifySmtpHost === 'string' ? values.executionNotifySmtpHost : '';
    const rawNotifyPort = Number(values?.executionNotifySmtpPort);
    const notifySmtpPort = Number.isInteger(rawNotifyPort) && rawNotifyPort >= 1 && rawNotifyPort <= 65535 ? rawNotifyPort : 465;
    const notifySmtpUser = typeof values?.executionNotifySmtpUser === 'string' ? values.executionNotifySmtpUser : '';
    const notifyEmailTo = typeof values?.executionNotifyEmailTo === 'string' ? values.executionNotifyEmailTo : '';
    const htmlPreviewOn = values?.htmlPreviewTunnel === 'on';
    const htmlPreviewTunnelName = typeof values?.htmlPreviewTunnelName === 'string' ? values.htmlPreviewTunnelName : '';
    const htmlPreviewHostname = typeof values?.htmlPreviewHostname === 'string' ? values.htmlPreviewHostname : '';
    const rawHtmlPreviewPort = Number(values?.htmlPreviewPort);
    const htmlPreviewPort = Number.isInteger(rawHtmlPreviewPort) && rawHtmlPreviewPort >= 1024 && rawHtmlPreviewPort <= 65535 ? rawHtmlPreviewPort : 3591;
    return {port, remote, keys, required, enabled, defaultKey, tunnelOn, provider, hostname, configPath, notifyEmail, notifySmtpHost, notifySmtpPort, notifySmtpUser, notifyEmailTo, htmlPreviewOn, htmlPreviewTunnelName, htmlPreviewHostname, htmlPreviewPort};
  }

  function executionUrlValidHttps(value) {
    if (!value) return false;
    try { return new URL(value).protocol === 'https:'; } catch { return false; }
  }

  function applyExecutionSettings(values, {force = false} = {}) {
    const state = executionValues(values);
    const card = $('executionCard');
    const summary = $('executionState');
    if (summary) {
      let label = '';
      if (state.tunnelOn) label = '公网隧道已开启';
      else if (state.remote) label = '已配置公网入口';
      summary.textContent = label ? (card?.open ? label : `${label} · 展开编辑`) : '';
      summary.hidden = !summary.textContent;
    }
    const openButton = $('executionOpen');
    if (openButton) {
      openButton.title = state.remote
        ? `在浏览器打开远程控制页：${state.remote}`
        : `在浏览器打开远程控制页：http://127.0.0.1:${state.port}/`;
    }
    const localHint = $('executionLocalHint');
    if (localHint && executionServiceData && Number(executionServiceData.port) !== state.port) {
      localHint.textContent = `输入端口 ${state.port} 尚未生效：保存后点「重启服务」切换到新端口`;
    }
    if (force || !executionDirty) {
      const portInput = $('executionPort');
      if (portInput && (force || document.activeElement !== portInput)) portInput.value = String(state.port);
      if (force || document.activeElement !== $('executionRemoteUrl')) {
        const remoteInput = $('executionRemoteUrl');
        if (remoteInput) remoteInput.value = state.remote;
      }
      const remoteInput = $('executionRemoteUrl');
      if (remoteInput) remoteInput.disabled = state.tunnelOn;
      const tunnelFormProtected = !force && Date.now() < executionTunnelFormDirtyUntil;
      const providerSelect = $('executionTunnelProvider');
      if (!tunnelFormProtected && providerSelect && (force || document.activeElement !== providerSelect)) providerSelect.value = state.provider;
      const hostInput = $('executionTunnelHostname');
      if (!tunnelFormProtected && hostInput && (force || document.activeElement !== hostInput)) hostInput.value = state.hostname;
      const configInput = $('executionTunnelConfigPath');
      if (!tunnelFormProtected && configInput && (force || document.activeElement !== configInput)) configInput.value = state.configPath;
    }
    applyExecutionTunnelFields(values, {force});
    applyHtmlPreviewTunnelFields(values, {force});
    renderExecutionKeys(values);
    if (executionServiceData && $('executionCard')?.open) renderExecutionService(executionServiceData);
  }

  async function saveExecutionSettings({silent = false} = {}) {
    const hint = $('executionHint');
    const port = Number($('executionPort')?.value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      if (hint) hint.textContent = '服务端口需为 1024–65535 的整数';
      return false;
    }
    const current = lastOverview?.settings?.values || {};
    const tunnelOn = current.executionTunnel === 'on';
    const remote = tunnelOn ? '' : ($('executionRemoteUrl')?.value.trim() || '');
    if (remote && (!executionUrlValidHttps(remote) || remote.length > 500)) {
      if (hint) hint.textContent = '公网远程控制链接需为 https:// 开头的地址（≤500 字符）';
      return false;
    }
    const payload = {
      executionPort: port,
      executionTunnelProvider: $('executionTunnelProvider')?.value || 'quick',
      executionTunnelHostname: $('executionTunnelHostname')?.value.trim() || '',
      executionTunnelConfigPath: $('executionTunnelConfigPath')?.value.trim() || ''
    };
    if (!tunnelOn) payload.executionRemoteUrl = remote;
    const button = $('executionSave');
    if (button) button.disabled = true;
    try {
      const result = await api('/api/settings', {method: 'POST', body: payload});
      if (lastOverview?.settings) lastOverview.settings.values = result.settings;
      executionDirty = false;
      applyExecutionSettings(result.settings, {force: true});
      if (hint) hint.textContent = silent ? '' : '已保存；若服务正在运行，点「重启服务」切换到新端口';
      loadStatus({quiet: true});
      if ($('executionCard')?.open) { loadExecutionService({quiet: true}); loadExecutionTunnel({quiet: true}); }
      return true;
    } catch (error) {
      if (hint) hint.textContent = `保存失败：${error.message}`;
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function saveExecutionTunnelField(patch, hintNode = $('executionTunnelHint')) {
    const hint = hintNode;
    try {
      const result = await api('/api/settings', {method: 'POST', body: patch});
      if (lastOverview?.settings) lastOverview.settings.values = result.settings;
      executionTunnelFormDirtyUntil = 0;
      applyExecutionSettings(result.settings, {force: true});
      applyExecutionTunnelFields(result.settings);
      renderExecutionKeys(result.settings);
      if ($('executionCard')?.open) loadExecutionTunnel({quiet: true});
      return result.settings;
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `保存失败：${error.message}`; }
      return null;
    }
  }

  // 独立执行服务（control/execution-server.js）的运行状态与控制：
  // 由桥接后台监管进程托管，控制台只记录意图并等待状态文件/健康检查。
  let executionQrTarget = '';

  // Shared QR rendering (access link + TOTP binding dialog): a plain SVG built
  // from the dependency-free encoder in qr.js. Returns null when the text is
  // too long for the encoder or the module is missing.
  function buildQrSvg(text, ariaLabel = '二维码') {
    try {
      const qr = window.CxQr && typeof window.CxQr.encode === 'function' ? window.CxQr.encode(text) : null;
      if (!qr) return null;
      const quiet = 4;
      const dim = qr.size + quiet * 2;
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', ariaLabel);
      svg.setAttribute('shape-rendering', 'crispEdges');
      const background = document.createElementNS(ns, 'rect');
      background.setAttribute('width', String(dim));
      background.setAttribute('height', String(dim));
      background.setAttribute('fill', '#ffffff');
      svg.append(background);
      let pathData = '';
      for (let y = 0; y < qr.size; y += 1) {
        for (let x = 0; x < qr.size; x += 1) {
          if (qr.modules[y][x]) pathData += `M${x + quiet} ${y + quiet}h1v1h-1z`;
        }
      }
      if (pathData) {
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', pathData);
        path.setAttribute('fill', '#111827');
        svg.append(path);
      }
      return svg;
    } catch { return null; }
  }

  function renderExecutionQr(url, captionText = '手机扫码访问') {
    const wrap = $('executionQrWrap');
    const box = $('executionQr');
    if (!wrap || !box) return;
    if (!url) {
      if (executionQrTarget) {
        box.textContent = '';
        executionQrTarget = '';
      }
      wrap.hidden = true;
      return;
    }
    if (executionQrTarget === url && box.firstChild) {
      wrap.hidden = false;
      return;
    }
    const svg = buildQrSvg(url, `扫码访问 ${url}`);
    if (!svg) {
      box.textContent = '';
      executionQrTarget = '';
      wrap.hidden = true;
      return;
    }
    box.textContent = '';
    box.append(svg);
    box.title = `手机扫码打开 ${url}`;
    const caption = $('executionQrCaption');
    if (caption) caption.textContent = captionText;
    wrap.hidden = false;
    executionQrTarget = url;
  }

  function renderExecutionService(data) {
    if (data) executionServiceData = data;
    const info = data || executionServiceData || {};
    const stateNode = $('executionServiceState');
    const metaNode = $('executionServiceMeta');
    const cardNode = $('executionStatusCard');
    const start = $('executionStart');
    const stop = $('executionStop');
    const restart = $('executionRestart');
    const refresh = $('executionRefresh');
    if (!stateNode) return;
    const running = Boolean(info.running);
    const supervisorDown = info.supervisorRunning === false;
    const desiredOn = info.desired === 'on';
    const port = Number(info.port) || Number($('executionPort')?.value) || 3590;
    const pid = Number(info.pid) || 0;
    const busy = executionServiceBusy;
    const lanUrls = Array.isArray(info.lanUrls)
      ? info.lanUrls.filter((item) => typeof item === 'string' && item)
      : [];
    const bind = `0.0.0.0:${port}`;
    let state = 'stopped';
    let title = '未启动';
    let meta = `${bind} · 未监听`;
    let detail = '';
    if (supervisorDown) {
      if (running) {
        state = 'warn';
        title = '运行中 · 桥接后台未运行';
        meta = `${bind}${pid ? ` · PID ${pid}` : ''} · 外部启动`;
        detail = '桥接后台未运行：可点「停止服务」结束它；启动或重启前请先在控制台顶部点「启动」恢复桥接后台';
      } else {
        state = 'warn';
        title = '桥接后台未运行';
        meta = `${bind} · 未监听`;
        detail = '桥接后台未运行：请先在控制台顶部点「启动」恢复桥接后台，之后由桥接后台托管远程控制服务';
      }
    } else if (running) {
      state = 'running';
      title = '运行中';
      meta = `${bind}${pid ? ` · PID ${pid}` : ''} · ${info.managed ? '由桥接后台托管' : '外部启动'}`;
      if (info.managed) {
        const extras = [];
        if (info.restarts) extras.push(`自动重启 ${info.restarts} 次`);
        if (info.lastError) extras.push(info.lastError);
        detail = `由桥接后台托管（异常退出自动重启）${extras.length ? ` · ${extras.join(' · ')}` : ''}`;
      } else {
        detail = '检测到外部启动的远程控制服务：可点「停止服务」结束，或点「重启服务」切换为桥接后台托管';
      }
    } else if (desiredOn) {
      state = 'starting';
      title = '启动中…';
      meta = `${bind} · 正在由桥接后台拉起`;
      detail = info.lastError ? `桥接后台正在自动重试：${info.lastError}` : '桥接后台正在拉起远程控制服务，请稍候…';
    } else if (info.lastError) {
      state = 'error';
      title = '启动失败';
      meta = bind;
      detail = info.lastError;
    } else {
      meta = `${bind} · 未监听`;
      detail = `点「启动服务」由桥接后台托管启动（也可手动运行 node control/execution-server.js --port ${port}）`;
    }
    if (cardNode) cardNode.dataset.state = state;
    stateNode.textContent = title;
    if (metaNode) metaNode.textContent = meta;
    const localHint = $('executionLocalHint');
    if (localHint) localHint.textContent = detail;
    const values = lastOverview?.settings?.values || {};
    const access = $('executionAccess');
    if (access) access.hidden = false;
    const localUrlNode = $('executionLocalUrl');
    if (localUrlNode) localUrlNode.textContent = `http://127.0.0.1:${port}/`;
    const lanUrlNode = $('executionLanUrl');
    if (lanUrlNode) {
      const hasLan = lanUrls.length > 0;
      lanUrlNode.textContent = hasLan ? lanUrls.join('  ·  ') : '未检测到可用局域网 IPv4 地址';
      lanUrlNode.dataset.empty = hasLan ? '0' : '1';
      lanUrlNode.title = hasLan ? lanUrls.join('\n') : '请确认已连接 Wi-Fi 或有线局域网';
    }
    const publicLine = $('executionPublicLine');
    const publicUrlNode = $('executionPublicUrl');
    const remote = executionValues(values).remote;
    const hasRemote = executionUrlValidHttps(remote);
    if (publicLine && publicUrlNode) {
      publicLine.hidden = !hasRemote;
      publicUrlNode.textContent = hasRemote ? remote : '—';
    }
    // QR target: the public entry first (reachable from anywhere), else the
    // first LAN address. The URL carries no key — the page asks for it.
    let qrTarget = '';
    let qrCaption = '手机扫码访问';
    let qrTooLong = false;
    if (running) {
      if (hasRemote) {
        qrCaption = '手机扫码访问（公网）';
        qrTarget = remote;
      } else if (lanUrls.length) {
        qrCaption = '手机扫码访问（局域网）';
        qrTarget = lanUrls[0];
      }
    }
    if (qrTarget && new TextEncoder().encode(qrTarget).length > 213) {
      qrTooLong = true;
      qrTarget = '';
    }
    const qrNote = $('executionQrNote');
    if (qrNote) {
      qrNote.hidden = !qrTooLong;
      qrNote.textContent = qrTooLong ? '链接过长，无法生成二维码；请改用复制链接。' : '';
    }
    renderExecutionQr(qrTarget, qrCaption);
    if (start) {
      start.disabled = Boolean(busy) || running || supervisorDown;
      start.title = supervisorDown ? '请先启动桥接后台服务' : '';
      start.textContent = busy === 'start' ? '启动中…' : '启动服务';
    }
    if (stop) {
      stop.disabled = Boolean(busy) || !running;
      stop.title = running ? '' : '服务当前未运行';
      stop.textContent = busy === 'stop' ? '停止中…' : '停止服务';
    }
    if (restart) {
      restart.disabled = Boolean(busy) || supervisorDown;
      restart.title = supervisorDown ? '请先启动桥接后台服务' : '';
      restart.textContent = busy === 'restart' ? '重启中…' : '重启服务';
    }
    if (refresh) refresh.disabled = Boolean(busy);
  }

  async function loadExecutionService({quiet = true} = {}) {
    if (executionServiceLoading) return;
    executionServiceLoading = true;
    try {
      const data = await api('/api/execution-service');
      renderExecutionService(data);
      if ($('executionCard')?.open) loadExecutionTunnel({quiet: true});
    } catch (error) {
      const stateNode = $('executionServiceState');
      const cardNode = $('executionStatusCard');
      if (cardNode) cardNode.dataset.state = 'error';
      if (stateNode) stateNode.textContent = '读取失败';
      const metaNode = $('executionServiceMeta');
      if (metaNode) metaNode.textContent = String(error.message || error);
      if (!quiet) notice(`读取执行服务状态失败：${error.message}`, 'error');
    } finally {
      executionServiceLoading = false;
    }
  }

  async function executionServiceAction(kind) {
    if (executionServiceBusy) return;
    const labels = {start: '启动', stop: '停止', restart: '重启'};
    const label = labels[kind] || kind;
    const hint = $('executionHint');
    executionServiceBusy = kind;
    renderExecutionService(executionServiceData || {running: false, supervisorRunning: true, port: Number($('executionPort')?.value) || 3590});
    if (hint) hint.textContent = `正在${label}执行服务…`;
    let data = null;
    let errorMessage = '';
    try {
      data = await api(`/api/execution-service/${kind}`, {method: 'POST', body: {}});
    } catch (error) {
      errorMessage = String(error?.message || error);
    }
    executionServiceBusy = '';
    if (data) {
      renderExecutionService(data);
      if (hint) {
        if (kind === 'start') hint.textContent = `执行服务已由桥接后台托管启动${data.pid ? `（PID ${data.pid}）` : ''}`;
        else if (kind === 'stop') hint.textContent = '执行服务已停止';
        else hint.textContent = `执行服务已重启${data.pid ? `（PID ${data.pid}）` : ''}${data.port ? ` · 端口 ${data.port}` : ''}`;
      }
      return;
    }
    if (hint) hint.textContent = `${label}失败：${errorMessage}`;
    try {
      const fresh = await api('/api/execution-service');
      renderExecutionService({...fresh, supervisorRunning: fresh.supervisorRunning});
    } catch {
      renderExecutionService(executionServiceData);
    }
  }

  function startExecutionServiceAction() {
    return executionServiceAction('start');
  }

  function stopExecutionServiceAction() {
    return executionServiceAction('stop');
  }

  function restartExecutionServiceAction() {
    return executionServiceAction('restart');
  }

  // ---------- connection keys (multi-key list, default key, revoke on disable/delete) ----------
  function renderExecutionKeys(values) {
    const state = executionValues(values);
    const summary = $('executionKeySummary');
    const empty = $('executionKeyEmpty');
    const manage = $('executionKeyManage');
    const panel = $('executionKeyPanel');
    const list = $('executionKeyList');
    const toggle = $('executionAccessRequired');
    if (!summary || !empty || !list) return;
    const enabledCount = state.enabled.length;
    if (!state.required) summary.textContent = state.keys.length ? '访问控制已关闭' : '未启用';
    else if (!enabledCount) summary.textContent = '没有可用密钥（所有访问会被拒绝）';
    else summary.textContent = `已启用 · ${enabledCount} 个可用${state.defaultKey ? ` · 默认：${state.defaultKey.name || '未命名设备'}` : ''}`;
    empty.hidden = enabledCount > 0;
    if (manage) {
      manage.hidden = state.keys.length === 0;
      manage.textContent = executionKeyPanelOpen ? '收起 ▴' : '管理 ▾';
    }
    const showPanel = executionKeyPanelOpen && state.keys.length > 0;
    if (panel) panel.hidden = !showPanel;
    if (toggle) toggle.checked = state.required;
    list.textContent = '';
    if (!showPanel) return;
    for (const entry of state.keys) list.append(buildExecutionKeyRow(entry, state));
  }

  function buildExecutionKeyRow(entry, state) {
    const row = document.createElement('div');
    row.className = 'execution-key-row';
    row.dataset.id = entry.id;
    row.dataset.disabled = entry.enabled ? '0' : '1';
    const head = document.createElement('div');
    head.className = 'execution-key-head';
    const name = document.createElement('span');
    name.className = 'execution-key-name';
    name.textContent = entry.name || '未命名设备';
    head.append(name);
    if (state.defaultKey && state.defaultKey.id === entry.id) {
      const badge = document.createElement('span');
      badge.className = 'execution-key-badge';
      badge.textContent = '默认';
      head.append(badge);
    }
    if (!entry.enabled) {
      const off = document.createElement('span');
      off.className = 'execution-key-off';
      off.textContent = '已禁用';
      head.append(off);
    }
    const toggleLabel = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = entry.enabled === true;
    checkbox.dataset.action = 'toggle';
    checkbox.dataset.id = entry.id;
    checkbox.setAttribute('aria-label', `${entry.name || '未命名设备'} 启用`);
    toggleLabel.append(checkbox, document.createTextNode(entry.enabled ? ' 启用' : ' 禁用'));
    head.append(toggleLabel);
    row.append(head);

    const secretLine = document.createElement('div');
    secretLine.className = 'execution-key-secret';
    const code = document.createElement('code');
    code.textContent = executionRevealKeys.has(entry.id) ? entry.key : '••••••••••••••••';
    secretLine.append(code);
    const reveal = document.createElement('button');
    reveal.type = 'button';
    reveal.className = 'ghost';
    reveal.dataset.action = 'reveal';
    reveal.dataset.id = entry.id;
    reveal.textContent = executionRevealKeys.has(entry.id) ? '隐藏' : '显示';
    secretLine.append(reveal);
    const copyKey = document.createElement('button');
    copyKey.type = 'button';
    copyKey.className = 'ghost';
    copyKey.dataset.action = 'copy-key';
    copyKey.dataset.id = entry.id;
    copyKey.textContent = '复制密钥';
    secretLine.append(copyKey);
    row.append(secretLine);

    const actions = document.createElement('div');
    actions.className = 'execution-key-actions';
    const addAction = (action, labelText) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.dataset.action = action;
      button.dataset.id = entry.id;
      button.textContent = labelText;
      actions.append(button);
    };
    addAction('set-default', '设为默认');
    addAction('regenerate', '重新生成');
    addAction('delete', '删除');
    row.append(actions);

    // Login mode for this key: connection key only (default), TOTP only, or
    // both factors. A compact segmented switch keeps all three choices
    // visible (a native <select> looked out of place and hid the states);
    // the TOTP modes stay disabled until a binding exists.
    const totpInfo = executionTotpState[entry.id] || {};
    const bound = totpInfo.bound === true;
    const validModes = ['key', 'totp', 'key+totp'];
    // The selected mode follows the saved setting even when the binding cannot
    // be read (corrupt store): the console must still be able to switch back
    // to key-only, and the server enforces fail-closed on its own.
    const currentMode = validModes.includes(entry.authMode) ? entry.authMode : 'key';
    const authRow = document.createElement('div');
    authRow.className = 'execution-key-auth';
    const authLabel = document.createElement('span');
    authLabel.className = 'execution-key-auth-label';
    authLabel.textContent = '认证方式';
    const seg = document.createElement('div');
    seg.className = 'execution-mode-seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', `${entry.name || '未命名设备'} 认证方式`);
    for (const [value, label, tip] of [
      ['key', '仅连接密钥', '只输入连接密钥（现状）'],
      ['totp', '仅动态密码', '登录只验 6 位动态码（无需输入连接密钥）'],
      ['key+totp', '连接密钥 + 动态密码', '连接密钥与 6 位动态码都要（双因素）']
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = 'authMode';
      button.dataset.id = entry.id;
      button.dataset.mode = value;
      button.textContent = label;
      button.setAttribute('aria-pressed', value === currentMode ? 'true' : 'false');
      if (bound || value === 'key') {
        button.title = tip;
      } else {
        // Not bound yet: the switch stays clickable and opens the binding
        // dialog directly (a disabled button cannot explain why it is off).
        button.dataset.unbound = '1';
        button.title = '尚未绑定动态密码：点击开始绑定';
      }
      seg.append(button);
    }
    authRow.append(authLabel, seg);
    row.append(authRow);

    const totpRow = document.createElement('div');
    totpRow.className = 'execution-key-totp';
    const totpText = document.createElement('span');
    totpText.className = 'execution-key-totp-state';
    totpText.dataset.bound = bound ? '1' : '0';
    totpText.textContent = bound
      ? `动态密码已绑定 · 剩余恢复码 ${Number(totpInfo.recoveryRemaining) || 0} 个`
      : '动态密码未绑定';
    totpText.title = bound
      ? 'Authenticator App 每 30 秒生成 6 位动态码；恢复码仅在手机丢失或换机时使用'
      : '绑定后可用 Microsoft Authenticator 等 App 扫描二维码生成 6 位动态码';
    totpRow.append(totpText);
    const totpButton = (action, labelText) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.dataset.action = action;
      button.dataset.id = entry.id;
      button.textContent = labelText;
      totpRow.append(button);
    };
    if (bound) {
      totpButton('totp-rebind', '重新绑定');
      totpButton('totp-remove', '解绑');
    } else {
      totpButton('totp-bind', '绑定动态密码');
    }
    row.append(totpRow);
    return row;
  }

  async function executionKeysAction(payload, {message = ''} = {}) {
    const hint = $('executionHint');
    try {
      const result = await api('/api/execution-keys', {method: 'POST', body: payload});
      if (lastOverview?.settings) lastOverview.settings.values = result.settings;
      applyExecutionSettings(result.settings, {force: true});
      if (hint && message) hint.textContent = message;
      loadStatus({quiet: true});
      if ($('executionCard')?.open) {
        loadExecutionService({quiet: true});
        loadExecutionTunnel({quiet: true});
      }
      return result;
    } catch (error) {
      if (hint) hint.textContent = `操作失败：${error.message}`;
      return null;
    }
  }

  async function handleExecutionKeyClick(event) {
    const target = event.target.closest?.('button[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    const values = lastOverview?.settings?.values || {};
    const keys = Array.isArray(values.executionAccessKeys) ? values.executionAccessKeys : [];
    const entry = keys.find((item) => item.id === id);
    if (!entry) return;
    if (action === 'authMode') {
      const want = target.dataset.mode;
      const labels = {key: '仅连接密钥', totp: '仅动态密码', 'key+totp': '连接密钥 + 动态密码'};
      if (!labels[want]) return;
      const current = labels[entry.authMode] ? entry.authMode : 'key';
      if (want === current) return;
      const info = executionTotpState[id] || {};
      if (want !== 'key' && info.bound !== true) {
        // Not bound yet: jump straight into the binding flow.
        openExecutionTotpDialog(entry);
        return;
      }
      await executionKeysAction({action: 'update', id, authMode: want}, {message: `认证方式已改为「${labels[want]}」`});
      return;
    }
    if (action === 'reveal') {
      if (executionRevealKeys.has(id)) executionRevealKeys.delete(id);
      else executionRevealKeys.add(id);
      renderExecutionKeys(values);
      return;
    }
    if (action === 'copy-key') {
      await copyExecutionText(entry.key, '密钥已复制');
      return;
    }
    if (action === 'set-default') {
      await executionKeysAction({action: 'set-default', id}, {message: '已设为默认密钥'});
      return;
    }
    if (action === 'regenerate') {
      const confirmed = await confirmExecutionAction({
        title: '重新生成密钥',
        text: `将为「${entry.name || '未命名设备'}」生成新的连接密钥；旧密钥和已登录设备立即失效。`,
        confirmLabel: '重新生成'
      });
      if (!confirmed) return;
      executionRevealKeys.delete(id);
      await executionKeysAction({action: 'regenerate', id}, {message: '已重新生成密钥'});
      return;
    }
    if (action === 'delete') {
      const confirmed = await confirmExecutionAction({
        title: '删除连接密钥',
        text: `删除「${entry.name || '未命名设备'}」后，该设备立即无法访问。`,
        confirmLabel: '删除'
      });
      if (!confirmed) return;
      executionRevealKeys.delete(id);
      await executionKeysAction({action: 'remove', id}, {message: '已删除密钥'});
      return;
    }
    if (action === 'totp-bind' || action === 'totp-rebind') {
      openExecutionTotpDialog(entry);
      return;
    }
    if (action === 'totp-remove') {
      const confirmed = await confirmExecutionAction({
        title: '解绑动态密码',
        text: `解绑「${entry.name || '未命名设备'}」的动态密码后，该设备的认证方式会回到「仅连接密钥」。`,
        confirmLabel: '解绑'
      });
      if (!confirmed) return;
      await executionTotpAction({action: 'remove', id}, {message: '已解绑动态密码'});
    }
  }

  async function handleExecutionKeyChange(event) {
    const box = event.target.closest?.('input[data-action="toggle"]');
    if (!box) return;
    const result = await executionKeysAction({action: 'update', id: box.dataset.id, enabled: box.checked}, {
      message: box.checked ? '已启用密钥' : '已禁用密钥'
    });
    if (!result) {
      box.checked = !box.checked;
      return;
    }
    if (!box.checked) {
      const enabled = (result.settings.executionAccessKeys || []).filter((entry) => entry.enabled).length;
      if (enabled === 0) {
        const hint = $('executionHint');
        if (hint) hint.textContent = result.settings.executionTunnel === 'off' ? '已禁用最后一个密钥；公网隧道已停止' : '已禁用密钥';
      }
    }
  }

  async function addExecutionKey({name = '', key = ''} = {}) {
    const result = await executionKeysAction({action: 'add', name, key}, {message: '已新增连接密钥'});
    if (!result) return;
    executionKeyPanelOpen = true;
    if ($('executionKeyName')) $('executionKeyName').value = '';
    if ($('executionKeyManual')) $('executionKeyManual').value = '';
    renderExecutionKeys(lastOverview?.settings?.values || {});
  }

  function toggleExecutionKeyPanel() {
    executionKeyPanelOpen = !executionKeyPanelOpen;
    renderExecutionKeys(lastOverview?.settings?.values || {});
  }

  // ---------- TOTP dynamic password binding (Microsoft Authenticator et al) ----------
  async function executionTotpAction(payload, {message = ''} = {}) {
    const hint = $('executionHint');
    try {
      const result = await api('/api/execution-totp', {method: 'POST', body: payload});
      if (result.totp) executionTotpState = result.totp;
      if (result.settings && lastOverview?.settings) lastOverview.settings.values = result.settings;
      if (result.settings) applyExecutionSettings(result.settings, {force: true});
      else renderExecutionKeys(lastOverview?.settings?.values || {});
      if (hint && message) hint.textContent = message;
      loadStatus({quiet: true});
      return result;
    } catch (error) {
      if (hint) hint.textContent = `操作失败：${error.message}`;
      return null;
    }
  }

  function renderExecutionTotpStep(step) {
    const dialog = $('executionTotpDialog');
    const bindStep = $('executionTotpBindStep');
    const doneStep = $('executionTotpDoneStep');
    const cancel = $('executionTotpCancel');
    if (dialog) dialog.dataset.step = step;
    if (bindStep) bindStep.hidden = step !== 'bind';
    if (doneStep) doneStep.hidden = step !== 'done';
    if (cancel) cancel.hidden = step === 'done';
  }

  async function openExecutionTotpDialog(entry) {
    const dialog = $('executionTotpDialog');
    if (!dialog || !entry) return;
    const title = $('executionTotpTitle');
    const subtitle = $('executionTotpSubtitle');
    const note = $('executionTotpNote');
    const secretNode = $('executionTotpSecret');
    const copySecret = $('executionTotpCopySecret');
    const codeInput = $('executionTotpCode');
    const confirmBtn = $('executionTotpConfirm');
    const qrBox = $('executionTotpQr');
    const qrNote = $('executionTotpQrNote');
    const seq = ++executionTotpSeq;
    if (title) title.textContent = '绑定动态密码';
    if (subtitle) subtitle.textContent = entry.name || '未命名设备';
    if (note) note.textContent = '';
    if (secretNode) secretNode.textContent = '—';
    if (copySecret) copySecret.disabled = true;
    if (codeInput) { codeInput.value = ''; codeInput.disabled = true; }
    if (confirmBtn) confirmBtn.disabled = true;
    if (qrBox) qrBox.textContent = '';
    if (qrNote) { qrNote.hidden = true; qrNote.textContent = ''; }
    executionTotpEntry = {...entry, secret: '', uri: ''};
    renderExecutionTotpStep('bind');
    if (typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal();
    if (note) note.textContent = '正在生成绑定二维码…';
    try {
      // A cancel fired by the previous dialog must land before this begin,
      // otherwise it could remove the new pending secret on the server.
      await executionTotpCancelInFlight;
      if (seq !== executionTotpSeq || !executionTotpEntry) return; // superseded meanwhile
      const result = await api('/api/execution-totp', {method: 'POST', body: {action: 'begin', id: entry.id}});
      if (seq !== executionTotpSeq || !executionTotpEntry) return; // closed or reopened meanwhile
      if (result.totp) executionTotpState = result.totp;
      executionTotpEntry = {...executionTotpEntry, secret: result.secret || '', uri: result.uri || ''};
      if (secretNode) secretNode.textContent = result.secret || '—';
      if (copySecret) copySecret.disabled = !result.secret;
      const svg = buildQrSvg(result.uri || '', '动态密码绑定二维码');
      if (svg) {
        if (qrBox) { qrBox.textContent = ''; qrBox.append(svg); }
      } else {
        if (qrBox) qrBox.textContent = '';
        if (qrNote) { qrNote.hidden = false; qrNote.textContent = '二维码生成失败（名称过长或二维码模块未加载），请改用下方手动密钥。'; }
      }
      if (note) note.textContent = '';
      if (codeInput) codeInput.disabled = false;
      if (confirmBtn) confirmBtn.disabled = false;
      if (codeInput) { try { codeInput.focus(); } catch { /* ignore */ } }
    } catch (error) {
      if (seq === executionTotpSeq && note) note.textContent = `生成失败：${error.message}`;
    }
  }

  async function confirmExecutionTotpBinding() {
    const entry = executionTotpEntry;
    if (!entry || !entry.id || executionTotpBusy) return;
    const input = $('executionTotpCode');
    const note = $('executionTotpNote');
    const button = $('executionTotpConfirm');
    const code = String(input?.value || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) {
      if (note) note.textContent = '请输入 App 中显示的 6 位数字代码';
      if (input) { try { input.focus(); } catch { /* ignore */ } }
      return;
    }
    const seq = executionTotpSeq;
    executionTotpBusy = true;
    if (note) note.textContent = '正在校验…';
    if (button) button.disabled = true;
    const cancelBtn = $('executionTotpCancel');
    if (cancelBtn) cancelBtn.disabled = true;
    try {
      const result = await api('/api/execution-totp', {method: 'POST', body: {action: 'confirm', id: entry.id, code}});
      if (seq !== executionTotpSeq || !executionTotpEntry) return; // dialog closed meanwhile
      if (result.totp) executionTotpState = result.totp;
      if (result.settings && lastOverview?.settings) lastOverview.settings.values = result.settings;
      if (result.settings) applyExecutionSettings(result.settings, {force: true});
      const codes = Array.isArray(result.recoveryCodes) ? result.recoveryCodes : [];
      const box = $('executionTotpRecovery');
      if (box) {
        box.textContent = '';
        for (const value of codes) {
          const item = document.createElement('code');
          item.textContent = value;
          box.append(item);
        }
      }
      renderExecutionTotpStep('done');
      const savedMode = (result.settings?.executionAccessKeys || []).find((item) => item && item.id === entry.id)?.authMode || 'key';
      const modeLabels = {key: '仅连接密钥', totp: '仅动态密码', 'key+totp': '连接密钥 + 动态密码'};
      if (note) note.textContent = '绑定成功，请保存恢复码';
      const hint = $('executionHint');
      if (hint) hint.textContent = `已绑定动态密码（认证方式：${modeLabels[savedMode] || modeLabels.key}）`;
      loadStatus({quiet: true});
      const doneButton = $('executionTotpDone');
      if (doneButton) { try { doneButton.focus(); } catch { /* ignore */ } }
    } catch (error) {
      if (seq === executionTotpSeq && note) note.textContent = String(error.message || '动态码校验失败');
      if (input) { try { input.select(); } catch { /* ignore */ } }
    } finally {
      executionTotpBusy = false;
      if (button) button.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
    }
  }

  function closeExecutionTotpDialog({cancel = false} = {}) {
    // While a confirm is in flight its response still carries the one-time
    // recovery codes: keep the dialog open until it answers.
    if (executionTotpBusy) return;
    const dialog = $('executionTotpDialog');
    const entry = executionTotpEntry;
    executionTotpEntry = null;
    executionTotpSeq += 1;
    if (dialog?.open) dialog.close();
    if (cancel && entry?.id) {
      // Drop only the pending secret; a previously confirmed binding stays.
      const seq = executionTotpSeq;
      executionTotpCancelInFlight = api('/api/execution-totp', {method: 'POST', body: {action: 'cancel', id: entry.id}})
        .then((result) => {
          if (seq === executionTotpSeq && result?.totp) {
            executionTotpState = result.totp;
            renderExecutionKeys(lastOverview?.settings?.values || {});
          }
        })
        .catch(() => {});
    }
  }

  async function handleAccessRequiredChange(event) {
    const box = event.target;
    const want = Boolean(box.checked);
    if (!want) {
      const confirmed = await confirmExecutionAction({
        title: '关闭连接密钥校验',
        text: '关闭后，任何能访问远程控制页的人都能查看并控制会话；公网隧道会一并停止。',
        confirmLabel: '关闭校验'
      });
      if (!confirmed) {
        box.checked = true;
        return;
      }
    }
    const result = await executionKeysAction({action: 'set-required', required: want}, {
      message: want ? '已启用连接密钥校验' : '已关闭连接密钥校验，隧道已停止'
    });
    if (!result) box.checked = !want;
  }

  // ---------- host identity (header badge, tab title, custom label form) ----------
  // Servers report {name, system, custom}: a custom label when configured,
  // otherwise the OS hostname. The badge and tab title make multiple consoles
  // in separate tabs easy to tell apart; the same identity signs change emails.
  function renderHostIdentity(host) {
    const name = typeof host?.name === 'string' ? host.name.trim() : '';
    const system = typeof host?.system === 'string' ? host.system.trim() : '';
    const custom = host?.custom === true;
    const badge = $('hostBadge');
    if (badge) {
      badge.textContent = name;
      badge.hidden = !name;
      badge.title = name
        ? (system && system !== name ? `主机名称：${name}（系统主机名：${system}）` : `主机名称：${name}`)
        : '';
    }
    document.title = name ? `${name} · Grok Build（Cursor）· Magpie Bridge 控制台` : 'Grok Build（Cursor）· Magpie Bridge 控制台';
    const systemNode = $('executionHostSystem');
    if (systemNode) {
      systemNode.textContent = system
        ? (custom ? `系统主机名：${system} · 当前使用自定义名称` : `系统主机名：${system}`)
        : '';
    }
    const input = $('hostLabel');
    if (input) {
      if (!hostLabelDirty && document.activeElement !== input) input.value = custom ? name : '';
      input.placeholder = system ? `留空使用系统主机名：${system}` : '留空使用系统主机名';
    }
  }

  // ---------- public tunnel (quick / fixed domain token / fixed domain local config) ----------
  function executionTunnelHelpSteps(provider) {
    if (provider === 'named-token') {
      return [
        '在 Cloudflare Zero Trust 后台创建命名隧道，复制 Token，填入上方并点「保存 Token」。',
        '为该隧道添加 Public Hostname（如 cursor.example.com），Service 选择 HTTP 并填写上方回源地址。',
        '在上方填写主机名，然后点「开启远程访问」。'
      ];
    }
    if (provider === 'named-config') {
      return [
        '在本机完成 cloudflared tunnel login → tunnel create → tunnel route dns。',
        '在 config.yml 的 ingress 中把 hostname 指向上方回源地址（service: http://127.0.0.1:<端口>）。',
        '在上方填写主机名与 config.yml 路径，然后点「开启远程访问」。'
      ];
    }
    return [
      '快速隧道无需账号，点击「开启远程访问」后自动分配 https://<随机>.trycloudflare.com 地址。',
      '隧道重启后地址会变化，手机需要重新扫码。',
      '开启「地址变化邮件通知」后，新地址会发送到你的邮箱（邮件只含裸地址，不含连接密钥）。',
      '需要固定地址时，可改用固定域名（Token 或本地配置）。'
    ];
  }

  function applyExecutionTunnelFields(values, {force = false} = {}) {
    const state = executionValues(values);
    const provider = $('executionTunnelProvider');
    if (provider && provider.value !== state.provider && Date.now() >= executionTunnelFormDirtyUntil) provider.value = state.provider;
    const named = state.provider !== 'quick';
    const namedFields = $('executionTunnelNamedFields');
    if (namedFields) namedFields.hidden = !named;
    const tokenRow = $('executionTunnelTokenRow');
    if (tokenRow) tokenRow.hidden = state.provider !== 'named-token';
    const configRow = $('executionTunnelConfigRow');
    if (configRow) configRow.hidden = state.provider !== 'named-config';
    const originWrap = $('executionTunnelOriginWrap');
    if (originWrap) originWrap.hidden = !named;
    const origin = $('executionTunnelOrigin');
    if (origin) origin.textContent = `http://127.0.0.1:${state.port}`;
    const remoteInput = $('executionRemoteUrl');
    if (remoteInput) remoteInput.disabled = state.tunnelOn;
    const helpList = $('executionTunnelHelpList');
    if (helpList) {
      helpList.textContent = '';
      for (const text of executionTunnelHelpSteps(state.provider)) {
        const li = document.createElement('li');
        li.textContent = text;
        helpList.append(li);
      }
    }
    const tokenState = $('executionTunnelTokenState');
    const tokenClear = $('executionTunnelTokenClear');
    const tokenInput = $('executionTunnelToken');
    const tokenSet = Boolean(executionTunnelData?.tokenSet);
    if (tokenState) tokenState.textContent = tokenSet ? 'Token 已保存（留空保持不变）' : '尚未保存 Token';
    if (tokenInput) tokenInput.placeholder = tokenSet ? '已保存（留空保持不变）' : 'cloudflared 命名隧道 Token';
    if (tokenClear) tokenClear.hidden = !tokenSet;
    const notifyCheck = $('executionNotifyEmail');
    if (notifyCheck && document.activeElement !== notifyCheck) notifyCheck.checked = state.notifyEmail;
    const notifyInputs = {
      executionNotifySmtpHost: state.notifySmtpHost,
      executionNotifySmtpPort: String(state.notifySmtpPort),
      executionNotifySmtpUser: state.notifySmtpUser,
      executionNotifyEmailTo: state.notifyEmailTo
    };
    const notifyLocked = executionNotifyDirty;
    for (const [id, value] of Object.entries(notifyInputs)) {
      const input = $(id);
      if (!notifyLocked && input && document.activeElement !== input) input.value = value;
    }
    const notifyData = executionTunnelData?.notify || {};
    const passwordState = $('executionNotifyMailPasswordState');
    const passwordClear = $('executionNotifyMailPasswordClear');
    const passwordInput = $('executionNotifyMailPassword');
    const passwordSet = Boolean(notifyData.passwordSet);
    if (passwordState) passwordState.textContent = passwordSet ? '授权码已保存（留空保持不变）' : '尚未保存授权码';
    if (passwordInput) passwordInput.placeholder = passwordSet ? '已保存（留空保持不变）' : '邮箱 SMTP 授权码 / 应用专用密码';
    if (passwordClear) passwordClear.hidden = !passwordSet;
  }

  function renderExecutionTunnel(data) {
    if (data) executionTunnelData = data;
    const info = data || executionTunnelData || {};
    const stateNode = $('executionTunnelState');
    const hint = $('executionTunnelHint');
    const warning = $('executionTunnelWarning');
    const start = $('executionTunnelStart');
    const stop = $('executionTunnelStop');
    const restart = $('executionTunnelRestart');
    const install = $('executionTunnelInstall');
    if (!stateNode) return;
    const values = lastOverview?.settings?.values || {};
    const state = executionValues(values);
    const status = String(info.status || 'stopped');
    const desiredOn = info.desired === 'on';
    const busy = executionTunnelBusy;
    const labels = {stopped: '未开启', waiting: '等待执行服务', starting: '启动中…', running: '运行中', error: '启动失败'};
    stateNode.textContent = desiredOn ? (labels[status] || status) : '未开启';
    const armed = info.armed === undefined ? (state.required && state.enabled.length > 0) : info.armed === true;
    const cloudflared = info.cloudflared || {};
    const installing = Boolean(info.install?.running);
    const execRunning = Boolean(info.execution?.running);
    if (start) {
      start.hidden = desiredOn;
      const reasons = [];
      if (!armed) reasons.push('请先添加并启用连接密钥');
      if (!execRunning) reasons.push('执行服务尚未运行（开启时会自动启动）');
      if (cloudflared.available === false) reasons.push('未检测到 cloudflared');
      start.disabled = Boolean(busy) || !armed || cloudflared.available === false;
      start.title = reasons.join('；');
      start.textContent = busy === 'start' ? '开启中…' : '开启远程访问';
    }
    if (stop) {
      stop.hidden = !desiredOn;
      stop.disabled = Boolean(busy);
      stop.textContent = busy === 'stop' ? '停止中…' : '停止隧道';
    }
    if (restart) {
      restart.hidden = !desiredOn;
      restart.disabled = Boolean(busy);
      restart.textContent = busy === 'restart' ? '重启中…' : '重启隧道';
    }
    if (install) {
      const missing = cloudflared.available === false;
      install.hidden = !(missing || installing || info.install?.error);
      install.disabled = installing || Boolean(busy);
      install.textContent = installing ? '安装 cloudflared 中…' : '安装 cloudflared';
    }
    const messages = [];
    if (info.lastError) messages.push(info.lastError);
    if (info.install?.error) messages.push(`cloudflared 安装失败：${info.install.error}`);
    if (!armed && !desiredOn) messages.push('先在上方「连接密钥」新增并启用密钥，才能开启公网隧道');
    if (cloudflared.available === false && !desiredOn && !info.install?.error) messages.push('未检测到 cloudflared：点「安装 cloudflared」自动下载并校验');
    if (hint) {
      const retryAt = Date.parse(info.retryAt || '');
      if (Number.isFinite(retryAt) && retryAt > Date.now()) {
        messages.push(`约 ${Math.ceil((retryAt - Date.now()) / 1000)} 秒后自动重试`);
      }
      hint.hidden = messages.length === 0;
      hint.textContent = messages.join(' · ');
    }
    if (warning) {
      warning.hidden = !info.warning;
      warning.textContent = info.warning || '';
    }
    const origin = $('executionTunnelOrigin');
    if (origin) origin.textContent = `http://127.0.0.1:${Number(info.execution?.port) || state.port}`;
    const notify = info.notify || {};
    const notifyStatus = $('executionNotifyEmailStatus');
    if (notifyStatus) {
      const parts = [];
      if (notify.lastNotifyError) parts.push(notify.lastNotifyError);
      else if (notify.enabled && notify.problem) parts.push(`配置不完整：${notify.problem}`);
      if (notify.lastNotifiedUrl) {
        const when = notify.lastNotifyAt ? new Date(notify.lastNotifyAt) : null;
        const stamp = when && !Number.isNaN(when.getTime()) ? `（${when.toLocaleString()}）` : '';
        parts.push(`最近已通知：${notify.lastNotifiedUrl}${stamp}`);
      } else if (notify.enabled && !notify.problem) {
        parts.push('尚未发送过通知');
      }
      if (notify.pendingNotifyUrl && notify.pendingNotifyUrl !== notify.lastNotifiedUrl) parts.push(`冷却中待发送：${notify.pendingNotifyUrl}`);
      notifyStatus.hidden = parts.length === 0;
      notifyStatus.textContent = parts.join(' · ');
    }
    applyExecutionTunnelFields(values);
    if (installing && !executionTunnelInstallTimer) {
      executionTunnelInstallTimer = setTimeout(() => {
        executionTunnelInstallTimer = null;
        if ($('executionCard')?.open) loadExecutionTunnel({quiet: true});
      }, 2000);
    }
  }

  async function loadExecutionTunnel({quiet = true} = {}) {
    try {
      const data = await api('/api/execution-tunnel');
      renderExecutionTunnel(data);
      if (!quiet) notice('已刷新隧道状态', 'ok');
    } catch (error) {
      const hint = $('executionTunnelHint');
      if (hint) {
        hint.hidden = false;
        hint.textContent = `读取隧道状态失败：${error.message}`;
      }
    }
  }

  async function executionTunnelAction(kind) {
    if (executionTunnelBusy) return;
    const hint = $('executionTunnelHint');
    executionTunnelBusy = kind;
    renderExecutionTunnel(executionTunnelData || {});
    if (hint) {
      hint.hidden = false;
      hint.textContent = kind === 'start' ? '正在开启隧道…' : kind === 'stop' ? '正在停止隧道…' : kind === 'restart' ? '正在重启隧道…' : '正在安装 cloudflared…';
    }
    try {
      if (kind === 'install') {
        await api('/api/execution-tunnel/install', {method: 'POST', body: {}});
        executionTunnelBusy = '';
        loadExecutionTunnel({quiet: true});
        return;
      }
      if (kind === 'start') {
        const values = lastOverview?.settings?.values || {};
        if (values.executionTunnel !== 'on' && String(values.executionRemoteUrl || '').trim()) {
          const confirmed = await confirmExecutionAction({
            title: '开启托管隧道',
            text: '开启托管隧道会替换当前手动填写的公网远程链接（原地址将被清除）。',
            confirmLabel: '继续开启'
          });
          if (!confirmed) {
            executionTunnelBusy = '';
            renderExecutionTunnel(executionTunnelData || {});
            if (hint) { hint.hidden = true; hint.textContent = ''; }
            return;
          }
        }
        const provider = $('executionTunnelProvider')?.value || 'quick';
        const hostname = $('executionTunnelHostname')?.value.trim() || '';
        const configPath = $('executionTunnelConfigPath')?.value.trim() || '';
        if (provider !== values.executionTunnelProvider || hostname !== (values.executionTunnelHostname || '') || configPath !== (values.executionTunnelConfigPath || '')) {
          const saved = await saveExecutionTunnelField({executionTunnelProvider: provider, executionTunnelHostname: hostname, executionTunnelConfigPath: configPath});
          if (!saved) {
            executionTunnelBusy = '';
            return;
          }
        }
      }
      const data = await api(`/api/execution-tunnel/${kind}`, {method: 'POST', body: {}});
      executionTunnelBusy = '';
      renderExecutionTunnel(data);
      if (hint) {
        hint.hidden = true;
        hint.textContent = '';
      }
      loadExecutionTunnel({quiet: true});
      loadExecutionService({quiet: true});
      loadStatus({quiet: true});
    } catch (error) {
      executionTunnelBusy = '';
      if (hint) {
        hint.hidden = false;
        hint.textContent = String(error?.message || error);
      }
      loadExecutionTunnel({quiet: true});
    }
  }

  async function saveExecutionTunnelToken() {
    const input = $('executionTunnelToken');
    const hint = $('executionTunnelHint');
    const token = input?.value.trim() || '';
    if (!token) {
      if (hint) { hint.hidden = false; hint.textContent = '请输入命名隧道 Token'; }
      return;
    }
    try {
      await api('/api/execution-tunnel/token', {method: 'POST', body: {token}});
      if (input) input.value = '';
      if (hint) { hint.hidden = false; hint.textContent = 'Token 已保存'; }
      loadExecutionTunnel({quiet: true});
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `保存 Token 失败：${error.message}`; }
    }
  }

  async function clearExecutionTunnelToken() {
    const hint = $('executionTunnelHint');
    try {
      await api('/api/execution-tunnel/token', {method: 'DELETE'});
      if (hint) { hint.hidden = false; hint.textContent = 'Token 已清除'; }
      loadExecutionTunnel({quiet: true});
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `清除 Token 失败：${error.message}`; }
    }
  }

  // ---------- remote HTML preview tunnel (fixed domain + token) ----------
  function applyHtmlPreviewTunnelFields(values, {force = false} = {}) {
    const state = executionValues(values);
    const dirty = !force && Date.now() < htmlPreviewTunnelFormDirtyUntil;
    const setInput = (id, value) => {
      const input = $(id);
      if (!input) return;
      if (dirty || (!force && document.activeElement === input)) return;
      if (input.value !== value) input.value = value;
    };
    setInput('htmlPreviewTunnelName', state.htmlPreviewTunnelName);
    setInput('htmlPreviewHostname', state.htmlPreviewHostname);
    setInput('htmlPreviewPort', String(state.htmlPreviewPort));
    const info = htmlPreviewTunnelData || {};
    const origin = $('htmlPreviewOrigin');
    if (origin) origin.textContent = `http://127.0.0.1:${Number(info.port) || state.htmlPreviewPort}`;
    const tokenState = $('htmlPreviewTokenState');
    const tokenClear = $('htmlPreviewTokenClear');
    const tokenInput = $('htmlPreviewToken');
    const tokenSet = Boolean(info.tokenSet);
    if (tokenState) tokenState.textContent = tokenSet ? 'Token 已保存（留空保持不变）' : '尚未保存 Token';
    if (tokenInput) tokenInput.placeholder = tokenSet ? '已保存（留空保持不变）' : 'cloudflared 命名隧道 Token';
    if (tokenClear) tokenClear.hidden = !tokenSet;
  }

  function renderHtmlPreviewTunnel(data) {
    if (data) htmlPreviewTunnelData = data;
    const info = data || htmlPreviewTunnelData || {};
    const stateNode = $('htmlPreviewTunnelState');
    if (!stateNode) return;
    const values = lastOverview?.settings?.values || {};
    const state = executionValues(values);
    const status = String(info.status || 'stopped');
    const desiredOn = info.desired === 'on';
    const busy = htmlPreviewTunnelBusy;
    const labels = {stopped: '未开启', starting: '启动中…', running: '运行中', error: '启动失败'};
    stateNode.textContent = desiredOn ? (labels[status] || status) : '未开启';
    const cloudflared = info.cloudflared || {};
    const installing = Boolean(info.install?.running);
    const start = $('htmlPreviewTunnelStart');
    const stop = $('htmlPreviewTunnelStop');
    const restart = $('htmlPreviewTunnelRestart');
    const install = $('htmlPreviewTunnelInstall');
    if (start) {
      start.hidden = desiredOn;
      const reasons = [];
      if (!state.htmlPreviewTunnelName) reasons.push('请填写隧道名');
      if (!state.htmlPreviewHostname) reasons.push('请填写固定域名');
      if (cloudflared.available === false) reasons.push('未检测到 cloudflared');
      start.disabled = Boolean(busy) || cloudflared.available === false;
      start.title = reasons.join('；');
      start.textContent = busy === 'start' ? '开启中…' : '开启预览隧道';
    }
    if (stop) {
      stop.hidden = !desiredOn;
      stop.disabled = Boolean(busy);
      stop.textContent = busy === 'stop' ? '停止中…' : '停止隧道';
    }
    if (restart) {
      restart.hidden = !desiredOn;
      restart.disabled = Boolean(busy);
      restart.textContent = busy === 'restart' ? '重启中…' : '重启隧道';
    }
    if (install) {
      const missing = cloudflared.available === false;
      install.hidden = !(missing || installing || info.install?.error);
      install.disabled = installing || Boolean(busy);
      install.textContent = installing ? '安装 cloudflared 中…' : '安装 cloudflared';
    }
    const hint = $('htmlPreviewTunnelHint');
    const messages = [];
    if (info.lastError) messages.push(info.lastError);
    if (info.install?.error) messages.push(`cloudflared 安装失败：${info.install.error}`);
    if (!state.htmlPreviewTunnelName && !desiredOn) messages.push('填写隧道名与固定域名并保存 Token 后才能开启');
    else if (!state.htmlPreviewHostname && !desiredOn) messages.push('填写固定域名并保存 Token 后才能开启');
    if (cloudflared.available === false && !desiredOn && !info.install?.error) messages.push('未检测到 cloudflared：点「安装 cloudflared」自动下载并校验');
    if (hint) {
      const retryAt = Date.parse(info.retryAt || '');
      if (Number.isFinite(retryAt) && retryAt > Date.now()) messages.push(`约 ${Math.ceil((retryAt - Date.now()) / 1000)} 秒后自动重试`);
      hint.hidden = messages.length === 0;
      hint.textContent = messages.join(' · ');
    }
    applyHtmlPreviewTunnelFields(values);
    if (installing && !htmlPreviewTunnelInstallTimer) {
      htmlPreviewTunnelInstallTimer = setTimeout(() => {
        htmlPreviewTunnelInstallTimer = null;
        if ($('executionCard')?.open) loadHtmlPreviewTunnel({quiet: true});
      }, 2000);
    }
  }

  async function loadHtmlPreviewTunnel({quiet = true} = {}) {
    try {
      const data = await api('/api/html-preview-tunnel');
      renderHtmlPreviewTunnel(data);
      if (!quiet) notice('已刷新远程 HTML 预览隧道状态', 'ok');
    } catch (error) {
      const hint = $('htmlPreviewTunnelHint');
      if (hint) {
        hint.hidden = false;
        hint.textContent = `读取远程 HTML 预览隧道状态失败：${error.message}`;
      }
    }
  }

  async function htmlPreviewTunnelAction(kind) {
    if (htmlPreviewTunnelBusy) return;
    const hint = $('htmlPreviewTunnelHint');
    htmlPreviewTunnelBusy = kind;
    renderHtmlPreviewTunnel(htmlPreviewTunnelData || {});
    if (hint) {
      hint.hidden = false;
      hint.textContent = kind === 'start' ? '正在开启预览隧道…' : kind === 'stop' ? '正在停止预览隧道…' : kind === 'restart' ? '正在重启预览隧道…' : '正在安装 cloudflared…';
    }
    try {
      if (kind === 'install') {
        await api('/api/execution-tunnel/install', {method: 'POST', body: {}});
        htmlPreviewTunnelBusy = '';
        loadHtmlPreviewTunnel({quiet: true});
        return;
      }
      if (kind === 'start') {
        const values = lastOverview?.settings?.values || {};
        const port = Number($('htmlPreviewPort')?.value || 3591);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error('远程 HTML 预览端口需为 1024–65535 的整数');
        }
        const name = $('htmlPreviewTunnelName')?.value.trim() || '';
        const hostname = $('htmlPreviewHostname')?.value.trim().toLowerCase() || '';
        if (name !== (values.htmlPreviewTunnelName || '') || hostname !== (values.htmlPreviewHostname || '') || port !== Number(values.htmlPreviewPort || 3591)) {
          const saved = await saveExecutionTunnelField({htmlPreviewTunnelName: name, htmlPreviewHostname: hostname, htmlPreviewPort: port}, hint);
          if (!saved) {
            htmlPreviewTunnelBusy = '';
            renderHtmlPreviewTunnel(htmlPreviewTunnelData || {});
            return;
          }
        }
      }
      const data = await api(`/api/html-preview-tunnel/${kind}`, {method: 'POST', body: {}});
      htmlPreviewTunnelBusy = '';
      renderHtmlPreviewTunnel(data);
      if (hint) {
        hint.hidden = true;
        hint.textContent = '';
      }
      loadHtmlPreviewTunnel({quiet: true});
      loadExecutionService({quiet: true});
    } catch (error) {
      htmlPreviewTunnelBusy = '';
      if (hint) {
        hint.hidden = false;
        hint.textContent = String(error?.message || error);
      }
      loadHtmlPreviewTunnel({quiet: true});
    }
  }

  async function saveHtmlPreviewToken() {
    const input = $('htmlPreviewToken');
    const hint = $('htmlPreviewTunnelHint');
    const token = input?.value.trim() || '';
    if (!token) {
      if (hint) { hint.hidden = false; hint.textContent = '请输入远程 HTML 预览隧道 Token'; }
      return;
    }
    try {
      await api('/api/html-preview-tunnel/token', {method: 'POST', body: {token}});
      if (input) input.value = '';
      if (hint) { hint.hidden = false; hint.textContent = 'Token 已保存'; }
      loadHtmlPreviewTunnel({quiet: true});
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `保存 Token 失败：${error.message}`; }
    }
  }

  async function clearHtmlPreviewToken() {
    const hint = $('htmlPreviewTunnelHint');
    try {
      await api('/api/html-preview-tunnel/token', {method: 'DELETE'});
      if (hint) { hint.hidden = false; hint.textContent = 'Token 已清除'; }
      loadHtmlPreviewTunnel({quiet: true});
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `清除 Token 失败：${error.message}`; }
    }
  }

  async function saveHostLabel() {
    const input = $('hostLabel');
    const hint = $('hostLabelHint');
    const value = input?.value.trim() || '';
    const saved = await saveExecutionTunnelField({hostLabel: value}, hint);
    if (!saved) return;
    hostLabelDirty = false;
    const system = lastOverview?.host?.system || '';
    const custom = typeof saved.hostLabel === 'string' ? saved.hostLabel : '';
    const host = {name: custom || system, system, custom: Boolean(custom)};
    if (lastOverview) lastOverview.host = host;
    renderHostIdentity(host);
    if (hint) {
      hint.hidden = false;
      hint.textContent = custom ? `主机名称已保存：${custom}` : '已恢复使用系统主机名';
    }
  }

  async function saveExecutionNotifySettings() {
    const hint = $('executionNotifyEmailHint');
    const port = Number($('executionNotifySmtpPort')?.value || 465);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      if (hint) { hint.hidden = false; hint.textContent = 'SMTP 端口需为 1–65535 的整数'; }
      return;
    }
    const saved = await saveExecutionTunnelField({
      executionNotifySmtpHost: $('executionNotifySmtpHost')?.value.trim() || '',
      executionNotifySmtpPort: port,
      executionNotifySmtpUser: $('executionNotifySmtpUser')?.value.trim() || '',
      executionNotifyEmailTo: $('executionNotifyEmailTo')?.value.trim() || ''
    }, hint);
    if (!saved) return;
    executionNotifyDirty = false;
    if (hint) { hint.hidden = false; hint.textContent = '通知设置已保存'; }
    loadExecutionTunnel({quiet: true});
  }

  async function saveExecutionNotifyPassword() {
    const input = $('executionNotifyMailPassword');
    const hint = $('executionNotifyEmailHint');
    const password = input?.value.trim() || '';
    if (!password) {
      if (hint) { hint.hidden = false; hint.textContent = '请输入 SMTP 授权码'; }
      return;
    }
    try {
      await api('/api/execution-tunnel/mail-password', {method: 'POST', body: {password}});
      if (input) input.value = '';
      if (hint) { hint.hidden = false; hint.textContent = '授权码已保存'; }
      loadExecutionTunnel({quiet: true});
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `保存授权码失败：${error.message}`; }
    }
  }

  async function clearExecutionNotifyPassword() {
    const hint = $('executionNotifyEmailHint');
    try {
      await api('/api/execution-tunnel/mail-password', {method: 'DELETE'});
      if (hint) { hint.hidden = false; hint.textContent = '授权码已清除'; }
      loadExecutionTunnel({quiet: true});
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `清除授权码失败：${error.message}`; }
    }
  }

  async function sendExecutionNotifyTestMail() {
    const hint = $('executionNotifyEmailHint');
    if (hint) { hint.hidden = false; hint.textContent = '正在发送测试邮件…'; }
    try {
      const result = await api('/api/execution-tunnel/test-mail', {method: 'POST', body: {}});
      if (hint) {
        hint.hidden = false;
        hint.textContent = `测试邮件已发送到 ${result.to || '收件邮箱'}（${result.host || 'SMTP'}${result.port ? `:${result.port}` : ''}），请查收`;
      }
    } catch (error) {
      if (hint) { hint.hidden = false; hint.textContent = `发送测试邮件失败：${error.message}`; }
    }
  }

  function confirmExecutionAction({title = '确认', text = '', hint = '', confirmLabel = '确认'} = {}) {
    const dialog = $('executionConfirmDialog');
    if (!dialog || typeof dialog.showModal !== 'function') return Promise.resolve(true);
    const titleNode = $('executionConfirmTitle');
    const hintNode = $('executionConfirmHint');
    const textNode = $('executionConfirmText');
    const okNode = $('executionConfirmOk');
    const cancelNode = $('executionConfirmCancel');
    if (!titleNode || !hintNode || !textNode || !okNode || !cancelNode) return Promise.resolve(true);
    titleNode.textContent = title;
    hintNode.textContent = hint;
    textNode.textContent = text;
    okNode.textContent = confirmLabel;
    return new Promise((resolve) => {
      const done = (value) => {
        cancelNode.removeEventListener('click', onCancel);
        okNode.removeEventListener('click', onOk);
        dialog.removeEventListener('cancel', onCancel);
        if (dialog.open) dialog.close();
        resolve(value);
      };
      const onCancel = () => done(false);
      const onOk = () => done(true);
      cancelNode.addEventListener('click', onCancel);
      okNode.addEventListener('click', onOk);
      dialog.addEventListener('cancel', onCancel);
      dialog.showModal();
    });
  }

  async function copyExecutionText(text, message = '已复制', feedback = null) {
    // Modal dialogs cover #executionHint: their copy buttons pass the dialog's
    // own status line so the confirmation is visible where the user looks.
    const hint = feedback || $('executionHint');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      if (hint) {
        hint.textContent = message;
        setTimeout(() => {
          if (hint.textContent === message) hint.textContent = '';
        }, 1500);
      }
    } catch {
      if (hint) hint.textContent = '复制失败，请手动选择文本复制';
    }
  }

  function openRemoteDocs() {
    const dialog = $('remoteDocsDialog');
    if (dialog && typeof dialog.showModal === 'function') dialog.showModal();
  }

  function fillAgentReview(value) {
    const mode = value?.mode === 'magpie' ? 'magpie' : 'official';
    $('agentReviewMode').value = mode;
    const budget = Object.hasOwn(AGENT_REVIEW_BUDGETS, value?.budget) ? value.budget : 'standard';
    $('agentReviewBudget').value = budget;
    const custom = typeof value?.instructions === 'string' ? value.instructions : '';
    $('agentReviewInstructions').value = custom.trim() ? custom : DEFAULT_AGENT_REVIEW_INSTRUCTIONS;
    updateAgentReviewInstructionsHint();
    fillAgentReviewModels(value?.model || '');
    syncAgentReviewControls();
  }

  function updateAgentReviewInstructionsHint() {
    const box = $('agentReviewInstructions');
    const hint = $('agentReviewInstructionsHint');
    if (!box || !hint) return;
    const custom = box.value.trim() !== '' && box.value.trim() !== DEFAULT_AGENT_REVIEW_INSTRUCTIONS.trim();
    hint.textContent = custom ? '已自定义提示词（保存后生效）' : '当前使用默认提示词';
    const state = $('agentReviewState');
    if (state) {
      const mode = $('agentReviewMode')?.value === 'magpie' ? 'Magpie' : '官方';
      state.textContent = `${mode}${custom ? ' · 已自定义提示词' : ''} · 展开编辑`;
    }
  }

  function resetAgentReviewInstructions() {
    const box = $('agentReviewInstructions');
    if (!box) return;
    box.value = DEFAULT_AGENT_REVIEW_INSTRUCTIONS;
    updateAgentReviewInstructionsHint();
  }

  async function saveAgentReviewSettings() {
    const box = $('agentReviewInstructions');
    const hint = $('agentReviewInstructionsHint');
    if (!box) return;
    if (box.value.length > AGENT_REVIEW_INSTRUCTIONS_LIMIT) {
      if (hint) hint.textContent = `提示词不能超过 ${AGENT_REVIEW_INSTRUCTIONS_LIMIT} 个字符`;
      return;
    }
    const instructions = box.value.trim() === DEFAULT_AGENT_REVIEW_INSTRUCTIONS.trim() ? '' : box.value;
    try {
      await api('/api/settings', {
        method: 'POST',
        body: {
          agentReview: {
            mode: $('agentReviewMode')?.value || 'official',
            model: $('agentReviewModel')?.value.trim() || '',
            budget: $('agentReviewBudget')?.value || 'standard',
            instructions
          }
        }
      });
      updateAgentReviewInstructionsHint();
      if (hint) {
        hint.textContent = instructions
          ? '已保存自定义提示词，引擎将在数秒内重启'
          : '已恢复默认提示词，引擎将在数秒内重启';
      }
      loadStatus({quiet: true});
    } catch (error) {
      if (hint) hint.textContent = `保存失败：${error.message}`;
    }
  }

  function aiAssistPromptDefaultsFrom(source) {
    const value = source?.promptDefaults;
    if (value && typeof value.promptOptimize === 'string' && typeof value.commitMessage === 'string') {
      aiAssistPromptDefaults = {promptOptimize: value.promptOptimize, commitMessage: value.commitMessage};
    }
    return aiAssistPromptDefaults;
  }

  function aiAssistBoxCustom(boxId, key) {
    const box = $(boxId);
    const defaults = aiAssistPromptDefaults || {};
    if (!box) return false;
    const text = box.value.trim();
    return Boolean(text) && text !== String(defaults[key] || '').trim();
  }

  function updateAiAssistHints() {
    const defaults = aiAssistPromptDefaults || {};
    for (const [boxId, hintId, key] of [
      ['aiAssistPromptOptimize', 'aiAssistPromptOptimizeHint', 'promptOptimize'],
      ['aiAssistCommitMessage', 'aiAssistCommitMessageHint', 'commitMessage']
    ]) {
      const box = $(boxId);
      const hint = $(hintId);
      if (!box || !hint) continue;
      const text = box.value.trim();
      if (!text) hint.textContent = '已清空：保存后使用默认提示词';
      else if (text !== String(defaults[key] || '').trim()) hint.textContent = '已自定义提示词（保存后生效）';
      else hint.textContent = '当前使用默认提示词';
    }
    const state = $('aiAssistState');
    if (state) {
      const custom = aiAssistBoxCustom('aiAssistPromptOptimize', 'promptOptimize')
        || aiAssistBoxCustom('aiAssistCommitMessage', 'commitMessage');
      state.textContent = `${custom ? '已自定义提示词' : '默认提示词'} · 展开编辑`;
    }
  }

  function fillAiAssist(value) {
    const defaults = aiAssistPromptDefaults || {};
    const custom = (key) => (typeof value?.[key] === 'string' && value[key].trim() ? value[key] : '');
    const optBox = $('aiAssistPromptOptimize');
    const commitBox = $('aiAssistCommitMessage');
    if (optBox) optBox.value = custom('promptOptimize') || defaults.promptOptimize || '';
    if (commitBox) commitBox.value = custom('commitMessage') || defaults.commitMessage || '';
    updateAiAssistHints();
  }

  function resetAiAssistInstructions() {
    const defaults = aiAssistPromptDefaults || {};
    const optBox = $('aiAssistPromptOptimize');
    const commitBox = $('aiAssistCommitMessage');
    if (optBox) optBox.value = defaults.promptOptimize || '';
    if (commitBox) commitBox.value = defaults.commitMessage || '';
    updateAiAssistHints();
  }

  async function saveAiAssistSettings() {
    const hint = $('aiAssistHint');
    const optBox = $('aiAssistPromptOptimize');
    const commitBox = $('aiAssistCommitMessage');
    if (!optBox || !commitBox) return;
    if (optBox.value.length > AI_ASSIST_INSTRUCTIONS_LIMIT || commitBox.value.length > AI_ASSIST_INSTRUCTIONS_LIMIT) {
      if (hint) hint.textContent = `提示词不能超过 ${AI_ASSIST_INSTRUCTIONS_LIMIT} 个字符`;
      return;
    }
    const defaults = aiAssistPromptDefaults || {};
    const promptOptimize = optBox.value.trim() === String(defaults.promptOptimize || '').trim() ? '' : optBox.value;
    const commitMessage = commitBox.value.trim() === String(defaults.commitMessage || '').trim() ? '' : commitBox.value;
    try {
      await api('/api/settings', {method: 'POST', body: {aiAssist: {promptOptimize, commitMessage}}});
      updateAiAssistHints();
      if (hint) {
        hint.textContent = promptOptimize || commitMessage
          ? '已保存自定义提示词，下一次点击生效'
          : '已恢复默认提示词，下一次点击生效';
      }
      loadStatus({quiet: true});
    } catch (error) {
      if (hint) hint.textContent = `保存失败：${error.message}`;
    }
  }

  async function loadAiAssistDefaults() {
    if (aiAssistPromptDefaults) return aiAssistPromptDefaults;
    try {
      const data = await api('/api/settings');
      aiAssistPromptDefaultsFrom(data);
    } catch { /* keep the card usable even if the settings call fails */ }
    return aiAssistPromptDefaults;
  }

  async function ensureAgentModels() {
    if (!agentModels.models) {
      try {
        const data = await api('/api/agent/models');
        agentModels = {at: Date.now(), models: data.models, connected: Array.isArray(data.connected) ? data.connected : null};
      } catch {
        agentModels = {at: Date.now(), models: [], connected: null};
      }
    }
    return agentModels;
  }

  async function fillModelSelect(selectId, selected) {
    const select = $(selectId);
    if (!select) return;
    const models = await ensureAgentModels();
    const ids = (models.models || []).map((model) => model.id);
    if (selected && !ids.includes(selected)) ids.push(selected);
    select.replaceChildren(...ids.map((id) => new Option(id, id)));
    select.value = selected || '';
  }

  function fillAgentReviewModels(selected) {
    return fillModelSelect('agentReviewModel', selected);
  }

  function syncAgentReviewControls() {
    const mode = $('agentReviewMode');
    const model = $('agentReviewModel');
    if (!mode || !model) return;
    model.disabled = mode.value !== 'magpie';
    updateAgentReviewInstructionsHint();
  }

  function fillAutoReview(value) {
    const mode = value?.mode === 'magpie' ? 'magpie' : 'official';
    $('autoReviewMode').value = mode;
    fillAutoReviewModels(value?.model || '');
    $('autoReviewOfficialTimeout').value = clampAutoReviewTimeout(value?.officialTimeoutSeconds, 15);
    $('autoReviewMagpieTimeout').value = clampAutoReviewTimeout(value?.magpieTimeoutSeconds, 15);
    $('autoReviewRetry').value = value?.retryOnce === false ? 'off' : 'on';
    $('autoReviewPlainApproval').value = value?.plainApprovalOnFailure ? 'on' : 'off';
    const backup = value?.backup || {};
    $('autoReviewBackupEnabled').value = backup.enabled ? 'on' : 'off';
    fillAutoReviewBackupModels(backup.model || '');
    syncAutoReviewControls();
  }

  function clampAutoReviewTimeout(value, fallback) {
    const seconds = Number(value);
    if (!Number.isInteger(seconds) || seconds < AUTO_REVIEW_TIMEOUT_MIN || seconds > AUTO_REVIEW_TIMEOUT_MAX) return fallback;
    return seconds;
  }

  function fillAutoReviewModels(selected) {
    return fillModelSelect('autoReviewModel', selected);
  }

  function fillAutoReviewBackupModels(selected) {
    return fillModelSelect('autoReviewBackupModel', selected);
  }

  function syncAutoReviewControls() {
    const mode = $('autoReviewMode');
    const model = $('autoReviewModel');
    if (!mode || !model) return;
    const local = mode.value === 'magpie';
    model.disabled = !local;
    const backupEnabled = $('autoReviewBackupEnabled')?.value === 'on';
    const backupModel = $('autoReviewBackupModel');
    const backupRow = $('autoReviewBackupRow');
    // Backup review only applies when the official classifier is primary.
    if (backupRow) backupRow.hidden = local || !backupEnabled;
    if (backupModel) backupModel.disabled = local || !backupEnabled;
    const state = $('autoReviewState');
    if (state) {
      state.textContent = `${local ? 'Magpie' : '官方'}${!local && backupEnabled ? ' · 备用审核' : ''} · 展开后编辑`;
    }
  }

  async function saveAutoReviewSettings() {
    const hint = $('autoReviewHint');
    const mode = $('autoReviewMode')?.value === 'magpie' ? 'magpie' : 'official';
    const model = $('autoReviewModel')?.value.trim() || '';
    const officialTimeoutSeconds = Number($('autoReviewOfficialTimeout')?.value);
    const magpieTimeoutSeconds = Number($('autoReviewMagpieTimeout')?.value);
    const retryOnce = $('autoReviewRetry')?.value !== 'off';
    const plainApprovalOnFailure = $('autoReviewPlainApproval')?.value === 'on';
    const backupEnabled = $('autoReviewBackupEnabled')?.value === 'on';
    const backupModel = $('autoReviewBackupModel')?.value.trim() || '';
    if (mode === 'magpie' && !model) {
      if (hint) hint.textContent = '选择 Magpie 模型作为分类器时必须指定模型';
      return;
    }
    for (const [label, seconds] of [['官方分类超时', officialTimeoutSeconds], ['Magpie 分类超时', magpieTimeoutSeconds]]) {
      if (!Number.isInteger(seconds) || seconds < AUTO_REVIEW_TIMEOUT_MIN || seconds > AUTO_REVIEW_TIMEOUT_MAX) {
        if (hint) hint.textContent = `${label}需为 ${AUTO_REVIEW_TIMEOUT_MIN}–${AUTO_REVIEW_TIMEOUT_MAX} 的整数秒`;
        return;
      }
    }
    if (backupEnabled && !backupModel) {
      if (hint) hint.textContent = '开启备用审核时必须指定备用复核模型';
      return;
    }
    try {
      await api('/api/settings', {
        method: 'POST',
        body: {
          autoReview: {
            mode,
            model,
            officialTimeoutSeconds,
            magpieTimeoutSeconds,
            retryOnce,
            backup: {enabled: backupEnabled, model: backupModel},
            plainApprovalOnFailure
          }
        }
      });
      if (hint) hint.textContent = '已保存，引擎将在数秒内重启';
      loadStatus({quiet: true});
    } catch (error) {
      if (hint) hint.textContent = `保存失败：${error.message}`;
    }
  }

  // The parameters card is collapsed by default; while closed the summary
  // shows the saved run mode plus a hint that clicking expands the form.
  function renderSettingsState() {
    const mode = lastOverview?.settings?.values?.runMode;
    const card = $('settingsCard');
    const state = $('settingsState');
    if (!mode || !card || !state) return;
    const label = `${MODES[mode] || mode}${lastOverview?.settings?.values?.showOfficialModels ? ' · 含官方模型' : ''}`;
    const text = card.open ? label : `${label} · 展开编辑`;
    if (state.textContent !== text) state.textContent = text;
  }

  // Display names are edited per model id. The catalogue comes from Magpie so
  // a model that has not been connected yet can still be renamed; when the
  // gateway is unreachable, fall back to the models recorded in connection.json.
  async function loadModelNames(overview) {
    if (!overview || modelNamesFilled || modelNamesLoading || Date.now() < modelNamesRetryAt) return;
    modelNamesLoading = true;
    $('modelNamesState').textContent = '正在读取…';
    try {
      let models = agentModels.models?.length ? agentModels.models : null;
      let connected = Array.isArray(agentModels.connected) ? agentModels.connected : null;
      if (!models) {
        try {
          const data = await api('/api/agent/models');
          models = data.models || [];
          connected = Array.isArray(data.connected) ? data.connected : null;
          agentModels = {at: Date.now(), models, connected};
        } catch {
          models = [];
        }
      }
      // `overview.connection.models` is a count; the catalogue itself lives in
      // modelList (fallback for an offline Magpie gateway). Everything in that
      // recorded copy is connected, so it doubles as the connected list.
      if (!models.length) {
        models = overview.connection?.modelList || [];
        connected = models.map((model) => model.id);
      }
      if (!models.length) {
        // Keep the section editable as soon as a catalogue appears, but do not
        // hit the gateway on every two-second status poll while it is down.
        renderModelNameRows([], {}, null);
        modelNamesRetryAt = Date.now() + 15000;
        return;
      }
      renderModelNameRows(models, overview.settings?.values || {}, connected);
      modelNamesFilled = true;
    } catch {
      // A malformed overview must not leave the section half-built and silent.
      renderModelNameRows([], {}, null);
      modelNamesRetryAt = Date.now() + 15000;
    } finally {
      modelNamesLoading = false;
    }
  }

  // Same ranking rule as lib/bridge-settings.js applyModelPreferences: ids in
  // modelOrder keep that order, the rest follow in Magpie catalogue order.
  // Keeping the console's row order equal to the menu order means a save from
  // the table never overwrites the user's order with catalogue order.
  function orderModelRows(models, modelOrder) {
    const rank = new Map((modelOrder || []).map((id, index) => [id, index]));
    return (models || [])
      .map((model, index) => ({model, index}))
      .sort((a, b) => {
        const ra = rank.has(a.model?.id) ? rank.get(a.model.id) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(b.model?.id) ? rank.get(b.model.id) : Number.MAX_SAFE_INTEGER;
        return ra === rb ? a.index - b.index : ra - rb;
      })
      .map((entry) => entry.model);
  }

  function renderModelNameRows(models, saved, connected) {
    const body = $('modelNameRows');
    const savedNames = saved?.modelNames || {};
    const savedEndpoints = saved?.modelEndpoints || {};
    const savedPresets = saved?.modelPresets || {};
    const hidden = new Set(saved?.modelHidden || []);
    const connectedSet = Array.isArray(connected) ? new Set(connected) : null;
    const seen = new Set();
    const rows = [];
    for (const model of orderModelRows(models, saved?.modelOrder)) {
      if (!model?.id || seen.has(model.id)) continue;
      seen.add(model.id);
      const tr = document.createElement('tr');
      tr.draggable = true;
      tr.dataset.modelId = model.id;
      tr.addEventListener('dragstart', (event) => {
        if (isBusy()) {
          event.preventDefault();
          return;
        }
        dragRow = tr;
        dragSnapshot = [...tr.parentElement.children];
        tr.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
        try { event.dataTransfer.setData('text/plain', model.id); } catch {}
      });
      tr.addEventListener('dragend', () => {
        // A drag that ends outside the table never fires drop: restore the
        // previous order instead of leaving an unsaved rearrangement.
        if (dragRow === tr) {
          if (dragSnapshot) tr.parentElement.replaceChildren(...dragSnapshot);
          dragRow = null;
        }
        dragSnapshot = null;
        tr.classList.remove('dragging');
      });
      const dragCell = document.createElement('td');
      dragCell.className = 'drag-col';
      const handle = document.createElement('span');
      handle.className = 'drag-handle';
      handle.textContent = '⋮⋮';
      handle.title = '拖动调整顺序';
      dragCell.append(handle);
      const modelCell = document.createElement('td');
      const modelWrap = document.createElement('span');
      modelWrap.className = 'model-name-wrap';
      const modelName = document.createElement('span');
      modelName.className = 'model-label';
      modelName.textContent = model.name || model.id;
      modelName.title = model.id;
      modelWrap.append(modelName);
      const unconnected = !!connectedSet && !connectedSet.has(model.id);
      if (unconnected) {
        const tag = document.createElement('span');
        tag.className = 'model-offline-tag';
        tag.textContent = '未连接';
        tag.title = '未在 Magpie 中为 Grok Build 勾选该模型，不会出现在 Grok Build 菜单；请在 Magpie 的 Agents 页面勾选';
        modelWrap.append(tag);
      }
      modelCell.append(modelWrap);
      const showCell = document.createElement('td');
      showCell.className = 'show-col';
      const show = document.createElement('input');
      show.type = 'checkbox';
      show.dataset.showModel = model.id;
      show.checked = !hidden.has(model.id);
      show.title = unconnected
        ? '未连接：该模型不在 Magpie 为 Grok Build 选中的模型目录中，不会出现在 Grok Build 菜单'
        : (show.checked ? '在 Grok Build 菜单中显示' : '已从 Grok Build 菜单隐藏');
      showCell.append(show);
      const nameCell = document.createElement('td');
      const nameWrap = document.createElement('span');
      nameWrap.className = 'model-name-edit';
      const defaultName = defaultModelLabel(model);
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 80;
      input.draggable = false;
      input.placeholder = defaultName;
      input.dataset.modelId = model.id;
      input.value = savedNames[model.id] || '';
      const defaultButton = document.createElement('button');
      defaultButton.type = 'button';
      defaultButton.className = 'ghost model-default-fill';
      defaultButton.dataset.fillDefault = model.id;
      defaultButton.textContent = '默认';
      defaultButton.title = `填入默认显示名：${defaultName}`;
      defaultButton.setAttribute('aria-label', `填入默认显示名 ${defaultName}`);
      defaultButton.addEventListener('click', () => {
        if (isBusy()) return;
        input.value = defaultName.slice(0, input.maxLength);
        input.focus();
      });
      nameWrap.append(input, defaultButton);
      nameCell.append(nameWrap);
      const endpointCell = document.createElement('td');
      const endpointWrap = document.createElement('span');
      endpointWrap.className = 'field select model-endpoint-select';
      const endpoint = document.createElement('select');
      endpoint.dataset.endpointModel = model.id;
      endpoint.title = '指定该模型的请求格式；留空保持桥接默认';
      const endpointModes = [
        ['', '未设置（默认）'],
        ['chat', 'OpenAI Chat'],
        ['responses', 'Responses'],
        ['anthropic', 'Anthropic']
      ];
      for (const [value, label] of endpointModes) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        if ((savedEndpoints[model.id] || '') === value) option.selected = true;
        endpoint.append(option);
      }
      endpointWrap.append(endpoint);
      endpointCell.append(endpointWrap);
      // Per-model default Context / Effort preset. The engine marks the chosen
      // combination as the default variant; a Cursor-side manual selection
      // still wins for that client. Unsupported values fall back with a hint.
      const savedPreset = savedPresets[model.id] || {};
      const allowedContexts = presetContextsFor(model);
      const contextCell = document.createElement('td');
      contextCell.dataset.presetCell = '';
      const contextWrap = document.createElement('span');
      contextWrap.className = 'field select model-endpoint-select';
      const contextSelect = document.createElement('select');
      contextSelect.dataset.presetContext = model.id;
      contextSelect.title = '该模型默认变体使用的 Context 档位；Cursor 模型菜单里手动选择的偏好优先';
      const contextChoices = [['', '跟随默认'], ...allowedContexts.map((value) => [value, presetContextLabel(value)])];
      if (savedPreset.context && !allowedContexts.includes(savedPreset.context)) {
        contextChoices.push([savedPreset.context, `${presetContextLabel(savedPreset.context)}（不支持）`]);
      }
      for (const [value, label] of contextChoices) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        if ((savedPreset.context || '') === value) option.selected = true;
        contextSelect.append(option);
      }
      contextWrap.append(contextSelect);
      contextCell.append(contextWrap);
      const effortCell = document.createElement('td');
      effortCell.dataset.presetCell = '';
      const effortWrap = document.createElement('span');
      effortWrap.className = 'field select model-endpoint-select';
      const effortSelect = document.createElement('select');
      effortSelect.dataset.presetEffort = model.id;
      effortSelect.title = '该模型默认变体使用的思考程度（Effort）';
      const effortChoices = [['', '跟随默认'], ...Object.entries(PRESET_EFFORTS)];
      if (savedPreset.effort && !Object.hasOwn(PRESET_EFFORTS, savedPreset.effort)) {
        effortChoices.push([savedPreset.effort, `${savedPreset.effort}（不支持）`]);
      }
      for (const [value, label] of effortChoices) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        if ((savedPreset.effort || '') === value) option.selected = true;
        effortSelect.append(option);
      }
      effortWrap.append(effortSelect);
      effortCell.append(effortWrap);
      const fastCell = document.createElement('td');
      fastCell.dataset.presetCell = '';
      const fastWrap = document.createElement('span');
      fastWrap.className = 'field select model-endpoint-select';
      const fastSelect = document.createElement('select');
      fastSelect.dataset.presetFast = model.id;
      fastSelect.title = '该模型默认变体是否开启 Fast（更快但消耗更多用量）；Cursor 模型菜单里手动选择的偏好优先';
      const fastChoices = [['', '跟随默认'], ...PRESET_FASTS];
      const savedFast = savedPresetFastValue(savedPreset);
      for (const [value, label] of fastChoices) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        if (savedFast === value) option.selected = true;
        fastSelect.append(option);
      }
      fastWrap.append(fastSelect);
      fastCell.append(fastWrap);
      const presetWarn = document.createElement('span');
      presetWarn.className = 'model-preset-warn';
      presetWarn.hidden = true;
      const refreshPresetWarning = () => {
        const context = contextSelect.value;
        const effort = effortSelect.value;
        const parts = [];
        if (context && !allowedContexts.includes(context)) {
          parts.push(`Context 预设 ${presetContextLabel(context)} 已不受当前模型支持，将回退默认`);
        }
        if (effort && !Object.hasOwn(PRESET_EFFORTS, effort)) {
          parts.push(`Effort 预设 ${effort} 已不受当前模型支持，将回退默认`);
        }
        presetWarn.hidden = parts.length === 0;
        presetWarn.textContent = parts.join('；');
      };
      contextSelect.addEventListener('change', refreshPresetWarning);
      effortSelect.addEventListener('change', refreshPresetWarning);
      refreshPresetWarning();
      contextCell.append(presetWarn);
      const actionCell = document.createElement('td');
      actionCell.className = 'action-col';
      const rowTest = document.createElement('button');
      rowTest.type = 'button';
      rowTest.className = 'ghost row-test';
      rowTest.dataset.testModel = model.id;
      rowTest.textContent = '测试';
      const rowSave = document.createElement('button');
      rowSave.type = 'button';
      rowSave.className = 'ghost row-save';
      rowSave.dataset.saveModel = model.id;
      rowSave.textContent = '保存';
      actionCell.append(rowTest, rowSave);
      tr.append(dragCell, modelCell, showCell, nameCell, endpointCell, contextCell, effortCell, fastCell, actionCell);
      rows.push(tr);
    }
    body.replaceChildren(...rows);
    $('modelNamesTable').hidden = rows.length === 0;
    const custom = [...seen].filter((id) => savedNames[id]).length;
    const hiddenCount = [...seen].filter((id) => hidden.has(id)).length;
    const unconnectedCount = connectedSet
      ? [...seen].filter((id) => !connectedSet.has(id)).length
      : 0;
    $('modelNamesState').textContent = rows.length
      ? `${rows.length} 个模型${custom ? ` · ${custom} 个自定义` : ''}${hiddenCount ? ` · ${hiddenCount} 个隐藏` : ''}${unconnectedCount ? ` · ${unconnectedCount} 个未连接` : ''}`
      : '当前没有模型目录';
    $('modelNamesHint').textContent = rows.length
      ? '拖动排序、勾选「菜单」、设置显示名、请求格式与预设；显示名请避免与官方模型同名；显示名列点「默认」可快速填入 Magpie 原名；「未连接」模型不会出现在 Grok Build 菜单。'
      : '当前没有可用的模型目录；连接模型或刷新页面后即可在这里自定义显示名。';
    filterModelRows();
  }

  function filterModelRows() {
    const term = $('modelSearch').value.trim().toLowerCase();
    for (const row of document.querySelectorAll('#modelNameRows tr')) {
      // Match the model id and its display name only: the row also carries the
      // request-format select, whose option labels ("OpenAI", "Responses"…)
      // would otherwise make every row match a protocol keyword.
      const name = row.querySelector('input[data-model-id]')?.value || '';
      const haystack = `${row.dataset.modelId || ''} ${name}`.toLowerCase();
      row.hidden = !!term && !haystack.includes(term);
    }
  }

  async function loadStatus({quiet = false} = {}) {
    try {
      const data = await api('/api/status');
      // The server's exclusive job is the authoritative lock: a reloaded page
      // or a second panel must show the same "数据库清理" state instead of
      // offering buttons the server would refuse with a 409.
      serverBusy = data.busy || null;
      render(data.overview, {quiet});
      maybeReportCleanup(data);
      setBusy(!!busy);
      if (data.job?.state === 'running' && !activeJob) startJobWatcher(data.job);
      // Non-blocking: the switches in the settings card need both CLI states,
      // but a slow `--version` probe must not delay the status render.
      loadAgentCli();
      loadGrokCli();
      loadRemoteSsh();
    } catch (error) {
      if (!quiet) notice(`读取状态失败：${error.message}`, 'error');
      $('dot').dataset.state = 'error';
      // A refused token is not an unreachable service: the page itself is
      // stale and only a reload can fix it.
      $('stateText').textContent = error.stale ? '控制口令已过期，请刷新页面' : '控制服务不可达';
    }
  }

  function output(text, kind = '') {
    const box = $('output');
    box.hidden = false;
    box.dataset.kind = kind;
    box.textContent = text;
  }

  function jobLabel(action) {
    return {auto: '自动初始化', start: '启动', restart: '重启', reset: '强制重置', setup: '后台初始化', import: '手动导入引擎'}[action] || '后台初始化';
  }

  function showJobProgress(job) {
    const label = jobLabel(job.action);
    const progress = progressText(job.progress);
    $('busy').hidden = false;
    $('busy').textContent = `正在执行「${label}」${progress ? ` · ${progress}` : ''}，请稍候…`;
    output(`$ ${label}\n后台执行中${progress ? `：${progress}` : '…'}`);
  }

  // The installer runs in a detached worker; follow /api/status until the job
  // state file reports done/failed. Survives page refreshes: loadStatus starts
  // the same watcher when it sees a running job.
  function startJobWatcher(job) {
    if (!job || job.state !== 'running') return;
    const identity = (entry) => `${entry?.startedAt || ''}|${entry?.workerPid || ''}|${entry?.action || ''}`;
    if (activeJob && identity(activeJob) === identity(job)) return;
    if (jobPollTimer) clearTimeout(jobPollTimer);
    activeJob = {...job};
    serverBusy = {
      label: jobLabel(job.action),
      startedAt: job.startedAt || new Date().toISOString(),
      elapsedMs: 0,
      action: job.action,
      ...(job.progress ? {progress: job.progress} : {})
    };
    setBusy(!!busy);
    showJobProgress(job);
    const tick = async () => {
      jobPollTimer = null;
      let data;
      try {
        data = await api('/api/status');
      } catch (error) {
        if (error?.stale) return;
        jobPollTimer = setTimeout(tick, 2000);
        return;
      }
      serverBusy = data.busy || null;
      if (data.overview) render(data.overview, {quiet: true});
      const current = data.job || null;
      if (current && current.state === 'running') {
        activeJob = {...current};
        showJobProgress(current);
        setBusy(!!busy);
        jobPollTimer = setTimeout(tick, 800);
        return;
      }
      const label = jobLabel(current?.action || activeJob?.action);
      activeJob = null;
      const tail = current?.logTail || '';
      if (current?.state === 'done') {
        output(`[成功] ${label}完成\n${tail}`.trim());
        notice(`${label}完成`, 'ok');
      } else {
        const error = current ? `${current.error || '安装失败'}${current.detail ? `：${current.detail}` : ''}` : '安装任务状态丢失';
        output(`[失败] ${error}\n${tail}`.trim(), 'error');
        notice(`${label}失败：${error}`, 'error');
      }
      setBusy(!!busy);
      loadStatus({quiet: true});
    };
    jobPollTimer = setTimeout(tick, 400);
  }

  async function uploadEngineFile(file) {
    if (!file || isBusy()) return;
    busy = '导入引擎';
    setBusy(true);
    notice('');
    output(`正在上传并校验引擎文件：${file.name}（${bytes(file.size)}）…`);
    try {
      const response = await fetch(apiPath('/api/engine/import'), {
        method: 'POST',
        headers: {'content-type': 'application/octet-stream', [tokenHeader]: TOKEN},
        body: file,
        cache: 'no-store'
      });
      let data = null;
      try { data = await response.json(); } catch { /* non-JSON error body */ }
      if (response.status === 403 && data?.error === '控制口令无效') {
        if (reloadForStaleToken()) return;
      }
      if (!response.ok || !data || data.ok === false) {
        throw new Error(data?.error || `HTTP ${response.status}`);
      }
      output(`[成功] 引擎文件已导入${data.engine?.digest ? '，SHA-256 校验通过' : ''}，正在初始化后台…`);
      notice('引擎文件校验通过，正在初始化后台…');
      if (data.job) startJobWatcher(data.job);
    } catch (error) {
      output(`[失败] 导入引擎失败：${error.message}`, 'error');
      notice(`导入引擎失败：${error.message}`, 'error');
    } finally {
      busy = null;
      setBusy(false);
      loadStatus({quiet: true});
    }
  }

  // Fallback for a certificate trust failure: retry only the trust step from
  // the console instead of rerunning the whole setup (issue #53).
  async function installCertificate() {
    if (isBusy()) return;
    busy = '安装证书';
    setBusy(true);
    notice('');
    output('$ 安装桥接证书到本机「受信任的根证书颁发机构」\n执行中…若弹出管理员确认窗口请选择「是」…');
    try {
      const response = await fetch(apiPath('/api/certificate'), {
        method: 'POST',
        headers: {'content-type': 'application/json', [tokenHeader]: TOKEN},
        body: '{}',
        cache: 'no-store'
      });
      let data = null;
      try { data = await response.json(); } catch { /* non-JSON error body */ }
      if (response.status === 403 && data?.error === '控制口令无效') {
        if (reloadForStaleToken()) return;
      }
      const lines = Array.isArray(data?.log) ? data.log.join('\n') : '';
      if (!response.ok || !data || data.ok === false) {
        const error = data?.error || `HTTP ${response.status}`;
        const manual = data?.manualCommand
          ? `\n手动兜底：在管理员终端运行以下命令，或双击证书选择「本地计算机 → 受信任的根证书颁发机构」手动导入：\n${data.manualCommand}\n证书路径：${data.cert || '未知'}`
          : '';
        output(`[失败] 安装证书失败：${error}${manual}${lines ? `\n${lines}` : ''}`.trim(), 'error');
        notice(`安装证书失败：${error}`, 'error');
        return;
      }
      const message = data.already
        ? '桥接证书已在本机「受信任的根证书颁发机构」中，无需重复安装'
        : '已将桥接证书加入本机「受信任的根证书颁发机构」';
      output(`[成功] ${message}${lines ? `\n${lines}` : ''}`.trim());
      notice(data.already ? '桥接证书已受信任；请点「启动」继续初始化' : `${message}；请点「启动」继续初始化`, 'ok');
    } catch (error) {
      output(`[失败] 安装证书失败：${error.message}`, 'error');
      notice(`安装证书失败：${error.message}`, 'error');
    } finally {
      busy = null;
      setBusy(false);
      loadStatus({quiet: true});
    }
  }

  async function runAction(action) {
    if (isBusy()) return;
    if (action !== 'status' && !serviceSupported) {
      notice('当前平台暂不支持自动安装后台服务；可在源码目录直接使用控制台', 'warning');
      return;
    }
    busy = action;
    setBusy(true);
    const label = {start: '启动', stop: '停止', status: '状态', restart: '重启', reset: '强制重置'}[action] || action;
    const win = lastOverview?.platform === 'win32';
    const linux = lastOverview?.platform === 'linux';
    const command = action === 'status'
      ? (win ? 'install.js status' : 'bash setup.command status')
      : (action === 'stop'
        ? (win ? '停止后台进程 + 还原 Grok Build 代理'
          : linux ? 'systemctl --user stop + 停止后台进程 + 还原 Grok Build 代理'
          : 'launchctl bootout + 停止后台进程 + 还原 Grok Build 代理')
        : (action === 'restart'
          ? (win ? '停止后台进程 + install.js setup'
            : linux ? 'systemctl --user stop + 杀掉后台进程 + bash setup.command'
            : 'launchctl bootout + 杀掉后台进程 + bash setup.command')
          : (action === 'reset'
            ? `${win ? '结束所有桥接进程' : 'launchctl bootout + 结束所有桥接进程'} + 备份并重置运行态 + ${win ? 'install.js setup' : 'bash setup.command'}`
            : (win ? 'install.js setup' : 'bash setup.command'))));
    output(`$ ${command}\n执行中…`);
    notice('');
    try {
      const result = await api('/api/action', {method: 'POST', body: {action}});
      if (result.pending && result.job) {
        // The installer is a detached worker; the HTTP request returns as soon
        // as it starts and this page follows the job state file.
        output(`$ ${command}\n已转入后台执行…`);
        if (result.overview) render(result.overview);
        startJobWatcher(result.job);
        return;
      }
      const text = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      output(`${result.ok ? '[成功]' : '[失败]'} ${result.error || ''}\n${text || '（无输出）'}`.trim(), result.ok ? '' : 'error');
      if (result.overview) render(result.overview);
      if (result.ok) {
        if (action === 'reset') {
          const backup = result.reset?.backup ? prettyPath(result.reset.backup) : '';
          const warnings = result.reset?.warnings || [];
          notice(warnings.length
            ? `${label}完成${backup ? `，运行态已备份到 ${backup}` : ''}；注意：${warnings.join('；')}`
            : `${label}完成${backup ? `：运行态已备份到 ${backup}` : ''}，后台已重新启动`,
            warnings.length ? 'warning' : 'ok');
        } else {
          notice(`${label}完成`, 'ok');
        }
      } else {
        notice(`${label}失败：${result.error || '未知错误'}`, 'error');
      }
    } catch (error) {
      const lock = error.code === 'busy' ? error.payload?.busy : null;
      if (lock) {
        // The action never ran: this is a server-side lock, not a failure.
        // Cleanup restarts the bridge itself, so a manual restart is moot.
        const hint = lock.label === '数据库清理'
          ? '数据库清理仍在后台进行，完成后会自动重启桥接，无需手动重启。请稍候再试。'
          : `正在执行「${lock.label}」，请稍候再试。`;
        output(`[等待] ${label}未执行：${hint}`);
        notice(hint, 'warning');
        serverBusy = lock;
        setBusy(!!busy);
      } else {
        output(`[失败] ${error.message}`, 'error');
        notice(`${label}失败：${error.message}`, 'error');
      }
    } finally {
      busy = null;
      setBusy(false);
      loadStatus({quiet: true});
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    const beforeMode = lastOverview?.settings?.values?.runMode;
    const beforeSubagentMode = lastOverview?.settings?.values?.subagentMode;
    const beforeHttpProtocol = lastOverview?.settings?.values?.httpProtocol;
    const beforeOfficialModels = lastOverview?.settings?.values?.showOfficialModels;
    const beforeTraces = lastOverview?.settings?.values?.tracesRetentionDays;
    const beforeSessions = lastOverview?.settings?.values?.sessionsRetentionDays;
    // The first /api/status response fills this form, and on Windows the
    // status probe (PowerShell process/registry checks) can take a moment.
    // Saving before it lands must not turn the still-empty inputs into 0 or
    // '' — the server reads those as "invalid" or "reset to default". Post
    // only the fields that actually carry a value; the rest keep the value
    // already stored in bridge-settings.json.
    const body = {};
    for (const key of ['runMode', 'subagentMode', 'orcaTakeover', 'httpProtocol']) {
      if ($(key).value) body[key] = $(key).value;
    }
    if ($('showOfficialModels').value === 'on' || $('showOfficialModels').value === 'off') {
      body.showOfficialModels = $('showOfficialModels').value === 'on';
    }
    // Agent Review settings live in their own card and are saved there, so
    // this form never rewrites them.
    for (const key of ['refreshSeconds', 'gatewayGraceSeconds', 'logLimitMB', 'logsMaxMB', 'diagnosticsKeep', 'diagnosticsMaxMB', 'databaseSoftLimitMB', 'tracesRetentionDays', 'sessionsRetentionDays']) {
      const raw = $(key).value.trim();
      if (raw !== '') body[key] = Number(raw);
    }
    if (!Object.keys(body).length) {
      $('settingsHint').textContent = '参数尚未加载完成，请稍候再保存';
      loadStatus({quiet: true});
      return;
    }
    try {
      const result = await api('/api/settings', {method: 'POST', body});
      // An old control service (still in memory from before the plugin update)
      // re-serialises only the settings keys it knows and silently drops new
      // ones. Never report "saved" when the response does not echo the value:
      // the supervisor would never see it.
      const dropped = Object.keys(body).filter((key) => (key === 'agentReview' || key === 'autoReview')
        ? JSON.stringify(result.settings?.[key]) !== JSON.stringify(body[key])
        : result.settings?.[key] !== body[key]);
      if (dropped.length) {
        $('settingsHint').textContent = `保存未生效（${dropped.join('、')}）：控制台服务可能仍在运行旧版本，请完全退出并重启 Magpie 后重试`;
        notice('控制台服务没有保存新参数：请重启 Magpie 以重新加载插件。', 'error');
        loadStatus({quiet: true});
        return;
      }
      // Mirror the saved values immediately: the summary and the overview are
      // painted from lastOverview, which the next poll may still fill from a
      // snapshot taken just before the write.
      if (lastOverview?.settings) lastOverview.settings.values = result.settings;
      httpProtocolDirty = false;
      fillSettings(result.settings);
      settingsFilled = true;
      renderSettingsState();
      const modeHint = beforeMode && beforeMode !== result.settings.runMode
        ? '运行模式已变更，引擎将在数秒内自动重启，当前对话可能中断一次；'
        : '';
      const subagentHint = beforeSubagentMode && beforeSubagentMode !== result.settings.subagentMode
        ? '子代理模式已变更，引擎将在数秒内自动重启，下一次 Task 调用生效；'
        : '';
      const httpProtocolHint = beforeHttpProtocol !== undefined && beforeHttpProtocol !== result.settings.httpProtocol
        ? `请求协议选择已变更（${HTTP_PROTOCOLS[result.settings.httpProtocol] || result.settings.httpProtocol}）：正在自动切换（Cursor 设置已更新，Grok Build 传输会热切换，3.34+ 的 grok-agents 会自动重载），无需手动重启 Grok Build，当前对话可能中断一次；`
        : '';
      const officialModelsHint = beforeOfficialModels !== undefined && beforeOfficialModels !== result.settings.showOfficialModels
        ? (result.settings.showOfficialModels
          ? '已开启 Grok Build 官方模型：引擎将在数秒内自动重启并合并官方目录（正在生成的回复可能中断一次）；若模型菜单没有变化，请重新打开模型选择器，仍不生效时重启一次 Grok Build；'
          : '已关闭 Grok Build 官方模型：引擎将在数秒内自动重启，模型列表只保留 Magpie 模型（正在生成的回复可能中断一次）；')
        : '';
      // A background process started by the previous plugin build ignores new
      // settings fields no matter what this (already updated) service writes.
      const staleRuntime = lastOverview?.runtime?.version && lastOverview?.version
        && lastOverview.runtime.version !== lastOverview.version
        ? `后台仍在运行 v${lastOverview.runtime.version}（已安装 v${lastOverview.version}），请点「重启」后新参数才会生效；`
        : '';
      const retentionHint = beforeTraces !== result.settings.tracesRetentionDays || beforeSessions !== result.settings.sessionsRetentionDays
        ? '保留策略已更新，下一轮后台清理生效；'
        : '';
      const orcaHint = result.orca?.pending === 'running'
        ? `Orca 正在运行，${result.settings.orcaTakeover === 'on' ? '接管' : '取消接管'}将在其退出后自动完成；`
        : (result.orca?.reason === 'foreign-override'
          ? 'Orca 已配置自定义 cursor 命令，兜底接管未改动；'
          : (result.orca?.reason === 'error'
            ? `Orca 配置写入失败：${result.orca.error || '未知错误'}；`
            : (result.orca?.reason === 'wrapper-missing'
              ? '未安装 cursor-agent 包装器，已跳过 Orca 兜底接管；'
              : (result.orca?.reason === 'missing'
                ? '未检测到 Orca，接管意图已记录；'
                : (result.orca?.changed
                  ? `Orca 配置已${result.settings.orcaTakeover === 'on' ? '写入' : '移除'}；`
                  : '')))));
      $('settingsHint').textContent = `已保存：${staleRuntime}${modeHint}${subagentHint}${httpProtocolHint}${officialModelsHint}${retentionHint}${orcaHint}同步间隔与容错下一轮生效，日志上限下次后台启动生效`;
      loadStatus({quiet: true});
      loadAgentCli({force: true});
      loadGrokCli({force: true});
    } catch (error) {
      $('settingsHint').textContent = `保存失败：${error.message}`;
    }
  }

  // Help text lives in data-tip attributes: CSS shows it on hover/focus, and
  // a click pins it for touch screens. Only one tip stays open at a time so
  // the grouped card never turns into a pile of overlapping bubbles.
  function initSettingTips() {
    // One delegated handler covers every tip: the settings form, both CLI
    // cards (rebuilt at runtime) and the title note. Click or Enter pins it.
    const close = () => {
      for (const tip of document.querySelectorAll('.tip.open')) tip.classList.remove('open');
    };
    document.addEventListener('click', (event) => {
      const tip = event.target.closest?.('.tip');
      if (!tip) { close(); return; }
      event.preventDefault();
      const open = !tip.classList.contains('open');
      close();
      if (open) tip.classList.add('open');
    });
    document.addEventListener('keydown', (event) => {
      const tip = event.target.closest?.('.tip');
      if (!tip) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        tip.click();
      } else if (event.key === 'Escape') {
        tip.classList.remove('open');
        tip.blur();
      }
    });
  }

  // Menu preferences live beside the other bridge settings, so every save
  // sends the complete object and changes one part at a time.
  function visibleModelOrder(saved) {
    const visible = [...document.querySelectorAll('#modelNameRows tr')]
      .map((row) => row.dataset.modelId)
      .filter(Boolean);
    const known = new Set(visible);
    return [...visible, ...(saved || []).filter((id) => !known.has(id))];
  }

  async function saveModelSettings(overrides, successText) {
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return null;
    }
    try {
      const result = await api('/api/settings', {method: 'POST', body: {
        runMode: values.runMode,
        subagentMode: values.subagentMode,
        refreshSeconds: values.refreshSeconds,
        gatewayGraceSeconds: values.gatewayGraceSeconds,
        logLimitMB: values.logLimitMB,
        modelNames: values.modelNames,
        modelOrder: values.modelOrder,
        modelHidden: values.modelHidden,
        modelEndpoints: values.modelEndpoints,
        modelPresets: values.modelPresets,
        ...overrides
      }});
      if (lastOverview?.settings) lastOverview.settings.values = result.settings;
      $('modelNamesStatus').textContent = successText;
      loadStatus({quiet: true});
      return result;
    } catch (error) {
      $('modelNamesStatus').textContent = `保存失败：${error.message}`;
      return null;
    }
  }

  // Save every visible row plus the current drag order.
  async function saveModelNames() {
    if (isBusy()) return;
    const inputs = [...document.querySelectorAll('#modelNameRows input[data-model-id]')];
    if (!inputs.length) {
      $('modelNamesStatus').textContent = '当前没有可编辑的模型目录';
      return;
    }
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return;
    }
    // Merge instead of replace: the catalogue may not list every configured
    // model (gateway offline), and those entries must survive a save.
    const names = {...(values.modelNames || {})};
    for (const input of inputs) {
      const id = input.dataset.modelId;
      const value = input.value.trim();
      if (value) names[id] = value;
      else delete names[id];
    }
    const modelHidden = [...document.querySelectorAll('#modelNameRows tr')]
      .filter((row) => row.dataset.modelId && row.querySelector('input[data-show-model]')?.checked === false)
      .map((row) => row.dataset.modelId);
    // Per-model request format: empty value removes the override so the model
    // falls back to the bridge default.
    const modelEndpoints = {...(values.modelEndpoints || {})};
    for (const select of document.querySelectorAll('#modelNameRows select[data-endpoint-model]')) {
      const id = select.dataset.endpointModel;
      const value = select.value;
      if (value) modelEndpoints[id] = value;
      else delete modelEndpoints[id];
    }
    // Per-model Context/Effort/Fast presets; an empty set removes the model's
    // preset so its default variant follows the computed catalogue default.
    const modelPresets = {...(values.modelPresets || {})};
    for (const row of document.querySelectorAll('#modelNameRows tr')) {
      const id = row.dataset.modelId;
      if (!id) continue;
      const context = row.querySelector('select[data-preset-context]')?.value || '';
      const effort = row.querySelector('select[data-preset-effort]')?.value || '';
      const fast = presetFastSetting(row.querySelector('select[data-preset-fast]')?.value || '');
      if (context || effort || fast !== undefined) {
        modelPresets[id] = {
          ...(context ? {context} : {}),
          ...(effort ? {effort} : {}),
          ...(fast !== undefined ? {fast} : {})
        };
      } else {
        delete modelPresets[id];
      }
    }
    // Request formats feed the engine's model hash, so changing one retires the
    // old model id: the user must refresh Cursor's model list and pick again.
    const previousEndpoints = values.modelEndpoints || {};
    const endpointsChanged = [...new Set([...Object.keys(previousEndpoints), ...Object.keys(modelEndpoints)])]
      .some((id) => (previousEndpoints[id] || '') !== (modelEndpoints[id] || ''));
    busy = '保存模型设置';
    setBusy(true);
    $('modelNamesStatus').textContent = '正在保存…';
    const result = await saveModelSettings(
      {modelNames: names, modelOrder: visibleModelOrder(values.modelOrder), modelHidden, modelEndpoints, modelPresets},
      '已保存全部显示名、顺序、菜单显示、请求格式与预设'
    );
    busy = null;
    setBusy(false);
    if (result) {
      if (endpointsChanged) {
        showEndpointSavedDialog();
        $('modelNamesStatus').textContent = '请求格式已保存：请到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型';
      }
      for (const input of inputs) input.value = result.settings.modelNames?.[input.dataset.modelId] || '';
    }
  }

  // Row-level save: only this model's display name changes.
  async function saveModelRow(id) {
    if (isBusy()) return;
    const row = [...document.querySelectorAll('#modelNameRows tr')]
      .find((item) => item.dataset.modelId === id);
    const input = row?.querySelector('input[data-model-id]');
    if (!input) return;
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return;
    }
    const names = {...(values.modelNames || {})};
    const value = input.value.trim();
    if (value) names[id] = value;
    else delete names[id];
    // The request format is edited in the same row, so a row save must submit
    // it too; otherwise changing the select and clicking 保存 silently does
    // nothing while 保存全部 is the only path that works.
    const select = row.querySelector('select[data-endpoint-model]');
    const endpoints = {...(values.modelEndpoints || {})};
    const previousEndpoint = endpoints[id] || '';
    const nextEndpoint = select?.value || '';
    if (nextEndpoint) endpoints[id] = nextEndpoint;
    else delete endpoints[id];
    const endpointChanged = previousEndpoint !== nextEndpoint;
    // The preset selects live in the same row, so a row save submits them too.
    const contextSelect = row.querySelector('select[data-preset-context]');
    const effortSelect = row.querySelector('select[data-preset-effort]');
    const fastSelect = row.querySelector('select[data-preset-fast]');
    const presets = {...(values.modelPresets || {})};
    const nextContext = contextSelect?.value || '';
    const nextEffort = effortSelect?.value || '';
    const nextFast = presetFastSetting(fastSelect?.value || '');
    if (nextContext || nextEffort || nextFast !== undefined) {
      presets[id] = {
        ...(nextContext ? {context: nextContext} : {}),
        ...(nextEffort ? {effort: nextEffort} : {}),
        ...(nextFast !== undefined ? {fast: nextFast} : {})
      };
    } else {
      delete presets[id];
    }
    busy = '保存模型设置';
    setBusy(true);
    $('modelNamesStatus').textContent = '正在保存…';
    const result = await saveModelSettings(
      {modelNames: names, modelEndpoints: endpoints, modelPresets: presets},
      endpointChanged
        ? `已保存 ${input.placeholder || id} 的显示名与请求格式`
        : `已保存 ${input.placeholder || id} 的显示名与预设`
    );
    busy = null;
    setBusy(false);
    if (result) {
      input.value = result.settings.modelNames?.[id] || '';
      if (select) select.value = result.settings.modelEndpoints?.[id] || '';
      const savedPreset = result.settings.modelPresets?.[id] || {};
      if (contextSelect) contextSelect.value = savedPreset.context || '';
      if (effortSelect) effortSelect.value = savedPreset.effort || '';
      if (fastSelect) fastSelect.value = savedPresetFastValue(savedPreset);
      if (endpointChanged) {
        showEndpointSavedDialog();
        $('modelNamesStatus').textContent = '请求格式已保存：请到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型';
      }
    }
  }

  async function testModelRow(id, button) {
    if (isBusy()) return;
    button.disabled = true;
    button.textContent = '测试中…';
    try {
      const data = await api('/api/agent/test', {method: 'POST', body: {model: id}});
      button.textContent = `${numberText(data.latencyMs)}ms`;
      button.title = String(data.text || '通过');
      $('modelNamesStatus').textContent = `${id} 测试通过 · ${String(data.text || '').slice(0, 80)}`;
    } catch (error) {
      button.textContent = '失败';
      button.title = error.message;
      $('modelNamesStatus').textContent = `${id} 测试失败：${error.message}`;
      notice(`模型测试失败：${error.message}`, 'error');
    } finally {
      button.disabled = false;
    }
  }

  // Dragging saves the order immediately; names are left exactly as configured
  // so an unsaved edit in another row is never committed by a drag.
  async function saveModelOrder() {
    if (isBusy()) return;
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return;
    }
    const rows = $('modelNameRows');
    const previous = [...rows.children];
    busy = '保存模型顺序';
    setBusy(true);
    $('modelNamesStatus').textContent = '正在保存顺序…';
    const result = await saveModelSettings(
      {modelOrder: visibleModelOrder(values.modelOrder)},
      '顺序已保存，Grok Build 菜单将在数秒内刷新'
    );
    busy = null;
    setBusy(false);
    if (!result) rows.replaceChildren(...previous);
  }

  // ---- Grok Build 存储（state.vscdb） ----
  let storeOverview = null;
  let storeWorkspaceList = [];
  let storeLoading = false;
  let storeOffset = 0;
  let storeDetail = {id: '', offset: 0, total: 0};
  let storeScanning = '';
  let storeSizeToken = 0;
  let storeRangeReady = false;
  let storeSelected = new Set();
  let storeDeleteIds = [];
  let storeDeleteMode = 'selected';
  const storeScans = new Map();
  const STORE_MESSAGE_CAP = 1500;
  const CHAT_CHUNK = 30;
  const STORE_PAGE_SIZES = [10, 20, 50, 100];
  let storeChat = {messages: [], rendered: 0, id: ''};

  function storePageSize() {
    const value = Number($('storePageSize').value);
    return STORE_PAGE_SIZES.includes(value) ? value : 10;
  }

  function storeWorkspaceName(id) {
    const found = storeWorkspaceList.find((entry) => entry.id === id);
    return found ? found.name : (id ? id.slice(0, 8) : '—');
  }

  async function loadStore() {
    if (storeLoading) return;
    storeLoading = true;
    ensureStoreRangeDefaults();
    $('storeState').textContent = '读取中…';
    try {
      const [overview, workspaces] = await Promise.all([
        api('/api/cursor-store/overview'),
        api('/api/cursor-store/workspaces')
      ]);
      storeOverview = overview;
      storeWorkspaceList = workspaces.workspaces || [];
      renderStore();
      await loadStoreSessions({reset: true});
    } catch (error) {
      $('storeState').textContent = '读取失败';
      $('storeHint').textContent = `读取 Grok Build 存储失败：${error.message}`;
    } finally {
      storeLoading = false;
    }
  }

  function renderStore() {
    const store = storeOverview?.store;
    if (!store || !store.exists) {
      $('storeState').textContent = '未找到';
      $('storeHint').textContent = store
        ? `未找到 Grok Build 数据库：${store.path}。请确认 Grok Build 已安装并至少打开过一次。`
        : '未读取到 Grok Build 存储信息。';
      $('storeSummary').hidden = true;
      $('storeSessions').replaceChildren();
      $('storePager').hidden = true;
      return;
    }
    const composers = store.composers || {};
    $('storeState').textContent = `${bytes(store.file.size)} · ${numberText(composers.total || 0)} 会话`;
    $('storeHint').textContent = '浏览与统计只读，不会在打开面板时扫盘；删除与压缩是显式写操作，执行前必须完全退出 Grok Build。';
    $('storeSummary').replaceChildren(
      item('数据库文件', bytes(store.file.size), {mono: true, title: prettyPath(store.path)}),
      item('WAL / SHM', `${bytes(store.file.wal)} / ${bytes(store.file.shm)}`, {mono: true}),
      item('页数 × 页大小', `${numberText(store.page.pageCount)} × ${numberText(store.page.pageSize)} B`, {mono: true}),
      item('空闲页', numberText(store.page.freelistCount), {mono: true}),
      item('会话总数', numberText(composers.total || 0), {mono: true}),
      item('主 / 子代理', `${numberText((composers.total || 0) - (composers.subagents || 0))} / ${numberText(composers.subagents || 0)}`, {mono: true}),
      item('项目数', numberText(composers.workspaces || 0), {mono: true}),
      item('最近写入', timeText(store.file.updated))
    );
    $('storeSummary').hidden = false;

    const select = $('storeWorkspace');
    const current = select.value;
    const options = [new Option('全部项目', '')];
    for (const workspace of storeWorkspaceList) {
      options.push(new Option(`${workspace.name} · ${workspace.id.slice(0, 6)}`, workspace.id));
    }
    select.replaceChildren(...options);
    select.value = current;

    const free = (store.page.freelistCount || 0) * (store.page.pageSize || 0);
    $('storeScanHint').textContent = free > 0
      ? `按类统计（缓存 2 分钟）· 当前空闲页约 ${bytes(free)}`
      : '按类统计（缓存 2 分钟）· 粗体两类默认 1/16 采样';
    renderStoreScans(storeOverview.categories || []);
    renderStoreActions(storeOverview.actions || []);
  }

  function renderStoreScans(categories) {
    const table = document.createElement('table');
    table.className = 'db-table store-scan-table';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const text of ['类别', '行数', '体积', '操作']) {
      const th = document.createElement('th');
      th.textContent = text;
      headRow.append(th);
    }
    head.append(headRow);
    const body = document.createElement('tbody');
    for (const category of categories) {
      const scan = storeScans.get(category.id);
      const row = document.createElement('tr');
      const name = document.createElement('td');
      name.textContent = category.label;
      name.title = category.hint;
      if (category.heavy) name.className = 'store-heavy';
      const rows = document.createElement('td');
      rows.className = 'mono';
      rows.textContent = scan ? `${scan.sampled ? '≈' : ''}${numberText(scan.rows)}` : '—';
      const size = document.createElement('td');
      size.className = 'mono';
      size.textContent = scan ? bytes(scan.bytes) : '—';
      if (scan) size.title = `${scan.sampled ? '1/16 采样估算' : '精确统计'} · ${numberText(scan.elapsedMs)} ms`;
      const action = document.createElement('td');
      action.className = 'store-scan-actions';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.textContent = storeScanning === category.id ? '统计中…' : (category.heavy ? '估算' : '统计');
      button.disabled = Boolean(storeScanning);
      button.addEventListener('click', () => loadStoreScan(category.id, category.heavy ? 'estimate' : 'exact'));
      action.append(button);
      if (category.heavy && scan) {
        const exact = document.createElement('button');
        exact.type = 'button';
        exact.className = 'ghost';
        exact.textContent = '精确';
        exact.disabled = Boolean(storeScanning);
        exact.addEventListener('click', () => loadStoreScan(category.id, 'exact'));
        action.append(exact);
      }
      row.append(name, rows, size, action);
      body.append(row);
    }
    table.append(head, body);
    $('storeScanBody').replaceChildren(table);
  }

  function renderStoreActions(actions) {
    const wrap = document.createElement('div');
    wrap.className = 'store-actions';
    for (const action of actions) {
      const row = document.createElement('div');
      row.className = 'cleanup-row';
      const copy = document.createElement('div');
      copy.className = 'cleanup-copy';
      const title = document.createElement('strong');
      title.textContent = action.title;
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = action.hint;
      const code = document.createElement('code');
      code.className = 'store-command';
      code.textContent = action.palette;
      copy.append(title, hint, code);
      row.append(copy);
      wrap.append(row);
    }
    $('storeActions').replaceChildren(wrap);
  }

  async function loadStoreScan(category, mode) {
    if (storeScanning) return;
    storeScanning = category;
    renderStoreScans(storeOverview?.categories || []);
    $('storeScanHint').textContent = mode === 'exact'
      ? '精确统计中，内容块类可能需要数分钟，请勿关闭面板…'
      : '估算中（读取 1/16 的行），约 15–30 秒…';
    try {
      const data = await api(`/api/cursor-store/scan?category=${encodeURIComponent(category)}&mode=${mode}`);
      storeScans.set(category, data.scan);
      $('storeScanHint').textContent = `${data.scan.label}：${bytes(data.scan.bytes)} · ${numberText(data.scan.rows)} 行 · ${numberText(data.scan.elapsedMs)} ms${data.scan.cached ? '（缓存）' : ''}`;
    } catch (error) {
      $('storeScanHint').textContent = `统计失败：${error.message}`;
    } finally {
      storeScanning = '';
      renderStoreScans(storeOverview?.categories || []);
    }
  }

  function storeDateValue(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  // The custom range starts at "last 30 days" so the Apply button is useful
  // immediately; anything the user cannot parse falls back to "no bound".
  function ensureStoreRangeDefaults() {
    if (storeRangeReady) return;
    storeRangeReady = true;
    const today = new Date();
    $('storeSince').value = storeDateValue(new Date(today.getTime() - 30 * 86400000));
    $('storeUntil').value = storeDateValue(today);
  }

  function storeRangeParams() {
    const value = $('storeRange').value;
    if (value === 'custom') {
      const since = $('storeSince').value ? new Date(`${$('storeSince').value}T00:00:00`).getTime() : 0;
      const until = $('storeUntil').value ? new Date(`${$('storeUntil').value}T23:59:59.999`).getTime() : 0;
      return {
        since: Number.isFinite(since) && since > 0 ? since : 0,
        until: Number.isFinite(until) && until > 0 ? until : 0
      };
    }
    if (value === 'all') return {since: 0, until: 0};
    // recent-N keeps conversations active within N days; older-N keeps the
    // ones that have been idle for at least N days.
    const match = /^(recent|older)-(\d+)$/.exec(value);
    if (!match) return {since: 0, until: 0};
    const days = Number(match[2]);
    if (!Number.isFinite(days) || days <= 0) return {since: 0, until: 0};
    const cutoff = Date.now() - days * 86400000;
    return match[1] === 'recent' ? {since: cutoff, until: 0} : {since: 0, until: cutoff};
  }

  function storeFilterParams(offset, limit) {
    const params = new URLSearchParams({
      kind: $('storeKind').value,
      offset: String(offset),
      limit: String(limit)
    });
    const workspace = $('storeWorkspace').value;
    if (workspace) params.set('workspace', workspace);
    params.set('named', $('storeNamed').value);
    const mode = $('storeMode').value;
    if (mode) params.set('mode', mode);
    const range = storeRangeParams();
    if (range.since) params.set('since', String(range.since));
    if (range.until) params.set('until', String(range.until));
    return params;
  }

  function updateStoreSelection() {
    const count = storeSelected.size;
    $('storeBulk').hidden = count === 0;
    $('storeBulkInfo').textContent = `已选 ${numberText(count)} 个会话`;
  }

  async function loadStoreSessions({reset = false} = {}) {
    if (reset) storeOffset = 0;
    storeSelected.clear();
    updateStoreSelection();
    $('storeListHint').textContent = '读取会话…';
    const pageSize = storePageSize();
    const params = storeFilterParams(storeOffset, pageSize);
    try {
      const data = await api(`/api/cursor-store/sessions?${params}`);
      if (!data.supported) {
        $('storeListHint').textContent = '当前 Grok Build 版本没有 composerHeaders 表，无法列出会话。';
        $('storeSessions').replaceChildren();
        $('storePager').hidden = true;
        return;
      }
      renderStoreSessions(data.sessions || []);
      $('storeListHint').textContent = `共 ${numberText(data.total)} 个会话`;
      const pages = Math.max(1, Math.ceil(data.total / pageSize));
      $('storePager').hidden = data.total === 0;
      $('storePageInfo').textContent = data.total
        ? `第 ${Math.floor(storeOffset / pageSize) + 1} / ${pages} 页`
        : '';
      $('storePrev').disabled = storeOffset <= 0;
      $('storeNext').disabled = storeOffset + pageSize >= data.total;
    } catch (error) {
      $('storeListHint').textContent = `读取会话失败：${error.message}`;
    }
  }

  function renderStoreSessions(sessions) {
    if (!sessions.length) {
      $('storeSessions').replaceChildren(Object.assign(document.createElement('p'), {
        className: 'hint',
        textContent: '没有符合条件的会话。'
      }));
      return;
    }
    const table = document.createElement('table');
    table.className = 'db-table store-sessions';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    const selectAll = document.createElement('input');
    selectAll.type = 'checkbox';
    selectAll.ariaLabel = '选择当前页全部会话';
    selectAll.checked = sessions.every((session) => storeSelected.has(session.id));
    selectAll.addEventListener('change', () => {
      for (const session of sessions) {
        if (selectAll.checked) storeSelected.add(session.id);
        else storeSelected.delete(session.id);
      }
      for (const box of document.querySelectorAll('.store-row-check')) box.checked = selectAll.checked;
      updateStoreSelection();
    });
    const selectAllCell = document.createElement('th');
    selectAllCell.className = 'store-check-cell';
    selectAllCell.append(selectAll);
    headRow.append(selectAllCell);
    for (const text of ['ID', '会话', '项目', '体积', '更新时间', '类型', '']) {
      const th = document.createElement('th');
      th.textContent = text;
      headRow.append(th);
    }
    head.append(headRow);
    const body = document.createElement('tbody');
    for (const session of sessions) {
      const row = document.createElement('tr');
      const check = document.createElement('td');
      check.className = 'store-check-cell';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'store-row-check';
      box.checked = storeSelected.has(session.id);
      box.ariaLabel = `选择 ${session.name || session.id.slice(0, 8)}`;
      box.addEventListener('change', () => {
        if (box.checked) storeSelected.add(session.id);
        else storeSelected.delete(session.id);
        updateStoreSelection();
      });
      check.append(box);
      const name = document.createElement('td');
      name.textContent = session.name || `（未命名 ${session.id.slice(0, 8)}）`;
      name.title = session.id;
      const id = document.createElement('td');
      id.className = 'mono store-session-id';
      id.textContent = session.id.slice(0, 8);
      id.title = session.id;
      const workspace = document.createElement('td');
      workspace.textContent = storeWorkspaceName(session.workspaceId);
      workspace.title = session.workspaceId;
      const size = document.createElement('td');
      size.className = 'mono store-size-cell';
      size.dataset.id = session.id;
      size.textContent = '…';
      const updated = document.createElement('td');
      updated.className = 'mono';
      updated.textContent = timeText(session.lastUpdatedAt || session.createdAt);
      const kind = document.createElement('td');
      kind.textContent = session.archived ? '已归档' : (session.subagent ? '子代理' : '主会话');
      const open = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.textContent = '打开';
      button.addEventListener('click', () => openStoreSession(session.id));
      open.append(button);
      row.append(check, id, name, workspace, size, updated, kind, open);
      body.append(row);
    }
    table.append(head, body);
    $('storeSessions').replaceChildren(table);
    fillSessionSizes(sessions, ++storeSizeToken);
  }

  // Sizes arrive after the list so browsing is never blocked by byte totals:
  // the server resolves the whole page in one statement and caches per session.
  async function fillSessionSizes(sessions, token) {
    const ids = sessions.map((session) => session.id).filter(Boolean);
    if (!ids.length) return;
    try {
      const data = await api(`/api/cursor-store/sizes?ids=${encodeURIComponent(ids.join(','))}`);
      if (token !== storeSizeToken) return;
      for (const cell of document.querySelectorAll('.store-size-cell')) {
        const size = data.sizes?.[cell.dataset.id];
        if (!size) {
          cell.textContent = '—';
          continue;
        }
        cell.textContent = bytes(size.bytes);
        cell.title = `${numberText(size.messages)} 条记录（消息 / 工具 / 分片）+ 会话数据`;
      }
    } catch {
      if (token !== storeSizeToken) return;
      for (const cell of document.querySelectorAll('.store-size-cell')) cell.textContent = '—';
    }
  }

  // ---- 删除与压缩 ----

  function spaceTable(rows) {
    const table = document.createElement('table');
    table.className = 'db-table store-delete-table';
    const body = document.createElement('tbody');
    for (const [label, value] of rows) {
      const row = document.createElement('tr');
      const left = document.createElement('td');
      left.textContent = label;
      const right = document.createElement('td');
      right.textContent = value;
      row.append(left, right);
      body.append(row);
    }
    table.append(body);
    return table;
  }

  function storeDeleteReady() {
    const ready = $('storeDeleteCursor').checked && $('storeDeleteWord').value.trim() === '删除';
    $('storeDeleteGo').disabled = !ready || !storeDeleteIds.length;
  }

  async function openStoreDelete(ids, {mode = 'selected'} = {}) {
    storeDeleteIds = ids;
    storeDeleteMode = mode;
    const dialog = $('storeDeleteDialog');
    $('storeDeleteTitle').textContent = mode === 'filtered' ? '删除筛选结果' : '删除选中会话';
    $('storeDeleteMeta').textContent = `共 ${numberText(ids.length)} 个会话`;
    $('storeDeleteSummary').textContent = '正在统计将删除的数据…';
    $('storeDeleteHint').textContent = '';
    $('storeDeleteHint').className = 'hint';
    $('storeDeleteWord').value = '';
    $('storeDeleteCursor').checked = false;
    $('storeDeleteGo').disabled = true;
    if (!dialog.open) dialog.showModal();
    try {
      const data = await api(`/api/cursor-store/delete-preview?ids=${encodeURIComponent(ids.join(','))}`);
      const preview = data.preview;
      const kinds = Object.entries(preview.kinds)
        .filter(([, value]) => value.rows)
        .map(([kind, value]) => `${kind} ${numberText(value.rows)}`)
        .join(' · ');
      $('storeDeleteSummary').replaceChildren(
        spaceTable([
          ['会话', `${numberText(preview.ids.length)} 个`],
          ['数据行', `${numberText(preview.totalRows)} 行`],
          ['数据体积', bytes(preview.totalBytes)],
          ['数据库大小', bytes(data.size)],
          ['磁盘可用', data.free === null ? '未知' : bytes(data.free)]
        ]),
        Object.assign(document.createElement('p'), {className: 'hint', textContent: kinds})
      );
      $('storeDeleteHint').textContent = data.cursorRunning
        ? '检测到 Grok Build 正在运行：请完全退出 Grok Build 后再删除（关闭窗口不算）。'
        : '已确认 Grok Build 未运行。';
      $('storeDeleteHint').className = data.cursorRunning ? 'hint store-danger-text' : 'hint';
    } catch (error) {
      $('storeDeleteSummary').textContent = `统计失败：${error.message}`;
    }
  }

  async function confirmStoreDelete() {
    const button = $('storeDeleteGo');
    button.disabled = true;
    button.textContent = '删除中…';
    try {
      const data = await api('/api/cursor-store/delete', {method: 'POST', body: {ids: storeDeleteIds, confirm: true}});
      $('storeDeleteDialog').close();
      storeSelected.clear();
      updateStoreSelection();
      storeScans.clear();
      notice(`已删除 ${numberText(data.deleted.ids.length)} 个会话（${numberText(data.deleted.totalRows)} 行 / ${bytes(data.deleted.totalBytes)}）。空间需执行「压缩」后释放。`, 'ok');
      await loadStore();
    } catch (error) {
      $('storeDeleteHint').textContent = error.message;
      $('storeDeleteHint').className = 'hint store-danger-text';
    } finally {
      button.textContent = '确认删除';
      storeDeleteReady();
    }
  }

  async function deleteFilteredStore() {
    try {
      const data = await api(`/api/cursor-store/sessions?${storeFilterParams(0, 100)}`);
      if (!data.supported) return;
      if (!data.total) {
        notice('当前筛选没有会话。', 'error');
        return;
      }
      if (data.total > 100) {
        notice(`当前筛选有 ${numberText(data.total)} 个会话，超过单次上限 100；请缩小筛选范围后再试。`, 'error');
        return;
      }
      openStoreDelete(data.sessions.map((session) => session.id), {mode: 'filtered'});
    } catch (error) {
      notice(`读取筛选结果失败：${error.message}`, 'error');
    }
  }

  async function openStoreVacuum() {
    const dialog = $('storeVacuumDialog');
    $('storeVacuumMeta').textContent = '';
    $('storeVacuumSummary').textContent = '正在读取空间信息…';
    $('storeVacuumCursor').checked = false;
    $('storeVacuumGo').disabled = true;
    $('storeVacuumResult').textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await api('/api/cursor-store/overview?probe=1');
      const store = data.store;
      if (!store.exists) {
        $('storeVacuumSummary').textContent = '未找到 Grok Build 数据库。';
        return;
      }
      const freelist = (store.page.freelistCount || 0) * (store.page.pageSize || 0);
      $('storeVacuumSummary').replaceChildren(spaceTable([
        ['数据库大小', bytes(store.file.size)],
        ['空闲页', `${numberText(store.page.freelistCount)} · 约 ${bytes(freelist)}`],
        ['WAL', bytes(store.file.wal)],
        ['预计需要临时空间', `约 ${bytes(store.file.size)}`],
        ['磁盘可用', store.free === null ? '未知' : bytes(store.free)],
        ['Grok Build 状态', data.cursorRunning ? '运行中：请先完全退出' : '未运行']
      ]));
      $('storeVacuumMeta').textContent = data.cursorRunning
        ? '检测到 Grok Build 正在运行，压缩会被拒绝'
        : 'VACUUM 会重写整个数据库';
      $('storeVacuumMeta').className = data.cursorRunning ? 'hint store-danger-text' : 'hint';
    } catch (error) {
      $('storeVacuumSummary').textContent = `读取失败：${error.message}`;
    }
  }

  async function confirmStoreVacuum() {
    const button = $('storeVacuumGo');
    button.disabled = true;
    button.textContent = '压缩中…';
    $('storeVacuumResult').textContent = '正在重写数据库，请勿启动 Grok Build…';
    try {
      const data = await api('/api/cursor-store/vacuum', {method: 'POST', body: {confirm: true}});
      $('storeVacuumResult').textContent = `完成：${bytes(data.vacuum.before)} → ${bytes(data.vacuum.after)}，释放 ${bytes(data.vacuum.saved)}（${Math.round(data.vacuum.elapsedMs / 1000)} 秒）`;
      storeScans.clear();
      notice(`压缩完成，释放 ${bytes(data.vacuum.saved)}。`, 'ok');
      await loadStore();
    } catch (error) {
      $('storeVacuumResult').textContent = `压缩失败：${error.message}`;
    } finally {
      button.textContent = '确认压缩';
      $('storeVacuumGo').disabled = !$('storeVacuumCursor').checked;
    }
  }

  async function openStoreSession(id) {
    storeDetail = {id, total: 0};
    const dialog = $('storeDetailDialog');
    if (!dialog.open) dialog.showModal();
    $('storeDetailTitle').textContent = '会话';
    $('storeDetailMeta').textContent = '读取中…';
    $('storeMessages').replaceChildren();
    storeChat = {messages: [], rendered: 0, id};
    const tools = $('storeShowTools').checked ? '&tools=1' : '';
    try {
      const data = await api(`/api/cursor-store/session?id=${encodeURIComponent(id)}&limit=${STORE_MESSAGE_CAP}${tools}`);
      renderStoreSession(data.session);
    } catch (error) {
      $('storeDetailMeta').textContent = `读取失败：${error.message}`;
    }
  }

  function renderStoreSession(session) {
    storeDetail = {id: session.id, total: session.listTotal};
    $('storeDetailTitle').textContent = session.name || `会话 ${session.id.slice(0, 8)}`;
    $('storeToolCount').textContent = session.toolCount ? `（${numberText(session.toolCount)}）` : '';
    const meta = [
      storeWorkspaceName(session.workspaceId),
      session.subagent ? '子代理' : '主会话',
      session.archived ? '已归档' : '',
      `消息 ${numberText(session.messageCount)} 条`,
      session.toolCount ? `工具 ${numberText(session.toolCount)} 条` : '',
      session.fragmentCount ? `分片 ${numberText(session.fragmentCount)}` : '',
      bytes(session.messageBytes + session.toolBytes),
      `创建于 ${timeText(session.createdAt)}`
    ].filter(Boolean);
    if (session.truncated) meta.push(`仅载入前 ${numberText(STORE_MESSAGE_CAP)} 条`);
    $('storeDetailMeta').textContent = meta.join(' · ');
    const list = document.createElement('div');
    list.className = 'chat-list';
    $('storeMessages').replaceChildren(list);
    $('storeMessages').scrollTop = 0;
    storeChat = {messages: session.messages || [], rendered: 0, id: session.id};
    appendChatMessages();
    fillChatViewport();
  }

  // Chat messages keep the Cursor layout: user text in a bubble, assistant
  // text plain. Tool steps collapse to one line (verb + target) and expand
  // into params/result on click, instead of a tall card per call.
  function chatMessageNode(message) {
    if (message.kind === 'tool') return chatToolNode(message);
    const wrap = document.createElement('div');
    wrap.className = `chat-msg ${message.type === 1 ? 'chat-msg-user' : 'chat-msg-assistant'}`;
    const head = document.createElement('div');
    head.className = 'chat-msg-head';
    const role = document.createElement('strong');
    role.textContent = message.type === 1 ? '你' : 'Grok Build';
    const stats = document.createElement('span');
    stats.className = 'hint';
    stats.textContent = [
      message.createdAt ? timeText(message.createdAt) : '',
      bytes(message.bytes),
      message.thinking ? `思考 ${message.thinking}` : ''
    ].filter(Boolean).join(' · ');
    head.append(role, stats);
    const body = document.createElement('div');
    body.className = 'chat-msg-body';
    body.textContent = message.preview || '（无文本内容）';
    wrap.append(head, body);
    if (message.truncated || !message.preview) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'ghost chat-more';
      more.textContent = '查看原文';
      more.addEventListener('click', () => loadStoreValue(message.key));
      wrap.append(more);
    }
    return wrap;
  }

  function chatToolNode(message) {
    const wrap = document.createElement('div');
    wrap.className = 'chat-tool';
    const row = document.createElement('div');
    row.className = 'chat-tool-row';
    row.tabIndex = 0;
    const verb = document.createElement('span');
    verb.className = 'chat-tool-verb';
    verb.textContent = message.verb || message.toolName || '工具';
    const target = document.createElement('span');
    target.className = 'chat-tool-target';
    target.textContent = message.target || '';
    target.title = message.target || message.toolName || '';
    const stats = document.createElement('span');
    stats.className = 'chat-tool-stats';
    stats.textContent = [
      message.createdAt ? timeText(message.createdAt) : '',
      bytes(message.bytes),
      message.toolStatus
    ].filter(Boolean).join(' · ');
    const caret = document.createElement('span');
    caret.className = 'chat-tool-caret';
    caret.textContent = '▸';
    row.append(verb, target, stats, caret);
    const detail = document.createElement('div');
    detail.className = 'chat-tool-detail';
    detail.hidden = true;
    const block = (label, text) => {
      if (!text) return null;
      const box = document.createElement('div');
      box.className = 'chat-tool-block';
      const head = document.createElement('span');
      head.textContent = label;
      const pre = document.createElement('pre');
      pre.textContent = text;
      box.append(head, pre);
      return box;
    };
    for (const child of [block('参数', message.paramsPreview), block('结果', message.resultPreview)]) {
      if (child) detail.append(child);
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'ghost chat-more';
    more.textContent = '查看原文';
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      loadStoreValue(message.key);
    });
    detail.append(more);
    const toggle = () => {
      detail.hidden = !detail.hidden;
      caret.textContent = detail.hidden ? '▸' : '▾';
    };
    row.addEventListener('click', toggle);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    wrap.append(row, detail);
    return wrap;
  }

  function appendChatMessages() {
    const list = document.querySelector('#storeMessages .chat-list');
    if (!list) return;
    const end = Math.min(storeChat.messages.length, storeChat.rendered + CHAT_CHUNK);
    const fragment = document.createDocumentFragment();
    for (let index = storeChat.rendered; index < end; index += 1) {
      fragment.append(chatMessageNode(storeChat.messages[index]));
    }
    list.append(fragment);
    storeChat.rendered = end;
  }

  // Fill the first screen without waiting for a scroll; short conversations
  // then reveal everything at once.
  function fillChatViewport() {
    const box = $('storeMessages');
    if (!box) return;
    if (storeChat.rendered < storeChat.messages.length && box.scrollHeight <= box.clientHeight + 48) {
      appendChatMessages();
      requestAnimationFrame(fillChatViewport);
    }
  }

  // Full bodies open in a modal: the list stays scannable and the dialog gets
  // the whole viewport for code-heavy payloads.
  async function loadStoreValue(key) {
    const dialog = $('storeValueDialog');
    $('storeDialogTitle').textContent = key.length > 90 ? `…${key.slice(-86)}` : key;
    $('storeDialogMeta').textContent = '读取中…';
    $('storeDialogBody').textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await api(`/api/cursor-store/value?key=${encodeURIComponent(key)}`);
      if (!data.value.found) {
        $('storeDialogMeta').textContent = '未找到';
        $('storeDialogBody').textContent = '该 key 不存在（已查 cursorDiskKV 与 ItemTable）。';
        return;
      }
      let text = data.value.text || '（空值）';
      if (text.length <= 65536) {
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* 非 JSON 原样展示 */ }
      }
      if (data.value.truncated) text += `\n\n…（已截断，原值 ${bytes(data.value.bytes)}）`;
      $('storeDialogBody').textContent = text;
      $('storeDialogMeta').textContent = `${bytes(data.value.bytes)} · ${data.value.table}`;
    } catch (error) {
      $('storeDialogMeta').textContent = '读取失败';
      $('storeDialogBody').textContent = error.message;
    }
  }

  async function loadStoreKeyValue() {
    const key = $('storeKey').value.trim();
    const box = $('storeKeyBody');
    box.hidden = false;
    if (!key) {
      box.textContent = '请输入 key。';
      return;
    }
    box.textContent = '读取中…';
    try {
      const data = await api(`/api/cursor-store/value?key=${encodeURIComponent(key)}`);
      if (!data.value.found) {
        box.textContent = '未找到该 key（先查 cursorDiskKV，再查 ItemTable）。';
        return;
      }
      let text = data.value.text || '（空值）';
      if (text.length <= 65536) {
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* 非 JSON 原样展示 */ }
      }
      if (data.value.truncated) text += `\n\n…（已截断，原值 ${bytes(data.value.bytes)}）`;
      box.textContent = text;
    } catch (error) {
      box.textContent = `读取失败：${error.message}`;
    }
  }

  function renderDatabase(data) {
    dbData = data;
    $('dbState').textContent = data.exists ? bytes(data.file.db) : '未创建';
    if (!data.exists) {
      $('dbHint').textContent = '数据库尚未创建；轻量模式下引擎不写 bridge.db，因此没有可清理的内容。';
      $('dbSummary').hidden = true;
      $('dbCategories').replaceChildren();
      $('dbConversations').hidden = true;
      $('dbDaysBox').hidden = true;
      $('dbOccupancyBox').hidden = true;
      $('dbOccupancyBody').replaceChildren();
      $('cleanCallsHint').textContent = '暂无数据库文件';
      updateDbControls();
      return;
    }
    const overhead = Math.max(0, data.file.db - data.totals.bytes);
    $('dbHint').textContent = data.deep
      ? '精确统计完成 · 表内数据按内容字节计算，索引与空闲页计入「索引与空闲」'
      : '快速统计完成 · 内容块体积未计入（点「精确统计」补齐），索引与空闲页计入「索引与空闲」';
    $('dbSummary').replaceChildren(
      item('数据库文件', bytes(data.file.db), {mono: true, title: prettyPath(data.path)}),
      item('WAL / SHM', `${bytes(data.file.wal)} / ${bytes(data.file.shm)}`, {mono: true}),
      item('表内数据', bytes(data.totals.bytes), {mono: true}),
      // Without the blob body sizes the remainder is not index/free space:
      // most of it is content the fast pass deliberately skipped.
      item('索引与空闲', data.deep ? `约 ${bytes(overhead)}` : '— · 需精确统计', {mono: true}),
      item('总行数', numberText(data.totals.rows), {mono: true}),
      item('空闲页', numberText(data.page?.freelistCount), {mono: true}),
      item('页大小', data.page?.pageSize ? `${numberText(data.page.pageSize)} B` : '—', {mono: true}),
      item('最近写入', timeText(data.file.updated))
    );
    $('dbSummary').hidden = false;

    const categories = document.createElement('div');
    categories.className = 'db-categories';
    for (const category of data.categories || []) {
      if (!category.tables.length) continue;
      const box = document.createElement('div');
      box.className = 'db-cat';
      const head = document.createElement('div');
      head.className = 'db-cat-head';
      const title = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = category.label;
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = category.hint;
      title.append(name, hint);
      const total = document.createElement('span');
      total.className = 'db-cat-total';
      total.textContent = `${category.measured ? bytes(category.bytes) : '—'} · ${numberText(category.rows)} 行`;
      head.append(title, total);
      box.append(head, dbTable(['表', '行数', '数据体积'], category.tables.map((table) => [
        {text: table.label, title: table.name},
        numberText(table.rows),
        table.measured ? bytes(table.bytes) : '—'
      ])));
      categories.append(box);
    }
    $('dbCategories').replaceChildren(categories);

    const conversations = data.conversations || [];
    $('dbConversations').hidden = !conversations.length;
    if (conversations.length) {
      $('dbConvHint').textContent = `最近 ${conversations.length} 个会话，按更新时间排序`;
      $('dbConvBody').replaceChildren(dbTable(['会话', '更新时间', '消息', '数据体积'], conversations.map((conversation) => [
        {text: conversation.id.slice(0, 8), title: conversation.id, mono: true},
        timeText(conversation.updated),
        numberText(conversation.messages),
        bytes(conversation.bytes)
      ])));
    }

    const days = data.days || [];
    $('dbDaysBox').hidden = !days.length;
    if (days.length) {
      $('dbDaysBody').replaceChildren(dbTable(['日期', '消息数', '数据体积'], days.map((day) => [
        {text: day.day, mono: true},
        numberText(day.count),
        bytes(day.bytes)
      ])));
    }

    const rows = new Map();
    for (const category of data.categories || []) {
      for (const table of category.tables) rows.set(table.name, table);
    }
    const calls = rows.get('llm_calls')?.rows || 0;
    const traces = rows.get('cursor_run_traces')?.rows || 0;
    $('cleanCallsHint').textContent = `模型调用 ${numberText(calls)} 条 · 请求追踪 ${numberText(traces)} 条`;
    renderOccupancy();
    updateDbControls();
  }

  function renderOccupancy() {
    const box = $('dbOccupancyBox');
    if (!box) return;
    const occupancy = dbOccupancy;
    const items = occupancy?.items || [];
    box.hidden = !items.length;
    if (!items.length) {
      $('dbOccupancyHint').textContent = '';
      $('dbOccupancyBody').replaceChildren();
      return;
    }
    $('dbOccupancyHint').textContent = `总计 ${bytes(occupancy.totalBytes)} · ${items.length} 类`;
    const policy = {manual: '手动清理', rotate: '自动轮转', prune: '自动剪枝', keep: '保留'};
    const rows = items.map((entry) => [
      {text: entry.label, title: entry.id},
      entry.files > 1 ? `${bytes(entry.bytes)} · ${numberText(entry.files)} 个文件` : bytes(entry.bytes),
      policy[entry.cleanup] || entry.cleanup || ''
    ]);
    $('dbOccupancyBody').replaceChildren(dbTable(['类别', '占用', '策略'], rows));
  }

  async function runCleanupPreview() {
    const scope = $('previewScope').value;
    const days = Number($('cleanDays').value) || 3;
    const params = new URLSearchParams({
      scope,
      olderThanDays: String(days),
      vacuum: scope === 'vacuum' || $('dbVacuum').checked ? '1' : '0'
    });
    const targetMB = Number($('previewTargetMB').value);
    if (Number.isFinite(targetMB) && targetMB > 0) {
      params.set('targetBytes', String(Math.round(targetMB * 1024 * 1024)));
    }
    const box = $('previewOutput');
    box.hidden = false;
    box.textContent = '正在计算清理预览（只读，不删除）…';
    try {
      const data = await api(`/api/database/cleanup/preview?${params.toString()}`);
      const preview = data.preview || {};
      const parts = Object.entries(preview.willDelete || {})
        .filter(([, count]) => Number(count) > 0)
        .map(([table, count]) => `${table} ${numberText(count)}`);
      const lines = [
        `范围：${preview.scope || scope} · 预计删除 ${numberText(preview.rowsToDelete || 0)} 行（${parts.join('、') || '无'}）`,
        `预计释放：${bytes(preview.estimatedReclaimBytes || 0)}${preview.backupRecommended ? ' · 建议清理前备份' : ''}`,
        preview.suggestedOlderThanDays ? `按目标容量建议清理天数：${preview.suggestedOlderThanDays} 天` : '',
        ...(preview.notes || [])
      ].filter(Boolean);
      box.textContent = lines.join('\n');
    } catch (error) {
      box.textContent = `清理预览失败：${error.message}`;
    }
  }

  async function loadDatabase({force = false, quiet = false, deep = false} = {}) {
    if (dbLoading) return;
    dbLoading = true;
    $('dbState').textContent = deep ? '精确统计中…' : '统计中…';
    if (!quiet) $('dbHint').textContent = deep
      ? '正在扫描全部内容块体积（数据库越大耗时越久）…'
      : '正在快速统计（内容块体积未计入）…';
    updateDbControls();
    try {
      const params = new URLSearchParams();
      if (force) params.set('refresh', '1');
      if (deep) params.set('deep', '1');
      const query = params.toString();
      const data = await api(`/api/database${query ? `?${query}` : ''}`);
      dbOccupancy = data.occupancy || null;
      renderDatabase(data.database);
    } catch (error) {
      $('dbState').textContent = '统计失败';
      $('dbHint').textContent = `统计失败：${error.message}`;
      if (!quiet) notice(`数据库统计失败：${error.message}`, 'error');
    } finally {
      dbLoading = false;
      updateDbControls();
    }
  }

  function cleanupPlan(scope) {
    const days = Number($('cleanDays').value) || 3;
    const vacuum = scope === 'vacuum' || $('dbVacuum').checked;
    const backup = scope !== 'vacuum' && $('dbBackup').checked;
    const rows = new Map();
    for (const category of dbData?.categories || []) {
      for (const table of category.tables) rows.set(table.name, table);
    }
    const calls = rows.get('llm_calls')?.rows || 0;
    const traces = rows.get('cursor_run_traces')?.rows || 0;
    const conversations = rows.get('conversations')?.rows || 0;
    let text = '';
    if (scope === 'traces') {
      text = `将删除 ${numberText(calls)} 条模型调用日志与 ${numberText(traces)} 条请求追踪记录。`;
    } else if (scope === 'sessions') {
      text = `将删除 ${days} 天前未更新的会话及其消息、检查点、运行和工具调用记录；blob 内容会保留。`;
    } else if (scope === 'vacuum') {
      text = '不删除数据，仅执行 VACUUM 压缩数据库并回收空闲页。';
    } else {
      text = `将删除 ${numberText(conversations)} 个会话及其全部消息、检查点、运行记录、调用日志与 blob 内容。模型配置与服务设置保留，此操作不可撤销。`;
    }
    const running = lastOverview?.engine?.alive || lastOverview?.supervisor?.alive;
    if (running) text += ' 清理前会短暂暂停桥接，完成后自动重启，当前对话可能中断一次。';
    if (vacuum) {
      text += ' 将执行 VACUUM 回收磁盘空间。';
    } else {
      text += ' 未勾选压缩：删除后的空间会被后续写入复用，文件不会立即缩小。';
    }
    if (backup) {
      text += ' 清理前会生成数据库快照备份到 data/backups，保留最近 3 份。';
    }
    return {scope, days, vacuum, backup, text};
  }

  function refreshCleanupPlan() {
    if (!pendingClean || cleaning || cleanupJob) return;
    const scope = pendingClean.scope;
    const typed = $('dbConfirmType').value;
    pendingClean = cleanupPlan(scope);
    $('dbConfirmText').textContent = pendingClean.text;
    $('dbConfirmType').value = typed;
    updateDbControls();
  }

  function showCleanupConfirm(scope) {
    if (!dbData?.exists || cleaning || cleanupJob) return;
    // Destructive session resets are backed up by default; diagnostics cleanup
    // can be the largest (and least valuable) copy, so it stays opt-in.
    $('dbBackup').checked = scope === 'sessions' || scope === 'all';
    pendingClean = cleanupPlan(scope);
    $('dbConfirmText').textContent = pendingClean.text;
    $('dbConfirmTypeWrap').hidden = scope !== 'all';
    $('dbConfirmType').value = '';
    $('dbConfirmHint').textContent = '';
    $('dbConfirm').hidden = false;
    updateDbControls();
  }

  // The worker's final state becomes one sentence; both the live dialog and a
  // page reloaded after the job finished share this formatting.
  function cleanupResultText(status) {
    if (!status?.ok) return `清理失败：${status?.error || '未知错误'}`;
    const cleanup = status.result?.cleanup;
    if (!cleanup) return '清理完成。';
    const released = cleanup.reclaimed > 0 ? `，释放 ${bytes(cleanup.reclaimed)}` : '';
    const backedUp = cleanup.backup
      ? `，已备份 ${bytes(cleanup.backup.size)} 到 ${shorten(prettyPath(cleanup.backup.file))}`
      : '';
    const check = cleanup.check && cleanup.check !== 'ok' ? `；数据库检查：${cleanup.check}` : '';
    if (status.result?.restart && !status.result.restart.ok) {
      return `数据库已清理（${bytes(cleanup.before.total)} → ${bytes(cleanup.after.total)}${released}${backedUp}），但桥接重启失败：${status.result.restart.error || '未知错误'}${check}`;
    }
    const restarted = status.result?.restart?.ok ? '，桥接已重启' : '';
    return `清理完成：${bytes(cleanup.before.total)} → ${bytes(cleanup.after.total)}${released}${restarted}${backedUp}${check}。`;
  }

  // The Magpie page runs in a sandboxed frame where sessionStorage access can
  // throw. An in-page key is therefore the primary dedupe: without it the
  // five-second status poll would repeat the same result forever.
  let cleanupReportedKey = '';

  function cleanupResultKey(status) {
    return `${status.startedAt}|${status.finishedAt}`;
  }

  function markCleanupSeen(status) {
    cleanupReportedKey = cleanupResultKey(status);
    // Storage is only a cross-reload bonus; it must never be the sole record.
    try { sessionStorage.setItem(CLEANUP_SEEN, cleanupReportedKey); } catch { /* sandboxed frame */ }
  }

  function cleanupAlreadyReported(status) {
    const key = cleanupResultKey(status);
    if (cleanupReportedKey === key) return true;
    try { return sessionStorage.getItem(CLEANUP_SEEN) === key; } catch { return false; }
  }

  function finishCleanupJob(status) {
    cleanupJob = null;
    markCleanupSeen(status);
    const text = cleanupResultText(status);
    notice(text, status.ok ? 'ok' : 'error');
    $('dbConfirmHint').textContent = text;
    if (status.ok) {
      pendingClean = null;
      $('dbConfirm').hidden = true;
      loadDatabase({force: true, quiet: true});
    }
    cleaning = false;
    setBusy(!!busy);
  }

  // Runs on every status poll. The worker survives a Magpie restart, so a
  // reloaded page also picks the result up once and reports it. Only fresh
  // results are announced: an old status file must not pop a toast on every
  // console open.
  function maybeReportCleanup(data) {
    const status = data.cleanup;
    if (!cleanupJob) {
      if (!status?.finishedAt) return;
      const finished = Date.parse(status.finishedAt) || 0;
      if (!finished || Date.now() - finished > 10 * 60 * 1000) return;
      if (cleanupAlreadyReported(status)) return;
      markCleanupSeen(status);
      notice(cleanupResultText(status), status.ok ? 'ok' : 'error');
      return;
    }
    if (!status) {
      // The worker never published its status (or the file was lost).
      if (Date.now() - cleanupJob.startedAt > 15000) {
        finishCleanupJob({
          ok: false,
          startedAt: new Date(cleanupJob.startedAt).toISOString(),
          finishedAt: new Date().toISOString(),
          error: '未收到清理进度，请刷新状态后查看数据库统计'
        });
      }
      return;
    }
    const statusStarted = Date.parse(status.startedAt) || 0;
    // A result from an earlier run must not be mistaken for this job.
    if (statusStarted && statusStarted < cleanupJob.startedAt - 5000) return;
    if (!status.finishedAt) {
      $('dbConfirmHint').textContent = `${cleanupPhaseText(status.phase)}（已耗时 ${cleanupElapsed(statusStarted || cleanupJob.startedAt)}）…`;
      return;
    }
    finishCleanupJob(status);
  }

  async function executeCleanup() {
    const plan = pendingClean;
    if (!plan || cleaning || cleanupJob) return;
    if (plan.scope === 'all' && $('dbConfirmType').value.trim() !== '清空全部') return;
    cleaning = true;
    busy = '数据库清理';
    cleanupJob = {startedAt: Date.now(), scope: plan.scope};
    setBusy(true);
    $('dbConfirmHint').textContent = `${cleanupPhaseText('starting')}（已耗时 0 秒）…`;
    notice('');
    try {
      const result = await api('/api/database/cleanup', {
        method: 'POST',
        body: {scope: plan.scope, olderThanDays: plan.days, vacuum: plan.vacuum, backup: plan.backup, confirm: true}
      });
      // The server answers 202 immediately: the job runs in a detached worker
      // so a Magpie restart cannot kill it. Progress arrives via /api/status.
      if (result?.accepted) {
        $('dbConfirmHint').textContent = '清理已在后台开始，可以继续使用其他功能；完成后会自动恢复…';
        loadStatus({quiet: true});
      }
    } catch (error) {
      const lock = error.code === 'busy' ? error.payload?.busy : null;
      if (lock?.label === '数据库清理') {
        // Another panel already started it; adopt that job instead of failing.
        cleanupJob = {startedAt: Date.parse(lock.startedAt) || Date.now(), scope: plan.scope, adopted: true};
        serverBusy = lock;
        $('dbConfirmHint').textContent = '清理已在后台进行，完成后会自动恢复…';
        notice('清理已在后台进行，请稍候；完成后会自动重启桥接。', 'warning');
        setBusy(!!busy);
        return;
      }
      cleanupJob = null;
      $('dbConfirmHint').textContent = `清理失败：${error.message}`;
      notice(`清理失败：${error.message}`, 'error');
    } finally {
      cleaning = false;
      busy = null;
      setBusy(false);
    }
  }

  // Grok reads Magpie through a custom model endpoint in ~/.grok/config.toml,
  // not through the bridge proxy: once a [model.*] table exists grok stops
  // fetching its official catalogue. The panel only manages that marked block.
  async function loadGrokCli({force = false} = {}) {
    if (grokCli.loading) return;
    if (!force && grokCli.data && Date.now() - grokCli.at < 15000) return renderGrokCli(grokCli.data);
    grokCli.loading = true;
    try {
      const data = await api('/api/grok-cli');
      grokCli = {at: Date.now(), data: data.grok, loading: false};
      renderGrokCli(data.grok);
    } catch (error) {
      grokCli.loading = false;
      $('grokCliState').textContent = '读取失败';
      notice(`读取 Grok CLI 状态失败：${error.message}`, 'error');
    }
  }

  function grokView(grok) {
    if (!grok?.installed) return {text: '未检测到 grok 命令', tone: 'warn'};
    if (grok.injected && grok.stale) return {text: '已接管 · 模型目录待同步', tone: 'warn'};
    if (grok.injected) return {text: `已接管 · ${grok.modelCount} 个模型`, tone: 'ok'};
    return {text: '未接管 · 官方模型', tone: ''};
  }

  let grokCommandText = '';
  function renderGrokCli(grok) {
    const view = grokView(grok);
    const first = grok.models?.[0] || '';
    $('grokCliSummary').replaceChildren(
      statusItem('Grok CLI', grok.version || (grok.installed ? '已安装' : '未检测到'), {
        tone: grok.installed ? 'ok' : 'warn',
        tip: grok.executable ? `可执行文件：${prettyPath(grok.executable)}` : '未在 PATH 或 ~/.grok/bin 中找到 grok 命令；安装 Grok Build 后展开本卡片重试。'
      }),
      statusItem('接管状态', view.text, {
        tone: view.tone,
        tip: '接管后 grok 菜单显示 Magpie 模型（~/.grok/config.toml 的托管块）。Grok 2.0.9 在存在自定义模型时不再请求官方目录，官方 grok-4.7 不进菜单，但可用 grok -m grok-4.7 或 /model grok-4.7 选择。桥接断开或点「恢复官方配置」时整块移除，块外配置不受影响。'
      }),
      statusItem('默认模型', first || '—', {
        mono: true,
        tip: first ? `新会话默认模型；等价命令：grok -m ${first}` : '尚未写入 Magpie 模型端点。'
      }),
      statusItem('配置文件', grok.configPath ? shorten(prettyPath(grok.configPath), 44) : '—', {
        mono: true,
        tip: [prettyPath(grok.configPath), '只修改 # >>> magpie-bridge >>> 标记块；桥接断开或恢复官方配置时整块移除。',
          grok.stale ? '模型目录与 Magpie 当前目录不一致，后台连接恢复后会自动更新。' : ''].filter(Boolean).join('\n')
      })
    );
    $('grokCliState').textContent = !grok.installed ? '未检测到' : (grok.injected ? '已接管' : '可接管');
    $('grokCliInstall').disabled = !grok.installed || grok.injected;
    $('grokCliRemove').disabled = !grok.injected;
    $('grokCliCopy').disabled = !grok.installed;
    grokCommandText = grok.installed ? (grok.injected && first ? `grok -m ${first}` : 'grok') : '';
    const takeover = $('grokTakeover');
    takeover.value = grok.takeover === 'off' ? 'off' : (grok.takeover === 'on' ? 'on' : (grok.injected ? 'on' : 'off'));
    takeover.disabled = !grok.installed;
    takeover.title = prettyPath(grok.configPath || '');
  }

  async function changeGrokCli(action) {
    const labels = {install: '已接管 Grok CLI', remove: '已恢复 grok 官方配置'};
    try {
      const data = await api('/api/grok-cli', {method: 'POST', body: {action}});
      notice(`${labels[action] || '操作完成'}${data.path ? `：${prettyPath(data.path)}` : ''}`, 'ok');
      await loadGrokCli({force: true});
    } catch (error) {
      notice(`操作失败：${error.message}`, 'error');
    }
  }

  async function toggleGrokTakeover() {
    const select = $('grokTakeover');
    const enable = select.value === 'on';
    select.disabled = true;
    try {
      await api('/api/grok-cli', {method: 'POST', body: {action: enable ? 'install' : 'remove'}});
      notice(enable ? '已接管 Grok CLI：重新打开 grok 即可看到 Magpie 模型' : '已恢复 grok 官方配置', 'ok');
      await loadGrokCli({force: true});
    } catch (error) {
      notice(`切换 Grok CLI 接管失败：${error.message}`, 'error');
      await loadGrokCli({force: true});
    }
  }

  async function copyGrokCli() {
    const text = grokCommandText;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notice('启动命令已复制', 'ok');
    } catch {
      notice('复制失败，请手动选择命令行文本', 'error');
    }
  }

  // cursor-agent speaks the same protocol as the IDE but ignores settings.json;
  // the console only manages the small wrapper that injects HTTPS_PROXY.
  async function loadAgentCli({force = false} = {}) {
    if (agentCli.loading) return;
    if (!force && agentCli.data && Date.now() - agentCli.at < 15000) return renderAgentCli(agentCli.data, agentCli.orca, agentCli.agentsWindow);
    agentCli.loading = true;
    try {
      const data = await api('/api/cursor-agent');
      agentCli = {at: Date.now(), data: data.agent, orca: data.orca, agentsWindow: data.agentsWindow, loading: false};
      renderAgentCli(data.agent, data.orca, data.agentsWindow);
    } catch (error) {
      agentCli.loading = false;
      $('agentCliState').textContent = '读取失败';
      notice(`读取 Cursor CLI 状态失败：${error.message}`, 'error');
    }
  }

  // The switch reflects intent (bridge-settings.json), while injected/running
  // describe the file Orca will read next. Showing both keeps "saved but
  // waiting for Orca to exit" from looking like a failed switch.
  function orcaView(orca, entry) {
    if (!orca.installed) return {text: '未检测到 Orca', tone: 'warn'};
    if (orca.foreignOverride) return {text: '已有自定义命令', tone: 'warn'};
    const wanted = orca.takeover !== 'off';
    if (orca.injected) {
      if (!orca.wrapperInstalled) return {text: '已接管 · 包装器缺失', tone: 'warn'};
      // The file still carries the override while the saved intent is off:
      // either Orca is open (it rewrites the file on exit) or the supervisor
      // has not run yet. Both are "pending", not "failed".
      if (!wanted) return {text: orca.running ? '已接管 · 退出后取消' : '已接管 · 待取消', tone: 'warn'};
      return {text: '已接管', tone: 'ok'};
    }
    if (!orca.wrapperInstalled) return {text: wanted ? '未安装包装器' : '已关闭', tone: wanted ? 'warn' : ''};
    if (orca.running) return {text: wanted ? '等待 Orca 退出后接管' : '已关闭', tone: wanted ? 'warn' : ''};
    if (wanted) return {text: entry?.installed ? '入口已接管 · 配置待写入' : '未接管', tone: entry?.installed ? 'ok' : 'warn'};
    return {text: entry?.installed ? '已关闭 · 官方入口仍接管' : '已关闭', tone: entry?.installed ? 'warn' : ''};
  }

  // The daemon is the only Grok Build process that ignores settings.json, so
  // the console reports what it observes on the live process instead of what
  // the bridge intended to configure. Windows has a process-level launch
  // entry instead of a shell hook; both speak the same `entry` shape here.
  function agentsWindowView(entry, state) {
    const windows = entry?.kind === 'windows-launch';
    if (!entry?.supported) return {text: '当前平台不支持', tone: 'warn', title: '仅支持 macOS / Linux 的 zsh / bash'};
    if (!entry.installed) {
      return {
        text: windows ? '启动入口未安装 · 需修复' : '未注入 · 需修复',
        tone: 'warn',
        title: windows
          ? '点「安装/修复 Windows 启动入口」；完全退出 Grok Build 后从开始菜单该入口启动'
          : '升级插件不会重跑 setup；点「重新注入 Agents Window 环境」后完全退出并重开 Grok Build'
      };
    }
    if (!state || !state.supported) {
      return {text: windows ? '已安装 · 无法检测 daemon' : '已注入 · 无法检测 daemon', tone: '', title: prettyPath(entry.launcher || entry.path || '')};
    }
    const cache = state.statsig ? `Statsig：${prettyPath(state.statsig.file)} → local_loop=${state.statsig.localLoop}` : '未找到 Statsig 缓存';
    const pid = state.pid ? `grok-agents PID ${state.pid}` : '';
    const allUsers = windows && state.entry?.allUsers?.length
      ? `；检测到全用户开始菜单入口（${state.entry.allUsers.map((item) => prettyPath(item.path)).join('、')}），无管理员权限无法接管`
      : '';
    switch (state.health) {
      case 'daemon-stopped':
        return {text: windows ? '已安装 · 等待 Agents Window' : '已注入 · 等待 Agents Window', tone: 'ok', title: windows
          ? `尚未观测到 Grok Build 到桥接端口的连接；打开 Agents Window 并发起一次对话后自动检测。${cache}${allUsers}`
          : `grok-agents 未运行；打开 Agents Window 后自动检测。${cache}${allUsers}`};
      case 'local-loop-cached':
        return {text: 'local-loop 缓存未修复 · 需修复', tone: 'warn', title: `daemon 尚未运行，但 Statsig 缓存仍为 true；点「修复 local-loop」后完全退出并重开 Grok Build。${cache}`};
      case 'entry-missing':
        return {text: '启动入口未安装 · 需修复', tone: 'warn', title: '点「安装/修复 Windows 启动入口」后完全退出 Grok Build，从开始菜单该入口启动'};
      case 'proxy-missing':
        return {text: 'daemon 未走代理', tone: 'warn', title: `${pid} 的环境没有 HTTPS_PROXY；桥接会在没有执行中的任务时自动带代理环境重开 Grok Build，也可手动完全退出（Cmd+Q）并重开，仅关闭窗口不够`};
      case 'local-loop-on':
        return {text: 'local-loop 未关闭 · 需修复', tone: 'warn', title: `${pid} 启动参数含 --local-loop；点「修复 local-loop」后完全退出并重开 Grok Build`};
      case 'connection-unverified': {
        const hint = windows
          ? `已安装启动入口，但当前没有观测到 Grok Build 到桥接端口的连接。请完全退出 Grok Build 后从该入口启动；若已启动，打开 Agents Window 并发起一次对话后再看。${cache}${allUsers}`
          : `${pid} 当前未见桥接连接；若模型仍不可用，重新注入并完全退出重开 Grok Build。${cache}`;
        return {text: windows ? '已安装 · 未见桥接连接' : '已注入 · 未见代理连接', tone: '', title: hint};
      }
      case 'ok': {
        // Direct 443 sockets are normal: only the Cursor API domains are
        // MITM'd, so this is a hint, not a failure. It matters when the model
        // request never reached the proxy while other traffic kept flowing.
        const quiet = state.connections && state.connections.viaProxy === 0 && state.connections.direct > 0;
        return quiet
          ? {text: windows ? '已安装 · 未见代理连接' : '已注入 · 未见代理连接', tone: '', title: `${pid} 当前有 ${state.connections.direct} 条直连、未见桥接连接；若模型仍不可用，完全退出后从 Windows 启动入口重开。${cache}${allUsers}`}
          : {text: `已生效${state.pid ? ` · ${state.pid}` : ''}`, tone: 'ok', title: `${pid ? `${pid} ` : ''}已通过桥接代理；${cache}${allUsers}`};
      }
      default:
        return {text: '状态未知', tone: '', title: `${cache}${allUsers}`};
    }
  }

  let agentCommandText = '';
  function renderAgentCli(agent, orca = {}, agentsWindow = null) {
    const compat = agent.compatibility || {};
    const hook = agent.shellHook || {};
    const envHook = agent.envHook || {};
    const windowsLaunch = agent.windowsLaunch || {};
    // Windows has no shell rc hook; its process-level launch entry fills the
    // same role in the status row and the repair button.
    const windowEntry = windowsLaunch.supported ? windowsLaunch : envHook;
    const windowView = agentsWindowView(windowEntry, agentsWindow);
    const orcaState = orcaView(orca, agent.entry);
    const versionText = agent.version
      ? `${agent.version}${compat.tested ? ' · 已实测' : ' · 未验证'}`
      : '未检测到';
    $('agentCliSummary').replaceChildren(
      statusItem('Cursor CLI', versionText, {
        tone: compat.tested ? 'ok' : 'warn',
        tip: compat.hint || (agent.executable ? `可执行文件：${prettyPath(agent.executable)}` : '未检测到 cursor-agent；请先安装或确保它在 PATH 中。')
      }),
      statusItem('代理端口', agent.proxy || '未连接', {
        mono: true,
        tone: agent.proxy ? 'ok' : 'warn',
        tip: `环境文件：${prettyPath(agent.envFile)}\n${agent.envReady ? '已写入代理与证书路径' : '未写入（桥接未运行）'}；包装器在文件缺失时自动退回直连。`
      }),
      statusItem('包装器', agent.wrapperInstalled ? `已安装${agent.wrapperOnPath ? '' : ' · 不在 PATH'}` : '未安装', {
        tone: agent.wrapperInstalled && agent.wrapperOnPath ? 'ok' : 'warn',
        tip: `${prettyPath(agent.wrapperFile || '')}\n安装后可用 cursor-agent-bridge 启动；官方二进制不被修改。`
      }),
      statusItem('直接接管', hook.supported ? (hook.installed ? '已启用' : '未启用') : '当前平台不支持', {
        tone: hook.installed ? 'ok' : (hook.supported ? '' : 'warn'),
        tip: hook.supported
          ? `${prettyPath(hook.path || '')}\n在 rc 文件写入带标记的 shell 函数，直接输入 cursor-agent 即走桥接；关闭只移除该标记块。Windows 请使用 cursor-agent-bridge。`
          : '当前平台不支持函数式接管；Windows 请使用 cursor-agent-bridge。'
      }),
      // The engine that serves cursor-agent merges the official catalogue when
      // this switch is on, so the CLI sees both official and Magpie models.
      statusItem('官方模型', lastOverview?.settings?.values?.showOfficialModels ? '官方 + Magpie' : '仅 Magpie', {
        tone: lastOverview?.settings?.values?.showOfficialModels ? 'ok' : '',
        tip: '由设置区「显示 Grok Build 官方模型」控制：开启后 cursor-agent 与 IDE 共用官方 + Magpie 合并目录；三态接管里的「官方 + Magpie」会一并打开。'
      }),
      statusItem('官方入口', !agent.entry?.entryPresent
        ? '未检测到'
        : (agent.entry.installed ? '已接管' : '未接管'), {
        tone: agent.entry?.installed ? 'ok' : 'warn',
        tip: `${prettyPath(agent.entry?.entry || '')}\n把 ~/.local/bin/cursor-agent 换成包装器（官方备份为 cursor-agent-official），覆盖 Orca 聊天等直接调用；CLI 自更新重建入口后点「接管官方入口」修复。`
      }),
      statusItem('Agents Window', windowView.text, {tone: windowView.tone, tip: windowView.title}),
      statusItem('Orca 聊天', orcaState.text, {
        tone: orcaState.tone,
        tip: `${prettyPath(orca.path || '')}\nOrca 会缓存旧模型目录，接管后若仍显示官方模型，重启一次 Orca 即可。`
      })
    );
    $('agentCliSummary').hidden = false;
    $('agentCliState').textContent = agent.wrapperInstalled || hook.installed ? '已启用' : (agent.installed ? '可启用' : '未检测到');
    $('agentCliInstall').disabled = !agent.installed;
    $('agentCliRemove').disabled = !agent.wrapperInstalled;
    $('agentCliEnvInstall').disabled = !windowEntry.supported;
    $('agentCliEnvInstall').textContent = windowEntry.kind === 'windows-launch'
      ? '安装/修复 Windows 启动入口'
      : '重新注入 Agents Window 环境';
    const windowsEntryRemove = $('agentCliWindowsEntryRemove');
    if (windowsEntryRemove) {
      windowsEntryRemove.hidden = !windowsLaunch.supported;
      windowsEntryRemove.disabled = !windowsLaunch.installed;
    }
    // The override is only useful when the daemon (or its cache) still says
    // local-loop; offering it in the healthy state would invite pointless edits.
    // The Windows workbench cache is owned by the host and has no override
    // file, so the repair stays disabled there.
    const localLoopRepairable = agentsWindow?.statsig?.repairable !== false;
    $('agentCliLocalLoopFix').disabled = !(localLoopRepairable
      && (agentsWindow?.statsig?.localLoop === true
        || ['local-loop-on', 'local-loop-cached'].includes(agentsWindow?.health)));
    $('agentCliLocalLoopFix').title = localLoopRepairable
      ? ''
      : '当前 Statsig 缓存由 Windows 主机维护，桥接无法写入覆盖；请更新 Grok Build 或等待其自行刷新';
    $('agentCliEntryInstall').disabled = !agent.entry?.supported || !agent.entry?.entryPresent || agent.entry?.installed;
    $('agentCliEntryRemove').disabled = !agent.entry?.installed;
    // Both buttons reflect the saved intent, not the file's momentary state:
    // an Orca that is still running leaves the switch "on" with a pending
    // write, so the buttons stay usable while the file catches up.
    const orcaWanted = orca.takeover !== 'off';
    $('agentCliOrcaInstall').disabled = !orca.installed || orca.foreignOverride || orcaWanted;
    $('agentCliOrcaRemove').disabled = !orca.installed || orca.foreignOverride || !orcaWanted;
    $('agentCliCopy').disabled = !agent.command;
    // The primary switch lives in the editable settings card; this keeps its
    // value in sync with the rc file the server actually sees. The third state
    // pairs the takeover with the official-model merge, so one choice covers
    // both settings the Cursor CLI needs for "official + Magpie".
    const takeover = $('agentTakeover');
    const officialModels = lastOverview?.settings?.values?.showOfficialModels === true;
    takeover.value = !hook.installed ? 'off' : (officialModels ? 'both' : 'magpie');
    takeover.disabled = !hook.supported;
    takeover.title = hook.supported ? prettyPath(hook.path || '') : '当前平台不支持，请使用 cursor-agent-bridge';
    agentCommandText = agent.wrapperInstalled
      ? `${agent.command} --list-models`
      : (agent.oneShot ? `${agent.oneShot} --list-models` : '');
  }

  // Remote-SSH hosts for the standalone Agents Window. The supervisor owns the
  // ssh tunnel and remote profile sync; this panel only lists hosts and saves
  // intent / one-shot resync requests.
  function remoteSshHostView(host) {
    const state = host.state || null;
    if (!host.enabled) {
      if (state?.cleanupError) return {text: `已停用 · 清理远端失败：${state.cleanupError}`, tone: 'warn'};
      return {text: '未启用', tone: ''};
    }
    if (!state) return {text: '等待后台应用（数秒内开始配置）', tone: ''};
    const parts = [];
    let tone = 'ok';
    switch (state.status) {
      case 'running':
        parts.push(state.pid ? `隧道运行中 · PID ${state.pid}` : '隧道运行中');
        break;
      case 'starting':
        parts.push('正在连接远端隧道');
        tone = '';
        break;
      case 'waiting':
        parts.push('等待桥接连接');
        tone = '';
        break;
      case 'error':
        parts.push(`隧道失败：${state.tunnelError || '未知错误'}`);
        tone = 'warn';
        break;
      default:
        parts.push('隧道未运行');
        tone = '';
        break;
    }
    if (state.syncStatus === 'ok') parts.push('远端环境已同步');
    else if (state.syncStatus === 'running') {
      parts.push('正在同步远端环境');
      if (tone === 'ok') tone = '';
    } else if (state.syncStatus === 'error') {
      parts.push(`远端同步失败：${state.syncError || '未知错误'}`);
      tone = 'warn';
    } else {
      parts.push('等待同步远端环境');
      if (tone === 'ok') tone = '';
    }
    if (state.cleanupError) {
      parts.push(`清理失败：${state.cleanupError}`);
      tone = 'warn';
    }
    return {text: parts.join(' · '), tone};
  }

  function remoteSshSourceLabel(host) {
    const labels = [];
    if (host.sources?.includes('ssh-config')) labels.push('SSH 配置');
    if (host.sources?.includes('molten')) labels.push('Agents Window');
    if (host.missing) labels.push('未在当前 SSH 配置中发现');
    return labels.join(' / ');
  }

  // ---- account card: virtual (cursor@ai.com) / real account switching ----
  const accountView = {loading: false, current: null};

  function accountModeLabel(account) {
    if (!account) return '未知';
    if (account.mode === 'virtual') return '虚拟账号（cursor@ai.com）';
    if (account.mode === 'real') return account.email ? `真实账号（${account.email}）` : '真实账号';
    return '未登录';
  }

  function renderAccount(data) {
    const account = data?.account || null;
    const connected = data?.connected !== false && !!account;
    const notice = $('accountNotice');
    if (notice) {
      let tone = 'warn';
      let headline = '未登录';
      let detail = '登录真实账号功能更加完整；也可使用虚拟账号免登录（部分功能无法使用）。';
      if (!connected) {
        headline = '桥接未连接';
        detail = '无法读取账号状态，请先启动桥接。';
      } else if (account.mode === 'virtual') {
        headline = '虚拟账号：部分功能无法使用';
        detail = '官方插件市场、云端 MCP、云端技能、Code Indexing 需真实账号登录；虚拟账号可免登录使用 Magpie 模型与本地工具（浏览器控制、Computer Use 等）。';
      } else if (account.mode === 'real') {
        tone = 'ok';
        headline = '真实账号登录，功能更加完整';
        detail = '官方插件市场、云端 MCP、云端技能与 Code Indexing 可用；虚拟账号部分功能无法使用，可随时一键切换。';
      }
      const strong = document.createElement('strong');
      strong.textContent = headline;
      const note = document.createElement('span');
      note.textContent = detail;
      notice.dataset.tone = tone;
      notice.replaceChildren(strong, note);
      notice.hidden = false;
    }
    const items = [
      statusItem('当前账号', connected ? accountModeLabel(account) : '未知（桥接未连接）', {
        tone: account?.mode === 'virtual' ? 'warn' : (account?.mode === 'real' ? 'ok' : (connected ? '' : 'warn')),
        tip: account?.mode === 'virtual'
          ? '虚拟账号（cursor@ai.com）是桥接写入本机的免登录账号，仅用于 Magpie 模型与本地工具。'
          : (account?.mode === 'real' ? '当前使用真实 Cursor 账号；官方云端能力（市场、云端 MCP、云端技能、Code Indexing）可用。' : '尚未登录任何账号。')
      }),
      statusItem('真实账号备份', account?.hasBackup ? (account.backupEmail || '已备份') : '无', {
        tone: account?.hasBackup ? 'ok' : '',
        tip: '切到虚拟账号前自动保存的真实账号凭据（仅保存在本机桥接数据目录，权限 0600），用于一键切回。'
      })
    ];
    if (data?.cursorRunning) {
      items.push(statusItem('Grok Build', '运行中（切换时将自动重启）', {
        tone: 'warn',
        tip: '切换账号时控制台会自动退出并重新启动 Grok Build（Cursor）；请先保存未保存的编辑。'
      }));
    }
    $('accountSummary').replaceChildren(...items);
    const virtual = account?.mode === 'virtual';
    const virtualButton = $('accountVirtual');
    const realButton = $('accountReal');
    if (virtualButton) virtualButton.hidden = !connected || virtual;
    if (realButton) {
      realButton.hidden = !connected || !virtual;
      realButton.textContent = account?.hasBackup ? '切回真实账号' : '退出虚拟账号（去登录真实账号）';
    }
    const state = $('accountState');
    if (state) {
      state.textContent = connected
        ? (account.mode === 'real' ? '真实账号 · 功能完整' : (account.mode === 'virtual' ? '虚拟账号 · 部分功能不可用' : '未登录'))
        : '桥接未连接';
    }
  }

  async function loadAccount({force = false} = {}) {
    if (accountView.loading) return;
    if (!force && !$('accountCard')?.open) return;
    accountView.loading = true;
    try {
      const data = await api('/api/account');
      accountView.current = data;
      renderAccount(data);
      const hint = $('accountHint');
      if (hint && data?.error) hint.textContent = data.error;
    } catch (error) {
      const hint = $('accountHint');
      if (hint) hint.textContent = `读取账号状态失败：${error.message}`;
    } finally {
      accountView.loading = false;
    }
  }

  function openAccountSwitchDialog(mode) {
    const dialog = $('accountSwitchDialog');
    if (!dialog) {
      switchAccount(mode);
      return;
    }
    const account = accountView.current?.account || null;
    const hasBackup = !!account?.hasBackup;
    let title = '切换到虚拟账号';
    let message = '当前账号将切换为虚拟账号（cursor@ai.com）：可免登录使用 Magpie 模型与本地工具（浏览器控制、Computer Use 等），但官方插件市场、云端 MCP、云端技能与 Code Indexing 等需真实账号登录。切换前会自动备份当前真实账号凭据，可随时切回。';
    if (mode === 'real') {
      title = hasBackup ? '切回真实账号' : '退出虚拟账号';
      message = hasBackup
        ? `将从本机备份恢复真实账号${account?.backupEmail ? `（${account.backupEmail}）` : ''}；恢复后官方插件市场、云端 MCP、云端技能与 Code Indexing 可用。`
        : '将退出虚拟账号；重启 Grok Build（Cursor）后可在客户端登录真实账号。';
    }
    const titleNode = $('accountSwitchTitle');
    const messageNode = $('accountSwitchMessage');
    if (titleNode) titleNode.textContent = title;
    if (messageNode) messageNode.textContent = message;
    dialog.dataset.mode = mode;
    if (!dialog.open) dialog.showModal();
  }

  async function confirmAccountSwitch() {
    const dialog = $('accountSwitchDialog');
    const mode = dialog?.dataset.mode === 'real' ? 'real' : 'virtual';
    if (dialog?.open) dialog.close();
    await switchAccount(mode);
  }

  async function switchAccount(mode) {
    const hint = $('accountHint');
    const buttons = [$('accountVirtual'), $('accountReal')].filter(Boolean);
    for (const button of buttons) button.disabled = true;
    if (hint) hint.textContent = '正在重启 Grok Build（Cursor）并切换账号…';
    try {
      const data = await api('/api/account/switch', {method: 'POST', body: {mode}});
      const account = data.account || null;
      accountView.current = {connected: true, account, cursorRunning: false};
      renderAccount(accountView.current);
      const base = mode === 'virtual'
        ? '已切换到虚拟账号'
        : (account?.mode === 'signedOut' ? '已退出虚拟账号' : '已切回真实账号');
      let next = `${base}，Grok Build（Cursor）已自动重启`;
      if (data.launched === false) {
        next = data.launchError
          ? `${base}，但自动重启 Grok Build（Cursor）失败（${data.launchError}），请手动打开`
          : `${base}，请重新打开 Grok Build（Cursor）生效`;
      }
      if (hint) hint.textContent = next;
      // Cursor reads the new account on launch; refresh the card once it is up.
      setTimeout(() => { if ($('accountCard')?.open) loadAccount({force: true}); }, 3500);
    } catch (error) {
      if (hint) hint.textContent = `切换失败：${error.message}`;
      loadAccount({force: true}).catch(() => {});
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }

  function renderRemoteSsh(data) {
    const settings = data.settings || {hosts: [], port: 18672};
    const hosts = data.hosts || [];
    const enabled = hosts.filter((host) => host.enabled);
    const running = enabled.filter((host) => host.state?.status === 'running').length;
    const synced = enabled.filter((host) => host.state?.syncStatus === 'ok').length;
    $('remoteSshSummary').replaceChildren(
      statusItem('SSH 客户端', data.ssh?.available ? '可用' : '未找到 ssh', {
        tone: data.ssh?.available ? 'ok' : 'warn',
        tip: data.ssh?.available
          ? prettyPath(data.ssh.path || '')
          : '桥接需要系统 ssh 客户端才能建立反向隧道和同步远端配置；请安装 OpenSSH。'
      }),
      statusItem('本机代理', data.proxy || '未连接', {
        mono: true,
        tone: data.proxy ? 'ok' : 'warn',
        tip: '远端模型请求经反向隧道回到这个本机桥接代理。'
      }),
      statusItem('远端端口', String(settings.port), {
        mono: true,
        tip: '远端仅监听 127.0.0.1:<端口>，再转发到本机桥接代理；修改后会重新同步远端环境并重建隧道。'
      }),
      statusItem('主机', enabled.length ? `已启用 ${enabled.length} / ${hosts.length}` : `未启用（发现 ${hosts.length} 台）`, {
        tone: enabled.length ? 'ok' : '',
        tip: '只有显式启用的主机会建立隧道并写入远端 ~/.magpie-cursor-bridge/ca.crt 与带标记的 bash 登录 profile 块。'
      }),
      statusItem('隧道', enabled.length ? `${running} 运行 / ${enabled.length} 启用` : '未启用', {
        tone: enabled.length && running === enabled.length ? 'ok' : (enabled.length ? 'warn' : ''),
        tip: '每个启用主机对应一个独立的 ssh -N -R 进程；失败原因会显示在主机行。'
      }),
      statusItem('远端环境', enabled.length ? `${synced} 已同步 / ${enabled.length} 启用` : '未启用', {
        tone: enabled.length && synced === enabled.length ? 'ok' : (enabled.length ? 'warn' : ''),
        tip: '远端环境同步成功后，请完全退出并重开 Agents Window（或断开重连远程主机），远端 daemon 才会读取新环境。'
      })
    );
    const portInput = $('remoteSshPort');
    if (portInput && document.activeElement !== portInput) portInput.value = String(settings.port);
    const list = $('remoteSshHosts');
    if (!hosts.length) {
      const empty = document.createElement('span');
      empty.className = 'hint remote-ssh-empty';
      empty.textContent = '未在 ~/.ssh/config 或 Agents Window 历史中发现 SSH 主机；请先在 Grok Build「远程机器 → 通过 SSH 连接」添加一次，或写入 ~/.ssh/config 后点「刷新」。';
      list.replaceChildren(empty);
    } else {
      const rows = hosts.map((host) => {
        const row = document.createElement('div');
        row.className = 'remote-ssh-host';
        const name = document.createElement('span');
        name.className = 'remote-ssh-host-name';
        name.textContent = host.name;
        const view = remoteSshHostView(host);
        const meta = document.createElement('span');
        meta.className = 'remote-ssh-host-meta';
        const source = remoteSshSourceLabel(host);
        meta.textContent = `${source ? `${source} · ` : ''}${view.text}`;
        if (view.tone === 'warn') meta.dataset.tone = 'warn';
        const actions = document.createElement('span');
        actions.className = 'remote-ssh-host-actions';
        if (host.enabled) {
          const resync = document.createElement('button');
          resync.type = 'button';
          resync.className = 'ghost link';
          resync.textContent = '重新同步';
          resync.addEventListener('click', () => changeRemoteSsh({action: 'resync', host: host.name}));
          const disable = document.createElement('button');
          disable.type = 'button';
          disable.className = 'ghost';
          disable.textContent = '停用';
          disable.addEventListener('click', () => changeRemoteSsh({action: 'disable', host: host.name}));
          actions.append(resync, disable);
        } else {
          const enable = document.createElement('button');
          enable.type = 'button';
          enable.className = 'primary';
          enable.textContent = '启用';
          enable.addEventListener('click', () => changeRemoteSsh({action: 'enable', host: host.name}));
          actions.append(enable);
        }
        row.append(name, meta, actions);
        return row;
      });
      list.replaceChildren(...rows);
    }
    $('remoteSshHostsHint').textContent = hosts.length
      ? `发现 ${hosts.length} 台；逐个启用，默认关闭`
      : '未发现 SSH 主机';
    $('remoteSshState').textContent = !data.ssh?.available
      ? '缺少 ssh'
      : (enabled.length ? `已启用 ${enabled.length} 台` : (hosts.length ? '可启用' : '未发现主机'));
  }

  async function loadRemoteSsh({force = false} = {}) {
    if (remoteSsh.loading) return;
    const open = $('remoteSshCard')?.open;
    if (!force && !open) return;
    remoteSsh.loading = true;
    try {
      const data = await api('/api/remote-ssh');
      remoteSsh = {at: Date.now(), data, loading: false};
      renderRemoteSsh(data);
    } catch (error) {
      remoteSsh.loading = false;
      if ($('remoteSshState')) $('remoteSshState').textContent = '读取失败';
      if (force) notice(`读取 Remote-SSH 状态失败：${error.message}`, 'error');
    }
  }

  async function changeRemoteSsh(payload) {
    try {
      await api('/api/remote-ssh', {method: 'POST', body: payload});
      const messages = {
        enable: '已启用 Remote-SSH 主机；桥接将在数秒内配置远端环境，完成后请完全退出并重开 Agents Window',
        disable: '已停用 Remote-SSH 主机；后台将清理远端代理环境',
        resync: '已请求重新同步远端环境；数秒内生效，之后请完全退出并重开 Agents Window',
        'set-port': '远端端口已保存；桥接将重新同步远端环境并重建隧道，请重开 Agents Window'
      };
      notice(messages[payload.action] || '操作完成', 'ok');
      await loadRemoteSsh({force: true});
      // The supervisor applies settings on its next loop pass; refresh once
      // more so the card shows the started tunnel/sync instead of "waiting".
      setTimeout(() => { if ($('remoteSshCard')?.open) loadRemoteSsh({force: true}); }, 2800);
    } catch (error) {
      notice(`操作失败：${error.message}`, 'error');
    }
  }

  async function saveRemoteSshPort() {
    const raw = $('remoteSshPort').value.trim();
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      notice('远端代理端口需为 1024–65535 的整数', 'error');
      return;
    }
    await changeRemoteSsh({action: 'set-port', port});
  }

  async function changeAgentCli(action) {
    const labels = {
      install: '包装器已安装',
      remove: '包装器已移除',
      'hook-install': '已启用直接接管，重新打开终端或执行 source ~/.zshrc 后生效',
      'hook-remove': '已停用直接接管',
      'env-hook-install': '已重新注入 Agents Window 环境；请完全退出（Cmd+Q）并重开 Grok Build',
      'windows-entry-remove': '已恢复 Windows 官方开始菜单入口',
      'env-fix-local-loop': '已写入 local-loop 覆盖；请完全退出并重开 Grok Build',
      'entry-install': '已接管官方 cursor-agent 入口：Orca 聊天等直接调用会走桥接',
      'entry-remove': '已恢复官方 cursor-agent 入口',
      'orca-install': '已开启 Orca 自动接管',
      'orca-remove': '已关闭 Orca 兜底接管（官方入口不受影响）'
    };
    try {
      const data = await api('/api/cursor-agent', {method: 'POST', body: {action}});
      const label = data.kind === 'windows-launch' && action === 'env-hook-install'
        ? '已安装/修复 Windows 启动入口；请完全退出 Grok Build 后从开始菜单该入口启动'
        : (action === 'entry-remove' && data.reason === 'missing-backup'
          ? '官方 cursor-agent 备份缺失，已删除包装器（本机可能没有官方启动器）'
          : (labels[action] || '操作完成'));
      const pending = data.pending === 'running' ? '；Orca 退出后自动生效' : '';
      const missing = data.reason === 'missing' ? '（未检测到 Orca，安装后自动生效）' : '';
      const noWrapper = data.reason === 'wrapper-missing' ? '（未安装 cursor-agent 包装器，已跳过）' : '';
      const detail = prettyPath(data.path || data.launcher || '');
      notice(`${label}${pending}${missing}${noWrapper}${detail ? `：${detail}` : ''}`, 'ok');
      // The two Orca controls share one stored intent. Keep the editable
      // parameter in step with the button, otherwise a later "save" in the
      // other form would post the stale value and silently undo this action.
      if (action === 'orca-install' || action === 'orca-remove') {
        const value = action === 'orca-install' ? 'on' : 'off';
        $('orcaTakeover').value = value;
        if (lastOverview?.settings?.values) lastOverview.settings.values.orcaTakeover = value;
      }
      await loadAgentCli({force: true});
    } catch (error) {
      notice(`操作失败：${error.message}`, 'error');
    }
  }

  async function toggleAgentTakeover() {
    const select = $('agentTakeover');
    const value = select.value;
    const enable = value !== 'off';
    const official = value === 'both';
    select.disabled = true;
    try {
      const data = await api('/api/cursor-agent', {method: 'POST', body: {action: enable ? 'hook-install' : 'hook-remove'}});
      // "Official + Magpie" pairs the takeover with the catalogue merge in the
      // same click; the merge restarts the engine, so the notice says so.
      let restart = '';
      if (enable) {
        const current = lastOverview?.settings?.values?.showOfficialModels === true;
        if (current !== official) {
          const saved = await api('/api/settings', {method: 'POST', body: {showOfficialModels: official}});
          if (lastOverview?.settings) lastOverview.settings.values = saved.settings;
          $('showOfficialModels').value = official ? 'on' : 'off';
          if (official) restart = '；引擎将在数秒内重启，当前对话可能中断一次';
        }
      }
      notice(!enable
        ? '已关闭直接接管（官方模型设置保持不变）'
        : (official
          ? `已开启直接接管并合并官方模型，重新打开终端后生效${restart}`
          : `已开启直接接管（仅 Magpie 模型），重新打开终端后生效${data.path ? `：${prettyPath(data.path)}` : ''}`), 'ok');
      await loadAgentCli({force: true});
      loadStatus({quiet: true});
    } catch (error) {
      // Restore from the server's view rather than guessing the previous value.
      const installed = agentCli.data?.shellHook?.installed === true;
      const merged = lastOverview?.settings?.values?.showOfficialModels === true;
      select.value = !installed ? 'off' : (merged ? 'both' : 'magpie');
      notice(`切换接管失败：${error.message}`, 'error');
    } finally {
      select.disabled = !(agentCli.data?.shellHook?.supported ?? false);
    }
  }

  async function copyAgentCli() {
    const text = agentCommandText;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notice('启动命令已复制', 'ok');
    } catch {
      notice('复制失败，请手动选择命令行文本', 'error');
    }
  }

  function renderDiagHints(hints) {
    $('diagHints').replaceChildren(...(hints || []).map((hint) => {
      const node = document.createElement('div');
      node.className = 'notice';
      node.dataset.kind = 'warning';
      const label = document.createElement('strong');
      label.textContent = hint.label;
      node.append(label, document.createTextNode(` · ${hint.hint}`));
      return node;
    }));
  }

  async function loadLogs() {
    const name = $('logName').value;
    const tail = $('logTail').value;
    $('diagState').textContent = '读取中…';
    try {
      const data = await api(`/api/logs?name=${encodeURIComponent(name)}&tail=${encodeURIComponent(tail)}`);
      renderDiagHints(data.hints);
      $('diagOutput').hidden = false;
      $('diagOutput').textContent = data.exists
        ? `${data.text || '（日志为空）'}\n\n— ${data.name} · ${numberText(data.size)} B${data.truncated ? ' · 仅显示尾部' : ''} —`
        : `日志文件不存在：${prettyPath(data.path)}`;
      $('diagState').textContent = data.exists
        ? `${numberText(data.lines)} 行${data.truncated ? ' · 已截断' : ''}`
        : '未创建';
    } catch (error) {
      $('diagState').textContent = '读取失败';
      $('diagOutput').hidden = false;
      $('diagOutput').textContent = `读取失败：${error.message}`;
    }
  }

  async function checkUpdate() {
    const button = $('updateCheck');
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '检查中…';
    try {
      // force=1 skips the server's 10-minute cache, so the button really asks
      // GitHub. A repeated click within seconds reuses that answer instead.
      const data = await api('/api/update?force=1');
      if (!data.ok) {
        openUpdateDialog({title: '检查更新失败', hint: data.error || '请稍后再试', failed: true});
        return;
      }
      const subtitle = data.updateAvailable && data.published && !Number.isNaN(new Date(data.published).getTime())
        ? `发布于 ${timeText(data.published).slice(0, 10)}`
        : '';
      const hint = data.updateAvailable
        ? (data.canUpgrade
            ? '升级会自动重启桥接后台，当前对话可能中断一次。'
            : '当前安装方式不支持一键升级，请打开 Release 页面按说明升级。')
        : '当前已是 GitHub 上的最新版本。';
      openUpdateDialog({
        title: data.updateAvailable ? '发现新版本' : '已是最新版本',
        subtitle,
        current: `v${data.current}`,
        latest: `v${data.latest}`,
        hint,
        upgradeable: data.updateAvailable,
        canUpgrade: data.canUpgrade,
        url: data.url
      });
    } catch (error) {
      openUpdateDialog({title: '检查更新失败', hint: error.message, failed: true});
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  // Every check result, "already current" included, lands in this one dialog;
  // the top notice bar stays for actions such as start/stop.
  function openUpdateDialog({title, subtitle = '', current = '', latest = '', hint = '', upgradeable = false, canUpgrade = false, url = null, failed = false}) {
    $('updateTitle').textContent = title;
    $('updateSubtitle').textContent = subtitle;
    $('updateSubtitle').hidden = !subtitle;
    $('updateVersions').hidden = failed;
    $('updateCurrent').textContent = current;
    $('updateLatest').textContent = latest;
    $('updateLatestWrap').hidden = !upgradeable;
    $('updateArrow').hidden = !upgradeable;
    $('updateHint').textContent = hint;
    $('updateLink').hidden = !url || !upgradeable;
    if (url) $('updateLink').href = url;
    $('updateRun').hidden = !canUpgrade;
    $('updateRun').dataset.version = latest;
    $('updateLater').textContent = upgradeable ? '稍后' : '关闭';
    $('updateState').textContent = '';
    const dialog = $('updateDialog');
    if (!dialog.open) {
      dialog.showModal();
      // showModal() focuses the first control, which paints the global
      // focus-visible ring on the close button; the dialog itself is the
      // neutral place to start.
      dialog.focus();
    }
  }

  function stopUpdatePolling() {
    if (updatePollTimer) clearTimeout(updatePollTimer);
    updatePollTimer = null;
  }

  function pollUpdateState() {
    updatePollTimer = null;
    api('/api/update/state').then((state) => {
      updatePollFailures = 0;
      if (state.state === 'running') {
        $('updateState').textContent = '升级正在进行…（后台安装中，页面可能短暂断开）';
        updatePollTimer = setTimeout(pollUpdateState, 1500);
        return;
      }
      if (state.state === 'done') {
        $('updateState').textContent = '升级完成，正在重新加载控制台…';
        notice(`已升级到 v${state.to || ''}，后台已重启。`, 'ok');
        setTimeout(() => location.reload(), 2500);
        return;
      }
      if (state.state === 'failed') {
        const lastLine = String(state.logTail || '').split(/\r?\n/).filter(Boolean).pop() || '';
        $('updateState').textContent = `升级失败：${state.error || '安装未完成'}${lastLine ? `（${lastLine.slice(0, 200)}）` : ''}`;
        stopUpdatePolling();
        return;
      }
      $('updateState').textContent = '升级状态未知，请刷新页面查看版本';
    }).catch(() => {
      // A Magpie host swap can break the page's connection while the detached
      // installer keeps running; keep polling instead of showing "Load failed".
      updatePollFailures += 1;
      $('updateState').textContent = '升级正在进行，控制台连接暂时中断；稍后刷新页面查看结果。';
      updatePollTimer = setTimeout(pollUpdateState, Math.min(5000, 1500 * updatePollFailures));
    });
  }

  function watchUpdate(state) {
    stopUpdatePolling();
    updatePollFailures = 0;
    if (state?.to) $('updateRun').dataset.version = state.to;
    $('updateRun').hidden = true;
    $('updateState').textContent = '升级正在进行…（后台安装中）';
    pollUpdateState();
  }

  async function resumeUpdate() {
    try {
      const state = await api('/api/update/state');
      if (state.state !== 'running') return;
      if (state.from) $('updateCurrent').textContent = `v${state.from}`;
      if (state.to) $('updateLatest').textContent = `v${state.to}`;
      $('updateHint').textContent = '升级已转入后台，正在安装；页面可能短暂断开。';
      $('updateLink').hidden = true;
      const dialog = $('updateDialog');
      if (!dialog.open) dialog.showModal();
      watchUpdate(state);
    } catch { /* no update state */ }
  }

  async function runUpdate() {
    const target = $('updateRun').dataset.version;
    if (!target) return;
    busy = '升级';
    setBusy(true);
    $('updateState').textContent = '正在升级…';
    try {
      const data = await api('/api/update', {method: 'POST', body: {confirm: true}});
      if (!data.updated) {
        $('updateState').textContent = data.message || '已是最新版本';
        return;
      }
      if (data.pending) {
        // The server detached the installer; poll the on-disk state instead of
        // waiting on a request that a Magpie host swap can abort.
        watchUpdate(data);
        return;
      }
      $('updateState').textContent = '升级完成，正在重新加载控制台…';
      notice(`已升级到 v${data.to}，后台已重启；请刷新页面或重启 Magpie 加载新控制台。`, 'ok');
      setTimeout(() => location.reload(), 2500);
    } catch (error) {
      $('updateState').textContent = `升级失败：${error.message}`;
    } finally {
      busy = null;
      setBusy(false);
    }
  }

  async function runSelfTestUI() {
    const button = $('selftestRun');
    button.disabled = true;
    $('selftestState').textContent = '正在检查…（模型请求最长 30 秒）';
    try {
      const data = await api('/api/selftest', {method: 'POST', body: {model: $('selftestModel').checked}});
      const result = data.result;
      const rows = (result.checks || []).map((check) => [
        check.label,
        check.skipped ? '跳过' : (check.ok ? '通过' : '失败'),
        check.detail,
        check.durationMs ? `${numberText(check.durationMs)} ms` : '—'
      ]);
      $('selftestResults').replaceChildren(dbTable(['检查', '结果', '详情', '耗时'], rows));
      $('selftestState').textContent = result.ok ? '自检通过' : '自检发现问题';
      notice(result.ok ? '自检通过：各层均正常。' : '自检发现问题，请查看「日志与诊断」明细。', result.ok ? 'ok' : 'error');
    } catch (error) {
      $('selftestState').textContent = '自检失败';
      notice(`自检失败：${error.message}`, 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function exportRunReport() {
    const runId = $('diagRunId').value.trim();
    if (!runId) {
      notice('请输入 Run ID（来自 runs.run_id）。', 'warning');
      return;
    }
    $('diagState').textContent = '正在导出 Run 时间线…';
    try {
      const data = await api('/api/diagnostics', {method: 'POST', body: {run: runId}});
      renderDiagHints(data.hints);
      $('diagState').textContent = 'Run 时间线已保存';
      notice(`Run 时间线已保存：${prettyPath(data.file)}（已脱敏）。`, 'ok');
    } catch (error) {
      $('diagState').textContent = 'Run 导出失败';
      notice(`Run 时间线导出失败：${error.message}`, 'error');
    }
  }

  async function exportDiagnostics() {
    $('diagState').textContent = '正在生成诊断包…';
    try {
      const data = await api('/api/diagnostics', {method: 'POST'});
      renderDiagHints(data.hints);
      $('diagState').textContent = '诊断包已保存';
      notice(`诊断包已保存：${prettyPath(data.file)}（日志已脱敏）。`, 'ok');
    } catch (error) {
      $('diagState').textContent = '生成失败';
      notice(`诊断包生成失败：${error.message}`, 'error');
    }
  }

  function wire() {
    for (const [id, action] of [['start', 'start'], ['stop', 'stop'], ['status', 'status'], ['restart', 'restart']]) {
      $(id).addEventListener('click', () => runAction(action));
    }
    // The reset path is destructive enough to deserve its own confirmation;
    // it kills every stray bridge process and clears the runtime state.
    $('forceReset').addEventListener('click', () => {
      if (isBusy()) return;
      const dialog = $('resetDialog');
      if (!dialog.open) dialog.showModal();
    });
    $('resetCancel').addEventListener('click', () => $('resetDialog').close());
    $('resetGo').addEventListener('click', () => {
      $('resetDialog').close();
      runAction('reset');
    });
    $('resetDialog').addEventListener('click', (event) => {
      if (event.target === $('resetDialog')) $('resetDialog').close();
    });
    $('agentConnect').addEventListener('click', connectAgent);
    $('agentReconnect').addEventListener('click', () => {
      const model = $('agentReconnect').dataset.model || '';
      if (!model) return;
      if ([...$('agentModel').options].some((option) => option.value === model)) $('agentModel').value = model;
      connectAgent(model);
    });
    $('engineImport').addEventListener('click', () => {
      if (isBusy()) return;
      const input = $('engineFile');
      input.value = '';
      input.click();
    });
    $('engineFile').addEventListener('change', () => {
      const file = $('engineFile').files?.[0];
      if (file) uploadEngineFile(file);
    });
    $('certInstall').addEventListener('click', installCertificate);
    const repo = window.__BRIDGE_REPO__ || '';
    if (repo) {
      $('github').href = repo;
      $('github').hidden = false;
      // Magpie's WebView blocks target="_blank"; ask the control service to
      // hand the URL to the host OS opener instead.
      $('github').addEventListener('click', async (event) => {
        event.preventDefault();
        try {
          await api('/api/open', {method: 'POST', body: {target: 'github'}});
        } catch (error) {
          notice(`打开 GitHub 失败：${error.message}`, 'error');
        }
      });
    }
    $('siteLink')?.addEventListener('click', async (event) => {
      // Magpie's WebView blocks target="_blank"; hand the official site URL to
      // the host OS opener through the fixed allow-listed demo target.
      event.preventDefault();
      try {
        await api('/api/open', {method: 'POST', body: {target: 'demo'}});
      } catch (error) {
        notice(`打开官网失败：${error.message}`, 'error');
      }
    });
    $('refresh').addEventListener('click', () => loadStatus());
    $('executionOpen').addEventListener('click', async () => {
      const button = $('executionOpen');
      button.disabled = true;
      try {
        // One click should work: start the standalone service when needed
        // (remote links need it too), then hand the target URL to the browser.
        const status = await api('/api/execution-service');
        if (!status.running) {
          const started = await api('/api/execution-service/start', {method: 'POST', body: {}});
          if ($('executionCard')?.open) renderExecutionService(started);
        }
        await api('/api/open', {method: 'POST', body: {target: 'execution'}});
      } catch (error) {
        notice(`打开远程控制页失败：${error.message}`, 'error');
        if ($('executionCard')?.open) loadExecutionService({quiet: true});
      } finally {
        button.disabled = false;
      }
    });
    $('executionCard')?.addEventListener('toggle', () => {
      executionDirty = false;
      applyExecutionSettings(lastOverview?.settings?.values, {force: true});
      if ($('executionCard')?.open) {
        loadExecutionService({quiet: true});
        loadExecutionTunnel({quiet: true});
        loadHtmlPreviewTunnel({quiet: true});
        if (!executionTunnelPoll) {
          executionTunnelPoll = setInterval(() => {
            if ($('executionCard')?.open) {
              loadExecutionTunnel({quiet: true});
              loadHtmlPreviewTunnel({quiet: true});
            } else {
              clearInterval(executionTunnelPoll);
              executionTunnelPoll = null;
            }
          }, 4000);
        }
      }
    });
    $('executionStart')?.addEventListener('click', startExecutionServiceAction);
    $('executionStop')?.addEventListener('click', stopExecutionServiceAction);
    $('executionRestart')?.addEventListener('click', restartExecutionServiceAction);
    $('executionRefresh')?.addEventListener('click', () => {
      loadExecutionService({quiet: false});
      loadExecutionTunnel({quiet: false});
      loadHtmlPreviewTunnel({quiet: false});
    });
    $('executionDocs')?.addEventListener('click', (event) => {
      // The button lives inside <summary>; stop the card from toggling.
      event.preventDefault();
      event.stopPropagation();
      openRemoteDocs();
    });
    $('executionDemo')?.addEventListener('click', async (event) => {
      // The button lives inside <summary>; stop the card from toggling.
      event.preventDefault();
      event.stopPropagation();
      try {
        await api('/api/open', {method: 'POST', body: {target: 'demo'}});
      } catch (error) {
        notice(`打开在线演示失败：${error.message}`, 'error');
      }
    });
    $('remoteDocsClose')?.addEventListener('click', () => $('remoteDocsDialog')?.close());
    $('remoteDocsOk')?.addEventListener('click', () => $('remoteDocsDialog')?.close());
    $('remoteDocsExternal')?.addEventListener('click', async () => {
      try {
        await api('/api/open', {method: 'POST', body: {target: 'docs-remote'}});
      } catch (error) {
        notice(`打开完整说明失败：${error.message}`, 'error');
      }
    });
    $('executionKeyManage')?.addEventListener('click', toggleExecutionKeyPanel);
    $('executionKeyAddQuick')?.addEventListener('click', () => addExecutionKey());
    $('executionKeyAdd')?.addEventListener('click', () => addExecutionKey({name: $('executionKeyName')?.value || ''}));
    $('executionKeyAddManual')?.addEventListener('click', () => addExecutionKey({
      name: $('executionKeyName')?.value || '',
      key: $('executionKeyManual')?.value || ''
    }));
    $('executionKeyList')?.addEventListener('click', handleExecutionKeyClick);
    $('executionKeyList')?.addEventListener('change', handleExecutionKeyChange);
    $('executionTotpConfirm')?.addEventListener('click', confirmExecutionTotpBinding);
    $('executionTotpDone')?.addEventListener('click', () => closeExecutionTotpDialog());
    $('executionTotpCancel')?.addEventListener('click', () => closeExecutionTotpDialog({cancel: true}));
    $('executionTotpCode')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        confirmExecutionTotpBinding();
      }
    });
    $('executionTotpDialog')?.addEventListener('cancel', (event) => {
      event.preventDefault();
      const bindStep = $('executionTotpBindStep');
      closeExecutionTotpDialog({cancel: Boolean(bindStep && !bindStep.hidden)});
    });
    $('executionTotpCopyRecovery')?.addEventListener('click', async () => {
      const codes = [...document.querySelectorAll('#executionTotpRecovery code')].map((node) => node.textContent).filter(Boolean);
      if (!codes.length) return;
      const note = $('executionTotpNote');
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(codes.join('\n'));
        if (note) note.textContent = '恢复码已复制';
      } catch {
        if (note) note.textContent = '复制失败，请手动记录恢复码';
      }
    });
    $('executionAccessRequired')?.addEventListener('change', handleAccessRequiredChange);
    $('executionTunnelProvider')?.addEventListener('change', async () => {
      executionTunnelFormDirtyUntil = Date.now() + 5000;
      await saveExecutionTunnelField({executionTunnelProvider: $('executionTunnelProvider')?.value || 'quick'});
    });
    $('executionTunnelHostname')?.addEventListener('change', () => {
      executionTunnelFormDirtyUntil = Date.now() + 5000;
      return saveExecutionTunnelField({executionTunnelHostname: $('executionTunnelHostname')?.value.trim() || ''});
    });
    $('executionTunnelConfigPath')?.addEventListener('change', () => {
      executionTunnelFormDirtyUntil = Date.now() + 5000;
      return saveExecutionTunnelField({executionTunnelConfigPath: $('executionTunnelConfigPath')?.value.trim() || ''});
    });
    $('executionTunnelTokenSave')?.addEventListener('click', saveExecutionTunnelToken);
    $('executionTunnelTokenClear')?.addEventListener('click', clearExecutionTunnelToken);
    $('executionNotifyEmail')?.addEventListener('change', async () => {
      const want = $('executionNotifyEmail')?.checked === true;
      const hint = $('executionNotifyEmailHint');
      const saved = await saveExecutionTunnelField({executionNotifyEmail: want ? 'on' : 'off'}, hint);
      if (!saved) {
        if ($('executionNotifyEmail')) $('executionNotifyEmail').checked = !want;
        return;
      }
      if (hint) { hint.hidden = false; hint.textContent = want ? '已开启地址变化邮件通知' : '已关闭地址变化邮件通知'; }
      loadExecutionTunnel({quiet: true});
    });
    $('executionNotifyEmailSave')?.addEventListener('click', saveExecutionNotifySettings);
    $('hostLabelSave')?.addEventListener('click', saveHostLabel);
    $('hostLabel')?.addEventListener('input', () => { hostLabelDirty = true; });
    $('executionNotifyMailPasswordSave')?.addEventListener('click', saveExecutionNotifyPassword);
    $('executionNotifyMailPasswordClear')?.addEventListener('click', clearExecutionNotifyPassword);
    $('executionNotifyEmailTest')?.addEventListener('click', sendExecutionNotifyTestMail);
    for (const id of ['executionNotifySmtpHost', 'executionNotifySmtpPort', 'executionNotifySmtpUser', 'executionNotifyEmailTo']) {
      $(id)?.addEventListener('input', () => { executionNotifyDirty = true; });
    }
    $('executionTunnelStart')?.addEventListener('click', () => executionTunnelAction('start'));
    $('executionTunnelStop')?.addEventListener('click', () => executionTunnelAction('stop'));
    $('executionTunnelRestart')?.addEventListener('click', () => executionTunnelAction('restart'));
    $('executionTunnelInstall')?.addEventListener('click', () => executionTunnelAction('install'));
    $('htmlPreviewTunnelName')?.addEventListener('change', () => {
      htmlPreviewTunnelFormDirtyUntil = Date.now() + 5000;
      return saveExecutionTunnelField({htmlPreviewTunnelName: $('htmlPreviewTunnelName')?.value.trim() || ''}, $('htmlPreviewTunnelHint'));
    });
    $('htmlPreviewHostname')?.addEventListener('change', () => {
      htmlPreviewTunnelFormDirtyUntil = Date.now() + 5000;
      return saveExecutionTunnelField({htmlPreviewHostname: $('htmlPreviewHostname')?.value.trim().toLowerCase() || ''}, $('htmlPreviewTunnelHint'));
    });
    $('htmlPreviewPort')?.addEventListener('change', () => {
      htmlPreviewTunnelFormDirtyUntil = Date.now() + 5000;
      const port = Number($('htmlPreviewPort')?.value);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        const hint = $('htmlPreviewTunnelHint');
        if (hint) { hint.hidden = false; hint.textContent = '远程 HTML 预览端口需为 1024–65535 的整数'; }
        return;
      }
      return saveExecutionTunnelField({htmlPreviewPort: port}, $('htmlPreviewTunnelHint'));
    });
    $('htmlPreviewTokenSave')?.addEventListener('click', saveHtmlPreviewToken);
    $('htmlPreviewTokenClear')?.addEventListener('click', clearHtmlPreviewToken);
    $('htmlPreviewTunnelStart')?.addEventListener('click', () => htmlPreviewTunnelAction('start'));
    $('htmlPreviewTunnelStop')?.addEventListener('click', () => htmlPreviewTunnelAction('stop'));
    $('htmlPreviewTunnelRestart')?.addEventListener('click', () => htmlPreviewTunnelAction('restart'));
    $('htmlPreviewTunnelInstall')?.addEventListener('click', () => htmlPreviewTunnelAction('install'));
    document.addEventListener('click', (event) => {
      const button = event.target.closest?.('.execution-copy-btn[data-copy-target]');
      if (!button) return;
      const target = $(button.dataset.copyTarget);
      if (!target) return;
      let text = (target.textContent || '').trim();
      // Multiple LAN addresses are displayed joined with '  ·  '; copy the first.
      if (button.dataset.copyTarget === 'executionLanUrl') text = text.split('  ·  ')[0] || text;
      const inTotpDialog = Boolean(button.closest('#executionTotpDialog'));
      copyExecutionText(text, inTotpDialog ? '已复制到剪贴板' : '已复制', inTotpDialog ? $('executionTotpNote') : null);
    });
    for (const id of ['executionPort', 'executionRemoteUrl']) {
      $(id)?.addEventListener('input', () => {
        executionDirty = true;
        if ($('executionHint')) $('executionHint').textContent = '有未保存改动';
      });
    }
    const portWrap = $('executionPortWrap');
    if (portWrap) {
      portWrap.addEventListener('click', (event) => {
        const tip = event.target.closest?.('.tip');
        if (tip) {
          event.stopPropagation();
          const open = !tip.classList.contains('open');
          for (const other of document.querySelectorAll('.tip.open')) other.classList.remove('open');
          if (open) tip.classList.add('open');
          return;
        }
        event.stopPropagation();
      });
      portWrap.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key === 'Enter' && event.target === $('executionPort')) {
          event.preventDefault();
          saveExecutionSettings();
        }
      });
      portWrap.addEventListener('focusin', () => {
        const card = $('executionCard');
        if (card && !card.open) card.open = true;
      });
    }
    $('executionSave')?.addEventListener('click', saveExecutionSettings);
    $('executionForm')?.addEventListener('submit', (event) => {
      event.preventDefault();
      saveExecutionSettings();
    });
    $('executionForm')?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      saveExecutionSettings();
    });
    $('updateCheck').addEventListener('click', checkUpdate);
    $('updateRun').addEventListener('click', runUpdate);
    $('updateLater').addEventListener('click', () => $('updateDialog').close());
    $('updateClose').addEventListener('click', () => $('updateDialog').close());
    $('updateLink').addEventListener('click', async (event) => {
      event.preventDefault();
      const url = $('updateLink').href;
      if (!url) return;
      try {
        await api('/api/open', {method: 'POST', body: {target: 'release', url}});
      } catch (error) {
        notice(`打开 Release 说明失败：${error.message}`, 'error');
      }
    });
    $('reload').addEventListener('click', () => location.reload());
    $('dbCard').addEventListener('toggle', () => {
      if ($('dbCard').open && !dbData && !cleaning) loadDatabase();
      tellSize();
    });
    $('dbRefresh').addEventListener('click', () => loadDatabase({force: true}));
    $('dbDeep').addEventListener('click', () => loadDatabase({force: true, deep: true}));
    $('storeCard').addEventListener('toggle', () => {
      if ($('storeCard').open && !storeOverview && !storeLoading) loadStore();
    });
    $('storeRefresh').addEventListener('click', () => loadStore());
    $('storeWorkspace').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeKind').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeRange').addEventListener('change', () => {
      const custom = $('storeRange').value === 'custom';
      $('storeCustomRange').hidden = !custom;
      if (!custom) loadStoreSessions({reset: true});
    });
    $('storeRangeApply').addEventListener('click', () => loadStoreSessions({reset: true}));
    $('storePageSize').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeResetFilters').addEventListener('click', () => {
      $('storeWorkspace').value = '';
      $('storeKind').value = 'main';
      $('storeRange').value = 'all';
      $('storeNamed').value = 'all';
      $('storeMode').value = '';
      $('storeCustomRange').hidden = true;
      loadStoreSessions({reset: true});
    });
    $('storeNamed').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeMode').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeShowTools').addEventListener('change', () => {
      if (storeDetail.id) openStoreSession(storeDetail.id);
    });
    $('storeDialogClose').addEventListener('click', () => $('storeValueDialog').close());
    for (const id of ['modelEndpointClose', 'modelEndpointOk']) {
      $(id).addEventListener('click', () => $('modelEndpointDialog').close());
    }
    for (const id of ['portDialogClose', 'portDialogOk']) {
      $(id).addEventListener('click', () => $('portDialog').close());
    }
    $('portDialog').addEventListener('click', (event) => {
      if (event.target === $('portDialog')) $('portDialog').close();
    });
    $('storeValueDialog').addEventListener('click', (event) => {
      // A click on the backdrop targets the dialog element itself.
      if (event.target === $('storeValueDialog')) $('storeValueDialog').close();
    });
    $('storePrev').addEventListener('click', () => {
      storeOffset = Math.max(0, storeOffset - storePageSize());
      loadStoreSessions();
    });
    $('storeNext').addEventListener('click', () => {
      storeOffset += storePageSize();
      loadStoreSessions();
    });
    $('storeMessages').addEventListener('scroll', () => {
      const box = $('storeMessages');
      if (!storeChat.messages.length) return;
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 240) appendChatMessages();
    });
    $('storeDetailClose').addEventListener('click', () => {
      $('storeDetailDialog').close();
      storeDetail = {id: '', offset: 0, total: 0};
    });
    $('storeDetailDialog').addEventListener('click', (event) => {
      if (event.target === $('storeDetailDialog')) $('storeDetailDialog').close();
    });
    $('storeBulkDelete').addEventListener('click', () => {
      if (storeSelected.size) openStoreDelete([...storeSelected]);
    });
    $('storeBulkClear').addEventListener('click', () => {
      storeSelected.clear();
      updateStoreSelection();
      loadStoreSessions();
    });
    $('storeCleanDelete').addEventListener('click', deleteFilteredStore);
    $('storeVacuum').addEventListener('click', openStoreVacuum);
    $('storeDeleteWord').addEventListener('input', storeDeleteReady);
    $('storeDeleteCursor').addEventListener('change', storeDeleteReady);
    $('storeDeleteGo').addEventListener('click', confirmStoreDelete);
    $('storeDeleteCancel').addEventListener('click', () => $('storeDeleteDialog').close());
    $('storeDeleteDialog').addEventListener('click', (event) => {
      if (event.target === $('storeDeleteDialog')) $('storeDeleteDialog').close();
    });
    $('storeVacuumCursor').addEventListener('change', () => {
      $('storeVacuumGo').disabled = !$('storeVacuumCursor').checked;
    });
    $('storeVacuumGo').addEventListener('click', confirmStoreVacuum);
    $('storeVacuumCancel').addEventListener('click', () => $('storeVacuumDialog').close());
    $('storeVacuumDialog').addEventListener('click', (event) => {
      if (event.target === $('storeVacuumDialog')) $('storeVacuumDialog').close();
    });
    $('storeKeyLoad').addEventListener('click', loadStoreKeyValue);
    $('storeKey').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') loadStoreKeyValue();
    });
    $('agentCliCard').addEventListener('toggle', () => {
      if ($('agentCliCard').open) loadAgentCli();
    });
    $('grokCliCard').addEventListener('toggle', () => {
      if ($('grokCliCard').open) loadGrokCli();
    });
    $('grokCliInstall').addEventListener('click', () => changeGrokCli('install'));
    $('grokCliRemove').addEventListener('click', () => changeGrokCli('remove'));
    $('grokCliCopy').addEventListener('click', copyGrokCli);
    $('grokTakeover').addEventListener('change', toggleGrokTakeover);
    $('agentCliInstall').addEventListener('click', () => changeAgentCli('install'));
    $('agentCliRemove').addEventListener('click', () => changeAgentCli('remove'));
    $('agentCliEnvInstall').addEventListener('click', () => changeAgentCli('env-hook-install'));
    const windowsEntryRemove = $('agentCliWindowsEntryRemove');
    if (windowsEntryRemove) windowsEntryRemove.addEventListener('click', () => changeAgentCli('windows-entry-remove'));
    $('agentCliLocalLoopFix').addEventListener('click', () => changeAgentCli('env-fix-local-loop'));
    $('agentCliEntryInstall').addEventListener('click', () => changeAgentCli('entry-install'));
    $('agentCliEntryRemove').addEventListener('click', () => changeAgentCli('entry-remove'));
    $('agentCliOrcaInstall').addEventListener('click', () => changeAgentCli('orca-install'));
    $('agentCliOrcaRemove').addEventListener('click', () => changeAgentCli('orca-remove'));
    $('agentCliCopy').addEventListener('click', copyAgentCli);
    $('accountCard')?.addEventListener('toggle', () => {
      if ($('accountCard').open) loadAccount({force: true});
    });
    $('accountRefresh')?.addEventListener('click', () => loadAccount({force: true}));
    $('accountVirtual')?.addEventListener('click', () => openAccountSwitchDialog('virtual'));
    $('accountReal')?.addEventListener('click', () => openAccountSwitchDialog('real'));
    $('accountSwitchConfirm')?.addEventListener('click', confirmAccountSwitch);
    for (const id of ['accountSwitchCancel', 'accountSwitchClose']) {
      $(id)?.addEventListener('click', () => $('accountSwitchDialog')?.close());
    }
    $('accountSwitchDialog')?.addEventListener('click', (event) => {
      if (event.target === $('accountSwitchDialog')) $('accountSwitchDialog').close();
    });
    $('remoteSshCard')?.addEventListener('toggle', () => {
      if ($('remoteSshCard').open) loadRemoteSsh({force: true});
    });
    $('refreshRemoteSsh')?.addEventListener('click', () => loadRemoteSsh({force: true}));
    $('saveRemoteSshPort')?.addEventListener('click', saveRemoteSshPort);
    $('remoteSshPort')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); saveRemoteSshPort(); }
    });
    $('agentTakeover').addEventListener('change', toggleAgentTakeover);
    $('diagCard').addEventListener('toggle', () => {
      if ($('diagCard').open && !$('diagOutput').dataset.loaded) {
        $('diagOutput').dataset.loaded = '1';
        loadLogs();
      }
    });
    $('logRefresh').addEventListener('click', loadLogs);
    $('diagDownload').addEventListener('click', exportDiagnostics);
    $('diagRunExport').addEventListener('click', exportRunReport);
    $('previewRun').addEventListener('click', runCleanupPreview);
    $('selftestRun').addEventListener('click', runSelfTestUI);
    for (const button of document.querySelectorAll('[data-clean]')) {
      button.addEventListener('click', () => showCleanupConfirm(button.dataset.clean));
    }
    $('cleanDays').addEventListener('change', refreshCleanupPlan);
    $('dbVacuum').addEventListener('change', refreshCleanupPlan);
    $('dbBackup').addEventListener('change', refreshCleanupPlan);
    $('dbConfirmType').addEventListener('input', updateDbControls);
    $('dbConfirmGo').addEventListener('click', executeCleanup);
    $('dbConfirmCancel').addEventListener('click', () => {
      pendingClean = null;
      $('dbConfirm').hidden = true;
      $('dbConfirmHint').textContent = '';
      updateDbControls();
    });
    // Magpie opens plugin pages in a sandbox="allow-scripts" frame. Without
    // allow-forms the browser suppresses form submission entirely — the submit
    // event never fires, so a type="submit" button silently did nothing. Use a
    // click handler for the button and keep Enter working by intercepting it.
    $('saveSettings').addEventListener('click', saveSettings);
    $('settingsForm').addEventListener('submit', saveSettings);
    $('settingsForm').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.target?.tagName === 'TEXTAREA') return;
      event.preventDefault();
      saveSettings(event);
    });
    $('settingsCard').addEventListener('toggle', renderSettingsState);
    $('httpProtocol')?.addEventListener('change', () => { httpProtocolDirty = true; });
    $('agentReviewMode')?.addEventListener('change', syncAgentReviewControls);
    $('agentReviewInstructionsReset')?.addEventListener('click', resetAgentReviewInstructions);
    $('agentReviewInstructions')?.addEventListener('input', updateAgentReviewInstructionsHint);
    $('saveAgentReview')?.addEventListener('click', saveAgentReviewSettings);
    $('aiAssistPromptOptimize')?.addEventListener('input', updateAiAssistHints);
    $('aiAssistCommitMessage')?.addEventListener('input', updateAiAssistHints);
    $('aiAssistReset')?.addEventListener('click', resetAiAssistInstructions);
    $('saveAiAssist')?.addEventListener('click', saveAiAssistSettings);
    $('aiAssistCard')?.addEventListener('toggle', () => {
      if ($('aiAssistCard')?.open && !aiAssistPromptDefaults) {
        void loadAiAssistDefaults().then((defaults) => {
          if (!defaults || !lastOverview?.settings?.values) return;
          fillAiAssist(lastOverview.settings.values.aiAssist);
        });
      }
    });
    $('autoReviewMode')?.addEventListener('change', syncAutoReviewControls);
    $('autoReviewBackupEnabled')?.addEventListener('change', syncAutoReviewControls);
    $('saveAutoReview')?.addEventListener('click', saveAutoReviewSettings);
    initSettingTips();
    $('saveModelNames').addEventListener('click', saveModelNames);
    $('modelNamesCard').addEventListener('toggle', () => {
      if ($('modelNamesCard').open && lastOverview) loadModelNames(lastOverview);
    });
    $('modelSearch').addEventListener('input', filterModelRows);
    const modelRows = $('modelNameRows');
    modelRows.addEventListener('change', (event) => {
      if (event.target.matches?.('input[data-show-model], select[data-endpoint-model]')) {
        const endpoint = event.target.matches?.('select[data-endpoint-model]');
        $('modelNamesStatus').textContent = endpoint
          ? '请求格式已改动：保存后请到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型，否则会出现 Unknown model ID'
          : '模型菜单有未保存改动，点击「保存全部」应用';
      }
    });
    modelRows.addEventListener('dragover', (event) => {
      if (!dragRow) return;
      event.preventDefault();
      const rows = [...modelRows.querySelectorAll('tr')].filter((row) => row !== dragRow);
      const next = rows.find((row) => {
        const box = row.getBoundingClientRect();
        return event.clientY < box.top + box.height / 2;
      });
      if (next) modelRows.insertBefore(dragRow, next);
      else modelRows.appendChild(dragRow);
    });
    modelRows.addEventListener('drop', (event) => {
      if (!dragRow) return;
      event.preventDefault();
      const row = dragRow;
      dragRow = null;
      dragSnapshot = null;
      row.classList.remove('dragging');
      saveModelOrder();
    });
    modelRows.addEventListener('dragend', () => {
      if (dragRow) {
        dragRow.classList.remove('dragging');
        if (dragSnapshot) modelRows.replaceChildren(...dragSnapshot);
        dragRow = null;
      }
      dragSnapshot = null;
    });
    modelRows.addEventListener('click', (event) => {
      const test = event.target.closest?.('button[data-test-model]');
      if (test) {
        testModelRow(test.dataset.testModel, test);
        return;
      }
      const button = event.target.closest?.('button[data-save-model]');
      if (button) saveModelRow(button.dataset.saveModel);
    });
    $('resetSettings').addEventListener('click', () => {
      const defaults = lastOverview?.settings?.defaults || {runMode: 'default', subagentMode: 'async', orcaTakeover: 'on', showOfficialModels: false, refreshSeconds: 15, gatewayGraceSeconds: 60, logLimitMB: 4, logsMaxMB: 4, diagnosticsKeep: 20, diagnosticsMaxMB: 50, databaseSoftLimitMB: 4096, tracesRetentionDays: 7, sessionsRetentionDays: 0};
      httpProtocolDirty = true;
      fillSettings(defaults);
      $('settingsHint').textContent = '已填入默认值，点击「保存」后生效';
    });
    for (const button of document.querySelectorAll('[data-target]')) {
      button.addEventListener('click', async () => {
        try {
          await api('/api/open', {method: 'POST', body: {target: button.dataset.target}});
        } catch (error) {
          notice(`打开失败：${error.message}`, 'error');
        }
      });
    }
    // Magpie opens plugin pages in a sandboxed frame and this page then
    // navigates the frame to 127.0.0.1. On Windows that makes the frame a
    // cross-origin OOPIF, where history.back() to the plugin page goes out to
    // the network (wails.localhost) and fails with ERR_CONNECTION_REFUSED; in
    // a standalone browser it only leaves the console. Show the port and how
    // to change it in Magpie instead of navigating back.
    $('back').addEventListener('click', () => {
      const dialog = $('portDialog');
      const shownPort = PORT || location.port || '3580';
      $('portDialogCurrent').textContent = `当前控制端口 127.0.0.1:${shownPort}`;
      let embedded = true;
      try { embedded = window.parent !== window; } catch { embedded = true; }
      $('portDialogEmbedded').hidden = !embedded;
      $('portDialogStandalone').hidden = embedded;
      if (dialog && !dialog.open) dialog.showModal();
    });
  }

  function tellSize() {
    try {
      parent.postMessage({
        magpie: 1,
        method: 'size',
        params: {height: Math.ceil(document.documentElement.getBoundingClientRect().height)}
      }, '*');
    } catch { /* not inside the panel */ }
  }

  function startPolling() {
    clearTimeout(pollTimer);
    const tick = async () => {
      if (document.visibilityState === 'visible' && !busy && !activeJob) await loadStatus({quiet: true});
      // A hidden panel does not need polling; a running install job polls
      // through its own watcher, while other server jobs refresh a bit faster
      // so download progress stays current.
      const delay = document.visibilityState === 'visible'
        ? (serverBusy || cleanupJob ? 1500 : 5000)
        : 30000;
      pollTimer = setTimeout(tick, delay);
    };
    pollTimer = setTimeout(tick, 5000);
  }

  applyTheme();
  wire();
  resumeUpdate();
  loadStatus();
  startPolling();
  if ('ResizeObserver' in window) new ResizeObserver(tellSize).observe(document.documentElement);
  addEventListener('load', tellSize);
  setTimeout(tellSize, 0);
  setTimeout(tellSize, 300);
})();
