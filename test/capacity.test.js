import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import platform from '../lib/platform.js';
import {
  capacitySummaryLine,
  MB,
  pruneCapacity,
  pruneDiagnostics,
  pruneTempDumps,
  trimLogFile
} from '../lib/capacity.js';
import {pruneDatabase} from '../control/database.js';

const SQLITE = platform.current.sqlite3();

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-capacity-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true, maxRetries: 6, retryDelay: 50}));
  return directory;
}

test('trimLogFile copy-truncates the newest bytes and keeps a rotated copy', (t) => {
  const directory = tempDir(t);
  const file = path.join(directory, 'supervisor.log');
  fs.writeFileSync(file, 'header line\n' + 'a'.repeat(700) + '\n' + 'tail-line\n');
  const result = trimLogFile(file, 120);
  assert.equal(result.trimmed, true);
  assert.equal(fs.statSync(file).size, 0, 'the original inode is truncated in place');
  const rotated = fs.readFileSync(`${file}.1`, 'utf8');
  assert.match(rotated, /tail-line/);
  assert.equal(rotated.length, result.keptBytes);
  assert.ok(!rotated.startsWith('header'), 'a partial first line is dropped');
  const small = path.join(directory, 'small.log');
  fs.writeFileSync(small, 'tiny');
  assert.equal(trimLogFile(small, MB).trimmed, false);
  assert.equal(trimLogFile(path.join(directory, 'missing.log'), MB).trimmed, false);
});

test('pruneDiagnostics keeps the newest bundles within count and byte budgets', (t) => {
  const directory = tempDir(t);
  const files = ['diagnostics-1.json', 'run-a-1.json', 'diagnostics-2.json', 'run-b-2.json', 'diagnostics-3.json'];
  files.forEach((name, index) => {
    const full = path.join(directory, name);
    fs.writeFileSync(full, 'x'.repeat(400));
    const stamp = new Date(1000000 + index * 1000);
    fs.utimesSync(full, stamp, stamp);
  });
  fs.writeFileSync(path.join(directory, 'other.json'), 'keep');
  const byCount = pruneDiagnostics(directory, {keep: 2, maxBytes: 10 * MB});
  assert.equal(byCount.deleted, 3);
  assert.deepEqual(byCount.removed.sort(), ['diagnostics-1.json', 'diagnostics-2.json', 'run-a-1.json']);
  assert.equal(fs.existsSync(path.join(directory, 'other.json')), true, 'unrelated files are untouched');
  const byBytes = pruneDiagnostics(directory, {keep: 10, maxBytes: 500});
  assert.equal(byBytes.deleted, 1, 'byte budget removes the old bundle next to the large newest');
  assert.equal(byBytes.kept, 1);
  assert.equal(byBytes.keptBytes, 400);

  const single = tempDir(t);
  fs.writeFileSync(path.join(single, 'diagnostics-big.json'), 'y'.repeat(2000));
  const stays = pruneDiagnostics(single, {keep: 1, maxBytes: 100});
  assert.equal(stays.deleted, 0, 'the newest bundle is always kept');
  assert.equal(stays.kept, 1);
});

test('pruneTempDumps bounds protocol dumps by age, count and bytes', (t) => {
  const directory = tempDir(t);
  const now = Date.now();
  for (let index = 0; index < 5; index += 1) {
    const file = path.join(directory, `bidi-dump-${index}.bin`);
    fs.writeFileSync(file, 'z'.repeat(100));
    const stamp = new Date(now - (index === 4 ? 10 * 86400000 : index * 1000));
    fs.utimesSync(file, stamp, stamp);
  }
  fs.writeFileSync(path.join(directory, 'bidi-dump-legacy.hex'), 'keep');
  const byAge = pruneTempDumps({tmpDir: directory, maxFiles: 10, maxBytes: MB, maxAgeDays: 7, now});
  assert.equal(byAge.deleted, 1);
  assert.deepEqual(byAge.removed, ['bidi-dump-4.bin']);
  const byCount = pruneTempDumps({tmpDir: directory, maxFiles: 2, maxBytes: MB, maxAgeDays: 7, now});
  assert.equal(byCount.kept, 2);
  assert.equal(byCount.deleted, 2);
  const byBytes = pruneTempDumps({tmpDir: directory, maxFiles: 10, maxBytes: 150, maxAgeDays: 7, now});
  assert.equal(byBytes.kept, 1);
  assert.equal(byBytes.deleted, 1);
  assert.equal(fs.existsSync(path.join(directory, 'bidi-dump-legacy.hex')), true);
});

test('pruneCapacity trims logs, diagnostics and temp dumps in one pass', (t) => {
  const root = tempDir(t);
  const tmp = tempDir(t);
  fs.mkdirSync(path.join(root, 'data', 'diagnostics'), {recursive: true});
  fs.writeFileSync(path.join(root, 'supervisor.log'), 's'.repeat(2 * MB + 10));
  fs.writeFileSync(path.join(root, 'supervisor-error.log'), 'e'.repeat(100));
  fs.writeFileSync(path.join(root, 'execution-service.log'), 'x'.repeat(2 * MB + 10));
  for (let index = 0; index < 4; index += 1) {
    fs.writeFileSync(path.join(root, 'data', 'diagnostics', `diagnostics-${index}.json`), 'd'.repeat(600));
  }
  fs.writeFileSync(path.join(tmp, 'bidi-dump-9.bin'), 'b'.repeat(100));
  const summary = pruneCapacity({
    root,
    tmpDir: tmp,
    settings: {logsMaxMB: 1, diagnosticsKeep: 2, diagnosticsMaxMB: 10}
  });
  assert.equal(summary.logs.length, 2);
  assert.equal(fs.statSync(path.join(root, 'supervisor.log')).size, 0);
  assert.ok(fs.statSync(path.join(root, 'supervisor.log.1')).size <= MB);
  assert.equal(summary.diagnostics.kept, 2);
  assert.equal(summary.diagnostics.deleted, 2);
  assert.equal(summary.tempDumps.kept, 1);
  assert.ok(summary.freedBytes > 2 * MB);
  assert.match(capacitySummaryLine(summary), /capacity pruned/);
  assert.equal(capacitySummaryLine({freedBytes: 0}), '');
});

function seedDatabase(dbPath) {
  const sql = `
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, payload TEXT);
CREATE TABLE conversation_checkpoints(conversation_id TEXT NOT NULL, checkpoint_id INTEGER);
CREATE TABLE checkpoint_messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL);
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_id TEXT);
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, payload TEXT);
CREATE TABLE llm_call_requests(call_id TEXT PRIMARY KEY, payload TEXT);
CREATE TABLE llm_call_response_chunks(call_id TEXT, seq INTEGER);
CREATE TABLE cursor_run_traces(request_id TEXT PRIMARY KEY, received_at_ms INTEGER NOT NULL, payload TEXT);
CREATE TABLE cursor_run_trace_artifacts(request_id TEXT NOT NULL, seq INTEGER);
`;
  execFileSync(SQLITE, [dbPath], {input: sql});
  const pad = 'p'.repeat(1024);
  const statements = [];
  for (let index = 0; index < 1600; index += 1) {
    statements.push(`INSERT INTO llm_calls VALUES ('call-${index}', 1, '${pad}');`);
    statements.push(`INSERT INTO llm_call_requests VALUES ('call-${index}', '${pad}');`);
  }
  for (let index = 0; index < 50; index += 1) {
    const id = `conv-${String(index).padStart(2, '0')}`;
    statements.push(`INSERT INTO conversations VALUES ('${id}', ${1000 + index});`);
    for (let extra = 0; extra < 4; extra += 1) {
      statements.push(`INSERT INTO messages VALUES ('${id}', 'msg-${index}-${extra}', '${pad}');`);
    }
  }
  execFileSync(SQLITE, [dbPath], {input: statements.join('\n')});
}

test('pruneDatabase drains traces first then the oldest sessions up to the soft limit', {skip: !SQLITE}, async (t) => {
  const directory = tempDir(t);
  const dbPath = path.join(directory, 'bridge.db');
  seedDatabase(dbPath);
  const unused = await pruneDatabase(dbPath, {tracesDays: 0, sessionsDays: 0, softLimitMB: 0});
  assert.equal(unused.softLimit, null, '0 disables the soft limit');
  const calls = Number(execFileSync(SQLITE, ['-json', dbPath, 'SELECT COUNT(*) AS n FROM llm_calls;'], {encoding: 'utf8'}).match(/"n":(\d+)/)[1]);
  assert.equal(calls, 1600);

  const result = await pruneDatabase(dbPath, {tracesDays: 0, sessionsDays: 0, softLimitMB: 1, check: true});
  assert.equal(result.error, null);
  assert.equal(result.softLimit?.enforced, true);
  assert.ok(result.softLimit.callsRemoved > 0, 'traces are drained first');
  assert.ok(result.softLimit.beforeBytes > result.softLimit.afterBytes);
  assert.ok(result.softLimit.afterBytes <= 1 * MB || result.softLimit.sessionsRemoved > 0);
  const tracesLeft = Number(JSON.parse(execFileSync(SQLITE, ['-json', dbPath, 'SELECT COUNT(*) AS n FROM llm_calls;'], {encoding: 'utf8'}))[0].n);
  if (result.softLimit.sessionsRemoved > 0) {
    assert.equal(tracesLeft, 0, 'sessions are only removed after every trace is gone');
  } else {
    assert.ok(result.softLimit.afterBytes <= 1 * MB, 'the budget is met by traces alone');
  }
  const conversations = JSON.parse(execFileSync(SQLITE, ['-json', dbPath, 'SELECT conversation_id FROM conversations ORDER BY updated_at_ms;'], {encoding: 'utf8'}));
  assert.ok(conversations.length >= 1, 'the newest conversation survives');
  assert.equal(conversations[conversations.length - 1].conversation_id, 'conv-49');
  if (result.softLimit.sessionsRemoved > 0) {
    assert.equal(conversations.length, 50 - result.softLimit.sessionsRemoved, 'only the oldest sessions are removed');
    assert.equal(conversations[0].conversation_id, `conv-${String(result.softLimit.sessionsRemoved).padStart(2, '0')}`);
  }
  assert.equal(result.check, 'ok');
});
