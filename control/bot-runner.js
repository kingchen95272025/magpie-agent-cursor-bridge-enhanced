// Bot 自动化运行器（M2；设计 §5.5 / §5.7 / §7.1-7.2 / §8.1）。
//
// 负责执行一次自动化 run（供调度器与路由「立即运行」共用）：
//   门控（active → botMode → paused → 并发 / 目标会话忙 → 限额）
//   → 会话路由（runIn=home 走 ensure-home；runIn=new 新建会话并带 Home 摘要）
//   → reminder v2 装配（store.contextForSession，成功才回写 nextCtx）
//   → 记忆卡 extraContext（与手动路径一致）
//   → 写 events.jsonl wake 事件
//   → 发送（默认 mode:'plan'，仅 allowWrite:true 用 'agent'；用户文本为固定短指令）
//   → 记录 {turnId, deliveredAs} 到 started 事件（deliveredAs 仅作诊断，不用于忙判定）
//   → watch 终态 / 超时（BOT_RUN_TIMEOUT_MS，pending interaction 等待中暂停计时）
//   → 写 runs.jsonl finished 事件、更新 automations.json lastRunAt/lastRunId。
//
// 忙判定只发生在发送前（注入的 isSessionBusy：目标会话存在 QUEUED / 进行中 turn /
// bridge.db running run）。M2 真机实测：真实 agent-host daemon 对空闲会话的正常发送
// （SendAction userMessageAction）也会返回 deliveredAs = AGENT_HOST_SEND_DELIVERY_QUEUE，
// 消息随即执行并正常完成，因此发送后不再用 deliveredAs 判忙，继续 watch 终态。
//
// 依赖全部注入（store / send / ensureHome / createChat / getRunStatus / interrupt /
// getPendingInteractions / isSessionBusy / getExtraContext / readHomeSummary / now / timers 等），
// 不在模块内直接触达 Agent Host 或执行服务闭包，便于单测与 execution-server 集成。
//
// 发送契约（集成注意）：runner 自己完成 reminder 装配（store.contextForSession）与
// 成功后的指纹回写（store.commitContextState），并把它写进 send 的 payload.botContext；
// 集成时 `send` 应直接调用 control.sendUserMessage(payload)（agent-host 原生实现，
// 支持 botContext → subagentSystemReminder），不要再用 sendBotAwareUserMessage 包装，
// 否则会按无 trigger 的默认路径重复装配一次 reminder。

import {createHash} from 'node:crypto';
import {clipRunSummary, RUN_SUMMARY_MAX} from './bot-store.js';

export const BOT_RUN_TIMEOUT_MS = 15 * 60 * 1000;
export const AUTO_RUN_USER_TEXT = '按本轮唤醒提示执行任务。';
export const DAILY_AUTO_RUN_LIMIT = 24;
export const EVENT_RULE_RUN_LIMIT = 3;
export const EVENT_RULE_WINDOW_MS = 10 * 60 * 1000;
export const HOME_SUMMARY_MAX = 2000;
export const RUN_POLL_MS = 2500;
export const RUN_START_GRACE_MS = 1500;

const TERMINAL_STATE_MAP = Object.freeze({
  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  success: 'completed',
  failed: 'failed',
  failure: 'failed',
  error: 'failed',
  cancelled: 'interrupted',
  canceled: 'interrupted',
  stopped: 'interrupted',
  interrupted: 'interrupted',
  timeout: 'timeout',
  timedout: 'timeout',
  timed_out: 'timeout'
});

export class BotRunError extends Error {
  constructor(status, code, message, extra = null) {
    super(message);
    this.name = 'BotRunError';
    this.status = status;
    this.code = code;
    if (extra && typeof extra === 'object') Object.assign(this, extra);
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function localDayStart(ms) {
  const date = new Date(Number(ms) || Date.now());
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
}

function hash8(text) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, 8);
}

// 调度幂等 runId：由 automationId + slot（触发的 nextRunAt）确定性派生（§5.5 第 3 步）。
export function deriveSlotRunId(automationId, slot) {
  const stamp = Number.isFinite(Number(slot)) ? Math.trunc(Number(slot)) : 0;
  return `r-${stamp}-${hash8(`${automationId}:${stamp}`)}`;
}

export function triggerLabelFor(triggerField, automation = {}, eventData = null) {
  const name = String(automation?.name || '').trim();
  if (triggerField === 'manual') return '手动 · 立即运行';
  if (triggerField === 'once') return `一次性 · ${name}`;
  if (triggerField === 'schedule') return `定时 · ${name}`;
  if (triggerField === 'event') {
    const ruleTrigger = isPlainObject(automation?.trigger) ? automation.trigger : {};
    const ev = isPlainObject(eventData) ? eventData : {};
    const source = String(ruleTrigger.source || ev.source || '').trim();
    const eventName = String(ruleTrigger.event || ev.event || '').trim();
    if (source && eventName) return `事件 · ${source} · ${eventName}`;
    return `事件 · ${name}`;
  }
  return name || String(triggerField || '');
}

function makeDefaultIsSessionBusy(control) {
  if (!control || typeof control !== 'object') return async () => false;
  return async (sessionId) => {
    if (typeof control.listQueuedTurns === 'function') {
      try {
        const listed = await control.listQueuedTurns({sessionId});
        if (Array.isArray(listed?.turns) && listed.turns.length > 0) return true;
      } catch {
        // 查询失败按不忙处理（交给 send 暴露真实错误）
      }
    }
    if (typeof control.sessionState === 'function') {
      try {
        const state = await control.sessionState({sessionId});
        if (state && typeof state.runningTurnId === 'string' && state.runningTurnId.trim()) return true;
      } catch {
        // 同上
      }
    }
    return false;
  };
}

function makeDefaultGetRunStatus(control) {
  if (!control || typeof control.sessionState !== 'function') return null;
  return async ({sessionId, turnId}) => {
    if (typeof control.listQueuedTurns === 'function') {
      try {
        const listed = await control.listQueuedTurns({sessionId});
        const turns = Array.isArray(listed?.turns) ? listed.turns : [];
        if (turns.some((turn) => turn && String(turn.turnId || '') === String(turnId || '')) || (!turnId && turns.length > 0)) {
          return {state: 'queued'};
        }
      } catch {
        // 忽略
      }
    }
    try {
      const state = await control.sessionState({sessionId});
      if (state && state.found === false) return {state: 'completed'};
      if (state && typeof state.runningTurnId === 'string' && state.runningTurnId.trim()) return {state: 'running'};
      return {state: 'completed'};
    } catch {
      return null;
    }
  };
}

function makeDefaultPendingInteractions(control) {
  if (!control || typeof control.interactionsFor !== 'function') return async () => false;
  return async (sessionId) => {
    try {
      const result = control.interactionsFor(sessionId);
      const list = Array.isArray(result?.interactions) ? result.interactions : (Array.isArray(result) ? result : []);
      return list.some((item) => item && (item.kind === 'exec_approval' || item.kind === 'ask_question'));
    } catch {
      return false;
    }
  };
}

function makeDefaultResolveModel(control) {
  return async (bot) => {
    let modelId = String(bot?.modelId || '').trim();
    const parameters = Array.isArray(bot?.parameters) ? bot.parameters : [];
    if (!modelId && control && typeof control.options === 'function') {
      try {
        const listed = await control.options({workspace: bot.workspace});
        const models = Array.isArray(listed?.models) ? listed.models : [];
        const picked = models.find((item) => item && item.id === listed?.defaultModelId) || models[0] || null;
        if (picked?.id) modelId = String(picked.id);
      } catch {
        // 保留空模型（由 daemon/session 决定）
      }
    }
    return {modelId, parameters};
  };
}

export function createBotRunner({
  store,
  control = null,
  send = null,
  ensureHome = null,
  createChat = null,
  isSessionBusy = null,
  getRunStatus = null,
  interrupt = null,
  getPendingInteractions = null,
  getExtraContext = null,
  readHomeSummary = null,
  resolveModel = null,
  resolveContextWindow = null,
  onRunFinished = null,
  now = () => Date.now(),
  log = () => {},
  timeoutMs = BOT_RUN_TIMEOUT_MS,
  pollMs = RUN_POLL_MS,
  startGraceMs = RUN_START_GRACE_MS,
  dailyLimit = DAILY_AUTO_RUN_LIMIT,
  globalConcurrency = 2,
  ruleLimit = EVENT_RULE_RUN_LIMIT,
  ruleWindowMs = EVENT_RULE_WINDOW_MS,
  timers = null,
  random = Math.random
} = {}) {
  if (!store || typeof store !== 'object') throw new Error('createBotRunner 需要注入 store');
  const clock = () => {
    const value = typeof now === 'function' ? Number(now()) : Number(now);
    return Number.isFinite(value) ? value : Date.now();
  };
  const sendFn = typeof send === 'function'
    ? send
    : (control && typeof control.sendUserMessage === 'function'
      ? (payload) => control.sendUserMessage(payload)
      : null);
  if (!sendFn) throw new Error('createBotRunner 需要注入 send 或 control.sendUserMessage');
  const ensureHomeFn = typeof ensureHome === 'function' ? ensureHome : (id) => store.ensureHome(id);
  const createChatFn = typeof createChat === 'function'
    ? createChat
    : (id, options) => store.createChat(id, options);
  const busyFn = typeof isSessionBusy === 'function' ? isSessionBusy : makeDefaultIsSessionBusy(control);
  const statusFn = typeof getRunStatus === 'function' ? getRunStatus : makeDefaultGetRunStatus(control);
  if (typeof statusFn !== 'function') throw new Error('createBotRunner 需要注入 getRunStatus 或 control.sessionState');
  const interruptFn = typeof interrupt === 'function'
    ? interrupt
    : (control && typeof control.interruptTurn === 'function'
      ? (args) => control.interruptTurn(args)
      : null);
  const pendingFn = typeof getPendingInteractions === 'function'
    ? getPendingInteractions
    : makeDefaultPendingInteractions(control);
  const extraContextFn = typeof getExtraContext === 'function' ? getExtraContext : null;
  const homeSummaryFn = typeof readHomeSummary === 'function' ? readHomeSummary : null;
  const modelFn = typeof resolveModel === 'function' ? resolveModel : makeDefaultResolveModel(control);
  const windowFn = typeof resolveContextWindow === 'function' ? resolveContextWindow : null;
  const pollTimers = timers || {setTimeout, clearTimeout};
  const timeoutLimit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : BOT_RUN_TIMEOUT_MS;
  const pollInterval = Number.isFinite(Number(pollMs)) && Number(pollMs) >= 0
    ? Number(pollMs)
    : RUN_POLL_MS;
  const graceMs = Number.isFinite(Number(startGraceMs)) && Number(startGraceMs) >= 0
    ? Number(startGraceMs)
    : RUN_START_GRACE_MS;

  const activeRuns = new Map(); // runId → reservation（含 done promise）
  const activeByBot = new Map(); // botId → runId
  const cancelledRuns = new Set(); // 被显式中断的 runId

  function randomHex4() {
    const value = Number(random());
    const n = Math.abs(Math.floor((Number.isFinite(value) ? value : 0) * 0x10000)) % 0x10000;
    return n.toString(16).padStart(4, '0');
  }

  function makeRandomRunId(stamp) {
    return `r-${stamp}-${randomHex4()}`;
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const timer = pollTimers.setTimeout(resolve, Math.max(0, Number(ms) || 0));
      try {
        timer?.unref?.();
      } catch {
        // 忽略
      }
    });
  }

  function isBotModeOn() {
    try {
      return typeof store.botModeEnabled === 'function' ? store.botModeEnabled() === true : true;
    } catch {
      return false;
    }
  }

  function resolveAutomation(input) {
    if (isPlainObject(input) && isPlainObject(input.automation)) return input.automation;
    if (isPlainObject(input) && typeof input.automationId === 'string' && input.automationId.trim()) {
      return store.getAutomation(input.automationId);
    }
    throw new BotRunError(400, 'invalid_request', '缺少自动化规则');
  }

  function recordSkipped({automation, bot, triggerField, label, reason, runId}) {
    const stamp = clock();
    const id = runId || makeRandomRunId(stamp);
    let appended = false;
    try {
      store.appendRunEvent({
        event: 'finished',
        runId: id,
        botId: bot?.id || automation.botId,
        automationId: automation.id,
        automationName: automation.name,
        trigger: triggerField,
        label,
        status: 'skipped',
        reason,
        finishedAt: stamp,
        summary: '',
        error: ''
      });
      appended = true;
    } catch (error) {
      log(`[bot] append skipped run failed: ${error?.message || error}`);
    }
    return {ok: false, skipped: true, reason, runId: id, recorded: appended};
  }

  function buildContextOptions({automation, triggerField, reminderKind, event, homeSummary, runInNew}) {
    const allowWrite = automation.allowWrite === true;
    const options = {
      trigger: {kind: reminderKind},
      automation: {
        id: automation.id,
        name: automation.name,
        kind: automation.kind,
        runIn: automation.runIn,
        allowWrite,
        prompt: automation.prompt,
        trigger: automation.trigger
      },
      automationPrompt: automation.prompt,
      allowWrite,
      runIn: runInNew ? 'new' : 'home',
      now: clock()
    };
    if (triggerField === 'event' && event !== undefined && event !== null) options.event = event;
    if (runInNew) {
      options.firstTurnNewChat = true;
      if (homeSummary) options.homeSummary = homeSummary;
    }
    return options;
  }

  async function executeRun(ctx) {
    const {runId, bot, automation, triggerField, reminderKind, label, reservation} = ctx;
    const runInNew = automation.runIn === 'new';
    const startedAt = reservation.startedAt || clock();
    let sessionId = '';
    let turnId = '';
    let deliveredAs = '';
    let startedWritten = false;

    const writeStarted = () => {
      if (startedWritten) return;
      startedWritten = true;
      try {
        const record = {
          event: 'started',
          runId,
          botId: bot.id,
          automationId: automation.id,
          automationName: automation.name,
          trigger: triggerField,
          label,
          sessionId,
          turnId,
          startedAt
        };
        if (deliveredAs) record.deliveredAs = deliveredAs;
        store.appendRunEvent(record);
      } catch (error) {
        log(`[bot] run=${runId} append started failed: ${error?.message || error}`);
      }
    };

    try {
      // 1. 会话路由
      let homeSummary = '';
      if (runInNew) {
        if (homeSummaryFn && typeof store.homeSessionId === 'function') {
          const homeSid = store.homeSessionId(bot.id);
          if (homeSid) {
            try {
              homeSummary = String((await homeSummaryFn(homeSid, HOME_SUMMARY_MAX)) || '');
            } catch {
              homeSummary = '';
            }
          }
        }
        const created = await createChatFn(bot.id, {title: `自动化 · ${automation.name}`});
        sessionId = String(created?.chat?.sessionId || created?.sessionId || '').trim();
        if (!sessionId) throw new Error('创建自动化会话失败：未返回 sessionId');
      } else {
        const home = await ensureHomeFn(bot.id);
        sessionId = String(home?.chat?.sessionId || home?.sessionId || '').trim();
        if (!sessionId) throw new Error('准备 Home Chat 失败：未返回 sessionId');
      }
      reservation.sessionId = sessionId;

      // 2. reminder v2 装配（Bot 模式关闭时 contextForSession 返回 null：不注入、不读写 context-state）
      let prepared = null;
      try {
        const contextOpts = buildContextOptions({
          automation,
          triggerField,
          reminderKind,
          event: ctx.event,
          homeSummary,
          runInNew
        });
        if (windowFn) {
          try {
            const tokens = await windowFn(bot);
            if (Number.isFinite(Number(tokens)) && Number(tokens) > 0) contextOpts.contextWindowTokens = Number(tokens);
          } catch {
            // B 档窗口未知时按 A 档
          }
        }
        prepared = store.contextForSession(sessionId, contextOpts);
      } catch (error) {
        log(`[bot] run=${runId} context prepare failed: ${error?.message || error}`);
        prepared = null;
      }

      // 3. 记忆卡 extraContext（与手动路径一致；不补 @引用 / 附件）
      let extraContext = [];
      if (extraContextFn) {
        try {
          const value = await extraContextFn(bot);
          if (typeof value === 'string' && value.trim()) extraContext = [value];
          else if (Array.isArray(value)) extraContext = value.filter((item) => typeof item === 'string' && item.trim());
        } catch {
          extraContext = [];
        }
      }

      // 4. 模型解析（Bot 指定模型优先；否则工作区默认模型）
      let model = {modelId: String(bot.modelId || '').trim(), parameters: Array.isArray(bot.parameters) ? bot.parameters : []};
      if (modelFn) {
        try {
          const resolved = await modelFn(bot);
          if (resolved && typeof resolved === 'object') {
            model = {
              modelId: String(resolved.modelId || '') || model.modelId,
              parameters: Array.isArray(resolved.parameters) ? resolved.parameters : model.parameters
            };
          }
        } catch {
          // 回退 Bot 配置
        }
      }

      // 5. 写 events.jsonl wake 事件
      try {
        store.appendWakeEvent({
          at: clock(),
          sessionId,
          botId: bot.id,
          kind: 'wake',
          trigger: triggerField,
          label
        });
      } catch (error) {
        log(`[bot] run=${runId} append wake event failed: ${error?.message || error}`);
      }

      // 6. 发送（用户文本固定短指令；真正指令在 reminder 块 6；默认 plan、allowWrite 才 agent）
      const payload = {
        sessionId,
        text: AUTO_RUN_USER_TEXT,
        mode: automation.allowWrite === true ? 'agent' : 'plan',
        modelId: model.modelId || '',
        parameters: model.parameters || [],
        extraContext
      };
      if (prepared && prepared.text) payload.botContext = prepared.text;

      let sent = null;
      try {
        sent = await sendFn(payload, {
          kind: reminderKind,
          trigger: {kind: reminderKind},
          automation,
          event: ctx.event,
          runId
        });
      } catch (error) {
        writeStarted();
        return finishRun(ctx, {status: 'failed', summary: '', error: `发送失败：${error?.message || error}`});
      }
      if (sent && sent.error) {
        writeStarted();
        return finishRun(ctx, {status: 'failed', summary: '', error: `发送失败：${sent.error}`});
      }
      turnId = String(sent?.turnId || '').trim();
      deliveredAs = String(sent?.deliveredAs || '').trim();
      reservation.turnId = turnId;

      // 发送成功才回写 nextCtx（失败不回写）
      if (prepared && prepared.botId && prepared.nextCtx) {
        try {
          store.commitContextState(prepared.botId, sessionId, prepared.nextCtx);
        } catch (error) {
          log(`[bot] run=${runId} commit context-state failed: ${error?.message || error}`);
        }
      }
      writeStarted();
      try {
        if (typeof store.markSessionWake === 'function') store.markSessionWake(sessionId, clock());
      } catch {
        // 忽略
      }

      // deliveredAs 只写入 started 作诊断，不参与忙判定：真实 daemon 对空闲会话的
      // 正常发送也返回 AGENT_HOST_SEND_DELIVERY_QUEUE（消息立即执行并正常完成）。
      // 7. 直接轮询终态 / 超时（pending interaction 等待中暂停超时计时）
      const terminal = await watchRun({runId, sessionId, turnId, startedAt});
      return finishRun(ctx, terminal);
    } catch (error) {
      writeStarted();
      return finishRun(ctx, {status: 'failed', summary: '', error: String(error?.message || error)});
    }
  }

  async function watchRun({runId, sessionId, turnId, startedAt}) {
    let activeMs = 0;
    let lastAt = clock();
    let sawActive = false;
    const graceUntil = startedAt + graceMs;
    const takeCancel = () => {
      if (!cancelledRuns.has(runId)) return false;
      cancelledRuns.delete(runId);
      return true;
    };
    while (true) {
      if (takeCancel()) return {status: 'interrupted', summary: '', error: '已中断'};
      let status = null;
      try {
        status = await statusFn({sessionId, turnId, runId, sentAt: startedAt});
      } catch {
        status = null;
      }
      if (takeCancel()) return {status: 'interrupted', summary: '', error: '已中断'};
      const state = String(status?.state || status?.status || '').trim().toLowerCase();
      const terminal = TERMINAL_STATE_MAP[state];
      if (terminal) {
        return {
          status: terminal,
          summary: String(status?.summary || status?.text || ''),
          error: String(status?.failure || status?.error || '')
        };
      }
      const active = state === 'running' || state === 'queued' || state === 'pending';
      if (active) sawActive = true;

      // 计时：存在 pending interaction（提问/授权等待中）时不累计超时时间
      let pending = false;
      try {
        pending = Boolean(await pendingFn(sessionId, {runId, turnId}));
      } catch {
        pending = false;
      }
      const nowMs = clock();
      const delta = Math.max(0, nowMs - lastAt);
      if (!pending) activeMs += delta;
      lastAt = nowMs;

      if (activeMs >= timeoutLimit) {
        try {
          if (interruptFn) await interruptFn({sessionId, turnId: turnId || '', reason: '自动化运行超时'});
        } catch (error) {
          log(`[bot] run=${runId} interrupt on timeout failed: ${error?.message || error}`);
        }
        let summary = '';
        try {
          const last = await statusFn({sessionId, turnId, runId, sentAt: startedAt});
          summary = String(last?.summary || last?.text || '');
        } catch {
          // 忽略
        }
        return {status: 'timeout', summary, error: '运行超时'};
      }

      if (!active && status !== null) {
        const withinGrace = !sawActive && nowMs < graceUntil;
        if (!withinGrace) {
          return {
            status: 'completed',
            summary: String(status?.summary || status?.text || ''),
            error: String(status?.failure || status?.error || '')
          };
        }
      }
      await sleep(pollInterval);
    }
  }

  function finishRun(ctx, terminal) {
    const {runId, bot, automation, triggerField} = ctx;
    const stamp = clock();
    const status = ['completed', 'failed', 'timeout', 'interrupted', 'skipped'].includes(terminal.status)
      ? terminal.status
      : 'failed';
    const summary = clipRunSummary(terminal.summary, RUN_SUMMARY_MAX);
    const error = terminal.error ? String(terminal.error).replace(/\s+/g, ' ').trim().slice(0, 500) : '';
    const record = {event: 'finished', runId, status, finishedAt: stamp, summary, error};
    if (terminal.reason) record.reason = terminal.reason;
    try {
      store.appendRunEvent(record);
    } catch (appendError) {
      log(`[bot] run=${runId} append finished failed: ${appendError?.message || appendError}`);
    }
    if (status !== 'skipped') {
      try {
        if (typeof store.setAutomationState === 'function') {
          store.setAutomationState(automation.id, {lastRunAt: stamp, lastRunId: runId});
        }
      } catch (updateError) {
        log(`[bot] run=${runId} update automation failed: ${updateError?.message || updateError}`);
      }
    }
    const startedAt = ctx.reservation?.startedAt || stamp;
    log(`[bot] run=${runId} automation=${automation.id} bot=${bot.id} trigger=${triggerField} status=${status}${record.reason ? ` reason=${record.reason}` : ''} took=${Math.max(0, stamp - startedAt)}ms`);
    const result = {
      ok: status === 'completed',
      status,
      runId,
      botId: bot.id,
      automationId: automation.id,
      automationName: automation.name,
      sessionId: ctx.reservation?.sessionId || '',
      turnId: ctx.reservation?.turnId || '',
      trigger: triggerField,
      finishedAt: stamp,
      summary,
      error,
      ...(record.reason ? {reason: record.reason} : {})
    };
    // 回合终态回调（M6：候选记忆提炼入队；仅自动触发路径，skipped 不进 finishRun）
    if (typeof onRunFinished === 'function') {
      try {
        const outcome = onRunFinished(result);
        if (outcome && typeof outcome.catch === 'function') outcome.catch(() => {});
      } catch {
        // 回调失败不影响 run 结果
      }
    }
    return result;
  }

  // 启动一次 run：门控 + 占位 + （后台）执行。返回 {runId, done} 或 skipped 结果。
  async function startRun(rawOpts = {}) {
    const opts = isPlainObject(rawOpts) ? rawOpts : {};
    const automation = resolveAutomation(opts);
    const isRunNow = opts.runNow === true || opts.trigger === 'manual' || opts.trigger === 'runNow';
    const triggerField = isRunNow ? 'manual' : String(opts.trigger || automation.kind || '');
    if (!isRunNow && !['schedule', 'once', 'event'].includes(triggerField)) {
      throw new BotRunError(400, 'invalid_request', '自动化触发类型无效');
    }
    const reminderKind = isRunNow ? 'runNow' : triggerField;
    const kind = automation.kind;
    const stamp = clock();

    // runId：调度触发按 automationId:slot 确定性派生（幂等防重复）；手动运行随机
    let runId = typeof opts.runId === 'string' && opts.runId.trim() ? opts.runId.trim() : '';
    const slotProvided = opts.slot !== undefined && opts.slot !== null && Number.isFinite(Number(opts.slot));
    if (!runId && !isRunNow && slotProvided) runId = deriveSlotRunId(automation.id, opts.slot);
    if (!runId) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = makeRandomRunId(stamp);
        if (typeof store.findRun !== 'function' || !store.findRun(candidate)) {
          runId = candidate;
          break;
        }
      }
      if (!runId) runId = `r-${stamp}-${randomHex4()}`;
    }

    const label = triggerLabelFor(triggerField, automation, opts.event);

    let bot = null;
    try {
      bot = store.getBot(automation.botId);
    } catch {
      if (isRunNow) throw new BotRunError(404, 'bot_not_found', 'Bot 不存在');
      return {ok: false, skipped: true, reason: 'inactive', recorded: false, runId: null};
    }

    // 1. active 门控（自动触发；立即运行忽略）
    if (!isRunNow && automation.active === false) {
      return {ok: false, skipped: true, reason: 'inactive', recorded: false, runId: null};
    }
    // 幂等：同 runId（automationId:slot 派生）已存在记录（含遗留 running/interrupted）→ 不重复执行
    if (typeof store.findRun === 'function' && store.findRun(runId)) {
      return {ok: false, skipped: true, duplicate: true, reason: 'duplicate', recorded: false, runId};
    }
    // 2. botMode 门控（自动触发；once 暂停不消耗、不写 skipped）
    if (!isRunNow && !isBotModeOn()) {
      if (kind === 'once') return {ok: false, skipped: true, reason: 'botmode', recorded: false, runId: null};
      return recordSkipped({automation, bot, triggerField, label, reason: 'botmode', runId});
    }
    // 3. paused 门控（仅拦自动唤醒；手动/语音/立即运行不受限）
    if (!isRunNow && bot.paused === true) {
      if (kind === 'once') return {ok: false, skipped: true, reason: 'paused', recorded: false, runId: null};
      return recordSkipped({automation, bot, triggerField, label, reason: 'paused', runId});
    }
    // 4. 并发：同 Bot 互斥 + 全局并发 ≤ 2（同步占位避免竞态）
    if (activeByBot.has(bot.id) || activeRuns.size >= Math.max(1, Number(globalConcurrency) || 2)) {
      if (isRunNow) throw new BotRunError(409, 'bot_busy', 'Bot 正在运行中，请稍后再试');
      return recordSkipped({automation, bot, triggerField, label, reason: 'busy', runId});
    }
    const reservation = {
      runId,
      botId: bot.id,
      automationId: automation.id,
      sessionId: '',
      turnId: '',
      startedAt: stamp,
      done: null
    };
    activeRuns.set(runId, reservation);
    activeByBot.set(bot.id, runId);
    const release = () => {
      activeRuns.delete(runId);
      if (activeByBot.get(bot.id) === runId) activeByBot.delete(bot.id);
    };

    try {
      // 4b. 目标会话忙（仅 runIn=home 且已有 home 会话；runIn=new 新建会话必不忙）
      if (automation.runIn !== 'new' && typeof store.homeSessionId === 'function') {
        const homeSid = store.homeSessionId(bot.id);
        if (homeSid) {
          let busy = false;
          try {
            busy = Boolean(await busyFn(homeSid, bot.id));
          } catch (error) {
            log(`[bot] run=${runId} busy-check failed: ${error?.message || error}`);
            busy = false;
          }
          if (busy) {
            release();
            if (isRunNow) throw new BotRunError(409, 'bot_busy', '目标会话正忙，请稍后再试');
            return recordSkipped({automation, bot, triggerField, label, reason: 'busy', runId});
          }
        }
      }
      // 5. 限额（仅自动触发且非 skipped 的 executed 自动 run 计数；runNow 不计）
      if (!isRunNow) {
        const dayStart = localDayStart(clock());
        const used = typeof store.countExecutedAutoRunsSince === 'function'
          ? Number(store.countExecutedAutoRunsSince(bot.id, dayStart)) || 0
          : 0;
        if (used >= Math.max(0, Number(dailyLimit) || 0)) {
          release();
          return recordSkipped({automation, bot, triggerField, label, reason: 'limit', runId});
        }
        if (triggerField === 'event' && typeof store.countRuleRunsSince === 'function') {
          const recent = Number(store.countRuleRunsSince(automation.id, clock() - ruleWindowMs)) || 0;
          if (recent >= Math.max(1, Number(ruleLimit) || 1)) {
            release();
            return recordSkipped({automation, bot, triggerField, label, reason: 'rule-limit', runId});
          }
        }
      }
    } catch (error) {
      release();
      throw error;
    }

    const ctx = {
      runId,
      bot,
      automation,
      triggerField,
      reminderKind,
      label,
      isRunNow,
      event: opts.event,
      slot: slotProvided ? Number(opts.slot) : null,
      reservation
    };
    const done = executeRun(ctx).catch((error) => {
      // executeRun 内已捕获全部异常；此处仅兜底，保证 done 永不 reject
      log(`[bot] run=${runId} unexpected error: ${error?.message || error}`);
      const message = String(error?.message || error).replace(/\s+/g, ' ').trim().slice(0, 500);
      try {
        store.appendRunEvent({event: 'finished', runId, status: 'failed', finishedAt: clock(), summary: '', error: message});
      } catch {
        // 忽略
      }
      return {
        ok: false,
        status: 'failed',
        runId,
        botId: bot.id,
        automationId: automation.id,
        automationName: automation.name,
        sessionId: reservation.sessionId,
        turnId: reservation.turnId,
        summary: '',
        error: message
      };
    }).finally(() => {
      release();
    });
    reservation.done = done;
    return {ok: true, runId, done};
  }

  // 完整执行一次自动化 run，等待终态后返回结果（调度器与测试使用）。
  async function runAutomation(opts = {}) {
    const started = await startRun(opts);
    if (!started.done) return started;
    const result = await started.done;
    return result;
  }

  // 启动 run 但立即返回 {runId, done}（路由「立即运行」用：拿到 runId 即响应，不等待终态）。
  async function startAutomation(opts = {}) {
    const started = await startRun(opts);
    if (!started.done) return {...started, done: Promise.resolve(started)};
    return {ok: true, runId: started.runId, done: started.done};
  }

  async function interruptRun(runId) {
    const id = String(runId || '').trim();
    const reservation = activeRuns.get(id);
    if (!reservation) return {interrupted: false, runId: id};
    cancelledRuns.add(id);
    try {
      if (interruptFn) {
        await interruptFn({sessionId: reservation.sessionId, turnId: reservation.turnId || ''});
      }
    } catch (error) {
      log(`[bot] run=${id} interrupt failed: ${error?.message || error}`);
    }
    return {interrupted: true, runId: id};
  }

  async function interruptBot(botId) {
    const id = String(botId || '').trim();
    const runId = activeByBot.get(id);
    if (!runId) return {interrupted: false, runId: null};
    const result = await interruptRun(runId);
    return {interrupted: result.interrupted, runId: result.runId, done: activeRuns.get(runId)?.done || null};
  }

  async function waitForIdle() {
    while (activeRuns.size) {
      const pending = [...activeRuns.values()].map((item) => item.done).filter(Boolean);
      if (!pending.length) break;
      await Promise.allSettled(pending);
    }
  }

  return {
    runAutomation,
    startAutomation,
    wakeBot: runAutomation,
    interruptRun,
    interruptBot,
    waitForIdle,
    isBotActive: (botId) => activeByBot.has(String(botId || '').trim()),
    activeForBot: (botId) => activeByBot.get(String(botId || '').trim()) || null,
    activeCount: () => activeRuns.size,
    activeRunIds: () => [...activeRuns.keys()]
  };
}
