import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {
  createExecutionServer,
  notificationEventType,
  notificationEventFromRun,
  notificationPendingItem,
  notificationActiveItem,
  pendingInteractionSummary
} from '../control/execution-server.js';
import {readFinishedRuns} from '../control/execution.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platform.current.sqlite3();
const SKIP = SQLITE ? false : '需要 sqlite3 可执行文件';
const EXECUTION_SERVER_SOURCE = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
const TOKEN_HEADER_NAME = /const TOKEN_HEADER = '([^']+)'/.exec(EXECUTION_SERVER_SOURCE)[1];

// Server clock used by the feed tests: every fixture timestamp is an offset
// from it so the settle window / cursor arithmetic is deterministic.
const FIXED = 1800000000000;
const T = (offset) => FIXED + offset;
const SETTLE = 1500; // NOTIFY_SETTLE_MS mirrored from execution-server.js

function sql(dbPath, statement) {
  return execFileSync(SQLITE, [dbPath], {input: statement, encoding: 'utf8'});
}

function S(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function parts(text) {
  return JSON.stringify({role: 'user', content: {kind: 'parts', parts: [{type: 'text', text}]}});
}

// Same temporary-home layout as execution.test.js: pathsFor() reads the
// platform env (APPDATA on Windows, XDG on Unix), so both are redirected.
function fakeRoot(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-notify-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const env = {};
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) env[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  const root = platform.pathsFor(home).config;
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, {recursive: true});
  return {home, root, dataDir, dbPath: path.join(dataDir, 'bridge.db')};
}

function request(port, {method = 'GET', path: pathname = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method, headers}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: data}));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function authToken(port, headers = {}) {
  const response = await request(port, {method: 'POST', path: '/api/execution/auth', headers});
  assert.equal(response.status, 200, `auth failed: ${response.body}`);
  return JSON.parse(response.body).token;
}

function insertConversation(dbPath, {id, workspace, query, activeRunId = null, updatedAt = 0}) {
  sql(dbPath, `
INSERT INTO conversations(conversation_id, active_run_id, updated_at_ms) VALUES (${S(id)}, ${activeRunId ? S(activeRunId) : 'NULL'}, ${Number(updatedAt) || 0});
INSERT INTO messages(conversation_id, message_id, role, origin, payload_json, created_at_ms) VALUES (${S(id)}, ${S(`${id}:prompt`)}, 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${workspace}\nIs directory a git repo: Yes\n</user_info>`))}, 1);
INSERT INTO messages(conversation_id, message_id, role, origin, payload_json, created_at_ms) VALUES (${S(id)}, ${S(`${id}:query`)}, 'user', 'runtime', ${S(parts(`<user_query>${query}</user_query>`))}, 2);
`);
}

function insertRun(dbPath, {id, conversation, status, createdAt, updatedAt, failureCategory = '', failureSummary = ''}) {
  sql(dbPath, `INSERT INTO runs(run_id, conversation_id, status, created_at_ms, updated_at_ms, failure_category, failure_summary)
    VALUES (${S(id)}, ${S(conversation)}, ${S(status)}, ${createdAt}, ${updatedAt}, ${failureCategory ? S(failureCategory) : 'NULL'}, ${failureSummary ? S(failureSummary) : 'NULL'});`);
}

// Tables read by the notification feed (overview snapshot + live state).
const NOTIFY_TABLES_SQL = `
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, completed_at_ms INTEGER, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, model_id TEXT, display_name TEXT, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER);
`;

function seedNotifyDatabase(dbPath) {
  sql(dbPath, NOTIFY_TABLES_SQL);
  const proj = '/Users/demo/proj';
  // Main conversations whose latest run ended inside the feed's next window
  // (previous cursor - 1000 .. previous cursor) unless noted otherwise.
  insertConversation(dbPath, {id: 'conv-done', workspace: proj, query: '完成任务一', updatedAt: T(-2000)});
  insertRun(dbPath, {id: 'run-done', conversation: 'conv-done', status: 'completed', createdAt: T(-9000), updatedAt: T(-2000)});

  insertConversation(dbPath, {id: 'conv-fail', workspace: proj, query: '失败任务', updatedAt: T(-2200)});
  insertRun(dbPath, {id: 'run-fail', conversation: 'conv-fail', status: 'failed', createdAt: T(-9000), updatedAt: T(-2200), failureCategory: 'gateway', failureSummary: 'HTTP 401 认证失败'});

  insertConversation(dbPath, {id: 'conv-cancel', workspace: proj, query: '被取消的任务', updatedAt: T(-2100)});
  insertRun(dbPath, {id: 'run-cancel', conversation: 'conv-cancel', status: 'cancelled', createdAt: T(-9000), updatedAt: T(-2100)});

  // A queued follow-up turn defers the notification (see the endpoint test).
  insertConversation(dbPath, {id: 'conv-queued', workspace: proj, query: '排队续跑的任务', updatedAt: T(-2300)});
  insertRun(dbPath, {id: 'run-queued', conversation: 'conv-queued', status: 'completed', createdAt: T(-9000), updatedAt: T(-2300)});

  // Two runs: only the newest run may announce the stop.
  insertConversation(dbPath, {id: 'conv-chain', workspace: proj, query: '连续两轮的任务', updatedAt: T(-1600)});
  insertRun(dbPath, {id: 'run-chain-1', conversation: 'conv-chain', status: 'completed', createdAt: T(-9000), updatedAt: T(-2400)});
  insertRun(dbPath, {id: 'run-chain-2', conversation: 'conv-chain', status: 'completed', createdAt: T(-8000), updatedAt: T(-1600)});

  // Older than any window the feed reads in these tests.
  insertConversation(dbPath, {id: 'conv-old', workspace: proj, query: '很久以前的任务', updatedAt: T(-90000)});
  insertRun(dbPath, {id: 'run-old', conversation: 'conv-old', status: 'completed', createdAt: T(-95000), updatedAt: T(-90000)});

  // Subagent conversation: excluded from the main project map.
  insertConversation(dbPath, {id: 'conv-sub', workspace: proj, query: '子代理会话', updatedAt: T(-1900)});
  sql(dbPath, `INSERT INTO messages(conversation_id, message_id, role, origin, payload_json, created_at_ms) VALUES ('conv-sub', 'conv-sub:sub', 'user', 'runtime', ${S(parts('<system_reminder>You are currently working inside a Task subagent.</system_reminder>\n<user_query>子任务</user_query>'))}, 3);`);
  insertRun(dbPath, {id: 'run-sub', conversation: 'conv-sub', status: 'completed', createdAt: T(-9000), updatedAt: T(-1900)});

  // Active conversations (running): their pending interactions drive `pending`.
  insertConversation(dbPath, {id: 'conv-active', workspace: proj, query: '等待审批', activeRunId: 'run-active', updatedAt: T(-1000)});
  insertRun(dbPath, {id: 'run-active', conversation: 'conv-active', status: 'running', createdAt: T(-5000), updatedAt: T(-1000)});

  insertConversation(dbPath, {id: 'conv-active-sub', workspace: '/Users/demo/second', query: '父会话等待子代理审批', activeRunId: 'run-active-sub', updatedAt: T(-1000)});
  insertRun(dbPath, {id: 'run-active-sub', conversation: 'conv-active-sub', status: 'running', createdAt: T(-5000), updatedAt: T(-1000)});

  // Running sessions that drive the live-activity snapshot (active[]): one
  // generating a model reply, one waiting for a tool round, one waiting for
  // the client, plus a running subagent that must stay out of the snapshot.
  insertConversation(dbPath, {id: 'conv-run-model', workspace: proj, query: '模型正在生成', activeRunId: 'run-run-model', updatedAt: T(-500)});
  insertRun(dbPath, {id: 'run-run-model', conversation: 'conv-run-model', status: 'running', createdAt: T(-5000), updatedAt: T(-500)});
  sql(dbPath, `INSERT INTO llm_calls(call_id, run_id, conversation_id, model_id, display_name, status, created_at_ms, finished_at_ms)
    VALUES ('call-run-model', 'run-run-model', 'conv-run-model', 'claude-opus', 'Opus', 'running', ${T(-400)}, NULL);`);

  insertConversation(dbPath, {id: 'conv-run-tool', workspace: proj, query: '调用工具中', activeRunId: 'run-run-tool', updatedAt: T(-600)});
  insertRun(dbPath, {id: 'run-run-tool', conversation: 'conv-run-tool', status: 'running', createdAt: T(-5000), updatedAt: T(-600)});
  sql(dbPath, `
INSERT INTO tool_rounds(round_id, run_id, status, created_at_ms, updated_at_ms) VALUES ('round-run-tool', 'run-run-tool', 'pending', ${T(-700)}, ${T(-650)});
INSERT INTO tool_round_calls(round_id, call_index, call_id, name, status, completed_at_ms) VALUES ('round-run-tool', 0, 'call-shell', 'Shell', 'pending', NULL);
INSERT INTO tool_round_calls(round_id, call_index, call_id, name, status, completed_at_ms) VALUES ('round-run-tool', 1, 'call-read', 'Read', 'pending', NULL);
`);

  insertConversation(dbPath, {id: 'conv-run-wait', workspace: proj, query: '等待客户端响应', activeRunId: 'run-run-wait', updatedAt: T(-700)});
  insertRun(dbPath, {id: 'run-run-wait', conversation: 'conv-run-wait', status: 'running', createdAt: T(-5000), updatedAt: T(-700)});

  insertConversation(dbPath, {id: 'conv-run-sub', workspace: proj, query: '运行中的子代理', activeRunId: 'run-run-sub', updatedAt: T(-800)});
  sql(dbPath, `INSERT INTO messages(conversation_id, message_id, role, origin, payload_json, created_at_ms) VALUES ('conv-run-sub', 'conv-run-sub:sub', 'user', 'runtime', ${S(parts('<system_reminder>You are currently working inside a Task subagent.</system_reminder>\n<user_query>子任务</user_query>'))}, 3);`);
  insertRun(dbPath, {id: 'run-run-sub', conversation: 'conv-run-sub', status: 'running', createdAt: T(-5000), updatedAt: T(-800)});
}

function seedServer(t) {
  const layout = fakeRoot(t);
  seedNotifyDatabase(layout.dbPath);
  fs.writeFileSync(path.join(layout.root, 'status.json'), JSON.stringify({version: '9.9.9', state: 'connected', mode: 'default'}));
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = layout.home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  return layout;
}

test('notification helpers map run statuses and pending interactions', () => {
  assert.equal(notificationEventType('completed'), 'done');
  assert.equal(notificationEventType('failed'), 'failed');
  assert.equal(notificationEventType('error'), 'failed');
  assert.equal(notificationEventType('cancelled'), '');
  assert.equal(notificationEventType('running'), '');
  assert.equal(notificationEventType(''), '');

  const done = notificationEventFromRun(
    {runId: 'run-1', conversationId: 'conv-1', status: 'completed', updatedAt: 1234, failure: ''},
    {title: '会话一', projectName: 'demo/proj', running: false}
  );
  assert.deepEqual(done, {
    id: 'run-1:completed',
    type: 'done',
    runId: 'run-1',
    conversationId: 'conv-1',
    title: '会话一',
    projectName: 'demo/proj',
    at: 1234,
    failure: ''
  });
  const failed = notificationEventFromRun(
    {runId: 'run-2', conversationId: 'conv-1', status: 'failed', updatedAt: 2345, failure: 'gateway: HTTP 401'},
    {title: '会话一', projectName: 'demo/proj', running: false}
  );
  assert.equal(failed.type, 'failed');
  assert.equal(failed.id, 'run-2:failed');
  assert.equal(failed.failure, 'gateway: HTTP 401');
  // Still running sessions and non-main / invalid ids announce nothing.
  assert.equal(notificationEventFromRun({runId: 'r', conversationId: 'c', status: 'completed'}, {running: true}), null);
  assert.equal(notificationEventFromRun({runId: 'r', conversationId: 'bad id', status: 'completed'}, {running: false}), null);
  assert.equal(notificationEventFromRun({runId: 'r', conversationId: 'c', status: 'cancelled'}, {running: false}), null);

  const approval = notificationPendingItem({
    interactionId: 'turn-1:subagent:child-1:call-2:q-1:scope:0',
    kind: 'exec_approval',
    operation: 'shell',
    command: 'npm run build\n--verbose',
    path: '/Users/demo/proj/a.js',
    toolName: '',
    toolTitle: ''
  }, {conversationId: 'conv-parent', conversationTitle: '父会话', projectName: 'demo/proj'});
  assert.equal(approval.interactionId, 'turn-1:subagent:child-1:call-2:q-1:scope:0');
  assert.equal(approval.kind, 'exec_approval');
  assert.equal(approval.conversationId, 'conv-parent');
  assert.equal(approval.conversationTitle, '父会话');
  assert.equal(approval.projectName, 'demo/proj');
  assert.equal(approval.subagent, true);
  assert.equal(approval.operation, 'shell');
  assert.equal(approval.command, 'npm run build --verbose');
  assert.equal(approval.path, '/Users/demo/proj/a.js');
  assert.equal(Object.hasOwn(approval, 'toolName'), false, 'empty optional fields stay out');

  // Explicit owner redirection (a child watch bubbling the parent's item).
  const owned = notificationPendingItem(
    {interactionId: 'turn-1:subagent:child-1:call-2:q-1:scope:0', kind: 'exec_approval', operation: 'write', ownerConversationId: 'conv-parent'},
    {conversationId: 'conv-child', conversationTitle: '父会话', projectName: 'demo/proj'}
  );
  assert.equal(owned.conversationId, 'conv-parent');
  assert.equal(owned.subagent, true);

  // Long command is clipped with an ellipsis.
  const long = notificationPendingItem(
    {interactionId: 'turn-1:q-1', kind: 'exec_approval', operation: 'shell', command: 'x'.repeat(400)},
    {conversationId: 'conv-1'}
  );
  assert.equal(long.command.length, 300);
  assert.ok(long.command.endsWith('…'));

  const question = notificationPendingItem({
    interactionId: 'turn-2:q-2',
    kind: 'ask_question',
    title: '方案确认',
    questions: [{id: 'q1', prompt: '要使用哪种方案？'}, {id: 'q2', prompt: '第二个问题'}]
  }, {conversationId: 'conv-1', conversationTitle: '重构配置加载', projectName: 'demo/proj'});
  assert.equal(question.kind, 'ask_question');
  assert.equal(question.title, '方案确认');
  assert.equal(question.question, '要使用哪种方案？');
  assert.equal(question.questionCount, 2);
  assert.equal(question.subagent, false);
  assert.equal(Object.hasOwn(question, 'operation'), false);

  assert.equal(notificationPendingItem({interactionId: 'i', kind: 'other'}, {conversationId: 'conv-1'}), null);
  assert.equal(notificationPendingItem({interactionId: '', kind: 'ask_question'}, {conversationId: 'conv-1'}), null);
  assert.equal(notificationPendingItem({interactionId: 'i', kind: 'ask_question'}, {conversationId: 'bad id|'}), null);
  assert.equal(notificationPendingItem(null, {conversationId: 'conv-1'}), null);
});

test('notificationActiveItem maps live states with a waiting fallback', () => {
  const session = {id: 'conv-1', title: '修复登录页样式问题', projectName: 'tools/proj', updatedAt: 5000};

  const model = notificationActiveItem(session, {state: 'model', model: 'Opus', startedAt: 4000});
  assert.deepEqual(model, {
    conversationId: 'conv-1',
    conversationTitle: '修复登录页样式问题',
    projectName: 'tools/proj',
    state: 'model',
    label: '模型生成中',
    model: 'Opus',
    tools: [],
    startedAt: 4000
  });

  const tool = notificationActiveItem(session, {
    state: 'tool', names: ['Shell', 'Read', 'Edit', 'Task'], startedAt: 4100
  });
  assert.equal(tool.state, 'tool');
  assert.equal(tool.label, '等待客户端返回工具结果');
  assert.deepEqual(tool.tools, ['Shell', 'Read', 'Edit'], 'at most three tools');
  assert.equal(tool.model, '');
  assert.equal(tool.startedAt, 4100);

  // Duplicate tool names collapse; empty names are dropped.
  const deduped = notificationActiveItem(session, {state: 'tool', names: ['Shell', 'Shell', '', 'Read']});
  assert.deepEqual(deduped.tools, ['Shell', 'Read']);
  assert.equal(deduped.startedAt, 5000, 'startedAt falls back to the session update time');

  // `idle` (and any unknown reading) falls back to waiting for a running session.
  for (const live of [{state: 'idle'}, {state: ''}, null]) {
    const waiting = notificationActiveItem(session, live);
    assert.equal(waiting.state, 'waiting');
    assert.equal(waiting.label, '等待客户端响应');
    assert.equal(waiting.model, '');
    assert.deepEqual(waiting.tools, []);
    assert.equal(waiting.startedAt, 5000);
  }

  // The title is clipped to 40 characters with an ellipsis.
  const long = notificationActiveItem({...session, title: '长'.repeat(60)}, {state: 'waiting'});
  assert.equal(long.conversationTitle.length, 40);
  assert.ok(long.conversationTitle.endsWith('…'));

  // Invalid ids and missing sessions produce nothing.
  assert.equal(notificationActiveItem({id: 'bad id|', title: 'x'}, {state: 'model'}), null);
  assert.equal(notificationActiveItem({id: ''}, {state: 'model'}), null);
  assert.equal(notificationActiveItem(null, {state: 'model'}), null);
});

test('readFinishedRuns windows terminal runs and keeps only stopped conversations', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-runs-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const dbPath = path.join(home, 'bridge.db');
  sql(dbPath, `
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
INSERT INTO runs VALUES ('r-in', 'c1', 'completed', 1000, 5000, NULL, NULL);
INSERT INTO runs VALUES ('r-running-old', 'c2', 'completed', 1000, 4500, NULL, NULL);
INSERT INTO runs VALUES ('r-running-new', 'c2', 'running', 2000, 4600, NULL, NULL);
INSERT INTO runs VALUES ('r-chain-old', 'c3', 'completed', 1000, 4500, NULL, NULL);
INSERT INTO runs VALUES ('r-chain-new', 'c3', 'completed', 2000, 5200, NULL, NULL);
INSERT INTO runs VALUES ('r-cancel', 'c4', 'cancelled', 1000, 4800, NULL, NULL);
INSERT INTO runs VALUES ('r-late', 'c5', 'failed', 1000, 9000, 'gateway', 'boom');
INSERT INTO runs VALUES ('r-edge-in', 'c6', 'error', 1000, 3001, 'net', 'reset');
INSERT INTO runs VALUES ('r-edge-out', 'c7', 'completed', 1000, 3000, NULL, NULL);
INSERT INTO runs VALUES ('r-until', 'c8', 'completed', 1000, 6000, NULL, NULL);
`);
  const window = {since: 4000, until: 6000, overlapMs: 1000};

  const rows = await readFinishedRuns(dbPath, window);
  const byId = new Map(rows.map((row) => [row.runId, row]));
  assert.deepEqual([...byId.keys()].sort(), ['r-chain-new', 'r-edge-in', 'r-in', 'r-until']);
  assert.equal(rows[0].runId, 'r-until', 'newest first so a capped window keeps the latest events');
  assert.equal(byId.get('r-edge-in').failure, 'net: reset');
  assert.equal(byId.get('r-in').failure, '');
  assert.equal(byId.get('r-chain-new').updatedAt, 5200);

  // latestOnly: false keeps intermediate/under-running runs as well.
  const all = await readFinishedRuns(dbPath, {...window, latestOnly: false});
  const allIds = new Set(all.map((row) => row.runId));
  assert.ok(allIds.has('r-running-old'));
  assert.ok(allIds.has('r-chain-old'));
  assert.equal(allIds.has('r-cancel'), false, 'cancelled runs never announce');
  assert.equal(allIds.has('r-late'), false, 'outside the window');

  // limit keeps the newest rows.
  const limited = await readFinishedRuns(dbPath, {...window, limit: 2});
  assert.deepEqual(limited.map((row) => row.runId), ['r-until', 'r-chain-new']);

  // Databases without failure columns still report the run (empty failure).
  const legacy = path.join(home, 'legacy.db');
  sql(legacy, `
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
INSERT INTO runs VALUES ('r-legacy', 'c1', 'completed', 1000, 5000);
`);
  const legacyRows = await readFinishedRuns(legacy, window);
  assert.equal(legacyRows.length, 1);
  assert.equal(legacyRows[0].runId, 'r-legacy');
  assert.equal(legacyRows[0].failure, '');

  // Missing database and empty windows resolve to no rows.
  assert.deepEqual(await readFinishedRuns(path.join(home, 'missing.db'), window), []);
  assert.deepEqual(await readFinishedRuns(dbPath, {...window, until: 0}), []);
});

test('notifications endpoint reports pending interactions and a baseline first', {skip: SKIP}, async (t) => {
  const layout = seedServer(t);
  const pendingByConversation = new Map([
    ['conv-active', [
      {interactionId: 'turn-a:approval-1', turnId: 'turn-a', kind: 'exec_approval', operation: 'shell', command: 'npm run build\n--verbose'},
      // The same interaction listed twice must collapse into one item.
      {interactionId: 'turn-a:approval-1', turnId: 'turn-a', kind: 'exec_approval', operation: 'shell', command: 'npm run build\n--verbose'},
      {interactionId: 'turn-a:ask-1', turnId: 'turn-a', kind: 'ask_question', title: '方案确认', questions: [{id: 'q1', prompt: '要使用哪种方案？'}, {id: 'q2', prompt: '第二个问题'}]}
    ]],
    ['conv-active-sub', [
      {interactionId: 'turn-p:subagent:conv-child:call-9:q-1:scope:0', turnId: 'turn-p', kind: 'exec_approval', operation: 'write', path: '/Users/demo/second/a.js', subagent: {childSessionId: 'conv-child'}}
    ]]
  ]);
  const control = {
    interactionsFor: (id) => ({interactions: pendingByConversation.get(id) || [], version: 1, error: ''}),
    listQueuedTurns: async () => ({turns: [], queueRevision: 1}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, log: () => {}, now: () => FIXED, agentHost: control, newSessionWaitMs: 0
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};

  // The feed sits behind the same token gate as every other /api/execution route.
  const denied = await request(port, {path: '/api/execution/notifications'});
  assert.equal(denied.status, 403);

  const first = await request(port, {path: '/api/execution/notifications', headers});
  assert.equal(first.status, 200, first.body);
  const body = JSON.parse(first.body);
  assert.equal(body.ok, true);
  assert.equal(body.now, FIXED);
  assert.equal(body.cursor, String(FIXED - SETTLE), 'cursor is the settled scan point');
  assert.deepEqual(body.events, [], 'a first poll without since is a baseline');
  assert.equal(typeof body.settingsVersion, 'number');
  assert.equal(typeof body.host?.name, 'string');

  const pending = body.pending;
  assert.equal(pending.length, 3, `pending: ${JSON.stringify(pending)}`);
  const approval = pending.find((item) => item.interactionId === 'turn-a:approval-1');
  assert.equal(approval.kind, 'exec_approval');
  assert.equal(approval.conversationId, 'conv-active');
  assert.equal(approval.conversationTitle, '等待审批');
  assert.equal(approval.projectName, 'demo/proj');
  assert.equal(approval.subagent, false);
  assert.equal(approval.operation, 'shell');
  assert.equal(approval.command, 'npm run build --verbose');

  const question = pending.find((item) => item.interactionId === 'turn-a:ask-1');
  assert.equal(question.kind, 'ask_question');
  assert.equal(question.title, '方案确认');
  assert.equal(question.question, '要使用哪种方案？');
  assert.equal(question.questionCount, 2);

  const subagent = pending.find((item) => item.interactionId === 'turn-p:subagent:conv-child:call-9:q-1:scope:0');
  assert.equal(subagent.kind, 'exec_approval');
  assert.equal(subagent.conversationId, 'conv-active-sub', 'subagent approvals target the parent conversation');
  assert.equal(subagent.conversationTitle, '父会话等待子代理审批');
  assert.equal(subagent.projectName, 'demo/second');
  assert.equal(subagent.subagent, true);
  assert.equal(subagent.operation, 'write');
  assert.equal(subagent.path, '/Users/demo/second/a.js');

  // Live-activity snapshot: running main conversations with their live state,
  // newest updated first; a running subagent stays out.
  const active = body.active;
  assert.equal(active.length, 5, `active: ${JSON.stringify(active)}`);
  assert.deepEqual(active.map((item) => item.conversationId), [
    'conv-run-model', 'conv-run-tool', 'conv-run-wait', 'conv-active', 'conv-active-sub'
  ]);
  assert.deepEqual(active[0], {
    conversationId: 'conv-run-model',
    conversationTitle: '模型正在生成',
    projectName: 'demo/proj',
    state: 'model',
    label: '模型生成中',
    model: 'Opus',
    tools: [],
    startedAt: T(-400)
  });
  assert.equal(active[1].state, 'tool');
  assert.equal(active[1].label, '等待客户端返回工具结果');
  assert.deepEqual(active[1].tools, ['Shell', 'Read']);
  assert.equal(active[1].model, '');
  assert.equal(active[1].startedAt, T(-700));
  assert.equal(active[2].state, 'waiting');
  assert.equal(active[2].label, '等待客户端响应');
  assert.equal(active[2].startedAt, T(-700));
  assert.equal(active.some((item) => item.conversationId === 'conv-run-sub'), false, 'running subagents stay out');
});

test('notifications endpoint reports finished runs since the cursor and defers queued ones', {skip: SKIP}, async (t) => {
  const layout = seedServer(t);
  let serverNow = FIXED;
  const queues = new Map([['conv-queued', [{turnId: 'turn-queued-1', text: '继续', messageId: 'm-1'}]]]);
  const control = {
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    listQueuedTurns: async ({sessionId}) => {
      const turns = queues.get(sessionId) || [];
      return {turns, queueRevision: turns.length};
    },
    noteSessionChanged: () => {},
    close: () => {}
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, log: () => {}, now: () => serverNow, agentHost: control, newSessionWaitMs: 0
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};

  const baseline = JSON.parse((await request(port, {path: '/api/execution/notifications', headers})).body);
  const since = baseline.cursor;
  assert.equal(since, String(FIXED - SETTLE));

  // Window: (since - 1000, eventUntil]. Completed / failed latest runs of
  // stopped main conversations announce; cancelled, subagent, older-than-
  // latest and queued runs stay out.
  const second = await request(port, {path: `/api/execution/notifications?since=${since}`, headers});
  assert.equal(second.status, 200, second.body);
  const body = JSON.parse(second.body);
  assert.deepEqual(body.events.map((event) => event.id), [
    'run-fail:failed',
    'run-done:completed',
    'run-chain-2:completed'
  ]);
  const failed = body.events.find((event) => event.runId === 'run-fail');
  assert.equal(failed.type, 'failed');
  assert.equal(failed.conversationId, 'conv-fail');
  assert.equal(failed.title, '失败任务');
  assert.equal(failed.projectName, 'demo/proj');
  assert.equal(failed.failure, 'gateway: HTTP 401 认证失败');
  assert.equal(failed.at, T(-2200));
  const done = body.events.find((event) => event.runId === 'run-done');
  assert.equal(done.type, 'done');
  assert.equal(done.failure, '');
  assert.equal(done.title, '完成任务一');
  // The queued conversation defers its run: the cursor does not move past it.
  assert.equal(body.events.some((event) => event.runId === 'run-queued'), false);
  assert.equal(body.cursor, since);

  // Once the queue clears, the next poll at the same cursor picks the run up
  // (already-delivered events come back in the overlap and stay deduped by id).
  // Move the clock past the queue cache TTL so the queue is read again.
  queues.delete('conv-queued');
  serverNow = FIXED + 5000;
  const third = JSON.parse((await request(port, {path: `/api/execution/notifications?since=${body.cursor}`, headers})).body);
  const ids = third.events.map((event) => event.id);
  assert.ok(ids.includes('run-queued:completed'), `pending queue cleared: ${ids.join(',')}`);
  assert.ok(ids.includes('run-done:completed'));
  assert.equal(third.events.find((event) => event.runId === 'run-queued').title, '排队续跑的任务');
  assert.equal(third.cursor, String(serverNow - SETTLE));

  // A later clock moves the cursor forward and does not replay the old window.
  serverNow = FIXED + 60000;
  const fourth = JSON.parse((await request(port, {path: `/api/execution/notifications?since=${third.cursor}`, headers})).body);
  assert.deepEqual(fourth.events, [], 'no new terminal runs after the cursor passed');
  assert.equal(fourth.cursor, String(serverNow - SETTLE));
});

test('notifications endpoint caps the live-activity snapshot at the 20 newest sessions', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  sql(layout.dbPath, NOTIFY_TABLES_SQL);
  for (let i = 0; i < 21; i += 1) {
    const suffix = String(i).padStart(2, '0');
    insertConversation(layout.dbPath, {
      id: `conv-many-${suffix}`, workspace: '/Users/demo/many', query: `任务 ${suffix}`,
      activeRunId: `run-many-${suffix}`, updatedAt: T(-1000 - i)
    });
    insertRun(layout.dbPath, {
      id: `run-many-${suffix}`, conversation: `conv-many-${suffix}`, status: 'running',
      createdAt: T(-5000), updatedAt: T(-1000 - i)
    });
  }
  fs.writeFileSync(path.join(layout.root, 'status.json'), JSON.stringify({version: '9.9.9', state: 'connected', mode: 'default'}));
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = layout.home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const control = {
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    listQueuedTurns: async () => ({turns: [], queueRevision: 1}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, log: () => {}, now: () => FIXED, agentHost: control, newSessionWaitMs: 0
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};
  const body = JSON.parse((await request(port, {path: '/api/execution/notifications', headers})).body);
  assert.equal(body.active.length, 20, `active: ${body.active.length}`);
  assert.equal(body.active[0].conversationId, 'conv-many-00', 'newest updated first');
  assert.equal(body.active[0].state, 'waiting');
  assert.equal(body.active[19].conversationId, 'conv-many-19');
  assert.equal(body.active.some((item) => item.conversationId === 'conv-many-20'), false, 'the oldest session is dropped');
});

test('pendingInteractionSummary aggregates per target conversation with dedupe and bubbling', () => {
  const watches = [
    {id: 'conv-a', interactions: [
      {interactionId: 'turn-1:approval-1', kind: 'exec_approval'},
      // Same interaction listed twice must collapse into one count.
      {interactionId: 'turn-1:approval-1', kind: 'exec_approval'},
      {interactionId: 'turn-1:ask-1', kind: 'ask_question'},
      {interactionId: 'turn-1:other-1', kind: 'other_kind'},
      {interactionId: '', kind: 'ask_question'}
    ]},
    {id: 'conv-b', interactions: [
      {interactionId: 'turn-2:approval-1', kind: 'exec_approval'},
      {interactionId: 'turn-2:approval-2', kind: 'exec_approval'}
    ]},
    // A child watch carrying the parent's bubbled interaction with an explicit
    // owner redirects to the parent and is deduped if the parent also reports it.
    {id: 'conv-child', interactions: [
      {interactionId: 'turn-3:sub:child:q-1', kind: 'ask_question', ownerConversationId: 'conv-a'},
      {interactionId: 'turn-1:ask-1', kind: 'ask_question', ownerConversationId: 'conv-a'}
    ]},
    // Invalid targets are ignored.
    {id: 'bad id|', interactions: [{interactionId: 'turn-4:ask', kind: 'ask_question'}]},
    null,
    {}
  ];
  const summary = pendingInteractionSummary(watches);
  const byId = new Map(summary.map((item) => [item.conversationId, item]));
  assert.deepEqual(byId.get('conv-a'), {conversationId: 'conv-a', approval: 1, question: 2});
  assert.deepEqual(byId.get('conv-b'), {conversationId: 'conv-b', approval: 2, question: 0});
  assert.equal(byId.has('conv-child'), false, 'bubbled items land on the owner conversation');
  assert.equal(byId.has('bad id|'), false);
  assert.equal(summary.length, 2);
  assert.deepEqual(pendingInteractionSummary(null), []);
  assert.deepEqual(pendingInteractionSummary('nope'), []);
});

test('interactions pending endpoint returns per-conversation approval/question counts', {skip: SKIP}, async (t) => {
  const layout = seedServer(t);
  const pendingByConversation = new Map([
    ['conv-active', [
      {interactionId: 'turn-a:approval-1', kind: 'exec_approval'},
      {interactionId: 'turn-a:approval-1', kind: 'exec_approval'},
      {interactionId: 'turn-a:ask-1', kind: 'ask_question'}
    ]],
    ['conv-active-sub', [
      // A subagent approval targets the parent conversation.
      {interactionId: 'turn-p:subagent:conv-child:call-9:q-1:scope:0', kind: 'exec_approval', ownerConversationId: 'conv-active'}
    ]]
  ]);
  const control = {
    interactionsFor: (id) => ({interactions: pendingByConversation.get(id) || [], version: 1, error: ''}),
    listQueuedTurns: async () => ({turns: [], queueRevision: 1}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, log: () => {}, now: () => FIXED, agentHost: control, newSessionWaitMs: 0
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};

  // Same token gate as every other /api/execution route.
  const denied = await request(port, {path: '/api/execution/interactions/pending'});
  assert.equal(denied.status, 403);

  const response = await request(port, {path: '/api/execution/interactions/pending', headers});
  assert.equal(response.status, 200, response.body);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.equal(body.now, FIXED);
  const pending = body.pending;
  assert.equal(pending.length, 1, `pending: ${JSON.stringify(pending)}`);
  assert.deepEqual(pending[0], {conversationId: 'conv-active', approval: 2, question: 1});
  // The lightweight snapshot carries no feed fields.
  for (const key of ['events', 'cursor', 'active']) assert.equal(Object.hasOwn(body, key), false, key);
});
