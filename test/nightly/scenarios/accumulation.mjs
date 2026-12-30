import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../../../lib/platform.js';
import {createExecutionServer} from '../../../control/execution-server.js';
import {createControlServer} from '../../../control/server.js';
import {createMockGateway, textReply} from '../../harness/mock-gateway.mjs';
import {modelHash, startRun} from '../../harness/connect-client.mjs';
import {prepareEngineData} from '../../harness/engine-runtime.mjs';
import {assert, databaseIntegrity, sleep, untestedCommon} from './helpers.mjs';

// F4 long-running accumulation (issue #62 batch 5): toggle real supervisor +
// engine sessions, the control server and the execution server repeatedly on
// one isolated installation, then compare process resources (children, open
// file descriptors, active resources), temp dumps, diagnostics files, memory
// and per-round timings after an idle period. Leaks or stragglers fail.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MB = 1024 * 1024;
const ROUNDS = 4;
const MODEL = {id: 'group/opus', name: 'Opus', context: 200000};
const API_KEY = 'test-key';
const TOKEN_HEADER = 'x-magpiebridge-token';

function request(port, {method = 'GET', pathname = '/', headers = {}, body, timeoutMs = 12000} = {}) {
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

async function waitPidGone(pid, timeoutMs = 5000) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      process.kill(pid, 0);
      await sleep(50);
    } catch {
      return true;
    }
  }
  return false;
}

async function waitForStatus(root, predicate, timeoutMs = 25000) {
  const started = Date.now();
  let status = null;
  while (Date.now() - started < timeoutMs) {
    try {
      status = JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8'));
      if (predicate(status)) return status;
    } catch {
      /* not written yet */
    }
    await sleep(50);
  }
  throw new Error(`status condition not reached: ${JSON.stringify(status)}`);
}

async function waitForModel(dbPath, hash, timeoutMs = 8000) {
  const sqlite = platform.current.sqlite3();
  if (!sqlite) {
    await sleep(2500);
    return;
  }
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const result = execFileSync(sqlite, ['-cmd', '.timeout 5000', '-json', dbPath, `SELECT model_hash FROM model_configs WHERE model_hash = '${hash}'`], {encoding: 'utf8', timeout: 8000});
      if (JSON.parse(result || '[]').length) return;
    } catch {
      /* busy */
    }
    await sleep(100);
  }
  throw new Error(`engine did not register model ${hash} within ${timeoutMs}ms`);
}

function supervisorEnv(env) {
  const childEnv = {...process.env, SHELL: '/bin/zsh', ZDOTDIR: '', GROK_HOME: ''};
  if (process.platform !== 'darwin') childEnv.HOME = env.home;
  return childEnv;
}

function descendantPids() {
  try {
    // ps itself shows up as a child of this process while it runs; exclude it.
    const output = execFileSync('ps', ['-eo', 'pid=,ppid=,comm='], {encoding: 'utf8', timeout: 10000});
    const children = new Map();
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const command = match[3].trim();
      if (/(^|\/)ps$/.test(command)) continue;
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    const found = [];
    const stack = [...(children.get(process.pid) || [])];
    while (stack.length) {
      const pid = stack.pop();
      found.push(pid);
      stack.push(...(children.get(pid) || []));
    }
    return found;
  } catch {
    return null;
  }
}

function openHandleCount(pid) {
  if (process.platform === 'linux') {
    try {
      return fs.readdirSync(`/proc/${pid}/fd`).length;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const output = execFileSync('lsof', ['-p', String(pid), '-n', '-P'], {encoding: 'utf8', timeout: 20000});
      return Math.max(0, output.trim().split('\n').length - 1);
    } catch {
      return null;
    }
  }
  return null;
}

function tempDumpCount() {
  try {
    return fs.readdirSync(os.tmpdir()).filter((name) => /^bidi-dump-.*\.bin$/.test(name)).length;
  } catch {
    return null;
  }
}

function directoryStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (current) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, {withFileTypes: true});
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* raced */
        }
      }
    }
  };
  walk(dir);
  return {files, bytes};
}

function resourceSample(root) {
  const active = process.getActiveResourcesInfo();
  return {
    descendants: descendantPids()?.length ?? null,
    descriptors: openHandleCount(process.pid),
    serverHandles: active.filter((name) => name === 'TCPServerWrap').length,
    activeResources: active.length,
    activeNames: active,
    rssMB: Math.round(process.memoryUsage().rss / MB),
    tempDumps: tempDumpCount(),
    diagnostics: directoryStats(path.join(root, 'data/diagnostics')),
    root: directoryStats(root)
  };
}

export default {
  id: 'accumulation',
  title: 'Repeated session / console / execution-service cycles: resources settle back after idle (F4)',
  async run() {
    const enginePackage = platform.enginePathFor(repoRoot);
    if (!fs.existsSync(enginePackage)) {
      return {status: 'skipped', error: `no engine binary at ${path.relative(repoRoot, enginePackage)}`};
    }
    // The control server resolves its root through platform.pathsFor(home);
    // build the isolated installation the same way so all three components
    // (supervisor, console, execution view) share one root.
    const savedEnv = {
      CURSOR_BRIDGE_HOME: process.env.CURSOR_BRIDGE_HOME,
      CURSOR_BRIDGE_ROOT: process.env.CURSOR_BRIDGE_ROOT,
      CURSOR_BRIDGE_SETTINGS: process.env.CURSOR_BRIDGE_SETTINGS,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA
    };
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete process.env[key];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-accum-'));
    if (process.platform === 'win32') {
      // pathsFor() reads APPDATA on Windows; point it into the temp home so
      // the scenario never writes the real %APPDATA% bridge root.
      process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
      process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
      fs.mkdirSync(process.env.APPDATA, {recursive: true});
      fs.mkdirSync(process.env.LOCALAPPDATA, {recursive: true});
    }
    const layout = platform.pathsFor(home);
    const root = layout.config;
    const settingsFile = path.join(home, 'settings.json');
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    fs.mkdirSync(layout.share, {recursive: true});
    fs.writeFileSync(settingsFile, JSON.stringify({editor: {fontSize: 17}}) + '\n');
    process.env.CURSOR_BRIDGE_HOME = home;
    process.env.CURSOR_BRIDGE_ROOT = root;
    process.env.CURSOR_BRIDGE_SETTINGS = settingsFile;
    const env = {
      home,
      root,
      settings: settingsFile,
      connection: path.join(root, 'connection.json'),
      cleanup: () => {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(home, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
      }
    };
    const gateway = await createMockGateway({models: [MODEL]});
    let gatewayClosed = false;
    const closeGateway = async () => {
      if (gatewayClosed) return;
      gatewayClosed = true;
      await gateway.close().catch(() => {});
    };
    for (let index = 0; index < ROUNDS; index += 1) gateway.pushResponse(textReply(`accum reply ${index + 1}`));
    const untested = [...untestedCommon];
    const rounds = [];
    let supervisor = null;
    try {
      fs.mkdirSync(env.root, {recursive: true});
      fs.writeFileSync(path.join(env.root, 'bridge-settings.json'), JSON.stringify({refreshSeconds: 5, runMode: 'default'}));
      const connection = {enabled: true, gateway: gateway.url, key: API_KEY, model: MODEL.id, models: [MODEL]};
      fs.writeFileSync(env.connection, JSON.stringify(connection));
      prepareEngineData({engineBin: enginePackage, dataDir: path.join(env.root, 'data'), env: process.env});
      const dbPath = path.join(env.root, 'data/bridge.db');
      const hash = modelHash({gateway: gateway.url, modelId: MODEL.id, apiKey: API_KEY});

      for (let index = 0; index < ROUNDS; index += 1) {
        const round = {round: index + 1};

        // --- real supervisor + engine session ---
        const connectStarted = Date.now();
        supervisor = spawn(process.execPath, [path.join(repoRoot, 'bridge.js'), 'supervise'], {
          cwd: repoRoot,
          env: supervisorEnv(env),
          stdio: 'ignore'
        });
        try {
          const status = await waitForStatus(env.root, (entry) => entry.state === 'connected' && entry.backend && entry.models === 1);
          round.connectMs = Date.now() - connectStarted;
          await waitForModel(dbPath, hash);
          const runStarted = Date.now();
          const outcome = await startRun({
            backend: status.backend,
            modelId: hash,
            conversationId: `accum-${index + 1}`,
            runId: `accum-${index + 1}-1`,
            messageId: `accum-${index + 1}-m`,
            text: `round ${index + 1}`,
            timeoutMs: 25000
          });
          round.runMs = Date.now() - runStarted;
          assert(outcome.text === `accum reply ${index + 1}`, `round ${index + 1} text: ${JSON.stringify(outcome.text)}`);

          const stopStarted = Date.now();
          supervisor.kill('SIGTERM');
          await waitExit(supervisor, 9000);
          if (isAlive(supervisor)) {
            supervisor.kill('SIGKILL');
            await waitExit(supervisor, 2000);
          }
          round.stopMs = Date.now() - stopStarted;
          const engineGone = await waitPidGone(status.pid, 6000);
          round.engineGone = engineGone;
          assert(engineGone, `engine pid ${status.pid} survived the round ${index + 1} stop`);
          round.enginePid = status.pid;
        } finally {
          if (isAlive(supervisor)) {
            try {
              supervisor.kill('SIGKILL');
            } catch {
              /* gone */
            }
          }
          supervisor = null;
        }

        // --- control server open / request / close ---
        const controlStarted = Date.now();
        const control = await createControlServer({repoRoot, port: 0, log: () => {}});
        try {
          const page = await request(control.port, {pathname: '/'});
          const token = /__BRIDGE_TOKEN__="([0-9a-f]+)"/.exec(page.body)?.[1];
          assert(token, 'control page missing token');
          const headers = {'content-type': 'application/json', [TOKEN_HEADER]: token};
          const settings = await request(control.port, {pathname: '/api/settings', headers});
          assert(settings.status === 200, `GET /api/settings status ${settings.status}`);
          const diagnostics = await request(control.port, {method: 'POST', pathname: '/api/diagnostics', headers, body: '{}', timeoutMs: 20000});
          assert(diagnostics.status === 200, `POST /api/diagnostics status ${diagnostics.status}: ${diagnostics.body.slice(0, 120)}`);
        } finally {
          control.server.closeAllConnections?.();
          await new Promise((resolve) => control.server.close(resolve));
        }
        round.controlMs = Date.now() - controlStarted;

        // --- execution server open / request / close ---
        const executionStarted = Date.now();
        const execution = await createExecutionServer({port: 0, host: '127.0.0.1', home: env.home, log: () => {}});
        try {
          const headers = {[TOKEN_HEADER]: execution.token};
          const state = await request(execution.port, {pathname: '/api/execution/state', headers, timeoutMs: 15000});
          assert(state.status === 200, `GET /api/execution/state status ${state.status}: ${state.body.slice(0, 120)}`);
          const settings = await request(execution.port, {pathname: '/api/execution/settings', headers});
          assert(settings.status === 200, `GET /api/execution/settings status ${settings.status}`);
        } finally {
          execution.server.closeAllConnections?.();
          await new Promise((resolve) => execution.server.close(resolve));
        }
        round.executionMs = Date.now() - executionStarted;

        await sleep(400);
        round.sample = resourceSample(env.root);
        rounds.push(round);
      }

      // Idle period: close the mock gateway too, then everything must settle
      // back to the first round baseline.
      await closeGateway();
      await sleep(1500);
      const idle = resourceSample(env.root);
      const first = rounds[0].sample;
      const last = rounds[rounds.length - 1];
      const checks = [];
      const check = (name, ok, detail) => {
        checks.push({name, ok: Boolean(ok), detail});
        assert(ok, `F4 ${name}: ${detail}`);
      };
      check('no-child-processes-after-idle', idle.descendants === null ? true : idle.descendants === 0, `descendants=${idle.descendants}`);
      if (idle.descriptors !== null && first.descriptors !== null) {
        check('descriptors-settle', idle.descriptors <= first.descriptors + 8, `first=${first.descriptors} idle=${idle.descriptors}`);
      } else {
        untested.push('Open descriptor count unavailable (lsof / /proc missing).');
      }
      check('active-resources-settle', idle.activeResources <= first.activeResources + 4, `first=${first.activeResources} idle=${idle.activeResources}`);
      check('server-handles-released', idle.serverHandles === 0, `serverHandles=${idle.serverHandles} active=${JSON.stringify(idle.activeNames)}`);
      if (idle.tempDumps !== null) {
        check('temp-dumps-bounded', idle.tempDumps <= 20, `tempDumps=${idle.tempDumps}`);
      }
      check('diagnostics-per-round', idle.diagnostics.files === ROUNDS, `files=${idle.diagnostics.files} expected=${ROUNDS}`);
      check('rss-bounded', idle.rssMB <= first.rssMB + 100, `first=${first.rssMB}MB idle=${idle.rssMB}MB`);
      check('run-not-slower', last.runMs <= rounds[0].runMs * 4 + 2000, `first=${rounds[0].runMs}ms last=${last.runMs}ms`);
      check('connect-not-slower', last.connectMs <= rounds[0].connectMs * 4 + 3000, `first=${rounds[0].connectMs}ms last=${last.connectMs}ms`);
      check('stop-not-slower', last.stopMs <= rounds[0].stopMs * 4 + 3000, `first=${rounds[0].stopMs}ms last=${last.stopMs}ms`);
      // A graceful SIGTERM stop costs one supervisor poll (2 s) plus engine
      // exit; a referenced grace timer used to add the full 12 s.
      check('stop-graceful-bounded', rounds.every((round) => round.stopMs < 6000), `stopMs=${rounds.map((round) => round.stopMs).join(',')}`);
      const integrity = databaseIntegrity(dbPath);
      check('database-integrity', integrity.quick[0] === 'ok' && integrity.foreignKeyViolations.length === 0, JSON.stringify(integrity));

      return {
        status: 'pass',
        samples: [{name: 'accumulation', rounds, idle, checks}],
        untested
      };
    } finally {
      if (isAlive(supervisor)) {
        try {
          supervisor.kill('SIGKILL');
        } catch {
          /* gone */
        }
      }
      await closeGateway();
      env.cleanup();
    }
  }
};
