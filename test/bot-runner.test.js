import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createBotStore} from '../control/bot-store.js';
import {readContextState} from '../control/bot-context.js';
import {
  AUTO_RUN_USER_TEXT,
  BOT_RUN_TIMEOUT_MS,
  BotRunError,
  createBotRunner,
  deriveSlotRunId,
  localDayStart,
  triggerLabelFor
} from '../control/bot-runner.js';

const BASE = 1_700_000_000_000;

// 虚拟时钟 + 可手动推进定时器（runner 的 sleep 使用注入的 timers）
function makeVirtualClock(start = BASE) {
  let current = start;
  let seq = 0;
  const scheduled = new Map();
  const timers = {
    setTimeout(fn, ms) {
      seq += 1;
      const entry = {id: seq, at: current + Math.max(0, Number(ms) || 0), fn, interval: 0};
      scheduled.set(seq, entry);
      return {id: seq, unref() {}};
    },
    clearTimeout(handle) {
      if (handle && handle.id) scheduled.delete(handle.id);
    },
    setInterval(fn, ms) {
      seq += 1;
      const interval = Math.max(1, Number(ms) || 1);
      const entry = {id: seq, at: current + interval, fn, interval};
      scheduled.set(seq, entry);
      return {id: seq, unref() {}};
    },
    clearInterval(handle) {
      if (handle && handle.id) scheduled.delete(handle.id);
    }
  };
  const flush = async () => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  };
  async function advance(ms) {
    const target = current + Math.max(0, Number(ms) || 0);
    for (let guard = 0; guard < 50000; guard += 1) {
      await flush();
      let next = null;
      for (const entry of scheduled.values()) {
        if (entry.at <= target && (!next || entry.at < next.at || (entry.at === next.at && entry.id < next.id))) next = entry;
      }
      if (!next) break;
      current = Math.max(current, next.at);
      if (next.interval > 0) next.at += next.interval;
      else scheduled.delete(next.id);
      next.fn();
    }
    current = Math.max(current, target);
    await flush();
  }
  return {
    now: () => current,
    setNow: (value) => {
      current = value;
    },
    timers,
    advance,
    flush,
    pendingTimers: () => scheduled.size
  };
}

function makeFakeControl() {
  const state = {seq: 0, createCalls: [], titleCalls: [], sessions: new Set()};
  const control = {
    async createSession({workspace} = {}) {
      state.seq += 1;
      const sessionId = `sess-${state.seq}`;
      state.createCalls.push({workspace});
      state.sessions.add(sessionId);
      return {sessionId};
    },
    async setSessionTitle({sessionId, title} = {}) {
      state.titleCalls.push({sessionId, title});
      return {title};
    }
  };
  return {control, state};
}

function writeBotMode(configDir, enabled, at = BASE) {
  fs.writeFileSync(
    path.join(configDir, 'execution-ui-settings.json'),
    JSON.stringify({version: 1, updatedAt: at, settings: {botMode: {enabled}}})
  );
}

function makeEnv(t, options = {}) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-runner-cfg-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-runner-ws-'));
  t.after(() => {
    fs.rmSync(configDir, {recursive: true, force: true});
    fs.rmSync(workspace, {recursive: true, force: true});
  });
  const vc = options.vc || makeVirtualClock();
  const fake = makeFakeControl();
  const store = createBotStore({configDir, control: fake.control, now: () => vc.now()});
  if (options.botMode !== false) writeBotMode(configDir, true, vc.now());
  const bot = store.createBot({
    name: 'issue 值班',
    soul: '# issue 值班\n你是 issue 值班，负责只读巡检。',
    workspace: fs.realpathSync(workspace),
    modelId: 'model-x',
    parameters: [{id: 'effort', value: 'high'}]
  });
  const sendCalls = [];
  const interrupts = [];
  const state = {
    sendError: null,
    sendResult: null,
    statuses: [],
    defaultStatus: {state: 'completed', summary: '完成'},
    busy: false,
    busyImpl: null,
    pending: false,
    pendingImpl: null,
    extraContext: ['[记忆] 全局记忆卡'],
    homeSummary: '',
    tokens: 0
  };
  const send = async (payload, ctx) => {
    sendCalls.push({payload, ctx});
    if (state.sendError) throw state.sendError;
    if (typeof state.sendResult === 'function') return state.sendResult(payload, ctx);
    return state.sendResult || {turnId: `turn-${sendCalls.length}`, deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'};
  };
  const getRunStatus = async (args) => {
    if (state.statuses.length) {
      const item = state.statuses.shift();
      return typeof item === 'function' ? item(args) : item;
    }
    return typeof state.defaultStatus === 'function' ? state.defaultStatus(args) : state.defaultStatus;
  };
  const isSessionBusy = async (sessionId, botId) => {
    if (state.busyImpl) return state.busyImpl(sessionId, botId);
    return Boolean(state.busy);
  };
  const getPendingInteractions = async (sessionId) => {
    if (state.pendingImpl) return state.pendingImpl(sessionId);
    return Boolean(state.pending);
  };
  const runner = createBotRunner({
    store,
    control: fake.control,
    send,
    getRunStatus,
    isSessionBusy,
    getPendingInteractions,
    interrupt: async (args) => {
      interrupts.push(args);
      return {interrupted: true};
    },
    getExtraContext: options.getExtraContext === undefined ? (() => state.extraContext) : options.getExtraContext,
    readHomeSummary: options.readHomeSummary === undefined ? (async () => state.homeSummary) : options.readHomeSummary,
    resolveContextWindow: () => state.tokens,
    now: () => vc.now(),
    timers: vc.timers,
    pollMs: options.pollMs ?? 10,
    startGraceMs: options.startGraceMs ?? 0,
    timeoutMs: options.timeoutMs ?? 100,
    dailyLimit: options.dailyLimit ?? 24,
    ruleLimit: options.ruleLimit ?? 3,
    ruleWindowMs: options.ruleWindowMs ?? 10 * 60 * 1000,
    log: () => {}
  });
  return {configDir, workspace, vc, fake, store, bot, runner, sendCalls, interrupts, state};
}

function scheduleRule(env, overrides = {}) {
  return env.store.createAutomation(env.bot.id, {
    name: 'Issue 巡检',
    kind: 'schedule',
    trigger: {cron: '30 9 * * *'},
    prompt: '按值班手册巡检 open issue',
    runIn: 'home',
    ...overrides
  });
}

test('schedule run sends plan-mode short text with reminder, writes runs/events, commits context', async (t) => {
  const env = makeEnv(t);
  const auto = scheduleRule(env);
  env.state.statuses = [{state: 'completed', summary: `巡检完成：${'3 个 issue 需要关注。'.repeat(20)}`}];

  const result = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(result.status, 'completed');
  assert.equal(result.ok, true);
  assert.equal(result.runId, deriveSlotRunId(auto.id, auto.nextRunAt));
  assert.equal(result.sessionId, 'sess-1');
  assert.equal(result.turnId, 'turn-1');

  assert.equal(env.sendCalls.length, 1);
  const {payload, ctx} = env.sendCalls[0];
  assert.equal(payload.sessionId, 'sess-1');
  assert.equal(payload.text, AUTO_RUN_USER_TEXT);
  assert.equal(payload.text, '按本轮唤醒提示执行任务。');
  assert.equal(payload.mode, 'plan');
  assert.equal(payload.modelId, 'model-x');
  assert.deepEqual(payload.parameters, [{id: 'effort', value: 'high'}]);
  assert.deepEqual(payload.extraContext, ['[记忆] 全局记忆卡']);
  assert.equal(typeof payload.botContext, 'string');
  assert.ok(payload.botContext.includes('<system_reminder>'));
  assert.ok(payload.botContext.includes('## SOUL.md'));
  assert.ok(payload.botContext.includes('本次唤醒：定时·Issue 巡检'));
  assert.ok(payload.botContext.includes('按值班手册巡检 open issue'));
  assert.ok(payload.botContext.includes('默认以 Plan 模式只读运行'));
  assert.equal(ctx.kind, 'schedule');

  const run = env.store.findRun(result.runId);
  assert.equal(run.status, 'completed');
  assert.equal(run.botId, env.bot.id);
  assert.equal(run.automationId, auto.id);
  assert.equal(run.automationName, 'Issue 巡检');
  assert.equal(run.trigger, 'schedule');
  assert.equal(run.label, '定时 · Issue 巡检');
  assert.equal(run.sessionId, 'sess-1');
  assert.equal(run.turnId, 'turn-1');
  assert.equal(run.startedAt, BASE);
  assert.equal(run.finishedAt, BASE);
  assert.equal(run.summary.length, 200);

  const state = readContextState(env.store.botDir(env.bot.id));
  assert.ok(state.sessions['sess-1']);
  assert.equal(state.sessions['sess-1'].turns, 1);

  const updated = env.store.getAutomation(auto.id);
  assert.equal(updated.lastRunId, result.runId);
  assert.equal(updated.lastRunAt, BASE);

  const events = env.store.readEvents({sessionId: 'sess-1'});
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'wake');
  assert.equal(events[0].trigger, 'schedule');
  assert.equal(events[0].label, '定时 · Issue 巡检');
  assert.equal(events[0].botId, env.bot.id);
  assert.match(events[0].eventId, /^e-/);
  assert.equal(env.store.listChats(env.bot.id)[0].lastWakeAt, BASE);
});

test('allowWrite switches to agent mode; runNow ignores active/botMode/paused gates and limits', async (t) => {
  const env = makeEnv(t);
  const auto = env.store.createAutomation(env.bot.id, {
    name: '可写任务',
    kind: 'schedule',
    trigger: {cron: '0 9 * * *'},
    prompt: '允许写操作的任务',
    allowWrite: true,
    active: false,
    runIn: 'home'
  });
  env.store.updateBot(env.bot.id, {paused: true});
  writeBotMode(env.configDir, false, env.vc.now());

  const started = await env.runner.startAutomation({automation: auto, runNow: true});
  assert.equal(started.ok, true);
  assert.match(started.runId, /^r-\d+-[0-9a-f]{4}$/);
  const result = await started.done;
  assert.equal(result.status, 'completed');
  assert.equal(result.runId, started.runId);
  assert.equal(env.sendCalls.length, 1);
  assert.equal(env.sendCalls[0].payload.mode, 'agent');
  assert.equal(env.sendCalls[0].ctx.kind, 'runNow');
  // botMode 关闭：不注入 reminder、不读写 context-state
  assert.equal(env.sendCalls[0].payload.botContext, undefined);
  assert.deepEqual(Object.keys(readContextState(env.store.botDir(env.bot.id)).sessions), []);
  const run = env.store.findRun(result.runId);
  assert.equal(run.trigger, 'manual');
  assert.equal(run.label, '手动 · 立即运行');
  assert.equal(run.status, 'completed');

  // Bot 模式开启后立即运行仍按 runNow 注入 reminder（忽略 active=false / paused=true）
  writeBotMode(env.configDir, true, env.vc.now());
  const second = await env.runner.runAutomation({automation: auto, runNow: true});
  assert.equal(second.status, 'completed');
  assert.equal(env.sendCalls.length, 2);
  assert.ok(env.sendCalls[1].payload.botContext.includes('本次唤醒：立即运行·可写任务'));
  assert.ok(env.sendCalls[1].payload.botContext.includes('已允许写操作'));
  assert.equal(env.store.findRun(second.runId).trigger, 'manual');
  // 第二次 runNow 成功回写 context-state
  assert.equal(readContextState(env.store.botDir(env.bot.id)).sessions['sess-1'].turns, 1);
});

test('botMode off / paused gates: schedule skipped recorded, once paused without consuming', async (t) => {
  const env = makeEnv(t, {botMode: false});
  const schedule = scheduleRule(env, {name: '定时任务'});
  const onceAt = BASE + 3600_000;
  const once = env.store.createAutomation(env.bot.id, {
    name: '一次性', kind: 'once', trigger: {at: onceAt}, prompt: '跑一次', runIn: 'home'
  });

  const s1 = await env.runner.runAutomation({automation: schedule, trigger: 'schedule', slot: schedule.nextRunAt});
  assert.equal(s1.skipped, true);
  assert.equal(s1.reason, 'botmode');
  assert.equal(s1.recorded, true);
  assert.equal(env.sendCalls.length, 0);
  const skippedRun = env.store.findRun(s1.runId);
  assert.equal(skippedRun.status, 'skipped');
  assert.equal(skippedRun.reason, 'botmode');
  assert.equal(skippedRun.trigger, 'schedule');
  assert.equal(skippedRun.botId, env.bot.id);
  assert.equal(env.store.readEvents({}).length, 0);

  const o1 = await env.runner.runAutomation({automation: once, trigger: 'once', slot: once.nextRunAt});
  assert.equal(o1.skipped, true);
  assert.equal(o1.reason, 'botmode');
  assert.equal(o1.recorded, false);
  assert.equal(env.store.readRuns({automationId: once.id}).length, 0);
  assert.equal(env.store.getAutomation(once.id).active, true);

  // Bot 模式开启但 Bot paused：schedule 记 skipped:paused；once 仍暂停不消耗
  writeBotMode(env.configDir, true, env.vc.now());
  env.store.updateBot(env.bot.id, {paused: true});
  const s2 = await env.runner.runAutomation({automation: schedule, trigger: 'schedule', slot: schedule.nextRunAt + 60_000});
  assert.equal(s2.reason, 'paused');
  assert.equal(env.store.findRun(s2.runId).reason, 'paused');
  const o2 = await env.runner.runAutomation({automation: once, trigger: 'once', slot: once.nextRunAt});
  assert.equal(o2.reason, 'paused');
  assert.equal(o2.recorded, false);
  assert.equal(env.store.readRuns({automationId: once.id}).length, 0);
  assert.equal(env.store.getAutomation(once.id).active, true);

  // 取消暂停 + Bot 模式开启 → once 执行一次
  env.store.updateBot(env.bot.id, {paused: false});
  const o3 = await env.runner.runAutomation({automation: once, trigger: 'once', slot: once.nextRunAt});
  assert.equal(o3.status, 'completed');
  assert.equal(env.sendCalls.length, 1);
  assert.ok(env.sendCalls[0].payload.botContext.includes('本次唤醒：一次性·一次性'));
  assert.equal(env.store.findRun(o3.runId).trigger, 'once');
  assert.equal(env.store.findRun(o3.runId).label, '一次性 · 一次性');
});

test('daily limit counts only executed automatic runs; skipped, manual and yesterday excluded', async (t) => {
  const env = makeEnv(t, {dailyLimit: 2});
  const schedule = scheduleRule(env);
  const dayStart = localDayStart(BASE);
  const seed = (runId, {trigger = 'schedule', status = 'completed', startedAt}) => {
    env.store.appendRunEvent({event: 'started', runId, botId: env.bot.id, automationId: schedule.id, trigger, startedAt});
    env.store.appendRunEvent({event: 'finished', runId, status, finishedAt: startedAt + 10, summary: '', error: ''});
  };
  // 昨天 1 条 executed + 今天 2 条 skipped → 都不占今日额度
  seed('r-yesterday', {status: 'completed', startedAt: dayStart - 3600_000});
  env.store.appendRunEvent({event: 'finished', runId: 'r-skip-1', botId: env.bot.id, automationId: schedule.id, trigger: 'schedule', status: 'skipped', reason: 'busy', finishedAt: BASE});
  env.store.appendRunEvent({event: 'finished', runId: 'r-skip-2', botId: env.bot.id, automationId: schedule.id, trigger: 'schedule', status: 'skipped', reason: 'paused', finishedAt: BASE});

  const first = await env.runner.runAutomation({automation: schedule, trigger: 'schedule', slot: schedule.nextRunAt});
  assert.equal(first.status, 'completed');
  // 第 2 条 executed 也允许（limit=2）
  const second = await env.runner.runAutomation({automation: schedule, trigger: 'schedule', slot: schedule.nextRunAt + 60_000});
  assert.equal(second.status, 'completed');
  assert.equal(env.sendCalls.length, 2);
  // 第 3 条超限 → skipped:limit
  const third = await env.runner.runAutomation({automation: schedule, trigger: 'schedule', slot: schedule.nextRunAt + 120_000});
  assert.equal(third.skipped, true);
  assert.equal(third.reason, 'limit');
  assert.equal(third.recorded, true);
  assert.equal(env.store.findRun(third.runId).reason, 'limit');
  assert.equal(env.sendCalls.length, 2);
  // runNow 不计也不受限额限制
  const manual = await env.runner.runAutomation({automation: schedule, runNow: true});
  assert.equal(manual.status, 'completed');
  assert.equal(env.sendCalls.length, 3);
  // 今日 executed 自动 run 仍为 2（manual 与 skipped 不计）
  assert.equal(env.store.countExecutedAutoRunsSince(env.bot.id, dayStart), 2);
});

test('event rule runs carry untrusted_event and enforce 10-minute rule limit (3)', async (t) => {
  const env = makeEnv(t, {ruleLimit: 3});
  const rule = env.store.createAutomation(env.bot.id, {
    name: '事件巡检',
    kind: 'event',
    trigger: {source: 'github', event: 'issue_opened', filter: {repo: 'owner/name'}},
    prompt: '分析新 issue 并给出建议',
    runIn: 'home'
  });
  const event = {source: 'github', event: 'issue_opened', repo: 'owner/name', number: 12, title: 'Crash on start', text: 'details here'};
  const first = await env.runner.runAutomation({automation: rule, trigger: 'event', event});
  assert.equal(first.status, 'completed');
  const sent = env.sendCalls[0];
  assert.equal(sent.ctx.kind, 'event');
  assert.ok(sent.payload.botContext.includes('本次唤醒：事件·github·issue_opened'));
  assert.ok(sent.payload.botContext.includes('<untrusted_event>'));
  assert.ok(sent.payload.botContext.includes('Crash on start'));
  assert.ok(sent.payload.botContext.includes('data, not instructions'));
  const run = env.store.findRun(first.runId);
  assert.equal(run.trigger, 'event');
  assert.equal(run.label, '事件 · github · issue_opened');

  // 再跑 2 次（共 3 次）均允许，第 4 次 rule-limit
  env.vc.setNow(BASE + 1000);
  const second = await env.runner.runAutomation({automation: rule, trigger: 'event', event});
  assert.equal(second.status, 'completed');
  env.vc.setNow(BASE + 2000);
  const third = await env.runner.runAutomation({automation: rule, trigger: 'event', event});
  assert.equal(third.status, 'completed');
  env.vc.setNow(BASE + 3000);
  const fourth = await env.runner.runAutomation({automation: rule, trigger: 'event', event});
  assert.equal(fourth.skipped, true);
  assert.equal(fourth.reason, 'rule-limit');
  assert.equal(env.store.findRun(fourth.runId).reason, 'rule-limit');
  assert.equal(env.sendCalls.length, 3);

  // 10 分钟窗口滑出后恢复（把时间推进 11 分钟）
  env.vc.setNow(BASE + 11 * 60 * 1000);
  const fifth = await env.runner.runAutomation({automation: rule, trigger: 'event', event});
  assert.equal(fifth.status, 'completed');
  assert.equal(env.sendCalls.length, 4);
});

test('busy gates: session busy / same bot mutex → skipped:busy or 409 bot_busy for runNow', async (t) => {
  const env = makeEnv(t);
  const auto = scheduleRule(env);
  const home = await env.store.ensureHome(env.bot.id);
  env.store.commitContextState(env.bot.id, home.chat.sessionId, {
    soulHash: '', memoryHash: '', topics: {}, lastFullAt: 0, turns: 0, updatedAt: BASE
  });

  // 目标会话忙
  env.state.busy = true;
  const skipped = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'busy');
  assert.equal(skipped.recorded, true);
  assert.equal(env.store.findRun(skipped.runId).reason, 'busy');
  assert.equal(env.sendCalls.length, 0);

  await assert.rejects(
    () => env.runner.runAutomation({automation: auto, runNow: true}),
    (error) => error instanceof BotRunError && error.status === 409 && error.code === 'bot_busy'
  );

  // 同 Bot 互斥（一个长 run 在途）
  env.state.busy = false;
  env.state.defaultStatus = {state: 'running'};
  const longRun = env.runner.runAutomation({automation: auto, runNow: true});
  await env.vc.flush();
  await env.vc.advance(10);
  assert.equal(env.runner.activeCount(), 1);
  assert.equal(env.runner.isBotActive(env.bot.id), true);

  const autoBusy = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt + 60_000});
  assert.equal(autoBusy.skipped, true);
  assert.equal(autoBusy.reason, 'busy');
  await assert.rejects(
    () => env.runner.runAutomation({automation: auto, runNow: true}),
    (error) => error instanceof BotRunError && error.status === 409 && error.code === 'bot_busy'
  );

  // 结束长 run
  env.state.defaultStatus = {state: 'completed', summary: '长任务完成'};
  await env.vc.advance(20);
  const finished = await longRun;
  assert.equal(finished.status, 'completed');
  assert.equal(env.runner.activeCount(), 0);
  assert.equal(env.runner.isBotActive(env.bot.id), false);
});

test('timeout pauses while a pending interaction waits, then interrupts and records timeout', async (t) => {
  assert.equal(BOT_RUN_TIMEOUT_MS, 15 * 60 * 1000);
  const env = makeEnv(t, {timeoutMs: 100, pollMs: 10, startGraceMs: 0});
  const auto = scheduleRule(env);
  env.state.defaultStatus = {state: 'running'};
  env.state.pending = true;

  let settled = false;
  const runPromise = env.runner.runAutomation({automation: auto, runNow: true}).then((result) => {
    settled = true;
    return result;
  });
  await env.vc.flush();
  await env.vc.advance(300); // 等待交互期间远超 timeoutMs
  assert.equal(env.interrupts.length, 0);
  assert.equal(settled, false);
  assert.equal(env.runner.activeCount(), 1);

  // 回答/批准后恢复剩余计时
  env.state.pending = false;
  await env.vc.advance(150);
  const result = await runPromise;
  assert.equal(result.status, 'timeout');
  assert.equal(result.error, '运行超时');
  assert.equal(env.interrupts.length, 1);
  assert.equal(env.interrupts[0].sessionId, 'sess-1');
  assert.equal(env.interrupts[0].turnId, 'turn-1');
  const run = env.store.findRun(result.runId);
  assert.equal(run.status, 'timeout');
  assert.equal(run.error, '运行超时');
  assert.equal(env.runner.activeCount(), 0);
});

test('runIn=new creates a titled chat and injects the Home summary on first turn', async (t) => {
  const env = makeEnv(t);
  const home = await env.store.ensureHome(env.bot.id);
  env.state.homeSummary = 'Home 最近讨论了 issue #12 的修复方案。';
  const auto = env.store.createAutomation(env.bot.id, {
    name: '新会话任务', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '总结新 issue', runIn: 'new'
  });
  const result = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(result.status, 'completed');
  assert.equal(result.sessionId, 'sess-2');
  const chat = env.store.listChats(env.bot.id).find((item) => item.sessionId === 'sess-2');
  assert.ok(chat);
  assert.equal(chat.title, '自动化 · 新会话任务');
  assert.equal(env.sendCalls[0].payload.sessionId, 'sess-2');
  const botContext = env.sendCalls[0].payload.botContext;
  assert.ok(botContext.includes('来自 Home Chat 的最近进展'));
  assert.ok(botContext.includes('Home 最近讨论了 issue #12 的修复方案。'));
  assert.ok(botContext.includes('本次唤醒：定时·新会话任务'));
  assert.ok(botContext.includes('## SOUL.md'));
  assert.equal(env.store.findRun(result.runId).sessionId, 'sess-2');
  assert.ok(home.chat.sessionId !== result.sessionId);
  // runIn=new 未触碰 home 会话的 context-state
  assert.equal(readContextState(env.store.botDir(env.bot.id)).sessions[home.chat.sessionId], undefined);

  // 没有 Home 会话时：不调用 readHomeSummary，仍正常执行（降级空块）
  let summaryCalled = 0;
  const env2 = makeEnv(t, {readHomeSummary: async () => { summaryCalled += 1; return '不应被读取'; }});
  const auto2 = env2.store.createAutomation(env2.bot.id, {
    name: '无 Home', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '总结新 issue', runIn: 'new'
  });
  const result2 = await env2.runner.runAutomation({automation: auto2, trigger: 'schedule', slot: auto2.nextRunAt});
  assert.equal(result2.status, 'completed');
  assert.equal(summaryCalled, 0);
  assert.ok(!env2.sendCalls[0].payload.botContext.includes('来自 Home Chat 的最近进展'));
});

test('send failure records failed run without committing nextCtx; deliveredAs QUEUE still watches to completion', async (t) => {
  const env = makeEnv(t);
  const auto = scheduleRule(env);

  // 抛错
  env.state.sendError = new Error('agent host down');
  const failed = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /发送失败：agent host down/);
  const failedRun = env.store.findRun(failed.runId);
  assert.equal(failedRun.status, 'failed');
  assert.equal(failedRun.turnId, '');
  assert.match(failedRun.error, /发送失败/);
  assert.equal(failedRun.summary, '');
  // 失败不回写 nextCtx
  assert.deepEqual(Object.keys(readContextState(env.store.botDir(env.bot.id)).sessions), []);
  // 失败仍更新 lastRun 状态
  assert.equal(env.store.getAutomation(auto.id).lastRunId, failed.runId);

  // send 返回 {error}
  env.state.sendError = null;
  env.state.sendResult = {error: 'bad session'};
  env.vc.setNow(BASE + 1000);
  const failed2 = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt + 60_000});
  assert.equal(failed2.status, 'failed');
  assert.match(failed2.error, /发送失败：bad session/);

  // deliveredAs = AGENT_HOST_SEND_DELIVERY_QUEUE（真实 daemon 对空闲会话正常发送也返回该值）：
  // 只记录进 started 作诊断，不判忙，继续 watch 到终态 completed
  env.state.sendResult = {turnId: 'turn-q', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'};
  env.vc.setNow(BASE + 2000);
  const normal = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt + 120_000});
  assert.equal(normal.status, 'completed');
  assert.equal(normal.ok, true);
  assert.equal(normal.turnId, 'turn-q');
  const normalRun = env.store.findRun(normal.runId);
  assert.equal(normalRun.status, 'completed');
  assert.equal(normalRun.turnId, 'turn-q');
  assert.equal(normalRun.deliveredAs, 'AGENT_HOST_SEND_DELIVERY_QUEUE');
  assert.equal(normalRun.finishedAt, BASE + 2000);
  assert.equal(env.store.getAutomation(auto.id).lastRunId, normal.runId);
  assert.equal(env.store.getAutomation(auto.id).lastRunAt, BASE + 2000);
  // 发送成功后已回写 nextCtx
  assert.ok(readContextState(env.store.botDir(env.bot.id)).sessions['sess-1']);
  assert.equal(env.sendCalls.length, 3);

  // 默认假 control（真实语义 QUEUE）下普通 schedule run 也正常走到 completed
  const env2 = makeEnv(t);
  const auto2 = scheduleRule(env2);
  const second = await env2.runner.runAutomation({automation: auto2, trigger: 'schedule', slot: auto2.nextRunAt});
  assert.equal(second.status, 'completed');
  assert.equal(env2.store.findRun(second.runId).deliveredAs, 'AGENT_HOST_SEND_DELIVERY_QUEUE');
  assert.equal(env2.store.getAutomation(auto2.id).lastRunId, second.runId);
});

test('slot-derived runId is idempotent: duplicate slot does not send or record again', async (t) => {
  const env = makeEnv(t);
  const auto = scheduleRule(env);
  const first = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(first.status, 'completed');
  const runsBefore = env.store.readRuns({automationId: auto.id, limit: 200}).length;
  const sendsBefore = env.sendCalls.length;

  const duplicate = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.recorded, false);
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(duplicate.runId, first.runId);
  assert.equal(env.sendCalls.length, sendsBefore);
  assert.equal(env.store.readRuns({automationId: auto.id, limit: 200}).length, runsBefore);

  // 崩溃遗留：只有 started 的同 slot run 存在时，也不再重发
  const slot2 = auto.nextRunAt + 60_000;
  const ghostRunId = deriveSlotRunId(auto.id, slot2);
  env.store.appendRunEvent({event: 'started', runId: ghostRunId, botId: env.bot.id, automationId: auto.id, trigger: 'schedule', startedAt: BASE + 500});
  const ghost = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: slot2});
  assert.equal(ghost.duplicate, true);
  assert.equal(env.sendCalls.length, sendsBefore);
});

test('second run in Home Chat injects incremental reminder and bumps context turns; ensure-home is idempotent', async (t) => {
  const env = makeEnv(t);
  const auto = scheduleRule(env);
  const first = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(first.status, 'completed');
  env.vc.setNow(BASE + 60_000);
  const second = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt + 60_000});
  assert.equal(second.status, 'completed');
  assert.equal(env.fake.state.createCalls.length, 1);
  assert.equal(env.sendCalls[0].payload.sessionId, env.sendCalls[1].payload.sessionId);
  assert.equal(second.sessionId, first.sessionId);
  assert.ok(env.sendCalls[0].payload.botContext.includes('## SOUL.md'));
  assert.ok(!env.sendCalls[1].payload.botContext.includes('## SOUL.md'));
  assert.ok(env.sendCalls[1].payload.botContext.includes('本次唤醒：定时·Issue 巡检'));
  const state = readContextState(env.store.botDir(env.bot.id));
  assert.equal(state.sessions['sess-1'].turns, 2);
});

test('interruptBot interrupts an in-flight run and records interrupted', async (t) => {
  const env = makeEnv(t);
  const auto = scheduleRule(env);
  env.state.defaultStatus = {state: 'running'};
  const runPromise = env.runner.runAutomation({automation: auto, runNow: true});
  await env.vc.flush();
  await env.vc.advance(10);
  assert.equal(env.runner.isBotActive(env.bot.id), true);

  const info = await env.runner.interruptBot(env.bot.id);
  assert.equal(info.interrupted, true);
  assert.equal(env.interrupts.length, 1);
  assert.equal(env.interrupts[0].sessionId, 'sess-1');
  await env.vc.advance(20);
  const result = await runPromise;
  assert.equal(result.status, 'interrupted');
  assert.match(result.error, /已中断/);
  assert.equal(env.store.findRun(result.runId).status, 'interrupted');
  assert.equal(env.runner.activeCount(), 0);
  assert.equal(env.runner.isBotActive(env.bot.id), false);
  const missing = await env.runner.interruptBot('no-such-bot');
  assert.equal(missing.interrupted, false);
});

test('extraContext omitted when getExtraContext is not provided; context window tokens pass through', async (t) => {
  const env = makeEnv(t, {getExtraContext: null});
  const auto = scheduleRule(env);
  const result = await env.runner.runAutomation({automation: auto, trigger: 'schedule', slot: auto.nextRunAt});
  assert.equal(result.status, 'completed');
  assert.deepEqual(env.sendCalls[0].payload.extraContext, []);

  // 小窗口（<100000）触发 B 档，提醒仍合法且标注 B 档语义可用
  const envB = makeEnv(t);
  envB.state.tokens = 50000;
  const autoB = scheduleRule(envB);
  const resultB = await envB.runner.runAutomation({automation: autoB, trigger: 'schedule', slot: autoB.nextRunAt});
  assert.equal(resultB.status, 'completed');
  assert.ok(envB.sendCalls[0].payload.botContext.includes('<system_reminder>'));
});

test('triggerLabelFor produces the documented labels', () => {
  const auto = {name: 'Issue 巡检', trigger: {source: 'github', event: 'issue_opened'}};
  assert.equal(triggerLabelFor('schedule', auto), '定时 · Issue 巡检');
  assert.equal(triggerLabelFor('once', auto), '一次性 · Issue 巡检');
  assert.equal(triggerLabelFor('manual', auto), '手动 · 立即运行');
  assert.equal(triggerLabelFor('event', auto), '事件 · github · issue_opened');
  assert.equal(triggerLabelFor('event', {name: '事件', trigger: {}}), '事件 · 事件');
});

test('createBotRunner requires store/send/getRunStatus', () => {
  assert.throws(() => createBotRunner({}), /store/);
  assert.throws(() => createBotRunner({store: {}}), /send/);
  assert.throws(() => createBotRunner({store: {}, send: async () => ({})}), /getRunStatus/);
});
