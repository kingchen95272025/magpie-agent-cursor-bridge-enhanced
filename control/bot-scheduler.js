// Bot 自动化调度器（M2；设计 §5.5 / §7.2 / §8.1）。
//
// 生命周期：createBotScheduler({store, runner, ...}) → start()（启动恢复 + 立即 tick + 15s 定时器）
// → stop()。每次 tick 读取磁盘上的 automations.json（磁盘为唯一事实源）：
//   - 到点（active 且 nextRunAt <= now）的 schedule / once 进入运行；
//   - 先落盘新的 nextRunAt 再调用 runner（崩溃最多漏一次、不重复）；
//   - once 的 botMode 关闭 / Bot paused → 暂停（保留 active 与 nextRunAt，不写 skipped）；
//   - once 忙 / 限额 → 不消耗（active 保持、nextRunAt 顺延 +onceRetryMs）；
//   - once 真正执行（拿到终态）后才置 active=false、nextRunAt=null；duplicate 视为已执行；
//   - schedule 的 skipped（botMode / paused / busy / limit）由 runner 记录并已提前推进 nextRunAt；
//   - 启动恢复：遗留 running → interrupted(startup)；关机期间错过的 schedule/once 只补跑一次。
//
// 事件规则（kind:'event'）不在 tick 内：dispatchEvent(ruleId, event) 作为 M4 的派发入口预留，
// 10 分钟 3 次限频与 Bot 模式门控由 runner 统一判定（store.countRuleRunsSince 计数）。

import {nextRun as cronNextRun} from './bot-cron.js';

export const BOT_SCHEDULER_TICK_MS = 15 * 1000;
export const ONCE_RETRY_MS = 60 * 1000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function createBotScheduler({
  store,
  runner,
  now = () => Date.now(),
  botModeEnabled = null,
  log = () => {},
  tickMs = BOT_SCHEDULER_TICK_MS,
  onceRetryMs = ONCE_RETRY_MS,
  timers = null
} = {}) {
  if (!store || typeof store !== 'object') throw new Error('createBotScheduler 需要注入 store');
  if (!runner || typeof runner.runAutomation !== 'function') {
    throw new Error('createBotScheduler 需要注入 runner（runAutomation）');
  }
  const clock = () => {
    const value = typeof now === 'function' ? Number(now()) : Number(now);
    return Number.isFinite(value) ? value : Date.now();
  };
  const intervalTimers = timers || {setInterval, clearInterval};
  const tickInterval = Math.max(1000, Number(tickMs) || BOT_SCHEDULER_TICK_MS);
  const retryDelay = Math.max(1000, Number(onceRetryMs) || ONCE_RETRY_MS);

  let started = false;
  let runningTick = false;
  let intervalHandle = null;
  const inFlight = new Map(); // automationId → promise（once 在途期间避免重复触发）

  function isBotModeOn() {
    try {
      if (typeof botModeEnabled === 'function') return botModeEnabled() === true;
      if (typeof botModeEnabled === 'boolean') return botModeEnabled;
      return typeof store.botModeEnabled === 'function' ? store.botModeEnabled() === true : true;
    } catch {
      return false;
    }
  }

  function safeGetBot(botId) {
    try {
      return store.getBot(botId);
    } catch {
      return null;
    }
  }

  function writeState(ruleId, patch) {
    try {
      if (typeof store.setAutomationState === 'function') return store.setAutomationState(ruleId, patch);
    } catch (error) {
      log(`[bot] scheduler setAutomationState failed rule=${ruleId}: ${error?.message || error}`);
    }
    return null;
  }

  // 启动恢复：遗留 running → interrupted(startup)（幂等）。
  function recover() {
    if (typeof store.recoverInterruptedRuns !== 'function') return {recovered: 0, runIds: []};
    try {
      const result = store.recoverInterruptedRuns({now: clock()});
      if (result?.recovered) {
        log(`[bot] scheduler startup recovery: ${result.recovered} interrupted run(s)`);
      }
      return result;
    } catch (error) {
      log(`[bot] scheduler startup recovery failed: ${error?.message || error}`);
      return {recovered: 0, runIds: []};
    }
  }

  function handleOnceResult(automation, result) {
    if (!automation || automation.kind !== 'once') return;
    if (!isPlainObject(result)) return;
    if (result.duplicate === true) {
      // 同 slot 已执行过（如崩溃后重启补跑）：视为已消耗，不再重复执行
      writeState(automation.id, {active: false, nextRunAt: null});
      return;
    }
    if (result.skipped === true) {
      if (result.reason === 'botmode' || result.reason === 'paused' || result.reason === 'inactive') return;
      // 忙 / 限额 / 规则限频：不消耗，延后重试（保持 active）
      writeState(automation.id, {nextRunAt: clock() + retryDelay});
      return;
    }
    // 只有真正执行（completed / failed / timeout / interrupted）才置 active=false、nextRunAt=null
    writeState(automation.id, {active: false, nextRunAt: null});
  }

  function handleFailure(automation, error) {
    log(`[bot] scheduler run failed automation=${automation?.id || '?'}: ${error?.message || error}`);
    if (automation?.kind === 'once' && error?.code === 'bot_not_found') {
      writeState(automation.id, {active: false, nextRunAt: null});
    }
  }

  // 一次 tick：认领到点的 schedule / once 并启动 runner（不等待 run 终态）。
  async function tick() {
    if (runningTick) return {busy: true, fired: [], promises: []};
    runningTick = true;
    try {
      const nowMs = clock();
      let automations = [];
      try {
        automations = typeof store.listAutomations === 'function' ? store.listAutomations() : [];
      } catch (error) {
        log(`[bot] scheduler listAutomations failed: ${error?.message || error}`);
        return {busy: false, fired: [], promises: []};
      }
      const due = [];
      for (const item of automations) {
        if (!item || typeof item !== 'object') continue;
        const hasNextRunAt = item.nextRunAt !== null && item.nextRunAt !== undefined && Number.isFinite(Number(item.nextRunAt));
        if (item.kind === 'schedule' && item.active === true && !hasNextRunAt) {
          // 缺 nextRunAt 的启用中 schedule：只重排下一次，不补跑
          try {
            const nextAt = cronNextRun(item.trigger.cron, nowMs, item.trigger.timezone || 'local');
            writeState(item.id, {nextRunAt: nextAt});
          } catch (error) {
            log(`[bot] scheduler invalid cron automation=${item.id}: ${error?.message || error}`);
            writeState(item.id, {active: false, nextRunAt: null});
          }
          continue;
        }
        if (item.active !== true) continue;
        if (item.kind !== 'schedule' && item.kind !== 'once') continue;
        if (!hasNextRunAt) continue;
        if (Number(item.nextRunAt) > nowMs) continue;
        due.push(item);
      }
      due.sort((a, b) => Number(a.nextRunAt) - Number(b.nextRunAt) || String(a.id).localeCompare(String(b.id)));

      const fired = [];
      const promises = [];
      for (const automation of due) {
        if (inFlight.has(automation.id)) continue;
        if (automation.kind === 'once') {
          // once：Bot 模式关闭或 Bot 暂停 → 暂停（保留 active 与 nextRunAt，不写 skipped）
          if (!isBotModeOn()) continue;
          const bot = safeGetBot(automation.botId);
          if (!bot) {
            writeState(automation.id, {active: false, nextRunAt: null});
            continue;
          }
          if (bot.paused === true) continue;
        } else {
          // schedule：先算下一次并落盘（先落盘再执行；崩溃最多漏一次）
          let nextAt = null;
          try {
            nextAt = cronNextRun(automation.trigger.cron, nowMs, automation.trigger.timezone || 'local');
          } catch (error) {
            log(`[bot] scheduler invalid cron automation=${automation.id}: ${error?.message || error}`);
            writeState(automation.id, {active: false, nextRunAt: null});
            continue;
          }
          writeState(automation.id, {nextRunAt: nextAt});
        }

        const slot = automation.nextRunAt;
        let promise;
        promise = Promise.resolve()
          .then(() => runner.runAutomation({
            automation,
            trigger: automation.kind,
            slot,
            scheduledAt: slot
          }))
          .then((result) => {
            handleOnceResult(automation, result);
            return result;
          })
          .catch((error) => {
            handleFailure(automation, error);
            return {ok: false, status: 'failed', error: String(error?.message || error)};
          })
          .finally(() => {
            if (inFlight.get(automation.id) === promise) inFlight.delete(automation.id);
          });
        inFlight.set(automation.id, promise);
        fired.push({automationId: automation.id, kind: automation.kind, slot});
        promises.push(promise);
      }
      return {busy: false, fired, promises};
    } finally {
      runningTick = false;
    }
  }

  async function retick() {
    return tick();
  }

  // 启动：启动恢复（遗留 running→interrupted）+ 立即 tick（补跑关机期间错过的 schedule/once 一次）
  // + 15s 定时器（unref）。返回首次 tick 结果。
  async function start() {
    if (started) return {already: true, fired: [], promises: []};
    started = true;
    recover();
    intervalHandle = intervalTimers.setInterval(() => {
      void tick().catch((error) => log(`[bot] scheduler tick failed: ${error?.message || error}`));
    }, tickInterval);
    try {
      intervalHandle?.unref?.();
    } catch {
      // 忽略
    }
    return tick();
  }

  function stop() {
    started = false;
    if (intervalHandle !== null) {
      try {
        intervalTimers.clearInterval(intervalHandle);
      } catch {
        // 忽略
      }
      intervalHandle = null;
    }
  }

  // 等待调度器发起的 run（及其 runner 在途 run）全部收尾。
  async function waitForIdle() {
    while (inFlight.size) {
      const pending = [...inFlight.values()];
      if (!pending.length) break;
      await Promise.allSettled(pending);
    }
    if (runner && typeof runner.waitForIdle === 'function') {
      try {
        await runner.waitForIdle();
      } catch {
        // 忽略
      }
    }
  }

  // 事件规则派发入口（M4 使用）：校验规则后交 runner（Bot 模式 / 暂停 / 规则限频由 runner 判定）。
  async function dispatchEvent(ruleInput, event) {
    let automation = null;
    if (typeof ruleInput === 'string') {
      try {
        automation = store.getAutomation(ruleInput);
      } catch {
        return {ok: false, skipped: true, reason: 'inactive', recorded: false};
      }
    } else if (isPlainObject(ruleInput)) {
      automation = ruleInput;
    }
    if (!automation || automation.kind !== 'event' || automation.active !== true) {
      return {ok: false, skipped: true, reason: 'inactive', recorded: false};
    }
    return runner.runAutomation({automation, trigger: 'event', event});
  }

  // 「立即运行」（忽略 botMode / active / paused 门控；不计每日限额）：
  // 返回 {ok, runId, done}（同 Bot 忙 / 目标会话忙抛 409 bot_busy）。
  async function runNow(ruleId) {
    const automation = typeof ruleId === 'string' ? store.getAutomation(ruleId) : ruleId;
    if (typeof runner.startAutomation === 'function') {
      return runner.startAutomation({automation, runNow: true});
    }
    const result = await runner.runAutomation({automation, runNow: true});
    return {...result, done: Promise.resolve(result)};
  }

  function isRunning() {
    return started;
  }

  return {
    start,
    stop,
    tick,
    retick,
    recover,
    waitForIdle,
    dispatchEvent,
    runNow,
    isRunning,
    inFlightCount: () => inFlight.size
  };
}
