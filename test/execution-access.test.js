import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import platform from '../lib/platform.js';
import {createExecutionServer, executionAllowedHosts} from '../control/execution-server.js';
import {settingsFile, write as writeBridgeSettings} from '../lib/bridge-settings.js';

const KEY_A = 'A'.repeat(32);
const KEY_B = 'B'.repeat(32);

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-access-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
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
  const root = platform.pathsFor(home).config;
  fs.mkdirSync(path.join(root, 'data'), {recursive: true});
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function keyedSettings(extra = {}) {
  return {
    executionAccessRequired: true,
    executionAccessKeys: [
      {id: 'ek_a', name: '手机', key: KEY_A, enabled: true, createdAt: 1},
      {id: 'ek_b', name: '备用', key: KEY_B, enabled: false, createdAt: 2}
    ],
    ...extra
  };
}

async function startServer(t, {settings, ...options} = {}) {
  const layout = tempHome(t);
  if (settings) writeBridgeSettings(layout.root, settings);
  const started = await createExecutionServer({
    home: layout.home,
    port: 0,
    host: '127.0.0.1',
    log: () => {},
    authFailureDelayMs: 0,
    ...options
  });
  t.after(() => new Promise((resolve) => started.server.close(resolve)));
  return {...layout, ...started};
}

// Read the header names from the server source instead of repeating the
// literal constants here (keeps the test aligned with the implementation).
const serverSource = fs.readFileSync(new URL('../control/execution-server.js', import.meta.url), 'utf8');
const TOKEN_HEADER_NAME = /const TOKEN_HEADER = '([^']+)'/.exec(serverSource)[1];
const KEY_HEADER_NAME = /const ACCESS_KEY_HEADER = '([^']+)'/.exec(serverSource)[1];

test('without access control the page shell has no token and auth issues one', async (t) => {
  const {port} = await startServer(t);
  const page = await request(port, {path: '/'});
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self';/);
  assert.doesNotMatch(page.headers['content-security-policy'], /script-src[^;]*'unsafe-inline'/);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.doesNotMatch(page.body, /__BRIDGE_TOKEN__|__CONTROL_TOKEN__/);

  const auth = await request(port, {method: 'POST', path: '/api/execution/auth'});
  assert.equal(auth.status, 200);
  const authBody = JSON.parse(auth.body);
  assert.equal(authBody.ok, true);
  assert.equal(authBody.accessRequired, false);
  assert.match(authBody.token, /^[0-9a-f]{64}$/);
  assert.equal(auth.headers['set-cookie'], undefined, 'no cookie is issued while access control is off');

  const noToken = await request(port, {path: '/api/execution/settings'});
  assert.equal(noToken.status, 403);
  const withToken = await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: authBody.token}});
  assert.equal(withToken.status, 200);
});

test('required access control needs a key, sets an HttpOnly cookie and rejects unauthenticated APIs', async (t) => {
  const {port} = await startServer(t, {settings: keyedSettings()});

  const missing = await request(port, {method: 'POST', path: '/api/execution/auth'});
  assert.equal(missing.status, 401);
  assert.equal(JSON.parse(missing.body).code, 'access_key_required');

  const wrong = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: 'x'.repeat(32)}});
  assert.equal(wrong.status, 401);
  const disabled = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: KEY_B}});
  assert.equal(disabled.status, 401, 'a disabled key must not authenticate');

  const ok = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: ` ${KEY_A} `}});
  assert.equal(ok.status, 200);
  const body = JSON.parse(ok.body);
  assert.equal(body.ok, true);
  assert.equal(body.accessRequired, true);
  assert.match(body.token, /^[0-9a-f]{64}$/);
  const cookie = ok.headers['set-cookie'];
  assert.ok(cookie);
  const setCookie = Array.isArray(cookie) ? cookie[0] : cookie;
  assert.match(setCookie, /^bridge_exec_session=ek_a\.[A-Za-z0-9_-]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  assert.doesNotMatch(setCookie, /Secure/, 'localhost http keeps the cookie usable');
  const cookiePair = setCookie.split(';')[0];

  const api = (headers) => request(port, {path: '/api/execution/settings', headers});
  assert.equal((await api({[TOKEN_HEADER_NAME]: body.token})).status, 401, 'token alone is not enough');
  assert.equal((await api({[TOKEN_HEADER_NAME]: body.token, cookie: cookiePair})).status, 200);
  assert.equal((await api({[TOKEN_HEADER_NAME]: body.token, cookie: 'bridge_exec_session=ek_a.deadbeef'})).status, 401);
  assert.equal((await api({[TOKEN_HEADER_NAME]: body.token, [KEY_HEADER_NAME]: KEY_A})).status, 200, 'header key also works');
  assert.equal((await api({[KEY_HEADER_NAME]: KEY_A})).status, 403, 'the per-process token is still required');

  // Cookie authentication also works without re-sending the key header.
  const cookieAuth = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {cookie: cookiePair}});
  assert.equal(cookieAuth.status, 200);
  assert.equal(cookieAuth.headers['set-cookie'], undefined, 'cookie auth does not reissue a cookie');

  // Loopback health probe still exposes pid/port without the key.
  const health = JSON.parse((await request(port, {path: '/healthz'})).body);
  assert.equal(health.pid, process.pid);
});

test('disabling, rotating or removing keys revokes cookies on the next request (fail-closed)', async (t) => {
  const layout = await startServer(t, {settings: keyedSettings()});
  const {port} = layout;
  const login = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: KEY_A}});
  const {token} = JSON.parse(login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const api = (headers = {}) => request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, ...headers}});
  assert.equal((await api({cookie})).status, 200);

  // Disable the key: the very next request is rejected.
  writeBridgeSettings(layout.root, keyedSettings({
    executionAccessKeys: [{id: 'ek_a', name: '手机', key: KEY_A, enabled: false, createdAt: 1}]
  }));
  assert.equal((await api({cookie})).status, 401);
  assert.equal((await request(port, {method: 'POST', path: '/api/execution/auth', headers: {cookie}})).status, 401);

  // Re-enable, log in again, then rotate the key value: the old cookie is dead.
  writeBridgeSettings(layout.root, keyedSettings());
  const relogin = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: KEY_A}});
  const rotatedCookie = String(relogin.headers['set-cookie']).split(';')[0];
  assert.equal((await api({cookie: rotatedCookie})).status, 200);
  writeBridgeSettings(layout.root, keyedSettings({
    executionAccessKeys: [{id: 'ek_a', name: '手机', key: 'C'.repeat(32), enabled: true, createdAt: 1}]
  }));
  assert.equal((await api({cookie: rotatedCookie})).status, 401);

  // required=true with an empty list rejects everything (no fallback to open).
  writeBridgeSettings(layout.root, {executionAccessRequired: true, executionAccessKeys: []});
  assert.equal((await request(port, {method: 'POST', path: '/api/execution/auth'})).status, 401);
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token}})).status, 401);
});

test('a corrupt settings file fails closed instead of opening up', async (t) => {
  const home = tempHome(t);
  fs.writeFileSync(settingsFile(home.root), '{broken json');
  const started = await createExecutionServer({home: home.home, port: 0, host: '127.0.0.1', log: () => {}, authFailureDelayMs: 0});
  t.after(() => new Promise((resolve) => started.server.close(resolve)));

  const auth = await request(started.port, {method: 'POST', path: '/api/execution/auth'});
  assert.equal(auth.status, 503);
  assert.equal(JSON.parse(auth.body).ok, false);
  const api = await request(started.port, {path: '/api/execution/settings'});
  assert.equal(api.status, 503);

  // Missing file on a fresh install is the normal "access control off" state.
  const fresh = await startServer(t);
  assert.equal((await request(fresh.port, {method: 'POST', path: '/api/execution/auth'})).status, 200);
});

test('remote origin is allowed only while armed with an https remote link', async (t) => {
  const {port, root} = await startServer(t, {settings: keyedSettings({executionRemoteUrl: 'https://cursor.example.com'})});
  const remoteHeaders = {host: 'cursor.example.com', origin: 'https://cursor.example.com'};

  const auth = await request(port, {
    method: 'POST',
    path: '/api/execution/auth',
    headers: {...remoteHeaders, [KEY_HEADER_NAME]: KEY_A}
  });
  assert.equal(auth.status, 200);
  const {token} = JSON.parse(auth.body);
  const setCookie = String(auth.headers['set-cookie'] || '');
  assert.match(setCookie, /^bridge_exec_session=ek_a\.[A-Za-z0-9_-]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000; Secure$/);
  const cookie = setCookie.split(';')[0];

  // Host without a port is accepted for the https remote entry; origin must match exactly.
  const state = await request(port, {path: '/api/execution/settings', headers: {...remoteHeaders, [TOKEN_HEADER_NAME]: token, cookie}});
  assert.equal(state.status, 200);
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {host: 'cursor.example.com:443', origin: 'https://cursor.example.com', [TOKEN_HEADER_NAME]: token, cookie}})).status, 200);
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {...remoteHeaders, [TOKEN_HEADER_NAME]: token, 'x-foo': '1', cookie}})).status, 200);

  const badRequests = [
    {host: 'cursor.example.com:8443', origin: 'https://cursor.example.com'},
    {host: 'evil.example', origin: 'https://cursor.example.com'},
    {host: 'cursor.example.com', origin: 'http://cursor.example.com'},
    {host: 'cursor.example.com', origin: 'https://cursor.example.com.evil.example'},
    {host: 'cursor.example.com', origin: 'null'}
  ];
  for (const candidate of badRequests) {
    const headers = {...candidate, [TOKEN_HEADER_NAME]: token, cookie};
    const res = await request(port, {path: '/api/execution/settings', headers});
    assert.ok([403, 421].includes(res.status), `expected rejection for ${JSON.stringify(candidate)} got ${res.status}`);
  }
  // A no-Origin request from the valid remote Host is fine once authenticated.
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {host: 'cursor.example.com', [TOKEN_HEADER_NAME]: token, cookie}})).status, 200);
  // Without a cookie/key, the same remote Host is rejected by the key gate.
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {host: 'cursor.example.com', [TOKEN_HEADER_NAME]: token, [KEY_HEADER_NAME]: 'x'.repeat(32)}})).status, 401);

  // Health probe over the public host must not leak pid/port.
  const health = JSON.parse((await request(port, {path: '/healthz', headers: {host: 'cursor.example.com'}})).body);
  assert.deepEqual(health, {ok: true});

  // Disarming access control drops the remote allow-list immediately.
  writeBridgeSettings(root, keyedSettings({executionAccessRequired: false, executionRemoteUrl: 'https://cursor.example.com'}));
  assert.equal((await request(port, {path: '/', headers: {host: 'cursor.example.com'}})).status, 421);
  // All keys disabled -> not armed either.
  writeBridgeSettings(root, keyedSettings({
    executionRemoteUrl: 'https://cursor.example.com',
    executionAccessKeys: [{id: 'ek_a', name: '手机', key: KEY_A, enabled: false, createdAt: 1}]
  }));
  assert.equal((await request(port, {path: '/', headers: {host: 'cursor.example.com'}})).status, 421);
});

test('origin null is rejected even without access control', async (t) => {
  const {port} = await startServer(t);
  const auth = await request(port, {method: 'POST', path: '/api/execution/auth'});
  const {token} = JSON.parse(auth.body);
  const res = await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, origin: 'null'}});
  assert.equal(res.status, 403);
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, origin: `http://127.0.0.1:${port}`}})).status, 200);
  assert.equal((await request(port, {path: '/', headers: {host: '127.0.0.1'}})).status, 421, 'local Host requires the port');
  assert.equal((await request(port, {path: '/', headers: {host: `127.0.0.1:${port}, evil.example`}})).status, 421, 'malformed Host is rejected');
});

test('executionAllowedHosts widens to the configured remote https host only when armed', () => {
  const interfaces = {en0: [{address: '192.168.1.20', family: 'IPv4', internal: false}]};
  const armed = executionAllowedHosts(3590, {
    bindHost: '0.0.0.0',
    interfaces,
    hostname: 'Demo-Mac.local',
    remoteUrl: 'https://cursor.example.com',
    armed: true
  });
  assert.deepEqual(armed.remote, {hostname: 'cursor.example.com', port: 443, origin: 'https://cursor.example.com'});
  assert.equal(armed.hostnames.has('cursor.example.com'), false, 'the remote host stays out of the local set');
  const disarmed = executionAllowedHosts(3590, {bindHost: '0.0.0.0', interfaces, hostname: 'Demo-Mac.local', remoteUrl: 'https://cursor.example.com', armed: false});
  assert.equal(disarmed.remote, null);
  const http = executionAllowedHosts(3590, {bindHost: '0.0.0.0', interfaces, hostname: 'Demo-Mac.local', remoteUrl: 'http://cursor.example.com', armed: true});
  assert.equal(http.remote, null, 'http remote links are never whitelisted');
  const credentials = executionAllowedHosts(3590, {bindHost: '0.0.0.0', interfaces, hostname: 'Demo-Mac.local', remoteUrl: 'https://user:pass@cursor.example.com', armed: true});
  assert.equal(credentials.remote, null);
  const explicitPort = executionAllowedHosts(3590, {bindHost: '0.0.0.0', interfaces, hostname: 'Demo-Mac.local', remoteUrl: 'https://cursor.example.com:8443', armed: true});
  assert.equal(explicitPort.remote.port, 8443);
});

test('failed key attempts are throttled per client and recover after the block', async (t) => {
  let clock = 2_000_000;
  const {port} = await startServer(t, {settings: keyedSettings(), now: () => clock});
  const attempt = (given) => request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: given}});
  for (let i = 0; i < 10; i += 1) {
    const res = await attempt('x'.repeat(32));
    assert.equal(res.status, 401, `attempt ${i + 1}`);
  }
  const blocked = await attempt('y'.repeat(32));
  assert.equal(blocked.status, 429);
  assert.equal(JSON.parse(blocked.body).ok, false);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);

  // A legitimate key/cookie holder is never locked out by other clients'
  // failed attempts (authorization is checked before the throttle).
  const valid = await attempt(KEY_A);
  assert.equal(valid.status, 200);
  assert.ok(valid.headers['set-cookie']);

  // Re-arm the per-client bucket, then verify the block expires with the clock.
  for (let i = 0; i < 10; i += 1) await attempt('x'.repeat(32));
  assert.equal((await attempt('y'.repeat(32))).status, 429);
  clock += 31_000;
  assert.equal((await attempt('z'.repeat(32))).status, 401, 'the bucket clears after the block window');
});

test('logout expires the HttpOnly session cookie and works without a valid session', async (t) => {
  const {port} = await startServer(t, {settings: keyedSettings()});
  const login = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: KEY_A}});
  const {token} = JSON.parse(login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, cookie}})).status, 200);

  const out = await request(port, {method: 'POST', path: '/api/execution/auth/logout', headers: {cookie}});
  assert.equal(out.status, 200);
  assert.equal(JSON.parse(out.body).ok, true);
  assert.match(String(out.headers['set-cookie']), /^bridge_exec_session=; HttpOnly; SameSite=Lax; Path=\/; Max-Age=0$/);

  // Without a cookie or token the endpoint still clears the cookie (idempotent).
  const again = await request(port, {method: 'POST', path: '/api/execution/auth/logout'});
  assert.equal(again.status, 200);
  assert.match(String(again.headers['set-cookie']), /Max-Age=0$/);

  // A browser without the cookie lands back on the key gate.
  assert.equal((await request(port, {method: 'POST', path: '/api/execution/auth'})).status, 401);
});

test('logout marks the cookie Secure on the remote https host', async (t) => {
  const {port} = await startServer(t, {settings: keyedSettings({executionRemoteUrl: 'https://cursor.example.com'})});
  const out = await request(port, {
    method: 'POST',
    path: '/api/execution/auth/logout',
    headers: {host: 'cursor.example.com', origin: 'https://cursor.example.com'}
  });
  assert.equal(out.status, 200);
  assert.match(String(out.headers['set-cookie']), /Max-Age=0; Secure$/);
});
