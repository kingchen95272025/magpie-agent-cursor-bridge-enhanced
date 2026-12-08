// Detached database cleanup worker.
//
// The control console lives inside Magpie's plugin host, which is restarted
// on every app reload or source edit. A multi-GB cleanup (backup + batched
// deletes + VACUUM) outlives one HTTP request and often the host itself, so it
// runs here instead: the console starts this process, then tracks its progress
// through cleanup-status.json. The worker keeps going even when Magpie quits.
//
// Usage: node control/cleanup-worker.js --repo <repoRoot> --scope all \
//        --days 3 --vacuum 1 --backup 1
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {atomic} from '../lib/settings.js';
import {cleanDatabase} from './database.js';
import {paths, stopBridge, runSetup, bridgeRunning} from './server.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function argValue(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

function flag(name) {
  return argValue(name, '0') === '1';
}

const repoRoot = path.resolve(argValue('repo', path.resolve(here, '..')));
const scope = argValue('scope');
const olderThanDays = Number(argValue('days', '3'));
const vacuum = flag('vacuum');
const backup = flag('backup');
const p = paths(repoRoot);
const statusFile = path.join(p.data, 'cleanup-status.json');

const startedAt = new Date().toISOString();
let phase = 'starting';
let error = '';
let outcome = null;

function write() {
  try {
    fs.mkdirSync(p.data, {recursive: true});
    atomic(statusFile, JSON.stringify({
      pid: process.pid,
      scope,
      phase,
      startedAt,
      updatedAt: new Date().toISOString(),
      finishedAt: null,
      ok: null,
      error,
      result: null
    }, null, 2) + '\n');
  } catch { /* the console falls back to "no status" when the file is unwritable */ }
}

function finish(ok, extra = {}) {
  try {
    fs.mkdirSync(p.data, {recursive: true});
    atomic(statusFile, JSON.stringify({
      pid: process.pid,
      scope,
      phase: ok ? 'done' : 'failed',
      startedAt,
      updatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ok,
      error,
      result: extra
    }, null, 2) + '\n');
  } catch { /* nothing left to report to */ }
}

async function main() {
  write();
  const wasRunning = bridgeRunning(repoRoot);
  let stop = null;
  let restart = null;
  let cleanup = null;
  let failure = '';
  try {
    // Stop the bridge so its WAL writer cannot race the deletes or VACUUM.
    // A partial stop is not good enough: the writer may still be alive.
    if (wasRunning) {
      phase = 'stopping';
      write();
      stop = await stopBridge(repoRoot);
    }
    if (!stop || stop.failures.length === 0) {
      phase = 'cleaning';
      write();
      cleanup = await cleanDatabase(p.database, {
        scope,
        olderThanDays,
        vacuum,
        backup,
        backupDir: path.join(p.data, 'backups'),
        onPhase: (next) => { phase = next; write(); }
      });
    }
  } catch (caught) {
    failure = String(caught?.message || caught);
  } finally {
    if (wasRunning) {
      phase = 'restarting';
      write();
      try {
        restart = await runSetup(repoRoot);
      } catch (caught) {
        restart = {ok: false, code: null, stdout: '', stderr: '', error: String(caught?.message || caught)};
      }
    }
  }
  // Keep only the fields the console renders; setup stdout/stderr can be large
  // and the status file is polled every few seconds.
  const compactRestart = restart ? {ok: !!restart.ok, error: restart.error || ''} : null;
  if (stop && stop.failures.length) {
    error = `后台未能完全停止，未执行清理：${stop.failures.join('；')}`;
    finish(false, {stopFailures: stop.failures, restart: compactRestart});
    return;
  }
  if (failure) {
    error = `清理失败：${failure}`;
    finish(false, {restart: compactRestart});
    return;
  }
  phase = 'done';
  outcome = {
    cleanup: {
      scope: cleanup.scope,
      vacuumed: cleanup.vacuumed,
      before: cleanup.before,
      after: cleanup.after,
      reclaimed: cleanup.reclaimed,
      backup: cleanup.backup,
      check: cleanup.check,
      counts: cleanup.counts,
      durationMs: cleanup.durationMs
    },
    restart: compactRestart
  };
  finish(true, outcome);
}

process.on('uncaughtException', (caught) => {
  error = String(caught?.message || caught);
  finish(false, {});
  process.exit(1);
});
process.on('unhandledRejection', (caught) => {
  error = String(caught?.message || caught);
  finish(false, {});
  process.exit(1);
});

main().catch((caught) => {
  error = String(caught?.message || caught);
  finish(false, {});
  process.exit(1);
});
