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

function openSse(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'GET',
      headers: {...headers, accept: 'text/event-stream'}
    }, (res) => {
      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      const client = {status: res.statusCode, headers: res.headers, events: [], waiters: [], closed: false, body: '', closedPromise: null};
      if (!contentType.includes('text/event-stream')) {
        res.setEncoding('utf8');
        res.on('data', (chunk) => { client.body += chunk; });
        res.on('end', () => {
          client.closed = true;
          resolve(client);
        });
        client.abort = () => { try { req.destroy(); res.destroy(); } catch { /* ignore */ } };
        client.waitFor = async () => { throw new Error('non-SSE response has no events'); };
        client.closedPromise = Promise.resolve();
        return;
      }
      let closedResolve = null;
      client.closedPromise = new Promise((done) => { closedResolve = done; });
      let buffer = '';
      let eventName = '';
      let dataLines = [];
      const dispatch = () => {
        if (!dataLines.length) {
          eventName = '';
          return;
        }
        const raw = dataLines.join('\n');
        let data = null;
        try { data = JSON.parse(raw); } catch { /* keep raw */ }
        const event = {type: eventName || 'message', data, raw};
        eventName = '';
        dataLines = [];
        client.events.push(event);
        for (const waiter of [...client.waiters]) {
          if (!waiter.predicate(event)) continue;
          const index = client.waiters.indexOf(waiter);
          if (index >= 0) client.waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(event);
        }
      };
      const processLine = (line) => {
        if (line === '') {
          dispatch();
          return;
        }
        if (line.startsWith(':')) return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') eventName = value.trim();
        else if (field === 'data') dataLines.push(value);
      };
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        client.body += chunk;
        buffer += chunk;
        let start = 0;
        let index = 0;
        while (index < buffer.length) {
          const ch = buffer[index];
          if (ch === '\n') {
            processLine(buffer.slice(start, index));
            index += 1;
            start = index;
          } else if (ch === '\r') {
            if (index + 1 >= buffer.length) break;
            processLine(buffer.slice(start, index));
            index += buffer[index + 1] === '\n' ? 2 : 1;
            start = index;
          } else {
            index += 1;
          }
        }
        if (start > 0) buffer = buffer.slice(start);
      });
      const markClosed = () => {
        if (client.closed) return;
        client.closed = true;
        closedResolve?.();
      };
      res.on('end', markClosed);
      res.on('close', markClosed);
      client.waitFor = (predicate, timeoutMs = 2000) => {
        const existing = client.events.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolveEvent, rejectEvent) => {
          const timer = setTimeout(() => {
            const index = client.waiters.findIndex((waiter) => waiter.timer === timer);
            if (index >= 0) client.waiters.splice(index, 1);
            rejectEvent(new Error('SSE wait timeout'));
          }, timeoutMs);
          client.waiters.push({
            predicate,
            timer,
            resolve: (event) => {
              clearTimeout(timer);
              resolveEvent(event);
            }
          });
        });
      };
      client.abort = () => {
        try { req.destroy(); } catch { /* ignore */ }
        try { res.destroy(); } catch { /* ignore */ }
      };
      resolve(client);
    });
    req.on('error', reject);
    req.end();
  });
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

test('SSE stream enforces auth, per-client limits and heartbeat revocation', async (t) => {
  const {port, root} = await startServer(t, {
    settings: keyedSettings(),
    streamHeartbeatMs: 60,
    streamMaxPerClient: 2,
    streamMaxGlobal: 10,
    streamMaxAgeMs: 5000
  });
  const login = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: KEY_A}});
  const {token} = JSON.parse(login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const headers = {[TOKEN_HEADER_NAME]: token, cookie};

  const badConversation = await openSse(port, '/api/execution/stream?conversation=bad%20id', headers);
  assert.equal(badConversation.status, 400);
  assert.equal(JSON.parse(badConversation.body).code, 'invalid_request');
  const missingConversation = await openSse(port, '/api/execution/stream', headers);
  assert.equal(missingConversation.status, 400);
  const noCookie = await openSse(port, '/api/execution/stream?conversation=conv-run', {[TOKEN_HEADER_NAME]: token});
  assert.equal(noCookie.status, 401);
  const noToken = await openSse(port, '/api/execution/stream?conversation=conv-run', {cookie});
  assert.equal(noToken.status, 403);

  const first = await openSse(port, '/api/execution/stream?conversation=conv-run', headers);
  const second = await openSse(port, '/api/execution/stream?conversation=conv-run', headers);
  t.after(() => {
    first.abort();
    second.abort();
  });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  await first.waitFor((event) => event.type === 'hello', 2000);
  await second.waitFor((event) => event.type === 'hello', 2000);

  const over = await openSse(port, '/api/execution/stream?conversation=conv-run', headers);
  assert.equal(over.status, 429);
  assert.equal(JSON.parse(over.body).code, 'too_many_streams');
  assert.equal(String(over.headers['retry-after']), '10');
  // Limit replies must not feed the failed-auth throttle.
  for (let i = 0; i < 12; i += 1) {
    const extra = await openSse(port, '/api/execution/stream?conversation=conv-run', headers);
    assert.equal(extra.status, 429);
  }
  const settingsOk = await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, cookie}});
  assert.equal(settingsOk.status, 200, '429 stream limit must not lock out a valid session');

  // Disabling the key takes effect on the next shared heartbeat without another request.
  writeBridgeSettings(root, keyedSettings({
    executionAccessKeys: [{id: 'ek_a', name: '手机', key: KEY_A, enabled: false, createdAt: 1}]
  }));
  const authError = await first.waitFor((event) => event.type === 'error' && event.data.code === 'auth', 2000);
  assert.equal(authError.data.code, 'auth');
  await Promise.race([first.closedPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('stream did not close after auth revocation')), 1500))]);
  await Promise.race([second.closedPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('second stream did not close')), 1500))]);
});

test('SSE stream ends at its absolute lifetime with an auth error', async (t) => {
  const {port} = await startServer(t, {
    settings: keyedSettings(),
    streamHeartbeatMs: 5000,
    streamMaxAgeMs: 120
  });
  const login = await request(port, {method: 'POST', path: '/api/execution/auth', headers: {[KEY_HEADER_NAME]: KEY_A}});
  const {token} = JSON.parse(login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const stream = await openSse(port, '/api/execution/stream?conversation=conv-run', {[TOKEN_HEADER_NAME]: token, cookie});
  t.after(() => stream.abort());
  assert.equal(stream.status, 200);
  await stream.waitFor((event) => event.type === 'hello', 2000);
  const expired = await stream.waitFor((event) => event.type === 'error' && event.data.code === 'auth', 2000);
  assert.equal(expired.data.code, 'auth');
  await Promise.race([stream.closedPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('stream did not close at lifetime')), 1500))]);
});
