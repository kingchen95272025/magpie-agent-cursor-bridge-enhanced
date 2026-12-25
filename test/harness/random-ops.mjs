import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {read as readBridgeSettings} from '../../lib/bridge-settings.js';
import {recordTimeline} from '../../lib/timeline.js';
import {createIsolatedEnvironment, writeSettings} from './env.mjs';

// Seeded random-operation harness (issue #62 F2). Runs an injectable action
// pool against an isolated environment, records every step (op index + roll)
// so a sequence replays deterministically, and shrinks a failing sequence to a
// minimal reproduction.
//
// CLI: node test/harness/random-ops.mjs --seed=1 --steps=50 [--out=DIR]
// writes events.jsonl (and minimal.json when the run fails).

export function createRandom(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function runScenario({
  seed = 1,
  steps = 50,
  actions,
  setup = async () => ({}),
  stopOnFailure = true
} = {}) {
  if (!Array.isArray(actions) || !actions.length) throw new Error('runScenario requires at least one action');
  const random = createRandom(seed);
  const context = await setup({seed});
  const events = [];
  for (let step = 0; step < steps; step += 1) {
    const opIndex = Math.floor(random() * actions.length);
    const roll = random();
    const action = actions[opIndex];
    const event = {step, op: action.name, opIndex, roll, at: new Date().toISOString()};
    try {
      const result = await action.run(context, roll);
      event.result = result === undefined ? null : result;
      event.ok = true;
    } catch (error) {
      event.ok = false;
      event.error = String(error?.message || error);
      events.push(event);
      if (stopOnFailure) return {ok: false, seed, events, error: event.error, context};
      continue;
    }
    events.push(event);
  }
  return {ok: true, seed, events, context};
}

export async function replayEvents(events, actions, {setup = async () => ({})} = {}) {
  const context = await setup();
  for (const event of events) {
    const action = actions[event.opIndex] || actions.find((candidate) => candidate.name === event.op);
    if (!action) throw new Error(`unknown action: ${event.op}`);
    await action.run(context, event.roll);
  }
  return {ok: true, context};
}

export async function minimizeFailure(events, actions, {setup = async () => ({})} = {}) {
  const fails = async (candidate) => {
    try {
      await replayEvents(candidate, actions, {setup});
      return false;
    } catch {
      return true;
    }
  };
  let current = events.slice();
  let changed = true;
  while (changed) {
    changed = false;
    for (let size = Math.max(1, Math.floor(current.length / 2)); size >= 1; size = Math.floor(size / 2)) {
      for (let start = 0; start + size <= current.length; start += 1) {
        const candidate = current.slice(0, start).concat(current.slice(start + size));
        if (!candidate.length || candidate.length === current.length) continue;
        if (await fails(candidate)) {
          current = candidate;
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return current;
}

// Sample pool for the CLI: safe settings/timeline/connection operations that
// run against an isolated environment. Later batches extend this pool with
// supervisor, console and execution-service actions.
export function basicActions() {
  return [
    {
      name: 'set-settings',
      async run({env}, roll) {
        const refreshSeconds = 5 + Math.floor(roll * 60);
        const runMode = roll > 0.5 ? 'lite' : 'default';
        writeSettings(env, {refreshSeconds, runMode});
        const value = readBridgeSettings(env.root);
        return {refreshSeconds: value.refreshSeconds, runMode: value.runMode};
      }
    },
    {
      name: 'read-settings',
      async run({env}) {
        const value = readBridgeSettings(env.root);
        return {refreshSeconds: value.refreshSeconds, runMode: value.runMode};
      }
    },
    {
      name: 'record-timeline',
      async run({env}, roll) {
        const entry = recordTimeline(env.root, {
          type: 'explore',
          state: roll > 0.5 ? 'connected' : 'disconnected'
        });
        return {at: entry?.at || null};
      }
    },
    {
      name: 'write-connection',
      async run({env}, roll) {
        const enabled = roll > 0.3;
        fs.writeFileSync(
          env.connection,
          JSON.stringify({enabled, model: 'group/opus', models: [{id: 'group/opus'}]})
        );
        return {enabled};
      }
    },
    {
      name: 'clear-connection',
      async run({env}) {
        fs.writeFileSync(env.connection, '{}');
        return {cleared: true};
      }
    }
  ];
}

function option(args, name, fallback = null) {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const seed = Number(option(args, 'seed', '1')) || 1;
  const steps = Math.max(1, Number(option(args, 'steps', '50')) || 50);
  const out = option(args, 'out', '');
  const actions = basicActions();
  const created = [];
  const freshContext = () => {
    const env = createIsolatedEnvironment(null, {prefix: 'cursor-bridge-random-'});
    created.push(env);
    return {env};
  };
  try {
    const result = await runScenario({seed, steps, actions, setup: async () => freshContext()});
    let minimal = null;
    if (!result.ok) {
      const events = await minimizeFailure(result.events, actions, {setup: async () => freshContext()});
      minimal = events.map(({op, opIndex, roll}) => ({op, opIndex, roll}));
    }
    const lines = result.events.map((event) => JSON.stringify(event)).join('\n') + '\n';
    if (out) {
      fs.mkdirSync(out, {recursive: true});
      fs.writeFileSync(path.join(out, 'events.jsonl'), lines);
      if (minimal) {
        fs.writeFileSync(path.join(out, 'minimal.json'), JSON.stringify({seed, minimal}, null, 2) + '\n');
      }
    }
    console.log(JSON.stringify({
      ok: result.ok,
      seed,
      steps,
      events: result.events.length,
      minimal,
      out: out || null
    }));
    if (!result.ok) process.exitCode = 1;
  } finally {
    for (const env of created) env.cleanup();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
