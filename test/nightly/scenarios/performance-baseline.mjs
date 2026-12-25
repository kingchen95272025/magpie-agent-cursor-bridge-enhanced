import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../../../lib/platform.js';
import {createExecutionServer} from '../../../control/execution-server.js';
import {createIsolatedEnvironment} from '../../harness/env.mjs';
import {createMockGateway, heartbeatThenTextReply, textReply} from '../../harness/mock-gateway.mjs';
import {httpRequest, startRun} from '../../harness/connect-client.mjs';
import {prepareEngineData, resolveEngineBinary, startEngine} from '../../harness/engine-runtime.mjs';
import {compareMetrics, loadBaseline, summarize, writeSuiteReport} from '../baseline.mjs';
import {assert, createRealEngine, runReport, sleep, untestedCommon} from './helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SQLITE = platform.current.sqlite3();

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

function sqlite(dbPath, sql) {
  execFileSync(SQLITE, ['-cmd', '.timeout 10000', dbPath], {input: sql, encoding: 'utf8'});
}

function messagePayload(text) {
  return `'${JSON.stringify({role: 'user', content: {kind: 'parts', parts: [{type: 'text', text}]}}).replaceAll("'", "''")}'`;
}

// ---- D2/D3/D5: execution state API on a large seeded database ------------

function seedLargeExecutionDb(dbPath) {
  const parts = [];
  parts.push(`
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, assistant_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL, result_content TEXT, result_is_error INTEGER, completed_at_ms INTEGER, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, model_id TEXT, display_name TEXT, status TEXT NOT NULL, duration_ms INTEGER, ttft_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_tokens INTEGER, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, finish_reason TEXT, error_kind TEXT, error_message TEXT, reasoning_effort TEXT, fast INTEGER);
CREATE TABLE model_configs(model_hash TEXT, model_id TEXT, display_name TEXT, context_window_tokens INTEGER, preset_context TEXT, preset_effort TEXT, preset_fast TEXT);
CREATE INDEX llm_calls_conversation_created ON llm_calls(conversation_id, created_at_ms DESC);
INSERT INTO conversations VALUES ('conv-big', NULL, 1000000);
INSERT INTO conversations VALUES ('conv-big2', NULL, 1000000);
INSERT INTO conversations VALUES ('conv-sub', NULL, 1000000);
INSERT INTO runs VALUES ('run-big', 'conv-big', 'completed', 1000, 5000, NULL, NULL);
INSERT INTO runs VALUES ('run-big2', 'conv-big2', 'completed', 1000, 5000, NULL, NULL);
INSERT INTO runs VALUES ('run-sub', 'conv-sub', 'completed', 1000, 5000, NULL, NULL);
`);
  parts.push(`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1200)
INSERT INTO messages(conversation_id, message_id, role, origin, payload_json, runtime_event_id, created_at_ms)
SELECT 'conv-big', 'm-' || x, CASE WHEN x % 3 = 0 THEN 'assistant' ELSE 'user' END,
  CASE WHEN x % 3 = 0 THEN 'assistant' ELSE 'runtime' END,
  ${messagePayload('message payload')}, NULL, 1000 + x FROM cnt;`);
  parts.push(`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 300)
INSERT INTO messages(conversation_id, message_id, role, origin, payload_json, runtime_event_id, created_at_ms)
SELECT 'conv-big2', 'n-' || x, 'user', 'runtime', ${messagePayload('second conversation')}, NULL, 1000 + x FROM cnt;`);
  parts.push(`INSERT INTO messages VALUES ('conv-sub', 'sub-1', 'user', 'runtime', ${messagePayload('subagent conversation')}, NULL, 1000);`);
  parts.push(`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 200)
INSERT INTO tool_rounds(round_id, run_id, status, assistant_json, created_at_ms, updated_at_ms)
SELECT 'run-big:round:' || x, 'run-big', 'settled', '{"text":"round ' || x || '","model_call_id":"call-' || x || '"}', 1000 + x, 1001 + x FROM cnt;`);
  parts.push(`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 200)
INSERT INTO tool_round_calls(round_id, call_index, call_id, name, arguments_json, status, result_content, result_is_error, completed_at_ms)
SELECT 'run-big:round:' || x, 0, 'call-' || x, 'Shell', '{"command":"echo ' || x || '"}', 'completed', 'result-' || x, 0, 1002 + x FROM cnt;`);
  parts.push(`INSERT INTO tool_rounds VALUES ('run-big:round:live', 'run-big', 'pending', '{"text":"live round","model_call_id":"call-live"}', 5000, 5001);`);
  parts.push(`INSERT INTO tool_round_calls(round_id, call_index, call_id, name, arguments_json, status) VALUES ('run-big:round:live', 0, 'live-call', 'Shell', '{"command":"echo live"}', 'pending');`);
  parts.push(`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 400)
INSERT INTO llm_calls(call_id, run_id, conversation_id, model_id, display_name, status, duration_ms, ttft_ms, input_tokens, output_tokens, cache_read_tokens, reasoning_tokens, created_at_ms, finished_at_ms, finish_reason, reasoning_effort, fast)
SELECT 'llm-' || x, 'run-big', 'conv-big', 'group/opus', 'Opus', 'completed', 100, 20, 10, 5, 0, 0, 1000 + x, 1100 + x, 'stop', 'high', 0 FROM cnt;`);
  sqlite(dbPath, parts.join('\n'));
}

function seedLargeExecutionHome() {
  // pathsFor() reads XDG_CONFIG_HOME / APPDATA on Linux and Windows, so point
  // them at the temporary home as well (same pattern as control.test.js).
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-perf-exec-'));
  const keys = ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
  const previous = {};
  for (const key of keys) previous[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    fs.mkdirSync(process.env.APPDATA, {recursive: true});
    fs.mkdirSync(process.env.LOCALAPPDATA, {recursive: true});
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  const restoreEnv = () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
  const root = platform.pathsFor(home).config;
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, {recursive: true});
  const dbPath = path.join(dataDir, 'bridge.db');
  seedLargeExecutionDb(dbPath);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({version: '0.3.33-nightly', state: 'connected', mode: 'default'}));
  return {home, root, dbPath, restoreEnv};
}

async function measureExecutionState(metrics, untested) {
  const layout = seedLargeExecutionHome();
  const previousHome = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = layout.home;
  let server;
  try {
    const control = {
      interactionsFor: () => ({interactions: [], version: 0, error: ''}),
      listQueuedTurns: async () => ({turns: [], queueRevision: 0}),
      close: () => {}
    };
    const started = await createExecutionServer({home: layout.home, port: 0, log: () => {}, agentHost: control, newSessionWaitMs: 0});
    server = started.server;
    const page = await request(started.port, {path: '/'});
    const token = page.body.match(/window\.__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
    const headers = {'x-magpiebridge-token': token};

    // D2: cold open + repeated polling with an unchanged etag (the page scrolls
    // and re-polls while viewing a long session).
    const statePath = (conversation, etag) => `/api/execution/state?conversation=${encodeURIComponent(conversation)}${etag ? `&etag=${encodeURIComponent(etag)}` : ''}`;
    const coldStarted = Date.now();
    const cold = await request(started.port, {path: statePath('conv-big'), headers});
    const coldOpenMs = Date.now() - coldStarted;
    assert(cold.status === 200, `cold state status: ${cold.status}`);
    const coldJson = JSON.parse(cold.body);
    assert(coldJson.ok === true && coldJson.etag, 'cold state carries an etag');
    const pollTimes = [];
    let unchangedCount = 0;
    for (let index = 0; index < 8; index += 1) {
      const pollStarted = Date.now();
      const poll = await request(started.port, {path: statePath('conv-big', coldJson.etag), headers});
      pollTimes.push(Date.now() - pollStarted);
      assert(poll.status === 200, `state poll status: ${poll.status}`);
      const payload = JSON.parse(poll.body);
      if (payload.unchanged === true) unchangedCount += 1;
    }
    metrics.d2 = {
      coldOpenMs,
      responseBytes: Buffer.byteLength(cold.body),
      poll: summarize(pollTimes),
      unchangedCount,
      pollCount: pollTimes.length
    };

    // D3: switching conversations reuses the etag path and never re-reads the
    // whole trace for a session that has not changed.
    const switchTimes = [];
    for (const conversation of ['conv-big2', 'conv-sub', 'conv-big']) {
      const first = await request(started.port, {path: statePath(conversation), headers});
      assert(first.status === 200, `switch initial status: ${first.status}`);
      const etag = JSON.parse(first.body).etag;
      for (let repeat = 0; repeat < 3; repeat += 1) {
        const switchStarted = Date.now();
        const again = await request(started.port, {path: statePath(conversation, etag), headers});
        switchTimes.push(Date.now() - switchStarted);
        assert(again.status === 200, `switch status: ${again.status}`);
        assert(JSON.parse(again.body).unchanged === true, `switch ${conversation} must report unchanged`);
      }
    }
    metrics.d3 = {switch: summarize(switchTimes), conversations: 3, unchangedCount: switchTimes.length};

    // D5: a tool result written to the database becomes visible through the
    // state API; the poll interval (200ms, matching the execution page) is
    // reported separately from the server processing time.
    const marker = 'd5-visible-marker';
    const writeStarted = Date.now();
    sqlite(layout.dbPath, `UPDATE tool_round_calls SET status='completed', result_content='${marker}', completed_at_ms=${Date.now()} WHERE call_id='live-call';`);
    let visibleMs = null;
    let polls = 0;
    while (Date.now() - writeStarted < 10000) {
      polls += 1;
      const state = await request(started.port, {path: statePath('conv-big'), headers});
      if (state.status === 200 && state.body.includes(marker)) {
        visibleMs = Date.now() - writeStarted;
        break;
      }
      await sleep(200);
    }
    assert(visibleMs !== null, 'tool result never became visible through the state API');
    metrics.d5 = {serverVisibleMs: visibleMs, polls, pollIntervalMs: 200};
    untested.push('D2/D5 browser first-paint and scroll frame timings are not collected in nightly; they remain Tier 2 manual/CDP checks.');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (previousHome === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previousHome;
    layout.restoreEnv?.();
    fs.rmSync(layout.home, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
  }
}

// ---- D1: supervisor cold start (engine spawn split) ----------------------

async function measureColdStart({engineBin, gateway, metrics, untested}) {
  const engineAtPackage = platform.enginePathFor(repoRoot);
  if (!fs.existsSync(engineAtPackage)) {
    untested.push(`D1 supervisor cold start skipped: ${path.relative(repoRoot, engineAtPackage)} is missing (workflow copies the engine into bin/).`);
    metrics.d1 = null;
    return;
  }
  const connection = {
    enabled: true,
    gateway: gateway.url,
    key: 'nightly-key',
    model: 'group/opus',
    models: [{id: 'group/opus', name: 'Opus', context: 200000}]
  };
  const samples = [];
  for (let sample = 0; sample < 3; sample += 1) {
    const env = createIsolatedEnvironment(null, {prefix: 'cursor-bridge-perf-d1-'});
    let supervisor = null;
    try {
      fs.mkdirSync(env.root, {recursive: true});
      fs.writeFileSync(path.join(env.root, 'connection.json'), JSON.stringify(connection));
      fs.writeFileSync(path.join(env.root, 'bridge-settings.json'), JSON.stringify({refreshSeconds: 5, runMode: 'default'}));

      // Engine-only spawn → ready on its own data directory.
      const engineData = path.join(env.root, 'engine-only-data');
      fs.mkdirSync(engineData, {recursive: true});
      prepareEngineData({engineBin, dataDir: engineData, env: {...process.env, ...env.env}});
      const engineStarted = Date.now();
      const engine = startEngine({engineBin, connectionFile: path.join(env.root, 'connection.json'), dataDir: engineData, env: {...env.env, ...(process.platform === 'darwin' ? {} : {HOME: env.home})}});
      try {
        await engine.ready;
        var engineMs = Date.now() - engineStarted;
      } finally {
        await engine.stop();
      }

      // Supervisor cold start: process spawn until status.json reports connected.
      prepareEngineData({engineBin, dataDir: env.data, env: {...process.env, ...env.env}});
      const started = Date.now();
      supervisor = spawn(process.execPath, [path.join(repoRoot, 'bridge.js'), 'supervise'], {
        cwd: repoRoot,
        env: {...env.env, ...(process.platform === 'darwin' ? {} : {HOME: env.home})},
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderrTail = '';
      supervisor.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-4000);
      });
      let connected = false;
      let status = null;
      while (Date.now() - started < 15000) {
        try {
          status = JSON.parse(fs.readFileSync(path.join(env.root, 'status.json'), 'utf8'));
          if (status.state === 'connected' && status.pid) {
            connected = true;
            break;
          }
        } catch {
          /* not written yet */
        }
        await sleep(25);
      }
      const totalMs = Date.now() - started;
      assert(connected, `supervisor cold start timed out: ${stderrTail.slice(-800)}`);
      samples.push({totalMs, engineMs, pluginMs: Math.max(0, totalMs - engineMs), models: status.models});
      // The cold start is measured; tear both processes down immediately with
      // SIGKILL (the engine exits when the supervisor closes its stdin pipe)
      // so the scenario does not wait for graceful shutdown.
      const enginePid = status.pid;
      supervisor.kill('SIGKILL');
      await new Promise((resolve) => supervisor.once('exit', resolve));
      for (let wait = 0; wait < 40; wait += 1) {
        try {
          process.kill(enginePid, 0);
          await sleep(25);
        } catch {
          break;
        }
      }
    } finally {
      if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
        try { supervisor.kill('SIGKILL'); } catch { /* gone */ }
      }
      env.cleanup();
    }
  }
  metrics.d1 = {total: summarize(samples.map((item) => item.totalMs)), engine: summarize(samples.map((item) => item.engineMs)), pluginOverhead: summarize(samples.map((item) => item.pluginMs))};
}

// ---- D4/D6: TTFR split and stop/reconnect timings -----------------------

async function measureRealEngine(metrics, untested, outDir) {
  const engineBin = resolveEngineBinary();
  if (!engineBin) {
    untested.push('D1/D4/D6 real-engine timings skipped: no engine binary available.');
    return;
  }
  const gateway = await createMockGateway({models: [{id: 'group/opus', name: 'Opus'}]});
  try {
    await measureColdStart({engineBin, gateway, metrics, untested});
  } finally {
    await gateway.close();
  }

  const turns = 10;
  const responses = [];
  const injected = [];
  for (let index = 0; index < turns; index += 1) {
    if (index % 4 === 3) {
      responses.push(heartbeatThenTextReply(`ttfr-${index}`, {heartbeatMs: 300, gapMs: 50}));
      injected.push(300);
    } else {
      const delayMs = index % 2 === 0 ? 60 : 200;
      responses.push(textReply(`ttfr-${index}`, {delayMs}));
      injected.push(delayMs);
    }
  }
  const stopSamples = [];
  for (let index = 0; index < 3; index += 1) {
    responses.push(textReply('slow cancel', {delayMs: 1500}));
    responses.push(textReply('slow drop', {delayMs: 1500}));
    responses.push(textReply(`retry-${index}`, {delayMs: 20}));
  }
  const real = await createRealEngine({responses});
  if (!real) {
    untested.push('D1/D4/D6 real-engine timings skipped: no engine binary available.');
    return;
  }
  try {
    const dbPath = `${real.dataDir}/bridge.db`;
    const rows = [];
    let failures = 0;
    for (let index = 0; index < turns; index += 1) {
      const outcome = await startRun({
        backend: real.ready.backend,
        modelId: real.modelHash,
        conversationId: `perf-ttfr-${index}`,
        runId: `perf-ttfr-${index}`,
        messageId: `perf-ttfr-${index}-user`,
        text: 'hello performance',
        timeoutMs: 20000
      });
      if (outcome.errorCode || outcome.text !== `ttfr-${index}`) {
        failures += 1;
        continue;
      }
      if (SQLITE) {
        const report = await runReport(real.ready.backend, dbPath, `perf-ttfr-${index}`);
        const call = report.report?.llm_calls?.[0];
        if (call) {
          rows.push({
            injectedMs: injected[index],
            ttfbMs: call.ttfb_ms,
            ttftMs: call.ttft_ms,
            ttfrMs: call.ttfr_ms,
            durationMs: call.duration_ms,
            overheadMs: call.ttfr_ms !== null ? call.ttfr_ms - injected[index] : null
          });
        }
      }
    }
    metrics.d4 = {
      turns,
      failures,
      failureRate: Number((failures / turns).toFixed(3)),
      ttfb: summarize(rows.map((row) => row.ttfbMs)),
      ttft: summarize(rows.map((row) => row.ttftMs)),
      ttfr: summarize(rows.map((row) => row.ttfrMs)),
      duration: summarize(rows.map((row) => row.durationMs)),
      overhead: summarize(rows.map((row) => row.overheadMs)),
      injectedMs: summarize(rows.map((row) => row.injectedMs))
    };
    if (!SQLITE) untested.push('D4 llm_calls timing split skipped: sqlite3 CLI is not available.');

    // D6: cancel a delayed turn and measure stop latency; then drop the stream
    // and retry with the same message id, measuring reconnection completion.
    const cancelRows = [];
    for (let index = 0; index < 3; index += 1) {
      const canceled = await startRun({
        backend: real.ready.backend,
        modelId: real.modelHash,
        conversationId: `perf-cancel-${index}`,
        runId: `perf-cancel-${index}`,
        messageId: `perf-cancel-${index}-user`,
        text: 'slow cancel',
        timeoutMs: 10000,
        cancelAfterMs: 120
      });
      assert(canceled.errorCode === 'canceled', `cancel terminal: ${canceled.errorCode} ${JSON.stringify(canceled.terminal)}`);
      const stopMs = canceled.endedAt - canceled.cancelSentAt;
      let active = 1;
      for (let retry = 0; retry < 20; retry += 1) {
        const response = await httpRequest(new URL('/__byok-api__/runs', real.ready.backend).toString());
        active = JSON.parse(response.body).active;
        if (active === 0) break;
        await sleep(50);
      }
      const dropped = await startRun({
        backend: real.ready.backend,
        modelId: real.modelHash,
        conversationId: `perf-drop-${index}`,
        runId: `perf-drop-${index}`,
        messageId: `perf-drop-${index}-user`,
        text: 'slow drop',
        timeoutMs: 10000,
        dropAfterMs: 180
      });
      assert(dropped.dropped === true, 'stream drop simulated');
      const reconnectStarted = Date.now();
      const retried = await startRun({
        backend: real.ready.backend,
        modelId: real.modelHash,
        conversationId: `perf-drop-${index}`,
        runId: `perf-drop-retry-${index}`,
        messageId: `perf-drop-${index}-user`,
        text: 'slow drop',
        timeoutMs: 10000
      });
      const reconnectMs = Date.now() - reconnectStarted;
      assert(retried.text === `retry-${index}`, `retry text: ${JSON.stringify(retried.text)}`);
      cancelRows.push({stopMs, reconnectMs, activeAfterCancel: active});
    }
    metrics.d6 = {
      stop: summarize(cancelRows.map((row) => row.stopMs)),
      reconnect: summarize(cancelRows.map((row) => row.reconnectMs)),
      activeAfterCancel: cancelRows.map((row) => row.activeAfterCancel)
    };
  } finally {
    await real.cleanup();
  }
  return outDir;
}

export default {
  id: 'performance-baseline',
  title: 'Smoothness baseline: cold start, state API, TTFR, stop/reconnect (D1–D6)',
  async run({outDir = path.join(repoRoot, 'reports/nightly')} = {}) {
    const metrics = {};
    const untested = [...untestedCommon];
    await measureExecutionState(metrics, untested);
    await measureRealEngine(metrics, untested, outDir);
    const environment = {
      pluginVersion: JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version,
      engineVersion: JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8')).engineVersion,
      os: process.platform,
      arch: process.arch,
      node: process.version
    };
    const baseline = loadBaseline('performance');
    const comparison = baseline ? compareMetrics(metrics, baseline) : {available: false, changes: []};
    const written = writeSuiteReport({
      outDir,
      name: 'performance-baseline',
      title: 'Performance baseline (issue #62 D1–D6)',
      environment,
      metrics,
      comparison,
      sections: [
        {
          title: '指标摘要',
          lines: Object.entries(metrics).filter(([, value]) => value).map(([key, value]) => `- ${key}: ${JSON.stringify(value)}`)
        }
      ]
    });
    return {
      status: 'pass',
      samples: [
        {
          name: 'performance-baseline',
          reportJson: written.jsonPath,
          reportMd: written.mdPath,
          metrics
        }
      ],
      untested
    };
  }
};
