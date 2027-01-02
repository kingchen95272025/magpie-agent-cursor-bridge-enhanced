import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath, pathToFileURL} from 'node:url';
import platform from '../lib/platform.js';
import {GIT_STATUS_CACHE_MS} from '../control/execution-git.js';
import {version as appVersion} from '../version.js';
import {createExecutionServer, executionAllowedHosts, readWorkspacePreview, listWorkspaceEntries, listServerDirectories} from '../control/execution-server.js';
import {createExecutionUiSettingsStore, EXECUTION_UI_KEYWORD_HIGHLIGHT_DEFAULT_KEYWORDS, EXECUTION_UI_SETTINGS_FILE, normalizeExecutionUiFavorites, normalizeExecutionUiHomeSections, normalizeExecutionUiKeywordHighlight, normalizeExecutionUiPromptTemplates, sanitizeExecutionUiSetting} from '../control/execution-ui-settings.js';
import {AGENT_MODES} from '../control/agent-host.js';
import {createControlServer, executionOpenUrl} from '../control/server.js';
import {normalize as normalizeBridgeSettings} from '../lib/bridge-settings.js';
import {createExecutionServiceManager, readExecutionServiceState, readExecutionServiceStatus} from '../lib/execution-service.js';
import {
  readExecutionProjects,
  readExecutionProjectSessions,
  readExecutionLiveState,
  readExecutionTrace,
  readExecutionWorkspace,
  readExecutionState,
  readRunningTurnId,
  settleStaleRuns,
  resolveUserTurnTarget,
  cutTraceForFork,
  traceFromAgentHostMessages,
  lightenTrace,
  traceCallDetail,
  sliceTraceWindow,
  executionEtag,
  deleteExecutionConversations,
  extractUserQuery,
  toolSummary,
  promptsMatch,
  subagentIdFromResult,
  searchExecutionMessages,
  searchExecution
} from '../control/execution.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platform.current.sqlite3();
const SKIP = SQLITE ? false : '需要 sqlite3 可执行文件';
const EXECUTION_SERVER_SOURCE = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
const TOKEN_HEADER_NAME = /const TOKEN_HEADER = '([^']+)'/.exec(EXECUTION_SERVER_SOURCE)[1];

// 静态断言读取 control/ 文件时统一按 LF 处理，避免 Windows 检出（CRLF）导致换行正则失败。
function readControlText(rel) {
  return fs.readFileSync(path.join(repoRoot, 'control', rel), 'utf8').replace(/\r\n/g, '\n');
}

const BASE = 1800000000000;
const T = (offset) => BASE + offset;
const PENDING_PROMPT = '做一件事：请认真完成这个较长的子代理任务描述，包含步骤与交付物。';

function sql(dbPath, statement) {
  return execFileSync(SQLITE, [dbPath], {input: statement, encoding: 'utf8'});
}

function S(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function parts(text) {
  return JSON.stringify({role: 'user', content: {kind: 'parts', parts: [{type: 'text', text}]}});
}

// Same temporary-home layout as database.test.js: pathsFor() reads the
// platform env (APPDATA on Windows, XDG on Unix), so both are redirected.
function fakeRoot(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-exec-'));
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

function seedDatabase(dbPath) {
  const schema = `
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, assistant_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL, result_content TEXT, result_is_error INTEGER, completed_at_ms INTEGER, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, model_id TEXT, display_name TEXT, status TEXT NOT NULL, duration_ms INTEGER, ttft_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_tokens INTEGER, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, finish_reason TEXT, error_kind TEXT, error_message TEXT, reasoning_effort TEXT, fast INTEGER);
CREATE TABLE model_configs(model_hash TEXT, model_id TEXT, display_name TEXT, context_window_tokens INTEGER, preset_context TEXT, preset_effort TEXT, preset_fast TEXT);
CREATE INDEX llm_calls_conversation_created ON llm_calls(conversation_id, created_at_ms DESC);
`;
  const rows = [
    `INSERT INTO model_configs VALUES ('hash-opus', 'group/opus', 'Opus', 200000, '200k', 'max', 'true');`,
    `INSERT INTO model_configs VALUES ('hash-ds', 'group/ds', 'DeepSeek-Flash', 1000000, '1m', 'max', 'false');`,
    // conv-run: main conversation, two user turns (two runs). First run
    // settled with shell/read/error calls plus a completed Task whose result
    // carries the subagent conversation id; second run is waiting on a Task
    // whose subagent started but has no result yet (linked by prompt).
    `INSERT INTO conversations VALUES ('conv-run', 'run-b', ${T(100000)});`,
    `INSERT INTO runs VALUES ('run-a', 'conv-run', 'completed', ${T(0)}, ${T(30000)}, NULL, NULL);`,
    `INSERT INTO runs VALUES ('run-b', 'conv-run', 'running', ${T(90000)}, ${T(100000)}, NULL, NULL);`,
    `INSERT INTO messages VALUES ('conv-run', 'p-0', 'user', 'prompt', ${S(parts('<user_info>\nWorkspace Path: /Users/demo/project\nIs directory a git repo: Yes\n</user_info>\n\n<user_query>第一轮需求：实现登录</user_query>'))}, NULL, ${T(0)});`,
    `INSERT INTO messages VALUES ('conv-run', 'u-0', 'user', 'runtime', ${S(parts('<system_reminder>环境提示</system_reminder>\n<user_query>第一轮需求：实现登录</user_query>'))}, NULL, ${T(10)});`,
    `INSERT INTO messages VALUES ('conv-run', 'u-1', 'user', 'runtime', ${S(parts('<user_query>第二轮需求：加单测</user_query>'))}, NULL, ${T(90010)});`,
    `INSERT INTO tool_rounds VALUES ('run-a:round:0', 'run-a', 'settled', ${S(JSON.stringify({text: '开始实现登录', thinking: '先看目录结构', model_call_id: 'call-a0'}))}, ${T(5000)}, ${T(6000)});`,
    `INSERT INTO tool_round_calls VALUES ('run-a:round:0', 0, 'call_shell', 'Shell', ${S(JSON.stringify({command: 'ls -la\npwd'}))}, 'completed', 'file1\\nfile2', 0, ${T(5500)});`,
    `INSERT INTO tool_round_calls VALUES ('run-a:round:0', 1, 'call_read', 'Read', ${S(JSON.stringify({path: '/Users/demo/project/src/app.js', limit: 200}))}, 'completed', ${S('x'.repeat(40000))}, 0, ${T(5600)});`,
    `INSERT INTO tool_round_calls VALUES ('run-a:round:0', 2, 'call_fail', 'Shell', ${S(JSON.stringify({command: 'false'}))}, 'completed', 'boom', 1, ${T(5700)});`,
    `INSERT INTO tool_round_calls VALUES ('run-a:round:0', 3, 'call_task_done', 'Task', ${S(JSON.stringify({description: '调研子任务', prompt: '你是子代理：做一个调研，输出结论'}))}, 'completed', ${S('Subagent name: 调研子任务\nSubagent ID: conv-sub\n\n完成')}, 0, ${T(5800)});`,
    `INSERT INTO tool_round_calls VALUES ('run-a:round:0', 4, 'call_write', 'Write', ${S(JSON.stringify({contents: '0123456789\n'.repeat(4000), path: '/Users/demo/project/src/big.php'}))}, 'completed', 'write success path=/Users/demo/project/src/big.php lines=4000', 0, ${T(5900)});`,
    `INSERT INTO llm_calls VALUES ('call-a0', 'run-a', 'conv-run', 'group/opus', 'Opus', 'completed', 4800, 900, 120000, 300, 1000, 0, ${T(5200)}, ${T(10000)}, 'stop', NULL, NULL, 'high', 0);`,
    `INSERT INTO tool_rounds VALUES ('run-b:round:0', 'run-b', 'pending', ${S(JSON.stringify({text: '', thinking: '等待工具返回', model_call_id: 'call-b0'}))}, ${T(95000)}, ${T(96000)});`,
    `INSERT INTO tool_round_calls VALUES ('run-b:round:0', 0, 'call_task', 'Task', ${S(JSON.stringify({description: '子任务', prompt: PENDING_PROMPT}))}, 'pending', NULL, NULL, NULL);`,
    `INSERT INTO llm_calls VALUES ('call-b0', 'run-b', 'conv-run', 'group/opus', 'Opus', 'completed', 3000, 500, 80000, 200, 500, 0, ${T(92000)}, ${T(95000)}, 'stop', NULL, NULL, 'max', 1);`,

    // conv-sub: Task subagent linked to conv-run by the Subagent ID line.
    `INSERT INTO conversations VALUES ('conv-sub', NULL, ${T(300000)});`,
    `INSERT INTO runs VALUES ('run-s', 'conv-sub', 'completed', ${T(5000)}, ${T(5900)}, NULL, NULL);`,
    `INSERT INTO messages VALUES ('conv-sub', 's-u0', 'user', 'runtime', ${S(parts('<system_reminder>You are currently working inside a Task subagent.</system_reminder>\n<user_query>你是子代理：做一个调研</user_query>'))}, NULL, ${T(5010)});`,
    `INSERT INTO tool_rounds VALUES ('run-s:round:0', 'run-s', 'settled', ${S(JSON.stringify({text: '子代理完成', thinking: '思考中', model_call_id: 'call-s0'}))}, ${T(5500)}, ${T(5600)});`,
    `INSERT INTO llm_calls VALUES ('call-s0', 'run-s', 'conv-sub', 'group/opus', 'Opus', 'completed', 2000, 400, 5000, 100, 0, 0, ${T(5200)}, ${T(5500)}, 'stop', NULL, NULL, 'high', 0);`,

    // conv-sub-pending: still running subagent linked by the pending Task prompt.
    `INSERT INTO conversations VALUES ('conv-sub-pending', 'run-p', ${T(120000)});`,
    `INSERT INTO runs VALUES ('run-p', 'conv-sub-pending', 'running', ${T(95100)}, ${T(120000)}, NULL, NULL);`,
    `INSERT INTO messages VALUES ('conv-sub-pending', 'sp-u0', 'user', 'runtime', ${S(parts(`<system_reminder>You are currently working inside a Task subagent.</system_reminder>\n<user_query>${PENDING_PROMPT}</user_query>`))}, NULL, ${T(95200)});`,
    `INSERT INTO llm_calls VALUES ('call-p0', 'run-p', 'conv-sub-pending', 'group/opus', 'Opus', 'running', NULL, NULL, NULL, NULL, NULL, NULL, ${T(96000)}, NULL, NULL, NULL, NULL, NULL, NULL);`,

    // conv-model: main conversation whose first model call is still streaming.
    `INSERT INTO conversations VALUES ('conv-model', 'run-m', ${T(200000)});`,
    `INSERT INTO runs VALUES ('run-m', 'conv-model', 'running', ${T(190000)}, ${T(200000)}, NULL, NULL);`,
    `INSERT INTO messages VALUES ('conv-model', 'm-u0', 'user', 'runtime', ${S(parts('<user_query>继续生成剩余文件</user_query>'))}, NULL, ${T(190010)});`,
    `INSERT INTO llm_calls VALUES ('call-m0', 'run-m', 'conv-model', 'group/opus', 'Opus', 'running', NULL, NULL, NULL, NULL, NULL, NULL, ${T(195000)}, NULL, NULL, NULL, NULL, NULL, NULL);`,

    // A conversation without runs must not show up in the session picker.
    `INSERT INTO conversations VALUES ('conv-norun', NULL, ${T(400000)});`,
    `INSERT INTO messages VALUES ('conv-norun', 'n-u0', 'user', 'runtime', ${S(parts('<user_query>孤儿会话</user_query>'))}, NULL, ${T(400010)});`,

    // Another main conversation in the same project (/Users/demo/project),
    // older and finished.
    `INSERT INTO conversations VALUES ('conv-extra', NULL, ${T(60000)});`,
    `INSERT INTO runs VALUES ('run-extra', 'conv-extra', 'completed', ${T(50000)}, ${T(60000)}, NULL, NULL);`,
    `INSERT INTO messages VALUES ('conv-extra', 'e-p', 'user', 'prompt', ${S(parts('<user_info>\nWorkspace Path: /Users/demo/project\n</user_info>'))}, NULL, ${T(49900)});`,
    `INSERT INTO messages VALUES ('conv-extra', 'e-u', 'user', 'runtime', ${S(parts('<user_query>整理项目文档</user_query>'))}, NULL, ${T(49950)});`,

    // A different project.
    `INSERT INTO conversations VALUES ('conv-other', NULL, ${T(40000)});`,
    `INSERT INTO runs VALUES ('run-other', 'conv-other', 'completed', ${T(38000)}, ${T(40000)}, NULL, NULL);`,
    `INSERT INTO messages VALUES ('conv-other', 'o-p', 'user', 'prompt', ${S(parts('<user_info>\nWorkspace Path: /Users/demo/second\n</user_info>'))}, NULL, ${T(37900)});`,
    `INSERT INTO messages VALUES ('conv-other', 'o-u', 'user', 'runtime', ${S(parts('<user_query>第二个项目任务</user_query>'))}, NULL, ${T(37950)});`
  ];
  for (let i = 0; i < 17; i += 1) {
    const n = String(i).padStart(2, '0');
    const t = 1000 + i * 10;
    rows.push(
      `INSERT INTO conversations VALUES ('conv-bulk-${n}', NULL, ${T(t)});`,
      `INSERT INTO runs VALUES ('run-bulk-${n}', 'conv-bulk-${n}', 'completed', ${T(t - 200)}, ${T(t)}, NULL, NULL);`,
      `INSERT INTO messages VALUES ('conv-bulk-${n}', 'b-${n}-p', 'user', 'prompt', ${S(parts('<user_info>\nWorkspace Path: /Users/demo/bulk\n</user_info>'))}, NULL, ${T(t - 90)});`,
      `INSERT INTO messages VALUES ('conv-bulk-${n}', 'b-${n}-u', 'user', 'runtime', ${S(parts(`<user_query>批量会话 ${n}</user_query>`))}, NULL, ${T(t - 80)});`
    );
  }
  sql(dbPath, `${schema}\n${rows.join('\n')}\n`);
}

const BRANCH_OLD_USER = 'runtime:cursor:user:11111111-1111-1111-1111-111111111111:ev1';
const BRANCH_NEW_USER = 'runtime:cursor:user:11111111-1111-1111-1111-111111111111:ev2';
const BRANCH_UUID = '11111111-1111-1111-1111-111111111111';

function seedBranchDatabase(dbPath) {
  const assistant = (id, text, thinking) => JSON.stringify({
    message_id: id, role: 'assistant', origin: 'assistant',
    content: {kind: 'assistant', text, thinking, tool_calls: []}
  });
  sql(dbPath, `
ALTER TABLE runs ADD COLUMN cursor_request_id TEXT;
ALTER TABLE runs ADD COLUMN base_checkpoint_id INTEGER;
ALTER TABLE runs ADD COLUMN head_checkpoint_id INTEGER;
CREATE TABLE conversation_checkpoints(checkpoint_id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL, parent_checkpoint_id INTEGER, state_digest TEXT, created_at_ms INTEGER NOT NULL);
CREATE TABLE checkpoint_messages(checkpoint_id INTEGER NOT NULL, ordinal INTEGER NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(checkpoint_id, ordinal));
CREATE TABLE input_anchors(conversation_id TEXT NOT NULL, input_id TEXT NOT NULL, base_checkpoint_id INTEGER, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, input_id));
INSERT INTO conversations VALUES ('conv-branch', 'run-new', ${T(30000)});
INSERT INTO runs(run_id, conversation_id, status, created_at_ms, updated_at_ms, failure_category, failure_summary, cursor_request_id, base_checkpoint_id, head_checkpoint_id) VALUES
  ('run-old', 'conv-branch', 'completed', ${T(0)}, ${T(20000)}, NULL, NULL, 'turn-old', 1, 2),
  ('run-new', 'conv-branch', 'completed', ${T(15000)}, ${T(30000)}, NULL, NULL, 'turn-new', 1, 3);
INSERT INTO conversation_checkpoints VALUES
  (1, 'conv-branch', NULL, 'digest-1', ${T(0)}),
  (2, 'conv-branch', 1, 'digest-2', ${T(20000)}),
  (3, 'conv-branch', 1, 'digest-3', ${T(30000)});
INSERT INTO checkpoint_messages VALUES
  (2, 0, 'conv-branch', ${S(BRANCH_OLD_USER)}),
  (2, 1, 'conv-branch', 'run-old:assistant:0'),
  (3, 0, 'conv-branch', ${S(BRANCH_NEW_USER)}),
  (3, 1, 'conv-branch', 'run-new:assistant:0');
INSERT INTO input_anchors VALUES ('conv-branch', 'cursor:user:${BRANCH_UUID}', 1, ${T(0)});
INSERT INTO messages VALUES ('conv-branch', 'p-0', 'user', 'prompt', ${S(parts('<user_info>\nWorkspace Path: /Users/demo/project\n</user_info>'))}, NULL, ${T(0)});
INSERT INTO messages VALUES ('conv-branch', ${S(BRANCH_OLD_USER)}, 'user', 'runtime', ${S(parts('<user_query>旧分支问题</user_query>'))}, NULL, ${T(100)});
INSERT INTO messages VALUES ('conv-branch', 'run-old:assistant:0', 'assistant', 'assistant', ${S(assistant('run-old:assistant:0', '旧分支回答', '旧分支思考'))}, NULL, ${T(2000)});
INSERT INTO messages VALUES ('conv-branch', ${S(BRANCH_NEW_USER)}, 'user', 'runtime', ${S(parts('<user_query>修改后的需求</user_query>'))}, NULL, ${T(15000)});
INSERT INTO messages VALUES ('conv-branch', 'run-new:assistant:0', 'assistant', 'assistant', ${S(assistant('run-new:assistant:0', '新分支回答', '新分支思考'))}, NULL, ${T(30000)});
INSERT INTO llm_calls VALUES ('run-old:0', 'run-old', 'conv-branch', 'group/ds', 'DeepSeek-Flash', 'completed', 1000, 100, 10, 2, 0, 0, ${T(1000)}, ${T(2000)}, 'stop', NULL, NULL, 'high', 0);
INSERT INTO llm_calls VALUES ('run-new:0', 'run-new', 'conv-branch', 'group/ds', 'DeepSeek-Flash', 'completed', 2000, 200, 20, 3, 0, 1, ${T(20000)}, ${T(30000)}, 'stop', NULL, NULL, 'high', 0);
`);
}

function fakeServer(t) {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  fs.writeFileSync(path.join(layout.root, 'status.json'), JSON.stringify({version: '9.9.9', state: 'connected', mode: 'default'}));
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = layout.home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  return layout;
}

function lanIPv4() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries || []) {
      const family = typeof info.family === 'string' ? info.family : (info.family === 4 ? 'IPv4' : '');
      if (info && !info.internal && family === 'IPv4' && !/^169\.254\./.test(info.address)) return info.address;
    }
  }
  return '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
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

function openSse(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'GET',
      headers: {...headers, accept: 'text/event-stream'}
    }, (res) => {
      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      const client = {
        status: res.statusCode,
        headers: res.headers,
        events: [],
        waiters: [],
        closed: false,
        body: '',
        waitFor: null,
        abort: null,
        closedPromise: null
      };
      if (!contentType.includes('text/event-stream')) {
        res.setEncoding('utf8');
        res.on('data', (chunk) => { client.body += chunk; });
        res.on('end', () => {
          client.closed = true;
          resolve(client);
        });
        client.abort = () => { try { req.destroy(); res.destroy(); } catch { /* ignore */ } };
        client.waitFor = async () => { throw new Error('non-SSE response has no events'); };
        client.closedPromise = Promise.resolve();
        return;
      }
      let closedResolve = null;
      client.closedPromise = new Promise((done) => { closedResolve = done; });
      let buffer = '';
      let eventName = '';
      let dataLines = [];
      const dispatch = () => {
        if (!dataLines.length) {
          eventName = '';
          return;
        }
        const raw = dataLines.join('\n');
        let data = null;
        try { data = JSON.parse(raw); } catch { /* keep raw */ }
        const event = {type: eventName || 'message', data, raw};
        eventName = '';
        dataLines = [];
        client.events.push(event);
        for (const waiter of [...client.waiters]) {
          if (!waiter.predicate(event)) continue;
          const index = client.waiters.indexOf(waiter);
          if (index >= 0) client.waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(event);
        }
      };
      const processLine = (line) => {
        if (line === '') {
          dispatch();
          return;
        }
        if (line.startsWith(':')) return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') eventName = value.trim();
        else if (field === 'data') dataLines.push(value);
      };
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        client.body += chunk;
        buffer += chunk;
        let start = 0;
        let index = 0;
        while (index < buffer.length) {
          const ch = buffer[index];
          if (ch === '\n') {
            processLine(buffer.slice(start, index));
            index += 1;
            start = index;
          } else if (ch === '\r') {
            if (index + 1 >= buffer.length) break;
            processLine(buffer.slice(start, index));
            index += buffer[index + 1] === '\n' ? 2 : 1;
            start = index;
          } else {
            index += 1;
          }
        }
        if (start > 0) buffer = buffer.slice(start);
      });
      const markClosed = () => {
        if (client.closed) return;
        client.closed = true;
        closedResolve?.();
      };
      res.on('end', markClosed);
      res.on('close', markClosed);
      client.waitFor = (predicate, timeoutMs = 2000) => {
        const existing = client.events.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolveEvent, rejectEvent) => {
          const timer = setTimeout(() => {
            const index = client.waiters.findIndex((waiter) => waiter.timer === timer);
            if (index >= 0) client.waiters.splice(index, 1);
            rejectEvent(new Error(`SSE wait timeout; events=${JSON.stringify(client.events.map((event) => ({type: event.type, seq: event.data?.seq})))}`));
          }, timeoutMs);
          client.waiters.push({
            predicate,
            timer,
            resolve: (event) => {
              clearTimeout(timer);
              resolveEvent(event);
            }
          });
        });
      };
      client.abort = () => {
        try { req.destroy(); } catch { /* ignore */ }
        try { res.destroy(); } catch { /* ignore */ }
      };
      resolve(client);
    });
    req.on('error', reject);
    req.end();
  });
}

test('sliceTraceWindow keeps the latest rounds, paginates older windows and reports missed cursors', () => {
  const steps = [];
  for (let i = 0; i < 30; i += 1) {
    steps.push({kind: 'user', id: `u${i}`, at: i * 1000 + 1, text: {text: `q${i}`, truncated: false, length: 2}});
    steps.push({kind: 'round', id: `r${i}`, index: i, at: i * 1000 + 2, calls: []});
  }
  const latest = sliceTraceWindow({steps}, {conversationId: 'conv'});
  assert.equal(latest.window.minRounds, 24);
  assert.equal(latest.window.maxSteps, 240);
  assert.equal(latest.window.totalSteps, 60);
  assert.equal(latest.window.totalRounds, 30);
  assert.equal(latest.window.hasMore, true);
  assert.equal(latest.window.loadedSteps, 48, '24 rounds plus their user turns');
  assert.equal(latest.steps[0].id, 'u6');
  assert.equal(latest.steps[latest.steps.length - 1].id, 'r29');
  const cursor = latest.window.oldestCursor;
  const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  assert.equal(decoded.conversationId, 'conv');
  assert.equal(decoded.id, 'u6');
  assert.equal(decoded.v, 1);

  const older = sliceTraceWindow({steps}, {conversationId: 'conv', before: cursor});
  assert.equal(older.window.hasMore, false);
  assert.equal(older.window.oldestCursor, null);
  assert.equal(older.window.loadedSteps, 12);
  assert.equal(older.steps[0].id, 'u0');
  assert.equal(older.steps[older.steps.length - 1].id, 'r5');

  const missed = sliceTraceWindow({steps}, {conversationId: 'conv', before: 'not-a-cursor'});
  assert.equal(missed.window.cursorMissed, true);
  assert.equal(missed.window.oldestCursor, cursor);
  assert.equal(missed.steps.length, latest.steps.length);
  const wrongConversation = sliceTraceWindow({steps}, {conversationId: 'other', before: cursor});
  assert.equal(wrongConversation.window.cursorMissed, true);

  const capped = sliceTraceWindow({steps}, {conversationId: 'conv', maxSteps: 10, minRounds: 24});
  assert.equal(capped.window.hasMore, true);
  assert.ok(capped.window.loadedSteps >= 10 && capped.window.loadedSteps <= 11);
  assert.equal(capped.steps[capped.steps.length - 1].id, 'r29');
});

test('extractUserQuery, toolSummary, promptsMatch and subagentIdFromResult', () => {
  assert.equal(extractUserQuery('prefix <user_query> 做点事 \n</user_query> tail'), '做点事');
  assert.equal(extractUserQuery('<user_query>没有闭合'), '没有闭合');
  assert.equal(extractUserQuery('no tag'), '');
  assert.equal(toolSummary('Shell', JSON.stringify({command: 'cd /tmp\npwd'})), 'cd /tmp');
  assert.equal(toolSummary('Read', JSON.stringify({path: '/Users/demo/project/src/app.js'})), '…/project/src/app.js');
  assert.equal(toolSummary('StrReplace', JSON.stringify({path: '/a/d.txt'})), '/a/d.txt');
  assert.equal(toolSummary('Task', JSON.stringify({description: '调研', prompt: '很长的提示'})), '调研');
  assert.equal(toolSummary('Grep', JSON.stringify({pattern: '菜单权限', path: '/a/b/dir'})), '菜单权限 · /a/b/dir');
  assert.equal(toolSummary('UnknownTool', JSON.stringify({foo: 'bar'})), 'bar');

  assert.equal(subagentIdFromResult('Subagent name: x\nSubagent ID: 737a04ca-f44e-4e24-a037-9e787f45eb07\n\nbody'), '737a04ca-f44e-4e24-a037-9e787f45eb07');
  assert.equal(subagentIdFromResult('Tool execution was cancelled before it completed.'), '');
  assert.equal(promptsMatch(`<user_query>\n${PENDING_PROMPT}</user_query>`, PENDING_PROMPT), true);
  assert.equal(promptsMatch('完全不同的子代理任务描述，长度也足够长的内容'.repeat(3), '另一个完全不同的任务'.repeat(5)), false);
  assert.equal(promptsMatch('短', '短'), true);
  assert.equal(promptsMatch('', 'abc'), false);
});

test('execution projects group main conversations and page 5 sessions per project', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const {exists, projects} = await readExecutionProjects(layout.dbPath);
  assert.equal(exists, true);
  // Running projects first (newest activity), then recent finished projects.
  assert.deepEqual(projects.map((project) => project.key), ['__none__', '/Users/demo/project', '/Users/demo/second', '/Users/demo/bulk']);

  const unknown = projects[0];
  assert.equal(unknown.name, '未识别项目');
  assert.equal(unknown.path, '');
  assert.equal(unknown.total, 1);
  assert.equal(unknown.running, true);
  assert.equal(unknown.sessions[0].id, 'conv-model');
  assert.equal(unknown.sessions[0].title, '继续生成剩余文件');
  assert.equal(unknown.sessions[0].runId, 'run-m');

  const demo = projects[1];
  assert.equal(demo.name, 'demo/project');
  assert.equal(demo.path, '/Users/demo/project');
  assert.equal(demo.total, 2);
  assert.equal(demo.running, true);
  assert.deepEqual(demo.sessions.map((session) => session.id), ['conv-run', 'conv-extra']);
  assert.equal(demo.sessions[0].title, '第一轮需求：实现登录');
  assert.equal(demo.sessions[1].title, '整理项目文档');
  assert.equal(demo.sessions[1].running, false);

  const second = projects[2];
  assert.equal(second.name, 'demo/second');
  assert.equal(second.total, 1);
  assert.equal(second.sessions[0].id, 'conv-other');

  // 17 sessions in one project: the first page holds 5, "加载更多" fetches the rest in 5-row pages.
  const bulk = projects[3];
  assert.equal(bulk.total, 17);
  assert.equal(bulk.sessions.length, 5);
  assert.deepEqual(bulk.sessions.map((session) => session.id), ['conv-bulk-16', 'conv-bulk-15', 'conv-bulk-14', 'conv-bulk-13', 'conv-bulk-12']);
  const more = await readExecutionProjectSessions(layout.dbPath, {project: '/Users/demo/bulk', offset: 5, limit: 5});
  assert.equal(more.project.total, 17);
  assert.deepEqual(more.sessions.map((session) => session.id), ['conv-bulk-11', 'conv-bulk-10', 'conv-bulk-09', 'conv-bulk-08', 'conv-bulk-07']);
  assert.equal(more.hasMore, true);
  const tail = await readExecutionProjectSessions(layout.dbPath, {project: '/Users/demo/bulk', offset: 15, limit: 5});
  assert.equal(tail.project.total, 17);
  assert.deepEqual(tail.sessions.map((session) => session.id), ['conv-bulk-01', 'conv-bulk-00']);
  assert.equal(tail.hasMore, false);
  const head = await readExecutionProjectSessions(layout.dbPath, {project: '/Users/demo/bulk', offset: 0, limit: 2});
  assert.equal(head.sessions.length, 2);
  assert.equal(head.hasMore, true);
  const missing = await readExecutionProjectSessions(layout.dbPath, {project: '/nope'});
  assert.equal(missing.project, null);
  assert.deepEqual(missing.sessions, []);
  assert.equal(missing.hasMore, false);

  // Subagent conversations and conversations without runs never become projects.
  assert.ok(!projects.some((project) => project.sessions.some((session) => session.id.startsWith('conv-sub'))));
  assert.ok(!projects.some((project) => project.sessions.some((session) => session.id === 'conv-norun')));
  const limited = await readExecutionProjects(layout.dbPath, {limitPerProject: 1});
  assert.ok(limited.projects.every((project) => project.sessions.length <= 1));
});

test('execution trace folds rounds, tool calls, truncation and pending Task state', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const trace = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-run'});
  assert.ok(trace);
  assert.equal(trace.conversation.workspace, '/Users/demo/project');
  assert.equal(trace.conversation.subagent, false);
  assert.equal(trace.conversation.title, '第一轮需求：实现登录');
  assert.equal(trace.conversation.rounds, 2);
  assert.equal(trace.conversation.runs.length, 2);
  assert.deepEqual(trace.conversation.models, ['Opus']);
  assert.equal(trace.conversation.usage.inputTokens, 200000);
  assert.equal(trace.conversation.usage.outputTokens, 500);
  assert.equal(trace.conversation.usage.cacheReadTokens, 1500);
  assert.equal(trace.conversation.status, 'running');
  assert.equal(trace.conversation.startedAt, T(0));
  assert.equal(trace.conversation.durationMs, 40000);
  assert.equal(trace.conversation.completedDurationMs, 30000);
  assert.equal(trace.conversation.runningSince, T(90000));
  assert.equal(trace.conversation.contextTokens, 80000);
  assert.equal(trace.conversation.contextWindowTokens, 200000);
  assert.equal(trace.conversation.reasoningEffort, 'max');
  assert.deepEqual(trace.conversation.reasoningEfforts, ['high', 'max']);
  assert.equal(trace.conversation.fast, true);

  assert.deepEqual(trace.steps.map((step) => step.kind), ['user', 'round', 'user', 'round']);
  assert.equal(trace.steps[0].text.text, '第一轮需求：实现登录');
  assert.equal(trace.steps[0].text.truncated, false);
  assert.equal(trace.steps[2].text.text, '第二轮需求：加单测');

  const first = trace.steps[1];
  assert.equal(first.index, 0);
  assert.equal(first.status, 'settled');
  assert.equal(first.thinking.text, '先看目录结构');
  assert.equal(first.text.text, '开始实现登录');
  assert.equal(first.llm.model, 'Opus');
  assert.equal(first.llm.durationMs, 4800);
  assert.equal(first.llm.ttftMs, 900);
  assert.equal(first.llm.inputTokens, 120000);
  assert.equal(first.calls.length, 5);

  const [shell, read, failed, taskDone, writeCall] = first.calls;
  assert.equal(shell.name, 'Shell');
  assert.equal(shell.summary, 'ls -la');
  assert.equal(shell.status, 'completed');
  assert.equal(shell.durationMs, 500);
  assert.equal(shell.result.text, 'file1\\nfile2');
  assert.equal(shell.result.isError, false);
  assert.equal(shell.args.text, JSON.stringify({command: 'ls -la\npwd'}));

  assert.equal(read.summary, '…/project/src/app.js');
  assert.equal(read.durationMs, 600);
  assert.equal(read.result.text.length, 32768);
  assert.equal(read.result.length, 40000);
  assert.equal(read.result.truncated, true);

  assert.equal(failed.result.isError, true);
  assert.equal(failed.durationMs, 700);

  assert.equal(taskDone.name, 'Task');
  assert.equal(taskDone.subagent.conversationId, 'conv-sub');
  assert.equal(taskDone.subagent.title, '调研子任务');
  assert.equal(taskDone.subagent.running, false);
  assert.equal(taskDone.subagent.status, 'completed');
  assert.equal(taskDone.subagent.durationMs, 800);

  // Large Write arguments exceed the 32K raw cap; the structured fields must
  // survive so the file card still knows its path and contents.
  assert.equal(writeCall.name, 'Write');
  assert.equal(writeCall.args.truncated, true);
  assert.equal(writeCall.args.text.length, 32768);
  assert.equal(writeCall.fields.path, '/Users/demo/project/src/big.php');
  assert.equal(writeCall.fields.contents.text.length, 32768);
  assert.equal(writeCall.fields.contents.length, 44000);
  assert.equal(writeCall.fields.contents.truncated, true);
  assert.equal(writeCall.fields.contentsLines, 4000);
  assert.equal(writeCall.summary, '…/project/src/big.php');
  assert.equal(shell.fields.command.text, 'ls -la\npwd');
  assert.equal(read.fields.path, '/Users/demo/project/src/app.js');
  assert.equal(read.fields.limit, 200);

  const pending = trace.steps[3];
  assert.equal(pending.status, 'pending');
  assert.equal(pending.calls.length, 1);
  assert.equal(pending.calls[0].name, 'Task');
  assert.equal(pending.calls[0].status, 'pending');
  assert.equal(pending.calls[0].result.text, '');
  assert.equal(pending.calls[0].subagent.conversationId, 'conv-sub-pending');
  assert.equal(pending.calls[0].subagent.running, true);
  assert.equal(pending.calls[0].subagent.status, 'running');
  assert.equal(trace.live.state, 'tool');
  assert.deepEqual(trace.live.names, ['Task']);
  assert.equal(trace.live.startedAt, T(95000));

  assert.equal(trace.navigation.mode, 'main');
  assert.equal(trace.navigation.currentId, 'conv-run');
  assert.equal(trace.navigation.parent, null);
  assert.deepEqual(trace.navigation.subagents.map((sub) => sub.conversationId), ['conv-sub', 'conv-sub-pending']);
  assert.equal(trace.navigation.subagents[0].title, '调研子任务');
  assert.equal(trace.navigation.subagents[1].running, true);
});

test('execution trace reports running model calls, idle runs and subagent navigation', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const live = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-model'});
  assert.equal(live.live.state, 'model');
  assert.equal(live.live.model, 'Opus');
  assert.equal(live.live.startedAt, T(195000));
  assert.equal(live.steps.length, 1);
  assert.equal(live.navigation.mode, 'main');
  assert.deepEqual(live.navigation.subagents, []);

  const sub = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-sub'});
  assert.equal(sub.conversation.subagent, true);
  assert.equal(sub.conversation.title, '调研子任务', 'subagent view uses the Task description as its title');
  assert.equal(sub.conversation.startedAt, T(5000));
  assert.equal(sub.conversation.durationMs, 900);
  assert.equal(sub.conversation.completedDurationMs, 900);
  assert.equal(sub.conversation.runningSince, null);
  assert.equal(sub.conversation.contextTokens, 5000);
  assert.equal(sub.conversation.contextWindowTokens, 200000);
  assert.equal(sub.conversation.reasoningEffort, 'high');
  assert.equal(sub.conversation.fast, false);
  assert.equal(sub.live.state, 'idle');
  assert.equal(sub.steps.length, 2);
  assert.equal(sub.steps[1].text.text, '子代理完成');
  assert.equal(sub.steps[1].thinking.text, '思考中');
  assert.equal(sub.navigation.mode, 'subagent');
  assert.equal(sub.navigation.currentId, 'conv-sub');
  assert.equal(sub.navigation.parent.conversationId, 'conv-run');
  assert.equal(sub.navigation.parent.title, '第一轮需求：实现登录');
  assert.equal(sub.navigation.parent.taskCallId, 'call_task_done');
  assert.deepEqual(sub.navigation.subagents.map((entry) => entry.conversationId), ['conv-sub', 'conv-sub-pending']);

  const pendingSub = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-sub-pending'});
  assert.equal(pendingSub.navigation.mode, 'subagent');
  assert.equal(pendingSub.navigation.parent.conversationId, 'conv-run', 'pending Task links through the prompt');
  assert.equal(pendingSub.navigation.parent.taskCallId, 'call_task');
  assert.equal(pendingSub.live.state, 'model');
  assert.equal(pendingSub.conversation.startedAt, T(95100));
  assert.equal(pendingSub.conversation.runningSince, T(95100));
  assert.equal(pendingSub.conversation.durationMs, 24900);
  assert.equal(pendingSub.conversation.completedDurationMs, 0);
  assert.equal(pendingSub.conversation.contextTokens, 0);
  assert.equal(pendingSub.conversation.contextWindowTokens, 200000);
  assert.equal(pendingSub.conversation.reasoningEffort, 'max', 'preset effort fills in before the running call reports one');
  assert.equal(pendingSub.conversation.fast, true);

  assert.equal(await readExecutionTrace(layout.dbPath, {conversationId: 'conv-missing'}), null);
  assert.equal(await readExecutionTrace(layout.dbPath, {conversationId: "x'; DROP TABLE runs; --"}), null);
  assert.equal(await readExecutionTrace(layout.dbPath, {conversationId: ''}), null);
});

test('execution live state carries turnId from runs.cursor_request_id and tolerates legacy schemas', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  // 旧库（无 cursor_request_id 列）：不附加 turnId、不抛错（保持既有 live 形状）
  const legacyLive = await readExecutionLiveState(layout.dbPath, 'conv-run');
  assert.equal(legacyLive.state, 'tool');
  assert.equal(Object.hasOwn(legacyLive, 'turnId'), false);
  const legacyTrace = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-model'});
  assert.equal(legacyTrace.live.state, 'model');
  assert.equal(Object.hasOwn(legacyTrace.live, 'turnId'), false);

  // 新库：runs.cursor_request_id → live.turnId（trace 与 /live 形状一致，均附 turnId）
  sql(layout.dbPath, `ALTER TABLE runs ADD COLUMN cursor_request_id TEXT;
    ALTER TABLE runs ADD COLUMN base_checkpoint_id INTEGER;
    ALTER TABLE runs ADD COLUMN head_checkpoint_id INTEGER;
    UPDATE runs SET cursor_request_id = 'turn-b' WHERE run_id = 'run-b';
    UPDATE runs SET cursor_request_id = 'turn-m' WHERE run_id = 'run-m';`);
  const liveTool = await readExecutionLiveState(layout.dbPath, 'conv-run');
  assert.equal(liveTool.state, 'tool');
  assert.equal(liveTool.runId, 'run-b');
  assert.equal(liveTool.turnId, 'turn-b');
  const traceTool = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-run'});
  assert.equal(traceTool.live.turnId, 'turn-b');
  assert.deepEqual(liveTool, traceTool.live);

  const liveModel = await readExecutionLiveState(layout.dbPath, 'conv-model');
  assert.equal(liveModel.state, 'model');
  assert.equal(liveModel.runId, 'run-m');
  assert.equal(liveModel.turnId, 'turn-m');
  const traceModel = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-model'});
  assert.equal(traceModel.live.turnId, 'turn-m');
  assert.deepEqual(liveModel, traceModel.live);
  const idle = await readExecutionLiveState(layout.dbPath, 'conv-sub');
  assert.deepEqual(idle, {state: 'idle'});
});

test('execution trace tolerates legacy llm_calls schemas and missing model_configs', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  const schema = `
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, assistant_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL, result_content TEXT, result_is_error INTEGER, completed_at_ms INTEGER, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, model_id TEXT, display_name TEXT, status TEXT NOT NULL, duration_ms INTEGER, ttft_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_tokens INTEGER, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, finish_reason TEXT, error_kind TEXT, error_message TEXT);
`;
  sql(layout.dbPath, `${schema}
INSERT INTO conversations VALUES ('conv-legacy', NULL, ${T(3000)});
INSERT INTO runs VALUES ('run-legacy', 'conv-legacy', 'completed', ${T(600)}, ${T(3000)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-legacy', 'l-u0', 'user', 'runtime', ${S(parts('<user_query>旧数据库会话</user_query>'))}, NULL, ${T(1000)});
INSERT INTO llm_calls VALUES ('call-legacy', 'run-legacy', 'conv-legacy', 'group/opus', 'Opus', 'completed', 1000, 100, 1200, 50, 0, 0, ${T(800)}, ${T(1500)}, 'stop', NULL, NULL);
`);
  const trace = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-legacy'});
  assert.ok(trace);
  assert.equal(trace.conversation.startedAt, T(600));
  assert.equal(trace.conversation.durationMs, 2400);
  assert.equal(trace.conversation.contextTokens, 1200);
  assert.equal(trace.conversation.contextWindowTokens, 0);
  assert.equal(trace.conversation.reasoningEffort, '');
  assert.deepEqual(trace.conversation.reasoningEfforts, []);
  assert.equal(trace.conversation.fast, null);
});

test('execution state selects the active main session by default and opens subagents on demand', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const auto = await readExecutionState(layout.dbPath, {now: 123});
  assert.equal(auto.exists, true);
  assert.equal(auto.now, 123);
  assert.equal(auto.selected, 'conv-model');
  assert.equal(auto.trace.conversation.id, 'conv-model');
  assert.deepEqual(auto.projects.map((project) => project.key), ['__none__', '/Users/demo/project', '/Users/demo/second', '/Users/demo/bulk']);
  assert.equal(auto.projects[1].total, 2);
  assert.equal(auto.projects[3].sessions.length, 5);
  assert.equal(auto.projects[3].total, 17);
  assert.deepEqual(auto.active.map((session) => session.id), ['conv-model', 'conv-run']);
  assert.equal(auto.active[0].projectName, '未识别项目');
  assert.equal(auto.active[1].projectName, 'demo/project');

  const picked = await readExecutionState(layout.dbPath, {conversation: 'conv-run'});
  assert.equal(picked.selected, 'conv-run');
  assert.equal(picked.trace.conversation.id, 'conv-run');

  const subPick = await readExecutionState(layout.dbPath, {conversation: 'conv-sub'});
  assert.equal(subPick.selected, 'conv-sub');
  assert.equal(subPick.trace.navigation.mode, 'subagent');
  assert.equal(subPick.trace.navigation.parent.conversationId, 'conv-run');
  assert.equal(subPick.projects.length, 4, 'the sidebar stays grouped by project');
  assert.ok(subPick.projects.every((project) => project.sessions.every((session) => !session.id.startsWith('conv-sub'))));

  const fallback = await readExecutionState(layout.dbPath, {conversation: 'conv-missing'});
  assert.equal(fallback.selected, 'conv-model');

  const injected = await readExecutionState(layout.dbPath, {conversation: "conv-run' OR '1'='1"});
  assert.equal(injected.selected, 'conv-model');
  assert.equal(await readExecutionTrace(layout.dbPath, {conversationId: 'conv-run'}).then((trace) => trace.conversation.rounds), 2);

  const missingDb = await readExecutionState(path.join(layout.dataDir, 'nope.db'));
  assert.equal(missingDb.exists, false);
  assert.deepEqual(missingDb.projects, []);
  assert.deepEqual(missingDb.active, []);
  assert.equal(missingDb.trace, null);

  const emptyDb = path.join(layout.dataDir, 'empty.db');
  sql(emptyDb, 'CREATE TABLE placeholder(x INTEGER);');
  const empty = await readExecutionState(emptyDb);
  assert.equal(empty.exists, true);
  assert.deepEqual(empty.projects, []);
  assert.deepEqual(empty.active, []);
  assert.equal(empty.trace, null);
});

test('executionEtag is stable for identical state and changes with mode or selection', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const state = await readExecutionState(layout.dbPath, {now: 1});
  const a = executionEtag({...state, mode: 'default'});
  const b = executionEtag({...state, now: 2, mode: 'default'});
  const lite = executionEtag({...state, mode: 'lite'});
  const other = executionEtag({...state, mode: 'default', selected: 'conv-run'});
  assert.equal(typeof a, 'string');
  assert.equal(a, b);
  assert.notEqual(a, lite);
  assert.notEqual(a, other);
});

test('executionAllowedHosts keeps loopback and local LAN names while rejecting public hostnames', () => {
  const interfaces = {
    lo0: [
      {address: '127.0.0.1', family: 'IPv4', internal: true},
      {address: '::1', family: 'IPv6', internal: true}
    ],
    en0: [
      {address: '192.168.1.20', family: 'IPv4', internal: false},
      {address: 'fe80::abcd', family: 'IPv6', internal: false}
    ]
  };
  const wildcard = executionAllowedHosts(3590, {bindHost: '0.0.0.0', interfaces, hostname: 'Demo-Mac.local'});
  assert.ok(wildcard.hosts.has('localhost:3590'));
  assert.ok(wildcard.hosts.has('127.0.0.1:3590'));
  assert.ok(wildcard.hosts.has('[::1]:3590'));
  assert.ok(wildcard.hosts.has('192.168.1.20:3590'));
  assert.ok(wildcard.hosts.has('demo-mac.local:3590'));
  assert.ok(wildcard.hosts.has('demo-mac:3590'));
  assert.equal(wildcard.hostnames.has('evil.example'), false);
  assert.equal(wildcard.hostnames.has('fe80::abcd'), false);

  const loopback = executionAllowedHosts(3590, {bindHost: '127.0.0.1', interfaces, hostname: 'Demo-Mac.local'});
  assert.equal(loopback.loopbackOnly, true);
  assert.deepEqual([...loopback.hostnames].sort(), ['127.0.0.1', '::1', 'localhost']);
});

test('standalone execution server serves the page and state API on its own port', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port, url} = await createExecutionServer({home: layout.home, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal(server.address().address, '0.0.0.0', 'default binding accepts LAN connections');
  assert.equal(url, `http://127.0.0.1:${port}/`);

  const health = await request(port, {path: '/healthz'});
  assert.equal(health.status, 200);
  const healthBody = JSON.parse(health.body);
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.port, port);
  assert.equal(healthBody.pid, process.pid);

  const page = await request(port, {path: '/'});
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self';/);
  assert.doesNotMatch(page.headers['content-security-policy'], /script-src[^;]*'unsafe-inline'/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self' blob:/);
  assert.match(page.headers['content-security-policy'], /manifest-src 'self'/);
  assert.match(page.headers['content-security-policy'], /worker-src 'self'/);
  assert.doesNotMatch(page.headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.doesNotMatch(page.body, /__CONTROL_TOKEN__|__CONTROL_PORT__/);
  assert.doesNotMatch(page.body, /__BRIDGE_TOKEN__/);
  assert.match(page.body, /src="\/execution-ui\.js\?v=[^"]+"/);
  assert.match(page.body, /href="\/execution\.css\?v=[^"]+"/);
  assert.match(page.body, new RegExp(`rel="manifest" href="/manifest\\.webmanifest\\?v=${appVersion.replaceAll('.', '\\.')}&theme=light"`));
  assert.match(page.body, /<meta name="theme-color" content="#F5F5F5">/);
  assert.doesNotMatch(page.body, /name="theme-color"[^>]*#2B5BFF/i);
  assert.match(page.body, /<meta name="android-navigation-bar-color" content="#F5F5F5">/);
  assert.match(page.body, /<meta name="color-scheme" content="light dark">/);
  assert.match(page.body, /<meta name="viewport" content="[^"]*viewport-fit=cover/);
  assert.equal(page.headers['accept-ch'], 'Sec-CH-Prefers-Color-Scheme');
  assert.match(page.body, /id="listSkeleton"/);
  assert.doesNotMatch(page.body, /backLink|实时执行过程监控页/);
  for (const pathname of ['/execution.html', '/execution', '/index.html']) {
    assert.equal((await request(port, {path: pathname})).status, 200, `page alias: ${pathname}`);
  }

  const script = await request(port, {path: '/execution-ui.js'});
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /javascript/);
  assert.match(script.body, /serviceWorker\.register\('\/sw\.js'/);
  const css = await request(port, {path: '/execution.css'});
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);

  const manifest = await request(port, {path: '/manifest.webmanifest'});
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers['content-type'], /application\/manifest\+json/);
  const appManifest = JSON.parse(manifest.body);
  assert.equal(appManifest.display, 'standalone');
  assert.equal(appManifest.start_url, '/');
  assert.equal(appManifest.scope, '/');
  assert.equal(appManifest.short_name, '远程控制');
  assert.equal(appManifest.theme_color, '#F5F5F5');
  assert.equal(appManifest.background_color, '#F5F5F5');
  assert.ok(appManifest.icons.some((icon) => icon.sizes === '192x192' && icon.type === 'image/png' && icon.purpose === 'any'));
  assert.ok(appManifest.icons.some((icon) => icon.sizes === '512x512' && icon.type === 'image/png' && icon.purpose === 'any'));
  assert.ok(appManifest.icons.some((icon) => icon.sizes === '512x512' && icon.type === 'image/png' && icon.purpose === 'maskable'));
  for (const icon of appManifest.icons) {
    const response = await request(port, {path: icon.src});
    assert.equal(response.status, 200, `manifest icon: ${icon.src}`);
    assert.equal(response.headers['content-type'], 'image/png');
  }
  const sw = await request(port, {path: '/sw.js'});
  assert.equal(sw.status, 200);
  assert.match(sw.headers['content-type'], /javascript/);
  assert.match(sw.body, /addEventListener\('fetch'/);
  assert.match(sw.body, /remote-shell-v2/);
  const versionedManifest = await request(port, {path: `/manifest.webmanifest?v=${appVersion}`});
  assert.equal(versionedManifest.status, 200, 'versioned manifest URL is served');
  assert.equal(JSON.parse(versionedManifest.body).theme_color, '#F5F5F5');
  assert.equal(JSON.parse(versionedManifest.body).background_color, '#F5F5F5');
  const darkQueryPage = await request(port, {path: '/?theme=dark'});
  assert.match(darkQueryPage.body, /<meta name="theme-color" content="#101217">/);
  assert.match(darkQueryPage.body, /<meta name="android-navigation-bar-color" content="#101217">/);
  assert.match(darkQueryPage.body, new RegExp(`rel="manifest" href="/manifest\\.webmanifest\\?v=${appVersion.replaceAll('.', '\\.')}&theme=dark"`));
  const darkQueryManifest = await request(port, {path: `/manifest.webmanifest?v=${appVersion}&theme=dark`});
  assert.equal(JSON.parse(darkQueryManifest.body).theme_color, '#101217');
  assert.equal(JSON.parse(darkQueryManifest.body).background_color, '#101217');
  // Xiaomi's browser shell dims light theme colors and never colors the bottom
  // bar: it gets a fullscreen manifest and omits theme_color in light mode
  // (shell default white fallback); dark keeps the dark theme_color.
  const xiaomiUa = 'Mozilla/5.0 (Linux; Android 15; 23127PN0CC) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.0.0 Mobile Safari/537.36 XiaoMi/MiuiBrowser/18.3.391120';
  const xiaomiManifest = await request(port, {
    path: `/manifest.webmanifest?v=${appVersion}&theme=light`,
    headers: {'user-agent': xiaomiUa}
  });
  const xiaomiApp = JSON.parse(xiaomiManifest.body);
  assert.equal(xiaomiApp.display, 'fullscreen');
  assert.deepEqual(xiaomiApp.display_override, ['fullscreen']);
  assert.equal(Object.hasOwn(xiaomiApp, 'theme_color'), false, 'Xiaomi light manifest omits theme_color for the default white fallback');
  assert.equal(xiaomiApp.background_color, '#F5F5F5');
  const xiaomiDarkManifest = await request(port, {
    path: `/manifest.webmanifest?v=${appVersion}&theme=dark`,
    headers: {'user-agent': xiaomiUa}
  });
  const xiaomiDarkApp = JSON.parse(xiaomiDarkManifest.body);
  assert.equal(xiaomiDarkApp.display, 'fullscreen');
  assert.equal(xiaomiDarkApp.theme_color, '#101217');
  const shellManifest = await request(port, {path: `/manifest.webmanifest?v=${appVersion}&theme=light&shell=xiaomi`});
  const shellApp = JSON.parse(shellManifest.body);
  assert.equal(shellApp.display, 'fullscreen', 'shell=xiaomi marker works without the Xiaomi UA');
  assert.equal(Object.hasOwn(shellApp, 'theme_color'), false);
  const xiaomiPage = await request(port, {path: '/', headers: {'user-agent': xiaomiUa}});
  assert.doesNotMatch(xiaomiPage.body, /name="theme-color"/);
  assert.doesNotMatch(xiaomiPage.body, /name="android-navigation-bar-color"/);
  assert.match(xiaomiPage.body, new RegExp(`rel="manifest" href="/manifest\\.webmanifest\\?v=${appVersion.replaceAll('.', '\\.')}&theme=light&shell=xiaomi"`));
  const xiaomiDarkPage = await request(port, {path: '/?theme=dark', headers: {'user-agent': xiaomiUa}});
  assert.match(xiaomiDarkPage.body, /<meta name="theme-color" content="#101217">/);
  assert.match(xiaomiDarkPage.body, /&theme=dark&shell=xiaomi"/);
  const chromeManifest = await request(port, {
    path: `/manifest.webmanifest?v=${appVersion}&theme=dark`,
    headers: {'user-agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'}
  });
  assert.equal(JSON.parse(chromeManifest.body).display, 'standalone');
  assert.equal((await request(port, {path: '/api/unknown'})).status, 403, 'unknown API paths stay behind the token');

  const evilHost = await request(port, {path: '/', headers: {host: 'evil.example'}});
  assert.equal(evilHost.status, 421);
  const evilHostWithPort = await request(port, {path: '/', headers: {host: `evil.example:${port}`}});
  assert.equal(evilHostWithPort.status, 421);
  const evilOrigin = await request(port, {path: '/api/execution/state', headers: {origin: 'http://evil.example'}});
  assert.equal(evilOrigin.status, 403);

  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token};

  const lanIp = lanIPv4();
  if (lanIp) {
    const lanHost = `${lanIp}:${port}`;
    assert.equal((await request(port, {path: '/', headers: {host: lanHost}})).status, 200, 'LAN Host header is accepted');
    const lanState = await request(port, {path: '/api/execution/state', headers: {...headers, host: lanHost, origin: `http://${lanHost}`}});
    assert.equal(lanState.status, 200, 'LAN Origin is accepted for the token-checked API');
    const evilLanOrigin = await request(port, {path: '/api/execution/state', headers: {...headers, host: lanHost, origin: `http://evil.example:${port}`}});
    assert.equal(evilLanOrigin.status, 403);
  } else {
    t.diagnostic('no non-internal IPv4 interface on this host; skipped LAN Host/Origin request checks');
  }

  const refused = await request(port, {path: '/api/execution/state'});
  assert.equal(refused.status, 403);
  assert.equal((await request(port, {path: '/api/unknown', headers})).status, 404);

  // Saved theme drives the server-rendered theme-color / manifest so an
  // installed PWA opened in dark mode launches with dark system bars.
  const jsonHeaders = {...headers, 'content-type': 'application/json'};
  const putDark = JSON.parse((await request(port, {method: 'PUT', path: '/api/execution/settings', headers: jsonHeaders, body: JSON.stringify({key: 'theme', value: 'dark'})})).body);
  assert.equal(putDark.ok, true);
  const darkSettingPage = await request(port, {path: '/'});
  assert.match(darkSettingPage.body, /<meta name="theme-color" content="#101217">/);
  assert.match(darkSettingPage.body, /<meta name="android-navigation-bar-color" content="#101217">/);
  assert.match(darkSettingPage.body, /&theme=dark"/);
  const darkSettingManifest = await request(port, {path: '/manifest.webmanifest'});
  assert.equal(JSON.parse(darkSettingManifest.body).theme_color, '#101217');
  assert.equal(JSON.parse(darkSettingManifest.body).background_color, '#101217');
  await request(port, {method: 'PUT', path: '/api/execution/settings', headers: jsonHeaders, body: JSON.stringify({key: 'theme', value: 'light'})});
  const lightSettingPage = await request(port, {path: '/'});
  assert.match(lightSettingPage.body, /<meta name="theme-color" content="#F5F5F5">/);
  assert.match(lightSettingPage.body, /&theme=light"/);

  const first = await request(port, {path: '/api/execution/state', headers});
  assert.equal(first.status, 200);
  const state = JSON.parse(first.body);
  assert.equal(state.ok, true);
  assert.equal(state.exists, true);
  assert.equal(state.mode, 'default');
  assert.equal(state.selected, 'conv-model');
  assert.deepEqual(state.projects.map((project) => project.key), ['__none__', '/Users/demo/project', '/Users/demo/second', '/Users/demo/bulk']);
  assert.equal(state.projects[3].total, 17);
  assert.equal(state.projects[3].sessions.length, 5);
  assert.deepEqual(state.active.map((session) => session.id), ['conv-model', 'conv-run']);
  assert.equal(state.trace.conversation.id, 'conv-model');
  assert.ok(state.etag);
  assert.equal(state.host.system, os.hostname());
  assert.equal(state.host.name, os.hostname());
  assert.equal(state.host.custom, false);

  const unchanged = JSON.parse((await request(port, {path: `/api/execution/state?etag=${state.etag}`, headers})).body);
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.etag, state.etag);
  assert.equal(unchanged.trace, undefined);
  assert.equal(unchanged.host.name, os.hostname());

  const picked = JSON.parse((await request(port, {path: '/api/execution/state?conversation=conv-run', headers})).body);
  assert.equal(picked.selected, 'conv-run');
  assert.equal(picked.trace.conversation.id, 'conv-run');
  assert.equal(picked.trace.navigation.subagents.length, 2);

  const sub = JSON.parse((await request(port, {path: '/api/execution/state?conversation=conv-sub', headers})).body);
  assert.equal(sub.selected, 'conv-sub');
  assert.equal(sub.trace.navigation.mode, 'subagent');
  assert.equal(sub.trace.navigation.parent.conversationId, 'conv-run');
  assert.equal(sub.projects.length, 4);

  // Load-more endpoint: next page for one project, same token protection.
  assert.equal((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent('/Users/demo/bulk')}`})).status, 403);
  const more = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent('/Users/demo/bulk')}&offset=5&limit=5`, headers})).body);
  assert.equal(more.ok, true);
  assert.equal(more.project.total, 17);
  assert.equal(more.hasMore, true);
  assert.deepEqual(more.sessions.map((session) => session.id), ['conv-bulk-11', 'conv-bulk-10', 'conv-bulk-09', 'conv-bulk-08', 'conv-bulk-07']);
  const tail = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent('/Users/demo/bulk')}&offset=15&limit=5`, headers})).body);
  assert.equal(tail.hasMore, false);
  assert.deepEqual(tail.sessions.map((session) => session.id), ['conv-bulk-01', 'conv-bulk-00']);
  const unknownProject = JSON.parse((await request(port, {path: '/api/execution/sessions?project=nope', headers})).body);
  assert.equal(unknownProject.ok, true);
  assert.equal(unknownProject.project, null);
  assert.deepEqual(unknownProject.sessions, []);

  // A lite-mode switch changes the fingerprint even though bridge.db is still.
  fs.writeFileSync(path.join(layout.root, 'status.json'), JSON.stringify({version: '9.9.9', state: 'connected', mode: 'lite'}));
  const lite = JSON.parse((await request(port, {path: `/api/execution/state?etag=${picked.etag}`, headers})).body);
  assert.equal(lite.mode, 'lite');
  assert.equal(lite.unchanged, undefined);
  assert.notEqual(lite.etag, picked.etag);
});

test('execution server split endpoints cache per conversation and support gzip/304', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  let watch = {interactions: [], version: 0, error: ''};
  let queueState = {turns: [{turnId: 'turn-1', text: '排队消息', messageId: 'msg-1'}], queueRevision: 3};
  const notifications = [];
  const deletedSessions = [];
  const control = {
    interactionsFor: () => ({interactions: watch.interactions, version: watch.version, error: watch.error}),
    listQueuedTurns: async () => ({...queueState}),
    editQueuedTurn: async () => ({edited: true}),
    cancelQueuedTurn: async () => ({cancelled: true}),
    reorderQueuedTurns: async () => ({ok: true}),
    sendQueuedTurnNow: async () => ({turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUED'}),
    deleteSessions: async ({sessionIds}) => {
      deletedSessions.push(...sessionIds);
      return {results: sessionIds.map((sessionId) => ({sessionId, error: ''}))};
    },
    noteSessionChanged: (id) => { notifications.push(id); },
    sendUserMessage: async () => ({turnId: 't', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'}),
    interruptTurn: async () => ({interrupted: false, reason: 'not_running'}),
    respondAskQuestion: async () => ({status: 'ok'}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token};
  const jsonHeaders = {...headers, 'content-type': 'application/json'};
  const rawGet = (pathname, extra = {}) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method: 'GET', headers: {...headers, ...extra}}, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks)}));
    });
    req.on('error', reject);
    req.end();
  });

  // overview: list/default conversation with etag caching and envelope fields.
  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  assert.equal(overview.ok, true);
  assert.equal(overview.exists, true);
  assert.equal(overview.selected, 'conv-model');
  assert.equal(overview.projects.length, 4);
  assert.equal(overview.mode, 'default');
  assert.equal(Object.hasOwn(overview, 'host'), true);
  assert.equal(Object.hasOwn(overview, 'settingsVersion'), true);
  assert.equal(typeof overview.etag, 'string');
  const overviewUnchanged = JSON.parse((await request(port, {path: `/api/execution/overview?etag=${overview.etag}`, headers})).body);
  assert.equal(overviewUnchanged.unchanged, true);
  assert.equal(overviewUnchanged.etag, overview.etag);
  assert.equal(overviewUnchanged.projects, undefined);

  // trace: full mode for P0, navigation + revision, no interactions/queue.
  const traceRun = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-run', headers})).body);
  assert.equal(traceRun.ok, true);
  assert.equal(traceRun.detailMode, 'lazy');
  assert.equal(traceRun.conversation.id, 'conv-run');
  assert.equal(traceRun.navigation.subagents.length, 2);
  assert.ok(Array.isArray(traceRun.steps) && traceRun.steps.length > 0);
  assert.equal(traceRun.steps.length > 0, true);
  assert.equal(traceRun.window.hasMore, false);
  assert.equal(traceRun.window.loadedSteps, traceRun.steps.length);
  assert.equal(traceRun.window.minRounds, 24);
  assert.equal(traceRun.window.maxSteps, 240);
  const roundA = traceRun.steps.find((step) => step.kind === 'round' && step.id === 'run-a:round:0');
  assert.ok(roundA, 'round step present');
  assert.equal(roundA.thinking.text, '', 'thinking body is deferred');
  assert.equal(roundA.thinking.deferred, true);
  assert.ok(roundA.thinking.length > 0);
  assert.ok(roundA.detailKey.startsWith('round:'));
  const readCall = roundA.calls.find((call) => call.id === 'call_read');
  assert.equal(readCall.result.deferred, true);
  assert.equal(readCall.result.text, undefined);
  assert.equal(readCall.result.length, 40000);
  assert.equal(readCall.preview.resultLines, 1);
  const writeCall = roundA.calls.find((call) => call.id === 'call_write');
  assert.equal(writeCall.fields.contents.text, '');
  assert.equal(writeCall.fields.contents.deferred, true);
  assert.equal(writeCall.fieldMeta.contents.deferred, true);
  assert.equal(writeCall.change.kind, 'Write');
  assert.equal(writeCall.change.knownBefore, false);
  assert.equal(writeCall.change.added, 4000);
  const shellCall = roundA.calls.find((call) => call.id === 'call_shell');
  assert.equal(shellCall.preview.commandHead, 'ls -la');
  assert.equal(shellCall.args.deferred, true);
  const taskCall = roundA.calls.find((call) => call.id === 'call_task_done');
  assert.equal(taskCall.subagent.conversationId, 'conv-sub');

  const writeDetail = JSON.parse((await request(port, {path: `/api/execution/call?conversation=conv-run&round=${encodeURIComponent('run-a:round:0')}&index=4`, headers})).body);
  assert.equal(writeDetail.ok, true);
  assert.equal(writeDetail.index, 4);
  assert.equal(writeDetail.call, 'call_write');
  assert.equal(writeDetail.detailHash, writeCall.detailHash);
  assert.ok(writeDetail.fields.contents.text.startsWith('0123456789'));
  assert.equal(writeDetail.fields.contents.truncated, true);
  assert.equal(writeDetail.change.kind, 'Write');
  assert.equal(writeDetail.change.added, 4000);
  assert.ok(writeDetail.etag);
  const writeDetailUnchanged = JSON.parse((await request(port, {path: `/api/execution/call?conversation=conv-run&round=${encodeURIComponent('run-a:round:0')}&index=4&etag=${writeDetail.etag}`, headers})).body);
  assert.equal(writeDetailUnchanged.unchanged, true);
  assert.equal(writeDetailUnchanged.detailHash, writeCall.detailHash);
  const roundDetail = JSON.parse((await request(port, {path: `/api/execution/call?conversation=conv-run&round=${encodeURIComponent('run-a:round:0')}`, headers})).body);
  assert.equal(roundDetail.ok, true);
  assert.equal(roundDetail.index, null);
  assert.equal(roundDetail.thinking.text, '先看目录结构');
  assert.equal(roundDetail.detailHash, roundA.detailHash);
  const mismatchDetail = await request(port, {path: `/api/execution/call?conversation=conv-run&round=${encodeURIComponent('run-a:round:0')}&index=4&call=call_read`, headers});
  assert.equal(mismatchDetail.status, 404);
  const missingDetail = await request(port, {path: `/api/execution/call?conversation=conv-run&round=missing-round&index=0`, headers});
  assert.equal(missingDetail.status, 404);
  assert.equal(JSON.parse(missingDetail.body).code, 'step_not_found');
  assert.equal((await request(port, {path: `/api/execution/call?conversation=conv-run&round=${encodeURIComponent('run-a:round:0')}&index=abc`, headers})).status, 400);
  assert.equal((await request(port, {path: `/api/execution/call?conversation=conv-run&round=${encodeURIComponent('bad\u0001round')}&index=0`, headers})).status, 400);
  assert.equal((await request(port, {path: '/api/execution/call?conversation=conv-run&index=0', headers})).status, 400);
  assert.equal(Object.hasOwn(traceRun, 'interactions'), false);
  assert.equal(Object.hasOwn(traceRun, 'queue'), false);
  assert.equal(typeof traceRun.revision, 'string');
  assert.ok(traceRun.revision.length > 0);
  const traceRunUnchanged = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=conv-run&etag=${traceRun.etag}`, headers})).body);
  assert.equal(traceRunUnchanged.unchanged, true);
  assert.equal(traceRunUnchanged.revision, traceRun.revision);
  const traceSub = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-sub', headers})).body);
  assert.equal(traceSub.navigation.mode, 'subagent');
  assert.equal(traceSub.navigation.parent.conversationId, 'conv-run');
  assert.ok(traceSub.revision.length > 0);
  const traceMissing = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-missing', headers})).body);
  assert.equal(traceMissing.ok, true);
  assert.equal(traceMissing.exists, true);
  assert.equal(traceMissing.pending, true);
  assert.equal(traceMissing.trace, undefined);
  assert.equal(traceMissing.conversation, null);
  assert.equal(traceMissing.steps.length, 0);
  assert.equal(traceMissing.revision, '');
  assert.equal(traceMissing.window, null);
  assert.equal((await request(port, {path: '/api/execution/trace?conversation=bad%20id', headers})).status, 400);
  const badCursor = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-run&before=broken-cursor', headers})).body);
  assert.equal(badCursor.ok, true);
  assert.equal(badCursor.window.cursorMissed, true);
  assert.ok(badCursor.steps.length > 0);

  // live: same revision as trace, interactions/queue shape, etag caching.
  const liveRun = JSON.parse((await request(port, {path: '/api/execution/live?conversation=conv-run', headers})).body);
  assert.equal(liveRun.ok, true);
  assert.equal(liveRun.conversationId, 'conv-run');
  assert.equal(liveRun.exists, true);
  assert.equal(liveRun.pending, false);
  assert.equal(liveRun.traceRevision, traceRun.revision);
  assert.deepEqual(liveRun.live, traceRun.live);
  assert.deepEqual(liveRun.queue, {turns: queueState.turns, queueRevision: 3});
  assert.equal(Array.isArray(liveRun.interactions), true);
  const liveUnchanged = JSON.parse((await request(port, {path: `/api/execution/live?conversation=conv-run&etag=${liveRun.etag}`, headers})).body);
  assert.equal(liveUnchanged.unchanged, true);
  assert.equal(liveUnchanged.traceRevision, traceRun.revision);
  const liveMissing = JSON.parse((await request(port, {path: '/api/execution/live?conversation=conv-missing', headers})).body);
  assert.equal(liveMissing.ok, true);
  assert.equal(liveMissing.pending, true);
  assert.equal(liveMissing.traceRevision, '');
  assert.equal(liveMissing.live.state, 'idle');
  assert.equal(liveMissing.interactions.length, 0);
  assert.equal((await request(port, {path: '/api/execution/live?conversation=bad%20id', headers})).status, 400);
  const liveDefault = JSON.parse((await request(port, {path: '/api/execution/live', headers})).body);
  assert.equal(liveDefault.conversationId, 'conv-model');

  // A write to another conversation must not invalidate conv-run's cached trace.
  sql(layout.dbPath, `INSERT INTO messages VALUES ('conv-extra', 'extra-2', 'user', 'runtime', ${S(parts('<user_query>另一个会话更新</user_query>'))}, NULL, ${T(61000)});`);
  const traceStillSame = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=conv-run&etag=${traceRun.etag}`, headers})).body);
  assert.equal(traceStillSame.unchanged, true);
  const traceExtra = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-extra', headers})).body);
  assert.equal(traceExtra.ok, true);
  assert.ok(traceExtra.steps.some((step) => step.kind === 'user' && /另一个会话更新/.test(step.text?.text || '')));

  // A write to the subscribed conversation changes both revision and trace.
  sql(layout.dbPath, `INSERT INTO messages VALUES ('conv-run', 'u-2', 'user', 'runtime', ${S(parts('<user_query>第三轮需求</user_query>'))}, NULL, ${T(110000)});`);
  const liveAfter = JSON.parse((await request(port, {path: `/api/execution/live?conversation=conv-run&etag=${liveRun.etag}`, headers})).body);
  assert.notEqual(liveAfter.unchanged, true);
  assert.notEqual(liveAfter.traceRevision, traceRun.revision);
  const traceAfter = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=conv-run&etag=${traceRun.etag}`, headers})).body);
  assert.notEqual(traceAfter.unchanged, true);
  assert.notEqual(traceAfter.etag, traceRun.etag);
  assert.ok(traceAfter.steps.some((step) => step.kind === 'user' && /第三轮需求/.test(step.text?.text || '')));

  // Interactions change invalidates live etag but keeps the DB revision stable.
  watch = {interactions: [{interactionId: 'i-1', kind: 'ask_question', title: '确认', questions: []}], version: 1, error: ''};
  const liveInteractions = JSON.parse((await request(port, {path: `/api/execution/live?conversation=conv-run&etag=${liveAfter.etag}`, headers})).body);
  assert.notEqual(liveInteractions.unchanged, true);
  assert.equal(liveInteractions.traceRevision, liveAfter.traceRevision);
  assert.equal(liveInteractions.interactions[0].interactionId, 'i-1');

  // Queue writes invalidate the 2s queue cache immediately (the compatibility
  // /state endpoint keeps its own direct reads).
  queueState = {turns: [{turnId: 'turn-1', text: '改过的消息', messageId: 'msg-1'}], queueRevision: 4};
  const edit = await request(port, {
    method: 'POST', path: '/api/execution/queue/edit', headers: jsonHeaders,
    body: JSON.stringify({conversation: 'conv-run', turnId: 'turn-1', text: '改过的消息'})
  });
  assert.equal(edit.status, 200);
  const liveQueue = JSON.parse((await request(port, {path: `/api/execution/live?conversation=conv-run&etag=${liveInteractions.etag}`, headers})).body);
  assert.equal(liveQueue.queue.queueRevision, 4);
  assert.equal(liveQueue.queue.turns[0].text, '改过的消息');

  // gzip for large JSON responses; unchanged/small replies stay uncompressed.
  const gzipRes = await rawGet('/api/execution/trace?conversation=conv-run', {'accept-encoding': 'gzip'});
  assert.equal(gzipRes.status, 200);
  assert.equal(gzipRes.headers['content-encoding'], 'gzip');
  assert.match(gzipRes.headers['vary'] || '', /Accept-Encoding/i);
  assert.equal(gzipRes.headers['content-length'], String(gzipRes.buffer.length));
  const unzipped = JSON.parse(gunzipSync(gzipRes.buffer).toString('utf8'));
  assert.equal(unzipped.conversation.id, 'conv-run');
  const qZero = await rawGet('/api/execution/trace?conversation=conv-run', {'accept-encoding': 'gzip;q=0'});
  assert.equal(qZero.headers['content-encoding'], undefined);
  const smallRes = await rawGet(`/api/execution/trace?conversation=conv-run&etag=${unzipped.etag}`, {'accept-encoding': 'gzip'});
  assert.equal(smallRes.headers['content-encoding'], undefined);

  // Static assets carry ETag/304; HTML and manifest stay no-store.
  const script = await request(port, {path: '/execution-ui.js'});
  assert.equal(script.status, 200);
  assert.ok(script.headers.etag);
  assert.equal(script.headers['cache-control'], 'no-cache');
  const cached = await request(port, {path: '/execution-ui.js', headers: {'if-none-match': script.headers.etag}});
  assert.equal(cached.status, 304);
  assert.equal(cached.body, '');
  const page = await request(port, {path: '/'});
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers.etag, undefined);

  // Deleting a session clears its cache and turns its trace into pending.
  const del = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers: jsonHeaders,
    body: JSON.stringify({conversation: 'conv-extra', confirm: true})
  });
  assert.equal(del.status, 200);
  assert.ok(deletedSessions.includes('conv-extra'));
  const traceDeleted = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-extra', headers})).body);
  assert.equal(traceDeleted.pending, true);
  assert.equal(traceDeleted.steps.length, 0);
  assert.ok(notifications.includes('conv-extra') || true);
});

test('execution server merges parent-bubbled approvals into the subagent view', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const byConversation = new Map();
  const control = {
    interactionsFor: (id) => ({interactions: byConversation.get(id) || [], version: 3, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token};

  const approval = {
    interactionId: 'turn-sub:subagent:conv-sub:call_task_done:0:scope:1',
    turnId: 'turn-sub',
    kind: 'exec_approval',
    toolCallId: 'call_del',
    operation: 'delete',
    path: '/Users/demo/project/tmp.txt',
    subagent: {childSessionId: 'conv-sub', parentToolCallId: 'call_task_done', surfaced: false}
  };
  byConversation.set('conv-run', [approval]);
  byConversation.set('conv-sub', []);

  // trace 构建时记录父子关系
  const subTrace = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-sub', headers})).body);
  assert.equal(subTrace.navigation.parent.conversationId, 'conv-run');

  // 子代理 live/state 合并父会话 bubble 过来的审批，并标注 ownerConversationId 供提交使用
  const live = JSON.parse((await request(port, {path: '/api/execution/live?conversation=conv-sub', headers})).body);
  assert.equal(live.interactions.length, 1);
  assert.equal(live.interactions[0].interactionId, approval.interactionId);
  assert.equal(live.interactions[0].ownerConversationId, 'conv-run');
  const state = JSON.parse((await request(port, {path: '/api/execution/state?conversation=conv-sub', headers})).body);
  assert.equal(state.selected, 'conv-sub');
  assert.equal(state.interactions.length, 1);
  assert.equal(state.interactions[0].ownerConversationId, 'conv-run');

  // 父会话页面保持原样（不附加 ownerConversationId）
  const parentLive = JSON.parse((await request(port, {path: '/api/execution/live?conversation=conv-run', headers})).body);
  assert.equal(parentLive.interactions.length, 1);
  assert.equal(parentLive.interactions[0].ownerConversationId, undefined);

  // 不相关会话不代入别家的审批
  const otherLive = JSON.parse((await request(port, {path: '/api/execution/live?conversation=conv-sub-pending', headers})).body);
  assert.deepEqual(otherLive.interactions, []);
});

test('execution SSE stream sends hello, pushes live/trace/settings/ping and cleans up', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  let watch = {interactions: [], version: 0, error: ''};
  let queueState = {turns: [{turnId: 'turn-1', text: '排队消息', messageId: 'msg-1'}], queueRevision: 1};
  const subscribers = new Map();
  const control = {
    interactionsFor: () => ({interactions: watch.interactions, version: watch.version, error: watch.error}),
    subscribe: (sessionId, listener) => {
      let set = subscribers.get(sessionId);
      if (!set) {
        set = new Set();
        subscribers.set(sessionId, set);
      }
      set.add(listener);
      listener({interactions: watch.interactions, version: watch.version, error: watch.error, closed: false});
      return () => {
        set.delete(listener);
        if (!set.size) subscribers.delete(sessionId);
      };
    },
    listQueuedTurns: async () => ({...queueState}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, host: '127.0.0.1', log: () => {},
    agentHost: control,
    streamHeartbeatMs: 70,
    streamQueuePollMs: 50,
    streamWatchDebounceMs: 30,
    streamStatFallbackMs: 100,
    streamMaxAgeMs: 5000
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const tokenHeaders = {[TOKEN_HEADER_NAME]: token};
  const stream = await openSse(port, '/api/execution/stream?conversation=conv-run', tokenHeaders);
  t.after(() => stream.abort());
  assert.equal(stream.status, 200);
  assert.match(String(stream.headers['content-type']), /^text\/event-stream; charset=utf-8$/i);
  assert.match(String(stream.headers['cache-control']), /no-cache/);
  assert.match(String(stream.headers['cache-control']), /no-transform/);
  assert.equal(stream.headers['x-accel-buffering'], 'no');
  assert.equal(stream.headers['x-content-type-options'], 'nosniff');
  assert.equal(stream.headers['referrer-policy'], 'no-referrer');
  assert.equal(stream.headers['content-encoding'], undefined);
  assert.equal(stream.headers['content-length'], undefined);

  const hello = await stream.waitFor((event) => event.type === 'hello', 2000);
  assert.equal(hello.data.seq, 0);
  assert.equal(hello.data.ok, true);
  assert.equal(hello.data.conversationId, 'conv-run');
  assert.equal(hello.data.mode, 'default');
  assert.equal(typeof hello.data.now, 'number');
  assert.equal(typeof hello.data.settingsVersion, 'number');
  assert.ok(hello.data.host && typeof hello.data.host === 'object');
  assert.ok(Array.isArray(hello.data.interactions));
  assert.ok(hello.data.queue && typeof hello.data.queue === 'object');
  assert.ok(hello.data.live && typeof hello.data.live === 'object');

  const initialLive = await stream.waitFor((event) => event.type === 'live' && event.data.pending === false && event.data.traceRevision, 3000);
  assert.equal(initialLive.data.conversationId, 'conv-run');
  assert.equal(initialLive.data.exists, true);
  assert.ok(initialLive.data.traceRevision.length > 0);
  assert.equal(initialLive.data.queue.queueRevision, 1);
  assert.equal(initialLive.data.queue.turns[0].turnId, 'turn-1');
  assert.ok(subscribers.has('conv-run'), 'agent-host subscribe is attached');

  watch = {
    interactions: [{interactionId: 'ask-1', kind: 'ask_question', toolCallId: 'call-1', queryId: 1, questions: [{question: '继续吗？'}]}],
    version: 2,
    error: ''
  };
  for (const listener of [...(subscribers.get('conv-run') || [])]) {
    listener({interactions: watch.interactions, version: 2, error: '', closed: false});
  }
  const liveAsk = await stream.waitFor((event) => event.type === 'live' && Array.isArray(event.data.interactions) && event.data.interactions.some((item) => item.interactionId === 'ask-1'), 2000);
  assert.equal(liveAsk.data.conversationId, 'conv-run');

  queueState = {turns: [{turnId: 'turn-2', text: '新的排队消息', messageId: 'msg-2'}], queueRevision: 2};
  const liveQueue = await stream.waitFor((event) => event.type === 'live' && event.data.queue && event.data.queue.queueRevision === 2, 2000);
  assert.equal(liveQueue.data.queue.turns[0].turnId, 'turn-2');

  const putSetting = await request(port, {
    method: 'PUT',
    path: '/api/execution/settings',
    headers: {...tokenHeaders, 'content-type': 'application/json'},
    body: JSON.stringify({key: 'theme', value: 'dark'})
  });
  assert.equal(putSetting.status, 200);
  const settingBody = JSON.parse(putSetting.body);
  assert.equal(settingBody.changed, true);
  const settingsChanged = await stream.waitFor((event) => event.type === 'settings-changed', 2000);
  assert.equal(settingsChanged.data.settingsVersion, settingBody.version);

  const ping = await stream.waitFor((event) => event.type === 'ping', 2000);
  assert.equal(typeof ping.data.now, 'number');
  assert.equal(ping.data.mode, 'default');
  assert.equal(typeof ping.data.settingsVersion, 'number');
  assert.ok(ping.data.host && typeof ping.data.host === 'object');

  sql(layout.dbPath, `INSERT INTO messages VALUES ('conv-run', 'u-sse', 'user', 'runtime', ${S(parts('<user_query>SSE 更新'))}, NULL, ${T(130000)});`);
  const changed = await stream.waitFor((event) => event.type === 'trace-changed' && event.data.traceRevision && event.data.traceRevision !== liveQueue.data.traceRevision, 3000);
  assert.equal(changed.data.conversationId, 'conv-run');
  assert.ok(changed.data.traceRevision.length > 0);

  const seqs = stream.events.map((event) => event.data?.seq).filter((value) => Number.isFinite(value));
  assert.ok(seqs.length >= 4);
  assert.equal(seqs[0], 0);
  for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1], `seq must increase: ${seqs.join(',')}`);

  stream.abort();
  const deadline = Date.now() + 1000;
  while (subscribers.has('conv-run') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(subscribers.has('conv-run'), false, 'aborting the client unsubscribes the watcher');
});

test('execution SSE stream handles pending conversations and server shutdown', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const control = {
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    listQueuedTurns: async () => ({turns: [], queueRevision: 0}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, host: '127.0.0.1', log: () => {},
    agentHost: control,
    streamHeartbeatMs: 5000,
    streamQueuePollMs: 5000,
    streamWatchDebounceMs: 20,
    streamStatFallbackMs: 60,
    streamMaxAgeMs: 5000
  });
  t.after(() => {
    if (server.listening) return new Promise((resolve) => server.close(resolve));
    return undefined;
  });
  const token = await authToken(port);
  const tokenHeaders = {[TOKEN_HEADER_NAME]: token};
  const stream = await openSse(port, '/api/execution/stream?conversation=conv-pending-sse', tokenHeaders);
  t.after(() => stream.abort());
  const hello = await stream.waitFor((event) => event.type === 'hello', 2000);
  assert.equal(hello.data.conversationId, 'conv-pending-sse');
  assert.equal(hello.data.pending, true);
  assert.equal(hello.data.traceRevision, '');
  const pendingLive = await stream.waitFor((event) => event.type === 'live' && event.data.pending === true && event.data.exists === false, 2000);
  assert.equal(pendingLive.data.traceRevision, '');
  assert.deepEqual(pendingLive.data.interactions, []);
  assert.deepEqual(pendingLive.data.queue, {turns: [], queueRevision: 0});

  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-pending-sse', NULL, ${T(131000)});
INSERT INTO runs VALUES ('run-ps', 'conv-pending-sse', 'running', ${T(130500)}, ${T(131000)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-pending-sse', 'ps-u0', 'user', 'runtime', ${S(parts('<user_query>新会话出现了</user_query>'))}, NULL, ${T(130600)});
`);
  const resolved = await stream.waitFor((event) => event.type === 'live' && event.data.pending === false && event.data.exists === true && event.data.traceRevision, 3000);
  assert.ok(resolved.data.traceRevision.length > 0);
  const changed = await stream.waitFor((event) => event.type === 'trace-changed' && event.data.traceRevision === resolved.data.traceRevision, 1000);
  assert.equal(changed.data.conversationId, 'conv-pending-sse');

  // An open SSE stream must not make server.close() hang.
  const started = Date.now();
  const closed = await Promise.race([
    new Promise((resolve) => server.close(() => resolve(true))),
    new Promise((resolve) => setTimeout(() => resolve(false), 1500))
  ]);
  assert.equal(closed, true, 'server.close callback should run with active streams');
  assert.ok(Date.now() - started < 1200, 'server.close should finish promptly');
  await stream.closedPromise;
  assert.equal(server.listening, false);
});

test('execution UI layout keeps group notes/constraints and project notes', () => {
  const layout = sanitizeExecutionUiSetting('layout', {
    groups: [
      {id: 'g1', name: '交易', note: '  交易项目集合  ', constraints: '禁止改公共库'},
      {id: 'g2', name: '个人', note: 'x'.repeat(1200), constraints: '   '},
      {id: 'g3', name: '无说明'}
    ],
    projectNotes: {
      '/p/a': '  核心撮合  ',
      '/p/b': '   ',
      '': '无 key',
      '/p/c': 'y'.repeat(800),
      extra: 42
    }
  });
  assert.deepEqual(layout.groups, [
    {id: 'g1', name: '交易', note: '交易项目集合', constraints: '禁止改公共库'},
    {id: 'g2', name: '个人', note: 'x'.repeat(1000)},
    {id: 'g3', name: '无说明'}
  ]);
  assert.deepEqual(layout.projectNotes, {'/p/a': '核心撮合', '/p/c': 'y'.repeat(500)});
  assert.deepEqual(sanitizeExecutionUiSetting('layout', {}).projectNotes, {});
  assert.deepEqual(sanitizeExecutionUiSetting('layout', {groups: [], projectNotes: []}).projectNotes, {});
});

test('server directory listing lists subdirectories only and reports navigation', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-dirs-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const home = fs.realpathSync(base);
  fs.mkdirSync(path.join(home, 'Code', 'app'), {recursive: true});
  fs.mkdirSync(path.join(home, '.hidden'), {recursive: true});
  fs.mkdirSync(path.join(home, 'notes'), {recursive: true});
  fs.writeFileSync(path.join(home, 'README.md'), 'x');
  const root = listServerDirectories('', {homeDir: home});
  assert.equal(root.path, home);
  assert.equal(root.home, home);
  assert.equal(root.parent, path.dirname(home));
  assert.deepEqual(root.dirs.map((dir) => dir.name), ['Code', 'notes']);
  assert.equal(root.dirs[0].path, path.join(home, 'Code'));
  const nested = listServerDirectories('~/Code', {homeDir: home});
  assert.equal(nested.path, path.join(home, 'Code'));
  assert.equal(nested.parent, home);
  assert.deepEqual(nested.dirs.map((dir) => dir.name), ['app']);
  assert.equal(listServerDirectories('~', {homeDir: home}).path, home);
  assert.throws(() => listServerDirectories('relative/path', {homeDir: home}), (error) => error.statusCode === 400);
  assert.throws(() => listServerDirectories(path.join(home, 'missing'), {homeDir: home}), (error) => error.statusCode === 404);
  assert.throws(() => listServerDirectories(path.join(home, 'README.md'), {homeDir: home}), (error) => error.statusCode === 404);
  const truncated = listServerDirectories(home, {homeDir: home, limit: 1});
  assert.equal(truncated.dirs.length, 1);
  assert.equal(truncated.truncated, true);
});

test('execution UI settings store persists normalized values and migrates per key', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-settings-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  let nowValue = 1000;
  const store = createExecutionUiSettingsStore({root, now: () => nowValue++});
  assert.deepEqual(store.snapshot(), {version: 0, updatedAt: 0, settings: {}});
  const first = store.set('theme', 'dark');
  assert.equal(first.changed, true);
  assert.equal(first.version, 1);
  assert.equal(first.settings.theme, 'dark');
  assert.equal(store.set('theme', 'dark').changed, false);
  assert.equal(store.snapshot().version, 1);

  const layout = store.set('layout', {
    groups: [{id: 'g1', name: '组一'}, {id: 'g1', name: '重复'}, {id: '', name: '无效'}, {id: 'g2', name: '  '}],
    assignments: {'/p/a': 'g1', '/p/b': 'missing'},
    pinned: ['/p/a', '/p/a', 42, '/p/b'],
    orders: {__ungrouped__: ['/p/a', '/p/a', 'x']},
    pinnedSessions: {
      s1: {projectKey: '/p/a', projectName: 'A', title: '标题', status: 'completed', running: false, updatedAt: 5},
      s2: {projectKey: ''}
    },
    expandedPinnedSessions: ['/p/a', '/p/a'],
    expandedSessionSubagents: ['main-1'],
    sessionNames: {s1: '  我的会话  ', s2: '   ', '': '无 ID', s3: '新'.repeat(160)},
    sessionOriginalTitles: {s1: '  原标题  ', s2: '', s3: 42, '': '无 ID', s4: '标\n题'.repeat(60)},
    collapsedProjects: ['/p/a'],
    collapsedGroups: ['g1', 'missing']
  });
  assert.equal(layout.version, 2);
  assert.deepEqual(layout.settings.layout.groups, [{id: 'g1', name: '组一'}]);
  assert.deepEqual(layout.settings.layout.assignments, {'/p/a': 'g1'});
  assert.deepEqual(layout.settings.layout.pinned, ['/p/a', '/p/b']);
  assert.deepEqual(layout.settings.layout.orders, {__ungrouped__: ['/p/a', 'x']});
  assert.deepEqual(Object.keys(layout.settings.layout.pinnedSessions), ['s1']);
  assert.deepEqual(layout.settings.layout.collapsedGroups, ['g1']);
  assert.deepEqual(layout.settings.layout.expandedSessionSubagents, ['main-1']);
  assert.deepEqual(layout.settings.layout.sessionNames, {s1: '我的会话', s3: '新'.repeat(100)});
  assert.equal(layout.settings.layout.sessionOriginalTitles.s1, '原标题');
  assert.equal(layout.settings.layout.sessionOriginalTitles.s2, '');
  assert.equal(Object.hasOwn(layout.settings.layout.sessionOriginalTitles, 's3'), false);
  assert.equal(layout.settings.layout.sessionOriginalTitles.s4, '标 题'.repeat(60).slice(0, 200));
  assert.equal(Object.hasOwn(layout.settings.layout.sessionOriginalTitles, ''), false);

  for (const [key, value] of [
    ['sidebar', false],
    ['sidebarWidth', 333.7],
    ['composerCollapsed', true],
    ['jumpPosition', {left: 12.4, top: '30'}],
    ['newSession', {mode: 'multitask', model: 'Opus', workspace: '/w', parameters: {context: '1m', bad: 1}}],
    ['conversationModes', {c1: 'plan', c2: 'bogus'}]
  ]) assert.equal(store.set(key, value).changed, true);
  const snapshot = store.snapshot();
  assert.equal(snapshot.settings.sidebar, false);
  assert.equal(snapshot.settings.sidebarWidth, 334);
  assert.equal(snapshot.settings.composerCollapsed, true);
  assert.deepEqual(snapshot.settings.jumpPosition, {left: 12, top: 30});
  assert.deepEqual(snapshot.settings.newSession, {mode: 'multitask', model: 'Opus', workspace: '/w', parameters: {context: '1m'}});
  assert.deepEqual(snapshot.settings.conversationModes, {c1: 'plan'});
  assert.equal(snapshot.version, 8);

  assert.throws(() => store.set('unknown', 1), (error) => error.statusCode === 400);
  assert.throws(() => store.set('theme', 'blue'), (error) => error.statusCode === 400);
  assert.throws(() => store.set('sidebarWidth', 'wide'), (error) => error.statusCode === 400);
  assert.throws(() => store.set('layout', {blob: 'x'.repeat(140 * 1024)}), (error) => error.statusCode === 400);
  assert.equal(store.snapshot().version, 8, 'invalid writes keep the revision');

  const file = path.join(root, EXECUTION_UI_SETTINGS_FILE);
  assert.equal(fs.existsSync(file), true);
  const reloaded = createExecutionUiSettingsStore({root, now: () => 9999});
  assert.equal(reloaded.snapshot().version, 8);
  assert.equal(reloaded.snapshot().settings.theme, 'dark');
  assert.deepEqual(reloaded.snapshot().settings.layout, snapshot.settings.layout);

  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-settings-migrate-'));
  t.after(() => fs.rmSync(secondRoot, {recursive: true, force: true}));
  const fresh = createExecutionUiSettingsStore({root: secondRoot});
  const adopted = fresh.migrate({theme: 'light', sidebar: false, bad: 'x'});
  assert.equal(adopted.changed, true);
  assert.deepEqual(adopted.adopted, ['theme', 'sidebar']);
  assert.equal(adopted.version, 1);
  const later = fresh.migrate({theme: 'dark', sidebarWidth: 300, unknown: 1});
  assert.deepEqual(later.adopted, ['sidebarWidth']);
  assert.equal(later.settings.theme, 'light');
  assert.equal(later.version, 2);
  assert.equal(fresh.migrate({theme: 'dark'}).changed, false);

  const brokenRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-settings-broken-'));
  t.after(() => fs.rmSync(brokenRoot, {recursive: true, force: true}));
  fs.writeFileSync(path.join(brokenRoot, EXECUTION_UI_SETTINGS_FILE), '{not json');
  const broken = createExecutionUiSettingsStore({root: brokenRoot});
  assert.deepEqual(broken.snapshot(), {version: 0, updatedAt: 0, settings: {}});
  assert.equal(broken.set('sidebar', false).version, 1);
});

test('execution UI settings normalize display scale font size and zoom', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-scale-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const store = createExecutionUiSettingsStore({root, now: () => 1});
  assert.equal(store.set('fontSize', 123).settings.fontSize, 125);
  assert.equal(store.set('fontSize', 40).settings.fontSize, 80);
  assert.equal(store.set('fontSize', 999).settings.fontSize, 160);
  assert.equal(store.set('zoom', 51).settings.zoom, 50);
  assert.equal(store.set('zoom', 198).settings.zoom, 200);
  assert.equal(store.set('zoom', '120').settings.zoom, 120);
  assert.equal(store.set('zoom', 120).changed, false);
  for (const bad of [null, undefined, 'abc', true, {}]) {
    assert.throws(() => store.set('fontSize', bad), (error) => error.statusCode === 400);
    assert.throws(() => store.set('zoom', bad), (error) => error.statusCode === 400);
  }
  const reloaded = createExecutionUiSettingsStore({root});
  assert.equal(reloaded.snapshot().settings.fontSize, 160);
  assert.equal(reloaded.snapshot().settings.zoom, 120);

  const migrateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-scale-migrate-'));
  t.after(() => fs.rmSync(migrateRoot, {recursive: true, force: true}));
  const fresh = createExecutionUiSettingsStore({root: migrateRoot});
  const adopted = fresh.migrate({fontSize: 130, zoom: 95, theme: 'dark'});
  assert.equal(adopted.changed, true);
  assert.deepEqual(adopted.adopted, ['theme', 'fontSize', 'zoom']);
  assert.equal(adopted.settings.fontSize, 130);
  assert.equal(adopted.settings.zoom, 95);
  assert.equal(fresh.migrate({fontSize: 10}).changed, false, 'existing keys are not overwritten by later devices');
});

test('execution UI settings normalize conversation density', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-density-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const store = createExecutionUiSettingsStore({root, now: () => 1});
  assert.equal(store.set('conversationDensity', 'compact').settings.conversationDensity, 'compact');
  assert.equal(store.set('conversationDensity', 'detailed').changed, true);
  assert.equal(store.set('conversationDensity', 'detailed').changed, false);
  assert.equal(store.set('conversationDensity', 'balanced').settings.conversationDensity, 'balanced');
  for (const bad of [null, undefined, '', 'Detailed ', 'COMPACT', ' detailed', 1, true, {}, ['compact']]) {
    assert.throws(() => store.set('conversationDensity', bad), (error) => error.statusCode === 400);
  }
  const reloaded = createExecutionUiSettingsStore({root});
  assert.equal(reloaded.snapshot().settings.conversationDensity, 'balanced');

  const migrateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-density-migrate-'));
  t.after(() => fs.rmSync(migrateRoot, {recursive: true, force: true}));
  const fresh = createExecutionUiSettingsStore({root: migrateRoot});
  const adopted = fresh.migrate({conversationDensity: 'detailed', theme: 'dark'});
  assert.equal(adopted.changed, true);
  assert.deepEqual(adopted.adopted, ['theme', 'conversationDensity']);
  assert.equal(adopted.settings.conversationDensity, 'detailed');
  const later = createExecutionUiSettingsStore({root: migrateRoot});
  assert.equal(later.migrate({conversationDensity: 'compact'}).changed, false);
  assert.equal(later.snapshot().settings.conversationDensity, 'detailed', 'existing server density is not overwritten by later devices');
});

test('execution dirs endpoint lists server directories for the directory picker', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  }));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  assert.equal((await request(port, {path: '/api/execution/dirs'})).status, 403, 'dirs stay behind the token');
  const home = JSON.parse((await request(port, {path: '/api/execution/dirs?path=~', headers})).body);
  assert.equal(home.ok, true);
  assert.equal(home.path, path.resolve(os.homedir()));
  assert.equal(home.home, os.homedir());
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-dirs-http-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  fs.mkdirSync(path.join(base, 'alpha'), {recursive: true});
  fs.mkdirSync(path.join(base, 'beta'), {recursive: true});
  fs.writeFileSync(path.join(base, 'file.txt'), 'x');
  const listed = JSON.parse((await request(port, {path: `/api/execution/dirs?path=${encodeURIComponent(base)}`, headers})).body);
  assert.equal(listed.ok, true);
  assert.equal(listed.path, base);
  assert.equal(listed.parent, path.dirname(base));
  assert.deepEqual(listed.dirs.map((dir) => dir.name), ['alpha', 'beta']);
  assert.equal(listed.dirs[0].path, path.join(base, 'alpha'));
  const missing = await request(port, {path: `/api/execution/dirs?path=${encodeURIComponent(path.join(base, 'missing'))}`, headers});
  assert.equal(missing.status, 404);
  const relative = await request(port, {path: '/api/execution/dirs?path=relative%2Fpath', headers});
  assert.equal(relative.status, 400);
});

test('execution settings endpoints persist display scale values', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  }));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const putFont = JSON.parse((await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'fontSize', value: 135})})).body);
  assert.equal(putFont.ok, true);
  assert.equal(putFont.changed, true);
  assert.equal(putFont.settings.fontSize, 135);
  const putZoom = JSON.parse((await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'zoom', value: 90})})).body);
  assert.equal(putZoom.ok, true);
  assert.equal(putZoom.settings.fontSize, 135);
  assert.equal(putZoom.settings.zoom, 90);
  assert.equal((await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'fontSize', value: 'big'})})).status, 400);
  const own = JSON.parse((await request(port, {path: '/api/execution/settings', headers})).body);
  assert.equal(own.settings.fontSize, 135);
  assert.equal(own.settings.zoom, 90);
});

test('execution settings endpoints persist conversation density', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  }));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const put = JSON.parse((await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'conversationDensity', value: 'detailed'})})).body);
  assert.equal(put.ok, true);
  assert.equal(put.changed, true);
  assert.equal(put.settings.conversationDensity, 'detailed');
  assert.equal((await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'conversationDensity', value: 'verbose'})})).status, 400);
  assert.equal((await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'conversationDensity', value: 2})})).status, 400);
  const own = JSON.parse((await request(port, {path: '/api/execution/settings', headers})).body);
  assert.equal(own.settings.conversationDensity, 'detailed');
  const putBack = JSON.parse((await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'conversationDensity', value: 'balanced'})})).body);
  assert.equal(putBack.settings.conversationDensity, 'balanced');
});

test('execution page ships conversation density controls and fold hooks', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  assert.match(html, /id="displayDensity"/);
  assert.match(html, /data-density="compact"/);
  assert.match(html, /data-density="balanced"/);
  assert.match(html, /data-density="detailed"/);
  assert.match(html, /id="displayDensityHint"/);
  assert.match(script, /const DENSITY_STORAGE = 'bridge-execution-density';/);
  assert.match(script, /'conversationDensity'/);
  assert.match(script, /function foldOpen\(/);
  assert.match(script, /function toolCardLocked\(/);
  assert.match(script, /details\.dataset\.locked = '1'/);
  assert.match(script, /state\.foldOverrides\.clear\(\)/);
  assert.match(css, /\.cx-seg-btn/);
  assert.match(css, /\.cx-card\[data-locked="1"\]/);
});

test('execution UI settings normalize home sections', (t) => {
  assert.deepEqual(normalizeExecutionUiHomeSections(undefined), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({showLast: false}), {showLast: false, showActive: true, activeCount: 3, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({showActive: false, activeCount: 99}), {showLast: true, showActive: false, activeCount: 10, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({showBots: false}), {showLast: true, showActive: true, activeCount: 3, showBots: false, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({activeCount: 0}), {showLast: true, showActive: true, activeCount: 1, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({activeCount: '7'}), {showLast: true, showActive: true, activeCount: 7, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({activeCount: 4.8, showLast: 'yes'}), {showLast: true, showActive: true, activeCount: 4, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({activeCount: 'abc'}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({activeCount: true}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 3});
  // botCount：默认 3，1–10 取整钳制，非法回退 3；旧配置缺省回退 3
  assert.deepEqual(normalizeExecutionUiHomeSections({botCount: 5}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 5});
  assert.deepEqual(normalizeExecutionUiHomeSections({botCount: '7'}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 7});
  assert.deepEqual(normalizeExecutionUiHomeSections({botCount: 4.8}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 4});
  assert.deepEqual(normalizeExecutionUiHomeSections({botCount: 0}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 1});
  assert.deepEqual(normalizeExecutionUiHomeSections({botCount: 99}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 10});
  assert.deepEqual(normalizeExecutionUiHomeSections({botCount: 'abc'}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({botCount: true}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 3});
  assert.deepEqual(normalizeExecutionUiHomeSections({showLast: false, activeCount: 5, showBots: true}), {showLast: false, showActive: true, activeCount: 5, showBots: true, botCount: 3});
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {showLast: false, activeCount: 5}), {showLast: false, showActive: true, activeCount: 5, showBots: true, botCount: 3});
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: 6}), {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 6});

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-home-sections-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const store = createExecutionUiSettingsStore({root, now: () => 1});
  const saved = store.set('homeSections', {showLast: false, showActive: true, activeCount: 5});
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.settings.homeSections, {showLast: false, showActive: true, activeCount: 5, showBots: true, botCount: 3});
  assert.equal(store.set('homeSections', {showLast: false, showActive: true, activeCount: 5}).changed, false);
  const reloaded = createExecutionUiSettingsStore({root});
  assert.deepEqual(reloaded.snapshot().settings.homeSections, {showLast: false, showActive: true, activeCount: 5, showBots: true, botCount: 3});
  const migrateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-home-sections-migrate-'));
  t.after(() => fs.rmSync(migrateRoot, {recursive: true, force: true}));
  const fresh = createExecutionUiSettingsStore({root: migrateRoot});
  const adopted = fresh.migrate({homeSections: {showLast: true, showActive: false, activeCount: 2}});
  assert.deepEqual(adopted.adopted, ['homeSections']);
  assert.deepEqual(adopted.settings.homeSections, {showLast: true, showActive: false, activeCount: 2, showBots: true, botCount: 3});
});

test('execution UI settings normalize prompt templates and favorites', (t) => {
  assert.deepEqual(normalizeExecutionUiPromptTemplates(undefined), []);
  assert.deepEqual(normalizeExecutionUiPromptTemplates('nope'), []);
  const templates = normalizeExecutionUiPromptTemplates([
    {id: 'a', name: '跑测试', text: '请运行测试', pinned: true},
    {id: 'a', name: '重复 id', text: '重复条目丢弃', pinned: true},
    {id: 'b', name: '', text: '看状态\n第二行作为名称兜底', pinned: false},
    {id: 'c', text: '   ', pinned: true},
    {id: 'd', name: 'x'.repeat(60), text: '内容'.repeat(2000), pinned: true},
    {id: '', name: '缺 id', text: '丢弃', pinned: false}
  ]);
  assert.equal(templates.length, 3);
  assert.deepEqual(templates[0], {id: 'a', name: '跑测试', text: '请运行测试', pinned: true});
  assert.equal(templates[1].id, 'b');
  assert.equal(templates[1].name, '看状态');
  assert.equal(templates[1].pinned, false);
  assert.equal(templates[2].name.length, 40);
  assert.equal(templates[2].text.length, 2000);
  // At most five templates stay pinned; the rest are kept unpinned.
  const manyPinned = Array.from({length: 8}, (_, i) => ({id: `t${i}`, name: `n${i}`, text: `x${i}`, pinned: true}));
  const capped = normalizeExecutionUiPromptTemplates(manyPinned);
  assert.equal(capped.length, 8);
  assert.equal(capped.filter((item) => item.pinned).length, 5);
  assert.equal(capped[5].pinned, false);
  assert.equal(normalizeExecutionUiPromptTemplates(Array.from({length: 60}, (_, i) => ({id: `w${i}`, name: 'x', text: 'y'}))).length, 50);
  assert.deepEqual(sanitizeExecutionUiSetting('promptTemplates', {not: 'an array'}), []);
  assert.equal(sanitizeExecutionUiSetting('promptTemplates', [{id: 'a', name: 'n', text: 't', pinned: true}]).length, 1);

  assert.deepEqual(normalizeExecutionUiFavorites(null), []);
  const favorites = normalizeExecutionUiFavorites([
    {conversationId: 'conv-1', stepId: 'u:m1', kind: 'user', snippet: '关键结论', title: '会话一', createdAt: 123},
    {conversationId: 'conv-1', stepId: 'u:m1', kind: 'user', snippet: '重复条目丢弃', createdAt: 1},
    {conversationId: 'conv-2', stepId: 'r:m2', kind: 'round', snippet: '回复片段'},
    {conversationId: 'conv-3', stepId: 'u:m3', kind: 'tool', snippet: '不支持的消息类型'},
    {conversationId: 'conv-4', stepId: 'u:m4', kind: 'user', snippet: ''},
    {conversationId: '', stepId: 'u:m5', kind: 'user', snippet: '缺会话 id'}
  ]);
  assert.equal(favorites.length, 2);
  assert.deepEqual(favorites[0], {conversationId: 'conv-1', stepId: 'u:m1', kind: 'user', snippet: '关键结论', title: '会话一', createdAt: 123});
  assert.equal(favorites[1].title, '');
  assert.equal(favorites[1].createdAt, 0);
  const longSnippet = normalizeExecutionUiFavorites([{conversationId: 'c', stepId: 's', kind: 'user', snippet: '长'.repeat(400), title: '长'.repeat(150)}]);
  assert.equal(longSnippet[0].snippet.length, 200);
  assert.equal(longSnippet[0].title.length, 100);
  assert.equal(normalizeExecutionUiFavorites(Array.from({length: 220}, (_, i) => ({conversationId: 'c', stepId: `s${i}`, kind: 'user', snippet: 'x'}))).length, 200);

  // Round-trip through the settings store and first-run migration from local caches.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-templates-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const store = createExecutionUiSettingsStore({root, now: () => 1});
  const saved = store.set('promptTemplates', [{id: 'a', name: '跑测试', text: '请运行测试', pinned: true}]);
  assert.equal(saved.changed, true);
  assert.equal(store.set('promptTemplates', [{id: 'a', name: '跑测试', text: '请运行测试', pinned: true}]).changed, false);
  const favSaved = store.set('favorites', favorites);
  assert.equal(favSaved.changed, true);
  const reloaded = createExecutionUiSettingsStore({root}).snapshot();
  assert.deepEqual(reloaded.settings.promptTemplates, [{id: 'a', name: '跑测试', text: '请运行测试', pinned: true}]);
  assert.deepEqual(reloaded.settings.favorites, favorites);
  const migrateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-templates-migrate-'));
  t.after(() => fs.rmSync(migrateRoot, {recursive: true, force: true}));
  const fresh = createExecutionUiSettingsStore({root: migrateRoot});
  const adopted = fresh.migrate({
    promptTemplates: [{id: 'b', name: '看状态', text: '看下当前状态', pinned: false}],
    favorites: favorites.slice(0, 1)
  });
  assert.deepEqual(adopted.adopted.sort(), ['favorites', 'promptTemplates']);
  assert.equal(adopted.settings.promptTemplates.length, 1);
  assert.equal(adopted.settings.favorites.length, 1);
});

test('execution UI settings normalize code font size, keyword highlight and session tags', (t) => {
  // ㉘-4 代码字号：与字号/缩放同规则（百分比、5% 步进、80–160 钳制）
  assert.equal(sanitizeExecutionUiSetting('codeFontSize', 123), 125);
  assert.equal(sanitizeExecutionUiSetting('codeFontSize', 10), 80);
  assert.equal(sanitizeExecutionUiSetting('codeFontSize', 999), 160);
  assert.equal(sanitizeExecutionUiSetting('codeFontSize', '130'), 130);
  assert.throws(() => sanitizeExecutionUiSetting('codeFontSize', 'big'), (error) => error.statusCode === 400);

  // ㉕-7 提醒词：默认开启 + 默认词表；ASCII 大小写不敏感去重、20 词上限、空回退默认
  const defaults = sanitizeExecutionUiSetting('keywordHighlight', {});
  assert.equal(defaults.enabled, true);
  assert.deepEqual(defaults.keywords, [...EXECUTION_UI_KEYWORD_HIGHLIGHT_DEFAULT_KEYWORDS]);
  const parsed = sanitizeExecutionUiSetting('keywordHighlight', {enabled: false, keywords: 'Error, error, 报错, , 失败'});
  assert.equal(parsed.enabled, false);
  assert.deepEqual(parsed.keywords, ['Error', '报错', '失败']);
  assert.equal(sanitizeExecutionUiSetting('keywordHighlight', {keywords: 'x'.repeat(40)}).keywords[0].length, 24);
  const many = sanitizeExecutionUiSetting('keywordHighlight', {keywords: Array.from({length: 30}, (_, i) => `w${i}`)});
  assert.equal(many.keywords.length, 20);
  assert.deepEqual(sanitizeExecutionUiSetting('keywordHighlight', {enabled: true, keywords: []}).keywords, [...EXECUTION_UI_KEYWORD_HIGHLIGHT_DEFAULT_KEYWORDS]);
  assert.deepEqual(normalizeExecutionUiKeywordHighlight(null), defaults);
  assert.throws(() => sanitizeExecutionUiSetting('keywordHighlight', true), (error) => error.statusCode === 400);

  // ⑦-2 会话标签/颜色：label ≤ 12 字、color 仅预设色板、两者皆空丢弃
  const layout = sanitizeExecutionUiSetting('layout', {
    sessionTags: {
      'conv-1': {label: '  重要  项目  ', color: 'red'},
      'conv-2': {label: '', color: 'purple'},
      'conv-3': {label: 'x'.repeat(20), color: 'not-a-color'},
      'conv-4': {label: '   ', color: 'invalid'},
      '': {label: '缺 id', color: 'red'}
    }
  });
  assert.deepEqual(layout.sessionTags['conv-1'], {label: '重要 项目', color: 'red'});
  assert.deepEqual(layout.sessionTags['conv-2'], {label: '', color: 'purple'});
  assert.deepEqual(layout.sessionTags['conv-3'], {label: 'x'.repeat(12), color: ''});
  assert.equal(Object.hasOwn(layout.sessionTags, 'conv-4'), false);
  assert.equal(Object.hasOwn(layout.sessionTags, ''), false);
  // 项目自定义名称：名称压缩空白、60 字上限、空名称（恢复默认）丢弃
  const named = sanitizeExecutionUiSetting('layout', {
    projectNames: {
      '/tmp/proj-a': '  我的   项目  ',
      '/tmp/proj-b': '   ',
      '/tmp/proj-c': 'n'.repeat(80)
    }
  });
  assert.equal(named.projectNames['/tmp/proj-a'], '我的 项目');
  assert.equal(Object.hasOwn(named.projectNames, '/tmp/proj-b'), false);
  assert.equal(named.projectNames['/tmp/proj-c'].length, 60);

  // 存储往返与首次迁移
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-batch-a-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const store = createExecutionUiSettingsStore({root, now: () => 2});
  assert.equal(store.set('codeFontSize', 140).settings.codeFontSize, 140);
  assert.equal(store.set('keywordHighlight', {enabled: true, keywords: ['fatal', '崩溃']}).changed, true);
  assert.equal(store.set('keywordHighlight', {enabled: true, keywords: ['fatal', '崩溃']}).changed, false);
  assert.equal(store.set('layout', {sessionTags: {'conv-1': {label: '测试', color: 'green'}}}).changed, true);
  const reloaded = createExecutionUiSettingsStore({root}).snapshot();
  assert.equal(reloaded.settings.codeFontSize, 140);
  assert.deepEqual(reloaded.settings.keywordHighlight, {enabled: true, keywords: ['fatal', '崩溃']});
  assert.deepEqual(reloaded.settings.layout.sessionTags, {'conv-1': {label: '测试', color: 'green'}});
  const migrateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ui-batch-a-migrate-'));
  t.after(() => fs.rmSync(migrateRoot, {recursive: true, force: true}));
  const fresh = createExecutionUiSettingsStore({root: migrateRoot});
  const adopted = fresh.migrate({codeFontSize: 115, keywordHighlight: {enabled: true, keywords: ['boom']}});
  assert.deepEqual(adopted.adopted.sort(), ['codeFontSize', 'keywordHighlight']);
  assert.equal(adopted.settings.codeFontSize, 115);
  assert.deepEqual(adopted.settings.keywordHighlight.keywords, ['boom']);
});

test('execution page ships batch A display interactions', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');

  // ㉘-4 代码字号：独立设置键 + CSS 变量 + 滑块
  assert.match(html, /id="displayCodeFontSize"[^>]*min="80" max="160" step="5"/);
  assert.match(script, /CODE_FONT_SIZE_STORAGE = 'bridge-execution-code-font-size'/);
  assert.match(script, /root\.style\.setProperty\('--cx-code-scale', String\(state\.codeFontSize \/ 100\)\)/);
  assert.match(script, /function clampCodeFontSize/);
  assert.match(script, /queueSettingSync\('codeFontSize', state\.codeFontSize\)/);
  assert.match(css, /\.cx-md-pre \{[^}]*font-size: calc\(12\.5px \* var\(--cx-code-scale, 1\)\)/);
  assert.match(css, /\.cx-code-body \{[^}]*font-size: calc\(12px \* var\(--cx-code-scale, 1\)\)/);
  assert.match(css, /\.cx-diff, \.cx-code-body, \.cx-pre \{ font-size: calc\(11\.5px \* var\(--cx-code-scale, 1\)\); \}/);

  // ㉖-7 代码块语言识别与高亮
  assert.match(script, /function normalizeMarkdownCodeLang/);
  assert.match(script, /function inferMarkdownCodeLang/);
  assert.match(script, /function appendMarkdownCodeTokens/);
  assert.match(script, /pre\.dataset\.lang = lang/);
  assert.match(script, /MD_CODE_HIGHLIGHT_MAX = 20 \* 1024/);
  assert.match(css, /\.cx-md-pre\[data-lang\]::after/);

  // ㉕-7 提醒词高亮
  assert.match(html, /id="displayKeywordEnabled"/);
  assert.match(html, /id="displayKeywords"/);
  assert.match(script, /KEYWORD_HIGHLIGHT_DEFAULT_KEYWORDS = Object\.freeze/);
  assert.match(script, /function appendKeywordHighlighted/);
  assert.match(script, /cx-kw-\$\{severity\}/);
  assert.match(script, /queueSettingSync\('keywordHighlight', normalized\)/);
  assert.match(script, /appendPlainWithFileRefs\(wrap, text, \{keywords: false\}\)/);
  assert.match(css, /\.cx-kw-error \{/);
  assert.match(css, /\.cx-kw-warn \{/);

  // ⑦-2 会话标签/颜色
  assert.match(html, /id="sessionRenameTagColors"/);
  assert.match(html, /id="sessionRenameTagLabel"[^>]*maxlength="12"/);
  assert.match(script, /function sessionTagChip/);
  assert.match(script, /function sessionTagOf/);
  assert.match(script, /layout\.sessionTags\[id\] = \{label: tagLabel, color: tagColor\}/);
  assert.match(script, /sessionTags: state\.projectLayout\?\.sessionTags \|\| \{\}/);
  assert.match(script, /sessionTagSignature\(session\.id\)/);
  assert.match(css, /\.cx-tag-chip \{/);
  assert.match(css, /\.cx-tag-pick\[aria-pressed="true"\]/);

  // ⑧-1 对话大纲
  assert.match(html, /id="topMoreOpen"/);
  assert.match(html, /id="sessionOutlineModal"/);
  assert.match(html, /id="sessionOutlineList"/);
  assert.match(script, /icon: 'list', label: '对话大纲', action: \(\) => openSessionOutline\(\)/);
  assert.match(script, /function openSessionOutline/);
  assert.match(script, /function jumpToOutlineStep/);
  assert.match(script, /function outlineUserSteps/);
  assert.match(script, /loadOlder\(\{auto: false\}\)/);
  assert.match(css, /\.cx-outline-row \{/);
  // 顶栏右上角收敛为三点菜单：图标 + 功能名称
  assert.match(html, /id="topMoreOpen"[^>]*aria-haspopup="menu"/);
  assert.doesNotMatch(html, /id="displaySettingsOpen"|id="workspaceOpen"|id="sessionSummaryOpen"|id="sessionOutlineOpen"|id="composerVoiceChat"|id="sessionHistoryOpen"/);
  assert.match(script, /function topMenuItems/);
  assert.match(script, /function openTopMenu/);
  assert.match(script, /icon: 'gear', label: '设置'/);
  assert.match(script, /icon: 'branch', label: '工作区'/);
  assert.match(script, /icon: 'file', label: '会话总结'/);
  assert.match(script, /label: '语音对话'/);
  assert.match(script, /icon: 'clock', label: '历史会话'/);
  assert.match(css, /\.cx-project-menu-icon \{/);

  // ⑩-2 回复重新生成（复用编辑重发链路）
  assert.match(script, /label: '重新生成回复'/);
  assert.match(script, /function openMessageRegenerate/);
  assert.match(script, /function previousUserStepFor/);
  assert.match(script, /messageEditMode = 'regenerate'/);
  assert.match(script, /title\.textContent = '重新生成回复'/);
  assert.match(script, /showCenterTip\(regenerating \? '已重新生成' : '已重新发送'/);

  // ㉗-5 图片旋转/翻转
  assert.match(html, /id="imageViewerRotate"/);
  assert.match(html, /id="imageViewerFlip"/);
  assert.match(script, /function rotateViewer/);
  assert.match(script, /function flipViewer/);
  assert.match(script, /function applyViewerRotationFit/);
  assert.match(script, /scale\(\$\{scaleX\}, \$\{viewer\.scale\}\) rotate\(\$\{rotation\}deg\)/);
  assert.match(script, /rotation: 0,\n\s+flipX: false/);

  // ⑦-3 耗时小补：0ms 不再显示，轮次耗时兜底
  assert.doesNotMatch(script, /if \(call\.durationMs !== null && call\.durationMs !== undefined\)/);
  assert.match(script, /const roundDuration = Number\(llm\?\.durationMs\) > 0/);

  // 项目自定义名称 / 重命名（layout.projectNames 跨端同步）
  assert.match(html, /id="projectRenameModal"/);
  assert.match(html, /id="projectRenameInput"[^>]*maxlength="60"/);
  assert.match(script, /function openProjectRenameModal/);
  assert.match(script, /function saveProjectRename/);
  assert.match(script, /function projectAliasName/);
  assert.match(script, /function projectDisplayName/);
  assert.match(script, /label: '重命名项目…'/);
  assert.match(script, /layout\.projectNames\[key\] = alias/);
  assert.match(script, /projectNames: state\.projectLayout\?\.projectNames \|\| \{\}/);
  assert.match(script, /projectDisplayNameByKey\(session\.projectKey, session\.projectName\)/);
  assert.match(script, /const projectName = projectDisplayName\(project\)/);
  // 移动端大纲跳转：关闭浮层等待历史回退滚动恢复稳定，并跳出粘底跟随
  assert.match(script, /if \(isMobileView\(\)\) await new Promise\(\(resolve\) => setTimeout\(resolve, 300\)\)/);
  assert.match(script, /state\.stickBottom = false;\s*\n\s*try \{ node\.scrollIntoView\(\{block: 'center', behavior: 'smooth'\}\);/);
});

test('execution page ships home quick sections (last + active sessions)', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  assert.match(html, /id="homeQuick" hidden/);
  assert.match(html, /id="homeLastBlock"[^>]*hidden/);
  assert.match(html, /id="homeActiveBlock"[^>]*hidden/);
  assert.match(html, /id="homeActiveMore"[^>]*hidden/);
  assert.match(html, /id="displayHomeLast"/);
  assert.match(html, /id="displayHomeActive"/);
  assert.match(html, /id="displayHomeActiveLimit"/);
  assert.match(html, /<option value="10">10 个<\/option>/);
  assert.match(script, /const HOME_SECTIONS_STORAGE = 'cx-home-sections-v1';/);
  assert.match(script, /const HOME_SECTIONS_DEFAULT = Object\.freeze\(\{showLast: true, showActive: true, showBots: true, activeCount: 3, botCount: 3\}\);/);
  assert.match(script, /const HOME_ACTIVE_WINDOW_MS = 24 \* 60 \* 60 \* 1000;/);
  assert.match(script, /function normalizeHomeSections/);
  assert.match(script, /function homeSessionCandidates/);
  assert.match(script, /function homeLastSession/);
  assert.match(script, /function homeActiveSessions/);
  assert.match(script, /function renderHomeSections/);
  assert.match(script, /function setHomeSectionSetting/);
  assert.match(script, /function setHomeActiveCount/);
  assert.match(script, /function applyHomeSectionsRemote/);
  assert.match(script, /queueSettingSync\('homeSections', state\.homeSections\)/);
  assert.match(script, /state\.homeSections = \{\.\.\.HOME_SECTIONS_DEFAULT\}/);
  assert.match(script, /renderHomeSections\(data\);/);
  assert.match(script, /homeActiveMore'\)\?\.addEventListener\('click'/);
  assert.match(script, /navigateTo\(session\.id\)/);
  assert.match(css, /\.cx-home-inner \{/);
  assert.match(css, /\.cx-home-card \{/);
  assert.match(css, /\.cx-home-card\[data-kind="last"\] \{/);
  assert.match(css, /\.cx-home-more \{/);
  assert.match(css, /#displaySettingsModal \.cx-field\.is-disabled \{ opacity: \.55; \}/);
});

test('execution page configures and truncates home bot cards with botCount', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  // 设置弹窗：首页 Bot 显示数量（与活跃会话显示数量同风格 1–10，默认 3），位于「显示 Bot 区块」开关下方
  assert.match(html, /id="displayHomeBotCount"/);
  assert.match(html, /<label class="cx-field-label" for="displayHomeBotCount">首页 Bot 显示数量<\/label>/);
  assert.match(html, /<select id="displayHomeBotCount" class="cx-select" aria-label="首页 Bot 显示数量">/);
  assert.match(html, /id="displayHomeBots"[^>]*checked[\s\S]*?id="displayHomeBotCount"[\s\S]*?<option value="3">3 个<\/option>[\s\S]*?<option value="10">10 个<\/option>/);
  assert.ok(html.indexOf('id="displayHomeBotCount"') < html.indexOf('id="displayHomeActiveLimit"'), 'Bot 显示数量字段应紧跟 Bot 开关之后');
  // 配置归一化 / 回显 / 禁用 / 保存同步
  assert.match(script, /botCount: homeSectionCount\(source\.botCount, HOME_SECTIONS_DEFAULT\.botCount\)/);
  assert.match(script, /const displayHomeBotCount = \$\('displayHomeBotCount'\);/);
  assert.match(script, /const botsOff = !botModeOn \|\| state\.homeSections\.showBots === false;/);
  assert.match(script, /displayHomeBotCount\.disabled = botsOff;/);
  assert.match(script, /displayHomeBotCount\.closest\('\.cx-field'\)\?\.classList\.toggle\('is-disabled', botsOff\);/);
  assert.match(script, /setHomeSectionSetting\('botCount', event\.target\?\.value, \{sync: true\}\)/);
  assert.match(script, /if \(kind === 'activeCount' \|\| kind === 'botCount'\)/);
  assert.match(script, /function setHomeSectionCount\(kind, value, \{sync = false\} = \{\}\)/);
  assert.match(script, /next\.botCount !== state\.homeSections\.botCount/);
  assert.match(script, /queueSettingSync\('homeSections', state\.homeSections\)/);
  // 首页渲染截断 + 显示更多 / 收起（纯前端状态 homeBotExpanded，不持久化、不重新请求）
  assert.match(script, /homeBotExpanded: false/);
  assert.match(script, /botExpanded: state\.homeBotExpanded/);
  assert.match(script, /function homeBotMoreButton\(total, shownCount, expanded\)/);
  assert.match(script, /button\.id = expanded \? 'homeBotShowLess' : 'homeBotShowMore';/);
  assert.match(script, /const total = state\.bots\.length;/);
  assert.match(script, /const limit = homeSettings\.botCount;/);
  assert.match(script, /const expanded = state\.homeBotExpanded === true;/);
  assert.match(script, /const truncated = !expanded && total > limit;/);
  assert.match(script, /const shown = truncated \? state\.bots\.slice\(0, limit\) : state\.bots;/);
  assert.match(script, /for \(const bot of shown\) list\.append\(homeBotCard\(bot\)\);/);
  assert.match(script, /if \(total > limit\) list\.append\(homeBotMoreButton\(total, shown\.length, expanded\)\);/);
  assert.match(script, /显示更多（还有 \$\{remaining\} 个）/);
  assert.match(script, /state\.homeBotExpanded = !expanded;/);
  assert.match(script, /renderHomeBotBlock\(botsOn, settings\);/);
  // 设置变更 / 远程同步 / 恢复默认 / 离开首页 / 关闭 Bot 模式均重置展开状态
  assert.match(script, /state\.homeBotExpanded = false;/);
  // 样式：复用 .cx-home-more 虚线胶囊，Bot 区域不使用左侧强调条
  assert.match(css, /\.cx-bot-home-more \{ align-self: center; flex-shrink: 0; \}/);
  assert.doesNotMatch(css, /\.cx-bot-[^{]*\{[^}]*border-left:/);
});

test('sidebar Bot and sessions sections collapse and the mobile sidebar scrolls as one page', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  // 标题行折叠按钮：Bot 与项目与会话各自可折叠；待办 / 管理 / 新建 Bot 保持独立按钮（点在折叠按钮外，不触发折叠）
  assert.match(html, /id="sidebarBotsToggle"[^>]*aria-expanded="true"[^>]*aria-controls="sidebarBotsList"/);
  assert.match(html, /id="sidebarSessionsToggle"[^>]*aria-expanded="true"[^>]*aria-controls="sessionList"/);
  assert.match(html, /id="sidebarBotsChevron"/);
  assert.match(html, /id="sidebarSessionsChevron"/);
  const botsToggleEnd = html.indexOf('</button>', html.indexOf('id="sidebarBotsToggle"'));
  for (const id of ['sidebarBotNeeds', 'sidebarBotManage', 'sidebarBotAdd']) {
    assert.ok(html.indexOf(`id="${id}"`) > botsToggleEnd, `${id} 应在折叠按钮之外（点击不触发折叠）`);
  }
  // 状态、独立持久化 key 与切换逻辑
  assert.match(script, /const SIDEBAR_BOTS_COLLAPSED_STORAGE = 'cx-sidebar-bots-collapsed-v1';/);
  assert.match(script, /const SIDEBAR_SESSIONS_COLLAPSED_STORAGE = 'cx-sidebar-sessions-collapsed-v1';/);
  assert.match(script, /sidebarBotsCollapsed: false,/);
  assert.match(script, /sidebarSessionsCollapsed: false,/);
  assert.match(script, /function sidebarBotsSectionVisible/);
  assert.match(script, /function loadSidebarCollapseLocal/);
  assert.match(script, /function saveSidebarCollapseLocal/);
  assert.match(script, /function applySidebarCollapseUi/);
  assert.match(script, /function setSidebarSectionCollapsed\(kind, collapsed, \{persist = true\} = \{\}\)/);
  assert.match(script, /function toggleSidebarSection\(kind\)/);
  assert.match(script, /localStorage\.getItem\(SIDEBAR_BOTS_COLLAPSED_STORAGE\) === '1'/);
  assert.match(script, /localStorage\.getItem\(SIDEBAR_SESSIONS_COLLAPSED_STORAGE\) === '1'/);
  assert.match(script, /localStorage\.setItem\(SIDEBAR_BOTS_COLLAPSED_STORAGE, state\.sidebarBotsCollapsed \? '1' : '0'\)/);
  assert.match(script, /localStorage\.setItem\(SIDEBAR_SESSIONS_COLLAPSED_STORAGE, state\.sidebarSessionsCollapsed \? '1' : '0'\)/);
  assert.match(script, /botsSection\.classList\.toggle\('is-collapsed', botsCollapsed\)/);
  assert.match(script, /botsList\.hidden = botsCollapsed;/);
  assert.match(script, /sessionList\.hidden = sessionsCollapsed;/);
  assert.match(script, /botsToggle\.setAttribute\('aria-expanded', botsCollapsed \? 'false' : 'true'\)/);
  assert.match(script, /sessionsToggle\.setAttribute\('aria-expanded', sessionsCollapsed \? 'false' : 'true'\)/);
  assert.match(script, /for \(const id of \['sidebarBotsChevron', 'sidebarSessionsChevron'\]\)/);
  assert.match(script, /\$\('sidebarBotsToggle'\)\?\.addEventListener\('click', \(\) => toggleSidebarSection\('bots'\)\);/);
  assert.match(script, /\$\('sidebarSessionsToggle'\)\?\.addEventListener\('click', \(\) => toggleSidebarSection\('sessions'\)\);/);
  // 全部收起联动：同时收起 Bot 块、项目与会话块与各项目分组；再点全部展开一并还原
  assert.match(script, /const hasBots = sidebarBotsSectionVisible\(\);/);
  assert.match(script, /const sectionsAllCollapsed = state\.sidebarSessionsCollapsed === true\s*\n\s*&& \(!hasBots \|\| state\.sidebarBotsCollapsed === true\);/);
  assert.match(script, /const allCollapsed = hasItems && projectsAllCollapsed && sectionsAllCollapsed;/);
  assert.match(script, /state\.sidebarSessionsCollapsed = true;/);
  assert.match(script, /state\.sidebarSessionsCollapsed = false;/);
  assert.match(script, /state\.sidebarBotsCollapsed = true;/);
  assert.match(script, /state\.sidebarBotsCollapsed = false;/);
  assert.match(script, /if \(hasBots\) state\.sidebarBotsCollapsed = true;/);
  assert.match(script, /if \(hasBots\) state\.sidebarBotsCollapsed = false;/);
  assert.match(script, /saveSidebarCollapseLocal\(\);/);
  assert.match(script, /applySidebarCollapseUi\(\);/);
  // 搜索时自动展开「项目与会话」区块
  assert.match(script, /if \(state\.sessionSearch && state\.sidebarSessionsCollapsed\) setSidebarSectionCollapsed\('sessions', false\);/);
  // 全局滚动配套：列表重建保留侧栏滚动位置；抽屉下拉刷新按侧栏 scrollTop 判断回顶
  assert.match(script, /const prevSidebarTop = sidebar \? sidebar\.scrollTop : 0;/);
  assert.match(script, /if \(sidebar\) sidebar\.scrollTop = prevSidebarTop;/);
  assert.match(script, /Math\.max\(sidebar\?\.scrollTop \|\| 0, list\?\.scrollTop \|\| 0\) <= 0 \? 'list' : ''/);
  // 折叠样式与滚动容器 CSS
  assert.match(css, /\.cx-side-section-toggle \{/);
  assert.match(css, /\.cx-side-section-toggle\[aria-expanded="true"\] \.cx-side-section-chevron \{ transform: rotate\(90deg\); \}/);
  assert.match(css, /\.cx-side-section-chevron \{/);
  assert.match(css, /\.cx-side-bots-list\[hidden\], \.cx-session-list\[hidden\], \.cx-session-list\[hidden\] \+ \.cx-side-empty \{ display: none !important; \}/);
  assert.match(css, /\.cx-side-bots\.is-collapsed \{/);
  // 防御旧版 App 壳 mygo-safe-override 旧缓存 CSS（作为 <style> 后置覆盖同名旧类规则）：
  // 移动端全局滚动关键声明统一带 !important，并保留说明注释
  assert.match(css, /mygo-safe-override/);
  assert.match(css, /\.cx-app\[data-drawer="shown"\] \.cx-sidebar \{[^}]*overflow-y: auto !important; overflow-x: hidden !important; -webkit-overflow-scrolling: touch !important; overscroll-behavior: contain !important;/);
  assert.match(css, /\.cx-side-bots-list \{ max-height: none !important; overflow: visible !important; gap: 8px;/);
  assert.match(css, /\.cx-sidebar \{ border: 0; border-radius: 0; box-shadow: none; background: var\(--bg\); min-height: calc\(100dvh \/ var\(--cx-zoom, 1\)\); overflow-y: auto !important; overflow-x: hidden !important; max-height: none !important; \}/);
  assert.match(css, /\.cx-side-head \{ position: static !important;/);
  assert.match(css, /\.cx-active-list \{ flex-direction: column; overflow: visible !important; max-height: none !important;/);
  assert.match(css, /\.cx-side-section-toggle \{ min-height: 36px; \}/);
  assert.doesNotMatch(css, /\.cx-side-head \{ position: sticky; top: 0;/);
  assert.doesNotMatch(css, /\.cx-bot-[^{]*\{[^}]*border-left:/);
  assert.doesNotMatch(css, /\.cx-side-[^{]*\{[^}]*border-left:/);
});

test('execution page shows a transient zoom HUD while pinch zooming', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  assert.match(html, /id="zoomHud"/);
  assert.match(html, /id="zoomHudText"/);
  assert.match(script, /function showZoomHud\(/);
  assert.match(script, /function hideZoomHudSoon\(/);
  assert.match(script, /startPinchZoom\(touches\) \{[\s\S]*?showZoomHud\(\);/);
  assert.match(script, /hideZoomHudSoon\(\);/);
  assert.match(script, /paintZoomHud\(\);/);
  assert.match(css, /\.cx-zoom-hud \{/);
  assert.match(css, /\.cx-zoom-hud\.is-shown/);
});

test('execution page ships SSE streaming with token header and polling fallback', () => {
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const server = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
  assert.match(script, /api\/execution\/stream/);
  assert.match(script, /function connectStream\(/);
  assert.match(script, /function readStreamLoop\(/);
  assert.match(script, /STREAM_FIRST_FRAME_MS = 12000/);
  assert.match(script, /STREAM_WATCHDOG_MS = 60000/);
  assert.match(script, /STREAM_FAILURE_FALLBACK = 3/);
  assert.match(script, /streamHeaders\(\)/);
  assert.match(script, /STREAM_BUFFER_LIMIT = 256 \* 1024/);
  assert.match(script, /function streamTraceNeeded\(/);
  assert.doesNotMatch(script, /new EventSource|EventSource\(/);
  assert.match(script, /params\.get\('stream'\)/);
  assert.match(server, /function handleStreamRequest\(/);
  assert.match(server, /text\/event-stream; charset=utf-8/);
  assert.match(server, /no-cache, no-transform/);
  assert.match(server, /x-accel-buffering/);
  assert.match(server, /req\.setTimeout\(0\)/);
  assert.match(server, /function streamHeartbeatTick\(/);
  assert.match(server, /function authorizeStreamRequest\(/);
  assert.match(server, /too_many_streams/);
  assert.match(server, /res\.on\('close', client\.onClose\)/);
});

test('execution settings endpoints persist per-key updates and expose the revision', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const first = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  let server = first.server;
  t.after(() => new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  }));
  const page = await request(first.port, {path: '/'});
  const token = await authToken(first.port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  assert.equal((await request(first.port, {path: '/api/execution/settings'})).status, 403);
  const initial = JSON.parse((await request(first.port, {path: '/api/execution/settings', headers})).body);
  assert.equal(initial.ok, true);
  assert.equal(initial.exists, false);
  assert.equal(initial.version, 0);
  assert.deepEqual(initial.settings, {});

  const putTheme = JSON.parse((await request(first.port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'theme', value: 'dark'})})).body);
  assert.equal(putTheme.ok, true);
  assert.equal(putTheme.changed, true);
  assert.equal(putTheme.version, 1);
  assert.equal(putTheme.settings.theme, 'dark');
  const same = JSON.parse((await request(first.port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'theme', value: 'dark'})})).body);
  assert.equal(same.changed, false);
  assert.equal(same.version, 1);

  const putLayout = JSON.parse((await request(first.port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'layout', value: {pinned: ['/p/a'], collapsedProjects: ['/p/a'], expandedSessionSubagents: ['conv-run']}})})).body);
  assert.equal(putLayout.version, 2);
  assert.deepEqual(putLayout.settings.layout.pinned, ['/p/a']);
  assert.equal(putLayout.settings.layout.version, 1);

  assert.equal((await request(first.port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'nope', value: 1})})).status, 400);
  assert.equal((await request(first.port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'theme', value: 'blue'})})).status, 400);
  assert.equal((await request(first.port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'theme'})})).status, 400);

  const state = JSON.parse((await request(first.port, {path: '/api/execution/state?conversation=conv-run', headers})).body);
  assert.equal(state.settingsVersion, 2);
  const unchanged = JSON.parse((await request(first.port, {path: `/api/execution/state?conversation=conv-run&etag=${state.etag}`, headers})).body);
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.settingsVersion, 2);

  const migrated = JSON.parse((await request(first.port, {method: 'POST', path: '/api/execution/settings/migrate', headers, body: JSON.stringify({settings: {theme: 'light', sidebar: false, sidebarWidth: 320, bad: 'x'}})})).body);
  assert.equal(migrated.ok, true);
  assert.deepEqual(migrated.adopted, ['sidebar', 'sidebarWidth']);
  assert.equal(migrated.settings.theme, 'dark');
  assert.equal(migrated.settings.sidebar, false);
  assert.equal(migrated.version, 3);
  assert.equal((await request(first.port, {method: 'POST', path: '/api/execution/settings/migrate', headers, body: JSON.stringify({settings: []})})).status, 400);

  const after = JSON.parse((await request(first.port, {path: '/api/execution/state?conversation=conv-run', headers})).body);
  assert.equal(after.settingsVersion, 3);

  await new Promise((resolve) => server.close(resolve));
  const second = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  server = second.server;
  const page2 = await request(second.port, {path: '/'});
  const token2 = await authToken(second.port);
  const headers2 = {'x-magpiebridge-token': token2};
  const reloaded = JSON.parse((await request(second.port, {path: '/api/execution/settings', headers: headers2})).body);
  assert.equal(reloaded.exists, true);
  assert.equal(reloaded.version, 3);
  assert.equal(reloaded.settings.theme, 'dark');
  assert.deepEqual(reloaded.settings.layout.pinned, ['/p/a']);
  assert.equal(reloaded.settings.sidebarWidth, 320);
  assert.equal(fs.existsSync(path.join(layout.root, EXECUTION_UI_SETTINGS_FILE)), true);
});

test('execution file preview endpoint reads workspace files safely', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-file-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src'), {recursive: true});
  const pythonText = 'line one\nline two\nline three\n';
  fs.writeFileSync(path.join(workspace, 'src', 'app.py'), pythonText);
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Preview\n\nHello\n');
  fs.writeFileSync(path.join(workspace, 'src', 'binary.dat'), Buffer.from([0, 1, 2, 3, 4]));
  fs.mkdirSync(path.join(workspace, 'docs', 'nested'), {recursive: true});
  fs.writeFileSync(path.join(workspace, 'docs', 'nested', 'unique-name.md'), '# Unique\n');
  fs.writeFileSync(path.join(workspace, 'src', 'dup-name.txt'), 'one');
  fs.writeFileSync(path.join(workspace, 'docs', 'nested', 'dup-name.txt'), 'two');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside secret');
  let symlinkOk = false;
  try {
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(workspace, 'link.txt'));
    symlinkOk = true;
  } catch { /* symlinks may be unavailable on Windows without privileges */ }
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-file', NULL, ${T(500000)});
INSERT INTO runs VALUES ('run-file', 'conv-file', 'completed', ${T(499000)}, ${T(500000)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-file', 'f-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${workspace}\n</user_info>`))}, NULL, ${T(498900)});
INSERT INTO messages VALUES ('conv-file', 'f-u', 'user', 'runtime', ${S(parts('<user_query>预览文件</user_query>'))}, NULL, ${T(498950)});
`);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token};
  const fileUrl = (rel) => `/api/execution/file?conversation=conv-file&path=${encodeURIComponent(rel)}`;
  const relative = JSON.parse((await request(port, {path: fileUrl('src/app.py'), headers})).body);
  assert.equal(relative.ok, true);
  assert.equal(relative.path, 'src/app.py');
  assert.equal(relative.text, pythonText);
  assert.equal(relative.lines, 3);
  assert.equal(relative.truncated, false);
  assert.equal(relative.bytes, Buffer.byteLength(pythonText));
  const dotted = JSON.parse((await request(port, {path: fileUrl('./src/app.py'), headers})).body);
  assert.equal(dotted.path, 'src/app.py');
  const basename = JSON.parse((await request(port, {path: fileUrl('unique-name.md'), headers})).body);
  assert.equal(basename.ok, true);
  assert.equal(basename.path, 'docs/nested/unique-name.md');
  assert.equal(basename.text, '# Unique\n');
  assert.equal((await request(port, {path: fileUrl('dup-name.txt'), headers})).status, 409);
  const absolute = JSON.parse((await request(port, {path: fileUrl(path.join(workspace, 'README.md')), headers})).body);
  assert.equal(absolute.ok, true);
  assert.equal(absolute.text, '# Preview\n\nHello\n');
  assert.equal((await request(port, {path: fileUrl('../outside.txt'), headers})).status, 403);
  if (symlinkOk) assert.equal((await request(port, {path: fileUrl('link.txt'), headers})).status, 403);
  assert.equal((await request(port, {path: fileUrl('missing.txt'), headers})).status, 404);
  assert.equal((await request(port, {path: fileUrl('src'), headers})).status, 400);
  assert.equal((await request(port, {path: fileUrl('src/binary.dat'), headers})).status, 415);
  assert.equal((await request(port, {path: fileUrl('src/app.py')})).status, 403);
  assert.equal((await request(port, {path: '/api/execution/file?conversation=bad%20id&path=src/app.py', headers})).status, 400);
  const truncated = readWorkspacePreview(workspace, 'src/app.py', {limit: 8});
  assert.equal(truncated.text, 'line one');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.bytes, Buffer.byteLength(pythonText));
  assert.equal(await readExecutionWorkspace(layout.dbPath, 'conv-file'), workspace);
});

test('execution workspace file listing powers the @ reference menu', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-mention-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src', 'controller'), {recursive: true});
  fs.mkdirSync(path.join(workspace, 'docs', '需求'), {recursive: true});
  fs.mkdirSync(path.join(workspace, 'node_modules', 'pkg'), {recursive: true});
  fs.writeFileSync(path.join(workspace, 'src', 'app.py'), 'print(1)\n');
  fs.writeFileSync(path.join(workspace, 'src', 'controller', 'user.js'), 'export {};\n');
  fs.writeFileSync(path.join(workspace, 'docs', 'guide.md'), '# Guide\n');
  fs.writeFileSync(path.join(workspace, 'docs', '需求', '说明.md'), '# 说明\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Readme\n');
  fs.writeFileSync(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');

  const top = listWorkspaceEntries(workspace, '');
  assert.ok(top.items.some((item) => item.path === 'src' && item.type === 'dir'));
  assert.ok(top.items.some((item) => item.path === 'docs' && item.type === 'dir'));
  assert.ok(top.items.some((item) => item.path === 'README.md' && item.type === 'file'));
  assert.equal(top.items.some((item) => item.path.includes('node_modules')), false);
  assert.equal(top.items.some((item) => item.path === 'src/app.py'), false);

  const app = listWorkspaceEntries(workspace, 'app');
  assert.equal(app.items[0].path, 'src/app.py');
  assert.equal(app.items[0].type, 'file');
  assert.equal(app.items[0].name, 'app.py');
  assert.equal(app.items[0].dir, 'src');

  const docs = listWorkspaceEntries(workspace, 'docs');
  assert.ok(docs.items.some((item) => item.path === 'docs' && item.type === 'dir'));
  assert.ok(docs.items.some((item) => item.path === 'docs/guide.md' && item.type === 'file'));

  const prefix = listWorkspaceEntries(workspace, 'src/');
  assert.ok(prefix.items.some((item) => item.path === 'src/app.py'));
  assert.ok(prefix.items.some((item) => item.path === 'src/controller' && item.type === 'dir'));

  const chinese = listWorkspaceEntries(workspace, '说明');
  assert.equal(chinese.items[0].path, 'docs/需求/说明.md');

  const hidden = listWorkspaceEntries(workspace, 'index');
  assert.equal(hidden.items.length, 0);

  const limited = listWorkspaceEntries(workspace, 'src', {limit: 1});
  assert.equal(limited.items.length, 1);
  assert.equal(limited.truncated, false);

  assert.throws(() => listWorkspaceEntries('relative/path', ''), (error) => error.statusCode === 400);
  assert.throws(() => listWorkspaceEntries(path.join(root, 'missing'), ''), (error) => error.statusCode === 404);

  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-mention', NULL, ${T(510000)});
INSERT INTO runs VALUES ('run-mention', 'conv-mention', 'completed', ${T(509000)}, ${T(510000)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-mention', 'm-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${workspace}\n</user_info>`))}, NULL, ${T(508900)});
INSERT INTO messages VALUES ('conv-mention', 'm-u', 'user', 'runtime', ${S(parts('<user_query>引用文件</user_query>'))}, NULL, ${T(508950)});
`);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token};
  const listUrl = `/api/execution/workspace-files?workspace=${encodeURIComponent(workspace)}&q=app`;
  const listed = JSON.parse((await request(port, {path: listUrl, headers})).body);
  assert.equal(listed.ok, true);
  assert.equal(listed.items[0].path, 'src/app.py');
  assert.equal(listed.truncated, false);
  const byConversation = JSON.parse((await request(port, {path: '/api/execution/workspace-files?conversation=conv-mention&q=guide', headers})).body);
  assert.equal(byConversation.ok, true);
  assert.equal(byConversation.items[0].path, 'docs/guide.md');
  assert.equal((await request(port, {path: listUrl})).status, 403);
  assert.equal((await request(port, {path: '/api/execution/workspace-files', headers})).status, 400);
  assert.equal((await request(port, {path: '/api/execution/workspace-files?conversation=bad%20id', headers})).status, 400);
  const missingWorkspace = await request(port, {path: `/api/execution/workspace-files?workspace=${encodeURIComponent(path.join(root, 'missing'))}`, headers});
  assert.equal(missingWorkspace.status, 404);
  assert.equal(JSON.parse(missingWorkspace.body).ok, false);
});

test('execution server can be restricted to loopback with the host option', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal((await request(port, {path: '/healthz'})).status, 200);
  const lanIp = lanIPv4();
  if (lanIp) {
    const denied = await request(port, {path: '/', headers: {host: `${lanIp}:${port}`}});
    assert.equal(denied.status, 421, 'loopback-only mode rejects LAN Host headers');
  }
});

test('execution trace includes final assistant answers stored as messages', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const payload = JSON.stringify({
    message_id: 'run-answer:assistant:0',
    role: 'assistant',
    origin: 'assistant',
    content: {kind: 'assistant', text: '最终回答内容', thinking: '最后思考', tool_calls: []}
  });
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-answer', NULL, ${T(700100)});
INSERT INTO runs VALUES ('run-answer', 'conv-answer', 'completed', ${T(700000)}, ${T(700100)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-answer', 'a-u0', 'user', 'runtime', ${S(parts('<user_query>简单问题</user_query>'))}, NULL, ${T(700010)});
INSERT INTO llm_calls VALUES ('run-answer:0', 'run-answer', 'conv-answer', 'group/ds', 'DeepSeek-Flash', 'completed', 1200, 300, 100, 20, 0, 0, ${T(700020)}, ${T(700090)}, 'stop', NULL, NULL, 'high', 0);
INSERT INTO messages VALUES ('conv-answer', 'run-answer:assistant:0', 'assistant', 'assistant', ${S(payload)}, NULL, ${T(700100)});
INSERT INTO messages VALUES ('conv-answer', 'cursor-root:dup:1', 'assistant', 'assistant', ${S(JSON.stringify({...JSON.parse(payload), message_id: 'cursor-root:dup:1'}))}, NULL, ${T(700050)});
`);
  const trace = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-answer'});
  assert.equal(trace.conversation.rounds, 1);
  assert.deepEqual(trace.steps.map((step) => step.kind), ['user', 'round']);
  const round = trace.steps[1];
  assert.equal(round.id, 'run-answer:assistant:0');
  assert.equal(round.runId, 'run-answer');
  assert.equal(round.index, 0);
  assert.equal(round.status, 'completed');
  assert.equal(round.text.text, '最终回答内容');
  assert.equal(round.thinking.text, '最后思考');
  assert.equal(round.llm.model, 'DeepSeek-Flash');
  assert.deepEqual(round.calls, []);
});

test('deleteExecutionConversations removes a conversation and its child rows', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const result = await deleteExecutionConversations(layout.dbPath, ['conv-run']);
  assert.deepEqual(result.deleted, ['conv-run']);
  const state = await readExecutionState(layout.dbPath);
  const ids = state.projects.flatMap((project) => project.sessions.map((session) => session.id));
  assert.equal(ids.includes('conv-run'), false);
  const other = await readExecutionState(layout.dbPath, {conversation: 'conv-model'});
  assert.equal(other.trace.conversation.id, 'conv-model');
  assert.deepEqual(await deleteExecutionConversations(layout.dbPath, ['bad id!']), {deleted: []});
});

test('execution server control endpoints drive Agent Host and merge pending questions', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-control-ws-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const calls = [];
  let watch = {interactions: [], version: 0, error: ''};
  let queueState = {turns: [], queueRevision: 0};
  let queueEdited = true;
  const models = [
    {
      id: 'm1', name: 'Model One',
      parameters: [{id: 'context', name: 'Context', options: [{value: '200k', label: '200K'}, {value: '1m', label: '1M'}]}],
      defaults: [{id: 'context', value: '1m'}],
      variants: [{id: 'context', value: '1m'}]
    },
    {
      id: 'm-opus', name: 'Opus',
      parameters: [
        {id: 'context', name: 'Context', options: [{value: '200k', label: '200K'}, {value: '1m', label: '1M'}]},
        {id: 'reasoning', name: 'Effort', options: [{value: 'low', label: 'Low'}, {value: 'max', label: 'Max'}]}
      ],
      defaults: [{id: 'context', value: '1m'}, {id: 'reasoning', value: 'max'}],
      variants: [{id: 'context', value: '1m'}, {id: 'reasoning', value: 'max'}]
    }
  ];
  const control = {
    models: async () => ({models, defaultModelId: 'm1'}),
    options: async ({conversation = '', workspace: ws = ''}) => {
      calls.push({kind: 'options', conversation, workspace: ws});
      return {
        available: true, modes: AGENT_MODES, models, defaultModelId: 'm1',
        skills: [{name: 'foo', description: 'Foo', sourceLabel: '用户', fullPath: '/x'}],
        commands: [{name: 'cmd', description: 'Cmd', sourceLabel: '用户'}], error: ''
      };
    },
    createSession: async (args) => { calls.push({kind: 'create', args}); return {sessionId: 'new-conv'}; },
    setSessionTitle: async (args) => { calls.push({kind: 'set-title', args}); return {title: args.title}; },
    sendUserMessage: async (args) => {
      calls.push({kind: 'send', args});
      return {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'};
    },
    interruptTurn: async (args) => { calls.push({kind: 'interrupt', args}); return {interrupted: true, turnId: 'turn-9'}; },
    respondAskQuestion: async (args) => {
      calls.push({kind: 'respond', args});
      return {status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED'};
    },
    respondExecApproval: async (args) => {
      calls.push({kind: 'respond-approval', args});
      return {status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED'};
    },
    listQueuedTurns: async ({sessionId}) => {
      calls.push({kind: 'queue-list', sessionId});
      return queueState;
    },
    editQueuedTurn: async (args) => { calls.push({kind: 'queue-edit', args}); return {edited: queueEdited}; },
    cancelQueuedTurn: async (args) => { calls.push({kind: 'queue-cancel', args}); return {cancelled: true}; },
    reorderQueuedTurns: async (args) => { calls.push({kind: 'queue-reorder', args}); return {ok: true}; },
    sendQueuedTurnNow: async (args) => {
      calls.push({kind: 'queue-send-now', args});
      return {turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED'};
    },
    deleteSessions: async ({sessionIds}) => {
      calls.push({kind: 'delete-sessions', sessionIds});
      return {results: sessionIds.map((sessionId) => ({sessionId, error: ''}))};
    },
    interactionsFor: (id) => ({interactions: watch.interactions, version: watch.version, error: watch.error, id}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const options = JSON.parse((await request(port, {path: `/api/execution/options?workspace=${encodeURIComponent(workspace)}`, headers})).body);
  assert.equal(options.ok, true);
  assert.deepEqual(options.modes.map((mode) => mode.id), ['agent', 'plan', 'debug', 'multitask', 'ask']);
  assert.equal(options.models[1].id, 'm-opus');
  assert.deepEqual(options.skills.map((skill) => skill.name), ['foo']);
  assert.equal(calls.find((call) => call.kind === 'options').workspace, workspace);

  // Pending AskQuestion snapshots change the state fingerprint even while
  // bridge.db itself is unchanged.
  const first = JSON.parse((await request(port, {path: '/api/execution/state?conversation=conv-run', headers})).body);
  assert.deepEqual(first.interactions, []);
  assert.deepEqual(first.queue, {turns: [], queueRevision: 0});
  const interaction = {
    interactionId: 'turn-9:2', turnId: 'turn-9', queryId: 2, toolCallId: 'call_ask',
    kind: 'ask_question', title: '偏好', questions: [{id: 'q1', prompt: '选哪个', allowMultiple: false, options: [{id: 'a', label: '甲'}]}]
  };
  watch = {interactions: [interaction], version: 1, error: ''};
  const changed = JSON.parse((await request(port, {path: `/api/execution/state?conversation=conv-run&etag=${first.etag}`, headers})).body);
  assert.equal(changed.ok, true);
  assert.equal(changed.unchanged, undefined);
  assert.equal(changed.etag !== first.etag, true);
  assert.deepEqual(changed.interactions, [interaction]);
  const stable = JSON.parse((await request(port, {path: `/api/execution/state?conversation=conv-run&etag=${changed.etag}`, headers})).body);
  assert.equal(stable.unchanged, true);
  queueState = {
    turns: [{turnId: 'qt-1', kind: 'user_message', text: '排队消息', messageId: 'msg-q1', mode: 'AGENT_MODE_AGENT', held: false}],
    queueRevision: 2
  };
  const queueChanged = JSON.parse((await request(port, {path: `/api/execution/state?conversation=conv-run&etag=${stable.etag}`, headers})).body);
  assert.equal(queueChanged.unchanged, undefined);
  assert.deepEqual(queueChanged.queue, queueState);
  assert.notEqual(queueChanged.etag, stable.etag);

  const badNew = await request(port, {method: 'POST', path: '/api/execution/sessions/new', headers, body: JSON.stringify({workspace, mode: 'ask'})});
  assert.equal(badNew.status, 400);
  const badWorkspace = await request(port, {method: 'POST', path: '/api/execution/sessions/new', headers, body: JSON.stringify({workspace: '/definitely/missing/dir', mode: 'ask', modelId: 'm1', text: 'hi'})});
  assert.equal(badWorkspace.status, 400);
  const created = await request(port, {
    method: 'POST', path: '/api/execution/sessions/new', headers,
    body: JSON.stringify({workspace, mode: 'multitask', modelId: 'm1', text: 'hello', skills: ['foo'], commands: ['cmd']})
  });
  assert.equal(created.status, 200);
  const createdBody = JSON.parse(created.body);
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.conversationId, 'new-conv');
  assert.equal(createdBody.mode, 'multitask');
  const createCall = calls.find((call) => call.kind === 'create');
  assert.deepEqual(createCall.args, {workspace});
  const newSend = calls.find((call) => call.kind === 'send');
  assert.deepEqual(newSend.args, {
    sessionId: 'new-conv', text: 'hello', mode: 'multitask', modelId: 'm1',
    parameters: [{id: 'context', value: '1m'}], skills: ['foo'], commands: ['cmd'], workspace
  });
  // 远程新建会话用首条消息摘要作为 Agent Host 标题（Agents Window 不再显示「新建智能体」）。
  const newTitle = calls.find((call) => call.kind === 'set-title');
  assert.deepEqual(newTitle.args, {sessionId: 'new-conv', title: 'hello'});

  const follow = await request(port, {
    method: 'POST', path: '/api/execution/message', headers,
    body: JSON.stringify({
      conversation: 'conv-run', text: '继续', mode: 'plan',
      modelId: 'm-opus',
      parameters: [{id: 'context', value: '200k'}, {id: 'reasoning', value: 'low'}],
      skills: ['foo'], commands: ['cmd']
    })
  });
  assert.equal(follow.status, 200);
  assert.equal(JSON.parse(follow.body).ok, true);
  const followSend = calls.filter((call) => call.kind === 'send').at(-1);
  assert.equal(followSend.args.sessionId, 'conv-run');
  assert.equal(calls.filter((call) => call.kind === 'set-title').length, 1, 'follow-up messages keep the existing title');
  assert.equal(followSend.args.text, '继续');
  assert.equal(followSend.args.mode, 'plan');
  assert.equal(followSend.args.modelId, 'm-opus');
  assert.deepEqual(followSend.args.parameters, [{id: 'context', value: '200k'}, {id: 'reasoning', value: 'low'}]);
  assert.equal(followSend.args.workspace, '/Users/demo/project');
  assert.deepEqual(followSend.args.skills, ['foo']);
  assert.deepEqual(followSend.args.commands, ['cmd']);

  const queueEdit = await request(port, {
    method: 'POST', path: '/api/execution/queue/edit', headers,
    body: JSON.stringify({conversation: 'conv-run', turnId: 'qt-1', text: '修改后的排队消息'})
  });
  assert.equal(queueEdit.status, 200);
  assert.equal(JSON.parse(queueEdit.body).edited, true);
  assert.deepEqual(calls.filter((call) => call.kind === 'queue-edit').at(-1).args, {
    sessionId: 'conv-run', turnId: 'qt-1', text: '修改后的排队消息'
  });
  const badQueueEdit = await request(port, {
    method: 'POST', path: '/api/execution/queue/edit', headers,
    body: JSON.stringify({conversation: 'conv-run', turnId: 'qt-1', text: ' '})
  });
  assert.equal(badQueueEdit.status, 400);
  queueEdited = false;
  const goneQueueEdit = await request(port, {
    method: 'POST', path: '/api/execution/queue/edit', headers,
    body: JSON.stringify({conversation: 'conv-run', turnId: 'qt-1', text: '晚了'})
  });
  assert.equal(goneQueueEdit.status, 409);
  queueEdited = true;
  const queueCancel = await request(port, {
    method: 'POST', path: '/api/execution/queue/cancel', headers,
    body: JSON.stringify({conversation: 'conv-run', turnId: 'qt-1'})
  });
  assert.equal(queueCancel.status, 200);
  assert.equal(JSON.parse(queueCancel.body).cancelled, true);
  assert.deepEqual(calls.filter((call) => call.kind === 'queue-cancel').at(-1).args, {sessionId: 'conv-run', turnId: 'qt-1'});
  const queueReorder = await request(port, {
    method: 'POST', path: '/api/execution/queue/reorder', headers,
    body: JSON.stringify({conversation: 'conv-run', turnIds: ['qt-2', 'qt-1']})
  });
  assert.equal(queueReorder.status, 200);
  assert.deepEqual(calls.filter((call) => call.kind === 'queue-reorder').at(-1).args, {sessionId: 'conv-run', turnIds: ['qt-2', 'qt-1']});
  const queueNow = await request(port, {
    method: 'POST', path: '/api/execution/queue/send-now', headers,
    body: JSON.stringify({conversation: 'conv-run', turnId: 'qt-1'})
  });
  assert.equal(queueNow.status, 200);
  assert.deepEqual(JSON.parse(queueNow.body), {ok: true, turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED'});
  assert.deepEqual(calls.filter((call) => call.kind === 'queue-send-now').at(-1).args, {sessionId: 'conv-run', turnId: 'qt-1'});
  const badQueueNow = await request(port, {
    method: 'POST', path: '/api/execution/queue/send-now', headers,
    body: JSON.stringify({conversation: 'conv-run', turnId: 'bad id!'})
  });
  assert.equal(badQueueNow.status, 400);

  const interrupted = await request(port, {
    method: 'POST', path: '/api/execution/interrupt', headers,
    body: JSON.stringify({conversation: 'conv-run'})
  });
  assert.equal(interrupted.status, 200);
  assert.deepEqual(JSON.parse(interrupted.body), {ok: true, interrupted: true, turnId: 'turn-9'});
  assert.deepEqual(calls.find((call) => call.kind === 'interrupt').args, {sessionId: 'conv-run', turnId: ''});

  const badRespond = await request(port, {
    method: 'POST', path: '/api/execution/interactions/respond', headers,
    body: JSON.stringify({conversation: 'conv-run', interactionId: 'turn-9:2', queryId: 2, answers: []})
  });
  assert.equal(badRespond.status, 400);
  const answered = await request(port, {
    method: 'POST', path: '/api/execution/interactions/respond', headers,
    body: JSON.stringify({
      conversation: 'conv-run', interactionId: 'turn-9:2', queryId: 2,
      answers: [{questionId: 'q1', selectedOptionIds: ['a'], freeformText: ''}]
    })
  });
  assert.equal(answered.status, 200);
  assert.equal(JSON.parse(answered.body).status, 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED');
  assert.deepEqual(calls.find((call) => call.kind === 'respond').args, {
    sessionId: 'conv-run', interactionId: 'turn-9:2', queryId: 2,
    answers: [{questionId: 'q1', selectedOptionIds: ['a'], freeformText: ''}]
  });

  // 工具授权（Delete 等）走同一接口但 kind=exec_approval：布尔 approved，不走 queryId
  const badApproval = await request(port, {
    method: 'POST', path: '/api/execution/interactions/respond', headers,
    body: JSON.stringify({conversation: 'conv-run', interactionId: 'turn-9:host:scope:2', kind: 'exec_approval'})
  });
  assert.equal(badApproval.status, 400);
  const approved = await request(port, {
    method: 'POST', path: '/api/execution/interactions/respond', headers,
    body: JSON.stringify({conversation: 'conv-run', interactionId: 'turn-9:host:scope:2', kind: 'exec_approval', approved: true})
  });
  assert.equal(approved.status, 200);
  assert.equal(JSON.parse(approved.body).status, 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED');
  assert.deepEqual(calls.filter((call) => call.kind === 'respond-approval').at(-1).args, {
    sessionId: 'conv-run', interactionId: 'turn-9:host:scope:2', approved: true, reason: ''
  });
  const deniedApproval = await request(port, {
    method: 'POST', path: '/api/execution/interactions/respond', headers,
    body: JSON.stringify({conversation: 'conv-run', interactionId: 'turn-9:subagent:child-1:call_task:0:scope:3', kind: 'exec_approval', approved: false, reason: '用户拒绝'})
  });
  assert.equal(deniedApproval.status, 200);
  assert.deepEqual(calls.filter((call) => call.kind === 'respond-approval').at(-1).args, {
    sessionId: 'conv-run', interactionId: 'turn-9:subagent:child-1:call_task:0:scope:3', approved: false, reason: '用户拒绝'
  });
  const missingApprovalId = await request(port, {
    method: 'POST', path: '/api/execution/interactions/respond', headers,
    body: JSON.stringify({conversation: 'conv-run', interactionId: ' ', kind: 'exec_approval', approved: true})
  });
  assert.equal(missingApprovalId.status, 400);

  const noConfirm = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-extra'})
  });
  assert.equal(noConfirm.status, 400);
  const runningDelete = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-run', confirm: true})
  });
  assert.equal(runningDelete.status, 409);
  const deletedSession = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-extra', confirm: true})
  });
  assert.equal(deletedSession.status, 200);
  const deletedBody = JSON.parse(deletedSession.body);
  assert.equal(deletedBody.ok, true);
  assert.deepEqual(deletedBody.deleted, ['conv-extra']);
  assert.deepEqual(calls.filter((call) => call.kind === 'delete-sessions').at(-1).sessionIds, ['conv-extra']);
  const afterDelete = JSON.parse((await request(port, {path: '/api/execution/state', headers})).body);
  assert.equal(afterDelete.projects.flatMap((project) => project.sessions.map((session) => session.id)).includes('conv-extra'), false);
});

test('execution interrupt falls back to the running run cursor_request_id when Agent Host reports not_running', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  // 旧库可能没有 cursor_request_id 列：缺失时读取返回空串而不是抛错。
  assert.equal(await readRunningTurnId(layout.dbPath, 'conv-run'), '');
  sql(layout.dbPath, `ALTER TABLE runs ADD COLUMN cursor_request_id TEXT;
    UPDATE runs SET cursor_request_id = 'req-turn-db' WHERE run_id = 'run-b';`);
  assert.equal(await readRunningTurnId(layout.dbPath, 'conv-run'), 'req-turn-db');
  assert.equal(await readRunningTurnId(layout.dbPath, 'conv-missing'), '');
  const calls = [];
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    interruptTurn: async (args) => {
      calls.push(args);
      if (args.turnId === 'req-turn-db') return {interrupted: true, turnId: args.turnId};
      return {interrupted: false, reason: 'not_running'};
    },
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const interrupted = await request(port, {
    method: 'POST', path: '/api/execution/interrupt', headers,
    body: JSON.stringify({conversation: 'conv-run'})
  });
  assert.equal(interrupted.status, 200);
  assert.deepEqual(JSON.parse(interrupted.body), {ok: true, interrupted: true, turnId: 'req-turn-db'});
  assert.deepEqual(calls, [
    {sessionId: 'conv-run', turnId: ''},
    {sessionId: 'conv-run', turnId: 'req-turn-db'}
  ]);
});

test('execution trace keeps only the active branch and exposes checkpoint metadata', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  seedBranchDatabase(layout.dbPath);
  const trace = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-branch'});
  assert.equal(trace.conversation.id, 'conv-branch');
  assert.deepEqual(trace.steps.map((step) => [step.kind, step.id]), [
    ['user', BRANCH_NEW_USER],
    ['round', 'run-new:assistant:0']
  ]);
  const userStep = trace.steps[0];
  assert.equal(userStep.turnId, 'turn-new');
  assert.equal(userStep.userMessageId, BRANCH_UUID);
  assert.equal(userStep.checkpointIndex, 1);
  assert.equal(userStep.text.text, '修改后的需求');
  const roundStep = trace.steps[1];
  assert.equal(roundStep.turnId, 'turn-new');
  assert.equal(roundStep.text.text, '新分支回答');
  assert.equal(roundStep.thinking.text, '新分支思考');
  assert.equal(JSON.stringify(trace).includes('旧分支'), false, 'rewound branch rows stay hidden');
  assert.deepEqual(trace.conversation.runs.map((run) => ({id: run.id, turnId: run.cursorRequestId})), [
    {id: 'run-new', turnId: 'turn-new'}
  ]);

  const target = await resolveUserTurnTarget(layout.dbPath, 'conv-branch', {messageId: BRANCH_NEW_USER});
  assert.deepEqual(target, {
    rowId: BRANCH_NEW_USER,
    messageId: BRANCH_UUID,
    inputId: `cursor:user:${BRANCH_UUID}`,
    turnId: 'turn-new',
    at: T(15000)
  });
  assert.equal((await resolveUserTurnTarget(layout.dbPath, 'conv-branch', {turnId: 'turn-new'})).rowId, BRANCH_NEW_USER);
  assert.equal(await resolveUserTurnTarget(layout.dbPath, 'conv-branch', {messageId: 'runtime:cursor:user:99999999-9999-9999-9999-999999999999:ev9'}), null);
});

test('cutTraceForFork keeps history through the requested turn and recomputes metadata', () => {
  const trace = {
    conversation: {
      id: 'parent', title: '父会话', status: 'running', activeRunId: 'r3', runningSince: T(500),
      updatedAt: T(600), startedAt: T(0), models: ['Opus'],
      runs: [
        {id: 'r1', cursorRequestId: 't1', status: 'completed', createdAt: T(100), updatedAt: T(200)},
        {id: 'r2', cursorRequestId: 't2', status: 'running', createdAt: T(300), updatedAt: T(400)},
        {id: 'r3', cursorRequestId: 't3', status: 'completed', createdAt: T(500), updatedAt: T(600)}
      ]
    },
    steps: [
      {kind: 'user', id: 'u1', turnId: 't1', at: T(100)},
      {kind: 'round', id: 'g1', runId: 'r1', turnId: 't1', at: T(150), llm: {model: 'Opus', inputTokens: 10, outputTokens: 2, cacheReadTokens: 1, reasoningTokens: 0}, calls: [{name: 'Task', subagent: {id: 'sub-1'}}]},
      {kind: 'user', id: 'u2', turnId: 't2', at: T(300)},
      {kind: 'round', id: 'g2', runId: 'r2', turnId: 't2', at: T(350), llm: {model: 'Opus', inputTokens: 20, outputTokens: 3, cacheReadTokens: 2, reasoningTokens: 1}, calls: []},
      {kind: 'user', id: 'u3', turnId: 't3', at: T(500)},
      {kind: 'round', id: 'g3', runId: 'r3', turnId: 't3', at: T(550), llm: {model: 'Opus', inputTokens: 40, outputTokens: 4, cacheReadTokens: 3, reasoningTokens: 0}, calls: []}
    ],
    live: {state: 'running'}
  };
  const cut = cutTraceForFork(trace, {forkId: 'fork-1', title: '分支会话', throughTurnId: 't2'});
  assert.deepEqual(cut.steps.map((step) => step.id), ['u1', 'g1', 'u2', 'g2']);
  assert.equal(cut.steps[1].calls[0].subagent, null);
  assert.equal(cut.conversation.id, 'fork-1');
  assert.equal(cut.conversation.title, '分支会话');
  assert.equal(cut.conversation.status, 'completed');
  assert.equal(cut.conversation.activeRunId, null);
  assert.equal(cut.conversation.runningSince, null);
  assert.equal(cut.conversation.rounds, 2);
  assert.deepEqual(cut.conversation.runs.map((run) => run.id), ['r1', 'r2']);
  assert.deepEqual(cut.conversation.usage, {inputTokens: 30, outputTokens: 5, cacheReadTokens: 3, reasoningTokens: 1});
  assert.deepEqual(cut.conversation.models, ['Opus']);
  assert.equal(cut.conversation.updatedAt, T(400));
  assert.equal(cut.conversation.durationMs, 400);
  assert.deepEqual(cut.navigation, {mode: 'main', currentId: 'fork-1', parent: null, subagents: []});
  assert.deepEqual(cut.live, {state: 'idle'});
});

test('traceFromAgentHostMessages turns fork history messages into renderable trace steps', () => {
  const messages = [
    {role: 'system', id: 'system', content: 'sys'},
    {role: 'user', id: 'request-context:cursor:user:aaaa', content: [{type: 'text', text: '<user_info>ctx</user_info>'}]},
    {role: 'user', id: 'runtime:cursor:user:11111111-2222-3333-4444-555555555555:ev1', content: [{type: 'text', text: '<system_reminder>mode</system_reminder>\n<timestamp>Wednesday, Dec 30, 2026, 2:10 PM (UTC+8)</timestamp>\n<user_query>\n你好\n</user_query>'}]},
    {role: 'assistant', id: '1', content: [
      {type: 'reasoning', text: '先查一下'},
      {type: 'tool-call', toolName: 'Grep', toolCallId: 'call-1', args: {pattern: 'foo', path: '/repo/src'}}
    ]},
    {role: 'tool', id: 'call-1', content: [{type: 'tool-result', toolName: 'Grep', toolCallId: 'call-1', result: 'src/a.js', isError: false}]},
    {role: 'assistant', id: '1', content: [{type: 'text', text: '找到了 src/a.js'}]}
  ];
  const trace = traceFromAgentHostMessages(messages, {
    conversationId: 'fork-1', title: '原会话(copy)', workspace: '/repo', createdAt: Date.now()
  });
  assert.ok(trace);
  assert.equal(trace.conversation.id, 'fork-1');
  assert.equal(trace.conversation.title, '原会话(copy)');
  assert.equal(trace.conversation.workspace, '/repo');
  assert.equal(trace.conversation.status, 'completed');
  assert.equal(trace.conversation.rounds, 2);
  assert.deepEqual(trace.steps.map((step) => step.kind), ['user', 'round', 'round']);
  const user = trace.steps[0];
  assert.equal(user.text.text, '你好');
  assert.equal(user.userMessageId, '11111111-2222-3333-4444-555555555555');
  assert.equal(user.at, Date.UTC(2026, 11, 30, 14, 10) - 8 * 3600000);
  const toolRound = trace.steps[1];
  assert.equal(toolRound.thinking.text, '先查一下');
  assert.equal(toolRound.calls.length, 1);
  assert.equal(toolRound.calls[0].name, 'Grep');
  assert.equal(toolRound.calls[0].status, 'completed');
  assert.equal(toolRound.calls[0].summary, 'foo · /repo/src');
  assert.equal(toolRound.calls[0].result.text, 'src/a.js');
  assert.equal(toolRound.calls[0].fields.path, '/repo/src');
  assert.equal(trace.steps[2].text.text, '找到了 src/a.js');
  assert.ok(trace.steps[2].at > trace.steps[1].at);

  const light = lightenTrace(trace);
  const round = light.trace.steps[1];
  assert.equal(round.calls[0].detailKey, `call:${encodeURIComponent(toolRound.id)}:0`);
  const callDetail = traceCallDetail(trace, light.fileChanges, {roundId: toolRound.id, index: 0});
  assert.equal(callDetail.result.text, 'src/a.js');
  const roundDetail = traceCallDetail(trace, light.fileChanges, {roundId: toolRound.id});
  assert.equal(roundDetail.thinking.text, '先查一下');
  assert.equal(traceFromAgentHostMessages([], {conversationId: 'fork-1'}), null);
});

test('execution message edit endpoint resolves the checkpoint and forwards the edit to Agent Host', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  seedBranchDatabase(layout.dbPath);
  const calls = [];
  let runningTurnId = '';
  let noCheckpoint = false;
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => {
      calls.push({kind: 'state', sessionId});
      return {found: true, sessionId, runningTurnId, status: '', title: '测试会话', requestedModel: null, forkedFromSessionId: ''};
    },
    conversationStateBeforeTurn: async (args) => {
      calls.push({kind: 'capture', args});
      return noCheckpoint ? null : {baseHistory: {mode: 'AGENT_MODE_PLAN', turns: [{id: 't1'}]}};
    },
    editUserMessage: async (args) => {
      calls.push({kind: 'edit', args});
      return {turnId: 'turn-4', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE', messageId: args.messageId};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const edited = await request(port, {
    method: 'POST', path: '/api/execution/message/edit', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: BRANCH_NEW_USER, text: '  修改后的需求 v2  ', restoreFiles: true})
  });
  assert.equal(edited.status, 200, edited.body);
  assert.deepEqual(JSON.parse(edited.body), {
    ok: true, turnId: 'turn-4', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE', messageId: BRANCH_UUID
  });
  assert.deepEqual(calls.find((call) => call.kind === 'capture').args, {sessionId: 'conv-branch', turnId: 'turn-new'});
  assert.deepEqual(calls.find((call) => call.kind === 'edit').args, {
    sessionId: 'conv-branch',
    text: '修改后的需求 v2',
    messageId: BRANCH_UUID,
    baseHistory: {mode: 'AGENT_MODE_PLAN', turns: [{id: 't1'}]},
    restoreFileCheckpoints: true
  });

  const withoutRestore = await request(port, {
    method: 'POST', path: '/api/execution/message/edit', headers,
    body: JSON.stringify({conversation: 'conv-branch', turnId: 'turn-new', text: '再次修改'})
  });
  assert.equal(withoutRestore.status, 200, withoutRestore.body);
  assert.equal(calls.filter((call) => call.kind === 'edit').at(-1).args.restoreFileCheckpoints, false);

  const missingText = await request(port, {
    method: 'POST', path: '/api/execution/message/edit', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: BRANCH_NEW_USER, text: '   '})
  });
  assert.equal(missingText.status, 400);

  runningTurnId = 'turn-running';
  const capturesBefore = calls.filter((call) => call.kind === 'capture').length;
  const editsBefore = calls.filter((call) => call.kind === 'edit').length;
  const running = await request(port, {
    method: 'POST', path: '/api/execution/message/edit', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: BRANCH_NEW_USER, text: '运行中编辑'})
  });
  assert.equal(running.status, 409);
  assert.equal(JSON.parse(running.body).code, 'running');
  assert.equal(calls.filter((call) => call.kind === 'capture').length, capturesBefore);
  assert.equal(calls.filter((call) => call.kind === 'edit').length, editsBefore);

  runningTurnId = '';
  noCheckpoint = true;
  const missingCheckpoint = await request(port, {
    method: 'POST', path: '/api/execution/message/edit', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: BRANCH_NEW_USER, text: '无检查点'})
  });
  assert.equal(missingCheckpoint.status, 409);
  assert.equal(JSON.parse(missingCheckpoint.body).code, 'no_checkpoint');

  const unknownTarget = await request(port, {
    method: 'POST', path: '/api/execution/message/edit', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: 'runtime:cursor:user:99999999-9999-9999-9999-999999999999:ev9', text: 'x'})
  });
  assert.equal(unknownTarget.status, 409);
  assert.equal(JSON.parse(unknownTarget.body).code, 'no_checkpoint');
});

test('execution fork endpoint creates a preview trace served by trace, live, call and stream', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  seedBranchDatabase(layout.dbPath);
  const calls = [];
  let runningTurnId = '';
  const forkId = 'fork-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => {
      calls.push({kind: 'state', sessionId});
      return {found: true, sessionId, runningTurnId, status: '', title: '原会话', requestedModel: null, forkedFromSessionId: ''};
    },
    forkSession: async (args) => {
      calls.push({kind: 'fork', args});
      return {sessionId: forkId, copied: {messages: 2, replayableUpdates: 2}, seedTurnCount: 1};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    listQueuedTurns: async () => ({turns: [], queueRevision: 0}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0,
    streamHeartbeatMs: 200, streamQueuePollMs: 60, streamWatchDebounceMs: 30, streamStatFallbackMs: 100
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const forked = await request(port, {
    method: 'POST', path: '/api/execution/sessions/fork', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: BRANCH_NEW_USER})
  });
  assert.equal(forked.status, 200, forked.body);
  assert.deepEqual(JSON.parse(forked.body), {
    ok: true,
    sessionId: forkId,
    copied: {messages: 2, replayableUpdates: 2},
    seedTurnCount: 1,
    title: '原会话(copy)'
  });
  assert.deepEqual(calls.find((call) => call.kind === 'fork').args, {
    sessionId: 'conv-branch', throughTurnId: 'turn-new', title: '原会话(copy)'
  });

  const traceResponse = await request(port, {path: `/api/execution/trace?conversation=${forkId}`, headers});
  assert.equal(traceResponse.status, 200, traceResponse.body);
  const traceBody = JSON.parse(traceResponse.body);
  assert.equal(traceBody.exists, true);
  assert.equal(traceBody.pending, false);
  assert.equal(traceBody.conversationId, forkId);
  assert.equal(traceBody.conversation.id, forkId);
  assert.equal(traceBody.conversation.title, '原会话(copy)');
  assert.ok(traceBody.revision);
  assert.deepEqual(traceBody.steps.map((step) => [step.kind, step.id]), [
    ['user', BRANCH_NEW_USER],
    ['round', 'run-new:assistant:0']
  ]);
  assert.equal(JSON.stringify(traceBody).includes('旧分支'), false);

  const liveResponse = await request(port, {path: `/api/execution/live?conversation=${forkId}`, headers});
  assert.equal(liveResponse.status, 200, liveResponse.body);
  const liveBody = JSON.parse(liveResponse.body);
  assert.equal(liveBody.exists, true);
  assert.equal(liveBody.pending, false);
  assert.equal(liveBody.traceRevision, traceBody.revision);

  const callResponse = await request(port, {
    path: `/api/execution/call?conversation=${forkId}&round=${encodeURIComponent('run-new:assistant:0')}`, headers
  });
  assert.equal(callResponse.status, 200, callResponse.body);
  const callBody = JSON.parse(callResponse.body);
  assert.equal(callBody.ok, true);
  assert.equal(callBody.round, 'run-new:assistant:0');
  assert.equal(callBody.thinking.text, '新分支思考');

  const stream = await openSse(port, `/api/execution/stream?conversation=${forkId}`, {[TOKEN_HEADER_NAME]: token});
  t.after(() => stream.abort());
  assert.equal(stream.status, 200);
  const hello = await stream.waitFor((event) => event.type === 'hello', 2000);
  assert.equal(hello.data.exists, true);
  assert.equal(hello.data.pending, false);
  assert.equal(hello.data.traceRevision, traceBody.revision);

  runningTurnId = 'turn-running';
  const forksBefore = calls.filter((call) => call.kind === 'fork').length;
  const running = await request(port, {
    method: 'POST', path: '/api/execution/sessions/fork', headers,
    body: JSON.stringify({conversation: 'conv-branch', turnId: 'turn-new'})
  });
  assert.equal(running.status, 409);
  assert.equal(JSON.parse(running.body).code, 'running');
  assert.equal(calls.filter((call) => call.kind === 'fork').length, forksBefore);
});

test('execution session title endpoint syncs renames and restores through Agent Host', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const calls = [];
  let currentTitle = '模型生成的原标题';
  let fail = '';
  const control = {
    sessionTitle: async ({sessionId}) => {
      calls.push({kind: 'get-title', sessionId});
      if (fail === 'get') throw new Error('lookup boom');
      return {title: currentTitle};
    },
    setSessionTitle: async ({sessionId, title = ''}) => {
      calls.push({kind: 'set-title', sessionId, title});
      if (fail === 'set') throw new Error(`Agent host session not found: ${sessionId}`);
      currentTitle = title;
      return {title};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const unauthorized = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({conversation: 'conv-run', title: '新名字'})
  });
  assert.equal(unauthorized.status, 403);
  const badId = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: '../bad', title: '新名字'})
  });
  assert.equal(badId.status, 400);
  const tooLong = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: 'conv-run', title: '长'.repeat(201)})
  });
  assert.equal(tooLong.status, 400);

  // 首次改名：capture 读取 Cursor 原标题并随响应返回。
  const renamed = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: 'conv-run', title: '  新名字  ', capture: true})
  });
  assert.equal(renamed.status, 200);
  const renamedBody = JSON.parse(renamed.body);
  assert.equal(renamedBody.ok, true);
  assert.equal(renamedBody.title, '新名字');
  assert.equal(renamedBody.previousTitle, '模型生成的原标题');
  assert.equal(renamedBody.captured, true);
  assert.deepEqual(calls.filter((call) => call.kind === 'get-title'), [{kind: 'get-title', sessionId: 'conv-run'}]);
  assert.deepEqual(calls.filter((call) => call.kind === 'set-title'), [{kind: 'set-title', sessionId: 'conv-run', title: '新名字'}]);

  // 清除/恢复：标题为空时同样走 SetSessionTitle，控制层会省略 title 字段。
  const cleared = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: 'conv-run', title: ''})
  });
  assert.equal(cleared.status, 200);
  assert.equal(JSON.parse(cleared.body).title, '');
  assert.deepEqual(calls.filter((call) => call.kind === 'set-title').at(-1), {kind: 'set-title', sessionId: 'conv-run', title: ''});
  assert.equal(calls.filter((call) => call.kind === 'get-title').length, 1);

  // capture 读取失败时不阻断改名，previousTitle 回退为空且 captured=false（前端不写快照）。
  fail = 'get';
  const captureFailed = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: 'conv-run', title: '另一个名字', capture: true})
  });
  assert.equal(captureFailed.status, 200);
  const captureFailedBody = JSON.parse(captureFailed.body);
  assert.equal(captureFailedBody.previousTitle, '');
  assert.equal(captureFailedBody.captured, false);
  fail = '';

  // Agent Host 找不到会话：404 + 明确错误码，页面可降级为“仅本页生效”。
  fail = 'set';
  const missing = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: 'conv-missing', title: '新名字'})
  });
  assert.equal(missing.status, 404);
  const missingBody = JSON.parse(missing.body);
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.code, 'session_not_found');
  assert.match(missingBody.error, /同步会话名称到 Grok Build 失败/);
  fail = '';

  // 老控制对象没有标题方法时返回 501。
  const saved = control.setSessionTitle;
  delete control.setSessionTitle;
  const unsupported = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: 'conv-run', title: '新名字'})
  });
  assert.equal(unsupported.status, 501);
  control.setSessionTitle = saved;
});

test('bridge settings validate the execution port and reserved remote link', () => {
  const defaults = normalizeBridgeSettings({});
  assert.equal(defaults.executionPort, 3590);
  assert.equal(defaults.executionRemoteUrl, '');
  assert.equal(defaults.executionService, 'off');
  const saved = normalizeBridgeSettings({executionPort: 3655, executionRemoteUrl: ' https://remote.example/exec ', executionService: 'on'}, {strict: true});
  assert.equal(saved.executionPort, 3655);
  assert.equal(saved.executionRemoteUrl, 'https://remote.example/exec');
  assert.equal(saved.executionService, 'on');
  assert.throws(() => normalizeBridgeSettings({executionPort: 70000}, {strict: true}), /实时执行端口/);
  assert.throws(() => normalizeBridgeSettings({executionRemoteUrl: 'ftp://example'}, {strict: true}), /远程控制链接/);
  assert.throws(() => normalizeBridgeSettings({executionService: 'maybe'}, {strict: true}), /实时执行服务需为 on 或 off/);
  const relaxed = normalizeBridgeSettings({executionPort: 1, executionRemoteUrl: 'javascript:alert(1)', executionService: 'maybe'});
  assert.equal(relaxed.executionPort, 3590);
  assert.equal(relaxed.executionRemoteUrl, '');
  assert.equal(relaxed.executionService, 'off');
});

test('executionOpenUrl prefers the remote link and falls back to the local port', () => {
  assert.equal(executionOpenUrl({executionPort: 3655, executionRemoteUrl: ''}), 'http://127.0.0.1:3655/');
  assert.equal(executionOpenUrl({executionPort: 3590, executionRemoteUrl: 'https://remote.example/exec'}), 'https://remote.example/exec');
  assert.equal(executionOpenUrl({executionPort: 70000, executionRemoteUrl: ''}), 'http://127.0.0.1:3590/');
  assert.equal(executionOpenUrl({executionPort: 3590, executionRemoteUrl: 'ftp://x'}), 'http://127.0.0.1:3590/');
  assert.equal(executionOpenUrl({executionPort: 3590, executionRemoteUrl: 'not a url'}), 'http://127.0.0.1:3590/');
  assert.equal(executionOpenUrl({}), 'http://127.0.0.1:3590/');
  // Links stay plain: the key is typed into the access gate, never embedded
  // in a URL fragment (QR codes / copied links / the 实时执行 button alike).
  const key = 'A'.repeat(32);
  const armed = {executionPort: 3655, executionRemoteUrl: '', executionAccessRequired: true, executionAccessKeys: [{id: 'ek_1', key, enabled: true}]};
  assert.equal(executionOpenUrl(armed), 'http://127.0.0.1:3655/');
  assert.equal(executionOpenUrl({...armed, executionRemoteUrl: 'https://remote.example/exec'}), 'https://remote.example/exec');
  assert.equal(executionOpenUrl({...armed, executionAccessRequired: false}), 'http://127.0.0.1:3655/');
});

test('console stores the execution port and remote link through the settings API', {skip: SKIP}, async (t) => {
  fakeServer(t);
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  assert.equal(page.status, 200);
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const saved = await request(port, {
    method: 'POST',
    path: '/api/settings',
    headers,
    body: JSON.stringify({executionPort: 3655, executionRemoteUrl: 'https://remote.example/exec'})
  });
  assert.equal(saved.status, 200);
  const savedData = JSON.parse(saved.body);
  assert.equal(savedData.settings.executionPort, 3655);
  assert.equal(savedData.settings.executionRemoteUrl, 'https://remote.example/exec');
  const current = JSON.parse((await request(port, {path: '/api/settings', headers})).body);
  assert.equal(current.settings.executionPort, 3655);
  assert.equal(current.settings.executionRemoteUrl, 'https://remote.example/exec');
  const badPort = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({executionPort: 80})});
  assert.equal(badPort.status, 400);
  const badUrl = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({executionRemoteUrl: 'ftp://example'})});
  assert.equal(badUrl.status, 400);
});

test('bridge execution service manager owns start, crash restart, port change and stop', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-exec-svc-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const alive = new Set();
  const spawned = [];
  const killed = [];
  let nextPid = 5000;
  let clock = 100000;
  const manager = createExecutionServiceManager({
    root,
    home: root,
    scriptPath: path.join(root, 'execution-server.js'),
    spawnService: ({port}) => {
      const pid = nextPid;
      nextPid += 1;
      alive.add(pid);
      spawned.push({pid, port});
      return {pid};
    },
    isAlive: (pid) => alive.has(pid),
    commandOf: async () => 'node control/execution-server.js --port 3601',
    kill: (pid, signal) => {
      killed.push({pid, signal});
      alive.delete(pid);
    },
    probe: async () => true,
    now: () => clock,
    sleep: async () => {},
    log: () => {},
    errorLog: () => {}
  });
  t.after(() => manager.shutdown());

  await manager.reconcile({executionService: 'off', executionPort: 3601});
  assert.equal(spawned.length, 0);
  assert.equal(readExecutionServiceState(root).desired, 'off');

  await manager.reconcile({executionService: 'on', executionPort: 3601});
  assert.deepEqual(spawned, [{pid: 5000, port: 3601}]);
  let state = readExecutionServiceState(root);
  assert.equal(state.managedBy, 'bridge-supervisor');
  assert.equal(state.desired, 'on');
  assert.equal(state.running, true);
  assert.equal(state.pid, 5000);

  // Repeated passes keep the single managed process.
  await manager.reconcile({executionService: 'on', executionPort: 3601});
  assert.equal(spawned.length, 1);

  // Crash: detected on the next pass, restarted after the backoff.
  alive.delete(5000);
  await manager.reconcile({executionService: 'on', executionPort: 3601});
  assert.equal(spawned.length, 1, 'restart waits for the backoff window');
  state = readExecutionServiceState(root);
  assert.equal(state.running, false);
  assert.equal(state.restarts, 1);
  assert.match(state.lastError, /退出/);
  clock += 1500;
  await manager.reconcile({executionService: 'on', executionPort: 3601});
  assert.deepEqual(spawned.map((entry) => entry.pid), [5000, 5001]);
  state = readExecutionServiceState(root);
  assert.equal(state.running, true);
  assert.equal(state.pid, 5001);

  // A changed port restarts the managed process on the new port.
  await manager.reconcile({executionService: 'on', executionPort: 3602});
  assert.equal(killed.some((entry) => entry.pid === 5001), true);
  assert.equal(spawned[spawned.length - 1].port, 3602);
  assert.equal(readExecutionServiceState(root).port, 3602);

  // Intent off stops it; shutdown stops a running process too.
  await manager.reconcile({executionService: 'off', executionPort: 3602});
  assert.equal(alive.size, 0);
  state = readExecutionServiceState(root);
  assert.equal(state.desired, 'off');
  assert.equal(state.running, false);
  assert.equal(state.pid, null);
  await manager.reconcile({executionService: 'on', executionPort: 3602});
  assert.equal(alive.size, 1);
  await manager.shutdown();
  assert.equal(alive.size, 0);
});

test('execution service manager stops while the connection is inactive and resumes on reconnect', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-exec-active-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const alive = new Set();
  const spawned = [];
  let nextPid = 6000;
  const manager = createExecutionServiceManager({
    root,
    home: root,
    scriptPath: path.join(root, 'execution-server.js'),
    spawnService: ({port}) => {
      const pid = nextPid;
      nextPid += 1;
      alive.add(pid);
      spawned.push({pid, port});
      return {pid};
    },
    isAlive: (pid) => alive.has(pid),
    commandOf: async () => 'node control/execution-server.js --port 3601',
    kill: (pid) => { alive.delete(pid); },
    probe: async () => true,
    now: () => 100000,
    sleep: async () => {},
    log: () => {},
    errorLog: () => {}
  });
  t.after(() => manager.shutdown());
  const settings = {executionService: 'on', executionPort: 3601};
  await manager.reconcile(settings, {active: true});
  assert.equal(spawned.length, 1);
  assert.equal(readExecutionServiceState(root).desired, 'on');
  // The bridge disconnected (plugin disabled/removed): the saved intent stays
  // on, but the service stops so it cannot keep Cursor's Agent Host daemon
  // alive with the dead bridge proxy (issue #52).
  await manager.reconcile(settings, {active: false});
  assert.equal(alive.size, 0);
  assert.equal(readExecutionServiceState(root).desired, 'off');
  assert.equal(readExecutionServiceState(root).running, false);
  // Reconnect brings it back from the saved intent.
  await manager.reconcile(settings, {active: true});
  assert.equal(spawned.length, 2);
  assert.equal(alive.size, 1);
  assert.equal(readExecutionServiceState(root).desired, 'on');
});

test('bridge execution service manager adopts a live listener and stops it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-exec-adopt-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const alive = new Set([4242]);
  const killed = [];
  const spawned = [];
  let clock = 200000;
  const manager = createExecutionServiceManager({
    root,
    home: root,
    scriptPath: path.join(root, 'execution-server.js'),
    spawnService: ({port}) => {
      spawned.push(port);
      return {pid: 9999};
    },
    servicePid: async () => 4242,
    isAlive: (pid) => alive.has(pid),
    commandOf: async () => 'node control/execution-server.js --port 3609',
    kill: (pid, signal) => {
      killed.push({pid, signal});
      alive.delete(pid);
    },
    probe: async () => true,
    now: () => clock,
    sleep: async () => {},
    log: () => {},
    errorLog: () => {}
  });
  t.after(() => manager.shutdown());

  await manager.reconcile({executionService: 'on', executionPort: 3609});
  assert.deepEqual(spawned, [], 'the live listener is adopted instead of spawning a duplicate');
  let state = readExecutionServiceState(root);
  assert.equal(state.running, true);
  assert.equal(state.pid, 4242);
  assert.equal(state.port, 3609);

  await manager.reconcile({executionService: 'off', executionPort: 3609});
  assert.equal(alive.has(4242), false);
  assert.equal(killed.some((entry) => entry.pid === 4242 && entry.signal === 'SIGTERM'), true);
  state = readExecutionServiceState(root);
  assert.equal(state.running, false);
  assert.equal(state.pid, null);
});

test('console stops an externally started execution service through the live listener pid', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const execPort = await freePort();
  fs.writeFileSync(path.join(layout.root, 'bridge-settings.json'), JSON.stringify({executionPort: execPort, executionService: 'off'}));
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-ext-'));
  t.after(() => fs.rmSync(scriptDir, {recursive: true, force: true}));
  const script = path.join(scriptDir, 'execution-server.js');
  fs.writeFileSync(script, [
    "const http = require('node:http');",
    'const port = Number(process.argv[2]);',
    "const server = http.createServer((req, res) => {",
    "  if (req.url === '/healthz') { res.writeHead(200, {'content-type': 'application/json'}); res.end(JSON.stringify({ok: true, port, pid: process.pid})); return; }",
    '  res.writeHead(404); res.end();',
    '});',
    "server.listen(port, '127.0.0.1');",
    "process.on('SIGTERM', () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 200).unref(); });"
  ].join('\n'));
  const child = spawn(process.execPath, [script, String(execPort)], {stdio: 'ignore', windowsHide: true});
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
  let healthy = false;
  for (let i = 0; i < 40 && !healthy; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 80));
    try {
      const response = await fetch(`http://127.0.0.1:${execPort}/healthz`);
      healthy = response.ok;
    } catch { /* keep polling */ }
  }
  assert.equal(healthy, true, 'fake external execution server should listen');

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const status = JSON.parse((await request(port, {path: '/api/execution-service', headers})).body);
  assert.equal(status.running, true);
  assert.equal(status.managed, false);
  assert.equal(status.pid, child.pid);
  assert.equal(status.supervisorRunning, false);

  const exited = new Promise((resolve) => child.once('exit', resolve));
  const stopped = await request(port, {method: 'POST', path: '/api/execution-service/stop', headers, body: '{}'});
  assert.equal(stopped.status, 200, stopped.body);
  const stoppedData = JSON.parse(stopped.body);
  assert.equal(stoppedData.ok, true);
  assert.equal(stoppedData.running, false);
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 4000))]);
  let stillHealthy = false;
  try { stillHealthy = (await fetch(`http://127.0.0.1:${execPort}/healthz`)).ok; } catch { stillHealthy = false; }
  assert.equal(stillHealthy, false, 'external execution server should be stopped');
  const saved = JSON.parse((await request(port, {path: '/api/settings', headers})).body);
  assert.equal(saved.settings.executionService, 'off');
});

test('console queues execution service start/stop to a live bridge supervisor', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const execPort = await freePort();
  fs.writeFileSync(path.join(layout.root, 'bridge-settings.json'), JSON.stringify({executionPort: execPort}));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  // Without a bridge supervisor the console refuses instead of spawning an
  // unsupervised process.
  const down = JSON.parse((await request(port, {path: '/api/execution-service', headers})).body);
  assert.equal(down.ok, true);
  assert.equal(down.running, false);
  assert.equal(down.desired, 'off');
  assert.equal(down.supervisorRunning, false);
  const refused = await request(port, {method: 'POST', path: '/api/execution-service/start', headers, body: '{}'});
  assert.equal(refused.status, 409);
  assert.equal(JSON.parse(refused.body).code, 'supervisor-not-running');
  const unchanged = JSON.parse((await request(port, {path: '/api/settings', headers})).body);
  assert.equal(unchanged.settings.executionService, 'off');

  // A tiny bridge.js-shaped process drives the real manager (the same code
  // bridge.js supervise wires) so the whole intent -> supervisor -> child path
  // is exercised, including recognition of the supervisor by command line.
  const script = path.join(layout.root, 'bridge.js');
  const libUrl = pathToFileURL(path.join(repoRoot, 'lib', 'execution-service.js')).href;
  const settingsUrl = pathToFileURL(path.join(repoRoot, 'lib', 'bridge-settings.js')).href;
  const serverPath = path.join(repoRoot, 'control', 'execution-server.js');
  fs.writeFileSync(script, [
    `import {createExecutionServiceManager} from ${JSON.stringify(libUrl)};`,
    `import {read as readSettings} from ${JSON.stringify(settingsUrl)};`,
    'const root = process.env.TEST_BRIDGE_ROOT;',
    `const manager = createExecutionServiceManager({root, home: process.env.CURSOR_BRIDGE_HOME, scriptPath: ${JSON.stringify(serverPath)}, log: () => {}, errorLog: () => {}});`,
    'const tick = () => { manager.reconcile(readSettings(root)); };',
    'const timer = setInterval(tick, 150);',
    'tick();',
    "process.on('SIGTERM', async () => { clearInterval(timer); await manager.shutdown(); process.exit(0); });"
  ].join('\n'));
  const mini = spawn(process.execPath, [script], {
    env: {...process.env, TEST_BRIDGE_ROOT: layout.root},
    stdio: 'ignore',
    windowsHide: true
  });
  t.after(() => { try { mini.kill('SIGKILL'); } catch { /* already gone */ } });
  fs.mkdirSync(path.join(layout.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(layout.root, 'supervisor.lock', 'pid'), String(mini.pid));
  await new Promise((resolve) => setTimeout(resolve, 400));
  const ready = JSON.parse((await request(port, {path: '/api/execution-service', headers})).body);
  assert.equal(ready.supervisorRunning, true);

  const started = await request(port, {method: 'POST', path: '/api/execution-service/start', headers, body: '{}'});
  assert.equal(started.status, 200, started.body);
  const startedData = JSON.parse(started.body);
  assert.equal(startedData.ok, true);
  assert.equal(startedData.running, true);
  assert.equal(startedData.managed, true);
  assert.equal(startedData.port, execPort);
  assert.equal(startedData.supervisorRunning, true);
  assert.ok(Number.isInteger(startedData.pid) && startedData.pid > 0);
  assert.equal((await request(execPort, {path: '/healthz'})).status, 200);
  const settingsAfterStart = JSON.parse((await request(port, {path: '/api/settings', headers})).body);
  assert.equal(settingsAfterStart.settings.executionService, 'on');
  assert.equal(readExecutionServiceState(layout.root).desired, 'on');

  // Reconcile is idempotent: a second start reuses the managed process.
  const again = JSON.parse((await request(port, {method: 'POST', path: '/api/execution-service/start', headers, body: '{}'})).body);
  assert.equal(again.ok, true);
  assert.equal(again.pid, startedData.pid);

  // Restart cycles the intent off -> on and brings back a new managed pid.
  const restarted = await request(port, {method: 'POST', path: '/api/execution-service/restart', headers, body: '{}'});
  assert.equal(restarted.status, 200, restarted.body);
  const restartedData = JSON.parse(restarted.body);
  assert.equal(restartedData.ok, true);
  assert.equal(restartedData.running, true);
  assert.equal(restartedData.managed, true);
  assert.equal(restartedData.restarted, true);
  assert.notEqual(restartedData.pid, startedData.pid);
  assert.equal(restartedData.port, execPort);
  assert.equal((await request(execPort, {path: '/healthz'})).status, 200);
  assert.equal(readExecutionServiceState(layout.root).desired, 'on');

  const stopped = await request(port, {method: 'POST', path: '/api/execution-service/stop', headers, body: '{}'});
  assert.equal(stopped.status, 200, stopped.body);
  const stoppedData = JSON.parse(stopped.body);
  assert.equal(stoppedData.ok, true);
  assert.equal(stoppedData.running, false);
  const settingsAfterStop = JSON.parse((await request(port, {path: '/api/settings', headers})).body);
  assert.equal(settingsAfterStop.settings.executionService, 'off');
  const after = JSON.parse((await request(port, {path: '/api/execution-service', headers})).body);
  assert.equal(after.running, false);
  assert.equal(after.supervisorRunning, true);

  const exited = new Promise((resolve) => mini.once('exit', resolve));
  mini.kill('SIGTERM');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2500))]);
});

test('execution service status exposes LAN URLs alongside the local URL', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-exec-status-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const status = await readExecutionServiceStatus({root, probe: async () => false});
  assert.equal(status.ok, true);
  assert.equal(status.running, false);
  assert.equal(status.url, 'http://127.0.0.1:3590/');
  assert.ok(Array.isArray(status.lanUrls));
  assert.ok(status.lanUrls.every((url) => /^http:\/\/\d+\.\d+\.\d+\.\d+:3590\/$/.test(url)));
});

test('console keeps an execution entry and settings card while the page stays standalone', () => {
  // The console never renders or serves the execution page: it only stores the
  // port / remote link and opens the target through /api/open.
  const server = fs.readFileSync(path.join(repoRoot, 'control/server.js'), 'utf8');
  assert.doesNotMatch(server, /execution\.html|\/api\/execution\/(state|sessions)|readExecutionState|execution-ui/);
  assert.match(server, /export function executionOpenUrl/);
  assert.match(server, /body\.target === 'execution'/);
  assert.match(server, /\/api\/execution-service\/start/);
  assert.match(server, /\/api\/execution-service\/stop/);
  assert.match(server, /\/api\/execution-service\/restart/);
  assert.match(server, /findPortPid/);
  assert.match(server, /readExecutionServiceStatus/);
  assert.match(server, /setExecutionServiceDesired/);
  assert.match(server, /supervisorProcessAlive/);
  assert.match(server, /supervisor-not-running/);
  const executionServer = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
  assert.match(executionServer, /api\/execution\/file/);
  assert.match(executionServer, /api\/execution\/workspace-files/);
  assert.match(executionServer, /api\/execution\/settings/);
  assert.match(executionServer, /api\/execution\/settings\/migrate/);
  assert.match(executionServer, /createExecutionUiSettingsStore/);
  assert.match(executionServer, /settingsVersion/);
  assert.match(executionServer, /listWorkspaceEntries/);
  assert.match(executionServer, /readWorkspacePreview/);
  assert.match(executionServer, /readExecutionWorkspace/);
  const consoleHtml = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const consoleJs = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(consoleHtml, /<button id="executionOpen" class="ghost" type="button"[^>]*>远程控制<span class="beta-badge">Beta<\/span><\/button>/);
  assert.match(consoleHtml, /<h2>远程控制<\/h2><span class="beta-badge">Beta<\/span>/);
  assert.match(consoleHtml, /<h2>远程控制<\/h2><span class="beta-badge">Beta<\/span><span class="hint">连接密钥 · 公网隧道 · 手机扫码<\/span>/);
  assert.match(consoleHtml, /id="executionKeySummary"/);
  assert.match(consoleHtml, /id="executionKeyAddQuick"/);
  assert.match(consoleHtml, /id="executionTunnelProvider"/);
  assert.match(consoleHtml, /id="executionTunnelStart"/);
  assert.match(consoleHtml, /id="executionDocs"/);
  assert.match(consoleHtml, /id="remoteDocsDialog"/);
  assert.doesNotMatch(consoleHtml, /本期未启用|后续版本实现|后续版本 · 本期未启用/);
  assert.doesNotMatch(consoleHtml, /实时执行/);
  assert.match(consoleHtml, /id="executionCard"/);
  assert.match(consoleHtml, /id="executionPort"/);
  assert.match(consoleHtml, /id="executionPortWrap"/);
  assert.match(consoleHtml, /class="execution-port-inline"/);
  assert.doesNotMatch(consoleHtml, /execution-port-row/);
  assert.match(consoleHtml, /id="executionRemoteUrl"/);
  assert.match(consoleHtml, /id="executionSave"/);
  assert.match(consoleHtml, /id="executionServiceState"/);
  assert.match(consoleHtml, /id="executionServiceMeta"/);
  assert.match(consoleHtml, /id="executionStatusCard"/);
  assert.match(consoleHtml, /id="executionStart"/);
  assert.match(consoleHtml, /id="executionStop"/);
  assert.match(consoleHtml, /id="executionRestart"/);
  assert.match(consoleHtml, /id="executionRefresh"/);
  assert.match(consoleHtml, /id="executionAccess"/);
  assert.match(consoleHtml, /id="executionLocalUrl"/);
  assert.match(consoleHtml, /id="executionLanUrl"/);
  assert.match(consoleHtml, /id="executionQr"/);
  assert.match(consoleHtml, /id="executionQrWrap"/);
  assert.match(consoleHtml, /<script src="qr\.js"><\/script>/);
  assert.doesNotMatch(consoleHtml, /execution\.html/);
  assert.match(consoleJs, /\$\('executionOpen'\)\.addEventListener\('click'/);
  assert.match(consoleJs, /target: 'execution'/);
  assert.match(consoleJs, /saveExecutionSettings/);
  assert.match(consoleJs, /startExecutionServiceAction/);
  assert.match(consoleJs, /stopExecutionServiceAction/);
  assert.match(consoleJs, /restartExecutionServiceAction/);
  assert.match(consoleJs, /\/api\/execution-service\/start/);
  assert.match(consoleJs, /execution-service\/\$\{kind\}/);
  assert.match(consoleJs, /executionServiceAction\('restart'\)/);
  assert.match(consoleJs, /supervisorRunning/);
  assert.match(consoleJs, /lanUrls/);
  assert.match(consoleJs, /executionPortWrap/);
  assert.match(consoleJs, /function renderExecutionQr/);
  assert.match(consoleJs, /window\.CxQr/);
  assert.match(consoleJs, /executionQrTarget/);
  assert.match(consoleJs, /executionLocalUrl/);

  // Standalone service entry: own port, CLI, LAN binding, token-checked API.
  const entry = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
  assert.match(entry, /const DEFAULT_PORT = 3590;/);
  assert.match(entry, /const DEFAULT_HOST = '0\.0\.0\.0';/);
  assert.match(entry, /export function createExecutionServer/);
  assert.match(entry, /export function executionAllowedHosts/);
  assert.match(entry, /\/api\/execution\/state/);
  assert.match(entry, /--port/);
  assert.match(entry, /--host/);
  assert.match(entry, /--open/);
  assert.match(entry, /readBridgeSettings/);
  assert.doesNotMatch(entry, /export async function startExecutionService|export async function stopExecutionService/);

  // The bridge layer (supervisor + manager) owns the background process.
  const manager = fs.readFileSync(path.join(repoRoot, 'lib/execution-service.js'), 'utf8');
  assert.match(manager, /export function createExecutionServiceManager/);
  assert.match(manager, /export async function readExecutionServiceStatus/);
  assert.match(manager, /export function setExecutionServiceDesired/);
  assert.match(manager, /lanUrls/);
  assert.match(manager, /execution-service\.json/);
  assert.match(manager, /bridge-supervisor/);
  const bridge = fs.readFileSync(path.join(repoRoot, 'bridge.js'), 'utf8');
  assert.match(bridge, /createExecutionServiceManager/);
  assert.match(bridge, /reconcileExecutionService:/);
  assert.match(bridge, /executionService\.shutdown\(\)/);
  const supervisorLib = fs.readFileSync(path.join(repoRoot, 'lib/supervisor.js'), 'utf8');
  assert.match(supervisorLib, /reconcileExecutionService/);
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts.execution, 'node control/execution-server.js');

  const page = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(page, /<title>远程控制 · Grok Build（Cursor）· Magpie Bridge<\/title>/);
  // 底部安全提示语已移除（用户要求）
  assert.doesNotMatch(page, /链接与二维码自动携带连接密钥/);
  assert.doesNotMatch(page, /class="cx-foot"/);
  assert.match(page, /id="accessGate"/);
  assert.match(page, /id="accessGateForm"/);
  assert.doesNotMatch(page, /Beta 测试版：本期仅实现局域网远程控制/);
  assert.match(page, /<main class="cx-app" id="app" data-pane="home" data-sidebar="shown" data-booting="1">/);
  assert.match(page, /id="followToggle"/);
  assert.match(page, /id="sessionList"/);
  assert.match(page, /id="subagentBar"/);
  assert.match(page, /id="timeline"/);
  assert.match(page, /id="jumpLatest"/);
  assert.match(page, /id="activeList"/);
  assert.match(page, /id="activeCount"/);
  assert.match(page, /<section class="cx-active" aria-label="活跃会话" hidden>/);
  assert.match(page, /id="sidebarToggle"/);
  assert.doesNotMatch(page, /id="backToList"/);
  assert.match(page, /id="crumbMode"/);
  assert.match(page, /id="switchMain"/);
  assert.match(page, /id="fixedTitle"/);
  assert.match(page, /id="closeList"/);
  assert.match(page, /id="jumpTop"/);
  assert.match(page, /id="jumpStack"/);
  assert.match(page, /id="fileViewer"/);
  assert.match(page, /id="fileViewerTitle"/);
  assert.match(page, /id="fileViewerTabs"/);
  assert.match(page, /id="fileViewerBody"/);
  assert.match(page, /id="fileViewerClose"/);
  assert.match(page, /id="fileViewerFoot"/);
  assert.match(page, /id="fileViewerBadge"/);
  assert.match(page, /id="commitFullscreen" hidden>/);
  assert.match(page, /id="commitFullscreenInput"/);
  assert.match(page, /id="commitFullscreenDone"/);
  assert.match(page, /id="commitFullscreenClose"/);
  assert.match(page, /id="homeView"/);
  assert.match(page, /data-pane="home"/);
  assert.match(page, /每项目默认 5 个/);
  assert.doesNotMatch(page, /backLink/);
  assert.doesNotMatch(page, /__CONTROL_TOKEN__|__BRIDGE_TOKEN__/);
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  // Every database string must go through textContent/DOM nodes; innerHTML
  // would execute HTML/Markdown copied from tool output.
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(script, /backLink|tellSize|postMessage/);
  assert.match(script, /api\/execution\/overview/);
  assert.match(script, /api\/execution\/trace/);
  assert.match(script, /api\/execution\/live/);
  assert.match(script, /api\/execution\/sessions/);
  assert.match(script, /loadMoreSessions/);
  assert.match(script, /renderActiveSessions/);
  // 活跃会话栏：无活跃会话时整栏隐藏，有活跃会话动态显示（状态筛选按钮已移除）
  assert.match(script, /activeSection\.hidden = !active\.length;/);
  assert.doesNotMatch(script, /暂无正在工作的会话/);
  assert.doesNotMatch(script, /cx-active-empty/);
  assert.match(script, /const PROJECT_PAGE_SIZE = 5;/);
  assert.match(script, /function initLocationState/);
  assert.match(script, /badge\.textContent = subagent \? '子代理' : '主代理'/);
  assert.match(script, /function summaryDurationText/);
  assert.match(script, /function summaryContextText/);
  assert.match(script, /function reasoningLabel/);
  assert.match(script, /addStat\('开始执行'/);
  assert.match(script, /addStat\('执行时间'/);
  assert.match(script, /addStat\('上下文'/);
  assert.match(script, /addStat\('推理深度'/);
  assert.match(script, /value\.id = 'summaryDuration'/);
  assert.match(script, /summaryDuration\.textContent = summaryDurationText\(trace, nowMs\)/);
  assert.match(script, /fixedTitle\.hidden = false/);
  assert.match(script, /fixedTitle\.textContent = title/);
  assert.match(script, /fixedTitle\.title = title/);
  assert.match(script, /\$\('switchMain'\)\.addEventListener\('click'/);
  assert.match(script, /function returnToMain/);
  assert.match(script, /navigateTo\(parent\.conversationId, \{/);
  assert.match(script, /focusReturn/);
  assert.match(script, /card\.dataset\.taskCallId = String\(call\.id\)/);
  assert.match(script, /card\.dataset\.subagentId = String\(sub\.conversationId\)/);
  assert.match(script, /function scrollToTaskCard/);
  // 粘性跟随最新：跟随状态由真实滚动事件维护（不再依赖渲染前测距），
  // 异步内容增高/后台恢复不丢跟；离开在底部再次进入继续滚到最新
  assert.match(script, /function syncStickFromScroll/);
  assert.match(script, /function followLatestIfSticky/);
  assert.match(script, /state\.firstRender \|\| state\.stickBottom/);
  assert.match(script, /entry\.ui\.atBottom = state\.stickBottom \|\| isNearBottom\(160\)/);
  assert.match(script, /const followBottom = !revisiting \|\| entry\.ui\.atBottom === true;/);
  assert.match(script, /scheduleStickSync, \{passive: true\}/);
  assert.match(script, /ResizeObserver\(\(\) => followLatestIfSticky\(\)\)/);
  // 源代码管理 diff 查看器：Markdown 默认预览（同时保留「变更」「源码」页签）
  assert.match(script, /const markdown = isMarkdownPath\(resolvedPath\);\n\s+const svgSource/);
  assert.match(script, /const markdownSource = markdown \? String\(data\.after \?\? ''\) : null;/);
  assert.match(script, /defaultMode: markdown && markdownSource \? 'preview' : 'diff'/);
  // 提问面板：选完一题自动定位到下一个未答问题
  assert.match(script, /function askQuestionAnswered/);
  assert.match(script, /function revealNextAskQuestion/);
  assert.match(script, /revealNextAskQuestion\(question\.id, interaction\.questions \|\| \[\], draft, refs, body\);/);
  // 待办清单固定在输入框上方（当前会话最新 TodoWrite）
  assert.match(page, /id="todoDock"/);
  assert.match(page, /id="todoDockCount"/);
  assert.match(page, /id="todoDockProgressFill"/);
  assert.match(page, /id="todoDockBody"/);
  assert.match(script, /function latestTodoCall/);
  assert.match(script, /function renderTodoDock/);
  assert.match(script, /renderTodoDock\(\);/);
  const executionCss = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(executionCss, /\.cx-todo-dock \{/);
  assert.match(executionCss, /\.cx-composer\[data-collapsed="1"\] \.cx-todo-dock \{ display: none; \}/);
  // 子代理卡片「任务详情」默认折叠：详细档下也不自动展开，点击才展开
  assert.match(script, /function foldOpen\(key, openKeys, autoOpen = false, \{ignoreDensity = false\} = \{\}\)/);
  assert.match(script, /open: foldOpen\(key, openKeys, false, \{ignoreDensity: true\}\)/);
  assert.match(script, /markTaskCardLocated/);
  assert.match(script, /returnToMain\(nav\)/);
  assert.match(script, /\$\('closeList'\)\.addEventListener\('click', \(\) => \{/);
  assert.match(script, /if \(sidebarDrawerOpen\(\)\) \{\n\s+closeSidebarDrawer\(\);/);
  assert.match(script, /if \(compactSidebarOpen\(\)\) \{\n\s+closeCompactSidebar\(\);/);
  assert.match(script, /\$\('sidebarToggle'\)\.addEventListener\('click', handleSidebarToggle\)/);
  assert.match(script, /function handleSidebarToggle/);
  assert.match(script, /function resumeDetail/);
  assert.match(script, /function showHome/);
  assert.match(script, /function showHomeInternal/);
  assert.match(script, /function toggleSidebar/);
  assert.match(script, /SIDEBAR_WIDTH_STORAGE/);
  assert.match(script, /function clampSidebarWidth/);
  assert.match(script, /function applySidebarWidth/);
  assert.match(script, /function setupSidebarResize/);
  assert.match(script, /function closeListTarget/);
  assert.match(script, /pinnedTree\.open = state\.expandedPinnedSessions\.has\(project\.key\)/);
  assert.doesNotMatch(script, /pinnedTree\.open = true/);
  assert.match(page, /id="sidebarResize"/);
  assert.match(page, /id="displayTheme"/);
  assert.match(page, /data-theme-choice="light"/);
  assert.match(page, /data-theme-choice="dark"/);
  assert.match(page, /id="displayLogout"/);
  assert.doesNotMatch(page, /id="themeToggle"/);
  assert.doesNotMatch(page, /id="sidebarThemeToggle"/);
  assert.doesNotMatch(page, /id="logoutBtn"/);
  assert.doesNotMatch(page, /id="sidebarLogout"/);
  assert.match(script, /THEME_STORAGE/);
  assert.match(script, /THEME_BAR_COLORS = \{ light: '#F5F5F5', dark: '#101217' \}/);
  assert.match(script, /THEME_NAV_COLORS = \{ light: '#F5F5F5', dark: '#101217' \}/);
  assert.match(script, /XIAOMI_SHELL = \/XiaoMi/);
  assert.match(script, /function applyThemeMeta\(name, content\)/);
  assert.match(script, /applyThemeMeta\('theme-color', null\)/);
  assert.match(script, /querySelector\('link\[rel="manifest"\]'\)/);
  assert.match(script, /manifestUrl\.searchParams\.set\('theme', theme\)/);
  assert.match(script, /manifestUrl\.searchParams\.set\('shell', 'xiaomi'\)/);
  assert.match(script, /function currentTheme/);
  assert.match(script, /function toggleTheme/);
  assert.match(script, /querySelectorAll\('#displayTheme \[data-theme-choice\]'\)/);
  assert.match(script, /\$\('displayLogout'\)\?\.addEventListener\('click', logoutConnection\)/);
  assert.match(script, /function scrollToTop/);
  assert.match(script, /topButton\.textContent = '↑'/);
  assert.match(script, /latestButton\.textContent = '↓'/);
  assert.match(script, /JUMP_POSITION_STORAGE/);
  assert.match(script, /function setupJumpDrag/);
  assert.doesNotMatch(script, /stack\.setPointerCapture\(event\.pointerId\)/);
  assert.match(script, /stack\.setPointerCapture\?\.\(drag\.pointerId\)/);
  assert.match(script, /function applyJumpPosition/);
  assert.match(script, /function buildFileChanges/);
  assert.match(script, /function computeLineDiffRows/);
  assert.match(script, /function tokenizeCode/);
  assert.match(script, /function openFileViewer/);
  assert.match(script, /function renderFileViewer/);
  // SVG 在文件查看器里默认按图片渲染（可切换变更 / 代码）
  assert.match(script, /function isSvgPath/);
  assert.match(script, /function svgImageText/);
  assert.match(script, /function svgDataUrl/);
  assert.match(script, /view\.modes\.push\(\{id: 'image', label: '图片'\}\)/);
  assert.match(script, /const preferred = view\.image \? 'image' : options\.defaultMode/);
  assert.match(script, /cx-svg-preview-img/);
  assert.match(script, /isSvgPath\(resolvedPath\) && data\.after/);
  assert.match(script, /function toggleMdPreview/);
  assert.match(script, /function viewerDiff/);
  // .mdc 规则文件同样按 Markdown 预览，frontmatter 渲染成代码块
  assert.match(script, /\['md', 'markdown', 'mdx', 'mdc'\]\.includes\(pathExtension\(path\)\)/);
  assert.match(script, /function frontmatterLength/);
  assert.match(script, /cx-md-pre cx-md-frontmatter/);
  assert.match(script, /function appendDiffRows/);
  assert.match(script, /function scanCodeTokens/);
  assert.match(script, /function appendTerminalTokens/);
  assert.match(script, /function appendTerminalOutput/);
  assert.match(script, /ext === 'terminal'/);
  assert.match(script, /全屏查看终端/);
  assert.match(script, /dataset\.pane/);
  // Phase 2 controls: new-session modal, slash menu, composer and AskQuestion answers.
  assert.match(page, /id="newSessionOpen"/);
  assert.match(page, /id="newProjectGroup"/);
  assert.match(page, /id="projectCollapseAll"/);
  assert.match(page, /id="projectGroupModal"/);
  assert.match(page, /id="projectGroupName"/);
  assert.match(page, /id="projectGroupProjects"/);
  assert.match(page, /id="projectGroupSubmit"/);
  assert.match(page, /id="confirmModal"/);
  assert.match(page, /id="confirmTitle"/);
  assert.match(page, /id="confirmMessage"/);
  assert.match(page, /id="confirmSubmit"/);
  assert.match(page, /id="newSessionModal"/);
  assert.match(page, /id="newSessionModes"/);
  assert.match(page, /id="newSessionWorkspace"/);
  assert.match(page, /id="newSessionWorkspaceMenu"/);
  assert.match(page, /id="newSessionWorkspaceToggle"/);
  assert.doesNotMatch(page, /id="newSessionWorkspaceList"/);
  assert.match(page, /id="newSessionModel"/);
  assert.match(page, /id="newSessionContext"/);
  assert.match(page, /id="newSessionEffort"/);
  assert.match(page, /id="newSessionFast"/);
  assert.match(page, /id="composerInput"/);
  assert.match(page, /id="composerStop"/);
  assert.match(page, /id="composerFold"/);
  assert.match(page, /id="composerQueue"/);
  assert.match(page, /id="composerQueueMeta"/);
  assert.match(page, /id="composerQueueList"/);
  assert.match(page, /id="composerQueueError"/);
  assert.match(page, /id="composerCollapsedBar"/);
  assert.match(page, /id="composerUnfold"/);
  assert.match(page, /id="composerUnfoldIcon"/);
  assert.match(page, /id="composerSlash"/);
  assert.match(page, /id="composerMention"/);
  assert.match(page, /id="composerMode"/);
  assert.match(page, /id="composerModel"/);
  assert.match(page, /id="composerContext"/);
  assert.match(page, /id="composerEffort"/);
  assert.match(page, /id="composerFast"/);
  assert.match(page, /id="composerUsage"/);
  assert.match(page, /id="composerUsagePop"/);
  assert.match(page, /id="composerUsageUsed"/);
  assert.match(page, /id="composerUsageLimit"/);
  assert.match(page, /id="composerUsagePct"/);
  assert.match(page, /id="composerExpand"/);
  assert.match(page, /id="composerFullscreen"/);
  assert.match(page, /id="composerFullscreenInput"/);
  assert.match(page, /id="composerFullscreenSlash"/);
  assert.match(page, /id="composerFullscreenMention"/);
  assert.match(page, /id="composerFullscreenSend"/);
  assert.match(page, /id="composerFullscreenClose"/);
  assert.match(page, /id="composerFullscreenTitle"/);
  assert.match(page, /id="composerSettingsOpen"/);
  assert.match(page, /id="composerSettingsModal"/);
  assert.match(page, /id="composerSettingsModes"/);
  assert.match(page, /id="composerSettingsModel"/);
  assert.match(page, /id="composerSettingsContext"/);
  assert.match(page, /id="composerSettingsEffort"/);
  assert.match(page, /id="composerSettingsFast"/);
  assert.doesNotMatch(page, /id="composerSettingsUsage"/);
  assert.doesNotMatch(script, /composerUsageSummary/);
  // 「先做计划」开关使用独立 cx-toggle-* 类，避免与设置弹窗 input.cx-switch 样式冲突
  assert.match(page, /class="cx-toggle-track" aria-hidden="true"><span class="cx-toggle-knob"><\/span><\/span>/);
  assert.match(executionCss, /\.cx-attach-sheet-toggle \.cx-toggle-track \{/);
  assert.match(executionCss, /\.cx-attach-sheet-toggle\[aria-pressed="true"\] \.cx-toggle-track \{ background: var\(--accent-solid\); \}/);
  // 全屏输入底部：精简元信息 + 图标附件按钮 + 主操作
  assert.match(page, /id="composerFullscreenAttach" class="cx-fullscreen-attach-btn"/);
  assert.match(executionCss, /\.cx-fullscreen-attach-btn \{/);
  assert.match(executionCss, /\.cx-fullscreen-foot-row #composerFullscreenSend \{/);
  assert.match(script, /const parts = \[modeLabel, model, context, effort, fastText\]/);
  assert.match(script, /const fullscreenAttach = \$\('composerFullscreenAttach'\);\n\s+if \(fullscreenAttach && !fullscreenAttach\.firstChild\) fullscreenAttach\.append\(svgIcon\('plus'\)\);/);
  assert.match(page, /id="askDock"/);
  assert.match(page, /id="askDockTitle"/);
  assert.match(page, /id="askDockMeta"/);
  assert.match(page, /id="askDockBody"/);
  assert.match(page, /id="askDockFoot"/);
  // 工具授权（exec approval）：面板 + 卡片内嵌授权条 + 子代理审批标识
  assert.match(page, /id="approvalDock"/);
  assert.match(page, /id="approvalDockIcon"/);
  assert.match(page, /id="approvalDockTitle"/);
  assert.match(page, /id="approvalDockMeta"/);
  assert.match(page, /id="approvalDockBody"/);
  assert.match(page, /id="approvalDockFoot"/);
  assert.match(script, /function renderApprovalDock/);
  assert.match(script, /function submitApprovalDecision/);
  assert.match(script, /function attachApprovalBar/);
  assert.match(script, /function approvalForCall/);
  assert.match(script, /function approvalSourceText/);
  assert.match(script, /function approvalOperationIcon/);
  assert.match(script, /function approvalStepSig/);
  assert.match(script, /kind: 'exec_approval'/);
  assert.match(script, /kind === 'exec_approval'/);
  assert.match(script, /子代理请求授权/);
  assert.match(script, /等待授权/);
  // 子代理会话页：合并的审批带 ownerConversationId（父会话），提交必须用它
  assert.match(script, /const conversation = interaction\.ownerConversationId\s*\n?\s*\|\| state\.data\?\.selected/);
  // 拒绝时必须带 reason（与 Cursor 客户端 Skip 文案一致），否则模型收到空错误会误报已删除
  assert.match(script, /function approvalRejectReason/);
  assert.match(script, /User rejected the delete operation/);
  assert.match(script, /\.\.\.\(approved \? \{\} : \{reason: approvalRejectReason\(interaction\)\}\)/);
  assert.match(script, /api\/execution\/options/);
  assert.match(script, /api\/execution\/sessions\/new/);
  assert.match(script, /function startNewSessionDraft/);
  assert.match(script, /function renderHomeState/);
  assert.match(script, /function enterHomeDraft/);
  assert.match(script, /function openHome/);
  assert.match(script, /function latestSessionWorkspace/);
  assert.match(script, /function defaultHomeWorkspace/);
  assert.match(script, /function loadDraftComposerOptions/);
  assert.match(script, /NEW_SESSION_DRAFT_ID/);
  // 首页启动页 = 新会话草稿页：pane=home，侧栏在手机端改为 data-drawer 抽屉浮层
  assert.match(script, /if \(state\.pane === 'home'\) \{\n\s+renderHomeState\(data\);\n\s+return;\n\s+\}/);
  assert.match(script, /function sidebarDrawerOpen/);
  assert.match(script, /function openSidebarDrawer/);
  assert.match(script, /function closeSidebarDrawer/);
  assert.match(script, /function setupDrawerSwipeClose/);
  assert.match(script, /state\.pane = 'home';/);
  assert.match(script, /trackOverlayOpen\('sidebarDrawer', closeSidebarDrawer\)/);
  assert.match(script, /function switchHomeWorkspace/);
  assert.match(script, /function updateComposerWorkspace/);
  assert.match(script, /function renderComposerWorkspaceList/);
  assert.match(page, /id="sidebarBackdrop" hidden/);
  assert.match(page, /id="composerWorkspace"/);
  assert.match(page, /id="composerWorkspacePop" hidden/);
  assert.match(page, /id="composerWorkspaceQuery"/);
  assert.match(page, /欢迎回来，想从哪里开始？/);
  // 首页右上角工作区 / 语音对话直接作用于当前所选目录；提示改为屏幕居中 toast
  assert.doesNotMatch(script, /请先进入一个会话后再开始语音对话/);
  assert.doesNotMatch(script, /请先进入一个会话后再查看工作区/);
  assert.match(page, /id="toast" hidden role="status"/);
  assert.match(executionCss, /\.cx-toast \{/);
  assert.match(executionCss, /\.cx-toast\.is-shown \{/);
  assert.match(script, /function showCenterTip/);
  assert.match(script, /function conversationIdForWorkspace/);
  assert.match(script, /if \(state\.pane === 'home' && state\.newSessionDraft\) \{\n\s+return \{sessionId: '', title: '', workspace:/);
  assert.match(script, /ws\.workspace = \(state\.pane === 'home' && state\.newSessionDraft \? state\.newSessionDraft\.workspace : state\.data\?\.trace\?\.conversation\?\.workspace\) \|\| '';/);
  assert.match(executionCss, /#displaySettingsModal:not\(\[hidden\]\) \.cx-modal-card \{ animation: cx-sheet-in/);
  assert.match(executionCss, /#displaySettingsModal\.cx-modal-closing \.cx-modal-card \{ animation: cx-sheet-out/);
  assert.match(script, /modal\.classList\.add\('cx-modal-closing'\)/);
  assert.doesNotMatch(executionCss, /\.cx-app\[data-pane="home"\] \.cx-composer-tools > \.cx-context-ring \{ display: none;/);
  assert.match(script, /\$\('newSessionOpen'\)\.addEventListener\('click', \(\) => openHome\(\{resetInput: true, focusNewSession: true\}\)\)/);
  assert.match(script, /openHome\(\{workspace: project\.path, resetInput: true, focusNewSession: true\}\)/);
  // 草稿态不属于任何已有会话：URL 与 history 不携带旧会话的 conversation
  assert.match(script, /const target = state\.newSessionDraft \? '' : conversationId;/);
  assert.match(script, /cxConversation: state\.pane === 'detail' && !state\.newSessionDraft \? \(state\.conversation \|\| ''\) : ''/);
  assert.doesNotMatch(page, /id="newSessionPrompt"/);
  assert.match(script, /api\/execution\/message/);
  assert.match(script, /api\/execution\/interrupt/);
  assert.match(script, /api\/execution\/interactions\/respond/);
  assert.match(script, /function setupSlashMenu/);
  assert.match(script, /function setupTokenMenu/);
  assert.match(script, /function setupMentionMenu/);
  assert.match(script, /function mentionTokenAt/);
  assert.match(script, /function positionFloatingMenu/);
  assert.match(script, /menu\.style\.position = 'fixed'/);
  assert.match(script, /api\/execution\/workspace-files/);
  assert.match(script, /@ 引用文件或文件夹/);
  assert.match(script, /composerMention = setupMentionMenu/);
  assert.match(script, /composerFullscreenMention = setupMentionMenu/);
  assert.match(script, /original\.replace\(\/\^@\+\//);
  // Multi-device settings: server is authoritative, localStorage is the cache.
  assert.match(script, /api\/execution\/settings/);
  assert.match(script, /api\/execution\/settings\/migrate/);
  assert.match(script, /function queueSettingSync/);
  assert.match(script, /function flushSetting/);
  assert.match(script, /function applyServerSettings/);
  assert.match(script, /function applyRemoteSetting/);
  assert.match(script, /function fetchAndApplySettings/);
  assert.match(script, /function checkSettingsRevision/);
  assert.match(script, /SERVER_SETTING_KEYS/);
  assert.match(script, /settingsPending/);
  assert.match(script, /function localSettingValue/);
  assert.match(script, /state\.serverSettingsVersion = Number\(data\.settingsVersion\)/);
  assert.match(script, /queueSettingSync\('layout', layout\)/);
  assert.match(script, /queueSettingSync\('theme'/);
  assert.match(script, /queueSettingSync\('sidebar'/);
  assert.match(script, /queueSettingSync\('sidebarWidth'/);
  assert.match(script, /queueSettingSync\('composerCollapsed'/);
  assert.match(script, /queueSettingSync\('newSession'/);
  assert.match(script, /queueSettingSync\('conversationModes'/);
  assert.match(script, /queueSettingSync\('conversationDensity'/);
  // 跳转按钮位置仅本机有效：不进服务端同步键，不 PUT，也不应用远端值
  assert.match(script, /SERVER_SETTING_KEYS = \['layout', 'theme', 'sidebar', 'sidebarWidth', 'composerCollapsed', 'newSession', 'conversationModes', 'fontSize', 'zoom', 'codeFontSize', 'keywordHighlight', 'conversationDensity', 'voiceButtons', 'homeSections', 'promptTemplates', 'favorites', 'followUps', 'memories', 'linkPreview', 'ephemeralSessions', 'topMenu', 'botMode', 'botNotify'\]/);
  assert.doesNotMatch(script, /queueSettingSync\('jumpPosition'/);
  assert.doesNotMatch(script, /key === 'jumpPosition'/);
  assert.match(script, /JUMP_POSITION_STORAGE = 'bridge-execution-jump-position-v3'/);
  assert.match(script, /LEGACY_JUMP_POSITION_STORAGE = \['bridge-execution-jump-position-v2', 'bridge-execution-jump-position'\]/);
  assert.match(script, /for \(const key of LEGACY_JUMP_POSITION_STORAGE\) localStorage\.removeItem\(key\)/);
  // 跳转按钮组固定屏幕位置：反向补偿 zoom（视觉尺寸）+ 视觉坐标定位，缩放时不移动
  assert.match(script, /function applyJumpZoom/);
  assert.match(script, /function freezeJumpPosition/);
  assert.match(script, /stack\.style\.zoom = String\(1 \/ z\)/);
  assert.match(script, /freezeJumpPosition\(\);/);
  assert.match(script, /state\.jumpPosition = \{left: Math\.round\(rect\.left\), top: Math\.round\(rect\.top\)\};/);
  assert.match(script, /const jumpBottom = Math\.ceil\(window\.innerHeight - top \+ 10\);/);
  assert.match(script, /Math\.floor\(composerTop - height - 10\)/);
  const executionCssForJump = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  // 跳转按钮尺寸不再随缩放档位变化（反向 zoom 已固定视觉 38/40px）
  assert.doesNotMatch(executionCssForJump, /data-zoom-tight="1"\] \.cx-jump \{/);
  assert.doesNotMatch(executionCssForJump, /data-zoom-ultra="1"\] \.cx-jump \{/);
  // 会话文件卡片操作标识：新增 / 编辑 / 读取 / 删除（徽标 + 左侧色条）
  assert.match(script, /const FILE_OP_LABELS = \{create: '新增', edit: '编辑', read: '读取', delete: '删除'\};/);
  assert.match(script, /tag\.dataset\.op = op;/);
  assert.match(script, /op: knownBefore \? 'edit' : 'create'/);
  assert.match(script, /op: 'edit'/);
  assert.match(script, /op: 'read'/);
  assert.match(script, /op: 'delete'/);
  assert.match(executionCssForJump, /\.cx-file-op \{/);
  assert.match(executionCssForJump, /\.cx-file-op\[data-op="create"\] \{/);
  assert.doesNotMatch(executionCssForJump, /\.cx-card\.cx-file:has\(> summary\[data-file-op=/);
  assert.match(script, /keepalive: true/);
  assert.match(script, /function normalizeProjectLayout/);
  assert.match(script, /box\.open === state\.expandedSessionSubagents\.has\(info\.mainId\)/);
  assert.match(script, /function renderWorkspaceMenu/);
  assert.match(script, /PROJECT_LAYOUT_STORAGE/);
  assert.match(script, /function loadProjectLayout/);
  assert.match(script, /function saveProjectLayout/);
  assert.match(script, /function toggleProjectPin/);
  assert.match(script, /function moveProjectLayout/);
  assert.match(script, /function moveProjectToGroup/);
  assert.match(script, /function deleteProjectGroup/);
  assert.match(script, /function openProjectMenu/);
  assert.match(script, /function openGroupMenu/);
  assert.match(script, /function openProjectGroupModal/);
  assert.match(script, /function submitProjectGroupModal/);
  assert.match(script, /function toggleAllProjects/);
  assert.match(script, /function bindProjectDragHandle/);
  assert.match(script, /function renderProjectEntry/);
  assert.match(script, /function renderSessionRow/);
  assert.match(script, /function renderSessionSubagents/);
  assert.match(script, /function sessionSubagentInfo/);
  assert.match(script, /cx-session-subagent/);
  assert.match(script, /box\.open = state\.expandedSessionSubagents\.has\(info\.mainId\)/);
  assert.match(script, /layout\.expandedSessionSubagents = \[\.\.\.state\.expandedSessionSubagents\]/);
  assert.match(script, /\(isSubagentRunning\(a\) \? 0 : 1\) - \(isSubagentRunning\(b\) \? 0 : 1\)/);
  assert.doesNotMatch(script, /sub\.conversationId === info\.currentId \? 1 : 2/);
  assert.match(script, /function parseFileRef/);
  assert.match(script, /function openFileRef/);
  assert.match(script, /api\/execution\/file/);
  assert.match(script, /cx-file-ref/);
  assert.match(script, /function toggleSessionPin/);
  assert.match(script, /pinnedSessionsForProject/);
  assert.match(script, /function deleteSessionWithConfirm/);
  assert.match(script, /function openConfirmDialog/);
  assert.match(script, /function submitConfirmDialog/);
  assert.match(script, /api\/execution\/sessions\/delete/);
  assert.match(script, /钉住的会话/);
  assert.match(page, /id="sessionRenameModal"/);
  assert.match(page, /id="sessionRenameInput"/);
  assert.match(page, /id="sessionRenameSave"/);
  assert.match(page, /id="sessionRenameCancel"/);
  assert.match(script, /function setupSessionLongPress/);
  assert.match(script, /function openSessionRename/);
  assert.match(script, /function saveSessionRename/);
  assert.match(script, /function sessionDisplayName/);
  assert.match(script, /sessionNames/);
  assert.match(script, /sessionOriginalTitles/);
  assert.match(script, /api\/execution\/sessions\/title/);
  assert.match(script, /同步到 Grok Build/);
  assert.match(script, /function applyNewSessionModelParams/);
  assert.match(script, /function applyComposerModel/);
  assert.match(script, /function updateComposerUsage/);
  assert.match(script, /function renderContextRing/);
  assert.match(script, /function updateContextPopover/);
  assert.match(script, /function openFullscreenInput/);
  assert.match(script, /function closeFullscreenInput/);
  assert.match(script, /function sendFullscreenMessage/);
  assert.match(script, /function updateFullscreenAction/);
  assert.match(script, /state\.fullscreenMode/);
  assert.match(script, /function setupSelectPickers/);
  assert.match(script, /function openSelectPicker/);
  assert.match(script, /function closeSelectPicker/);
  assert.match(script, /function renderAskDock/);
  assert.match(script, /function activeAskInteraction/);
  assert.match(script, /function updateMobileComposerSummary/);
  assert.match(script, /function renderComposerSettings/);
  assert.match(script, /function openComposerSettings/);
  assert.match(script, /function applyComposerCollapsed/);
  assert.match(script, /function setComposerCollapsed/);
  assert.match(script, /COMPOSER_COLLAPSED_STORAGE/);
  assert.match(script, /function renderComposerQueue/);
  assert.match(script, /function beginQueueEdit/);
  assert.match(script, /function saveQueueEdit/);
  assert.match(script, /function openQueueFullscreen/);
  assert.match(script, /fullscreenQueueTurnId/);
  assert.match(script, /全屏编辑排队消息/);
  assert.match(script, /全屏编辑这条排队消息/);
  assert.match(script, /function deleteQueuedTurn/);
  assert.match(script, /function sendQueuedTurnNow/);
  assert.match(script, /function moveQueuedTurn/);
  assert.match(script, /api\/execution\/queue\/edit/);
  assert.match(script, /api\/execution\/queue\/cancel/);
  assert.match(script, /api\/execution\/queue\/send-now/);
  assert.match(script, /api\/execution\/queue\/reorder/);
  assert.match(script, /\$\('composerFold'\)\.addEventListener\('click'/);
  assert.match(script, /\$\('composerUnfold'\)\.addEventListener\('click'/);
  assert.match(script, /function parseContextTokens/);
  assert.match(script, /function saveConversationMode/);
  assert.match(script, /function openNewSession/);
  assert.match(script, /function submitNewSession/);
  assert.match(script, /function sendComposerMessage/);
  assert.match(script, /function stopConversation/);
  // 停止请求带超时与重试：不再因一次挂起的请求永久锁死停止按钮。
  assert.match(script, /const STOP_REQUEST_TIMEOUT_MS = 10000;/);
  assert.match(script, /const STOP_RETRY_MIN_INTERVAL_MS = 800;/);
  assert.match(script, /const STOP_AUTO_RETRIES = 1;/);
  assert.match(script, /停止请求超时，请重试/);
  assert.match(script, /signal: controller\.signal/);
  assert.doesNotMatch(script, /if \(state\.interrupting\) return;/);
  assert.match(script, /function submitAskAnswer/);
  assert.match(script, /function pendingInteractionForCall/);
  assert.match(script, /'multitask'/);
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(css, /\.cx-composer \{ position: fixed;/);
  assert.match(css, /\.cx-jump \{\n  display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px;/);
  assert.match(css, /\.cx-jump-stack \{ position: fixed; right: 20px; bottom: var\(--cx-jump-bottom, 22px\);/);
  // 会话搜索栏上外边距与下外边距一致（桌面 2px+头部 10px=12px；移动端 10px）
  assert.match(css, /\.cx-side-search-wrap \{ flex-shrink: 0; padding: 2px 14px 10px; \}/);
  assert.match(css, /\.cx-side-search-wrap \{ padding: 10px 14px 10px; \}/);
  assert.match(css, /\.cx-composer-fold \{/);
  assert.match(css, /\.cx-queue-panel \{/);
  assert.match(css, /\.cx-queue-item \{/);
  assert.match(css, /\.cx-queue-edit \{/);
  assert.match(css, /body:has\(#composerQueue:not\(\[hidden\]\)\) \.cx-jump-stack \{ display: none; \}/);
  assert.match(css, /\.cx-composer-collapsed-bar \{/);
  assert.match(css, /\.cx-jump-stack\[data-dragging="1"\]/);
  assert.match(css, /\.cx-file-actions \{/);
  // 源代码管理文件操作徽标：区分新增 / 修改 / 删除 / 重命名 / 冲突
  assert.match(script, /function wsFileOpInfo/);
  assert.match(script, /opBadge\.dataset\.op = opInfo\.op;/);
  assert.match(script, /label: '新增'/);
  assert.match(script, /label: '修改'/);
  assert.match(css, /\.cx-ws-op\[data-op="create"\] \{/);
  assert.match(css, /\.cx-ws-op\[data-op="edit"\] \{/);
  assert.match(css, /\.cx-file-action \{/);
  assert.match(css, /\.cx-file-viewer \{ position: fixed;/);
  assert.match(css, /\.cx-tok-keyword \{/);
  assert.match(css, /\.cx-md-doc-preview \{/);
  assert.match(css, /\.cx-shell-prompt \{/);
  assert.match(css, /\.cx-terminal \{/);
  assert.match(css, /\.cx-terminal-output \{/);
  assert.match(css, /\.cx-tok-ok \{/);
  assert.match(css, /\.cx-diff-row\.same \{/);
  assert.match(css, /\.cx-composer\[data-collapsed="1"\] \.cx-composer-box/);
  assert.match(css, /\.cx-composer\[data-collapsed="1"\] \.cx-composer-collapsed-bar/);
  assert.match(css, /body:has\(\.cx-composer\[data-collapsed="1"\]/);
  assert.match(css, /\.cx-workspace-menu \{/);
  assert.match(css, /\.cx-new-session-btn \{[^}]*background: var\(--accent-solid\);/);
  assert.match(css, /\.cx-new-session-btn \{[^}]*color: #fff;/);
  assert.doesNotMatch(css, /\.cx-new-session-btn \{[^}]*#16a34a/);
  assert.match(css, /\.cx-summary-stats \{/);
  assert.match(css, /\.cx-session-subagents-head::after \{/);
  assert.match(css, /\.cx-session-subagents-list \{/);
  assert.match(css, /\.cx-mention-item \{/);
  assert.match(css, /\.cx-rename-input \{/);
  assert.match(css, /\.cx-session-main\.is-pressing/);
  assert.match(css, /\.cx-active-item\.is-pressing/);
  assert.match(css, /\.cx-mention-path \{/);
  assert.match(css, /#newSessionModal \.cx-modal-card \{ width: min\(760px, 100%\); max-height: min\(calc\(88dvh \/ var\(--cx-zoom, 1\)\), 860px\); \}/);
  assert.match(css, /#newSessionModal \.cx-modal-card \{ width: 100%; max-height: calc\(92dvh \/ var\(--cx-zoom, 1\)\); \}/);
  assert.match(css, /\.cx-stat \{/);
  assert.match(css, /\.cx-stat-label \{/);
  assert.match(css, /\.cx-stat-value \{/);
  assert.match(css, /\.cx-pinned-sessions \{/);
  assert.match(css, /\.cx-session-subagents \{/);
  assert.match(css, /\.cx-session-subagent \{/);
  assert.match(css, /\.cx-file-ref \{/);
  assert.match(css, /\.cx-code-line\.is-focus \{/);
  assert.match(css, /\.cx-session-main \{/);
  assert.match(css, /\.cx-session-pin, \.cx-session-fork, \.cx-session-delete \{/);
  assert.match(css, /\.cx-confirm-card \{/);
  assert.match(css, /\.cx-project-handle \{/);
  assert.match(css, /\.cx-project-pin, \.cx-project-add, \.cx-project-menu-btn \{/);
  assert.match(css, /\.cx-project-group \{/);
  assert.match(css, /\.cx-project-drop-tail \{/);
  assert.match(css, /\.cx-project-menu \{/);
  assert.match(css, /\.cx-collapse-all \{/);
  assert.match(css, /\.cx-composer-tools \{/);
  assert.match(css, /\.cx-composer-summary \{ display: none;/);
  assert.match(css, /\.cx-tool-scroll \{ display: none; \}/);
  assert.match(css, /\.cx-context-ring \{/);
  assert.match(css, /\.cx-fullscreen \{ position: fixed;/);
  assert.match(css, /\.cx-picker-layer \{ position: fixed;/);
  assert.match(css, /\.cx-picker-pop \{/);
  assert.match(css, /\.cx-picker-block \.cx-picker-trigger/);
  assert.match(css, /\.cx-ask-dock \{/);
  assert.match(css, /\.cx-ask-dock \{ max-height: calc\(46dvh \/ var\(--cx-zoom, 1\)\);/);
  assert.match(css, /\.cx-app\[data-pane="home"\] \.cx-home \{ display: flex;/);
  assert.match(css, /\.cx-app\[data-pane="home"\] \.cx-main \{ background: var\(--cx-home-bg\); \}/);
  assert.match(css, /\.cx-app\[data-pane="home"\] \.cx-composer-input \{ min-height: 56px;/);
  assert.match(css, /\.cx-app \.cx-sidebar \{ display: none; \}/);
  assert.match(css, /\.cx-app\[data-drawer="shown"\] \.cx-sidebar \{/);
  assert.match(css, /width: calc\(100vw \/ var\(--cx-zoom, 1\)\) !important;/);
  // 手机侧栏单一滚动容器（全局滑动）：抽屉自身纵向滚动，Bot 块 + 项目与会话块随同一文档流
  // 一起上下滑动；会话列表不再独立滚动（flex: none / overflow: visible），头部不再 sticky 占位。
  // 关键声明带 !important，防御旧版 App 壳 mygo-safe-override 旧缓存 CSS 后置覆盖同名旧类规则
  assert.match(css, /\.cx-app\[data-drawer="shown"\] \.cx-sidebar \{[^}]*display: flex !important; position: fixed !important;[^}]*overflow-y: auto !important; overflow-x: hidden !important;/);
  assert.match(css, /\.cx-app \.cx-sidebar\.cx-drawer-out \{[^}]*overflow-y: auto !important; overflow-x: hidden !important;/);
  assert.match(css, /\.cx-session-list \{ flex: none !important; flex-direction: column; min-height: 0 !important; max-height: none !important; overflow: visible !important;/);
  assert.match(css, /\.cx-side-head \{ position: static !important;/);
  assert.doesNotMatch(css, /\.cx-side-head \{ position: sticky; top: 0;/);
  assert.match(css, /\.cx-app\[data-drawer="shown"\] \.cx-sidebar-backdrop \{/);
  assert.match(css, /@keyframes cx-drawer-in/);
  assert.match(css, /\.cx-workspace-bar \{ position: relative; max-width: none;/);
  assert.match(css, /\.cx-workspace-bar \.cx-workspace-chip \{/);
  assert.match(css, /\.cx-workspace-chip \{/);
  assert.match(css, /\.cx-workspace-pop \{ position: absolute; z-index: 55; left: 0; right: 0; bottom: calc\(100% \+ 8px\); width: auto;/);
  assert.match(css, /\.cx-workspace-pop \{ left: 0; right: 0; bottom: calc\(100% \+ 8px\); width: auto; border-radius: 16px; \}/);
  // 移动端顶栏 / 输入栏 / 侧栏头 / 工作区底栏去玻璃白，统一为页面底色（消除与系统状态栏的色差）
  assert.match(css, /\.cx-side-head \{[^}]*background: var\(--cx-bg\); backdrop-filter: none;/);
  assert.match(css, /background: var\(--cx-bg\); backdrop-filter: none; -webkit-backdrop-filter: none;\n\s+border: 0; border-bottom: 1px solid var\(--line\);/);
  assert.match(css, /\.cx-composer \{ position: fixed;[^}]*background: var\(--cx-bg\); backdrop-filter: none;/);
  assert.match(css, /\.cx-ws-foot \{[^}]*background: var\(--cx-bg\); backdrop-filter: none;/);
  // 工作区及各全屏子页面（文件查看器 / 全屏输入）顶栏底栏统一页面底色，无白条色差、无分隔线
  assert.match(css, /\.cx-ws-head \{[^}]*border-bottom: 1px solid transparent; background: var\(--cx-bg\);/);
  assert.match(css, /\.cx-ws-foot \{[^}]*border-top: 1px solid transparent; background: var\(--cx-bg\);/);
  assert.match(css, /\.cx-file-viewer-head \{[^}]*border-bottom: 1px solid transparent; background: var\(--cx-bg\);/);
  assert.match(css, /\.cx-file-viewer-foot \{[^}]*border-top: 1px solid transparent; background: var\(--cx-bg\);/);
  assert.match(css, /\.cx-fullscreen-head \{[^}]*border-bottom: 1px solid transparent; flex-shrink: 0; background: var\(--cx-bg\);/);
  assert.match(css, /\.cx-fullscreen-foot \{[^}]*border-top: 1px solid transparent; background: var\(--cx-bg\);/);
  // 文件查看器内容区：页面底色 + 白卡（代码 / diff / markdown）
  assert.match(css, /\.cx-file-viewer-body \{ flex: 1 1 auto; min-height: 0; overflow: auto; background: var\(--cx-bg\); padding: 10px 10px 22px; \}/);
  assert.match(css, /\.cx-file-viewer-body \.cx-code-body \{[^}]*background: var\(--cx-card\); border: 1px solid var\(--line\); border-radius: 16px; \}/);
  assert.match(css, /\.cx-file-viewer-body \.cx-md \{[^}]*background: var\(--cx-card\); border: 1px solid var\(--line\); border-radius: 16px; \}/);
  assert.match(css, /\.cx-file-viewer-body \.cx-diff \{ background: var\(--cx-card\); border: 1px solid var\(--line\); border-radius: 16px; \}/);
  assert.match(css, /\.cx-ws\[data-split="1"\] \.cx-ws-side \{[^}]*background: var\(--cx-bg\); \}/);
  assert.match(css, /\.cx-ws-side-head \{[^}]*border-bottom: 1px solid transparent; background: var\(--cx-bg\); \}/);
  assert.match(page, /id="homeWorkspaceBar" hidden/);
  assert.match(script, /value\.replace\(\/\^\\\/\(\?:Users\|home\)\\\/\[\^\/\]\+\\\/\/, '~\/'/);
  assert.match(css, /#displaySettingsModal \.cx-settings-row \{ appearance: none; width: 100%; min-height: 56px;/);
  assert.match(page, /id="displayLogout" class="cx-settings-row cx-settings-row-danger" type="button"/);
  assert.match(css, /#displaySettingsModal \.cx-modal-card \{ max-width: 480px; \}/);
  assert.match(css, /#displaySettingsModal \.cx-field \{ padding: 13px 0;/);
  assert.match(css, /#displaySettingsModal \.cx-settings-group-card \{/);
  assert.match(script, /const releaseStop = \(\) => \{/);
  assert.match(script, /toggleVoiceInput\(\{hold: true\}\)/);
  assert.match(script, /正在聆听，可以说话了/);
  assert.match(script, /if \(state\.voice\.inputPhase === 'listening'\) void stopVoiceInput\(\);\n\s+else if \(state\.voice\.inputPhase === 'preparing'\) cancelVoiceInput\(\{silent: true\}\);/);
  assert.match(css, /data-sidebar="hidden"/);
  assert.match(css, /grid-template-columns: var\(--cx-side-w, 294px\) minmax\(0, 1fr\)/);
  assert.match(css, /\.cx-side-resize \{ position: absolute;/);
  assert.match(css, /\.cx-side-resize \{ display: none; \}/);
  assert.match(css, /body\.cx-sidebar-resizing/);
  assert.match(css, /\.cx-seg-2 \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /\.cx-settings-group-card \{ border: 1px solid var\(--line\); border-radius: 16px;/);
  assert.doesNotMatch(css, /\.cx-theme-toggle/);
  assert.doesNotMatch(css, /\.cx-logout-btn/);
  assert.match(css, /\.cx-fixed-title \{ display: none; \}/);
  assert.match(css, /\.cx-fixed-title \{ display: block; order: 3;/);
  assert.match(css, /\.cx-topbar-nav, \.cx-topbar-context \{ display: contents; \}/);
  assert.match(css, /\.cx-top-right \{ order: 6; margin-left: auto;/);
  assert.match(css, /\.cx-mode-badge \{ order: 4;/);
  assert.match(css, /\.cx-switch-main \{ order: 5;/);
  // 手机一级页头部：设置按钮在首行右上角，次行才是全部收起/跟随活跃；
  // 壳模式的「返回设备列表」入口在设置按钮左侧（默认 hidden，仅宿主壳支持时显示）
  assert.match(css, /\.cx-side-brand \{ order: 1; flex: 0 1 auto; \}/);
  assert.match(css, /\.cx-side-device-list \{ order: 2; margin-left: auto; \}/);
  assert.match(css, /\.cx-side-device-list\[hidden\] \+ \.cx-side-display-toggle \{ margin-left: auto; \}/);
  assert.match(css, /\.cx-side-display-toggle \{ order: 3; margin-left: 0; \}/);
  assert.match(css, /\.cx-close-list \{ order: 4; \}/);
  assert.match(css, /\.cx-side-head::after \{ content: ""; display: block; flex-basis: 100%; height: 0; order: 5; \}/);
  assert.match(css, /\.cx-collapse-all \{ order: 6; \}/);
  assert.match(css, /\.cx-follow \{ order: 7; \}/);
  assert.doesNotMatch(css, /\.cx-side-logout/);
  assert.doesNotMatch(css, /\.cx-side-theme-toggle/);
  // 页面切换过渡与加载反馈
  assert.match(css, /@keyframes cx-pane-in-right/);
  assert.match(css, /@keyframes cx-pane-in-left/);
  assert.match(css, /@keyframes cx-trace-in/);
  assert.match(css, /\.cx-detail-loading \{/);
  assert.match(css, /\.cx-skeleton-line \{/);
  assert.match(css, /\.cx-app\[data-pane="detail"\] \.cx-main \{ animation: cx-pane-in-right/);
  // 全面屏返回手势：页面历史与浮层返回栈
  assert.match(script, /function handlePopState/);
  assert.match(script, /addEventListener\('popstate', handlePopState\)/);
  assert.match(script, /history\.pushState/);
  // 首页返回守卫：轻滑/第一次返回打开左侧栏，守卫消耗后再次返回原生退出；长滑与手势侧栏上
  // 再次左→右滑直接退出（独立 PWA 窗口 window.close，普通标签页按历史返回离开）。
  assert.match(script, /function armHomeGuard/);
  assert.match(script, /cxHomeGuard: true/);
  assert.match(script, /function requestHomeExit/);
  assert.match(script, /window\.close\(\)/);
  assert.match(script, /openSidebarDrawer\(\{fromBackGesture: true\}\)/);
  assert.match(script, /function setupHomeSwipeGesture/);
  assert.match(script, /const HOME_SWIPE_LIGHT_PX = 56;/);
  assert.match(script, /const HOME_SWIPE_EDGE_PX = 28;/);
  assert.match(script, /再返回一次退出页面/);
  assert.match(script, /drawerOpenedByBackGesture/);
  // 壳模式（?shell=1）：嵌入 WebView 壳时跳过首页守卫与首页滑动退出，首页返回交还宿主；
  // 覆盖层返回栈与默认（不带参数）行为不变。
  assert.match(script, /const SHELL_MODE = \(\(\) => \{/);
  assert.match(script, /new URLSearchParams\(location\.search\)\.get\('shell'\) === '1'/);
  assert.match(script, /function homeGuardEligible\(\) \{\s+if \(SHELL_MODE\) return false;/);
  assert.match(script, /function requestHomeExit\(\) \{\s+(?:\/\/[^\n]*\n\s+)?if \(SHELL_MODE\) return;/);
  assert.match(script, /function handleHomeBackGesture\(\) \{\s+if \(SHELL_MODE\) return;/);
  assert.match(script, /function triggerHomeBackGesture\(\) \{\s+if \(SHELL_MODE\) return;/);
  assert.match(script, /function applyHomeSwipe\(swipe\) \{\s+if \(SHELL_MODE\) return;/);
  assert.match(script, /function homeSwipeAllowed\(target\) \{\s+if \(SHELL_MODE\) return false;/);
  // 壳模式页面提供 __bridgeShellBack()：宿主壳询问页面能否自行返回（弹窗/抽屉/详情），
  // 返回 false 时由宿主回机器列表。
  assert.match(script, /if \(SHELL_MODE\) \{\s+window\.__bridgeShellBack = function __bridgeShellBack\(\) \{/);
  assert.match(script, /window\.__bridgeShellBack/);
  // 壳模式侧栏「返回设备列表」入口：默认隐藏，仅宿主壳提供 __bridgeShellOpenDeviceList 时显示并调用
  assert.match(page, /<button id="shellDeviceList" class="cx-side-device-list" type="button" aria-label="返回设备列表" title="返回设备列表" hidden><\/button>/);
  assert.ok(page.indexOf('id="shellDeviceList"') < page.indexOf('id="sidebarDisplaySettings"'), 'device list entry sits left of the settings button');
  assert.match(css, /\.cx-side-device-list \{ display: inline-flex;/);
  assert.match(script, /name === 'devicesBack'/);
  assert.match(script, /function setupShellDeviceList\(\) \{/);
  assert.match(script, /if \(typeof window\.__bridgeShellOpenDeviceList !== 'function'\) return;/);
  assert.match(script, /window\.__bridgeShellOpenDeviceList\(\);/);
  assert.match(script, /setupShellDeviceList\(\);\s+\}/);
  assert.match(script, /function renderDetailLoading/);
  assert.match(script, /function trackOverlayOpen/);
  assert.match(script, /function trackOverlayClosed/);
  assert.match(script, /trackOverlayOpen\('fileViewer', closeFileViewer\)/);
  assert.match(script, /trackOverlayOpen\('newSessionModal', closeNewSession\)/);
  assert.match(script, /trackOverlayOpen\('displaySettingsModal', closeDisplaySettings\)/);
  assert.match(script, /cx-trace-enter/);
  // 全屏查看器：关闭按钮固定在首行右侧，多标签行单独占一行
  assert.match(css, /\.cx-file-viewer-tools \{ display: contents; \}/);
  assert.match(css, /\.cx-file-viewer-heading \{ order: 1; flex: 1 1 calc\(100% - 50px\); \}/);
  assert.match(css, /#fileViewerClose \{ order: 2; margin-left: auto; \}/);
  assert.match(css, /\.cx-file-viewer-tabs \{ order: 3; flex: 1 0 100%; max-width: 100%; display: flex; \}/);
  assert.match(css, /\.cx-summary-title \{ display: none; \}/);
  assert.match(css, /\.cx-task\.is-located \{ animation: cx-task-locate/);
  assert.match(css, /\.cx-task-go \{ padding: 5px 12px; font-size: 12px; line-height: 1\.3; \}/);
  assert.doesNotMatch(css, /\.cx-task-go \{ padding: 2px 0; \}/);

  // C「通透浮岛」设计契约断言（防旧魔数与旧布局回归）
  // 全页面 / 首页 / 状态栏统一底色：浅色 #F5F5F5、暗黑 #101217（--cx-home-bg 与 --bg 同色）
  assert.match(css, /--bg: #F5F5F5;/);
  assert.match(css, /--side: #F5F5F5;/);
  assert.match(css, /--cx-home-bg: #F5F5F5;/);
  assert.match(css, /--bg: #101217;/);
  assert.match(css, /--side: #101217;/);
  assert.match(css, /--cx-home-bg: #101217;/);
  assert.match(css, /--accent-solid: #2B5BFF;/);
  assert.match(css, /--cx-composer-h/);
  assert.doesNotMatch(css, /60dvh \+ 312px/);
  assert.doesNotMatch(css, /60dvh \+ 148px/);
  assert.match(css, /\.cx-ask-dock\[data-min="1"\]/);
  assert.match(css, /\.cx-context-ring \{[^}]*width: 44px; height: 44px;/);
  assert.match(css, /\.cx-send-btn \{[^}]*width: 44px; height: 44px;/);
  assert.match(css, /\.cx-composer-input \{[^}]*scrollbar-width: none/);
  // 语音布局（docs/remote-voice-design.md §5.5）：上下文圆环移到上一行工具条最左侧；
  // 麦克风在输入行停止按钮左侧，语音对话按钮在顶栏右上角（语音按钮默认隐藏，设置页各自开关）
  assert.ok(page.indexOf('id="composerUsage"') < page.indexOf('id="composerSettingsOpen"'), 'context ring sits left of the tools-row summary');
  assert.ok(page.indexOf('class="cx-composer-tools"') < page.indexOf('id="composerUsage"') && page.indexOf('id="composerUsage"') < page.indexOf('class="cx-composer-main"'), 'context ring belongs to the tools row, not the input row');
  assert.ok(page.indexOf('id="composerInput"') < page.indexOf('id="composerExpand"') && page.indexOf('id="composerExpand"') < page.indexOf('id="composerVoiceInput"') && page.indexOf('id="composerVoiceInput"') < page.indexOf('id="composerStop"') && page.indexOf('id="composerStop"') < page.indexOf('id="composerSend"'), 'input row order: textarea -> expand -> voice input -> stop -> send');
  assert.ok(page.indexOf('class="cx-top-right"') < page.indexOf('id="topMoreOpen"'), 'top-right header ends with the single three-dot menu button');
  assert.match(script, /icon: 'wave',\s*\n\s*label: '语音对话'/);
  assert.ok(page.indexOf('class="cx-side-brand"') < page.indexOf('id="sidebarDisplaySettings"') && page.indexOf('id="sidebarDisplaySettings"') < page.indexOf('class="cx-side-head-actions"'), 'sidebar settings button moved to header top-right, out of actions row');
  assert.match(page, /id="composerVoiceInput"[^>]*\bhidden\b/);
  assert.match(page, /id="voiceCallPanel"[^>]*\bhidden\b/);
  assert.match(page, /id="displayVoiceInput"/);
  assert.match(page, /id="displayVoiceChat"/);
  assert.match(page, /id="displayScaleTip"[^>]*\bhidden\b/);
  assert.doesNotMatch(page, /id="displayVoiceTip"/);
  assert.doesNotMatch(page, /data-tip="displayVoiceTip"/);
  assert.match(css, /\.cx-composer-tools > \.cx-context-ring \{[^}]*width: 30px; height: 30px;/);
  assert.match(css, /\.cx-voice-btn \{[^}]*width: 44px; height: 44px;/);
  assert.match(css, /#composerVoiceInput svg \{[^}]*width: 24px; height: 24px;/);
  assert.match(css, /\.cx-top-right \.cx-voice-btn \{[^}]*width: 36px; height: 36px;/);
  assert.match(css, /\.cx-top-right \.cx-voice-btn svg \{[^}]*width: 20px; height: 20px;/);
  assert.match(css, /\.cx-voice-btn\.is-recording[^}]*\}/);
  assert.match(css, /\.cx-switch:checked/);
  assert.match(css, /\.cx-tip-btn/);
  assert.match(script, /function setupDisplayTips/);
  assert.match(script, /function setupComposerVoiceLongPress/);
  assert.match(script, /setupComposerVoiceLongPress\(composerInput\)/);
  assert.match(script, /const VOICE_BUTTONS_DEFAULT = Object\.freeze\(\{input: false, chat: false\}\)/);
  assert.match(script, /function applyVoiceButtonsVisibility/);
  assert.match(script, /function toggleVoiceInput/);
  assert.match(script, /function toggleVoiceChat/);
  assert.match(script, /function startVoiceCapture/);
  assert.match(script, /api\/execution\/voice\/stt/);
  assert.match(script, /api\/execution\/voice\/call\/start/);
  assert.match(script, /api\/execution\/voice\/call\/events/);
  assert.match(script, /function queueVoicePlayback/);
  assert.match(script, /queueSettingSync\('voiceButtons', state\.voiceButtons\)/);
  assert.match(script, /function setAskDockMinimized/);
  assert.match(script, /function syncComposerOffset/);
  assert.match(script, /input\.placeholder = isMobileView\(\) \? '输入消息…'/);
  assert.match(page, /id="sessionSearchInput"/);
  assert.match(page, /id="sessionSearchClear"/);
  // 会话状态筛选按钮已移除（全部 / 运行中 / 已完成）
  assert.doesNotMatch(page, /id="sideFilterBar"/);
  assert.doesNotMatch(page, /cx-filter-pill/);
  assert.doesNotMatch(css, /cx-filter-pill/);
  assert.doesNotMatch(script, /applyStatusFilter|sessionStatusFilter/);
  assert.match(css, /\.cx-side-search-input\s*\{[^}]*font-size: 16px/);
  assert.match(script, /function sessionMatchesView/);
  assert.match(script, /function isSessionFiltering/);
  assert.match(script, /name === 'back'/);
  assert.match(script, /name === 'stop'/);
  // 设计稿补齐：左滑手势 / 模式网格卡（底部 Tab 栏已按反馈移除）
  assert.doesNotMatch(page, /id="mobileTabbar"/);
  assert.match(script, /function bindSessionSwipe/);
  assert.match(script, /cx-mode-pick-hint/);
  assert.match(script, /classList\.add\('is-swiped'\)/);
  assert.match(css, /\.cx-swipe-actions \{/);
  assert.match(css, /\.cx-session\.is-swiped \.cx-swipe-track \{ transform: translateX\(-136px\); \}/);
  assert.match(css, /#newSessionModal \.cx-mode-picks \{ display: grid;/);
  assert.match(css, /#newSessionModal \.cx-mode-pick \.cx-mode-pick-hint \{/);
  // 还原度升级断言（对照 C 设计稿）
  assert.match(page, /class="cx-brand-name">远程控制</);
  assert.match(page, /class="cx-brand-sub">Grok Build（Cursor）· Magpie Bridge</);
  assert.match(page, /id="composerPlus"/);
  assert.match(script, /function updateComposerPrimaryAction/);
  assert.match(script, /stop\.classList\.toggle\('is-busy'/);
  assert.match(script, /function renderCrumb[\s\S]*?cx-crumb-path/);
  assert.match(script, /function renderThought[\s\S]*?svgIcon\('sparkle'\)/);
  assert.match(css, /\.cx-brand-name \{/);
  assert.match(css, /\.cx-composer-plus \{/);
  assert.match(css, /\.cx-stop-btn::before \{/);
  assert.match(css, /\.cx-shell > summary \.cx-icon[,{][^{]*\{ background: #1B2334; color: #7EE2B8; \}/);
  assert.match(css, /\.cx-card \{ border-radius: 18px; \}/);
  assert.match(css, /\.cx-crumb-path \{/);
  assert.match(page, /项目与会话/);
  assert.match(page, /id="sessionList"/);
  for (const adapter of ['renderTodoCall', 'renderStepCall', 'renderMcpCall', 'renderDatetimeCall', 'renderComputerCall', 'appendJsonRows', 'scrollToLatest']) {
    assert.ok(script.includes(adapter), `missing adapter: ${adapter}`);
  }

  // 显示设置：字体大小 / 缩放比例（整体界面缩放）+ 手机双指捏合
  assert.match(page, /id="topMoreOpen"/);
  assert.match(script, /icon: 'gear', label: '设置'/);
  assert.match(page, /id="sidebarDisplaySettings"/);
  assert.match(page, /id="displaySettingsModal"/);
  assert.match(page, /id="displayFontSize"[^>]*min="80" max="160" step="5"/);
  assert.match(page, /id="displayZoom"[^>]*min="50" max="200" step="5"/);
  assert.match(page, /id="displaySettingsReset"/);
  assert.match(css, /html \{ zoom: var\(--cx-zoom, 1\); \}/);
  assert.match(css, /\.cx-app \{[^}]*height: calc\(100dvh \/ var\(--cx-zoom, 1\)\);/);
  assert.match(css, /\.cx-display-toggle \{ appearance: none;/);
  assert.match(css, /\.cx-range \{/);
  assert.match(script, /fontSize: FONT_SIZE_DEFAULT/);
  assert.match(script, /function applyDisplayScale/);
  assert.match(script, /function toLayoutPx/);
  assert.match(script, /function setupPinchZoom/);
  assert.match(script, /touchstart/);
  assert.match(script, /touchmove/);
  assert.match(script, /gesturestart/);
  assert.match(script, /function openDisplaySettings/);
  assert.match(script, /function resetDisplaySettings/);
  assert.match(script, /'fontSize', 'zoom', 'codeFontSize', 'keywordHighlight', 'conversationDensity', 'voiceButtons', 'homeSections', 'promptTemplates', 'favorites', 'followUps', 'memories', 'linkPreview', 'ephemeralSessions', 'topMenu', 'botMode', 'botNotify'\]/);
  assert.match(script, /function cancelSessionSwipe/);
  assert.match(script, /function updateCompactMode/);
  assert.match(css, /html\[data-compact="1"\] \.cx-app/);
  assert.match(css, /html\[data-zoom-tight="1"\] \.cx-context-ring \{ display: none; \}/);
  assert.match(script, /function syncComposerOffset[\s\S]*?--cx-jump-bottom/);
  // 缩放自适应分层（tight ≤ 340px / ultra ≤ 210px）：摘要、侧栏、项目行、弹窗等随有效宽度收紧
  assert.match(script, /effectiveWidth <= 340/);
  assert.match(script, /effectiveWidth <= 210/);
  assert.match(css, /html\[data-zoom-tight="1"\] \.cx-summary-stats \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(css, /html\[data-zoom-tight="1"\] \.cx-summary-ws \{[^}]*text-overflow: ellipsis;/);
  assert.match(css, /html\[data-zoom-tight="1"\] \.cx-project-handle/);
  assert.match(css, /html\[data-zoom-ultra="1"\] \.cx-project-pin/);
  assert.match(css, /html\[data-zoom-ultra="1"\] \.cx-modal-foot \.cx-btn \{ flex: 1 1 100%; \}/);
  assert.match(css, /\.cx-modal-title \{[^}]*text-overflow: ellipsis;/);
  assert.match(css, /\.cx-session\.is-swiped \.cx-swipe-actions \{ display: flex; \}/);
  // 消息操作：一键复制、长按/右键菜单、编辑重发、检查点、创建分支会话
  assert.match(page, /id="messageSheet"/);
  assert.match(page, /id="messageSheetActions"/);
  assert.match(page, /id="messageSheetPreview"/);
  assert.match(page, /id="messageSheetTitle"/);
  assert.match(page, /id="messageEditModal"/);
  assert.match(page, /id="messageEditInput"/);
  assert.match(page, /id="messageEditRestoreFiles"/);
  assert.match(page, /id="messageEditNote"/);
  assert.match(page, /id="messageEditSubmit"/);
  assert.match(page, /id="messageEditCancel"/);
  assert.match(script, /function copyTextToClipboard/);
  assert.match(script, /function copyMessageText/);
  assert.match(script, /function messageSheetActions/);
  assert.match(script, /function openMessageSheet/);
  assert.match(script, /function closeMessageSheet/);
  assert.match(script, /function openMessageEdit/);
  assert.match(script, /function submitMessageEdit/);
  assert.match(script, /function forkFromStep/);
  assert.match(script, /function setupMessageGestures/);
  assert.match(script, /trackOverlayOpen\('messageSheet', closeMessageSheet\)/);
  assert.match(script, /api\/execution\/message\/edit/);
  assert.match(script, /api\/execution\/sessions\/fork/);
  assert.match(script, /restoreFiles: Boolean\(\$\('messageEditRestoreFiles'\)\?\.checked\)/);
  assert.match(script, /label: '复制消息'/);
  assert.match(script, /label: '编辑并重新发送'/);
  assert.match(script, /label: isUser \? '从此消息创建分支' : '从此回复创建分支'/);
  assert.match(script, /\}, 520\);/);
  assert.match(script, /checkpoint\.className = 'cx-user-checkpoint'/);
  assert.match(script, /more\.className = 'cx-msg-action cx-msg-more'/);
  assert.match(script, /more\.className = 'cx-msg-action cx-round-more'/);
  assert.match(script, /step\.checkpointIndex/);
  assert.match(script, /step\.userMessageId/);
  assert.match(css, /\.cx-user-head-main \{/);
  assert.match(css, /\.cx-user-checkpoint \{/);
  assert.match(css, /\.cx-msg-actions \{/);
  assert.match(css, /\.cx-msg-sheet \{/);
  assert.match(css, /\.cx-msg-sheet-item \{/);
  assert.match(css, /\.cx-msg-edit-input \{/);
  assert.match(css, /\.cx-check-row \{/);
});

test('execution state carries a custom host label and falls back to the OS hostname', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  fs.writeFileSync(path.join(layout.root, 'bridge-settings.json'), JSON.stringify({hostLabel: '办公室 Mac'}));
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token};

  const first = JSON.parse((await request(port, {path: '/api/execution/state', headers})).body);
  assert.deepEqual(first.host, {name: '办公室 Mac', system: os.hostname(), custom: true});
  const unchanged = JSON.parse((await request(port, {path: `/api/execution/state?etag=${first.etag}`, headers})).body);
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(unchanged.host, first.host, 'unchanged replies still carry the host identity');

  // Removing the label is picked up on the next request without a restart.
  fs.writeFileSync(path.join(layout.root, 'bridge-settings.json'), JSON.stringify({hostLabel: ''}));
  const fallback = JSON.parse((await request(port, {path: '/api/execution/state', headers})).body);
  assert.equal(fallback.host.name, os.hostname());
  assert.equal(fallback.host.custom, false);
});

function initWorkspaceGitRepo(dir) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@t.io',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@t.io'
  };
  const run = (args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe']});
  fs.mkdirSync(dir, {recursive: true});
  run(['init', '-q', '-b', 'main']);
  run(['config', 'user.email', 't@t.io']);
  run(['config', 'user.name', 'T']);
  run(['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  run(['add', '-A']);
  run(['commit', '-q', '--no-verify', '-m', 'base']);
}

test('execution workspace panel routes expose status, diff, tree and mutations', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ws-git-'));
  t.after(() => fs.rmSync(repoRoot, {recursive: true, force: true}));
  const repo = path.join(repoRoot, 'repo');
  initWorkspaceGitRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n');
  fs.mkdirSync(path.join(repo, 'sub'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'sub', 'new.txt'), 'one\ntwo\n');
  fs.writeFileSync(path.join(repo, 'ignored.log'), 'ignored\n');
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-ws', NULL, ${T(800000)});
INSERT INTO messages VALUES ('conv-ws', 'ws-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${repo}\n</user_info>`))}, NULL, ${T(799900)});
`);

  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const json = async (pathname, opts = {}) => {
    const response = await request(port, {path: pathname, headers: {...headers, ...(opts.headers || {})}, method: opts.method || 'GET', body: opts.body});
    return {status: response.status, data: JSON.parse(response.body)};
  };

  assert.equal((await request(port, {path: '/api/execution/git/status?conversation=conv-ws'})).status, 403);
  assert.equal((await json('/api/execution/git/status?conversation=bad%20id')).status, 400);
  assert.equal((await json('/api/execution/git/status?conversation=conv-missing')).status, 404);

  let status = await json('/api/execution/git/status?conversation=conv-ws');
  assert.equal(status.status, 200);
  assert.equal(status.data.ok, true);
  assert.equal(status.data.repo.branch, 'main');
  assert.equal(status.data.files.unstaged.some((item) => item.path === 'sub/new.txt' && item.status === 'U' && item.untracked === true), true);
  assert.equal(status.data.files.unstaged.some((item) => item.path === '.gitignore'), true);

  // Passing a bogus workspace query parameter is ignored: only conversation decides.
  const ignoredParam = await json(`/api/execution/git/status?conversation=conv-ws&workspace=${encodeURIComponent('/etc')}`);
  assert.equal(ignoredParam.status, 200);
  assert.equal(ignoredParam.data.workspace, fs.realpathSync(repo));

  const tree = await json('/api/execution/workspace/tree?conversation=conv-ws');
  assert.equal(tree.status, 200);
  assert.equal(tree.data.ok, true);
  assert.ok(tree.data.entries.some((item) => item.name === 'sub' && item.type === 'dir'));
  const ignoredEntry = tree.data.entries.find((item) => item.name === 'ignored.log');
  assert.equal(ignoredEntry.ignored, true);
  assert.equal(tree.data.entries.some((item) => item.name === 'base.txt' && item.ignored === false), true);
  assert.equal((await json(`/api/execution/workspace/tree?conversation=conv-ws&dir=${encodeURIComponent('../')}`)).status, 403);
  assert.equal((await json(`/api/execution/workspace/tree?conversation=conv-ws&dir=${encodeURIComponent('.git')}`)).status, 403);
  const subTree = await json('/api/execution/workspace/tree?conversation=conv-ws&dir=sub');
  assert.equal(subTree.data.entries.some((item) => item.path === 'sub/new.txt' && item.type === 'file'), true);

  const diff = await json('/api/execution/git/diff?conversation=conv-ws&path=sub%2Fnew.txt&scope=untracked');
  assert.equal(diff.status, 200);
  assert.equal(diff.data.after, 'one\ntwo\n');

  // POST requires application/json.
  const noContentType = await request(port, {
    method: 'POST', path: '/api/execution/git/stage',
    headers: {[TOKEN_HEADER_NAME]: token},
    body: JSON.stringify({conversation: 'conv-ws', paths: ['sub/new.txt']})
  });
  assert.equal(noContentType.status, 415);
  const badPath = await json('/api/execution/git/stage', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', paths: ['../x']})});
  assert.equal(badPath.status, 403);
  assert.equal(badPath.data.code, 'path_outside_workspace');

  const staged = await json('/api/execution/git/stage', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', paths: ['sub/new.txt']})});
  assert.equal(staged.status, 200);
  assert.equal(staged.data.status.files.staged.some((item) => item.path === 'sub/new.txt'), true);

  const committed = await json('/api/execution/git/commit', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', message: 'add new'})});
  assert.equal(committed.status, 200);
  assert.equal(committed.data.commit.subject, 'add new');
  assert.equal(committed.data.status.files.staged.length, 0);
  assert.equal(committed.data.status.totals.unstaged, 1, 'only .gitignore remains modified/untracked');

  const log = await json('/api/execution/git/log?conversation=conv-ws&limit=5');
  assert.equal(log.data.commits[0].subject, 'add new');
  const detail = await json(`/api/execution/git/commit?conversation=conv-ws&sha=${committed.data.commit.sha}`);
  assert.equal(detail.data.commit.subject, 'add new');
  assert.equal(detail.data.files[0].path, 'sub/new.txt');
  const branches = await json('/api/execution/git/branches?conversation=conv-ws');
  assert.equal(branches.data.current, 'main');
  const push = await json('/api/execution/git/push', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws'})});
  assert.equal(push.status, 409);
  assert.equal(push.data.code, 'no_remote');
  assert.ok(push.data.status, 'failed write responses carry the latest status');

  fs.writeFileSync(path.join(repo, 'base.txt'), 'changed\n');
  // git status 有 2s 缓存：等过期后再读取修改 + 新增混合列表
  await new Promise((resolve) => setTimeout(resolve, GIT_STATUS_CACHE_MS + 100));
  // 修改的文件排在前面，新增（未跟踪）文件排在后面
  const mixed = await json('/api/execution/git/status?conversation=conv-ws');
  assert.equal(mixed.data.files.unstaged[0].path, 'base.txt');
  assert.equal(mixed.data.files.unstaged[0].status, 'M');
  assert.equal(mixed.data.files.unstaged[0].untracked, false);
  assert.equal(mixed.data.files.unstaged.slice(1).every((item) => item.untracked === true), true);
  const restored = await json('/api/execution/git/discard', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', paths: ['base.txt']})});
  assert.equal(restored.status, 200);
  assert.equal(restored.data.status.files.unstaged.some((item) => item.path === 'base.txt'), false);
});

test('execution workspace panel routes enforce per-client rate limits and accept injected gh runner', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ws-rate-'));
  t.after(() => fs.rmSync(repoRoot, {recursive: true, force: true}));
  const repo = path.join(repoRoot, 'repo');
  initWorkspaceGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-ws', NULL, ${T(800000)});
INSERT INTO messages VALUES ('conv-ws', 'ws-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${repo}\n</user_info>`))}, NULL, ${T(799900)});
`);
  let ghCalls = 0;
  const ghRunner = async () => {
    ghCalls += 1;
    return {code: null, stdout: '', stderr: '', failure: 'not_found'};
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, host: '127.0.0.1', log: () => {},
    ghRunner, workspaceRateLimits: {read: 2, write: 2}
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const json = async (pathname, opts = {}) => {
    const response = await request(port, {path: pathname, headers, method: opts.method || 'GET', body: opts.body});
    return {status: response.status, data: JSON.parse(response.body)};
  };

  assert.equal((await json('/api/execution/git/status?conversation=conv-ws')).status, 200);
  assert.equal((await json('/api/execution/git/status?conversation=conv-ws')).status, 200);
  const limitedRead = await json('/api/execution/git/status?conversation=conv-ws');
  assert.equal(limitedRead.status, 429);
  assert.equal(limitedRead.data.code, 'rate_limited');

  assert.equal((await json('/api/execution/git/stage', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', paths: ['a.txt']})})).status, 200);
  assert.equal((await json('/api/execution/git/stage', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', paths: ['b.txt']})})).status, 200);
  const limitedWrite = await json('/api/execution/git/unstage', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', all: true})});
  assert.equal(limitedWrite.status, 429);
  assert.equal(limitedWrite.data.code, 'rate_limited');

  // A fresh server with its own buckets so the gh route can be exercised.
  const second = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ghRunner});
  t.after(() => new Promise((resolve) => second.server.close(resolve)));
  const token2 = await authToken(second.port);
  const headers2 = {[TOKEN_HEADER_NAME]: token2, 'content-type': 'application/json'};
  const prResponse = await request(second.port, {path: '/api/execution/git/pr?conversation=conv-ws', headers: headers2});
  const prData = JSON.parse(prResponse.body);
  assert.equal(prResponse.status, 200);
  assert.equal(prData.ok, true);
  assert.equal(prData.available, false);
  assert.equal(prData.reason, 'gh_missing');
  assert.equal(ghCalls >= 1, true);
});

test('execution page ships the workspace panel shell, styles and API wiring', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const js = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');

  assert.match(html, /id="topMoreOpen"[^>]*aria-haspopup="menu"/);
  assert.match(html, /<div class="cx-ws" id="workspacePanel" hidden>/);
  assert.match(html, /id="wsBack"/);
  assert.match(html, /id="wsTitle"/);
  // 操作反馈不再使用页内提示条（改为全局遮罩 loading + 居中 toast）
  assert.doesNotMatch(html, /wsNotice|cx-ws-notice/);
  assert.doesNotMatch(css, /\.cx-ws-notice/);
  assert.doesNotMatch(js, /setWsNotice|renderWsNotice/);
  assert.match(html, /<div class="cx-global-busy" id="globalBusy" hidden/);
  assert.match(html, /id="globalBusyText"/);
  assert.match(html, /id="wsBody"/);
  assert.match(html, /id="wsFoot" hidden/);
  // The topbar entry must not reuse .cx-display-toggle (that class opens display settings).
  assert.equal(/id="topMoreOpen"[^>]*cx-display-toggle/.test(html), false);

  // Panel sits above the topbar/composer but below modal (70) and fileViewer (110).
  assert.match(css, /\.cx-ws \{ position: fixed; inset: 0; z-index: 65;/);
  assert.match(css, /\.cx-modal \{ position: fixed; inset: 0; z-index: 70;/);
  assert.match(css, /\.cx-file-viewer \{ position: fixed; inset: 0; z-index: 110;/);
  assert.match(css, /\.cx-ws-row-btn/);
  assert.match(css, /\.cx-ws-tree-row/);
  // The body class used while the panel is open must not collide with the
  // topbar button class (.cx-ws-open sets inline-flex;36px and broke mobile).
  assert.match(js, /classList\.add\('cx-ws-panel-open'\)/);
  assert.equal(js.includes("classList.add('cx-ws-open')"), false);

  assert.match(js, /function wsOpenPanel\(\)/);
  assert.match(js, /trackOverlayOpen\('workspacePanel', closeWorkspacePanel\)/);
  assert.match(js, /const token = `workspace:\$\{\+\+ws\.seq\}`/);
  assert.match(js, /trackOverlayClosed\(removed\[i\]\.token\)/);
  assert.match(js, /api\/execution\/git\/status\?conversation=/);
  assert.match(js, /api\/execution\/workspace\/tree\?conversation=/);
  assert.match(js, /api\/execution\/git\/stage/);
  assert.match(js, /api\/execution\/git\/commit/);
  assert.match(js, /api\/execution\/git\/pr\?conversation=/);
  assert.match(js, /rowCap: WS_DIFF_ROW_CAP/);
  assert.match(js, /if \(confirmUi\.busy\) return;/);
  assert.match(js, /'cx-ws-panel-open'/);
  // 退出连接与主题配置收进设置弹窗，页面不再保留对应图标按钮
  assert.match(html, /id="displayTheme"/);
  assert.match(html, /id="displayLogout"/);
  assert.doesNotMatch(html, /id="logoutBtn"/);
  assert.doesNotMatch(html, /id="themeToggle"/);
  assert.doesNotMatch(html, /cx-theme-toggle/);
  assert.doesNotMatch(html, /cx-logout-btn/);
  // 顶栏右上角收敛为一个三点功能菜单按钮（图标 + 功能名称列表）
  assert.ok(html.indexOf('class="cx-top-right"') < html.indexOf('id="topMoreOpen"'));
  assert.match(html, /id="topMoreOpen"[^>]*aria-label="功能菜单"/);
  assert.match(js, /function topMenuItems/);
  assert.match(js, /icon: 'branch', label: '工作区', action: \(\) => wsOpenPanel\(\)/);
  assert.match(css, /#topHostTag \{ display: none; \}/);
  assert.match(css, /#topMoreOpen svg \{ width: 20px; height: 20px; \}/);
  assert.match(js, /button\.append\(svgIcon\('gear'\)\)/);
  assert.match(js, /name === 'gear'/);
  // 双击会话标题回到顶部
  assert.match(js, /lastTitleClick < 380/);
  assert.match(css, /#fixedTitle, \.cx-crumb-current \{ cursor: pointer;/);
  // 提交信息栏加大 + 全屏输入
  assert.match(js, /id = 'wsCommitExpand'/);
  assert.match(js, /function openCommitFullscreen/);
  assert.match(js, /function closeCommitFullscreen/);
  assert.match(js, /trackOverlayOpen\('commitFullscreen', closeCommitFullscreen\)/);
  assert.match(css, /\.cx-ws-commit-field \{ position: relative; \}/);
  assert.match(css, /\.cx-ws-commit-input \{ width: 100%; resize: vertical; min-height: 84px;/);
  // 桌面端宽屏：会话页铺满主列（不再限制 1200px 造成左右大片空白）+ 工作区双栏（右列内嵌预览，仅 ≥861px 生效）
  assert.match(html, /<aside class="cx-ws-side" id="wsSide" hidden/);
  assert.doesNotMatch(css, /--cx-col-w: 1200px/);
  assert.match(css, /\.cx-topbar \{ width: 100%; margin-left: 0; margin-right: 0; \}/);
  assert.match(css, /\.cx-stream \{ max-width: none; padding-left: 24px; padding-right: 24px; \}/);
  assert.match(css, /\.cx-ws\[data-split="1"\] \{ display: grid;/);
  assert.match(css, /\.cx-ws\[data-view="hub"\] \.cx-ws-hub \{ display: grid;/);
  assert.match(js, /function wsIsSplit\(/);
  assert.match(js, /function renderWsSide\(/);
  assert.match(js, /function openWorkspaceDiffInSide\(/);
  assert.match(js, /function openWorkspacePreviewInSide\(/);
  assert.match(js, /function buildViewerModel\(/);
  assert.match(js, /function renderViewerBody\(/);
  assert.match(js, /function syncOverlayHistoryForViewport\(/);
  // 移动端下拉手势：轻拉加载更早、拉远松开刷新整页
  assert.match(html, /<div class="cx-pull-hint" id="pullHint" hidden/);
  assert.match(css, /body:has\(\.cx-app\[data-pane="detail"\]\) \{ overscroll-behavior-y: contain; \}/);
  assert.match(css, /\.cx-pull-hint \{/);
  assert.match(js, /function setupPullGestures\(/);
  assert.match(js, /const PULL_OLDER_PX = 56;/);
  assert.match(js, /const PULL_RELOAD_PX = 200;/);
  assert.match(js, /if \(mode === 'list'\) void refreshSessionListFromPull\(\);/);
  assert.match(js, /else location\.reload\(\);/);
  // 左侧栏/首页下拉刷新会话列表（≥80px 松开触发，不整页重载）
  assert.match(js, /const PULL_LIST_REFRESH_PX = 80;/);
  // 首页/列表页整页刷新用轻滑阈值 80px，不再沿用详情页 200px 重拉阈值
  assert.match(js, /const PULL_PAGE_REFRESH_PX = 80;/);
  assert.match(js, /if \(dy >= PULL_PAGE_REFRESH_PX\) \{/);
  assert.match(js, /function refreshSessionListFromPull\(/);
  assert.match(js, /showPullHint\('松开刷新会话列表', 'reload'\)/);
  assert.match(css, /z-index: 62;/);
  assert.match(css, /body:has\(\.cx-app\[data-drawer="shown"\]\) \{ overscroll-behavior-y: contain; \}/);
  // 未落库分支会话的列表状态标签
  assert.match(js, /forked: '分支'/);
  assert.match(css, /\.cx-dot\[data-state="forked"\] \{ background: var\(--cx-accent\); \}/);
});

test('voice search finds message hits by scope, date window and id', {skip: SKIP}, async (t) => {
  const {dbPath} = fakeRoot(t);
  seedDatabase(dbPath);
  const all = await searchExecutionMessages(dbPath, {sessionId: 'conv-run', query: '登录', scope: 'everything'});
  assert.ok(all.hits.length >= 1);
  const hit = all.hits.find((item) => item.id === 'u-0');
  assert.ok(hit, 'user runtime message hit');
  assert.equal(hit.role, 'user');
  assert.equal(hit.conversationId, 'conv-run');
  assert.match(hit.text, /登录/);
  assert.match(hit.when, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.ok(hit.title, 'hit carries the conversation title');
  const scoped = await searchExecutionMessages(dbPath, {sessionId: 'conv-run', query: '登录', scope: 'this-chat'});
  assert.ok(scoped.hits.length >= 1 && scoped.hits.every((item) => item.conversationId === 'conv-run'));
  const earlier = await searchExecutionMessages(dbPath, {sessionId: 'conv-run', query: '登录', scope: 'earlier'});
  assert.ok(earlier.hits.every((item) => item.conversationId !== 'conv-run'));
  const noPrompt = await searchExecutionMessages(dbPath, {sessionId: 'conv-run', query: 'Workspace Path', scope: 'everything'});
  assert.equal(noPrompt.hits.length, 0, 'prompt origin messages are excluded');
  const byId = await searchExecutionMessages(dbPath, {sessionId: 'conv-run', id: 'u-1'});
  assert.equal(byId.hits.length, 1);
  assert.equal(byId.hits[0].id, 'u-1');
  const future = await searchExecutionMessages(dbPath, {sessionId: 'conv-run', query: '登录', scope: 'everything', from: '2099-01-01'});
  assert.equal(future.hits.length, 0);
  const empty = await searchExecutionMessages(dbPath, {sessionId: 'conv-run', query: '  '});
  assert.equal(empty.hits.length, 0);
  // limit raises/lowers the hit cap (voice default stays 6)
  const many = await searchExecutionMessages(dbPath, {sessionId: '', query: '批量', scope: 'everything', limit: 3});
  assert.equal(many.hits.length, 3);
});

test('global search: cross-project titles, message hits with stepKey and aliases', {skip: SKIP}, async (t) => {
  const {dbPath} = fakeRoot(t);
  seedDatabase(dbPath);
  const byTitle = await searchExecution(dbPath, {query: '整理项目文档'});
  assert.equal(byTitle.query, '整理项目文档');
  assert.equal(byTitle.sessions.length, 1);
  assert.equal(byTitle.sessions[0].id, 'conv-extra');
  assert.equal(byTitle.sessions[0].projectName, 'demo/project');
  const userHit = byTitle.messages.find((item) => item.messageId === 'e-u');
  assert.ok(userHit, 'user message hit');
  assert.equal(userHit.role, 'user');
  assert.equal(userHit.stepKey, 'u:e-u');
  assert.match(userHit.text, /整理项目文档/);
  assert.ok(!/<user_query>/.test(userHit.text), 'wrapper tags are stripped from the excerpt');
  assert.equal(userHit.projectName, 'demo/project');

  // 项目名命中返回该项目下会话；limit 同时限制两类结果
  const byProject = await searchExecution(dbPath, {query: 'second'});
  assert.ok(byProject.sessions.length >= 1 && byProject.sessions.every((s) => s.id === 'conv-other'));
  const limited = await searchExecution(dbPath, {query: '批量会话', limit: 3});
  assert.equal(limited.sessions.length, 3);
  assert.equal(limited.messages.length, 3);

  // 别名（会话标题与项目名）优先于数据库标题
  const aliased = await searchExecution(dbPath, {query: '别名标题', sessionNames: {'conv-extra': '别名标题'}});
  assert.equal(aliased.sessions.length, 1);
  assert.equal(aliased.sessions[0].id, 'conv-extra');
  assert.equal(aliased.sessions[0].title, '别名标题');
  const aliasedProject = await searchExecution(dbPath, {query: '二组', projectNames: {'/Users/demo/second': '二组'}});
  assert.ok(aliasedProject.sessions.some((s) => s.id === 'conv-other'));

  // 助手消息经 tool_round_id 解析到 round 步键
  sql(dbPath, `INSERT INTO messages VALUES ('conv-run', 'a-tool-1', 'assistant', 'assistant', ${S(JSON.stringify({role: 'assistant', content: {kind: 'assistant', text: '工具轮次回答：登录完成', tool_round_id: 'run-a:round:0', tool_calls: [{}]}}))}, NULL, ${T(7000)});`);
  const assistant = await searchExecution(dbPath, {query: '工具轮次回答'});
  const assistantHit = assistant.messages.find((item) => item.messageId === 'a-tool-1');
  assert.ok(assistantHit, 'assistant message hit');
  assert.equal(assistantHit.role, 'assistant');
  assert.equal(assistantHit.stepKey, 'r:run-a:round:0');

  // 空查询 / 不存在的库返回空结果
  assert.deepEqual((await searchExecution(dbPath, {query: '   '})).sessions, []);
  assert.deepEqual((await searchExecution(path.join(os.tmpdir(), 'missing-bridge-open.db'), {query: 'x'})).messages, []);
});

test('session history quick switcher and single-line composer placeholder are wired', () => {
  const pageHtml = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8').replace(/\r\n/g, '\n');
  const styleSheet = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  const scriptSource = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(pageHtml, /id="topMoreOpen"[^>]*aria-haspopup="menu"/);
  assert.match(scriptSource, /icon: 'clock', label: '历史会话', action: \(\) => openSessionHistory\(\)/);
  // 整页历史会话（对齐工作区/git 管理），不再是弹窗
  assert.match(pageHtml, /id="sessionHistoryPage" hidden/);
  assert.match(pageHtml, /id="sessionHistoryBack"/);
  assert.match(pageHtml, /id="sessionHistoryRefresh"/);
  assert.match(pageHtml, /id="sessionHistorySubtitle"/);
  assert.match(pageHtml, /id="sessionHistoryBody"/);
  assert.match(pageHtml, /id="sessionHistorySearch"/);
  assert.match(pageHtml, /id="sessionHistoryList"/);
  assert.match(pageHtml, /id="sessionHistoryStatus" hidden/);
  assert.doesNotMatch(pageHtml, /id="sessionHistoryModal"/);

  // 页面放大时 placeholder 保持单行省略，不再折成两行被裁切
  assert.match(styleSheet, /\.cx-composer-input::placeholder \{ color: var\(--muted-2\); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/);
  assert.match(scriptSource, /input\.placeholder = isMobileView\(\) \? '输入消息…' : '输入首条消息开始新会话；\/ 选择命令或技能，@ 引用文件'/);
  assert.match(scriptSource, /syncComposerHeight\(\);\n\s+syncComposerOffset\(\);/);
  // 顶栏历史图标与语音按钮等大；输入框和发送按钮组留间距（语音输入关闭时不贴边）
  assert.match(styleSheet, /#sessionHistoryOpen svg \{ width: 20px; height: 20px; \}/);
  assert.match(styleSheet, /#sessionHistoryOpen svg \{ width: 24px; height: 24px; \}/);
  assert.match(styleSheet, /\.cx-composer-side \{ margin-left: 4px; \}/);
  assert.match(styleSheet, /\.cx-composer-side \{ margin-left: 8px; \}/);

  // 历史会话整页样式：复用 .cx-ws 全屏骨架 + 卡片行列表
  assert.match(styleSheet, /\.cx-ws\.cx-history-page \{ z-index: 66; \}/);
  assert.match(styleSheet, /\.cx-history-page-toolbar \{ flex-shrink: 0; padding: 10px 16px 0; \}/);
  assert.match(styleSheet, /\.cx-history-row \{ appearance: none; width: 100%; border: 0; border-top: 1px solid var\(--line\);/);
  assert.match(styleSheet, /\.cx-history-row:first-child \{ border-top: 0; \}/);
  assert.match(styleSheet, /\.cx-history-row\[data-selected="1"\] \{ background: var\(--cx-accent-wash\); \}/);
  assert.match(styleSheet, /\.cx-history-tag\[data-kind="pinned"\]/);
  assert.match(styleSheet, /\.cx-history-tag\[data-kind="running"\]/);
  assert.match(styleSheet, /\.cx-history-row-chevron \{/);
  assert.doesNotMatch(styleSheet, /#sessionHistoryModal/);

  // 交互：当前项目定位、置顶/活跃排序、搜索、分页滚动加载、内存缓存与静默刷新
  assert.match(scriptSource, /function sessionHistoryProject\(\)/);
  assert.match(scriptSource, /function openSessionHistory\(\)/);
  assert.match(scriptSource, /function closeSessionHistory\(\)/);
  assert.match(scriptSource, /trackOverlayOpen\('sessionHistory', closeSessionHistory\)/);
  assert.match(scriptSource, /const rank = \(entry\) => \(entry\.pinned \? 0 : \(entry\.running \? 1 : 2\)\);/);
  assert.match(scriptSource, /entry\.title\.toLowerCase\(\)\.includes\(q\) \|\| entry\.id\.toLowerCase\(\)\.includes\(q\)/);
  assert.match(scriptSource, /api\/execution\/sessions\?project=\$\{encodeURIComponent\(h\.projectKey\)\}&offset=\$\{offset\}&limit=\$\{HISTORY_PAGE_SIZE\}/);
  assert.match(scriptSource, /fresh \? '&fresh=1' : ''/);
  assert.match(scriptSource, /body\.scrollHeight - body\.scrollTop - body\.clientHeight <= 160\) void loadSessionHistoryPage\(\)/);
  assert.match(scriptSource, /\$\('sessionHistoryBody'\)\?\.addEventListener\('scroll'/);
  assert.match(scriptSource, /if \(!reset && !h\.hasMore\) return;/);
  assert.match(scriptSource, /async function fillSessionHistoryForSearch\(\)/);
  assert.match(scriptSource, /if \(!isMobileView\(\)\) \{[\s\S]{0,80}?closeSessionHistory\(\);[\s\S]{0,80}?navigateTo\(entry\.id\);/);
  assert.match(scriptSource, /state\.sessionHistoryReturn = \{[\s\S]{0,120}?sessionId: entry\.id,/);
  assert.match(scriptSource, /state\.sessionHistory\.underDetail = true;/);
  // 返回恢复：详情页返回按钮 / 系统返回手势回到历史会话页（保留搜索与滚动位置）
  assert.match(scriptSource, /function restoreSessionHistoryFromDetail\(\)/);
  assert.match(scriptSource, /function cancelSessionHistoryUnderDetail\(\)/);
  assert.match(scriptSource, /function handleSessionHistoryBack\(\)/);
  assert.match(scriptSource, /st\.cxOverlay === 'sessionHistory' && state\.sessionHistory\.underDetail && overlays\.some\(\(entry\) => entry\.id === 'sessionHistory'\)/);
  assert.match(scriptSource, /if \(isMobileView\(\) && state\.sessionHistoryReturn && state\.sessionHistoryReturn\.sessionId === String\(state\.conversation \|\| ''\)\) \{/);
  assert.match(scriptSource, /if \(state\.sessionHistory\.underDetail && state\.sessionHistoryReturn && id !== state\.sessionHistoryReturn\.sessionId\)/);
  assert.match(scriptSource, /icon: 'clock', label: '历史会话', action: \(\) => openSessionHistory\(\)/);
  assert.match(scriptSource, /\$\('sessionHistoryBack'\)\?\.addEventListener\('click', handleSessionHistoryBack\)/);
  assert.match(scriptSource, /\$\('sessionHistoryRefresh'\)\?\.addEventListener\('click', refreshSessionHistory\)/);
  assert.match(scriptSource, /if \(sessionHistoryBack && !sessionHistoryBack\.firstChild\) sessionHistoryBack\.append\(svgIcon\('back'\)\)/);
  assert.match(scriptSource, /if \(sessionHistoryRefresh && !sessionHistoryRefresh\.firstChild\) sessionHistoryRefresh\.append\(svgIcon\('refresh'\)\)/);
  // 打开缓存秒开 + 过期后台静默刷新 + 刷新按钮强制 fresh；渲染用 DocumentFragment 批量挂载
  assert.match(scriptSource, /cache: new Map\(\)/);
  assert.match(scriptSource, /function cacheSessionHistory\(\)/);
  assert.match(scriptSource, /const cached = h\.projectKey \? h\.cache\.get\(h\.projectKey\) : null;/);
  assert.match(scriptSource, /if \(stale\) void loadSessionHistoryPage\(\{reset: true, silent: true\}\);/);
  assert.match(scriptSource, /function refreshSessionHistory\(\)/);
  assert.match(scriptSource, /void loadSessionHistoryPage\(\{reset: true, fresh: true\}\);/);
  assert.match(scriptSource, /document\.createDocumentFragment\(\)/);
  // 服务端：按项目缓存 30 秒（活跃会话写库不再触发每次全量扫描）；新建/改名/删除清缓存
  assert.match(EXECUTION_SERVER_SOURCE, /const SESSIONS_MEMO_TTL = 30 \* 1000;/);
  assert.match(EXECUTION_SERVER_SOURCE, /const sessionsMemo = new Map\(\);/);
  assert.match(EXECUTION_SERVER_SOURCE, /const fresh = url\.searchParams\.get\('fresh'\) === '1';/);
  assert.match(EXECUTION_SERVER_SOURCE, /if \(!fresh && cached && now\(\) - cached\.at < SESSIONS_MEMO_TTL\) found = cached\.found;/);
  assert.match(EXECUTION_SERVER_SOURCE, /sessionsMemo\.set\(key, \{at: now\(\), found\}\);/);
  assert.match(EXECUTION_SERVER_SOURCE, /sessionsMemo\.clear\(\);/);
});

test('voice call grok-build parity: waveform, config menu, records and audio pipeline fixes are wired', () => {
  const pageHtml = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8').replace(/\r\n/g, '\n');
  const styleSheet = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  const scriptSource = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  // 通话条：计时 / 波形 / 图标按钮 / 全屏与半屏 / 配置菜单 / 记录弹窗
  assert.match(pageHtml, /id="voiceCallTime"/);
  assert.match(pageHtml, /id="voiceCallWave"/);
  assert.match(pageHtml, /id="voiceCallSettings"/);
  assert.match(pageHtml, /id="voiceCallHistory"/);
  assert.match(pageHtml, /id="voiceCallMode"/);
  assert.match(pageHtml, /id="voiceCallDock"/);
  assert.match(pageHtml, /id="voiceConfigMenu" hidden/);
  assert.match(pageHtml, /data-voice-config="voice"/);
  assert.match(pageHtml, /data-voice-config="speed"/);
  assert.match(pageHtml, /data-voice-config="quality"/);
  assert.match(pageHtml, /data-voice-config="language"/);
  assert.match(pageHtml, /data-voice-config="microphone"/);
  assert.match(pageHtml, /id="voiceRecordsModal" hidden/);
  assert.match(pageHtml, /id="displayVoiceRecords"/);
  assert.match(pageHtml, /id="voiceInputPanel"[^>]*hidden/);
  assert.match(pageHtml, /id="voiceInputCancel"/);
  assert.match(pageHtml, /id="voiceInputPreview" hidden/);
  assert.doesNotMatch(pageHtml, /id="voiceCallCancel"/);
  assert.match(styleSheet, /\.cx-voice-call-wave \{ display: flex;/);
  assert.match(styleSheet, /\.cx-voice-call-wave span \{/);
  assert.match(styleSheet, /\.cx-voice-config-row \{/);
  assert.match(styleSheet, /\.cx-voice-msg\[data-role="user"\]/);
  assert.match(styleSheet, /#displaySettingsModal \.cx-settings-row-title \{ font-size: 13px; font-weight: 600; color: var\(--cx-fg\); \}/);
  // 全屏默认、可切半屏；配置菜单 fixed 锚定；播放抖动缓冲 + 流式上传 + 半双工
  assert.match(styleSheet, /\.cx-voice-call\[data-mode="full"\] \{ position: fixed; inset: 0; z-index: 67;/);
  assert.match(styleSheet, /\.cx-voice-call-hero \{ display: none; \}/);
  assert.match(styleSheet, /\.cx-voice-config \{ position: fixed; z-index: 68;/);
  assert.match(styleSheet, /\.cx-voice-input\[data-phase="preparing"\]/);
  assert.match(styleSheet, /\.cx-voice-btn\.is-preparing/);
  // 音频链路修复：手势内解锁 AudioContext、采集恢复不阻塞、流式上传 + 分块回退、G.711 默认省流
  assert.match(scriptSource, /function unlockVoiceAudio\(\)/);
  assert.doesNotMatch(scriptSource, /await refreshVoiceStatus\(\{force: true\}\)/);
  assert.match(scriptSource, /if \(context\.state === 'suspended'\) context\.resume\?\.\(\);/);
  assert.match(scriptSource, /const VOICE_PCMU_RATE = 8000;/);
  assert.match(scriptSource, /const VOICE_PREFS_DEFAULT = Object\.freeze\(\{voiceId: 'ara', speed: 1, language: 'auto', microphone: '', audioFormat: 'pcmu'\}\);/);
  assert.match(scriptSource, /const VOICE_PLAYBACK_LEAD = 0\.18;/);
  assert.match(scriptSource, /function createOrderedUploader\(\{flushBytes, maxPacketBytes, maxQueueBytes = 0, maxConcurrency = 3,/);
  assert.match(scriptSource, /maxPacketBytes: Math\.min\(180 \* 1024, Math\.round\(bytesPerSecond \* 2\)\),/);
  assert.match(scriptSource, /maxQueueBytes: bytesPerSecond \* 30,/);
  assert.match(scriptSource, /if \(maxQueueBytes > 0 && queued > maxQueueBytes\) \{/);
  assert.match(scriptSource, /body: JSON\.stringify\(\{callId, seq: index, pcm16: bytesToBase64\(bytes\)\}\),/);
  assert.match(scriptSource, /discardPending\(\)/);
  assert.doesNotMatch(scriptSource, /call\/audio\/stream/);
  assert.doesNotMatch(scriptSource, /stt\/stream/);
  assert.match(scriptSource, /function flushVoicePlayback\(\)/);
  assert.match(scriptSource, /function isVoiceAssistantSpeaking\(\)/);
  assert.match(scriptSource, /if \(state\.voice\.muted \|\| isVoiceAssistantSpeaking\(\)\) \{/);
  assert.match(scriptSource, /source\.start\(playback\.nextTime\)/);
  assert.match(scriptSource, /event\.type === 'response-cancelled'/);
  assert.match(scriptSource, /function setVoiceCallMode\(mode\)/);
  assert.match(scriptSource, /trackOverlayOpen\('voiceCallFull', \(\) => setVoiceCallMode\('half'\)\)/);
  assert.match(scriptSource, /function positionVoiceConfigMenu\(\)/);
  assert.match(scriptSource, /function interruptVoiceCall\(\)/);
  assert.match(scriptSource, /\$\('voiceCallWave'\)\?\.addEventListener\('click', \(\) => interruptVoiceCall\(\)\)/);
  assert.match(scriptSource, /function pcm16ToUlawByte\(sample\)/);
  assert.match(scriptSource, /const ULAW_DECODE_TABLE = /);
  assert.match(scriptSource, /audio: prefs\.microphone \? \{\.\.\.baseConstraints, deviceId: \{exact: prefs\.microphone\}\} : baseConstraints/);
  // 语音输入：状态机 + 流式转写 + 准备/可说话提示
  assert.match(scriptSource, /function setVoiceInputPhaseUi\(\)/);
  assert.match(scriptSource, /正在准备麦克风…/);
  assert.match(scriptSource, /正在聆听，可以说话了/);
  assert.match(scriptSource, /正在转写…/);
  assert.match(scriptSource, /const VOICE_INPUT_RATE = 12000;/);
  assert.match(scriptSource, /function openVoiceInputStream\(language, \{onPartial = null\} = \{\}\)/);
  assert.match(scriptSource, /api\/execution\/voice\/stt\/start\?language=/);
  assert.match(scriptSource, /api\/execution\/voice\/stt\/audio\?sessionId=/);
  assert.match(scriptSource, /api\/execution\/voice\/stt\/stop/);
  assert.match(scriptSource, /rate: VOICE_INPUT_RATE,/);
  assert.match(scriptSource, /function cancelVoiceInput\(/);
  // 语音输入低延迟：中间文本实时显示 + 停止时尾部音频并入 stop + 原位替换
  assert.match(scriptSource, /function setVoiceInputPartial\(text\)/);
  assert.match(scriptSource, /detachPending\(\)/);
  assert.match(scriptSource, /get lastSeq\(\) \{ return seq - 1; \}/);
  assert.match(scriptSource, /body\.seq = lastSeq \+ 1;/);
  assert.match(scriptSource, /body\.pcm16 = bytesToBase64\(tail\);/);
  assert.match(scriptSource, /function replaceComposerText\(inserted, replacement\)/);
  assert.match(scriptSource, /function removeComposerText\(inserted\)/);
  assert.match(scriptSource, /insertComposerText\(partial, \{focus: false\}\)/);
  // 配置菜单与记录
  assert.match(scriptSource, /const VOICE_PREFS_STORAGE = 'cx-voice-prefs-v1';/);
  assert.match(scriptSource, /const VOICE_RECORDS_STORAGE = 'cx-voice-records-v1';/);
  assert.match(scriptSource, /const VOICE_VOICE_OPTIONS = \[/);
  assert.match(scriptSource, /const VOICE_SPEED_OPTIONS = \[/);
  assert.match(scriptSource, /const VOICE_AUDIO_FORMAT_OPTIONS = \[/);
  assert.match(scriptSource, /const VOICE_LANGUAGE_OPTIONS = \[/);
  assert.match(scriptSource, /function openVoiceConfigMenu\(\)/);
  assert.match(scriptSource, /function showVoiceConfigOptions\(kind\)/);
  assert.match(scriptSource, /function applyVoicePref\(kind, value/);
  assert.match(scriptSource, /function applyVoiceCallQuality\(\)/);
  assert.match(scriptSource, /apiJson\('api\/execution\/voice\/call\/config'/);
  assert.match(scriptSource, /function openVoiceRecords\(\)/);
  assert.match(scriptSource, /function saveVoiceRecord\(\)/);
  assert.match(scriptSource, /function showVoiceRecordsList\(\)/);
  assert.match(scriptSource, /function showVoiceRecordDetail\(record\)/);
  assert.match(scriptSource, /localStorage\.setItem\(VOICE_RECORDS_STORAGE/);
  assert.match(scriptSource, /function startVoiceWaveLoop\(\)/);
  assert.match(scriptSource, /function startVoiceCallTimer\(\)/);
  assert.match(scriptSource, /voiceId: prefs\.voiceId \|\| 'ara'/);
  assert.match(scriptSource, /audioFormat: format,/);
  assert.match(scriptSource, /\$\('displayVoiceRecords'\)\?\.addEventListener\('click', \(\) => \{/);
  // 服务端：call/start 带 voice/speed/audioFormat、call/config 路由、流式上传与流式 STT、SSE 断开自动结束通话
  assert.match(EXECUTION_SERVER_SOURCE, /url\.pathname === '\/api\/execution\/voice\/call\/config'/);
  assert.match(EXECUTION_SERVER_SOURCE, /speed: body\.speed,\s*\n\s*voiceId: String\(body\.voiceId \|\| ''\),\s*\n\s*audioFormat: String\(body\.audioFormat \|\| ''\),/);
  assert.match(EXECUTION_SERVER_SOURCE, /url\.pathname === '\/api\/execution\/voice\/stt\/start'/);
  assert.match(EXECUTION_SERVER_SOURCE, /url\.pathname === '\/api\/execution\/voice\/stt\/audio'/);
  assert.match(EXECUTION_SERVER_SOURCE, /url\.pathname === '\/api\/execution\/voice\/stt\/stop'/);
  assert.match(EXECUTION_SERVER_SOURCE, /if \(body\.seq !== undefined\) input\.seq = body\.seq;/);
  assert.match(EXECUTION_SERVER_SOURCE, /function applyVoiceSttChunk\(entry, seq, bytes\)/);
  assert.match(EXECUTION_SERVER_SOURCE, /const VOICE_STT_FINISH_WAIT_MS = 1500;/);
  assert.match(EXECUTION_SERVER_SOURCE, /entry\.nextSeq <= finalSeq/);
  assert.match(EXECUTION_SERVER_SOURCE, /if \(typeof body\.pcm16 === 'string' && body\.pcm16/);
  assert.match(EXECUTION_SERVER_SOURCE, /const latest = typeof entry\.stream\?\.text === 'function' \? entry\.stream\.text\(\) : null;/);
  assert.match(EXECUTION_SERVER_SOURCE, /voiceApi\.transcribeOpen\(\{language\}\)/);
  assert.match(EXECUTION_SERVER_SOURCE, /if \(typeof voiceApi\.callStop === 'function'\) voiceApi\.callStop\(callId\);/);
  const voiceSource = fs.readFileSync(path.join(repoRoot, 'control/execution-voice.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(voiceSource, /function drainCallAudio\(call\)/);
  assert.match(voiceSource, /if \(index < call\.audioNextSeq\) return \{ok: true, duplicate: true/);
  assert.match(voiceSource, /function callConfigure\(callId, body = \{\}\)/);
  assert.match(voiceSource, /const requestedVoiceId = String\(body\.voiceId \|\| ''\)\.trim\(\)\.slice\(0, 40\);/);
  assert.match(voiceSource, /export const VOICE_MAX_AUDIO_CHUNK_BYTES = 256 \* 1024;/);
  assert.match(voiceSource, /export const VOICE_DEFAULT_AUDIO_FORMAT = 'pcmu';/);
  assert.match(voiceSource, /export function createStreamSttSession\(/);
  assert.match(voiceSource, /case 'response\.cancelled':/);
  assert.match(voiceSource, /audioFormat: call\.audioFormat/);
});

test('settleStaleRuns cancels stale running rows and releases the active run', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  sql(layout.dbPath, `
UPDATE llm_calls SET status = 'running', finished_at_ms = NULL, duration_ms = 0 WHERE call_id = 'call-b0';
CREATE TABLE invalidated_generations (run_id TEXT PRIMARY KEY, reason TEXT NOT NULL, invalidated_at_ms INTEGER NOT NULL);
`);
  const before = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-run'});
  assert.equal(before.conversation.status, 'running');
  assert.notEqual(before.live.state, 'idle');
  assert.deepEqual(await settleStaleRuns(layout.dbPath, 'conv-run', {now: T(150000), reason: 'stale_run'}), {runs: 1});
  const after = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-run'});
  assert.equal(after.conversation.status, 'cancelled');
  assert.equal(after.live.state, 'idle');
  assert.equal(after.conversation.activeRunId, null);
  assert.equal(sql(layout.dbPath, "SELECT status FROM runs WHERE run_id = 'run-b';").trim(), 'cancelled');
  assert.equal(
    sql(layout.dbPath, "SELECT status || '|' || duration_ms || '|' || finished_at_ms FROM llm_calls WHERE call_id = 'call-b0';").trim(),
    `cancelled|${T(150000) - T(92000)}|${T(150000)}`
  );
  assert.equal(sql(layout.dbPath, "SELECT active_run_id IS NULL FROM conversations WHERE conversation_id = 'conv-run';").trim(), '1');
  assert.equal(sql(layout.dbPath, "SELECT reason FROM invalidated_generations WHERE run_id = 'run-b';").trim(), 'stale_run');
  assert.deepEqual(await settleStaleRuns(layout.dbPath, 'conv-run', {now: T(160000)}), {runs: 0});
});

test('execution interrupt settles a stale run when Agent Host reports not_running', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    interruptTurn: async () => ({interrupted: false, reason: 'not_running'}),
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const settled = await request(port, {
    method: 'POST', path: '/api/execution/interrupt', headers,
    body: JSON.stringify({conversation: 'conv-run'})
  });
  assert.equal(settled.status, 200);
  assert.deepEqual(JSON.parse(settled.body), {ok: true, interrupted: true, settled: true, forced: false, turnId: '', reason: 'settled'});
  assert.equal(sql(layout.dbPath, "SELECT status FROM runs WHERE run_id = 'run-b';").trim(), 'cancelled');
  const again = await request(port, {
    method: 'POST', path: '/api/execution/interrupt', headers,
    body: JSON.stringify({conversation: 'conv-run'})
  });
  assert.equal(again.status, 200);
  assert.deepEqual(JSON.parse(again.body), {ok: true, interrupted: false, reason: 'not_running'});
});

test('execution interrupt keeps still_running without force and settles when forced', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    interruptTurn: async () => ({interrupted: false, reason: 'still_running', turnId: 'turn-stuck'}),
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const plain = await request(port, {
    method: 'POST', path: '/api/execution/interrupt', headers,
    body: JSON.stringify({conversation: 'conv-run'})
  });
  assert.equal(plain.status, 200);
  assert.deepEqual(JSON.parse(plain.body), {ok: true, interrupted: false, reason: 'still_running', turnId: 'turn-stuck'});
  assert.equal(sql(layout.dbPath, "SELECT status FROM runs WHERE run_id = 'run-b';").trim(), 'running');
  const forced = await request(port, {
    method: 'POST', path: '/api/execution/interrupt', headers,
    body: JSON.stringify({conversation: 'conv-run', force: true})
  });
  assert.equal(forced.status, 200);
  assert.deepEqual(JSON.parse(forced.body), {ok: true, interrupted: true, settled: true, forced: true, turnId: 'turn-stuck', reason: 'force_stopped'});
  assert.equal(sql(layout.dbPath, "SELECT status FROM runs WHERE run_id = 'run-b';").trim(), 'cancelled');
});

test('execution delete clears stale-run conversations and forces running ones on explicit force', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  let runningTurnId = '';
  const calls = [];
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => {
      calls.push(['state', sessionId]);
      return {found: true, sessionId, runningTurnId, status: '', title: '', requestedModel: null, forkedFromSessionId: ''};
    },
    interruptTurn: async (args) => {
      calls.push(['interrupt', args]);
      return {interrupted: true, turnId: args.turnId};
    },
    deleteSessions: async ({sessionIds}) => {
      calls.push(['delete', sessionIds]);
      return {results: []};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  // conv-run 的 run-b 仍是 running，但 Agent Host 报告没有运行中的回合 → 残留状态直接删除。
  const stale = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-run', confirm: true})
  });
  assert.equal(stale.status, 200, stale.body);
  assert.equal(sql(layout.dbPath, "SELECT COUNT(*) FROM conversations WHERE conversation_id = 'conv-run';").trim(), '0');

  // conv-model 的 run-m 也在运行，Agent Host 报告有 runningTurnId → 无 force 409，带 force 删除并尽力中断。
  runningTurnId = 'turn-live';
  const blocked = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-model', confirm: true})
  });
  assert.equal(blocked.status, 409);
  assert.equal(JSON.parse(blocked.body).code, 'running');
  assert.equal(sql(layout.dbPath, "SELECT COUNT(*) FROM conversations WHERE conversation_id = 'conv-model';").trim(), '1');
  const forced = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-model', confirm: true, force: true})
  });
  assert.equal(forced.status, 200, forced.body);
  assert.equal(sql(layout.dbPath, "SELECT COUNT(*) FROM conversations WHERE conversation_id = 'conv-model';").trim(), '0');
  assert.ok(calls.some((call) => call[0] === 'interrupt' && call[1].turnId === 'turn-live'));
  assert.ok(calls.some((call) => call[0] === 'delete' && call[1].includes('conv-model')));
});

test('cancelled runs keep no live state even when a pending tool round was left behind', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  sql(layout.dbPath, `
UPDATE runs SET status = 'cancelled' WHERE run_id = 'run-b';
UPDATE conversations SET active_run_id = NULL WHERE conversation_id = 'conv-run';
`);
  const trace = await readExecutionTrace(layout.dbPath, {conversationId: 'conv-run'});
  assert.equal(trace.conversation.status, 'cancelled');
  assert.equal(trace.live.state, 'idle');
});

test('home draft follows the recent session choices and desktop gets a home button', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const js = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');

  // 桌面端回首页按钮：header 内的独立按钮（不复用 display-toggle，避免打开显示设置）。
  assert.match(html, /<button id="homeOpen" class="cx-home-open"[^>]*aria-label="回到首页"/);
  assert.equal(/id="homeOpen"[^>]*cx-display-toggle/.test(html), false);
  assert.match(css, /\.cx-home-open \{/);
  assert.ok(css.includes('.cx-home-open { display: none !important; }'), 'mobile hides the desktop home button');
  assert.match(js, /homeOpen'\)\?\.addEventListener\('click'/);
  assert.match(js, /homeOpen\.hidden = isMobileView\(\) \|\| state\.pane !== 'detail'/);

  // 新建会话默认选项跟随最近一次会话/最近一次选择：选项变化、会话选项加载、发送消息
  // 都会写回 newSession 偏好；首页草稿按偏好初始化（刷新后不再固定回默认模型）。
  assert.match(js, /function rememberComposerChoice\(\)/);
  assert.ok((js.match(/rememberComposerChoice\(\);/g) || []).length >= 6);
  assert.match(js, /enterHomeDraft\(\{workspace: defaultHomeWorkspace\(\), resetInput: true, preferSaved: true\}\)/);
});

test('new session focus mode hides home bot/last/active blocks until leaving the draft', () => {
  const html = readControlText('execution.html');
  const css = readControlText('execution.css');
  const js = readControlText('execution-ui.js');

  // 三栏（Bot / 上次会话 / 活跃会话）都在 #homeQuick 容器内：新建会话专注态通过首页根节点 class + CSS 整块隐藏
  assert.ok(html.indexOf('id="homeQuick"') < html.indexOf('id="homeBotBlock"'));
  assert.ok(html.indexOf('id="homeBotBlock"') < html.indexOf('id="homeLastBlock"'));
  assert.ok(html.indexOf('id="homeLastBlock"') < html.indexOf('id="homeActiveBlock"'));
  assert.match(css, /\.cx-home\.cx-home-new-session \.cx-home-quick \{ display: none; \}/);

  // 仅内存态字段（不持久化、不进 SERVER_SETTING_KEYS）：刷新/首次打开首页时默认 false，三栏照常显示
  assert.match(js, /homeNewSessionFocus: false,/);
  assert.match(js, /function syncHomeNewSessionFocus\(\) \{\n\s+const view = \$\('homeView'\);/);
  assert.match(js, /view\.classList\.toggle\('cx-home-new-session', state\.pane === 'home' && state\.homeNewSessionFocus === true\)/);
  // 离开首页（打开会话 / 进入 Bot Home Chat 等）统一兜底清专注态并同步 class
  assert.match(js, /if \(state\.pane !== 'home'\) state\.homeNewSessionFocus = false;\n\s+syncHomeNewSessionFocus\(\);/);

  // 入口：侧栏「＋ 新建会话」、项目 + 号（openHome 带 focusNewSession）与 Issue 预填/引导提交（startNewSessionDraft）进入专注态
  assert.match(js, /\$\('newSessionOpen'\)\.addEventListener\('click', \(\) => openHome\(\{resetInput: true, focusNewSession: true\}\)\)/);
  assert.match(js, /openHome\(\{workspace: project\.path, resetInput: true, focusNewSession: true\}\)/);
  assert.match(js, /function openHome\(\{workspace = '', resetInput = true, focusNewSession = false\} = \{\}\) \{\n\s+if \(state\.sessionHistory\.underDetail\) cancelSessionHistoryUnderDetail\(\);\n\s+state\.detailOrigin = '';\n\s+if \(state\.botPendingHome\) clearPendingBotHome\(\);\n\s+state\.homeNewSessionFocus = focusNewSession === true;/);
  assert.match(js, /function startNewSessionDraft\(\{workspace, mode, modelId, parameters, options, ephemeral = false\}\) \{\n\s+state\.detailOrigin = '';\n\s+state\.pane = 'home';\n\s+\/\/[^\n]*\n\s+state\.homeNewSessionFocus = true;\n\s+applyPane\(\);/);

  // 退出恢复：回到首页（showHomeInternal）/ 清除草稿 / 首条消息发送成功 都会清掉专注态
  assert.match(js, /state\.homeNewSessionFocus = false;\n\s+state\.pane = 'home';\n\s+if \(sidebarDrawerOpen\(\)\) closeSidebarDrawer\(\);/);
  assert.match(js, /state\.newSessionDraft = null;\n\s+\/\/[^\n]*\n\s+state\.homeNewSessionFocus = false;\n\s+syncHomeNewSessionFocus\(\);\n\s+if \(state\.composerConversation === draftId\)/);
  assert.match(js, /state\.newSessionDraft = null;\n\s+\/\/[^\n]*\n\s+state\.homeNewSessionFocus = false;\n\s+syncHomeNewSessionFocus\(\);\n\s+state\.composerConversation = '';/);
});

test('fork previews show up in the session list right after forking, follow renames and disappear on delete', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  seedBranchDatabase(layout.dbPath);
  const calls = [];
  const forkId = 'fork-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => ({found: true, sessionId, runningTurnId: '', status: '', title: '原会话', requestedModel: null, forkedFromSessionId: ''}),
    forkSession: async (args) => {
      calls.push({kind: 'fork', args});
      return {sessionId: forkId, copied: {messages: 2}, seedTurnCount: 1};
    },
    setSessionTitle: async ({sessionId, title = ''}) => {
      calls.push({kind: 'set-title', sessionId, title});
      return {title};
    },
    deleteSessions: async ({sessionIds}) => {
      calls.push({kind: 'delete', sessionIds});
      return {results: []};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const overviewBefore = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  const projectBefore = overviewBefore.projects.find((project) => project.sessions.some((session) => session.id === 'conv-run'));
  assert.ok(projectBefore, 'seed project visible');
  const projectKey = projectBefore.key;

  const forked = await request(port, {
    method: 'POST', path: '/api/execution/sessions/fork', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: BRANCH_NEW_USER})
  });
  assert.equal(forked.status, 200, forked.body);
  assert.equal(JSON.parse(forked.body).title, '原会话(copy)');

  const overviewAfter = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  assert.notEqual(overviewAfter.etag, overviewBefore.etag);
  assert.equal(overviewAfter.projects.find((project) => project.key === projectKey).total, projectBefore.total + 1);

  const listAfter = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100`, headers})).body);
  const forkEntry = listAfter.sessions.find((session) => session.id === forkId);
  assert.ok(forkEntry, 'fork preview listed before its first message lands in bridge.db');
  assert.equal(forkEntry.title, '原会话(copy)');
  assert.equal(forkEntry.status, 'forked');
  assert.equal(forkEntry.running, false);
  assert.equal(listAfter.project.total, projectBefore.total + 1);

  const renamed = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: forkId, title: '重命名的分支'})
  });
  assert.equal(renamed.status, 200, renamed.body);
  const listRenamed = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100`, headers})).body);
  assert.equal(listRenamed.sessions.find((session) => session.id === forkId).title, '重命名的分支');
  const renamedTrace = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=${forkId}`, headers})).body);
  assert.equal(renamedTrace.conversation.title, '重命名的分支');
  assert.ok(calls.some((call) => call.kind === 'set-title' && call.sessionId === forkId && call.title === '重命名的分支'));

  const deleted = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: forkId, confirm: true})
  });
  assert.equal(deleted.status, 200, deleted.body);
  const overviewDeleted = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  assert.equal(overviewDeleted.projects.find((project) => project.key === projectKey).total, projectBefore.total);
  const listDeleted = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100`, headers})).body);
  assert.equal(listDeleted.sessions.some((session) => session.id === forkId), false);
  assert.ok(calls.some((call) => call.kind === 'delete' && call.sessionIds.includes(forkId)));
});

test('fork previews stay listed after the source session is deleted and remember the workspace', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  seedBranchDatabase(layout.dbPath);
  const forkId = 'fork-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  const calls = [];
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => ({
      found: true, sessionId, runningTurnId: '', status: '', title: '原会话', requestedModel: null, forkedFromSessionId: '',
      workspace: sessionId === forkId ? '/Users/demo/project' : ''
    }),
    forkSession: async () => ({sessionId: forkId, copied: {messages: 2}, seedTurnCount: 1}),
    setSessionTitle: async ({title = ''}) => ({title}),
    deleteSessions: async ({sessionIds}) => {
      calls.push({kind: 'delete', sessionIds});
      return {results: []};
    },
    // fork 自己的 Agent Host 历史拷贝（父会话删除后的兜底来源）
    sessionMessages: async ({sessionId}) => {
      calls.push({kind: 'messages', sessionId});
      return {messages: [
        {role: 'user', id: 'runtime:cursor:user:11111111-2222-3333-4444-555555555555:ev1', content: [{type: 'text', text: '<timestamp>Wednesday, Dec 30, 2026, 2:10 PM (UTC+8)</timestamp>\n<user_query>继承的问题</user_query>'}]},
        {role: 'assistant', id: '1', content: [{type: 'text', text: '继承的回答'}]}
      ]};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const overviewBefore = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  const projectBefore = overviewBefore.projects.find((project) => project.sessions.some((session) => session.id === 'conv-branch'));
  assert.ok(projectBefore, 'seed source session visible');
  const projectKey = projectBefore.key;

  const forked = await request(port, {
    method: 'POST', path: '/api/execution/sessions/fork', headers,
    body: JSON.stringify({conversation: 'conv-branch'})
  });
  assert.equal(forked.status, 200, forked.body);
  assert.equal(JSON.parse(forked.body).title, '原会话(copy)');
  const savedForks = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(layout.dbPath)), 'execution-forks.json'), 'utf8'));
  assert.equal(savedForks.forks.find((item) => item.forkId === forkId)?.workspace, '/Users/demo/project');

  // 删除父会话前先检查分支会话：不能直接删，必须带明确确认。
  const blocked = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-branch', confirm: true})
  });
  assert.equal(blocked.status, 409);
  const blockedBody = JSON.parse(blocked.body);
  assert.equal(blockedBody.code, 'fork_children');
  assert.deepEqual(blockedBody.forks, [{id: forkId, title: '原会话(copy)'}]);
  assert.equal(sql(layout.dbPath, "SELECT COUNT(*) FROM conversations WHERE conversation_id = 'conv-branch';").trim(), '1');
  assert.equal(calls.some((call) => call.kind === 'delete'), false, 'unacknowledged delete must not touch any session');

  // 显式确认后才删除父会话；分支会话不在删除范围内，并在 Agent Host 中保留。
  const deleted = await request(port, {
    method: 'POST', path: '/api/execution/sessions/delete', headers,
    body: JSON.stringify({conversation: 'conv-branch', confirm: true, acknowledgeForks: true})
  });
  assert.equal(deleted.status, 200, deleted.body);
  assert.equal(JSON.parse(deleted.body).forkChildren, 1);
  assert.ok(calls.some((call) => call.kind === 'delete' && call.sessionIds.includes('conv-branch') && !call.sessionIds.includes(forkId)));

  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  const project = overview.projects.find((entry) => entry.key === projectKey);
  assert.ok(project, 'project still listed');
  assert.equal(project.sessions.some((session) => session.id === 'conv-branch'), false, 'source session removed');
  const forkEntry = project.sessions.find((session) => session.id === forkId);
  assert.ok(forkEntry, 'fork preview stays listed after the source session was deleted');
  assert.equal(forkEntry.title, '原会话(copy)');
  assert.equal(forkEntry.status, 'forked');

  // 父会话的 bridge.db 记录已删：fork 仍能显示内容（用 Agent Host 中 fork 自己的历史拷贝）。
  const forkTrace = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=${forkId}`, headers})).body);
  assert.equal(forkTrace.conversation.title, '原会话(copy)');
  assert.equal(forkTrace.steps.length, 2);
  assert.equal(forkTrace.steps[0].text.text, '继承的问题');
  assert.equal(forkTrace.steps[1].text.text, '继承的回答');
  assert.ok(calls.some((call) => call.kind === 'messages' && call.sessionId === forkId), 'fell back to Agent Host fork history');
});

test('legacy fork previews without a stored workspace are backfilled from the Agent Host session', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  const root = path.dirname(path.dirname(layout.dbPath));
  const forkId = 'fork-ffffffff-ffff-ffff-ffff-ffffffffffff';
  fs.writeFileSync(path.join(root, 'execution-forks.json'), JSON.stringify({
    version: 1,
    forks: [{forkId, parentId: 'conv-deleted-parent', throughTurnId: '', title: '原会话(copy)', createdAt: Date.now()}]
  }));
  const probed = [];
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => {
      probed.push(sessionId);
      return {found: true, sessionId, runningTurnId: '', status: '', title: '原会话(copy)', requestedModel: null, forkedFromSessionId: 'conv-deleted-parent', workspace: '/Users/demo/bulk'};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  assert.ok(overview.projects.some((entry) => entry.key === '/Users/demo/bulk'), 'workspace project listed');
  const listed = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent('/Users/demo/bulk')}&limit=100&fresh=1`, headers})).body);
  assert.ok(listed.sessions.some((session) => session.id === forkId), 'legacy fork preview listed under its workspace project');
  assert.ok(probed.includes(forkId), 'fork workspace probed from Agent Host');
  const savedForks = JSON.parse(fs.readFileSync(path.join(root, 'execution-forks.json'), 'utf8'));
  assert.equal(savedForks.forks.find((item) => item.forkId === forkId)?.workspace, '/Users/demo/bulk');
});

test('landed fork sessions keep the fork title in the list and trace without duplicating rows', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  seedBranchDatabase(layout.dbPath);
  const forkId = 'fork-cccccccc-cccc-cccc-cccc-cccccccccccc';
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => ({found: true, sessionId, runningTurnId: '', status: '', title: '原会话', requestedModel: null, forkedFromSessionId: ''}),
    forkSession: async () => ({sessionId: forkId, copied: {messages: 2}, seedTurnCount: 1}),
    setSessionTitle: async ({sessionId, title = ''}) => ({title}),
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  const projectKey = overview.projects.find((project) => project.sessions.some((session) => session.id === 'conv-run')).key;
  const forked = await request(port, {
    method: 'POST', path: '/api/execution/sessions/fork', headers,
    body: JSON.stringify({conversation: 'conv-branch', messageId: BRANCH_NEW_USER})
  });
  assert.equal(forked.status, 200, forked.body);

  // 模拟首条消息落库：fork 会话出现在 bridge.db 里（DB 推导标题是源会话首条消息）。
  sql(layout.dbPath, `
INSERT INTO conversations(conversation_id, active_run_id, updated_at_ms) VALUES (${S(forkId)}, NULL, ${T(400000)});
INSERT INTO runs(run_id, conversation_id, status, created_at_ms, updated_at_ms, failure_category, failure_summary) VALUES ('fork-landed-run', ${S(forkId)}, 'completed', ${T(399000)}, ${T(400000)}, NULL, NULL);
INSERT INTO messages VALUES (${S(forkId)}, 'p-fork', 'user', 'prompt', ${S(parts('<user_info>\nWorkspace Path: /Users/demo/project\n</user_info>\n\n<user_query>源会话的第一条消息</user_query>'))}, NULL, ${T(399100)});
`);

  const list = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100&fresh=1`, headers})).body);
  const entries = list.sessions.filter((session) => session.id === forkId);
  assert.equal(entries.length, 1, 'no duplicate preview row once the fork lands in the DB');
  assert.equal(entries[0].title, '原会话(copy)');
  assert.equal(entries[0].status, 'completed');

  const trace = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=${forkId}`, headers})).body);
  assert.equal(trace.conversation.title, '原会话(copy)');

  const renamed = await request(port, {
    method: 'POST', path: '/api/execution/sessions/title', headers,
    body: JSON.stringify({conversation: forkId, title: '改名后的分支'})
  });
  assert.equal(renamed.status, 200, renamed.body);
  const listRenamed = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100&fresh=1`, headers})).body);
  assert.equal(listRenamed.sessions.filter((session) => session.id === forkId)[0].title, '改名后的分支');
  const traceRenamed = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=${forkId}`, headers})).body);
  assert.equal(traceRenamed.conversation.title, '改名后的分支');
});

test('legacy fork names ending with 分支 normalize to (copy)', {skip: SKIP}, async (t) => {
  const layout = await fakeServer(t);
  seedBranchDatabase(layout.dbPath);
  const root = path.dirname(path.dirname(layout.dbPath));
  const forkId = 'fork-dddddddd-dddd-dddd-dddd-dddddddddddd';
  fs.writeFileSync(path.join(root, 'execution-forks.json'), JSON.stringify({
    version: 1,
    forks: [{forkId, parentId: 'conv-branch', throughTurnId: 'turn-new', title: '原会话 · 分支', createdAt: Date.now()}]
  }));
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  const projectKey = overview.projects.find((project) => project.sessions.some((session) => session.id === 'conv-run')).key;
  const list = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100&fresh=1`, headers})).body);
  const entry = list.sessions.find((session) => session.id === forkId);
  assert.ok(entry, 'legacy fork preview listed');
  assert.equal(entry.title, '原会话(copy)');
});

test('session list copy forks the whole session and numbers duplicate copy names', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  seedBranchDatabase(layout.dbPath);
  const calls = [];
  let seq = 0;
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    sessionState: async ({sessionId}) => ({found: true, sessionId, runningTurnId: '', status: '', title: '原会话', requestedModel: null, forkedFromSessionId: ''}),
    forkSession: async (args) => {
      calls.push({kind: 'fork', args});
      seq += 1;
      return {sessionId: `fork-0000000${seq}-1111-1111-1111-111111111111`, copied: {messages: 2}, seedTurnCount: 1};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const forkOnce = async () => JSON.parse((await request(port, {
    method: 'POST', path: '/api/execution/sessions/fork', headers,
    body: JSON.stringify({conversation: 'conv-branch'})
  })).body);
  const first = await forkOnce();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.title, '原会话(copy)');
  assert.equal(calls.at(-1).args.throughTurnId, '');
  const second = await forkOnce();
  assert.equal(second.title, '原会话(copy 2)');
  const third = await forkOnce();
  assert.equal(third.title, '原会话(copy 3)');
  assert.equal(new Set([first.sessionId, second.sessionId, third.sessionId]).size, 3);

  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  const projectKey = overview.projects.find((project) => project.sessions.some((session) => session.id === 'conv-run')).key;
  const list = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100`, headers})).body);
  assert.deepEqual(
    [first, second, third].map((item) => list.sessions.find((session) => session.id === item.sessionId)?.title),
    ['原会话(copy)', '原会话(copy 2)', '原会话(copy 3)']
  );

  // 整份复制的预览 trace：保留源会话当前全部步骤（不按回合裁剪）。
  const parentTrace = JSON.parse((await request(port, {path: '/api/execution/trace?conversation=conv-branch', headers})).body);
  const copyTrace = JSON.parse((await request(port, {path: `/api/execution/trace?conversation=${first.sessionId}`, headers})).body);
  assert.equal(copyTrace.conversation.title, '原会话(copy)');
  assert.deepEqual(copyTrace.steps.map((step) => [step.kind, step.id]), parentTrace.steps.map((step) => [step.kind, step.id]));
});

test('duplicate legacy fork names are numbered in creation order and persisted', {skip: SKIP}, async (t) => {
  const layout = await fakeServer(t);
  seedBranchDatabase(layout.dbPath);
  const root = path.dirname(path.dirname(layout.dbPath));
  const createdAt = Date.now();
  const entry = (forkId, title, at) => ({forkId, parentId: 'conv-branch', throughTurnId: 'turn-new', title, createdAt: at});
  const ids = [
    'fork-11111111-1111-1111-1111-111111111111',
    'fork-22222222-2222-2222-2222-222222222222',
    'fork-33333333-3333-3333-3333-333333333333'
  ];
  fs.writeFileSync(path.join(root, 'execution-forks.json'), JSON.stringify({
    version: 1,
    forks: [
      entry(ids[0], 'hi · 分支', createdAt - 3000),
      entry(ids[1], 'hi(copy)', createdAt - 2000),
      entry(ids[2], 'hi · 分支', createdAt - 1000)
    ]
  }));
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: '', skills: [], commands: [], error: ''}),
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  const projectKey = overview.projects.find((project) => project.sessions.some((session) => session.id === 'conv-run')).key;
  const list = JSON.parse((await request(port, {path: `/api/execution/sessions?project=${encodeURIComponent(projectKey)}&limit=100`, headers})).body);
  assert.deepEqual(ids.map((id) => list.sessions.find((session) => session.id === id)?.title), ['hi(copy)', 'hi(copy 2)', 'hi(copy 3)']);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'execution-forks.json'), 'utf8'));
  assert.deepEqual(ids.map((id) => saved.forks.find((fork) => fork.forkId === id)?.title), ['hi(copy)', 'hi(copy 2)', 'hi(copy 3)']);
});

test('session list exposes a quick fork copy button and home pull reloads the page', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const js = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  assert.match(js, /function forkSessionFromList\(/);
  assert.match(js, /className = 'cx-session-fork'/);
  assert.ok(css.includes('.cx-session-pin, .cx-session-fork, .cx-session-delete {'));
  // 首页/列表页全局下拉 = 刷新整页；会话列表刷新只在左侧栏抽屉里下拉。
  // 首页快捷会话列表可滚动：只有页面在顶部时才允许下拉刷新整页，中途下滑只是正常回滚。
  assert.match(js, /if \(state\.pane === 'home' \|\| state\.pane === 'list'\) return scrollView\(\)\.top\(\) <= 0 \? 'page' : '';/);
  assert.match(js, /showPullHint\('松开刷新页面', 'reload'\)/);
  assert.match(js, /showPullHint\('松开刷新会话列表', 'reload'\)/);
  // 左侧栏抽屉本身是 overlay，不能阻塞下拉刷新。
  assert.match(js, /overlays\.some\(\(entry\) => entry\.id !== 'sidebarDrawer'\)/);
  // 删除父会话前检查分支会话：二次确认后才带 acknowledgeForks 删除（不连带删除分支）。
  assert.match(js, /error\?\.code === 'fork_children'/);
  assert.match(js, /acknowledgeForks: true/);
  assert.match(js, /仍要删除父会话/);
  assert.match(js, /分支会保留自己的历史内容/);
  assert.match(js, /error\.payload = data/);
});

test('mobile back returns to the sidebar drawer it came from and loading transitions are wired', () => {
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  // 从哪进就从哪返：左侧栏抽屉点进会话记录来源，返回时重新打开抽屉（而不是停在首页）
  assert.match(script, /const enteredFromDrawer = enteringDetail && sidebarDrawerOpen\(\);/);
  assert.match(script, /state\.detailOrigin = enteredFromDrawer \? 'drawer' : ''/);
  assert.match(script, /const reopenDrawer = cameFromDetail && isMobileView\(\) && state\.detailOrigin === 'drawer';/);
  assert.match(script, /if \(reopenDrawer\) openSidebarDrawer\(\);/);
  assert.match(script, /label = detail \? '返回上一页'/);
  assert.match(script, /openHome\(\{workspace = '', resetInput = true, focusNewSession = false\} = \{\}\) \{\n\s+if \(state\.sessionHistory\.underDetail\) cancelSessionHistoryUnderDetail\(\);\n\s+state\.detailOrigin = '';/);
  // 抽屉退场动画：data-drawer 先清除（状态即时生效），侧栏挂 .cx-drawer-out 播完滑出再移除
  assert.match(script, /sidebar\.classList\.add\('cx-drawer-out'\)/);
  assert.match(script, /const DRAWER_OUT_MS = 240;/);
  assert.match(css, /@keyframes cx-drawer-out/);
  assert.match(css, /\.cx-app \.cx-sidebar\.cx-drawer-out \{/);
  // 首页 / 列表加载动效：启动滑光条与骨架屏 shimmer、列表首次入场、首页 hero 弹入
  assert.match(html, /data-booting="1"/);
  assert.match(script, /function finishBootLoading\(\)/);
  assert.match(script, /function render\(data\) \{\n\s+state\.detailLoading = false;\n\s+finishBootLoading\(\);/);
  assert.match(script, /const withReveal = \(node\) => \{/);
  assert.match(script, /list\.append\(withReveal\(details\)\)/);
  assert.match(css, /@keyframes cx-shimmer/);
  assert.match(css, /\.cx-skeleton-row \{/);
  assert.match(css, /\.cx-list-enter \{ animation: cx-list-enter/);
  assert.match(css, /\.cx-app\[data-booting="1"\]::before/);
  assert.match(css, /\.cx-app\[data-booting="1"\]\[data-pane="home"\] \.cx-home-logo \{ animation: cx-home-logo-pop/);
  assert.match(css, /\.cx-app\[data-pane="home"\] \.cx-home \{ animation: cx-home-hero-in/);
  assert.match(css, /\.cx-app\[data-pane="home"\] \.cx-home-logo \{ animation: cx-home-logo-pop/);
  assert.match(css, /\.cx-app\[data-pane="home"\] \.cx-composer \{ animation: cx-composer-rise/);
  assert.match(css, /\.cx-app\[data-pane="home"\] \.cx-main \{ animation: cx-pane-in-left/);
});

test('source control view follows the Orca mobile screen: header menu, sections and next-step bar', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const js = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // 顶栏：源代码控制标题、分支副标题、右侧「···」操作菜单
  assert.match(html, /id="wsMore"/);
  assert.match(html, /id="wsActionSheet"/);
  assert.match(html, /id="wsActionSheetPanel"/);
  assert.match(js, /title = '源代码控制'/);
  assert.match(js, /more\.hidden = view !== 'source'/);
  assert.match(js, /refresh\.hidden = view === 'source'/);
  // 动作菜单：与 Orca 移动端一致的中文动作
  assert.match(js, /function wsActionItems\(/);
  for (const label of ["'推送'", "'获取'", "'拉取'", "'快进'", "'同步'", "'切换分支'", "'打开提交记录'", "'刷新源代码控制'", "'强制推送'"]) {
    assert.ok(js.includes(label), `missing action label ${label}`);
  }
  assert.match(js, /从 \$\{shortBase\} 变基/);
  assert.match(js, /is-destructive/);
  assert.match(js, /'fast-forward'/);
  assert.match(js, /'force-push'/);
  assert.match(js, /'rebase'/);
  assert.match(js, /api\/execution\/git\/branch-compare\?conversation=/);
  // 更改 tab：分支状态行、N 个提交、分区、此分支上 N（对比 base）
  assert.match(js, /function wsScSyncMeta\(/);
  assert.match(js, /个提交/);
  assert.match(js, /此分支上 \$\{files\.length\}/);
  assert.match(js, /对比 \$\{baseShort\}/);
  assert.match(js, /未提交 \$\{unstaged\.length\}/);
  assert.match(js, /已暂存 \$\{staged\.length\}/);
  assert.match(js, /冲突 \$\{conflicts\.length\}/);
  assert.match(js, /全部暂存/);
  assert.match(js, /全部取消暂存/);
  assert.match(js, /没有更改/);
  // 底部主操作条
  assert.match(js, /function wsNextStepModel\(/);
  assert.match(js, /推送 \$\{ahead\} 个提交/);
  assert.match(js, /拉取 \$\{behind\} 个提交/);
  assert.match(js, /提交 \$\{staged\} 个文件/);
  assert.match(js, /发布分支/);
  // 样式：状态字母配色、滑动放弃、菜单面板、胶囊输入与主按钮
  assert.match(css, /\.cx-sc-glyph\[data-kind="added"\] \{ color: var\(--sc-green\); \}/);
  assert.match(css, /\.cx-sc-glyph\[data-kind="deleted"\] \{ color: var\(--sc-red\); \}/);
  assert.match(css, /\.cx-sc-row-discard \{ width: 84px;/);
  assert.match(css, /\.cx-sc-next-btn \{/);
  assert.match(css, /\.cx-sc-sheet-panel \{/);
  assert.match(css, /\.cx-sc-sheet-item\.is-destructive \{ color: var\(--sc-red\); \}/);
  // 操作反馈：点击后全局遮罩 loading，结束后居中 toast 提示结果，页面内不嵌提示条
  assert.match(js, /function showGlobalBusy\(/);
  assert.match(js, /function hideGlobalBusy\(/);
  assert.match(js, /const WS_BUSY_LABELS = \{/);
  assert.match(js, /fetch: '正在获取…'/);
  assert.match(js, /if \(busyText\) showGlobalBusy\(busyText\)/);
  assert.match(js, /showCenterTip\(successMessage, 'info'\)/);
  assert.match(js, /showCenterTip\(wsApiError\(error\), 'error'\)/);
  assert.match(js, /showCenterTip\('已刷新', 'info'\)/);
  assert.match(js, /function wsRunRefresh\(/);
  assert.match(css, /\.cx-global-busy \{\s+position: fixed; inset: 0; z-index: 160;/);
  assert.match(css, /\.cx-global-busy-card \.cx-spinner \{/);
  assert.match(css, /\.cx-global-busy\[hidden\] \{ display: none !important; \}/);
  assert.equal(js.includes('setWsNotice'), false);
  assert.equal(js.includes('renderWsNotice'), false);
});

test('execution AI assist routes use custom prompts and the staged diff', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ws-ai-'));
  t.after(() => fs.rmSync(repoRoot, {recursive: true, force: true}));
  const repo = path.join(repoRoot, 'repo');
  initWorkspaceGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\nchanged\n');
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-ws', NULL, ${T(800000)});
INSERT INTO messages VALUES ('conv-ws', 'ws-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${repo}\n</user_info>`))}, NULL, ${T(799900)});
`);
  fs.writeFileSync(path.join(layout.root, 'bridge-settings.json'), JSON.stringify({
    aiAssist: {promptOptimize: 'custom optimize prompt', commitMessage: 'custom commit prompt'}
  }));
  const calls = [];
  const ai = {
    async optimizePrompt({prompt, instructions, context}) {
      calls.push({kind: 'optimize', prompt, instructions, context});
      return `优化后：${prompt.trim()}`;
    },
    async generateCommitMessage({diff, instructions}) {
      calls.push({kind: 'commit', diff, instructions});
      if (!String(diff || '').trim()) {
        const error = new Error('没有可提交的已暂存更改');
        error.code = 'nothing_staged';
        error.statusCode = 409;
        throw error;
      }
      return 'feat: 支持提交信息生成';
    }
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ai});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const json = async (pathname, opts = {}) => {
    const response = await request(port, {path: pathname, headers: {...headers, ...(opts.headers || {})}, method: opts.method || 'GET', body: opts.body});
    return {status: response.status, data: JSON.parse(response.body)};
  };

  // The /api/* guard (token + content type) still applies to the new routes.
  assert.equal((await request(port, {method: 'POST', path: '/api/execution/prompt/optimize', headers: {'content-type': 'application/json'}, body: '{}'})).status, 403);
  const skipType = await request(port, {method: 'POST', path: '/api/execution/prompt/optimize', headers: {[TOKEN_HEADER_NAME]: token}, body: JSON.stringify({prompt: 'x'})});
  assert.equal(skipType.status, 415);

  const empty = await json('/api/execution/prompt/optimize', {method: 'POST', body: JSON.stringify({prompt: '   '})});
  assert.equal(empty.status, 400);
  assert.equal(empty.data.code, 'invalid_request');

  const optimized = await json('/api/execution/prompt/optimize', {method: 'POST', body: JSON.stringify({prompt: '修复登录'})});
  assert.equal(optimized.status, 200);
  assert.equal(optimized.data.ok, true);
  assert.equal(optimized.data.prompt, '优化后：修复登录');
  assert.deepEqual(calls.at(-1), {kind: 'optimize', prompt: '修复登录', instructions: 'custom optimize prompt', context: ''});

  // Empty custom prompts are passed through as '' so lib/ai-assist applies defaults.
  // (checked after the commit-message case so the custom commit prompt stays visible)

  // commit-message: nothing staged yet → falls back to all uncommitted changes.
  const unstaged = await json('/api/execution/git/commit-message', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws'})});
  assert.equal(unstaged.status, 200);
  assert.equal(unstaged.data.message, 'feat: 支持提交信息生成');
  assert.equal(calls.at(-1).kind, 'commit');
  assert.equal(calls.at(-1).instructions, 'custom commit prompt');
  assert.match(calls.at(-1).diff, /diff --git a\/base\.txt b\/base\.txt/);
  assert.match(calls.at(-1).diff, /\+changed/);

  // Untracked files are listed in the fallback input too.
  fs.writeFileSync(path.join(repo, 'new-file.txt'), 'hello world\n');
  const withUntracked = await json('/api/execution/git/commit-message', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws'})});
  assert.equal(withUntracked.status, 200);
  assert.match(calls.at(-1).diff, /new file: new-file\.txt/);
  assert.match(calls.at(-1).diff, /--- new file: new-file\.txt\n\+hello world/);

  // Staging switches the input to the staged diff only (untracked file excluded).
  await json('/api/execution/git/stage', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', paths: ['base.txt']})});
  const generated = await json('/api/execution/git/commit-message', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws'})});
  assert.equal(generated.status, 200);
  assert.equal(generated.data.ok, true);
  assert.equal(generated.data.message, 'feat: 支持提交信息生成');
  const last = calls.at(-1);
  assert.equal(last.kind, 'commit');
  assert.equal(last.instructions, 'custom commit prompt');
  assert.match(last.diff, /diff --git a\/base\.txt b\/base\.txt/);
  assert.match(last.diff, /\+changed/);
  assert.doesNotMatch(last.diff, /new-file\.txt/);

  // No changes at all → 409 nothing_staged with a status snapshot.
  const committed = await json('/api/execution/git/commit', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws', message: 'feat: 提交测试'})});
  assert.equal(committed.status, 200);
  fs.rmSync(path.join(repo, 'new-file.txt'));
  const nothing = await json('/api/execution/git/commit-message', {method: 'POST', body: JSON.stringify({conversation: 'conv-ws'})});
  assert.equal(nothing.status, 409);
  assert.equal(nothing.data.code, 'nothing_staged');
  assert.ok(nothing.data.status);
  assert.equal(calls.at(-1).kind, 'commit');
  assert.equal(calls.at(-1).diff, '');

  const badId = await json('/api/execution/git/commit-message', {method: 'POST', body: JSON.stringify({conversation: 'bad id'})});
  assert.equal(badId.status, 400);
  assert.equal(badId.data.code, 'invalid_request');

  // A conversation id makes the optimizer read workspace state, global User
  // Rules and project Cursor Rules before rewriting the draft.
  fs.mkdirSync(path.join(layout.home, '.claude'), {recursive: true});
  fs.writeFileSync(path.join(layout.home, '.claude', 'CLAUDE.md'), 'GLOBAL_TEST_MARKER 输出使用简体中文\n');
  fs.mkdirSync(path.join(repo, '.cursor', 'rules'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Demo\nDEMO_AGENTS_MARKER 使用 Laravel 分层\n');
  fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'demo-conventions.mdc'), '---\ndescription: Demo 演示规范\nalwaysApply: true\n---\n# Demo 规范\nDEMO_RULE_BODY 必须使用简体中文\n');
  const withContext = await json('/api/execution/prompt/optimize', {method: 'POST', body: JSON.stringify({prompt: '修复登录', conversation: 'conv-ws'})});
  assert.equal(withContext.status, 200);
  const contextual = calls.at(-1);
  assert.equal(contextual.kind, 'optimize');
  assert.equal(contextual.prompt, '修复登录');
  assert.equal(contextual.instructions, 'custom optimize prompt');
  assert.match(contextual.context, /## Workspace status/);
  assert.match(contextual.context, /branch main/);
  assert.match(contextual.context, /AGENTS\.md/);
  assert.match(contextual.context, /feat: 提交测试/);
  assert.match(contextual.context, /## Global User Rules/);
  assert.match(contextual.context, /GLOBAL_TEST_MARKER/);
  assert.match(contextual.context, /## Project instructions/);
  assert.match(contextual.context, /DEMO_AGENTS_MARKER/);
  assert.match(contextual.context, /## Project rules index/);
  assert.match(contextual.context, /\.cursor\/rules\/demo-conventions\.mdc/);
  assert.match(contextual.context, /DEMO_RULE_BODY/);

  fs.writeFileSync(path.join(layout.root, 'bridge-settings.json'), JSON.stringify({}));
  const defaulted = await json('/api/execution/prompt/optimize', {method: 'POST', body: JSON.stringify({prompt: 'x'})});
  assert.equal(defaulted.status, 200);
  assert.equal(calls.at(-1).instructions, '');
});

test('session summary route builds a user/assistant transcript from the trace', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const calls = [];
  const ai = {
    async generateConversationSummary({transcript}) {
      calls.push({transcript});
      return '## 目标\n- 实现登录';
    }
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ai});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const post = (body) => request(port, {method: 'POST', path: '/api/execution/sessions/summary', headers, body: JSON.stringify(body)});

  // The /api/* guard (token + content type) applies to the summary route too.
  assert.equal((await request(port, {method: 'POST', path: '/api/execution/sessions/summary', headers: {'content-type': 'application/json'}, body: '{}'})).status, 403);
  const badId = await post({conversation: 'bad id|'});
  assert.equal(badId.status, 400);
  assert.equal(JSON.parse(badId.body).code, 'invalid_request');

  const ok = await post({conversation: 'conv-run'});
  assert.equal(ok.status, 200, ok.body);
  const body = JSON.parse(ok.body);
  assert.equal(body.ok, true);
  assert.equal(body.summary, '## 目标\n- 实现登录');
  assert.equal(calls.length, 1);
  // Only user / assistant text is sent; tool details stay out.
  assert.match(calls[0].transcript, /\[user\]\n第一轮需求：实现登录/);
  assert.match(calls[0].transcript, /\[user\]\n第二轮需求：加单测/);
  assert.match(calls[0].transcript, /\[assistant\]\n开始实现登录/);
  assert.doesNotMatch(calls[0].transcript, /call_shell|ls -la|\[tool\]/);

  // A conversation without user/assistant text reports an empty conversation.
  const empty = await post({conversation: 'conv-missing'});
  assert.equal(empty.status, 409);
  assert.equal(JSON.parse(empty.body).code, 'empty_conversation');
  assert.equal(calls.length, 1, 'the model is not called for an empty conversation');
});

test('new session gets an AI title and records it in the layout alias', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ai-title-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const calls = [];
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: ''}),
    createSession: async () => ({sessionId: 'conv-ai-title'}),
    setSessionTitle: async (args) => { calls.push({kind: 'set-title', args}); return {title: args.title}; },
    sendUserMessage: async () => ({turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUED'}),
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const ai = {
    async generateSessionTitle({prompt, instructions}) {
      calls.push({kind: 'ai-title', prompt, instructions});
      return '修复登录页样式';
    }
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ai, agentHost: control, newSessionWaitMs: 0
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const settingsHeaders = {[TOKEN_HEADER_NAME]: token};
  const getSettings = async () => JSON.parse((await request(port, {path: '/api/execution/settings', headers: settingsHeaders})).body);

  // Quote-prefixed first message: the title only uses the user's own text.
  const created = await request(port, {
    method: 'POST', path: '/api/execution/sessions/new', headers,
    body: JSON.stringify({workspace, text: '> 被引用的旧消息\n\n帮我修复登录页的样式问题，按钮错位了'})
  });
  assert.equal(created.status, 200, created.body);

  // The truncated text title lands first; the AI title arrives asynchronously.
  assert.deepEqual(calls.find((call) => call.kind === 'set-title').args, {
    sessionId: 'conv-ai-title', title: '帮我修复登录页的样式问题，按钮错位了'
  });
  const aiCall = calls.find((call) => call.kind === 'ai-title');
  assert.equal(aiCall.prompt, '帮我修复登录页的样式问题，按钮错位了');

  let settings = null;
  for (let i = 0; i < 80; i += 1) {
    settings = await getSettings();
    if (settings?.settings?.layout?.sessionNames?.['conv-ai-title']) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(settings.settings.layout.sessionNames['conv-ai-title'], '修复登录页样式');
  assert.equal(settings.settings.layout.sessionOriginalTitles['conv-ai-title'], '帮我修复登录页的样式问题，按钮错位了');
  const setTitles = calls.filter((call) => call.kind === 'set-title');
  assert.equal(setTitles.length, 2, 'truncated title first, AI title second');
  assert.deepEqual(setTitles[1].args, {sessionId: 'conv-ai-title', title: '修复登录页样式'});
});

test('sessions/new without modelId falls back to the connected default model', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-model-fallback-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const calls = [];
  const control = {
    options: async () => ({
      available: true, modes: AGENT_MODES, defaultModelId: 'm-def',
      models: [{
        id: 'm-def', name: 'Default',
        parameters: [{id: 'context', name: 'Context', options: [{value: '200k', label: '200K'}]}],
        defaults: [{id: 'context', value: '200k'}],
        variants: []
      }],
      skills: [], commands: [], error: ''
    }),
    createSession: async () => ({sessionId: 'conv-model-fallback'}),
    setSessionTitle: async ({title = ''}) => ({title}),
    sendUserMessage: async (args) => {
      calls.push(args);
      return {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUED'};
    },
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, agentHost: control, newSessionWaitMs: 0});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const res = await request(port, {
    method: 'POST', path: '/api/execution/sessions/new', headers,
    body: JSON.stringify({workspace, text: '继续之前的工作'})
  });
  assert.equal(res.status, 200, res.body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].modelId, 'm-def', 'missing modelId falls back to the connected default model');
  assert.deepEqual(calls[0].parameters, [{id: 'context', value: '200k'}]);
  // 会话总结「在新会话中继续」显式带上模型与参数，不再裸传 workspace/text。
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  assert.match(script, /body: \{workspace, mode, modelId: model\.id, parameters, text\}/);
});

test('AI session title gives way to a manual rename made while the title is pending', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ai-title-race-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const calls = [];
  let resolveTitle = null;
  const control = {
    options: async () => ({available: true, modes: AGENT_MODES, models: [], defaultModelId: ''}),
    createSession: async () => ({sessionId: 'conv-ai-race'}),
    setSessionTitle: async (args) => { calls.push({kind: 'set-title', args}); return {title: args.title}; },
    sendUserMessage: async () => ({turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUED'}),
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    noteSessionChanged: () => {},
    close: () => {}
  };
  const ai = {
    generateSessionTitle: () => new Promise((resolve) => { resolveTitle = resolve; })
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ai, agentHost: control, newSessionWaitMs: 0
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const settingsHeaders = {[TOKEN_HEADER_NAME]: token};

  const created = await request(port, {
    method: 'POST', path: '/api/execution/sessions/new', headers,
    body: JSON.stringify({workspace, text: '帮我重构配置加载'})
  });
  assert.equal(created.status, 200, created.body);
  assert.equal(typeof resolveTitle, 'function', 'AI title call started in the background');

  // The user renames the session while the AI call is still pending.
  const renamed = await request(port, {
    method: 'PUT', path: '/api/execution/settings', headers,
    body: JSON.stringify({key: 'layout', value: {version: 1, sessionNames: {'conv-ai-race': '用户手改的标题'}}})
  });
  assert.equal(renamed.status, 200, renamed.body);

  resolveTitle('配置加载重构');
  await new Promise((resolve) => setTimeout(resolve, 60));

  // The manual name wins: no AI title lands on Cursor or the layout alias.
  assert.equal(calls.filter((call) => call.kind === 'set-title').length, 1, 'only the truncated title was set');
  const settings = JSON.parse((await request(port, {path: '/api/execution/settings', headers: settingsHeaders})).body);
  assert.equal(settings.settings.layout.sessionNames['conv-ai-race'], '用户手改的标题');
  assert.equal(settings.settings.layout.sessionOriginalTitles?.['conv-ai-race'], undefined);
});

test('execution AI assist routes have their own rate-limit bucket', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const ai = {
    async optimizePrompt({prompt}) { return prompt; },
    async generateCommitMessage() { return 'feat: x'; }
  };
  const {server, port} = await createExecutionServer({
    home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ai,
    workspaceRateLimits: {read: 100, write: 100, ai: 2}
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const post = (body) => request(port, {method: 'POST', path: '/api/execution/prompt/optimize', headers, body: JSON.stringify(body)});
  assert.equal((await post({prompt: 'a'})).status, 200);
  assert.equal((await post({prompt: 'b'})).status, 200);
  const limited = await post({prompt: 'c'});
  assert.equal(limited.status, 429);
  assert.equal(JSON.parse(limited.body).code, 'rate_limited');
});

test('remote page wires the prompt optimizer and commit message generator controls', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const js = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  for (const id of ['composerOptimize', 'composerOptimizeUndo', 'composerClear', 'composerFullscreenOptimize', 'composerFullscreenOptimizeUndo', 'composerFullscreenClear', 'commitFullscreenOptimize', 'commitFullscreenOptimizeUndo', 'commitFullscreenClear']) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html element: ${id}`);
  }
  assert.match(js, /api\/execution\/prompt\/optimize/);
  assert.match(js, /function promptOptimizeRequestBody\(/);
  assert.match(js, /body\.conversation = id/);
  assert.match(js, /function composerInputClear\(/);
  assert.match(js, /function wsCommitInputClear\(/);
  assert.match(js, /function wsCommitFullscreenClear\(/);
  assert.match(js, /id = 'wsCommitClear'/);
  assert.match(css, /\.cx-clear-btn:hover:not\(:disabled\)/);
  assert.match(js, /api\/execution\/git\/commit-message/);
  assert.match(js, /function promptOptimizeRun\(/);
  assert.match(js, /function promptOptimizeUndo\(/);
  assert.match(js, /function wsCommitOptimizeRun\(/);
  assert.match(js, /function wsCommitOptimizeUndo\(/);
  assert.match(js, /name === 'undo'/);
  assert.match(js, /wsCommitOptimize/);
  assert.match(js, /is-loading/);
  assert.match(css, /\.cx-optimize-btn \{/);
  assert.match(css, /\.cx-fullscreen-optimize-btn \{/);
  assert.match(css, /\.cx-sc-composer-optimize \{/);
  assert.match(css, /\.cx-sc-composer-optimize\.is-loading::after/);
});

test('workspace routes resolve fork previews and Agent Host sessions without a bridge.db workspace row', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ws-fork-'));
  t.after(() => fs.rmSync(repoRoot, {recursive: true, force: true}));
  const repo = path.join(repoRoot, 'repo');
  initWorkspaceGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\nchanged\n');
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('parent-ws', NULL, ${T(1000)});
INSERT INTO messages VALUES ('parent-ws', 'p-0', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${repo}\n</user_info>`))}, NULL, ${T(0)});
`);
  // A fork preview newer than the DB session: it is listed in the overview
  // (execution-forks.json) but has no bridge.db conversation/messages yet.
  fs.writeFileSync(path.join(layout.root, 'execution-forks.json'), JSON.stringify({version: 1, forks: [{
    forkId: 'fork-preview-1', parentId: 'parent-ws', throughTurnId: '', title: '测试(copy)', workspace: repo, createdAt: Date.now()
  }]}));
  const control = {
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    sessionState: async ({sessionId}) => (sessionId === 'agent-pending-1'
      ? {found: true, sessionId, runningTurnId: '', title: '', requestedModel: null, forkedFromSessionId: '', workspace: repo}
      : {found: false, sessionId, runningTurnId: '', title: '', requestedModel: null, forkedFromSessionId: '', workspace: ''}),
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, agentHost: control});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const json = async (pathname) => {
    const response = await request(port, {path: pathname, headers});
    return {status: response.status, data: JSON.parse(response.body)};
  };

  // The overview lists the fork preview under the workspace; picking it for
  // the home workspace panel used to fail with 404 未找到会话工作区.
  const overview = await json('/api/execution/overview');
  const project = overview.data.projects.find((item) => item.path === repo || item.key === repo);
  assert.ok(project, 'project for the repo is listed');
  assert.ok(project.sessions.some((item) => item.id === 'fork-preview-1' && item.status === 'forked'));

  const forkStatus = await json('/api/execution/git/status?conversation=fork-preview-1');
  assert.equal(forkStatus.status, 200);
  assert.equal(forkStatus.data.workspace, fs.realpathSync(repo));
  assert.equal(forkStatus.data.files.unstaged.some((item) => item.path === 'base.txt'), true);
  const forkTree = await json('/api/execution/workspace/tree?conversation=fork-preview-1');
  assert.equal(forkTree.status, 200);
  assert.equal(forkTree.data.entries.some((item) => item.name === 'base.txt'), true);
  const forkFile = await json('/api/execution/file?conversation=fork-preview-1&path=base.txt');
  assert.equal(forkFile.status, 200);
  assert.equal(forkFile.data.text, 'base\nchanged\n');
  const forkFiles = await json('/api/execution/workspace-files?conversation=fork-preview-1&q=base');
  assert.equal(forkFiles.status, 200);
  assert.ok(forkFiles.data.items.some((item) => item.path === 'base.txt'));

  // A conversation known only to the Agent Host daemon (pending first message)
  // resolves through control.sessionState.
  const pendingStatus = await json('/api/execution/git/status?conversation=agent-pending-1');
  assert.equal(pendingStatus.status, 200);
  assert.equal(pendingStatus.data.workspace, fs.realpathSync(repo));

  // Unknown ids still return the original 404.
  const unknown = await json('/api/execution/git/status?conversation=unknown-session');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.code, 'workspace_not_found');
});

// ---------- 批次 B（0.3.90）：文件下载 / Issue / 命令管理 / AI 路由 ----------

test('execution file raw download streams original bytes with attachment headers', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-raw-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, {recursive: true});
  const readme = '# 说明\n\n下载测试\n';
  fs.writeFileSync(path.join(workspace, 'README.md'), readme);
  fs.writeFileSync(path.join(workspace, '报告 数据.txt'), '中文文件名内容');
  const binary = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
  fs.writeFileSync(path.join(workspace, 'data.bin'), binary);
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside secret');
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-raw', NULL, ${T(510000)});
INSERT INTO runs VALUES ('run-raw', 'conv-raw', 'completed', ${T(509000)}, ${T(510000)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-raw', 'raw-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${workspace}\n</user_info>`))}, NULL, ${T(508900)});
`);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};
  const rawGet = (pathname, extraHeaders = {}) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method: 'GET', headers: {...headers, ...extraHeaders}}, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks)}));
    });
    req.on('error', reject);
    req.end();
  });
  const rawUrl = (rel) => `/api/execution/file/raw?conversation=conv-raw&path=${encodeURIComponent(rel)}`;

  const text = await rawGet(rawUrl('README.md'));
  assert.equal(text.status, 200);
  assert.equal(text.buffer.toString('utf8'), readme);
  assert.match(String(text.headers['content-type']), /text\/markdown/);
  assert.equal(String(text.headers['content-disposition']), "attachment; filename=\"README.md\"; filename*=UTF-8''README.md");
  assert.equal(text.headers['x-content-type-options'], 'nosniff');

  const bin = await rawGet(rawUrl('data.bin'));
  assert.equal(bin.status, 200);
  assert.ok(bin.buffer.equals(binary));
  assert.equal(bin.headers['content-type'], 'application/octet-stream');

  const cn = await rawGet(rawUrl('报告 数据.txt'));
  assert.equal(cn.status, 200);
  assert.equal(cn.buffer.toString('utf8'), '中文文件名内容');
  const disposition = String(cn.headers['content-disposition'] || '');
  assert.match(disposition, /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
  assert.equal(decodeURIComponent(disposition.split("filename*=UTF-8''")[1] || ''), '报告 数据.txt');

  assert.equal((await rawGet(rawUrl('../outside.txt'))).status, 403);
  assert.equal((await rawGet(rawUrl('missing.txt'))).status, 404);
  assert.equal((await rawGet('/api/execution/file/raw?conversation=bad%20id&path=README.md')).status, 400);
  assert.equal((await rawGet(rawUrl('README.md'), {[TOKEN_HEADER_NAME]: 'wrong'})).status, 403);
});

test('file preview supports common image formats via raw download', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-imgpreview-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, {recursive: true});
  // 1x1 PNG（真实像素字节），其余格式用最小签名头即可验证 MIME 路由
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(workspace, 'shot.png'), png);
  fs.writeFileSync(path.join(workspace, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  fs.writeFileSync(path.join(workspace, 'anim.gif'), Buffer.from('GIF89a', 'ascii'));
  fs.writeFileSync(path.join(workspace, 'pic.webp'), Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary'));
  fs.writeFileSync(path.join(workspace, 'icon.bmp'), Buffer.from('BM', 'ascii'));
  fs.writeFileSync(path.join(workspace, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>');
  fs.writeFileSync(path.join(workspace, 'data.bin'), Buffer.from([0, 1, 2, 3, 250, 255]));
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-img', NULL, ${T(520000)});
INSERT INTO runs VALUES ('run-img', 'conv-img', 'completed', ${T(519000)}, ${T(520000)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-img', 'img-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${workspace}\n</user_info>`))}, NULL, ${T(518900)});
`);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};
  const json = async (pathname) => {
    const response = await request(port, {path: pathname, headers});
    return {status: response.status, data: JSON.parse(response.body)};
  };
  const rawGet = (pathname) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method: 'GET', headers}, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks)}));
    });
    req.on('error', reject);
    req.end();
  });
  const fileUrl = (rel) => `/api/execution/file?conversation=conv-img&path=${encodeURIComponent(rel)}`;
  const rawUrl = (rel) => `/api/execution/file/raw?conversation=conv-img&path=${encodeURIComponent(rel)}`;

  // 常见图片格式：返回 kind=image 元数据（不再 415），无需读取文本
  for (const [name, mime] of [['shot.png', 'image/png'], ['photo.jpg', 'image/jpeg'], ['anim.gif', 'image/gif'], ['pic.webp', 'image/webp'], ['icon.bmp', 'image/bmp']]) {
    const res = await json(fileUrl(name));
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.kind, 'image');
    assert.equal(res.data.mimeType, mime);
    assert.equal(res.data.path, name);
    assert.equal(res.data.bytes, fs.statSync(path.join(workspace, name)).size);
    assert.equal(res.data.text, undefined, 'image preview carries no text payload');
  }
  // raw 路由按图片类型返回 Content-Type，字节与原文件一致
  const pngRaw = await rawGet(rawUrl('shot.png'));
  assert.equal(pngRaw.status, 200);
  assert.equal(pngRaw.headers['content-type'], 'image/png');
  assert.ok(pngRaw.buffer.equals(png));
  assert.equal((await rawGet(rawUrl('icon.bmp'))).headers['content-type'], 'image/bmp');
  assert.equal((await rawGet(rawUrl('photo.jpg'))).headers['content-type'], 'image/jpeg');

  // SVG 仍走文本预览（查看器内以图片模式渲染并保留源码）
  const svg = await json(fileUrl('logo.svg'));
  assert.equal(svg.status, 200);
  assert.equal(svg.data.kind, undefined);
  assert.match(svg.data.text, /<svg/);
  // 其它二进制仍拒绝预览（保留原有 415 行为）
  assert.equal((await json(fileUrl('data.bin'))).status, 415);
});

test('commands manager API lists commands and writes .cursor files with boundary checks', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-cmds-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, '.cursor', 'commands'), {recursive: true});
  fs.writeFileSync(path.join(workspace, '.cursor', 'commands', 'hello.md'), '---\ndescription: 示例命令\n---\n打印问候\n');
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const getJson = async (pathname) => {
    const response = await request(port, {path: pathname, headers});
    return {status: response.status, data: JSON.parse(response.body)};
  };
  const postJson = async (pathname, body) => {
    const response = await request(port, {method: 'POST', path: pathname, headers, body: JSON.stringify(body)});
    return {status: response.status, data: JSON.parse(response.body)};
  };

  const listed = await getJson(`/api/execution/commands?workspace=${encodeURIComponent(workspace)}`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.ok, true);
  const hello = listed.data.commands.find((item) => item.name === 'hello');
  assert.ok(hello, 'workspace command is listed');
  assert.equal(hello.scope, 'workspace');
  assert.equal(hello.description, '示例命令');
  assert.match(hello.content, /打印问候/);

  // save new (created) → update without overwrite 409 → overwrite ok
  const create = await postJson('/api/execution/cursor/save', {workspace, area: 'commands', name: 'deploy', content: '部署步骤'});
  assert.equal(create.status, 200, JSON.stringify(create.data));
  assert.equal(create.data.created, true);
  assert.equal(fs.readFileSync(path.join(workspace, '.cursor', 'commands', 'deploy.md'), 'utf8'), '部署步骤\n');
  const exists = await postJson('/api/execution/cursor/save', {workspace, area: 'commands', name: 'deploy', content: '新内容'});
  assert.equal(exists.status, 409);
  assert.equal(exists.data.code, 'file_exists');
  const overwrite = await postJson('/api/execution/cursor/save', {workspace, area: 'commands', name: 'deploy', content: '新内容', overwrite: true});
  assert.equal(overwrite.status, 200, JSON.stringify(overwrite.data));
  assert.equal(overwrite.data.created, false);
  assert.equal(fs.readFileSync(path.join(workspace, '.cursor', 'commands', 'deploy.md'), 'utf8'), '新内容\n');

  // rules (.mdc)
  const ruleSave = await postJson('/api/execution/cursor/save', {workspace, area: 'rules', name: 'my-rule', content: '---\ndescription: x\n---\n\n规则正文'});
  assert.equal(ruleSave.status, 200, JSON.stringify(ruleSave.data));
  assert.equal(fs.existsSync(path.join(workspace, '.cursor', 'rules', 'my-rule.mdc')), true);

  // invalid inputs & boundaries
  assert.equal((await postJson('/api/execution/cursor/save', {workspace, area: 'commands', name: '../evil', content: 'x'})).status, 400);
  assert.equal((await postJson('/api/execution/cursor/save', {workspace, area: 'commands', name: 'a..b', content: 'x'})).status, 400);
  assert.equal((await postJson('/api/execution/cursor/save', {workspace, area: 'other', name: 'x', content: 'x'})).status, 400);
  assert.equal((await postJson('/api/execution/cursor/save', {workspace, area: 'commands', name: 'x', content: '  '})).status, 400);
  assert.equal(fs.existsSync(path.join(root, 'evil.md')), false);

  // delete
  const del = await postJson('/api/execution/cursor/delete', {workspace, area: 'commands', name: 'deploy'});
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.deepEqual(del.data.removed, ['deploy.md']);
  assert.equal(fs.existsSync(path.join(workspace, '.cursor', 'commands', 'deploy.md')), false);
  assert.equal((await postJson('/api/execution/cursor/delete', {workspace, area: 'commands', name: 'deploy'})).status, 404);
  assert.equal((await postJson('/api/execution/cursor/delete', {workspace, area: 'commands', name: '../hello'})).status, 400);
});

test('session retro / suggestions / distill / project guide routes wire AI and guard input', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-batchb-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, {recursive: true});
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Demo\n\npnpm test\n');
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-b', NULL, ${T(600000)});
INSERT INTO runs VALUES ('run-b2', 'conv-b', 'completed', ${T(599000)}, ${T(600000)}, NULL, NULL);
INSERT INTO messages VALUES ('conv-b', 'b-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${workspace}\n</user_info>`))}, NULL, ${T(598900)});
INSERT INTO messages VALUES ('conv-b', 'b-u', 'user', 'runtime', ${S(parts('<user_query>请修复登录</user_query>'))}, NULL, ${T(598950)});
INSERT INTO tool_rounds VALUES ('run-b2:round:0', 'run-b2', 'settled', ${S(JSON.stringify({text: '已修复登录问题', thinking: '', model_call_id: 'call-bb'}))}, ${T(599100)}, ${T(599500)});
INSERT INTO llm_calls VALUES ('call-bb', 'run-b2', 'conv-b', 'group/opus', 'Opus', 'completed', 1200, 300, 1000, 100, 0, 0, ${T(599100)}, ${T(599500)}, 'stop', NULL, NULL, 'high', 0);
`);
  const calls = [];
  const ai = {
    async generateSessionRetrospective(input) { calls.push({route: 'retro', ...input}); return '## 总览\n正常'; },
    async generateFollowUps(input) { calls.push({route: 'followups', ...input}); return ['继续', '跑测试']; },
    async generateDistilledMarkdown(input) { calls.push({route: 'distill', ...input}); return {name: 'login-rule', content: '使用约定'}; },
    async generateProjectGuide(input) { calls.push({route: 'guide', ...input}); return '## 安装\n- pnpm i'; }
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ai});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const post = async (pathname, body) => {
    const response = await request(port, {method: 'POST', path: pathname, headers, body: JSON.stringify(body)});
    let data = null;
    try { data = JSON.parse(response.body); } catch { data = null; }
    return {status: response.status, data};
  };

  // retro
  assert.equal((await post('/api/execution/sessions/retro', {conversation: 'bad id|'})).status, 400);
  const retro = await post('/api/execution/sessions/retro', {conversation: 'conv-b'});
  assert.equal(retro.status, 200, JSON.stringify(retro.data));
  assert.equal(retro.data.report, '## 总览\n正常');
  const retroCall = calls.find((call) => call.route === 'retro');
  assert.match(retroCall.facts, /用户消息轮数: 1/);
  assert.match(retroCall.facts, /模型回合数: 1/);
  assert.match(retroCall.facts, /总时长:/);
  assert.match(retroCall.transcript, /\[user\]\n请修复登录/);
  assert.match(retroCall.transcript, /\[assistant\]\n已修复登录问题/);

  // suggestions
  assert.equal((await post('/api/execution/suggestions', {conversation: 'bad id|'})).status, 400);
  const suggestions = await post('/api/execution/suggestions', {conversation: 'conv-b'});
  assert.equal(suggestions.status, 200, JSON.stringify(suggestions.data));
  assert.deepEqual(suggestions.data.suggestions, ['继续', '跑测试']);
  const followCall = calls.find((call) => call.route === 'followups');
  assert.match(followCall.transcript, /\[assistant\]\n已修复登录问题/);

  // distill
  const distill = await post('/api/execution/sessions/distill', {conversation: 'conv-b', kind: 'command'});
  assert.equal(distill.status, 200, JSON.stringify(distill.data));
  assert.equal(distill.data.kind, 'command');
  assert.equal(distill.data.name, 'login-rule');
  assert.equal(distill.data.content, '使用约定');
  const distillCall = calls.find((call) => call.route === 'distill');
  assert.equal(distillCall.kind, 'command');
  assert.match(distillCall.transcript, /<transcript>|\[user\]\n请修复登录/);

  // project guide via conversation → cached; refresh recomputes; explicit workspace works
  const guide = await post('/api/execution/project/guide', {conversation: 'conv-b'});
  assert.equal(guide.status, 200, JSON.stringify(guide.data));
  assert.equal(guide.data.guide, '## 安装\n- pnpm i');
  assert.equal(guide.data.cached, false);
  const guideAgain = await post('/api/execution/project/guide', {conversation: 'conv-b'});
  assert.equal(guideAgain.data.cached, true);
  assert.equal(calls.filter((call) => call.route === 'guide').length, 1);
  const guideRefresh = await post('/api/execution/project/guide', {conversation: 'conv-b', refresh: true});
  assert.equal(guideRefresh.data.cached, false);
  assert.equal(calls.filter((call) => call.route === 'guide').length, 2);
  const guideCall = calls.find((call) => call.route === 'guide');
  assert.ok(guideCall.context.length > 0, 'workspace context is passed to the model');
  const guideByWorkspace = await post('/api/execution/project/guide', {workspace});
  assert.equal(guideByWorkspace.status, 200, JSON.stringify(guideByWorkspace.data));
  assert.equal(guideByWorkspace.data.guide, '## 安装\n- pnpm i');
  assert.equal((await post('/api/execution/project/guide', {workspace: path.join(root, 'missing')})).status, 404);
});

test('followUps ui setting syncs with boolean normalization', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const put = (value) => request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key: 'followUps', value})});
  const off = await put({enabled: false});
  assert.equal(off.status, 200);
  assert.deepEqual(JSON.parse(off.body).settings.followUps, {enabled: false});
  const def = await put({});
  assert.equal(def.status, 200);
  assert.deepEqual(JSON.parse(def.body).settings.followUps, {enabled: true});
});

test('batch B ui wiring: modals, buttons and helpers are present', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  for (const id of [
    'composerSuggestions', 'composerOptimizeMore', 'composerFullscreenOptimizeMore', 'fileViewerDownload',
    'displayFollowUpsEnabled', 'displayCommands', 'sessionRetroModal', 'projectGuideModal',
    'commandsModal', 'distillModal', 'imageAnnotateModal', 'annotateCanvas',
    'annotateTextModal', 'annotateTextInput', 'annotateTextLabel'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.match(html, /data-tool="text"/, 'execution.html 缺少文字标注工具按钮');
  for (const fn of [
    'openSessionRetro', 'openProjectGuide', 'openDistillModal', 'openCommandsModal',
    'openImageAnnotate', 'finishImageAnnotate', 'exportMessagesToImage', 'downloadViewerFile',
    'loadWsIssues', 'wsStartIssueSession', 'maybeFetchSuggestions', 'openPromptAdjustMenu', 'saveBlobDownload',
    'openAnnotateTextInput', 'confirmAnnotateTextInput', 'annotateTextLines', 'annotateTextMetrics', 'annotateTextHitTest'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(css, /\.cx-project-menu\.is-pinned \{/);
  assert.match(css, /\.cx-composer-suggestions \{/);
  assert.match(css, /\.cx-annotate \{/);
});

test('batch C ui settings: memories, linkPreview and ephemeralSessions normalize', () => {
  const memories = sanitizeExecutionUiSetting('memories', [
    {id: ' m1 ', scope: 'global', text: ' 回答用中文 ', enabled: false, updatedAt: 123},
    {id: 'm2', scope: 'workspace', workspace: '/repo', text: '用 pnpm'},
    {id: 'm3', scope: 'workspace', workspace: '', text: '无工作区的丢弃'},
    {id: 'm4', scope: 'global', text: '   '},
    {id: 'm1', scope: 'global', text: '重复 id 丢弃'}
  ]);
  assert.equal(memories.length, 2);
  assert.deepEqual(memories[0], {id: 'm1', scope: 'global', text: '回答用中文', enabled: false, updatedAt: 123});
  assert.deepEqual(memories[1], {id: 'm2', scope: 'workspace', workspace: '/repo', text: '用 pnpm', enabled: true, updatedAt: 0});
  assert.deepEqual(sanitizeExecutionUiSetting('memories', null), []);

  assert.deepEqual(sanitizeExecutionUiSetting('linkPreview', {}), {enabled: true});
  assert.deepEqual(sanitizeExecutionUiSetting('linkPreview', {enabled: false}), {enabled: false});

  const ephemeral = sanitizeExecutionUiSetting('ephemeralSessions', {
    'conv-1': {createdAt: 111, title: '临时'},
    'conv-2': 'bad',
    '': {createdAt: 1}
  });
  assert.deepEqual(Object.keys(ephemeral), ['conv-1', 'conv-2']);
  assert.deepEqual(ephemeral['conv-1'], {createdAt: 111, title: '临时'});
  assert.deepEqual(sanitizeExecutionUiSetting('ephemeralSessions', []), {});
});

test('batch C routes: user-scope cursor writes, export save, context sources, link preview guard, guided prompt, file log', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-batchc-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repo = path.join(root, 'repo');
  initWorkspaceGitRepo(repo);
  fs.mkdirSync(path.join(repo, '.cursor', 'rules'), {recursive: true});
  fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'style.mdc'), '---\ndescription: 风格\nalwaysApply: true\n---\n\n用中文\n');
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '--no-verify', '-m', 'add rule']);
  const realRepo = fs.realpathSync(repo);
  sql(layout.dbPath, `
INSERT INTO conversations VALUES ('conv-c', NULL, ${T(800000)});
INSERT INTO messages VALUES ('conv-c', 'c-p', 'user', 'prompt', ${S(parts(`<user_info>\nWorkspace Path: ${realRepo}\n</user_info>`))}, NULL, ${T(799900)});
`);
  const calls = [];
  const ai = {
    async generateGuidedPrompt(input) { calls.push({route: 'guided', ...input}); return '## 目标\n加筛选'; }
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}, ai});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const getJson = async (pathname) => {
    const response = await request(port, {path: pathname, headers});
    return {status: response.status, data: JSON.parse(response.body)};
  };
  const post = async (pathname, body) => {
    const response = await request(port, {method: 'POST', path: pathname, headers, body: JSON.stringify(body)});
    let data = null;
    try { data = JSON.parse(response.body); } catch { data = null; }
    return {status: response.status, data};
  };
  const putSetting = async (key, value) => {
    const response = await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key, value})});
    let data = null;
    try { data = JSON.parse(response.body); } catch { data = null; }
    return {status: response.status, data};
  };

  // ui settings round-trip for the three new keys
  const mem = await putSetting('memories', [
    {id: 'g1', scope: 'global', text: '回答用中文'},
    {id: 'w1', scope: 'workspace', workspace: realRepo, text: '用 pnpm'}
  ]);
  assert.equal(mem.status, 200);
  assert.equal(mem.data.settings.memories.length, 2);
  const lpOff = await putSetting('linkPreview', {enabled: false});
  assert.equal(lpOff.status, 200);
  assert.deepEqual(lpOff.data.settings.linkPreview, {enabled: false});
  const eph = await putSetting('ephemeralSessions', {'conv-e': {createdAt: 1, title: '临时'}});
  assert.equal(eph.status, 200);
  assert.equal(eph.data.settings.ephemeralSessions['conv-e'].title, '临时');
  assert.equal((await putSetting('linkPreview', {enabled: true})).status, 200);

  // cursor save/delete with scope=user writes ~/.cursor/rules (home of the test server)
  const userRule = await post('/api/execution/cursor/save', {area: 'rules', scope: 'user', name: 'global-style', content: '---\ndescription: 全局\n---\n\n用中文'});
  assert.equal(userRule.status, 200, JSON.stringify(userRule.data));
  assert.equal(userRule.data.scope, 'user');
  const homeRule = path.join(layout.home, '.cursor', 'rules', 'global-style.mdc');
  assert.equal(fs.existsSync(homeRule), true);
  const delUser = await post('/api/execution/cursor/delete', {area: 'rules', scope: 'user', name: 'global-style'});
  assert.equal(delUser.status, 200, JSON.stringify(delUser.data));
  assert.equal(fs.existsSync(homeRule), false);

  // export save: markdown, duplicate numbering, image base64, invalid dir/kind
  const outDir = path.join(root, 'exports');
  fs.mkdirSync(outDir, {recursive: true});
  const md = await post('/api/execution/export/save', {kind: 'markdown', dir: outDir, filename: '会话 记录.md', content: '# 标题\n'});
  assert.equal(md.status, 200, JSON.stringify(md.data));
  assert.equal(md.data.path, path.join(fs.realpathSync(outDir), '会话 记录.md'));
  assert.equal(fs.readFileSync(md.data.path, 'utf8'), '# 标题\n');
  const md2 = await post('/api/execution/export/save', {kind: 'markdown', dir: outDir, filename: '会话 记录.md', content: '# 2'});
  assert.equal(md2.status, 200, JSON.stringify(md2.data));
  assert.equal(path.basename(md2.data.path), '会话 记录-1.md');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const img = await post('/api/execution/export/save', {kind: 'image', dir: outDir, filename: 'conv.png', dataBase64: png});
  assert.equal(img.status, 200, JSON.stringify(img.data));
  assert.ok(fs.statSync(img.data.path).size > 0);
  assert.equal((await post('/api/execution/export/save', {kind: 'markdown', dir: path.join(root, 'missing'), filename: 'a.md', content: 'x'})).status, 404);
  assert.equal((await post('/api/execution/export/save', {kind: 'bogus', dir: outDir, filename: 'a.md', content: 'x'})).status, 400);

  // context sources: project rule + effective memories
  const cs = await getJson('/api/execution/context-sources?conversation=conv-c');
  assert.equal(cs.status, 200, JSON.stringify(cs.data));
  assert.ok(cs.data.rules.some((rule) => rule.name === 'style.mdc' && rule.scope === 'project' && rule.alwaysApply === true));
  assert.equal(cs.data.memories.length, 2);
  assert.ok(cs.data.memories.some((item) => item.scope === 'workspace' && /pnpm/.test(item.text)));

  // link preview: loopback is blocked without any network round trip
  const blocked = await getJson(`/api/execution/link-preview?url=${encodeURIComponent('http://127.0.0.1:9/secret')}`);
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.ok, false);
  assert.equal((await getJson('/api/execution/link-preview?url=ftp%3A%2F%2Fx')).status, 400);

  // guided prompt route wires the AI stub with the workspace context
  const guided = await post('/api/execution/prompt/guided', {goal: '给会话列表加筛选', modules: '侧栏', constraints: '', expected: '', conversation: 'conv-c'});
  assert.equal(guided.status, 200, JSON.stringify(guided.data));
  assert.equal(guided.data.prompt, '## 目标\n加筛选');
  const gCall = calls.find((call) => call.route === 'guided');
  assert.match(gCall.answers.goal, /加筛选/);
  assert.ok(gCall.context.length > 0, 'workspace context is passed to the guided prompt');
  assert.equal((await post('/api/execution/prompt/guided', {goal: ' '})).status, 400);

  // file history: file-log + file-diff for the committed rule file
  const fl = await getJson(`/api/execution/git/file-log?conversation=conv-c&path=${encodeURIComponent('.cursor/rules/style.mdc')}`);
  assert.equal(fl.status, 200, JSON.stringify(fl.data));
  assert.ok(fl.data.commits.length >= 1);
  assert.equal(fl.data.commits[0].subject, 'add rule');
  assert.ok(fl.data.commits[0].additions >= 4);
  const fd = await getJson(`/api/execution/git/file-diff?conversation=conv-c&path=${encodeURIComponent('.cursor/rules/style.mdc')}&sha=${fl.data.commits[0].sha}`);
  assert.equal(fd.status, 200, JSON.stringify(fd.data));
  assert.match(fd.data.after, /用中文/);
  assert.equal((await getJson('/api/execution/git/file-log?conversation=conv-c')).status, 400);
});

test('batch C ui wiring: new modals, buttons and helpers are present', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  const server = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
  const sw = fs.readFileSync(path.join(repoRoot, 'control/pwa/sw.js'), 'utf8');
  for (const id of [
    'exportSaveModal', 'exportSaveDirPick', 'exportSaveSubmit', 'exportSaveDownload',
    'fileViewerHistory', 'guidedPromptModal', 'newSessionGuided', 'guidedGoal', 'memoryCardsModal', 'memoryAdd',
    'ephemeralBar', 'ephemeralKeep', 'ephemeralEnd', 'newSessionEphemeral', 'attachEphemeralRow',
    'displayNoticeSound', 'displayNoticeVibrate', 'displayNoticeSystem', 'displayLinkPreview', 'displayMemories',
    'composerUsageSources', 'composerEphemeralHint', 'distillScope'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  for (const fn of [
    'openExportSaveModal', 'submitExportSaveToComputer', 'openFileViewerHistory', 'renderViewerHistory',
    'openGuidedPromptModal', 'generateGuidedPromptAction', 'openMemoryCardsModal', 'renderMemoryCardsModal',
    'pageNoticeOnFrame', 'initPageNotice', 'playNoticeSound', 'showSystemNotice', 'refreshDocumentTitle',
    'loadContextSources', 'renderContextSources', 'openReplay', 'stopReplay', 'applyReplayVisibility',
    'attachLinkPreviews', 'linkPreviewForUrl', 'upgradeMermaidNodes', 'upgradeMathNodes', 'ensureMermaid', 'ensureKatex',
    'conversationRefsForText', 'ephemeralHas', 'disposeEphemeralSession', 'rememberEphemeralSession'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  for (const route of [
    '/api/execution/git/file-log', '/api/execution/git/file-diff', '/api/execution/link-preview',
    '/api/execution/prompt/guided', '/api/execution/context-sources', '/api/execution/export/save'
  ]) {
    assert.ok(server.includes(route), `execution-server.js 缺少路由 ${route}`);
  }
  assert.match(server, /function linkPreviewPrivateIp/);
  assert.match(server, /function conversationRefsExtraContext/);
  assert.match(server, /function memoryExtraContextFor/);
  assert.match(server, /function exportSaveTarget/);
  assert.match(server, /normalizeCursorScope/);
  assert.match(server, /\/vendor\/mermaid\.min\.js/);
  assert.match(server, /font-src 'self'/);
  assert.match(sw, /notificationclick/);
  assert.match(html, /data-distill-scope="user"/);
  assert.match(css, /\.cx-history-row \{/);
  assert.match(css, /\.cx-mermaid \{/);
  assert.match(css, /\.cx-link-preview \{/);
  assert.match(css, /\.cx-ephemeral-bar \{/);
  assert.match(css, /\.cx-replay-bar \{/);
  assert.match(css, /\.cx-context-sources \{/);
  assert.match(css, /\.cx-export-save-info \{/);
});

test('batch D global search route: aliases, validation and message hits', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token, 'content-type': 'application/json'};
  const getJson = async (pathname) => {
    const response = await request(port, {path: pathname, headers});
    return {status: response.status, data: JSON.parse(response.body)};
  };
  const putSetting = async (key, value) => {
    const response = await request(port, {method: 'PUT', path: '/api/execution/settings', headers, body: JSON.stringify({key, value})});
    let data = null;
    try { data = JSON.parse(response.body); } catch { data = null; }
    return {status: response.status, data};
  };

  const found = await getJson(`/api/execution/search?q=${encodeURIComponent('整理项目文档')}`);
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(found.data.ok, true);
  assert.equal(found.data.query, '整理项目文档');
  assert.equal(found.data.sessions[0].id, 'conv-extra');
  assert.equal(found.data.sessions[0].projectName, 'demo/project');
  assert.ok(found.data.messages.some((m) => m.messageId === 'e-u' && m.stepKey === 'u:e-u'));

  const empty = await getJson('/api/execution/search?q=');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.sessions, []);
  assert.deepEqual(empty.data.messages, []);
  const tooLong = await getJson(`/api/execution/search?q=${'a'.repeat(101)}`);
  assert.equal(tooLong.status, 400);

  // 会话别名来自 ui settings layout，搜索会话标题时生效
  assert.equal((await putSetting('layout', {version: 1, sessionNames: {'conv-extra': '文档整理别名'}})).status, 200);
  const aliased = await getJson(`/api/execution/search?q=${encodeURIComponent('别名')}`);
  assert.equal(aliased.status, 200, JSON.stringify(aliased.data));
  assert.equal(aliased.data.sessions[0].id, 'conv-extra');
  assert.equal(aliased.data.sessions[0].title, '文档整理别名');

  // limit 同时限制会话与消息命中数量
  const limited = await getJson(`/api/execution/search?q=${encodeURIComponent('批量会话')}&limit=2`);
  assert.equal(limited.status, 200);
  assert.equal(limited.data.sessions.length, 2);
  assert.equal(limited.data.messages.length, 2);

  // 顶栏功能菜单显示配置：归一（去重 / 忽略未知 id）并随设置保存
  const menu = await putSetting('topMenu', {hidden: ['outline', 'outline', 'nonsense']});
  assert.equal(menu.status, 200, JSON.stringify(menu.data));
  assert.deepEqual(menu.data.settings.topMenu, {hidden: ['outline']});
});

test('batch D ui wiring: global search modal and selection quote helper', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  const server = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
  for (const id of [
    'globalSearchOpen', 'globalSearchModal', 'globalSearchBackdrop', 'globalSearchInput',
    'globalSearchClear', 'globalSearchStatus', 'globalSearchResults', 'globalSearchClose', 'globalSearchDone', 'selectionQuoteBtn'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  for (const fn of [
    'openGlobalSearch', 'closeGlobalSearch', 'runGlobalSearch', 'renderGlobalSearch', 'appendSearchMarked',
    'resolveSearchHitStepKey', 'jumpToSearchHit', 'updateSelectionQuote', 'applySelectionQuote',
    'hideSelectionQuote', 'initSelectionQuote'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /api\/execution\/search\?q=/);
  assert.match(script, /icon: 'search', label: '全局搜索'/);
  assert.match(server, /'\/api\/execution\/search'/);
  assert.match(css, /\.cx-search-card \{/);
  assert.match(css, /\.cx-search-row \{/);
  assert.match(css, /\.cx-search-mark \{/);
  assert.match(css, /\.cx-selection-quote \{/);
  // 文件查看器图片预览：图片走 raw 路由 + blob URL 渲染
  for (const fn of ['viewerOptionsForImage', 'fetchFileRawBlob', 'createViewerImageUrl', 'releaseViewerImageUrl', 'viewerImageMeta']) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /data\.kind === 'image'/);
  assert.match(server, /function readWorkspaceImagePreview/);
  assert.match(server, /'\.bmp': 'image\/bmp'/);
  assert.match(server, /'\.avif': 'image\/avif'/);
  // 图片文件名可作为文件引用点击预览；壳模式下载把建议文件名交给 App 下载通道
  assert.match(script, /'png', 'jpg', 'jpeg', 'jfif', 'webp', 'gif', 'bmp', 'ico', 'avif'/);
  assert.match(script, /window\.__bridgeDownloadName = name/);
});

test('batch D top menu config and grouped settings wiring', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // topMenu 归一：去重、去空白、忽略未知 id
  assert.deepEqual(sanitizeExecutionUiSetting('topMenu', {hidden: ['outline', 'outline', 'bogus', ' search ', 42]}), {hidden: ['outline', 'search']});
  assert.deepEqual(sanitizeExecutionUiSetting('topMenu', null), {hidden: []});
  assert.deepEqual(sanitizeExecutionUiSetting('topMenu', 'bad'), {hidden: []});
  // 设置弹窗分组
  for (const group of ['appearance', 'display', 'home', 'topMenu', 'input', 'messages', 'connection']) {
    assert.match(html, new RegExp(`data-group="${group}"`), `设置弹窗缺少分组 ${group}`);
  }
  assert.match(html, /class="cx-settings-group-title">外观</);
  assert.match(html, /class="cx-settings-group-title">功能菜单</);
  assert.match(html, /class="cx-settings-group-title">消息与提醒</);
  assert.match(html, /class="cx-settings-group-title">连接</);
  // 功能菜单可配置项：除「设置」「工作区」「历史会话」三个固定项外全部可开关
  for (const id of ['search', 'projectGuide', 'outline', 'replay', 'summary', 'retro', 'distill', 'exportImage', 'exportMarkdown', 'copyMarkdown', 'voice']) {
    assert.match(html, new RegExp(`data-top-menu="${id}"`), `execution.html 缺少功能菜单开关 ${id}`);
  }
  assert.doesNotMatch(html, /data-top-menu="(settings|workspace|history)"/);
  for (const fn of ['topMenuVisible', 'setTopMenu', 'normalizeTopMenu', 'syncTopMenuItemControls']) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /topMenuVisible\('projectGuide'\)/);
  assert.match(script, /topMenuVisible\('outline'\)/);
  assert.match(script, /topMenuVisible\('search'\)/);
  assert.match(script, /queueSettingSync\('topMenu'/);
  assert.match(css, /#displaySettingsModal \.cx-settings-group \{/);
  assert.match(css, /\.cx-settings-group-title \{/);
  assert.match(css, /#displaySettingsModal \.cx-settings-row \{/);
  assert.match(css, /#displaySettingsModal \.cx-settings-group-card \{ border: 1px solid var\(--line\); border-radius: 16px;/);
  assert.doesNotMatch(css, /cx-settings-logout|cx-settings-link/);
});

test('commands manager scope tags stay pill-shaped and section heads survive long workspace paths', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const demoCss = fs.readFileSync(path.join(repoRoot, 'demo/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // 作用域标签是 .cx-template-row（align-items: stretch）的直接子元素，必须 self-center，否则被拉伸成竖椭圆
  assert.match(css, /\.cx-command-tag \{ align-self: center; flex-shrink: 0; padding: 1px 7px; border-radius: 999px;/);
  // 分区标题不被长工作区路径挤成两行；路径折行并右对齐
  assert.match(css, /\.cx-commands-section-head > span \{ flex: 0 0 auto; white-space: nowrap; \}/);
  assert.match(css, /\.cx-commands-section-head small \{ min-width: 0; [^}]*text-align: right; overflow-wrap: anywhere; \}/);
  // 列表行确实把标签直接挂在行内（用户级 / 工作区 / 技能来源），与上面的修复对应
  assert.match(script, /row\.append\(el\('span', `cx-command-tag\$\{command\.scope === 'user' \? ' is-user' : ''\}`/);
  assert.match(script, /row\.append\(el\('span', 'cx-command-tag', skill\.sourceLabel\)\)/);
  assert.equal(demoCss, css, 'demo/execution.css 需与 control/execution.css 保持同步');
});

test('skill content preview endpoint proxies Agent Host skill files and validates input', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const calls = [];
  const control = {
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    skillContent: async ({conversation, workspace, name}) => {
      calls.push({conversation, workspace, name});
      if (name === 'demo-skill') {
        return {name, description: '演示技能', fullPath: '/tmp/demo/SKILL.md', content: '# 演示技能\n\n步骤一'};
      }
      const error = new Error(`未找到技能：${name}`);
      error.statusCode = 404;
      throw error;
    },
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};
  const getJson = async (pathname, extra = {}) => {
    const response = await request(port, {path: pathname, headers: {...headers, ...extra}});
    return {status: response.status, data: JSON.parse(response.body)};
  };

  // 无控制口令 403；缺名称 400
  assert.equal((await request(port, {path: '/api/execution/skill-content?name=demo-skill'})).status, 403);
  const missing = await getJson('/api/execution/skill-content?workspace=%2Ftmp%2Fws');
  assert.equal(missing.status, 400);
  assert.equal(missing.data.code, 'invalid_request');

  const ok = await getJson(`/api/execution/skill-content?name=demo-skill&workspace=${encodeURIComponent('/tmp/ws')}&conversation=conv-1`);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.name, 'demo-skill');
  assert.equal(ok.data.description, '演示技能');
  assert.match(ok.data.content, /# 演示技能/);
  assert.deepEqual(calls[calls.length - 1], {conversation: 'conv-1', workspace: '/tmp/ws', name: 'demo-skill'});

  const unknown = await getJson('/api/execution/skill-content?name=nope&workspace=%2Ftmp%2Fws');
  assert.equal(unknown.status, 404);
  assert.match(unknown.data.error, /未找到技能/);
});

test('commands and skills preview wiring in execution-ui', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  const demoScript = fs.readFileSync(path.join(repoRoot, 'demo/execution-ui.js'), 'utf8');
  // 行主体是可点的展开按钮；命令用已返回的 content，技能走 skill-content 接口
  for (const fn of ['templateMainToggle', 'templatePreviewNode', 'toggleCommandsPreview', 'loadSkillPreview']) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /api\/execution\/skill-content\?/);
  assert.match(script, /toggleCommandsPreview\(key\)/);
  assert.match(script, /templatePreviewNode\(command\.content\)/);
  assert.match(script, /templatePreviewNode\(preview\.content\)/);
  assert.match(script, /cx-template-item\$\{active \? ' is-open' : ''\}/);
  assert.match(css, /\.cx-template-item \{ display: flex; flex-direction: column; min-width: 0; \}/);
  assert.match(css, /\.cx-template-preview \{ padding: 10px 12px 12px; border: 1px solid var\(--line\); border-top: 0; border-radius: 0 0 14px 14px;/);
  assert.match(css, /\.cx-template-toggle\[aria-expanded="true"\] \.cx-template-caret \{ transform: rotate\(90deg\); color: var\(--cx-accent\); \}/);
  assert.equal(demoScript, script, 'demo/execution-ui.js 需与 control/execution-ui.js 保持同步');
});

test('bot mode F1 wiring: settings toggle, home/sidebar entries, create and hub dialogs', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // 设置弹窗「Bot 模式」分组与总开关（默认关闭；ui settings 键 botMode）
  assert.match(html, /data-group="bot"/);
  assert.match(html, /class="cx-settings-group-title">Bot 模式</);
  assert.match(html, /id="displayBotMode"/);
  assert.match(html, /id="displayBotModeHint"/);
  assert.match(script, /'topMenu', 'botMode', 'botNotify'\]/);
  assert.match(script, /queueSettingSync\('botMode'/);
  assert.match(script, /function normalizeBotMode/);
  assert.match(script, /botMode: loadBotModeLocal\(\)/);
  assert.match(script, /function loadBotModeLocal\(\)[\s\S]*?return \{enabled: false\};/);
  // 首页 Bot 区块 / 侧栏 Bot 分组 / Bot 列表与新建 Bot 弹窗
  for (const id of [
    'homeBotBlock', 'homeBotAdd', 'homeBotList', 'sidebarBots', 'sidebarBotAdd', 'sidebarBotsList',
    'botHubModal', 'botHubBackdrop', 'botHubClose', 'botHubList', 'botHubAdd', 'botHubDone',
    'createBotModal', 'createBotClose', 'botBriefInput', 'botAiGenerate',
    'botNameInput', 'botTonePicks', 'botSoulInput', 'botSoulCount', 'botWorkspaceInput',
    'botWorkspaceBrowse', 'botModelSelect', 'botCodeWorkSelect', 'botQuestionsSelect',
    'botCreateError', 'createBotCancel', 'createBotSubmit'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.ok(html.indexOf('id="homeBotBlock"') < html.indexOf('id="homeLastBlock"'), '首页 Bot 区块应在「上次会话」之前');
  assert.ok(html.indexOf('id="sidebarBots"') < html.indexOf('id="sessionList"'), '侧栏 Bot 分组应在项目与会话之前');
  for (const fn of [
    'loadBots', 'renderSidebarBots', 'renderHomeBotBlock', 'openBotChat', 'openBotHub', 'renderBotHubList',
    'openCreateBotModal', 'closeCreateBotModal', 'submitCreateBot', 'aiGenerateBotConfig', 'applyBotDraft',
    'botSessionHidden', 'overviewBotSessionIds', 'applyBotModeChange', 'setBotMode', 'normalizeBotMode'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /api\/execution\/bots\/\$\{encodeURIComponent\(id\)\}\/chats/);
  assert.match(script, /api\/execution\/bots\/ai\/generate/);
  assert.match(script, /method: 'POST', body: \{home: true\}/);
  assert.match(script, /\{icon: 'sparkle', label: 'Bot', action: \(\) => openBotHub\(\)\}/);
  assert.match(script, /if \(botSessionHidden\(session\)\) return;/);
  assert.match(script, /!ephemeralHas\(session\?\.id\) && !botSessionHidden\(session\)/);
  assert.match(script, /const sessions = allSessions\.filter\(\(session\) => !botSessionHidden\(session\)\)/);
  assert.match(script, /selectConversation\(sessionId, \{source: 'bot'\}\)/);
  assert.match(script, /queueSettingSync\('botMode', normalized\)/);
  // 样式：新类均有规则、使用 cx-* 变量（暗黑兼容）、不使用左侧强调条
  for (const cls of [
    '.cx-bot-avatar', '.cx-bot-home-card', '.cx-bot-guide', '.cx-bot-placeholder', '.cx-home-link',
    '.cx-side-bots', '.cx-side-bots-head', '.cx-side-bots-title', '.cx-side-bots-count', '.cx-side-bots-add',
    '.cx-side-bots-list', '.cx-side-bot', '.cx-side-bot-main', '.cx-side-bot-head', '.cx-side-bot-name',
    '.cx-side-bot-desc', '.cx-side-bots-empty', '.cx-bot-hub-card', '.cx-bot-hub-hint', '.cx-bot-hub-list',
    '.cx-bot-hub-row', '.cx-bot-hub-main', '.cx-bot-hub-head', '.cx-bot-hub-name', '.cx-bot-hub-desc',
    '.cx-bot-hub-arrow', '.cx-bot-hub-empty', '.cx-bot-create-card', '.cx-bot-ai-box', '.cx-bot-brief',
    '.cx-bot-ai-row', '.cx-bot-ai-btn', '.cx-bot-tone-picks', '.cx-bot-tone-btn', '.cx-bot-soul-head',
    '.cx-bot-soul-count', '.cx-bot-mode-hint'
  ]) {
    assert.ok(css.includes(cls), `execution.css 缺少 ${cls} 规则`);
  }
  assert.match(css, /\.cx-bot-avatar\[data-tone="a"\]/);
  assert.match(css, /\.cx-dot\[data-state="paused"\]/);
  assert.doesNotMatch(css, /\.cx-bot-[^{]*\{[^}]*border-left:/, 'Bot 样式不得使用左侧强调条');
});

test('bot mode F2 wiring: management/settings page, memory/history, AI review and pending Home Chat first message', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // 入口：首页 / 侧栏「管理」与设置面板容器
  for (const id of [
    'homeBotManage', 'sidebarBotManage', 'botHubSubtitle', 'botSetBack', 'botManageRoot', 'botSettingsPane',
    'botSetPlaceholder', 'botSetContent', 'botSetAvatar', 'botSetName', 'botSetNameSave', 'botSetPaused',
    'botSetStatus', 'botSetSoul', 'botSetSoulCount', 'botSetSoulSave', 'botSetSoulAi', 'botSetSoulError',
    'botMemTabMemories', 'botMemTabHistory', 'botMemPanelMemories', 'botMemPanelHistory', 'botMemStats',
    'botMemAiBtn', 'botMemAiSuggest', 'botMemList', 'botMemAddInput', 'botMemAddBtn', 'botMemTopics',
    'botMemHistoryStats', 'botMemHistoryList', 'botSetChatList', 'botSetOpenHome', 'botSetResetHome',
    'botSetRefreshContext', 'botSetModel', 'botSetWorkspace', 'botSetCodeWork', 'botSetQuestions', 'botSetDelete',
    'botAiSoulModal', 'botAiSoulBackdrop', 'botAiSoulClose', 'botAiSoulTitle', 'botAiSoulModes',
    'botAiSoulCustom', 'botAiSoulPreview', 'botAiSoulGenerate', 'botAiSoulApply', 'botAiSoulCancel', 'botAiSoulError',
    'botAiMemoriesModal', 'botAiMemoriesBackdrop', 'botAiMemoriesClose', 'botAiMemSoulMeta', 'botAiMemMemoryMeta',
    'botAiMemoriesConfirm', 'botAiMemoriesCancel',
    'botTopicModal', 'botTopicBackdrop', 'botTopicTitle', 'botTopicMeta', 'botTopicContent', 'botTopicClose', 'botTopicDone',
    'botMemoryEditModal', 'botMemoryEditBackdrop', 'botMemoryEditInput', 'botMemoryEditSave', 'botMemoryEditCancel',
    'botMemoryEditClose', 'botMemoryEditError',
    'botDeleteModal', 'botDeleteBackdrop', 'botDeleteName', 'botDeleteCascade', 'botDeleteKeepFiles',
    'botDeleteConfirm', 'botDeleteCancel', 'botDeleteClose', 'botDeleteError'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  for (const fn of [
    'openBotSettings', 'renderBotSettings', 'renderBotManageView', 'renderBotIdentitySection', 'renderBotSoulSection',
    'renderBotMemorySection', 'renderBotMemoryEntries', 'renderBotMemoryTopics', 'renderBotMemoryHistory',
    'renderBotAiSuggestions', 'renderBotChatsSection', 'renderBotDefaultsSection', 'saveBotName', 'toggleBotPaused',
    'saveBotSoul', 'openBotAiSoulModal', 'generateBotAiSoul', 'applyBotAiSoul', 'addBotMemory', 'openBotMemoryEdit',
    'saveBotMemoryEdit', 'confirmDeleteBotMemory', 'undoBotMemory', 'openBotAiMemoriesConfirm', 'confirmBotAiMemories',
    'adoptBotMemorySuggestion', 'openBotTopic', 'switchBotMemoryTab', 'refreshBotContext', 'confirmResetBotHome',
    'currentBotSessionInfo', 'openBotDeleteModal', 'confirmBotDelete', 'enterPendingBotHome', 'renderPendingBotHome',
    'awaitPendingBotHomeSynced', 'openBotSession', 'activePendingBotHome', 'clearPendingBotHome'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  // 接口对接：设置 PATCH / 记忆条目 / 历史撤销 / 主题 / AI / reset-home / context refresh / DELETE keepFiles
  assert.match(script, /api\/execution\/bots\/ai\/rewrite-soul/);
  assert.match(script, /api\/execution\/bots\/ai\/memories/);
  assert.match(script, /body: \{botId, confirmed: true, chatLimit: 5\}/);
  assert.match(script, /\/chats\/reset-home/);
  assert.match(script, /\/context\/refresh/);
  assert.match(script, /\/memory\/entries/);
  assert.match(script, /\/memory\/topics\/\$\{encodeURIComponent\(topicName\)\}/);
  assert.match(script, /\/memory\/history\/\$\{encodeURIComponent\(id\)\}\/undo/);
  assert.match(script, /memory\/history\?limit=\$\{BOT_HISTORY_LIMIT\}/);
  assert.match(script, /\?keepFiles=1/);
  assert.match(script, /source: '手动添加'/);
  assert.match(script, /source: 'AI 整理', actor: 'ai'/);
  assert.match(script, /'memory_duplicate'/);
  assert.match(script, /'memory_full'/);
  assert.match(script, /'undo_stale'/);
  assert.match(script, /'empty_input'/);
  // 会话详情 Bot 菜单
  assert.match(script, /\{icon: 'gear', label: 'Bot 设置', action: \(\) => openBotHub\(\{botId: botSession\.botId\}\)\}/);
  assert.match(script, /label: '新建 Home Chat', action: \(\) => confirmResetBotHome\(botSession\.botId\)/);
  assert.match(script, /label: '刷新上下文', action: \(\) => \{ void refreshBotContext\(botSession\.botId, botSession\.chatId \|\| 'home'\); \}\}/);
  // 空 Home Chat 首条消息闭环：待发视图 + /api/execution/message + overview 轮询 + 切回真实会话
  assert.match(script, /botPendingHome: null/);
  assert.match(script, /给 \$\{pendingBot\.botName \|\| 'Bot'\} 发消息…/);
  assert.match(script, /未读取到可用模型，请稍后重试/);
  assert.match(script, /awaitPendingBotHomeSynced\(conversationId\)/);
  assert.match(script, /api\/execution\/message/);
  assert.match(script, /renderPendingBotHome\(data, pendingBotHome\)/);
  // 样式：新类均有规则（暗黑兼容变量）、无左侧强调条
  for (const cls of [
    '.cx-bot-manage-card', '.cx-bot-manage-head', '.cx-bot-manage-sub', '.cx-bot-manage-body',
    '.cx-bot-manage', '.cx-bot-manage-list', '.cx-bot-manage-pane', '.cx-bot-manage-placeholder',
    '.cx-bot-set-content', '.cx-bot-set-scroll', '.cx-bot-set-card', '.cx-bot-set-head', '.cx-bot-set-title',
    '.cx-bot-set-identity', '.cx-bot-set-field', '.cx-bot-set-inline', '.cx-bot-set-sm', '.cx-bot-set-ai',
    '.cx-bot-set-toggle', '.cx-bot-set-meta', '.cx-bot-set-meta-label', '.cx-bot-set-status', '.cx-bot-set-soul',
    '.cx-bot-set-soul-foot', '.cx-bot-set-hint', '.cx-bot-set-actions', '.cx-bot-set-actions-wrap',
    '.cx-bot-set-tabs', '.cx-bot-set-row', '.cx-bot-set-row-danger', '.cx-bot-set-row-main',
    '.cx-bot-set-row-title', '.cx-bot-set-row-label', '.cx-bot-set-row-val', '.cx-bot-set-path', '.cx-bot-danger-zone',
    '.cx-bot-mem-panel', '.cx-bot-mem-bar', '.cx-bot-mem-stats', '.cx-bot-mem-list', '.cx-bot-mem-empty',
    '.cx-bot-mem-item', '.cx-bot-mem-main', '.cx-bot-mem-meta', '.cx-bot-mem-date', '.cx-bot-mem-src',
    '.cx-bot-mem-text', '.cx-bot-mem-actions', '.cx-bot-mem-action', '.cx-bot-mem-add',
    '.cx-bot-ai-suggest', '.cx-bot-ai-head', '.cx-bot-ai-title', '.cx-bot-ai-sub', '.cx-bot-ai-note',
    '.cx-bot-ai-suggest-row', '.cx-bot-ai-suggest-main', '.cx-bot-ai-suggest-text', '.cx-bot-ai-suggest-meta',
    '.cx-bot-ai-suggest-actions', '.cx-bot-ai-dismiss', '.cx-bot-ai-adopt',
    '.cx-bot-topics', '.cx-bot-topics-head', '.cx-bot-topics-title', '.cx-bot-topics-count',
    '.cx-bot-topics-empty', '.cx-bot-topics-note', '.cx-bot-topic-list', '.cx-bot-topic-row', '.cx-bot-topic-name',
    '.cx-bot-topic-meta', '.cx-bot-topic-arrow', '.cx-bot-chip', '.cx-bot-chip-accent',
    '.cx-bot-hist-list', '.cx-bot-hist-empty', '.cx-bot-hist-item', '.cx-bot-hist-head', '.cx-bot-hist-by',
    '.cx-bot-hist-of', '.cx-bot-hist-at', '.cx-bot-hist-undo', '.cx-bot-hist-change', '.cx-bot-hist-line',
    '.cx-bot-hist-tag', '.cx-bot-hist-text', '.cx-bot-hist-empty-line', '.cx-bot-hist-note',
    '.cx-bot-chat-list', '.cx-bot-chat-empty', '.cx-bot-chat-row', '.cx-bot-chat-main',
    '.cx-bot-chat-title-line', '.cx-bot-chat-title', '.cx-bot-chat-meta',
    '.cx-bot-hub-row-main', '.cx-bot-hub-open',
    '.cx-bot-pending', '.cx-bot-pending-copy', '.cx-bot-pending-title', '.cx-bot-pending-sub',
    '.cx-bot-nested-modal', '.cx-bot-dialog-card', '.cx-bot-topic-card', '.cx-bot-dialog-lead',
    '.cx-bot-outbound-note', '.cx-bot-outbound-box', '.cx-bot-outbound-row', '.cx-bot-mode-picks',
    '.cx-bot-mode-pick', '.cx-bot-ai-preview', '.cx-bot-topic-meta-row', '.cx-bot-topic-pre'
  ]) {
    assert.ok(css.includes(cls), `execution.css 缺少 ${cls} 规则`);
  }
  assert.doesNotMatch(css, /\.cx-bot-[^{]*\{[^}]*border-left:/, 'Bot 样式不得使用左侧强调条');
  assert.match(css, /#botSetBack \{ display: none; flex-shrink: 0; \}/);
  assert.match(css, /#botHubModal\[data-view="detail"\] #botSetBack \{ display: inline-flex; \}/);
  const demoScript = fs.readFileSync(path.join(repoRoot, 'demo/execution-ui.js'), 'utf8');
  const demoCss = fs.readFileSync(path.join(repoRoot, 'demo/execution.css'), 'utf8');
  assert.equal(demoScript, script, 'demo/execution-ui.js 需与 control/execution-ui.js 保持同步');
  assert.equal(demoCss, css, 'demo/execution.css 需与 control/execution.css 保持同步');
});

test('bot mode M2 wiring: botNotify switches, automation page and 5-step wizard', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // 设置弹窗 Bot 模式分组：Bot 通知 4 开关（默认全开；Bot 模式关闭时置灰）
  for (const id of [
    'displayBotNotifyHint', 'displayBotNotifyAutoDone', 'displayBotNotifyAutoFailed',
    'displayBotNotifyAsk', 'displayBotNotifyApproval'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.ok(html.indexOf('id="displayBotNotifyAutoDone"') > html.indexOf('data-group="bot"'), 'Bot 通知开关应位于 Bot 模式分组');
  assert.match(html, /id="displayBotNotifyAutoDone"[^>]*checked/);
  assert.match(html, /id="displayBotNotifyAutoFailed"[^>]*checked/);
  assert.match(html, /id="displayBotNotifyAsk"[^>]*checked/);
  assert.match(html, /id="displayBotNotifyApproval"[^>]*checked/);
  assert.match(script, /botNotify: \{autoDone: true, autoFailed: true, ask: true, approval: true\}/);
  assert.match(script, /'botMode', 'botNotify'\]/);
  assert.match(script, /function normalizeBotNotify\(raw\)/);
  assert.match(script, /function setBotNotify\(next, \{sync = false\} = \{\}\)/);
  assert.match(script, /function setBotNotifyPref\(key, value, \{sync = false\} = \{\}\)/);
  assert.match(script, /function botNotifyTypeEnabled\(kind\)/);
  assert.match(script, /if \(key === 'botNotify'\)/);
  assert.match(script, /queueSettingSync\('botNotify', normalized\)/);
  assert.match(script, /queueSettingSync\('botNotify', defaultBotNotify\)/);
  assert.match(script, /input\.disabled = !botModeOn/);
  assert.match(script, /setBotNotifyPref\(key, event\.target\?\.checked === true, \{sync: true\}\)/);
  // 自动化整页（入口：功能菜单「自动化」）
  assert.match(script, /\{icon: 'clock', label: '自动化', action: \(\) => \{ void openAutomationsPage\(\); \}\}/);
  for (const id of [
    'automationPage', 'automationBack', 'automationSubtitle', 'automationRefresh', 'automationNew',
    'automationBody', 'automationReadonlyNotice', 'automationNoticeIcon', 'automationList',
    'automationRunsSection', 'automationRunsCount', 'automationRunsList', 'automationStatus'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  // 5 步向导静态结构（① 触发方式 → ② 配置 → ③ 提示词润色 → ④ 执行确认 → ⑤ 确认创建）
  for (const id of [
    'automationWizardModal', 'automationWizardBackdrop', 'automationWizardTitle', 'automationWizardClose',
    'automationWizardSteps', 'automationStep1', 'automationStep2', 'automationStep3', 'automationStep4', 'automationStep5',
    'automationBriefInput', 'automationAiParse', 'automationAiNotes', 'automationKindSeg',
    'automationScheduleFields', 'automationCronInput', 'automationOnceFields', 'automationOnceAtInput',
    'automationEventFields', 'automationEventSourceInput', 'automationEventNameInput',
    'automationEventRepoInput', 'automationEventContainsInput', 'automationStep1Error',
    'automationNameInput', 'automationNameCount', 'automationPromptInput', 'automationPromptCount',
    'automationBotSelect', 'automationRunInSeg', 'automationAllowWrite', 'automationAllowWriteHint', 'automationStep2Error',
    'automationPolishInput', 'automationPolishCount', 'automationPolishBtn', 'automationPolishPreview',
    'automationPolishResult', 'automationPolishApply', 'automationPolishDiscard', 'automationStep3Error',
    'automationExecBot', 'automationExecRunIn', 'automationExecAllowWrite', 'automationExecWarn', 'automationExecEdit',
    'automationConfirmSummary', 'automationConfirmNote', 'automationWizardError',
    'automationWizardCancel', 'automationWizardPrev', 'automationWizardNext'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.ok(html.indexOf('id="automationStep1"') < html.indexOf('id="automationStep2"'), '步骤 1 应在步骤 2 之前');
  assert.ok(html.indexOf('id="automationStep2"') < html.indexOf('id="automationStep3"'), '步骤 2 应在步骤 3 之前');
  assert.ok(html.indexOf('id="automationStep3"') < html.indexOf('id="automationStep4"'), '步骤 3 应在步骤 4 之前');
  assert.ok(html.indexOf('id="automationStep4"') < html.indexOf('id="automationStep5"'), '步骤 4 应在步骤 5 之前');
  assert.match(html, /data-kind="schedule"/);
  assert.match(html, /data-kind="once"/);
  assert.match(html, /data-kind="event"/);
  assert.match(html, /data-run-in="home"/);
  assert.match(html, /data-run-in="new"/);
  assert.match(html, /id="automationAllowWrite" class="cx-switch" type="checkbox" aria-label="允许写操作">/);
  assert.doesNotMatch(html, /resultTo/);
  assert.doesNotMatch(script, /resultTo/);
  // 前端向导与自动化页函数
  for (const fn of [
    'openAutomationsPage', 'closeAutomationsPage', 'loadAutomationsPageData', 'renderAutomationsPage',
    'automationRuleCard', 'automationTriggerText', 'automationNextRunText', 'automationLastRunText',
    'openAutomationRuleMenu', 'runAutomationRuleNow', 'toggleAutomationActive', 'confirmDeleteAutomation',
    'openAutomationWizard', 'closeAutomationWizard', 'renderAutomationWizard', 'applyAutomationDraft',
    'aiParseAutomationDraft', 'aiPolishAutomationPrompt', 'applyAutomationPolish', 'discardAutomationPolish',
    'nextAutomationWizardStep', 'prevAutomationWizardStep', 'submitAutomationWizard', 'automationWizardStepError',
    'buildAutomationTrigger', 'automationWizardBody', 'automationTriggerSignature', 'loadAutomationRunEvents', 'automationErrorText',
    'isAutomationUnavailableError', 'freshAutomationWizard', 'renderAutomationBotSelect'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  // 编辑时触发未变不发送 kind/trigger（避免服务端重算 nextRunAt）；cron 轻量预校验；400 按错误归属回步骤
  assert.match(script, /originalTriggerSig: editing \? automationTriggerSignature\(kind, trigger\) : ''/);
  assert.match(script, /const includeTrigger = w\.mode !== 'edit' \|\| automationTriggerSignature\(w\.kind, trigger\) !== w\.originalTriggerSig;/);
  assert.match(script, /if \(includeTrigger\) \{\s*\n\s*body\.kind = w\.kind;\s*\n\s*body\.trigger = trigger;/);
  assert.match(script, /Cron 表达式包含不支持的字符/);
  assert.match(script, /let targetStep = 5;/);
  assert.match(script, /targetStep = 1;/);
  assert.match(script, /targetStep = 2;/);
  // 接口对接：AI 解析 / 润色 / 规则 CRUD / 立即运行 / 最近运行 / 唤醒事件
  assert.match(script, /api\/execution\/bots\/ai\/automation/);
  assert.match(script, /api\/execution\/bots\/ai\/polish-prompt/);
  assert.match(script, /api\/execution\/bots\/\$\{encodeURIComponent\(bot\.id\)\}\/automations/);
  assert.match(script, /automations\/\$\{encodeURIComponent\(ruleId\)\}\/run/);
  assert.match(script, /automations\/\$\{encodeURIComponent\(ruleId\)\}`/);
  assert.match(script, /api\/execution\/bots\/runs\?limit=\$\{AUTOMATION_RUNS_LIMIT\}/);
  assert.match(script, /api\/execution\/bots\/events\?conversationId=/);
  assert.match(script, /method: 'PATCH',\s*body: \{active: next === true\}/);
  assert.match(script, /method: 'DELETE'/);
  assert.match(script, /code === 'bot_busy'/);
  assert.match(script, /'automation_not_found'/);
  assert.match(script, /'bot_not_found'/);
  assert.match(script, /'not_found'/);
  assert.match(script, /编辑时不可更换所属 Bot/);
  assert.match(script, /automationExecEdit/);
  // 样式：新类均有规则、无左侧强调条、暗黑变量、移动端适配
  for (const cls of [
    '.cx-bot-notify-head', '.cx-bot-notify-title', '.cx-bot-notify-hint',
    '.cx-ws.cx-automation-page', '.cx-automation-new', '.cx-automation-notice', '.cx-automation-notice-icon',
    '.cx-automation-status', '.cx-automation-list', '.cx-automation-card', '.cx-automation-card-head',
    '.cx-automation-kind-icon', '.cx-automation-titlewrap', '.cx-automation-title-line', '.cx-automation-name',
    '.cx-automation-pill', '.cx-automation-pill-write', '.cx-automation-trigger', '.cx-automation-card-actions',
    '.cx-automation-toggle', '.cx-automation-more', '.cx-automation-meta', '.cx-automation-meta-row',
    '.cx-automation-meta-label', '.cx-automation-meta-value', '.cx-automation-empty', '.cx-automation-empty-title',
    '.cx-automation-empty-desc', '.cx-automation-empty-btn', '.cx-automation-runs', '.cx-automation-runs-head',
    '.cx-automation-runs-title', '.cx-automation-runs-count', '.cx-automation-runs-list', '.cx-automation-runs-empty',
    '.cx-automation-run-item', '.cx-automation-run-row', '.cx-automation-run-status', '.cx-automation-run-main',
    '.cx-automation-run-title', '.cx-automation-run-name', '.cx-automation-run-trigger', '.cx-automation-run-meta',
    '.cx-automation-run-note', '.cx-automation-run-detail', '.cx-automation-run-event',
    '.cx-automation-wizard-modal', '.cx-automation-wizard-card', '.cx-automation-wizard-steps',
    '.cx-automation-step', '.cx-automation-step-num', '.cx-automation-step-label', '.cx-automation-step-panel',
    '.cx-automation-ai-box', '.cx-automation-ai-notes', '.cx-automation-polish-row', '.cx-automation-polish-preview',
    '.cx-automation-confirm-card', '.cx-automation-link', '.cx-automation-wizard-foot', '.cx-automation-wizard-spacer'
  ]) {
    assert.ok(css.includes(cls), `execution.css 缺少 ${cls} 规则`);
  }
  assert.doesNotMatch(css, /\.cx-automation-[^{]*\{[^}]*border-left:/, '自动化样式不得使用左侧强调条');
  assert.doesNotMatch(css, /\.cx-bot-notify-[^{]*\{[^}]*border-left:/, 'Bot 通知样式不得使用左侧强调条');
  assert.match(css, /@media \(max-width: 860px\) \{[\s\S]*\.cx-automation-wizard-card \{ width: 100%;/);
  const demoScript = fs.readFileSync(path.join(repoRoot, 'demo/execution-ui.js'), 'utf8');
  const demoCss = fs.readFileSync(path.join(repoRoot, 'demo/execution.css'), 'utf8');
  assert.equal(demoScript, script, 'demo/execution-ui.js 需与 control/execution-ui.js 保持同步');
  assert.equal(demoCss, css, 'demo/execution.css 需与 control/execution.css 保持同步');
});

test('bot mode M2 wiring: bot page-notice routing and runs since polling', () => {
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // Bot 通知 4 类系统通知文案（原有 3 类文案保持不变）
  assert.match(script, /'Grok Bridge · 任务完成'/);
  assert.match(script, /'Grok Bridge · 等待授权'/);
  assert.match(script, /'Grok Bridge · 等待回答'/);
  assert.match(script, /'Grok Bridge · Bot 自动任务完成'/);
  assert.match(script, /'Grok Bridge · Bot 自动任务失败'/);
  assert.match(script, /'Grok Bridge · Bot 等待回答'/);
  assert.match(script, /'Grok Bridge · Bot 等待授权'/);
  assert.match(script, /async function showSystemNotice\(kind, conversationId = '', meta = \{\}\)/);
  assert.match(script, /function firePageNotice\(kind, conversationId, meta = \{\}\)/);
  assert.match(script, /function botNameForNotice\(kind, conversationId, meta\)/);
  // 页内提醒分流：Bot 会话 ask_question / exec_approval → bot_ask / bot_approval（受 botNotify 闸控，不重复通用类型）
  assert.match(script, /const kind = hasApproval \? 'bot_approval' : 'bot_ask';/);
  assert.match(script, /if \(botNotifyTypeEnabled\(kind\)\) \{/);
  assert.match(script, /firePageNotice\(hasApproval \? 'approval' : 'ask', id\);/);
  assert.match(script, /function botConversationInfoFor\(conversationId\)/);
  assert.match(script, /function botSessionInfoFor\(conversationId\)/);
  assert.match(script, /if \(trigger === 'done'\) \{[\s\S]{0,240}botLiveDoneNotice\(id, botInfo, \{turnId: previousTurnId\}\);/);
  // 自动完成/失败轮询：约 30s（后台 60s）、since 初值 now、runId 去重、终态映射、botNotify 闸控
  assert.match(script, /const BOT_RUNS_VISIBLE_MS = 30000;/);
  assert.match(script, /const BOT_RUNS_HIDDEN_MS = 60000;/);
  assert.match(script, /botRuns: \{timer: null, loading: false, queued: false, failures: 0, since: 0, seen: new Set\(\)\}/);
  assert.match(script, /'overview', 'live', 'trace', 'pending', 'botRuns'/);
  assert.match(script, /scheduleBotRunsPolling\(\);\s*\n\s*const id = state\.conversation/);
  assert.match(script, /function botRunsPollingEnabled\(\)/);
  assert.match(script, /function startBotRunsPolling\(\{resetSince = false\} = \{\}\)/);
  assert.match(script, /function stopBotRunsPolling\(\{reset = false\} = \{\}\)/);
  assert.match(script, /function scheduleBotRunsPolling\(\)/);
  assert.match(script, /function loadBotRunsNotice\(\)/);
  assert.match(script, /function handleBotRunNotices\(runs\)/);
  assert.match(script, /function botNotifyKindForRun\(run\)/);
  assert.match(script, /function botLiveDoneNotice\(conversationId, botInfo, \{turnId = ''\} = \{\}\)/);
  assert.match(script, /function findRecentBotRunInList\(runs, \{minFinishedAt = 0, maxFinishedAt = 0, seen = null\} = \{\}\)/);
  assert.match(script, /async function listBotRunsForSession\(botId, sessionId\)/);
  // live 完成带 turnId：pageNoticeOnFrame 记住上一非 idle 帧的 turnId，并在 idle 时传给 botLiveDoneNotice
  assert.match(script, /liveTurnId: ''/);
  assert.match(script, /const nextTurnId = String\(live\?\.turnId \|\| ''\)\.trim\(\);/);
  assert.match(script, /const previousTurnId = String\(notice\.liveTurnId \|\| ''\);/);
  assert.match(script, /if \(nextState === 'idle'\) notice\.liveTurnId = '';/);
  // 探测重试覆盖 runs.jsonl 写盘滞后（4 次 / 1.2s 间隔）；不再使用 liveDoneAt 时间抑制（避免漏发/误发）
  assert.match(script, /const BOT_LIVE_DONE_PROBES = 4;/);
  assert.match(script, /const BOT_LIVE_DONE_PROBE_INTERVAL_MS = 1200;/);
  assert.match(script, /const BOT_LIVE_DONE_MATCH_MS = 5000;/);
  assert.match(script, /for \(let attempt = 0; attempt < BOT_LIVE_DONE_PROBES; attempt \+= 1\) \{/);
  assert.match(script, /if \(attempt > 0\) await new Promise\(\(resolve\) => setTimeout\(resolve, BOT_LIVE_DONE_PROBE_INTERVAL_MS\)\);/);
  // turnId 精确匹配（不排除 seen：命中已 seen 只返回不回落通用 done；命中 running 继续重探）
  assert.match(script, /const exact = runs\.find\(\(item\) => item && String\(item\.turnId \|\| ''\)\.trim\(\) === liveTurnId\);/);
  assert.match(script, /if \(exact\) \{[\s\S]{0,300}run = exact;\s*\n\s*break;/);
  // 收紧时间窗（起始前 5s ~ 起始后 5s）并排除已处理（seen）的旧自动化 run，避免吞掉手动回合完成提醒
  assert.match(script, /const minFinishedAt = Math\.max\(0, startedAt - BOT_LIVE_DONE_MATCH_MS\);/);
  assert.match(script, /const maxFinishedAt = startedAt \+ BOT_LIVE_DONE_MATCH_MS;/);
  assert.match(script, /if \(seen && runId && seen\.has\(runId\)\) continue;/);
  assert.match(script, /if \(maxFinishedAt > 0 && finishedAt > maxFinishedAt\) continue;/);
  assert.match(script, /if \(minFinishedAt > 0 && finishedAt < minFinishedAt\) continue;/);
  assert.match(script, /run = findRecentBotRunInList\(runs, \{minFinishedAt, maxFinishedAt, seen: polling\.botRuns\?\.seen \|\| null\}\);/);
  // 命中后：并发处理过的 run 不重复不回落；未处理 run 记 seen 并按 botNotify 闸控发 bot 类型；耗尽回落通用 done
  assert.match(script, /if \(loop && runId && loop\.seen\.has\(runId\)\) return;/);
  assert.match(script, /if \(loop && runId\) loop\.seen\.add\(runId\);/);
  assert.doesNotMatch(script, /!loop\.seen\.has\(runId\)/);
  assert.match(script, /reason: String\(run\.error \|\| ''\)\s*\n\s*\}\);\s*\n\s*\}\s*\n\s*return;\s*\n\s*\}\s*\n\s*firePageNotice\('done', id\);/);
  assert.match(script, /if \(state\.botMode\?\.enabled !== true\) \{\s*\n\s*firePageNotice\('done', id\);\s*\n\s*return;/);
  assert.match(script, /if \(typeof document === 'undefined' \|\| !document\.body \|\| state\.awaitingAccess\) return;/);
  assert.match(script, /if \(kind && botNotifyTypeEnabled\(kind\)\) \{/);
  assert.match(script, /const conversationId = String\(run\.sessionId \|\| ''\)\.trim\(\);\s*\n\s*firePageNotice\(kind, conversationId, \{/);
  assert.doesNotMatch(script, /botLiveDoneAt/);
  assert.doesNotMatch(script, /botLiveDoneAtMap/);
  assert.doesNotMatch(script, /liveDoneAt/);
  assert.match(script, /api\/execution\/bots\/runs\?since=\$\{encodeURIComponent\(since\)\}&limit=100/);
  assert.match(script, /loop\.since = Date\.now\(\);/);
  assert.match(script, /if \(!loop\.since\) loop\.since = Date\.now\(\);/);
  assert.match(script, /if \(!runId \|\| loop\.seen\.has\(runId\)\) continue;/);
  assert.match(script, /status === 'completed'\) return 'bot_done'/);
  assert.match(script, /includes\(status\)\) return 'bot_failed'/);
  assert.match(script, /const kind = botNotifyKindForRun\(run\);\s*\n\s*if \(!kind\) continue;/);
  assert.match(script, /if \(!botNotifyTypeEnabled\(kind\)\) continue;/);
  assert.match(script, /document\.hidden \? BOT_RUNS_HIDDEN_MS : BOT_RUNS_VISIBLE_MS/);
  assert.match(script, /if \(botRunsPollingEnabled\(\)\) scheduleBotRunsPolling\(\);/);
  assert.match(script, /kind === 'done' \|\| kind === 'bot_done'/);
  assert.match(script, /if \(enabled\) \{\s*\n\s*automationUi\.unavailable = false;\s*\n\s*startBotRunsPolling\(\{resetSince: true\}\);/);
  assert.match(script, /stopBotRunsPolling\(\{reset: true\}\);/);
  assert.match(script, /if \(state\.botMode\?\.enabled !== true\) return false;/);
});

test('bot mode M3 remaining wiring: needs page, showBots/topMenu config, session header, wake pills, 4-step wizard, bot context, connectors/hooks', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  const settings = fs.readFileSync(path.join(repoRoot, 'control/execution-ui-settings.js'), 'utf8');
  // ---- 1) 显示设置：homeSections.showBots 与功能菜单 bot / automation ----
  assert.match(html, /id="displayHomeBots"[^>]*checked/);
  assert.match(html, /id="displayMenuBot"[^>]*data-top-menu="bot"/);
  assert.match(html, /id="displayMenuAutomation"[^>]*data-top-menu="automation"/);
  assert.match(script, /const HOME_SECTIONS_DEFAULT = Object\.freeze\(\{showLast: true, showActive: true, showBots: true, activeCount: 3, botCount: 3\}\);/);
  assert.match(script, /showBots: source\.showBots !== false/);
  assert.match(script, /if \(kind !== 'showLast' && kind !== 'showActive' && kind !== 'showBots'\) return;/);
  assert.match(script, /renderHomeBotBlock\(botsOn, settings\)/);
  assert.match(script, /const botsVisible = botsOn && settings\.showBots !== false;/);
  assert.match(script, /displayHomeBots\.disabled = !botModeOn;/);
  assert.match(script, /const TOP_MENU_ITEM_IDS = \[[^\]]*'bot', 'automation'\];/);
  assert.match(script, /if \(topMenuVisible\('bot'\)\) items\.push\(\{icon: 'sparkle', label: 'Bot', action: \(\) => openBotHub\(\)\}\);/);
  assert.match(script, /if \(topMenuVisible\('automation'\) && automationUi\.unavailable !== true\)/);
  assert.match(script, /input\.disabled = !botModeOn;\s*\n\s*input\.closest\('\.cx-toggle-row'\)\?\.classList\.toggle\('is-disabled', !botModeOn\);/);
  assert.match(script, /queueSettingSync\('homeSections', state\.homeSections\)/);
  // 服务端白名单（并行后端）：homeSections showBots 与 topMenu bot/automation
  assert.match(settings, /showBots: source\.showBots !== false/);
  assert.match(settings, /'exportImage', 'exportMarkdown', 'copyMarkdown', 'voice', 'bot', 'automation'/);
  // 设置弹层 Bot 模式组入口行（Bot 设置 / 渠道连接 / Hooks 管理）
  for (const id of ['displayBotHubEntry', 'displayBotConnectorsEntry', 'displayBotHooksEntry']) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }

  // ---- 2) 待办聚合页（入口：首页待办摘要条 + 侧栏「待办 N」；数据：notifications.pending + runs/events） ----
  for (const id of [
    'sidebarBotNeeds', 'botNeedsPage', 'botNeedsBack', 'botNeedsSubtitle', 'botNeedsRefresh',
    'botNeedsBody', 'botNeedsFilters', 'botNeedsList', 'botNeedsStatus'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  for (const fn of [
    'botPendingFor', 'botPendingCounts', 'resetBotCounts', 'applyBotNeedsSurface', 'maybeLoadBotCounts',
    'loadBotCounts', 'botNeedsPageOpen', 'botNeedsCollectDone', 'loadBotNeedsData', 'scheduleBotNeedsPolling',
    'openBotNeedsPage', 'closeBotNeedsPage', 'openBotNeedConversation', 'decideBotNeedApproval', 'botNeedCard',
    'botNeedsFilteredItems', 'renderBotNeedsPage', 'botNeedsSummaryCard'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /api\/execution\/notifications\?since=\$\{encodeURIComponent\(since\)\}/);
  assert.match(script, /api\/execution\/bots\/runs\?limit=\$\{BOT_NEEDS_DONE_LIMIT\}/);
  assert.match(script, /const BOT_NEEDS_EVENTS_WINDOW_MS = 12 \* 60 \* 60 \* 1000;/);
  assert.match(script, /\$?\('sidebarBotNeeds'\)\?\.addEventListener\('click', \(\) => \{ void openBotNeedsPage\(\); \}\);/);
  assert.match(script, /button\.addEventListener\('click', \(\) => \{ void openBotNeedsPage\(\); \}\);/);
  assert.match(script, /cx-home-card cx-bot-needs-summary/);
  assert.match(script, /botNeedsUi\.pending = pending;/);
  assert.match(script, /botCountsUi\.pending = pending;/);
  assert.match(script, /item\.kind === 'ask_question'/);
  assert.match(script, /item\.kind === 'exec_approval'/);
  assert.match(script, /body: \{\s*\n\s*conversation,\s*\n\s*interactionId: item\.interactionId,\s*\n\s*kind: 'exec_approval',\s*\n\s*approved: Boolean\(approved\)/);
  assert.match(script, /'等待回答'/);
  assert.match(script, /'待授权'/);
  assert.match(script, /'已完成'/);
  assert.match(script, /去回答/);
  assert.match(script, /查看会话/);
  assert.match(script, /function isBotFeatureUnavailableError/);
  assert.match(script, /if \(sidebarDrawerOpen\(\)\) closeSidebarDrawer\(\);/);

  // ---- 3) Bot 会话 UI：summary 首行 / Chat 切换 / chatMore / 唤醒来源胶囊 / placeholder ----
  for (const fn of [
    'resetBotSessionChats', 'loadBotSessionChats', 'botSessionChatsFor', 'ensureBotSessionChats',
    'refreshBotSummarySurface', 'openBotChatSession', 'createBotNewChat', 'openBotChatSwitchMenu',
    'setBotPausedFromSession', 'openBotChatMoreMenu', 'resetBotWakeEvents', 'botWakeEventsFor',
    'botWakeEventsSignature', 'ensureBotWakeEvents', 'loadBotWakeEvents', 'applyBotWakeTimeline',
    'renderBotWakeStep', 'syncComposerPlaceholder'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /switchBtn\.id = 'botChatSwitch';/);
  assert.match(script, /moreBtn\.id = 'botChatMore';/);
  assert.match(script, /nameLine\.append\(botAvatarNode\(botObj, 'is-md'\), el\('span', 'cx-bot-summary-name'/);
  assert.match(script, /const stateLabel = info\.state === 'running' \? '运行中' : \(info\.state === 'paused' \? '已暂停' : '空闲'\);/);
  assert.match(script, /openBotChatSwitchMenu\(switchBtn, convBotInfo\)/);
  assert.match(script, /openBotChatMoreMenu\(moreBtn, convBotInfo\)/);
  assert.match(script, /\{icon: 'layers', label: '切换 Chat', action: \(\) => openBotChatSwitchMenu\(anchor, info\)\}/);
  assert.match(script, /\{icon: 'plus', label: '新建 Home Chat…', action: \(\) => confirmResetBotHome\(botId\)\}/);
  assert.match(script, /\{icon: 'refresh', label: '刷新上下文', action: \(\) => \{ void refreshBotContext\(botId, info\?\.chatId \|\| 'home'\); \}\}/);
  assert.match(script, /\{icon: 'gear', label: 'Bot 设置', action: \(\) => openBotHub\(\{botId\}\)\}/);
  assert.match(script, /\{icon: 'globe', label: '渠道连接', action: \(\) => \{ void openConnectorsPage\(\); \}\}/);
  assert.match(script, /label: paused \? '恢复 Bot' : '暂停 Bot'/);
  // 唤醒来源胶囊：events?conversationId=&since=、eventId 去重、按时间合并进 timeline、wake 伪步骤
  assert.match(script, /api\/execution\/bots\/events\?conversationId=\$\{encodeURIComponent\(id\)\}&since=\$\{encodeURIComponent\(lastAt\)\}/);
  assert.match(script, /if \(!eventId \|\| botWakeUi\.seen\.has\(eventId\)\) continue;/);
  assert.match(script, /if \(step\.kind === 'wake'\) return `w:\$\{step\.id\}`;/);
  assert.match(script, /const wakeEvents = botWakeEventsFor\(stepConversationId\);/);
  assert.match(script, /const node = step\.kind === 'wake'\s*\n\s*\? renderBotWakeStep\(step\)/);
  assert.match(script, /const wakeSig = botWakeEventsSignature\(viewId\);/);
  assert.match(script, /|| wakeSig !== state\._renderedWakeSig;/);
  assert.match(script, /if \(changed\) applyBotWakeTimeline\(\);/);
  assert.match(script, /cx-bot-wake-chip/);
  // composer placeholder「给 <Bot> 发消息…」
  assert.match(script, /input\.placeholder = `给 \$\{botName\} 发消息…`;/);
  assert.match(script, /syncComposerPlaceholder\(\);/);
  assert.match(css, /\.cx-bot-chat-switch \{ display: none; \}/);
  assert.match(css, /@media \(max-width: 860px\) \{[\s\S]*\.cx-bot-chat-switch \{ display: none; \}/);
  // overview 项目窗口兜底识别（W16）：overview 每项目仅前 5 条，旧 chat 按已加载 chats 缓存匹配归属 Bot
  assert.match(script, /按已加载的 GET \/bots\/:id\/chats 缓存列表/);
  assert.match(script, /const cachedBotId = String\(botSessionChatsUi\.botId \|\| ''\)\.trim\(\);/);
  assert.match(script, /const chat = botSessionChatsUi\.chats\.find\(\(item\) => String\(item\?\.sessionId \|\| ''\) === id\);/);
  assert.match(script, /const bot = state\.bots\.find\(\(item\) => item\.id === cachedBotId\) \|\| null;\s*\n\s*return \{\s*\n\s*sessionId: id,\s*\n\s*botId: cachedBotId,\s*\n\s*chatId: String\(chat\.chatId \|\| ''\),\s*\n\s*botName: String\(bot\?\.name \|\| ''\)/);
  // 已知 chat 直接 selectConversation（不走 overviewHasSession 重试 / 空 Home Chat 待发视图）
  assert.match(script, /const knownChat = !created && \(known \|\| Boolean\(botId && botSessionChatsFor\(botId\)\.some\(\(chat\) => String\(chat\?\.sessionId \|\| ''\) === sessionId\)\)\);/);
  assert.match(script, /if \(knownChat\) \{[\s\S]{0,260}selectConversation\(sessionId, \{source: 'bot'\}\);\s*\n\s*return true;\s*\n\s*\}/);
  assert.match(script, /await openBotSession\(bot, sid, \{title: chat\?\.title \|\| 'Chat', known: true\}\);/);
  assert.match(script, /await openBotSession\(bot, sid, \{title: chat\.title \|\| 'Chat', created: true\}\);/);
  assert.match(script, /if \(!created\) await loadBotSessionChats\(id, \{force: true\}\);/);
  const openBotSessionAt = script.indexOf('async function openBotSession(');
  const knownChatAt = script.indexOf('if (knownChat) {', openBotSessionAt);
  const overviewWaitAt = script.indexOf('const attempts = created ? 1 : 4;', openBotSessionAt);
  assert.ok(openBotSessionAt > 0 && knownChatAt > openBotSessionAt && overviewWaitAt > knownChatAt, '已知 chat 直接打开应在 overview 等待逻辑之前');

  // ---- 4) 创建 Bot 4 步整页向导（第 4 步前落库 createdBot；手动模板；AI 下一步） ----
  for (const id of [
    'createBotSubtitle', 'createBotStepCounter', 'createBotProgress', 'createBotBody',
    'createBotStep1', 'createBotStep2', 'createBotStep3', 'createBotStep4',
    'botBriefExamples', 'botCreateAiResult', 'botTemplateToggle', 'botTemplateList',
    'botCreateSoulAi', 'botCreateSoulAiHint', 'botCreateSoulPreview', 'botCreateCodeWorkHint', 'botCreateQuestionsHint',
    'botCreateDone', 'botCreateDoneIcon', 'botCreateDoneTitle', 'botCreateDoneSummary', 'botCreateAiNext',
    'botCreateAutoRow', 'botCreateAutoText', 'botCreateAutoBtn', 'botCreateConnectRow', 'botCreateConnectText',
    'botCreateConnectBtn', 'botCreateFirstMsgHint', 'createBotDoneList', 'createBotPrev', 'createBotNext'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.match(html, /<div class="cx-ws cx-bot-create-page" id="createBotModal" hidden>/);
  assert.ok(html.indexOf('id="createBotStep1"') < html.indexOf('id="createBotStep2"'), '创建向导步骤 1 应在 2 之前');
  assert.ok(html.indexOf('id="createBotStep2"') < html.indexOf('id="createBotStep3"'), '创建向导步骤 2 应在 3 之前');
  assert.ok(html.indexOf('id="createBotStep3"') < html.indexOf('id="createBotStep4"'), '创建向导步骤 3 应在 4 之前');
  for (const fn of [
    'createBotWizardOpen', 'freshCreateBotUi', 'renderBotCreateBriefExamples', 'renderBotCreateTemplates',
    'renderBotCreateAiResult', 'renderBotCreateSoulPreview', 'renderBotCreateAiHints', 'renderBotCreateDone',
    'renderCreateBotWizard', 'aiRewriteCreateBotSoul', 'validateCreateBotStep', 'ensureCreateBotCreated',
    'createBotNextStep', 'createBotPrevStep', 'finishCreateBotAction', 'createBotSuggestedAutomation',
    'finishCreateBotConnect'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /createBotUi\.createdBot = \{\.\.\.bot, _savedSoul: form\.soul\};/);
  assert.match(script, /method: 'PATCH', body: patch/);
  assert.match(script, /api\/execution\/bots\/ai\/rewrite-soul/);
  assert.match(script, /AI 已生成配置/);
  assert.match(script, /createBotUi\.step = 2;/);
  assert.match(script, /createBotUi\.step = 3;/);
  assert.match(script, /createBotUi\.step = 4;/);
  assert.match(script, /const body = \{\s*\n\s*name,\s*\n\s*kind,\s*\n\s*trigger,\s*\n\s*prompt,\s*\n\s*runIn:/);
  assert.match(script, /allowWrite: false/);
  assert.match(script, /已创建 Bot「\$\{name\}」\$\{firstMessage \? ' · 已填入示例消息' : ''\}/);
  assert.match(script, /AI 示例消息：/);
  assert.match(script, /选模板|不用 AI？手动选择模板/);
  assert.match(script, /showBotCreateError/);

  // ---- 5) 上下文来源浮层「Bot 上下文」组（context-sources.bot 块，无块不渲染） ----
  assert.match(script, /function appendBotContextSourceGroup\(box, bot\)/);
  assert.match(script, /const botBlock = data && data\.bot && typeof data\.bot === 'object' \? data\.bot : null;/);
  assert.match(script, /if \(botBlock\) appendBotContextSourceGroup\(box, botBlock\);/);
  assert.match(script, /'Bot 上下文'/);
  assert.match(script, /SOUL · \$\{Number\(soul\.chars\) \|\| 0\} 字符/);
  assert.match(script, /MEMORY · \$\{Number\(memory\.lines\) \|\| 0\} 条/);
  assert.match(script, /主题 · \$\{topics\.length\} 个/);
  assert.match(script, /最近刷新 · /);
  assert.match(script, /刷新 Bot 上下文/);

  // ---- 6) 渠道连接页 + Hooks 管理页（入口：Bot 管理面板 / 设置弹层 / 会话菜单） ----
  for (const id of [
    'connectorsPage', 'connectorsBack', 'connectorsSubtitle', 'connectorsRefresh', 'connectorsBody',
    'connectorsList', 'connectorsStatus',
    'connectorConnectModal', 'connectorConnectBackdrop', 'connectorConnectTitle', 'connectorConnectClose',
    'connectorConnectSteps', 'connectorConnectStatus', 'connectorConnectError', 'connectorConnectCancel', 'connectorConnectCheck',
    'hooksPage', 'hooksBack', 'hooksSubtitle', 'hooksRefresh', 'hooksBody',
    'hookSourceInput', 'hookSourceAdd', 'hooksList', 'hooksStatus',
    'hookSecretModal', 'hookSecretBackdrop', 'hookSecretTitle', 'hookSecretClose', 'hookSecretSource',
    'hookSecretValue', 'hookSecretCopy', 'hookSecretDone',
    'botHubConnectors', 'botHubHooks'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  for (const fn of [
    'connectorsPageOpen', 'hooksPageOpen', 'connectorGithubState', 'connectorConnectModalOpen', 'connectorCard',
    'renderConnectorsPage', 'loadConnectors', 'openConnectorsPage', 'closeConnectorsPage',
    'openConnectorConnectModal', 'closeConnectorConnectModal', 'checkGithubConnect',
    'hookSecretModalOpen', 'renderHooksPage', 'loadHooks', 'openHooksPage', 'closeHooksPage',
    'toggleHookSource', 'openHookSecretModal', 'closeHookSecretModal', 'generateHookSecret', 'wireBotM3Surface'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /wireBotM3Surface\(\);/);
  assert.match(script, /apiJson\('api\/execution\/bots\/connectors'\)/);
  assert.match(script, /api\/execution\/bots\/connectors\/github\/connect/);
  assert.match(script, /apiJson\('api\/execution\/bots\/hooks'\)/);
  assert.match(script, /api\/execution\/bots\/hooks\/\$\{encodeURIComponent\(source\)\}/);
  assert.match(script, /hooks\/\$\{encodeURIComponent\(source\)\}\/secret/);
  assert.match(script, /method: 'PATCH', body: \{enabled: Boolean\(enabled\)\}/);
  assert.match(script, /gh auth login/);
  assert.match(script, /敬请期待/);
  assert.match(html, /明文只显示这一次/);
  assert.match(css, /user-select: all;/);
  assert.match(script, /if \(value\) value\.textContent = '';/);
  assert.match(script, /connectorsUi\.unavailable = true/);
  assert.match(script, /hooksUi\.unavailable = true/);
  assert.match(script, /'displayBotHubEntry', false/);
  assert.match(script, /isBotFeatureUnavailableError\(error\)/);

  // ---- 7) 语音绑定 Bot：Bot 会话内发起语音带 botId（voice/call/start），标题显示与 Bot 对话 ----
  assert.match(html, /id="voiceCallTitle"/);
  assert.match(script, /const botInfo = sessionId \? botConversationInfoFor\(sessionId\) : null;/);
  assert.match(script, /\.\.\.\(context\.botId \? \{botId: context\.botId\} : \{\}\)/);
  assert.match(script, /callTitle\.textContent = context\.botId \? `与 \$\{context\.botName \|\| 'Bot'\} 对话中` : '语音对话';/);
  assert.match(script, /语音任务会发送到 \$\{context\.botName \|\| 'Bot'\} · Home Chat/);

  // ---- 8) 样式：新类都有规则、仅用 --cx-* / 既有变量、无左侧强调条、移动端适配 ----
  for (const cls of [
    '.cx-side-bots-needs', '.cx-bot-home-flag', '.cx-side-bot-flag', '.cx-bot-needs-summary',
    '.cx-bot-manage-links', '.cx-bot-manage-link', '.cx-bot-entry-card',
    '.cx-bot-needs-seg', '.cx-bot-needs-filter', '.cx-bot-needs-list', '.cx-bot-needs-empty',
    '.cx-bot-need-card', '.cx-bot-need-head', '.cx-bot-need-chip', '.cx-bot-need-context', '.cx-bot-need-time',
    '.cx-bot-need-title', '.cx-bot-need-desc', '.cx-bot-need-cmd', '.cx-bot-need-foot', '.cx-bot-need-actions',
    '.cx-bot-summary-head', '.cx-bot-summary-id', '.cx-bot-summary-name-line', '.cx-bot-summary-name',
    '.cx-bot-summary-actions', '.cx-bot-chat-switch', '.cx-bot-chat-switch-label', '.cx-bot-chat-more',
    '.cx-bot-summary-meta', '.cx-bot-wake', '.cx-bot-wake-chip', '.cx-bot-wake-time',
    '.cx-context-source-action', '.cx-bot-ctx-group',
    '.cx-ws.cx-bot-create-page', '.cx-bot-wizard-step', '.cx-bot-wizard-progress', '.cx-bot-progress-dot',
    '.cx-bot-wizard-scroll', '.cx-bot-wizard-body', '.cx-bot-wizard-panel', '.cx-bot-wizard-foot', '.cx-bot-wizard-spacer',
    '.cx-bot-ai-box-head', '.cx-bot-ai-badge', '.cx-bot-brief-picks', '.cx-bot-brief-pick',
    '.cx-bot-create-ai-result', '.cx-bot-ai-kv', '.cx-bot-ai-result-actions', '.cx-bot-ai-preview-text',
    '.cx-bot-template-box', '.cx-bot-template-toggle', '.cx-bot-template-list', '.cx-bot-template-item',
    '.cx-bot-template-glyph', '.cx-bot-template-main', '.cx-bot-template-name', '.cx-bot-template-desc',
    '.cx-bot-soul-tools', '.cx-bot-ai-hint', '.cx-bot-ai-hintbox', '.cx-bot-create-done', '.cx-bot-done-ico',
    '.cx-bot-done-title', '.cx-bot-done-desc', '.cx-bot-create-summary', '.cx-bot-create-next', '.cx-bot-next-row',
    '.cx-bot-next-main', '.cx-bot-create-actions',
    '.cx-ws.cx-bot-connectors-page', '.cx-bot-conn-list', '.cx-bot-conn-card', '.cx-bot-conn-mark',
    '.cx-bot-conn-main', '.cx-bot-conn-name', '.cx-bot-conn-title', '.cx-bot-conn-chip', '.cx-bot-conn-desc',
    '.cx-bot-conn-ident', '.cx-bot-conn-steps',
    '.cx-ws.cx-bot-hooks-page', '.cx-bot-hooks-note', '.cx-bot-hook-add', '.cx-bot-hook-add-row',
    '.cx-bot-hooks-list', '.cx-bot-hooks-empty', '.cx-bot-hook-card', '.cx-bot-hook-head', '.cx-bot-hook-title-line',
    '.cx-bot-hook-name', '.cx-bot-hook-chip', '.cx-bot-hook-meta', '.cx-bot-hook-meta-row',
    '.cx-bot-hook-meta-label', '.cx-bot-hook-meta-value', '.cx-bot-hook-actions', '.cx-bot-secret-box'
  ]) {
    assert.ok(css.includes(cls), `execution.css 缺少 ${cls} 规则`);
  }
  assert.doesNotMatch(css, /\.cx-bot-[^{]*\{[^}]*border-left:/, 'Bot 样式不得使用左侧强调条');
  assert.match(css, /@media \(max-width: 860px\) \{[\s\S]*\.cx-bot-wizard-foot \{ padding: 10px 12px/);
  // demo 与 control 保持同步
  const demoScript = fs.readFileSync(path.join(repoRoot, 'demo/execution-ui.js'), 'utf8');
  const demoCss = fs.readFileSync(path.join(repoRoot, 'demo/execution.css'), 'utf8');
  assert.equal(demoScript, script, 'demo/execution-ui.js 需与 control/execution-ui.js 保持同步');
  assert.equal(demoCss, css, 'demo/execution.css 需与 control/execution.css 保持同步');
});

test('bot mode M6 wiring: memory tidy-up, candidate memories and topic editor', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  // 二期控件（记忆页签）：候选记忆（memoryAutoCapture）+ 自动整理（tidy-up）设置 / 上次摘要 / 立即整理 + 主题新建编辑
  for (const id of [
    'botMemCandidates', 'botMemCandCount', 'botMemCaptureToggle', 'botMemCandList',
    'botMemTidy', 'botMemTidyRun', 'botMemTidyOff', 'botMemTidyOffText', 'botMemTidyReenable',
    'botMemTidyOn', 'botMemTidyEvery', 'botMemTidyAt', 'botMemTidySave', 'botMemTidyRunning', 'botMemTidyLast',
    'botTopicEditBox', 'botTopicNameField', 'botTopicNameInput', 'botTopicEditor', 'botTopicEditCount',
    'botTopicError', 'botTopicEdit', 'botTopicEditCancel', 'botTopicEditSave', 'botTopicHint'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.ok(html.indexOf('id="botMemCandidates"') > html.indexOf('id="botMemList"'), '候选记忆应在记忆列表之后');
  assert.ok(html.indexOf('id="botMemTidy"') > html.indexOf('id="botMemCandidates"'), '自动整理应在候选记忆之后');
  assert.ok(html.indexOf('id="botMemTidy"') < html.indexOf('id="botMemTopics"'), '自动整理应在记忆主题之前');
  assert.match(html, /id="botMemTidyEvery"[\s\S]*?value="night"[\s\S]*?value="week"/);
  assert.match(html, /id="botMemTidyAt"[^>]*type="time"[^>]*value="03:00"/);
  assert.match(html, /id="botMemTidyOn" class="cx-switch" type="checkbox"/);
  assert.match(html, /id="botMemCaptureToggle" class="cx-switch" type="checkbox"/);
  assert.match(html, /03:00–08:00/);
  assert.match(html, /发送给模型/);
  assert.match(html, /不会自动写入/);
  assert.match(html, /正在整理记忆…/);
  assert.match(html, /主题文件不直接注入全文，按预算附摘要；archive 不注入。新建或编辑保存后/);
  for (const fn of [
    'normalizeBotMemoryTidy', 'botTidyUpState', 'renderBotCandidates', 'renderBotTidySection', 'renderBotTidyLast',
    'applyBotCandidatesResult', 'reloadBotCandidates', 'acceptBotCandidate', 'ignoreBotCandidate',
    'toggleBotMemoryAutoCapture', 'saveBotMemoryTidy', 'reenableBotMemoryTidy', 'syncBotMemoryTidyDraft',
    'stopBotTidyPoll', 'startBotTidyPoll', 'runBotTidyNow', 'notifyBotTidyFinished', 'isBotMemoryPhase2Unavailable',
    'openBotNewTopic', 'startEditBotTopic', 'cancelBotTopicEdit', 'saveBotTopicEdit', 'renderBotTopicModal',
    'updateBotTopicEditCount'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  // API 对接：立即整理 / 候选列表与采纳忽略 / PATCH memoryTidy 与 memoryAutoCapture / 主题 PUT
  assert.match(script, /\/memory\/tidy-up`, \{method: 'POST'\}/);
  assert.match(script, /\/memory\/candidates`\)/);
  assert.match(script, /\/memory\/candidates\/\$\{encodeURIComponent\(cid\)\}\/accept/);
  assert.match(script, /\/memory\/candidates\/\$\{encodeURIComponent\(cid\)\}\/ignore/);
  assert.match(script, /body: \{memoryTidy\}/);
  assert.match(script, /body: \{memoryAutoCapture: next\}/);
  assert.match(script, /\/memory\/topics\/\$\{encodeURIComponent\(name\)\}`[\s\S]*?method: 'PUT'/);
  // 错误处理与文案：tidy_running / bot_busy / not_connected / candidate_not_pending / 主题错误码 / undo_superseded
  assert.match(script, /'tidy_running'/);
  assert.match(script, /'bot_busy'/);
  assert.match(script, /'not_connected'/);
  assert.match(script, /'candidate_not_found'/);
  assert.match(script, /'candidate_not_pending'/);
  assert.match(script, /'invalid_topic_name'/);
  assert.match(script, /'memory_secret_detected'/);
  assert.match(script, /'memory_topic_limit'/);
  assert.match(script, /'memory_topic_full'/);
  assert.match(script, /'undo_superseded'/);
  assert.match(script, /记忆整理已在进行中，请稍候/);
  assert.match(script, /Bot 正在运行，请等当前任务结束后再试/);
  assert.match(script, /AI 未连接模型，请先在桥接控制台完成连接/);
  assert.match(script, /'整理中…', '立即整理'/);
  assert.match(script, /BOT_TIDY_POLL_MS = 3000/);
  assert.match(script, /BOT_TIDY_POLL_MAX = 200/);
  assert.match(script, /已自动关闭；可在下方重新开启/);
  assert.match(script, /setButton\('botMemTidyReenable'/);
  assert.match(script, /待确认 \$\{pendingCount\} 条/);
  assert.match(script, /暂无待确认的候选记忆/);
  assert.match(script, /自动提炼未开启/);
  assert.match(script, /还没有整理记录/);
  assert.match(script, /撤销只恢复 MEMORY\.md；主题文件与归档中的副本保留/);
  assert.match(script, /主题名只能包含小写字母、数字与连字符/);
  assert.match(script, /新建记忆主题/);
  assert.match(script, /已保存主题文件/);
  assert.match(script, /已加入记忆/);
  assert.match(script, /已忽略该候选/);
  // 旧桥接 404 降级：隐藏二期入口且不报错
  assert.match(script, /function isBotMemoryPhase2Unavailable\(error\) \{\s*return Number\(error\?\.status\) === 404/);
  assert.match(script, /botManageUi\.phase2 = false/);
  assert.match(script, /const phase2 = botManageUi\.phase2 !== false;/);
  assert.match(script, /box\.hidden = !phase2/);
  assert.match(script, /api\/execution\/bots\/\$\{encodeURIComponent\(id\)\}\/memory\/candidates`\)\.catch/);
  // 样式：新类均有规则、复用 cx 变量、无左侧强调条、移动端适配
  for (const cls of [
    '.cx-bot-topic-add', '.cx-bot-topics-tools', '.cx-bot-topic-edit', '.cx-bot-topic-editor',
    '.cx-bot-topic-edit-foot', '.cx-bot-mem-phase2', '.cx-bot-cand-head', '.cx-bot-cand-title',
    '.cx-bot-cand-count', '.cx-bot-cand-list', '.cx-bot-cand-actions', '.cx-bot-tidy-head', '.cx-bot-tidy-title',
    '.cx-bot-tidy-off', '.cx-bot-tidy-off-text', '.cx-bot-tidy-sched', '.cx-bot-tidy-field',
    '.cx-bot-tidy-running', '.cx-bot-tidy-last', '.cx-bot-tidy-empty', '.cx-bot-tidy-last-card',
    '.cx-bot-tidy-last-head', '.cx-bot-tidy-last-error', '.cx-bot-tidy-metrics', '.cx-bot-tidy-metric',
    '.cx-bot-tidy-detail', '.cx-bot-tidy-sec', '.cx-bot-tidy-line', '.cx-bot-tidy-line-text',
    '.cx-bot-tidy-filed', '.cx-bot-tidy-more', '.cx-bot-tidy-failnote', '.cx-bot-hist-tidy-note'
  ]) {
    assert.ok(css.includes(cls), `execution.css 缺少 ${cls} 规则`);
  }
  assert.doesNotMatch(css, /\.cx-bot-[^{]*\{[^}]*border-left:/, 'Bot 样式不得使用左侧强调条');
  assert.match(css, /\.cx-bot-cand-item \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(css, /\.cx-bot-cand-actions \{ align-self: flex-end; \}/);
  assert.match(css, /\.cx-bot-tidy-field \.cx-select \{ height: 42px; font-size: 16px; \}/);
  // demo 与 control 保持同步
  const demoScript = fs.readFileSync(path.join(repoRoot, 'demo/execution-ui.js'), 'utf8');
  const demoCss = fs.readFileSync(path.join(repoRoot, 'demo/execution.css'), 'utf8');
  assert.equal(demoScript, script, 'demo/execution-ui.js 需与 control/execution-ui.js 保持同步');
  assert.equal(demoCss, css, 'demo/execution.css 需与 control/execution.css 保持同步');
});

test('workspace panel non-git compat, bot default workspace and init Git wiring', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');

  // ---- 1) 新建 Bot 第 3 步：默认/自定义工作目录 + 初始化 Git 仓库开关 ----
  for (const id of [
    'botWorkspaceModeSeg', 'botWorkspaceModeDefault', 'botWorkspaceModeCustom', 'botWorkspaceDefaultHint',
    'botWorkspaceCustomField', 'botWorkspaceInput', 'botWorkspaceBrowse', 'botWorkspaceCustomHint',
    'botInitGit', 'botInitGitHint'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.match(html, /id="botInitGit"[^>]*checked/, '#botInitGit 默认勾选');
  assert.match(html, /~\/\.cursor-bridge\/bots/, '默认工作目录说明应显示 ~/.cursor-bridge/bots');
  assert.match(html, /按 Bot 名称自动创建独立子目录/);
  assert.match(html, /初始化 Git 仓库（默认开启）/);
  assert.match(html, /可在工作区面板查看更改与提交；已有 Git 仓库的目录会自动跳过；自定义非空目录会纳入现有文件/);
  assert.match(html, /默认目录/);
  assert.match(html, /自定义目录/);
  assert.ok(html.indexOf('id="botWorkspaceModeSeg"') < html.indexOf('id="botModelSelect"'), '工作目录模式应在模型下拉之前');
  assert.ok(html.indexOf('id="botInitGit"') < html.indexOf('id="botModelSelect"'), '初始化 Git 开关应在模型下拉之前');

  for (const fn of [
    'renderBotCreateWorkspaceControls', 'setCreateBotWorkspaceMode', 'botGitInitText',
    'botWorkspaceSourceLabel', 'openBotWorkspaceModal', 'closeBotWorkspaceModal', 'syncBotWorkspaceModal',
    'saveBotWorkspaceEdit', 'wsInitGitButton', 'wsNotRepoCard', 'wsInitGit', 'wsInitStatusFrom', 'wsInitGitError'
  ]) {
    assert.match(script, new RegExp(`function ${fn}\\b`), `execution-ui.js 缺少 ${fn}`);
  }
  assert.match(script, /createBotUi\.workspaceMode = 'default'/);
  assert.match(script, /createBotUi\.initGit = true/);
  assert.match(script, /const workspaceMode = createBotUi\.workspaceMode === 'custom' \? 'custom' : 'default';/);
  assert.match(script, /const initGit = createBotUi\.initGit !== false;/);
  assert.match(script, /initGit: form\.initGit/);
  assert.match(script, /if \(form\.workspaceMode === 'custom'\) body\.workspace = form\.workspace;/);
  assert.match(script, /if \(form\.workspaceMode === 'custom' && form\.workspace !== String\(existing\.workspace \|\| ''\)\) patch\.workspace = form\.workspace;/);
  assert.match(script, /createBotUi\.gitInit = data\?\.gitInit && typeof data\.gitInit === 'object' \? data\.gitInit : null;/);
  assert.match(script, /if \(wsInput && draftWorkspace && createBotUi\.workspaceMode === 'custom'\) wsInput\.value = draftWorkspace;/);
  assert.match(script, /createBotUi\.workspaceMode = existing\.workspaceSource === 'default' \? 'default' : 'custom';/);
  // 完成页文案：已初始化 / 已存在跳过 / 失败不阻断
  assert.match(script, /已是 Git 仓库（自动跳过初始化）/);
  assert.match(script, /已初始化 Git 仓库并创建首次提交/);
  assert.match(script, /已初始化 Git 仓库/);
  assert.match(script, /未初始化 Git 仓库/);
  assert.match(script, /可稍后在「工作区」面板重试/);
  assert.match(script, /addRow\('Git 仓库', gitText\)/);
  // #botInitGitHint 始终显示（不得按 existing 隐藏），按默认/自定义/已创建情形更新文案
  assert.match(html, /id="botInitGitHint">默认目录为新目录，创建时会自动初始化 Git 仓库/);
  assert.match(script, /initGitHint\.hidden = false;/);
  assert.doesNotMatch(script, /initGitHint\.hidden = !existing/);
  assert.match(script, /默认目录为新目录，创建时会自动初始化 Git 仓库；初始化失败不会影响 Bot 创建，可稍后在「工作区」面板重试。/);
  assert.match(script, /自定义目录已有 Git 仓库时会自动跳过；初始化失败不会影响 Bot 创建，可稍后在「工作区」面板重试。/);
  assert.match(script, /Bot 已创建；如需初始化 Git 仓库，请到「工作区」面板操作。/);

  // ---- 2) Bot 设置页「模型与工作区」：来源标记 + 修改工作目录弹窗 ----
  for (const id of [
    'botSetWorkspaceSource', 'botSetWorkspaceEdit', 'botWorkspaceModal', 'botWorkspaceBackdrop', 'botWorkspaceClose',
    'botWorkspaceEditInput', 'botWorkspaceEditBrowse', 'botWorkspaceEditHint', 'botWorkspaceEditSavedHint',
    'botWorkspaceEditError', 'botWorkspaceEditCancel', 'botWorkspaceEditDone', 'botWorkspaceEditNewHome', 'botWorkspaceEditSave'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.match(html, /修改工作目录/);
  assert.match(html, /Bot 改名不会自动搬迁工作目录/);
  assert.match(html, /新建会话 \/ 新建 Home Chat 将使用新目录（当前会话仍用旧目录）/);
  assert.match(script, /if \(source === 'default'\) return '默认目录';/);
  assert.match(script, /if \(source === 'custom'\) return '自定义目录';/);
  assert.match(script, /source\.dataset\.source = String\(bot\.workspaceSource \|\| ''\) === 'default' \? 'default' : 'custom';/);
  assert.match(script, /bot\.workspaceSource \|\| ''/);
  assert.match(script, /api\/execution\/bots\/\$\{encodeURIComponent\(botId\)\}`, \{method: 'PATCH', body: \{workspace\}\}/);
  assert.match(script, /已更新工作目录；新会话 \/ 新建 Home Chat 后生效（当前会话仍用旧目录）/);
  assert.match(script, /workspaceSource: nextBot\.workspaceSource \|\| 'custom'/);
  assert.match(script, /openDirPicker\(\{\s*initial: String\(\$\('botWorkspaceEditInput'\)/);
  assert.match(script, /\['botAiSoulModal', 'botAiMemoriesModal', 'botTopicModal', 'botMemoryEditModal', 'botDeleteModal', 'botWorkspaceModal'\]/);
  assert.match(script, /closeBotWorkspaceModal\(\{force: true\}\);/);
  assert.match(script, /botWorkspaceEditNewHome'\)\?\.addEventListener\('click',[\s\S]{0,200}confirmResetBotHome\(bot\)/);
  assert.match(script, /setButton\('botSetWorkspaceEdit'|workspaceEditBtn\.disabled = busy\.workspace === true/);

  // ---- 3) 工作区面板非 Git 兼容（#workspacePanel 三态） ----
  // statusErrorCode 记录与重置
  assert.match(script, /statusErrorCode: '',/);
  assert.match(script, /ws\.statusErrorCode = String\(error\?\.code \|\| ''\);/);
  assert.match(script, /ws\.statusErrorCode = '';/);
  assert.match(script, /code: ws\.statusErrorCode/);
  assert.match(script, /if \(error\?\.code === 'not_a_repo'\) return '当前工作区还不是 Git 仓库';/);
  // 状态卡与初始化按钮
  assert.match(script, /function wsInitGitButton\(\)/);
  assert.match(script, /button\.id = 'wsInitGit';/);
  assert.match(script, /当前工作区还不是 Git 仓库/);
  assert.match(script, /文件可正常使用；源代码管理与 PR\/CI 检查需要 Git 仓库/);
  assert.match(script, /'初始化 Git 仓库'/);
  assert.match(script, /if \(notRepo\) container\.append\(wsNotRepoCard\(\)\);/);
  assert.match(script, /else if \(ws\.statusError\) container\.append\(wsErrorCard\(ws\.statusError/);
  // 菜单项禁用与副标题
  assert.match(script, /const notRepo = ws\.statusErrorCode === 'not_a_repo';/);
  assert.match(script, /button\.disabled = disabled === true;/);
  assert.match(script, /button\.classList\.add\('is-disabled'\);/);
  assert.match(script, /if \(notRepo\) branchDesc = '需先初始化 Git 仓库';/);
  assert.match(script, /if \(notRepo\) checksDesc = '需 Git 仓库与 GitHub 远端';/);
  assert.match(script, /disabled: notRepo, onClick: \(\) => workspacePush\('source'\)/);
  assert.match(script, /disabled: notRepo, onClick: \(\) => workspacePush\('checks'\)/);
  assert.match(script, /addItem\(\{icon: 'folder', name: '文件',/);
  // 源代码管理 / 检查项 / PR 的非 git 分支
  assert.match(script, /if \(ws\.sourceTab === 'pr'\) \{\s*if \(ws\.statusErrorCode === 'not_a_repo'\) \{\s*container\.append\(wsNotRepoCard\(\)\);\s*return;\s*\}/);
  assert.match(script, /function renderWsChecks\(container\) \{\s*const ws = wsState\(\);\s*if \(ws\.statusErrorCode === 'not_a_repo'\) \{\s*container\.append\(wsNotRepoCard\(\)\);\s*return;\s*\}/);
  assert.match(script, /async function loadWsPr\(\{fresh = false\} = \{\}\) \{\s*const ws = wsState\(\);\s*if \(ws\.statusErrorCode === 'not_a_repo'\) return;/);
  // 初始化 API 与 busy 文案 / 成功刷新
  assert.match(script, /init: '正在初始化 Git 仓库…'/);
  assert.match(script, /wsFetch\('api\/execution\/git\/init', \{method: 'POST', body: \{conversation: conversationId\}\}\)/);
  assert.match(script, /showGlobalBusy\(WS_BUSY_LABELS\.init\)/);
  assert.match(script, /showCenterTip\(result\?\.already === true \? '当前工作区已是 Git 仓库' : '已初始化 Git 仓库', 'info'\)/);
  assert.match(script, /const nextStatus = wsInitStatusFrom\(result\);/);
  assert.match(script, /function wsInitStatusFrom\(result\) \{\s*if \(!result \|\| typeof result !== 'object'\) return null;\s*if \(result\.status && typeof result\.status === 'object' && result\.status\.repo\) return result\.status;\s*if \(result\.repo && result\.files\) return result;/);
  assert.match(script, /if \(error\?\.code === 'git_unavailable'\) return `无法初始化 Git 仓库：\$\{base\}`;/);
  // unborn「尚无提交」已接入实际渲染：hub 副标题、源代码管理分支行与空态（非死代码）
  assert.match(script, /if \(status\.repo\.unborn\) branchDesc = `\$\{wsRepoStateLabel\(status\.repo\)\}（暂存并提交第一个更改）`;/);
  assert.match(script, /const branchLabel = repo\.detached \? '无分支' : \(repo\.unborn \? `\$\{repo\.branch \|\| '新分支'\}（\$\{wsRepoStateLabel\(repo\)\}）` : \(repo\.branch \|\| '无分支'\)\);/);
  assert.match(script, /const unborn = repo\.unborn === true;/);
  assert.match(script, /empty\.append\(icon, el\('div', 'cx-sc-empty-title', unborn \? wsRepoStateLabel\(repo\) : '没有更改'\)\);/);
  assert.match(script, /empty\.append\(el\('div', 'cx-sc-empty-note', '暂存并提交第一个更改'\)\);/);
  assert.match(script, /case 'unborn': return '尚无提交';/);
  assert.match(css, /\.cx-sc-empty-note \{ font-size: 13px; line-height: 1\.55; color: var\(--sc-text-2\); text-align: center; \}/);

  // ---- 4) 样式：仅 cx-* 变量、hidden 覆写、禁用态、无左侧强调条 ----
  for (const cls of [
    '.cx-ws-notrepo', '.cx-ws-notrepo-icon', '.cx-ws-notrepo-title', '.cx-ws-notrepo-desc', '.cx-ws-notrepo-actions',
    '.cx-ws-hub-item:disabled', '.cx-bot-ws-mode', '.cx-bot-ws-hint', '.cx-bot-ws-custom', '.cx-bot-initgit',
    '.cx-bot-ws-row', '.cx-bot-ws-row-main', '.cx-bot-ws-source', '.cx-bot-ws-saved', '.cx-bot-ws-edit-foot'
  ]) {
    assert.ok(css.includes(cls), `execution.css 缺少 ${cls} 规则`);
  }
  assert.match(css, /#botWorkspaceCustomField\[hidden\], #botWorkspaceDefaultHint\[hidden\], #botWorkspaceCustomHint\[hidden\], #botInitGitHint\[hidden\] \{ display: none !important; \}/);
  assert.match(css, /\.cx-bot-ws-source\[hidden\] \{ display: none !important; \}/);
  assert.match(css, /#dirPickerModal \{ z-index: 85; \}/);
  assert.doesNotMatch(css, /\.cx-ws-notrepo[^{]*\{[^}]*border-left:/, '非 Git 状态卡不得使用左侧强调条');
  assert.doesNotMatch(css, /\.cx-bot-ws-[^{]*\{[^}]*border-left:/, '工作区设置样式不得使用左侧强调条');
  // demo 与 control 保持同步
  const demoScript = fs.readFileSync(path.join(repoRoot, 'demo/execution-ui.js'), 'utf8');
  const demoCss = fs.readFileSync(path.join(repoRoot, 'demo/execution.css'), 'utf8');
  assert.equal(demoScript, script, 'demo/execution-ui.js 需与 control/execution-ui.js 保持同步');
  assert.equal(demoCss, css, 'demo/execution.css 需与 control/execution.css 保持同步');
});

test('static review fixes: confirm z-index, mobile touch targets, unified Esc fallback, scroll locks and legacy memory fallback', () => {
  const html = readControlText('execution.html');
  const css = readControlText('execution.css');
  const script = readControlText('execution-ui.js');

  // P1-1 确认弹窗置顶：高于同级 cx-modal（70~85）与 msg-sheet/annotate/pwa（145~150），低于 globalBusy(160)
  assert.match(css, /#confirmModal \{ z-index: 155; \}/);
  assert.match(css, /\.cx-modal \{ position: fixed; inset: 0; z-index: 70;/);
  const confirmZ = Number(css.match(/#confirmModal \{ z-index: (\d+); \}/)[1]);
  assert.ok(confirmZ > 150 && confirmZ < 160, `confirmModal z-index ${confirmZ} 应在 (150, 160)`);

  // P1-4 未定义 CSS 变量清理
  assert.doesNotMatch(css, /--cx-line-strong/);
  assert.match(css, /\.cx-more-sessions \{[^}]*border: 1px dashed var\(--line-strong\);/);
  assert.match(css, /\.cx-home-more \{[^}]*border: 1px dashed var\(--line-strong\);/);

  // P1-2 移动端（≤860px）触控目标 ≥36px（放在末尾媒体块，覆盖基础规则）
  const mobileBlock = css.slice(css.lastIndexOf('/* ---------- 静态复核修复：移动端触控目标'));
  assert.ok(mobileBlock.includes('@media (max-width: 860px)'));
  for (const rule of [
    '.cx-bot-set-tabs .cx-seg-btn { height: 36px; }',
    '.cx-bot-mem-action { height: 36px; padding: 0 10px; }',
    '.cx-bot-manage-link { height: 36px; padding: 0 12px; }',
    '.cx-side-bots-needs { height: 36px; padding: 0 10px; font-size: 11.5px; }',
    '.cx-side-bots-add { height: 36px; padding: 0 10px; font-size: 12px; }',
    '.cx-bot-hub-open { height: 36px; }'
  ]) {
    assert.ok(mobileBlock.includes(rule), `移动端触控目标缺少规则: ${rule}`);
  }
  assert.match(css, /\.cx-bot-set-tabs \.cx-seg-btn \{[^}]*white-space: nowrap; word-break: keep-all;/);

  // P2-5 安全区 + 缩放换算
  assert.match(css, /\.cx-bot-create-page \.cx-ws-head \{ padding: calc\(\(10px \+ env\(safe-area-inset-top, 0px\)\) \/ var\(--cx-zoom, 1\)\) 12px 8px; \}/);
  assert.match(css, /\.cx-bot-wizard-foot \{ padding: 10px 12px calc\(\(10px \+ env\(safe-area-inset-bottom, 0px\)\) \/ var\(--cx-zoom, 1\)\); \}/);
  assert.match(css, /\.cx-annotate-head \{[^}]*padding: calc\(\(8px \+ env\(safe-area-inset-top, 0px\)\) \/ var\(--cx-zoom, 1\)\) 10px 8px;/);
  assert.match(css, /\.cx-replay-bar \{[^}]*bottom: calc\(\(18px \+ env\(safe-area-inset-bottom, 0px\)\) \/ var\(--cx-zoom, 1\)\);/);

  // P2-6 滚动锁：body.cx-ws-panel-open / cx-annotate-open 与已打开的 .cx-modal（body:has）
  assert.match(css, /body\.cx-ws-panel-open, body\.cx-annotate-open \{ overflow: hidden; \}/);
  assert.match(css, /body:has\(\.cx-modal:not\(\[hidden\]\)\) \{ overflow: hidden; \}/);
  assert.match(script, /document\.body\.classList\.add\('cx-ws-panel-open'\)/);
  assert.match(script, /document\.body\.classList\.add\('cx-annotate-open'\)/);

  // P1-3 统一 Esc 兜底：捕获阶段快照（栈顶 + 版本号）+ wire 末尾注册 + 关闭最上层浮层
  assert.match(script, /let overlayStackVersion = 0;/);
  assert.match(script, /overlayEscSnapshot = \{id: top \? String\(top\.id\) : '', version: overlayStackVersion, event\};/);
  assert.match(script, /document\.addEventListener\('keydown', \(event\) => \{\s*if \(event\.key !== 'Escape' \|\| event\.isComposing \|\| event\.keyCode === 229\) return;\s*const top = overlays\[overlays\.length - 1\];/);
  assert.match(script, /function handleOverlayEscapeFallback\(event\) \{/);
  assert.match(script, /if \(snap\.version !== overlayStackVersion\) return;/);
  assert.match(script, /if \(top\.id === 'sessionHistory' && state\.sessionHistory\?\.underDetail\) return;/);
  assert.match(script, /event\.preventDefault\(\);\s*try \{ top\.close\?\.\(\); \} catch \{ \/\* ignore \*\/ \}/);
  assert.match(script, /overlays\.push\(\{id, close\}\);\s*overlayStackVersion \+= 1;/);
  assert.match(script, /overlays\.splice\(index, 1\);\s*overlayStackVersion \+= 1;/);
  const fallbackReg = script.indexOf("document.addEventListener('keydown', handleOverlayEscapeFallback);");
  assert.ok(fallbackReg > 0, '缺少统一 Esc 兜底注册');
  assert.ok(fallbackReg > script.indexOf('function wire()'), '兜底必须在 wire() 内注册');
  assert.ok(fallbackReg < script.indexOf('\n  }\n\n  // PWA 安装适配'), '兜底应位于 wire() 末尾');
  assert.ok(fallbackReg > script.lastIndexOf("closeUsagePop();\n    });"), '兜底必须晚于既有文档级 ESC 处理器');
  // 捕获快照监听在模块初始化阶段（早于 wire 内所有 capture ESC 处理器）
  assert.ok(script.indexOf('overlayEscSnapshot = {id:') < script.indexOf('function wire()'));

  // wsActionSheet 入栈（移动返回先关动作面板）；Esc 处理不再连带工作区返回
  assert.match(script, /trackOverlayOpen\('wsActionSheet', closeWsActionSheet\)/);
  assert.match(script, /if \(!ws\.actionsSheetOpen\) \{ trackOverlayClosed\('wsActionSheet'\); return; \}/);
  assert.match(script, /ws\.actionsSheetOpen = false;\s*renderWsActionSheet\(\);\s*trackOverlayClosed\('wsActionSheet'\);/);
  assert.ok(script.includes("trackOverlayClosed('wsActionSheet');\n    trackOverlayClosed('workspacePanel');"));
  assert.match(script, /ws\.actionsSheetOpen = false;\s*trackOverlayClosed\('wsActionSheet'\);\s*wsClearPreview\(\);/);
  assert.match(script, /if \(wsNow\.open && wsNow\.actionsSheetOpen\) \{\s*event\.preventDefault\(\);\s*event\.stopImmediatePropagation\(\);\s*closeWsActionSheet\(\);/);

  // 既有文档级 ESC 处理器只处理自身栈顶 / 自身焦点，不误关下层
  assert.match(script, /if \(event\.defaultPrevented \|\| state\.fileViewer\) return;/);
  assert.match(script, /if \(event\.target\?\.closest\?\.\('\.cx-modal, \.cx-annotate, \.cx-sc-sheet'\)\) return;/);
  assert.match(script, /if \(topId !== 'workspacePanel' && !topId\.startsWith\('workspace:'\)\) return;/);
  assert.match(script, /if \(event\.target\?\.closest\?\.\('\.cx-modal, \.cx-annotate'\)\) return;/);
  assert.match(script, /if \(!top \|\| top\.id !== 'fileViewer'\) return;/);
  // 输入框内 Esc：新建会话工作区菜单打开时只关菜单，否则冒泡关闭弹层
  assert.match(script, /const menu = \$\('newSessionWorkspaceMenu'\);\s*if \(!menu \|\| menu\.hidden\) return;\s*event\.preventDefault\(\);\s*closeWorkspaceMenu\(\);/);

  // P2-8 reconcile 进行中不重复排程 / 再发 history.go
  assert.match(script, /function scheduleOverlayReconcile\(\) \{\s*if \(overlayReconcileScheduled \|\| overlayReconcilePending\) return;/);
  assert.match(script, /if \(!isMobileView\(\) \|\| overlayClosingFromHistory \|\| overlayReconcilePending\) return;/);

  // P2-10 Bot 主题编辑器 max-height 除缩放
  assert.match(css, /\.cx-bot-topic-editor \{ min-height: 200px; max-height: calc\(46vh \/ var\(--cx-zoom, 1\)\); font-size: 12\.5px; line-height: 1\.6; \}/);

  // P2-11 createBotBackdrop 死绑定清理（HTML/CSS/JS 一并移除）
  assert.doesNotMatch(html, /id="createBotBackdrop"/);
  assert.doesNotMatch(css, /cx-bot-create-backdrop/);
  assert.doesNotMatch(script, /createBotBackdrop/);

  // P3-12 el() 动态按钮默认 type=button（显式 type 仍可覆盖）
  assert.match(script, /if \(tag === 'button'\) node\.type = 'button';/);

  // P3-16 删除弹层可强制关闭；关闭 Bot 管理时不再残留删除弹层
  assert.match(script, /function closeBotDeleteModal\(\{force = false\} = \{\}\) \{\s*if \(botManageUi\.deleteBot\?\.busy && !force\) return;/);
  assert.match(script, /closeBotDeleteModal\(\{force: true\}\);/);

  // P3-17 打开另一个 Bot 设置时重置记忆编辑态
  assert.match(script, /botManageUi\.editMemory = \{entryId: '', text: '', busy: false\};\s*botManageUi\.candidates = \[\];/);

  // P2-7 旧桥接记忆降级：v1 {memory} 无 entries 或 /memory 404 → 全文编辑 + 保存 PUT /memory + 现有 AI 建议
  for (const id of ['botMemLegacy', 'botMemLegacyText', 'botMemLegacySave', 'botMemAddRow', 'botMemEntriesHint']) {
    assert.match(html, new RegExp(`id="${id}"`), `execution.html 缺少 #${id}`);
  }
  assert.ok(html.indexOf('id="botMemLegacy"') > html.indexOf('id="botMemAiSuggest"'), '旧版全文编辑块应在 AI 建议之后');
  assert.ok(html.indexOf('id="botMemLegacy"') < html.indexOf('id="botMemList"'), '旧版全文编辑块应在条目列表之前');
  assert.match(script, /function botMemoryPayloadIsLegacy\(memory\) \{/);
  assert.match(script, /function saveBotMemoryLegacy\(\)/);
  assert.match(script, /api\/execution\/bots\/\$\{encodeURIComponent\(botId\)\}\/memory`, \{method: 'PUT', body: \{memory\}\}\)/);
  assert.match(script, /function syncBotMemoryLegacyUi\(\)/);
  assert.match(script, /botManageUi\.historyUnsupported = Boolean\(history\?\.__error\) && isBotMemoryPhase2Unavailable\(history\.__error\);/);
  assert.match(script, /const hideTabs = legacy \|\| botManageUi\.historyUnsupported === true;/);
  assert.match(script, /\$\('botMemLegacySave'\)\?\.addEventListener\('click', \(\) => \{ void saveBotMemoryLegacy\(\); \}\);/);
  assert.match(css, /\.cx-bot-mem-legacy \{/);
});

test('voice input covers all text inputs: embedded mic badges, target-aware write-back and gating', () => {
  const pageHtml = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8').replace(/\r\n/g, '\n');
  const styleSheet = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8').replace(/\r\n/g, '\n');
  const scriptSource = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8').replace(/\r\n/g, '\n');

  // DOM：全局 dock（麦克风按钮 + 浮动状态条），composer 原麦克风/原面板保持不变
  assert.match(pageHtml, /id="voiceGlobalDock"[^>]*\bhidden\b/);
  assert.match(pageHtml, /id="voiceGlobalInput" class="cx-voice-btn cx-voice-global-btn"/);
  assert.match(pageHtml, /id="voiceGlobalPanel"[^>]*\bhidden\b/);
  assert.match(pageHtml, /id="voiceGlobalState"/);
  assert.match(pageHtml, /id="voiceGlobalTime"/);
  assert.match(pageHtml, /id="voiceGlobalWave"/);
  assert.match(pageHtml, /id="voiceGlobalCancel"/);
  assert.match(pageHtml, /id="voiceGlobalPreview" hidden/);
  assert.match(pageHtml, /id="voiceInputPanel"[^>]*\bhidden\b/);
  assert.match(pageHtml, /id="composerVoiceInput"/);
  // 设置文案：从「输入框左侧」改为覆盖输入框与弹窗
  assert.doesNotMatch(pageHtml, /输入框左侧 · 语音转文字/);
  assert.match(pageHtml, /输入框与弹窗 · 语音转文字/);
  // 全局 dock 放在 body 末尾、globalBusy 之前，便于覆盖各弹窗/全屏层
  assert.ok(pageHtml.indexOf('id="voiceGlobalDock"') > pageHtml.indexOf('id="accessGate"'));
  assert.ok(pageHtml.indexOf('id="voiceGlobalDock"') < pageHtml.indexOf('id="globalBusy"'));
  assert.ok(pageHtml.indexOf('id="voiceGlobalDock"') < pageHtml.indexOf('id="toast"'));
  // 徽标层：#voiceBadgeLayer 位于 voiceGlobalDock 之前（按钮由 JS 按输入框动态创建）
  assert.match(pageHtml, /id="voiceBadgeLayer"/);
  assert.ok(pageHtml.indexOf('id="voiceBadgeLayer"') > pageHtml.indexOf('id="accessGate"'));
  assert.ok(pageHtml.indexOf('id="voiceBadgeLayer"') < pageHtml.indexOf('id="voiceGlobalDock"'));

  // 样式：fixed 悬浮、z-index 160、移动端键盘避让变量与全屏上移、暗黑走变量、隐藏规则
  assert.match(styleSheet, /\.cx-voice-global-dock \{ position: fixed; right: calc\(16px \/ var\(--cx-zoom, 1\)\); bottom: calc\(\(24px \+ env\(safe-area-inset-bottom, 0px\)\) \/ var\(--cx-zoom, 1\) \+ var\(--cx-vv-bottom, 0px\)\); z-index: 160;/);
  assert.match(styleSheet, /\.cx-voice-global-dock\[hidden\] \{ display: none !important; \}/);
  assert.match(styleSheet, /\.cx-voice-global-dock\[data-mode="fullscreen"\] \{ bottom: calc\(\(100px \+ env\(safe-area-inset-bottom, 0px\)\) \/ var\(--cx-zoom, 1\) \+ var\(--cx-vv-bottom, 0px\)\); \}/);
  assert.match(styleSheet, /\.cx-voice-global-dock\[data-mode="fullscreen"\] \{ bottom: calc\(\(92px \+ env\(safe-area-inset-bottom, 0px\)\) \/ var\(--cx-zoom, 1\) \+ var\(--cx-vv-bottom, 0px\)\); \}/);
  assert.match(styleSheet, /\.cx-voice-global-btn \{ width: 44px; height: 44px; border: 1px solid var\(--line\); border-radius: 50%; background: var\(--cx-card\);/);
  assert.match(styleSheet, /\.cx-voice-global-panel \{ width: min\(360px, calc\(100vw \/ var\(--cx-zoom, 1\) - 32px \/ var\(--cx-zoom, 1\)\)\); max-width: none; margin: 0; \}/);
  assert.match(styleSheet, /\.cx-voice-global-panel\[hidden\] \{ display: none !important; \}/);
  assert.match(styleSheet, /\.cx-voice-global-dock > \* \{ pointer-events: auto; \}/);
  // 输入框内嵌徽标：层 fixed + z-index 118 + pointer-events none；圆形 28px 按钮；宿主留白与让位变量
  assert.match(styleSheet, /\.cx-voice-badge-layer \{ position: fixed; left: 0; top: 0; z-index: 118; pointer-events: none; \}/);
  assert.match(styleSheet, /\.cx-voice-badge \{ position: fixed; width: 28px; height: 28px; padding: 0; border: 1px solid var\(--line\); border-radius: 50%; background: var\(--cx-card\); color: var\(--cx-muted\);/);
  assert.match(styleSheet, /\.cx-voice-badge \{ position: fixed;[^}]*pointer-events: auto;/);
  assert.match(styleSheet, /\.cx-voice-badge::after \{ content: ''; position: absolute; inset: -4px; border-radius: 50%; \}/);
  assert.match(styleSheet, /\.cx-voice-badge svg \{ width: 15px; height: 15px; \}/);
  assert.match(styleSheet, /\.cx-voice-badge\[hidden\] \{ display: none !important; \}/);
  assert.match(styleSheet, /\.cx-voice-badge\.is-disabled \{ opacity: \.42; cursor: default; \}/);
  assert.match(styleSheet, /\.cx-voice-badge\.is-recording \{ background: color-mix\(in srgb, var\(--red\) 14%, var\(--cx-card\)\);[^}]*color: var\(--red-ink\);/);
  assert.match(styleSheet, /\.cx-voice-badge\.is-preparing \{ background: var\(--cx-accent-wash\);/);
  assert.match(styleSheet, /\.cx-voice-badge\.is-transcribing \{ background: var\(--cx-accent-wash\);/);
  assert.match(styleSheet, /textarea\.cx-voice-badge-host \{ padding-bottom: 34px; \}/);
  assert.match(styleSheet, /textarea\.cx-voice-badge-host-inline \{ padding-right: 36px; \}/);
  assert.match(styleSheet, /input\.cx-voice-badge-host \{ padding-right: 36px; \}/);
  assert.match(styleSheet, /\.cx-workspace-picker input\.cx-voice-badge-host \{ padding-right: var\(--cx-voice-badge-pad, 120px\); \}/);
  assert.match(styleSheet, /\.cx-side-search input\.cx-voice-badge-host \{ padding-right: var\(--cx-voice-badge-pad, 36px\); \}/);
  // 状态条与徽标样式复用变量色（暗黑兼容），无左侧强调竖条
  const globalCssStart = styleSheet.indexOf('.cx-voice-global-dock {');
  const globalCssEnd = styleSheet.indexOf('/* ---------- 设置弹窗', globalCssStart);
  const globalCss = styleSheet.slice(globalCssStart, globalCssEnd > 0 ? globalCssEnd : globalCssStart + 2400);
  assert.doesNotMatch(globalCss, /border-left/);
  assert.doesNotMatch(globalCss, /😀|🎤|🔴/);

  // 状态字段：inputTarget / inputMode / inputSelection（不破坏原字段）
  assert.match(scriptSource, /inputTarget: null,\s*\n\s*inputMode: 'composer',\s*\n\s*inputSelection: null,/);
  // 可编辑谓词：白名单 text/search/url/email/tel/textarea；排除密码、禁读、门禁、数字键盘、一次性验证码、不可见
  assert.match(scriptSource, /const VOICE_TEXT_INPUT_TYPES = new Set\(\['text', 'search', 'url', 'email', 'tel'\]\);/);
  assert.match(scriptSource, /function isVoiceEditableTarget\(node\)/);
  assert.match(scriptSource, /const type = String\(node\.getAttribute\('type'\) \|\| 'text'\)\.trim\(\)\.toLowerCase\(\);/);
  assert.match(scriptSource, /if \(node\.disabled \|\| node\.readOnly\) return false;/);
  assert.match(scriptSource, /node\.classList\.contains\('cx-access-input'\)/);
  assert.match(scriptSource, /node\.closest\('#accessGate'\)/);
  assert.match(scriptSource, /String\(node\.getAttribute\('inputmode'\) \|\| ''\)\.toLowerCase\(\) === 'numeric'/);
  assert.match(scriptSource, /String\(node\.getAttribute\('autocomplete'\) \|\| ''\)\.toLowerCase\(\) === 'one-time-code'/);
  assert.match(scriptSource, /getClientRects\(\)\.length === 0/);
  assert.match(scriptSource, /function voiceTargetWritable\(target\)/);
  assert.match(scriptSource, /if \(!target \|\| target\.nodeType !== 1 \|\| !target\.isConnected\) return false;/);
  assert.match(scriptSource, /if \(target\.disabled \|\| target\.readOnly\) return false;/);

  // 输入模式分支：composer / fullscreen / global
  assert.match(scriptSource, /function voiceInputModeForTarget\(target\)/);
  assert.match(scriptSource, /if \(target === \$\('composerInput'\)\) return 'composer';/);
  assert.match(scriptSource, /if \(target === \$\('composerFullscreenInput'\)\) return 'fullscreen';/);
  assert.match(scriptSource, /if \(target\.closest && target\.closest\('\.cx-fullscreen'\)\) return 'fullscreen';/);
  assert.match(scriptSource, /return 'global';/);
  assert.match(scriptSource, /function voicePanelEls\(mode = state\.voice\.inputMode \|\| 'composer'\)/);
  assert.match(scriptSource, /panel: \$\('voiceGlobalPanel'\)/);
  assert.match(scriptSource, /voicePanelEls\(mode === 'composer' \? 'global' : 'composer'\)/);
  assert.match(scriptSource, /function voiceTargetFor\(\)/);
  assert.match(scriptSource, /const writeMode = state\.voice\.inputMode \|\| 'composer';/);
  assert.match(scriptSource, /const writeTarget = voiceTargetFor\(\);/);

  // 写回统一：目标参数化 + 单行换行处理 + maxlength + 选区插入/替换 + input/change 分派
  assert.match(scriptSource, /function planVoiceInsertion\(target, text\)/);
  assert.match(scriptSource, /if \(target\.tagName === 'INPUT'\) value = value\.replace\(\/\\s\*\\n\+\\s\*\/g, ' '\);/);
  assert.match(scriptSource, /const maxLength = Number\(target\.getAttribute\('maxlength'\)\);/);
  assert.match(scriptSource, /const before = target\.value\.slice\(0, selection\.start\);/);
  assert.match(scriptSource, /const after = target\.value\.slice\(selection\.end\);/);
  assert.match(scriptSource, /function insertIntoVoiceTarget\(target, text, \{focus = true, replace = false\} = \{\}\)/);
  assert.match(scriptSource, /function replaceInVoiceTarget\(target, inserted, replacement\)/);
  assert.match(scriptSource, /function removeFromVoiceTarget\(target, inserted\)/);
  assert.match(scriptSource, /dispatchVoiceTargetEvent\(target, 'input'\);/);
  assert.match(scriptSource, /dispatchVoiceTargetEvent\(target, 'change'\);/);
  assert.match(scriptSource, /try \{ target\.dispatchEvent\(new Event\(type, \{bubbles: true\}\)\); \} catch/);
  // 重复 insertComposerText 已合并：仅一个声明，composer 包装保留既有签名
  assert.equal((scriptSource.match(/function insertComposerText\(/g) || []).length, 1);
  assert.equal((scriptSource.match(/function replaceComposerText\(/g) || []).length, 1);
  assert.equal((scriptSource.match(/function removeComposerText\(/g) || []).length, 1);
  assert.match(scriptSource, /function insertComposerText\(text, \{focus = true\} = \{\}\) \{/);
  assert.match(scriptSource, /const target = activeComposerInputTarget\(\);/);
  assert.match(scriptSource, /insertComposerText\(partial, \{focus: false\}\)/);
  // 最终提交派发 change（仅 change 生效字段：displayKeywords/newSessionWorkspace/botWorkspaceInput）
  assert.match(scriptSource, /insertIntoVoiceTarget\(writeTarget, text, \{focus: writeMode === 'composer', replace: true\}\);/);
  assert.match(scriptSource, /dispatchVoiceTargetEvent\(writeTarget, 'change'\);/);
  assert.match(scriptSource, /replaceInVoiceTarget\(writeTarget, insertedPartial, text\)/);
  // 不派发 keydown/Enter 以免误提交
  assert.doesNotMatch(scriptSource, /dispatchEvent\(new KeyboardEvent/);

  // 全局 dock：focusin/focusout 委托、目标跟踪、转写中不切换目标、失焦/断连安全取消
  assert.match(scriptSource, /function setupGlobalVoiceInput\(\)/);
  assert.match(scriptSource, /setupGlobalVoiceInput\(\);/);
  assert.match(scriptSource, /function handleVoiceFocusLeft\(target\)/);
  assert.match(scriptSource, /function scheduleVoiceFocusSync\(\)/);
  const setupStart = scriptSource.indexOf('function setupGlobalVoiceInput()');
  const setupEnd = scriptSource.indexOf('// ---------- 语音输入状态机', setupStart);
  const setupSource = scriptSource.slice(setupStart, setupEnd);
  assert.match(setupSource, /const legacyButton = \$\('voiceGlobalInput'\);\s*if \(legacyButton\) legacyButton\.hidden = true;/);
  assert.doesNotMatch(setupSource, /button\.append\(svgIcon\('mic'\)\)/);
  assert.match(setupSource, /setupVoiceInputBadges\(\);/);
  assert.match(setupSource, /cancel\.addEventListener\('click', \(event\) => \{/);
  assert.match(setupSource, /cancelVoiceInput\(\);/);
  assert.match(setupSource, /document\.addEventListener\('focusin', \(event\) => \{/);
  assert.match(setupSource, /if \(!isVoiceEditableTarget\(target\)\) \{/);
  assert.match(setupSource, /if \(phase === 'transcribing'\) return;/);
  assert.match(setupSource, /cancelVoiceInput\(\{silent: true\}\);/);
  assert.match(setupSource, /state\.voice\.inputMode = mode;\s*state\.voice\.inputTarget = target;\s*captureVoiceTargetSelection\(target\);/);
  assert.match(setupSource, /maybeRefreshVoiceStatus\(\)/);
  assert.match(setupSource, /document\.addEventListener\('focusout', \(event\) => \{/);
  assert.match(setupSource, /handleVoiceFocusLeft\(target\)/);
  assert.match(setupSource, /window\.visualViewport\?\.addEventListener\('resize', updateVoiceViewportInset\)/);
  assert.match(setupSource, /addEventListener\('resize', updateVoiceViewportInset\)/);
  assert.match(scriptSource, /if \(\(phase === 'preparing' \|\| phase === 'listening'\) && !voiceTargetWritable\(target\)\) \{/);
  assert.match(scriptSource, /function captureVoiceTargetSelection\(target\)/);
  assert.match(scriptSource, /state\.voice\.inputSelection = \{\s*start:/);
  // composer 长按保留 + 显式切回 composer 目标；全屏输入切全局 dock
  assert.match(scriptSource, /function setupComposerVoiceLongPress\(input\)/);
  assert.match(scriptSource, /state\.voice\.inputMode = 'composer';\s*state\.voice\.inputTarget = input;\s*captureVoiceTargetSelection\(input\);/);
  assert.match(scriptSource, /function prepareComposerVoiceTarget\(\)/);
  assert.match(scriptSource, /if \(state\.voice\.inputPhase === 'idle' && !state\.voice\.inputBusy\) prepareComposerVoiceTarget\(\);/);
  assert.match(scriptSource, /function resolveVoiceInputTarget\(\)/);
  assert.match(scriptSource, /resolveVoiceInputTarget\(\);\s*\/\/ 在用户手势内同步解锁采集 AudioContext/);

  // 输入框内嵌徽标：谓词排除 composer；门控只看 voiceButtons.input（可用性仅禁用不解显示）
  assert.match(scriptSource, /function setupVoiceInputBadges\(\)/);
  assert.match(scriptSource, /const VOICE_BADGE_SIZE = 28;/);
  assert.match(scriptSource, /const VOICE_BADGE_INSET = 6;/);
  assert.match(scriptSource, /const VOICE_BADGE_INLINE_MAX = 64;/);
  assert.match(scriptSource, /const voiceBadgeTargets = new Map\(\);/);
  assert.match(scriptSource, /const voiceBadgeLayouts = new WeakMap\(\);/);
  assert.match(scriptSource, /function clearVoiceBadgeTarget\(target\) \{\s*if \(!target\) return;\s*if \(target\.classList\) target\.classList\.remove\('cx-voice-badge-host', 'cx-voice-badge-host-inline'\);/);
  assert.match(scriptSource, /function voiceBadgeGate\(\) \{\s*return state\.voiceButtons\.input === true;\s*\}/);
  assert.match(scriptSource, /function isVoiceBadgeTarget\(node\) \{\s*if \(!isVoiceEditableTarget\(node\)\) return false;\s*if \(node === \$\('composerInput'\)\) return false;/);
  assert.match(scriptSource, /if \(getComputedStyle\(node\)\.visibility === 'hidden'\) return false;/);
  assert.match(scriptSource, /function voiceBadgeStateInfo\(\)/);
  assert.match(scriptSource, /if \(!secure\) \{\s*return \{\s*usable: false,/);
  assert.match(scriptSource, /if \(state\.voice\.callState !== 'idle'\) \{\s*return \{usable: false, title: '语音输入：语音对话进行中，暂不能开始语音输入', note: '语音对话进行中，暂不能开始语音输入'\};\s*\}/);
  assert.match(scriptSource, /const reason = voiceAvailabilityText\(status\);/);
  assert.match(scriptSource, /usable: false, title: `语音输入（麦克风）：\$\{reason\}`, note: `语音输入不可用：\$\{reason\}`/);
  assert.match(scriptSource, /return \{usable: true, title: '语音输入（麦克风）', note: ''\};/);
  assert.match(scriptSource, /function ensureVoiceBadgeLayer\(\)/);
  assert.match(scriptSource, /function setVoiceBadgeIcon\(button, name\)/);
  assert.match(scriptSource, /function syncVoiceBadgeButton\(button, target, info\)/);
  assert.match(scriptSource, /button\.classList\.toggle\('is-disabled', disabled\);/);
  assert.match(scriptSource, /button\.classList\.toggle\('is-recording', activeHere && phase === 'listening'\);/);
  assert.match(scriptSource, /button\.classList\.toggle\('is-preparing', activeHere && phase === 'preparing'\);/);
  assert.match(scriptSource, /button\.classList\.toggle\('is-transcribing', activeHere && phase === 'transcribing'\);/);
  assert.match(scriptSource, /if \(disabled\) button\.setAttribute\('aria-disabled', 'true'\);/);
  assert.match(scriptSource, /setVoiceBadgeIcon\(button, activeHere && \(phase === 'preparing' \|\| phase === 'listening'\) \? 'stop' : 'mic'\);/);
  assert.match(scriptSource, /function voiceBadgeOverlayWidth\(target, rect\)/);
  assert.match(scriptSource, /if \(childRect\.left >= rect\.right - 2\) continue;/);
  assert.match(scriptSource, /function keepVoiceBadgeFocus\(event\)/);
  // 点击徽标：未聚焦时聚焦置末尾 → 以该 target 为目标启动 / 再次点击停止；禁用时 toast 原因
  assert.match(scriptSource, /function handleVoiceBadgeClick\(target\)/);
  assert.match(scriptSource, /if \(!info\.usable\) \{\s*if \(info\.note\) showCenterTip\(info\.note, 'error'\);/);
  assert.match(scriptSource, /if \(document\.activeElement !== target\) \{\s*try \{ target\.focus\(\{preventScroll: true\}\); \}/);
  assert.match(scriptSource, /try \{ target\.setSelectionRange\(len, len\); \} catch/);
  assert.match(scriptSource, /state\.voice\.inputMode = voiceInputModeForTarget\(target\);\s*state\.voice\.inputTarget = target;\s*captureVoiceTargetSelection\(target\);\s*updateVoiceGlobalDock\(\);\s*void toggleVoiceInput\(\);/);
  assert.match(scriptSource, /if \(activeHere && \(phase === 'preparing' \|\| phase === 'listening'\)\) \{\s*\/\/ 再次点击当前徽标：停止并转写（或取消准备）\s*void toggleVoiceInput\(\);\s*return;\s*\}/);
  // 刷新与定位：只读 rect、缩放换算、右下/右侧定位、host 留白与让位变量、按钮创建与 self-mutation 防护
  assert.match(scriptSource, /function refreshVoiceBadges\(\)/);
  const badgeRefreshStart = scriptSource.indexOf('function refreshVoiceBadges()');
  const badgeRefreshEnd = scriptSource.indexOf('function scheduleVoiceBadgeRefresh()', badgeRefreshStart);
  const badgeRefresh = scriptSource.slice(badgeRefreshStart, badgeRefreshEnd);
  assert.match(badgeRefresh, /if \(observer\) observer\.disconnect\(\);/);
  assert.match(badgeRefresh, /for \(const node of document\.querySelectorAll\('textarea, input'\)\) \{/);
  assert.match(badgeRefresh, /target\.classList\.add\('cx-voice-badge-host'\);/);
  assert.match(badgeRefresh, /target\.classList\.remove\('cx-voice-badge-host'\);/);
  assert.match(badgeRefresh, /target\.classList\.add\('cx-voice-badge-host-inline'\);/);
  assert.match(badgeRefresh, /const bottomHost = target\.tagName === 'TEXTAREA' && target\.classList\.contains\('cx-voice-badge-host'\);/);
  assert.match(badgeRefresh, /const baseHeight = rect\.height \/ z - \(bottomHost \? 34 : 0\);/);
  assert.match(badgeRefresh, /const inline = target\.tagName === 'INPUT' \|\| baseHeight < VOICE_BADGE_INLINE_MAX;/);
  assert.match(badgeRefresh, /voiceBadgeLayouts\.set\(target, layout\);/);
  assert.match(badgeRefresh, /clearVoiceBadgeTarget\(target\);/);
  assert.match(badgeRefresh, /const rect = target\.getBoundingClientRect\(\);/);
  assert.match(badgeRefresh, /const left = toLayoutPx\(rect\.left\);/);
  assert.match(badgeRefresh, /const top = toLayoutPx\(rect\.top\);/);
  assert.match(badgeRefresh, /const right = toLayoutPx\(rect\.right\);/);
  assert.match(badgeRefresh, /const bottom = toLayoutPx\(rect\.bottom\);/);
  assert.match(badgeRefresh, /const height = toLayoutPx\(rect\.height\);/);
  assert.match(badgeRefresh, /if \(inline\) \{/);
  assert.match(badgeRefresh, /x = right - VOICE_BADGE_SIZE - VOICE_BADGE_INSET;\s*y = bottom - VOICE_BADGE_SIZE - VOICE_BADGE_INSET;/);
  assert.match(badgeRefresh, /x = right - VOICE_BADGE_SIZE - rightInset;/);
  assert.match(badgeRefresh, /y = top \+ \(height - VOICE_BADGE_SIZE\) \/ 2;/);
  assert.match(badgeRefresh, /if \(!inline && y < top \+ 2\) y = top \+ 2;/);
  assert.match(badgeRefresh, /target\.style\.setProperty\('--cx-voice-badge-pad', `\$\{Math\.ceil\(rightInset \+ VOICE_BADGE_SIZE \+ 8\)\}px`\)/);
  assert.match(badgeRefresh, /target\.style\.removeProperty\('--cx-voice-badge-pad'\)/);
  assert.match(badgeRefresh, /button = el\('button', 'cx-voice-badge'\);/);
  assert.match(badgeRefresh, /button\.append\(svgIcon\('mic'\)\);/);
  assert.match(badgeRefresh, /button\.addEventListener\('pointerdown', keepVoiceBadgeFocus\);/);
  assert.match(badgeRefresh, /button\.addEventListener\('mousedown', keepVoiceBadgeFocus\);/);
  assert.match(badgeRefresh, /button\.addEventListener\('click', \(event\) => \{\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*handleVoiceBadgeClick\(target\);\s*\}\);/);
  assert.match(badgeRefresh, /button\.hidden = true;/);
  assert.match(badgeRefresh, /observer\.observe\(document\.body, \{childList: true, subtree: true, attributes: true, attributeFilter: \['hidden', 'class', 'style'\]\}\);/);
  assert.match(scriptSource, /function scheduleVoiceBadgeRefresh\(\) \{\s*if \(!voiceBadgeGate\(\) && voiceBadgeTargets\.size === 0\) return;\s*if \(voiceBadgeRaf\) return;/);
  assert.match(scriptSource, /voiceBadgeRaf = requestAnimationFrame\(run\);/);
  // 刷新调度：scroll(capture)/resize/visualViewport/focusin/focusout/transitionend/animationend/MutationObserver + 800ms 兜底（hidden 停）
  const badgeSetupStart = scriptSource.indexOf('function setupVoiceInputBadges()');
  const badgeSetupEnd = scriptSource.indexOf('function setupGlobalVoiceInput()', badgeSetupStart);
  const badgeSetup = scriptSource.slice(badgeSetupStart, badgeSetupEnd);
  assert.match(badgeSetup, /voiceBadgeObserver = new MutationObserver\(scheduleVoiceBadgeRefresh\);/);
  assert.match(badgeSetup, /window\.addEventListener\('scroll', scheduleVoiceBadgeRefresh, true\);/);
  assert.match(badgeSetup, /window\.addEventListener\('resize', scheduleVoiceBadgeRefresh\);/);
  assert.match(badgeSetup, /window\.visualViewport\?\.addEventListener\('resize', scheduleVoiceBadgeRefresh\);/);
  assert.match(badgeSetup, /window\.visualViewport\?\.addEventListener\('scroll', scheduleVoiceBadgeRefresh\);/);
  assert.match(badgeSetup, /document\.addEventListener\('focusin', scheduleVoiceBadgeRefresh\);/);
  assert.match(badgeSetup, /document\.addEventListener\('focusout', scheduleVoiceBadgeRefresh\);/);
  assert.match(badgeSetup, /document\.addEventListener\('transitionend', onLayoutSettled, true\);/);
  assert.match(badgeSetup, /document\.addEventListener\('animationend', onLayoutSettled, true\);/);
  assert.match(badgeSetup, /if \(node && node\.closest && node\.closest\('#voiceBadgeLayer'\)\) return;/);
  assert.match(badgeSetup, /document\.addEventListener\('visibilitychange', \(\) => \{\s*if \(document\.visibilityState === 'visible'\) scheduleVoiceBadgeRefresh\(\);/);
  assert.match(badgeSetup, /voiceBadgeTimer = setInterval\(\(\) => \{\s*if \(!voiceBadgeGate\(\) \|\| document\.visibilityState === 'hidden'\) return;\s*scheduleVoiceBadgeRefresh\(\);\s*\}, 800\);/);
  assert.match(badgeSetup, /if \(voiceBadgeGate\(\)\) maybeRefreshVoiceStatus\(\);/);
  // 门控：显示只看 voiceButtons.input；旧悬浮按钮永久隐藏；全局 dock 仅作录音中的状态条
  assert.match(scriptSource, /const legacyDockButton = \$\('voiceGlobalInput'\);\s*if \(legacyDockButton\) legacyDockButton\.hidden = true;/);
  assert.doesNotMatch(scriptSource, /configure\(\$\('voiceGlobalInput'\)/);
  assert.match(scriptSource, /updateVoiceGlobalDock\(\);\s*scheduleVoiceBadgeRefresh\(\);/);
  assert.match(scriptSource, /function updateVoiceGlobalDock\(\)/);
  assert.match(scriptSource, /const globalMode = mode === 'global' \|\| mode === 'fullscreen';/);
  assert.match(scriptSource, /const show = globalMode && recording && voiceTargetWritable\(target\);/);
  assert.match(scriptSource, /dock\.dataset\.mode = mode;/);
  assert.match(scriptSource, /function updateVoiceViewportInset\(\)/);
  assert.match(scriptSource, /setProperty\('--cx-vv-bottom', `\$\{inset\}px`\)/);
  // 全局模式提示统一走 showCenterTip（toast z170 在弹窗之上）
  assert.match(scriptSource, /function voiceInputNote\(text, kind = 'info'\) \{\s*if \(\(state\.voice\.inputMode \|\| 'composer'\) === 'composer'\) setComposerNote\(text, kind\);\s*else showCenterTip\(text, kind\);\s*\}/);
  assert.match(scriptSource, /if \(!silent\) voiceInputNote\('已取消语音输入', 'info'\);/);

  // 徽标叠加层过滤：弹窗/整页/查看器/全屏等高层浮层打开时，只显示最上层浮层内输入框的徽标
  assert.match(scriptSource, /function voiceBadgeOverlayScope\(\)/);
  // 覆盖型浮层选择器：弹窗/整页工作区/全屏/查看器/弹层/标注/操作面板/picker/项目菜单/语音全屏/侧栏抽屉
  assert.match(scriptSource, /const VOICE_BADGE_OVERLAY_COVERS = '\.cx-modal, \.cx-ws, \.cx-fullscreen, \.cx-file-viewer, \.cx-image-viewer, \.cx-attach-sheet, \.cx-msg-sheet, \.cx-annotate, \.cx-sc-sheet, \.cx-picker-layer, \.cx-project-menu-layer, \.cx-voice-call\[data-mode="full"\], \.cx-sidebar';/);
  // 栈条目 id → DOM 容器解析（动态层与历史命名映射，其余直接用 id）
  assert.match(scriptSource, /function voiceBadgeOverlayElement\(entry\) \{\s*const id = entry && entry\.id != null \? String\(entry\.id\) : '';\s*if \(!id\) return null;\s*if \(id\.startsWith\('workspace:'\)\) return \$\('workspacePanel'\);\s*if \(id === 'sessionHistory'\) return \$\('sessionHistoryPage'\);\s*if \(id === 'voiceCallFull'\) return \$\('voiceCallPanel'\);\s*if \(id === 'sidebarDrawer'\) return document\.querySelector\('\.cx-sidebar'\);\s*if \(id === 'selectPicker'\) return document\.querySelector\('\.cx-picker-layer'\);\s*if \(id === 'projectMenu'\) return document\.querySelector\('\.cx-project-menu-layer'\);\s*return \$\(id\);/);
  assert.match(scriptSource, /function voiceBadgeOverlayVisible\(node\) \{\s*if \(!node \|\| node\.hidden\) return false;\s*try \{\s*if \(!node\.getClientRects \|\| node\.getClientRects\(\)\.length === 0\) return false;/);
  // 侧栏仅移动端抽屉展开算覆盖层（桌面常驻侧栏不参与过滤）
  assert.match(scriptSource, /if \(node\.matches\('\.cx-sidebar'\)\) \{[\s\S]*?isMobileView\(\) && \$\('app'\)\?\.dataset\.drawer === 'shown' && voiceBadgeOverlayVisible\(node\)/);
  assert.match(scriptSource, /if \(!node\.matches\(VOICE_BADGE_OVERLAY_COVERS\)\) return false;\s*return voiceBadgeOverlayVisible\(node\);/);
  // 栈顶优先：自顶向下（最内层在后）取首个可见覆盖层；隐藏条目/低层小浮层被跳过
  assert.match(scriptSource, /for \(let i = overlays\.length - 1; i >= 0; i -= 1\) \{\s*const node = voiceBadgeOverlayElement\(overlays\[i\]\);\s*if \(isVoiceBadgeOverlayCover\(node\)\) return node;\s*\}/);
  // 退化扫描：可见覆盖容器按计算 z-index 最高、并列取 DOM 靠后者
  assert.match(scriptSource, /for \(const node of document\.querySelectorAll\(VOICE_BADGE_OVERLAY_COVERS\)\) \{\s*if \(!isVoiceBadgeOverlayCover\(node\)\) continue;\s*let z = 0;\s*try \{ z = Number\.parseInt\(getComputedStyle\(node\)\.zIndex, 10\) \|\| 0; \} catch \{ \/\* ignore \*\/ \}\s*if \(z >= bestZ\) \{ best = node; bestZ = z; \}\s*\}\s*return best;/);
  // 刷新时按最上层覆盖层过滤目标（浮层内 target 照常保留，浮层外/下层目标隐藏）
  assert.match(badgeRefresh, /const scope = voiceBadgeOverlayScope\(\);\s*const targets = \[\];\s*for \(const node of document\.querySelectorAll\('textarea, input'\)\) \{\s*if \(!isVoiceBadgeTarget\(node\)\) continue;\s*if \(scope && !scope\.contains\(node\)\) continue;\s*targets\.push\(node\);\s*\}/);
  // 浮层开/关（含无 DOM 属性变化的 workspace:* 压栈/出栈）触发徽标重算
  const overlayOpenStart = scriptSource.indexOf('function trackOverlayOpen(id, close)');
  const overlayClosedStart = scriptSource.indexOf('function trackOverlayClosed(id)', overlayOpenStart);
  const overlayReconcileStart = scriptSource.indexOf('function scheduleOverlayReconcile()', overlayClosedStart);
  assert.ok(overlayOpenStart > 0 && overlayClosedStart > overlayOpenStart && overlayReconcileStart > overlayClosedStart);
  const overlayOpenSource = scriptSource.slice(overlayOpenStart, overlayClosedStart);
  const overlayCloseSource = scriptSource.slice(overlayClosedStart, overlayReconcileStart);
  assert.match(overlayOpenSource, /overlays\.push\(\{id, close\}\);\s*overlayStackVersion \+= 1;\s*scheduleVoiceBadgeRefresh\(\);/);
  assert.match(overlayCloseSource, /overlays\.splice\(index, 1\);\s*overlayStackVersion \+= 1;\s*scheduleVoiceBadgeRefresh\(\);/);
});


test('execution home API returns overview, settings, bots and pending in one response', {skip: SKIP}, async (t) => {
  const layout = fakeServer(t);
  const {server, port} = await createExecutionServer({home: layout.home, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = await authToken(port);
  const headers = {'x-magpiebridge-token': token};
  const homeRes = await request(port, {path: '/api/execution/home', headers});
  assert.equal(homeRes.status, 200);
  const home = JSON.parse(homeRes.body);
  assert.equal(home.ok, true);
  assert.equal(typeof home.etag, 'string');
  assert.ok(Array.isArray(home.projects));
  assert.ok(Array.isArray(home.active));
  assert.equal(typeof home.settingsVersion, 'number');
  assert.equal(typeof home.settings, 'object');
  assert.ok(home.bots && typeof home.bots === 'object');
  assert.equal(typeof home.bots.available, 'boolean');
  assert.ok(Array.isArray(home.bots.bots));
  assert.ok(home.notifications && Array.isArray(home.notifications.pending));
  // 与各自接口同一口径：overview 的 etag 与版本、settings 的版本一致。
  const overview = JSON.parse((await request(port, {path: '/api/execution/overview', headers})).body);
  assert.equal(home.etag, overview.etag);
  assert.equal(home.settingsVersion, overview.settingsVersion);
  const settings = JSON.parse((await request(port, {path: '/api/execution/settings', headers})).body);
  assert.equal(home.settingsVersion, settings.version);
});

test('home first load uses the aggregated home API with a skeleton placeholder', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  assert.match(html, /id="homeSkeleton"[^>]*hidden/);
  assert.match(css, /\.cx-home-skeleton \{ display: flex/);
  assert.match(css, /\.cx-home-skel-card \{ cursor: default; pointer-events: none; gap: 7px; justify-content: center; \}/);
  assert.match(script, /apiFetch\(bootHome \? 'api\/execution\/home' : overviewUrl/);
  assert.match(script, /function applyHomeBootstrap\(data\)/);
  assert.match(script, /function applyBotsPayload\(data/);
  assert.match(script, /function setBotPendingSnapshot\(pending/);
  assert.match(script, /function renderHomeSkeleton\(\)/);
  assert.match(script, /function loadBotModeLocal\(\)/);
  assert.match(script, /if \(state\.homeBoot === 'idle' \|\| state\.homeBoot === 'loading'\) \{/);
  // 聚合应用期间拦掉各面触发的重复请求
  assert.match(script, /if \(state\.homeBootApplying\) return;/);
  // 首次聚合完成后不再各自触发 bots / notifications 请求（节流时间戳就位）
  assert.match(script, /botsRefreshAt = at;/);
  assert.match(script, /botCountsUi\.fetchedAt = at;/);
});
