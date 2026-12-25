import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createIsolatedEnvironment} from './harness/env.mjs';
import {createControlServer} from '../control/server.js';
import {createExecutionServer} from '../control/execution-server.js';

// F4 in-process half (issue #62 batch 5): repeatedly starting and closing the
// control server and the execution view must return the event loop to its
// baseline — no listening server handles, no accumulated active resources and
// no listener-leak warnings.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN_HEADER = 'x-magpiebridge-token';

function request(port, {pathname = '/', headers = {}} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method: 'GET', headers, timeout: 10000}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => resolve({status: res.statusCode, body: data}));
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

const serverHandles = () => process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;

test('control and execution servers release their handles across repeated start/close cycles', {timeout: 60000}, async (t) => {
  const env = createIsolatedEnvironment(t, {prefix: 'cursor-bridge-handles-'});
  const warnings = [];
  const onWarning = (warning) => warnings.push(String(warning?.message || warning));
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));

  // Let handles from earlier test files settle before taking the baseline.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const baselineServers = serverHandles();
  const baselineResources = process.getActiveResourcesInfo().length;

  const cycles = 8;
  for (let index = 0; index < cycles; index += 1) {
    const control = await createControlServer({repoRoot, port: 0, log: () => {}});
    try {
      const page = await request(control.port);
      const token = /__BRIDGE_TOKEN__="([0-9a-f]+)"/.exec(page.body)?.[1];
      assert.ok(token, 'control page missing session token');
      const settings = await request(control.port, {pathname: '/api/settings', headers: {[TOKEN_HEADER]: token}});
      assert.equal(settings.status, 200);
    } finally {
      control.server.closeAllConnections?.();
      await new Promise((resolve) => control.server.close(resolve));
    }

    const execution = await createExecutionServer({port: 0, host: '127.0.0.1', home: env.home, log: () => {}});
    try {
      const headers = {[TOKEN_HEADER]: execution.token};
      const state = await request(execution.port, {pathname: '/api/execution/state', headers});
      assert.equal(state.status, 200);
      const settings = await request(execution.port, {pathname: '/api/execution/settings', headers});
      assert.equal(settings.status, 200);
    } finally {
      execution.server.closeAllConnections?.();
      await new Promise((resolve) => execution.server.close(resolve));
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(serverHandles(), baselineServers, `listening server handles leaked: before=${baselineServers} after=${serverHandles()}`);
  const afterResources = process.getActiveResourcesInfo().length;
  assert.ok(afterResources <= baselineResources + 2, `active resources grew: before=${baselineResources} after=${afterResources}`);
  const leakWarnings = warnings.filter((message) => /MaxListeners|leak/i.test(message));
  assert.deepEqual(leakWarnings, [], `listener warnings during cycles: ${leakWarnings.join('; ')}`);
});
