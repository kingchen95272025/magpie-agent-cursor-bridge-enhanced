import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import platform from '../../../lib/platform.js';
import {createExecutionServer} from '../../../control/execution-server.js';
import {untestedCommon} from './helpers.mjs';

const TOKEN_HEADER = 'x-magpiebridge-token';

function request(port, {method = 'GET', path: pathname = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method, headers}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: data}));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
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
INSERT INTO conversations VALUES ('conv-a', NULL, 1000);
INSERT INTO conversations VALUES ('conv-b', NULL, 1000);
INSERT INTO runs VALUES ('run-a0', 'conv-a', 'completed', 10, 20, NULL, NULL);
INSERT INTO runs VALUES ('run-b0', 'conv-b', 'completed', 10, 20, NULL, NULL);
INSERT INTO llm_calls VALUES ('call-a0', 'run-a0', 'conv-a', 'group/opus', 'Opus', 'completed', 100, 20, 10, 5, 0, 0, 15, 20, 'stop', NULL, NULL, 'high', 0);
INSERT INTO llm_calls VALUES ('call-b0', 'run-b0', 'conv-b', 'group/opus', 'Opus', 'completed', 100, 20, 10, 5, 0, 0, 15, 20, 'stop', NULL, NULL, 'high', 0);
`;
  execFileSync('sqlite3', [dbPath], {input: schema});
}

// A5 bridge side: two execution pages hitting one Agent Host concurrently.
// Every unique queue action must reach the host exactly once for its own
// session and every response must be a structured 200 (no 500 under load).
export default {
  id: 'control-concurrency',
  title: 'Concurrent execution pages drive queue actions without loss (A5 bridge)',
  async run() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-nightly-control-'));
    const savedEnv = {
      CURSOR_BRIDGE_HOME: process.env.CURSOR_BRIDGE_HOME,
      CURSOR_BRIDGE_ROOT: process.env.CURSOR_BRIDGE_ROOT,
      CURSOR_BRIDGE_SETTINGS: process.env.CURSOR_BRIDGE_SETTINGS,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME
    };
    process.env.CURSOR_BRIDGE_HOME = home;
    if (process.platform === 'win32') {
      process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
      process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
      fs.mkdirSync(process.env.APPDATA, {recursive: true});
      fs.mkdirSync(process.env.LOCALAPPDATA, {recursive: true});
    } else {
      process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
      process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
    }
    let first = null;
    let second = null;
    try {
      const root = platform.pathsFor(home).config;
      process.env.CURSOR_BRIDGE_ROOT = root;
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(dataDir, {recursive: true});
      const dbPath = path.join(dataDir, 'bridge.db');
      seedDatabase(dbPath);
      fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({version: '0.3.32-nightly', state: 'connected', mode: 'default'}));

      const calls = [];
      const expected = {edit: 0, cancel: 0, reorder: 0, sendNow: 0};
      const modelList = [{id: 'm1', name: 'Model One', parameters: [], defaults: [], variants: []}];
      let queueState = {turns: [{turnId: 'qt-a-0', text: 'queued'}], queueRevision: 3};
      let queueUpcoming = true;
      const control = {
        models: async () => ({models: modelList, defaultModelId: 'm1'}),
        options: async () => ({available: true, modes: [], models: modelList, defaultModelId: 'm1', skills: [], commands: [], error: ''}),
        createSession: async (args) => {
          calls.push({kind: 'create', args});
          return {sessionId: `new-${args?.workspace || 'x'}`};
        },
        sendUserMessage: async (args) => {
          calls.push({kind: 'send', args});
          return {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'};
        },
        interruptTurn: async (args) => {
          calls.push({kind: 'interrupt', args});
          return {interrupted: true, turnId: 'turn-x'};
        },
        respondAskQuestion: async () => ({status: 'ACCEPTED'}),
        listQueuedTurns: async ({sessionId}) => {
          calls.push({kind: 'queue-list', sessionId});
          return queueState;
        },
        editQueuedTurn: async (args) => {
          calls.push({kind: 'queue-edit', args});
          expected.edit += 1;
          return {edited: queueUpcoming};
        },
        cancelQueuedTurn: async (args) => {
          calls.push({kind: 'queue-cancel', args});
          expected.cancel += 1;
          return {cancelled: true};
        },
        reorderQueuedTurns: async (args) => {
          calls.push({kind: 'queue-reorder', args});
          expected.reorder += 1;
          return {ok: true};
        },
        sendQueuedTurnNow: async (args) => {
          calls.push({kind: 'queue-send-now', args});
          expected.sendNow += 1;
          return {turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED'};
        },
        deleteSessions: async ({sessionIds}) => ({results: sessionIds.map((sessionId) => ({sessionId, error: ''}))}),
        interactionsFor: (id) => ({interactions: [], version: 0, error: '', id}),
        close: () => {}
      };
      first = await createExecutionServer({home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
      second = await createExecutionServer({home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
      const tokens = [];
      for (const server of [first, second]) {
        const page = await request(server.port, {path: '/'});
        tokens.push(page.body.match(/window\.__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1]);
      }
      const headersFor = (index) => ({[TOKEN_HEADER]: tokens[index], 'content-type': 'application/json'});

      // Concurrent state reads across both pages with an etag round-trip.
      const statePath = '/api/execution/state?conversation=conv-a';
      const initial = await request(first.port, {path: statePath, headers: headersFor(0)});
      assert(initial.status === 200, `initial state status: ${initial.status}`);
      const initialJson = JSON.parse(initial.body);
      assert(initialJson.ok === true && initialJson.etag, 'initial state has an etag');
      const stateReads = await Promise.all(
        Array.from({length: 12}, (_, index) =>
          request([first, second][index % 2].port, {
            path: `${statePath}&etag=${initialJson.etag}`,
            headers: headersFor(index % 2)
          })
        )
      );
      for (const response of stateReads) {
        assert(response.status === 200, `concurrent state read status: ${response.status}`);
        const payload = JSON.parse(response.body);
        assert(payload.ok === true, `concurrent state read body: ${response.body.slice(0, 120)}`);
      }

      // Mix queue edit/cancel/reorder/send-now/interrupt/message actions from
      // both pages at once: unique ids must reach the host exactly once.
      const jobs = [];
      const sessions = ['conv-a', 'conv-b'];
      for (let index = 0; index < 8; index += 1) {
        const session = sessions[index % 2];
        const pageIndex = index % 2;
        jobs.push(
          request([first, second][pageIndex].port, {
            method: 'POST',
            path: '/api/execution/queue/edit',
            headers: headersFor(pageIndex),
            body: JSON.stringify({conversation: session, turnId: `qt-${index}`, text: `edited-${index}`})
          })
        );
        jobs.push(
          request([first, second][(pageIndex + 1) % 2].port, {
            method: 'POST',
            path: '/api/execution/queue/cancel',
            headers: headersFor((pageIndex + 1) % 2),
            body: JSON.stringify({conversation: session, turnId: `qt-${index}`})
          })
        );
        jobs.push(
          request([first, second][pageIndex].port, {
            method: 'POST',
            path: '/api/execution/queue/reorder',
            headers: headersFor(pageIndex),
            body: JSON.stringify({conversation: session, turnIds: [`qt-${index}`, `qt-${index + 100}`]})
          })
        );
        jobs.push(
          request([first, second][pageIndex].port, {
            method: 'POST',
            path: '/api/execution/queue/send-now',
            headers: headersFor(pageIndex),
            body: JSON.stringify({conversation: session, turnId: `qt-${index}`})
          })
        );
      }
      for (let index = 0; index < 4; index += 1) {
        const pageIndex = index % 2;
        jobs.push(
          request([first, second][pageIndex].port, {
            method: 'POST',
            path: '/api/execution/interrupt',
            headers: headersFor(pageIndex),
            body: JSON.stringify({conversation: sessions[index % 2], turnId: `turn-${index}`})
          })
        );
      }
      const responses = await Promise.all(jobs);
      for (const response of responses) {
        assert(response.status === 200, `concurrent queue action status: ${response.status} ${response.body.slice(0, 160)}`);
        assert(JSON.parse(response.body).ok === true, `concurrent queue action body: ${response.body.slice(0, 160)}`);
      }
      const counts = {edit: 0, cancel: 0, reorder: 0, sendNow: 0, interrupt: 0};
      for (const call of calls) {
        if (call.kind === 'queue-edit') counts.edit += 1;
        if (call.kind === 'queue-cancel') counts.cancel += 1;
        if (call.kind === 'queue-reorder') counts.reorder += 1;
        if (call.kind === 'queue-send-now') counts.sendNow += 1;
        if (call.kind === 'interrupt') counts.interrupt += 1;
      }
      assert(counts.edit === expected.edit && counts.edit === 8, `edit count: ${counts.edit}`);
      assert(counts.cancel === expected.cancel && counts.cancel === 8, `cancel count: ${counts.cancel}`);
      assert(counts.reorder === expected.reorder && counts.reorder === 8, `reorder count: ${counts.reorder}`);
      assert(counts.sendNow === expected.sendNow && counts.sendNow === 8, `sendNow count: ${counts.sendNow}`);
      assert(counts.interrupt === 4, `interrupt count: ${counts.interrupt}`);
      const editsBySession = calls.filter((call) => call.kind === 'queue-edit').map((call) => call.args.sessionId);
      assert(
        editsBySession.filter((id) => id === 'conv-a').length === 4 && editsBySession.filter((id) => id === 'conv-b').length === 4,
        'edit targets stay on their own sessions'
      );

      // A structured 409 (queue already started) is preserved under concurrency.
      queueUpcoming = false;
      const conflict = await request(first.port, {
        method: 'POST',
        path: '/api/execution/queue/edit',
        headers: headersFor(0),
        body: JSON.stringify({conversation: 'conv-a', turnId: 'qt-gone', text: 'late edit'})
      });
      assert(conflict.status === 409, `conflict status: ${conflict.status}`);
      assert(JSON.parse(conflict.body).code === 'not_queued', `conflict code: ${conflict.body}`);

      return {
        status: 'pass',
        samples: [
          {
            name: 'two-pages-concurrent-queue-actions',
            stateReads: stateReads.length,
            queueResponses: responses.length,
            counts,
            conflictStatus: 409
          }
        ],
        untested: [...untestedCommon]
      };
    } finally {
      if (first) await new Promise((resolve) => first.server.close(resolve));
      if (second) await new Promise((resolve) => second.server.close(resolve));
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(home, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
    }
  }
};
