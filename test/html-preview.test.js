import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {normalize as normalizeBridgeSettings, read as readBridgeSettings, write as writeBridgeSettings, validHtmlPreviewTunnelName, HTML_PREVIEW_DEFAULT_PORT} from '../lib/bridge-settings.js';
import {
  createHtmlPreviewTunnelManager,
  htmlPreviewTunnelTokenFile,
  writeHtmlPreviewTunnelToken,
  readHtmlPreviewTunnelToken,
  hasHtmlPreviewTunnelToken,
  clearHtmlPreviewTunnelToken,
  readHtmlPreviewTunnelState,
  readHtmlPreviewTunnelStatus,
  setHtmlPreviewTunnelDesired
} from '../lib/html-preview-tunnel.js';
import {
  createHtmlPreviewService,
  htmlPreviewPublicPath,
  htmlPreviewPublicUrl,
  htmlPreviewContentType,
  resolveHtmlPreviewEntryPath,
  HTML_PREVIEW_TTL_MS
} from '../control/html-preview.js';
import {createControlServer} from '../control/server.js';
import {createExecutionServer} from '../control/execution-server.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platform.current.sqlite3();
const SKIP = SQLITE ? false : '需要 sqlite3 可执行文件';
const PREVIEW_TOKEN = 'Q'.repeat(80);

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-html-preview-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function previewSettings(extra = {}) {
  return normalizeBridgeSettings({
    executionAccessRequired: true,
    executionAccessKeys: [{id: 'ek_a', name: '手机', key: 'A'.repeat(32), enabled: true, createdAt: 1}],
    htmlPreviewTunnel: 'on',
    htmlPreviewTunnelName: 'tunnel-html',
    htmlPreviewHostname: 'preview.example.com',
    htmlPreviewPort: 4001,
    ...extra
  });
}

function makeSpawner() {
  const alive = new Set();
  const children = [];
  const spawnCalls = [];
  let nextPid = 7000;
  const spawnTunnel = (spec) => {
    const child = new EventEmitter();
    child.pid = nextPid;
    nextPid += 1;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    children.push(child);
    spawnCalls.push(spec);
    alive.add(child.pid);
    return child;
  };
  const kill = (pid, signal) => {
    alive.delete(pid);
    const child = children.find((item) => item.pid === pid);
    if (child) child.emit('exit', 0, signal);
  };
  return {alive, children, spawnCalls, spawnTunnel, kill, isAlive: (pid) => alive.has(pid)};
}

function makeManager(root, spawner, overrides = {}) {
  let clock = 1_000_000;
  let binary = {available: true, path: '/fake/cloudflared', source: 'path'};
  const manager = createHtmlPreviewTunnelManager({
    root,
    home: root,
    spawnTunnel: spawner.spawnTunnel,
    kill: spawner.kill,
    isAlive: spawner.isAlive,
    findBinary: () => binary,
    log: () => {},
    errorLog: () => {},
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    ...overrides
  });
  return {
    manager,
    setBinary: (value) => { binary = value; },
    advance: (ms) => { clock += ms; },
    now: () => clock
  };
}

// ---------- settings ----------

test('html preview settings normalize tunnel name, hostname and port', (t) => {
  const defaults = normalizeBridgeSettings({});
  assert.equal(defaults.htmlPreviewTunnel, 'off');
  assert.equal(defaults.htmlPreviewTunnelName, '');
  assert.equal(defaults.htmlPreviewHostname, '');
  assert.equal(defaults.htmlPreviewPort, HTML_PREVIEW_DEFAULT_PORT);
  assert.equal(HTML_PREVIEW_DEFAULT_PORT, 3591);

  const saved = normalizeBridgeSettings({htmlPreviewTunnel: 'on', htmlPreviewTunnelName: ' tunnel-html ', htmlPreviewHostname: 'Preview.Example.COM', htmlPreviewPort: '4000'});
  assert.equal(saved.htmlPreviewTunnel, 'on');
  assert.equal(saved.htmlPreviewTunnelName, 'tunnel-html');
  assert.equal(saved.htmlPreviewHostname, 'preview.example.com');
  assert.equal(saved.htmlPreviewPort, 4000);

  assert.equal(validHtmlPreviewTunnelName('tunnel-html'), true);
  assert.equal(validHtmlPreviewTunnelName('tunnel_1.2'), true);
  assert.equal(validHtmlPreviewTunnelName(''), false);
  assert.equal(validHtmlPreviewTunnelName('-leading'), false);
  assert.equal(validHtmlPreviewTunnelName('has space'), false);
  assert.equal(validHtmlPreviewTunnelName('x'.repeat(65)), false);

  // Out-of-range values fall back per key on read; strict writes reject them.
  const fallback = normalizeBridgeSettings({htmlPreviewTunnel: 'yes', htmlPreviewTunnelName: 'bad name', htmlPreviewHostname: 'bad host', htmlPreviewPort: 80});
  assert.equal(fallback.htmlPreviewTunnel, 'off');
  assert.equal(fallback.htmlPreviewTunnelName, '');
  assert.equal(fallback.htmlPreviewHostname, '');
  assert.equal(fallback.htmlPreviewPort, HTML_PREVIEW_DEFAULT_PORT);
  const root = tempRoot(t);
  assert.throws(() => writeBridgeSettings(root, {htmlPreviewTunnel: 'yes'}), /远程 HTML 预览隧道需为 on 或 off/);
  assert.throws(() => writeBridgeSettings(root, {htmlPreviewTunnelName: 'bad name'}), /隧道名格式无效/);
  assert.throws(() => writeBridgeSettings(root, {htmlPreviewHostname: 'bad host'}), /固定域名格式无效/);
  assert.throws(() => writeBridgeSettings(root, {htmlPreviewPort: 80}), /远程 HTML 预览端口需为 1024–65535 的整数/);
});

// ---------- token file ----------

test('html preview tunnel token file is validated, private and separate from the execution tunnel token', (t) => {
  const root = tempRoot(t);
  assert.equal(hasHtmlPreviewTunnelToken(root), false);
  assert.throws(() => writeHtmlPreviewTunnelToken(root, 'short'), /Token 格式无效/);
  writeHtmlPreviewTunnelToken(root, PREVIEW_TOKEN);
  assert.equal(hasHtmlPreviewTunnelToken(root), true);
  assert.equal(readHtmlPreviewTunnelToken(root), PREVIEW_TOKEN);
  if (process.platform !== 'win32') assert.equal(fs.statSync(htmlPreviewTunnelTokenFile(root)).mode & 0o777, 0o600);
  assert.equal(htmlPreviewTunnelTokenFile(root), path.join(root, 'html-preview-tunnel.token'));
  assert.equal(fs.existsSync(path.join(root, 'execution-tunnel.token')), false);
  clearHtmlPreviewTunnelToken(root);
  assert.equal(hasHtmlPreviewTunnelToken(root), false);
});

// ---------- tunnel manager ----------

test('html preview tunnel manager spawns cloudflared with the token file and reports status', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager} = makeManager(root, spawner);
  const settings = previewSettings();
  writeBridgeSettings(root, settings);
  writeHtmlPreviewTunnelToken(root, PREVIEW_TOKEN);

  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  const spec = spawner.spawnCalls[0];
  assert.equal(spec.binary, '/fake/cloudflared');
  assert.deepEqual(spec.args, ['tunnel', '--no-autoupdate', 'run']);
  assert.equal(spec.env.TUNNEL_TOKEN_FILE, htmlPreviewTunnelTokenFile(root));
  assert.equal(spec.args.join(' ').includes(PREVIEW_TOKEN), false, 'token must never ride in argv');
  let state = readHtmlPreviewTunnelState(root);
  assert.equal(state.status, 'starting');
  assert.equal(state.url, 'https://preview.example.com');
  assert.equal(state.tunnelName, 'tunnel-html');

  spawner.children[0].stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=0\n'));
  state = readHtmlPreviewTunnelState(root);
  assert.equal(state.status, 'running');

  const status = readHtmlPreviewTunnelStatus({root, settings});
  assert.equal(status.ok, true);
  assert.equal(status.desired, 'on');
  assert.equal(status.status, 'running');
  assert.equal(status.tunnelName, 'tunnel-html');
  assert.equal(status.hostname, 'preview.example.com');
  assert.equal(status.port, 4001);
  assert.equal(status.url, 'https://preview.example.com');
  assert.equal(status.tokenSet, true);
  assert.equal(JSON.stringify(status).includes(PREVIEW_TOKEN), false);
  // The second tunnel must never rewrite the execution page's remote URL.
  assert.equal(readBridgeSettings(root).executionRemoteUrl, '');
  assert.equal(fs.existsSync(path.join(root, 'execution-tunnel.json')), false);

  // Intent off stops the child and clears the published URL.
  await manager.reconcile({...settings, htmlPreviewTunnel: 'off'});
  assert.equal(spawner.spawnCalls.length, 1);
  assert.equal(readHtmlPreviewTunnelState(root).status, 'stopped');
  assert.equal(readHtmlPreviewTunnelState(root).url, '');
  assert.equal(spawner.alive.size, 0);

  // setHtmlPreviewTunnelDesired flips only the intent field.
  setHtmlPreviewTunnelDesired(root, 'on');
  assert.equal(readBridgeSettings(root).htmlPreviewTunnel, 'on');
  await manager.shutdown();
});

test('html preview tunnel manager refuses missing prerequisites and backs off crashes', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager, setBinary, advance} = makeManager(root, spawner);

  // Missing token.
  await manager.reconcile(previewSettings());
  assert.equal(spawner.spawnCalls.length, 0);
  assert.equal(readHtmlPreviewTunnelState(root).status, 'error');
  assert.match(readHtmlPreviewTunnelState(root).lastError, /Token/);
  writeHtmlPreviewTunnelToken(root, PREVIEW_TOKEN);

  // Missing / invalid name (invalid saved values normalize to empty on read).
  await manager.reconcile(previewSettings({htmlPreviewTunnelName: ''}));
  assert.match(readHtmlPreviewTunnelState(root).lastError, /隧道名/);
  await manager.reconcile(previewSettings({htmlPreviewTunnelName: 'bad name'}));
  assert.match(readHtmlPreviewTunnelState(root).lastError, /请填写隧道名/);

  // Missing hostname.
  await manager.reconcile(previewSettings({htmlPreviewHostname: ''}));
  assert.match(readHtmlPreviewTunnelState(root).lastError, /固定域名/);

  // Missing cloudflared binary.
  setBinary({available: false, path: '', source: ''});
  await manager.reconcile(previewSettings());
  assert.match(readHtmlPreviewTunnelState(root).lastError, /cloudflared/);
  assert.equal(spawner.spawnCalls.length, 0);
  setBinary({available: true, path: '/fake/cloudflared', source: 'path'});

  // Starts once the prerequisites are met.
  await manager.reconcile(previewSettings());
  assert.equal(spawner.spawnCalls.length, 1);

  // Crash → error + exponential backoff before the next spawn.
  spawner.alive.delete(spawner.children[0].pid);
  spawner.children[0].emit('exit', 1);
  assert.equal(readHtmlPreviewTunnelState(root).status, 'error');
  assert.match(readHtmlPreviewTunnelState(root).lastError, /隧道进程已退出/);
  await manager.reconcile(previewSettings());
  assert.equal(spawner.spawnCalls.length, 1, 'no restart inside the backoff window');
  advance(1500);
  await manager.reconcile(previewSettings());
  assert.equal(spawner.spawnCalls.length, 2);

  // Configuration change (hostname) restarts the running child.
  await manager.reconcile(previewSettings({htmlPreviewHostname: 'other.example.com'}));
  assert.equal(spawner.spawnCalls.length, 3);
  assert.equal(spawner.isAlive(7001), false);

  // Bridge disconnected (active=false) stops the tunnel.
  await manager.reconcile(previewSettings({htmlPreviewHostname: 'other.example.com'}), {active: false});
  assert.equal(readHtmlPreviewTunnelState(root).status, 'stopped');
  assert.equal(spawner.alive.size, 0);
  await manager.shutdown();
});

// ---------- preview service ----------

test('html preview service serves shared HTML with relative assets and rejects escapes', async (t) => {
  const dir = tempRoot(t);
  const base = path.join(dir, 'site');
  fs.mkdirSync(path.join(base, 'assets'), {recursive: true});
  fs.writeFileSync(path.join(base, 'index.html'), '<!doctype html><link rel="stylesheet" href="assets/app.css"><h1>hi</h1>');
  fs.writeFileSync(path.join(base, 'assets', 'app.css'), 'h1{color:red}');
  fs.writeFileSync(path.join(base, '.env'), 'SECRET=1');
  fs.mkdirSync(path.join(base, '.git'));
  fs.writeFileSync(path.join(base, '.git', 'config'), 'secret');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside');
  let symlinkOk = false;
  try {
    fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(base, 'leak.txt'));
    symlinkOk = true;
  } catch { /* symlinks may be unavailable on Windows without privileges */ }

  let clock = 5_000_000;
  const service = createHtmlPreviewService({now: () => clock, ttlMs: 1000});
  const port = await freePort();
  t.after(() => service.close());
  assert.equal(await service.ensureStarted(port), port);
  assert.equal(service.port(), port);

  const entry = service.register({filePath: path.join(base, 'index.html'), workspace: dir});
  assert.equal(entry.slug.length >= 16, true);
  assert.equal(entry.name, 'index.html');
  assert.equal(service.entryCount(), 1);
  const htmlPath = htmlPreviewPublicPath(entry.slug, 'index.html');
  assert.equal(htmlPath, `/p/${entry.slug}/index.html`);
  assert.equal(htmlPreviewPublicUrl('preview.example.com', entry.slug, 'index.html'), `https://preview.example.com/p/${entry.slug}/index.html`);
  assert.equal(htmlPreviewContentType('a/b.CSS'), 'text/css; charset=utf-8');
  assert.equal(htmlPreviewContentType('a/b.unknown'), 'application/octet-stream');

  const html = await request(port, {path: htmlPath});
  assert.equal(html.status, 200);
  assert.match(html.headers['content-type'], /text\/html/);
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.equal(html.headers['x-content-type-options'], 'nosniff');
  assert.match(html.body, /<h1>hi<\/h1>/);

  // Relative assets resolve under the same slug prefix.
  const css = await request(port, {path: `/p/${entry.slug}/assets/app.css`});
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  assert.equal(css.body, 'h1{color:red}');

  const head = await request(port, {path: htmlPath, method: 'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(head.body, '');

  // /p/<slug> points the browser at the file URL so relative assets resolve.
  const redirect = await request(port, {path: `/p/${entry.slug}`});
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, htmlPath);

  // Traversal, dotfiles, symlink escapes and unknown slugs are all 404.
  assert.equal((await request(port, {path: `/p/${entry.slug}/../outside.txt`})).status, 404);
  assert.equal((await request(port, {path: `/p/${entry.slug}/..%2Foutside.txt`})).status, 404);
  assert.equal((await request(port, {path: `/p/${entry.slug}/%2e%2e/outside.txt`})).status, 404);
  assert.equal((await request(port, {path: `/p/${entry.slug}/.env`})).status, 404);
  assert.equal((await request(port, {path: `/p/${entry.slug}/.git/config`})).status, 404);
  if (symlinkOk) assert.equal((await request(port, {path: `/p/${entry.slug}/leak.txt`})).status, 404);
  assert.equal((await request(port, {path: '/p/aaaaaaaaaaaaaaaaaaaaaaaa/index.html'})).status, 404);
  assert.equal((await request(port, {path: '/'})).status, 404);
  assert.equal((await request(port, {path: htmlPath, method: 'POST', body: 'x'})).status, 405);

  // resolveHtmlPreviewEntryPath mirrors the same rules as a pure helper.
  assert.equal(resolveHtmlPreviewEntryPath(entry, ''), entry.filePath);
  assert.equal(resolveHtmlPreviewEntryPath(entry, 'index.html'), entry.filePath);
  assert.equal(resolveHtmlPreviewEntryPath(entry, 'assets/app.css'), fs.realpathSync(path.join(base, 'assets', 'app.css')));
  assert.equal(resolveHtmlPreviewEntryPath(entry, '../outside.txt'), '');
  assert.equal(resolveHtmlPreviewEntryPath(entry, '.env'), '');

  // Re-registering the same file keeps its slug (existing links stay valid).
  const again = service.register({filePath: path.join(base, 'index.html'), workspace: dir});
  assert.equal(again.slug, entry.slug);
  assert.equal(service.entryCount(), 1);

  // Links slide-expire: hits refresh the deadline, an idle window kills it.
  clock += 700;
  assert.equal((await request(port, {path: htmlPath})).status, 200);
  clock += 700;
  assert.equal((await request(port, {path: htmlPath})).status, 200);
  clock += 1100;
  assert.equal((await request(port, {path: htmlPath})).status, 404);
  assert.ok(HTML_PREVIEW_TTL_MS >= 60 * 60 * 1000);
});

// ---------- console API ----------

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-html-preview-console-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const envKeys = ['CURSOR_BRIDGE_HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
  const previous = {};
  for (const key of envKeys) previous[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const root = platform.pathsFor(home).config;
  fs.mkdirSync(root, {recursive: true});
  return {home, root};
}

test('console exposes html preview tunnel status and token endpoints without leaking the token', async (t) => {
  const layout = fakeHome(t);
  const logs = [];
  const {server, port} = await createControlServer({repoRoot, port: 0, log: (line) => logs.push(line)});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)?.[1];
  assert.ok(token, 'console token');
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const post = (pathname, body) => request(port, {method: 'POST', path: pathname, headers, body: JSON.stringify(body)});

  const status = JSON.parse((await request(port, {path: '/api/html-preview-tunnel', headers})).body);
  assert.equal(status.ok, true);
  assert.equal(status.desired, 'off');
  assert.equal(status.status, 'stopped');
  assert.equal(status.tunnelName, '');
  assert.equal(status.hostname, '');
  assert.equal(status.port, HTML_PREVIEW_DEFAULT_PORT);
  assert.equal(typeof status.tokenSet, 'boolean');
  assert.equal(typeof status.supervisorRunning, 'boolean');
  assert.ok(status.cloudflared && typeof status.cloudflared.available === 'boolean');

  const saved = await post('/api/html-preview-tunnel/token', {token: PREVIEW_TOKEN});
  assert.equal(saved.status, 200);
  assert.equal(saved.body.includes(PREVIEW_TOKEN), false);
  assert.equal(hasHtmlPreviewTunnelToken(layout.root), true);
  const withToken = JSON.parse((await request(port, {path: '/api/html-preview-tunnel', headers})).body);
  assert.equal(withToken.tokenSet, true);
  assert.equal(JSON.stringify(withToken).includes(PREVIEW_TOKEN), false);

  const cleared = await request(port, {method: 'DELETE', path: '/api/html-preview-tunnel/token', headers});
  assert.equal(cleared.status, 200);
  assert.equal(hasHtmlPreviewTunnelToken(layout.root), false);
  assert.equal(JSON.parse((await request(port, {path: '/api/html-preview-tunnel', headers})).body).tokenSet, false);

  const start = await post('/api/html-preview-tunnel/start', {});
  assert.equal(start.status, 409);
  assert.equal(JSON.parse(start.body).code, 'supervisor-not-running');
  assert.ok(logs.every((line) => !line.includes(PREVIEW_TOKEN)));
});

// ---------- execution service route ----------

function sql(dbPath, statement) {
  return execFileSync(SQLITE, [dbPath], {input: statement, encoding: 'utf8'});
}

function S(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function seedExecutionDb(dbPath, workspace) {
  const schema = `
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, assistant_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL, result_content TEXT, result_is_error INTEGER, completed_at_ms INTEGER, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, model_id TEXT, display_name TEXT, status TEXT NOT NULL, duration_ms INTEGER, ttft_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_tokens INTEGER, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, finish_reason TEXT, error_kind TEXT, error_message TEXT, reasoning_effort TEXT, fast INTEGER);
CREATE TABLE model_configs(model_hash TEXT, model_id TEXT, display_name TEXT, context_window_tokens INTEGER, preset_context TEXT, preset_effort TEXT, preset_fast TEXT);
`;
  const payload = JSON.stringify({
    message_id: 'p-0', role: 'user', origin: 'prompt',
    content: {kind: 'parts', parts: [{type: 'text', text: `<user_info>\nWorkspace Path: ${workspace}\n</user_info>`}]}
  });
  sql(dbPath, `${schema}
INSERT INTO conversations VALUES ('conv-preview', NULL, 1700000000000);
INSERT INTO messages VALUES ('conv-preview', 'p-0', 'user', 'prompt', ${S(payload)}, NULL, 1700000000000);
`);
}

test('execution server publishes HTML files through the preview service and tunnel state', {skip: SKIP}, async (t) => {
  const layout = fakeHome(t);
  process.env.CURSOR_BRIDGE_HOME = layout.home;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-html-preview-ws-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, 'design'), {recursive: true});
  fs.writeFileSync(path.join(workspace, 'design', 'index.html'), '<!doctype html><link rel="stylesheet" href="theme.css"><h1>preview</h1>');
  fs.writeFileSync(path.join(workspace, 'design', 'theme.css'), 'h1{color:blue}');
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'plain text');
  fs.writeFileSync(path.join(root, 'outside.html'), '<h1>outside</h1>');
  fs.mkdirSync(path.join(layout.root, 'data'), {recursive: true});
  seedExecutionDb(path.join(layout.root, 'data', 'bridge.db'), workspace);

  const previewPort = await freePort();
  const baseSettings = {
    htmlPreviewTunnel: 'on',
    htmlPreviewTunnelName: 'tunnel-html',
    htmlPreviewHostname: 'preview.example.com',
    htmlPreviewPort: previewPort
  };
  writeBridgeSettings(layout.root, baseSettings);
  writeHtmlPreviewTunnelToken(layout.root, PREVIEW_TOKEN);
  const stateFile = path.join(layout.root, 'html-preview-tunnel.json');
  fs.writeFileSync(stateFile, JSON.stringify({status: 'running', hostname: 'preview.example.com', url: 'https://preview.example.com'}));

  const {server, port} = await createExecutionServer({home: layout.home, port: 0, host: '127.0.0.1', log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const auth = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {'content-type': 'application/json'}, body: '{}'});
  assert.equal(auth.status, 200, `auth failed: ${auth.body}`);
  const token = JSON.parse(auth.body).token;
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const postPreview = (body) => request(port, {method: 'POST', path: '/api/execution/html-preview', headers, body: JSON.stringify(body)});
  const previewStatus = async () => JSON.parse((await request(port, {path: '/api/execution/html-preview', headers})).body);

  // Configuration status drives the page's long-press gate.
  assert.deepEqual(
    {configured: (await previewStatus()).configured, ready: (await previewStatus()).ready},
    {configured: true, ready: true}
  );

  // Tunnel not running yet: page reports configured-but-not-ready; POST keeps 409 with a stable code.
  fs.writeFileSync(stateFile, JSON.stringify({status: 'starting'}));
  assert.deepEqual(
    {configured: (await previewStatus()).configured, ready: (await previewStatus()).ready},
    {configured: true, ready: false}
  );
  const starting = await postPreview({conversation: 'conv-preview', path: 'design/index.html'});
  assert.equal(starting.status, 409);
  assert.equal(JSON.parse(starting.body).code, 'html_preview_tunnel_not_ready');
  fs.writeFileSync(stateFile, JSON.stringify({status: 'running', hostname: 'preview.example.com'}));
  writeBridgeSettings(layout.root, {...baseSettings, htmlPreviewTunnel: 'off'});
  // Unconfigured tunnel intent: the page hides the long-press menu entirely.
  assert.deepEqual(
    {configured: (await previewStatus()).configured, ready: (await previewStatus()).ready},
    {configured: false, ready: false}
  );
  const disabled = await postPreview({conversation: 'conv-preview', path: 'design/index.html'});
  assert.equal(disabled.status, 409);
  assert.equal(JSON.parse(disabled.body).code, 'html_preview_disabled');
  writeBridgeSettings(layout.root, baseSettings);
  // Missing token or hostname also counts as not configured.
  writeBridgeSettings(layout.root, {...baseSettings, htmlPreviewHostname: ''});
  assert.equal((await previewStatus()).configured, false);
  writeBridgeSettings(layout.root, baseSettings);
  clearHtmlPreviewTunnelToken(layout.root);
  assert.equal((await previewStatus()).configured, false);
  writeHtmlPreviewTunnelToken(layout.root, PREVIEW_TOKEN);
  assert.deepEqual(
    {configured: (await previewStatus()).configured, ready: (await previewStatus()).ready},
    {configured: true, ready: true}
  );

  // Validation: non-HTML files, paths outside the workspace, bad conversation ids.
  assert.equal((await postPreview({conversation: 'conv-preview', path: 'notes.txt'})).status, 400);
  assert.equal((await postPreview({conversation: 'conv-preview', path: '../outside.html'})).status, 403);
  assert.equal((await postPreview({conversation: 'bad id', path: 'design/index.html'})).status, 400);
  assert.equal((await postPreview({conversation: 'conv-preview', path: ''})).status, 400);

  // Happy path: absolute or workspace-relative paths both resolve inside the workspace.
  const published = await postPreview({conversation: 'conv-preview', path: 'design/index.html'});
  const publishedBody = JSON.parse(published.body);
  assert.equal(published.status, 200, published.body);
  assert.equal(publishedBody.ok, true);
  assert.equal(publishedBody.name, 'index.html');
  assert.equal(publishedBody.path, 'design/index.html');
  assert.match(publishedBody.url, /^https:\/\/preview\.example\.com\/p\/[A-Za-z0-9_-]{16,}\/index\.html$/);
  const absolute = await postPreview({conversation: 'conv-preview', path: path.join(workspace, 'design', 'index.html')});
  assert.equal(absolute.status, 200, absolute.body);
  assert.equal(JSON.parse(absolute.body).url, publishedBody.url, 'same file keeps the same link');

  // The loopback preview port serves the page and its relative asset.
  const localPath = new URL(publishedBody.url).pathname;
  const page = await request(previewPort, {path: localPath});
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /<h1>preview<\/h1>/);
  const asset = await request(previewPort, {path: localPath.replace(/index\.html$/, 'theme.css')});
  assert.equal(asset.status, 200);
  assert.equal(asset.body, 'h1{color:blue}');
});

// ---------- wiring ----------

test('remote html preview is wired across console, execution server and page scripts', () => {
  const uiHtml = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const uiJs = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  const serverJs = fs.readFileSync(path.join(repoRoot, 'control/server.js'), 'utf8');
  const executionHtml = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const executionUi = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  const bridgeJs = fs.readFileSync(path.join(repoRoot, 'bridge.js'), 'utf8');

  for (const id of ['htmlPreviewTunnelName', 'htmlPreviewHostname', 'htmlPreviewPort', 'htmlPreviewToken', 'htmlPreviewTunnelStart', 'htmlPreviewTunnelStop', 'htmlPreviewTunnelRestart', 'htmlPreviewOrigin']) {
    assert.ok(uiHtml.includes(`id="${id}"`), `ui.html missing #${id}`);
  }
  for (const token of ['loadHtmlPreviewTunnel', 'renderHtmlPreviewTunnel', 'htmlPreviewTunnelAction', 'saveHtmlPreviewToken', 'clearHtmlPreviewToken', '/api/html-preview-tunnel']) {
    assert.ok(uiJs.includes(token), `ui.js missing ${token}`);
  }
  for (const route of ['/api/html-preview-tunnel', '/api/html-preview-tunnel/start', '/api/html-preview-tunnel/stop', '/api/html-preview-tunnel/restart', '/api/html-preview-tunnel/token']) {
    assert.ok(serverJs.includes(route), `server.js missing ${route}`);
  }
  for (const id of ['remotePreviewModal', 'remotePreviewUrl', 'remotePreviewCopy', 'remotePreviewOpen']) {
    assert.ok(executionHtml.includes(`id="${id}"`), `execution.html missing #${id}`);
  }
  for (const token of ['setupWsHtmlPreviewPress', 'wsRemoteHtmlPreview', 'loadWsHtmlPreviewStatus', 'openWsHtmlPreviewMenu', 'html远程预览', 'api/execution/html-preview', 'data-ws-file', 'openRemotePreviewFallback', 'remotePreviewModal']) {
    assert.ok(executionUi.includes(token), `execution-ui.js missing ${token}`);
  }
  assert.match(executionUi, /wsHtmlPreviewPress\.ignoreClickUntil/);
  assert.match(executionUi, /ws\.htmlPreview\?\.configured/);
  assert.match(executionUi, /openSidebarMenu\(\[\s*\{icon: 'globe', label: 'html远程预览'/);
  assert.ok(bridgeJs.includes('createHtmlPreviewTunnelManager'));
  assert.ok(bridgeJs.includes('htmlPreviewTunnel.reconcile'));
  assert.ok(bridgeJs.includes('htmlPreviewTunnel.shutdown'));
  // Static guard: page scripts must keep building DOM through nodes only.
  assert.doesNotMatch(executionUi, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});
