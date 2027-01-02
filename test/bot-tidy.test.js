import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createBotStore} from '../control/bot-store.js';
import * as botMemory from '../control/bot-memory.js';
import {
  BotTidyError,
  CANDIDATE_KEEP,
  CANDIDATE_PENDING_MAX,
  TIDY_FAIL_MAX,
  TIDY_GOAL_LINES,
  TIDY_INPUT_IGNORED_CHARS,
  TIDY_INPUT_IGNORED_MAX,
  TIDY_MAX_ADDS,
  TIDY_TIMEOUT_MS,
  TIDY_WINDOW,
  createBotTidy,
  formatOwnerYouTranscript,
  hash4Line,
  isoWeekKey,
  localDateString,
  memoryLineRef,
  planTidyOps,
  tidyJitterMs,
  tidySlotFor,
  tidyWindowInfo
} from '../control/bot-tidy.js';
import {annotateBotFeed} from '../control/bot-notify.js';

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

// bot-tidy 的超时 / 防抖定时器按 unref 设计（不阻止进程退出）。本文件中只等待这类
// 定时器的用例（如超时用例）在 Linux / Windows 上若没有其它 ref 句柄，事件循环会
// 先耗尽并导致测试子进程提前退出、后续用例被取消；顶层保活定时器保证全部用例
// 执行完毕，结束后在 after 钩子清理。
const keepAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepAlive));

const DESC = 'One line per fact, newest first. Longer notes go in memory/<topic>.md.';
const DAY = 24 * 60 * 60 * 1000;

function makeMemory(facts = []) {
  const lines = ['# Memory', '', DESC, ''];
  for (const fact of facts) lines.push(fact);
  return `${lines.join('\n')}\n`;
}

function localMs(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
}

function refOf(memoryRaw, needle) {
  const lines = String(memoryRaw).replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) return memoryLineRef(i + 1, lines[i]);
  }
  throw new Error(`未找到行：${needle}`);
}

function lineNoOf(memoryRaw, needle) {
  const lines = String(memoryRaw).replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) return i + 1;
  }
  throw new Error(`未找到行：${needle}`);
}

function fakeControl() {
  let seq = 0;
  const sessions = new Set();
  return {
    createSession: async () => {
      seq += 1;
      const sessionId = `sess-home-${seq}`;
      sessions.add(sessionId);
      return {sessionId};
    },
    setSessionTitle: async ({title} = {}) => ({title: title || ''}),
    deleteSessions: async ({sessionIds} = {}) => ({
      results: (sessionIds || []).map((id) => ({sessionId: id, ok: true}))
    })
  };
}

function makeEnv(t, {now = localMs(2027, 1, 10, 3, 30), botMode = true, aiOverrides = {}, tidyOptions = {}} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-tidy-cfg-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-tidy-ws-'));
  const configDir = root;
  const ws = fs.realpathSync(workspace);
  t.after(() => {
    try { botMemory.forgetBotCache(); } catch { /* 忽略 */ }
    try { fs.rmSync(root, {recursive: true, force: true}); } catch { /* 忽略 */ }
    try { fs.rmSync(workspace, {recursive: true, force: true}); } catch { /* 忽略 */ }
  });
  fs.writeFileSync(
    path.join(configDir, 'execution-ui-settings.json'),
    JSON.stringify({version: 1, updatedAt: now, settings: {botMode: {enabled: botMode}}})
  );
  const clock = {value: now};
  const store = createBotStore({configDir, control: fakeControl(), now: () => clock.value});
  const aiCalls = {tidyUpMemory: [], extractMemoryCandidates: []};
  const aiState = {connected: true, tidy: null, extract: null};
  const ai = {
    checkConnection: () => (aiState.connected
      ? {ok: true, model: 'test-model'}
      : {ok: false, code: 'not_connected', message: 'Magpie 尚未连接模型'}),
    tidyUpMemory: async (args) => {
      aiCalls.tidyUpMemory.push(args);
      if (typeof aiState.tidy === 'function') return aiState.tidy(args);
      if (aiState.tidy !== null) return aiState.tidy;
      return {ops: []};
    },
    extractMemoryCandidates: async (args) => {
      aiCalls.extractMemoryCandidates.push(args);
      if (typeof aiState.extract === 'function') return aiState.extract(args);
      if (aiState.extract !== null) return aiState.extract;
      return {candidates: []};
    },
    ...aiOverrides
  };
  const tidy = createBotTidy({
    store,
    ai,
    now: () => clock.value,
    log: () => {},
    ...tidyOptions
  });
  t.after(() => { try { tidy.stop(); } catch { /* 忽略 */ } });
  const createBot = (overrides = {}) => store.createBot({
    name: '值班 Bot',
    soul: '# 值班 Bot\n负责只读巡检。\n',
    workspace: ws,
    ...overrides
  });
  const setMemory = (bot, raw) => {
    botMemory.writeMemoryAtomic(store.botDir(bot.id), raw);
  };
  return {root, configDir, workspace: ws, store, tidy, ai, aiCalls, aiState, clock, createBot, setMemory};
}

async function waitFor(check, {timeoutMs = 2000, intervalMs = 5, label = '条件'} = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try { value = await check(); } catch { value = false; }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// 纯函数：时间 / 窗口 / 抖动 / 槽位
// ---------------------------------------------------------------------------

test('tidyJitterMs / slot / window info 依据本机时区与 botId 确定性计算', () => {
  const jitter = tidyJitterMs('duty');
  assert.equal(jitter, tidyJitterMs('duty'));
  assert.ok(jitter >= 0 && jitter < 3600000);
  assert.notEqual(tidyJitterMs('duty'), tidyJitterMs('release'));
  const fullHash = createHash('sha256').update('duty', 'utf8').digest('hex');
  assert.equal(jitter, Number(BigInt(`0x${fullHash.slice(0, 16)}`) % 3600000n));

  assert.equal(localDateString(localMs(2027, 1, 10, 3, 30)), '2027-01-10');
  assert.match(isoWeekKey(localMs(2027, 1, 10, 3, 30)), /^2027-W\d{2}$/);
  assert.equal(tidySlotFor('night', localMs(2027, 1, 10, 3, 30)), '2027-01-10');
  assert.equal(tidySlotFor('week', localMs(2027, 1, 10, 3, 30)), isoWeekKey(localMs(2027, 1, 10, 3, 30)));

  // 窗口内/外 + 抖动触发时间
  const inside = tidyWindowInfo(localMs(2027, 1, 10, 3, 30), {every: 'night', at: '03:00', botId: 'duty'});
  assert.equal(inside.inWindow, true);
  assert.equal(inside.baseMinute, 3 * 60);
  assert.equal(inside.triggerAt, localMs(2027, 1, 10, 3, 0) + jitter);
  assert.equal(inside.slot, '2027-01-10');
  assert.equal(tidyWindowInfo(localMs(2027, 1, 10, 2, 59), {botId: 'duty'}).inWindow, false);
  assert.equal(tidyWindowInfo(localMs(2027, 1, 10, 8, 0), {botId: 'duty'}).inWindow, false);
  assert.equal(tidyWindowInfo(localMs(2027, 1, 10, 7, 59), {botId: 'duty'}).inWindow, true);
  // at 越界夹到窗口内；jitter 注入便于测试
  const clamped = tidyWindowInfo(localMs(2027, 1, 10, 3, 10), {at: '23:30', jitterMs: 0, botId: 'duty'});
  assert.equal(clamped.triggerAt, localMs(2027, 1, 10, 3, 0));
  const late = tidyWindowInfo(localMs(2027, 1, 10, 7, 30), {at: '07:30', jitterMs: 3600000, botId: 'duty'});
  assert.equal(late.triggerAt, localMs(2027, 1, 10, 8, 0) - 60000);
  assert.deepEqual(TIDY_WINDOW, {from: 3, until: 8});
  assert.equal(TIDY_TIMEOUT_MS, 600000);
});

test('formatOwnerYouTranscript 把 [user]/[assistant] 转为 Owner:/You:', () => {
  const raw = '[user]\n今天决定：发布要三平台绿。\n\n[assistant]\n好的，已记录。\n';
  assert.equal(formatOwnerYouTranscript(raw), 'Owner:\n今天决定：发布要三平台绿。\n\nYou:\n好的，已记录。');
  assert.equal(formatOwnerYouTranscript('[user] 直接一行'), 'Owner: 直接一行');
  assert.equal(formatOwnerYouTranscript(''), '');
});

test('memoryLineRef / hash4Line 与快照行号一致', () => {
  const line = '- 2027-01-01：事实一。';
  const ref = memoryLineRef(5, line);
  assert.match(ref, /^L5#[0-9a-f]{4}$/);
  assert.equal(ref, `L5#${hash4Line(line)}`);
  assert.equal(hash4Line(`${line}   `), hash4Line(line), 'trimEnd 后计算 hash');
});

// ---------------------------------------------------------------------------
// 纯函数：planTidyOps 校验表逐条
// ---------------------------------------------------------------------------

test('planTidyOps merge/retire 生成正确结果、归档后缀与摘要', () => {
  const raw = makeMemory([
    '- 2027-01-01：事实一。',
    '- 2027-01-02：事实二。',
    '- 2027-01-03：事实三。',
    '- 2027-01-04：事实四。'
  ]);
  const f1 = refOf(raw, '事实一');
  const f2 = refOf(raw, '事实二');
  const f3 = refOf(raw, '事实三');
  const f4 = refOf(raw, '事实四');

  const merged = planTidyOps({
    ops: [{op: 'merge', lines: [f1, f2], keep: f1}],
    memoryRaw: raw,
    today: '2027-01-10'
  });
  // 移出 1 行：factCount=4 → 允许 max(1, floor(1)) = 1
  assert.equal(merged.status, 'ok');
  assert.equal(merged.merged, 1);
  assert.equal(merged.moved, 1);
  assert.equal(merged.replaced.length, 1);
  assert.equal(merged.replaced[0], '- 2027-01-02：事实二。');
  assert.deepEqual(merged.archiveAppend, ['- 2027-01-02：事实二。 · merged']);
  assert.match(merged.newRaw, /事实一/);
  assert.doesNotMatch(merged.newRaw, /事实二/);
  assert.equal(merged.learned.length, 0);

  const retired = planTidyOps({
    ops: [{op: 'retire', line: f1, reason: 'stale'}],
    memoryRaw: raw,
    today: '2027-01-10'
  });
  assert.equal(retired.status, 'ok');
  assert.deepEqual(retired.archiveAppend, ['- 2027-01-01：事实一。 · retired (stale)']);
  assert.doesNotMatch(retired.newRaw, /事实一/);

  // merge keep 不在 lines / ref 非法 / hash 不符 / 非列表行 → badRef 跳过
  const badMerge = planTidyOps({
    ops: [
      {op: 'merge', lines: [f1, f2], keep: f3},
      {op: 'merge', lines: [f1, 'L99#abcd'], keep: f1},
      {op: 'merge', lines: [`L${lineNoOf(raw, '事实三')}#0000`, f4], keep: f4},
      {op: 'merge', lines: ['L1#0000'], keep: 'L1#0000'},
      {op: 'retire', line: refOf(raw, '# Memory'), reason: 'stale'}
    ],
    memoryRaw: raw,
    today: '2027-01-10'
  });
  assert.equal(badMerge.status, 'noop');
  assert.deepEqual(badMerge.skipped.map((item) => item.reason), ['badRef', 'badRef', 'badRef', 'badRef', 'badRef']);

  // 同一行被两个 op 引用：第二个跳过
  const conflict = planTidyOps({
    ops: [
      {op: 'retire', line: f1, reason: 'done'},
      {op: 'retire', line: f1, reason: 'stale'}
    ],
    memoryRaw: raw,
    today: '2027-01-10'
  });
  assert.equal(conflict.status, 'ok');
  assert.deepEqual(conflict.skipped, [{op: 'retire', reason: 'badRef'}]);
  assert.equal(conflict.moved, 1);

  // retire reason 必须枚举
  const badReason = planTidyOps({ops: [{op: 'retire', line: f1, reason: 'obsolete'}], memoryRaw: raw});
  assert.equal(badReason.status, 'noop');
  assert.deepEqual(badReason.skipped, [{op: 'retire', reason: 'badRef'}]);
});

test('planTidyOps 保护无日期行与疑似密钥行（protected）', () => {
  const raw = makeMemory([
    '- 2027-01-01：普通事实。',
    '- 无日期事实行。',
    '- 2027-01-02：api_key=sk-abcdefgh12345678'
  ]);
  const normal = refOf(raw, '普通事实');
  const undated = refOf(raw, '无日期事实行');
  const secret = refOf(raw, 'sk-abcdefgh12345678');

  const undatedMerge = planTidyOps({ops: [{op: 'merge', lines: [normal, undated], keep: normal}], memoryRaw: raw});
  assert.equal(undatedMerge.status, 'noop');
  assert.deepEqual(undatedMerge.skipped, [{op: 'merge', reason: 'protected'}]);

  for (const op of [
    {op: 'retire', line: undated, reason: 'stale'},
    {op: 'retire', line: secret, reason: 'stale'},
    {op: 'demote', lines: [undated], topic: 'notes'},
    {op: 'demote', range: [normal, secret], topic: 'notes'}
  ]) {
    const plan = planTidyOps({ops: [op], memoryRaw: raw});
    assert.equal(plan.status, 'noop', JSON.stringify(op));
    assert.equal(plan.skipped[0].reason, 'protected', JSON.stringify(op));
  }
  // 普通行可正常操作
  const ok = planTidyOps({ops: [{op: 'retire', line: normal, reason: 'wrong'}], memoryRaw: raw});
  assert.equal(ok.status, 'ok');
});

test('planTidyOps add：去重、密钥、长度、日期默认、≤6 条裁剪（tooManyAdded）', () => {
  const raw = makeMemory(['- 2027-01-01：已有事实。']);
  const add = (text, date) => ({op: 'add', text, ...(date ? {date} : {})});

  const first = planTidyOps({
    ops: [
      add('新事实 A', '2027-01-05'),
      add('已有事实。'),
      add('api_key=sk-abcdefgh12345678'),
      add('新事实 A'),
      add('无日期新事实'),
      add('x'.repeat(501))
    ],
    memoryRaw: raw,
    today: '2027-02-02'
  });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.learned, [
    '- 2027-01-05：新事实 A',
    '- 2027-02-02：无日期新事实'
  ]);
  assert.deepEqual(first.skipped.map((item) => item.reason), ['duplicate', 'secret', 'duplicate', 'badRef']);
  // add 插到首个列表行前（保持 ops 顺序）
  const lines = first.newRaw.split('\n');
  const firstList = lines.findIndex((line) => line.startsWith('- '));
  assert.equal(lines[firstList], '- 2027-01-05：新事实 A');
  assert.equal(lines[firstList + 1], '- 2027-02-02：无日期新事实');
  assert.equal(lines[firstList + 2], '- 2027-01-01：已有事实。');

  // >6 条：保留前 6 条，其余 tooManyAdded（且总行数仍 ≤61）
  const many = Array.from({length: TIDY_MAX_ADDS + 2}, (_, i) => add(`批量事实 ${i + 1}`));
  const trimmed = planTidyOps({ops: many, memoryRaw: raw, today: '2027-02-02'});
  assert.equal(trimmed.status, 'ok');
  assert.equal(trimmed.learned.length, TIDY_MAX_ADDS);
  assert.equal(trimmed.skipped.filter((item) => item.reason === 'tooManyAdded').length, 2);
});

test('planTidyOps 整轮拒绝：tooManyRemoved / tooManyFiled / tooLong', () => {
  // 3 条事实：允许移出 max(1, floor(0.75)) = 1；retire 2 行 → tooManyRemoved
  const small = makeMemory([
    '- 2027-01-01：一。',
    '- 2027-01-02：二。',
    '- 2027-01-03：三。'
  ]);
  const rejectedRemoved = planTidyOps({
    ops: [
      {op: 'retire', line: refOf(small, '一。'), reason: 'stale'},
      {op: 'retire', line: refOf(small, '二。'), reason: 'stale'}
    ],
    memoryRaw: small
  });
  assert.equal(rejectedRemoved.status, 'rejected');
  assert.equal(rejectedRemoved.rejection, 'tooManyRemoved');
  assert.equal(rejectedRemoved.newRaw, small);

  // 归档/主题移动 >20 行 → tooManyFiled（demote 不计入 25% 移出，但计入 filed 上限）
  const bigFacts = Array.from({length: 24}, (_, i) => `- 2027-01-${String((i % 28) + 1).padStart(2, '0')}：事实 ${i + 1}。`);
  const big = makeMemory(bigFacts);
  const demoteLines = Array.from({length: 21}, (_, i) => refOf(big, `事实 ${i + 1}。`));
  const rejectedFiled = planTidyOps({
    ops: [{op: 'demote', lines: demoteLines, topic: 'batch'}],
    memoryRaw: big
  });
  assert.equal(rejectedFiled.status, 'rejected');
  assert.equal(rejectedFiled.rejection, 'tooManyFiled');

  // 超过目标 60 行且结果未变短 → tooLong
  const overGoal = makeMemory(Array.from({length: 61}, (_, i) => `- 2027-01-01：目标事实 ${i + 1}。`));
  const notShorter = planTidyOps({
    ops: [{op: 'add', text: '新增而不移出', date: '2027-02-02'}],
    memoryRaw: overGoal
  });
  assert.equal(notShorter.status, 'rejected');
  assert.equal(notShorter.rejection, 'tooLong');

  // 硬限 200 行：200 条事实 + add 1 条 → tooLong
  const full = makeMemory(Array.from({length: 200}, (_, i) => `- 2027-01-01：满额事实 ${i + 1}。`));
  const overLimit = planTidyOps({
    ops: [{op: 'add', text: '第 201 条', date: '2027-02-02'}],
    memoryRaw: full
  });
  assert.equal(overLimit.status, 'rejected');
  assert.equal(overLimit.rejection, 'tooLong');

  // 超过 60 行但结果变短 → 允许
  const shorter = planTidyOps({
    ops: [{op: 'retire', line: refOf(overGoal, '目标事实 61。'), reason: 'done'}],
    memoryRaw: overGoal
  });
  assert.equal(shorter.status, 'ok');
  assert.equal(shorter.newFactCount, 60);
  assert.equal(TIDY_GOAL_LINES, 60);
});

test('planTidyOps demote：行列表与 range、主题文件上限/badTopic', () => {
  const raw = makeMemory([
    '- 2027-01-01：发布流程一。',
    '- 2027-01-02：发布流程二。',
    '- 2027-01-03：发布流程三。',
    '- 2027-01-04：其他事实。'
  ]);
  const r1 = refOf(raw, '发布流程一');
  const r2 = refOf(raw, '发布流程二');
  const r3 = refOf(raw, '发布流程三');

  const byLines = planTidyOps({
    ops: [{op: 'demote', lines: [r1, r2], topic: 'release'}],
    memoryRaw: raw,
    existingTopics: [{name: 'release', content: '# Release\n\n- 旧主题行\n'}]
  });
  assert.equal(byLines.status, 'ok');
  assert.deepEqual(byLines.filed, [{topic: 'release', count: 2}]);
  assert.equal(byLines.moved, 2);
  assert.equal(byLines.merged, 0);
  assert.deepEqual(byLines.topicAppend, [{topic: 'release', lines: ['- 2027-01-01：发布流程一。', '- 2027-01-02：发布流程二。']}]);
  assert.doesNotMatch(byLines.newRaw, /发布流程一/);

  const byRange = planTidyOps({
    ops: [{op: 'demote', range: [r1, r3], topic: 'release'}],
    memoryRaw: raw
  });
  assert.equal(byRange.status, 'ok');
  assert.equal(byRange.filed[0].count, 3);

  // badTopic：非法名 / 保留 archive / 主题数上限 / 单文件超 16000
  const badName = planTidyOps({ops: [{op: 'demote', lines: [r1], topic: 'Bad Name'}], memoryRaw: raw});
  assert.equal(badName.status, 'noop');
  assert.equal(badName.skipped[0].reason, 'badTopic');
  const archive = planTidyOps({ops: [{op: 'demote', lines: [r1], topic: 'archive'}], memoryRaw: raw});
  assert.equal(archive.skipped[0].reason, 'badTopic');
  const topics50 = Array.from({length: 50}, (_, i) => ({name: `t${i}`, content: '# T\n'}));
  const overTopics = planTidyOps({
    ops: [{op: 'demote', lines: [r1], topic: 'brand-new'}],
    memoryRaw: raw,
    existingTopics: topics50
  });
  assert.equal(overTopics.skipped[0].reason, 'badTopic');
  const nearFull = Array.from({length: 1}, () => ({name: 'release', content: `# Release\n\n${'x'.repeat(15990)}`}));
  const overSize = planTidyOps({
    ops: [{op: 'demote', lines: [r1], topic: 'release'}],
    memoryRaw: raw,
    existingTopics: nearFull
  });
  assert.equal(overSize.skipped[0].reason, 'badTopic');
});

test('planTidyOps 未知 op 跳过、空 ops → noop', () => {
  const raw = makeMemory(['- 2027-01-01：事实。']);
  const empty = planTidyOps({ops: [], memoryRaw: raw});
  assert.equal(empty.status, 'noop');
  assert.equal(empty.newRaw, raw);
  const unknown = planTidyOps({ops: [{op: 'rewrite', line: 'L5#abcd'}], memoryRaw: raw});
  assert.equal(unknown.status, 'noop');
  assert.deepEqual(unknown.skipped, [{op: 'rewrite', reason: 'badRef'}]);
});

// ---------------------------------------------------------------------------
// 调度：窗口 / 抖动 / 槽位 / week / 跳过条件
// ---------------------------------------------------------------------------

test('tick 在窗口内到抖动触发时间才运行，同槽去重，新的一天有新变化再跑', async (t) => {
  const day = localMs(2027, 1, 10, 3, 0);
  const env = makeEnv(t, {now: day});
  const bot = env.createBot({name: '调度 Bot'});
  env.setMemory(bot, makeMemory(['- 2027-01-01：事实一。']));
  const jitter = tidyJitterMs(bot.id);
  const info = tidyWindowInfo(day, {every: 'night', at: '03:00', botId: bot.id});
  assert.equal(info.slot, '2027-01-10');

  // 到点前（triggerAt - 1ms）：不运行
  env.clock.value = info.triggerAt - 1;
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 0);

  // 到点：运行（默认真空 ops → noop 成功）
  env.clock.value = info.triggerAt;
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);
  const after = env.store.getBot(bot.id);
  assert.equal(after.tidyUp.last.status, 'noop');
  assert.equal(after.tidyUp.slot, '2027-01-10');
  assert.equal(after.tidyUp.failureCount, 0);
  assert.ok(after.tidyUp.lastSuccessAt > 0);
  assert.equal(env.store.readRuns({botId: bot.id}).length, 0, '不产生 runs.jsonl run');

  // 同槽重复 tick：不重复运行
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);

  // 第二天同一触发时刻：改变 MEMORY（避免 idle）→ 运行
  botMemory.addEntry(env.store.botDir(bot.id), {text: '第二天的新事实', date: '2027-01-11'});
  env.clock.value = info.triggerAt + DAY;
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 2);
  assert.equal(env.store.getBot(bot.id).tidyUp.slot, '2027-01-11');
  assert.equal(env.aiCalls.tidyUpMemory[0].today, '2027-01-10');
  assert.equal(env.aiCalls.tidyUpMemory[1].today, '2027-01-11');
});

test('week 模式：距上次成功 ≥6 天且新 ISO 周才运行；同槽去重', async (t) => {
  // 2027-01-06 为周三；+6 天 = 2027-01-12 周二（新 ISO 周）
  const start = localMs(2027, 1, 6, 3, 0);
  const env = makeEnv(t, {now: start});
  const bot = env.createBot({name: '周整理', memoryTidy: {on: true, every: 'week', at: '03:00'}});
  env.setMemory(bot, makeMemory(['- 2027-01-01：事实一。']));
  const triggerAt = (ms) => tidyWindowInfo(ms, {every: 'week', at: '03:00', botId: bot.id}).triggerAt;

  env.clock.value = triggerAt(start);
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);
  assert.equal(env.store.getBot(bot.id).tidyUp.slot, isoWeekKey(start));
  assert.match(env.store.getBot(bot.id).tidyUp.slot, /^2027-W\d{2}$/);

  // 次日：间隔不足 6 天 + 同周 → 不运行
  const nextDay = start + DAY;
  env.clock.value = triggerAt(nextDay);
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);

  // 距上次成功 6 天后的新 ISO 周（2027-01-12）：改过记忆（避免 idle）→ 运行
  const sixDays = start + 6 * DAY;
  assert.ok(isoWeekKey(sixDays) !== isoWeekKey(start));
  botMemory.addEntry(env.store.botDir(bot.id), {text: '周内新增事实', date: '2027-01-11'});
  env.clock.value = triggerAt(sixDays);
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 2);
});

test('tick 跳过条件：botMode 关 / paused / 忙碌 / 无模型 / idle / asleep', async (t) => {
  const day = localMs(2027, 1, 10, 3, 0);
  let busy = false;
  const env = makeEnv(t, {
    now: day,
    tidyOptions: {isBotBusy: async () => busy}
  });
  const bot = env.createBot({name: '跳过 Bot'});
  env.setMemory(bot, makeMemory(['- 2027-01-01：事实。']));
  const triggerAt = (ms) => tidyWindowInfo(ms, {every: 'night', at: '03:00', botId: bot.id}).triggerAt;

  // botMode 关闭：不运行、不写 asleep（09:00 也不写）
  const envOff = makeEnv(t, {now: localMs(2027, 1, 10, 9, 0), botMode: false});
  const botOff = envOff.createBot({name: '关模式'});
  await envOff.tidy.tick();
  await envOff.tidy.waitForIdle();
  assert.equal(envOff.aiCalls.tidyUpMemory.length, 0);
  assert.equal(envOff.store.getBot(botOff.id).tidyUp.lastSkip, null);
  assert.equal(envOff.store.getBot(botOff.id).tidyUp.slot, '');

  // paused
  env.store.updateBot(bot.id, {paused: true});
  env.clock.value = triggerAt(day);
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 0);
  env.store.updateBot(bot.id, {paused: false});

  // 忙碌：不运行、不消耗槽位；空闲后同一窗口内仍可运行
  busy = true;
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 0);
  assert.equal(env.store.getBot(bot.id).tidyUp.slot, '');
  busy = false;

  // 无模型：记 lastSkip no_model、不计失败、消耗当日槽位
  env.aiState.connected = false;
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 0);
  let state = env.store.getBot(bot.id);
  assert.equal(state.tidyUp.lastSkip.reason, 'no_model');
  assert.equal(state.tidyUp.failureCount, 0);
  assert.equal(state.tidyUp.last, null);
  assert.equal(state.tidyUp.slot, '2027-01-10');
  // 同槽不再尝试
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 0);
  env.aiState.connected = true;

  // 次日：正常运行；再次日同一 fp → idle 跳过
  env.clock.value = triggerAt(day + DAY);
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);
  const afterOk = env.store.getBot(bot.id);
  assert.equal(afterOk.tidyUp.last.status, 'noop');
  assert.equal(afterOk.tidyUp.fp.length > 0, true);
  env.clock.value = triggerAt(day + 2 * DAY);
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);
  state = env.store.getBot(bot.id);
  assert.equal(state.tidyUp.lastSkip.reason, 'idle');
  assert.equal(state.tidyUp.slot, localDateString(day + 2 * DAY));

  // asleep：另一 Bot 只在 09:00 被 tick 到 → 记 asleep、消耗当日槽位；下一 tick 在窗口内可补跑
  const envSleep = makeEnv(t, {now: localMs(2027, 1, 11, 9, 0)});
  const sleeper = envSleep.createBot({name: '休眠 Bot'});
  envSleep.setMemory(sleeper, makeMemory(['- 2027-01-01：事实。']));
  await envSleep.tidy.tick();
  await envSleep.tidy.waitForIdle();
  assert.equal(envSleep.aiCalls.tidyUpMemory.length, 0);
  let sleepState = envSleep.store.getBot(sleeper.id);
  assert.equal(sleepState.tidyUp.lastSkip.reason, 'asleep');
  assert.equal(sleepState.tidyUp.slot, '2027-01-11');
  // 同一天再次 tick 不重复写
  await envSleep.tidy.tick();
  await envSleep.tidy.waitForIdle();
  assert.equal(envSleep.aiCalls.tidyUpMemory.length, 0);

  // 窗口内补跑：新 Bot 在 03:30 首次 tick（虽已过触发时刻，但仍在 03:00–08:00 窗口）
  const envCatch = makeEnv(t, {now: localMs(2027, 1, 11, 3, 30)});
  const catcher = envCatch.createBot({name: '补跑 Bot'});
  envCatch.setMemory(catcher, makeMemory(['- 2027-01-01：事实。']));
  const catchInfo = tidyWindowInfo(localMs(2027, 1, 11, 3, 0), {every: 'night', at: '03:00', botId: catcher.id});
  envCatch.clock.value = catchInfo.triggerAt + 1;
  await envCatch.tidy.tick();
  await envCatch.tidy.waitForIdle();
  assert.equal(envCatch.aiCalls.tidyUpMemory.length, 1);
});

// ---------------------------------------------------------------------------
// 手动触发：门控与 409/503
// ---------------------------------------------------------------------------

test('startManual 忽略 botMode/paused/on=false；409 tidy_running/bot_busy、503 not_connected', async (t) => {
  const env = makeEnv(t, {now: localMs(2027, 1, 10, 12, 0)});
  let busy = false;
  const tidy = createBotTidy({
    store: env.store,
    ai: env.ai,
    botModeEnabled: () => false,
    isBotBusy: async () => busy,
    now: () => env.clock.value,
    log: () => {}
  });
  t.after(() => tidy.stop());
  const bot = env.createBot({name: '手动 Bot', memoryTidy: {on: true, every: 'night', at: '03:00'}, paused: true});
  env.setMemory(bot, makeMemory(['- 2027-01-01：事实。']));
  env.store.updateBot(bot.id, {memoryTidy: {on: false}});

  // 显式操作：忽略 botMode / paused / memoryTidy.on=false
  const started = await tidy.startManual(bot.id);
  assert.equal(started.ok, true);
  assert.equal(started.running, true);
  const result = await started.done;
  assert.equal(result.status, 'noop');
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);
  const updated = env.store.getBot(bot.id);
  assert.equal(updated.tidyUp.last.status, 'noop');
  assert.equal(updated.tidyUp.slot, '', '手动运行不消耗定时槽位');

  // 运行中重复触发 → 409 tidy_running
  let release;
  env.aiState.tidy = () => new Promise((resolve) => { release = () => resolve({ops: []}); });
  const running = await tidy.startManual(bot.id);
  await assert.rejects(tidy.startManual(bot.id), (error) => error instanceof BotTidyError
    && error.status === 409 && error.code === 'tidy_running');
  assert.equal(tidy.isRunning(bot.id), true);
  release();
  await running.done;
  assert.equal(tidy.isRunning(bot.id), false);
  env.aiState.tidy = null;

  // Bot 忙 → 409 bot_busy
  busy = true;
  await assert.rejects(tidy.startManual(bot.id), (error) => error instanceof BotTidyError
    && error.status === 409 && error.code === 'bot_busy');
  busy = false;

  // 无模型 → 503 not_connected
  env.aiState.connected = false;
  await assert.rejects(tidy.startManual(bot.id), (error) => error instanceof BotTidyError
    && error.status === 503 && error.code === 'not_connected');
  env.aiState.connected = true;

  // 不存在的 Bot → store 404 bot_not_found
  await assert.rejects(tidy.startManual('missing-bot'), (error) => error.status === 404 && error.code === 'bot_not_found');
});

// ---------------------------------------------------------------------------
// 应用顺序 / 历史 / 撤销 / changed / 失败
// ---------------------------------------------------------------------------

test('tidy-up 应用：先写侧文件再替换 MEMORY，写 tidy-up 历史；Undo 只回滚 MEMORY', async (t) => {
  const day = localMs(2027, 1, 10, 3, 30);
  const env = makeEnv(t, {now: day});
  const bot = env.createBot({name: '应用 Bot'});
  const original = makeMemory([
    '- 2027-01-01：最旧事实。',
    '- 2027-01-02：发布流程一。',
    '- 2027-01-03：发布流程二。'
  ]);
  env.setMemory(bot, original);
  env.aiState.tidy = (args) => {
    const oldest = args.memoryLines.find((line) => line.line.includes('最旧事实'));
    const flow1 = args.memoryLines.find((line) => line.line.includes('发布流程一'));
    const flow2 = args.memoryLines.find((line) => line.line.includes('发布流程二'));
    return {
      ops: [
        {op: 'retire', line: oldest.ref, reason: 'stale'},
        {op: 'demote', lines: [flow1.ref, flow2.ref], topic: 'release'},
        {op: 'add', text: 'owner 决定：发布要等三平台 CI 全绿。', date: '2027-01-10'}
      ]
    };
  };
  const started = await env.tidy.startManual(bot.id);
  const result = await started.done;
  assert.equal(result.status, 'ok');

  const last = result.last;
  assert.equal(last.status, 'ok');
  assert.equal(last.chats, 0);
  assert.equal(last.moved, 3);
  assert.equal(last.merged, 0);
  assert.equal(last.replaced.length, 3);
  assert.deepEqual(last.filed, [{topic: 'release', count: 2}]);
  assert.deepEqual(last.learned, ['- 2027-01-10：owner 决定：发布要等三平台 CI 全绿。']);
  assert.deepEqual(last.skipped, []);
  assert.ok(last.tookMs >= 0);

  const dir = env.store.botDir(bot.id);
  const memoryAfter = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
  assert.match(memoryAfter, /owner 决定：发布要等三平台 CI 全绿。/);
  assert.doesNotMatch(memoryAfter, /最旧事实/);
  assert.doesNotMatch(memoryAfter, /发布流程一/);
  // 侧文件：archive 追加 retired / 主题文件新建 `# Release`
  const archive = fs.readFileSync(path.join(dir, 'memory', 'archive.md'), 'utf8');
  assert.match(archive, /- 2027-01-01：最旧事实。 · retired \(stale\)/);
  const topic = fs.readFileSync(path.join(dir, 'memory', 'release.md'), 'utf8');
  assert.equal(topic, '# Release\n\n- 2027-01-02：发布流程一。\n- 2027-01-03：发布流程二。\n');

  // 历史：kind tidy-up、undoable:true
  const history = botMemory.readHistory(dir);
  const tidyEntry = history.entries.find((entry) => entry.by?.kind === 'tidy-up');
  assert.ok(tidyEntry);
  assert.equal(tidyEntry.undoable, true);
  assert.equal(tidyEntry.change.added.length, 1);
  assert.equal(tidyEntry.change.removed.length, 3);

  // 运行摘要写回 bot 记录
  const updated = env.store.getBot(bot.id);
  assert.equal(updated.tidyUp.last.status, 'ok');
  assert.equal(updated.tidyUp.failureCount, 0);
  assert.ok(updated.tidyUp.lastSuccessAt > 0);
  assert.equal(updated.tidyUp.slot, '', '手动不消耗定时槽位');

  // 撤销 tidy-up：只回滚 MEMORY.md；主题与归档副本保留
  const undone = botMemory.undoHistoryEntry(dir, tidyEntry.id);
  assert.equal(undone.entryId, tidyEntry.id);
  const memoryRestored = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
  assert.equal(memoryRestored, original);
  assert.match(fs.readFileSync(path.join(dir, 'memory', 'archive.md'), 'utf8'), /最旧事实/);
  assert.match(fs.readFileSync(path.join(dir, 'memory', 'release.md'), 'utf8'), /发布流程一/);
  const reverse = botMemory.readHistory(dir).entries.find((entry) => entry.by?.kind === 'undo');
  assert.equal(reverse.by.of, tidyEntry.id);
});

test('tidy-up 撤销：MEMORY 又被改过 → 409 undo_superseded', async (t) => {
  const env = makeEnv(t, {now: localMs(2027, 1, 10, 3, 30)});
  const bot = env.createBot({name: '撤销过期'});
  const original = makeMemory(['- 2027-01-01：事实一。', '- 2027-01-02：事实二。']);
  env.setMemory(bot, original);
  env.aiState.tidy = (args) => {
    const f1 = args.memoryLines.find((line) => line.line.includes('事实一'));
    return {ops: [{op: 'retire', line: f1.ref, reason: 'done'}]};
  };
  const run = await env.tidy.startManual(bot.id);
  const result = await run.done;
  assert.equal(result.status, 'ok');
  const dir = env.store.botDir(bot.id);
  const tidyEntry = botMemory.readHistory(dir).entries.find((entry) => entry.by?.kind === 'tidy-up');

  // 之后记忆又变过（把原内容写回 → removed 行重新出现）→ undo_superseded
  botMemory.putMemory(dir, {memory: original});
  assert.throws(
    () => botMemory.undoHistoryEntry(dir, tidyEntry.id),
    (error) => error.status === 409 && error.code === 'undo_superseded'
  );
});

test('tidy-up 并发 changed：AI 期间 MEMORY 被改 → 放弃（不写文件、不计失败）', async (t) => {
  const env = makeEnv(t, {now: localMs(2027, 1, 10, 3, 30)});
  const bot = env.createBot({name: '并发 Bot'});
  const original = makeMemory(['- 2027-01-01：事实一。', '- 2027-01-02：事实二。']);
  env.setMemory(bot, original);
  const dir = env.store.botDir(bot.id);
  env.aiState.tidy = (args) => {
    // 模拟整理期间用户手动写入
    botMemory.addEntry(dir, {text: '并发追加的事实', date: '2027-01-05'});
    const f1 = args.memoryLines.find((line) => line.line.includes('事实一'));
    return {ops: [{op: 'retire', line: f1.ref, reason: 'done'}]};
  };
  const run = await env.tidy.startManual(bot.id);
  const result = await run.done;
  assert.equal(result.status, 'changed');
  assert.equal(result.last.status, 'changed');
  assert.equal(result.last.error, 'changed');
  assert.deepEqual(result.last.skipped, [{op: 'apply', reason: 'changed'}]);
  const state = env.store.getBot(bot.id);
  assert.equal(state.tidyUp.failureCount, 0, 'changed 不计入连续失败');
  assert.equal(state.tidyUp.lastSuccessAt, 0);
  // MEMORY 只有并发追加的事实，没有 retired；未写 archive
  const raw = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
  assert.match(raw, /并发追加的事实/);
  assert.match(raw, /事实一/);
  assert.equal(fs.existsSync(path.join(dir, 'memory', 'archive.md')), false);
});

test('tidy-up 超时 timedOut / 模型错误 failed / invalidOutput / notApplied', async (t) => {
  const env = makeEnv(t, {now: localMs(2027, 1, 10, 12, 0), tidyOptions: {timeoutMs: 25}});
  const bot = env.createBot({name: '失败 Bot'});
  env.setMemory(bot, makeMemory(['- 2027-01-01：事实。']));

  // 超时 → timed_out，failureCount+1
  env.aiState.tidy = () => new Promise(() => {});
  let run = await env.tidy.startManual(bot.id);
  let result = await run.done;
  assert.equal(result.status, 'timed_out');
  assert.equal(result.last.status, 'timed_out');
  assert.equal(result.last.error, 'timedOut');
  assert.equal(env.store.getBot(bot.id).tidyUp.failureCount, 1);

  // 模型错误 → failed（error=code）
  env.aiState.tidy = () => {
    const error = new Error('模型请求失败（HTTP 500）');
    error.code = 'model_error';
    error.statusCode = 502;
    throw error;
  };
  run = await env.tidy.startManual(bot.id);
  result = await run.done;
  assert.equal(result.status, 'failed');
  assert.equal(result.last.error, 'model_error');
  assert.equal(env.store.getBot(bot.id).tidyUp.failureCount, 2);

  // ai_invalid（JSON 解析失败/格式无效）→ failed error invalidOutput
  env.aiState.tidy = () => {
    const error = new Error('AI 返回的内容格式无效');
    error.code = 'ai_invalid';
    error.statusCode = 502;
    throw error;
  };
  run = await env.tidy.startManual(bot.id);
  result = await run.done;
  assert.equal(result.status, 'failed');
  assert.equal(result.last.error, 'invalidOutput');

  // 返回缺 ops → invalidOutput
  env.aiState.tidy = () => ({});
  run = await env.tidy.startManual(bot.id);
  result = await run.done;
  assert.equal(result.last.error, 'invalidOutput');

  // 整轮拒绝（tooManyRemoved）→ failed，error=tooManyRemoved，不写文件
  env.aiState.tidy = (args) => {
    const facts = args.memoryLines.filter((line) => line.line.startsWith('- 2027'));
    return {
      ops: facts.slice(0, 2).map((line) => ({op: 'retire', line: line.ref, reason: 'stale'}))
    };
  };
  const env2 = makeEnv(t, {now: localMs(2027, 1, 10, 12, 0)});
  const bot2 = env2.createBot({name: '拒绝 Bot'});
  const raw2 = makeMemory(['- 2027-01-01：一。', '- 2027-01-02：二。', '- 2027-01-03：三。']);
  env2.setMemory(bot2, raw2);
  env2.aiState.tidy = env.aiState.tidy;
  run = await env2.tidy.startManual(bot2.id);
  result = await run.done;
  assert.equal(result.status, 'failed');
  assert.equal(result.last.error, 'tooManyRemoved');
  assert.equal(fs.readFileSync(path.join(env2.store.botDir(bot2.id), 'MEMORY.md'), 'utf8'), raw2);
  assert.equal(env2.store.getBot(bot2.id).tidyUp.failureCount, 1);

  // 侧文件写入失败 → notApplied（MEMORY 不变、已写部分保留）
  const env3 = makeEnv(t, {now: localMs(2027, 1, 10, 12, 0)});
  const bot3 = env3.createBot({name: '写入失败 Bot'});
  const raw3 = makeMemory(['- 2027-01-01：一。', '- 2027-01-02：二。']);
  env3.setMemory(bot3, raw3);
  // 把 memory/archive.md 预先建成目录，使归档原子替换 rename 失败
  fs.mkdirSync(path.join(env3.store.botDir(bot3.id), 'memory', 'archive.md'), {recursive: true});
  env3.aiState.tidy = (args) => {
    const f1 = args.memoryLines.find((line) => line.line.includes('一。'));
    return {ops: [{op: 'retire', line: f1.ref, reason: 'done'}]};
  };
  run = await env3.tidy.startManual(bot3.id);
  result = await run.done;
  assert.equal(result.status, 'failed');
  assert.equal(result.last.error, 'notApplied');
  assert.equal(fs.readFileSync(path.join(env3.store.botDir(bot3.id), 'MEMORY.md'), 'utf8'), raw3);
  assert.equal(env3.store.getBot(bot3.id).tidyUp.failureCount, 1);
});

test('tidy-up 输入组装：行引用、主题截断、归档尾部、会话 Owner/You 抽取与上限', async (t) => {
  const transcripts = new Map([
    ['sess-home-1', '[user]\nowner 说：以后先跑测试。\n[assistant]\n好的。']
  ]);
  const env = makeEnv(t, {
    now: localMs(2027, 1, 10, 12, 0),
    tidyOptions: {
      readChatTranscript: async (sessionId, max) => String(transcripts.get(sessionId) || '').slice(0, max)
    }
  });
  const bot = env.createBot({name: '输入 Bot'});
  const home = await env.store.ensureHome(bot.id);
  const raw = makeMemory(['- 2027-01-01：事实一。', '- 2027-01-02：事实二。']);
  env.setMemory(bot, raw);
  const dir = env.store.botDir(bot.id);
  fs.writeFileSync(path.join(dir, 'memory', 'release.md'), `# Release\n\n${'R'.repeat(4000)}\n`);
  fs.writeFileSync(path.join(dir, 'memory', 'archive.md'), `# Archive\n\n${'A'.repeat(7000)}TAIL\n`);

  env.aiState.tidy = () => ({ops: []});
  const run = await env.tidy.startManual(bot.id);
  await run.done;
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);
  const input = env.aiCalls.tidyUpMemory[0];
  assert.equal(input.today, '2027-01-10');
  assert.deepEqual(input.memoryLines.map((line) => line.n), raw.split('\n').length ? raw.replace(/\n$/, '').split('\n').map((_, i) => i + 1) : []);
  for (const line of input.memoryLines) {
    assert.match(line.ref, new RegExp(`^L${line.n}#[0-9a-f]{4}$`));
    assert.equal(line.hash4, line.ref.slice(line.ref.indexOf('#') + 1));
  }
  assert.equal(input.topics.length, 1);
  assert.equal(input.topics[0].name, 'release.md');
  assert.equal(input.topics[0].content.length, 3000);
  assert.equal(input.archiveTail.length, 6000);
  assert.match(input.archiveTail, /TAIL\s*$/);
  assert.equal(input.chats.length, 1);
  assert.equal(input.chats[0].chatId, 'home');
  assert.equal(input.chats[0].title, 'Home Chat');
  assert.match(input.chats[0].text, /Owner:\nowner 说：以后先跑测试。/);
  assert.match(input.chats[0].text, /You:\n好的。/);
  const state = env.store.getBot(bot.id);
  assert.equal(state.tidyUp.last.chats, 1);
  assert.equal(home.chat.chatId, 'home');
});

// ---------------------------------------------------------------------------
// 连续失败 10 次自动关闭 + 通知合成
// ---------------------------------------------------------------------------

test('连续失败 TIDY_FAIL_MAX 次自动关闭（on:false + turnedOff），合成 bot_failed 通知', async (t) => {
  const env = makeEnv(t, {now: localMs(2027, 1, 10, 12, 0)});
  const bot = env.createBot({name: '失败关闭 Bot'});
  env.setMemory(bot, makeMemory(['- 2027-01-01：事实。']));
  env.aiState.tidy = () => {
    const error = new Error('模型错误');
    error.code = 'model_error';
    throw error;
  };
  for (let i = 1; i <= TIDY_FAIL_MAX; i += 1) {
    const run = await env.tidy.startManual(bot.id);
    const result = await run.done;
    assert.equal(result.status, 'failed');
    const state = env.store.getBot(bot.id);
    assert.equal(state.tidyUp.failureCount, i);
    assert.equal(state.memoryTidy.on, i < TIDY_FAIL_MAX);
    assert.equal(state.tidyUp.turnedOff, i === TIDY_FAIL_MAX);
  }
  const failedBot = env.store.getBot(bot.id);
  assert.equal(failedBot.tidyUp.turnedOff, true);
  assert.ok(failedBot.tidyUp.turnedOffAt > 0);
  const at = failedBot.tidyUp.turnedOffAt;

  // 自动关闭后调度不再运行
  env.clock.value = localMs(2027, 1, 11, 3, 30);
  await env.tidy.tick();
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.tidyUpMemory.length, TIDY_FAIL_MAX);
  const failedAtState = env.store.getBot(bot.id);
  assert.equal(failedAtState.tidyUp.lastSkip, null, '关闭后不写 asleep');

  // 通知合成：id tidyup:<botId>:<at>、type bot_failed、文案、仅一次（同 id 去重）
  const feed = annotateBotFeed({
    feed: {pending: [], events: [], active: []},
    botModeEnabled: true,
    bots: [failedBot],
    runs: [],
    window: {since: at - 5000, until: at + 5000, overlapMs: 0},
    now: () => at + 10,
    synthesizeEvents: true
  });
  const tidyEvents = feed.events.filter((event) => event.id === `tidyup:${bot.id}:${at}`);
  assert.equal(tidyEvents.length, 1);
  assert.equal(tidyEvents[0].type, 'bot_failed');
  assert.equal(tidyEvents[0].botId, bot.id);
  assert.equal(tidyEvents[0].botName, '失败关闭 Bot');
  assert.equal(tidyEvents[0].automationName, '记忆整理');
  assert.equal(tidyEvents[0].failure, '记忆整理连续失败 10 次，已自动关闭');
  // botMode 关闭被过滤
  const filtered = annotateBotFeed({
    feed: {pending: [], events: [], active: []},
    botModeEnabled: false,
    bots: [failedBot],
    runs: [],
    window: {since: at - 5000, until: at + 5000, overlapMs: 0},
    now: () => at + 10,
    synthesizeEvents: true
  });
  assert.equal(filtered.events.length, 0);
  // 时间窗之外不合成
  const later = annotateBotFeed({
    feed: {pending: [], events: [], active: []},
    botModeEnabled: true,
    bots: [failedBot],
    runs: [],
    window: {since: at + 60000, until: at + 120000, overlapMs: 0},
    now: () => at + 120000,
    synthesizeEvents: true
  });
  assert.equal(later.events.length, 0);

  // 用户重新开启：清 turnedOff 与 failureCount
  const reenabled = env.store.updateBot(bot.id, {memoryTidy: {on: true}});
  assert.equal(reenabled.bot.memoryTidy.on, true);
  assert.equal(reenabled.bot.tidyUp.turnedOff, false);
  assert.equal(reenabled.bot.tidyUp.failureCount, 0);

  // 成功一次清零失败计数（此前失败 2 次）
  env.aiState.tidy = () => {
    const error = new Error('模型错误');
    error.code = 'model_error';
    throw error;
  };
  for (let i = 0; i < 2; i += 1) {
    const run = await env.tidy.startManual(bot.id);
    await run.done;
  }
  assert.equal(env.store.getBot(bot.id).tidyUp.failureCount, 2);
  env.aiState.tidy = () => ({ops: []});
  const okRun = await env.tidy.startManual(bot.id);
  const okResult = await okRun.done;
  assert.equal(okResult.status, 'noop');
  assert.equal(env.store.getBot(bot.id).tidyUp.failureCount, 0);
});

// ---------------------------------------------------------------------------
// 候选记忆：防抖 / 过滤 / 限额 / 采纳 / 忽略 / 清理 / watchTurn
// ---------------------------------------------------------------------------

test('候选提炼：门控、60s 防抖合并、过滤与存储字段', async (t) => {
  const env = makeEnv(t, {
    now: localMs(2027, 1, 10, 12, 0),
    tidyOptions: {candidateDebounceMs: 20, pollMs: 5}
  });
  const bot = env.createBot({name: '候选 Bot', memoryAutoCapture: true});
  const home = await env.store.ensureHome(bot.id);
  env.setMemory(bot, makeMemory(['- 2027-01-01：已有事实。']));

  // 门控：未开启（新建另一个 Bot）/ Bot 模式关闭
  const offBot = env.createBot({name: '关闭候选'});
  assert.deepEqual(await env.tidy.notifyTurnFinished(home.chat.sessionId, {botId: offBot.id, transcript: 'Owner:\n测试'}), {
    queued: false, reason: 'disabled'
  });
  const envOff = makeEnv(t, {
    now: localMs(2027, 1, 10, 12, 0),
    botMode: false,
    tidyOptions: {candidateDebounceMs: 5}
  });
  const botOff = envOff.createBot({name: '关模式候选', memoryAutoCapture: true});
  const offResult = await envOff.tidy.notifyTurnFinished('sess-home-1', {botId: botOff.id, transcript: 'Owner:\n测试'});
  assert.equal(offResult.queued, false);
  assert.equal(offResult.reason, 'botmode');
  assert.equal((await env.tidy.notifyTurnFinished('', {botId: 'missing'})).reason, 'bot_not_found');

  // 防抖合并：连续两次回合终态合并为一次提炼，转录合并
  env.aiState.extract = async (args) => ({
    candidates: [
      {text: 'owner 决定：发布要等三平台 CI 全绿。', date: '2027-01-10', reason: '明确决定'},
      {text: 'api_key=sk-abcdefgh12345678'},
      {text: '已有事实。'},
      {text: 'owner 决定：发布要等三平台 CI 全绿。'},
      {text: 'y'.repeat(501)}
    ]
  });
  const first = await env.tidy.notifyTurnFinished(home.chat.sessionId, {
    botId: bot.id,
    at: localMs(2027, 1, 10, 11, 0),
    transcript: '[user]\nowner 说：发布要三平台绿。\n[assistant]\n好的。'
  });
  assert.equal(first.queued, true);
  await env.tidy.notifyTurnFinished(home.chat.sessionId, {
    botId: bot.id,
    at: localMs(2027, 1, 10, 11, 1),
    transcript: '[user]\n第二回合补充。\n[assistant]\n收到。'
  });
  await waitFor(async () => {
    await env.tidy.flushCandidates();
    return env.aiCalls.extractMemoryCandidates.length >= 1;
  }, {label: '候选提炼调用'});
  await env.tidy.waitForIdle();
  assert.equal(env.aiCalls.extractMemoryCandidates.length, 1, '60s 防抖合并为一次');
  const extractInput = env.aiCalls.extractMemoryCandidates[0];
  assert.match(extractInput.transcript, /Owner:\nowner 说：发布要三平台绿。/);
  assert.match(extractInput.transcript, /第二回合补充/);
  assert.ok(extractInput.memory.length <= 3000);
  assert.match(extractInput.memory, /已有事实/);
  assert.ok(extractInput.soul.length <= 500);

  // 过滤：密钥/与 MEMORY 重复/本轮重复/超长丢弃 → 只剩 1 条 pending
  const data = env.store.readMemoryCandidates(bot.id);
  assert.equal(data.version, 1);
  assert.equal(data.candidates.length, 1);
  const candidate = data.candidates[0];
  assert.match(candidate.id, /^c-\d+-[0-9a-f]{4}$/);
  assert.equal(candidate.text, 'owner 决定：发布要等三平台 CI 全绿。');
  assert.equal(candidate.date, '2027-01-10');
  assert.equal(candidate.reason, '明确决定');
  assert.deepEqual(candidate.source, {
    chatId: 'home',
    title: 'Home Chat',
    at: localMs(2027, 1, 10, 11, 1)
  });
  assert.equal(candidate.createdAt, localMs(2027, 1, 10, 12, 0));
  assert.equal(candidate.status, 'pending');
  // 存储文件 0600
  if (process.platform !== 'win32') {
    const stat = fs.statSync(path.join(env.store.botDir(bot.id), 'memory-candidates.json'));
    assert.equal(stat.mode & 0o777, 0o600);
  }
});

test('候选限额：pending ≤20 丢弃最旧、总记录 ≤100、ignored 30 天清理', async (t) => {
  const now = localMs(2027, 1, 10, 12, 0);
  const env = makeEnv(t, {now, tidyOptions: {candidateDebounceMs: 5}});
  const bot = env.createBot({name: '限额 Bot', memoryAutoCapture: true});
  const home = await env.store.ensureHome(bot.id);
  env.setMemory(bot, makeMemory([]));

  // 19 条旧 pending + 1 条 31 天前 ignored + 若干 accepted
  const seeded = [];
  for (let i = 0; i < 19; i += 1) {
    seeded.push({
      id: `c-${now - 10000 + i}-0000`,
      text: `旧候选 ${i + 1}`,
      date: '',
      reason: '',
      source: {chatId: 'home', title: 'Home Chat', at: now - 10000},
      createdAt: now - 10000 + i,
      status: 'pending'
    });
  }
  seeded.push({
    id: `c-${now - 40 * DAY}-1111`,
    text: '很久以前忽略的候选',
    date: '',
    reason: '',
    source: {chatId: 'home', title: 'Home Chat', at: now - 40 * DAY},
    createdAt: now - 40 * DAY,
    status: 'ignored'
  });
  for (let i = 0; i < 85; i += 1) {
    seeded.push({
      id: `c-${now - 500000 + i}-${(i % 0xffff).toString(16).padStart(4, '0')}`,
      text: `历史已接受 ${i + 1}`,
      date: '',
      reason: '',
      source: {chatId: 'home', title: 'Home Chat', at: now - 500000},
      createdAt: now - 500000 + i,
      status: 'accepted'
    });
  }
  env.store.writeMemoryCandidates(bot.id, {candidates: seeded, updatedAt: now - 1000});

  // 新增 5 条 → pending 19+5=24 → 丢弃最旧 4 条待确认；ignored 过期被清理；总记录 ≤100
  env.aiState.extract = async () => ({
    candidates: Array.from({length: 5}, (_, i) => ({text: `新候选 ${i + 1}`}))
  });
  await env.tidy.notifyTurnFinished(home.chat.sessionId, {botId: bot.id, transcript: 'Owner:\n新内容'});
  await env.tidy.flushCandidates();
  await env.tidy.waitForIdle();
  const data = env.store.readMemoryCandidates(bot.id);
  const pending = data.candidates.filter((item) => item.status === 'pending');
  assert.equal(pending.length, CANDIDATE_PENDING_MAX);
  assert.equal(pending.some((item) => item.text === '旧候选 1'), false, '最旧 pending 被丢弃');
  assert.equal(pending.some((item) => item.text === '旧候选 4'), false);
  assert.equal(pending.some((item) => item.text === '旧候选 5'), true);
  for (let i = 1; i <= 5; i += 1) assert.equal(pending.some((item) => item.text === `新候选 ${i}`), true);
  assert.equal(data.candidates.some((item) => item.text === '很久以前忽略的候选'), false, 'ignored 30 天后清理');
  assert.ok(data.candidates.length <= CANDIDATE_KEEP);
});

test('候选采纳/忽略/列表：写入 MEMORY（kind:ai + source AI 提炼）、错误码与状态', async (t) => {
  const now = localMs(2027, 1, 10, 12, 0);
  const env = makeEnv(t, {now, tidyOptions: {candidateDebounceMs: 5}});
  const bot = env.createBot({name: '采纳 Bot', memoryAutoCapture: true});
  const home = await env.store.ensureHome(bot.id);
  env.setMemory(bot, makeMemory(['- 2027-01-01：已有事实。']));
  const dir = env.store.botDir(bot.id);

  env.aiState.extract = async () => ({
    candidates: [
      {text: 'owner 决定：发布要等三平台 CI 全绿。', date: '2027-01-10', reason: '决定'},
      {text: '备用事实：值班只读。', date: '2027-01-11'}
    ]
  });
  await env.tidy.notifyTurnFinished(home.chat.sessionId, {botId: bot.id, transcript: 'Owner:\n决定与备用'});
  await env.tidy.flushCandidates();
  await env.tidy.waitForIdle();

  // 列表：pending 计数、newest-first、status 过滤、非法 status
  let list = env.tidy.listCandidates(bot.id);
  assert.equal(list.ok, true);
  assert.equal(list.pending, 2);
  assert.equal(list.pendingMax, CANDIDATE_PENDING_MAX);
  assert.equal(list.candidates.length, 2);
  const first = list.candidates.find((item) => item.text.startsWith('owner 决定'));
  const second = list.candidates.find((item) => item.text.startsWith('备用事实'));
  assert.ok(first && second);
  assert.throws(
    () => env.tidy.listCandidates(bot.id, {status: 'bogus'}),
    (error) => error.status === 400 && error.code === 'invalid_request'
  );

  // 采纳：写 MEMORY + history kind:'ai'（source AI 提炼），状态 accepted
  const accepted = env.tidy.acceptCandidate(bot.id, first.id);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.candidate.status, 'accepted');
  assert.equal(accepted.entry.date, '2027-01-10');
  assert.equal(accepted.entry.text, 'owner 决定：发布要等三平台 CI 全绿。');
  assert.equal(accepted.entry.source, 'AI 提炼');
  assert.match(accepted.memory, /- 2027-01-10：owner 决定：发布要等三平台 CI 全绿。 · from: AI 提炼/);
  const history = botMemory.readHistory(dir);
  const aiEntry = history.entries.find((entry) => entry.by?.kind === 'ai');
  assert.ok(aiEntry);
  assert.equal(aiEntry.by.source, 'AI 提炼');
  assert.equal(aiEntry.undoable, true);
  assert.equal(botMemory.readHistory(dir).entries[0].by.kind, 'ai');

  // 重复采纳 / 未知候选 / 忽略已采纳
  assert.throws(
    () => env.tidy.acceptCandidate(bot.id, first.id),
    (error) => error.status === 409 && error.code === 'candidate_not_pending'
  );
  assert.throws(
    () => env.tidy.acceptCandidate(bot.id, 'c-0-dead'),
    (error) => error.status === 404 && error.code === 'candidate_not_found'
  );
  assert.throws(
    () => env.tidy.ignoreCandidate(bot.id, first.id),
    (error) => error.status === 409 && error.code === 'candidate_not_pending'
  );

  // 忽略：状态 ignored（幂等）
  const ignored = env.tidy.ignoreCandidate(bot.id, second.id);
  assert.equal(ignored.candidate.status, 'ignored');
  assert.equal(env.tidy.ignoreCandidate(bot.id, second.id).candidate.status, 'ignored');
  assert.throws(
    () => env.tidy.ignoreCandidate(bot.id, 'c-0-beef'),
    (error) => error.status === 404 && error.code === 'candidate_not_found'
  );
  list = env.tidy.listCandidates(bot.id);
  assert.equal(list.pending, 0);
  assert.equal(list.candidates.length, 2);
  assert.equal(env.tidy.listCandidates(bot.id, {status: 'ignored'}).candidates.length, 1);
  assert.equal(env.tidy.listCandidates(bot.id, {status: 'accepted'}).candidates.length, 1);

  // 采纳重复事实：409 memory_duplicate，候选保持 pending
  const duplicate = {
    id: 'c-1700000000000-aaaa',
    text: '已有事实。',
    date: '',
    reason: '',
    source: {chatId: 'home', title: 'Home Chat', at: now},
    createdAt: now,
    status: 'pending'
  };
  env.store.writeMemoryCandidates(bot.id, {candidates: [...env.store.readMemoryCandidates(bot.id).candidates, duplicate], updatedAt: now});
  assert.throws(
    () => env.tidy.acceptCandidate(bot.id, duplicate.id),
    (error) => error.status === 409 && error.code === 'memory_duplicate'
  );
  assert.equal(env.store.readMemoryCandidates(bot.id).candidates.find((item) => item.id === duplicate.id).status, 'pending');
  // 不存在的 Bot → 404 bot_not_found
  assert.throws(
    () => env.tidy.acceptCandidate('missing-bot', duplicate.id),
    (error) => error.status === 404 && error.code === 'bot_not_found'
  );
});

test('watchTurn：手动/语音回合终态后触发候选提炼（轮询 getTurnStatus）', async (t) => {
  const now = localMs(2027, 1, 10, 12, 0);
  let pollCount = 0;
  const env = makeEnv(t, {now, tidyOptions: {candidateDebounceMs: 5, pollMs: 5}});
  const bot = env.createBot({name: '轮询 Bot', memoryAutoCapture: true});
  const home = await env.store.ensureHome(bot.id);
  env.setMemory(bot, makeMemory([]));

  const tidy = createBotTidy({
    store: env.store,
    ai: env.ai,
    now: () => env.clock.value,
    getTurnStatus: async () => {
      pollCount += 1;
      return pollCount < 2 ? {state: 'running'} : {state: 'completed'};
    },
    readChatTranscript: async () => '[user]\nowner 说：以后先跑测试再提交。\n[assistant]\n记下了。',
    candidateDebounceMs: 5,
    pollMs: 5,
    log: () => {}
  });
  t.after(() => tidy.stop());
  env.aiState.extract = async () => ({candidates: [{text: '以后先跑测试再提交。', date: '', reason: '偏好'}]});

  assert.equal(tidy.watchTurn({sessionId: home.chat.sessionId, turnId: 'turn-1', sentAt: now}), true);
  // 同一回合进行中重复 watch 被去重
  assert.equal(tidy.watchTurn({sessionId: home.chat.sessionId, turnId: 'turn-1', sentAt: now}), false);
  await waitFor(async () => {
    await tidy.flushCandidates();
    return env.aiCalls.extractMemoryCandidates.length >= 1;
  }, {timeoutMs: 3000, label: 'watchTurn 候选提炼'});
  await tidy.waitForIdle();
  assert.ok(pollCount >= 2);
  assert.match(env.aiCalls.extractMemoryCandidates[0].transcript, /Owner:\nowner 说：以后先跑测试再提交。/);
  const data = env.store.readMemoryCandidates(bot.id);
  assert.equal(data.candidates.length, 1);
  assert.equal(data.candidates[0].text, '以后先跑测试再提交。');
  assert.deepEqual(data.candidates[0].source, {chatId: 'home', title: 'Home Chat', at: now});
  // 未开启候选的 Bot 不 watch；无 getTurnStatus 的实例不 watch
  const plain = env.createBot({name: '普通 Bot'});
  const home2 = await env.store.ensureHome(plain.id);
  assert.equal(tidy.watchTurn({sessionId: home2.chat.sessionId, turnId: 'turn-2', sentAt: now}), false);
  const noStatus = createBotTidy({store: env.store, ai: env.ai, now: () => env.clock.value, log: () => {}});
  t.after(() => noStatus.stop());
  assert.equal(noStatus.watchTurn({sessionId: home.chat.sessionId, turnId: 'turn-3', sentAt: now}), false);
});

// ---------------------------------------------------------------------------
// 遗留优化 A：已忽略候选不再被重新提炼 / tidy-up 不把已忽略内容写回 MEMORY
// ---------------------------------------------------------------------------

test('候选提炼去重覆盖 pending/accepted/ignored：已忽略候选不会重新进入待确认', async (t) => {
  const now = localMs(2027, 1, 10, 12, 0);
  const env = makeEnv(t, {now, tidyOptions: {candidateDebounceMs: 5}});
  const bot = env.createBot({name: '去重 Bot', memoryAutoCapture: true});
  const home = await env.store.ensureHome(bot.id);
  env.setMemory(bot, makeMemory(['- 2027-01-01：已有事实。']));

  // 第一回合：AI 提炼出 Neovim 候选 → pending → 用户忽略
  env.aiState.extract = async () => ({candidates: [{text: 'owner 决定：不要把 Neovim 配置写入记忆。'}]});
  await env.tidy.notifyTurnFinished(home.chat.sessionId, {botId: bot.id, transcript: 'Owner:\n决定不记 Neovim。'});
  await env.tidy.flushCandidates();
  await env.tidy.waitForIdle();
  let data = env.store.readMemoryCandidates(bot.id);
  assert.equal(data.candidates.length, 1);
  const cid = data.candidates[0].id;
  assert.equal(env.tidy.ignoreCandidate(bot.id, cid).candidate.status, 'ignored');

  // 后续回合：AI 又提炼出同一内容（大小写/空白/日期前缀/来源后缀变体）→ 被过滤，ignored 不回流 pending
  env.aiState.extract = async () => ({
    candidates: [
      {text: '- 2027-01-10：OWNER 决定：不要把   Neovim 配置写入记忆。 · from: AI 提炼'},
      {text: '待确认的新事实。'}
    ]
  });
  await env.tidy.notifyTurnFinished(home.chat.sessionId, {botId: bot.id, transcript: 'Owner:\n又聊到 Neovim 和新事实。'});
  await env.tidy.flushCandidates();
  await env.tidy.waitForIdle();
  data = env.store.readMemoryCandidates(bot.id);
  assert.equal(data.candidates.find((item) => item.id === cid).status, 'ignored');
  assert.deepEqual(
    data.candidates.filter((item) => item.status === 'pending').map((item) => item.text),
    ['待确认的新事实。'],
    '已忽略候选不会重新进入 pending'
  );

  // 再后续回合：AI 再次返回已忽略内容 → 仍不新增 pending
  env.aiState.extract = async () => ({candidates: [{text: 'owner 决定：不要把 Neovim 配置写入记忆。'}]});
  await env.tidy.notifyTurnFinished(home.chat.sessionId, {botId: bot.id, transcript: 'Owner:\n第三回合。'});
  await env.tidy.flushCandidates();
  await env.tidy.waitForIdle();
  data = env.store.readMemoryCandidates(bot.id);
  assert.equal(data.candidates.filter((item) => item.status === 'pending').length, 1);
  assert.equal(data.candidates.filter((item) => item.status === 'ignored').length, 1);

  // accepted 候选（即使不在 MEMORY 中）也不会重新提炼为 pending
  env.store.writeMemoryCandidates(bot.id, {
    candidates: [
      ...env.store.readMemoryCandidates(bot.id).candidates,
      {
        id: 'c-1700000000000-acce',
        text: '已采纳的旧候选。',
        date: '',
        reason: '',
        source: {chatId: 'home', title: 'Home Chat', at: now},
        createdAt: now - 1000,
        status: 'accepted'
      }
    ],
    updatedAt: now
  });
  env.aiState.extract = async () => ({candidates: [{text: '已采纳的旧候选。'}]});
  await env.tidy.notifyTurnFinished(home.chat.sessionId, {botId: bot.id, transcript: 'Owner:\n再提旧候选。'});
  await env.tidy.flushCandidates();
  await env.tidy.waitForIdle();
  assert.equal(
    env.store.readMemoryCandidates(bot.id).candidates.some((item) => item.text === '已采纳的旧候选。' && item.status === 'pending'),
    false,
    'accepted 候选不会重新冒泡为 pending'
  );
});

test('tidy-up：输入附已忽略候选清单（限长）且 add 已忽略内容被拒绝不落盘', async (t) => {
  const now = localMs(2027, 1, 10, 12, 0);
  const env = makeEnv(t, {now});
  const bot = env.createBot({name: '忽略整理 Bot'});
  env.setMemory(bot, makeMemory(['- 2027-01-01：事实一。']));
  const seeded = [];
  for (let i = 0; i < 25; i += 1) {
    seeded.push({
      id: `c-${now - 1000 + i}-${String(i).padStart(4, '0')}`,
      text: `忽略内容 ${i + 1}：${'N'.repeat(480)}`,
      date: '',
      reason: '',
      source: {chatId: 'home', title: 'Home Chat', at: now - 1000 + i},
      createdAt: now - 1000 + i,
      status: 'ignored'
    });
  }
  seeded.push({
    id: `c-${now}-beef`,
    text: 'owner 决定：不要把 Neovim 配置写入记忆。',
    date: '',
    reason: '',
    source: {chatId: 'home', title: 'Home Chat', at: now},
    createdAt: now,
    status: 'ignored'
  });
  seeded.push({
    id: `c-${now}-pend`,
    text: '待确认候选不应视为已忽略。',
    date: '',
    reason: '',
    source: {chatId: 'home', title: 'Home Chat', at: now},
    createdAt: now,
    status: 'pending'
  });
  env.store.writeMemoryCandidates(bot.id, {candidates: seeded, updatedAt: now});

  // 纯函数校验：ignoredTexts 命中 add → skipped ignored、noop（不写任何变更）
  const raw = makeMemory(['- 2027-01-01：事实一。']);
  const plan = planTidyOps({
    ops: [{op: 'add', text: 'owner 决定：不要把 Neovim 配置写入记忆。', date: '2027-01-10'}],
    memoryRaw: raw,
    today: '2027-01-10',
    ignoredTexts: ['owner 决定：不要把 Neovim 配置写入记忆。']
  });
  assert.equal(plan.status, 'noop');
  assert.deepEqual(plan.skipped, [{op: 'add', reason: 'ignored'}]);
  assert.deepEqual(plan.learned, []);

  env.aiState.tidy = () => ({
    ops: [
      {op: 'add', text: 'OWNER 决定：不要把   Neovim 配置写入记忆。', date: '2027-01-10'},
      {op: 'add', text: 'owner 整理出的新事实。', date: '2027-01-10'}
    ]
  });
  const run = await env.tidy.startManual(bot.id);
  const result = await run.done;
  assert.equal(env.aiCalls.tidyUpMemory.length, 1);
  const input = env.aiCalls.tidyUpMemory[0];
  assert.ok(Array.isArray(input.ignoredCandidates), 'tidy-up 输入附 ignoredCandidates');
  assert.ok(input.ignoredCandidates.length > 0 && input.ignoredCandidates.length <= TIDY_INPUT_IGNORED_MAX);
  assert.ok(input.ignoredCandidates.join('\n').length <= TIDY_INPUT_IGNORED_CHARS);
  assert.ok(input.ignoredCandidates.includes('owner 决定：不要把 Neovim 配置写入记忆。'), '最新已忽略候选进入清单');
  assert.equal(input.ignoredCandidates.some((text) => text.includes('待确认候选')), false, 'pending 不在忽略清单');
  assert.equal(input.ignoredCandidates.some((text) => text.includes('Neovim') && text !== 'owner 决定：不要把 Neovim 配置写入记忆。'), false);

  // 落盘：已忽略内容被跳过（skipped ignored），只有新事实写入 MEMORY
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.last.learned, ['- 2027-01-10：owner 整理出的新事实。']);
  assert.ok(result.last.skipped.some((item) => item.op === 'add' && item.reason === 'ignored'));
  const after = fs.readFileSync(path.join(env.store.botDir(bot.id), 'MEMORY.md'), 'utf8');
  assert.equal(after.includes('Neovim'), false, '已忽略内容未被 tidy-up 写回 MEMORY');
  assert.match(after, /owner 整理出的新事实/);
});
