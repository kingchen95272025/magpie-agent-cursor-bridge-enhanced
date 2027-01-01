import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {createHash} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createControlServer, createTtlCache, paths, readConnection, resetBridge, parseBridgeProcesses, readUpdateState, readInstallJobState, stopBridge, installBridgeCertificate, lastLogLine, startInstallJob, resolveSetupSource, choosePackageSource, isPackageSource, installerHostEnv, installerCommand} from '../control/server.js';
import {certificateThumbprint} from '../lib/install.js';
import {version} from '../version.js';
import {HOOK_BEGIN, envFileFor} from '../lib/cursor-agent.js';
import {BLOCK_BEGIN, BLOCK_END} from '../lib/grok-cli.js';
import platformModule from '../lib/platform.js';
import {recordTimeline} from '../lib/timeline.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platformModule.current.sqlite3();

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-control-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  // pathsFor() reads %APPDATA% on Windows, so point the environment at the
  // temporary home as well; CURSOR_BRIDGE_HOME alone is not enough there.
  const env = {};
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) env[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  const root = platformModule.pathsFor(home).config;
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(root, 'installation.json'), JSON.stringify({
    version: '9.9.9', release: '/tmp/bridge-release', installed: '2026-01-01T00:00:00.000Z'
  }));
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version: '9.9.9', state: 'connected', model: 'group/opus', models: 4,
    proxy: 'http://127.0.0.1:58160', backend: 'http://127.0.0.1:53902',
    pid: process.pid, updated: '2026-01-01T00:00:01.000Z'
  }));
  fs.writeFileSync(path.join(root, 'connection.json'), JSON.stringify({
    enabled: true, gateway: 'http://127.0.0.1:3425/v1', key: 'secret-gateway-key',
    model: 'group/opus', models: [{id: 'group/opus'}]
  }));
  return home;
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

// Cleanup is a detached worker: the POST only accepts the job, so tests (and
// the console) follow /api/status until the worker publishes its final state.
async function waitCleanup(port, headers, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const data = JSON.parse((await request(port, {path: '/api/status', headers})).body);
    if (data.cleanup?.finishedAt) return data.cleanup;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return null;
}

test('connection lookup skips missing and malformed candidates', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-connection-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const missing = path.join(dir, 'missing.json');
  const broken = path.join(dir, 'broken.json');
  const valid = path.join(dir, 'valid.json');
  fs.writeFileSync(broken, '{');
  fs.writeFileSync(valid, JSON.stringify({enabled: true, model: 'group/opus'}));
  assert.deepEqual(readConnection([missing, broken, valid]), {enabled: true, model: 'group/opus'});
  assert.equal(readConnection([missing, broken]), null);
  // Two valid candidates: the newest file wins so a fresh disconnect ({})
  // overrides a stale older enabled connection.
  const stale = path.join(dir, 'stale.json');
  const fresh = path.join(dir, 'fresh.json');
  fs.writeFileSync(stale, JSON.stringify({enabled: true, model: 'old'}));
  fs.writeFileSync(fresh, '{}');
  fs.utimesSync(stale, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  fs.utimesSync(fresh, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
  assert.deepEqual(readConnection([stale, fresh]), {});
});

// Magpie opens plugin pages in a sandbox="allow-scripts" frame. Without
// allow-forms the browser skips form submission entirely — the submit event
// never fires — so a type="submit" button silently does nothing inside the
// real console even though the same page works in a normal browser tab.
test('console save button does not depend on form submission', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const button = html.match(/<button[^>]*id="saveSettings"[^>]*>/)?.[0] || '';
  assert.match(button, /type="button"/);
  assert.doesNotMatch(html, /type="submit"/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /\$\('saveSettings'\)\.addEventListener\('click', saveSettings\)/);
  assert.match(ui, /\$\('settingsForm'\)\.addEventListener\('submit', saveSettings\)/);
});

// Magpie opens plugin pages in a sandboxed frame whose navigation to
// 127.0.0.1 turns it into a cross-origin OOPIF on Windows; history.back()
// then requests wails.localhost over the network and fails. The port button
// must explain how to change controlPort in Magpie instead of navigating.
test('port settings button explains the port in-page instead of going back', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(html, /<dialog id="portDialog" class="store-dialog store-confirm-dialog port-dialog">/);
  for (const id of ['portDialogCurrent', 'portDialogEmbedded', 'portDialogStandalone', 'portDialogClose', 'portDialogOk']) {
    assert.match(html, new RegExp(`id="${id}"`), `port dialog field: ${id}`);
  }
  assert.match(html, /controlPort/);
  assert.doesNotMatch(ui, /history\.back\(\)\s*;/);
  assert.match(ui, /\$\('back'\)\.addEventListener\('click'/);
  assert.match(ui, /\$\('portDialog'\)/);
  assert.match(ui, /\.showModal\(\)/);
});

// magpie web proxies the page's local service under the plugin page token
// (/_magpie/plugin/<token>/_magpie/service/); API calls and the boot page's
// navigation must follow that address when magpie.service is present.
test('console boot and API paths support the proxied magpie.service address', () => {
  const boot = fs.readFileSync(path.join(repoRoot, 'ui/console-page.js'), 'utf8');
  assert.match(boot, /magpie\?\.service/);
  assert.match(boot, /service \|\| `http:\/\/127\.0\.0\.1:\$\{port\}\/`/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /\/_magpie\/service\//);
  assert.match(ui, /fetch\(apiPath\(pathname\)/);
});

// Magpie keeps the plugin page's frame when it navigates to the loopback
// console and posts {magpie:1, event:"theme"} to that frame on every appearance
// change; it also answers {magpie:1, id, method:"theme"}. The console must
// re-theme in place from those messages so expanded panels and unsaved edits
// survive, and re-query on load/pageshow so 刷新页面 never keeps stale URL
// parameters (issue #42).
test('console follows Magpie host theme changes without reloading', () => {
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  const boot = fs.readFileSync(path.join(repoRoot, 'ui/console-page.js'), 'utf8');
  assert.match(boot, /params\.set\('theme'/);
  assert.match(boot, /params\.set\('tokens'/);
  assert.match(ui, /addEventListener\('message', \(event\) => \{/);
  assert.match(ui, /event\.source !== hostThemeSource/);
  assert.match(ui, /message\.magpie !== 1/);
  assert.match(ui, /message\.event === 'theme'/);
  assert.match(ui, /postMessage\(\{magpie: 1, id, method: 'theme'\}, '\*'\)/);
  assert.match(ui, /window\.parent !== window/);
  assert.match(ui, /root\.dataset\.theme = dark \? 'dark' : 'light'/);
  assert.match(ui, /root\.style\.setProperty\(`--magpie-\$\{key\}`, text\)/);
  assert.match(ui, /root\.style\.removeProperty\(`--magpie-\$\{key\}`\)/);
  assert.match(ui, /history\.replaceState\(history\.state, '', url\.href\)/);
  assert.match(ui, /addEventListener\('pageshow', requestHostTheme\)/);
  assert.match(ui, /media\.addEventListener\?\.\('change'/);
  // The live theme path must never reload the page.
  const themeSection = ui.slice(ui.indexOf('const urlTheme ='), ui.indexOf('// The token is minted'));
  assert.ok(themeSection.length > 0);
  assert.doesNotMatch(themeSection, /location\.reload\(/);
});

test('console overview groups its fields and shows the engine version', () => {
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  assert.match(html, /<section class="grid" id="overview"/);
  for (const group of ['运行状态', '连接与模型', '版本与环境']) {
    assert.ok(ui.includes(`overviewSection('${group}'`), `overview group: ${group}`);
  }
  assert.match(ui, /item\('引擎版本', engineVersion/);
  // Long endpoint URLs stay readable: the protocol prefix is hidden and the
  // full URL stays in the hover title.
  assert.match(ui, /function endpointText/);
  assert.match(ui, /item\('代理端口', endpointText\(runtime\?\.proxy\)/);
});

test('protocol selector explains dynamic switching and syncs external changes', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const tip = html.match(/请求协议选择<span[^>]*data-tip="([^"]+)"/)?.[1] || '';
  assert.match(tip, /无需手动重启 Grok Build/);
  assert.doesNotMatch(tip, /请完全退出并重启/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /httpProtocolDirty/);
  assert.match(ui, /select\.value !== savedSettings\.httpProtocol/);
  assert.doesNotMatch(ui, /请求协议选择已变更[^\n]*请完全退出并重启 Grok Build/);
});

test('control console serves a tokenised page and guards /api', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const logs = [];
  const {server, port} = await createControlServer({repoRoot, port: 0, log: (line) => logs.push(line)});
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const health = await request(port, {path: '/healthz'});
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), {ok: true, port});

  const page = await request(port, {path: '/', headers: {'user-agent': 'Mozilla/5.0 Edg/159.0.4402.55'}});
  assert.equal(page.status, 200);
  assert.ok(logs.some((line) => /console page requested/.test(line) && line.includes('Edg/159.0.4402.55')), 'console page access is logged with the UA');
  assert.match(page.headers['content-security-policy'], /script-src 'self' http:\/\/127\.0\.0\.1:/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self' http:\/\/127\.0\.0\.1:/);
  assert.doesNotMatch(page.body, /__CONTROL_TOKEN__|__CONTROL_PORT__/);
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)?.[1];
  assert.ok(token, 'token is inlined into the page');
  assert.equal((await request(port, {path: '/ui.js'})).status, 200);
  assert.equal((await request(port, {path: '/qr.js'})).status, 200);
  assert.match(page.body, /<script src="qr\.js"><\/script>/);
  assert.match(page.body, /id="github"/);
  assert.match(page.body, /window\.__BRIDGE_REPO__="https:\/\/github\.com\//);
  assert.doesNotMatch(page.body, /__REPO_URL__/);

  const missing = await request(port, {path: '/api/status'});
  assert.equal(missing.status, 403);

  const ok = await request(port, {path: '/api/status', headers: {'x-magpiebridge-token': token}});
  assert.equal(ok.status, 200);
  const overview = JSON.parse(ok.body).overview;
  assert.equal(overview.version, '9.9.9');
  assert.equal(overview.runtime.state, 'connected');
  assert.equal(overview.connection.gateway, 'http://127.0.0.1:3425/v1');
  assert.equal(overview.engine.version, JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8')).engineVersion);
  assert.doesNotMatch(ok.body, /secret-gateway-key/);

  const evilHost = await request(port, {path: '/api/status', headers: {'x-magpiebridge-token': token, host: 'evil.example'}});
  assert.equal(evilHost.status, 421);
  const evilOrigin = await request(port, {path: '/api/status', headers: {'x-magpiebridge-token': token, origin: 'http://evil.example'}});
  assert.equal(evilOrigin.status, 403);

  const preflight = await request(port, {method: 'OPTIONS', path: '/api/status', headers: {origin: 'null'}});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'null');
  assert.match(preflight.headers['access-control-allow-headers'], /x-magpiebridge-token/);
});

test('console lists Magpie models and connects the agent in one click', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  // Magpie publishes its loopback gateway in gateway.json; the console reads
  // the catalogue from there so the model picker works before connecting.
  const magpieDir = platformModule.magpieConfigDirFor(home);
  fs.mkdirSync(magpieDir, {recursive: true});
  const gateway = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    if (req.url.endsWith('/chat/completions')) {
      res.end(JSON.stringify({choices: [{message: {content: 'BRIDGE_OK'}}]}));
      return;
    }
    res.end(JSON.stringify({data: [
      {id: 'group/opus', magpie_label: 'Opus · Group', display_name: 'Opus', context_window: 1000000},
      {id: 'group/sonnet', display_name: 'Sonnet'}
    ]}));
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  fs.writeFileSync(path.join(magpieDir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${gateway.address().port}`}));

  const p = paths(repoRoot);
  fs.mkdirSync(path.dirname(p.supervisorPid), {recursive: true});
  fs.writeFileSync(p.supervisorPid, String(process.pid));

  const connectAgent = async (model) => {
    // Linux keeps the XDG root for state while Magpie writes connection.json
    // under ~/.config, so the two directories are distinct in this fixture.
    fs.mkdirSync(path.dirname(p.connections[0]), {recursive: true});
    fs.writeFileSync(p.connections[0], JSON.stringify({
      enabled: true, gateway: `http://127.0.0.1:${gateway.address().port}/v1`, key: 'secret',
      model, models: [{id: model}]
    }));
    fs.writeFileSync(p.status, JSON.stringify({
      version: '9.9.9', state: 'connected', mode: 'default', engineMode: 'default',
      model, models: 1, pid: process.pid, updated: new Date().toISOString()
    }));
  };
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}, connectAgent});
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const catalogue = JSON.parse((await request(port, {path: '/api/agent/models', headers})).body);
  assert.equal(catalogue.ok, true);
  assert.deepEqual(catalogue.models, [
    {id: 'group/opus', name: 'Opus · Group', context: 1000000},
    {id: 'group/sonnet', name: 'Sonnet', context: null}
  ]);

  const connected = JSON.parse((await request(port, {
    method: 'POST', path: '/api/agent/connect', headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({model: 'group/opus'})
  })).body);
  assert.equal(connected.ok, true, JSON.stringify(connected));
  assert.equal(connected.overview.connection.model, 'group/opus');
  assert.equal(connected.overview.engine.alive, true);

  const tested = JSON.parse((await request(port, {
    method: 'POST', path: '/api/agent/test', headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({model: 'group/opus'})
  })).body);
  assert.equal(tested.ok, true, JSON.stringify(tested));
  assert.equal(tested.text, 'BRIDGE_OK');
  assert.ok(tested.latencyMs >= 0);

  const unknown = await request(port, {
    method: 'POST', path: '/api/agent/connect', headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({model: 'group/missing'})
  });
  assert.equal(unknown.status, 400);
});

test('console reveals which catalogue models the agent is connected to', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const magpieDir = platformModule.magpieConfigDirFor(home);
  fs.mkdirSync(magpieDir, {recursive: true});
  const gateway = http.createServer((req, res) => {
    // The open call backs the full catalogue editor; the keyed call returns
    // only the models Magpie picked for this agent, exactly like the supervisor.
    const picked = req.headers.authorization === 'Bearer secret';
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({data: picked
      ? [{id: 'group/opus', magpie_label: 'Opus · Group'}]
      : [
          {id: 'group/opus', magpie_label: 'Opus · Group'},
          {id: 'group/sonnet', display_name: 'Sonnet'}
        ]}));
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  fs.writeFileSync(path.join(magpieDir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${gateway.address().port}`}));

  const p = paths(repoRoot);
  const connection = {
    enabled: true, gateway: `http://127.0.0.1:${gateway.address().port}/v1`, key: 'secret',
    model: 'group/opus', models: [{id: 'group/opus'}]
  };
  fs.mkdirSync(path.dirname(p.connections[0]), {recursive: true});
  fs.writeFileSync(p.connections[0], JSON.stringify(connection));

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const catalogue = JSON.parse((await request(port, {path: '/api/agent/models', headers})).body);
  assert.equal(catalogue.ok, true);
  assert.deepEqual(catalogue.models.map((model) => model.id), ['group/opus', 'group/sonnet']);
  assert.deepEqual(catalogue.connected, ['group/opus']);

  // No active connection: no connected subset to compare against.
  fs.writeFileSync(p.connections[0], JSON.stringify({...connection, enabled: false}));
  const idle = JSON.parse((await request(port, {path: '/api/agent/models', headers})).body);
  assert.equal(idle.connected, null);
});

test('logs are redacted and diagnostics omit gateway credentials', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  fs.writeFileSync(path.join(root, 'engine.log'), 'Authorization: Bearer supersecret\nready\n');
  fs.writeFileSync(path.join(root, 'supervisor.log'), 'EADDRINUSE: port in use\n');
  fs.writeFileSync(path.join(root, 'retention.json'), JSON.stringify({
    at: '2026-01-01T00:00:00.000Z', calls: 2, traces: 1, sessions: 0
  }));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const logs = JSON.parse((await request(port, {path: '/api/logs?name=engine&tail=10', headers})).body);
  assert.equal(logs.ok, true);
  assert.doesNotMatch(logs.text, /supersecret/);
  assert.match(logs.text, /\[redacted\]/);

  const diagnostics = JSON.parse((await request(port, {path: '/api/diagnostics', headers})).body);
  assert.equal(diagnostics.ok, true);
  assert.doesNotMatch(JSON.stringify(diagnostics), /secret-gateway-key/);
  assert.equal(diagnostics.retention.calls, 2);
  assert.match(diagnostics.logs.engine.text, /\[redacted\]/);
  assert.ok(diagnostics.hints.some((hint) => hint.id === 'port'));

  const exported = JSON.parse((await request(port, {method: 'POST', path: '/api/diagnostics', headers})).body);
  assert.equal(exported.ok, true);
  assert.ok(exported.file.startsWith(path.join(root, 'data', 'diagnostics')));
  assert.ok(fs.existsSync(exported.file));
  assert.doesNotMatch(fs.readFileSync(exported.file, 'utf8'), /secret-gateway-key/);

  // Diagnostics exports share the capacity budget: with keep=2 the oldest
  // bundle is pruned after the next exports while the newest two stay.
  fs.writeFileSync(path.join(root, 'bridge-settings.json'), JSON.stringify({diagnosticsKeep: 2}));
  const second = JSON.parse((await request(port, {method: 'POST', path: '/api/diagnostics', headers})).body);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const third = JSON.parse((await request(port, {method: 'POST', path: '/api/diagnostics', headers})).body);
  assert.equal(second.ok, true);
  assert.equal(third.ok, true);
  const bundles = fs.readdirSync(path.join(root, 'data', 'diagnostics')).filter((name) => /^(diagnostics|run)-.*\.json$/.test(name));
  assert.equal(bundles.length, 2, `diagnostics keep budget: ${bundles.join(', ')}`);
  assert.equal(fs.existsSync(exported.file), false, 'the oldest bundle is pruned');
  assert.equal(fs.existsSync(third.file), true);
});

test('diagnostics include a reconnect timeline, request associations and remote ssh state', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  fs.writeFileSync(path.join(root, 'engine.log'), [
    '2026-12-19T03:37:44.946740Z  INFO cursor_server::api::cursor::handlers: bidi append received request_id=req-1 conversation_id=conv-1 action=user_message',
    '2026-12-19T03:37:45.000000Z  INFO cursor_server::api::cursor::handlers: routing Cursor Run to BYOK provider request_id=req-1 model_id=model-a',
    '2026-12-19T03:37:50.000000Z  INFO run{run_id=req-1:abc123 conversation_id=conv-1}: cursor_server::run::tool_round: tool result committed call_id="call_1"',
    '2026-12-19T03:37:51.000000Z  INFO cursor_server::cursor::tools::tool_call_result::exec::render: subagent result tool_call_id=call_2 agent_id=conv-1',
    '2026-12-19T03:37:56.000000Z  WARN cursor_server::api::cursor::handlers: no append registered a route before the wait timeout; ending RunSSE with not_found request_id=req-2 timeout_ms=20000'
  ].join('\n') + '\n');
  recordTimeline(root, {type: 'status', at: '2026-12-19T03:36:23.000Z', state: 'connected', pid: 42, proxy: 'http://127.0.0.1:58160'});
  recordTimeline(root, {type: 'signal', at: '2026-12-19T03:37:00.000Z', signal: 'SIGTERM'});
  fs.writeFileSync(path.join(root, 'remote-ssh.json'), JSON.stringify({
    version: 1, updated: '2026-12-19T03:36:23.000Z',
    hosts: {gpu: {enabled: true, status: 'running', synced: true, remotePort: 18672}}
  }));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const diagnostics = JSON.parse((await request(port, {path: '/api/diagnostics', headers})).body);
  assert.equal(diagnostics.ok, true);
  assert.deepEqual(diagnostics.timeline.map((entry) => [entry.at, entry.type]), [
    ['2026-12-19T03:36:23.000Z', 'status'],
    ['2026-12-19T03:37:00.000Z', 'signal']
  ]);
  assert.equal(diagnostics.timeline[0].state, 'connected');
  assert.equal(diagnostics.timeline[0].pid, 42);
  assert.equal(diagnostics.timeline[1].signal, 'SIGTERM');
  assert.equal(diagnostics.remoteSsh.hosts.gpu.status, 'running');
  assert.equal(diagnostics.associations.requests.length, 2);
  const first = diagnostics.associations.requests.find((entry) => entry.requestId === 'req-1');
  assert.equal(first.conversationId, 'conv-1');
  assert.equal(first.modelId, 'model-a');
  assert.equal(first.route, 'local_byok');
  assert.deepEqual(first.actions, ['user_message']);
  assert.deepEqual(first.toolCallIds, ['call_1']);
  const second = diagnostics.associations.requests.find((entry) => entry.requestId === 'req-2');
  assert.equal(second.routeTimeouts, 1);
  assert.equal(diagnostics.associations.toolCalls.length, 2);
  const subagentCall = diagnostics.associations.toolCalls.find((entry) => entry.toolCallId === 'call_2');
  assert.equal(subagentCall.agentId, 'conv-1');
  assert.equal(subagentCall.requestId, null);
  assert.ok(diagnostics.hints.some((hint) => hint.id === 'route-timeout'));
});

test('diagnostics classify a stale selected model warning from status.json', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  const statusFile = path.join(root, 'status.json');
  const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  status.warning = 'selected model missing from catalogue: group/opus; reselect the model in Magpie → Agents (other models and official models remain available)';
  fs.writeFileSync(statusFile, JSON.stringify(status));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const diagnostics = JSON.parse((await request(port, {path: '/api/diagnostics', headers})).body);
  const hint = diagnostics.hints.find((entry) => entry.id === 'model-selection');
  assert.ok(hint, 'the live status warning becomes an actionable hint without a log line');
  assert.match(hint.hint, /Magpie → Agents 重新选择/);
});

test('control settings validate and are written to the bridge root', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const bad = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({refreshSeconds: 1})});
  assert.equal(bad.status, 400);
  assert.match(bad.body, /5–300/);

  const badMode = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({runMode: 'turbo'})});
  assert.equal(badMode.status, 400);
  assert.match(badMode.body, /default 或 lite/);

  const badSubagentMode = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({subagentMode: 'parallel'})});
  assert.equal(badSubagentMode.status, 400);
  assert.match(badSubagentMode.body, /async 或 sync/);

  const badOrca = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({orcaTakeover: 'sometimes'})});
  assert.equal(badOrca.status, 400);
  assert.match(badOrca.body, /接管 Orca 需为 on 或 off/);

  const badProtocol = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({httpProtocol: 'http3'})});
  assert.equal(badProtocol.status, 400);
  assert.match(badProtocol.body, /请求协议选择需为/);

  const badName = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({modelNames: {'group/opus': 'x'.repeat(81)}})});
  assert.equal(badName.status, 400);
  assert.match(badName.body, /80 个字符/);

  const badAutoReview = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {mode: 'magpie'}})});
  assert.equal(badAutoReview.status, 400);
  assert.match(badAutoReview.body, /必须指定模型/);

  const expected = {runMode: 'lite', subagentMode: 'sync', orcaTakeover: 'off', grokTakeover: 'on', showOfficialModels: false, httpProtocol: 'auto', refreshSeconds: 20, gatewayGraceSeconds: 90, logLimitMB: 6, logsMaxMB: 4, diagnosticsKeep: 20, diagnosticsMaxMB: 50, databaseSoftLimitMB: 4096, tracesRetentionDays: 14, sessionsRetentionDays: 30, executionPort: 3590, executionRemoteUrl: '', executionService: 'off', executionAccessKeys: [], executionAccessRequired: false, executionDefaultKeyId: '', executionTunnel: 'off', executionTunnelProvider: 'quick', executionTunnelHostname: '', executionTunnelConfigPath: '', executionTunnelBinary: '', htmlPreviewTunnel: 'off', htmlPreviewTunnelName: '', htmlPreviewHostname: '', htmlPreviewPort: 3591, executionNotifyEmail: 'off', executionNotifyEmailTo: '', executionNotifySmtpHost: '', executionNotifySmtpPort: 465, executionNotifySmtpUser: '', hostLabel: '', modelNames: {'group/opus': 'Opus 4.5'}, modelOrder: ['group/sonnet', 'group/opus'], modelHidden: ['group/sonnet'], modelEndpoints: {'group/opus': 'chat'}, modelPresets: {}, agentReview: {mode: 'official', model: '', budget: 'standard', instructions: ''}, autoReview: {mode: 'official', model: '', officialTimeoutSeconds: 15, magpieTimeoutSeconds: 15, retryOnce: true, backup: {enabled: false, model: ''}, plainApprovalOnFailure: false}, aiAssist: {promptOptimize: '', commitMessage: ''}, remoteSsh: {hosts: [], port: 18672}};
  const good = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify(expected)});
  assert.equal(good.status, 200);
  assert.deepEqual(JSON.parse(good.body).settings, expected);
  const file = paths(repoRoot).settings;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // The model form and the run-parameter form post disjoint fields; a partial
  // save must preserve everything owned by the other form.
  const partial = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({refreshSeconds: 25})});
  assert.equal(partial.status, 200);
  const merged = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(merged.refreshSeconds, 25);
  assert.equal(merged.tracesRetentionDays, expected.tracesRetentionDays);
  assert.deepEqual(merged.modelNames, expected.modelNames);
  assert.deepEqual(merged.modelHidden, expected.modelHidden);
  assert.deepEqual(merged.modelEndpoints, expected.modelEndpoints);
  assert.deepEqual(merged.modelPresets, expected.modelPresets);

  const protocol = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({httpProtocol: 'http2'})});
  assert.equal(protocol.status, 200);
  assert.equal(JSON.parse(protocol.body).settings.httpProtocol, 'http2');
  const savedProtocol = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(savedProtocol.httpProtocol, 'http2');
  assert.equal(savedProtocol.refreshSeconds, 25, 'unrelated settings survive a protocol-only save');

  const autoReview = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {mode: 'magpie', model: 'group/opus'}})});
  assert.equal(autoReview.status, 200);
  assert.deepEqual(JSON.parse(autoReview.body).settings.autoReview, {mode: 'magpie', model: 'group/opus', officialTimeoutSeconds: 15, magpieTimeoutSeconds: 15, retryOnce: true, backup: {enabled: false, model: ''}, plainApprovalOnFailure: false});
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshSeconds, 25, 'unrelated settings survive an Auto-Review-only save');

  const badAutoReviewTimeout = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {officialTimeoutSeconds: 1}})});
  assert.equal(badAutoReviewTimeout.status, 400);
  assert.match(badAutoReviewTimeout.body, /官方分类超时需为 5–120/);
  const badAutoReviewBackup = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {backup: {enabled: true, model: ''}}})});
  assert.equal(badAutoReviewBackup.status, 400);
  assert.match(badAutoReviewBackup.body, /必须指定备用模型/);

  const badAutoReviewPlain = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {plainApprovalOnFailure: 'on'}})});
  assert.equal(badAutoReviewPlain.status, 400);
  assert.match(badAutoReviewPlain.body, /普通手动审批兼容开关需为开关值/);

  const tuned = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {
    mode: 'official',
    officialTimeoutSeconds: 30,
    magpieTimeoutSeconds: 20,
    retryOnce: false,
    backup: {enabled: true, model: 'group/backup'},
    plainApprovalOnFailure: true
  }})});
  assert.equal(tuned.status, 200);
  assert.deepEqual(JSON.parse(tuned.body).settings.autoReview, {
    mode: 'official',
    model: '',
    officialTimeoutSeconds: 30,
    magpieTimeoutSeconds: 20,
    retryOnce: false,
    backup: {enabled: true, model: 'group/backup'},
    plainApprovalOnFailure: true
  });

  // AI 辅助提示词：保存自定义提示词、拒绝超长文本，并把内置默认文本下发给控制台。
  const aiAssist = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({aiAssist: {promptOptimize: 'custom optimize', commitMessage: 'custom commit'}})});
  assert.equal(aiAssist.status, 200);
  assert.deepEqual(JSON.parse(aiAssist.body).settings.aiAssist, {promptOptimize: 'custom optimize', commitMessage: 'custom commit'});
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshSeconds, 25, 'unrelated settings survive an AI assist save');
  const badAiAssist = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({aiAssist: {promptOptimize: 'x'.repeat(16001)}})});
  assert.equal(badAiAssist.status, 400);
  assert.match(badAiAssist.body, /优化提示词不能超过/);
  const savedAiAssist = JSON.parse((await request(port, {path: '/api/settings', headers})).body);
  assert.deepEqual(savedAiAssist.settings.aiAssist, {promptOptimize: 'custom optimize', commitMessage: 'custom commit'});
  assert.match(savedAiAssist.promptDefaults.promptOptimize, /You are a prompt optimizer/);
  assert.match(savedAiAssist.promptDefaults.commitMessage, /Conventional Commits/);
  const overview = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.match(overview.overview.settings.promptDefaults.promptOptimize, /You are a prompt optimizer/);
  assert.match(overview.overview.settings.promptDefaults.commitMessage, /Conventional Commits/);
});

test('console includes the AI assist prompts card and hooks', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  for (const id of ['aiAssistCard', 'aiAssistPromptOptimize', 'aiAssistCommitMessage', 'aiAssistReset', 'saveAiAssist']) {
    assert.match(html, new RegExp(`id="${id}"`), `AI assist element: ${id}`);
  }
  assert.match(ui, /function fillAiAssist\(/);
  assert.match(ui, /function saveAiAssistSettings\(/);
  assert.match(ui, /promptDefaults/);
});

test('remote ssh endpoints list hosts, save intent and request resync', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  fs.mkdirSync(path.join(home, '.ssh'), {recursive: true});
  fs.writeFileSync(path.join(home, '.ssh', 'config'), 'Host gpu-box\n  HostName 10.0.0.9\n');
  const logs = [];
  const {server, port} = await createControlServer({repoRoot, port: 0, log: (line) => logs.push(line)});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const initial = JSON.parse((await request(port, {path: '/api/remote-ssh', headers})).body);
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.settings, {hosts: [], port: 18672});
  assert.equal(initial.proxy, 'http://127.0.0.1:58160');
  const host = initial.hosts.find((entry) => entry.name === 'gpu-box');
  assert.ok(host, 'ssh config host is listed');
  assert.equal(host.enabled, false);
  assert.deepEqual(host.sources, ['ssh-config']);

  const enabled = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'enable', host: 'gpu-box'})});
  assert.equal(enabled.status, 200);
  assert.deepEqual(JSON.parse(enabled.body).settings.hosts, ['gpu-box']);
  const afterEnable = JSON.parse((await request(port, {path: '/api/remote-ssh', headers})).body);
  assert.equal(afterEnable.hosts.find((entry) => entry.name === 'gpu-box').enabled, true);

  const badPort = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'set-port', port: 80})});
  assert.equal(badPort.status, 400);
  const portSaved = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'set-port', port: 18700})});
  assert.equal(portSaved.status, 200);
  assert.equal(JSON.parse(portSaved.body).settings.port, 18700);

  const resync = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'resync', host: 'gpu-box'})});
  assert.equal(resync.status, 200);
  const requestFile = path.join(paths(repoRoot).root, 'remote-ssh-request.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(requestFile, 'utf8')).action, 'resync');
  assert.equal(JSON.parse(fs.readFileSync(requestFile, 'utf8')).host, 'gpu-box');

  const badHost = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'enable', host: '-bad'})});
  assert.equal(badHost.status, 400);

  const disabled = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'disable', host: 'gpu-box'})});
  assert.equal(disabled.status, 200);
  assert.deepEqual(JSON.parse(disabled.body).settings.hosts, []);
  const saved = JSON.parse(fs.readFileSync(paths(repoRoot).settings, 'utf8'));
  assert.deepEqual(saved.remoteSsh, {hosts: [], port: 18700});
  assert.ok(logs.some((line) => line.includes('remote ssh enable: gpu-box')));
});

test('console includes the remote-ssh card and polling hooks', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  for (const id of ['remoteSshCard', 'remoteSshSummary', 'remoteSshHosts', 'remoteSshPort', 'saveRemoteSshPort', 'refreshRemoteSsh']) {
    assert.match(html, new RegExp(`id="${id}"`), `remote ssh element: ${id}`);
  }
  assert.match(ui, /\/api\/remote-ssh/);
  assert.match(ui, /loadRemoteSsh\(\)/);
  assert.match(ui, /changeRemoteSsh\(/);
});

test('update check forces past the cache', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });

  const realFetch = global.fetch;
  let tag = 'v0.2.48';
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: tag,
        html_url: `https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/releases/tag/${tag}`,
        name: tag,
        published_at: '2026-12-02T00:00:00Z'
      })
    };
  };
  t.after(() => { global.fetch = realFetch; });

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const first = JSON.parse((await request(port, {path: '/api/update', headers})).body);
  assert.equal(first.ok, true);
  assert.equal(first.latest, '0.2.48');
  assert.equal(first.current, '9.9.9');

  // The plain GET keeps its ten-minute answer...
  tag = 'v0.2.49';
  const cached = JSON.parse((await request(port, {path: '/api/update', headers})).body);
  assert.equal(cached.latest, '0.2.48');
  assert.equal(calls, 1);

  // ...while the button's forced check asks GitHub again.
  const forced = JSON.parse((await request(port, {path: '/api/update?force=1', headers})).body);
  assert.equal(forced.latest, '0.2.49');
  assert.equal(calls, 2);

  // A second forced check within seconds reuses that answer, so a held-down
  // button cannot spend GitHub's unauthenticated quota.
  const held = JSON.parse((await request(port, {path: '/api/update?force=1', headers})).body);
  assert.equal(held.latest, '0.2.49');
  assert.equal(calls, 2);
});

test('update check falls back to the release redirect when the API is rate-limited', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });

  const realFetch = global.fetch;
  const tagUrl = 'https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/releases/tag/v0.2.48';
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('https://api.github.com/')) {
      return {ok: false, status: 403, json: async () => ({message: 'API rate limit exceeded'})};
    }
    assert.equal(options.method, 'HEAD');
    return {ok: true, status: 200, url: tagUrl};
  };
  t.after(() => { global.fetch = realFetch; });

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const data = JSON.parse((await request(port, {
    path: '/api/update?force=1',
    headers: {'x-magpiebridge-token': token}
  })).body);
  assert.equal(data.ok, true);
  assert.equal(data.latest, '0.2.48');
  assert.equal(data.latestTag, 'v0.2.48');
  assert.equal(data.url, tagUrl);
});

test('ttl cache serves hits until the clock passes the ttl', () => {
  let clock = 1000;
  let calls = 0;
  const cache = createTtlCache({ttl: 8000, now: () => clock});
  const probe = () => { calls += 1; return calls; };
  assert.equal(cache.get('a', probe), 1);
  assert.equal(cache.get('a', probe), 1);
  assert.equal(calls, 1);
  assert.equal(cache.get('b', probe), 2, 'a different key probes independently');
  clock += 7999;
  assert.equal(cache.get('a', probe), 1);
  assert.equal(calls, 2);
  clock += 1;
  assert.equal(cache.get('a', probe), 3, 'the entry expires exactly at the ttl');
  assert.equal(calls, 3);
  cache.clear();
  assert.equal(cache.get('a', probe), 4);
  assert.equal(calls, 4);
});

test('status panels reuse probes within the ttl and invalidate after an action', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });

  let clock = 1000;
  const calls = {grok: 0, agent: 0, agentsWindow: 0, orca: 0};
  const statusProbes = {
    grok: () => { calls.grok += 1; return {installed: false, version: null}; },
    agent: () => { calls.agent += 1; return {installed: false, version: null}; },
    agentsWindow: () => { calls.agentsWindow += 1; return {supported: true, health: 'daemon-stopped'}; },
    orca: () => { calls.orca += 1; return {supported: true, installed: false}; }
  };
  const {server, port} = await createControlServer({
    repoRoot, port: 0, log: () => {}, now: () => clock, statusProbes
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};
  const jsonHeaders = {...headers, 'content-type': 'application/json'};

  const grokFirst = JSON.parse((await request(port, {path: '/api/grok-cli', headers})).body);
  const grokSecond = JSON.parse((await request(port, {path: '/api/grok-cli', headers})).body);
  assert.equal(grokFirst.ok, true);
  assert.equal(grokFirst.grok.takeover, 'on');
  assert.deepEqual(grokSecond, grokFirst);
  assert.equal(calls.grok, 1, 'the second GET must not run the grok probe');

  const agentFirst = JSON.parse((await request(port, {path: '/api/cursor-agent', headers})).body);
  const agentSecond = JSON.parse((await request(port, {path: '/api/cursor-agent', headers})).body);
  assert.equal(agentFirst.ok, true);
  assert.equal(agentFirst.agent.installed, false);
  assert.equal(agentFirst.agentsWindow.health, 'daemon-stopped');
  assert.equal(agentFirst.orca.installed, false);
  assert.deepEqual(agentSecond, agentFirst);
  assert.deepEqual(calls, {grok: 1, agent: 1, agentsWindow: 1, orca: 1},
    'the second panel load must not run any cursor-agent probe');

  // A refused action must not throw away the cached answer.
  const rejectedGrok = await request(port, {
    method: 'POST', path: '/api/grok-cli', headers: jsonHeaders,
    body: JSON.stringify({action: 'unknown'})
  });
  const rejectedAgent = await request(port, {
    method: 'POST', path: '/api/cursor-agent', headers: jsonHeaders,
    body: JSON.stringify({action: 'unknown'})
  });
  assert.equal(rejectedGrok.status, 400);
  assert.equal(rejectedAgent.status, 400);
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 1, agent: 1, agentsWindow: 1, orca: 1},
    'a refused action keeps the cache');

  clock += 60_000;
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 2, agent: 2, agentsWindow: 2, orca: 2}, 'expired entries probe again');

  // A successful action drops only its own group; the other panel keeps its hit.
  const installed = await request(port, {
    method: 'POST', path: '/api/grok-cli', headers: jsonHeaders,
    body: JSON.stringify({action: 'install'})
  });
  assert.equal(installed.status, 200, installed.body);
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 3, agent: 2, agentsWindow: 2, orca: 2},
    'POST /api/grok-cli clears only the grok cache');

  const entry = await request(port, {
    method: 'POST', path: '/api/cursor-agent', headers: jsonHeaders,
    body: JSON.stringify({action: 'entry-install'})
  });
  assert.equal(entry.status, 200, entry.body);
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 3, agent: 3, agentsWindow: 3, orca: 3},
    'POST /api/cursor-agent clears only the cursor-agent cache');
});

test('update check reports every result in a modal, not the notice bar', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(html, /id="updateDialog"/);
  assert.match(html, /id="updateTitle"/);
  assert.match(html, /id="updateRun"[^>]*>立即升级并重启/);
  assert.doesNotMatch(html, /id="updateCard"/);
  assert.doesNotMatch(html, /id="updateCopy"/);
  assert.doesNotMatch(html, /id="updateChecked"/);
  assert.doesNotMatch(html, /id="updateMarket"/);
  assert.match(ui, /api\('\/api\/update\?force=1'\)/);
  assert.match(ui, /openUpdateDialog/);
  assert.doesNotMatch(ui, /copyUpdateCommand/);
  assert.doesNotMatch(ui, /updateChecked/);
  assert.doesNotMatch(ui, /market/);
});

test('hook install reports corrupt rc markers instead of claiming success', {skip: process.platform === 'win32'}, async (t) => {
  const home = fakeHome(t);
  const previousShell = process.env.SHELL;
  const previousZdotdir = process.env.ZDOTDIR;
  process.env.SHELL = '/bin/zsh';
  process.env.ZDOTDIR = home;
  t.after(() => {
    if (previousShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = previousShell;
    if (previousZdotdir === undefined) delete process.env.ZDOTDIR;
    else process.env.ZDOTDIR = previousZdotdir;
  });
  const rc = path.join(home, '.zshrc');
  fs.writeFileSync(rc, `# user content\n${HOOK_BEGIN}\nuser notes without an end marker\n`);
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const response = await request(port, {
    method: 'POST',
    path: '/api/cursor-agent',
    headers,
    body: JSON.stringify({action: 'hook-install'})
  });
  assert.equal(response.status, 400);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, false);
  assert.equal(body.reason, 'corrupt');
  assert.match(body.error, /损坏/);
  // The refusal must not append a second block or drop the user's line.
  const text = fs.readFileSync(rc, 'utf8');
  assert.match(text, /user notes without an end marker/);
  assert.equal(text.split(HOOK_BEGIN).length - 1, 1);
});

test('settings accept a full model list and reject oversized or malformed bodies', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  // 200 entries of 80 characters cross the default 16 KiB cap but stay well
  // inside the 256 KiB allowance the settings route now asks for.
  const modelNames = {};
  for (let index = 0; index < 200; index += 1) {
    modelNames[`group/model-${String(index).padStart(3, '0')}`] = 'x'.repeat(80);
  }
  const large = JSON.stringify({modelNames});
  assert.ok(Buffer.byteLength(large) > 16 * 1024, 'fixture must exceed the default limit');
  const saved = await request(port, {method: 'POST', path: '/api/settings', headers, body: large});
  assert.equal(saved.status, 200, saved.body);
  assert.equal(Object.keys(JSON.parse(saved.body).settings.modelNames).length, 200);

  // A literal `null` body is normalised to an empty merge, not a crash.
  const nullBody = await request(port, {method: 'POST', path: '/api/settings', headers, body: 'null'});
  assert.equal(nullBody.status, 200, nullBody.body);

  const huge = await request(port, {
    method: 'POST', path: '/api/settings', headers,
    body: JSON.stringify({modelNames: {}, padding: 'x'.repeat(300 * 1024)})
  });
  assert.equal(huge.status, 413);
  assert.match(JSON.parse(huge.body).error, /请求体过大/);

  const malformed = await request(port, {method: 'POST', path: '/api/settings', headers, body: '{"refreshSeconds":'});
  assert.equal(malformed.status, 400);
  assert.match(JSON.parse(malformed.body).error, /合法的 JSON/);
});

test('cursor-store write routes keep the readBody 413 and 400 statuses', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  for (const pathname of ['/api/cursor-store/delete', '/api/cursor-store/vacuum']) {
    const huge = await request(port, {
      method: 'POST', path: pathname, headers,
      body: JSON.stringify({confirm: true, padding: 'x'.repeat(20 * 1024)})
    });
    assert.equal(huge.status, 413, `${pathname}: ${huge.body}`);
    assert.match(JSON.parse(huge.body).error, /请求体过大/);

    const malformed = await request(port, {method: 'POST', path: pathname, headers, body: '{"confirm":'});
    assert.equal(malformed.status, 400, `${pathname}: ${malformed.body}`);
    assert.match(JSON.parse(malformed.body).error, /合法的 JSON/);
  }
});

test('cleanup is refused without an explicit confirmation', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const denied = await request(port, {
    method: 'POST', path: '/api/database/cleanup', headers,
    body: JSON.stringify({scope: 'vacuum'})
  });
  assert.equal(denied.status, 400);
  assert.match(JSON.parse(denied.body).error, /显式确认/);
});

test('cleanup with confirmation reaches a temporary database', {skip: SQLITE ? false : '需要 sqlite3 可执行文件'}, async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  // A dead pid keeps wasRunning false, so the route never stops a real bridge
  // or asks the user's service manager anything.
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version: '9.9.9', state: 'stopped', pid: 2147483647, updated: new Date().toISOString()
  }));
  const dbPath = paths(repoRoot).database;
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  execFileSync(SQLITE, [dbPath], {input: 'CREATE TABLE seed(id INTEGER);\nINSERT INTO seed VALUES (1);\n'});

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const response = await request(port, {
    method: 'POST', path: '/api/database/cleanup', headers,
    body: JSON.stringify({scope: 'vacuum', confirm: true})
  });
  assert.equal(response.status, 202, response.body);
  const accepted = JSON.parse(response.body);
  assert.equal(accepted.ok, true, response.body);
  assert.equal(accepted.accepted, true);
  const cleanup = await waitCleanup(port, headers);
  assert.ok(cleanup, 'the worker reported a final state');
  assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
  assert.equal(cleanup.phase, 'done');
  assert.equal(cleanup.result.cleanup.scope, 'vacuum');
  assert.equal(cleanup.result.cleanup.vacuumed, true);
  assert.ok(fs.existsSync(dbPath));
});

test('cleanup worker refuses to run when a recorded bridge process cannot be terminated', {skip: SQLITE ? false : '需要 sqlite3 可执行文件'}, async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  // An alive process whose command line does not carry the engine marker: the
  // killer refuses to signal it, and alive() is what records the refusal.
  const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { try { standIn.kill('SIGKILL'); } catch { /* already gone */ } });
  const root = platformModule.pathsFor(home).config;
  const statusFile = path.join(root, 'status.json');
  fs.writeFileSync(statusFile, JSON.stringify({
    version: '9.9.9', state: 'connected', model: 'group/opus', pid: standIn.pid, updated: new Date().toISOString()
  }));
  // The cleanup finally block restarts the bridge; a stub setup keeps the test
  // away from the real installer and the developer's own service.
  const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-control-repo-'));
  t.after(() => fs.rmSync(fakeRepo, {recursive: true, force: true}));
  fs.writeFileSync(path.join(fakeRepo, 'setup.command'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(fakeRepo, 'install.js'), 'process.exit(0);\n');
  // A real SQLite file proves the worker's stop guard skipped cleanDatabase
  // entirely: a plain missing file would also stay missing if it never ran.
  const dbPath = paths(fakeRepo).database;
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  execFileSync(SQLITE, [dbPath], {input: 'CREATE TABLE seed(id INTEGER);\nINSERT INTO seed VALUES (1);\n'});
  const beforeBytes = fs.readFileSync(dbPath);
  const beforeInfo = fs.statSync(dbPath);

  const {server, port} = await createControlServer({repoRoot: fakeRepo, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const accepted = await request(port, {
    method: 'POST', path: '/api/database/cleanup', headers,
    body: JSON.stringify({scope: 'vacuum', confirm: true})
  });
  assert.equal(accepted.status, 202, accepted.body);
  const result = await waitCleanup(port, headers);
  assert.ok(result, 'the worker reported a final state');
  assert.equal(result.ok, false);
  assert.match(result.error, /后台未能完全停止/);
  assert.ok(result.result.stopFailures.length > 0);
  assert.match(result.result.stopFailures.join('；'), /引擎进程/);
  assert.deepEqual(fs.readFileSync(dbPath), beforeBytes, 'no cleanup ran without a full stop');
  assert.equal(fs.statSync(dbPath).size, beforeInfo.size);
  assert.equal(fs.statSync(dbPath).mtimeMs, beforeInfo.mtimeMs, 'the database was not even opened for a rewrite');
  assert.equal(result.result.restart.ok, true, 'the worker still restarts the bridge');

  // The manual stop route must report the same failure and keep the previous
  // status instead of writing a reassuring "stopped" state.
  const stopped = await request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'stop'})
  });
  const stoppedBody = JSON.parse(stopped.body);
  assert.equal(stoppedBody.ok, false);
  assert.match(stoppedBody.error, /后台未能完全停止/);
  assert.ok(stoppedBody.stop.failures.length > 0);
  assert.equal(JSON.parse(fs.readFileSync(statusFile, 'utf8')).state, 'connected');
});

test('a cleanup worker that died without a result unlocks the console as stale', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const dataDir = paths(repoRoot).data;
  fs.mkdirSync(dataDir, {recursive: true});
  // A recorded phase without finishedAt and with a dead pid: the worker was
  // killed (host quit, crash). It must not keep the console locked forever.
  fs.writeFileSync(path.join(dataDir, 'cleanup-status.json'), JSON.stringify({
    pid: 2147483647,
    scope: 'all',
    phase: 'vacuum',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    finishedAt: null,
    ok: null,
    error: '',
    result: null
  }));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const status = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(status.busy, null, 'a dead worker holds no lock');
  assert.equal(status.cleanup.stale, true);
  assert.equal(status.cleanup.ok, false);
  assert.match(status.cleanup.error, /清理进程已退出/);
});

test('source selection prefers the newest valid package over a stale console copy', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-sources-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const makePackage = (name, version, files) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root, {recursive: true});
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'magpie-agent-cursor-bridge', version}));
    for (const file of files) fs.writeFileSync(path.join(root, file), '// fixture\n');
    return root;
  };
  const oldCopy = makePackage('old-copy', '0.3.6', ['install.js', 'setup.command']);
  const installedSource = makePackage('installed-source', '0.3.12', ['install.js', 'setup.command']);
  const targetCopy = makePackage('target-copy', '0.3.12', []);
  assert.equal(isPackageSource(targetCopy), false, 'a runtime-only copy is not a package source');
  assert.equal(choosePackageSource([targetCopy, oldCopy, installedSource]), installedSource);
  const installation = path.join(dir, 'installation.json');
  fs.writeFileSync(installation, JSON.stringify({version: '0.3.12', source: installedSource}));
  assert.equal(resolveSetupSource(oldCopy, {installation}), installedSource);
  fs.writeFileSync(installation, JSON.stringify({version: '0.3.6', source: oldCopy}));
  assert.equal(resolveSetupSource(installedSource, {installation}), installedSource, 'a newer console copy is never downgraded to an old installation source');
});

test('detached install jobs run from the installed newer source, not the console copy', async (t) => {
  const {p} = resetHome(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-source-fixture-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const make = (name, version, marker) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root, {recursive: true});
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'magpie-agent-cursor-bridge', version}));
    fs.writeFileSync(path.join(root, 'install.js'), `const fs=require('fs'),p=require('path');fs.writeFileSync(p.join(__dirname,${JSON.stringify(marker)}),'ran');process.exit(0);\n`);
    fs.writeFileSync(path.join(root, 'setup.command'), `#!/bin/sh\ntouch "$(dirname "$0")/${marker}"\nexit 0\n`, {mode: 0o755});
    return root;
  };
  const staleConsole = make('console-copy', '0.3.6', 'console-ran');
  const installedSource = make('installed-source', '9.9.9', 'installed-ran');
  fs.mkdirSync(p.root, {recursive: true});
  fs.writeFileSync(p.installation, JSON.stringify({version: '9.9.9', source: installedSource}));
  const state = startInstallJob({repoRoot: staleConsole, p, action: 'restart', log: () => {}});
  assert.equal(state.version, '9.9.9', 'the job records the resolved source version');
  assert.equal(state.to, '9.9.9');
  assert.equal(state.from, '9.9.9');
  const until = Date.now() + 8000;
  while (Date.now() < until && (!fs.existsSync(path.join(installedSource, 'installed-ran')) || !fs.existsSync(p.installExit))) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(path.join(installedSource, 'installed-ran')), true, 'the newer installed source ran setup');
  assert.equal(fs.existsSync(path.join(staleConsole, 'console-ran')), false, 'the stale console copy did not run setup');
});

test('installerHostEnv forwards the host runtime unless MAGPIE_BUN is pinned', () => {
  assert.deepEqual(installerHostEnv({}), {MAGPIE_BUN: process.execPath});
  assert.deepEqual(installerHostEnv({MAGPIE_BUN: ''}), {MAGPIE_BUN: process.execPath});
  assert.deepEqual(installerHostEnv({MAGPIE_BUN: '  '}), {MAGPIE_BUN: process.execPath});
  assert.deepEqual(installerHostEnv({MAGPIE_BUN: '/opt/custom/magpie-bun'}), {});
});

test('installerCommand hands the host runtime to setup.command off Windows only', () => {
  const repo = path.join(os.tmpdir(), 'cursor-bridge-installer-command');
  const posix = installerCommand(repo, 'setup', {environment: {}, windows: false});
  assert.equal(posix.args[0], path.join(repo, 'setup.command'));
  assert.equal(posix.args[1], 'setup');
  assert.deepEqual(posix.env, {MAGPIE_BUN: process.execPath});
  const pinned = installerCommand(repo, 'status', {environment: {MAGPIE_BUN: '/opt/custom/magpie-bun'}, windows: false});
  assert.deepEqual(pinned.env, {});
  const win = installerCommand(repo, 'setup', {environment: {}, windows: true});
  assert.equal(win.command, process.execPath);
  assert.equal(win.args[0], path.join(repo, 'install.js'));
  assert.deepEqual(win.env, {});
});

// Issue #68: Magpie 0.1.7837+ moved the managed Bun directory; the install
// worker must carry the runtime the console host already runs on so
// setup.command does not have to guess, while an explicit MAGPIE_BUN wins.
test('install jobs hand the console host runtime to setup.command through MAGPIE_BUN', {
  skip: process.platform === 'win32' ? 'setup.command 仅在 macOS/Linux 运行' : false
}, async (t) => {
  const {p} = resetHome(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-installer-env-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'magpie-agent-cursor-bridge', version: '0.3.44'}));
  fs.writeFileSync(path.join(root, 'install.js'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(root, 'setup.command'), '#!/bin/sh\nprintf "MAGPIE_BUN=%s\\n" "${MAGPIE_BUN:-}"\nexit 0\n', {mode: 0o755});

  const runJob = async (environment) => {
    startInstallJob({repoRoot: root, p, action: 'setup', log: () => {}, environment});
    const until = Date.now() + 8000;
    while (Date.now() < until && !fs.existsSync(p.installExit)) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fs.existsSync(p.installExit), true, 'the install worker finished');
    return fs.readFileSync(p.installLog, 'utf8').split('\n').map((line) => line.trim());
  };

  const base = {...process.env};
  delete base.MAGPIE_BUN;
  const inherited = await runJob(base);
  assert.ok(inherited.includes(`MAGPIE_BUN=${process.execPath}`), `setup.command saw the host runtime: ${inherited.join(' | ')}`);

  const pinned = await runJob({...base, MAGPIE_BUN: '/opt/custom/magpie-bun'});
  assert.ok(pinned.includes('MAGPIE_BUN=/opt/custom/magpie-bun'), `explicit MAGPIE_BUN was preserved: ${pinned.join(' | ')}`);
  assert.ok(!pinned.includes(`MAGPIE_BUN=${process.execPath}`), 'the host runtime did not override an explicit MAGPIE_BUN');
});

test('busy state is visible on /api/status and later actions get a structured 409', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  // A dead pid makes the restart's stop step a clean no-op: this test is about
  // the observable lock, not process management.
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version: '9.9.9', state: 'stopped', pid: 2147483647, updated: new Date().toISOString()
  }));
  const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-control-repo-'));
  t.after(() => fs.rmSync(fakeRepo, {recursive: true, force: true}));
  // Hold the job long enough for a second request to observe the lock.
  fs.writeFileSync(path.join(fakeRepo, 'setup.command'), '#!/bin/sh\nsleep 1.2\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(fakeRepo, 'install.js'), 'setTimeout(() => process.exit(0), 1200);\n');

  const {server, port} = await createControlServer({repoRoot: fakeRepo, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const idle = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(idle.busy, null);

  // The action starts a detached job and returns immediately; the job state
  // file (and /api/status) is what reports the lock and the result.
  const started = await request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'restart'})
  });
  assert.equal(started.status, 200, started.body);
  const startedBody = JSON.parse(started.body);
  assert.equal(startedBody.ok, true);
  assert.equal(startedBody.pending, true);
  assert.equal(startedBody.job.state, 'running');
  let locked = null;
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    const info = JSON.parse((await request(port, {path: '/api/status', headers})).body);
    if (info.busy) { locked = info.busy; break; }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(locked, 'the lock became visible while the job was still running');
  assert.equal(locked.label, '重启');
  assert.equal(typeof locked.startedAt, 'string');
  assert.ok(locked.elapsedMs >= 0);

  const blocked = await request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'status'})
  });
  assert.equal(blocked.status, 409, blocked.body);
  const blockedBody = JSON.parse(blocked.body);
  assert.equal(blockedBody.code, 'busy');
  assert.equal(blockedBody.busy.label, '重启');
  assert.match(blockedBody.error, /正在执行「重启」，请稍候/);

  let after = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    after = JSON.parse((await request(port, {path: '/api/status', headers})).body);
    if (!after.busy) break;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.equal(after.busy, null, 'the lock is released when the job finishes');
  assert.equal(after.job.state, 'done');
  assert.equal(after.job.action, 'restart');
});

// The reset sweep must never touch the Magpie host (control/host.js), the
// control server itself or unrelated node processes; only this install's
// releases, the native engine binary and this source tree's supervisor qualify.
test('stray process sweep only matches this install', () => {
  const share = '/Users/test/.local/share/magpie-cursor-bridge';
  const repoRoot = '/Users/test/Code/magpie-agent-cursor-bridge-enhanced';
  const output = [
    '999 /usr/bin/node bridge.js supervise',
    '998 /usr/bin/node /opt/x/cursor-magpie-bridge',
    '111 /Users/test/.local/share/magpie-cursor-bridge/releases/0.2.67-x/bin/runtime bridge.js supervise',
    '222 /Users/test/.local/share/magpie-cursor-bridge/releases/0.2.67-x/bin/cursor-magpie-bridge /tmp/effective.json',
    '333 /Applications/magpie.app/Contents/MacOS/magpie',
    '444 /usr/bin/node /Users/test/.local/share/magpie-cursor-bridge/control/host.js',
    `555 node ${repoRoot}/bridge.js supervise`,
    '556 node /Users/test/Code/another-bridge-copy/bridge.js supervise',
    '666 /usr/bin/node /opt/tools/bridge.js status'
  ].join('\n');
  assert.deepEqual(
    parseBridgeProcesses(output, {share, repoRoot, selfPid: 999, parentPid: 998}).map((entry) => entry.pid),
    [111, 222, 555]
  );
});

function resetHome(t) {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  return {home, p: paths(repoRoot)};
}

test('force reset backs up runtime state, restores the proxy and starts fresh', async (t) => {
  const {home, p} = resetHome(t);
  const settings = path.join(home, 'cursor-settings.json');
  const applied = '{\n  "http.proxy": "http://127.0.0.1:58160"\n}\n';
  const original = '{}\n';
  fs.writeFileSync(settings, applied);
  fs.writeFileSync(path.join(p.root, 'settings-journal.json'), JSON.stringify({
    settings,
    entries: {'http.proxy': {before: {exists: false}, applied: {exists: true, value: 'http://127.0.0.1:58160'}}},
    originalText: original,
    appliedText: applied
  }));
  fs.writeFileSync(path.join(p.root, 'effective.json'), '{"models":[]}');
  fs.writeFileSync(path.join(p.root, 'agent-env'), 'export HTTPS_PROXY=http://127.0.0.1:58160');
  fs.writeFileSync(path.join(p.root, 'bridge-settings.json'), '{"runMode":"lite"}');
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), '12345');

  let stopped = 0;
  let setup = 0;
  const result = await resetBridge(repoRoot, {
    stop: async () => { stopped += 1; return {stopped: true, failures: []}; },
    setup: async () => { setup += 1; return {ok: true, code: 0, stdout: 'installed v9.9.9', stderr: '', error: ''}; },
    exec: async () => ({ok: true, code: 0, stdout: '', stderr: '', error: ''}),
    now: () => new Date(2026, 11, 10, 10, 13, 42)
  });

  assert.equal(result.ok, true);
  assert.equal(stopped, 1);
  assert.equal(setup, 1);
  const backup = path.join(p.root, 'backups', 'reset-20261210-101342');
  assert.equal(result.reset.backup, backup);
  for (const name of ['status.json', 'effective.json', 'agent-env', 'settings-journal.json', 'supervisor.lock']) {
    assert.ok(fs.existsSync(path.join(backup, name)), `${name} was backed up`);
    assert.equal(fs.existsSync(path.join(p.root, name)), false, `${name} is gone`);
  }
  assert.ok(fs.existsSync(path.join(p.root, 'connection.json')), 'the Magpie connection is preserved');
  assert.ok(fs.existsSync(path.join(p.root, 'bridge-settings.json')), 'user parameters are preserved');
  assert.equal(fs.readFileSync(settings, 'utf8'), original, 'the proxy is restored');
  assert.deepEqual(result.reset.warnings, []);
});

test('force reset starts even when the settings file is malformed', async (t) => {
  const {home, p} = resetHome(t);
  const settings = path.join(home, 'cursor-settings.json');
  fs.writeFileSync(settings, '{\n  "http.proxy": "http://127.0.0.1:58160",\n');
  fs.writeFileSync(path.join(p.root, 'settings-journal.json'), JSON.stringify({
    settings,
    entries: {'http.proxy': {before: {exists: false}, applied: {exists: true, value: 'http://127.0.0.1:58160'}}},
    originalText: '{}\n',
    appliedText: 'stale'
  }));

  let setup = 0;
  const result = await resetBridge(repoRoot, {
    stop: async () => ({stopped: true, failures: []}),
    setup: async () => { setup += 1; return {ok: true, code: 0, stdout: '', stderr: '', error: ''}; },
    exec: async () => ({ok: true, code: 0, stdout: '', stderr: '', error: ''})
  });

  assert.equal(result.ok, true);
  assert.equal(setup, 1);
  assert.equal(result.reset.restore.ok, false);
  assert.match(result.reset.warnings.join(' '), /Cursor 代理设置未能还原/);
  assert.equal(fs.existsSync(path.join(p.root, 'settings-journal.json')), false);
});

test('console exposes a confirmed force reset action', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  assert.match(html, /<button[^>]*id="forceReset"[^>]*>/);
  assert.match(html, /id="resetDialog"/);
  assert.match(html, /<button[^>]*id="resetGo"[^>]*class="danger"[^>]*>/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /\$\('forceReset'\)\.addEventListener\('click'/);
  assert.match(ui, /\$\('resetGo'\)\.addEventListener\('click',[\s\S]{0,120}runAction\('reset'\)/);
  assert.match(ui, /reset: '强制重置'/);
});

test('update state follows the detached installer on disk', t => {
  const {p} = resetHome(t);
  fs.mkdirSync(p.root, {recursive: true});
  assert.equal(readUpdateState(p).state, 'idle');
  const base = {
    from: '0.2.69',
    to: '0.2.70',
    started: new Date().toISOString(),
    workerPid: process.pid,
    log: path.join(p.root, 'update.log'),
    exit: path.join(p.root, 'update.exit')
  };
  fs.writeFileSync(base.log, 'installing\n');
  fs.writeFileSync(path.join(p.root, 'update.json'), JSON.stringify({...base, state: 'running'}));
  assert.equal(readUpdateState(p).state, 'running');

  fs.writeFileSync(base.exit, '0\n');
  const done = readUpdateState(p);
  assert.equal(done.state, 'done');
  assert.equal(done.from, '0.2.69');
  assert.equal(done.to, '0.2.70');
  assert.match(fs.readFileSync(path.join(p.root, 'update.json'), 'utf8'), /"state": "done"/);

  fs.writeFileSync(path.join(p.root, 'update.json'), JSON.stringify({...base, state: 'running'}));
  fs.writeFileSync(base.log, 'setup failed: boom\n');
  fs.writeFileSync(base.exit, '1\n');
  const failed = readUpdateState(p);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /退出码 1/);
  assert.match(failed.logTail, /boom/);
});

test('update state treats a dead worker without an exit marker as failed', t => {
  const {p} = resetHome(t);
  fs.mkdirSync(p.root, {recursive: true});
  fs.writeFileSync(path.join(p.root, 'update.json'), JSON.stringify({
    state: 'running',
    from: '0.2.69',
    to: '0.2.70',
    started: new Date().toISOString(),
    workerPid: 99999999,
    log: path.join(p.root, 'update.log'),
    exit: path.join(p.root, 'update.exit')
  }));
  const result = readUpdateState(p);
  assert.equal(result.state, 'failed');
  assert.match(result.error, /未留下完成标记/);
});

test('update worker records the installer exit code', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-update-worker-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const log = path.join(dir, 'update.log');
  const exit = path.join(dir, 'update.exit');
  const worker = path.join(repoRoot, 'control/update-worker.js');
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, process.execPath, JSON.stringify(['-e', 'process.exit(0)']), log, exit], {stdio: 'ignore'});
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(exit, 'utf8').trim(), '0');
  assert.ok(fs.existsSync(log));
});

test('update worker enforces the total timeout and records exit 124', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-worker-timeout-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const log = path.join(dir, 'job.log');
  const exit = path.join(dir, 'job.exit');
  const worker = path.join(repoRoot, 'control/update-worker.js');
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, process.execPath, JSON.stringify(['-e', 'setInterval(() => {}, 1000)']), log, exit], {
      stdio: 'ignore',
      env: {...process.env, BRIDGE_WORKER_TIMEOUT_MS: '300'}
    });
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(exit, 'utf8').trim(), '124');
  assert.match(fs.readFileSync(log, 'utf8'), /超过总时限/);
});

test('install job state follows the detached installer on disk', t => {
  const {p} = resetHome(t);
  fs.mkdirSync(p.root, {recursive: true});
  assert.equal(readInstallJobState(p).state, 'idle');
  const base = {
    action: 'start', version: '0.2.95', from: '0.2.92', to: '0.2.95', attempt: 1,
    startedAt: new Date().toISOString(), workerPid: process.pid,
    log: p.installLog, exit: p.installExit
  };
  fs.writeFileSync(base.log, '正在下载原生引擎…\n');
  fs.writeFileSync(p.installJob, JSON.stringify({...base, state: 'running'}));
  fs.writeFileSync(p.engineDownload, JSON.stringify({state: 'downloading', attempt: 1, attempts: 3, bytes: 1600000, total: 11643750, percent: 13.8}));
  const running = readInstallJobState(p);
  assert.equal(running.state, 'running');
  assert.equal(running.action, 'start');
  assert.equal(running.progress.percent, 13.8);
  assert.equal(running.progress.bytes, 1600000);

  fs.writeFileSync(base.exit, '0\n');
  const done = readInstallJobState(p);
  assert.equal(done.state, 'done');
  assert.equal(done.action, 'start');
  assert.match(fs.readFileSync(p.installJob, 'utf8'), /"state": "done"/);

  fs.writeFileSync(p.installJob, JSON.stringify({...base, state: 'running'}));
  fs.writeFileSync(base.log, 'preparing\n原生引擎下载失败：fetch 下载失败：ECONNRESET（已尝试 3 次）\n请检查网络或代理\n');
  fs.writeFileSync(p.installExit, '1\n');
  fs.writeFileSync(p.engineDownload, JSON.stringify({state: 'failed', failed: true, error: '原生引擎下载失败：fetch 下载失败：ECONNRESET', percent: 42}));
  const failed = readInstallJobState(p);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, '命令退出码 1');
  assert.equal(failed.detail, '原生引擎下载失败：fetch 下载失败：ECONNRESET（已尝试 3 次）');
  assert.match(failed.errorText, /命令退出码 1：原生引擎下载失败：fetch 下载失败：ECONNRESET/);
  assert.equal(failed.downloadFailed, true);
  assert.match(failed.logTail, /ECONNRESET/);
});

test('install job state marks dead workers failed and stalled jobs timed out', t => {
  const {p} = resetHome(t);
  fs.mkdirSync(p.root, {recursive: true});
  fs.writeFileSync(p.installJob, JSON.stringify({state: 'running', action: 'start', startedAt: new Date().toISOString(), workerPid: 99999999, log: p.installLog, exit: p.installExit}));
  const dead = readInstallJobState(p);
  assert.equal(dead.state, 'failed');
  assert.match(dead.error, /未留下完成标记/);
  fs.rmSync(p.installExit, {force: true});
  const stale = new Date(Date.now() - 50 * 60 * 1000).toISOString();
  fs.writeFileSync(p.installJob, JSON.stringify({state: 'running', action: 'start', startedAt: stale, workerPid: process.pid, log: p.installLog, exit: p.installExit}));
  const timedOut = readInstallJobState(p);
  assert.equal(timedOut.state, 'failed');
  assert.match(timedOut.error, /初始化超时/);
});

test('manual engine import verifies a gzip asset and starts setup', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-import-'));
  const previousHome = process.env.CURSOR_BRIDGE_HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousData = process.env.XDG_DATA_HOME;
  const previousAppData = process.env.APPDATA;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.CURSOR_BRIDGE_HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
  process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  // paths() resolves Windows layouts from %APPDATA%/%LOCALAPPDATA%, not from
  // home: without pointing those at the temporary home the test writes its
  // fake engine cache into the real installation and a second run sees it.
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  }
  t.after(() => {
    for (const [key, value] of [
      ['CURSOR_BRIDGE_HOME', previousHome], ['XDG_CONFIG_HOME', previousXdg], ['XDG_DATA_HOME', previousData],
      ['APPDATA', previousAppData], ['LOCALAPPDATA', previousLocalAppData]
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, {recursive: true, force: true});
  });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-import-repo-'));
  t.after(() => fs.rmSync(repo, {recursive: true, force: true}));
  const key = platformModule.integrityKeyFor();
  const suffix = key.startsWith('win32-') ? '.exe' : '';
  const binaryName = `cursor-magpie-bridge-0.2.99-${key}${suffix}`;
  const assetName = `${binaryName}.gz`;
  const content = Buffer.from(`fake-engine-${key}`);
  const digest = createHash('sha256').update(content).digest('hex');
  const integrity = {
    version: '9.9.9', engineVersion: '0.2.99', platforms: {[key]: digest},
    engineAssets: {baseUrl: 'https://example.test/releases/download', files: {[key]: {release: 'v9.9.9', name: assetName}}}
  };
  fs.writeFileSync(path.join(repo, 'integrity.json'), JSON.stringify(integrity, null, 2));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({name: 'magpie-agent-cursor-bridge', version: '9.9.9', repository: {url: 'https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced'}}));
  fs.writeFileSync(path.join(repo, 'setup.command'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(repo, 'install.js'), 'process.exit(0);\n');
  const {server, port} = await createControlServer({repoRoot: repo, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const rejected = await request(port, {
    method: 'POST', path: '/api/engine/import', headers: {...headers, 'content-type': 'application/octet-stream'},
    body: 'not-an-engine'
  });
  assert.equal(rejected.status, 400, rejected.body);
  assert.match(JSON.parse(rejected.body).error, /原生引擎校验失败/);

  const accepted = await request(port, {
    method: 'POST', path: '/api/engine/import', headers: {...headers, 'content-type': 'application/octet-stream'},
    body: zlib.gzipSync(content)
  });
  assert.equal(accepted.status, 200, accepted.body);
  const acceptedBody = JSON.parse(accepted.body);
  assert.equal(acceptedBody.pending, true);
  assert.equal(acceptedBody.engine.digest, digest);
  assert.equal(acceptedBody.job.action, 'import');

  let job = null;
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const data = JSON.parse((await request(port, {path: '/api/status', headers})).body);
    if (data.job && data.job.state !== 'running') { job = data.job; break; }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.equal(job?.state, 'done', JSON.stringify(job));
  const p = paths(repo);
  const cache = path.join(p.share, 'engine-cache', key, binaryName);
  assert.ok(fs.existsSync(cache), 'the verified engine is stored in the cache');
  assert.deepEqual(fs.readFileSync(cache), content);
});

test('console overview reports plugin, installed backend and target engine versions', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};
  const status = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(status.overview.version, '9.9.9');
  assert.equal(status.overview.packageVersion, version);
  assert.equal(status.overview.upgradePending, false, 'a newer backend is not a pending plugin upgrade');
  assert.equal(status.overview.consoleStale, true, 'the cached console copy is older than the backend');
  const integrity = JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8'));
  assert.equal(status.overview.targetEngineVersion, integrity.engineVersion);
  assert.equal(status.overview.engine.targetVersion, integrity.engineVersion);
  assert.equal(status.overview.lastModel, 'group/opus');
  assert.equal(status.overview.connection.blank, false);

  // Magpie may reset connection.json to {} when a plugin update reloads the agent.
  const p = paths(repoRoot);
  fs.mkdirSync(path.dirname(p.connections[0]), {recursive: true});
  fs.writeFileSync(p.connections[0], '{}\n');
  const {server: second, port: secondPort} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => second.close(resolve)));
  const secondPage = await request(secondPort, {path: '/'});
  const secondToken = secondPage.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const blank = JSON.parse((await request(secondPort, {path: '/api/status', headers: {'x-magpiebridge-token': secondToken}})).body);
  assert.equal(blank.overview.connection.blank, true);
  assert.equal(blank.overview.connection.enabled, false);
  assert.equal(blank.overview.lastModel, 'group/opus');
});

test('console exposes manual engine import and last-model reconnect controls', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  for (const id of ['engineImport', 'engineFile', 'agentReconnect', 'agentReconnectModel', 'installLog', 'installLogText']) {
    assert.match(html, new RegExp(`id="${id}"`), `console control: ${id}`);
  }
  assert.match(ui, /\/api\/engine\/import/);
  assert.match(ui, /\$\('engineImport'\)\.addEventListener\('click'/);
  assert.match(ui, /\$\('agentReconnect'\)\.addEventListener\('click'/);
  assert.match(ui, /后台初始化失败（升级未完成/);
  assert.match(ui, /手动导入引擎/);
});

// The stop guard only signals pids whose command line carries the marker, so a
// fake supervisor has to be launched from a file actually named bridge.js.
function fakeSupervisor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stop-supervisor-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const script = path.join(dir, 'bridge.js');
  fs.writeFileSync(script, "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);\n");
  const child = spawn(process.execPath, [script, 'supervise'], {stdio: 'ignore'});
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
  return child;
}

test('stopBridge removes the injected env and grok model block after a full stop', async (t) => {
  const {home, p} = resetHome(t);
  const previousGrokHome = process.env.GROK_HOME;
  delete process.env.GROK_HOME;
  t.after(() => {
    if (previousGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previousGrokHome;
  });
  const supervisor = fakeSupervisor(t);
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), String(supervisor.pid));
  fs.writeFileSync(p.status, JSON.stringify({version: '9.9.9', state: 'connected', proxy: 'http://127.0.0.1:58160'}));
  const envFile = envFileFor(p.root);
  fs.writeFileSync(envFile, "export HTTPS_PROXY='http://127.0.0.1:58160'\n");
  const grokConfig = path.join(home, '.grok', 'config.toml');
  fs.mkdirSync(path.dirname(grokConfig), {recursive: true});
  const userConfig = '[cli]\nchannel = "unified"\n';
  fs.writeFileSync(grokConfig, `${userConfig}\n${BLOCK_BEGIN}\n[model."magpie-x"]\nmodel = "x"\n${BLOCK_END}\n`);

  const result = await stopBridge(repoRoot);
  assert.equal(result.stopped, true, JSON.stringify(result));
  assert.equal(fs.existsSync(envFile), false, 'the injected env file is removed');
  assert.equal(fs.readFileSync(grokConfig, 'utf8'), userConfig, 'the grok bridge block is removed and user settings kept');
});

test('stopBridge keeps the injected env when a recorded process survived the stop', async (t) => {
  const {p} = resetHome(t);
  // A process whose command line lacks the bridge.js marker: the stop guard
  // refuses to signal it, so the stop reports a failure and the injected env
  // stays because a live supervisor may still rewrite it.
  const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { try { standIn.kill('SIGKILL'); } catch { /* already gone */ } });
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), String(standIn.pid));
  fs.writeFileSync(p.status, JSON.stringify({version: '9.9.9', state: 'connected', proxy: 'http://127.0.0.1:58160'}));
  const envFile = envFileFor(p.root);
  fs.writeFileSync(envFile, "export HTTPS_PROXY='http://127.0.0.1:58160'\n");

  const result = await stopBridge(repoRoot);
  assert.equal(result.stopped, false);
  assert.match(result.failures.join('；'), /监管进程未能终止/);
  assert.ok(fs.existsSync(envFile), 'the injected env is kept while the process survives');
});

test('stop action clears runtime fields from status and hints at reopening Grok Build', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const p = paths(repoRoot);
  const supervisor = fakeSupervisor(t);
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), String(supervisor.pid));
  fs.writeFileSync(p.status, JSON.stringify({
    version: '9.9.9', state: 'connected', model: 'group/opus', models: 4,
    proxy: 'http://127.0.0.1:58160', backend: 'http://127.0.0.1:53902', pid: 99999999,
    updated: '2026-01-01T00:00:01.000Z'
  }));
  const envFile = envFileFor(p.root);
  fs.writeFileSync(envFile, "export HTTPS_PROXY='http://127.0.0.1:58160'\n");

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const response = await request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'stop'})
  });
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true, response.body);
  assert.match(body.stdout, /完全退出后重新打开/);
  const status = JSON.parse(fs.readFileSync(p.status, 'utf8'));
  assert.equal(status.state, 'stopped');
  assert.equal(status.proxy, undefined);
  assert.equal(status.pid, undefined);
  assert.equal(status.backend, undefined);
  assert.equal(fs.existsSync(envFile), false);
});

test('console model display-name card warns against official model name collisions', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(html, /显示名请避免与官方模型同名/);
  assert.match(html, /data-tip="[^"]*避免与 Grok Build 官方模型显示名同名/);
  assert.match(ui, /显示名请避免与官方模型同名/);
  // Issue #54: default labels keep "model · provider"; custom aliases are verbatim.
  assert.match(html, /data-tip="[^"]*按「模型名 · 供应商」完整显示/);
  assert.match(html, /data-tip="[^"]*自定义显示名（别名）原样显示，不自动追加供应商/);
});

test('console model card renames to 模型 and adds Fast preset and default-name fill controls', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(html, /<details id="modelNamesCard"[^>]*>[\s\S]*?<h2>模型<\/h2>/);
  assert.match(html, /<th>Fast 预设<\/th>/);
  assert.match(html, /data-tip="[^"]*Context 预设、Effort 预设与 Fast 预设决定该模型默认变体/);
  assert.match(ui, /PRESET_FASTS/);
  assert.match(ui, /dataset\.presetFast = model\.id/);
  assert.match(ui, /data-preset-fast/);
  assert.match(ui, /dataset\.fillDefault = model\.id/);
  assert.match(ui, /defaultButton\.textContent = '默认'/);
  assert.match(ui, /input\.value = defaultName\.slice\(0, input\.maxLength\)/);
  assert.match(ui, /fast !== undefined \? \{fast\} : \{\}/);
});

test('console exposes a Windows certificate install fallback button', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(html, /<button id="certInstall"[^>]*>安装证书<\/button>/);
  assert.match(ui, /\$\('certInstall'\)\.addEventListener\('click', installCertificate\)/);
  assert.match(ui, /\/api\/certificate/);
  assert.match(ui, /certButton\.hidden = \(overview\.platform \|\| ''\) !== 'win32'/);
});

test('installBridgeCertificate reports trust state, direct/elevated installs and failures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-cert-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const p = {root: path.join(dir, 'cfg'), data: path.join(dir, 'cfg', 'data'), share: path.join(dir, 'share'), installation: path.join(dir, 'cfg', 'installation.json')};
  fs.mkdirSync(path.join(p.data, 'ca'), {recursive: true});
  const certFile = path.join(p.data, 'ca', 'ca.crt');
  fs.writeFileSync(certFile, `-----BEGIN CERTIFICATE-----\n${Buffer.from('console-certificate').toString('base64')}\n-----END CERTIFICATE-----\n`);
  const thumbprint = certificateThumbprint(certFile);

  const unsupported = await installBridgeCertificate(repoRoot, {p: {}, plat: {IS_WIN: false}, exec: async () => { throw new Error('no exec'); }});
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /无需在控制台安装证书/);

  const missing = await installBridgeCertificate(dir, {p: {root: path.join(dir, 'empty'), data: path.join(dir, 'empty', 'data'), share: path.join(dir, 'empty-share')}, plat: {IS_WIN: true}, exec: async () => { throw new Error('no exec'); }});
  assert.equal(missing.ok, false);
  assert.match(missing.error, /尚未生成桥接证书/);

  const existingCalls = [];
  const existing = await installBridgeCertificate(repoRoot, {
    p, plat: {IS_WIN: true}, log: () => {},
    exec: async (cmd, args) => {
      existingCalls.push({cmd, args});
      return {ok: true, code: 0, stdout: String(args.at(-1) || '').includes(thumbprint) ? thumbprint : '', stderr: ''};
    }
  });
  assert.equal(existing.ok, true);
  assert.equal(existing.already, true);
  assert.equal(existing.method, 'existing');
  assert.equal(existing.thumbprint, thumbprint);
  assert.equal(existingCalls.length, 1, 'an already trusted CA needs only the probe');
  assert.equal(existingCalls[0].args[0], 'query');
  assert.ok(!String(existingCalls[0].cmd).toLowerCase().includes('powershell'), 'the trust probe does not need PowerShell');

  let trusted = false;
  const directCalls = [];
  const direct = await installBridgeCertificate(repoRoot, {
    p, plat: {IS_WIN: true}, log: () => {},
    exec: async (cmd, args) => {
      directCalls.push({cmd, args});
      if (args[0] === '-addstore') { trusted = true; return {ok: true, code: 0, stdout: '', stderr: ''}; }
      if (args[0] === 'query') return {ok: trusted, code: trusted ? 0 : 1, stdout: trusted ? String(args.at(-1) || '') : '', stderr: ''};
      return {ok: true, code: 0, stdout: '', stderr: ''};
    }
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.method, 'direct');
  assert.equal(direct.already, false);
  assert.ok(direct.manualCommand.startsWith('certutil -addstore -f Root "'));
  assert.ok(directCalls.some((call) => call.args[0] === '-addstore' && call.args[3] === certFile));

  trusted = false;
  let elevated = false;
  const elevatedCalls = [];
  const viaUac = await installBridgeCertificate(repoRoot, {
    p, plat: {IS_WIN: true}, log: () => {},
    exec: async (cmd, args) => {
      elevatedCalls.push({cmd, args});
      if (args[0] === 'query') return {ok: trusted, code: trusted ? 0 : 1, stdout: trusted ? String(args.at(-1) || '') : '', stderr: ''};
      if (args[0] === '-addstore') return {ok: false, code: 1, stdout: '', stderr: 'Access is denied.'};
      const script = String(args.at(-1) || '');
      if (script.includes('Start-Process')) { elevated = true; trusted = true; return {ok: true, code: 0, stdout: '', stderr: ''}; }
      return {ok: true, code: 0, stdout: '', stderr: ''};
    }
  });
  assert.equal(viaUac.ok, true);
  assert.equal(viaUac.method, 'elevated');
  assert.ok(elevated);
  const scriptCall = elevatedCalls.find((call) => String(call.args.at(-1) || '').includes('Start-Process'));
  assert.ok(scriptCall, 'the UAC elevation script ran');
  assert.ok(String(scriptCall.args.at(-1)).includes(`-ArgumentList '-addstore -f Root "${certFile}"'`));

  const failed = await installBridgeCertificate(repoRoot, {
    p, plat: {IS_WIN: true}, log: () => {},
    exec: async (cmd, args) => {
      if (args[0] === 'query') return {ok: false, code: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key.'};
      const script = String(args.at(-1) || '');
      if (script.includes('Start-Process')) return {ok: false, code: 1, stdout: '', stderr: 'Start-Process : 操作已被用户取消。'};
      if (args[0] === '-addstore') return {ok: false, code: 1, stdout: '', stderr: 'Access is denied.'};
      return {ok: true, code: 0, stdout: '', stderr: ''};
    }
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.trusted, false);
  assert.equal(failed.code, 1);
  assert.match(failed.error, /取消/);
  assert.ok(failed.error.includes(failed.manualCommand));
  assert.ok(failed.manualCommand.includes(certFile));
});

test('installBridgeCertificate resolves PowerShell by absolute path without PATH', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-cert-path-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const p = {root: path.join(dir, 'cfg'), data: path.join(dir, 'cfg', 'data'), share: path.join(dir, 'share'), installation: path.join(dir, 'cfg', 'installation.json')};
  fs.mkdirSync(path.join(p.data, 'ca'), {recursive: true});
  const certFile = path.join(p.data, 'ca', 'ca.crt');
  fs.writeFileSync(certFile, `-----BEGIN CERTIFICATE-----\n${Buffer.from('missing-path-certificate').toString('base64')}\n-----END CERTIFICATE-----\n`);
  let trusted = false;
  const calls = [];
  const environment = {SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', PATH: '', Path: '', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)'};
  const result = await installBridgeCertificate(repoRoot, {
    p, plat: {IS_WIN: true}, environment, log: () => {},
    exec: async (cmd, args) => {
      calls.push({cmd, args});
      if (args[0] === 'query') return {ok: trusted, code: trusted ? 0 : 1, stdout: trusted ? String(args.at(-1) || '') : '', stderr: ''};
      if (args[0] === '-addstore') return {ok: false, code: 1, stdout: '', stderr: 'Access is denied.'};
      if (String(args.at(-1) || '').includes('Start-Process')) { trusted = true; return {ok: true, code: 0, stdout: '', stderr: ''}; }
      return {ok: true, code: 0, stdout: '', stderr: ''};
    }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.method, 'elevated');
  const elevation = calls.find((call) => String(call.args.at(-1) || '').includes('Start-Process'));
  assert.ok(elevation, 'the UAC elevation script ran');
  assert.match(String(elevation.cmd), /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i, 'PowerShell is resolved without PATH');
  assert.ok(!/^powershell$/i.test(String(elevation.cmd)), 'the bare powershell name is never used when the absolute file is known');
});

test('lastLogLine surfaces PowerShell lookup failures instead of the download validation line', () => {
  const tail = [
    '正在下载原生引擎（win32-x64，cursor-magpie-bridge-0.2.52-win32-x64.exe.gz）…',
    '原生引擎已下载并通过校验（win32-x64）',
    '正在将桥接证书加入本机「受信任的根证书颁发机构」；Windows 会弹出一次管理员确认窗口。私钥只保存在本机。',
    '证书未加入本机受信任的根证书：Executable not found in $PATH: "powershell"；请在管理员确认窗口选择「是」后重试，或在控制台点「安装证书」'
  ].join('\n');
  assert.match(lastLogLine(tail), /证书未加入本机受信任的根证书/);
});

test('lastLogLine surfaces a crashing engine instead of the download validation line', () => {
  const tail = [
    '正在下载原生引擎（win32-x64，cursor-magpie-bridge-0.2.69-win32-x64.exe.gz）…',
    '原生引擎已下载并通过校验（win32-x64）',
    '原生引擎无法在本机运行（cursor-magpie-bridge-0.2.69-win32-x64.exe）：cursor-magpie-bridge-0.2.69-win32-x64.exe 执行失败（退出码 3221225477（0xC0000005 ACCESS_VIOLATION））'
  ].join('\n');
  assert.match(lastLogLine(tail), /原生引擎无法在本机运行/);
  assert.doesNotMatch(lastLogLine(tail), /已下载并通过校验/);
  // Older installer builds logged the English line without an exit code; it
  // must still win over the download-success line when users paste old logs.
  const legacy = [
    '原生引擎已下载并通过校验（win32-x64）',
    'cursor-magpie-bridge-0.2.69-win32-x64.exe failed: '
  ].join('\n');
  assert.match(lastLogLine(legacy), /exe failed/);
});

test('console 安装证书 endpoint runs the installer under the shared busy lock', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started = false;
  const certificateInstaller = async (_root, {log}) => {
    started = true;
    log('waiting for certificate trust');
    await gate;
    return {ok: true, trusted: true, already: false, method: 'elevated', cert: 'C:/fake/ca.crt', thumbprint: 'ABC', manualCommand: '', error: '', log: ['done']};
  };
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}, certificateInstaller});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const first = request(port, {method: 'POST', path: '/api/certificate', headers, body: '{}'});
  let busy = null;
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    const status = JSON.parse((await request(port, {path: '/api/status', headers})).body);
    if (status.busy) { busy = status.busy; break; }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(started, 'the injected installer started');
  assert.ok(busy, 'the certificate action is visible on /api/status');
  assert.equal(busy.label, '安装证书');

  const blocked = await request(port, {method: 'POST', path: '/api/certificate', headers, body: '{}'});
  assert.equal(blocked.status, 409, blocked.body);
  assert.equal(JSON.parse(blocked.body).code, 'busy');

  release();
  const done = await first;
  assert.equal(done.status, 200, done.body);
  const body = JSON.parse(done.body);
  assert.equal(body.ok, true);
  assert.equal(body.method, 'elevated');
  const after = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(after.busy, null, 'the lock is released after the action finishes');
});

test('stop action reports Cursor settings skipped because they changed externally', async (t) => {
  const {home, p} = resetHome(t);
  fs.writeFileSync(p.status, JSON.stringify({version: '9.9.9', state: 'connected'}));
  const settings = path.join(home, 'cursor-settings.json');
  const applied = '{\n  "http.proxy": "http://127.0.0.1:58160"\n}\n';
  fs.writeFileSync(settings, '{\n  "http.proxy": "http://127.0.0.1:19999"\n}\n');
  fs.writeFileSync(path.join(p.root, 'settings-journal.json'), JSON.stringify({
    settings,
    entries: {'http.proxy': {before: {exists: false}, applied: {exists: true, value: 'http://127.0.0.1:58160'}}},
    originalText: '{}\n',
    appliedText: applied
  }));

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const response = await request(port, {method: 'POST', path: '/api/action', headers, body: JSON.stringify({action: 'stop'})});
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true, response.body);
  assert.match(body.stdout, /未完全还原/);
  assert.match(body.stdout, /http\.proxy/);
  assert.equal(fs.existsSync(path.join(p.root, 'settings-journal.json')), false);
});

test('console database, diagnostics and capacity controls are wired', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  for (const id of [
    'previewScope', 'previewTargetMB', 'previewRun', 'previewOutput',
    'dbOccupancyBox', 'dbOccupancyBody', 'dbOccupancyHint',
    'diagRunId', 'diagRunExport',
    'logsMaxMB', 'diagnosticsKeep', 'diagnosticsMaxMB', 'databaseSoftLimitMB'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `ui.html must contain #${id}`);
  }
  assert.match(ui, /\$\('previewRun'\)\.addEventListener\('click', runCleanupPreview\)/);
  assert.match(ui, /\$\('diagRunExport'\)\.addEventListener\('click', exportRunReport\)/);
  assert.match(ui, /\/api\/database\/cleanup\/preview\?\$\{params\.toString\(\)\}/);
  assert.match(ui, /api\('\/api\/diagnostics', \{method: 'POST', body: \{run: runId\}\}\)/);
  for (const key of ['logsMaxMB', 'diagnosticsKeep', 'diagnosticsMaxMB', 'databaseSoftLimitMB']) {
    assert.ok(ui.includes(`'${key}'`), `ui.js must read/write ${key}`);
  }
  assert.match(ui, /function renderOccupancy\(\)/);
  assert.match(ui, /dbOccupancy = data\.occupancy/);
});

test('quick entry folder opens without windowsHide so explorer shows its window (issue #71)', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'control/server.js'), 'utf8');
  // Windows explorer is a GUI process: libuv maps windowsHide to SW_HIDE in
  // STARTUPINFO, so the folder window explorer creates stays invisible while
  // the exit code still reads as success. run() must expose the flag and
  // /api/open must pass windowsHide: false for GUI openers.
  assert.match(source, /function run\(command, args, \{timeout = 15000, env, windowsHide = true\} = \{\}\)/);
  assert.match(source, /maxBuffer: 2 \* 1024 \* 1024, windowsHide, /);
  assert.match(source, /run\(opener\.command, opener\.args, \{timeout: 10000, windowsHide: false\}\)/);
});
