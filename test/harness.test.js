import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createIsolatedEnvironment, writeSettings} from './harness/env.mjs';
import {createMockGateway} from './harness/mock-gateway.mjs';
import {fakeEngine} from './harness/fake-engine.mjs';
import {createWriteCounter} from './harness/write-counter.mjs';
import {createRandom, minimizeFailure, replayEvents, runScenario} from './harness/random-ops.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

test('isolated environment points bridge variables at a temp home and restores them', (t) => {
  const previousRoot = process.env.CURSOR_BRIDGE_ROOT;
  const env = createIsolatedEnvironment(null, {prefix: 'cursor-bridge-env-test-'});
  try {
    assert.equal(process.env.CURSOR_BRIDGE_ROOT, env.root);
    assert.equal(process.env.CURSOR_BRIDGE_HOME, env.home);
    assert.equal(process.env.CURSOR_BRIDGE_SETTINGS, env.settings);
    assert.ok(fs.existsSync(env.settings));
    assert.ok(fs.existsSync(env.share));
    writeSettings(env, {refreshSeconds: 9, runMode: 'lite'});
    assert.equal(JSON.parse(fs.readFileSync(env.settings, 'utf8')).refreshSeconds, 9);
    assert.equal(env.env.CURSOR_BRIDGE_ROOT, env.root);
    env.cleanup();
    assert.equal(fs.existsSync(env.home), false);
    assert.equal(process.env.CURSOR_BRIDGE_ROOT, previousRoot);
  } finally {
    env.cleanup();
  }
  assert.ok(t);
});

test('mock gateway serves models, records requests and can fail first', async () => {
  const gateway = await createMockGateway({models: ['group/opus', 'group/sonnet'], failFirst: 1});
  try {
    const first = await fetch(`${gateway.url}/models`);
    assert.equal(first.status, 503);
    const second = await fetch(`${gateway.url}/models`);
    assert.equal(second.status, 200);
    const body = await second.json();
    assert.deepEqual(body.data.map((entry) => entry.id), ['group/opus', 'group/sonnet']);
    assert.equal(gateway.requests(), 2);
  } finally {
    await gateway.close();
  }
});

test('fake engine emits ready, reports early exit and honours kill', async () => {
  const ready = fakeEngine();
  const line = await new Promise((resolve) => ready.stdout.once('data', (chunk) => resolve(chunk.toString())));
  const parsed = JSON.parse(line.trim());
  assert.equal(parsed.event, 'ready');
  assert.equal(parsed.proxy, 'http://127.0.0.1:58160');
  assert.equal(ready.kill('SIGTERM'), true);
  assert.equal(ready.exitCode, 0);

  const early = fakeEngine({exitEarly: true, stderr: 'boom\n'});
  const exitCode = await new Promise((resolve) => early.once('exit', (code) => resolve(code)));
  assert.equal(exitCode, 1);
  const stderr = await new Promise((resolve) => early.stderr.once('data', (chunk) => resolve(chunk.toString())));
  assert.equal(stderr, 'boom\n');
});

test('write counter asserts each simulated write exactly once', () => {
  const counter = createWriteCounter();
  counter.record('shell', 'u-001');
  counter.record('shell', 'u-002');
  counter.assertOnce('shell', 'u-001');
  counter.assertAllOnce('shell', ['u-001', 'u-002']);
  assert.deepEqual(counter.counts('shell'), {'u-001': 1, 'u-002': 1});
  assert.equal(counter.count('other', 'u-001'), 0);
  counter.record('shell', 'u-001');
  assert.throws(() => counter.assertOnce('shell', 'u-001'), /expected exactly one write/);
  assert.throws(() => counter.assertAllOnce('shell', ['u-001', 'u-002']), /each simulated write/);
});

test('random operations replay deterministically and shrink a failing sequence', async () => {
  const first = createRandom(7);
  const second = createRandom(7);
  assert.deepEqual([first(), first(), first()], [second(), second(), second()]);
  assert.notEqual(createRandom(8)(), createRandom(7)());

  const actions = [
    {
      name: 'noop',
      async run({state}, roll) {
        state.log.push(`noop:${roll.toFixed(3)}`);
        return {length: state.log.length};
      }
    },
    {
      name: 'break',
      async run({state}) {
        state.log.push('break');
        throw new Error('boom');
      }
    },
    {
      name: 'other',
      async run({state}, roll) {
        state.log.push(`other:${roll.toFixed(3)}`);
        return {ok: true};
      }
    }
  ];

  const safeActions = actions.filter((action) => action.name !== 'break');
  const runA = await runScenario({seed: 11, steps: 12, actions: safeActions, setup: async () => ({state: {log: []}})});
  const runB = await runScenario({seed: 11, steps: 12, actions: safeActions, setup: async () => ({state: {log: []}})});
  assert.equal(runA.ok, true);
  assert.equal(runA.events.length, 12);
  assert.deepEqual(runA.events.map(({op, opIndex, roll}) => ({op, opIndex, roll})),
    runB.events.map(({op, opIndex, roll}) => ({op, opIndex, roll})));

  const failing = await runScenario({
    seed: 11,
    steps: 12,
    actions,
    setup: async () => ({state: {log: []}})
  });
  assert.equal(failing.ok, false);
  assert.match(failing.error, /boom/);
  const failingReplay = await replayEvents(failing.events, actions, {setup: async () => ({state: {log: []}})})
    .then(() => 'ok', (error) => error.message);
  assert.equal(failingReplay, 'boom');

  const events = [
    {step: 0, op: 'noop', opIndex: 0, roll: 0.1},
    {step: 1, op: 'noop', opIndex: 0, roll: 0.2},
    {step: 2, op: 'break', opIndex: 1, roll: 0.3},
    {step: 3, op: 'other', opIndex: 2, roll: 0.4}
  ];
  const minimal = await minimizeFailure(events, actions, {setup: async () => ({state: {log: []}})});
  assert.deepEqual(minimal.map((event) => event.op), ['break']);
  const withoutBreak = events.filter((event) => event.op !== 'break');
  await replayEvents(withoutBreak, actions, {setup: async () => ({state: {log: []}})});
});

test('random-ops CLI writes an events log for a seed', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-random-cli-'));
  t.after(() => fs.rmSync(out, {recursive: true, force: true, maxRetries: 6, retryDelay: 50}));
  const script = path.join(here, 'harness', 'random-ops.mjs');
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [script, '--seed=7', '--steps=12', `--out=${out}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({code, stdout, stderr}));
  });
  assert.equal(result.code, 0, result.stderr);
  const summary = JSON.parse(result.stdout.trim());
  assert.equal(summary.ok, true);
  assert.equal(summary.seed, 7);
  assert.equal(summary.events, 12);
  const lines = fs.readFileSync(path.join(out, 'events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 12);
  const first = JSON.parse(lines[0]);
  assert.equal(typeof first.op, 'string');
  assert.equal(typeof first.roll, 'number');
  assert.equal(typeof first.opIndex, 'number');
  assert.ok(pathToFileURL(script).href.endsWith('/random-ops.mjs'));
});
