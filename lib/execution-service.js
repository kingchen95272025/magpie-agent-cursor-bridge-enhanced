import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, execFile} from 'node:child_process';
import {atomic} from './settings.js';
import platform from './platform.js';
import {read as readBridgeSettings, write as writeBridgeSettings} from './bridge-settings.js';

// Bridge-supervised lifecycle for the standalone 执行过程（实时） service.
//
// The console only records the user's intent (`executionService: on|off` in
// bridge-settings.json) and waits for the state file published here. The
// bridge supervisor (bridge.js supervise) owns the child process:
//   - starts control/execution-server.js on the saved port when intent is on;
//   - restores it automatically after a crash (exponential backoff);
//   - restarts it when the port setting changes;
//   - stops it when intent turns off or when the bridge itself stops.
// State lives in <config>/execution-service.json and child output appends to
// <config>/execution-service.log.

export const EXECUTION_STATE_FILE = 'execution-service.json';
export const EXECUTION_LOG_FILE = 'execution-service.log';
export const EXECUTION_DEFAULT_PORT = 3590;

const START_GRACE_MS = 3000;
const RESTART_BACKOFF_MS = 1000;
const RESTART_MAX_BACKOFF_MS = 30000;
const STOP_GRACE_MS = 2500;
const UNHEALTHY_LIMIT = 3;

export function validExecutionPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

export function executionPortFor(settings = {}) {
  return validExecutionPort(settings?.executionPort) || EXECUTION_DEFAULT_PORT;
}

export function executionServiceDesired(settings = {}) {
  return settings?.executionService === 'on' ? 'on' : 'off';
}

export function readExecutionServiceState(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, EXECUTION_STATE_FILE), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function writeExecutionServiceState(root, state) {
  try {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    atomic(path.join(root, EXECUTION_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
  } catch { /* state publishing must never break the supervisor */ }
}

export function setExecutionServiceDesired(root, value) {
  const saved = readBridgeSettings(root);
  return writeBridgeSettings(root, {...saved, executionService: value === 'on' ? 'on' : 'off'});
}

function defaultAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function defaultCommandOf(pid) {
  return new Promise((resolve) => {
    const probe = platform.current.processCommand(pid);
    if (!probe) { resolve(''); return; }
    execFile(probe.command, probe.args, {timeout: 5000, windowsHide: true}, (error, stdout) => {
      resolve(error ? '' : String(stdout || '').trim());
    });
  });
}

async function defaultProbe(port, timeoutMs = 800) {
  try {
    const response = await fetch(`http://127.0.0.1:${Number(port)}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error'
    });
    if (!response.ok) return false;
    const data = await response.json().catch(() => null);
    return data?.ok === true;
  } catch {
    return false;
  }
}

function tailText(file, maxChars = 400) {
  try {
    return fs.readFileSync(file, 'utf8').slice(-maxChars).trim();
  } catch {
    return '';
  }
}

export function createExecutionServiceManager({
  root,
  home = process.env.CURSOR_BRIDGE_HOME || os.homedir(),
  scriptPath,
  spawnService = null,
  isAlive = defaultAlive,
  commandOf = defaultCommandOf,
  kill = (pid, signal) => process.kill(pid, signal),
  probe = defaultProbe,
  log = () => {},
  errorLog = () => {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  restartBackoffMs = RESTART_BACKOFF_MS,
  restartMaxBackoffMs = RESTART_MAX_BACKOFF_MS,
  unhealthyLimit = UNHEALTHY_LIMIT,
  manageExit = false
} = {}) {
  let stopped = false;
  let desired = 'off';
  let targetPort = EXECUTION_DEFAULT_PORT;
  let managedPid = null;
  let managedPort = null;
  let startedAt = 0;
  let restarts = 0;
  let failures = 0;
  let nextStartAt = 0;
  let lastError = '';
  let unhealthy = 0;
  let published = '';
  let running = false;
  let queued = null;
  let chain = Promise.resolve();

  function backoffDelay() {
    const attempt = Math.max(0, failures - 1);
    return Math.min(restartMaxBackoffMs, restartBackoffMs * 2 ** attempt);
  }

  function stateSnapshot() {
    return {
      managedBy: 'bridge-supervisor',
      desired,
      running: desired === 'on' && Boolean(managedPid) && isAlive(managedPid),
      pid: managedPid || null,
      port: targetPort,
      url: `http://127.0.0.1:${targetPort}/`,
      restarts,
      lastError,
      updatedAt: new Date(now()).toISOString()
    };
  }

  function publishState() {
    const state = stateSnapshot();
    const signature = JSON.stringify({...state, updatedAt: ''});
    if (signature === published) return;
    published = signature;
    writeExecutionServiceState(root, state);
  }

  function defaultSpawn({port}) {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    const logFile = path.join(root, EXECUTION_LOG_FILE);
    let fd = null;
    try {
      fd = fs.openSync(logFile, 'a', 0o600);
      fs.writeSync(fd, `\n[${new Date().toISOString()}] bridge supervisor starting execution service on port ${port}\n`);
      const child = spawn(process.execPath, [scriptPath, '--port', String(port)], {
        cwd: path.dirname(scriptPath),
        env: {...process.env, CURSOR_BRIDGE_HOME: home},
        stdio: ['ignore', fd, fd],
        windowsHide: true
      });
      child.on('error', (error) => errorLog(`execution service spawn error: ${error?.message || error}`));
      child.unref();
      return child;
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
  }

  const startProcess = spawnService || defaultSpawn;

  function noteUnexpectedExit(reason) {
    const tail = tailText(path.join(root, EXECUTION_LOG_FILE));
    lastError = /EADDRINUSE/.test(tail)
      ? `端口 ${targetPort} 已被其他程序占用，正在重试`
      : (reason || '执行服务进程已退出，正在自动重启');
    errorLog(`execution service ${lastError}; restart #${Math.max(1, restarts)} in ${backoffDelay()}ms`);
  }

  function attachExit(child) {
    child?.once?.('exit', () => {
      if (!child?.pid || managedPid !== child.pid) return;
      managedPid = null;
      managedPort = null;
      startedAt = 0;
      unhealthy = 0;
      failures += 1;
      restarts += 1;
      noteUnexpectedExit();
      nextStartAt = now() + backoffDelay();
      publishState();
    });
  }

  async function adoptExisting() {
    if (managedPid) return;
    const state = readExecutionServiceState(root);
    if (!state || Number(state.port) !== targetPort) return;
    const pid = Number(state.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) return;
    if (!(await commandOf(pid)).includes('execution-server')) return;
    managedPid = pid;
    managedPort = targetPort;
    startedAt = now();
    restarts = Math.max(restarts, Number(state.restarts) || 0);
    log(`execution service adopted (pid=${pid}, port=${targetPort})`);
  }

  async function terminateManaged() {
    const pid = managedPid;
    managedPid = null;
    managedPort = null;
    startedAt = 0;
    unhealthy = 0;
    if (!pid) return;
    try { kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    const until = now() + STOP_GRACE_MS;
    while (isAlive(pid) && now() < until) await sleep(100);
    if (isAlive(pid)) {
      try { kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      await sleep(150);
    }
  }

  async function reconcileOnce() {
    if (stopped) return;
    if (desired !== 'on') {
      if (managedPid) {
        await terminateManaged();
        log('execution service stopped');
      }
      failures = 0;
      restarts = 0;
      nextStartAt = 0;
      lastError = '';
      unhealthy = 0;
      publishState();
      return;
    }
    if (!managedPid) await adoptExisting();
    if (managedPid) {
      if (Number(managedPort) !== targetPort) {
        log(`execution service port changed ${managedPort} -> ${targetPort}; restarting`);
        await terminateManaged();
        failures = 0;
        nextStartAt = 0;
        lastError = '';
      } else if (!isAlive(managedPid)) {
        managedPid = null;
        managedPort = null;
        startedAt = 0;
        unhealthy = 0;
        failures += 1;
        restarts += 1;
        noteUnexpectedExit('执行服务进程已退出，正在自动重启');
        nextStartAt = now() + backoffDelay();
      } else if (now() - startedAt > START_GRACE_MS) {
        if (await probe(targetPort, 700)) {
          unhealthy = 0;
          failures = 0;
          lastError = '';
        } else {
          unhealthy += 1;
          lastError = `执行服务健康检查失败（${unhealthy}/${unhealthyLimit}）`;
          if (unhealthy >= unhealthyLimit) {
            errorLog(`execution service unhealthy ${unhealthy} times; restarting`);
            await terminateManaged();
            failures += 1;
            restarts += 1;
            nextStartAt = now() + backoffDelay();
            lastError = '执行服务无响应，正在自动重启';
          }
        }
      }
    }
    if (desired === 'on' && !managedPid && now() >= nextStartAt) {
      try {
        const child = startProcess({port: targetPort});
        const pid = Number(child?.pid);
        if (!Number.isInteger(pid) || pid <= 0) throw new Error('未能创建执行服务进程');
        managedPid = pid;
        managedPort = targetPort;
        startedAt = now();
        unhealthy = 0;
        attachExit(child);
        log(`execution service started (pid=${pid}, port=${targetPort}${restarts ? `, restart #${restarts}` : ''})`);
      } catch (error) {
        failures += 1;
        lastError = `启动执行服务失败：${error?.message || error}`;
        nextStartAt = now() + backoffDelay();
        errorLog(lastError);
      }
    }
    publishState();
  }

  // Serialise passes: the supervisor calls this on every loop tick while a
  // pass may still be probing; only the newest settings are kept queued.
  function reconcile(settings) {
    queued = settings || {};
    if (running) return chain;
    running = true;
    chain = (async () => {
      try {
        while (queued) {
          const current = queued;
          queued = null;
          desired = executionServiceDesired(current);
          targetPort = executionPortFor(current);
          await reconcileOnce();
        }
      } catch (error) {
        errorLog(`execution service reconcile failed: ${error?.message || error}`);
      } finally {
        running = false;
      }
    })();
    return chain;
  }

  async function shutdown() {
    stopped = true;
    queued = null;
    if (managedPid) {
      log('stopping execution service (bridge supervisor shutdown)');
      await terminateManaged();
    }
    // Keep the desired intent in state so the next supervisor start brings the
    // service back when the user had it enabled.
    publishState();
  }

  if (manageExit) {
    process.once('exit', () => {
      if (!managedPid) return;
      try { kill(managedPid, 'SIGTERM'); } catch { /* exiting */ }
    });
  }

  return {reconcile, shutdown, readState: () => readExecutionServiceState(root)};
}

// Status used by the console: joins the published supervisor state with a live
// health probe and the saved intent/port.
export async function readExecutionServiceStatus({root, settings = null, probe = defaultProbe, alive = defaultAlive} = {}) {
  const config = settings || readBridgeSettings(root);
  const desired = executionServiceDesired(config);
  const port = executionPortFor(config);
  const state = readExecutionServiceState(root);
  const healthy = await probe(port);
  const statePid = Number(state?.pid);
  const isManaged = healthy
    && state?.managedBy === 'bridge-supervisor'
    && Number(state?.port) === port
    && Number.isInteger(statePid) && statePid > 0
    && Boolean(state?.running)
    && alive(statePid);
  return {
    ok: true,
    running: healthy,
    managed: isManaged,
    pid: isManaged ? statePid : null,
    port,
    url: `http://127.0.0.1:${port}/`,
    desired,
    restarts: Number(state?.restarts) || 0,
    lastError: typeof state?.lastError === 'string' ? state.lastError : ''
  };
}
