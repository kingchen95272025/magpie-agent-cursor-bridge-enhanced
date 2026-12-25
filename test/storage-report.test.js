import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {previewCleanup, readOccupancy, cleanDatabase} from '../control/database.js';
import {createControlServer} from '../control/server.js';
import {version} from '../version.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platform.current.sqlite3();
const SKIP = SQLITE ? false : '需要 sqlite3 可执行文件';

function tempPath(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 6, retryDelay: 50}));
  return dir;
}

const DAY = 86400000;

function seedDatabase(t) {
  const root = tempPath(t, 'cursor-bridge-preview-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, {recursive: true});
  const dbPath = path.join(dataDir, 'bridge.db');
  const now = Date.now();
  const old = now - 10 * DAY;
  const schema = `
PRAGMA foreign_keys=ON;
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE conversation_checkpoints(checkpoint_id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
CREATE TABLE checkpoint_messages(checkpoint_id INTEGER NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL);
CREATE TABLE input_anchors(conversation_id TEXT NOT NULL, input_id TEXT NOT NULL);
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, base_checkpoint_id INTEGER, head_checkpoint_id INTEGER, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, arguments_json TEXT NOT NULL, result_content TEXT, status TEXT NOT NULL, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT, provider_call_index INTEGER DEFAULT 0, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, request_bytes INTEGER, response_bytes INTEGER NOT NULL DEFAULT 0);
CREATE TABLE llm_call_requests(call_id TEXT PRIMARY KEY, headers_json TEXT NOT NULL DEFAULT '{}', body_json TEXT NOT NULL DEFAULT '{}', byte_count INTEGER NOT NULL);
CREATE TABLE llm_call_response_chunks(call_id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, byte_count INTEGER NOT NULL, PRIMARY KEY(call_id, seq));
CREATE TABLE cursor_run_traces(request_id TEXT PRIMARY KEY, status TEXT NOT NULL, received_at_ms INTEGER NOT NULL, request_bytes INTEGER NOT NULL DEFAULT 0, response_bytes INTEGER NOT NULL DEFAULT 0);
CREATE TABLE cursor_run_trace_artifacts(request_id TEXT NOT NULL, seq INTEGER NOT NULL, artifact_type TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(request_id, seq));
INSERT INTO conversations VALUES ('conv-old', ${old}), ('conv-new', ${now});
INSERT INTO messages VALUES ('conv-old', 'm1', '{"text":"old one"}'), ('conv-old', 'm2', '{"text":"old two"}'), ('conv-new', 'm3', '{"text":"new"}');
INSERT INTO conversation_checkpoints(conversation_id, created_at_ms) VALUES ('conv-old', ${old}), ('conv-new', ${now});
INSERT INTO checkpoint_messages VALUES (1, 'conv-old', 'm1'), (1, 'conv-old', 'm2'), (2, 'conv-new', 'm3');
INSERT INTO input_anchors VALUES ('conv-old', 'in-1');
INSERT INTO runs VALUES ('run-old', 'conv-old', 1, 1, 'completed', ${old}, ${old}), ('run-new', 'conv-new', 2, 2, 'completed', ${now}, ${now});
INSERT INTO tool_rounds VALUES ('round-old', 'run-old', 'settled', ${old}, ${old}), ('round-new', 'run-new', 'settled', ${now}, ${now});
INSERT INTO tool_round_calls VALUES ('round-old', 0, 'call-t-1', 'Shell', '{}', 'ok', 'completed');
INSERT INTO llm_calls VALUES ('call-old', 'run-old', 'conv-old', 0, 'completed', ${old}, 100, 200);
INSERT INTO llm_calls VALUES ('call-new', 'run-new', 'conv-new', 0, 'completed', ${now}, 100, 200);
INSERT INTO llm_call_requests VALUES ('call-old', '{}', '{"messages":[]}', 16);
INSERT INTO llm_call_response_chunks VALUES ('call-old', 0, X'00', 4);
INSERT INTO cursor_run_traces VALUES ('trace-old', 'completed', ${old}, 50, 60), ('trace-new', 'completed', ${now}, 50, 60);
INSERT INTO cursor_run_trace_artifacts VALUES ('trace-old', 0, 'request', '{}');
`;
  execFileSync(SQLITE, [dbPath], {input: schema, encoding: 'utf8'});
  return {root, dbPath, dataDir, now, old};
}

test('previewCleanup counts sessions, traces, all and vacuum rows without writing', {skip: SKIP}, async (t) => {
  const {dbPath, now} = seedDatabase(t);
  const before = fs.readFileSync(dbPath);

  const sessions = await previewCleanup(dbPath, {scope: 'sessions', olderThanDays: 5, now});
  assert.equal(sessions.exists, true);
  assert.equal(sessions.scope, 'sessions');
  assert.equal(sessions.olderThanDays, 5);
  assert.equal(sessions.vacuum, true);
  assert.equal(sessions.backupRecommended, true);
  assert.equal(sessions.cutoff, now - 5 * DAY);
  assert.deepEqual(sessions.willDelete, {
    conversations: 1,
    messages: 2,
    conversation_checkpoints: 1,
    checkpoint_messages: 2,
    input_anchors: 1,
    runs: 1,
    tool_rounds: 1,
    tool_round_calls: 1
  });
  assert.equal(sessions.rowsToDelete, 10);

  const recent = await previewCleanup(dbPath, {scope: 'sessions', olderThanDays: 30, now});
  assert.equal(recent.rowsToDelete, 0);

  const traces = await previewCleanup(dbPath, {scope: 'traces', olderThanDays: 5, now});
  assert.equal(traces.backupRecommended, false);
  assert.equal(traces.cutoff, null, 'manual traces cleanup drains the whole call log');
  assert.deepEqual(traces.willDelete, {
    llm_calls: 2,
    cursor_run_traces: 2,
    llm_call_requests: 1,
    llm_call_response_chunks: 1,
    cursor_run_trace_artifacts: 1
  });
  assert.equal(traces.rowsToDelete, 7);

  const all = await previewCleanup(dbPath, {scope: 'all', now});
  assert.equal(all.vacuum, true);
  assert.equal(all.rowsToDelete, 23);
  assert.equal(all.willDelete.conversations, 2);
  assert.equal(all.willDelete.llm_calls, 2);
  assert.equal(all.willDelete.blobs, undefined, 'missing tables are skipped');

  const vacuum = await previewCleanup(dbPath, {scope: 'vacuum', now});
  assert.deepEqual(vacuum.willDelete, {});
  assert.equal(vacuum.rowsToDelete, 0);
  assert.equal(vacuum.estimatedReclaimBytes, vacuum.freelistBytes);

  assert.deepEqual(fs.readFileSync(dbPath), before, 'preview must not modify the database');
});

test('previewCleanup validates arguments and estimates a targetBytes budget', {skip: SKIP}, async (t) => {
  const {dbPath, old, now} = seedDatabase(t);

  await assert.rejects(previewCleanup(dbPath, {scope: 'bogus'}), /未知的清理范围/);
  await assert.rejects(previewCleanup(dbPath, {scope: 'sessions', olderThanDays: 0}), /保留天数/);
  await assert.rejects(previewCleanup(dbPath, {scope: 'traces', targetBytes: -1}), /targetBytes/);

  const expectedDays = Math.max(1, Math.ceil((now - Math.floor(old / DAY) * DAY) / DAY));
  const tracesTarget = await previewCleanup(dbPath, {scope: 'traces', targetBytes: 1, now});
  assert.equal(tracesTarget.targetBytes, 1);
  assert.equal(tracesTarget.suggestedOlderThanDays, 0, 'traces cleanup is whole-scope, no day threshold');
  assert.ok(tracesTarget.notes.some((note) => note.includes('清空全部调用日志')));

  const sessionsTarget = await previewCleanup(dbPath, {scope: 'sessions', targetBytes: 1, now});
  assert.equal(sessionsTarget.suggestedOlderThanDays, expectedDays);
  assert.ok(sessionsTarget.notes.some((note) => note.includes('targetBytes')));

  const vacuumTarget = await previewCleanup(dbPath, {scope: 'vacuum', targetBytes: 1, now});
  assert.equal(vacuumTarget.suggestedOlderThanDays, 0);

  const noVacuum = await previewCleanup(dbPath, {scope: 'traces', olderThanDays: 5, vacuum: false, now});
  assert.equal(noVacuum.vacuum, false);
  assert.equal(noVacuum.estimatedReclaimBytes, 0);
  assert.ok(noVacuum.notes.some((note) => note.includes('VACUUM')));

  const missing = await previewCleanup(path.join(path.dirname(dbPath), 'missing.db'), {scope: 'traces'});
  assert.equal(missing.exists, false);
  assert.equal(missing.rowsToDelete, 0);
  assert.ok(missing.notes.length > 0);
});

test('previewCleanup matches the rows a real cleanup removes', {skip: SKIP}, async (t) => {
  const {dbPath: sessionsDb} = seedDatabase(t);
  const sessionsPreview = await previewCleanup(sessionsDb, {scope: 'sessions', olderThanDays: 5});
  const sessionsCleaned = await cleanDatabase(sessionsDb, {scope: 'sessions', olderThanDays: 5, vacuum: false});
  for (const [table, rows] of Object.entries(sessionsPreview.willDelete)) {
    assert.equal(sessionsCleaned.counts[table] || 0, rows, `sessions preview must match the cleaned ${table} rows`);
  }
  assert.equal(sessionsCleaned.counts.conversations, sessionsPreview.willDelete.conversations);
  assert.equal(sessionsCleaned.check, 'ok');

  const {dbPath: tracesDb} = seedDatabase(t);
  const tracesPreview = await previewCleanup(tracesDb, {scope: 'traces', olderThanDays: 5});
  const tracesCleaned = await cleanDatabase(tracesDb, {scope: 'traces', olderThanDays: 5, vacuum: false});
  for (const [table, rows] of Object.entries(tracesPreview.willDelete)) {
    assert.equal(tracesCleaned.counts[table] || 0, rows, `traces preview must match the cleaned ${table} rows`);
  }
  assert.equal(tracesCleaned.check, 'ok');
});

test('readOccupancy reports a file-level breakdown across managed paths', (t) => {
  const root = tempPath(t, 'cursor-bridge-occupancy-');
  const share = tempPath(t, 'cursor-bridge-occupancy-share-');
  const tmp = tempPath(t, 'cursor-bridge-occupancy-tmp-');
  const data = path.join(root, 'data');
  const write = (file, bytes) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, Buffer.alloc(bytes, 0x61));
  };
  const dbPath = path.join(data, 'bridge.db');
  write(dbPath, 100);
  write(`${dbPath}-wal`, 20);
  write(`${dbPath}-shm`, 5);
  write(path.join(root, 'engine.log'), 40);
  write(path.join(root, 'engine.log.1'), 10);
  write(path.join(root, 'supervisor.log'), 7);
  write(path.join(root, 'supervisor-error.log'), 3);
  write(path.join(root, 'execution-service.log'), 9);
  write(path.join(data, 'diagnostics', 'diagnostics-1.json'), 30);
  write(path.join(data, 'backups', 'bridge-1.db'), 25);
  write(path.join(data, 'ca', 'ca.crt'), 8);
  write(path.join(share, 'releases', 'v1', 'file.bin'), 50);
  write(path.join(share, 'engine-cache', 'darwin-arm64', 'engine.bin'), 60);
  write(path.join(tmp, 'bidi-dump-12.bin'), 11);
  write(path.join(tmp, 'unrelated.tmp'), 999);

  const occupancy = readOccupancy({
    root,
    data,
    database: dbPath,
    databaseWal: `${dbPath}-wal`,
    databaseShm: `${dbPath}-shm`,
    engineLog: path.join(root, 'engine.log'),
    supervisorLog: path.join(root, 'supervisor.log'),
    supervisorError: path.join(root, 'supervisor-error.log'),
    share
  }, {tmpDir: tmp});
  const item = (id) => occupancy.items.find((entry) => entry.id === id);

  assert.equal(item('database').bytes, 125);
  assert.equal(item('database').files, 3);
  assert.equal(item('engine-log').bytes, 50);
  assert.equal(item('supervisor-log').bytes, 10);
  assert.equal(item('execution-service-log').bytes, 9);
  assert.equal(item('diagnostics').bytes, 30);
  assert.equal(item('diagnostics').files, 1);
  assert.equal(item('backups').bytes, 25);
  assert.equal(item('ca').bytes, 8);
  assert.equal(item('releases').bytes, 50);
  assert.equal(item('engine-cache').bytes, 60);
  assert.equal(item('temp-dumps').bytes, 11);
  assert.equal(item('temp-dumps').files, 1);
  assert.equal(item('temp-dumps').details[0].name, 'bidi-dump-12.bin');
  assert.equal(occupancy.totalBytes, occupancy.items.reduce((sum, entry) => sum + entry.bytes, 0));
  assert.equal(item('database').cleanup, 'manual');
  assert.equal(item('engine-log').cleanup, 'rotate');
});

function fakeHome(t) {
  const home = tempPath(t, 'cursor-bridge-storage-home-');
  const previous = {};
  for (const key of ['CURSOR_BRIDGE_HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    previous[key] = process.env[key];
  }
  process.env.CURSOR_BRIDGE_HOME = home;
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const root = platform.pathsFor(home).config;
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version, state: 'connected', proxy: 'http://127.0.0.1:58160', backend: 'http://127.0.0.1:53902'
  }));
  return {home, root};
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
    if (body) req.write(body);
    req.end();
  });
}

test('control server reports occupancy on /api/database and previews cleanup', {skip: SKIP}, async (t) => {
  const {root} = fakeHome(t);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, {recursive: true});
  const dbPath = path.join(dataDir, 'bridge.db');
  const now = Date.now();
  const old = now - 10 * DAY;
  execFileSync(SQLITE, [dbPath], {
    encoding: 'utf8',
    input: `CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(conversation_id, message_id));
INSERT INTO conversations VALUES ('conv-old', ${old}), ('conv-new', ${now});
INSERT INTO messages VALUES ('conv-old', 'm1', '{"text":"old"}'), ('conv-new', 'm2', '{"text":"new"}');`
  });
  fs.writeFileSync(path.join(root, 'engine.log'), 'hello\n');

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const database = JSON.parse((await request(port, {path: '/api/database', headers})).body);
  assert.equal(database.ok, true);
  assert.ok(database.database, 'table overview is preserved');
  assert.ok(database.occupancy, 'occupancy is attached');
  const databaseItem = database.occupancy.items.find((entry) => entry.id === 'database');
  assert.ok(databaseItem.bytes > 0);
  assert.ok(databaseItem.details.some((entry) => entry.path.startsWith(root)));

  const preview = await request(port, {path: '/api/database/cleanup/preview?scope=sessions&olderThanDays=5', headers});
  assert.equal(preview.status, 200);
  const previewBody = JSON.parse(preview.body);
  assert.equal(previewBody.ok, true);
  assert.equal(previewBody.preview.willDelete.conversations, 1);
  assert.equal(previewBody.preview.willDelete.messages, 1);

  const badScope = await request(port, {path: '/api/database/cleanup/preview?scope=bogus', headers});
  assert.equal(badScope.status, 400);
  assert.match(JSON.parse(badScope.body).error, /未知的清理范围/);

  const badDays = await request(port, {path: '/api/database/cleanup/preview?scope=sessions&olderThanDays=0', headers});
  assert.equal(badDays.status, 400);
  assert.match(JSON.parse(badDays.body).error, /保留天数/);

  const traces = JSON.parse((await request(port, {path: '/api/database/cleanup/preview?scope=traces', headers})).body);
  assert.equal(traces.ok, true);
  assert.equal(traces.preview.rowsToDelete, 0);
});
