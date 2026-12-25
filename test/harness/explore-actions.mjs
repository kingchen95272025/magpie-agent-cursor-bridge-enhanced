import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {read as readBridgeSettings, write as writeBridgeSettings} from '../../lib/bridge-settings.js';
import {recordTimeline, readTimeline} from '../../lib/timeline.js';
import {applyProxy, restoreProxy} from '../../lib/settings.js';
import {previewCleanup, pruneDatabase} from '../../control/database.js';
import {createControlServer} from '../../control/server.js';
import {createExecutionServer} from '../../control/execution-server.js';
import {basicActions} from './basic-actions.mjs';

// F2 exploration action pool (issue #62 batch 5): extends the batch-1
// file-level pool with process-level operations — supervisor start/stop/kill,
// control server HTTP API, execution server lifecycle, read-only roots and
// corrupt configuration. Actions treat expected rejections (out-of-range
// settings, read-only writes, malformed JSON) as results; a thrown error is a
// real finding for runScenario/minimizeFailure.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOKEN_HEADER = 'x-magpiebridge-token';
const CONTROL_DETAILS = new WeakMap();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

function waitExit(child, ms) {
  if (!isAlive(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once('exit', () => finish(true));
    setTimeout(() => finish(!isAlive(child)), ms);
  });
}

function request(port, {method = 'GET', pathname = '/', headers = {}, body, timeoutMs = 10000} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method, headers, timeout: timeoutMs}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => resolve({status: res.statusCode, body: data}));
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function createActionContext({env}) {
  return {env, repoRoot, children: new Set(), supervisor: null, control: null, execution: null};
}

export async function closeActionContext(context) {
  if (!context) return;
  for (const child of [...(context.children || [])]) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
  context.children?.clear();
  context.supervisor = null;
  for (const key of ['control', 'execution']) {
    const server = context[key];
    if (!server) continue;
    context[key] = null;
    CONTROL_DETAILS.delete(server);
    try {
      server.closeAllConnections?.();
    } catch {
      /* best effort */
    }
    await new Promise((resolve) => {
      try {
        server.close(resolve);
      } catch {
        resolve();
      }
    });
  }
}

function supervisorChildEnv(env) {
  const childEnv = {...process.env, SHELL: '/bin/zsh', ZDOTDIR: '', GROK_HOME: ''};
  // macOS resolves the login keychain through HOME; bridge paths are steered by
  // CURSOR_BRIDGE_* so an engine start still works inside the temp home.
  if (process.platform !== 'darwin') childEnv.HOME = env.home;
  return childEnv;
}

async function ensureControl(context) {
  if (context.control) return CONTROL_DETAILS.get(context.control);
  const started = await createControlServer({repoRoot, port: 0, log: () => {}});
  context.control = started.server;
  const page = await request(started.port, {pathname: '/'});
  if (page.status !== 200) throw new Error(`control page status ${page.status}`);
  const match = /__BRIDGE_TOKEN__="([0-9a-f]+)"/.exec(page.body);
  if (!match) throw new Error('control page has no session token');
  const details = {port: started.port, token: match[1]};
  CONTROL_DETAILS.set(started.server, details);
  return details;
}

export function explorationActions() {
  return [
    ...basicActions(),
    {
      name: 'bridge-settings-write',
      async run({env}, roll) {
        const refreshSeconds = 5 + Math.floor(roll * 55);
        const runMode = roll > 0.5 ? 'lite' : 'default';
        writeBridgeSettings(env.root, {refreshSeconds, runMode});
        const value = readBridgeSettings(env.root);
        if (value.refreshSeconds !== refreshSeconds || value.runMode !== runMode) {
          throw new Error(`settings round-trip mismatch: ${JSON.stringify(value)}`);
        }
        return {refreshSeconds, runMode};
      }
    },
    {
      name: 'bridge-settings-partial',
      async run({env}, roll) {
        const file = path.join(env.root, 'bridge-settings.json');
        fs.writeFileSync(file, roll > 0.5 ? '{"refreshSeconds": 9, "run' : '{');
        const value = readBridgeSettings(env.root);
        if (value.refreshSeconds !== 15 || value.runMode !== 'default') {
          throw new Error(`truncated settings did not fall back to defaults: ${JSON.stringify(value)}`);
        }
        writeBridgeSettings(env.root, {refreshSeconds: 15});
        return {recovered: true};
      }
    },
    {
      name: 'bridge-settings-invalid',
      async run({env}, roll) {
        const before = readBridgeSettings(env.root);
        let rejected = false;
        try {
          writeBridgeSettings(env.root, {refreshSeconds: roll > 0.5 ? 99999 : -1});
        } catch (error) {
          rejected = true;
        }
        const after = readBridgeSettings(env.root);
        if (after.refreshSeconds !== before.refreshSeconds) {
          throw new Error('a rejected save still changed the stored settings');
        }
        return {rejected};
      }
    },
    {
      name: 'timeline-roundtrip',
      async run({env}, roll) {
        const before = readTimeline(env.root).events.length;
        recordTimeline(env.root, {type: 'explore', state: roll > 0.5 ? 'connected' : 'disconnected'});
        const after = readTimeline(env.root).events.length;
        if (after !== before + 1) throw new Error(`timeline did not grow: ${before} -> ${after}`);
        return {events: after};
      }
    },
    {
      name: 'connection-partial',
      async run({env}, roll) {
        const file = path.join(env.root, 'connection.json');
        fs.writeFileSync(
          file,
          roll > 0.5
            ? '{"enabled":true,"gateway":"http://127.0.0.1:1","key":"k","model":"m"'
            : JSON.stringify({enabled: false, model: 'group/opus', models: [{id: 'group/opus'}]})
        );
        return {written: true};
      }
    },
    {
      name: 'proxy-journal-corrupt',
      async run({env}, roll) {
        const journal = path.join(env.root, 'settings-journal.json');
        fs.writeFileSync(journal, roll > 0.5 ? '{"settings":"x","entries":' : '{broken');
        const skipped = restoreProxy(journal);
        if (!Array.isArray(skipped)) throw new Error('restoreProxy returned a non-array');
        applyProxy(env.settings, journal, `http://127.0.0.1:${20000 + Math.floor(roll * 20000)}`);
        restoreProxy(journal);
        return {skipped: skipped.length};
      }
    },
    {
      name: 'readonly-root-roundtrip',
      async run({env}, roll) {
        if (typeof process.getuid === 'function' && process.getuid() === 0) return {skipped: 'root'};
        fs.chmodSync(env.root, 0o555);
        let denied = false;
        try {
          writeBridgeSettings(env.root, {refreshSeconds: 9});
        } catch (error) {
          denied = /保存设置失败/.test(String(error?.message || error)) || error?.code === 'EACCES';
        } finally {
          fs.chmodSync(env.root, 0o700);
        }
        if (!denied) throw new Error('write into a read-only root unexpectedly succeeded');
        writeBridgeSettings(env.root, {refreshSeconds: 5 + Math.floor(roll * 20)});
        return {denied};
      }
    },
    {
      name: 'start-supervisor',
      async run(context) {
        if (isAlive(context.supervisor)) return {already: true, pid: context.supervisor.pid};
        const child = spawn(process.execPath, [path.join(repoRoot, 'bridge.js'), 'supervise'], {
          cwd: repoRoot,
          env: supervisorChildEnv(context.env),
          stdio: 'ignore'
        });
        context.supervisor = child;
        context.children.add(child);
        let exited = null;
        child.once('exit', (code, signal) => {
          exited = {code, signal};
          context.children.delete(child);
        });
        const started = Date.now();
        let up = false;
        while (Date.now() - started < 5000) {
          if (exited) break;
          try {
            const pid = Number(fs.readFileSync(path.join(context.env.root, 'supervisor.lock', 'pid'), 'utf8'));
            if (Number.isInteger(pid) && pid > 0 && pid === child.pid) {
              up = true;
              break;
            }
          } catch {
            /* lock not written yet */
          }
          await sleep(25);
        }
        if (!up && !exited) throw new Error('supervisor did not acquire its lock within 5s');
        return {started: up, exited, pid: child.pid};
      }
    },
    {
      name: 'stop-supervisor',
      async run(context) {
        const child = context.supervisor;
        if (!isAlive(child)) return {running: false};
        child.kill('SIGTERM');
        const graceful = await waitExit(child, 3000);
        if (!graceful && isAlive(child)) {
          child.kill('SIGKILL');
          await waitExit(child, 1500);
        }
        context.supervisor = null;
        return {stopped: true, graceful};
      }
    },
    {
      name: 'kill-supervisor',
      async run(context) {
        const child = context.supervisor;
        if (!isAlive(child)) return {running: false};
        child.kill('SIGKILL');
        await waitExit(child, 2000);
        context.supervisor = null;
        return {killed: true};
      }
    },
    {
      name: 'start-control',
      async run(context) {
        const details = await ensureControl(context);
        return {port: details.port};
      }
    },
    {
      name: 'stop-control',
      async run(context) {
        const server = context.control;
        if (!server) return {stopped: false};
        context.control = null;
        CONTROL_DETAILS.delete(server);
        try {
          server.closeAllConnections?.();
        } catch {
          /* best effort */
        }
        await new Promise((resolve) => server.close(resolve));
        return {stopped: true};
      }
    },
    {
      name: 'control-settings-roundtrip',
      async run(context, roll) {
        if (!context.control) return {skipped: 'no-control'};
        const {port, token} = CONTROL_DETAILS.get(context.control) || (await ensureControl(context));
        const headers = {'content-type': 'application/json', [TOKEN_HEADER]: token};
        const variant = Math.floor(roll * 5);
        if (variant === 0) {
          const response = await request(port, {pathname: '/api/settings', headers});
          if (response.status !== 200) throw new Error(`GET /api/settings status ${response.status}`);
          return {status: 200};
        }
        if (variant === 1) {
          const response = await request(port, {
            method: 'POST',
            pathname: '/api/settings',
            headers,
            body: JSON.stringify({refreshSeconds: 5 + Math.floor(roll * 50)})
          });
          if (response.status !== 200) throw new Error(`POST /api/settings status ${response.status}: ${response.body.slice(0, 160)}`);
          return {status: 200};
        }
        if (variant === 2) {
          const response = await request(port, {
            method: 'POST',
            pathname: '/api/settings',
            headers,
            body: JSON.stringify({refreshSeconds: 100000})
          });
          if (response.status !== 400) throw new Error(`invalid settings status ${response.status}`);
          return {status: 400};
        }
        if (variant === 3) {
          const response = await request(port, {method: 'POST', pathname: '/api/settings', headers, body: '{"refreshSeconds":'});
          if (response.status !== 400) throw new Error(`malformed body status ${response.status}`);
          return {status: 400};
        }
        const response = await request(port, {pathname: '/api/database/cleanup/preview?scope=traces&vacuum=1', headers});
        // 400 is the console's answer while the engine is still creating the
        // schema (or the database is locked mid-migration).
        if (![200, 400, 404].includes(response.status)) {
          throw new Error(`cleanup preview status ${response.status}: ${response.body.slice(0, 160)}`);
        }
        return {status: response.status};
      }
    },
    {
      name: 'control-diagnostics-export',
      async run(context, roll) {
        if (!context.control) return {skipped: 'no-control'};
        const {port, token} = CONTROL_DETAILS.get(context.control) || (await ensureControl(context));
        const runId = roll > 0.5 ? `random-run-${Math.floor(roll * 1000)}` : null;
        const body = runId ? JSON.stringify({run: runId}) : '{}';
        const response = await request(port, {
          method: 'POST',
          pathname: '/api/diagnostics',
          headers: {'content-type': 'application/json', [TOKEN_HEADER]: token},
          body,
          timeoutMs: 15000
        });
        // A per-Run export needs a live engine backend; without one the console
        // answers 502 with an actionable message, which is the expected result
        // for an unconnected isolated bridge. The full package must succeed.
        if (runId) {
          if (response.status !== 200 && !(response.status === 502 && /引擎未运行|backend/.test(response.body))) {
            throw new Error(`run diagnostics export status ${response.status}: ${response.body.slice(0, 160)}`);
          }
          return {status: response.status};
        }
        if (response.status !== 200) throw new Error(`diagnostics export status ${response.status}: ${response.body.slice(0, 160)}`);
        return {status: 200};
      }
    },
    {
      name: 'cleanup-preview',
      async run({env}, roll) {
        const dbPath = path.join(env.root, 'data/bridge.db');
        const scope = roll > 0.66 ? 'all' : roll > 0.33 ? 'traces' : 'sessions';
        let result;
        try {
          result = await previewCleanup(dbPath, {scope, olderThanDays: 1 + Math.floor(roll * 30), vacuum: roll > 0.5});
        } catch (error) {
          // A supervisor that just started its engine can have created the
          // database file before the schema tables exist; the sessions scope
          // answers with an explicit error in that transient state.
          const message = String(error?.message || error);
          if (/缺少会话表|no such table|locked|busy/i.test(message)) return {expected: message.slice(0, 90)};
          throw error;
        }
        if (!result || typeof result !== 'object') throw new Error('previewCleanup returned no result');
        return {exists: result.exists, scope: result.scope, rowsToDelete: result.rowsToDelete ?? 0};
      }
    },
    {
      name: 'retention-prune',
      async run({env}, roll) {
        const dbPath = path.join(env.root, 'data/bridge.db');
        const result = await pruneDatabase(dbPath, {
          tracesDays: roll > 0.4 ? 7 : 0,
          sessionsDays: roll > 0.8 ? 30 : 0,
          softLimitMB: roll > 0.7 ? 0.01 : 0,
          check: false
        });
        if (!result || typeof result !== 'object') throw new Error('pruneDatabase returned no result');
        return {exists: result.exists, calls: result.calls, traces: result.traces};
      }
    },
    {
      name: 'start-execution',
      async run(context) {
        if (context.execution) return {already: true};
        const started = await createExecutionServer({port: 0, host: '127.0.0.1', home: context.env.home, log: () => {}});
        context.execution = started.server;
        return {port: started.port};
      }
    },
    {
      name: 'stop-execution',
      async run(context) {
        const server = context.execution;
        if (!server) return {stopped: false};
        context.execution = null;
        try {
          server.closeAllConnections?.();
        } catch {
          /* best effort */
        }
        await new Promise((resolve) => server.close(resolve));
        return {stopped: true};
      }
    }
  ];
}
