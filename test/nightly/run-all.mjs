import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {version as pluginVersion} from '../../version.js';
import {createReport} from './report.mjs';
import accumulation from './scenarios/accumulation.mjs';
import boundary from './scenarios/boundary.mjs';
import cleanupSoak from './scenarios/cleanup-soak.mjs';
import diskBaseline from './scenarios/disk-baseline.mjs';
import installJourney from './scenarios/install-journey.mjs';
import performanceBaseline from './scenarios/performance-baseline.mjs';
import controlConcurrency from './scenarios/control-concurrency.mjs';
import randomOps from './scenarios/random-ops.mjs';
import realEngineInjection from './scenarios/real-engine-injection.mjs';
import realEngineRestart from './scenarios/real-engine-restart.mjs';
import sshReconnect from './scenarios/ssh-reconnect.mjs';
import threeWay from './scenarios/three-way.mjs';

// Nightly scenario runner (issue #62 batches 3-5). Runs each scenario in order,
// records pass/fail/skipped with timing and samples, writes
// nightly-report.json/.md under --out and appends the Markdown to the GitHub
// step summary. Exits non-zero when any scenario fails.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scenarios = [
  realEngineInjection,
  threeWay,
  realEngineRestart,
  sshReconnect,
  controlConcurrency,
  cleanupSoak,
  diskBaseline,
  performanceBaseline,
  installJourney,
  boundary,
  accumulation,
  randomOps
];

function option(args, name, fallback = null) {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function integrityInfo() {
  try {
    const integrity = JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8'));
    return {
      engineVersion: integrity.engineVersion || '',
      releaseVersion: integrity.version || ''
    };
  } catch {
    return {engineVersion: '', releaseVersion: ''};
  }
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = path.resolve(option(args, 'out', path.join(repoRoot, 'reports/nightly')));
  const only = String(option(args, 'only', '')).split(',').map((id) => id.trim()).filter(Boolean);
  const selected = only.length ? scenarios.filter((scenario) => only.includes(scenario.id)) : scenarios;
  if (!selected.length) {
    console.error(`no scenarios matched --only=${only.join(',')}`);
    process.exitCode = 2;
    return;
  }
  const report = createReport({
    meta: {
      pluginVersion,
      ...integrityInfo(),
      engineBinary: process.env.CURSOR_BRIDGE_ENGINE_BIN || 'auto',
      selected: selected.map((scenario) => scenario.id)
    }
  });
  for (const scenario of selected) {
    const started = Date.now();
    let entry;
    try {
      const result = (await scenario.run({outDir, report})) || {status: 'fail', error: 'scenario returned no result'};
      entry = {
        id: scenario.id,
        title: scenario.title,
        status: result.status === 'skipped' ? 'skipped' : result.status === 'pass' ? 'pass' : 'fail',
        durationMs: Date.now() - started,
        samples: result.samples || [],
        untested: result.untested || [],
        error: result.error,
        reproduction: `node test/nightly/run-all.mjs --only=${scenario.id}`
      };
      if (entry.status === 'fail' && !entry.error) entry.error = 'scenario reported failure';
    } catch (error) {
      entry = {
        id: scenario.id,
        title: scenario.title,
        status: 'fail',
        durationMs: Date.now() - started,
        samples: [],
        untested: [],
        error: String(error?.stack || error),
        reproduction: `node test/nightly/run-all.mjs --only=${scenario.id}`
      };
    }
    report.add(entry);
    const label = entry.status.toUpperCase().padEnd(7);
    console.log(`[nightly] ${label} ${entry.id} (${entry.durationMs}ms)${entry.error ? `: ${entry.error.split('\n')[0]}` : ''}`);
  }
  const written = report.write({outDir});
  const summary = report.json().summary;
  console.log(`[nightly] ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped; report: ${written.mdPath}`);
  if (summary.failed > 0) process.exitCode = 1;
}

await main();
