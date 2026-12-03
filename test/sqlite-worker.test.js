import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseWorkerRequest, executeWorkerRequest} from '../control/sqlite-worker.js';
import {sqlite} from '../control/database.js';
import platform from '../lib/platform.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const worker = path.join(repoRoot, 'control', 'sqlite-worker.js');
const BUN_ONLY = process.versions.bun ? false : '需要 Bun 运行时';

function runWorker(request) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({code, stdout, stderr}));
    child.stdin.end(JSON.stringify(request));
  });
}

test('worker request parser validates and defaults the stdin contract', () => {
  assert.deepEqual(parseWorkerRequest(JSON.stringify({dbPath: '/tmp/x.db', sql: 'SELECT 1;'})), {
    dbPath: '/tmp/x.db',
    sql: 'SELECT 1;',
    readonly: false,
    json: false,
    busyTimeout: 0,
    queryOnly: false
  });
  assert.deepEqual(parseWorkerRequest(JSON.stringify({
    dbPath: '/tmp/x.db', sql: '', readonly: true, json: true, busyTimeout: 25.9, queryOnly: true
  })), {
    dbPath: '/tmp/x.db',
    sql: '',
    readonly: true,
    json: true,
    busyTimeout: 25,
    queryOnly: true
  });
  assert.throws(() => parseWorkerRequest('not json'), /合法 JSON/);
  assert.throws(() => parseWorkerRequest('[]'), /JSON 对象/);
  assert.throws(() => parseWorkerRequest('{}'), /缺少 dbPath/);
  assert.throws(() => parseWorkerRequest(JSON.stringify({dbPath: '/tmp/x.db'})), /缺少 sql/);
});

test('worker applies pragmas and serializes only the closing SELECT', () => {
  const seen = {};
  class FakeDatabase {
    constructor(file, options) {
      seen.file = file;
      seen.options = options;
      seen.executed = [];
      seen.queries = [];
      seen.closed = false;
    }
    exec(statement) { seen.executed.push(statement); }
    query(statement) {
      seen.queries.push(statement);
      return {all: () => [{statement}]};
    }
    close() { seen.closed = true; }
  }
  const output = executeWorkerRequest({
    dbPath: '/tmp/fake.db',
    sql: 'PRAGMA busy_timeout = 5; CREATE TABLE t(x); INSERT INTO t VALUES (1); SELECT 7 AS n;',
    readonly: false,
    json: true,
    busyTimeout: 5,
    queryOnly: true
  }, FakeDatabase);
  assert.deepEqual(JSON.parse(output), [{statement: 'SELECT 7 AS n'}]);
  assert.equal(seen.file, '/tmp/fake.db');
  assert.deepEqual(seen.options, {readonly: false, create: true});
  assert.deepEqual(seen.executed, [
    'PRAGMA busy_timeout = 5',
    'PRAGMA query_only = ON',
    'CREATE TABLE t(x)',
    'INSERT INTO t VALUES (1)'
  ]);
  assert.deepEqual(seen.queries, ['PRAGMA busy_timeout = 5', 'SELECT 7 AS n']);
  assert.equal(seen.closed, true);
});

test('worker returns an empty string without json and closes after a failure', () => {
  let instance;
  class FakeDatabase {
    constructor() { instance = this; this.closed = false; }
    exec() {}
    query() { return {all: () => []}; }
    close() { this.closed = true; }
  }
  const empty = executeWorkerRequest({
    dbPath: '/tmp/fake.db', sql: 'SELECT 1;', readonly: true, json: false, busyTimeout: 0, queryOnly: false
  }, FakeDatabase);
  assert.equal(empty, '');
  assert.equal(instance.closed, true);

  class BrokenDatabase extends FakeDatabase {
    query() { throw new Error('query failed'); }
  }
  assert.throws(() => executeWorkerRequest({
    dbPath: '/tmp/fake.db', sql: 'SELECT 1;', readonly: false, json: true, busyTimeout: 0, queryOnly: false
  }, BrokenDatabase), /query failed/);
  assert.equal(instance.closed, true);
});

test('worker reports an unavailable bun:sqlite runtime on Node', {skip: process.versions.bun ? 'Bun 运行时由下一项覆盖' : false}, async () => {
  // Bun's node:test compatibility does not honor the skip option; return
  // explicitly so the same file passes under both runners.
  if (process.versions.bun) return;
  const result = await runWorker({dbPath: '/tmp/missing.db', sql: 'SELECT 1;', json: true});
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /bun:sqlite/);
});

test('worker round-trips SQL on a real Bun runtime', {skip: BUN_ONLY}, async (t) => {
  if (!process.versions.bun) return;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-worker-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const dbPath = path.join(home, 'worker.db');
  const created = await runWorker({
    dbPath,
    sql: 'CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (42); SELECT x FROM t;',
    json: true,
    busyTimeout: 1000
  });
  assert.equal(created.code, 0, created.stderr);
  assert.deepEqual(JSON.parse(created.stdout), [{x: 42}]);

  // A read-only worker keeps the same refusal the sqlite3 branch produces, so
  // sqlite()'s fallback and error matching stay unchanged.
  const denied = await runWorker({dbPath, sql: 'INSERT INTO t VALUES (1);', readonly: true, json: true});
  assert.notEqual(denied.code, 0);
  assert.match(denied.stderr, /readonly/i);
});

test('sqlite() delegates to the worker when no sqlite3 binary exists', {skip: BUN_ONLY}, async (t) => {
  if (!process.versions.bun) return;
  const original = platform.current.sqlite3;
  platform.current.sqlite3 = () => null;
  t.after(() => { platform.current.sqlite3 = original; });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-fallback-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const dbPath = path.join(home, 'fallback.db');
  const created = await sqlite(dbPath, 'CREATE TABLE t(x); INSERT INTO t VALUES (7); SELECT x FROM t;', {json: true});
  assert.deepEqual(JSON.parse(created), [{x: 7}]);
  const count = JSON.parse(await sqlite(dbPath, 'SELECT COUNT(*) AS n FROM t;', {readonly: true, json: true}));
  assert.equal(count[0].n, 1);
  await assert.rejects(
    () => sqlite(dbPath, 'INSERT INTO t VALUES (8);', {readonly: true}),
    /readonly|attempt to write/i
  );
});
