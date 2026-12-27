import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {createExecutionServer} from '../control/execution-server.js';
import {createControlServer} from '../control/server.js';
import {write as writeBridgeSettings} from '../lib/bridge-settings.js';
import {
  beginExecutionTotp,
  cancelExecutionTotp,
  confirmExecutionTotp,
  executionTotpFile,
  executionTotpStatus,
  readExecutionTotpStore,
  removeExecutionTotp,
  totpFingerprintFor,
  verifyExecutionTotp
} from '../lib/execution-totp.js';
import {totpCode} from '../lib/totp.js';

const KEY_A = 'A'.repeat(32);
const CLOCK = 1_700_000_000_000;

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-totp-'));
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

// Header names are read from the server source instead of repeating the
// literals here (mirrors test/execution-access.test.js).
const serverSource = fs.readFileSync(new URL('../control/execution-server.js', import.meta.url), 'utf8');
const TOKEN_HEADER_NAME = /const TOKEN_HEADER = '([^']+)'/.exec(serverSource)[1];
const KEY_HEADER_NAME = /const ACCESS_KEY_HEADER = '([^']+)'/.exec(serverSource)[1];
const controlSource = fs.readFileSync(new URL('../control/server.js', import.meta.url), 'utf8');
const CONTROL_TOKEN_HEADER = /const TOKEN_HEADER = '([^']+)'/.exec(controlSource)[1];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function keySettings(authMode = 'key+totp', extra = {}) {
  return {
    executionAccessRequired: true,
    executionAccessKeys: [{id: 'ek_a', name: '手机', key: KEY_A, enabled: true, createdAt: 1, authMode}],
    ...extra
  };
}

// Binds a fresh secret for one key at a fixed clock and returns it (plus the
// one-time recovery codes shown at binding time).
function bindKey(root, keyId = 'ek_a', {at = CLOCK} = {}) {
  const started = beginExecutionTotp(root, keyId, {issuer: 'Grok Build Bridge', account: '手机', now: at});
  const confirmed = confirmExecutionTotp(root, keyId, totpCode(started.secret, {at}), {now: at});
  assert.equal(confirmed.ok, true, 'helper binding must confirm');
  return {secret: started.secret, recoveryCodes: confirmed.recoveryCodes};
}

// A code that is guaranteed not to match the step at `at`.
function wrongCode(secret, at) {
  return String((Number(totpCode(secret, {at})) + 1) % 1_000_000).padStart(6, '0');
}

async function startServer(t, {settings, clock = {now: CLOCK}, ...options} = {}) {
  const layout = tempHome(t);
  if (settings) writeBridgeSettings(layout.root, settings);
  const started = await createExecutionServer({
    home: layout.home,
    port: 0,
    host: '127.0.0.1',
    log: () => {},
    authFailureDelayMs: 0,
    now: () => clock.now,
    ...options
  });
  t.after(() => new Promise((resolve) => started.server.close(resolve)));
  return {...layout, clock, ...started};
}

function authRequest(port, {key = '', cookie = '', totp} = {}) {
  const headers = {};
  if (key) headers[KEY_HEADER_NAME] = key;
  if (cookie) headers.cookie = cookie;
  if (totp !== undefined) headers['content-type'] = 'application/json';
  return request(port, {
    method: 'POST',
    path: '/api/execution/auth',
    headers,
    body: totp === undefined ? undefined : JSON.stringify({totp})
  });
}

test('TOTP store: begin/confirm activates a secret with recovery codes and a 0600 file', (t) => {
  const {root} = tempHome(t);
  const started = beginExecutionTotp(root, 'ek_a', {issuer: 'Grok Build Bridge', account: '手机', now: CLOCK});
  assert.match(started.secret, /^[A-Z2-7]{32}$/);
  assert.match(started.uri, /^otpauth:\/\/totp\/Grok%20Build%20Bridge:%E6%89%8B%E6%9C%BA\?secret=/);
  const pendingStore = readExecutionTotpStore(root);
  assert.equal(pendingStore.ok, true);
  assert.equal(pendingStore.keys.ek_a.secret, undefined, 'pending secret is not active yet');
  assert.equal(pendingStore.keys.ek_a.pending.secret, started.secret);

  const wrong = confirmExecutionTotp(root, 'ek_a', wrongCode(started.secret, CLOCK), {now: CLOCK});
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /动态码不正确/);

  const confirmed = confirmExecutionTotp(root, 'ek_a', totpCode(started.secret, {at: CLOCK}), {now: CLOCK});
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.recoveryCodes.length, 8);
  const store = readExecutionTotpStore(root);
  assert.equal(store.keys.ek_a.secret, started.secret);
  assert.equal(store.keys.ek_a.boundAt, CLOCK);
  assert.equal(store.keys.ek_a.recovery.length, 8);
  assert.equal(store.keys.ek_a.pending, undefined);

  // Secret-free status for the console; secrets never appear in it.
  const status = executionTotpStatus(root, ['ek_a', 'ek_missing']);
  assert.deepEqual(status.keys.ek_a, {bound: true, boundAt: CLOCK, recoveryRemaining: 8, pending: false});
  assert.equal(status.keys.ek_missing, undefined);
  assert.equal(JSON.stringify(status).includes(started.secret), false, 'status never carries the secret');

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(executionTotpFile(root)).mode & 0o777, 0o600);
  }
  // A corrupted file reads as {ok:false} and fingerprints as corrupt.
  fs.writeFileSync(executionTotpFile(root), '{broken');
  assert.equal(readExecutionTotpStore(root).ok, false);
  assert.equal(executionTotpStatus(root, ['ek_a']).ok, false);
  assert.equal(totpFingerprintFor(readExecutionTotpStore(root), 'ek_a'), 'corrupt');
});

test('TOTP store: pending rebind keeps the old secret until confirmed; cancel keeps the binding', (t) => {
  const {root} = tempHome(t);
  const first = bindKey(root);
  const before = totpFingerprintFor(readExecutionTotpStore(root), 'ek_a');
  assert.notEqual(before, 'none');
  const next = beginExecutionTotp(root, 'ek_a', {account: '手机', now: CLOCK + 60_000});
  // The old secret still verifies while the rebind is pending.
  assert.equal(verifyExecutionTotp(root, 'ek_a', totpCode(first.secret, {at: CLOCK}), {at: CLOCK}).ok, true);
  const confirmed = confirmExecutionTotp(root, 'ek_a', totpCode(next.secret, {at: CLOCK + 60_000}), {now: CLOCK + 60_000});
  assert.equal(confirmed.ok, true);
  const after = totpFingerprintFor(readExecutionTotpStore(root), 'ek_a');
  assert.notEqual(after, before, 'fingerprint changes with the new secret');
  assert.equal(verifyExecutionTotp(root, 'ek_a', totpCode(first.secret, {at: CLOCK + 60_000}), {at: CLOCK + 60_000}).ok, false, 'old secret is gone');
  assert.equal(verifyExecutionTotp(root, 'ek_a', first.recoveryCodes[0], {at: CLOCK + 60_000}).ok, false, 'old recovery codes are replaced');

  // Cancel drops only the pending secret.
  beginExecutionTotp(root, 'ek_a', {account: '手机', now: CLOCK + 90_000});
  cancelExecutionTotp(root, 'ek_a');
  assert.equal(readExecutionTotpStore(root).keys.ek_a.pending, undefined);
  assert.equal(readExecutionTotpStore(root).keys.ek_a.secret, next.secret);
  assert.equal(verifyExecutionTotp(root, 'ek_a', totpCode(next.secret, {at: CLOCK + 120_000}), {at: CLOCK + 120_000}).ok, true);

  // A pending secret older than the TTL cannot be confirmed.
  const stale = beginExecutionTotp(root, 'ek_a', {account: '手机', now: CLOCK + 200_000});
  const late = confirmExecutionTotp(root, 'ek_a', totpCode(stale.secret, {at: CLOCK + 3_000_000}), {now: CLOCK + 200_000 + 16 * 60 * 1000});
  assert.equal(late.ok, false);
  assert.match(late.error, /过期/);
  cancelExecutionTotp(root, 'ek_a');

  removeExecutionTotp(root, 'ek_a');
  assert.equal(readExecutionTotpStore(root).keys.ek_a, undefined);
  assert.equal(executionTotpStatus(root, ['ek_a']).keys.ek_a, undefined);
  assert.equal(totpFingerprintFor(readExecutionTotpStore(root), 'ek_a'), 'none');
});

test('TOTP store: verification rejects replays and consumes recovery codes once', (t) => {
  const {root} = tempHome(t);
  const {secret, recoveryCodes} = bindKey(root);
  const code = totpCode(secret, {at: CLOCK});
  assert.deepEqual(verifyExecutionTotp(root, 'ek_a', code, {at: CLOCK}), {ok: true, method: 'totp'});
  assert.equal(verifyExecutionTotp(root, 'ek_a', code, {at: CLOCK}).ok, false, 'same step cannot be replayed');
  assert.equal(verifyExecutionTotp(root, 'ek_a', totpCode(secret, {at: CLOCK + 30_000}), {at: CLOCK + 30_000}).ok, true);
  assert.equal(verifyExecutionTotp(root, 'ek_a', wrongCode(secret, CLOCK + 60_000), {at: CLOCK + 60_000}).ok, false);

  // Recovery code: accepted once, then consumed.
  assert.deepEqual(verifyExecutionTotp(root, 'ek_a', recoveryCodes[0], {at: CLOCK + 60_000}), {ok: true, method: 'recovery'});
  assert.equal(verifyExecutionTotp(root, 'ek_a', recoveryCodes[0], {at: CLOCK + 60_000}).ok, false, 'used recovery code is gone');
  // Case and separators are ignored for a fresh code.
  const variant = ` ${recoveryCodes[1].toLowerCase().replace('-', ' ')} `;
  assert.deepEqual(verifyExecutionTotp(root, 'ek_a', variant, {at: CLOCK + 60_000}), {ok: true, method: 'recovery'});
  assert.equal(executionTotpStatus(root, ['ek_a']).keys.ek_a.recoveryRemaining, 6);
});

test('key+totp mode needs the connection key and a valid 6-digit code', async (t) => {
  const clock = {now: CLOCK};
  const {port, root} = await startServer(t, {settings: keySettings('key+totp'), clock});
  const {secret} = bindKey(root, 'ek_a', {at: CLOCK});

  // Key alone: the device is identified, the code is still required.
  const missingCode = await authRequest(port, {key: KEY_A});
  assert.equal(missingCode.status, 401);
  assert.equal(JSON.parse(missingCode.body).code, 'totp_required');
  assert.equal(JSON.parse(missingCode.body).mode, 'key+totp');

  const wrong = await authRequest(port, {key: KEY_A, totp: wrongCode(secret, clock.now)});
  assert.equal(wrong.status, 401);
  assert.equal(JSON.parse(wrong.body).code, 'totp_invalid');

  const login = await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})});
  assert.equal(login.status, 200);
  const {token} = JSON.parse(login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  assert.match(cookie, /^bridge_exec_session=ek_a\./);

  // Cookie session works without re-sending the code or the key.
  assert.equal((await authRequest(port, {cookie})).status, 200);
  const api = (headers) => request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, ...headers}});
  assert.equal((await api({cookie})).status, 200);
  // The key header alone no longer authorises plain API calls in TOTP modes.
  assert.equal((await api({[KEY_HEADER_NAME]: KEY_A})).status, 401);

  // Replay of the same step's code is rejected.
  const replay = await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})});
  assert.equal(replay.status, 401);
  assert.equal(JSON.parse(replay.body).code, 'totp_invalid');

  // The next step's code works.
  clock.now += 30_000;
  const next = await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})});
  assert.equal(next.status, 200);
});

test('totp mode treats the key as identity only and requires the code', async (t) => {
  const clock = {now: CLOCK};
  const {port, root} = await startServer(t, {settings: keySettings('totp'), clock});
  const {secret} = bindKey(root, 'ek_a', {at: CLOCK});
  const missing = await authRequest(port, {key: KEY_A});
  assert.equal(missing.status, 401);
  assert.equal(JSON.parse(missing.body).code, 'totp_required');
  assert.equal(JSON.parse(missing.body).mode, 'totp');
  assert.equal((await authRequest(port, {})).status, 401, 'no key and no cookie is still rejected');

  const ok = await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})});
  assert.equal(ok.status, 200);
  const {token} = JSON.parse(ok.body);
  const cookie = String(ok.headers['set-cookie']).split(';')[0];
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, cookie}})).status, 200);
  // Without a code, the key must not authorise the API.
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, [KEY_HEADER_NAME]: KEY_A}})).status, 401);
});

test('rebinding or removing the binding revokes cookies and stale secrets', async (t) => {
  const clock = {now: CLOCK};
  const {port, root} = await startServer(t, {settings: keySettings('key+totp'), clock});
  const {secret} = bindKey(root, 'ek_a', {at: CLOCK});
  const login = await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})});
  assert.equal(login.status, 200);
  const {token} = JSON.parse(login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const api = () => request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, cookie}});
  assert.equal((await api()).status, 200);

  // Rebind to a new secret: the old cookie and the old secret both stop working.
  const next = beginExecutionTotp(root, 'ek_a', {account: '手机', now: clock.now});
  assert.equal(confirmExecutionTotp(root, 'ek_a', totpCode(next.secret, {at: clock.now}), {now: clock.now}).ok, true);
  assert.equal((await api()).status, 401, 'old cookie is revoked by the fingerprint change');
  assert.equal((await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})})).status, 401);
  clock.now += 30_000;
  const relogin = await authRequest(port, {key: KEY_A, totp: totpCode(next.secret, {at: clock.now})});
  assert.equal(relogin.status, 200);
  const reloginCookie = String(relogin.headers['set-cookie']).split(';')[0];

  // Unbind (and switch the mode back to key): the login is key-only again.
  removeExecutionTotp(root, 'ek_a');
  writeBridgeSettings(root, keySettings('key'));
  assert.equal((await authRequest(port, {key: KEY_A})).status, 200);
  // Cookies from the TOTP era died with the fingerprint change.
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, cookie: reloginCookie}})).status, 401);
});

test('TOTP-protected keys fail closed when the binding or store is unavailable', async (t) => {
  const clock = {now: CLOCK};
  const {port, root} = await startServer(t, {settings: keySettings('totp'), clock});
  const unbound = await authRequest(port, {key: KEY_A, totp: '123456'});
  assert.equal(unbound.status, 503);
  assert.equal(JSON.parse(unbound.body).code, 'totp_unavailable');
  // Corrupt store: still fail closed (503), never fall back to key-only.
  fs.writeFileSync(executionTotpFile(root), '{broken');
  const broken = await authRequest(port, {key: KEY_A, totp: '123456'});
  assert.equal(broken.status, 503);
  assert.equal(JSON.parse(broken.body).code, 'totp_unavailable');
});

test('wrong TOTP codes are throttled per client while a valid code still gets in', async (t) => {
  const clock = {now: CLOCK};
  const {port, root} = await startServer(t, {settings: keySettings('totp'), clock});
  const {secret} = bindKey(root, 'ek_a', {at: CLOCK});
  const bad = wrongCode(secret, clock.now);
  for (let i = 0; i < 10; i += 1) {
    const res = await authRequest(port, {key: KEY_A, totp: bad});
    assert.equal(res.status, 401, `attempt ${i + 1}`);
    assert.equal(JSON.parse(res.body).code, 'totp_invalid');
  }
  const blocked = await authRequest(port, {key: KEY_A, totp: bad});
  assert.equal(blocked.status, 429);
  // A correct code from a legitimate holder is still accepted while blocked
  // (verification runs before the throttle, like the key check used to).
  const valid = await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})});
  assert.equal(valid.status, 200);
});

test('a recovery code logs in once and is then consumed', async (t) => {
  const clock = {now: CLOCK};
  const {port, root} = await startServer(t, {settings: keySettings('key+totp'), clock});
  const {secret, recoveryCodes} = bindKey(root, 'ek_a', {at: CLOCK});
  const first = await authRequest(port, {key: KEY_A, totp: recoveryCodes[0]});
  assert.equal(first.status, 200);
  assert.ok(first.headers['set-cookie']);
  assert.equal(executionTotpStatus(root, ['ek_a']).keys.ek_a.recoveryRemaining, 7);
  const again = await authRequest(port, {key: KEY_A, totp: recoveryCodes[0]});
  assert.equal(again.status, 401);
  assert.equal(JSON.parse(again.body).code, 'totp_invalid');
  // The normal TOTP path still works afterwards.
  clock.now += 30_000;
  const normal = await authRequest(port, {key: KEY_A, totp: totpCode(secret, {at: clock.now})});
  assert.equal(normal.status, 200);
});

test('console API binds, confirms, switches the auth mode and removes TOTP', async (t) => {
  const layout = tempHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = layout.home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  // Side files the console overview reads (mirrors test/control.test.js).
  fs.writeFileSync(path.join(layout.root, 'installation.json'), JSON.stringify({
    version: '9.9.9', release: '/tmp/release', installed: '2026-01-01T00:00:00.000Z'
  }));
  fs.writeFileSync(path.join(layout.root, 'status.json'), JSON.stringify({
    version: '9.9.9', state: 'standby', model: '', models: 0, pid: process.pid
  }));
  fs.writeFileSync(path.join(layout.root, 'connection.json'), JSON.stringify({
    enabled: true, gateway: 'http://127.0.0.1:3425/v1', key: 'secret-gateway-key', model: 'group/opus', models: [{id: 'group/opus'}]
  }));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)?.[1];
  assert.ok(token, 'control page carries the console token');
  const api = async (pathname, {method = 'GET', body} = {}) => {
    const res = await request(port, {
      method,
      path: pathname,
      headers: {[CONTROL_TOKEN_HEADER]: token, ...(body !== undefined ? {'content-type': 'application/json'} : {})},
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return {status: res.status, data: JSON.parse(res.body)};
  };

  // A new key defaults to key-only mode.
  const added = await api('/api/execution-keys', {method: 'POST', body: {action: 'add', name: '手机'}});
  assert.equal(added.status, 200);
  const id = added.data.key.id;
  assert.equal(added.data.settings.executionAccessKeys[0].authMode, 'key');

  // TOTP modes are refused before a binding exists.
  const refused = await api('/api/execution-keys', {method: 'POST', body: {action: 'update', id, authMode: 'totp'}});
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /请先为该密钥绑定动态密码/);

  // begin returns the secret + otpauth URI once; nothing is bound yet.
  const begin = await api('/api/execution-totp', {method: 'POST', body: {action: 'begin', id}});
  assert.equal(begin.status, 200);
  assert.match(begin.data.secret, /^[A-Z2-7]{32}$/);
  assert.match(begin.data.uri, /^otpauth:\/\/totp\/Grok%20Build%20Bridge:/);
  assert.ok(begin.data.uri.includes(`secret=${begin.data.secret}`));
  assert.equal(begin.data.totp[id].bound, false);
  assert.equal(begin.data.totp[id].pending, true);

  // A wrong code is rejected; the right one activates the binding, flips the
  // mode to key+totp and returns the one-time recovery codes.
  const wrong = await api('/api/execution-totp', {method: 'POST', body: {action: 'confirm', id, code: '000000'}});
  assert.equal(wrong.status, 400);
  const confirm = await api('/api/execution-totp', {method: 'POST', body: {action: 'confirm', id, code: totpCode(begin.data.secret, {at: Date.now()})}});
  assert.equal(confirm.status, 200);
  assert.equal(confirm.data.recoveryCodes.length, 8);
  assert.equal(confirm.data.settings.executionAccessKeys[0].authMode, 'key+totp');
  assert.equal(confirm.data.totp[id].bound, true);
  assert.equal(confirm.data.totp[id].recoveryRemaining, 8);
  assert.equal(JSON.stringify(confirm.data).includes(begin.data.secret), false, 'confirm response carries no secret');

  // Mode can be switched both ways through the keys API; invalid values fail.
  const totpOnly = await api('/api/execution-keys', {method: 'POST', body: {action: 'update', id, authMode: 'totp'}});
  assert.equal(totpOnly.status, 200);
  assert.equal(totpOnly.data.settings.executionAccessKeys[0].authMode, 'totp');
  const invalid = await api('/api/execution-keys', {method: 'POST', body: {action: 'update', id, authMode: 'weird'}});
  assert.equal(invalid.status, 400);

  // The overview snapshot carries the secret-free binding status.
  const status = await api('/api/status');
  assert.equal(status.data.overview.executionTotp.keys[id].bound, true);
  assert.equal(JSON.stringify(status.data.overview.executionTotp).includes(begin.data.secret), false);

  // Unbind: the key returns to key-only and the store record disappears.
  const removed = await api('/api/execution-totp', {method: 'POST', body: {action: 'remove', id}});
  assert.equal(removed.status, 200);
  assert.equal(removed.data.settings.executionAccessKeys[0].authMode, 'key');
  assert.equal(removed.data.totp[id], undefined);

  // Binding again and then deleting the key cleans the TOTP record too.
  const again = await api('/api/execution-totp', {method: 'POST', body: {action: 'begin', id}});
  assert.equal(again.status, 200);
  const confirmedAgain = await api('/api/execution-totp', {method: 'POST', body: {action: 'confirm', id, code: totpCode(again.data.secret, {at: Date.now()})}});
  assert.equal(confirmedAgain.status, 200);
  const deleted = await api('/api/execution-keys', {method: 'POST', body: {action: 'remove', id}});
  assert.equal(deleted.status, 200);
  assert.equal(readExecutionTotpStore(layout.root).keys[id], undefined);
});

test('totp-only keys accept a code without any key (code-only login)', async (t) => {
  const clock = {now: CLOCK};
  const {port, root} = await startServer(t, {settings: keySettings('totp'), clock});
  const {secret, recoveryCodes} = bindKey(root, 'ek_a', {at: CLOCK});
  const codeOnly = (totp) => request(port, {
    method: 'POST',
    path: '/api/execution/auth',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({totp})
  });
  // No key header at all, just the 6-digit code.
  const login = await codeOnly(totpCode(secret, {at: clock.now}));
  assert.equal(login.status, 200);
  const {token} = JSON.parse(login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  assert.match(cookie, /^bridge_exec_session=ek_a\./);
  assert.equal((await request(port, {path: '/api/execution/settings', headers: {[TOKEN_HEADER_NAME]: token, cookie}})).status, 200);
  // Replay of the same step is rejected, like the key-bound flow.
  const replay = await codeOnly(totpCode(secret, {at: clock.now}));
  assert.equal(replay.status, 401);
  assert.equal(JSON.parse(replay.body).code, 'totp_invalid');
  // A wrong code fails.
  clock.now += 30_000;
  const wrong = await codeOnly(wrongCode(secret, clock.now));
  assert.equal(wrong.status, 401);
  assert.equal(JSON.parse(wrong.body).code, 'totp_invalid');
  // A one-time recovery code also works without any key.
  const viaRecovery = await codeOnly(recoveryCodes[0]);
  assert.equal(viaRecovery.status, 200);
  assert.match(String(viaRecovery.headers['set-cookie']), /^bridge_exec_session=ek_a\./);
});

test('code-only login never matches key+totp keys and reports when none exist', async (t) => {
  const clock = {now: CLOCK};
  // Only a key+totp device: a correct code alone must not log in.
  const {port, root} = await startServer(t, {settings: keySettings('key+totp'), clock});
  const {secret} = bindKey(root, 'ek_a', {at: CLOCK});
  const denied = await request(port, {
    method: 'POST',
    path: '/api/execution/auth',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({totp: totpCode(secret, {at: clock.now})})
  });
  assert.equal(denied.status, 401);
  assert.equal(JSON.parse(denied.body).code, 'totp_not_configured', 'a two-factor key is never satisfied by the code alone');
});

test('code-only login picks the matching totp-only key among several keys', async (t) => {
  const clock = {now: CLOCK};
  const settings = {
    executionAccessRequired: true,
    executionAccessKeys: [
      {id: 'ek_key', name: '仅密钥', key: 'B'.repeat(32), enabled: true, createdAt: 1, authMode: 'key'},
      {id: 'ek_two', name: '双因素', key: 'C'.repeat(32), enabled: true, createdAt: 1, authMode: 'key+totp'},
      {id: 'ek_totp', name: '仅动态密码', key: 'A'.repeat(32), enabled: true, createdAt: 1, authMode: 'totp'}
    ]
  };
  const {port, root} = await startServer(t, {settings, clock});
  const {secret: totpSecret} = bindKey(root, 'ek_totp', {at: CLOCK});
  const {secret: twoSecret} = bindKey(root, 'ek_two', {at: CLOCK});
  const codeOnly = (totp) => request(port, {
    method: 'POST',
    path: '/api/execution/auth',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({totp})
  });
  // The two-factor key's code alone matches nothing.
  const twoOnly = await codeOnly(totpCode(twoSecret, {at: clock.now}));
  assert.equal(twoOnly.status, 401);
  assert.equal(JSON.parse(twoOnly.body).code, 'totp_invalid');
  // The totp-only key's code logs in as that key.
  const login = await codeOnly(totpCode(totpSecret, {at: clock.now}));
  assert.equal(login.status, 200);
  assert.match(String(login.headers['set-cookie']), /^bridge_exec_session=ek_totp\./);
});
