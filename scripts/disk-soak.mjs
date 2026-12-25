#!/usr/bin/env node
// Long-running fixed disk load (issue #62 batch 4, E1): drives the real engine
// with the same workload as the nightly disk-baseline scenario and records
// occupancy at 1h / 8h / 24h breakpoints. The nightly workflow runs the short
// load + linear projection (GitHub-hosted jobs are capped at 6h); this script
// is the real-time soak for local runs and workflow_dispatch (<= 5h).
//
// Usage: node scripts/disk-soak.mjs --hours=1|8|24 [--rounds-per-hour=12] [--out=DIR]
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {readOccupancy} from '../control/database.js';
import {resolveEngineBinary} from '../test/harness/engine-runtime.mjs';
import {DISK_LOAD_CONTEXT_WINDOW, runRound} from '../test/nightly/disk-load.mjs';
import {createRealEngine, sleep} from '../test/nightly/scenarios/helpers.mjs';
import {writeSuiteReport} from '../test/nightly/baseline.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platform.current.sqlite3();

function option(args, name, fallback) {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function queryJson(dbPath, statement) {
  const output = execFileSync(SQLITE, ['-json', '-readonly', dbPath, statement], {encoding: 'utf8'}).trim();
  return output ? JSON.parse(output) : [];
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
  } catch {
    /* best effort */
  }
}

function sample(real, rounds, startedAt) {
  checkpoint(real);
  const dbPath = path.join(real.dataDir, 'bridge.db');
  const occupancy = readOccupancy(occupancyPaths(real));
  let counts = {};
  if (SQLITE) {
    try {
      counts = queryJson(
        dbPath,
        'SELECT (SELECT COUNT(*) FROM messages) AS messages, (SELECT COUNT(*) FROM conversation_checkpoints) AS checkpoints, (SELECT COUNT(*) FROM llm_calls) AS llm_calls, (SELECT COALESCE(SUM(length(data)),0) FROM blobs) AS blobs_bytes;'
      )[0] || {};
    } catch {
      counts = {};
    }
  }
  return {
    at: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    rounds,
    occupancy: {
      totalBytes: occupancy.totalBytes,
      items: occupancy.items.map((item) => ({id: item.id, label: item.label, bytes: item.bytes, files: item.files}))
    },
    counts
  };
}

async function main() {
  const args = process.argv.slice(2);
  const hours = Math.max(1 / 60, Number(option(args, 'hours', '1')) || 1);
  const roundsPerHourArg = option(args, 'rounds-per-hour', '');
  const outDir = path.resolve(option(args, 'out', path.join(repoRoot, 'reports/disk-soak')));
  const engineBin = resolveEngineBinary();
  if (!engineBin) {
    console.error('disk-soak: no engine binary available; set CURSOR_BRIDGE_ENGINE_BIN');
    process.exitCode = 1;
    return;
  }
  const real = await createRealEngine({
    models: [{id: 'group/opus', name: 'Opus', context: DISK_LOAD_CONTEXT_WINDOW}]
  });
  if (!real) {
    console.error('disk-soak: engine failed to start');
    process.exitCode = 1;
    return;
  }
  const durationMs = hours * 3600000;
  const startedAt = Date.now();
  const breakpoints = [1, 8, 24].filter((hour) => hour <= hours).map((hour) => hour * 3600000);
  if (!breakpoints.length || breakpoints[breakpoints.length - 1] < durationMs) breakpoints.push(durationMs);
  const samples = [sample(real, 0, startedAt)];
  let rounds = 0;
  let nextBreakpoint = 0;
  let pacedRoundsPerHour = roundsPerHourArg ? Number(roundsPerHourArg) : 0;
  console.log(`disk-soak: hours=${hours} engine=${engineBin} roundsPerHour=${pacedRoundsPerHour || 'auto'}`);
  try {
    while (Date.now() - startedAt < durationMs) {
      const roundStarted = Date.now();
      await runRound(real, real.gateway, {round: rounds + 1, startIndex: rounds * 10});
      rounds += 1;
      if (!pacedRoundsPerHour) {
        pacedRoundsPerHour = 3600000 / Math.max(1, Date.now() - roundStarted);
        console.log(`disk-soak: measured cadence ${pacedRoundsPerHour.toFixed(1)} rounds/hour`);
      }
      if (rounds % 10 === 0) {
        console.log(`disk-soak: round ${rounds}, elapsed ${((Date.now() - startedAt) / 60000).toFixed(1)} min`);
      }
      while (nextBreakpoint < breakpoints.length && Date.now() - startedAt >= breakpoints[nextBreakpoint]) {
        const point = sample(real, rounds, startedAt);
        samples.push(point);
        console.log(`disk-soak: breakpoint ${(breakpoints[nextBreakpoint] / 3600000).toFixed(2)}h occupancy=${(point.occupancy.totalBytes / 1048576).toFixed(1)}MB`);
        nextBreakpoint += 1;
      }
      const interval = 3600000 / pacedRoundsPerHour;
      const wait = Math.min(interval - (Date.now() - roundStarted), durationMs - (Date.now() - startedAt));
      if (wait > 0) await sleep(wait);
    }
    const finalPoint = sample(real, rounds, startedAt);
    samples.push(finalPoint);
    const first = samples[0];
    const elapsedHours = Math.max(1 / 3600000, (finalPoint.elapsedMs - first.elapsedMs) / 3600000);
    const metrics = {
      hours,
      rounds,
      roundsPerHour: Number((rounds / elapsedHours).toFixed(1)),
      elapsedMs: finalPoint.elapsedMs,
      growthBytesPerHour: Number(((finalPoint.occupancy.totalBytes - first.occupancy.totalBytes) / elapsedHours).toFixed(0)),
      finalBytes: finalPoint.occupancy.totalBytes,
      samples
    };
    const written = writeSuiteReport({
      outDir,
      name: `disk-soak-${String(hours).replace('.', '_')}h`,
      title: `Disk soak ${hours}h (issue #62 E1)`,
      environment: {
        pluginVersion: JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version,
        engineVersion: JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8')).engineVersion,
        os: process.platform,
        arch: process.arch,
        node: process.version
      },
      metrics,
      comparison: null,
      sections: [
        {
          title: '样本',
          lines: samples.map((point) => `- t=${(point.elapsedMs / 3600000).toFixed(2)}h rounds=${point.rounds} total=${(point.occupancy.totalBytes / 1048576).toFixed(2)}MB`)
        }
      ]
    });
    console.log(`disk-soak: done rounds=${rounds} hours=${hours} report=${written.mdPath}`);
  } finally {
    await real.cleanup();
  }
}

await main();
