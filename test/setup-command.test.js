import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platformModule from '../lib/platform.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASH = platformModule.current.bash();
const skip = platformModule.IS_WIN || !BASH ? '需要 bash（macOS/Linux）' : false;
// Compare POSIX and MSYS path spellings on the same slash form.
const slash = (value) => String(value).replace(/\\/g, '/');

// Issue #68: Magpie 0.1.7837+ moved its managed Bun runtimes from
// <cache-home>/magpie/bun to <config-home>/magpie/runtimes/bun. Each layout
// keeps <version>/magpie-bun plus a state.json naming the current version.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-setup-command-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const home = path.join(dir, 'home');
  const source = path.join(dir, 'repo');
  const log = path.join(dir, 'runtime.log');
  const xdgConfig = path.join(home, 'xdg-config');
  const xdgCache = path.join(home, 'xdg-cache');
  fs.mkdirSync(home, {recursive: true});
  fs.mkdirSync(source, {recursive: true});
  fs.copyFileSync(path.join(repoRoot, 'setup.command'), path.join(source, 'setup.command'));
  fs.chmodSync(path.join(source, 'setup.command'), 0o755);
  fs.writeFileSync(path.join(source, 'install.js'),
    `console.log('INSTALL_RAN args=' + process.argv.slice(2).join(' '));\n`);
  // The fake managed Bun is a shell wrapper around this test's node; it records
  // every invocation path (both the state.json probe and the final exec).
  const writeBun = (root, version) => {
    const bin = path.join(root, version, 'magpie-bun');
    fs.mkdirSync(path.dirname(bin), {recursive: true});
    fs.writeFileSync(bin, `#!/bin/sh\necho "$0" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {mode: 0o755});
    fs.chmodSync(bin, 0o755);
    return bin;
  };
  const newRoot = path.join(xdgConfig, 'magpie', 'runtimes', 'bun');
  const oldRoot = path.join(xdgCache, 'magpie', 'bun');
  const state = (root, current) => fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({current}));
  const run = (extraEnv = {}) => spawnSync(BASH, [path.join(source, 'setup.command'), '--version'], {
    env: {
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      PATH: process.env.PATH || '',
      ...extraEnv
    },
    encoding: 'utf8'
  });
  const usedRuntimes = () => (fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
    : []);
  return {dir, home, source, xdgConfig, xdgCache, newRoot, oldRoot, writeBun, state, run, usedRuntimes};
}

test('setup.command syntax is valid bash', {skip}, () => {
  const result = spawnSync(BASH, ['-n', path.join(repoRoot, 'setup.command')], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
});

test('setup.command finds the Magpie 0.1.7837+ runtimes directory and honors state.json current', {skip}, (t) => {
  const f = fixture(t);
  f.writeBun(f.newRoot, '1.4.5');
  f.writeBun(f.newRoot, '1.5.0');
  f.state(f.newRoot, '1.5.0');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /INSTALL_RAN args=--version/);
  const used = f.usedRuntimes();
  assert.ok(used.length > 0, 'the managed bun ran install.js');
  assert.equal(slash(used.at(-1)), slash(path.join(f.newRoot, '1.5.0', 'magpie-bun')), 'state.json current wins over glob order');
});

test('setup.command still finds the legacy cache runtimes directory', {skip}, (t) => {
  const f = fixture(t);
  f.writeBun(f.oldRoot, '1.4.5');
  f.state(f.oldRoot, '1.4.5');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /INSTALL_RAN args=--version/);
  assert.equal(slash(f.usedRuntimes().at(-1)), slash(path.join(f.oldRoot, '1.4.5', 'magpie-bun')));
});

test('setup.command prefers the new runtimes directory when both layouts exist', {skip}, (t) => {
  const f = fixture(t);
  f.writeBun(f.newRoot, '1.5.0');
  f.state(f.newRoot, '1.5.0');
  f.writeBun(f.oldRoot, '1.6.0');
  f.state(f.oldRoot, '1.6.0');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(slash(f.usedRuntimes().at(-1)), slash(path.join(f.newRoot, '1.5.0', 'magpie-bun')));
});

test('setup.command falls back to the legacy directory when the new one has no runtime', {skip}, (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.newRoot, {recursive: true});
  f.state(f.newRoot, '1.5.0');
  f.writeBun(f.oldRoot, '1.4.5');
  f.state(f.oldRoot, '1.4.5');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(slash(f.usedRuntimes().at(-1)), slash(path.join(f.oldRoot, '1.4.5', 'magpie-bun')));
});

test('setup.command checks ~/.config/magpie/runtimes/bun when XDG_CONFIG_HOME is unset', {skip}, (t) => {
  const f = fixture(t);
  const plainRoot = path.join(f.home, '.config', 'magpie', 'runtimes', 'bun');
  f.writeBun(plainRoot, '1.5.0');
  f.state(plainRoot, '1.5.0');
  const result = f.run({XDG_CONFIG_HOME: ''});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(slash(f.usedRuntimes().at(-1)), slash(path.join(plainRoot, '1.5.0', 'magpie-bun')));
});

test('setup.command reports the original error when neither layout has a runtime', {skip}, (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /找不到 Magpie 的运行环境/);
});

test('setup.command keeps an explicit MAGPIE_BUN ahead of every probed directory', {skip}, (t) => {
  const f = fixture(t);
  f.writeBun(f.newRoot, '1.5.0');
  f.state(f.newRoot, '1.5.0');
  const custom = path.join(f.dir, 'custom-runtime');
  fs.writeFileSync(custom, `#!/bin/sh\necho "$0" >> ${JSON.stringify(path.join(f.dir, 'runtime.log'))}\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {mode: 0o755});
  fs.chmodSync(custom, 0o755);
  const result = f.run({MAGPIE_BUN: custom});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /INSTALL_RAN args=--version/);
  assert.deepEqual(f.usedRuntimes().map(slash), [slash(custom)]);
});
