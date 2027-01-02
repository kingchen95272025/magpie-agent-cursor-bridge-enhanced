import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {createExecutionServer} from '../control/execution-server.js';
import {AGENT_MODES} from '../control/agent-host.js';
import {MEMORY_HEADER} from '../control/bot-memory.js';

// Bot 模式 M1 集成测试：/api/execution/bots/* 路由、发送包装（message / queue send-now）、
// context-state 写回、会话删除清理、overview/sessions/search 注解、context-sources Bot 块。
// 测试 harness 复用 test/execution.test.js 的临时 home + 假 Agent Host 模式。

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platform.current.sqlite3();
const SKIP = SQLITE ? false : '需要 sqlite3 可执行文件';
const EXECUTION_SERVER_SOURCE = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
const TOKEN_HEADER_NAME = /const TOKEN_HEADER = '([^']+)'/.exec(EXECUTION_SERVER_SOURCE)[1];

const BASE = 1800000000000;
const T = (offset) => BASE + offset;

function sql(dbPath, statement) {
  return execFileSync(SQLITE, [dbPath], {input: statement, encoding: 'utf8'});
}

function S(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function parts(text) {
  return JSON.stringify({role: 'user', content: {kind: 'parts', parts: [{type: 'text', text}]}});
}

const SCHEMA = `
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, assistant_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL, result_content TEXT, result_is_error INTEGER, completed_at_ms INTEGER, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, model_id TEXT, display_name TEXT, status TEXT NOT NULL, duration_ms INTEGER, ttft_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_tokens INTEGER, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, finish_reason TEXT, error_kind TEXT, error_message TEXT, reasoning_effort TEXT, fast INTEGER);
CREATE TABLE model_configs(model_hash TEXT, model_id TEXT, display_name TEXT, context_window_tokens INTEGER, preset_context TEXT, preset_effort TEXT, preset_fast TEXT);
CREATE INDEX llm_calls_conversation_created ON llm_calls(conversation_id, created_at_ms DESC);
`;

function seedDatabase(dbPath, conversations) {
  const rows = [];
  conversations.forEach((item, index) => {
    const created = T(index * 1000);
    const status = item.running ? 'running' : 'completed';
    const runId = `run-${item.id}`;
    rows.push(
      `INSERT INTO conversations VALUES (${S(item.id)}, ${item.running ? S(runId) : 'NULL'}, ${T(index * 1000 + 500)});`,
      `INSERT INTO runs VALUES (${S(runId)}, ${S(item.id)}, ${S(status)}, ${created}, ${created + 400}, NULL, NULL);`,
      `INSERT INTO messages VALUES (${S(item.id)}, ${S(`${item.id}-p`)}, 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${item.workspace || ''}\nIs directory a git repo: Yes\n</user_info>`))}, NULL, ${created});`,
      `INSERT INTO messages VALUES (${S(item.id)}, ${S(`${item.id}-u`)}, 'user', 'runtime', ${S(parts(`<user_query>${item.query || item.id}</user_query>`))}, NULL, ${created + 10});`
    );
  });
  sql(dbPath, `${SCHEMA}\n${rows.join('\n')}\n`);
}

function fakeRoot(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-bot-routes-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const env = {};
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CURSOR_BRIDGE_HOME']) env[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  process.env.CURSOR_BRIDGE_HOME = home;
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

function tempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-bot-ws-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return fs.realpathSync(dir);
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

function makeControl({sessions = []} = {}) {
  const queue = sessions.slice();
  let auto = 0;
  const calls = {createSession: [], setSessionTitle: [], sendUserMessage: [], sendQueuedTurnNow: [], deleteSessions: []};
  const state = {sendError: null, queuedError: null};
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: ''}),
    createSession: async (args) => {
      calls.createSession.push(args);
      const sessionId = queue.length ? queue.shift() : `conv-bot-auto-${(auto += 1)}`;
      return {sessionId};
    },
    setSessionTitle: async (args) => { calls.setSessionTitle.push(args); return {title: args.title}; },
    sendUserMessage: async (args) => {
      calls.sendUserMessage.push(args);
      if (state.sendError) throw state.sendError;
      return {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUED'};
    },
    sendQueuedTurnNow: async (args) => {
      calls.sendQueuedTurnNow.push(args);
      if (state.queuedError) throw state.queuedError;
      return {turnId: 'turn-2', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUED'};
    },
    deleteSessions: async ({sessionIds} = {}) => {
      calls.deleteSessions.push([...(sessionIds || [])]);
      return {results: (sessionIds || []).map((id) => ({sessionId: id, ok: true}))};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  return {control, calls, state};
}

function makeAi() {
  const calls = [];
  const ai = {
    generateBot: async (args) => {
      calls.push({kind: 'generateBot', args});
      if (args.brief === '触发超时') {
        const error = new Error('模型超时');
        error.statusCode = 504;
        error.code = 'model_timeout';
        throw error;
      }
      return {
        name: '巡检 Bot', glyph: '巡', tone: 'a', soul: '你负责巡检。', workspace: '', modelId: '',
        codeWork: {value: 'self', why: ''}, questions: {value: 'needs-you', why: ''}, channels: [],
        auto: null, firstMessage: '你好'
      };
    },
    rewriteSoul: async (args) => { calls.push({kind: 'rewriteSoul', args}); return {soul: '改写后的 SOUL'}; },
    suggestMemories: async (args) => {
      calls.push({kind: 'suggestMemories', args});
      return {suggestions: [{text: '巡检中发现的新事实', date: '2026-12-31', reason: '来自会话'}]};
    },
    generateAutomation: async (args) => {
      calls.push({kind: 'generateAutomation', args});
      return {name: '每日巡检', trigger: {kind: 'schedule', cron: '0 9 * * *'}, prompt: '巡检', runIn: 'home', allowWrite: false, notes: []};
    },
    polishPrompt: async (args) => { calls.push({kind: 'polishPrompt', args}); return {prompt: '润色后的提示词'}; },
    generateSessionTitle: async () => '会话标题'
  };
  return {ai, calls};
}

async function startServer(t, {layout, control, ai, workspaceRateLimits} = {}) {
  const started = await createExecutionServer({
    home: layout.home,
    port: 0,
    host: '127.0.0.1',
    log: () => {},
    agentHost: control,
    ai: ai || makeAi().ai,
    newSessionWaitMs: 0,
    ...(workspaceRateLimits ? {workspaceRateLimits} : {})
  });
  t.after(() => new Promise((resolve) => started.server.close(resolve)));
  const headers = {[TOKEN_HEADER_NAME]: started.token, 'content-type': 'application/json'};
  const authHeaders = {[TOKEN_HEADER_NAME]: started.token};
  const get = async (pathname, extra = {}) => request(started.port, {method: 'GET', path: pathname, headers: authHeaders, ...extra});
  const post = async (pathname, body = {}) => request(started.port, {
    method: 'POST', path: pathname, headers, body: JSON.stringify(body)
  });
  const patch = async (pathname, body = {}) => request(started.port, {
    method: 'PATCH', path: pathname, headers, body: JSON.stringify(body)
  });
  const put = async (pathname, body = {}) => request(started.port, {
    method: 'PUT', path: pathname, headers, body: JSON.stringify(body)
  });
  const del = async (pathname, body) => request(started.port, {
    method: 'DELETE', path: pathname, headers, ...(body === undefined ? {} : {body: JSON.stringify(body)})
  });
  const json = (response) => {
    try { return JSON.parse(response.body); } catch { return null; }
  };
  return {...started, headers, authHeaders, get, post, patch, put, del, json};
}

function writeUiSettings(layout, settings) {
  fs.writeFileSync(
    path.join(layout.root, 'execution-ui-settings.json'),
    JSON.stringify({version: 1, updatedAt: 1, settings})
  );
}

function readJsonFile(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

async function createBot(server, workspace, extra = {}) {
  const res = await server.post('/api/execution/bots', {
    name: '值班助手', soul: '你是值班助手，请遵守纪律。', workspace, ...extra
  });
  assert.equal(res.status, 200, res.body);
  const body = server.json(res);
  assert.equal(body.ok, true);
  return body.bot;
}

function botMemoryPath(botId, suffix = '') {
  return `/api/execution/bots/${encodeURIComponent(botId)}/memory${suffix}`;
}

test('bots CRUD：创建校验、列表摘要、详情、更新、404 与 keepFiles 删除', async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  const {control} = makeControl();
  const server = await startServer(t, {layout, control});

  // 鉴权沿用 /api/execution 门禁：无令牌 403
  const unauthorized = await request(server.port, {path: '/api/execution/bots'});
  assert.equal(unauthorized.status, 403);

  const empty = await server.get('/api/execution/bots');
  assert.equal(empty.status, 200);
  assert.deepEqual(server.json(empty), {
    ok: true, available: true, bots: [], pending: {question: 0, approval: 0}
  });

  // 校验失败：相对路径 / 空名称
  const badWorkspace = await server.post('/api/execution/bots', {name: '坏工作区', workspace: 'relative/path'});
  assert.equal(badWorkspace.status, 400);
  assert.equal(server.json(badWorkspace).code, 'invalid_request');
  const badName = await server.post('/api/execution/bots', {name: '   ', workspace});
  assert.equal(badName.status, 400);
  assert.equal(server.json(badName).code, 'invalid_request');

  // 创建
  const created = await server.post('/api/execution/bots', {
    name: '值班助手',
    soul: '你是值班助手，负责巡检。',
    workspace,
    tone: 'b',
    codeWork: 'self',
    questions: 'needs-you',
    channels: ['github']
  });
  assert.equal(created.status, 200, created.body);
  const createdBody = server.json(created);
  const bot = createdBody.bot;
  assert.equal(createdBody.ok, true);
  assert.match(bot.id, /^[a-z0-9-]+$/);
  assert.equal(bot.name, '值班助手');
  assert.equal(bot.glyph, '值');
  assert.equal(bot.tone, 'b');
  assert.equal(bot.workspace, workspace);
  assert.equal(bot.paused, false);
  assert.deepEqual(bot.channels, ['github']);

  const botDir = path.join(layout.root, 'bots', bot.id);
  assert.equal(fs.readFileSync(path.join(botDir, 'SOUL.md'), 'utf8'), '你是值班助手，负责巡检。');
  assert.equal(fs.readFileSync(path.join(botDir, 'MEMORY.md'), 'utf8'), MEMORY_HEADER);
  for (const dir of ['memory', 'state', 'reference']) {
    assert.equal(fs.statSync(path.join(botDir, dir)).isDirectory(), true, `创建 ${dir}/ 目录`);
  }

  // 列表摘要
  const listed = await server.get('/api/execution/bots');
  const listBody = server.json(listed);
  assert.equal(listBody.bots.length, 1);
  assert.equal(listBody.bots[0].id, bot.id);
  assert.equal(listBody.bots[0].soulSummary, '你是值班助手，负责巡检。');

  // 详情
  const detail = await server.get(`/api/execution/bots/${bot.id}`);
  assert.equal(detail.status, 200);
  const detailBody = server.json(detail);
  assert.equal(detailBody.bot.id, bot.id);
  assert.equal(detailBody.soul, '你是值班助手，负责巡检。');
  assert.equal(detailBody.memory, MEMORY_HEADER);
  assert.equal(typeof detailBody.memoryHash, 'string');
  assert.deepEqual(detailBody.chats, []);
  assert.equal(detailBody.automationsCount, 0);

  // PATCH 改名 + 改 SOUL
  const patched = await server.patch(`/api/execution/bots/${bot.id}`, {name: '巡检助手', soul: '新的 SOUL 内容'});
  assert.equal(patched.status, 200, patched.body);
  const patchedBody = server.json(patched);
  assert.equal(patchedBody.bot.name, '巡检助手');
  assert.equal(patchedBody.soul, '新的 SOUL 内容');
  const detailAfterPatch = server.json(await server.get(`/api/execution/bots/${bot.id}`));
  assert.equal(detailAfterPatch.bot.name, '巡检助手');
  assert.equal(detailAfterPatch.soul, '新的 SOUL 内容');

  // 404 / 400 / 未知子路径
  const missing = await server.get('/api/execution/bots/zzz-nope');
  assert.equal(missing.status, 404);
  assert.equal(server.json(missing).code, 'bot_not_found');
  const missingPatch = await server.patch('/api/execution/bots/zzz-nope', {name: 'x'});
  assert.equal(missingPatch.status, 404);
  assert.equal(server.json(missingPatch).code, 'bot_not_found');
  const badId = await server.get('/api/execution/bots/Bad_ID');
  assert.equal(badId.status, 400);
  assert.equal(server.json(badId).code, 'invalid_request');
  const unknownSub = await server.get(`/api/execution/bots/${bot.id}/unknown`);
  assert.equal(unknownSub.status, 404);
  assert.equal(server.json(unknownSub).code, 'not_found');

  // keepFiles=1：保留 SOUL.md / MEMORY.md / memory/，删除 history/context-state/state/reference
  const keepBot = await createBot(server, workspace, {name: '保留文件', soul: '保留 SOUL'});
  const keepDir = path.join(layout.root, 'bots', keepBot.id);
  const added = await server.post(botMemoryPath(keepBot.id, '/entries'), {text: '保留 Bot 的长期事实。'});
  assert.equal(added.status, 200, added.body);
  await server.put(botMemoryPath(keepBot.id, '/topics/issues.md'), {content: '# Issues\n\n- 关注 #72'});
  fs.writeFileSync(path.join(keepDir, 'context-state.json'), JSON.stringify({version: 1, sessions: {}}));

  const kept = await server.del(`/api/execution/bots/${keepBot.id}?keepFiles=1`);
  assert.equal(kept.status, 200, kept.body);
  const keptBody = server.json(kept);
  assert.equal(keptBody.ok, true);
  for (const removed of ['memory-history.json', 'context-state.json', 'state', 'reference']) {
    assert.ok(keptBody.removedFiles.includes(removed), `removedFiles 应包含 ${removed}: ${keptBody.removedFiles}`);
  }
  for (const preserved of ['SOUL.md', 'MEMORY.md', 'memory']) {
    assert.equal(keptBody.removedFiles.includes(preserved), false, `removedFiles 不应包含 ${preserved}`);
  }
  assert.equal(fs.existsSync(path.join(keepDir, 'SOUL.md')), true);
  assert.equal(fs.existsSync(path.join(keepDir, 'MEMORY.md')), true);
  assert.equal(fs.existsSync(path.join(keepDir, 'memory', 'archive.md')), false);
  assert.equal(fs.existsSync(path.join(keepDir, 'memory', 'issues.md')), true);
  assert.equal(fs.existsSync(path.join(keepDir, 'memory-history.json')), false);
  assert.equal(fs.existsSync(path.join(keepDir, 'context-state.json')), false);
  const removedDetail = await server.get(`/api/execution/bots/${keepBot.id}`);
  assert.equal(removedDetail.status, 404);

  // 默认删除：整个目录删除
  const deleted = await server.del(`/api/execution/bots/${bot.id}`);
  assert.equal(deleted.status, 200, deleted.body);
  const deletedBody = server.json(deleted);
  assert.equal(deletedBody.ok, true);
  assert.ok(deletedBody.removedFiles.includes('SOUL.md'));
  assert.ok(deletedBody.removedFiles.includes('MEMORY.md'));
  assert.ok(deletedBody.removedFiles.includes('memory'));
  assert.equal(fs.existsSync(botDir), false);
  const afterDelete = await server.get(`/api/execution/bots/${bot.id}`);
  assert.equal(afterDelete.status, 404);
  assert.equal(server.json(afterDelete).code, 'bot_not_found');
});

test('chats：ensure-home 幂等、新建/重命名、reset-home 与 context/refresh', async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  const {control, calls} = makeControl({sessions: ['conv-home-1', 'conv-chat-1', 'conv-home-2']});
  const server = await startServer(t, {layout, control});

  const bot = await createBot(server, workspace, {name: '聊天 Bot', soul: '聊天 SOUL'});
  const base = `/api/execution/bots/${bot.id}/chats`;
  const botDir = path.join(layout.root, 'bots', bot.id);

  // ensure-home 幂等
  const firstHome = await server.post(base, {home: true});
  assert.equal(firstHome.status, 200, firstHome.body);
  const firstHomeBody = server.json(firstHome);
  assert.equal(firstHomeBody.created, true);
  assert.deepEqual(firstHomeBody.chat, {chatId: 'home', sessionId: 'conv-home-1', title: 'Home Chat'});
  assert.deepEqual(calls.setSessionTitle[0], {sessionId: 'conv-home-1', title: 'Home Chat'});
  const secondHome = server.post(base, {home: true});
  const secondHomeBody = server.json(await secondHome);
  assert.equal(secondHomeBody.created, false);
  assert.equal(secondHomeBody.chat.sessionId, 'conv-home-1');
  assert.equal(calls.createSession.length, 1, 'ensure-home 第二次不应再建会话');

  // 新建普通 chat
  const createdChat = await server.post(base, {title: '讨论方案'});
  assert.equal(createdChat.status, 200, createdChat.body);
  const chatBody = server.json(createdChat);
  assert.equal(chatBody.created, true);
  assert.equal(chatBody.chat.title, '讨论方案');
  assert.equal(chatBody.chat.sessionId, 'conv-chat-1');
  assert.match(chatBody.chat.chatId, /^c[a-z0-9]+$/);
  const chatId = chatBody.chat.chatId;

  // 列表
  const listed = await server.get(base);
  assert.equal(listed.status, 200);
  const listBody = server.json(listed);
  assert.equal(listBody.ok, true);
  assert.equal(listBody.home, 'home');
  assert.equal(listBody.chats.length, 2);
  assert.equal(listBody.chats[0].chatId, 'home');
  assert.equal(listBody.chats[1].chatId, chatId);

  // 重命名（同步 setSessionTitle）
  const renamed = await server.patch(`${base}/${chatId}`, {title: '改名的 Chat'});
  assert.equal(renamed.status, 200, renamed.body);
  assert.equal(server.json(renamed).chat.title, '改名的 Chat');
  assert.deepEqual(calls.setSessionTitle.at(-1), {sessionId: 'conv-chat-1', title: '改名的 Chat'});
  const renameMissing = await server.patch(`${base}/c-nope`, {title: 'x'});
  assert.equal(renameMissing.status, 404);
  assert.equal(server.json(renameMissing).code, 'chat_not_found');
  const renameEmpty = await server.patch(`${base}/${chatId}`, {title: '  '});
  assert.equal(renameEmpty.status, 400);
  assert.equal(server.json(renameEmpty).code, 'invalid_request');

  // context/refresh：清该会话指纹（无条目补写）
  const refreshed = await server.post(`${base}/home/context/refresh`, {});
  assert.equal(refreshed.status, 200, refreshed.body);
  assert.deepEqual(server.json(refreshed), {ok: true});
  const stateFile = path.join(botDir, 'context-state.json');
  const stateAfterRefresh = readJsonFile(stateFile);
  assert.equal(stateAfterRefresh.sessions['conv-home-1'].soulHash, '');
  assert.equal(stateAfterRefresh.sessions['conv-home-1'].memoryHash, '');
  assert.equal(stateAfterRefresh.sessions['conv-home-1'].lastFullAt, 0);
  assert.equal(stateAfterRefresh.sessions['conv-home-1'].turns, 0);

  const refreshMissingChat = await server.post(`${base}/c-nope/context/refresh`, {});
  assert.equal(refreshMissingChat.status, 404);
  assert.equal(server.json(refreshMissingChat).code, 'chat_not_found');
  const refreshMissingBot = await server.post('/api/execution/bots/zzz-nope/chats/home/context/refresh', {});
  assert.equal(refreshMissingBot.status, 404);
  assert.equal(server.json(refreshMissingBot).code, 'bot_not_found');

  // reset-home 校验 + 成功
  const badReset = await server.post(`${base}/reset-home`, {home: false});
  assert.equal(badReset.status, 400);
  assert.equal(server.json(badReset).code, 'invalid_request');
  const reset = await server.post(`${base}/reset-home`, {home: true});
  assert.equal(reset.status, 200, reset.body);
  const resetBody = server.json(reset);
  assert.equal(resetBody.ok, true);
  assert.deepEqual(resetBody.chat, {chatId: 'home', sessionId: 'conv-home-2', title: 'Home Chat'});
  assert.equal(resetBody.oldChatId, 'conv-home-1');
  // context-state 清空、SOUL/MEMORY 保留
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(fs.readFileSync(path.join(botDir, 'SOUL.md'), 'utf8'), '聊天 SOUL');
  assert.equal(fs.readFileSync(path.join(botDir, 'MEMORY.md'), 'utf8'), MEMORY_HEADER);

  const afterReset = server.json(await server.get(base));
  const oldHome = afterReset.chats.find((chat) => chat.sessionId === 'conv-home-1');
  assert.equal(oldHome.isOldHome, true);
  assert.equal(oldHome.kind, 'chat');
  const newHome = afterReset.chats.find((chat) => chat.chatId === 'home' && chat.isOldHome !== true);
  assert.equal(newHome.sessionId, 'conv-home-2');

  const resetMissingBot = await server.post('/api/execution/bots/zzz-nope/chats/reset-home', {home: true});
  assert.equal(resetMissingBot.status, 404);
  assert.equal(server.json(resetMissingBot).code, 'bot_not_found');
});

test('memory：条目增删改查、去重/冲突/上限、归档、主题、历史与撤销', async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  const {control} = makeControl();
  const server = await startServer(t, {layout, control});
  const bot = await createBot(server, workspace, {name: '记忆 Bot', soul: '记忆 SOUL'});
  const mem = (suffix = '') => botMemoryPath(bot.id, suffix);

  // 初始读取
  const initial = await server.get(mem());
  assert.equal(initial.status, 200, initial.body);
  const initialBody = server.json(initial);
  assert.equal(initialBody.ok, true);
  assert.equal(initialBody.memory, MEMORY_HEADER);
  assert.match(initialBody.memoryHash, /^[0-9a-f]{16}$/);
  assert.deepEqual(initialBody.entries, []);
  assert.equal(initialBody.stats.lines, 0);
  assert.equal(initialBody.stats.lineLimit, 200);
  assert.equal(initialBody.stats.charLimit, 16000);
  assert.deepEqual(initialBody.topics, []);
  assert.equal(initialBody.inject.lines, 3);
  assert.equal(initialBody.inject.truncated, false);
  const initialHash = initialBody.memoryHash;

  // 添加条目 → 重复 409
  const fact1 = 'PR 合并后要等 CI 三平台全绿才算发布完成。';
  const added = await server.post(mem('/entries'), {
    text: fact1, date: '2026-12-31', source: 'AI 整理', actor: 'ai'
  });
  assert.equal(added.status, 200, added.body);
  const addedBody = server.json(added);
  assert.equal(addedBody.ok, true);
  assert.match(addedBody.entry.id, /^e-[0-9a-f]{12}$/);
  assert.equal(addedBody.entry.date, '2026-12-31');
  assert.equal(addedBody.entry.text, fact1);
  assert.equal(addedBody.entry.source, 'AI 整理');
  assert.ok(addedBody.memory.includes(`- 2026-12-31：${fact1} · from: AI 整理`));
  const entry1 = addedBody.entry;

  const duplicate = await server.post(mem('/entries'), {text: fact1});
  assert.equal(duplicate.status, 409);
  const duplicateBody = server.json(duplicate);
  assert.equal(duplicateBody.code, 'memory_duplicate');
  assert.equal(duplicateBody.duplicate, true);
  assert.equal(duplicateBody.entry.id, entry1.id);

  const afterAdd = server.json(await server.get(mem()));
  assert.equal(afterAdd.entries.length, 1);
  assert.equal(afterAdd.stats.lines, 1);
  assert.notEqual(afterAdd.memoryHash, initialHash);
  assert.ok(afterAdd.inject.lines >= 1);

  // 第二条 + PATCH 编辑
  const fact2 = '发布前需要人工确认版本号。';
  const added2 = server.json(await server.post(mem('/entries'), {text: fact2, date: '2026-12-30'}));
  const entry2 = added2.entry;
  const edited = await server.patch(mem(`/entries/${entry2.id}`), {text: '发布前需要人工确认版本号与说明。'});
  assert.equal(edited.status, 200, edited.body);
  const editedEntry = server.json(edited).entry;
  assert.equal(editedEntry.text, '发布前需要人工确认版本号与说明。');
  assert.ok(server.json(edited).memory.includes('发布前需要人工确认版本号与说明。'));
  const editDuplicate = await server.patch(mem(`/entries/${editedEntry.id}`), {text: fact1});
  assert.equal(editDuplicate.status, 409);
  assert.equal(server.json(editDuplicate).code, 'memory_duplicate');
  const editMissing = await server.patch(mem('/entries/e-000000000000'), {text: '不存在'});
  assert.equal(editMissing.status, 404);
  assert.equal(server.json(editMissing).code, 'memory_entry_not_found');

  // PUT 全文：expectedHash 冲突 409 / 成功后 hash 更新 / 超限 memory_full
  const conflict = await server.put(mem(), {memory: `${MEMORY_HEADER}\n- 2026-12-29：冲突事实。\n`, expectedHash: 'deadbeefdeadbeef'});
  assert.equal(conflict.status, 409);
  const conflictBody = server.json(conflict);
  assert.equal(conflictBody.code, 'memory_conflict');
  assert.match(conflictBody.currentHash, /^[0-9a-f]{16}$/);

  const currentHash = server.json(await server.get(mem())).memoryHash;
  const nextMemory = `${MEMORY_HEADER}\n- 2026-12-29：新事实一。\n`;
  const put = await server.put(mem(), {memory: nextMemory, expectedHash: currentHash});
  assert.equal(put.status, 200, put.body);
  const putBody = server.json(put);
  assert.equal(putBody.ok, true);
  assert.match(putBody.hash, /^[0-9a-f]{16}$/);
  assert.equal(putBody.entries.length, 1);
  assert.equal(putBody.entries[0].text, '新事实一。');
  assert.ok(Array.isArray(putBody.warnings));

  const tooManyLines = `${MEMORY_HEADER}\n${Array.from({length: 201}, (_, i) => `- 2026-01-01：事实 ${i + 1}`).join('\n')}\n`;
  const full = await server.put(mem(), {memory: tooManyLines});
  assert.equal(full.status, 409);
  assert.equal(server.json(full).code, 'memory_full');

  // 删除条目（expectedHash 走 query）：冲突 409 → 成功 → 再删 404
  const entryA = server.json(await server.post(mem('/entries'), {text: '会被归档的事实。', date: '2026-12-28'})).entry;
  const entryB = server.json(await server.post(mem('/entries'), {text: '会被删除的事实。', date: '2026-12-27'})).entry;

  // 归档（移到 memory/archive.md）
  const archived = await server.post(mem('/archive'), {entryIds: [entryA.id], actor: 'owner'});
  assert.equal(archived.status, 200, archived.body);
  const archivedBody = server.json(archived);
  assert.equal(archivedBody.ok, true);
  assert.equal(archivedBody.archived, 1);
  assert.ok(archivedBody.archiveBytes > 0);
  assert.equal(archivedBody.memory.includes('会被归档的事实。'), false);

  const badArchive = await server.post(mem('/archive'), {entryIds: []});
  assert.equal(badArchive.status, 400);
  assert.equal(server.json(badArchive).code, 'invalid_request');
  const missingArchive = await server.post(mem('/archive'), {entryIds: ['e-000000000000']});
  assert.equal(missingArchive.status, 404);
  assert.equal(server.json(missingArchive).code, 'memory_entry_not_found');

  const deleteConflict = await server.del(mem(`/entries/${entryB.id}?expectedHash=deadbeefdeadbeef`));
  assert.equal(deleteConflict.status, 409);
  assert.equal(server.json(deleteConflict).code, 'memory_conflict');
  const deletedEntry = await server.del(mem(`/entries/${entryB.id}`));
  assert.equal(deletedEntry.status, 200, deletedEntry.body);
  assert.equal(server.json(deletedEntry).memory.includes('会被删除的事实。'), false);
  const deleteMissing = await server.del(mem('/entries/e-000000000000'));
  assert.equal(deleteMissing.status, 404);
  assert.equal(server.json(deleteMissing).code, 'memory_entry_not_found');

  // 主题：列表/读取/写入/保留名/密钥扫描/非法名
  const putTopic = await server.put(mem('/topics/issues.md'), {content: '# Issues\n\n- 关注 #72\n'});
  assert.equal(putTopic.status, 200, putTopic.body);
  const putTopicBody = server.json(putTopic);
  assert.equal(putTopicBody.name, 'issues.md');
  assert.ok(putTopicBody.bytes > 0);
  assert.equal(typeof putTopicBody.updatedAt, 'number');
  const topics = server.json(await server.get(mem('/topics')));
  assert.equal(topics.ok, true);
  assert.ok(topics.topics.some((item) => item.name === 'issues.md'));
  assert.ok(topics.topics.some((item) => item.name === 'archive.md' && item.isArchive === true));
  const topic = server.json(await server.get(mem('/topics/issues.md')));
  assert.equal(topic.ok, true);
  assert.ok(topic.content.includes('关注 #72'));
  const missingTopic = await server.get(mem('/topics/missing.md'));
  assert.equal(missingTopic.status, 404);
  assert.equal(server.json(missingTopic).code, 'topic_not_found');
  const badTopicName = await server.get(mem('/topics/Bad_Name.md'));
  assert.equal(badTopicName.status, 400);
  assert.equal(server.json(badTopicName).code, 'invalid_topic_name');
  const reservedTopic = await server.put(mem('/topics/archive.md'), {content: '# Archive'});
  assert.equal(reservedTopic.status, 400);
  assert.equal(server.json(reservedTopic).code, 'invalid_topic_name');
  const secretTopic = await server.put(mem('/topics/secret.md'), {content: 'api_key: abcdef123456'});
  assert.equal(secretTopic.status, 409);
  assert.equal(server.json(secretTopic).code, 'memory_secret_detected');

  // 历史分页
  const history = server.json(await server.get(mem('/history?limit=5')));
  assert.equal(history.ok, true);
  assert.ok(history.entries.length > 0 && history.entries.length <= 5);
  assert.ok(history.undoableCount > 0);
  assert.ok(Number.isInteger(history.total) && history.total >= history.entries.length, '历史响应透出 total');
  const cursor = history.entries[0].id;
  const older = server.json(await server.get(mem(`/history?limit=2&before=${encodeURIComponent(cursor)}`)));
  assert.equal(older.ok, true);
  assert.ok(older.entries.every((entry) => entry.id !== cursor));
  assert.equal(older.total, history.total, '分页后 total 仍为总条数');
  const badCursor = await server.get(mem('/history?before=h-000000000000'));
  assert.equal(badCursor.status, 404);
  assert.equal(server.json(badCursor).code, 'history_not_found');

  // 撤销：成功 → 再次撤销 409 undo_not_possible → 不存在 404 → 过期 409 undo_stale
  const undoFact = '可撤销的事实。';
  const undoEntry = server.json(await server.post(mem('/entries'), {text: undoFact})).entry;
  const latest = server.json(await server.get(mem('/history?limit=1'))).entries[0];
  assert.equal(latest.undoable, true);
  const undo = await server.post(mem(`/history/${latest.id}/undo`), {});
  assert.equal(undo.status, 200, undo.body);
  const undoBody = server.json(undo);
  assert.equal(undoBody.entryId, latest.id);
  assert.equal(undoBody.memory.includes(undoFact), false);
  assert.equal(server.json(await server.get(mem())).entries.some((entry) => entry.id === undoEntry.id), false);
  const undoAgain = await server.post(mem(`/history/${latest.id}/undo`), {});
  assert.equal(undoAgain.status, 409);
  assert.equal(server.json(undoAgain).code, 'undo_not_possible');
  const undoMissing = await server.post(mem('/history/h-000000000000/undo'), {});
  assert.equal(undoMissing.status, 404);
  assert.equal(server.json(undoMissing).code, 'history_not_found');

  const staleFact = '会被修改的事实。';
  const staleEntry = server.json(await server.post(mem('/entries'), {text: staleFact})).entry;
  const staleHistory = server.json(await server.get(mem('/history?limit=1'))).entries[0];
  const staleEdit = await server.patch(mem(`/entries/${staleEntry.id}`), {text: '已被修改的事实。'});
  assert.equal(staleEdit.status, 200, staleEdit.body);
  const staleUndo = await server.post(mem(`/history/${staleHistory.id}/undo`), {});
  assert.equal(staleUndo.status, 409);
  assert.equal(server.json(staleUndo).code, 'undo_stale');

  // Bot 不存在 → 404 bot_not_found（读与写都不应创建目录）
  const missingBotGet = await server.get(botMemoryPath('zzz-nope'));
  assert.equal(missingBotGet.status, 404);
  assert.equal(server.json(missingBotGet).code, 'bot_not_found');
  const missingBotWrite = await server.post(botMemoryPath('zzz-nope', '/entries'), {text: '不应写入'});
  assert.equal(missingBotWrite.status, 404);
  assert.equal(server.json(missingBotWrite).code, 'bot_not_found');
  assert.equal(fs.existsSync(path.join(layout.root, 'bots', 'zzz-nope')), false);
});

test('消息发送包装：注入 botContext、首轮/稳态、回写 context-state、门控与失败不写', async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  const {control, calls, state} = makeControl({sessions: ['conv-bot-home']});
  const server = await startServer(t, {layout, control});
  const bot = await createBot(server, workspace, {name: '值班助手', soul: '你是值班助手，请遵守纪律。'});
  const home = server.json(await server.post(`/api/execution/bots/${bot.id}/chats`, {home: true}));
  assert.equal(home.chat.sessionId, 'conv-bot-home');
  const stateFile = path.join(layout.root, 'bots', bot.id, 'context-state.json');

  // Bot 模式开启（写 ui 设置文件；botStore 每次现读）
  writeUiSettings(layout, {botMode: {enabled: true}});

  // 第一轮：全量注入（含 SOUL / MEMORY / 动态围栏 / 唤醒块）
  const first = await server.post('/api/execution/message', {conversation: 'conv-bot-home', text: '第一轮问题'});
  assert.equal(first.status, 200, first.body);
  assert.equal(calls.sendUserMessage.length, 1);
  const firstArgs = calls.sendUserMessage[0];
  assert.equal(firstArgs.sessionId, 'conv-bot-home');
  assert.equal(typeof firstArgs.botContext, 'string');
  assert.ok(firstArgs.botContext.includes('你是 Bot「值班助手」'));
  assert.ok(firstArgs.botContext.includes('## SOUL.md'));
  assert.ok(firstArgs.botContext.includes('你是值班助手，请遵守纪律。'));
  assert.ok(firstArgs.botContext.includes('<<<'));
  assert.ok(firstArgs.botContext.includes('MEMORY.md'));
  assert.ok(firstArgs.botContext.includes('本次唤醒：手动消息'));

  const stateAfterFirst = readJsonFile(stateFile);
  assert.equal(stateAfterFirst.version, 1);
  const entryAfterFirst = stateAfterFirst.sessions['conv-bot-home'];
  assert.match(entryAfterFirst.soulHash, /^[0-9a-f]{16}$/);
  assert.match(entryAfterFirst.memoryHash, /^[0-9a-f]{16}$/);
  assert.equal(entryAfterFirst.turns, 1);
  assert.ok(entryAfterFirst.lastFullAt > 0);

  // 第二轮：稳态增量（不含 SOUL 全文），turns 递增
  const second = await server.post('/api/execution/message', {conversation: 'conv-bot-home', text: '第二轮问题'});
  assert.equal(second.status, 200, second.body);
  const secondArgs = calls.sendUserMessage[1];
  assert.equal(typeof secondArgs.botContext, 'string');
  assert.ok(secondArgs.botContext.includes('本次唤醒：手动消息'));
  assert.equal(secondArgs.botContext.includes('## SOUL.md'), false, '稳态轮次不应重复注入 SOUL 全文');
  assert.equal(secondArgs.botContext.includes('请遵守纪律'), false, '稳态轮次不应包含 SOUL 正文');
  const stateAfterSecond = readJsonFile(stateFile);
  assert.equal(stateAfterSecond.sessions['conv-bot-home'].turns, 2);
  assert.equal(stateAfterSecond.sessions['conv-bot-home'].lastFullAt, entryAfterFirst.lastFullAt);

  // 普通会话（无映射）：不注入 botContext、不写 context-state
  const plain = await server.post('/api/execution/message', {conversation: 'conv-plain', text: '普通消息'});
  assert.equal(plain.status, 200, plain.body);
  const plainArgs = calls.sendUserMessage[2];
  assert.equal(plainArgs.sessionId, 'conv-plain');
  assert.equal(Object.hasOwn(plainArgs, 'botContext'), false, '普通会话不传 botContext');
  assert.equal(Object.hasOwn(readJsonFile(stateFile).sessions, 'conv-plain'), false);

  // 排队立即发送（send-now）：发送前现算并注入、成功后回写
  const sendNow = await server.post('/api/execution/queue/send-now', {conversation: 'conv-bot-home', turnId: 'turn-queued-1'});
  assert.equal(sendNow.status, 200, sendNow.body);
  assert.equal(calls.sendQueuedTurnNow.length, 1);
  const queuedArgs = calls.sendQueuedTurnNow[0];
  assert.equal(queuedArgs.sessionId, 'conv-bot-home');
  assert.equal(typeof queuedArgs.botContext, 'string');
  assert.ok(queuedArgs.botContext.includes('本次唤醒：手动消息'));
  assert.equal(readJsonFile(stateFile).sessions['conv-bot-home'].turns, 3);

  // 普通会话的排队立即发送：不传 botContext
  const plainSendNow = await server.post('/api/execution/queue/send-now', {conversation: 'conv-plain', turnId: 'turn-queued-2'});
  assert.equal(plainSendNow.status, 200, plainSendNow.body);
  assert.equal(Object.hasOwn(calls.sendQueuedTurnNow[1], 'botContext'), false);

  // 发送失败：不写 context-state（turns 保持 3）
  state.sendError = new Error('daemon unavailable');
  const failed = await server.post('/api/execution/message', {conversation: 'conv-bot-home', text: '会失败的消息'});
  assert.equal(failed.status, 502);
  assert.equal(readJsonFile(stateFile).sessions['conv-bot-home'].turns, 3);
  state.sendError = null;

  // Bot 模式关闭：不注入、不读写 context-state
  writeUiSettings(layout, {botMode: {enabled: false}});
  const disabled = await server.post('/api/execution/message', {conversation: 'conv-bot-home', text: '关闭后的消息'});
  assert.equal(disabled.status, 200, disabled.body);
  const disabledArgs = calls.sendUserMessage.at(-1);
  assert.equal(Object.hasOwn(disabledArgs, 'botContext'), false, 'Bot 模式关闭时不注入');
  assert.equal(readJsonFile(stateFile).sessions['conv-bot-home'].turns, 3, 'Bot 模式关闭时不写 context-state');
});

test('会话删除清理 Bot 映射与 context-state 条目', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  seedDatabase(layout.dbPath, [{id: 'conv-del-home', workspace, query: '将被删除的 Bot 会话'}]);
  const {control, calls} = makeControl({sessions: ['conv-del-home']});
  const server = await startServer(t, {layout, control});
  const bot = await createBot(server, workspace, {name: '删除 Bot', soul: '删除 SOUL'});
  const home = server.json(await server.post(`/api/execution/bots/${bot.id}/chats`, {home: true}));
  assert.equal(home.chat.sessionId, 'conv-del-home');
  writeUiSettings(layout, {botMode: {enabled: true}});

  // 发送一轮消息写入 context-state
  const sent = await server.post('/api/execution/message', {conversation: 'conv-del-home', text: '写点上下文'});
  assert.equal(sent.status, 200, sent.body);
  const stateFile = path.join(layout.root, 'bots', bot.id, 'context-state.json');
  assert.ok(readJsonFile(stateFile).sessions['conv-del-home']);
  const sessionsFile = path.join(layout.root, 'bot-sessions.json');
  assert.ok(readJsonFile(sessionsFile).sessions['conv-del-home']);

  const deleted = await server.post('/api/execution/sessions/delete', {conversation: 'conv-del-home', confirm: true});
  assert.equal(deleted.status, 200, deleted.body);
  assert.equal(server.json(deleted).ok, true);
  assert.deepEqual(calls.deleteSessions[0], ['conv-del-home']);

  // 映射清理 + context-state 条目清理
  const stateAfter = readJsonFile(stateFile);
  assert.equal(stateAfter?.sessions?.['conv-del-home'], undefined);
  const sessionsAfter = readJsonFile(sessionsFile);
  assert.equal(sessionsAfter.sessions['conv-del-home'], undefined);
  assert.equal(Object.values(sessionsAfter.home || {}).includes('conv-del-home'), false);
});

test('overview / sessions / search 会话注解与 etag 随映射变化', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  seedDatabase(layout.dbPath, [
    {id: 'conv-bot-home', workspace, query: '机器人首页问题', running: true},
    {id: 'conv-bot-chat', workspace, query: '聊天分支标题'},
    {id: 'conv-plain', workspace, query: '普通会话问题'}
  ]);
  const {control} = makeControl({sessions: ['conv-bot-home', 'conv-bot-chat']});
  const server = await startServer(t, {layout, control});
  const bot = await createBot(server, workspace, {name: '值班助手', soul: '值班 SOUL'});
  const home = server.json(await server.post(`/api/execution/bots/${bot.id}/chats`, {home: true}));
  assert.equal(home.chat.sessionId, 'conv-bot-home');
  const chat = server.json(await server.post(`/api/execution/bots/${bot.id}/chats`, {title: '讨论方案'}));
  assert.equal(chat.chat.sessionId, 'conv-bot-chat');

  const overviewRes = await server.get('/api/execution/overview');
  assert.equal(overviewRes.status, 200, overviewRes.body);
  const overview = server.json(overviewRes);
  assert.equal(overview.ok, true);
  const project = overview.projects.find((item) => item.sessions.some((session) => session.id === 'conv-bot-home'));
  assert.ok(project, 'overview 应包含 seeded 的 Bot 会话');
  const overviewHome = project.sessions.find((session) => session.id === 'conv-bot-home');
  assert.equal(overviewHome.botId, bot.id);
  assert.equal(overviewHome.chatId, 'home');
  assert.equal(overviewHome.botName, '值班助手');
  const overviewPlain = project.sessions.find((session) => session.id === 'conv-plain');
  assert.equal(overviewPlain.botId, undefined);
  const activeHome = overview.active.find((session) => session.id === 'conv-bot-home');
  assert.ok(activeHome, '运行中的 Bot 会话应出现在 active[]');
  assert.equal(activeHome.botId, bot.id);
  assert.equal(activeHome.chatId, 'home');
  assert.equal(activeHome.botName, '值班助手');
  assert.equal(typeof overview.etag, 'string');
  const etag1 = overview.etag;

  // 同 etag 命中 unchanged
  const unchanged = server.json(await server.get(`/api/execution/overview?etag=${encodeURIComponent(etag1)}`));
  assert.equal(unchanged.unchanged, true);

  // /api/execution/sessions 分页同样注解
  const sessionsRes = await server.get(`/api/execution/sessions?project=${encodeURIComponent(project.key)}&limit=10&fresh=1`);
  assert.equal(sessionsRes.status, 200, sessionsRes.body);
  const sessionsBody = server.json(sessionsRes);
  const sessHome = sessionsBody.sessions.find((session) => session.id === 'conv-bot-home');
  assert.equal(sessHome.botId, bot.id);
  assert.equal(sessHome.chatId, 'home');
  assert.equal(sessHome.botName, '值班助手');
  const sessChat = sessionsBody.sessions.find((session) => session.id === 'conv-bot-chat');
  assert.equal(sessChat.botId, bot.id);
  assert.equal(sessChat.chatId, chat.chat.chatId);
  const sessPlain = sessionsBody.sessions.find((session) => session.id === 'conv-plain');
  assert.equal(sessPlain.botId, undefined);

  // /api/execution/search 会话命中同样注解
  const searchRes = await server.get(`/api/execution/search?q=${encodeURIComponent('机器人首页')}`);
  assert.equal(searchRes.status, 200, searchRes.body);
  const searchBody = server.json(searchRes);
  const searchHome = searchBody.sessions.find((session) => session.id === 'conv-bot-home');
  assert.ok(searchHome, 'search 应命中 Bot 会话标题');
  assert.equal(searchHome.botId, bot.id);
  assert.equal(searchHome.chatId, 'home');
  assert.equal(searchHome.botName, '值班助手');

  // Bot 改名：bots.json 变化 → etag 变化，注解更新为新的 botName
  const renamed = await server.patch(`/api/execution/bots/${bot.id}`, {name: '改名后的值班助手'});
  assert.equal(renamed.status, 200, renamed.body);
  const overviewAfterRenameRes = await server.get(`/api/execution/overview?etag=${encodeURIComponent(etag1)}`);
  const overviewAfterRename = server.json(overviewAfterRenameRes);
  assert.notEqual(overviewAfterRename.unchanged, true, 'Bot 改名后 etag 应变化');
  assert.notEqual(overviewAfterRename.etag, etag1);
  const renamedHome = overviewAfterRename.projects
    .flatMap((item) => item.sessions)
    .find((session) => session.id === 'conv-bot-home');
  assert.equal(renamedHome.botName, '改名后的值班助手');

  // 删除 Bot：映射清理 → etag 变化，会话不再带 Bot 注解
  const deleted = await server.del(`/api/execution/bots/${bot.id}`);
  assert.equal(deleted.status, 200, deleted.body);
  const overviewAfterDelete = server.json(await server.get(`/api/execution/overview?etag=${encodeURIComponent(overviewAfterRename.etag)}`));
  assert.notEqual(overviewAfterDelete.unchanged, true, '删除 Bot 后 etag 应变化');
  const homeAfterDelete = overviewAfterDelete.projects
    .flatMap((item) => item.sessions)
    .find((session) => session.id === 'conv-bot-home');
  assert.equal(homeAfterDelete.botId, undefined);
});

test('AI 协助路由：参数校验、确认门槛、错误映射与 ai 限流桶', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  seedDatabase(layout.dbPath, [{id: 'conv-ai-home', workspace, query: '机器人 AI 摘录问题'}]);
  const {control} = makeControl({sessions: ['conv-ai-home']});
  const {ai, calls: aiCalls} = makeAi();
  const server = await startServer(t, {layout, control, ai});
  const bot = await createBot(server, workspace, {name: '值班助手', soul: '你是值班助手。'});
  const home = server.json(await server.post(`/api/execution/bots/${bot.id}/chats`, {home: true}));
  assert.equal(home.chat.sessionId, 'conv-ai-home');

  // generate
  const generated = await server.post('/api/execution/bots/ai/generate', {brief: '帮我巡检 issue'});
  assert.equal(generated.status, 200, generated.body);
  assert.equal(server.json(generated).draft.name, '巡检 Bot');
  assert.deepEqual(aiCalls.find((call) => call.kind === 'generateBot').args, {brief: '帮我巡检 issue', templates: null});
  const badGenerate = await server.post('/api/execution/bots/ai/generate', {});
  assert.equal(badGenerate.status, 400);
  assert.equal(server.json(badGenerate).code, 'invalid_request');
  const timeoutGenerate = await server.post('/api/execution/bots/ai/generate', {brief: '触发超时'});
  assert.equal(timeoutGenerate.status, 504);
  assert.equal(server.json(timeoutGenerate).code, 'model_timeout');

  // rewrite-soul：传 soul / 传 botId 读当前 SOUL / 不存在 404
  const rewrote = await server.post('/api/execution/bots/ai/rewrite-soul', {soul: '旧 SOUL', brief: '更简洁', mode: 'calm'});
  assert.equal(rewrote.status, 200, rewrote.body);
  assert.equal(server.json(rewrote).soul, '改写后的 SOUL');
  const rewriteCall = aiCalls.filter((call) => call.kind === 'rewriteSoul')[0].args;
  assert.equal(rewriteCall.soul, '旧 SOUL');
  assert.equal(rewriteCall.mode, 'calm');
  const rewroteById = await server.post('/api/execution/bots/ai/rewrite-soul', {botId: bot.id});
  assert.equal(rewroteById.status, 200, rewroteById.body);
  assert.equal(aiCalls.filter((call) => call.kind === 'rewriteSoul').at(-1).args.soul, '你是值班助手。');
  const rewriteMissing = await server.post('/api/execution/bots/ai/rewrite-soul', {botId: 'zzz-nope'});
  assert.equal(rewriteMissing.status, 404);
  assert.equal(server.json(rewriteMissing).code, 'bot_not_found');

  // ai/memories v2：confirmed 门槛先于读取与模型调用
  const unconfirmed = await server.post('/api/execution/bots/ai/memories', {botId: bot.id});
  assert.equal(unconfirmed.status, 409);
  assert.equal(server.json(unconfirmed).code, 'confirm_required');
  assert.equal(aiCalls.some((call) => call.kind === 'suggestMemories'), false, '未确认时不应调用模型');

  const memories = await server.post('/api/execution/bots/ai/memories', {botId: bot.id, confirmed: true, chatLimit: 2});
  assert.equal(memories.status, 200, memories.body);
  const memoriesBody = server.json(memories);
  assert.equal(memoriesBody.ok, true);
  assert.equal(memoriesBody.suggestions.length, 1);
  assert.equal(memoriesBody.suggestions[0].text, '巡检中发现的新事实');
  const suggestArgs = aiCalls.find((call) => call.kind === 'suggestMemories').args;
  assert.equal(suggestArgs.soul, '你是值班助手。');
  assert.equal(typeof suggestArgs.memory, 'string');
  assert.ok(Array.isArray(suggestArgs.excerpts));
  // 现算会话摘录：从 bridge.db 的转录取最近 Bot chat 摘要
  assert.equal(suggestArgs.excerpts.length, 1);
  assert.equal(suggestArgs.excerpts[0].chatId, 'home');
  assert.ok(suggestArgs.excerpts[0].text.includes('机器人 AI 摘录问题'));

  const memoriesMissing = await server.post('/api/execution/bots/ai/memories', {botId: 'zzz-nope', confirmed: true});
  assert.equal(memoriesMissing.status, 404);
  assert.equal(server.json(memoriesMissing).code, 'bot_not_found');

  // automation / polish-prompt
  const automation = await server.post('/api/execution/bots/ai/automation', {brief: '每天巡检一次'});
  assert.equal(automation.status, 200, automation.body);
  assert.equal(server.json(automation).draft.name, '每日巡检');
  const automationCall = aiCalls.find((call) => call.kind === 'generateAutomation').args;
  assert.deepEqual(automationCall.bots, [{id: bot.id, name: '值班助手'}]);

  const polished = await server.post('/api/execution/bots/ai/polish-prompt', {prompt: '巡检一下'});
  assert.equal(polished.status, 200, polished.body);
  assert.equal(server.json(polished).prompt, '润色后的提示词');
  const badPolish = await server.post('/api/execution/bots/ai/polish-prompt', {prompt: ''});
  assert.equal(badPolish.status, 400);
  assert.equal(server.json(badPolish).code, 'invalid_request');

  // 静态段 /ai 不应被当成 bot id；未知 AI 动作 404
  const badAction = await server.post('/api/execution/bots/ai/unknown', {});
  assert.equal(badAction.status, 404);
  assert.equal(server.json(badAction).code, 'not_found');

  // AI 路由使用独立 ai 限流桶
  const limitedLayout = fakeRoot(t);
  const {control: limitedControl} = makeControl();
  const limited = await startServer(t, {
    layout: limitedLayout, control: limitedControl, ai: makeAi().ai,
    workspaceRateLimits: {read: 100, write: 100, ai: 1}
  });
  const firstAi = await limited.post('/api/execution/bots/ai/polish-prompt', {prompt: '第一次'});
  assert.equal(firstAi.status, 200, firstAi.body);
  const secondAi = await limited.post('/api/execution/bots/ai/polish-prompt', {prompt: '第二次'});
  assert.equal(secondAi.status, 429);
  assert.equal(limited.json(secondAi).code, 'rate_limited');
});

test('context-sources Bot 块：门控、注入指纹与刷新时间', async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  const {control} = makeControl({sessions: ['conv-ctx-home']});
  const server = await startServer(t, {layout, control});
  const bot = await createBot(server, workspace, {name: '上下文 Bot', soul: '上下文 SOUL'});
  const home = server.json(await server.post(`/api/execution/bots/${bot.id}/chats`, {home: true}));
  assert.equal(home.chat.sessionId, 'conv-ctx-home');
  const putTopic = await server.put(botMemoryPath(bot.id, '/topics/issues.md'), {content: '# Issues\n\n- 关注 #72'});
  assert.equal(putTopic.status, 200, putTopic.body);

  // Bot 模式关闭：不返回 bot 块
  writeUiSettings(layout, {botMode: {enabled: false}});
  const gatedRes = await server.get('/api/execution/context-sources?conversation=conv-ctx-home');
  assert.equal(gatedRes.status, 200, gatedRes.body);
  assert.equal(Object.hasOwn(server.json(gatedRes), 'bot'), false);

  // Bot 模式开启、尚未注入：injected=false、refreshedAt=0
  writeUiSettings(layout, {botMode: {enabled: true}});
  const beforeRes = await server.get('/api/execution/context-sources?conversation=conv-ctx-home');
  assert.equal(beforeRes.status, 200, beforeRes.body);
  const before = server.json(beforeRes);
  assert.equal(before.bot.kind, 'bot');
  assert.equal(before.bot.soul.chars, '上下文 SOUL'.length);
  assert.match(before.bot.soul.hash, /^[0-9a-f]{16}$/);
  assert.equal(before.bot.soul.injected, false);
  assert.ok(before.bot.memory.lines >= 1);
  assert.equal(typeof before.bot.memory.chars, 'number');
  assert.equal(before.bot.memory.truncated, false);
  const beforeTopic = before.bot.topics.find((item) => item.name === 'issues.md');
  assert.ok(beforeTopic);
  assert.equal(beforeTopic.injected, false);
  assert.equal(before.bot.refreshedAt, 0);

  // 发送一轮订阅指纹后：injected=true、refreshedAt>0
  const sent = await server.post('/api/execution/message', {conversation: 'conv-ctx-home', text: '触发注入'});
  assert.equal(sent.status, 200, sent.body);
  const afterRes = await server.get('/api/execution/context-sources?conversation=conv-ctx-home');
  const after = server.json(afterRes);
  assert.equal(after.bot.soul.injected, true);
  assert.ok(after.bot.refreshedAt > 0);
  const afterTopic = after.bot.topics.find((item) => item.name === 'issues.md');
  assert.equal(afterTopic.injected, true);

  // 非 Bot 会话：即使 Bot 模式开启也不返回 bot 块
  const plainRes = await server.get('/api/execution/context-sources?conversation=conv-plain');
  assert.equal(plainRes.status, 200, plainRes.body);
  assert.equal(Object.hasOwn(server.json(plainRes), 'bot'), false);
});

test('记忆二期路由：tidy-up / candidates / GET 详情 tidyUp / PATCH 字段', async (t) => {
  const layout = fakeRoot(t);
  const workspace = tempWorkspace(t);
  const base = makeAi();
  const tidyCalls = [];
  let connected = true;
  let tidyGate = null;
  let busy = false;
  const {control} = makeControl();
  control.sessionState = async ({sessionId} = {}) => ({
    found: true,
    sessionId,
    runningTurnId: busy ? 'turn-busy' : ''
  });
  const ai = {
    ...base.ai,
    checkConnection: () => (connected
      ? {ok: true, model: 'test-model'}
      : {ok: false, code: 'not_connected', message: 'Magpie 尚未连接模型'}),
    tidyUpMemory: async (args) => {
      tidyCalls.push(args);
      if (tidyGate) await tidyGate;
      return {ops: []};
    },
    extractMemoryCandidates: async () => ({candidates: []})
  };
  const server = await startServer(t, {layout, control, ai});
  const bot = await createBot(server, workspace, {name: '二期 Bot'});
  const botDir = path.join(layout.root, 'bots', bot.id);

  // GET 详情：bot 二期字段默认值 + tidyUp 状态块
  let detail = server.json(await server.get(`/api/execution/bots/${bot.id}`));
  assert.deepEqual(detail.bot.memoryTidy, {on: true, every: 'night', at: '03:00'});
  assert.equal(detail.bot.memoryAutoCapture, false);
  assert.deepEqual(detail.tidyUp, {
    setting: {on: true, every: 'night', at: '03:00'},
    last: null,
    running: false,
    failureCount: 0,
    turnedOff: false
  });

  // PATCH memoryTidy / memoryAutoCapture；非法 → 400 invalid_request
  const patched = await server.patch(`/api/execution/bots/${bot.id}`, {
    memoryTidy: {on: true, every: 'week', at: '04:30'},
    memoryAutoCapture: true
  });
  assert.equal(patched.status, 200, patched.body);
  const patchedBody = server.json(patched);
  assert.deepEqual(patchedBody.bot.memoryTidy, {on: true, every: 'week', at: '04:30'});
  assert.equal(patchedBody.bot.memoryAutoCapture, true);
  const badEvery = await server.patch(`/api/execution/bots/${bot.id}`, {memoryTidy: {every: 'month'}});
  assert.equal(badEvery.status, 400, badEvery.body);
  assert.equal(server.json(badEvery).code, 'invalid_request');
  const badAt = await server.patch(`/api/execution/bots/${bot.id}`, {memoryTidy: {at: '25:00'}});
  assert.equal(badAt.status, 400);
  const badAuto = await server.patch(`/api/execution/bots/${bot.id}`, {memoryAutoCapture: 'yes'});
  assert.equal(badAuto.status, 400);
  assert.equal(server.json(badAuto).code, 'invalid_request');

  // 手动 tidy-up：202 {ok:true, running:true}；完成后 running=false 且 last 更新
  const tidyRes = await server.post(botMemoryPath(bot.id, '/tidy-up'), {});
  assert.equal(tidyRes.status, 202, tidyRes.body);
  assert.deepEqual(server.json(tidyRes), {ok: true, running: true});
  await server.botTidy.waitForIdle();
  detail = server.json(await server.get(`/api/execution/bots/${bot.id}`));
  assert.equal(detail.tidyUp.running, false);
  assert.equal(detail.tidyUp.last.status, 'noop');
  assert.equal(detail.tidyUp.failureCount, 0);
  assert.equal(tidyCalls.length, 1);
  // 不产生 runs.jsonl run
  assert.equal(server.botStore.readRuns({botId: bot.id}).length, 0);

  // 运行中再次触发 → 409 tidy_running
  let releaseGate;
  tidyGate = new Promise((resolve) => { releaseGate = resolve; });
  const gated = await server.post(botMemoryPath(bot.id, '/tidy-up'), {});
  assert.equal(gated.status, 202, gated.body);
  const conflict = await server.post(botMemoryPath(bot.id, '/tidy-up'), {});
  assert.equal(conflict.status, 409, conflict.body);
  assert.equal(server.json(conflict).code, 'tidy_running');
  tidyGate = null;
  releaseGate();
  await server.botTidy.waitForIdle();

  // Bot 忙 → 409 bot_busy（需有会话映射：ensure home；control.sessionState 报 runningTurnId）
  const home = await server.post(`/api/execution/bots/${bot.id}/chats`, {home: true});
  assert.equal(home.status, 200, home.body);
  busy = true;
  const busyRes = await server.post(botMemoryPath(bot.id, '/tidy-up'), {});
  assert.equal(busyRes.status, 409, busyRes.body);
  assert.equal(server.json(busyRes).code, 'bot_busy');
  busy = false;

  // 无模型 → 503 not_connected
  connected = false;
  const noModel = await server.post(botMemoryPath(bot.id, '/tidy-up'), {});
  assert.equal(noModel.status, 503, noModel.body);
  assert.equal(server.json(noModel).code, 'not_connected');
  connected = true;
  // 不存在 Bot → 404 bot_not_found
  const missing = await server.post('/api/execution/bots/missing-bot/memory/tidy-up', {});
  assert.equal(missing.status, 404);
  assert.equal(server.json(missing).code, 'bot_not_found');

  // 候选列表 / 采纳 / 忽略
  fs.writeFileSync(path.join(botDir, 'memory-candidates.json'), JSON.stringify({
    version: 1,
    updatedAt: 100,
    candidates: [
      {
        id: 'c-100-aaaa',
        text: 'owner 决定：发布要等三平台 CI 全绿。',
        date: '2027-01-02',
        reason: '决定',
        source: {chatId: 'home', title: 'Home Chat', at: 100},
        createdAt: 100,
        status: 'pending'
      },
      {
        id: 'c-100-bbbb',
        text: '备用候选事实。',
        date: '',
        reason: '',
        source: {chatId: 'home', title: 'Home Chat', at: 100},
        createdAt: 101,
        status: 'pending'
      }
    ]
  }));
  const listRes = await server.get(botMemoryPath(bot.id, '/candidates'));
  assert.equal(listRes.status, 200, listRes.body);
  const listBody = server.json(listRes);
  assert.equal(listBody.ok, true);
  assert.equal(listBody.pending, 2);
  assert.equal(listBody.pendingMax, 20);
  assert.equal(listBody.candidates.length, 2);
  assert.deepEqual(listBody.candidates.map((item) => item.id), ['c-100-bbbb', 'c-100-aaaa']);
  assert.equal(server.json(await server.get(botMemoryPath(bot.id, '/candidates?status=pending'))).candidates.length, 2);
  const badStatus = await server.get(botMemoryPath(bot.id, '/candidates?status=bogus'));
  assert.equal(badStatus.status, 400);
  assert.equal(server.json(badStatus).code, 'invalid_request');

  const acceptRes = await server.post(botMemoryPath(bot.id, '/candidates/c-100-aaaa/accept'), {});
  assert.equal(acceptRes.status, 200, acceptRes.body);
  const acceptBody = server.json(acceptRes);
  assert.equal(acceptBody.ok, true);
  assert.equal(acceptBody.candidate.status, 'accepted');
  assert.equal(acceptBody.entry.source, 'AI 提炼');
  assert.equal(acceptBody.entry.date, '2027-01-02');
  assert.match(acceptBody.memory, /- 2027-01-02：owner 决定：发布要等三平台 CI 全绿。 · from: AI 提炼/);
  const historyRes = server.json(await server.get(botMemoryPath(bot.id, '/history')));
  assert.equal(historyRes.entries[0].by.kind, 'ai');
  assert.equal(historyRes.entries[0].by.source, 'AI 提炼');
  assert.equal(historyRes.total, historyRes.entries.length, '内存二期路由同样透出 total');
  // 重复采纳 → 409 candidate_not_pending；未知候选 → 404 candidate_not_found
  const acceptAgain = await server.post(botMemoryPath(bot.id, '/candidates/c-100-aaaa/accept'), {});
  assert.equal(acceptAgain.status, 409);
  assert.equal(server.json(acceptAgain).code, 'candidate_not_pending');
  const acceptMissing = await server.post(botMemoryPath(bot.id, '/candidates/c-0-dead/accept'), {});
  assert.equal(acceptMissing.status, 404);
  assert.equal(server.json(acceptMissing).code, 'candidate_not_found');
  // 忽略 → ignored；列表 pending 归零
  const ignoreRes = await server.post(botMemoryPath(bot.id, '/candidates/c-100-bbbb/ignore'), {});
  assert.equal(ignoreRes.status, 200, ignoreRes.body);
  assert.equal(server.json(ignoreRes).candidate.status, 'ignored');
  const listAfter = server.json(await server.get(botMemoryPath(bot.id, '/candidates')));
  assert.equal(listAfter.pending, 0);
  // 鉴权：未携带令牌访问新路由被拒
  const unauth = await request(server.port, {method: 'GET', path: botMemoryPath(bot.id, '/candidates')});
  assert.equal(unauth.status, 403);
});
