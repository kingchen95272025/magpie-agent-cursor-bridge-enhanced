import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {createAgentsWindowProxyRepair, cursorProxyEnv, fetchActiveRuns} from '../lib/agents-window-repair.js';

const PROXY = 'http://127.0.0.1:58160';
const BACKEND = 'http://127.0.0.1:60813';

function harness(overrides = {}) {
  let time = 1_000_000;
  const logs = [];
  const warns = [];
  const restarts = [];
  const statuses = [];
  const repair = createAgentsWindowProxyRepair({
    root: '/tmp/bridge-root',
    plat: 'darwin',
    environment: {},
    now: () => time,
    log: (message) => logs.push(message),
    warn: (message) => warns.push(message),
    status: () => statuses.shift() || {health: 'ok'},
    activeRuns: async () => 0,
    restart: async (options) => {
      restarts.push(options);
      return {ok: true, via: 'open'};
    },
    graceMs: 1000,
    checkMs: 100,
    cooldownMs: 10_000,
    ...overrides
  });
  return {repair, statuses, logs, warns, restarts, advance: (ms) => { time += ms; }};
}

test('cursorProxyEnv carries every variable the daemon reads', () => {
  assert.deepEqual(cursorProxyEnv({proxy: PROXY, caPath: '/tmp/ca.crt'}), {
    HTTPS_PROXY: PROXY,
    https_proxy: PROXY,
    NODE_USE_ENV_PROXY: '1',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.crt',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1'
  });
  assert.deepEqual(cursorProxyEnv({}), {});
});

test('missing proxy waits for the grace period, then relaunches once while idle', async () => {
  const {repair, restarts, advance, logs} = harness({
    status: () => ({health: 'proxy-missing'})
  });
  const first = await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(first.grace, true);
  assert.equal(restarts.length, 0, 'a daemon that just started must not trigger a relaunch yet');

  advance(500);
  assert.equal((await repair.tick({proxy: PROXY, backend: BACKEND})).grace, true);
  assert.equal(restarts.length, 0);

  advance(600);
  const repaired = await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(repaired.repaired, true);
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0].proxy, PROXY);
  assert.equal(restarts[0].caPath, path.join('/tmp/bridge-root', 'data', 'ca', 'ca.crt'));
  assert.match(logs.join('\n'), /restarted Grok Build with the bridge environment/);

  // The cooldown stops a relaunch loop while the new daemon is starting, but
  // the health probe still runs so a repaired daemon is confirmed promptly.
  advance(200);
  assert.deepEqual(await repair.tick({proxy: PROXY, backend: BACKEND}), {health: 'proxy-missing', cooldown: true});
  assert.equal(restarts.length, 1);
});

test('a running generation blocks the relaunch until the engine is idle', async () => {
  let active = 2;
  const {repair, restarts, advance, logs} = harness({
    status: () => ({health: 'proxy-missing'}),
    activeRuns: async () => active,
    graceMs: 0
  });
  const busy = await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(busy.waiting, true);
  assert.equal(busy.active, 2);
  assert.equal(restarts.length, 0, 'an active turn must never be cut by a repair relaunch');
  assert.match(logs.join('\n'), /2 run\(s\) are active; repairing once idle/);

  advance(200);
  await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(restarts.length, 0);
  assert.equal(
    logs.filter((line) => line.includes('are active')).length,
    1,
    'waiting for idle is logged once per episode'
  );

  active = 0;
  advance(200);
  const repaired = await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(repaired.repaired, true);
  assert.equal(restarts.length, 1);
});

test('unknown engine activity is treated as busy, never as idle', async () => {
  const {repair, restarts} = harness({
    status: () => ({health: 'proxy-missing'}),
    activeRuns: async () => null,
    graceMs: 0
  });
  const result = await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(result.active, null);
  assert.equal(restarts.length, 0);
});

test('healthy, disconnected and non-macOS states never trigger the repair', async () => {
  const healthy = harness({status: () => ({health: 'ok'})});
  assert.deepEqual(await healthy.repair.tick({proxy: PROXY, backend: BACKEND}), {health: 'ok'});
  assert.equal(healthy.restarts.length, 0);

  const disconnected = harness({status: () => ({health: 'proxy-missing'}), graceMs: 0});
  assert.deepEqual(await disconnected.repair.tick({proxy: null, backend: null}), {skipped: 'no-proxy'});
  assert.equal(disconnected.restarts.length, 0);

  const linux = harness({plat: 'linux', status: () => ({health: 'proxy-missing'}), graceMs: 0});
  assert.deepEqual(await linux.repair.tick({proxy: PROXY, backend: BACKEND}), {skipped: 'platform'});
  assert.equal(linux.restarts.length, 0);
});

test('recovery after a repair attempt clears the episode and allows a later retry', async () => {
  const statuses = [];
  const {repair, restarts, advance, logs} = harness({
    status: () => statuses.shift() || {health: 'ok'},
    graceMs: 0
  });
  statuses.push({health: 'proxy-missing'});
  await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(restarts.length, 1);

  // After the relaunch the new daemon reports healthy: the episode is over.
  advance(500);
  assert.deepEqual(await repair.tick({proxy: PROXY, backend: BACKEND}), {health: 'ok'});
  assert.match(logs.join('\n'), /recovered/);

  // A later regression (after the cooldown) is repaired again.
  advance(11_000);
  statuses.push({health: 'proxy-missing'});
  const second = await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(second.repaired, true);
  assert.equal(restarts.length, 2);
});

test('a failed relaunch is reported and retried only after the cooldown', async () => {
  const attempts = [];
  const {repair, advance, warns} = harness({
    status: () => ({health: 'proxy-missing'}),
    graceMs: 0,
    restart: async (options) => {
      attempts.push(options);
      return {ok: false, stage: 'quit', error: 'Grok Build did not quit within the timeout'};
    }
  });
  const failed = await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(failed.repaired, false);
  assert.match(warns.join('\n'), /repair failed at quit: Grok Build did not quit within the timeout/);
  assert.equal(attempts.length, 1);

  advance(500);
  assert.deepEqual(await repair.tick({proxy: PROXY, backend: BACKEND}), {health: 'proxy-missing', cooldown: true});
  advance(10_000);
  await repair.tick({proxy: PROXY, backend: BACKEND});
  assert.equal(attempts.length, 2);
});

test('fetchActiveRuns reports the engine count and treats failures as unknown', async (t) => {
  let payload = {active: 3};
  const server = http.createServer((request, response) => {
    if (request.url !== '/__byok-api__/runs') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const backend = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await fetchActiveRuns(backend), 3);
  payload = {active: 0};
  assert.equal(await fetchActiveRuns(backend), 0);
  assert.equal(await fetchActiveRuns('http://127.0.0.1:1'), null, 'an unreachable engine is unknown, not idle');
  assert.equal(await fetchActiveRuns(null), null);
});
