// Bot 通知 feed 注解纯函数（M2；设计 §5.11 / §4.5）。
//
// 输入现有 `GET /api/execution/notifications` feed（pending[] / events[] / active[]）
// 与 runs.jsonl 折叠后的 runs、bots、bot-sessions 映射、automations 等数据，返回注解后的新 feed：
//   - pending[]：Bot 会话 → 附 botId / botName；
//   - events[]：自动化 run（automationId 非空，含 trigger=manual 的「立即运行」）→
//       改写为 type:'bot_done' | 'bot_failed' + botId / botName / automationName，并抑制通用 done/failed；
//       关联方式优先 `turnId ↔ bridge.db runId 的 cursor_request_id`（resolveTurnId），
//       无法关联时按「同一会话 + 时间窗」兜底匹配；
//       没有通用 done/failed 注解的终态 run（timeout / cancelled / 发送失败等）由 runs 终态合成事件；
//       无论改写还是合成，事件 id 统一为 `botrun:<runs.jsonl runId>`、runId 同为该 automationRunId
//       （跨窗口稳定去重，App 按 event id 去重）；skipped / running 不出事件；单次 feed 同一 run 只出一条；
//   - 手动 Bot 会话 run（未命中自动化 run）→ 保持 done/failed + botId / botName；
//   - active[]：Bot 会话 → 附 botId / botName；
//   - botMode 关闭 → 过滤 pending[] / events[] / active[] 中全部 Bot 归属项；
//   - 服务端不做通知类型开关过滤（App 本地偏好、Web ui 设置各自过滤，feed 保持无状态全量）。
//
// 本模块不做任何 IO，也不读取磁盘，所有数据由调用方传入，便于单测与 execution-server 集成。

import {BOT_TIDY_EVENT_PREFIX, TIDY_FAIL_MAX} from './bot-tidy.js';

export const BOT_NOTIFY_TYPES = Object.freeze({
  done: 'bot_done',
  failed: 'bot_failed',
  ask: 'bot_ask',
  approval: 'bot_approval'
});

export const BOT_RUN_EVENT_PREFIX = 'botrun:';
const DEFAULT_LOOKBACK_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MATCH_TOLERANCE_MS = 5000;
const FAILURE_MAX = 200;
const TITLE_MAX = 160;
const PROJECT_MAX = 120;

function clipText(value, cap) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

// runs 终态 status → Bot 通知类型（completed → bot_done；failed/timeout/interrupted → bot_failed）。
export function botEventTypeForRun(status) {
  const value = String(status || '').trim().toLowerCase();
  if (value === 'completed') return BOT_NOTIFY_TYPES.done;
  if (value === 'failed' || value === 'error' || value === 'timeout' || value === 'interrupted' || value === 'cancelled' || value === 'canceled') {
    return BOT_NOTIFY_TYPES.failed;
  }
  return '';
}

function botLookup(bots) {
  const map = new Map();
  if (Array.isArray(bots)) {
    for (const bot of bots) {
      if (bot && typeof bot === 'object' && bot.id) map.set(String(bot.id), bot);
    }
  } else if (bots instanceof Map) {
    for (const [id, bot] of bots) map.set(String(id), bot && typeof bot === 'object' ? bot : {});
  } else if (bots && typeof bots === 'object') {
    for (const [id, bot] of Object.entries(bots)) map.set(String(id), bot && typeof bot === 'object' ? bot : {});
  }
  return map;
}

// bot-sessions 映射归一化：支持 {sessions:{sid:{botId}}}（bot-sessions.json 原始结构）、
// Map<sid, botId|{botId}>、普通对象 {sid: botId|{botId}}。
function sessionBotIdMap(botSessions) {
  const map = new Map();
  if (!botSessions) return map;
  const put = (sid, value) => {
    const sessionId = String(sid || '').trim();
    if (!sessionId) return;
    const botId = typeof value === 'string'
      ? value.trim()
      : (value && typeof value === 'object' ? String(value.botId || '').trim() : '');
    if (botId) map.set(sessionId, botId);
  };
  if (botSessions instanceof Map) {
    for (const [sid, value] of botSessions) put(sid, value);
    return map;
  }
  if (typeof botSessions === 'object') {
    if (botSessions.sessions && typeof botSessions.sessions === 'object') {
      for (const [sid, entry] of Object.entries(botSessions.sessions)) put(sid, entry);
      return map;
    }
    for (const [sid, value] of Object.entries(botSessions)) put(sid, value);
  }
  return map;
}

function sessionLookup(sessions, sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sessions || !sid) return null;
  if (sessions instanceof Map) return sessions.get(sid) || null;
  if (Array.isArray(sessions)) {
    return sessions.find((item) => item && String(item.id || item.sessionId || item.conversationId || '') === sid) || null;
  }
  if (typeof sessions === 'object') return sessions[sid] || null;
  return null;
}

function fallbackMatchAutomationRun(event, runs, usedRunIds, toleranceMs) {
  const sessionId = String(event.conversationId || '').trim();
  const at = Number(event.at) || 0;
  if (!sessionId || !at) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const run of runs) {
    const runId = String(run.runId || '').trim();
    if (!runId || usedRunIds.has(runId)) continue;
    if (String(run.sessionId || '').trim() !== sessionId) continue;
    const status = String(run.status || '').trim().toLowerCase();
    if (status === 'skipped' || status === 'running') continue;
    const finishedAt = Number(run.finishedAt) || 0;
    if (!finishedAt) continue;
    // 兜底仅按「事件时间贴近 run 终态时间」（bridge.db updatedAt ≈ runs.jsonl finishedAt）匹配，
    // 避免把同一会话内 run 执行期间的其它 done/failed 事件误归到自动化 run。
    const distance = Math.abs(at - finishedAt);
    if (distance > toleranceMs) continue;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = run;
    }
  }
  return best;
}

// 主入口：注解 feed（返回新对象；不修改入参）。
export function annotateBotFeed({
  feed,
  botModeEnabled = true,
  bots = [],
  botSessions = null,
  runs = [],
  automations = null,
  sessions = null,
  resolveTurnId = null,
  window = null,
  matchToleranceMs = DEFAULT_MATCH_TOLERANCE_MS,
  now = () => Date.now(),
  synthesizeEvents = true
} = {}) {
  const source = feed && typeof feed === 'object' ? feed : {};
  const pendingIn = Array.isArray(source.pending) ? source.pending : [];
  const eventsIn = Array.isArray(source.events) ? source.events : [];
  const activeIn = Array.isArray(source.active) ? source.active : [];
  const modeOn = typeof botModeEnabled === 'function' ? Boolean(botModeEnabled()) : botModeEnabled !== false;

  const botMap = botLookup(bots);
  const sessionBots = sessionBotIdMap(botSessions);
  const botInfoForSession = (sessionId) => {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const botId = sessionBots.get(sid);
    if (!botId) return null;
    const bot = botMap.get(botId);
    return {botId, botName: bot ? String(bot.name || '') : ''};
  };
  const botInfoFor = (botId, fallbackName = '') => {
    const id = String(botId || '').trim();
    if (!id) return null;
    const bot = botMap.get(id);
    return {botId: id, botName: bot ? String(bot.name || '') : String(fallbackName || '')};
  };

  const automationNameMap = new Map();
  if (Array.isArray(automations)) {
    for (const item of automations) {
      if (item && item.id) automationNameMap.set(String(item.id), String(item.name || ''));
    }
  }

  // 自动化运行（automationId 非空；含「立即运行」trigger=manual）
  const automationRuns = Array.isArray(runs)
    ? runs.filter((run) => run && typeof run === 'object' && String(run.automationId || '').trim() && String(run.runId || '').trim())
    : [];
  const runByTurnId = new Map();
  for (const run of automationRuns) {
    const turnId = String(run.turnId || '').trim();
    if (turnId && !runByTurnId.has(turnId)) runByTurnId.set(turnId, run);
  }

  const turnIdResolver = typeof resolveTurnId === 'function'
    ? resolveTurnId
    : (resolveTurnId && typeof resolveTurnId === 'object'
      ? (dbRunId) => resolveTurnId[dbRunId] ?? ''
      : null);
  const turnIdForEvent = (event) => {
    if (event && typeof event.turnId === 'string' && event.turnId.trim()) return event.turnId.trim();
    const dbRunId = String(event?.runId || '').trim();
    if (!dbRunId || !turnIdResolver) return '';
    try {
      return String(turnIdResolver(dbRunId) || '').trim();
    } catch {
      return '';
    }
  };

  const automationInfoFor = (run) => {
    const botInfo = botInfoForSession(run.sessionId) || botInfoFor(run.botId, '');
    if (!botInfo) return null;
    const automationName = String(run.automationName || '').trim()
      || automationNameMap.get(String(run.automationId || ''))
      || '';
    return {botId: botInfo.botId, botName: botInfo.botName, automationName};
  };

  // ---- events[]：自动化 run 改写 / 手动 Bot 会话注解 / 其余保持 ----
  // 自动化 run 的事件 id 统一为 `botrun:<runs.jsonl runId>`（改写通用事件与合成事件一致），
  // runId 字段同样稳定为该 automationRunId：App 按 event id 去重，若改写保留
  // `<dbRunId>:completed` 而合成用 botrun:<runId>，游标跨过 db 事件时间后同一 run 会以
  // 新 id 再次出现（双通知）；统一 id 后跨窗口稳定去重。改写时保留原事件的
  // conversationId / title / projectName / at 等字段。
  const tolerance = Number.isFinite(Number(matchToleranceMs)) && Number(matchToleranceMs) >= 0
    ? Number(matchToleranceMs)
    : DEFAULT_MATCH_TOLERANCE_MS;
  const annotatedRunIds = new Set(); // 已由事件（改写或预置 botrun:）代表的自动化 run
  const usedRunIds = new Set();
  const runById = new Map();
  for (const run of automationRuns) {
    const id = String(run.runId || '').trim();
    if (id && !runById.has(id)) runById.set(id, run);
  }
  const outEvents = [];
  const seenEventIds = new Set();
  const pushEvent = (event) => {
    const id = String(event?.id ?? '').trim();
    if (id && seenEventIds.has(id)) return false;
    if (id) seenEventIds.add(id);
    outEvents.push(event);
    return true;
  };
  for (const raw of eventsIn) {
    if (!raw || typeof raw !== 'object') continue;
    const event = {...raw};
    const type = String(event.type || '').trim();
    if (type === 'done' || type === 'failed') {
      const turnId = turnIdForEvent(event);
      let matched = turnId ? (runByTurnId.get(turnId) || null) : null;
      if (!matched) matched = fallbackMatchAutomationRun(event, automationRuns, usedRunIds, tolerance);
      if (matched) {
        const runId = String(matched.runId || '').trim();
        const info = automationInfoFor(matched) || {botId: String(matched.botId || ''), botName: '', automationName: String(matched.automationName || '')};
        const botType = botEventTypeForRun(matched.status) || (type === 'done' ? BOT_NOTIFY_TYPES.done : BOT_NOTIFY_TYPES.failed);
        const botEventId = `${BOT_RUN_EVENT_PREFIX}${runId}`;
        annotatedRunIds.add(runId);
        usedRunIds.add(runId);
        // 同 run 已有稳定 id 的事件（如 feed 中预置的 botrun:<runId>）：不重复输出
        if (seenEventIds.has(botEventId)) continue;
        event.id = botEventId;
        event.runId = runId;
        event.type = botType;
        if (info.botId) event.botId = info.botId;
        if (info.botName) event.botName = info.botName;
        if (info.automationName) event.automationName = info.automationName;
        if (botType === BOT_NOTIFY_TYPES.done) {
          event.failure = '';
        } else if (!event.failure) {
          const failure = matched.error || (String(matched.status || '').toLowerCase() === 'timeout' ? '运行超时' : '');
          event.failure = clipText(failure, FAILURE_MAX);
        }
        pushEvent(event);
        continue;
      }
      // 手动 Bot 会话（含语音 send_task）回合：保留 done/failed + botId/botName
      const botInfo = botInfoForSession(event.conversationId);
      if (botInfo) {
        event.botId = botInfo.botId;
        if (botInfo.botName) event.botName = botInfo.botName;
      }
      pushEvent(event);
      continue;
    }
    // 其他类型：已有 botrun:<runId> 事件按 runs 补全缺省注解；命中 Bot 会话时仅补注解
    const rawId = String(event.id || '').trim();
    if (rawId.startsWith(BOT_RUN_EVENT_PREFIX)) {
      const runId = rawId.slice(BOT_RUN_EVENT_PREFIX.length);
      const run = runById.get(runId) || null;
      if (run) {
        const info = automationInfoFor(run);
        if (info) {
          if (!event.botId) event.botId = info.botId;
          if (!event.botName && info.botName) event.botName = info.botName;
          if (!event.automationName && info.automationName) event.automationName = info.automationName;
        }
        if (!event.runId) event.runId = runId;
        annotatedRunIds.add(runId);
      }
    }
    if (!event.botId) {
      const botInfo = botInfoForSession(event.conversationId);
      if (botInfo) {
        event.botId = botInfo.botId;
        if (botInfo.botName) event.botName = botInfo.botName;
      }
    }
    pushEvent(event);
  }

  // ---- 终态合成事件（无 done/failed 注解的 timeout / cancelled / 发送失败等）----
  if (synthesizeEvents) {
    const windowUntil = window && Number.isFinite(Number(window.until)) && window.until !== null && window.until !== ''
      ? Number(window.until)
      : (typeof now === 'function' ? Number(now()) : Date.now());
    const windowSince = window && Number.isFinite(Number(window.since)) && window.since !== null && window.since !== ''
      ? Number(window.since)
      : windowUntil - DEFAULT_LOOKBACK_MS;
    const overlapMs = window && Number.isFinite(Number(window.overlapMs)) ? Math.max(0, Number(window.overlapMs)) : 1000;
    const existingIds = new Set(seenEventIds);
    for (const run of automationRuns) {
      const runId = String(run.runId || '').trim();
      if (!runId || annotatedRunIds.has(runId)) continue;
      const status = String(run.status || '').trim().toLowerCase();
      const botType = botEventTypeForRun(status);
      if (!botType) continue; // running / skipped 不通知
      const finishedAt = Number(run.finishedAt) || 0;
      if (!finishedAt) continue;
      if (finishedAt <= windowSince - overlapMs || finishedAt > windowUntil) continue;
      const eventId = `${BOT_RUN_EVENT_PREFIX}${runId}`;
      if (existingIds.has(eventId)) continue;
      const info = automationInfoFor(run);
      if (!info) continue;
      const sessionInfo = sessionLookup(sessions, run.sessionId);
      const failure = botType === BOT_NOTIFY_TYPES.failed
        ? clipText(run.error || (status === 'timeout' ? '运行超时' : ''), FAILURE_MAX)
        : '';
      const event = {
        id: eventId,
        type: botType,
        runId,
        conversationId: String(run.sessionId || '').trim(),
        title: clipText(sessionInfo?.title || sessionInfo?.conversationTitle || '', TITLE_MAX),
        projectName: clipText(sessionInfo?.projectName || '', PROJECT_MAX),
        at: finishedAt,
        failure,
        botId: info.botId,
        botName: info.botName,
        automationName: info.automationName
      };
      if (run.trigger) event.trigger = run.trigger;
      existingIds.add(eventId);
      seenEventIds.add(eventId);
      outEvents.push(event);
    }
    // tidy-up 连续失败 10 次自动关闭（M6，设计 §6.1）：由 Bot 记录状态确定性合成一条
    // bot_failed（id tidyup:<botId>:<at>，跨窗口稳定、同一 feed 只出一条；仅一次）。
    for (const bot of botMap.values()) {
      const tidy = bot?.tidyUp;
      if (!tidy || tidy.turnedOff !== true) continue;
      const failureCount = Number(tidy.failureCount) || 0;
      const failAt = Number(tidy.turnedOffAt) || Number(tidy.last?.at) || 0;
      if (!failAt || failureCount < TIDY_FAIL_MAX) continue;
      if (failAt <= windowSince - overlapMs || failAt > windowUntil) continue;
      const eventId = `${BOT_TIDY_EVENT_PREFIX}${bot.id}:${failAt}`;
      if (existingIds.has(eventId)) continue;
      const info = botInfoFor(bot.id);
      const event = {
        id: eventId,
        type: BOT_NOTIFY_TYPES.failed,
        runId: '',
        conversationId: '',
        title: '',
        projectName: '',
        at: failAt,
        failure: `记忆整理连续失败 ${failureCount} 次，已自动关闭`,
        botId: bot.id,
        botName: info?.botName || String(bot.name || ''),
        automationName: '记忆整理'
      };
      existingIds.add(eventId);
      seenEventIds.add(eventId);
      outEvents.push(event);
    }
    outEvents.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0) || String(a.id || '').localeCompare(String(b.id || '')));
  }

  // ---- pending[]：Bot 会话 → 附 botId / botName ----
  const outPending = [];
  for (const raw of pendingIn) {
    if (!raw || typeof raw !== 'object') continue;
    const item = {...raw};
    const existingBot = item.botId ? botInfoFor(item.botId, item.botName || '') : null;
    const botInfo = existingBot || botInfoForSession(item.conversationId);
    if (botInfo) {
      item.botId = botInfo.botId;
      if (botInfo.botName) item.botName = botInfo.botName;
    }
    outPending.push(item);
  }

  // ---- active[]：Bot 会话 → 附 botId / botName ----
  const outActive = [];
  for (const raw of activeIn) {
    if (!raw || typeof raw !== 'object') continue;
    const item = {...raw};
    const botInfo = botInfoForSession(item.conversationId) || (item.botId ? botInfoFor(item.botId, item.botName || '') : null);
    if (botInfo) {
      item.botId = botInfo.botId;
      if (botInfo.botName) item.botName = botInfo.botName;
    }
    outActive.push(item);
  }

  // ---- botMode 关闭：过滤全部 Bot 归属项（pending / events / active）----
  if (!modeOn) {
    const isBotPending = (item) => Boolean(item.botId) || Boolean(botInfoForSession(item.conversationId));
    const isBotEvent = (item) => Boolean(item.botId)
      || Boolean(botInfoForSession(item.conversationId))
      || String(item.type || '').startsWith('bot_')
      || String(item.id || '').startsWith(BOT_RUN_EVENT_PREFIX);
    const isBotActive = (item) => Boolean(botInfoForSession(item.conversationId)) || Boolean(item.botId);
    return {
      ...source,
      pending: outPending.filter((item) => !isBotPending(item)),
      events: outEvents.filter((item) => !isBotEvent(item)),
      active: outActive.filter((item) => !isBotActive(item))
    };
  }

  return {...source, pending: outPending, events: outEvents, active: outActive};
}
