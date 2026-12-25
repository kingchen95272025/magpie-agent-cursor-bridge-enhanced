import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildRunReport} from '../control/run-report.js';
import {createControlServer} from '../control/server.js';
import {recordTimeline} from '../lib/timeline.js';
import {version} from '../version.js';
import platformModule from '../lib/platform.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-run-report-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 6, retryDelay: 50}));
  return root;
}

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-run-report-home-'));
  const previous = {};
  for (const key of ['CURSOR_BRIDGE_HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    previous[key] = process.env[key];
  }
  process.env.CURSOR_BRIDGE_HOME = home;
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
  });
  const root = platformModule.pathsFor(home).config;
  fs.mkdirSync(root, {recursive: true});
  return {home, root};
}

function startEngine(t, handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise((done) => {
      server.closeAllConnections?.();
      server.close(done);
    }));
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({base, port: server.address().port});
  }));
}

function engineReport(runId, now = Date.now()) {
  return {
    ok: true,
    report: {
      run: {
        run_id: runId,
        conversation_id: 'conv-1',
        cursor_request_id: 'req-1',
        parent_run_id: null,
        parent_tool_call_id: null,
        run_kind: 'root',
        subagent_kind: null,
        status: 'completed',
        provider_call_index: 0,
        base_checkpoint_id: 1,
        head_checkpoint_id: 2,
        failure_category: null,
        failure_summary: null,
        created_at_ms: now - 5000,
        updated_at_ms: now
      },
      invalidated: null,
      llm_calls: [
        {
          call_id: 'call-1',
          run_id: runId,
          provider_call_index: 0,
          model_id: 'group/opus',
          status: 'completed',
          ttfr_ms: 120,
          ttfb_ms: 80,
          duration_ms: 900,
          error_message: 'Authorization: Bearer secret-token',
          request_url: 'http://127.0.0.1:3425/v1/chat/completions?key=secret-query'
        }
      ],
      llm_calls_truncated: false,
      tool_rounds: [],
      tool_rounds_truncated: false,
      cursor_trace: null
    }
  };
}

function writeEngineLog(root) {
  fs.writeFileSync(path.join(root, 'engine.log'), [
    '2026-12-19T03:37:44.946740Z  INFO cursor_server::api::cursor::handlers: bidi append received request_id=req-1 conversation_id=conv-1 action=user_message',
    '2026-12-19T03:37:45.000000Z  INFO cursor_server::api::cursor::handlers: routing Cursor Run to BYOK provider request_id=req-1 model_id=model-a',
    '2026-12-19T03:37:45.100000Z  INFO cursor_server::api::cursor::handlers: routing Cursor Run to BYOK provider request_id=req-2 model_id=model-b',
    '2026-12-19T03:37:46.000000Z ERROR cursor_server::api::cursor::handlers: EADDRINUSE: port in use'
  ].join('\n') + '\n');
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

test('buildRunReport joins the engine report, timeline window, associations and redacts secrets', async (t) => {
  const root = tempRoot(t);
  const now = Date.now();
  const engine = await startEngine(t, (req, res) => {
    if (req.url === '/__byok-api__/runs/run-1') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(engineReport('run-1', now)));
      return;
    }
    res.writeHead(404, {'content-type': 'application/json'});
    res.end(JSON.stringify({code: 'not_found', message: 'run not found'}));
  });
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: engine.base}));
  writeEngineLog(root);
  recordTimeline(root, {type: 'status', at: new Date(now - 10_000).toISOString(), state: 'connected', pid: 42});
  recordTimeline(root, {type: 'signal', at: new Date(now - 120_000).toISOString(), signal: 'SIGTERM'});

  const report = await buildRunReport({root, repoRoot, runId: 'run-1'});
  assert.equal(report.ok, true);
  assert.equal(report.kind, 'run-report');
  assert.equal(report.redacted, true);
  assert.equal(report.runId, 'run-1');
  assert.equal(report.versions.plugin, version);
  assert.equal(report.versions.engine, JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8')).engineVersion);
  assert.equal(report.engine.run.run_id, 'run-1');
  assert.equal(report.engine.llm_calls[0].ttfr_ms, 120);

  assert.deepEqual(report.timeline.map((entry) => entry.type), ['status']);
  assert.equal(report.timeline[0].pid, 42);

  assert.equal(report.associations.matchedBy, 'request');
  assert.deepEqual(report.associations.requests.map((entry) => entry.requestId), ['req-1']);
  assert.ok(report.hints.some((hint) => hint.id === 'port'));

  const text = JSON.stringify(report);
  assert.doesNotMatch(text, /secret-token/);
  assert.doesNotMatch(text, /secret-query/);
  assert.match(text, /\[redacted\]/);
});

test('buildRunReport reports missing backend, 404, 500 and malformed payloads', async (t) => {
  const emptyRoot = tempRoot(t);
  await assert.rejects(
    buildRunReport({root: emptyRoot, repoRoot, runId: 'run-1'}),
    /status\.json 中没有 backend/
  );
  await assert.rejects(buildRunReport({root: emptyRoot, repoRoot, runId: '   '}), /缺少 Run ID/);
  await assert.rejects(buildRunReport({root: emptyRoot, repoRoot, runId: ''}), /缺少 Run ID/);

  const notFound = await startEngine(t, (req, res) => {
    res.writeHead(404, {'content-type': 'application/json'});
    res.end(JSON.stringify({code: 'not_found', message: 'run not found: run-x'}));
  });
  await assert.rejects(
    buildRunReport({root: emptyRoot, repoRoot, runId: 'run-x', backend: notFound.base}),
    (error) => {
      assert.equal(error.statusCode, 404);
      assert.match(error.message, /未找到 Run run-x/);
      return true;
    }
  );

  const failing = await startEngine(t, (req, res) => {
    res.writeHead(500, {'content-type': 'application/json'});
    res.end(JSON.stringify({code: 'internal', message: 'database error'}));
  });
  await assert.rejects(
    buildRunReport({root: emptyRoot, repoRoot, runId: 'run-1', backend: failing.base}),
    /引擎返回 HTTP 500：database error/
  );

  const malformed = await startEngine(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({ok: true}));
  });
  await assert.rejects(
    buildRunReport({root: emptyRoot, repoRoot, runId: 'run-1', backend: malformed.base}),
    /无法识别的 Run 报告/
  );
});

test('control server exposes per-run diagnostics through GET and writes POST exports', async (t) => {
  const {root} = fakeHome(t);
  const now = Date.now();
  const engine = await startEngine(t, (req, res) => {
    if (req.url === '/__byok-api__/runs/run-1') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(engineReport('run-1', now)));
      return;
    }
    res.writeHead(404, {'content-type': 'application/json'});
    res.end(JSON.stringify({code: 'not_found', message: 'run not found'}));
  });
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version, state: 'connected', backend: engine.base, proxy: 'http://127.0.0.1:58160'
  }));
  writeEngineLog(root);
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const live = await request(port, {path: '/api/diagnostics?run=run-1', headers});
  assert.equal(live.status, 200);
  const report = JSON.parse(live.body);
  assert.equal(report.kind, 'run-report');
  assert.equal(report.runId, 'run-1');
  assert.doesNotMatch(live.body, /secret-token/);

  const missing = await request(port, {path: '/api/diagnostics?run=missing-run', headers});
  assert.equal(missing.status, 404);
  assert.equal(JSON.parse(missing.body).ok, false);

  const exported = await request(port, {
    method: 'POST', path: '/api/diagnostics', headers, body: JSON.stringify({run: 'run-1'})
  });
  assert.equal(exported.status, 200);
  const exportedBody = JSON.parse(exported.body);
  assert.equal(exportedBody.ok, true);
  assert.match(path.basename(exportedBody.file), /^run-run-1-.*\.json$/);
  const written = JSON.parse(fs.readFileSync(exportedBody.file, 'utf8'));
  assert.equal(written.kind, 'run-report');
  assert.equal(written.runId, 'run-1');
  assert.ok(exportedBody.file.startsWith(path.join(root, 'data', 'diagnostics')));

  // Without a run parameter the full diagnostics bundle keeps its old shape.
  const bundle = JSON.parse((await request(port, {path: '/api/diagnostics', headers})).body);
  assert.equal(bundle.ok, true);
  assert.equal(bundle.kind, undefined);
  assert.ok(bundle.logs);
});

test('bridge.js run-report CLI prints and writes a redacted report', async (t) => {
  const root = tempRoot(t);
  const out = path.join(tempRoot(t), 'report.json');
  const now = Date.now();
  const engine = await startEngine(t, (req, res) => {
    if (req.url === '/__byok-api__/runs/run-1') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(engineReport('run-1', now)));
      return;
    }
    res.writeHead(404, {'content-type': 'application/json'});
    res.end(JSON.stringify({code: 'not_found'}));
  });
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: engine.base}));

  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repoRoot, 'bridge.js'), 'run-report', ...args], {
      env: {...process.env, CURSOR_BRIDGE_ROOT: root, CURSOR_BRIDGE_HOME: root, CURSOR_BRIDGE_SETTINGS: path.join(root, 'settings.json')},
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({code, stdout, stderr}));
  });

  const written = await run(['run-1', `--backend=${engine.base}`, `--out=${out}`]);
  assert.equal(written.code, 0, written.stderr);
  assert.equal(written.stdout.trim(), out);
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(report.kind, 'run-report');
  assert.equal(report.runId, 'run-1');
  assert.doesNotMatch(fs.readFileSync(out, 'utf8'), /secret-token/);

  const printed = await run(['run-1', `--backend=${engine.base}`]);
  assert.equal(printed.code, 0, printed.stderr);
  const parsed = JSON.parse(printed.stdout);
  assert.equal(parsed.runId, 'run-1');
  assert.equal(parsed.engine.run.status, 'completed');

  const usage = await run([]);
  assert.equal(usage.code, 1);
  assert.match(usage.stderr, /usage: node bridge\.js run-report/);

  const missing = await run(['missing-run', `--backend=${engine.base}`]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /未找到 Run missing-run/);
});
