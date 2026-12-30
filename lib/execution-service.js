import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, execFile} from 'node:child_process';
import {atomic} from './settings.js';
import platform, {localNetworkUrls} from './platform.js';
import {read as readBridgeSettings, patch as patchBridgeSettings} from './bridge-settings.js';
import {trimLogFile} from './capacity.js';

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
  return patchBridgeSettings(root, (current) => ({...current, executionService: value === 'on' ? 'on' : 'off'}));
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

function execText(command, args, {timeout = 4000} = {}) {
  return new Promise((resolve) => {
    execFile(command, args, {encoding: 'utf8', timeout, maxBuffer: 512 * 1024, windowsHide: true}, (error, stdout) => {
      resolve(error ? '' : String(stdout || '').trim());
    });
  });
}

// Best-effort listener lookup for the execution port. The service reports its
// own pid on /healthz; this covers an older or externally started process that
// does not, so stop/restart can still target the right pid.
export async function findPortPid(port, {plat = platform.platform, environment = process.env} = {}) {
  const value = Number(port);
  if (!Number.isInteger(value) || value <= 0) return null;
  if (plat === 'win32') {
    const netstat = platform.findExecutable(['netstat.exe', 'netstat'], {plat, environment});
    if (!netstat) return null;
    const output = await execText(netstat, ['-ano', '-p', 'tcp']);
    for (const line of output.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5 || !/^TCP$/i.test(parts[0]) || !/LISTENING/i.test(parts[3])) continue;
      if (!parts[1].endsWith(`:${value}`)) continue;
      const pid = Number(parts[4]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    return null;
  }
  const lsof = platform.findExecutable(['/usr/sbin/lsof', '/usr/bin/lsof', 'lsof'], {plat, environment});
  if (lsof) {
    const output = await execText(lsof, ['-nP', `-iTCP:${value}`, '-sTCP:LISTEN', '-t']);
    const pid = Number(output.split(/\s+/).find((item) => /^\d+$/.test(item)));
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  if (plat === 'linux') {
    const ss = platform.findExecutable(['ss'], {plat, environment});
    if (ss) {
      const output = await execText(ss, ['-ltnp', `sport = :${value}`]);
      const match = /pid=(\d+)/.exec(output);
      if (match) return Number(match[1]);
    }
  }
  return null;
}

export async function probeExecutionServiceHealth(port, timeoutMs = 800) {
  try {
    const response = await fetch(`http://127.0.0.1:${Number(port)}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error'
    });
    if (!response.ok) return {ok: false, pid: null};
    const data = await response.json().catch(() => null);
    const pid = Number(data?.pid);
    return {
      ok: data?.ok === true,
      pid: Number.isInteger(pid) && pid > 0 ? pid : null
    };
  } catch {
    return {ok: false, pid: null};
  }
}

async function defaultProbe(port, timeoutMs = 800) {
  return (await probeExecutionServiceHealth(port, timeoutMs)).ok;
}

async function defaultServicePid(port) {
  const health = await probeExecutionServiceHealth(port, 600);
  if (health.ok && health.pid) return health.pid;
  return findPortPid(port);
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
  servicePid = defaultServicePid,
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
      let logLimitMB = 4;
      try { logLimitMB = Number(readBridgeSettings(root).logsMaxMB) || 4; } catch { /* defaults */ }
      trimLogFile(logFile, logLimitMB * 1024 * 1024);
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
    if (state && Number(state.port) === targetPort) {
      const pid = Number(state.pid);
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid) && (await commandOf(pid)).includes('execution-server')) {
        managedPid = pid;
        managedPort = targetPort;
        startedAt = now();
        restarts = Math.max(restarts, Number(state.restarts) || 0);
        log(`execution service adopted (pid=${pid}, port=${targetPort})`);
        return;
      }
    }
    // An older / manually started execution server may not be recorded in the
    // state file yet; adopt the live listener so the supervisor can stop or
    // replace it instead of racing it with EADDRINUSE.
    try {
      const livePid = Number(await servicePid(targetPort));
      if (Number.isInteger(livePid) && livePid > 0 && isAlive(livePid) && (await commandOf(livePid)).includes('execution-server')) {
        managedPid = livePid;
        managedPort = targetPort;
        startedAt = now();
        restarts = Math.max(restarts, Number(state?.restarts) || 0);
        log(`execution service adopted live listener (pid=${livePid}, port=${targetPort})`);
      }
    } catch { /* adoption is best effort */ }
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
  // `active` is false while the bridge is disconnected (plugin disabled or
  // removed, stopped): the managed service stops, the saved intent in
  // bridge-settings stays on and it starts again when the connection returns
  // (issue #52 — a running service kept Cursor's Agent Host daemon alive with
  // the dead bridge proxy).
  function reconcile(settings, {active = true} = {}) {
    queued = {settings: settings || {}, active: active !== false};
    if (running) return chain;
    running = true;
    chain = (async () => {
      try {
        while (queued) {
          const current = queued;
          queued = null;
          desired = current.active ? executionServiceDesired(current.settings) : 'off';
          targetPort = executionPortFor(current.settings);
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
export async function readExecutionServiceStatus({root, settings = null, probe = defaultProbe, alive = defaultAlive, servicePid = defaultServicePid} = {}) {
  const config = settings || readBridgeSettings(root);
  const desired = executionServiceDesired(config);
  const port = executionPortFor(config);
  const state = readExecutionServiceState(root);
  let healthy = false;
  let healthPid = null;
  if (probe === defaultProbe) {
    const health = await probeExecutionServiceHealth(port);
    healthy = health.ok;
    healthPid = health.pid;
  } else {
    healthy = Boolean(await probe(port));
  }
  const statePid = Number(state?.pid);
  const isManaged = healthy
    && state?.managedBy === 'bridge-supervisor'
    && Number(state?.port) === port
    && Number.isInteger(statePid) && statePid > 0
    && Boolean(state?.running)
    && alive(statePid);
  let pid = isManaged ? statePid : null;
  if (healthy && !isManaged) {
    pid = healthPid;
    if (!pid) {
      try {
        const found = Number(await servicePid(port));
        if (Number.isInteger(found) && found > 0) pid = found;
      } catch { /* pid lookup is best effort */ }
    }
  }
  return {
    ok: true,
    running: healthy,
    managed: isManaged,
    pid,
    port,
    url: `http://127.0.0.1:${port}/`,
    lanUrls: localNetworkUrls(port),
    desired,
    restarts: Number(state?.restarts) || 0,
    lastError: typeof state?.lastError === 'string' ? state.lastError : ''
  };
}
