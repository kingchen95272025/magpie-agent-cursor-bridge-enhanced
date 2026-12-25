import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../../../lib/platform.js';
import {cleanDatabase, pruneDatabase} from '../../../control/database.js';
import {createRealEngine, untestedCommon} from './helpers.mjs';
import {textReply} from '../../harness/mock-gateway.mjs';
import {runText} from './helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const BLOB_A = '00'.repeat(31) + '01';
const BLOB_B = '00'.repeat(31) + '02';

const SCHEMA = `
PRAGMA foreign_keys=ON;
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, current_checkpoint_id INTEGER, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id), FOREIGN KEY(conversation_id) REFERENCES conversations(conversation_id));
CREATE TABLE conversation_checkpoints(checkpoint_id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, parent_checkpoint_id INTEGER, state_digest BLOB NOT NULL, created_at_ms INTEGER NOT NULL, UNIQUE(conversation_id, state_digest), FOREIGN KEY(conversation_id) REFERENCES conversations(conversation_id), FOREIGN KEY(parent_checkpoint_id) REFERENCES conversation_checkpoints(checkpoint_id));
CREATE TABLE checkpoint_messages(checkpoint_id INTEGER NOT NULL, ordinal INTEGER NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(checkpoint_id, ordinal), UNIQUE(checkpoint_id, message_id), FOREIGN KEY(checkpoint_id) REFERENCES conversation_checkpoints(checkpoint_id), FOREIGN KEY(conversation_id, message_id) REFERENCES messages(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, base_checkpoint_id INTEGER NOT NULL, head_checkpoint_id INTEGER NOT NULL, parent_run_id TEXT, subagent_kind TEXT, status TEXT NOT NULL, turn_usage_json TEXT NOT NULL DEFAULT 'null', failure_category TEXT, failure_summary TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, cursor_request_id TEXT, FOREIGN KEY(conversation_id) REFERENCES conversations(conversation_id), FOREIGN KEY(base_checkpoint_id) REFERENCES conversation_checkpoints(checkpoint_id), FOREIGN KEY(head_checkpoint_id) REFERENCES conversation_checkpoints(checkpoint_id));
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, base_checkpoint_id INTEGER NOT NULL, assistant_json TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, FOREIGN KEY(run_id) REFERENCES runs(run_id), FOREIGN KEY(base_checkpoint_id) REFERENCES conversation_checkpoints(checkpoint_id));
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, model_call_id TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL, result_content TEXT, result_is_error INTEGER, committed_checkpoint_id INTEGER, completed_at_ms INTEGER, argument_error TEXT, PRIMARY KEY(round_id, call_index), UNIQUE(round_id, call_id), FOREIGN KEY(round_id) REFERENCES tool_rounds(round_id), FOREIGN KEY(committed_checkpoint_id) REFERENCES conversation_checkpoints(checkpoint_id));
CREATE TABLE blobs(blob_id BLOB PRIMARY KEY, data BLOB NOT NULL, created_at_ms INTEGER NOT NULL);
CREATE TABLE blob_edges(parent_blob_id BLOB NOT NULL, child_blob_id BLOB NOT NULL, field_name TEXT NOT NULL, PRIMARY KEY(parent_blob_id, child_blob_id, field_name), FOREIGN KEY(parent_blob_id) REFERENCES blobs(blob_id), FOREIGN KEY(child_blob_id) REFERENCES blobs(blob_id));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, provider_call_index INTEGER NOT NULL DEFAULT 0, model_id TEXT NOT NULL DEFAULT '', display_name TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, duration_ms INTEGER, http_status INTEGER, error_kind TEXT, error_message TEXT);
CREATE TABLE llm_call_requests(call_id TEXT PRIMARY KEY, headers_json TEXT NOT NULL, body_json TEXT NOT NULL, byte_count INTEGER NOT NULL, FOREIGN KEY(call_id) REFERENCES llm_calls(call_id) ON DELETE CASCADE);
CREATE TABLE cursor_run_traces(request_id TEXT PRIMARY KEY, status TEXT NOT NULL, received_at_ms INTEGER NOT NULL);
CREATE TABLE cursor_run_trace_artifacts(request_id TEXT NOT NULL, seq INTEGER NOT NULL, artifact_type TEXT NOT NULL, source TEXT NOT NULL, blob_id BLOB NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, PRIMARY KEY(request_id, seq), FOREIGN KEY(request_id) REFERENCES cursor_run_traces(request_id) ON DELETE CASCADE, FOREIGN KEY(blob_id) REFERENCES blobs(blob_id));
CREATE TABLE model_configs(model_hash TEXT PRIMARY KEY, api_key TEXT NOT NULL);
CREATE TABLE service_settings(setting_key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
`;

function sqliteInput(dbPath, sql) {
  // Wait for short prune transactions instead of failing with SQLITE_BUSY
  // when the concurrent writer and the cleanup overlap.
  execFileSync('sqlite3', ['-cmd', '.timeout 10000', dbPath], {input: sql, encoding: 'utf8'});
}

function queryJson(dbPath, statement) {
  const output = execFileSync('sqlite3', ['-json', '-readonly', '-cmd', '.timeout 10000', dbPath, statement], {encoding: 'utf8'}).trim();
  return output ? JSON.parse(output) : [];
}

function seedDatabase(dbPath) {
  const now = Date.now();
  const day = 86400000;
  const old = now - 10 * day;
  const boundaryOld = now - 5 * day - 3600000;
  const boundaryNew = now - 5 * day + 3600000;
  sqliteInput(
    dbPath,
    `${SCHEMA}
INSERT INTO conversations VALUES ('conv-old', 1, 'run-old', ${old});
INSERT INTO conversations VALUES ('conv-live', 2, 'run-new', ${now});
INSERT INTO conversations VALUES ('conv-boundary-old', 3, 'run-boundary-old', ${boundaryOld});
INSERT INTO conversations VALUES ('conv-boundary-new', 4, 'run-boundary-new', ${boundaryNew});
INSERT INTO messages VALUES ('conv-old', 'msg-old-1', 'user', 'prompt', '{"text":"old one"}', NULL, ${old});
INSERT INTO messages VALUES ('conv-old', 'msg-old-2', 'assistant', 'assistant', '{"text":"old two"}', NULL, ${old});
INSERT INTO messages VALUES ('conv-live', 'msg-new-1', 'user', 'prompt', '{"text":"new"}', NULL, ${now});
INSERT INTO messages VALUES ('conv-boundary-old', 'msg-bo', 'user', 'prompt', '{"text":"boundary old"}', NULL, ${boundaryOld});
INSERT INTO messages VALUES ('conv-boundary-new', 'msg-bn', 'user', 'prompt', '{"text":"boundary new"}', NULL, ${boundaryNew});
INSERT INTO conversation_checkpoints(conversation_id, parent_checkpoint_id, state_digest, created_at_ms) VALUES ('conv-old', NULL, X'${BLOB_A}', ${old});
INSERT INTO conversation_checkpoints(conversation_id, parent_checkpoint_id, state_digest, created_at_ms) VALUES ('conv-live', NULL, randomblob(32), ${now});
INSERT INTO conversation_checkpoints(conversation_id, parent_checkpoint_id, state_digest, created_at_ms) VALUES ('conv-boundary-old', NULL, randomblob(32), ${boundaryOld});
INSERT INTO conversation_checkpoints(conversation_id, parent_checkpoint_id, state_digest, created_at_ms) VALUES ('conv-boundary-new', NULL, randomblob(32), ${boundaryNew});
INSERT INTO checkpoint_messages VALUES (1, 0, 'conv-old', 'msg-old-1');
INSERT INTO checkpoint_messages VALUES (1, 1, 'conv-old', 'msg-old-2');
INSERT INTO checkpoint_messages VALUES (2, 0, 'conv-live', 'msg-new-1');
INSERT INTO checkpoint_messages VALUES (3, 0, 'conv-boundary-old', 'msg-bo');
INSERT INTO checkpoint_messages VALUES (4, 0, 'conv-boundary-new', 'msg-bn');
INSERT INTO runs(run_id, conversation_id, base_checkpoint_id, head_checkpoint_id, status, created_at_ms, updated_at_ms) VALUES ('run-old', 'conv-old', 1, 1, 'completed', ${old}, ${old});
INSERT INTO runs(run_id, conversation_id, base_checkpoint_id, head_checkpoint_id, status, created_at_ms, updated_at_ms) VALUES ('run-new', 'conv-live', 2, 2, 'completed', ${now}, ${now});
INSERT INTO runs(run_id, conversation_id, base_checkpoint_id, head_checkpoint_id, status, created_at_ms, updated_at_ms) VALUES ('run-boundary-old', 'conv-boundary-old', 3, 3, 'completed', ${boundaryOld}, ${boundaryOld});
INSERT INTO runs(run_id, conversation_id, base_checkpoint_id, head_checkpoint_id, status, created_at_ms, updated_at_ms) VALUES ('run-boundary-new', 'conv-boundary-new', 4, 4, 'completed', ${boundaryNew}, ${boundaryNew});
INSERT INTO tool_rounds VALUES ('round-old', 'run-old', 1, '{"text":"round"}', 'settled', ${old}, ${old});
INSERT INTO tool_round_calls(round_id, call_index, call_id, model_call_id, arguments_json, status, result_content, committed_checkpoint_id) VALUES ('round-old', 0, 'call-old', 'model-old', '{}', 'completed', 'result-old', 1);
INSERT INTO blobs VALUES (X'${BLOB_A}', 'shared content', ${old});
INSERT INTO blobs VALUES (X'${BLOB_B}', 'child content', ${now});
INSERT INTO blob_edges VALUES (X'${BLOB_A}', X'${BLOB_B}', 'root.child');
INSERT INTO llm_calls(call_id, run_id, conversation_id, model_id, display_name, status, created_at_ms, duration_ms, http_status) VALUES ('call-old', 'run-old', 'conv-old', 'group/opus', 'Opus', 'completed', ${old}, 1200, 200);
INSERT INTO llm_calls(call_id, run_id, conversation_id, model_id, display_name, status, created_at_ms, duration_ms, http_status) VALUES ('call-new', 'run-new', 'conv-live', 'group/sonnet', 'Sonnet', 'completed', ${now}, 800, 200);
INSERT INTO llm_call_requests VALUES ('call-old', '{}', '{}', 128);
INSERT INTO cursor_run_traces VALUES ('trace-1', 'completed', ${now});
INSERT INTO cursor_run_trace_artifacts VALUES ('trace-1', 0, 'request', 'cursor_client', X'${BLOB_B}', '{}', ${now});
INSERT INTO model_configs VALUES ('model', 'secret-api-key');
INSERT INTO service_settings VALUES ('setting', '{"value":1}');
`
  );
}

function integrity(dbPath) {
  const quick = queryJson(dbPath, 'PRAGMA quick_check').map((row) => Object.values(row)[0]);
  const foreignKeys = queryJson(dbPath, 'PRAGMA foreign_key_check');
  return {quick: quick[0], foreignKeyViolations: foreignKeys.length};
}

function seedBulkTraces(dbPath, rows = 30000) {
  const old = Date.now() - 20 * 86400000;
  sqliteInput(
    dbPath,
    `WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < ${rows})
     INSERT INTO llm_calls(call_id, run_id, conversation_id, status, created_at_ms)
     SELECT 'bulk-call-' || x, 'run-new', 'conv-live', 'completed', ${old} FROM cnt;`
  );
}

function runRetentionWorker(targetRoot, {killAfterMs = 0} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repoRoot, 'bridge.js'), 'retain', targetRoot, '7', '5'], {
      env: {...process.env, CURSOR_BRIDGE_ROOT: targetRoot},
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    if (killAfterMs > 0) {
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          killed = true;
          child.kill('SIGKILL');
        }
      }, killAfterMs);
    }
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({code, signal, stdout, stderr, killed}));
  });
}

// B8 long version: retention boundary + shared attachments, cleanup running
// while the engine keeps writing, a retention worker killed mid-run and
// retried, and lite mode writing nothing to disk.
export default {
  id: 'cleanup-soak',
  title: 'Retention boundary, concurrent writes, killed worker and lite zero-write (B8)',
  async run() {
    const sqlite = platform.current.sqlite3();
    if (!sqlite) return {status: 'skipped', error: 'sqlite3 CLI is not available'};
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-nightly-cleanup-'));
    const samples = [];
    const untested = [...untestedCommon];
    try {
      // ---- 1. boundary + shared attachments ----
      const root = path.join(temp, 'one');
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(dataDir, {recursive: true});
      const dbPath = path.join(dataDir, 'bridge.db');
      seedDatabase(dbPath);
      const cleaned = await cleanDatabase(dbPath, {scope: 'sessions', olderThanDays: 5, vacuum: false});
      assert(cleaned.counts.conversations === 2, `boundary cleanup conversations: ${cleaned.counts.conversations}`);
      const remaining = queryJson(dbPath, 'SELECT conversation_id FROM conversations ORDER BY conversation_id').map((row) => row.conversation_id);
      assert(
        JSON.stringify(remaining) === JSON.stringify(['conv-boundary-new', 'conv-live']),
        `retention boundary kept wrong conversations: ${JSON.stringify(remaining)}`
      );
      const blobs = Number(queryJson(dbPath, 'SELECT COUNT(*) AS n FROM blobs')[0].n);
      const edges = Number(queryJson(dbPath, 'SELECT COUNT(*) AS n FROM blob_edges')[0].n);
      assert(blobs === 2 && edges === 1, `shared blobs and edges kept: blobs=${blobs} edges=${edges}`);
      assert(integrity(dbPath).quick === 'ok', 'integrity after boundary cleanup');
      assert(integrity(dbPath).foreignKeyViolations === 0, 'foreign keys after boundary cleanup');
      samples.push({name: 'boundary-and-shared-blobs', removedConversations: 2, remaining, blobs, edges});

      // ---- 2. cleanup interleaved with concurrent writes ----
      let writing = true;
      let written = 0;
      const writer = (async () => {
        while (writing) {
          const stamp = Date.now();
          sqliteInput(
            dbPath,
            `INSERT INTO llm_calls(call_id, run_id, conversation_id, status, created_at_ms) VALUES ('live-${stamp}-${written}', 'run-new', 'conv-live', 'completed', ${stamp});
             INSERT INTO messages(conversation_id, message_id, role, origin, payload_json, created_at_ms) VALUES ('conv-live', 'live-msg-${written}', 'assistant', 'assistant', '{"text":"live"}', ${stamp});`
          );
          written += 1;
          await new Promise((resolve) => setTimeout(resolve, 8));
        }
      })();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const pruned = await pruneDatabase(dbPath, {tracesDays: 7, sessionsDays: 0, busyTimeout: 15000});
      await new Promise((resolve) => setTimeout(resolve, 60));
      writing = false;
      await writer;
      assert(pruned.error === null, `prune error during concurrent writes: ${pruned.error}`);
      assert(pruned.calls >= 1, `old calls pruned while writing: ${pruned.calls}`);
      const oldCallLeft = Number(queryJson(dbPath, "SELECT COUNT(*) AS n FROM llm_calls WHERE call_id = 'call-old'")[0].n);
      assert(oldCallLeft === 0, `the expired call was pruned: ${oldCallLeft}`);
      const liveCount = Number(queryJson(dbPath, "SELECT COUNT(*) AS n FROM llm_calls WHERE call_id LIKE 'live-%'")[0].n);
      assert(liveCount > 0, `concurrent writes survived: ${liveCount}`);
      const liveIntegrity = integrity(dbPath);
      assert(liveIntegrity.quick === 'ok' && liveIntegrity.foreignKeyViolations === 0, `integrity after concurrent cleanup: ${JSON.stringify(liveIntegrity)}`);
      samples.push({name: 'cleanup-during-writes', prunedCalls: pruned.calls, liveRowsKept: liveCount, written});

      // ---- 3. retention worker killed mid-run, then retried ----
      const workerRoot = path.join(temp, 'worker');
      const workerData = path.join(workerRoot, 'data');
      fs.mkdirSync(workerData, {recursive: true});
      const workerDb = path.join(workerData, 'bridge.db');
      seedDatabase(workerDb);
      seedBulkTraces(workerDb, 30000);
      const firstAttempt = await runRetentionWorker(workerRoot, {killAfterMs: 25});
      const killedMidRun = firstAttempt.killed;
      const beforeRetryBulk = Number(queryJson(workerDb, "SELECT COUNT(*) AS n FROM llm_calls WHERE call_id LIKE 'bulk-call-%'")[0].n);
      const retry = await runRetentionWorker(workerRoot);
      assert(retry.code === 0, `retention worker retry exit: ${retry.code} ${retry.stderr.slice(-300)}`);
      const result = JSON.parse(retry.stdout);
      assert(result.error === null, `retention result error: ${result.error}`);
      assert(result.calls >= 1, `bounded retention batches pruned: ${result.calls}`);
      assert(result.sessions >= 2, `old sessions pruned: ${result.sessions}`);
      const afterRetryBulk = Number(queryJson(workerDb, "SELECT COUNT(*) AS n FROM llm_calls WHERE call_id LIKE 'bulk-call-%'")[0].n);
      assert(
        afterRetryBulk < beforeRetryBulk,
        `retry after the killed worker keeps pruning: before=${beforeRetryBulk} after=${afterRetryBulk}`
      );
      const afterRetry = integrity(workerDb);
      assert(afterRetry.quick === 'ok' && afterRetry.foreignKeyViolations === 0, `integrity after killed worker retry: ${JSON.stringify(afterRetry)}`);
      const oldLeft = Number(queryJson(workerDb, "SELECT COUNT(*) AS n FROM conversations WHERE conversation_id IN ('conv-old','conv-boundary-old')")[0].n);
      assert(oldLeft === 0, `old conversations removed after retry: ${oldLeft}`);
      const keepLeft = Number(queryJson(workerDb, "SELECT COUNT(*) AS n FROM conversations WHERE conversation_id = 'conv-live'")[0].n);
      assert(keepLeft === 1, 'recent conversation kept after retry');
      samples.push({
        name: 'killed-worker-retried',
        killedMidRun,
        firstAttemptExit: {code: firstAttempt.code, signal: firstAttempt.signal},
        bulkBeforeRetry: beforeRetryBulk,
        bulkAfterRetry: afterRetryBulk,
        retryCalls: result.calls,
        retrySessions: result.sessions,
        quickCheck: afterRetry.quick
      });

      // ---- 4. lite mode writes nothing to disk ----
      const real = await createRealEngine({
        env: {CURSOR_BRIDGE_RUN_MODE: 'lite'},
        responses: [textReply('lite ok')]
      });
      if (!real) {
        untested.push('Lite-mode zero-write check skipped: no engine binary available.');
      } else {
        try {
          // Baseline after startup: the engine unpacks its bundled plugin
          // assets once; a lite run afterwards must not add or grow any file.
          const snapshot = () => {
            const entries = {};
            const walk = (directory) => {
              for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
                const full = path.join(directory, entry.name);
                if (entry.isDirectory()) walk(full);
                else entries[path.relative(real.dataDir, full)] = fs.statSync(full).size;
              }
            };
            walk(real.dataDir);
            return entries;
          };
          const before = snapshot();
          const outcome = await runText(real, {
            runId: 'lite-run',
            conversationId: 'lite-conversation',
            text: 'hello lite'
          });
          assert(outcome.text === 'lite ok', `lite run text: ${JSON.stringify(outcome.text)}`);
          assert(!fs.existsSync(path.join(real.dataDir, 'bridge.db')), 'lite mode must not create bridge.db');
          assert(!fs.existsSync(path.join(real.dataDir, 'bridge.db-wal')), 'lite mode must not create a WAL file');
          const after = snapshot();
          const added = Object.keys(after).filter((name) => !(name in before));
          const grown = Object.keys(after).filter((name) => name in before && after[name] !== before[name]);
          assert(added.length === 0, `lite run added files: ${added.join(', ')}`);
          assert(grown.length === 0, `lite run grew files: ${grown.join(', ')}`);
          samples.push({name: 'lite-zero-write', text: outcome.text, baselineFiles: Object.keys(before).length, added, grown});
        } finally {
          await real.cleanup();
        }
      }

      return {status: 'pass', samples, untested};
    } finally {
      fs.rmSync(temp, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
    }
  }
};
