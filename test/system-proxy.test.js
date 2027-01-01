import test from 'node:test';
import assert from 'node:assert/strict';
import {detectSystemProxy, normalizeProxyUrl, parseScutilProxy, parseWindowsProxyOutput, proxyFromEnv} from '../lib/system-proxy.js';

test('system proxy detection parses environment variables', () => {
  assert.equal(normalizeProxyUrl('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7897/'), 'http://127.0.0.1:7897');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:7897'), '');
  assert.equal(normalizeProxyUrl(''), '');
  assert.equal(proxyFromEnv({HTTPS_PROXY: 'http://127.0.0.1:7890/'}), 'http://127.0.0.1:7890');
  assert.equal(proxyFromEnv({https_proxy: '127.0.0.1:7897'}), 'http://127.0.0.1:7897');
  assert.equal(proxyFromEnv({HTTP_PROXY: 'http://10.0.0.2:8080', HTTPS_PROXY: ''}), 'http://10.0.0.2:8080');
  assert.equal(proxyFromEnv({}), '');
});

test('system proxy detection parses scutil and Windows registry output', () => {
  const scutil = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7898
  HTTPSProxy : 127.0.0.2
  SOCKSEnable : 1
  SOCKSPort : 7897
}`;
  assert.equal(parseScutilProxy(scutil), 'http://127.0.0.2:7898');
  assert.equal(parseScutilProxy('  HTTPEnable : 1\n  HTTPPort : 7897\n  HTTPProxy : 127.0.0.1\n'), 'http://127.0.0.1:7897');
  assert.equal(parseScutilProxy('  HTTPEnable : 0\n  HTTPPort : 7897\n  HTTPProxy : 127.0.0.1\n'), '');
  assert.equal(parseScutilProxy(''), '');
  const win = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    <local>;127.0.0.1`;
  assert.equal(parseWindowsProxyOutput(win), 'http://127.0.0.1:7897');
  assert.equal(parseWindowsProxyOutput(win.replace('0x1', '0x0')), '');
  assert.equal(parseWindowsProxyOutput('    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443\n'), 'http://127.0.0.1:8443');
});

test('detectSystemProxy falls back to OS queries and degrades quietly', async () => {
  assert.equal(await detectSystemProxy({
    env: {HTTPS_PROXY: 'http://127.0.0.1:7000'},
    platformName: 'darwin',
    runCommandImpl: async () => { throw new Error('should not run'); }
  }), 'http://127.0.0.1:7000');
  const calls = [];
  const mac = await detectSystemProxy({
    env: {},
    platformName: 'darwin',
    runCommandImpl: async (file, args) => {
      calls.push([file, ...args]);
      return '  HTTPSEnable : 1\n  HTTPSPort : 7897\n  HTTPSProxy : 127.0.0.1\n';
    }
  });
  assert.equal(mac, 'http://127.0.0.1:7897');
  assert.equal(calls[0][0], 'scutil');
  assert.deepEqual(calls[0].slice(1), ['--proxy']);
  const win = await detectSystemProxy({
    env: {},
    platformName: 'win32',
    runCommandImpl: async () => '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:7897\n'
  });
  assert.equal(win, 'http://127.0.0.1:7897');
  assert.equal(await detectSystemProxy({env: {}, platformName: 'linux', runCommandImpl: async () => ''}), '');
  assert.equal(await detectSystemProxy({env: {}, platformName: 'darwin', runCommandImpl: async () => { throw new Error('no scutil'); }}), '');
});
