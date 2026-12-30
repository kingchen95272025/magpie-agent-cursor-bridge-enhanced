import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {normalize as normalizeBridgeSettings, read as readBridgeSettings, write as writeBridgeSettings, settingsFile} from '../lib/bridge-settings.js';
import {
  cloudflaredAssetName,
  findCloudflaredExecutable,
  installCloudflared,
  validTunnelToken,
  writeTunnelToken,
  readTunnelToken,
  clearTunnelToken,
  hasTunnelToken,
  executionTunnelTokenFile,
  createExecutionTunnelManager,
  readExecutionTunnelState,
  readExecutionTunnelStatus,
  requestExecutionUrlNotify
} from '../lib/execution-tunnel.js';
import {createControlServer} from '../control/server.js';
import {hasNotifyMailPassword, writeNotifyMailPassword} from '../lib/mail-notify.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY_A = 'A'.repeat(32);

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-tunnel-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function armedSettings(extra = {}) {
  return normalizeBridgeSettings({
    executionAccessRequired: true,
    executionAccessKeys: [{id: 'ek_a', name: '手机', key: KEY_A, enabled: true, createdAt: 1}],
    ...extra
  });
}

function notifySettings(extra = {}) {
  return armedSettings({
    executionTunnel: 'on',
    executionTunnelProvider: 'quick',
    executionPort: 13590,
    executionNotifyEmail: 'on',
    executionNotifySmtpHost: 'smtp.qq.com',
    executionNotifySmtpPort: 465,
    executionNotifySmtpUser: 'me@qq.com',
    executionNotifyEmailTo: 'dest@example.com',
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
  let healthy = true;
  let binary = {available: true, path: '/fake/cloudflared', source: 'path'};
  const manager = createExecutionTunnelManager({
    root,
    home: root,
    spawnTunnel: spawner.spawnTunnel,
    kill: spawner.kill,
    isAlive: spawner.isAlive,
    findBinary: () => binary,
    probeExecution: async () => healthy,
    pickMetricsPort: async () => 0,
    log: () => {},
    errorLog: () => {},
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    ...overrides
  });
  return {
    manager,
    setHealthy: (value) => { healthy = value; },
    setBinary: (value) => { binary = value; },
    advance: (ms) => { clock += ms; },
    now: () => clock
  };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test('cloudflared asset names map known platforms only', () => {
  assert.equal(cloudflaredAssetName('darwin', 'arm64'), 'cloudflared-darwin-arm64.tgz');
  assert.equal(cloudflaredAssetName('darwin', 'x64'), 'cloudflared-darwin-amd64.tgz');
  assert.equal(cloudflaredAssetName('linux', 'x64'), 'cloudflared-linux-amd64');
  assert.equal(cloudflaredAssetName('linux', 'arm64'), 'cloudflared-linux-arm64');
  assert.equal(cloudflaredAssetName('win32', 'x64'), 'cloudflared-windows-amd64.exe');
  assert.equal(cloudflaredAssetName('freebsd', 'x64'), '');
});

test('tunnel token validation and the 0600 token file', (t) => {
  const root = tempRoot(t);
  const token = 'x'.repeat(80);
  assert.equal(validTunnelToken('short'), '');
  assert.equal(validTunnelToken('has space'.repeat(10)), '');
  assert.equal(validTunnelToken(token), token);
  assert.equal(hasTunnelToken(root), false);
  assert.throws(() => writeTunnelToken(root, 'short'), /Token 格式无效/);
  writeTunnelToken(root, token);
  assert.equal(hasTunnelToken(root), true);
  assert.equal(readTunnelToken(root), token);
  if (process.platform !== 'win32') assert.equal(fs.statSync(executionTunnelTokenFile(root)).mode & 0o777, 0o600);
  clearTunnelToken(root);
  assert.equal(hasTunnelToken(root), false);
});

test('cloudflared discovery prefers env, setting, tools dir and PATH in that order', (t) => {
  const root = tempRoot(t);
  const home = tempRoot(t);
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools, {recursive: true});
  const executable = (file) => {
    fs.writeFileSync(file, 'bin');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  };
  const downloaded = path.join(tools, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  executable(downloaded);
  assert.deepEqual(findCloudflaredExecutable({root, settings: {}, environment: {}, home, platformName: process.platform}), {available: true, path: downloaded, source: 'downloaded'});
  const settingPath = path.join(home, 'custom-cloudflared');
  executable(settingPath);
  assert.equal(findCloudflaredExecutable({root, settings: {executionTunnelBinary: '~/custom-cloudflared'}, environment: {}, home}).source, 'setting');
  const envPath = path.join(home, 'env-cloudflared');
  executable(envPath);
  assert.equal(findCloudflaredExecutable({root, settings: {executionTunnelBinary: '~/custom-cloudflared'}, environment: {CURSOR_BRIDGE_CLOUDFLARED: envPath}, home}).source, 'env');
  const pathDir = tempRoot(t);
  const pathBin = path.join(pathDir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  executable(pathBin);
  const emptyRoot = tempRoot(t);
  const fromPath = findCloudflaredExecutable({root: emptyRoot, settings: {}, environment: {PATH: pathDir}, home, platformName: process.platform});
  assert.equal(fromPath.available, true);
  assert.equal(fromPath.source, 'path');
  assert.equal(findCloudflaredExecutable({root: emptyRoot, settings: {}, environment: {}, home, platformName: process.platform}).available, false);
});

test('installCloudflared verifies the release digest before touching the tools dir', async (t) => {
  const root = tempRoot(t);
  const content = Buffer.from('#!/bin/sh\necho cloudflared version 2026.12.2\n');
  const digest = createHash('sha256').update(content).digest('hex');
  const release = (digest_) => ({
    ok: true,
    json: async () => ({
      tag_name: '2026.12.2',
      assets: [{name: 'cloudflared-linux-amd64', digest: digest_ ? `sha256:${digest_}` : '', browser_download_url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64'}]
    })
  });
  const download = (url, dest) => fs.promises.writeFile(dest, content);
  const probeVersion = async () => '2026.12.2';
  const installed = await installCloudflared({root, platformName: 'linux', arch: 'x64', fetchImpl: async () => release(digest), download, probeVersion, log: () => {}});
  assert.equal(installed.version, '2026.12.2');
  assert.equal(installed.path, path.join(root, 'tools', 'cloudflared'));
  assert.equal(fs.readFileSync(installed.path).toString(), content.toString());
  if (process.platform !== 'win32') assert.equal(fs.statSync(installed.path).mode & 0o777, 0o700);
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'cloudflared.json'), 'utf8'));
  assert.equal(meta.sha256, digest);
  assert.equal(meta.asset, 'cloudflared-linux-amd64');

  // Missing digest aborts (fail closed) and leaves no binary behind.
  const fresh = tempRoot(t);
  await assert.rejects(
    () => installCloudflared({root: fresh, platformName: 'linux', arch: 'x64', fetchImpl: async () => release(''), download, probeVersion}),
    /缺少 sha256 摘要/
  );
  assert.equal(fs.existsSync(path.join(fresh, 'tools', 'cloudflared')), false);

  // Mismatched content is rejected too.
  const bad = tempRoot(t);
  const wrong = '0'.repeat(64);
  await assert.rejects(
    () => installCloudflared({root: bad, platformName: 'linux', arch: 'x64', fetchImpl: async () => release(wrong), download, probeVersion}),
    /sha256 不匹配/
  );
  assert.equal(fs.existsSync(path.join(bad, 'tools', 'cloudflared')), false);

  // Unsupported platform fails before any network call.
  await assert.rejects(
    () => installCloudflared({root: tempRoot(t), platformName: 'freebsd', arch: 'x64', fetchImpl: async () => { throw new Error('should not fetch'); }}),
    /暂不支持一键安装/
  );
});

test('tunnel manager requires armed access control, a healthy service and cloudflared', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager, setHealthy, setBinary} = makeManager(root, spawner);

  // required=false -> refused (never expose without keys)
  await manager.reconcile(normalizeBridgeSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590}));
  assert.equal(spawner.spawnCalls.length, 0);
  assert.equal(readExecutionTunnelState(root).status, 'error');
  assert.match(readExecutionTunnelState(root).lastError, /未启用访问控制|连接密钥/);

  // required=true but all keys disabled -> refused
  await manager.reconcile(armedSettings({executionTunnel: 'on', executionAccessKeys: [{id: 'ek_a', key: KEY_A, enabled: false}]}));
  assert.equal(spawner.spawnCalls.length, 0);

  // execution service unhealthy -> waiting
  setHealthy(false);
  await manager.reconcile(armedSettings({executionTunnel: 'on', executionPort: 13590}));
  assert.equal(spawner.spawnCalls.length, 0);
  assert.equal(readExecutionTunnelState(root).status, 'waiting');

  // cloudflared missing -> error
  setHealthy(true);
  setBinary({available: false, path: '', source: ''});
  await manager.reconcile(armedSettings({executionTunnel: 'on', executionPort: 13590}));
  assert.equal(spawner.spawnCalls.length, 0);
  assert.match(readExecutionTunnelState(root).lastError, /cloudflared/);
  await manager.shutdown();
});

test('quick tunnel captures the random URL, backfills executionRemoteUrl and updates on change', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager} = makeManager(root, spawner);
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  writeBridgeSettings(root, settings);

  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  const spec = spawner.spawnCalls[0];
  assert.equal(spec.binary, '/fake/cloudflared');
  assert.deepEqual(spec.args, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:13590']);
  assert.equal(spec.env.TUNNEL_TOKEN_FILE, undefined);
  assert.equal(readExecutionTunnelState(root).status, 'starting');
  assert.equal(readBridgeSettings(root).executionRemoteUrl, '');

  const child = spawner.children[0];
  child.stdout.emit('data', Buffer.from('INF Your quick Tunnel has been created! Visit it at https://first-tunnel.trycloudflare.com\n'));
  await tick();
  let state = readExecutionTunnelState(root);
  assert.equal(state.status, 'running');
  assert.equal(state.url, 'https://first-tunnel.trycloudflare.com');
  assert.equal(state.lastAutoUrl, 'https://first-tunnel.trycloudflare.com');
  assert.equal(readBridgeSettings(root).executionRemoteUrl, 'https://first-tunnel.trycloudflare.com');

  // A later URL from a reconnect replaces the old one.
  child.stdout.emit('data', Buffer.from('INF |  https://second-tunnel.trycloudflare.com  |\n'));
  await tick();
  state = readExecutionTunnelState(root);
  assert.equal(state.url, 'https://second-tunnel.trycloudflare.com');
  assert.equal(readBridgeSettings(root).executionRemoteUrl, 'https://second-tunnel.trycloudflare.com');

  // Stopping clears an auto-filled remote URL and kills the child.
  await manager.reconcile({...settings, executionTunnel: 'off'});
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'stopped');
  assert.equal(state.pid, null);
  assert.equal(state.url, '');
  assert.equal(readBridgeSettings(root).executionRemoteUrl, '');
  assert.equal(spawner.alive.has(child.pid), false);
  await manager.shutdown();
});

test('the tunnel follows connection activity: inactive stops it, reconnect restarts it', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager} = makeManager(root, spawner, {sendMailNotice: async () => ({sent: false})});
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  writeBridgeSettings(root, settings);
  await manager.reconcile(settings, {active: true});
  assert.equal(spawner.spawnCalls.length, 1);
  // Bridge disconnected: the tunnel stops with the execution service (issue #52).
  await manager.reconcile(settings, {active: false});
  assert.equal(spawner.alive.size, 0);
  assert.equal(readExecutionTunnelState(root).status, 'stopped');
  // Reconnect restarts it from the saved intent.
  await manager.reconcile(settings, {active: true});
  assert.equal(spawner.spawnCalls.length, 2);
  await manager.shutdown();
});

test('named-token tunnel uses TUNNEL_TOKEN_FILE (never argv) and a fixed https URL', async (t) => {
  const root = tempRoot(t);
  const token = 'Z'.repeat(90);
  writeTunnelToken(root, token);
  const spawner = makeSpawner();
  const {manager} = makeManager(root, spawner);
  const settings = armedSettings({
    executionTunnel: 'on',
    executionTunnelProvider: 'named-token',
    executionTunnelHostname: 'cursor.example.com',
    executionPort: 13590
  });
  writeBridgeSettings(root, settings);

  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  const spec = spawner.spawnCalls[0];
  assert.deepEqual(spec.args, ['tunnel', '--no-autoupdate', 'run']);
  assert.ok(spec.args.every((arg) => !arg.includes(token)), 'the token never appears in argv');
  assert.equal(spec.env.TUNNEL_TOKEN_FILE, executionTunnelTokenFile(root));
  let state = readExecutionTunnelState(root);
  assert.equal(state.status, 'starting');
  assert.equal(state.url, 'https://cursor.example.com');
  assert.equal(readBridgeSettings(root).executionRemoteUrl, 'https://cursor.example.com');
  const child = spawner.children[0];
  child.stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=0\n'));
  await tick();
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'running');

  // Port change on a fixed-domain tunnel only warns (route lives in Cloudflare).
  await manager.reconcile({...settings, executionPort: 13600});
  await tick();
  state = readExecutionTunnelState(root);
  assert.equal(spawner.spawnCalls.length, 1, 'named tunnels do not restart on a local port change');
  assert.match(state.warning, /13600/);
  assert.equal(state.status, 'running');

  await manager.shutdown();
});

test('named-config tunnel runs with --config and cwd at the config directory; missing config is refused', async (t) => {
  const root = tempRoot(t);
  const configDir = path.join(root, 'cf');
  fs.mkdirSync(configDir, {recursive: true});
  const configPath = path.join(configDir, 'config.yml');
  fs.writeFileSync(configPath, 'tunnel: demo\ningress:\n  - hostname: cursor.example.com\n    service: http://127.0.0.1:13590\n');
  const spawner = makeSpawner();
  const {manager} = makeManager(root, spawner);
  const settings = armedSettings({
    executionTunnel: 'on',
    executionTunnelProvider: 'named-config',
    executionTunnelHostname: 'cursor.example.com',
    executionTunnelConfigPath: configPath,
    executionPort: 13590
  });
  writeBridgeSettings(root, settings);

  await manager.reconcile({...settings, executionTunnelConfigPath: path.join(configDir, 'missing.yml')});
  assert.equal(spawner.spawnCalls.length, 0);
  assert.match(readExecutionTunnelState(root).lastError, /配置文件不存在/);

  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  const spec = spawner.spawnCalls[0];
  assert.deepEqual(spec.args, ['tunnel', '--no-autoupdate', '--config', configPath, 'run']);
  assert.equal(spec.cwd, configDir);
  assert.equal(readExecutionTunnelState(root).url, 'https://cursor.example.com');
  await manager.shutdown();
});

test('a crashing tunnel is restarted with backoff and a config change restarts immediately', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager, advance} = makeManager(root, spawner);
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  await manager.reconcile(settings);
  const first = spawner.children[0];
  spawner.alive.delete(first.pid);
  first.emit('exit', 1);
  let state = readExecutionTunnelState(root);
  assert.equal(state.status, 'error');
  assert.equal(state.restarts, 1);

  // Before the backoff elapses nothing is started.
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  advance(60_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 2, 'restart after the backoff window');

  // Changing the port restarts a quick tunnel right away.
  const second = spawner.children[1];
  assert.ok(second);
  await manager.reconcile({...settings, executionPort: 13650});
  assert.equal(spawner.spawnCalls.length, 3);
  assert.ok(spawner.spawnCalls[2].args.includes('http://127.0.0.1:13650'));
  await manager.shutdown();
});

test('readExecutionTunnelStatus exposes state without secrets', (t) => {
  const root = tempRoot(t);
  writeTunnelToken(root, 'T'.repeat(60));
  writeBridgeSettings(root, {
    executionAccessRequired: true,
    executionAccessKeys: [{id: 'ek_a', key: KEY_A, enabled: true}],
    executionTunnel: 'on',
    executionTunnelProvider: 'named-token',
    executionTunnelHostname: 'cursor.example.com'
  });
  const status = readExecutionTunnelStatus({root});
  assert.equal(status.desired, 'on');
  assert.equal(status.provider, 'named-token');
  assert.equal(status.hostname, 'cursor.example.com');
  assert.equal(status.armed, true);
  assert.equal(status.tokenSet, true);
  assert.equal(JSON.stringify(status).includes('T'.repeat(60)), false, 'the token is never returned');
  assert.equal(status.notify.enabled, false);
  assert.equal(status.notify.passwordSet, false);
  assert.equal(status.notify.problem, '');
  assert.equal(status.notify.lastNotifiedUrl, '');
  assert.equal(status.retryAt, '');
});

// ---------- control console API ----------

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-tunnel-console-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  // createControlServer resolves paths from CURSOR_BRIDGE_HOME, but pathsFor
  // still reads the platform config-dir env vars (APPDATA on Windows, XDG on
  // Linux; macOS ignores XDG). Redirect all of them to the temp home so every
  // test gets a fresh settings file and its own lastGood cache entry.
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

async function consoleSession(t, logs = [], serverOptions = {}) {
  const layout = fakeHome(t);
  const {server, port} = await createControlServer({repoRoot, port: 0, log: (line) => logs.push(line), ...serverOptions});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)?.[1];
  assert.ok(token, 'console token');
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const post = (pathname, body) => request(port, {method: 'POST', path: pathname, headers, body: JSON.stringify(body)});
  return {layout, port, headers, post};
}

test('a crash loop backs off exponentially until the tunnel stays up past the grace window', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager, advance} = makeManager(root, spawner);
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  writeBridgeSettings(root, settings);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);

  // First crash -> 1s backoff.
  spawner.alive.delete(spawner.children[0].pid);
  spawner.children[0].emit('exit', 1);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1, 'no restart before the 1s backoff');
  advance(1100);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 2);

  // Second crash immediately (never reached the grace window) -> 2s backoff.
  spawner.alive.delete(spawner.children[1].pid);
  spawner.children[1].emit('exit', 1);
  advance(1100);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 2, 'second crash must wait 2s, not 1s');
  advance(1100);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 3);

  // Surviving the grace window resets the backoff for a later crash.
  advance(9000);
  await manager.reconcile(settings);
  spawner.alive.delete(spawner.children[2].pid);
  spawner.children[2].emit('exit', 1);
  advance(1100);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 4);
  await manager.shutdown();
});

test('shutdown during an in-flight probe never spawns cloudflared afterwards', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  let releaseProbe = null;
  const manager = createExecutionTunnelManager({
    root,
    home: root,
    spawnTunnel: spawner.spawnTunnel,
    kill: spawner.kill,
    isAlive: spawner.isAlive,
    findBinary: () => ({available: true, path: '/fake/cloudflared', source: 'path'}),
    probeExecution: () => new Promise((resolve) => { releaseProbe = resolve; }),
    pickMetricsPort: async () => 0,
    log: () => {},
    errorLog: () => {},
    now: () => 1_000_000,
    sleep: async () => {}
  });
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  const running = manager.reconcile(settings);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(typeof releaseProbe, 'function', 'reconcile is waiting on the probe');
  const stopping = manager.shutdown();
  releaseProbe(true);
  await Promise.all([running, stopping]);
  assert.equal(spawner.spawnCalls.length, 0, 'stopped manager must not spawn after the probe');
});

test('disabling or removing the last enabled key turns the tunnel intent off', async (t) => {
  const {layout, post} = await consoleSession(t);
  const added = JSON.parse((await post('/api/execution-keys', {action: 'add', name: '唯一'})).body);
  writeBridgeSettings(layout.root, {...readBridgeSettings(layout.root), executionTunnel: 'on'});
  const disabled = JSON.parse((await post('/api/execution-keys', {action: 'update', id: added.key.id, enabled: false})).body);
  assert.equal(disabled.settings.executionTunnel, 'off');
  assert.equal(disabled.settings.executionAccessRequired, true);
  writeBridgeSettings(layout.root, {...readBridgeSettings(layout.root), executionTunnel: 'on'});
  const removed = JSON.parse((await post('/api/execution-keys', {action: 'remove', id: added.key.id})).body);
  assert.equal(removed.settings.executionTunnel, 'off');
});

test('console settings save refuses a corrupt settings file instead of writing defaults', async (t) => {
  const {layout, headers, port} = await consoleSession(t);
  const file = path.join(layout.root, 'bridge-settings.json');
  fs.writeFileSync(file, '{corrupt');
  const res = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({executionPort: 13590})});
  assert.equal(res.status, 400);
  assert.equal(fs.readFileSync(file, 'utf8'), '{corrupt', 'the corrupt file must stay untouched');
});

test('console /api/execution-keys manages the multi-key list and never logs key material', async (t) => {
  const logs = [];
  const {layout, post, headers, port} = await consoleSession(t, logs);

  const added = await post('/api/execution-keys', {action: 'add', name: '我的手机'});
  assert.equal(added.status, 200, added.body);
  const addedBody = JSON.parse(added.body);
  assert.match(addedBody.key.id, /^ek_[0-9a-f]{12}$/);
  assert.match(addedBody.key.key, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(addedBody.key.name, '我的手机');
  assert.equal(addedBody.key.enabled, true);
  assert.equal(addedBody.settings.executionAccessRequired, true);
  assert.equal(addedBody.settings.executionDefaultKeyId, addedBody.key.id);
  assert.ok(logs.every((line) => !line.includes(addedBody.key.key)), 'generated keys never reach the log');
  // Saving the generic settings form also logs a redacted view (never the key).
  const savedSettings = await post('/api/settings', {executionPort: 13590});
  assert.equal(savedSettings.status, 200);
  assert.ok(logs.some((line) => line.includes('bridge settings saved:') && line.includes('"key":"***"')), 'saved settings are logged redacted');
  assert.ok(logs.every((line) => !line.includes(addedBody.key.key)));

  const id = addedBody.key.id;
  const renamed = await post('/api/execution-keys', {action: 'update', id, name: '改名', enabled: false});
  assert.equal(renamed.status, 200);
  const renamedSettings = JSON.parse(renamed.body).settings;
  assert.equal(renamedSettings.executionAccessKeys[0].name, '改名');
  assert.equal(renamedSettings.executionAccessKeys[0].enabled, false);

  // Generated keys are never printed by a manual add either.
  const second = await post('/api/execution-keys', {action: 'add', name: '备用'});
  const secondBody = JSON.parse(second.body);
  assert.equal(secondBody.settings.executionAccessKeys.length, 2);
  assert.ok(logs.every((line) => !line.includes(secondBody.key.key)));
  assert.equal(secondBody.settings.executionDefaultKeyId, id, 'an existing default is kept');

  const setDefault = await post('/api/execution-keys', {action: 'set-default', id: secondBody.key.id});
  assert.equal(JSON.parse(setDefault.body).settings.executionDefaultKeyId, secondBody.key.id);

  const regenerated = await post('/api/execution-keys', {action: 'regenerate', id: secondBody.key.id});
  const regeneratedBody = JSON.parse(regenerated.body);
  assert.equal(regeneratedBody.settings.executionAccessKeys[1].id, secondBody.key.id);
  assert.notEqual(regeneratedBody.settings.executionAccessKeys[1].key, secondBody.key.key);
  assert.ok(logs.every((line) => !line.includes(regeneratedBody.settings.executionAccessKeys[1].key)));

  // Manual key validation.
  const badKey = await post('/api/execution-keys', {action: 'add', key: 'short'});
  assert.equal(badKey.status, 400);
  assert.match(JSON.parse(badKey.body).error, /16–64/);
  const manual = await post('/api/execution-keys', {action: 'add', key: 'M'.repeat(20)});
  assert.equal(manual.status, 200);
  assert.equal(JSON.parse(manual.body).key.key, 'M'.repeat(20));

  // Removing the default key clears the default (resolver falls back to the first enabled key).
  await post('/api/execution-keys', {action: 'set-default', id: secondBody.key.id});
  const removed = await post('/api/execution-keys', {action: 'remove', id: secondBody.key.id});
  const removedSettings = JSON.parse(removed.body).settings;
  assert.equal(removedSettings.executionDefaultKeyId, '');
  assert.equal(removedSettings.executionAccessKeys.some((entry) => entry.id === secondBody.key.id), false);

  // Turning access control off also stops the tunnel intent.
  writeBridgeSettings(layout.root, {...readBridgeSettings(layout.root), executionTunnel: 'on'});
  const off = await post('/api/execution-keys', {action: 'set-required', required: false});
  const offSettings = JSON.parse(off.body).settings;
  assert.equal(offSettings.executionAccessRequired, false);
  assert.equal(offSettings.executionTunnel, 'off');
  const missing = await post('/api/execution-keys', {action: 'remove', id: 'ek_missing'});
  assert.equal(missing.status, 404);

  // Token write/DELETE never echoes the token.
  const tokenValue = 'Q'.repeat(80);
  const savedToken = await post('/api/execution-tunnel/token', {token: tokenValue});
  assert.equal(savedToken.status, 200);
  assert.equal(savedToken.body.includes(tokenValue), false);
  assert.equal(hasTunnelToken(layout.root), true);
  const status = JSON.parse((await request(port, {path: '/api/execution-tunnel', headers})).body);
  assert.equal(status.tokenSet, true);
  assert.equal(JSON.stringify(status).includes(tokenValue), false);
  const cleared = await request(port, {method: 'DELETE', path: '/api/execution-tunnel/token', headers});
  assert.equal(cleared.status, 200);
  assert.equal(hasTunnelToken(layout.root), false);
  assert.equal(JSON.parse((await request(port, {path: '/api/execution-tunnel', headers})).body).tokenSet, false);
});

test('console tunnel start is refused without a running supervisor and exposes the expected status shape', async (t) => {
  const {post, headers, port} = await consoleSession(t);
  const status = JSON.parse((await request(port, {path: '/api/execution-tunnel', headers})).body);
  assert.equal(status.ok, true);
  assert.equal(status.desired, 'off');
  assert.equal(status.status, 'stopped');
  assert.equal(typeof status.armed, 'boolean');
  assert.equal(typeof status.tokenSet, 'boolean');
  assert.ok(status.cloudflared && typeof status.cloudflared.available === 'boolean');
  assert.ok(status.execution && typeof status.execution.running === 'boolean');
  assert.equal(status.supervisorRunning, false);

  const start = await post('/api/execution-tunnel/start', {});
  assert.equal(start.status, 409);
  assert.equal(JSON.parse(start.body).code, 'supervisor-not-running');
});

// ---------- email notification on quick-tunnel URL changes ----------

test('quick tunnel URL changes are emailed once each; a cooldown keeps only the newest address', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const sent = [];
  const {manager, advance} = makeManager(root, spawner, {
    sendMailNotice: async (payload) => {
      sent.push(payload);
      return {ok: true};
    }
  });
  const settings = notifySettings();
  writeBridgeSettings(root, settings);
  writeNotifyMailPassword(root, 'abcd efg hijk lmnop');

  await manager.reconcile(settings);
  const child = spawner.children[0];
  child.stdout.emit('data', Buffer.from('INF Your quick Tunnel has been created! Visit it at https://first-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://first-tunnel.trycloudflare.com');
  assert.equal(sent[0].previousUrl, '');
  assert.equal(sent[0].password, 'abcdefghijklmnop');
  assert.equal(sent[0].settings.executionNotifySmtpHost, 'smtp.qq.com');
  let state = readExecutionTunnelState(root);
  assert.equal(state.lastNotifiedUrl, 'https://first-tunnel.trycloudflare.com');
  assert.ok(state.lastNotifyAt);
  assert.equal(state.lastNotifyError, '');
  assert.equal(state.pendingNotifyUrl, '');

  // Re-printing the same URL (reconnect logs) never resends.
  child.stdout.emit('data', Buffer.from('INF https://first-tunnel.trycloudflare.com\n'));
  await tick();
  await manager.reconcile(settings);
  await tick();
  assert.equal(sent.length, 1);

  // A change inside the cooldown window is only queued.
  advance(1000);
  child.stdout.emit('data', Buffer.from('INF https://second-tunnel.trycloudflare.com\n'));
  await tick();
  await manager.reconcile(settings);
  await tick();
  assert.equal(sent.length, 1);
  state = readExecutionTunnelState(root);
  assert.equal(state.pendingNotifyUrl, 'https://second-tunnel.trycloudflare.com');

  // Another change still inside the window replaces the queued address.
  advance(1000);
  child.stdout.emit('data', Buffer.from('INF https://third-tunnel.trycloudflare.com\n'));
  await tick();
  state = readExecutionTunnelState(root);
  assert.equal(state.pendingNotifyUrl, 'https://third-tunnel.trycloudflare.com');

  // Once the cooldown elapses, a reconcile tick sends exactly the newest one.
  advance(10 * 60 * 1000);
  await manager.reconcile(settings);
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].url, 'https://third-tunnel.trycloudflare.com');
  assert.equal(sent[1].previousUrl, 'https://first-tunnel.trycloudflare.com');
  state = readExecutionTunnelState(root);
  assert.equal(state.lastNotifiedUrl, 'https://third-tunnel.trycloudflare.com');
  assert.equal(state.pendingNotifyUrl, '');
  assert.equal(state.lastNotifyError, '');
  await manager.shutdown();
});

test('a quick tunnel that never prints a URL is killed and restarted after the start timeout', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager, advance} = makeManager(root, spawner, {quickStartTimeoutMs: 45_000});
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  writeBridgeSettings(root, settings);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  const first = spawner.children[0];
  assert.equal(readExecutionTunnelState(root).status, 'starting');

  // Still inside the timeout window: nothing is killed or restarted.
  advance(44_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  assert.equal(spawner.alive.has(first.pid), true);
  assert.equal(readExecutionTunnelState(root).status, 'starting');

  // Past the deadline: the stuck child is killed and a backoff restart is scheduled.
  advance(2_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  assert.equal(spawner.alive.has(first.pid), false);
  let state = readExecutionTunnelState(root);
  assert.equal(state.status, 'error');
  assert.equal(state.pid, null);
  assert.equal(state.restarts, 1);
  assert.match(state.lastError, /快速隧道启动超时（45 秒内未分配到地址）/);

  // The crash backoff respawns a fresh cloudflared, which then receives a URL.
  advance(1100);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 2);
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'starting');
  spawner.children[1].stdout.emit('data', Buffer.from('INF https://recovered-tunnel.trycloudflare.com\n'));
  await tick();
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'running');
  assert.equal(state.url, 'https://recovered-tunnel.trycloudflare.com');
  await manager.shutdown();
});

test('a quick tunnel rate-limited with HTTP 429 explains it, backs off slowly and honors the cooldown across restarts', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager, advance, now} = makeManager(root, spawner);
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  writeBridgeSettings(root, settings);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);

  const rateLimitExit = (index) => {
    const child = spawner.children[index];
    spawner.alive.delete(child.pid);
    child.stderr.emit('data', Buffer.from('INF Requesting new quick Tunnel on trycloudflare.com...\nquick tunnel provisioning failed with status 429\n'));
    child.emit('exit', 1);
  };

  // cloudflared's provisioning API rejects the egress IP: explain the limit
  // instead of surfacing the raw cloudflared line and wait 30s (not 1s).
  rateLimitExit(0);
  assert.equal(now(), 1_000_000);
  let state = readExecutionTunnelState(root);
  assert.equal(state.status, 'error');
  assert.equal(state.restarts, 1);
  assert.match(state.lastError, /Cloudflare 快速隧道创建被限流（HTTP 429 Too Many Requests）/);
  assert.match(state.lastError, /固定域名/);
  assert.doesNotMatch(state.lastError, /隧道进程已退出/);
  assert.equal(state.retryAt, new Date(1_030_000).toISOString());
  assert.equal(state.rateLimitedUntil, new Date(1_030_000).toISOString());

  // The normal 1s crash backoff is not used for rate limits.
  advance(1_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 1);
  advance(29_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 2);
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'starting');
  assert.equal(state.retryAt, '');
  assert.equal(state.rateLimitedUntil, '');

  // A second 429 doubles the wait (60s).
  rateLimitExit(1);
  state = readExecutionTunnelState(root);
  assert.equal(state.retryAt, new Date(1_090_000).toISOString());

  // A manual off→on toggle (console 重启隧道) does not bypass the cooldown.
  await manager.reconcile({...settings, executionTunnel: 'off'});
  assert.equal(readExecutionTunnelState(root).status, 'stopped');
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 2, 'an off→on toggle must not hit the rate-limited API early');
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'error');
  assert.match(state.lastError, /限流/);
  assert.equal(state.retryAt, new Date(1_090_000).toISOString());

  advance(59_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 2);
  advance(1_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 3);

  // Third 429: 120s. Once a URL arrives the rate-limit state is cleared and a
  // later ordinary crash is back on the normal 1s backoff.
  rateLimitExit(2);
  assert.equal(readExecutionTunnelState(root).retryAt, new Date(1_210_000).toISOString());
  advance(120_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 4);
  spawner.children[3].stdout.emit('data', Buffer.from('INF https://recovered-429.trycloudflare.com\n'));
  await tick();
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'running');
  assert.equal(state.url, 'https://recovered-429.trycloudflare.com');
  assert.equal(state.rateLimitedUntil, '');
  // Surviving the 8s grace window resets the ordinary crash backoff.
  advance(9_000);
  await manager.reconcile(settings);
  spawner.alive.delete(spawner.children[3].pid);
  spawner.children[3].emit('exit', 1);
  state = readExecutionTunnelState(root);
  assert.equal(state.retryAt, new Date(1_220_000).toISOString(), 'ordinary crashes keep the 1s backoff');
  advance(1_000);
  await manager.reconcile(settings);
  assert.equal(spawner.spawnCalls.length, 5);
  await manager.shutdown();
});

test('quick tunnel 429 retries double up to the configured maximum backoff', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const {manager, advance, now} = makeManager(root, spawner, {
    quickRateLimitBackoffMs: 1_000,
    quickRateLimitMaxBackoffMs: 3_000
  });
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  await manager.reconcile(settings);
  const delays = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const child = spawner.children[attempt];
    spawner.alive.delete(child.pid);
    child.stderr.emit('data', Buffer.from('quick tunnel provisioning failed with status 429: Too Many Requests\n'));
    child.emit('exit', 1);
    const state = readExecutionTunnelState(root);
    assert.equal(state.status, 'error');
    assert.match(state.lastError, /HTTP 429 Too Many Requests/);
    const delay = Date.parse(state.retryAt) - now();
    delays.push(delay);
    advance(delay);
    await manager.reconcile(settings);
  }
  assert.deepEqual(delays, [1_000, 2_000, 3_000, 3_000]);
  assert.equal(spawner.spawnCalls.length, 5);
  await manager.shutdown();
});

test('a quick tunnel 429 cooldown survives a bridge restart', async (t) => {
  const root = tempRoot(t);
  const settings = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  const spawner1 = makeSpawner();
  const one = makeManager(root, spawner1);
  await one.manager.reconcile(settings);
  const child = spawner1.children[0];
  spawner1.alive.delete(child.pid);
  child.stderr.emit('data', Buffer.from('quick tunnel provisioning failed with status 429\n'));
  child.emit('exit', 1);
  const limited = readExecutionTunnelState(root);
  assert.match(limited.lastError, /限流/);
  assert.equal(limited.retryAt, new Date(1_030_000).toISOString());
  await one.manager.shutdown();

  // 重启桥接控制台: the new supervisor must wait out the saved cooldown.
  const spawner2 = makeSpawner();
  const two = makeManager(root, spawner2);
  await two.manager.reconcile(settings);
  assert.equal(spawner2.spawnCalls.length, 0, 'no provisioning request right after a bridge restart');
  let state = readExecutionTunnelState(root);
  assert.equal(state.status, 'error');
  assert.match(state.lastError, /限流/);
  assert.equal(state.retryAt, new Date(1_030_000).toISOString());

  two.advance(29_000);
  await two.manager.reconcile(settings);
  assert.equal(spawner2.spawnCalls.length, 0);
  two.advance(1_000);
  await two.manager.reconcile(settings);
  assert.equal(spawner2.spawnCalls.length, 1);
  state = readExecutionTunnelState(root);
  assert.equal(state.status, 'starting');
  await two.manager.shutdown();
});

test('a failed URL notification is recorded and retried after the retry window', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const sent = [];
  let failing = true;
  const {manager, advance} = makeManager(root, spawner, {
    sendMailNotice: async (payload) => {
      if (failing) throw new Error('smtp unavailable');
      sent.push(payload);
      return {ok: true};
    }
  });
  const settings = notifySettings();
  writeBridgeSettings(root, settings);
  writeNotifyMailPassword(root, 'abcd efg hijk lmnop');

  await manager.reconcile(settings);
  spawner.children[0].stdout.emit('data', Buffer.from('INF https://first-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 0);
  let state = readExecutionTunnelState(root);
  assert.match(state.lastNotifyError, /邮件通知发送失败：smtp unavailable/);
  assert.equal(state.pendingNotifyUrl, 'https://first-tunnel.trycloudflare.com');
  assert.equal(state.lastNotifiedUrl, '');

  failing = false;
  advance(61_000);
  await manager.reconcile(settings);
  await tick();
  assert.equal(sent.length, 1);
  state = readExecutionTunnelState(root);
  assert.equal(state.lastNotifiedUrl, 'https://first-tunnel.trycloudflare.com');
  assert.equal(state.lastNotifyError, '');
  assert.equal(state.pendingNotifyUrl, '');
  await manager.shutdown();
});

test('three failed sends pause the retry until the notification config changes', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  let attempts = 0;
  let failing = true;
  const {manager, advance} = makeManager(root, spawner, {
    sendMailNotice: async () => {
      attempts += 1;
      if (failing) throw new Error('smtp down');
      return {ok: true};
    }
  });
  const settings = notifySettings();
  writeBridgeSettings(root, settings);
  writeNotifyMailPassword(root, 'abcdefghijklmnop');
  await manager.reconcile(settings);
  spawner.children[0].stdout.emit('data', Buffer.from('INF https://first-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(attempts, 1);

  advance(61_000);
  await manager.reconcile(settings);
  await tick();
  assert.equal(attempts, 2);
  advance(61_000);
  await manager.reconcile(settings);
  await tick();
  assert.equal(attempts, 3);

  // Paused: later ticks with the same configuration do not retry.
  advance(61_000);
  await manager.reconcile(settings);
  await tick();
  assert.equal(attempts, 3);
  assert.match(readExecutionTunnelState(root).lastNotifyError, /smtp down/);

  // Changing the SMTP host lifts the pause and delivers the pending URL.
  failing = false;
  const changed = notifySettings({executionNotifySmtpHost: 'smtp.163.com'});
  writeBridgeSettings(root, changed);
  await manager.reconcile(changed);
  await tick();
  assert.equal(attempts, 4);
  const state = readExecutionTunnelState(root);
  assert.equal(state.lastNotifiedUrl, 'https://first-tunnel.trycloudflare.com');
  assert.equal(state.lastNotifyError, '');
  assert.equal(state.pendingNotifyUrl, '');
  await manager.shutdown();
});

test('URL notifications stay off unless enabled and configured; fixed-domain tunnels never notify', async (t) => {
  // Disabled (the default): URL changes never send.
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const sent = [];
  const {manager} = makeManager(root, spawner, {sendMailNotice: async (payload) => { sent.push(payload); return {ok: true}; }});
  const off = armedSettings({executionTunnel: 'on', executionTunnelProvider: 'quick', executionPort: 13590});
  writeBridgeSettings(root, off);
  await manager.reconcile(off);
  spawner.children[0].stdout.emit('data', Buffer.from('INF https://first-tunnel.trycloudflare.com\n'));
  await tick();
  await manager.reconcile(off);
  await tick();
  assert.equal(sent.length, 0);
  assert.equal(readExecutionTunnelState(root).lastNotifiedUrl, '');
  await manager.shutdown();

  // Enabled but the SMTP auth code is missing: no send, state shows the gap.
  const root2 = tempRoot(t);
  const spawner2 = makeSpawner();
  const sent2 = [];
  const {manager: manager2} = makeManager(root2, spawner2, {sendMailNotice: async (payload) => { sent2.push(payload); return {ok: true}; }});
  const on = notifySettings();
  writeBridgeSettings(root2, on);
  await manager2.reconcile(on);
  spawner2.children[0].stdout.emit('data', Buffer.from('INF https://first-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(sent2.length, 0);
  const state2 = readExecutionTunnelState(root2);
  assert.match(state2.lastNotifyError, /配置不完整/);
  assert.match(state2.lastNotifyError, /授权码/);
  await manager2.shutdown();

  // Named tunnel: fixed domain, so even a configured notification stays quiet.
  const root3 = tempRoot(t);
  writeTunnelToken(root3, 'Z'.repeat(90));
  const spawner3 = makeSpawner();
  const sent3 = [];
  const {manager: manager3} = makeManager(root3, spawner3, {sendMailNotice: async (payload) => { sent3.push(payload); return {ok: true}; }});
  const fixed = notifySettings({executionTunnelProvider: 'named-token', executionTunnelHostname: 'cursor.example.com'});
  writeBridgeSettings(root3, fixed);
  writeNotifyMailPassword(root3, 'abcd efg hijk lmnop');
  await manager3.reconcile(fixed);
  spawner3.children[0].stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=0\n'));
  await tick();
  await manager3.reconcile(fixed);
  await tick();
  assert.equal(sent3.length, 0);
  assert.equal(readExecutionTunnelState(root3).lastNotifiedUrl, '');
  await manager3.shutdown();
});

test('console mail notification API stores the SMTP code without echoing it and sends a test mail', async (t) => {
  const sent = [];
  let failing = false;
  const {layout, post, headers, port} = await consoleSession(t, [], {
    sendTestMail: async (args) => {
      if (failing) throw new Error('smtp denied');
      sent.push(args);
      return {ok: true, to: 'dest@example.com', host: args.settings.executionNotifySmtpHost, port: args.settings.executionNotifySmtpPort};
    }
  });
  const incomplete = await post('/api/execution-tunnel/test-mail', {});
  assert.equal(incomplete.status, 400);
  assert.match(JSON.parse(incomplete.body).error, /发件邮箱/);

  const saved = await post('/api/settings', {
    executionNotifyEmail: 'on',
    executionNotifySmtpHost: 'smtp.qq.com',
    executionNotifySmtpPort: 465,
    executionNotifySmtpUser: 'me@qq.com',
    executionNotifyEmailTo: 'dest@example.com'
  });
  assert.equal(saved.status, 200, saved.body);
  const noPassword = await post('/api/execution-tunnel/test-mail', {});
  assert.equal(noPassword.status, 400);
  assert.match(JSON.parse(noPassword.body).error, /授权码/);

  const code = 'abcd efg hijk lmnop';
  const savedCode = await post('/api/execution-tunnel/mail-password', {password: code});
  assert.equal(savedCode.status, 200, savedCode.body);
  assert.equal(savedCode.body.includes('abcdefghijklmnop'), false);
  assert.equal(hasNotifyMailPassword(layout.root), true);
  const status = JSON.parse((await request(port, {path: '/api/execution-tunnel', headers})).body);
  assert.equal(status.notify.enabled, true);
  assert.equal(status.notify.passwordSet, true);
  assert.equal(status.notify.problem, '');
  assert.equal(JSON.stringify(status).includes('abcdefghijklmnop'), false, 'the SMTP code is never returned');

  const ok = await post('/api/execution-tunnel/test-mail', {});
  assert.equal(ok.status, 200, ok.body);
  assert.deepEqual(JSON.parse(ok.body), {ok: true, to: 'dest@example.com', host: 'smtp.qq.com', port: 465});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].password, 'abcdefghijklmnop');
  assert.equal(sent[0].settings.executionNotifySmtpHost, 'smtp.qq.com');
  assert.equal(sent[0].url, '');

  failing = true;
  const broken = await post('/api/execution-tunnel/test-mail', {});
  assert.equal(broken.status, 502);
  assert.match(JSON.parse(broken.body).error, /发送测试邮件失败：smtp denied/);

  const badCode = await post('/api/execution-tunnel/mail-password', {password: 'x'});
  assert.equal(badCode.status, 400);
  assert.match(JSON.parse(badCode.body).error, /授权码格式无效/);

  const cleared = await request(port, {method: 'DELETE', path: '/api/execution-tunnel/mail-password', headers});
  assert.equal(cleared.status, 200);
  assert.equal(hasNotifyMailPassword(layout.root), false);
});

test('console status exposes the host identity and accepts a custom host label', async (t) => {
  const {post, headers, port} = await consoleSession(t);
  const before = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.ok(before.overview.host.system, 'the OS hostname is reported');
  assert.equal(before.overview.host.name, before.overview.host.system);
  assert.equal(before.overview.host.custom, false);

  const saved = await post('/api/settings', {hostLabel: ' 办公室 Mac '});
  assert.equal(saved.status, 200, saved.body);
  assert.equal(JSON.parse(saved.body).settings.hostLabel, '办公室 Mac');
  const after = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.deepEqual(after.overview.host, {name: '办公室 Mac', system: before.overview.host.system, custom: true});

  // Clearing the label falls back to the OS hostname again.
  const cleared = await post('/api/settings', {hostLabel: ''});
  assert.equal(cleared.status, 200, cleared.body);
  const fallback = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(fallback.overview.host.name, before.overview.host.system);
  assert.equal(fallback.overview.host.custom, false);

  const bad = await post('/api/settings', {hostLabel: 'x'.repeat(61)});
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body).error, /主机名称/);
});

test('manual restarts announce the new URL immediately while crash restarts keep the cooldown', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const sent = [];
  const {manager, advance} = makeManager(root, spawner, {
    sendMailNotice: async (payload) => {
      sent.push(payload);
      return {ok: true};
    }
  });
  const settings = notifySettings();
  writeBridgeSettings(root, settings);
  writeNotifyMailPassword(root, 'abcd efg hijk lmnop');

  await manager.reconcile(settings);
  spawner.children[0].stdout.emit('data', Buffer.from('INF https://first-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 1);

  // A crash restart a second later: still coalesced by the cooldown.
  advance(1000);
  spawner.kill(spawner.children[0].pid, 'SIGTERM');
  await tick();
  advance(5000);
  await manager.reconcile(settings);
  spawner.children[1].stdout.emit('data', Buffer.from('INF https://crash-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 1, 'crash restart stays queued inside the cooldown');
  assert.equal(readExecutionTunnelState(root).pendingNotifyUrl, 'https://crash-tunnel.trycloudflare.com');

  // Manual restart (desired off → on, the console's 重启隧道): the next URL is
  // emailed right away even though the last mail went out seconds ago.
  await manager.reconcile({...settings, executionTunnel: 'off'});
  await manager.reconcile(settings);
  spawner.children[2].stdout.emit('data', Buffer.from('INF https://restarted-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].url, 'https://restarted-tunnel.trycloudflare.com');
  assert.equal(sent[1].previousUrl, 'https://first-tunnel.trycloudflare.com');
  const state = readExecutionTunnelState(root);
  assert.equal(state.lastNotifiedUrl, 'https://restarted-tunnel.trycloudflare.com');
  assert.equal(state.pendingNotifyUrl, '');
  await manager.shutdown();
});

test('a bridge restart (new manager) announces the new URL without waiting for the cooldown', async (t) => {
  const root = tempRoot(t);
  const settings = notifySettings();
  writeBridgeSettings(root, settings);
  writeNotifyMailPassword(root, 'abcd efg hijk lmnop');
  const sent = [];
  const send = async (payload) => { sent.push(payload); return {ok: true}; };
  const spawner1 = makeSpawner();
  const one = makeManager(root, spawner1, {sendMailNotice: send});
  await one.manager.reconcile(settings);
  spawner1.children[0].stdout.emit('data', Buffer.from('INF https://before-restart.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 1);
  await one.manager.shutdown();

  // 重启桥接控制台: the supervisor restarts and the quick tunnel gets a new URL seconds later.
  one.advance(1000);
  const spawner2 = makeSpawner();
  const two = makeManager(root, spawner2, {sendMailNotice: send});
  await two.manager.reconcile(settings);
  spawner2.children[0].stdout.emit('data', Buffer.from('INF https://after-restart.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].url, 'https://after-restart.trycloudflare.com');
  assert.equal(sent[1].previousUrl, 'https://before-restart.trycloudflare.com');
  await two.manager.shutdown();
});

test('a console operation marker makes the next new URL bypass the cooldown', async (t) => {
  const root = tempRoot(t);
  const spawner = makeSpawner();
  const sent = [];
  const {manager, advance} = makeManager(root, spawner, {
    sendMailNotice: async (payload) => {
      sent.push(payload);
      return {ok: true};
    }
  });
  const settings = notifySettings();
  writeBridgeSettings(root, settings);
  writeNotifyMailPassword(root, 'abcd efg hijk lmnop');
  await manager.reconcile(settings);
  spawner.children[0].stdout.emit('data', Buffer.from('INF https://first-tunnel.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 1);

  // Console 重启执行服务: the marker is dropped before the service (and thus
  // the tunnel) restarts; the new URL must be emailed without the cooldown wait.
  requestExecutionUrlNotify(root);
  advance(1000);
  spawner.kill(spawner.children[0].pid, 'SIGTERM');
  await tick();
  advance(5000);
  await manager.reconcile(settings);
  spawner.children[1].stdout.emit('data', Buffer.from('INF https://service-restart.trycloudflare.com\n'));
  await tick();
  assert.equal(sent.length, 2, 'the marker bypasses the cooldown for the next URL');
  assert.equal(sent[1].url, 'https://service-restart.trycloudflare.com');
  assert.equal(fs.existsSync(path.join(root, 'execution-tunnel.notify')), false, 'the marker is consumed');
  await manager.shutdown();
});
