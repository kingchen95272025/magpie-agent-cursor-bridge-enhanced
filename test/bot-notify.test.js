import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOT_NOTIFY_TYPES,
  BOT_RUN_EVENT_PREFIX,
  annotateBotFeed,
  botEventTypeForRun
} from '../control/bot-notify.js';

const NOW = 1_800_000_000_000;

const BOTS = [
  {id: 'bot-1', name: '值班'},
  {id: 'bot-2', name: '巡检'}
];

const BOT_SESSIONS = {
  version: 1,
  sessions: {
    'sess-home': {botId: 'bot-1', chatId: 'home', title: 'Home Chat', kind: 'home'},
    'sess-new': {botId: 'bot-1', chatId: 'c1', title: '自动化 · 巡检', kind: 'chat'}
  },
  home: {'bot-1': 'sess-home'}
};

function baseFeed(overrides = {}) {
  return {
    ok: true,
    now: NOW,
    cursor: '12345',
    host: 'device-host',
    settingsVersion: 7,
    pending: [],
    events: [],
    active: [],
    ...overrides
  };
}

function annotate(feed, options = {}) {
  const {
    botModeEnabled = true,
    bots = BOTS,
    botSessions = BOT_SESSIONS,
    runs = [],
    automations = null,
    sessions = null,
    resolveTurnId = null,
    window = {since: 0, until: NOW, overlapMs: 0},
    now = () => NOW,
    synthesizeEvents = true
  } = options;
  return annotateBotFeed({
    feed,
    botModeEnabled,
    bots,
    botSessions,
    runs,
    automations,
    sessions,
    resolveTurnId,
    window,
    now,
    synthesizeEvents
  });
}

function automationRun(overrides = {}) {
  return {
    runId: 'r-auto-1',
    botId: 'bot-1',
    automationId: 'a-1',
    automationName: 'Issue 巡检',
    trigger: 'schedule',
    label: '定时 · Issue 巡检',
    sessionId: 'sess-home',
    turnId: 'turn-1',
    status: 'completed',
    startedAt: 1000,
    finishedAt: 5000,
    summary: '完成',
    error: '',
    ...overrides
  };
}

test('botEventTypeForRun maps run statuses to Bot notification types', () => {
  assert.equal(botEventTypeForRun('completed'), BOT_NOTIFY_TYPES.done);
  for (const status of ['failed', 'error', 'timeout', 'interrupted', 'cancelled', 'canceled', 'FAILED']) {
    assert.equal(botEventTypeForRun(status), BOT_NOTIFY_TYPES.failed, status);
  }
  for (const status of ['skipped', 'running', '', null, undefined, 'weird']) {
    assert.equal(botEventTypeForRun(status), '', String(status));
  }
  assert.equal(BOT_NOTIFY_TYPES.done, 'bot_done');
  assert.equal(BOT_NOTIFY_TYPES.failed, 'bot_failed');
  assert.equal(BOT_NOTIFY_TYPES.ask, 'bot_ask');
  assert.equal(BOT_NOTIFY_TYPES.approval, 'bot_approval');
});

test('non-bot feed items pass through unchanged and top-level fields are preserved', () => {
  const feed = baseFeed({
    pending: [{interactionId: 'i-1', kind: 'ask_question', conversationId: 'conv-plain', conversationTitle: '普通会话', projectName: 'proj', subagent: false, question: '继续吗？'}],
    events: [{id: 'db1:completed', type: 'done', runId: 'db1', conversationId: 'conv-plain', title: '普通会话', projectName: 'proj', at: 3000, failure: ''}],
    active: [{conversationId: 'conv-plain', conversationTitle: '普通会话', projectName: 'proj', state: 'model', label: '模型生成中', model: 'm', tools: [], startedAt: 1000}]
  });
  const out = annotate(feed, {runs: []});
  assert.deepEqual(out.pending, feed.pending);
  assert.deepEqual(out.events, feed.events);
  assert.deepEqual(out.active, feed.active);
  assert.equal(out.ok, true);
  assert.equal(out.now, NOW);
  assert.equal(out.cursor, '12345');
  assert.equal(out.host, 'device-host');
  assert.equal(out.settingsVersion, 7);
});

test('pending and active items for Bot sessions are annotated; botMode off filters all Bot items', () => {
  const pendingBotAsk = {interactionId: 'i-ask', kind: 'ask_question', conversationId: 'sess-home', conversationTitle: 'Home Chat', subagent: false};
  const pendingBotApproval = {interactionId: 'i-appr', kind: 'exec_approval', conversationId: 'sess-new', conversationTitle: '自动化 · 巡检', subagent: true};
  const pendingPlain = {interactionId: 'i-plain', kind: 'ask_question', conversationId: 'conv-plain', conversationTitle: '普通会话', subagent: false};
  const activeBot = {conversationId: 'sess-home', conversationTitle: 'Home Chat', state: 'model', label: '模型生成中', startedAt: 10};
  const activePlain = {conversationId: 'conv-plain', conversationTitle: '普通会话', state: 'tool', label: '等待客户端返回工具结果', startedAt: 5};
  const feed = baseFeed({pending: [pendingBotAsk, pendingBotApproval, pendingPlain], active: [activeBot, activePlain]});

  const on = annotate(feed, {runs: []});
  assert.equal(on.pending.length, 3);
  assert.equal(on.pending[0].botId, 'bot-1');
  assert.equal(on.pending[0].botName, '值班');
  assert.equal(on.pending[0].kind, 'ask_question');
  assert.equal(on.pending[1].botId, 'bot-1');
  assert.equal(on.pending[1].botName, '值班');
  assert.equal(Object.hasOwn(on.pending[2], 'botId'), false);
  assert.equal(on.active.length, 2);
  assert.equal(on.active[0].botId, 'bot-1');
  assert.equal(on.active[0].botName, '值班');
  assert.equal(Object.hasOwn(on.active[1], 'botName'), false);
  assert.equal(Object.hasOwn(on.active[1], 'botId'), false);

  const off = annotate(feed, {runs: [], botModeEnabled: false});
  assert.deepEqual(off.pending.map((item) => item.interactionId), ['i-plain']);
  assert.deepEqual(off.active.map((item) => item.conversationId), ['conv-plain']);
});

test('manual Bot session events keep done/failed with botId/botName; automation run events are rewritten and generic done/failed suppressed', () => {
  const runs = [
    automationRun({runId: 'r-auto-1', turnId: 'turn-1', status: 'completed', startedAt: 60_000, finishedAt: 100_000}),
    automationRun({runId: 'r-auto-2', turnId: 'turn-2', status: 'failed', startedAt: 160_000, finishedAt: 200_000, error: '模型错误'}),
    automationRun({runId: 'r-auto-3', turnId: 'turn-3', status: 'completed', startedAt: 260_000, finishedAt: 300_000})
  ];
  const feed = baseFeed({
    events: [
      {id: 'db1:completed', type: 'done', runId: 'db1', conversationId: 'sess-home', title: 'Home Chat', projectName: 'proj', at: 100_000, failure: ''},
      {id: 'db-manual:completed', type: 'done', runId: 'db-manual', conversationId: 'sess-home', title: 'Home Chat', projectName: 'proj', at: 150_000, failure: ''},
      {id: 'db2:failed', type: 'failed', runId: 'db2', conversationId: 'sess-new', title: '自动化 · 巡检', projectName: 'proj', at: 200_000, failure: 'disk full'},
      {id: 'db3:failed', type: 'failed', runId: 'db3', conversationId: 'sess-home', title: 'Home Chat', projectName: 'proj', at: 300_000, failure: 'stale failure'},
      {id: 'db-plain:completed', type: 'done', runId: 'db-plain', conversationId: 'conv-plain', title: '普通会话', projectName: 'proj', at: 350_000, failure: ''}
    ]
  });
  const out = annotate(feed, {runs, resolveTurnId: {db1: 'turn-1', db2: 'turn-2', db3: 'turn-3'}});
  assert.equal(out.events.length, 5);
  const byId = new Map(out.events.map((event) => [event.id, event]));

  const autoDone = byId.get('botrun:r-auto-1');
  assert.equal(autoDone.type, 'bot_done');
  assert.equal(autoDone.botId, 'bot-1');
  assert.equal(autoDone.botName, '值班');
  assert.equal(autoDone.automationName, 'Issue 巡检');
  assert.equal(autoDone.runId, 'r-auto-1');
  // 改写统一为稳定 id 后，仍保留原事件的会话与展示字段
  assert.equal(autoDone.conversationId, 'sess-home');
  assert.equal(autoDone.title, 'Home Chat');
  assert.equal(autoDone.projectName, 'proj');
  assert.equal(autoDone.at, 100_000);
  assert.equal(Object.hasOwn(autoDone, 'generic'), false);

  const manual = byId.get('db-manual:completed');
  assert.equal(manual.type, 'done');
  assert.equal(manual.botId, 'bot-1');
  assert.equal(manual.botName, '值班');
  assert.equal(Object.hasOwn(manual, 'automationName'), false);

  const autoFailed = byId.get('botrun:r-auto-2');
  assert.equal(autoFailed.type, 'bot_failed');
  assert.equal(autoFailed.botId, 'bot-1');
  assert.equal(autoFailed.botName, '值班');
  assert.equal(autoFailed.automationName, 'Issue 巡检');
  assert.equal(autoFailed.failure, 'disk full');
  assert.equal(autoFailed.runId, 'r-auto-2');
  assert.equal(autoFailed.conversationId, 'sess-new');
  assert.equal(autoFailed.title, '自动化 · 巡检');

  // 通用 failed 但对应 run 实为 completed：按 run 状态改写为 bot_done 并清空 failure
  const completedButFailedEvent = byId.get('botrun:r-auto-3');
  assert.equal(completedButFailedEvent.type, 'bot_done');
  assert.equal(completedButFailedEvent.failure, '');
  assert.equal(completedButFailedEvent.automationName, 'Issue 巡检');
  assert.equal(completedButFailedEvent.runId, 'r-auto-3');

  const plain = byId.get('db-plain:completed');
  assert.equal(plain.type, 'done');
  assert.equal(Object.hasOwn(plain, 'botId'), false);

  // 自动化 run 事件统一 id=botrun:<runId>（不再保留 <dbRunId>:completed 形态），
  // 且每个 run 只出现一条（全部已由通用事件改写代表 → 不再合成）
  const botRunIds = out.events.map((event) => event.id).filter((id) => String(id).startsWith(BOT_RUN_EVENT_PREFIX));
  assert.deepEqual(botRunIds, ['botrun:r-auto-1', 'botrun:r-auto-2', 'botrun:r-auto-3']);
  assert.equal(out.events.some((event) => ['db1:completed', 'db2:failed', 'db3:failed'].includes(event.id)), false);
});

test('terminal automation runs without done/failed annotation synthesize botrun:<runId> events; skipped/running excluded', () => {
  const runs = [
    automationRun({runId: 'r-timeout', status: 'timeout', error: '运行超时', startedAt: 1000, finishedAt: 5000, trigger: 'schedule'}),
    automationRun({runId: 'r-interrupted', status: 'interrupted', error: '', startedAt: 1000, finishedAt: 6000, trigger: 'once'}),
    automationRun({runId: 'r-sendfail', status: 'failed', error: '发送失败：agent host down', startedAt: 1000, finishedAt: 7000, trigger: 'event'}),
    automationRun({runId: 'r-ok', status: 'completed', error: '', finishedAt: 8000, trigger: 'schedule'}),
    automationRun({runId: 'r-skip', status: 'skipped', reason: 'busy', finishedAt: 9000}),
    automationRun({runId: 'r-running', status: 'running', startedAt: 9500, finishedAt: undefined})
  ];
  const sessions = {'sess-home': {title: 'Home Chat', projectName: 'proj'}};
  const out = annotate(baseFeed(), {runs, sessions, window: {since: 0, until: 10000, overlapMs: 0}});

  assert.equal(out.events.length, 4);
  assert.deepEqual(out.events.map((event) => event.id), ['botrun:r-timeout', 'botrun:r-interrupted', 'botrun:r-sendfail', 'botrun:r-ok']);
  const byId = new Map(out.events.map((event) => [event.id, event]));

  const timeout = byId.get('botrun:r-timeout');
  assert.equal(timeout.type, 'bot_failed');
  assert.equal(timeout.failure, '运行超时');
  assert.equal(timeout.botId, 'bot-1');
  assert.equal(timeout.botName, '值班');
  assert.equal(timeout.automationName, 'Issue 巡检');
  assert.equal(timeout.conversationId, 'sess-home');
  assert.equal(timeout.title, 'Home Chat');
  assert.equal(timeout.projectName, 'proj');
  assert.equal(timeout.at, 5000);
  assert.equal(timeout.runId, 'r-timeout');
  assert.equal(timeout.trigger, 'schedule');

  assert.equal(byId.get('botrun:r-interrupted').type, 'bot_failed');
  assert.equal(byId.get('botrun:r-sendfail').type, 'bot_failed');
  assert.equal(byId.get('botrun:r-sendfail').failure, '发送失败：agent host down');
  assert.equal(byId.get('botrun:r-sendfail').trigger, 'event');

  const ok = byId.get('botrun:r-ok');
  assert.equal(ok.type, 'bot_done');
  assert.equal(ok.failure, '');
  assert.equal(byId.has('botrun:r-skip'), false);
  assert.equal(byId.has('botrun:r-running'), false);

  // window 过滤（按 finishedAt；overlapMs=0）
  const windowed = annotate(baseFeed(), {runs, sessions, window: {since: 6500, until: 8000, overlapMs: 0}});
  assert.deepEqual(windowed.events.map((event) => event.id), ['botrun:r-sendfail', 'botrun:r-ok']);

  // 关闭合成
  const noSynth = annotate(baseFeed(), {runs, sessions, synthesizeEvents: false});
  assert.equal(noSynth.events.length, 0);
});

test('synthesized events dedupe against existing feed ids and sort by at', () => {
  const runs = [
    automationRun({runId: 'r-b', status: 'completed', finishedAt: 9000, turnId: 'turn-b'}),
    automationRun({runId: 'r-a', status: 'timeout', error: '运行超时', finishedAt: 6000, turnId: 'turn-a'})
  ];
  const feed = baseFeed({
    events: [
      {id: 'botrun:r-a', type: 'bot_failed', runId: 'r-a', conversationId: 'sess-home', at: 6000, botId: 'bot-1', botName: '值班', automationName: 'Issue 巡检', failure: '运行超时'},
      {id: 'db-x:completed', type: 'done', runId: 'db-x', conversationId: 'conv-plain', at: 3000, title: '普通队列'}
    ]
  });
  const out = annotate(feed, {runs, resolveTurnId: {}});
  const ids = out.events.map((event) => event.id);
  assert.equal(ids.filter((id) => id === 'botrun:r-a').length, 1);
  assert.equal(ids.includes('botrun:r-b'), true);
  assert.equal(ids.includes('db-x:completed'), true);
  // 旧事件按 at 升序重新排序（合成分支统一排序）
  assert.deepEqual(ids, ['db-x:completed', 'botrun:r-a', 'botrun:r-b']);
});

test('fallback matching by session + time when turnId association is unavailable', () => {
  const runs = [
    automationRun({runId: 'r-fb', turnId: '', status: 'completed', startedAt: 1_000_000, finishedAt: 1_060_000})
  ];
  const feed = baseFeed({
    events: [
      {id: 'db1:completed', type: 'done', runId: 'db1', conversationId: 'sess-home', title: 'Home Chat', at: 1_060_000, failure: ''}
    ]
  });
  const out = annotate(feed, {runs});
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].id, 'botrun:r-fb');
  assert.equal(out.events[0].runId, 'r-fb');
  assert.equal(out.events[0].type, 'bot_done');
  assert.equal(out.events[0].automationName, 'Issue 巡检');
  assert.equal(out.events[0].conversationId, 'sess-home');
  assert.equal(out.events[0].title, 'Home Chat');

  // 超出容差（默认 5000ms）：不关联自动化 run → 保留手动 done 并带 bot 注解
  const runs2 = [automationRun({runId: 'r-far', turnId: '', startedAt: 1_000_000, finishedAt: 1_060_000})];
  const feed2 = baseFeed({
    events: [
      {id: 'db-far:completed', type: 'done', runId: 'db-far', conversationId: 'sess-home', at: 1_060_000 + 60_000, title: 'Home Chat', failure: ''}
    ]
  });
  const out2 = annotate(feed2, {runs: runs2, window: {since: 0, until: NOW, overlapMs: 0}});
  const manual = out2.events.find((event) => event.id === 'db-far:completed');
  assert.equal(manual.type, 'done');
  assert.equal(manual.botId, 'bot-1');
  assert.equal(manual.botName, '值班');
  // 未被注解的自动化 run 走终态合成
  const synth = out2.events.find((event) => event.id === 'botrun:r-far');
  assert.ok(synth);
  assert.equal(synth.type, 'bot_done');

  // 事件自带 turnId 字段时直接关联（无需 resolveTurnId）
  const runs3 = [automationRun({runId: 'r-direct', turnId: 'turn-direct', startedAt: 1_000_000, finishedAt: 1_060_000})];
  const feed3 = baseFeed({
    events: [
      {id: 'db-direct:completed', type: 'done', runId: 'db-direct', turnId: 'turn-direct', conversationId: 'sess-home', at: 1_060_000, failure: ''}
    ]
  });
  const out3 = annotate(feed3, {runs: runs3});
  assert.equal(out3.events.length, 1);
  assert.equal(out3.events[0].id, 'botrun:r-direct');
  assert.equal(out3.events[0].runId, 'r-direct');
  assert.equal(out3.events[0].type, 'bot_done');
  assert.equal(out3.events[0].automationName, 'Issue 巡检');

  // resolveTurnId 可为对象映射
  const runs4 = [automationRun({runId: 'r-map', turnId: 'turn-map', status: 'failed', startedAt: 1_000_000, finishedAt: 1_060_000, error: '模型错误'})];
  const feed4 = baseFeed({
    events: [
      {id: 'db-map:failed', type: 'failed', runId: 'db-map', conversationId: 'sess-home', at: 1_060_000, failure: ''}
    ]
  });
  const out4 = annotate(feed4, {runs: runs4, resolveTurnId: {['db-map']: 'turn-map'}});
  assert.equal(out4.events[0].id, 'botrun:r-map');
  assert.equal(out4.events[0].runId, 'r-map');
  assert.equal(out4.events[0].type, 'bot_failed');
  assert.equal(out4.events[0].automationName, 'Issue 巡检');
  assert.equal(out4.events[0].failure, '模型错误');
});

test('automationName falls back to the automations list; manual Bot failed event keeps failed + botId/botName', () => {
  const runs = [automationRun({runId: 'r-no-name', automationName: '', status: 'completed', startedAt: 290_000, finishedAt: 300_000})];
  const automations = [{id: 'a-1', name: 'Issue 巡检', botId: 'bot-1'}];
  const feed = baseFeed({
    events: [
      {id: 'db-manual:failed', type: 'failed', runId: 'db-manual', conversationId: 'sess-home', title: 'Home Chat', at: 40_000, failure: '模型错误'},
      {id: 'db-auto:completed', type: 'done', runId: 'db-auto', turnId: 'turn-1', conversationId: 'sess-home', title: 'Home Chat', at: 300_000, failure: ''}
    ]
  });
  const out = annotate(feed, {runs, automations});
  const manual = out.events.find((event) => event.id === 'db-manual:failed');
  assert.equal(manual.type, 'failed');
  assert.equal(manual.botId, 'bot-1');
  assert.equal(manual.botName, '值班');
  assert.equal(manual.failure, '模型错误');
  const auto = out.events.find((event) => event.id === 'botrun:r-no-name');
  assert.ok(auto);
  assert.equal(auto.type, 'bot_done');
  assert.equal(auto.runId, 'r-no-name');
  assert.equal(auto.automationName, 'Issue 巡检');
});

test('botMode off filters Bot items from pending, events (including synthesized) and active while keeping plain items', () => {
  const runs = [automationRun({runId: 'r-synth', status: 'timeout', error: '运行超时', startedAt: 60_000, finishedAt: 200_000, turnId: 'turn-none'})];
  const feed = baseFeed({
    pending: [
      {interactionId: 'i-bot', kind: 'ask_question', conversationId: 'sess-home', conversationTitle: 'Home Chat'},
      {interactionId: 'i-plain', kind: 'exec_approval', conversationId: 'conv-plain', conversationTitle: '普通会话'}
    ],
    events: [
      {id: 'db-manual:completed', type: 'done', runId: 'db-manual', conversationId: 'sess-home', title: 'Home Chat', at: 40_000, failure: ''},
      {id: 'db-plain:completed', type: 'done', runId: 'db-plain', conversationId: 'conv-plain', title: '普通会话', at: 45_000, failure: ''},
      {id: 'botrun:r-cached', type: 'bot_done', conversationId: 'sess-home', at: 300_000, botId: 'bot-1', botName: '值班', automationName: 'Issue 巡检', failure: ''}
    ],
    active: [
      {conversationId: 'sess-home', conversationTitle: 'Home Chat', state: 'model', label: '模型生成中', startedAt: 10},
      {conversationId: 'conv-plain', conversationTitle: '普通会话', state: 'model', label: '模型生成中', startedAt: 10}
    ]
  });
  const out = annotate(feed, {runs, botModeEnabled: false});
  assert.deepEqual(out.pending.map((item) => item.interactionId), ['i-plain']);
  assert.deepEqual(out.events.map((event) => event.id), ['db-plain:completed']);
  assert.deepEqual(out.active.map((item) => item.conversationId), ['conv-plain']);
  assert.equal(out.pending.length + out.events.length + out.active.length, 3);
  // 非 Bot 项保持原样
  assert.equal(out.events[0].type, 'done');
  assert.equal(Object.hasOwn(out.events[0], 'botId'), false);

  // Bot 模式开启时全量返回（服务端不做类型开关过滤）
  const on = annotate(feed, {runs, botModeEnabled: true});
  assert.equal(on.pending.length, 2);
  assert.equal(on.active.length, 2);
  assert.equal(on.events.some((event) => event.id === 'db-manual:completed' && event.type === 'done' && event.botName === '值班'), true);
  assert.equal(on.events.some((event) => event.type === 'bot_done'), true);
  assert.equal(on.events.some((event) => event.id === 'botrun:r-synth' && event.type === 'bot_failed'), true);
});

test('botSessions accepts plain session→botId map and bots as object map', () => {
  const feed = baseFeed({
    pending: [{interactionId: 'i-1', kind: 'ask_question', conversationId: 'sess-home', conversationTitle: 'Home Chat'}]
  });
  const out = annotate(feed, {
    runs: [],
    bots: {['bot-1']: {name: '值班'}},
    botSessions: {'sess-home': 'bot-1'}
  });
  assert.equal(out.pending[0].botId, 'bot-1');
  assert.equal(out.pending[0].botName, '值班');
});

test('same automation run keeps stable botrun:<runId> id across windows (generic rewrite then synthesized)', () => {
  // 真机回归：首次窗口包含 bridge.db 通用 done 事件（改写），游标跨过其 at 后
  // 下一次窗口不含通用事件、但 runs.jsonl 终态仍被窗口命中（合成）；
  // 两次必须返回同一 id=botrun:<automationRunId> 与同一 runId，App 才能按 event id 去重。
  const run = automationRun({
    runId: 'r-stable', turnId: 'turn-stable', status: 'completed',
    startedAt: 1_000_000, finishedAt: 1_060_000
  });
  const dbEvent = {
    id: 'db-run-1:completed', type: 'done', runId: 'db-run-1',
    conversationId: 'sess-home', title: 'Home Chat', projectName: 'proj', at: 1_050_000, failure: ''
  };
  const resolveTurnId = {'db-run-1': 'turn-stable'};

  // 第一次：窗口含 db 通用事件 → 改写
  const first = annotate(baseFeed({events: [dbEvent]}), {
    runs: [run], resolveTurnId, window: {since: 0, until: 1_200_000, overlapMs: 0}
  });
  assert.equal(first.events.length, 1);
  const rewritten = first.events[0];
  assert.equal(rewritten.id, 'botrun:r-stable');
  assert.equal(rewritten.runId, 'r-stable');
  assert.equal(rewritten.type, 'bot_done');
  assert.equal(rewritten.botId, 'bot-1');
  assert.equal(rewritten.botName, '值班');
  assert.equal(rewritten.automationName, 'Issue 巡检');
  assert.equal(rewritten.conversationId, 'sess-home');
  assert.equal(rewritten.title, 'Home Chat');
  assert.equal(rewritten.projectName, 'proj');
  assert.equal(rewritten.at, 1_050_000);

  // 第二次：游标推进到 db 事件之后（不再包含通用事件）；runs.jsonl 终态仍被
  // since - overlap 窗口命中（finishedAt 晚于 db 事件的 at 约 2s）→ 合成
  const sessions = {'sess-home': {title: 'Home Chat', projectName: 'proj'}};
  const second = annotate(baseFeed({events: []}), {
    runs: [run], sessions, resolveTurnId, window: {since: 1_056_000, until: 1_200_000, overlapMs: 1000}
  });
  assert.equal(second.events.length, 1);
  const synthesized = second.events[0];
  assert.equal(synthesized.id, rewritten.id, '跨窗口 id 必须稳定一致');
  assert.equal(synthesized.runId, rewritten.runId);
  assert.equal(synthesized.id, 'botrun:r-stable');
  assert.equal(synthesized.runId, 'r-stable');
  assert.equal(synthesized.type, rewritten.type);
  assert.equal(synthesized.botId, rewritten.botId);
  assert.equal(synthesized.botName, rewritten.botName);
  assert.equal(synthesized.automationName, rewritten.automationName);
  assert.equal(synthesized.conversationId, 'sess-home');
  assert.equal(synthesized.title, 'Home Chat');
  assert.equal(synthesized.failure, '');

  // failed run 同样跨窗口稳定（bot_failed）
  const failRun = automationRun({
    runId: 'r-stable-fail', turnId: 'turn-fail', status: 'failed',
    startedAt: 1_000_000, finishedAt: 1_060_000, error: '模型错误'
  });
  const failDbEvent = {
    id: 'db-run-2:failed', type: 'failed', runId: 'db-run-2',
    conversationId: 'sess-home', title: 'Home Chat', projectName: 'proj', at: 1_054_000, failure: 'generic failure'
  };
  const failFirst = annotate(baseFeed({events: [failDbEvent]}), {
    runs: [failRun], resolveTurnId: {'db-run-2': 'turn-fail'}, window: {since: 0, until: 1_200_000, overlapMs: 0}
  });
  const failSecond = annotate(baseFeed({events: []}), {
    runs: [failRun], sessions, resolveTurnId: {'db-run-2': 'turn-fail'}, window: {since: 1_056_000, until: 1_200_000, overlapMs: 1000}
  });
  assert.equal(failFirst.events[0].id, 'botrun:r-stable-fail');
  assert.equal(failSecond.events[0].id, failFirst.events[0].id);
  assert.equal(failSecond.events[0].runId, 'r-stable-fail');
  assert.equal(failFirst.events[0].type, 'bot_failed');
  assert.equal(failSecond.events[0].type, 'bot_failed');
  assert.equal(failSecond.events[0].failure, '模型错误');
  // 改写优先沿用原事件的 failure（非空时）
  assert.equal(failFirst.events[0].failure, 'generic failure');

  // 同一 feed 同时出现 db 通用事件与预置 botrun:<runId> 事件：只输出一条（含两种顺序）
  const preexisting = {
    id: 'botrun:r-stable', type: 'bot_done', runId: 'r-stable', conversationId: 'sess-home',
    title: 'Home Chat', projectName: 'proj', at: 1_060_000, failure: '',
    botId: 'bot-1', botName: '值班', automationName: 'Issue 巡检'
  };
  const mixedA = annotate(baseFeed({events: [dbEvent, {...preexisting}]}), {
    runs: [run], resolveTurnId, window: {since: 0, until: 1_200_000, overlapMs: 0}
  });
  assert.equal(mixedA.events.length, 1);
  assert.equal(mixedA.events[0].id, 'botrun:r-stable');
  const mixedB = annotate(baseFeed({events: [{...preexisting}, dbEvent]}), {
    runs: [run], resolveTurnId, window: {since: 0, until: 1_200_000, overlapMs: 0}
  });
  assert.equal(mixedB.events.length, 1);
  assert.equal(mixedB.events[0].id, 'botrun:r-stable');
  assert.equal(mixedB.events.some((event) => event.id === 'db-run-1:completed'), false);
});

test('preexisting botrun event is enriched from runs when missing bot annotations', () => {
  const run = automationRun({runId: 'r-enrich', status: 'completed', finishedAt: 5000});
  const feed = baseFeed({
    events: [
      {id: 'botrun:r-enrich', type: 'bot_done', runId: 'r-enrich', conversationId: 'sess-home', at: 5000, failure: ''}
    ]
  });
  const out = annotate(feed, {runs: [run]});
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].botId, 'bot-1');
  assert.equal(out.events[0].botName, '值班');
  assert.equal(out.events[0].automationName, 'Issue 巡检');
  // 已有该 run 的 botrun 事件 → 不再合成重复事件
  assert.equal(out.events.filter((event) => event.id === 'botrun:r-enrich').length, 1);
});
