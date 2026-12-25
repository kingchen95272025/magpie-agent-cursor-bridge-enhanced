import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../../../lib/platform.js';
import {cleanDatabase, previewCleanup, pruneDatabase, readOccupancy} from '../../../control/database.js';
import {pruneCapacity} from '../../../lib/capacity.js';
import {textReply} from '../../harness/mock-gateway.mjs';
import {compareMetrics, loadBaseline, writeSuiteReport} from '../baseline.mjs';
import {DISK_LOAD_CONTEXT_WINDOW, runRound} from '../disk-load.mjs';
import {assert, createRealEngine, databaseIntegrity, runText, sqliteJson, untestedCommon} from './helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SQLITE = platform.current.sqlite3();
const MB = 1024 * 1024;

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function occupancyPaths(real) {
  const data = real.dataDir;
  const root = real.isolated.root;
  return {
    root,
    data,
    database: path.join(data, 'bridge.db'),
    databaseWal: path.join(data, 'bridge.db-wal'),
    databaseShm: path.join(data, 'bridge.db-shm'),
    engineLog: path.join(root, 'engine.log'),
    supervisorLog: path.join(root, 'supervisor.log'),
    supervisorError: path.join(root, 'supervisor-error.log'),
    share: real.isolated.share
  };
}

function checkpoint(real) {
  if (!SQLITE) return;
  try {
    execFileSync(SQLITE, [path.join(real.dataDir, 'bridge.db'), 'PRAGMA wal_checkpoint(TRUNCATE);'], {timeout: 15000});
  } catch { /* best effort */ }
}

function snapshot(real) {
  const dbPath = path.join(real.dataDir, 'bridge.db');
  const one = (sql) => (sqliteJson(dbPath, sql)[0] || {});
  const blobs = one('SELECT COUNT(*) AS n, COALESCE(SUM(length(data)), 0) AS bytes FROM blobs');
  const messages = one('SELECT COUNT(*) AS n FROM messages');
  const checkpoints = one('SELECT COUNT(*) AS n FROM conversation_checkpoints');
  const llmCalls = one('SELECT COUNT(*) AS n FROM llm_calls');
  const occupancy = readOccupancy(occupancyPaths(real));
  return {
    dbBytes: fileSize(dbPath),
    walBytes: fileSize(`${dbPath}-wal`),
    blobsBytes: Number(blobs.bytes || 0),
    blobsRows: Number(blobs.n || 0),
    messages: Number(messages.n || 0),
    checkpoints: Number(checkpoints.n || 0),
    llmCalls: Number(llmCalls.n || 0),
    occupancyTotal: occupancy.totalBytes,
    occupancyItems: occupancy.items.map((item) => ({id: item.id, bytes: item.bytes, files: item.files}))
  };
}

function deltas(before, after) {
  const delta = {};
  for (const key of ['dbBytes', 'walBytes', 'blobsBytes', 'blobsRows', 'messages', 'checkpoints', 'llmCalls', 'occupancyTotal']) {
    delta[key] = after[key] - before[key];
  }
  return delta;
}

function projectMetrics(delta, durationMs, keys) {
  const roundsPerHour = durationMs > 0 ? 3600000 / durationMs : 0;
  const mb = (value) => Number((value / MB).toFixed(3));
  const rate = {};
  const projections = {};
  for (const key of keys) {
    rate[`${key}MBPerRound`] = mb(delta[key]);
    projections[key] = {
      hours1: mb(delta[key] * roundsPerHour),
      hours8: mb(delta[key] * roundsPerHour * 8),
      hours24: mb(delta[key] * roundsPerHour * 24)
    };
  }
  return {roundsPerHour: Number(roundsPerHour.toFixed(1)), rate, projections};
}

function walkFiles(base) {
  const files = {};
  const walk = (directory) => {
    let entries;
    try { entries = fs.readdirSync(directory, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[path.relative(base, full)] = fs.statSync(full).size;
    }
  };
  walk(base);
  return files;
}

async function measureCapacity() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-disk-capacity-'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-disk-tmp-'));
  try {
    fs.mkdirSync(path.join(root, 'data', 'diagnostics'), {recursive: true});
    fs.writeFileSync(path.join(root, 'supervisor.log'), 's'.repeat(3 * MB));
    fs.writeFileSync(path.join(root, 'supervisor-error.log'), 'e'.repeat(100));
    fs.writeFileSync(path.join(root, 'execution-service.log'), 'x'.repeat(2 * MB));
    for (let index = 0; index < 6; index += 1) {
      fs.writeFileSync(path.join(root, 'data', 'diagnostics', `diagnostics-${index}.json`), 'd'.repeat(200 * 1024));
    }
    for (let index = 0; index < 25; index += 1) {
      fs.writeFileSync(path.join(tmpDir, `bidi-dump-${index}.bin`), 'b'.repeat(1024));
    }
    const settings = {logsMaxMB: 1, diagnosticsKeep: 3, diagnosticsMaxMB: 1};
    const summary = pruneCapacity({root, tmpDir, settings});
    assert(summary.logs.length === 2, `expected two trimmed logs: ${JSON.stringify(summary.logs)}`);
    assert(summary.diagnostics.kept === 3, `diagnostics kept: ${summary.diagnostics.kept}`);
    assert(summary.tempDumps.kept === 20, `temp dumps kept: ${summary.tempDumps.kept}`);
    assert(fileSize(path.join(root, 'supervisor.log')) === 0, 'oversized supervisor log truncated');
    assert(fileSize(path.join(root, 'supervisor.log.1')) <= MB, 'rotated log respects the limit');
    const keptDumps = fs.readdirSync(tmpDir).filter((name) => name.endsWith('.bin')).length;
    assert(keptDumps === 20, `temp dump files on disk: ${keptDumps}`);
    return {
      trimmedLogs: summary.logs,
      diagnostics: {kept: summary.diagnostics.kept, deleted: summary.diagnostics.deleted, freedBytes: summary.diagnostics.freedBytes},
      tempDumps: {kept: summary.tempDumps.kept, deleted: summary.tempDumps.deleted},
      freedBytes: summary.freedBytes
    };
  } finally {
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
    fs.rmSync(tmpDir, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
  }
}

async function measureLite() {
  const real = await createRealEngine({env: {CURSOR_BRIDGE_RUN_MODE: 'lite'}});
  if (!real) return null;
  try {
    const before = walkFiles(real.dataDir);
    for (let index = 0; index < 3; index += 1) {
      real.gateway.pushResponse(textReply(`lite answer ${index} ${'s'.repeat(512)}`));
      await runText(real, {runId: `disk-lite-${index}`, conversationId: 'disk-lite-conv', text: `lite message ${index}`});
    }
    assert(!fs.existsSync(path.join(real.dataDir, 'bridge.db')), 'lite load must not create bridge.db');
    const after = walkFiles(real.dataDir);
    const added = Object.keys(after).filter((name) => !(name in before));
    const grown = Object.keys(after).filter((name) => name in before && after[name] !== before[name]);
    assert(added.length === 0, `lite load added files: ${added.join(', ')}`);
    assert(grown.length === 0, `lite load grew files: ${grown.join(', ')}`);
    return {turns: 3, baselineFiles: Object.keys(before).length, added, grown};
  } finally {
    await real.cleanup();
  }
}

async function measureLowDisk(dbPath, untested) {
  const result = {readonlyBackup: null, tmpfs: null};
  if (process.platform === 'linux' && SQLITE) {
    const mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-tmpfs-'));
    let mounted = false;
    try {
      execFileSync('sudo', ['-n', 'mount', '-t', 'tmpfs', '-o', 'size=4m', 'tmpfs', mountDir], {stdio: 'pipe'});
      mounted = true;
      const small = path.join(mountDir, 'bridge.db');
      const pad = 'p'.repeat(900);
      const sql = `CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, updated_at_ms INTEGER);
CREATE TABLE messages(conversation_id TEXT, message_id TEXT, payload TEXT);
CREATE TABLE conversation_checkpoints(conversation_id TEXT, checkpoint_id INTEGER);
CREATE TABLE checkpoint_messages(conversation_id TEXT, message_id TEXT);
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT);
CREATE TABLE tool_round_calls(round_id TEXT, call_id TEXT);
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, created_at_ms INTEGER, payload TEXT);
CREATE TABLE llm_call_requests(call_id TEXT, payload TEXT);
CREATE TABLE llm_call_response_chunks(call_id TEXT, seq INTEGER);
CREATE TABLE cursor_run_traces(request_id TEXT PRIMARY KEY, received_at_ms INTEGER);
CREATE TABLE cursor_run_trace_artifacts(request_id TEXT, seq INTEGER);
WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1800)
INSERT INTO llm_calls SELECT 'c' || x, 1, '${pad}' FROM cnt;
WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 300)
INSERT INTO messages SELECT 'conv-1', 'm' || x, '${pad}' FROM cnt;
INSERT INTO conversations VALUES ('conv-1', 1);`;
      execFileSync('sqlite3', [small], {input: sql});
      let error = null;
      try {
        await cleanDatabase(small, {scope: 'traces', vacuum: false, backup: true, backupDir: path.join(mountDir, 'backups')});
      } catch (caught) {
        error = String(caught?.message || caught);
      }
      if (error) {
        const quick = execFileSync('sqlite3', ['-readonly', small, 'PRAGMA quick_check;'], {encoding: 'utf8'}).trim();
        assert(quick === 'ok', `tmpfs database intact after ENOSPC: ${quick}`);
        result.tmpfs = {error: error.slice(0, 200), quickCheck: quick, mounted: true};
      } else {
        result.tmpfs = {error: null, mounted: true, note: 'cleanup backup fit inside the 4MB tmpfs'};
      }
    } catch (caught) {
      untested.push(`E5 ENOSPC tmpfs simulation skipped on this runner: ${String(caught?.message || caught).slice(0, 120)}`);
    } finally {
      if (mounted) {
        try { execFileSync('sudo', ['-n', 'umount', mountDir], {stdio: 'pipe'}); } catch { /* best effort */ }
      }
      fs.rmSync(mountDir, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
    }
  } else {
    untested.push('E5 ENOSPC tmpfs simulation runs only on Linux nightly (macOS skipped).');
  }
  if (dbPath && fs.existsSync(dbPath)) {
    const backups = path.join(path.dirname(dbPath), 'backups-ro');
    fs.mkdirSync(backups, {recursive: true});
    try {
      fs.chmodSync(backups, 0o500);
      let error = null;
      try {
        await cleanDatabase(dbPath, {scope: 'sessions', olderThanDays: 1, vacuum: false, backup: true, backupDir: backups});
      } catch (caught) {
        error = String(caught?.message || caught);
      }
      if (error) {
        const integrity = databaseIntegrity(dbPath);
        assert(integrity.quick[0] === 'ok', `database intact after failed backup: ${JSON.stringify(integrity.quick)}`);
        result.readonlyBackup = {rejected: true, error: error.slice(0, 160), quickCheck: integrity.quick[0]};
      } else {
        result.readonlyBackup = {rejected: false, note: 'running as root? read-only directory did not block the backup'};
      }
    } finally {
      try { fs.chmodSync(backups, 0o700); } catch { /* ignore */ }
      fs.rmSync(backups, {recursive: true, force: true});
    }
  }
  return result;
}

export default {
  id: 'disk-baseline',
  title: 'Disk baseline: fixed load growth, cleanup release, capacity budgets (E1–E8)',
  async run({outDir = path.join(repoRoot, 'reports/nightly')} = {}) {
    const metrics = {};
    const untested = [...untestedCommon];
    metrics.capacity = await measureCapacity();
    const lite = await measureLite();
    if (lite) metrics.lite = lite;
    else untested.push('E7 lite fixed-load zero growth skipped: no engine binary available.');

    const real = await createRealEngine({
      models: [{id: 'group/opus', name: 'Opus', context: DISK_LOAD_CONTEXT_WINDOW}]
    });
    if (!real) {
      untested.push('E1/E2 fixed load and cleanup release skipped: no engine binary available.');
    } else {
      try {
        checkpoint(real);
        const before = snapshot(real);
        const round = await runRound(real, real.gateway, {round: 1});
        checkpoint(real);
        const after = snapshot(real);
        const delta = deltas(before, after);
        const projection = projectMetrics(delta, round.durationMs, ['dbBytes', 'walBytes', 'blobsBytes', 'occupancyTotal']);
        metrics.e1 = {
          round: {turns: round.turns, durationMs: round.durationMs},
          before,
          after,
          delta,
          rounding: 'linear extrapolation from one measured round at the measured cadence',
          ...projection
        };

        await real.engine.stop();
        const dbPath = path.join(real.dataDir, 'bridge.db');
        const beforeCleanup = {db: fileSize(dbPath), wal: fileSize(`${dbPath}-wal`)};
        const preview = await previewCleanup(dbPath, {scope: 'traces', vacuum: true});
        const cleaned = await cleanDatabase(dbPath, {scope: 'traces', vacuum: true, backup: false});
        const afterCleanup = {db: fileSize(dbPath), wal: fileSize(`${dbPath}-wal`)};
        const beforeTotal = beforeCleanup.db + beforeCleanup.wal;
        const afterTotal = afterCleanup.db + afterCleanup.wal;
        assert(cleaned.check === 'ok', `cleanup quick_check: ${cleaned.check}`);
        const integrity = databaseIntegrity(dbPath);
        assert(integrity.quick[0] === 'ok' && integrity.foreignKeyViolations.length === 0, `integrity after cleanup: ${JSON.stringify(integrity)}`);
        metrics.e2 = {
          preview: {scope: preview.scope, rowsToDelete: preview.rowsToDelete, estimatedReclaimBytes: preview.estimatedReclaimBytes, willDelete: preview.willDelete},
          actual: {counts: cleaned.counts, beforeBytes: beforeTotal, afterBytes: afterTotal, releasedBytes: beforeTotal - afterTotal, check: cleaned.check},
          predictedVsActualBytes: (beforeTotal - afterTotal) - (preview.estimatedReclaimBytes || 0),
          note: 'preview.estimatedReclaimBytes counts pages already on the freelist before deletion; pages freed by the deletes are released by VACUUM and show up in actual.releasedBytes.',
          occupancyAfterCleanup: readOccupancy(occupancyPaths(real)).items.map((item) => ({id: item.id, bytes: item.bytes, files: item.files}))
        };

        metrics.lowDisk = await measureLowDisk(dbPath, untested);

        const soft = await pruneDatabase(dbPath, {tracesDays: 0, sessionsDays: 0, softLimitMB: 0.05, check: true});
        assert(soft.error === null, `soft limit prune error: ${soft.error}`);
        assert(soft.softLimit?.enforced === true, `soft limit was not enforced: ${JSON.stringify(soft.softLimit)}`);
        assert(soft.softLimit.callsRemoved + soft.softLimit.sessionsRemoved > 0, 'soft limit removed rows');
        const softIntegrity = databaseIntegrity(dbPath);
        assert(softIntegrity.quick[0] === 'ok' && softIntegrity.foreignKeyViolations.length === 0, `integrity after soft limit: ${JSON.stringify(softIntegrity)}`);
        metrics.softLimit = soft.softLimit;
      } finally {
        await real.cleanup();
      }
    }

    const environment = {
      pluginVersion: JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version,
      engineVersion: JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8')).engineVersion,
      os: process.platform,
      arch: process.arch,
      node: process.version
    };
    const baseline = loadBaseline('disk');
    const comparison = baseline ? compareMetrics(metrics, baseline) : {available: false, changes: []};
    const written = writeSuiteReport({
      outDir,
      name: 'disk-baseline',
      title: 'Disk baseline (issue #62 E1–E8)',
      environment,
      metrics,
      comparison,
      sections: [
        {title: '指标摘要', lines: Object.entries(metrics).map(([key, value]) => `- ${key}: ${JSON.stringify(value)}`)}
      ]
    });
    return {
      status: 'pass',
      samples: [{name: 'disk-baseline', reportJson: written.jsonPath, reportMd: written.mdPath, metrics}],
      untested
    };
  }
};
