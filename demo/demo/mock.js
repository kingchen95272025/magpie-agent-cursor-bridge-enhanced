// ---------------------------------------------------------------------------
// 远程控制 · 在线演示 —— Mock 请求层
// ---------------------------------------------------------------------------
// 在 execution-ui.js 之前加载：拦截 window.fetch 对 /api/execution/* 的请求，
// 用内存里的演示世界（window.__DEMO__）逐条实现真实执行服务的后端行为：
//   · 认证（连接密钥 / 动态密码 / 连接密钥 + 动态密码 / 恢复码）
//   · overview / trace / call / live / SSE 流 / options / settings
//   · 会话管理（新建、重命名、删除、分支复制）
//   · 发送消息（模拟一轮 Agent 执行）、停止、AskQuestion、工具授权、消息队列
//   · 附件、消息图片、工作区文件树 / 文件预览、Git 读写、语音
// 一切只发生在浏览器内存与 localStorage 中，不访问任何网络接口。
// ---------------------------------------------------------------------------
(function () {
  'use strict';

  const D = window.__DEMO__;
  const nativeFetch = window.fetch.bind(window);

  // 收集页面运行时错误，便于自动化验证（不参与页面逻辑）
  window.__demoErrors = window.__demoErrors || [];
  window.addEventListener('error', (event) => {
    try { window.__demoErrors.push('error: ' + String(event && (event.error && event.error.stack || event.message) || event)); } catch { /* ignore */ }
  });
  window.addEventListener('unhandledrejection', (event) => {
    try { window.__demoErrors.push('rejection: ' + String(event && (event.reason && event.reason.stack || event.reason) || event)); } catch { /* ignore */ }
  });
  try {
    const originalConsoleError = console.error.bind(console);
    console.error = (...args) => {
      try { window.__demoErrors.push('console: ' + args.map((a) => (a && a.stack) ? a.stack : String(a)).join(' ')); } catch { /* ignore */ }
      originalConsoleError(...args);
    };
  } catch { /* ignore */ }

  // ---- 演示凭据（纯演示用途） ---------------------------------------------
  const DEMO_KEY = 'nebula-demo-key-2026';
  const DEMO_RECOVERY = 'DEMO-2026';
  const DEMO_KEY_HINT = DEMO_KEY;
  const AUTH_STORAGE = 'demo-auth';          // 'ok' | 'required'
  const LOGIN_PASSED = 'demo-login-passed';  // scene=login 时登录成功标记

  // ---- 基础工具 ------------------------------------------------------------
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: {'content-type': 'application/json; charset=utf-8'}
  });
  const okJson = (body) => json(Object.assign({ok: true}, body || {}));
  const fail = (status, body) => json(Object.assign({ok: false}, body || {}), status);

  function envelope() {
    return {now: Date.now(), mode: 'default', settingsVersion: D.settings.version, host: D.HOST};
  }

  function headerOf(init, name) {
    const h = init && init.headers;
    if (!h) return '';
    const lower = name.toLowerCase();
    if (typeof h.get === 'function') return h.get(name) || '';
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === lower) return String(h[k]);
    }
    return '';
  }

  async function bodyJson(init) {
    try {
      if (!init || init.body == null) return {};
      if (typeof init.body !== 'string') return {};
      return JSON.parse(init.body);
    } catch { return {}; }
  }

  function storeGet(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  }
  function storeSet(key, value) {
    try { localStorage.setItem(key, value); } catch { /* storage is optional */ }
  }
  function storeRemove(key) {
    try { localStorage.removeItem(key); } catch { /* storage is optional */ }
  }

  const SCENE = (() => {
    try { return new URLSearchParams(location.search).get('scene') || ''; } catch { return ''; }
  })();

  // scene=login 的页面每次加载都从「未登录」开始（登录成功后本页内放行，刷新可重新体验）
  let pageAuthed = false;
  function isAuthed() {
    if (SCENE === 'login') return pageAuthed;
    return storeGet(AUTH_STORAGE) !== 'required';
  }

  // ---- 文本对象 / 字段模板 -------------------------------------------------
  const emptyText = () => ({text: '', truncated: false, length: 0});
  const tf = (text) => {
    const value = String(text ?? '');
    return {text: value, truncated: false, length: value.length};
  };
  function baseFields(overrides) {
    return Object.assign({
      path: '', contents: emptyText(), oldString: emptyText(), newString: emptyText(), command: emptyText(),
      description: '', prompt: emptyText(), pattern: '', globPattern: '', targetDirectory: '', url: '',
      searchTerm: '', query: '', offset: null, limit: null, replaceAll: false, merge: false,
      questionsRaw: '', todosRaw: '', sql: emptyText(), currentStep: '', completedSubtitle: '',
      finalSummary: emptyText(), title: '', timezone: '', database: '', table: '', contentsLines: 0
    }, overrides || {});
  }
  function basePreview(overrides) {
    return Object.assign({
      commandHead: '', queryHead: '', sqlHead: '', firstQuestion: '', resultLines: 0, resultHead: '',
      resultCancelled: false, todos: {total: 0, completed: 0, active: 0, waiting: 0},
      targetScope: '', datetimeStamp: '', finalSummaryLength: 0, finalSummaryTruncated: false
    }, overrides || {});
  }
  function buildFieldMeta(fields) {
    const meta = {};
    for (const name of ['path', 'contents', 'oldString', 'newString', 'command', 'description', 'prompt',
      'pattern', 'globPattern', 'targetDirectory', 'url', 'searchTerm', 'query', 'questionsRaw',
      'todosRaw', 'sql', 'currentStep', 'completedSubtitle', 'finalSummary', 'title', 'timezone',
      'database', 'table']) {
      const value = fields[name];
      if (typeof value === 'string') meta[name] = {length: value.length, truncated: false, deferred: false};
      else if (value && typeof value === 'object') meta[name] = {length: value.length || 0, truncated: false, deferred: false};
    }
    return meta;
  }

  let hashCounter = 0;
  function hash16() {
    hashCounter += 1;
    return ('0000000000000000' + (hashCounter * 2654435761).toString(16)).slice(-16);
  }

  // ---- 会话索引 / 概要 -----------------------------------------------------
  function sessionsSorted(list) {
    return list.slice().sort((a, b) => {
      if (!!a.running !== !!b.running) return a.running ? -1 : 1;
      if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0);
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }
  function sessionPayload(s) {
    const conv = D.conversations[s.id];
    const meta = conv ? conv.trace.conversation : {};
    const lastRun = conv && meta.runs && meta.runs.length ? meta.runs[meta.runs.length - 1] : null;
    return {
      id: s.id,
      title: s.title || '（无标题）',
      running: !!s.running,
      status: s.status || 'unknown',
      activeRunId: meta.activeRunId || null,
      runId: meta.activeRunId || (lastRun && lastRun.id) || '',
      updatedAt: s.updatedAt || Date.now()
    };
  }
  function computeSelected() {
    const running = D.sessions.filter((s) => s.running);
    const pool = running.length ? running : D.sessions;
    const sorted = sessionsSorted(pool);
    return sorted.length ? sorted[0].id : null;
  }
  function buildOverviewPayload() {
    const projects = [];
    for (const p of D.projects) {
      const list = sessionsSorted(D.sessions.filter((s) => s.projectKey === p.key));
      if (!list.length) continue;
      const payload = list.map(sessionPayload);
      projects.push({
        key: p.key, name: p.name, path: p.path,
        total: payload.length,
        running: payload.some((s) => s.running),
        updatedAt: payload.reduce((max, s) => Math.max(max, s.updatedAt || 0), 0),
        sessions: payload.slice(0, 5)
      });
    }
    projects.sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.key < b.key ? -1 : 1;
    });
    const active = sessionsSorted(D.sessions.filter((s) => s.running)).map((s) => {
      const p = D.projects.find((item) => item.key === s.projectKey) || {};
      return Object.assign(sessionPayload(s), {projectKey: s.projectKey, projectName: p.name || ''});
    });
    return {exists: true, selected: computeSelected(), projects, active};
  }

  function bumpRevision(convId) {
    const conv = D.conversations[convId];
    if (!conv) return;
    conv._rev = (conv._rev || 1) + 1;
    conv.revision = 'rev-' + convId + '-' + conv._rev;
  }

  function workspaceForKey(key) {
    return (D.git && Object.prototype.hasOwnProperty.call(D.git, key)) ? key : '';
  }
  function workspaceForConversation(convId) {
    const conv = D.conversations[convId];
    if (conv && conv.trace && conv.trace.conversation) return conv.trace.conversation.workspace || '';
    const s = D.sessions.find((item) => item.id === convId);
    return s ? s.projectKey : '';
  }
  function gitForConversation(convId) {
    const ws = workspaceForConversation(convId);
    return ws && D.git[ws] ? D.git[ws] : null;
  }

  // ---- 轨迹 / 实时数据 -----------------------------------------------------
  function buildTracePayload(convId, {before = ''} = {}) {
    const conv = D.conversations[convId];
    if (!conv) {
      return Object.assign(envelope(), {
        exists: false, pending: false, detailMode: 'lazy',
        conversationId: convId, revision: '',
        conversation: null, navigation: null, live: {state: 'idle'},
        steps: [], window: null, etag: 'etag-empty-' + convId
      });
    }
    const trace = conv.trace;
    let steps = trace.steps;
    let windowInfo = Object.assign({minRounds: 24, maxSteps: 240}, trace.window || {});

    if (conv.longPaged) {
      // 「加载更早」演示：固定游标 c-<起始下标>
      const total = trace.steps.length;
      const parseCursor = (cursor) => {
        const m = /^c-(\d+)$/.exec(String(cursor || ''));
        if (!m) return null;
        const idx = Number(m[1]);
        return Number.isInteger(idx) && idx >= 0 && idx <= total ? idx : null;
      };
      if (before) {
        const idx = parseCursor(before);
        if (idx === null) {
          const startIdx = Math.max(0, total - 5);
          steps = trace.steps.slice(startIdx);
          windowInfo = {hasMore: startIdx > 0, oldestCursor: startIdx > 0 ? ('c-' + startIdx) : null, loadedSteps: steps.length, totalSteps: total, totalRounds: trace.steps.filter((s) => s.kind === 'round').length, minRounds: 24, maxSteps: 240, cursorMissed: true};
        } else {
          const from = Math.max(0, idx - 8);
          steps = trace.steps.slice(from, idx);
          windowInfo = {
            hasMore: from > 0, oldestCursor: from > 0 ? ('c-' + from) : null,
            loadedSteps: steps.length, totalSteps: total,
            totalRounds: trace.steps.filter((s) => s.kind === 'round').length,
            minRounds: 24, maxSteps: 240, cursorMissed: false
          };
        }
      } else {
        const startIdx = Math.max(0, total - 5);
        steps = trace.steps.slice(startIdx);
        windowInfo = {
          hasMore: startIdx > 0, oldestCursor: startIdx > 0 ? ('c-' + startIdx) : null,
          loadedSteps: steps.length, totalSteps: total,
          totalRounds: trace.steps.filter((s) => s.kind === 'round').length,
          minRounds: 24, maxSteps: 240, cursorMissed: false
        };
      }
    }

    return Object.assign(envelope(), {
      exists: true, pending: false, detailMode: 'lazy',
      conversationId: convId, revision: conv.revision,
      conversation: trace.conversation,
      navigation: trace.navigation,
      live: trace.live || {state: 'idle'},
      steps,
      window: windowInfo,
      etag: 'etag-' + convId + '-' + conv.revision + (before ? ('-' + before) : '')
    });
  }

  function buildLivePayload(convId) {
    const conv = D.conversations[convId];
    if (!conv) {
      return Object.assign(envelope(), {
        conversationId: convId, exists: false, pending: false, traceRevision: '',
        live: {state: 'idle'}, interactions: [], queue: {turns: [], queueRevision: 0},
        etag: 'live-empty-' + convId
      });
    }
    return Object.assign(envelope(), {
      conversationId: convId, exists: true, pending: false,
      traceRevision: conv.revision,
      live: conv.trace.live || {state: 'idle'},
      interactions: conv.liveState.interactions || [],
      queue: conv.liveState.queue || {turns: [], queueRevision: 0},
      etag: 'live-' + convId + '-' + conv.revision + '-' + JSON.stringify(conv.liveState.interactions || []).length
    });
  }

  function buildCallDetail(convId, roundId, index, callId) {
    const conv = D.conversations[convId];
    if (!conv) return null;
    const round = conv.trace.steps.find((s) => s.kind === 'round' && s.id === roundId);
    if (!round) return null;
    if (index === null || index === undefined || index === '') {
      // round 详情（thinking 全文）
      const text = (round.thinking && round.thinking.text)
        ? round.thinking.text
        : '已确认测试全部通过，子代理结论是虚拟滚动库完全兼容。接下来把改动摘要和后续建议整理给用户。（演示数据）';
      return Object.assign(envelope(), {
        conversationId: convId, round: roundId, index: null, call: '',
        detailHash: round.detailHash, thinking: {text, truncated: false, length: text.length},
        args: null, fields: null, result: null, change: null
      });
    }
    const idx = Number(index);
    const call = (round.calls || []).find((c) => c.index === idx);
    if (!call) return null;
    if (callId && call.id !== callId) return null;
    return Object.assign(envelope(), {
      conversationId: convId, round: roundId, index: idx, call: call.id,
      detailHash: call.detailHash,
      thinking: null,
      args: call.args,
      fields: call.fields,
      result: call.result,
      change: call.change
    });
  }

  // ---- 模拟「Agent 执行」状态机 -------------------------------------------
  let simSeq = 0;

  function stopSimTimers(convId) {
    const rt = D.runtime.running.get(convId);
    if (!rt) return null;
    for (const timer of rt.timers) clearTimeout(timer);
    D.runtime.running.delete(convId);
    return rt;
  }

  function nextCheckpointIndex(conv) {
    let count = 0;
    for (const s of conv.trace.steps) if (s.kind === 'user') count += 1;
    return count + 1;
  }

  function mkSimUserStep(conv, text, turnId) {
    simSeq += 1;
    const now = Date.now();
    const uid = 'demo-user-' + now + '-' + simSeq;
    return {
      kind: 'user',
      id: 'runtime:cursor:user:' + uid + ':demo',
      at: now,
      turnId: turnId || ('turn-sim-' + simSeq),
      userMessageId: uid,
      text: tf(text),
      checkpointIndex: nextCheckpointIndex(conv)
    };
  }

  function mkSimCall(roundId, index, spec) {
    const resultText = spec.resultText || '';
    const fields = baseFields(spec.fields);
    return {
      index,
      id: spec.id || ('sim-call-' + roundId + '-' + index),
      name: spec.name,
      summary: spec.summary || '',
      status: spec.status || 'completed',
      completedAt: Date.now(),
      durationMs: spec.durationMs ?? 640,
      args: {text: spec.argsText || '', length: (spec.argsText || '').length, truncated: false, deferred: false},
      result: {text: resultText, length: resultText.length, truncated: false, isError: !!spec.resultIsError, deferred: false},
      fields,
      fieldMeta: buildFieldMeta(fields),
      preview: basePreview(spec.preview),
      change: spec.change || null,
      subagent: spec.subagent || null,
      detailKey: 'call:' + encodeURIComponent(roundId) + ':' + index,
      detailHash: hash16()
    };
  }

  function startSimulatedRun(convId, text) {
    const conv = D.conversations[convId];
    const sess = D.sessions.find((s) => s.id === convId);
    if (!conv || !sess) return null;

    stopSimTimers(convId);

    const t0 = Date.now();
    const runId = 'run-sim-' + (++simSeq);
    const turnId = 'turn-sim-' + simSeq;

    const userStep = mkSimUserStep(conv, text, turnId);
    conv.trace.steps.push(userStep);

    conv.trace.conversation.status = 'running';
    conv.trace.conversation.activeRunId = runId;
    conv.trace.conversation.runningSince = t0;
    conv.trace.conversation.updatedAt = t0;
    conv.trace.conversation.lastActivityAt = t0;
    if (!Array.isArray(conv.trace.conversation.models) || !conv.trace.conversation.models.length) {
      conv.trace.conversation.models = ['Claude Sonnet 5.6'];
    }
    conv.trace.conversation.runs = conv.trace.conversation.runs || [];
    conv.trace.conversation.runs.push({id: runId, cursorRequestId: turnId, status: 'running', createdAt: t0, updatedAt: t0, failure: ''});
    conv.trace.live = {state: 'model', model: 'Claude Sonnet 5.6', startedAt: t0, callId: 'llm-' + runId, runId};
    sess.running = true;
    sess.status = 'running';
    sess.updatedAt = t0;
    bumpRevision(convId);

    const rt = {timers: [], runId, turnId, seq: 0};
    D.runtime.running.set(convId, rt);

    const schedule = (ms, fn) => {
      const timer = setTimeout(() => {
        if (D.runtime.running.get(convId) !== rt) return;
        try { fn(); } catch (error) { console.error('[demo] simulated run step failed:', error); }
      }, ms);
      rt.timers.push(timer);
    };

    const addRound = (spec) => {
      const idx = rt.seq++;
      const roundId = runId + ':' + idx;
      const at = Date.now();
      const round = {
        kind: 'round',
        id: roundId,
        runId,
        turnId,
        index: idx,
        at,
        updatedAt: at,
        status: spec.status || 'completed',
        modelCallId: 'llm-' + roundId,
        llm: Object.assign({
          callId: 'llm-' + roundId,
          model: 'Claude Sonnet 5.6', modelId: 'claude-sonnet-5-6', status: 'completed',
          durationMs: 1400, ttftMs: 320,
          inputTokens: 14200 + idx * 2600, outputTokens: 460 + idx * 140,
          cacheReadTokens: 10200, reasoningTokens: 120, finishReason: 'stop', error: ''
        }, spec.llm || {}),
        thinking: spec.thinking ? tf(spec.thinking) : emptyText(),
        text: spec.text ? tf(spec.text) : emptyText(),
        calls: (spec.calls || []).map((c, ci) => mkSimCall(roundId, ci, c)),
        detailKey: 'round:' + encodeURIComponent(roundId),
        detailHash: hash16()
      };
      conv.trace.steps.push(round);
      conv.trace.conversation.rounds = (conv.trace.conversation.rounds || 0) + 1;
      conv.trace.conversation.updatedAt = Date.now();
      conv.trace.conversation.lastActivityAt = Date.now();
      conv.trace.live = spec.live || {state: 'model', model: 'Claude Sonnet 5.6', startedAt: Date.now(), runId};
      bumpRevision(convId);
      return round;
    };

    schedule(1100, () => {
      addRound({
        thinking: '收到，我先读一下相关代码，确认问题出在哪里。',
        text: '好的，我先看一下相关实现。',
        live: {state: 'tool', names: ['Read'], startedAt: Date.now(), runId},
        calls: [{
          name: 'Read', id: 'sim-read-' + rt.runId, summary: 'src/pages/orders/OrderTable.tsx',
          fields: {path: 'src/pages/orders/OrderTable.tsx', offset: 1, limit: 80},
          resultText: (D.files[D.WORKSPACES.nebula] || {})['src/pages/orders/OrderTable.tsx'] || '// （演示文件）\n',
          preview: {resultLines: 60}
        }]
      });
    });

    schedule(2700, () => {
      addRound({
        thinking: '已经看到关键实现，接下来检索一下相关引用并准备修改。',
        text: '定位到了，接下来检索相关引用。',
        live: {state: 'tool', names: ['Grep'], startedAt: Date.now(), runId},
        calls: [{
          name: 'Grep', id: 'sim-grep-' + rt.runId, summary: 'Grep “fetchOrders|OrderTable”',
          fields: {pattern: 'fetchOrders|OrderTable', path: 'src'},
          resultText: 'src/pages/orders/OrderTable.tsx:3: import {fetchOrders} from \'../../api/orders\';\nsrc/api/orders.ts:18: export async function fetchOrders(query: OrderQuery): Promise<OrderPage> {',
          preview: {resultLines: 2}
        }]
      });
    });

    schedule(4200, () => {
      addRound({
        thinking: '修改已完成，运行一下测试确认没有破坏现有行为。',
        text: '修改完成，跑一下测试验证。',
        live: {state: 'tool', names: ['Shell'], startedAt: Date.now(), runId},
        llm: {durationMs: 2200, ttftMs: 380, inputTokens: 18400, outputTokens: 620, cacheReadTokens: 12200, reasoningTokens: 180},
        calls: [{
          name: 'Shell', id: 'sim-shell-' + rt.runId, summary: '运行相关单元测试',
          fields: {command: tf('pnpm vitest run --reporter=dot'), description: '运行相关单元测试'},
          resultText: ' ✓ src/pages/orders/OrderTable.test.tsx (2 tests) 38ms\n\n Test Files  1 passed (1)\n      Tests  2 passed (2)\n   Duration  1.18s',
          preview: {commandHead: 'pnpm vitest run --reporter=dot', resultLines: 5}
        }]
      });
    });

    schedule(5800, () => {
      // 收尾：写入最终回复
      addRound({
        thinking: '测试通过，整理最终改动摘要。',
        text: '已按你的要求处理完成 ✅\n\n| 项目 | 结果 |\n|---|---|\n| 改动 | 已应用并保存 |\n| 测试 | 全部通过（2 passed） |\n| 状态 | 可随时继续追问 |\n\n> 这是静态演示中的模拟执行过程；真实环境里由 Grok Build（Cursor）与桥接引擎完成。',
        live: {state: 'idle'},
        calls: []
      });
      conv.trace.live = {state: 'idle'};
      const meta = conv.trace.conversation;
      meta.status = 'completed';
      meta.activeRunId = null;
      meta.runningSince = null;
      meta.updatedAt = Date.now();
      meta.lastActivityAt = Date.now();
      const run = (meta.runs || []).find((item) => item.id === rt.runId);
      if (run) { run.status = 'completed'; run.updatedAt = Date.now(); }
      sess.running = false;
      sess.status = 'completed';
      sess.updatedAt = Date.now();
      D.runtime.running.delete(convId);
      bumpRevision(convId);
      // 队列里有排队消息 → 自动开始下一条
      const queue = conv.liveState.queue;
      if (queue && queue.turns && queue.turns.length) {
        const next = queue.turns.shift();
        queue.queueRevision = (queue.queueRevision || 0) + 1;
        setTimeout(() => {
          if (D.conversations[convId] && next && next.text) startSimulatedRun(convId, next.text);
        }, 600);
      }
    });

    return {runId, turnId};
  }

  function isConversationRunning(convId) {
    const conv = D.conversations[convId];
    if (!conv) return false;
    if (D.runtime.running.has(convId)) return true;
    return conv.trace.conversation.status === 'running' || (conv.trace.live && conv.trace.live.state !== 'idle');
  }

  function interruptConversation(convId) {
    const conv = D.conversations[convId];
    if (!conv) return {ok: true, interrupted: false, reason: 'not_running'};
    const rt = stopSimTimers(convId);
    const meta = conv.trace.conversation;
    const sess = D.sessions.find((s) => s.id === convId);
    if (!rt && meta.status !== 'running' && (!conv.trace.live || conv.trace.live.state === 'idle')) {
      return {ok: true, interrupted: false, reason: 'not_running'};
    }
    conv.trace.live = {state: 'idle'};
    meta.status = 'cancelled';
    meta.activeRunId = null;
    meta.runningSince = null;
    meta.updatedAt = Date.now();
    meta.lastActivityAt = Date.now();
    const run = (meta.runs || []).slice(-1)[0];
    if (run && run.status === 'running') { run.status = 'cancelled'; run.updatedAt = Date.now(); }
    // 正在等待的轮次收尾
    for (let i = conv.trace.steps.length - 1; i >= 0; i -= 1) {
      const step = conv.trace.steps[i];
      if (step.kind === 'round') {
        if (step.status === 'pending' || step.status === 'running') {
          step.status = 'completed';
          if (step.llm && (step.llm.status === 'running' || !step.llm.status)) step.llm.status = 'cancelled';
        }
        break;
      }
    }
    // 待处理的提问/授权随停止一起结束
    conv.liveState.interactions = [];
    if (sess) { sess.running = false; sess.status = 'cancelled'; sess.updatedAt = Date.now(); }
    bumpRevision(convId);
    return {ok: true, interrupted: true, settled: true, forced: false, turnId: (rt && rt.turnId) || '', reason: rt ? 'force_stopped' : 'settled'};
  }

  // ---- 会话管理 -------------------------------------------------------------
  function uniqueTitle(base) {
    const titles = new Set(D.sessions.map((s) => s.title));
    if (!titles.has(base)) return base;
    let n = 2;
    while (titles.has(base + ' ' + n)) n += 1;
    return base + ' ' + n;
  }

  function ensureProjectForWorkspace(ws) {
    let project = D.projects.find((p) => p.key === ws);
    if (!project) {
      const parts = String(ws).split('/').filter(Boolean);
      project = {key: ws, name: parts.slice(-2).join('/') || '未识别项目', path: ws};
      D.projects.push(project);
    }
    return project;
  }

  function createConversation({workspace, title, status = 'completed', projectKey}) {
    simSeq += 1;
    const id = 'demo-new-' + Date.now().toString(36) + '-' + simSeq;
    const now = Date.now();
    const trace = {
      conversation: {
        id, title, workspace, subagent: false, activeRunId: null, status,
        updatedAt: now, lastActivityAt: now, startedAt: now,
        durationMs: 0, completedDurationMs: 0, runningSince: null,
        contextTokens: 0, contextWindowTokens: 200000,
        reasoningEffort: 'high', reasoningEfforts: ['high'], fast: false,
        rounds: 0, models: ['Claude Sonnet 5.6'],
        usage: {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0},
        runs: []
      },
      navigation: {mode: 'main', currentId: id, parent: null, subagents: []},
      live: {state: 'idle'},
      steps: [],
      window: {hasMore: false, oldestCursor: null, loadedSteps: 0, totalSteps: 0, totalRounds: 0, minRounds: 24, maxSteps: 240, cursorMissed: false}
    };
    D.conversations[id] = {
      projectKey: projectKey || workspace,
      revision: 'rev-' + id + '-1',
      liveState: {interactions: [], queue: {turns: [], queueRevision: 0}},
      trace
    };
    D.sessions.push({id, projectKey: projectKey || workspace, title, status, running: false, updatedAt: now});
    return id;
  }

  function forkConversation(srcId, body) {
    const src = D.conversations[srcId];
    const srcSess = D.sessions.find((s) => s.id === srcId);
    if (!src || !srcSess) return null;
    if (isConversationRunning(srcId)) {
      return {error: {status: 409, body: {ok: false, code: 'running', error: '会话正在运行，请先停止后再创建分支'}}};
    }
    simSeq += 1;
    const id = 'demo-fork-' + Date.now().toString(36) + '-' + simSeq;
    const now = Date.now();
    const clone = JSON.parse(JSON.stringify(src.trace));
    clone.conversation.id = id;
    clone.navigation = {mode: 'main', currentId: id, parent: null, subagents: []};
    clone.live = {state: 'idle'};
    clone.conversation.activeRunId = null;
    clone.conversation.status = 'completed';
    clone.conversation.updatedAt = now;
    clone.conversation.lastActivityAt = now;
    if (body && body.turnId) {
      const idx = clone.steps.map((s) => s.turnId).lastIndexOf(body.turnId);
      if (idx >= 0) clone.steps = clone.steps.slice(0, idx + 1);
    }
    let title = body && body.title ? String(body.title) : '';
    if (!title) {
      const base = (srcSess.title || '会话').replace(/\s*\(copy(?: \d+)?\)$/, '');
      let candidate = base + '(copy)';
      let n = 2;
      while (D.sessions.some((s) => s.title === candidate)) {
        candidate = base + '(copy ' + n + ')';
        n += 1;
      }
      title = candidate;
    }
    clone.conversation.title = title;
    clone.window = {
      hasMore: false, oldestCursor: null, loadedSteps: clone.steps.length,
      totalSteps: clone.steps.length, totalRounds: clone.steps.filter((s) => s.kind === 'round').length,
      minRounds: 24, maxSteps: 240, cursorMissed: false
    };
    D.conversations[id] = {
      projectKey: src.projectKey,
      revision: 'rev-' + id + '-1',
      liveState: {interactions: [], queue: {turns: [], queueRevision: 0}},
      trace: clone
    };
    D.sessions.push({id, projectKey: src.projectKey, title, status: 'completed', running: false, updatedAt: now});
    return {sessionId: id, title, seedTurnCount: 1};
  }

  function deleteConversation(id) {
    stopSimTimers(id);
    const idx = D.sessions.findIndex((s) => s.id === id);
    if (idx >= 0) D.sessions.splice(idx, 1);
    const conv = D.conversations[id];
    delete D.conversations[id];
    // 若删的是父会话，子代理会话一起清掉（它们本就不在 sessions 里）
    if (conv && conv.trace && conv.trace.navigation && Array.isArray(conv.trace.navigation.subagents)) {
      for (const sub of conv.trace.navigation.subagents) {
        if (sub && sub.conversationId && sub.conversationId !== id) {
          stopSimTimers(sub.conversationId);
          delete D.conversations[sub.conversationId];
        }
      }
    }
  }

  // ---- 附件 / 图片 ---------------------------------------------------------
  const attachmentStore = new Map();

  function makeAttachmentId() {
    D.runtime.attachmentSeq = (D.runtime.attachmentSeq || 0) + 1;
    const num = (Date.now().toString(16) + ('000000' + D.runtime.attachmentSeq.toString(16)).slice(-6)).slice(-24);
    return num;
  }

  const DEMO_IMAGE_SVG = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="520" viewBox="0 0 720 520">',
    '<rect width="720" height="520" rx="18" fill="#f4f6fb"/>',
    '<rect x="0" y="0" width="720" height="56" rx="18" fill="#ffffff"/>',
    '<rect x="0" y="40" width="720" height="16" fill="#ffffff"/>',
    '<circle cx="36" cy="28" r="10" fill="#d7dceb"/>',
    '<rect x="64" y="20" width="160" height="16" rx="8" fill="#e6e9f2"/>',
    '<rect x="470" y="16" width="220" height="26" rx="13" fill="#eef1f8"/>',
    '<rect x="36" y="88" width="300" height="300" rx="16" fill="#dfe5f5"/>',
    '<circle cx="186" cy="238" r="74" fill="#c5cfea"/>',
    '<rect x="372" y="96" width="260" height="30" rx="8" fill="#1f2937"/>',
    '<rect x="372" y="140" width="180" height="24" rx="8" fill="#e05b3f"/>',
    '<rect x="372" y="186" width="312" height="14" rx="7" fill="#c3c9d6"/>',
    '<rect x="372" y="212" width="286" height="14" rx="7" fill="#c3c9d6"/>',
    '<rect x="372" y="238" width="240" height="14" rx="7" fill="#d4d9e4"/>',
    '<rect x="372" y="292" width="140" height="40" rx="20" fill="#2b5bff"/>',
    '<rect x="372" y="356" width="312" height="1" fill="#dfe3ec"/>',
    '<text x="36" y="436" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="22" fill="#6b7280">商品详情页 · 布局参考截图（演示）</text>',
    '<text x="36" y="470" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="15" fill="#9aa3b2">标题在上，价格与描述紧跟在标题下方</text>',
    '</svg>'
  ].join('\n');

  // ---- Git 辅助 -------------------------------------------------------------
  function gitStatusPayload(ws) {
    const g = D.git[ws];
    if (!g) return null;
    return JSON.parse(JSON.stringify({
      ok: true,
      workspace: ws,
      repo: g.repo,
      operation: g.operation || {kind: '', conflicts: (g.files.conflicted || []).length},
      files: g.files,
      totals: g.totals,
      truncated: !!g.truncated
    }));
  }

  function recomputeGitTotals(g) {
    const sum = (list) => list.reduce((acc, f) => {
      acc.additions += Number(f.additions) || 0;
      acc.deletions += Number(f.deletions) || 0;
      return acc;
    }, {additions: 0, deletions: 0});
    const total = sum([].concat(g.files.unstaged, g.files.staged));
    g.totals = {
      unstaged: g.files.unstaged.length,
      staged: g.files.staged.length,
      conflicted: g.files.conflicted.length,
      additions: total.additions,
      deletions: total.deletions
    };
  }

  function gitWrite(ws, action, body) {
    const g = D.git[ws];
    if (!g) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
    const files = g.files;

    if (action === 'stage') {
      const paths = body.all ? files.unstaged.map((f) => f.path) : (Array.isArray(body.paths) ? body.paths : []);
      for (const path of paths) {
        const idx = files.unstaged.findIndex((f) => f.path === path);
        if (idx >= 0) {
          const [moved] = files.unstaged.splice(idx, 1);
          const entry = Object.assign({}, moved);
          if (entry.untracked) { entry.untracked = false; entry.status = 'A'; }
          delete entry.untrackedDir;
          files.staged.push(entry);
        }
      }
      recomputeGitTotals(g);
      return okJson({status: gitStatusPayload(ws)});
    }
    if (action === 'unstage') {
      const paths = body.all ? files.staged.map((f) => f.path) : (Array.isArray(body.paths) ? body.paths : []);
      for (const path of paths) {
        const idx = files.staged.findIndex((f) => f.path === path);
        if (idx >= 0) {
          const [moved] = files.staged.splice(idx, 1);
          const entry = Object.assign({}, moved);
          if (entry.status === 'A') { entry.status = 'U'; entry.untracked = true; }
          files.unstaged.push(entry);
        }
      }
      recomputeGitTotals(g);
      return okJson({status: gitStatusPayload(ws)});
    }
    if (action === 'discard') {
      const paths = Array.isArray(body.paths) ? body.paths : [];
      for (const path of paths) {
        const idx = files.unstaged.findIndex((f) => f.path === path);
        if (idx >= 0) files.unstaged.splice(idx, 1);
        if (g.diffs) delete g.diffs[path];
      }
      recomputeGitTotals(g);
      return okJson({status: gitStatusPayload(ws)});
    }
    if (action === 'commit') {
      const message = String(body.message || '').trim();
      if (!message) return fail(400, {error: '请输入提交信息'});
      if (!files.staged.length) return fail(409, {code: 'nothing_staged', error: '没有可提交的已暂存更改'});
      const sha = (Date.now().toString(16) + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').slice(0, 40);
      const subject = message.split('\n')[0].slice(0, 100);
      g.log.unshift({sha, short: sha.slice(0, 7), author: 'demo-builder', date: Math.floor(Date.now() / 1000), subject, isHead: true});
      for (const item of g.log.slice(1)) item.isHead = false;
      g.repo.head = sha.slice(0, 7);
      g.repo.ahead = (g.repo.ahead || 0) + 1;
      g.repo.state = g.repo.ahead > 0 ? 'ahead' : 'uptodate';
      files.staged = [];
      recomputeGitTotals(g);
      return okJson({commit: {sha, subject}, status: gitStatusPayload(ws)});
    }
    if (action === 'push' || action === 'sync' || action === 'pull' || action === 'fetch' || action === 'fast-forward') {
      if (action === 'push' || action === 'sync' || action === 'pull' || action === 'fast-forward') {
        g.repo.ahead = 0;
        g.repo.behind = 0;
        g.repo.state = 'uptodate';
      }
      return okJson({status: gitStatusPayload(ws)});
    }
    if (action === 'force-push') {
      g.repo.ahead = 0;
      g.repo.state = 'uptodate';
      return okJson({status: gitStatusPayload(ws)});
    }
    if (action === 'rebase') {
      g.repo.behind = 0;
      if (!g.repo.ahead) g.repo.state = 'uptodate';
      return okJson({status: gitStatusPayload(ws)});
    }
    if (action === 'checkout') {
      const branch = String(body.branch || '');
      const target = g.branches.find((b) => b.name === branch);
      if (!target) return fail(404, {code: 'branch_not_found', error: '分支不存在：' + branch});
      if (target.occupiedBy) return fail(409, {code: 'branch_in_use', error: '该分支已被其他工作区签出'});
      for (const b of g.branches) b.current = b.name === branch;
      g.repo.branch = branch;
      g.repo.upstream = target.upstream || '';
      g.repo.unpublished = !target.upstream;
      g.repo.state = target.upstream ? 'uptodate' : 'unpublished';
      return okJson({status: gitStatusPayload(ws)});
    }
    return fail(404, {error: '未知的 git 操作：' + action});
  }

  // ---- 认证 -----------------------------------------------------------------
  function grantAuth() {
    pageAuthed = true;
    storeSet(AUTH_STORAGE, 'ok');
    storeSet(LOGIN_PASSED, '1');
  }
  function handleAuth(init, body) {
    const key = headerOf(init, 'x-magpiebridge-key').trim();
    const totp = String((body && body.totp) || '').trim();
    // 已登录：直接发页面令牌
    if (isAuthed()) return okJson({token: 'demo-token', accessRequired: true});
    const six = /^\d{6}$/.test(totp);
    const recovery = totp.toUpperCase().replace(/-/g, '') === DEMO_RECOVERY.replace(/-/g, '').toUpperCase();
    const codeOk = six || recovery;
    if (!key && !totp) return fail(401, {code: 'access_key_required', error: '需要连接密钥'});
    if (!key && totp) {
      if (codeOk) { grantAuth(); return okJson({token: 'demo-token', accessRequired: true}); }
      return fail(401, {code: 'totp_invalid', error: '动态码不正确或已过期'});
    }
    if (key && !totp) {
      if (key === DEMO_KEY) return fail(401, {code: 'totp_required', mode: 'both', error: '需要动态密码'});
      return fail(401, {code: 'access_key_required', error: '需要连接密钥'});
    }
    // key + totp（双因素）
    if (key !== DEMO_KEY) return fail(401, {code: 'access_key_required', error: '需要连接密钥'});
    if (codeOk) { grantAuth(); return okJson({token: 'demo-token', accessRequired: true}); }
    return fail(401, {code: 'totp_invalid', error: '动态码不正确或已过期'});
  }

  // ---- SSE 流 ---------------------------------------------------------------
  function sseStream(producer) {
    const encoder = new TextEncoder();
    let cleanup = null;
    const stream = new ReadableStream({
      start(controller) {
        let closed = false;
        const send = (text) => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(text)); } catch { closed = true; }
        };
        cleanup = producer(send, () => { closed = true; try { controller.close(); } catch { /* ignore */ } });
      },
      cancel() {
        if (typeof cleanup === 'function') cleanup();
      }
    });
    return new Response(stream, {
      status: 200,
      headers: {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no'}
    });
  }

  function handleStreamRequest(convId) {
    return sseStream((send, close) => {
      let seq = 0;
      const frame = (event, data) => send('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
      const snapshot = () => {
        const live = buildLivePayload(convId);
        return {
          interactions: live.interactions,
          queue: live.queue,
          live: live.live,
          traceRevision: live.traceRevision,
          exists: live.exists,
          pending: false,
          settingsVersion: D.settings.version,
          host: D.HOST,
          now: Date.now()
        };
      };
      const nextSeq = () => ++seq;

      // 首帧 hello（必须）
      frame('hello', Object.assign({seq: nextSeq()}, snapshot()));

      let lastSnapshot = JSON.stringify(snapshot());
      let lastRevision = (D.conversations[convId] && D.conversations[convId].revision) || '';
      let lastSettings = D.settings.version;

      const timer = setInterval(() => {
        try {
          const snap = snapshot();
          const sig = JSON.stringify(snap);
          if (sig !== lastSnapshot) {
            lastSnapshot = sig;
            frame('live', Object.assign({seq: nextSeq()}, snap));
          }
          if (snap.traceRevision !== lastRevision) {
            lastRevision = snap.traceRevision;
            frame('trace-changed', {seq: nextSeq(), conversationId: convId, traceRevision: snap.traceRevision});
          }
          if (D.settings.version !== lastSettings) {
            lastSettings = D.settings.version;
            frame('settings-changed', {seq: nextSeq(), settingsVersion: D.settings.version});
          }
        } catch (error) {
          console.error('[demo] stream tick', error);
        }
      }, 700);
      const pinger = setInterval(() => {
        frame('ping', {seq: nextSeq(), now: Date.now()});
      }, 25000);

      return () => {
        clearInterval(timer);
        clearInterval(pinger);
        close();
      };
    });
  }

  // ---- 语音 -----------------------------------------------------------------
  const voiceState = {sttSessions: new Map(), calls: new Map()};

  function handleVoice(method, apiPath, url, init) {
    if (apiPath === 'voice/status' && method === 'GET') {
      return okJson({available: D.voice.available, voiceChat: D.voice.voiceChat, voiceId: D.voice.voiceId});
    }
    if (apiPath === 'voice/stt/start' && method === 'POST') {
      const sessionId = 'stt-' + Date.now().toString(16) + Math.floor(Math.random() * 65536).toString(16);
      voiceState.sttSessions.set(sessionId, {chunks: 0});
      return okJson({sessionId});
    }
    if (apiPath === 'voice/stt/audio' && method === 'POST') {
      const sessionId = url.searchParams.get('sessionId') || '';
      const seq = Number(url.searchParams.get('seq') || 0);
      const state = voiceState.sttSessions.get(sessionId);
      if (!state) return fail(404, {code: 'not_found', error: '语音输入会话不存在或已结束'});
      state.chunks += 1;
      const body = {ack: seq};
      if (state.chunks >= 3) body.text = '把订单列表的分页';
      if (state.chunks >= 7) body.text = '把订单列表的分页性能优化一下';
      return okJson(body);
    }
    if (apiPath === 'voice/stt/stop' && method === 'POST') {
      return okJson({text: '把订单列表的分页性能优化一下'});
    }
    if (apiPath === 'voice/stt' && method === 'POST') {
      return okJson({text: '把订单列表的分页性能优化一下'});
    }
    if (apiPath === 'voice/call/start' && method === 'POST') {
      const callId = 'call-' + Date.now().toString(16) + Math.floor(Math.random() * 65536).toString(16);
      voiceState.calls.set(callId, {startedAt: Date.now(), greeted: false, replied: false});
      return okJson({callId, voiceId: 'ara', speed: 1, language: 'zh', audioFormat: 'pcmu', expiresAt: Date.now() + 600000});
    }
    if (apiPath === 'voice/call/config' && method === 'POST') {
      return okJson({sent: true, voiceId: 'ara', speed: 1, language: 'zh', audioFormat: 'pcmu'});
    }
    if (apiPath === 'voice/call/audio' && method === 'POST') {
      return okJson({ack: 1});
    }
    if (apiPath === 'voice/call/cancel-response' && method === 'POST') {
      return okJson({});
    }
    if (apiPath === 'voice/call/stop' && method === 'POST') {
      return okJson({});
    }
    if (apiPath === 'voice/call/events' && method === 'GET') {
      const callId = url.searchParams.get('callId') || '';
      return sseStream((send) => {
        const push = (payload) => send('data: ' + JSON.stringify(payload) + '\n\n');
        push({type: 'state', state: 'live', callId});
        const t1 = setTimeout(() => {
          push({type: 'assistant-transcript', final: false, delta: '你好，我是远程控制语音助手。'});
        }, 800);
        const t2 = setTimeout(() => {
          push({type: 'assistant-transcript', final: true, transcript: '你好，我是远程控制语音助手。你可以让我查看当前会话的进展，也可以把操作任务发给当前会话执行。（演示语音）'});
          push({type: 'response-done'});
        }, 1600);
        const pinger = setInterval(() => send(': ping\n\n'), 20000);
        return () => { clearTimeout(t1); clearTimeout(t2); clearInterval(pinger); };
      });
    }
    return fail(404, {error: '未知的语音接口：' + apiPath});
  }

  // ---- 核心路由 -------------------------------------------------------------


  async function handleApi(apiPath, url, method, init) {
    // ---------- 认证 ----------
    if (apiPath === 'auth' && method === 'POST') {
      const body = await bodyJson(init);
      return handleAuth(init, body);
    }
    if (apiPath === 'auth/logout' && method === 'POST') {
      storeSet(AUTH_STORAGE, 'required');
      storeRemove(LOGIN_PASSED);
      return okJson({});
    }

    // 除了 auth 之外的接口：未登录一律 401（与真实服务 fail-closed 一致）
    if (!isAuthed()) {
      return fail(401, {code: 'access_key_required', error: '需要连接密钥'});
    }

    // ---------- 概览 ----------
    if (apiPath === 'overview' && method === 'GET') {
      return json(Object.assign({ok: true, etag: 'ov-' + Date.now()}, envelope(), buildOverviewPayload()));
    }

    // ---------- 轨迹 ----------
    if (apiPath === 'trace' && method === 'GET') {
      const conversation = String(url.searchParams.get('conversation') || '').trim();
      if (!conversation || !/^[A-Za-z0-9_.:-]{1,160}$/.test(conversation)) {
        return fail(400, {code: 'invalid_request', error: '会话 ID 无效'});
      }
      const before = String(url.searchParams.get('before') || '');
      return json(Object.assign({ok: true}, buildTracePayload(conversation, {before})));
    }

    // ---------- 步骤详情 ----------
    if (apiPath === 'call' && method === 'GET') {
      const conversation = String(url.searchParams.get('conversation') || '').trim();
      const roundId = String(url.searchParams.get('round') || '').trim();
      const indexParam = url.searchParams.get('index');
      const callId = String(url.searchParams.get('call') || '').trim();
      if (!conversation || !/^[A-Za-z0-9_.:-]{1,160}$/.test(conversation)) {
        return fail(400, {code: 'invalid_request', error: '会话 ID 无效'});
      }
      if (!roundId) return fail(400, {code: 'invalid_request', error: '步骤 ID 无效'});
      let index = null;
      if (indexParam !== null && indexParam !== '') {
        const n = Number(indexParam);
        if (!Number.isInteger(n) || n < 0) return fail(400, {code: 'invalid_request', error: '调用序号无效'});
        index = n;
      }
      const detail = buildCallDetail(conversation, roundId, index, callId);
      if (!detail) return fail(404, {code: 'step_not_found', error: '步骤不存在或已更新'});
      return json(Object.assign({ok: true, etag: 'call-' + detail.detailHash}, detail));
    }

    // ---------- 实时状态 ----------
    if (apiPath === 'live' && method === 'GET') {
      const conversation = String(url.searchParams.get('conversation') || '').trim();
      if (!conversation) {
        return json(Object.assign({ok: true}, buildLivePayload('')));
      }
      return json(Object.assign({ok: true}, buildLivePayload(conversation)));
    }

    // ---------- SSE ----------
    if (apiPath === 'stream' && method === 'GET') {
      const conversation = String(url.searchParams.get('conversation') || '').trim();
      if (!conversation || !/^[A-Za-z0-9_.:-]{1,160}$/.test(conversation)) {
        return fail(400, {code: 'invalid_request', error: '会话 ID 无效'});
      }
      return handleStreamRequest(conversation);
    }

    // ---------- 选项 ----------
    if (apiPath === 'options' && method === 'GET') {
      const conversation = String(url.searchParams.get('conversation') || '').trim();
      const payload = Object.assign({}, D.options, {});
      if (conversation) {
        payload.session = {modelId: 'claude-sonnet-5-6', parameters: [{id: 'context', value: '200k'}, {id: 'reasoning', value: 'high'}, {id: 'fast', value: 'false'}], runningTurnId: '', mode: 'agent'};
      }
      return json(Object.assign({ok: true}, payload));
    }

    // ---------- 设置 ----------
    if (apiPath === 'settings' && method === 'GET') {
      return json({ok: true, exists: true, version: D.settings.version, updatedAt: D.settings.updatedAt, settings: D.settings.values});
    }
    if (apiPath === 'settings' && method === 'PUT') {
      const body = await bodyJson(init);
      const key = String(body.key || '');
      const allowed = ['layout', 'theme', 'sidebar', 'sidebarWidth', 'jumpPosition', 'composerCollapsed', 'newSession', 'conversationModes', 'fontSize', 'zoom', 'conversationDensity', 'voiceButtons'];
      if (!key || !Object.prototype.hasOwnProperty.call(body, 'value') || !allowed.includes(key)) {
        return fail(400, {error: '设置项或取值无效'});
      }
      D.settings.values[key] = body.value;
      D.settings.version += 1;
      D.settings.updatedAt = Date.now();
      return okJson({changed: true, version: D.settings.version, updatedAt: D.settings.updatedAt, settings: D.settings.values});
    }
    if (apiPath === 'settings/migrate' && method === 'POST') {
      const body = await bodyJson(init);
      const incoming = body && body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings) ? body.settings : null;
      if (!incoming) return fail(400, {error: '设置格式无效'});
      const adopted = [];
      for (const key of Object.keys(incoming)) {
        if (!Object.prototype.hasOwnProperty.call(D.settings.values, key)) {
          D.settings.values[key] = incoming[key];
          adopted.push(key);
        }
      }
      if (adopted.length) {
        D.settings.version += 1;
        D.settings.updatedAt = Date.now();
      }
      return okJson({changed: adopted.length > 0, adopted, version: D.settings.version, updatedAt: D.settings.updatedAt, settings: D.settings.values});
    }

    // ---------- 会话列表（历史会话 / 加载更多） ----------
    if (apiPath === 'sessions' && method === 'GET') {
      const projectKey = String(url.searchParams.get('project') || '');
      const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
      const limitRaw = Number(url.searchParams.get('limit') || 5);
      const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(100, Math.floor(limitRaw)) : 5;
      const project = D.projects.find((p) => p.key === projectKey);
      if (!project) {
        return okJson({project: null, sessions: [], offset, limit, hasMore: false});
      }
      const list = sessionsSorted(D.sessions.filter((s) => s.projectKey === projectKey)).map(sessionPayload);
      const slice = list.slice(offset, offset + limit);
      return okJson({
        project: {key: project.key, name: project.name, path: project.path, total: list.length, running: list.some((s) => s.running), updatedAt: list.reduce((m, s) => Math.max(m, s.updatedAt || 0), 0)},
        sessions: slice,
        offset,
        limit,
        hasMore: offset + slice.length < list.length
      });
    }

    // ---------- 新建会话 ----------
    if (apiPath === 'sessions/new' && method === 'POST') {
      const body = await bodyJson(init);
      const workspace = String(body.workspace || '').trim();
      const text = String(body.text || '').trim();
      if (!workspace) return fail(400, {error: '请选择工作区'});
      if (!text && !(Array.isArray(body.attachments) && body.attachments.length)) {
        return fail(400, {error: '请输入提示词'});
      }
      ensureProjectForWorkspace(workspace);
      const title = (text || '新会话').replace(/\s+/g, ' ').slice(0, 60);
      const convId = createConversation({workspace, title, status: 'running', projectKey: workspace});
      const run = startSimulatedRun(convId, text || '（附件消息）');
      return okJson({
        conversationId: convId,
        turnId: run ? run.turnId : '',
        deliveredAs: 'AGENT_HOST_SEND_DELIVERY_SEND',
        ready: true,
        mode: body.mode || 'agent'
      });
    }

    // ---------- 重命名 ----------
    if (apiPath === 'sessions/title' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const sess = D.sessions.find((s) => s.id === convId);
      if (!sess) return fail(404, {code: 'session_not_found', error: '会话不存在'});
      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      const previous = sess.title;
      sess.title = title || previous;
      const conv = D.conversations[convId];
      if (conv) conv.trace.conversation.title = sess.title;
      return okJson({synced: true, title: sess.title, previousTitle: previous, captured: true});
    }

    // ---------- 删除 ----------
    if (apiPath === 'sessions/delete' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      if (!convId) return fail(400, {error: '会话 ID 无效'});
      if (body.confirm !== true) return fail(400, {error: '删除会话需要二次确认'});
      if (!D.sessions.some((s) => s.id === convId)) return okJson({deleted: [], agentHostWarning: '', forkChildren: 0});
      if (isConversationRunning(convId) && body.force !== true) {
        return fail(409, {code: 'running', error: '会话正在运行，请先停止后再删除'});
      }
      if (isConversationRunning(convId) && body.force === true) {
        interruptConversation(convId);
      }
      deleteConversation(convId);
      return okJson({deleted: [convId], agentHostWarning: '', forkChildren: 0});
    }

    // ---------- 分支 / 复制 ----------
    if (apiPath === 'sessions/fork' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      if (!convId) return fail(400, {error: '会话 ID 无效'});
      const result = forkConversation(convId, body);
      if (!result) return fail(404, {error: '会话不存在'});
      if (result.error) return fail(result.error.status, result.error.body);
      return okJson(result);
    }

    // ---------- 发送消息 ----------
    if (apiPath === 'message' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const text = String(body.text || '').trim();
      const conv = D.conversations[convId];
      if (!conv) return fail(400, {error: '会话 ID 无效'});
      if (!text && !(Array.isArray(body.attachments) && body.attachments.length)) {
        return fail(400, {error: '请输入消息内容'});
      }
      const messageText = text || '（发送了附件）';
      if (isConversationRunning(convId)) {
        // 运行中：进入消息队列
        const turnId = 'turn-q-' + Date.now().toString(36);
        const queue = conv.liveState.queue || (conv.liveState.queue = {turns: [], queueRevision: 0});
        queue.turns.push({turnId, kind: 'user_message', text: messageText, messageId: 'm-' + turnId, mode: body.mode || 'agent', held: false, attachmentCount: Array.isArray(body.attachments) ? body.attachments.length : 0});
        queue.queueRevision = (queue.queueRevision || 0) + 1;
        bumpRevision(convId);
        return okJson({turnId, deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'});
      }
      const run = startSimulatedRun(convId, messageText);
      return okJson({turnId: run ? run.turnId : '', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_SEND'});
    }

    // ---------- 编辑并重新发送 ----------
    if (apiPath === 'message/edit' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const conv = D.conversations[convId];
      if (!conv) return fail(400, {error: '会话 ID 无效'});
      const text = String(body.text || '').trim();
      if (!text) return fail(400, {error: '请输入消息内容'});
      if (isConversationRunning(convId)) return fail(409, {code: 'running', error: '会话正在运行，请先停止当前回合后再编辑重发'});
      const messageId = String(body.messageId || '');
      const turnId = String(body.turnId || '');
      let cutIndex = -1;
      for (let i = conv.trace.steps.length - 1; i >= 0; i -= 1) {
        const step = conv.trace.steps[i];
        if (step.kind !== 'user') continue;
        if ((messageId && (step.userMessageId === messageId || step.id === messageId)) || (turnId && step.turnId === turnId)) {
          cutIndex = i;
          break;
        }
      }
      if (cutIndex === -1) return fail(409, {code: 'no_checkpoint', error: '无法定位这条消息的检查点（会话历史已被清理或不可用）'});
      conv.trace.steps = conv.trace.steps.slice(0, cutIndex);
      const run = startSimulatedRun(convId, text);
      // 保持原来的 turnId / messageId 不变（前端只读响应）
      return okJson({turnId: (run && run.turnId) || turnId, deliveredAs: 'AGENT_HOST_SEND_DELIVERY_SEND', messageId});
    }

    // ---------- 停止 ----------
    if (apiPath === 'interrupt' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      if (!convId) return fail(400, {error: '会话 ID 无效'});
      return okJson(interruptConversation(convId));
    }

    // ---------- 交互（提问 / 授权） ----------
    if (apiPath === 'interactions/respond' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const conv = D.conversations[convId];
      if (!conv) return fail(400, {error: '会话 ID 无效'});
      const interactionId = String(body.interactionId || '');
      if (!interactionId) return fail(400, {error: '缺少交互 ID'});
      const list = conv.liveState.interactions || [];
      const idx = list.findIndex((item) => item.interactionId === interactionId);
      if (idx < 0) {
        return okJson({status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED'});
      }
      const interaction = list[idx];
      list.splice(idx, 1);
      const sess = D.sessions.find((s) => s.id === convId);

      const finishConversation = (finalText) => {
        const roundId = 'run-answer-' + (++simSeq);
        const at = Date.now();
        const round = {
          kind: 'round', id: roundId, runId: roundId, turnId: interaction.turnId || '', index: (conv.trace.steps.filter((s) => s.kind === 'round').length),
          at, updatedAt: at, status: 'completed', modelCallId: 'llm-' + roundId,
          llm: {callId: 'llm-' + roundId, model: 'Claude Sonnet 5.6', modelId: 'claude-sonnet-5-6', status: 'completed', durationMs: 1600, ttftMs: 340, inputTokens: 16200, outputTokens: 520, cacheReadTokens: 11000, reasoningTokens: 90, finishReason: 'stop', error: ''},
          thinking: tf('已收到你的反馈，继续推进。'), text: tf(finalText), calls: [],
          detailKey: 'round:' + encodeURIComponent(roundId), detailHash: hash16()
        };
        conv.trace.steps.push(round);
        conv.trace.conversation.rounds = (conv.trace.conversation.rounds || 0) + 1;
        conv.trace.conversation.status = 'completed';
        conv.trace.conversation.activeRunId = null;
        conv.trace.conversation.runningSince = null;
        conv.trace.conversation.updatedAt = Date.now();
        conv.trace.conversation.lastActivityAt = Date.now();
        const run = (conv.trace.conversation.runs || []).slice(-1)[0];
        if (run && run.status === 'running') { run.status = 'completed'; run.updatedAt = Date.now(); }
        conv.trace.live = {state: 'idle'};
        if (sess) { sess.running = false; sess.status = 'completed'; sess.updatedAt = Date.now(); }
        bumpRevision(convId);
      };

      if (interaction.kind === 'exec_approval') {
        const approved = body.approved === true;
        const call = (conv.trace.steps.find((s) => s.kind === 'round' && (s.calls || []).some((c) => c.id === interaction.toolCallId)) || {calls: []}).calls.find((c) => c.id === interaction.toolCallId);
        if (call) {
          call.status = approved ? 'completed' : 'error';
          call.result = {text: approved ? '已授权并执行完成（演示）' : '已拒绝：操作已取消（演示）', length: 14, truncated: false, isError: !approved, deferred: false};
        }
        if (list.length === 0) {
          finishConversation(approved ? '已按授权继续执行剩余步骤，全部完成。' : '好的，已跳过被拒绝的操作，任务结束。');
        } else {
          conv.trace.live = {state: 'tool', names: list.map((item) => item.operation === 'shell' ? 'Shell' : item.operation === 'delete' ? 'Delete' : item.operation === 'write' ? 'Write' : 'Read'), startedAt: Date.now()};
          bumpRevision(convId);
        }
        return okJson({status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_SUCCESS'});
      }

      // ask_question
      const answers = Array.isArray(body.answers) ? body.answers : [];
      const questions = interaction.questions || [];
      const lines = [];
      for (const answer of answers) {
        const question = questions.find((q) => q.id === answer.questionId) || {id: answer.questionId, prompt: answer.questionId, options: []};
        const labels = (answer.selectedOptionIds || []).map((id) => {
          const opt = (question.options || []).find((o) => o.id === id);
          return opt ? (opt.label || opt.id) : id;
        });
        const parts = labels.slice();
        if (answer.freeformText) parts.push(answer.freeformText);
        lines.push((question.prompt || question.id) + '：' + (parts.join('、') || '（未作答）'));
      }
      const askCall = (conv.trace.steps.find((s) => s.kind === 'round' && (s.calls || []).some((c) => c.id === interaction.toolCallId)) || {calls: []}).calls.find((c) => c.id === interaction.toolCallId);
      if (askCall) {
        askCall.status = 'completed';
        askCall.result = {text: lines.join('\n'), length: lines.join('\n').length, truncated: false, isError: false, deferred: false};
      }
      const join = lines.length ? lines.join('；') : '按默认方案继续';
      finishConversation('已收到你的选择（' + join + '），已按该方向继续排查并完成初步定位。（演示回复）');
      return okJson({status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_SUCCESS'});
    }

    // ---------- 队列 ----------
    if (apiPath === 'queue/edit' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const conv = D.conversations[convId];
      if (!conv) return fail(400, {error: '会话 ID 无效'});
      const queue = conv.liveState.queue || {turns: [], queueRevision: 0};
      const turn = queue.turns.find((t) => t.turnId === body.turnId);
      if (!turn) return fail(409, {code: 'not_queued', error: '排队消息已开始执行或不存在'});
      turn.text = String(body.text || '').trim() || turn.text;
      queue.queueRevision = (queue.queueRevision || 0) + 1;
      bumpRevision(convId);
      return okJson({edited: true});
    }
    if (apiPath === 'queue/cancel' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const conv = D.conversations[convId];
      if (!conv) return fail(400, {error: '会话 ID 无效'});
      const queue = conv.liveState.queue || {turns: [], queueRevision: 0};
      const idx = queue.turns.findIndex((t) => t.turnId === body.turnId);
      if (idx < 0) return fail(409, {code: 'not_queued', error: '排队消息已开始执行或不存在'});
      queue.turns.splice(idx, 1);
      queue.queueRevision = (queue.queueRevision || 0) + 1;
      bumpRevision(convId);
      return okJson({cancelled: true});
    }
    if (apiPath === 'queue/send-now' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const conv = D.conversations[convId];
      if (!conv) return fail(400, {error: '会话 ID 无效'});
      const queue = conv.liveState.queue || {turns: [], queueRevision: 0};
      const idx = queue.turns.findIndex((t) => t.turnId === body.turnId);
      if (idx < 0) return fail(409, {code: 'not_queued', error: '排队消息已开始执行或不存在'});
      const [turn] = queue.turns.splice(idx, 1);
      queue.queueRevision = (queue.queueRevision || 0) + 1;
      bumpRevision(convId);
      return okJson({turnId: body.turnId, deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPT'});
    }
    if (apiPath === 'queue/reorder' && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const conv = D.conversations[convId];
      if (!conv) return fail(400, {error: '会话 ID 无效'});
      const order = Array.isArray(body.turnIds) ? body.turnIds : [];
      const queue = conv.liveState.queue || {turns: [], queueRevision: 0};
      const byId = new Map(queue.turns.map((t) => [t.turnId, t]));
      const next = [];
      for (const id of order) { const t = byId.get(id); if (t) { next.push(t); byId.delete(id); } }
      for (const t of byId.values()) next.push(t);
      if (!next.length && queue.turns.length) return fail(400, {error: '排队顺序无效'});
      queue.turns = next;
      queue.queueRevision = (queue.queueRevision || 0) + 1;
      bumpRevision(convId);
      return okJson({});
    }

    // ---------- 附件 ----------
    if (apiPath === 'attachments' && method === 'POST') {
      const kind = url.searchParams.get('kind') === 'image' ? 'image' : 'file';
      const name = url.searchParams.get('name') || 'attachment';
      const id = makeAttachmentId();
      const size = typeof init.body === 'string'
        ? init.body.length
        : (init.body && typeof init.body.size === 'number' ? init.body.size : 1024);
      const meta = {id, kind, name, mime: kind === 'image' ? 'image/png' : 'text/plain', size};
      attachmentStore.set(id, meta);
      return okJson({attachment: meta});
    }
    if (apiPath.startsWith('attachments/') && method === 'DELETE') {
      attachmentStore.delete(apiPath.split('/')[1] || '');
      return okJson({});
    }

    // ---------- 消息图片 ----------
    if (apiPath === 'message-image' && method === 'GET') {
      return new Response(DEMO_IMAGE_SVG, {status: 200, headers: {'content-type': 'image/svg+xml; charset=utf-8'}});
    }

    // ---------- 文件预览 ----------
    if (apiPath === 'file' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const requested = String(url.searchParams.get('path') || '');
      const files = D.files[ws] || {};
      let hit = '';
      let p = requested.replace(/\\/g, '/');
      if (ws && p.startsWith(ws)) p = p.slice(ws.length).replace(/^\/+/, '');
      p = p.replace(/^\.\//, '');
      if (Object.prototype.hasOwnProperty.call(files, p)) hit = p;
      else {
        const matches = Object.keys(files).filter((k) => k === p || k.endsWith('/' + p) || k.split('/').pop() === p.split('/').pop());
        if (matches.length === 1) hit = matches[0];
      }
      if (!hit) return fail(404, {error: '文件不存在：' + requested});
      const text = files[hit];
      const lines = text ? text.split('\n').length : 0;
      return okJson({path: hit, text, truncated: false, bytes: text.length, lines, modifiedAt: Date.now()});
    }

    // ---------- 工作区文件搜索（@ 引用） ----------
    if (apiPath === 'workspace-files' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const wsParam = String(url.searchParams.get('workspace') || '');
      const ws = wsParam || workspaceForConversation(convId);
      if (!ws) return fail(400, {error: '请选择工作区'});
      const q = String(url.searchParams.get('q') || '').trim();
      const files = D.files[ws] || {};
      const entries = [];
      const dirSet = new Set();
      for (const p of Object.keys(files)) {
        let i = p.indexOf('/');
        while (i !== -1) { dirSet.add(p.slice(0, i)); i = p.indexOf('/', i + 1); }
      }
      for (const d of dirSet) entries.push({path: d, name: d.split('/').pop(), dir: d.split('/').slice(0, -1).join('/'), type: 'dir'});
      for (const p of Object.keys(files)) entries.push({path: p, name: p.split('/').pop(), dir: p.split('/').slice(0, -1).join('/'), type: 'file'});
      let items;
      if (!q) {
        items = entries.filter((e) => e.dir === '')
          .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)))
          .slice(0, 40);
      } else {
        const needle = q.toLowerCase();
        const scored = [];
        for (const e of entries) {
          const path = e.path.toLowerCase();
          const name = e.name.toLowerCase();
          let score = 0;
          if (path.startsWith(needle)) score = 4;
          else if (name.startsWith(needle)) score = 3;
          else if (name.includes(needle)) score = 2;
          else if (path.includes(needle)) score = 1;
          if (score) scored.push({e, score});
        }
        scored.sort((a, b) => b.score - a.score || a.e.path.localeCompare(b.e.path));
        items = scored.slice(0, 40).map((item) => item.e);
      }
      return okJson({workspace: ws, query: q, items, total: items.length, truncated: false});
    }

    // ---------- 工作区目录树 ----------
    if (apiPath === 'workspace/tree' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      if (!ws) return fail(404, {code: 'workspace_not_found', error: '未找到会话工作区'});
      const dir = String(url.searchParams.get('dir') || '').replace(/^\/+|\/+$/g, '');
      const prefix = dir ? dir + '/' : '';
      const files = D.files[ws] || {};
      const seen = new Set();
      const entries = [];
      for (const p of Object.keys(files)) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (!rest) continue;
        const slash = rest.indexOf('/');
        if (slash === -1) entries.push({name: rest, path: p, type: 'file', size: files[p].length, ignored: false});
        else {
          const name = rest.slice(0, slash);
          if (!seen.has(name)) { seen.add(name); entries.push({name, path: prefix + name, type: 'dir', ignored: false}); }
        }
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)));
      return okJson({workspace: ws, dir, entries, truncated: false});
    }

    // ---------- Git ----------
    if (apiPath === 'git/status' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const payload = gitStatusPayload(ws);
      if (!payload) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
      return json(payload);
    }
    if (apiPath === 'git/diff' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const g = D.git[ws];
      if (!g) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
      const path = String(url.searchParams.get('path') || '');
      const scope = String(url.searchParams.get('scope') || 'unstaged');
      const entry = (g.diffs || {})[path];
      if (entry) {
        return okJson({path, scope, binary: false, truncated: false, before: entry.before || '', after: entry.after || '', note: entry.note || ''});
      }
      const fileText = (D.files[ws] || {})[path] || '';
      return okJson({path, scope, binary: false, truncated: false, before: scope === 'untracked' ? '' : fileText, after: fileText, note: ''});
    }
    if (apiPath === 'git/log' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const g = D.git[ws];
      if (!g) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 20) || 20));
      const skip = Math.max(0, Number(url.searchParams.get('skip') || 0) || 0);
      const commits = g.log.slice(skip, skip + limit);
      return okJson({commits, ahead: g.repo.ahead || 0, hasMore: skip + commits.length < g.log.length});
    }
    if (apiPath === 'git/commit' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const g = D.git[ws];
      if (!g) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
      const sha = String(url.searchParams.get('sha') || '').toLowerCase();
      const commit = g.log.find((c) => c.sha.toLowerCase().startsWith(sha) || c.short === sha);
      if (!commit) return fail(404, {code: 'commit_not_found', error: '提交不存在'});
      const files = commit.isHead && g.branchCompare && g.branchCompare.files ? g.branchCompare.files : [];
      return okJson({
        commit: {sha: commit.sha, short: commit.short, subject: commit.subject, body: '', author: commit.author, date: commit.date, parents: []},
        files,
        pushed: !(commit.short === g.repo.head && (g.repo.ahead || 0) > 0)
      });
    }
    if (apiPath === 'git/branches' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const g = D.git[ws];
      if (!g) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
      return okJson({current: g.repo.branch, branches: g.branches});
    }
    if (apiPath === 'git/pr' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const g = D.git[ws];
      if (!g) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
      return okJson(g.pr || {available: true, reason: '', message: '', pr: null});
    }
    if (apiPath === 'git/branch-compare' && method === 'GET') {
      const convId = String(url.searchParams.get('conversation') || '');
      const ws = workspaceForConversation(convId);
      const g = D.git[ws];
      if (!g) return fail(409, {code: 'not_a_repo', error: '工作区不在 git 仓库内'});
      return okJson(g.branchCompare || {status: 'unavailable', baseRef: '', commitsAhead: 0, files: [], total: 0, message: '无法解析用于比较的基础分支'});
    }
    if (apiPath.startsWith('git/') && method === 'POST') {
      const body = await bodyJson(init);
      const convId = String(body.conversation || '');
      const ws = workspaceForConversation(convId);
      return gitWrite(ws, apiPath.slice(4), body);
    }

    // ---------- 语音 ----------
    if (apiPath.startsWith('voice/')) {
      return handleVoice(method, apiPath, url, init);
    }

    // ---------- 未知接口 ----------
    return fail(404, {error: '演示未实现的接口：' + apiPath});
  }

  // ---- fetch 包装 -----------------------------------------------------------
  window.fetch = async function demoFetch(input, init) {
    let rawUrl = '';
    try {
      if (typeof input === 'string') rawUrl = input;
      else if (input && typeof input.url === 'string') rawUrl = input.url;
      else rawUrl = String(input);
    } catch { rawUrl = ''; }

    let url;
    try { url = new URL(rawUrl, location.href); } catch { return nativeFetch(input, init); }
    const marker = '/api/execution/';
    const at = url.pathname.indexOf(marker);
    if (at === -1) return nativeFetch(input, init);
    if (url.pathname.indexOf('/demo/', at) === at) return nativeFetch(input, init); // 演示静态资源
    const apiPath = url.pathname.slice(at + marker.length).replace(/\/+$/, '');
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();

    try {
      return await handleApi(apiPath, url, method, init || {});
    } catch (error) {
      console.error('[demo] mock failed:', apiPath, error);
      return fail(500, {error: '演示接口内部错误：' + String(error && error.message || error)});
    }
  };

  window.__DEMO_MOCK__ = {
    KEY: DEMO_KEY,
    RECOVERY: DEMO_RECOVERY,
    keyHint: DEMO_KEY_HINT,
    requireLogin() {
      storeSet(AUTH_STORAGE, 'required');
      storeRemove(LOGIN_PASSED);
    },
    skipLogin() {
      storeSet(AUTH_STORAGE, 'ok');
    },
    reset() {
      try { localStorage.removeItem(AUTH_STORAGE); localStorage.removeItem(LOGIN_PASSED); } catch { /* ignore */ }
    }
  };
})();
