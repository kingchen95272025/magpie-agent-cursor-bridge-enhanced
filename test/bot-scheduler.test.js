import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createBotStore} from '../control/bot-store.js';
import {createBotRunner} from '../control/bot-runner.js';
import {
  BOT_SCHEDULER_TICK_MS,
  ONCE_RETRY_MS,
  createBotScheduler
} from '../control/bot-scheduler.js';
import {nextRun as cronNextRun} from '../control/bot-cron.js';

const BASE = 1_700_000_000_000;

function makeFakeControl() {
  const state = {seq: 0, createCalls: [], titleCalls: []};
  const control = {
    async createSession({workspace} = {}) {
      state.seq += 1;
      const sessionId = `sess-${state.seq}`;
      state.createCalls.push({workspace});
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

function makeBase(t, options = {}) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-scheduler-cfg-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-scheduler-ws-'));
  t.after(() => {
    fs.rmSync(configDir, {recursive: true, force: true});
    fs.rmSync(workspace, {recursive: true, force: true});
  });
  let current = BASE;
  const fake = makeFakeControl();
  const store = createBotStore({configDir, control: fake.control, now: () => current});
  if (options.botMode !== false) writeBotMode(configDir, true, current);
  const bot = store.createBot({name: '值班', soul: '# 值班\n只读巡检', workspace: fs.realpathSync(workspace)});
  return {
    configDir,
    workspace,
    fake,
    store,
    bot,
    now: () => current,
    setNow: (value) => {
      current = value;
    },
    advance: (ms) => {
      current += ms;
    },
    writeBotMode: (enabled) => writeBotMode(configDir, enabled, current)
  };
}

function makeTimerSpy() {
  const state = {intervals: [], cleared: [], unrefCount: 0};
  const timers = {
    setInterval(fn, ms) {
      const handle = {
        id: state.intervals.length + 1,
        fn,
        ms,
        unref() {
          state.unrefCount += 1;
        }
      };
      state.intervals.push(handle);
      return handle;
    },
    clearInterval(handle) {
      state.cleared.push(handle);
    }
  };
  return {timers, state};
}

function makeFakeRunner() {
  const calls = [];
  const queue = [];
  const runner = {
    calls,
    queueResult(result) {
      queue.push(result);
      return runner;
    },
    async runAutomation(options) {
      calls.push({type: 'runAutomation', ...options});
      if (queue.length) {
        const next = queue.shift();
        return typeof next === 'function' ? await next(options) : next;
      }
      return {
        ok: true,
        status: 'completed',
        runId: `run-${calls.length}`,
        botId: options.automation?.botId || '',
        automationId: options.automation?.id || ''
      };
    },
    async startAutomation(options) {
      calls.push({type: 'startAutomation', ...options});
      return {ok: true, runId: `start-${calls.length}`, done: Promise.resolve({status: 'completed'})};
    },
    async waitForIdle() {},
    activeCount: () => 0
  };
  return runner;
}

function makeRealRunner(env, options = {}) {
  const sends = [];
  const interrupts = [];
  const state = {busy: options.busy === true};
  const runner = createBotRunner({
    store: env.store,
    send: async (payload, ctx) => {
      sends.push({payload, ctx});
      return {turnId: `t-${sends.length}`, deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'};
    },
    getRunStatus: async () => ({state: 'completed', summary: 'ok'}),
    isSessionBusy: async () => state.busy,
    getPendingInteractions: async () => false,
    getExtraContext: () => [],
    interrupt: async (args) => {
      interrupts.push(args);
      return {interrupted: true};
    },
    now: env.now,
    log: () => {}
  });
  return {runner, sends, interrupts, state};
}

function makeScheduler(env, runner, options = {}) {
  const timerSpy = options.timerSpy || makeTimerSpy();
  const scheduler = createBotScheduler({
    store: env.store,
    runner,
    now: env.now,
    botModeEnabled: options.botModeEnabled,
    log: () => {},
    tickMs: options.tickMs,
    onceRetryMs: options.onceRetryMs,
    timers: timerSpy.timers
  });
  return {scheduler, timerSpy};
}

async function drain(tickResult, scheduler) {
  if (tickResult && Array.isArray(tickResult.promises)) {
    await Promise.allSettled(tickResult.promises);
  }
  await scheduler.waitForIdle();
}

test('tick fires due schedule after persisting nextRunAt and skips not-due / inactive', async (t) => {
  const env = makeBase(t);
  const schedule = env.store.createAutomation(env.bot.id, {
    name: '巡检', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '巡检'
  });
  const inactive = env.store.createAutomation(env.bot.id, {
    name: '停用', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '巡检', active: false
  });
  const runner = makeFakeRunner();
  const {scheduler} = makeScheduler(env, runner);

  // 未到点：不触发
  await scheduler.tick();
  assert.equal(runner.calls.length, 0);

  // 到点：先落盘 nextRunAt，再调用 runner
  const slot = schedule.nextRunAt;
  env.setNow(slot);
  let nextAtWhenCalled = null;
  runner.queueResult((options) => {
    nextAtWhenCalled = env.store.getAutomation(options.automation.id).nextRunAt;
    return {ok: true, status: 'completed', runId: 'r-1', automationId: options.automation.id};
  });
  const result = await scheduler.tick();
  await drain(result, scheduler);
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].trigger, 'schedule');
  assert.equal(runner.calls[0].slot, slot);
  assert.equal(runner.calls[0].automation.id, schedule.id);
  assert.equal(nextAtWhenCalled, cronNextRun('0 9 * * *', slot, 'local'));
  assert.ok(nextAtWhenCalled > slot);
  assert.equal(env.store.getAutomation(schedule.id).nextRunAt, nextAtWhenCalled);
  assert.equal(env.store.getAutomation(inactive.id).active, false);
  assert.equal(result.fired.length, 1);
  assert.equal(result.fired[0].automationId, schedule.id);

  // 同一时刻再次 tick：nextRunAt 已推进，不再触发
  await scheduler.tick();
  assert.equal(runner.calls.length, 1);

  // active 但 nextRunAt 缺失的 schedule：只重排下一次，不补跑
  env.store.setAutomationState(schedule.id, {nextRunAt: null});
  env.advance(60_000);
  await scheduler.tick();
  assert.equal(runner.calls.length, 1);
  assert.equal(env.store.getAutomation(schedule.id).nextRunAt, cronNextRun('0 9 * * *', env.now(), 'local'));
});

test('botMode off: schedule skipped:botmode (no send) with nextRunAt advanced; once paused without consuming', async (t) => {
  const env = makeBase(t, {botMode: false});
  const schedule = env.store.createAutomation(env.bot.id, {
    name: '定时', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '巡检'
  });
  const once = env.store.createAutomation(env.bot.id, {
    name: '一次性', kind: 'once', trigger: {at: BASE + 3600_000}, prompt: '跑一次'
  });
  const {runner, sends} = makeRealRunner(env);
  const {scheduler} = makeScheduler(env, runner);

  // schedule 到点：记录 skipped:botmode 并推进 nextRunAt，不发送
  env.setNow(schedule.nextRunAt);
  const first = await scheduler.tick();
  await drain(first, scheduler);
  assert.equal(sends.length, 0);
  const runs = env.store.readRuns({automationId: schedule.id});
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'skipped');
  assert.equal(runs[0].reason, 'botmode');
  assert.ok(env.store.getAutomation(schedule.id).nextRunAt > env.now());

  // once 到点：暂停不消耗（不写 skipped、保留 active 与 nextRunAt）
  env.setNow(BASE + 3600_000);
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(env.store.readRuns({automationId: once.id}).length, 0);
  assert.equal(env.store.getAutomation(once.id).active, true);
  assert.equal(env.store.getAutomation(once.id).nextRunAt, BASE + 3600_000);

  // 开启 Bot 模式：once 在下次 tick 补跑一次，之后 active=false / nextRunAt=null
  env.writeBotMode(true);
  const resumed = await scheduler.tick();
  await drain(resumed, scheduler);
  assert.equal(sends.length, 1);
  assert.equal(env.store.readRuns({automationId: once.id})[0].status, 'completed');
  assert.equal(env.store.getAutomation(once.id).active, false);
  assert.equal(env.store.getAutomation(once.id).nextRunAt, null);
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(sends.length, 1);
});

test('paused Bot: schedule skipped:paused; once paused without consuming; unpause runs once', async (t) => {
  const env = makeBase(t);
  const schedule = env.store.createAutomation(env.bot.id, {
    name: '定时', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '巡检'
  });
  const once = env.store.createAutomation(env.bot.id, {
    name: '一次性', kind: 'once', trigger: {at: BASE + 3600_000}, prompt: '跑一次'
  });
  env.store.updateBot(env.bot.id, {paused: true});
  const {runner, sends} = makeRealRunner(env);
  const {scheduler} = makeScheduler(env, runner);

  env.setNow(schedule.nextRunAt);
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(sends.length, 0);
  const skipped = env.store.readRuns({automationId: schedule.id})[0];
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, 'paused');

  env.setNow(BASE + 3600_000);
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(env.store.readRuns({automationId: once.id}).length, 0);
  assert.equal(env.store.getAutomation(once.id).active, true);
  assert.equal(env.store.getAutomation(once.id).nextRunAt, BASE + 3600_000);

  env.store.updateBot(env.bot.id, {paused: false});
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(sends.length, 1);
  assert.equal(env.store.getAutomation(once.id).active, false);
  assert.equal(env.store.getAutomation(once.id).nextRunAt, null);
});

test('once busy/limit skips postpone retry, duplicate/missing deactivate, terminal deactivates', async (t) => {
  const env = makeBase(t);
  const runner = makeFakeRunner();
  const {scheduler} = makeScheduler(env, runner, {onceRetryMs: 60_000});
  assert.equal(ONCE_RETRY_MS, 60 * 1000);

  const once = env.store.createAutomation(env.bot.id, {
    name: '一次性', kind: 'once', trigger: {at: BASE + 1000}, prompt: '跑一次'
  });
  env.setNow(BASE + 1000);

  // busy → skipped 记一笔但保持 active，nextRunAt 顺延 1 分钟
  runner.queueResult({ok: false, skipped: true, reason: 'busy', runId: 'r-busy', recorded: true});
  const first = await scheduler.tick();
  await drain(first, scheduler);
  assert.equal(runner.calls.length, 1);
  let state = env.store.getAutomation(once.id);
  assert.equal(state.active, true);
  assert.equal(state.nextRunAt, env.now() + 60_000);

  // 重试时刻前不再触发
  await scheduler.tick();
  assert.equal(runner.calls.length, 1);

  // 到重试时刻：limit 仍 skip → 继续顺延
  env.setNow(state.nextRunAt);
  runner.queueResult({ok: false, skipped: true, reason: 'limit', runId: 'r-limit', recorded: true});
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(runner.calls.length, 2);
  state = env.store.getAutomation(once.id);
  assert.equal(state.active, true);
  assert.equal(state.nextRunAt, env.now() + 60_000);

  // 再到重试时刻：duplicate（同 slot 已执行过）→ 视为已执行，置 active=false
  env.setNow(state.nextRunAt);
  runner.queueResult({ok: false, skipped: true, duplicate: true, reason: 'duplicate', recorded: false, runId: 'r-dup'});
  await scheduler.tick();
  await scheduler.waitForIdle();
  state = env.store.getAutomation(once.id);
  assert.equal(state.active, false);
  assert.equal(state.nextRunAt, null);

  // failed / timeout 终态同样消耗 once
  const once2 = env.store.createAutomation(env.bot.id, {
    name: '一次性2', kind: 'once', trigger: {at: env.now() + 5000}, prompt: '跑一次'
  });
  env.setNow(once2.nextRunAt);
  runner.queueResult({ok: false, status: 'failed', runId: 'r-fail', error: 'boom'});
  await scheduler.tick();
  await scheduler.waitForIdle();
  const state2 = env.store.getAutomation(once2.id);
  assert.equal(state2.active, false);
  assert.equal(state2.nextRunAt, null);
});

test('once with real runner: pre-send busy keeps active and postpones; QUEUE delivery completes and deactivates', async (t) => {
  const env = makeBase(t);
  await env.store.ensureHome(env.bot.id); // 目标会话存在时 runner 才做发送前 busy 检查
  const {runner, sends, state} = makeRealRunner(env, {busy: false});
  const {scheduler} = makeScheduler(env, runner, {onceRetryMs: 60_000});
  const once = env.store.createAutomation(env.bot.id, {
    name: '一次性', kind: 'once', trigger: {at: BASE + 1000}, prompt: '跑一次'
  });
  env.setNow(BASE + 1000);

  // 发送前会话忙：不发送，记录 skipped:busy，once 保持 active 并顺延 nextRunAt
  state.busy = true;
  const first = await scheduler.tick();
  await drain(first, scheduler);
  assert.equal(sends.length, 0);
  const skippedRuns = env.store.readRuns({automationId: once.id});
  assert.equal(skippedRuns.length, 1);
  assert.equal(skippedRuns[0].status, 'skipped');
  assert.equal(skippedRuns[0].reason, 'busy');
  let current = env.store.getAutomation(once.id);
  assert.equal(current.active, true);
  assert.equal(current.nextRunAt, env.now() + 60_000);

  // 会话空闲后到重试时刻：发送返回 AGENT_HOST_SEND_DELIVERY_QUEUE（真实语义）仍 watch 到 completed → 消耗 once
  state.busy = false;
  env.setNow(current.nextRunAt);
  const second = await scheduler.tick();
  await drain(second, scheduler);
  assert.equal(sends.length, 1);
  const runs = env.store.readRuns({automationId: once.id});
  assert.equal(runs.length, 2);
  assert.equal(runs[0].status, 'completed');
  assert.equal(runs[0].deliveredAs, 'AGENT_HOST_SEND_DELIVERY_QUEUE');
  current = env.store.getAutomation(once.id);
  assert.equal(current.active, false);
  assert.equal(current.nextRunAt, null);

  // 消耗后不再触发
  env.advance(120_000);
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(sends.length, 1);
});

test('in-flight once is not fired twice across ticks (inFlight + runningTick guard)', async (t) => {
  const env = makeBase(t);
  const runner = makeFakeRunner();
  const {scheduler} = makeScheduler(env, runner);
  const once = env.store.createAutomation(env.bot.id, {
    name: '慢一次性', kind: 'once', trigger: {at: BASE + 1000}, prompt: '跑一次'
  });
  env.setNow(BASE + 1000);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  runner.queueResult(async () => {
    await gate;
    return {ok: true, status: 'completed', runId: 'r-slow', automationId: once.id};
  });

  const first = await scheduler.tick();
  assert.equal(runner.calls.length, 1);
  assert.equal(scheduler.inFlightCount(), 1);

  // 在途期间再次 tick（时间推进也无效）：不重复触发
  env.advance(60_000);
  const second = await scheduler.tick();
  assert.equal(runner.calls.length, 1);
  assert.equal(second.fired.length, 0);
  // 并发调用 tick：重入保护
  const [c1, c2] = await Promise.all([scheduler.tick(), scheduler.tick()]);
  assert.equal(runner.calls.length, 1);
  assert.equal((c1.fired?.length || 0) + (c2.fired?.length || 0), 0);

  release();
  await drain(first, scheduler);
  const state = env.store.getAutomation(once.id);
  assert.equal(state.active, false);
  assert.equal(state.nextRunAt, null);
  assert.equal(scheduler.inFlightCount(), 0);
});

test('start(): startup recovery (running→interrupted), missed schedule/once catch up once, unref timer, stop', async (t) => {
  const env = makeBase(t);
  const schedule = env.store.createAutomation(env.bot.id, {
    name: '每小时', kind: 'schedule', trigger: {cron: '0 * * * *'}, prompt: '巡检'
  });
  const once = env.store.createAutomation(env.bot.id, {
    name: '一次性', kind: 'once', trigger: {at: BASE + 3600_000}, prompt: '跑一次'
  });
  // 遗留 running run
  env.store.appendRunEvent({event: 'started', runId: 'r-leftover', botId: env.bot.id, automationId: schedule.id, trigger: 'schedule', startedAt: BASE});
  // 模拟桥接关机 5 小时后重启（错过多次 schedule 与一次 once）
  const oldScheduleNext = schedule.nextRunAt;
  env.setNow(oldScheduleNext + 5 * 3600_000 + 60_000);

  const runner = makeFakeRunner();
  const {scheduler, timerSpy} = makeScheduler(env, runner);
  const startResult = await scheduler.start();
  await drain(startResult, scheduler);

  // 启动恢复
  const leftover = env.store.findRun('r-leftover');
  assert.equal(leftover.status, 'interrupted');
  assert.equal(leftover.reason, 'startup');
  assert.equal(leftover.finishedAt, env.now());

  // 错过的 schedule 只补跑一次（不逐次补），之后 nextRunAt = 下一个整点
  const scheduleCalls = runner.calls.filter((call) => call.automation?.id === schedule.id);
  assert.equal(scheduleCalls.length, 1);
  assert.equal(scheduleCalls[0].trigger, 'schedule');
  assert.equal(scheduleCalls[0].slot, oldScheduleNext);
  const afterSchedule = env.store.getAutomation(schedule.id);
  assert.equal(afterSchedule.nextRunAt, cronNextRun('0 * * * *', env.now(), 'local'));
  assert.ok(afterSchedule.nextRunAt > env.now());

  // 错过的 once 补跑一次并消耗
  const onceCalls = runner.calls.filter((call) => call.automation?.id === once.id);
  assert.equal(onceCalls.length, 1);
  const afterOnce = env.store.getAutomation(once.id);
  assert.equal(afterOnce.active, false);
  assert.equal(afterOnce.nextRunAt, null);

  // 定时器：15s、unref；重复 start 幂等；stop 清理
  assert.equal(timerSpy.state.intervals.length, 1);
  assert.equal(timerSpy.state.intervals[0].ms, BOT_SCHEDULER_TICK_MS);
  assert.equal(timerSpy.state.unrefCount, 1);
  assert.equal(scheduler.isRunning(), true);
  const again = await scheduler.start();
  assert.equal(again.already, true);
  assert.equal(timerSpy.state.intervals.length, 1);
  scheduler.stop();
  assert.equal(timerSpy.state.cleared.length, 1);
  assert.equal(scheduler.isRunning(), false);
});

test('active false→true recomputes nextRunAt without catch-up; tick does not fire stale past slot', async (t) => {
  const env = makeBase(t);
  const auto = env.store.createAutomation(env.bot.id, {
    name: '暂停后恢复', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '巡检', active: false
  });
  env.setNow(auto.nextRunAt + 3 * 24 * 3600_000);
  const resumed = env.store.updateAutomation(auto.id, {active: true});
  assert.ok(resumed.nextRunAt > env.now());
  const runner = makeFakeRunner();
  const {scheduler} = makeScheduler(env, runner);
  await scheduler.tick();
  await scheduler.waitForIdle();
  assert.equal(runner.calls.length, 0);

  // PATCH 后调度器立即重排（retick 与 tick 等价）
  env.setNow(resumed.nextRunAt);
  const retick = await scheduler.retick();
  await drain(retick, scheduler);
  assert.equal(runner.calls.length, 1);
});

test('runNow bypasses botMode/active/paused gates and delegates startAutomation', async (t) => {
  // 真实 runner：门控全关仍执行
  const env = makeBase(t, {botMode: false});
  env.store.updateBot(env.bot.id, {paused: true});
  const auto = env.store.createAutomation(env.bot.id, {
    name: '停用规则', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '巡检', active: false
  });
  const {runner, sends} = makeRealRunner(env);
  const {scheduler} = makeScheduler(env, runner);
  const started = await scheduler.runNow(auto.id);
  assert.equal(started.ok, true);
  assert.match(started.runId, /^r-\d+-[0-9a-f]{4}$/);
  const result = await started.done;
  assert.equal(result.status, 'completed');
  assert.equal(sends.length, 1);
  assert.equal(env.store.findRun(started.runId).trigger, 'manual');

  // fake runner：委派 startAutomation({automation, runNow:true})
  const fakeRunner = makeFakeRunner();
  const fakeScheduler = makeScheduler(env, fakeRunner).scheduler;
  const fakeStarted = await fakeScheduler.runNow(auto.id);
  assert.equal(fakeStarted.runId, 'start-1');
  assert.equal(fakeRunner.calls[0].type, 'startAutomation');
  assert.equal(fakeRunner.calls[0].runNow, true);
  assert.equal(fakeRunner.calls[0].automation.id, auto.id);
});

test('dispatchEvent is reserved for event rules and ignores inactive/non-event rules', async (t) => {
  const env = makeBase(t);
  const eventRule = env.store.createAutomation(env.bot.id, {
    name: '事件规则', kind: 'event', trigger: {source: 'github', event: 'issue_opened'}, prompt: '分析'
  });
  const inactiveEvent = env.store.createAutomation(env.bot.id, {
    name: '停用事件', kind: 'event', trigger: {source: 'github', event: 'issue_opened'}, prompt: '分析', active: false
  });
  const schedule = env.store.createAutomation(env.bot.id, {
    name: '定时', kind: 'schedule', trigger: {cron: '0 9 * * *'}, prompt: '巡检'
  });
  const runner = makeFakeRunner();
  const {scheduler} = makeScheduler(env, runner);
  const event = {source: 'github', event: 'issue_opened', number: 7, title: 'bug'};

  const ok = await scheduler.dispatchEvent(eventRule.id, event);
  assert.equal(ok.status, 'completed');
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].trigger, 'event');
  assert.equal(runner.calls[0].event, event);

  const skipped = await scheduler.dispatchEvent(inactiveEvent.id, event);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'inactive');
  assert.equal(runner.calls.length, 1);

  const notEvent = await scheduler.dispatchEvent(schedule.id, event);
  assert.equal(notEvent.skipped, true);
  assert.equal(runner.calls.length, 1);

  const missing = await scheduler.dispatchEvent('a-missing', event);
  assert.equal(missing.skipped, true);
});

test('createBotScheduler requires store and runner', () => {
  assert.throws(() => createBotScheduler({}), /store/);
  assert.throws(() => createBotScheduler({store: {}}), /runner/);
});
