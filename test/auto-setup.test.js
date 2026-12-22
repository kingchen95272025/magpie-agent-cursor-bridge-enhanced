import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {maybeAutoSetup, isTransientInstallError, paths} from '../control/server.js';
import {version} from '../version.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-auto-setup-'));
  const previous = {
    CURSOR_BRIDGE_HOME: process.env.CURSOR_BRIDGE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA
  };
  process.env.CURSOR_BRIDGE_HOME = home;
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, {recursive: true, force: true});
  });
  const p = paths(repoRoot);
  fs.mkdirSync(p.root, {recursive: true});
  return p;
}

function fakeRelease(dir) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'bridge.js'), '// staged bridge\n');
  return dir;
}

test('first install runs setup once and records success', async (t) => {
  const p = fakeHome(t);
  const release = fakeRelease(path.join(p.share, 'releases', 'test-release'));
  let calls = 0;
  const logs = [];
  const result = await maybeAutoSetup(repoRoot, {
    log: (line) => logs.push(line),
    setup: async (root) => {
      calls += 1;
      assert.equal(root, repoRoot);
      fs.writeFileSync(p.installation, JSON.stringify({version, release, source: repoRoot}));
      return {ok: true, stdout: 'installed', stderr: ''};
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.state, 'ok');
  assert.equal(JSON.parse(fs.readFileSync(p.autoSetup, 'utf8')).state, 'ok');
  assert.ok(logs.some((line) => line.includes(`auto setup: installing v${version}`)));
  const again = await maybeAutoSetup(repoRoot, {
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(again.state, 'skipped');
  assert.equal(again.reason, 'installed');
  assert.equal(calls, 1, 'an installed current version is not reinstalled');
});

test('a plugin upgrade runs setup again when the installed version differs', async (t) => {
  const p = fakeHome(t);
  const oldRelease = fakeRelease(path.join(p.share, 'releases', 'old-release'));
  fs.writeFileSync(p.installation, JSON.stringify({version: '0.0.1', release: oldRelease}));
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      const nextRelease = fakeRelease(path.join(p.share, 'releases', 'new-release'));
      fs.writeFileSync(p.installation, JSON.stringify({version, release: nextRelease}));
      return {ok: true};
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.state, 'ok');
});

test('an older console copy does not auto-setup over a newer installed backend', async (t) => {
  const p = fakeHome(t);
  const newerRelease = fakeRelease(path.join(p.share, 'releases', 'newer-release'));
  fs.writeFileSync(p.installation, JSON.stringify({version: '9.9.9', release: newerRelease, source: repoRoot}));
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(result.state, 'skipped');
  assert.equal(result.reason, 'installed-newer');
  assert.equal(calls, 0, 'a stale plugin-host copy must not downgrade the backend');
});

test('a failed attempt is recorded and not retried automatically for the same version', async (t) => {
  const p = fakeHome(t);
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      return {ok: false, error: '证书未受信任', stdout: 'installing', stderr: 'cert error'};
    }
  });
  assert.equal(result.state, 'failed');
  assert.equal(result.error, '证书未受信任');
  const saved = JSON.parse(fs.readFileSync(p.autoSetup, 'utf8'));
  assert.equal(saved.state, 'failed');
  assert.match(saved.log, /cert error/);
  const again = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(again.state, 'failed');
  assert.equal(calls, 1, 'a reported failure waits for a manual retry');
});

test('a generic exit error carries the installer output line', async (t) => {
  fakeHome(t);
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      return {
        ok: false,
        error: '命令退出码 1',
        stdout: 'preparing\n',
        stderr: '原生引擎下载失败：HTTP 404 Not Found\n'
      };
    }
  });
  assert.equal(result.state, 'failed');
  assert.match(result.error, /^命令退出码 1：原生引擎下载失败：HTTP 404 Not Found/);
  assert.equal(calls, 1, 'deterministic HTTP 404 is not retried');
});

test('a transient download failure gets one automatic retry', async (t) => {
  const p = fakeHome(t);
  const release = fakeRelease(path.join(p.share, 'releases', 'test-release'));
  let calls = 0;
  const logs = [];
  const result = await maybeAutoSetup(repoRoot, {
    log: (line) => logs.push(line),
    retryDelayMs: 0,
    setup: async () => {
      calls += 1;
      if (calls === 1) {
        return {ok: false, error: '命令退出码 1', stdout: '', stderr: '原生引擎下载失败：curl 退出码 28：Operation timed out\n'};
      }
      fs.writeFileSync(p.installation, JSON.stringify({version, release, source: repoRoot}));
      return {ok: true, stdout: 'installed', stderr: ''};
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.state, 'ok');
  assert.equal(result.attempt, 2);
  assert.ok(logs.some((line) => /retrying/i.test(line)));
  const saved = JSON.parse(fs.readFileSync(p.autoSetup, 'utf8'));
  assert.equal(saved.state, 'ok');
  assert.equal(saved.attempt, 2);
});

test('a transient download failure stops after the single automatic retry', async (t) => {
  const p = fakeHome(t);
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    retryDelayMs: 0,
    setup: async () => {
      calls += 1;
      return {ok: false, error: '命令退出码 1', stdout: '', stderr: '原生引擎下载失败：fetch 下载失败：ECONNRESET\n'};
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.state, 'failed');
  assert.equal(result.attempt, 2);
  assert.match(result.error, /^命令退出码 1：原生引擎下载失败/);
  const saved = JSON.parse(fs.readFileSync(p.autoSetup, 'utf8'));
  assert.equal(saved.state, 'failed');
  assert.equal(saved.attempt, 2);
  const again = await maybeAutoSetup(repoRoot, {
    log: () => {},
    retryDelayMs: 0,
    setup: async () => { calls += 1; return {ok: true}; }
  });
  assert.equal(again.state, 'failed');
  assert.equal(calls, 2, 'the automatic retry budget is exhausted');
});

test('a live installer from another host process blocks a duplicate attempt', async (t) => {
  const p = fakeHome(t);
  fs.writeFileSync(p.autoSetup, JSON.stringify({version, state: 'running', pid: 4242, startedAt: new Date().toISOString()}));
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    alive: (pid) => pid === 4242,
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(result.state, 'running');
  assert.equal(calls, 0);
});

test('a dead installer record is replaced by a fresh attempt', async (t) => {
  const p = fakeHome(t);
  fs.writeFileSync(p.autoSetup, JSON.stringify({version, state: 'running', pid: 4242, startedAt: new Date().toISOString()}));
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    alive: () => false,
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.state, 'ok');
});

test('install failures are classified as transient or deterministic', () => {
  assert.equal(isTransientInstallError('命令退出码 1：原生引擎下载失败：curl 退出码 28：Operation timed out'), true);
  assert.equal(isTransientInstallError('命令退出码 1：原生引擎下载失败：fetch 下载失败：ECONNRESET'), true);
  assert.equal(isTransientInstallError('命令退出码 1：原生引擎下载失败：下载文件的 SHA-256 不匹配（a != b）'), false);
  assert.equal(isTransientInstallError('命令退出码 1：原生引擎下载失败：HTTP 404 Not Found'), false);
  assert.equal(isTransientInstallError('证书未受信任'), false);
});
