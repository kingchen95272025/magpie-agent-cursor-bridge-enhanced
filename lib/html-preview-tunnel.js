import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {atomic} from './settings.js';
import {trimLogFile} from './capacity.js';
import {
  read as readBridgeSettings,
  patch as patchBridgeSettings,
  validExecutionHostname,
  validHtmlPreviewTunnelName,
  HTML_PREVIEW_DEFAULT_PORT
} from './bridge-settings.js';
import {findCloudflaredExecutable, validTunnelToken} from './execution-tunnel.js';

// Bridge-supervised Cloudflare named tunnel for the remote HTML preview
// service (control/html-preview.js). It mirrors lib/execution-tunnel.js in
// shape but only supports the fixed-domain token provider: the preview
// server is a loopback static server hosted by the execution service, and
// this tunnel publishes it on `htmlPreviewHostname` (Cloudflare dashboard →
// tunnel → Public Hostname → http://127.0.0.1:<htmlPreviewPort>).
//
// Separate state/log/token files keep it independent from the execution
// tunnel: writing the captured URL back into `executionRemoteUrl` would break
// the remote control page's Host whitelist, and sharing the token file would
// restart the wrong cloudflared on edits. The token lives in a 0600 file and
// is handed to cloudflared via TUNNEL_TOKEN_FILE (never argv/settings JSON).

export const HTML_PREVIEW_TUNNEL_STATE_FILE = 'html-preview-tunnel.json';
export const HTML_PREVIEW_TUNNEL_LOG_FILE = 'html-preview-tunnel.log';
export const HTML_PREVIEW_TUNNEL_TOKEN_FILE = 'html-preview-tunnel.token';
export const HTML_PREVIEW_TOKEN_ENV = 'TUNNEL_TOKEN_FILE';

const START_BACKOFF_MS = 1000;
const START_MAX_BACKOFF_MS = 30000;
const START_GRACE_MS = 8000;
const STOP_GRACE_MS = 2500;

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function tailText(buffer) {
  return String(buffer || '').slice(-240).trim().split(/\r?\n/).pop() || '';
}

export function htmlPreviewTunnelTokenFile(root) {
  return path.join(root, HTML_PREVIEW_TUNNEL_TOKEN_FILE);
}

export function hasHtmlPreviewTunnelToken(root) {
  try {
    return fs.statSync(htmlPreviewTunnelTokenFile(root)).size > 0;
  } catch {
    return false;
  }
}

export function readHtmlPreviewTunnelToken(root) {
  try {
    return validTunnelToken(fs.readFileSync(htmlPreviewTunnelTokenFile(root), 'utf8'));
  } catch {
    return '';
  }
}

export function writeHtmlPreviewTunnelToken(root, value) {
  const token = validTunnelToken(value);
  if (!token) throw new Error('命名隧道 Token 格式无效（应为 cloudflared 生成的 Token）');
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  atomic(htmlPreviewTunnelTokenFile(root), `${token}\n`);
  try { fs.chmodSync(htmlPreviewTunnelTokenFile(root), 0o600); } catch { /* Windows */ }
  return true;
}

export function clearHtmlPreviewTunnelToken(root) {
  try { fs.rmSync(htmlPreviewTunnelTokenFile(root), {force: true}); } catch { /* best effort */ }
}

export function readHtmlPreviewTunnelState(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, HTML_PREVIEW_TUNNEL_STATE_FILE), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function writeHtmlPreviewTunnelState(root, state) {
  try {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    atomic(path.join(root, HTML_PREVIEW_TUNNEL_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
  } catch { /* state publishing must never break the supervisor */ }
}

// Console / execution-service view: joins the published supervisor state with
// the saved intent and whether the tunnel token exists (the token itself is
// never returned).
export function readHtmlPreviewTunnelStatus({root, settings = null} = {}) {
  const config = settings || readBridgeSettings(root);
  const state = readHtmlPreviewTunnelState(root) || {};
  const desired = config.htmlPreviewTunnel === 'on' ? 'on' : 'off';
  const savedStatus = typeof state.status === 'string' ? state.status : '';
  const port = Number(config.htmlPreviewPort);
  return {
    ok: true,
    desired,
    status: savedStatus || (desired === 'on' ? 'starting' : 'stopped'),
    tunnelName: config.htmlPreviewTunnelName || '',
    hostname: config.htmlPreviewHostname || '',
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : HTML_PREVIEW_DEFAULT_PORT,
    url: typeof state.url === 'string' ? state.url : '',
    pid: Number.isInteger(Number(state.pid)) && Number(state.pid) > 0 ? Number(state.pid) : null,
    restarts: Number(state.restarts) || 0,
    retryAt: typeof state.retryAt === 'string' ? state.retryAt : '',
    lastError: typeof state.lastError === 'string' ? state.lastError : '',
    tokenSet: hasHtmlPreviewTunnelToken(root),
    updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : ''
  };
}

export function setHtmlPreviewTunnelDesired(root, value) {
  const next = value === 'on' ? 'on' : 'off';
  return patchBridgeSettings(root, (current) => ({...current, htmlPreviewTunnel: next}));
}

function defaultAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function createHtmlPreviewTunnelManager({
  root,
  home = process.env.CURSOR_BRIDGE_HOME || os.homedir(),
  spawnTunnel = null,
  findBinary = (settings) => findCloudflaredExecutable({root, settings, environment: process.env, home}),
  kill = (pid, signal) => process.kill(pid, signal),
  isAlive = defaultAlive,
  log = () => {},
  errorLog = () => {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  restartBackoffMs = START_BACKOFF_MS,
  restartMaxBackoffMs = START_MAX_BACKOFF_MS,
  startGraceMs = START_GRACE_MS,
  manageExit = false
} = {}) {
  let stopped = false;
  let desired = 'off';
  let tunnelName = '';
  let hostname = '';
  let managedPid = null;
  let managedChild = null;
  let spawnLogFd = null;
  let signature = '';
  let status = 'stopped';
  let url = '';
  let lastError = '';
  let restarts = 0;
  let failures = 0;
  let nextStartAt = 0;
  let startedAt = 0;
  let outputBuffer = '';
  let published = '';
  let queueRunning = false;
  let queued = null;
  let chain = Promise.resolve();
  let lastSettings = null;

  function backoffDelay() {
    const attempt = Math.max(0, failures - 1);
    return Math.min(restartMaxBackoffMs, restartBackoffMs * 2 ** attempt);
  }

  function stateSnapshot() {
    const retryPending = !managedPid && status === 'error' && nextStartAt > now();
    return {
      managedBy: 'bridge-supervisor',
      desired,
      tunnelName,
      hostname,
      status,
      pid: managedPid && isAlive(managedPid) ? managedPid : null,
      url: url || '',
      restarts,
      retryAt: retryPending ? new Date(nextStartAt).toISOString() : '',
      lastError: lastError || '',
      updatedAt: new Date(now()).toISOString()
    };
  }

  function publishState() {
    const state = stateSnapshot();
    const key = JSON.stringify({...state, updatedAt: ''});
    if (key === published) return;
    published = key;
    writeHtmlPreviewTunnelState(root, state);
  }

  function closeSpawnLog() {
    if (spawnLogFd !== null) {
      try { fs.closeSync(spawnLogFd); } catch { /* ignore */ }
      spawnLogFd = null;
    }
  }

  function defaultSpawn(spec) {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    const logFile = path.join(root, HTML_PREVIEW_TUNNEL_LOG_FILE);
    let logLimitMB = 4;
    try { logLimitMB = Number(readBridgeSettings(root).logsMaxMB) || 4; } catch { /* defaults */ }
    trimLogFile(logFile, logLimitMB * 1024 * 1024);
    const fd = fs.openSync(logFile, 'a', 0o600);
    try {
      fs.writeSync(fd, `\n[${new Date().toISOString()}] bridge supervisor starting html preview tunnel (${spec.tunnelName})\n`);
    } catch { /* ignore */ }
    const baseEnv = {...process.env};
    // The parent environment's TUNNEL_TOKEN(_FILE) would override the tunnel
    // token we pass explicitly (cloudflared prefers the env token).
    delete baseEnv.TUNNEL_TOKEN;
    delete baseEnv.TUNNEL_TOKEN_FILE;
    let child;
    try {
      child = spawn(spec.binary, spec.args, {
        cwd: spec.cwd,
        env: {...baseEnv, ...spec.env},
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (error) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      throw error;
    }
    spawnLogFd = fd;
    child.on('error', (error) => {
      errorLog(`html preview tunnel spawn error: ${error?.message || error}`);
      if (!child.pid) closeSpawnLog();
    });
    try { child.unref(); } catch { /* ignore */ }
    return child;
  }

  const launch = spawnTunnel || defaultSpawn;

  function handleOutput(chunk) {
    const text = String(chunk || '');
    if (!text) return;
    try { if (spawnLogFd !== null) fs.writeSync(spawnLogFd, text); } catch { /* ignore */ }
    outputBuffer = (outputBuffer + text).slice(-4000);
    if (status === 'starting' && /Registered tunnel connection/i.test(text)) {
      status = 'running';
      publishState();
    }
  }

  function attachOutput(child) {
    const consume = (chunk) => handleOutput(chunk);
    child?.stdout?.on?.('data', consume);
    child?.stderr?.on?.('data', consume);
  }

  function attachExit(child) {
    child?.once?.('exit', () => {
      if (!child?.pid || managedPid !== child.pid) return;
      managedPid = null;
      managedChild = null;
      startedAt = 0;
      signature = '';
      closeSpawnLog();
      failures += 1;
      restarts += 1;
      url = '';
      status = 'error';
      const tail = tailText(outputBuffer);
      lastError = tail ? `隧道进程已退出：${tail}` : '隧道进程已退出，正在自动重启';
      nextStartAt = now() + backoffDelay();
      errorLog(`html preview tunnel ${lastError}; restart #${restarts} in ${backoffDelay()}ms`);
      publishState();
    });
  }

  async function terminateManaged() {
    const pid = managedPid;
    const child = managedChild;
    managedPid = null;
    managedChild = null;
    startedAt = 0;
    closeSpawnLog();
    if (child) child.removeAllListeners?.('exit');
    if (!pid) return;
    try { kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    const until = now() + STOP_GRACE_MS;
    while (isAlive(pid) && now() < until) await sleep(100);
    if (isAlive(pid)) {
      try { kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      await sleep(150);
    }
  }

  async function stopWithCleanup(nextStatus, message = '') {
    await terminateManaged();
    url = '';
    signature = '';
    failures = 0;
    nextStartAt = 0;
    status = nextStatus;
    lastError = message;
    publishState();
  }

  function requirementProblem(settings, binary) {
    const name = String(settings.htmlPreviewTunnelName || '').trim();
    if (!name) return '请填写隧道名（例如 tunnel-html）';
    if (!validHtmlPreviewTunnelName(name)) return '隧道名格式无效（字母、数字、连字符、下划线，最长 64 字符）';
    if (!validExecutionHostname(settings.htmlPreviewHostname || '')) return '固定域名格式无效（示例：preview.example.com）';
    if (!readHtmlPreviewTunnelToken(root)) return '未设置远程 HTML 预览隧道 Token，无法启动隧道';
    if (!binary.available) return '未找到 cloudflared，请先安装';
    return '';
  }

  function buildSpec(settings, binary) {
    return {
      binary: binary.path,
      args: ['tunnel', '--no-autoupdate', 'run'],
      env: {[HTML_PREVIEW_TOKEN_ENV]: htmlPreviewTunnelTokenFile(root)},
      cwd: root,
      tunnelName
    };
  }

  function tunnelSignature(binary, tokenHash) {
    return JSON.stringify({
      tunnelName,
      hostname,
      tokenHash,
      binary: binary.path
    });
  }

  async function reconcileOnce(settings) {
    if (stopped) return;
    tunnelName = String(settings.htmlPreviewTunnelName || '').trim();
    hostname = String(settings.htmlPreviewHostname || '').trim().toLowerCase();
    try {
      const logLimit = Math.max(1, Number(settings.logsMaxMB) || 4) * 1024 * 1024;
      trimLogFile(path.join(root, HTML_PREVIEW_TUNNEL_LOG_FILE), logLimit);
    } catch { /* trimming is best effort */ }

    if (desired !== 'on') {
      if (managedPid) log('html preview tunnel stopped');
      await stopWithCleanup('stopped', '');
      restarts = 0;
      publishState();
      return;
    }

    const binary = findBinary(settings);
    const problem = requirementProblem(settings, binary);
    if (problem) {
      if (managedPid) log(`html preview tunnel stopping: ${problem}`);
      await stopWithCleanup('error', problem);
      return;
    }

    const tokenHash = sha256Hex(readHtmlPreviewTunnelToken(root));
    const wantedSignature = tunnelSignature(binary, tokenHash);
    if (managedPid && (!isAlive(managedPid) || signature !== wantedSignature)) {
      const configChanged = signature !== wantedSignature;
      log(`html preview tunnel restarting (${configChanged ? 'configuration changed' : 'process gone'})`);
      await terminateManaged();
      failures = 0;
      nextStartAt = 0;
      signature = '';
    }

    if (managedPid) {
      if (now() - startedAt > startGraceMs) {
        // Only a child that survived the grace window resets the crash
        // backoff; otherwise an immediately crashing cloudflared would be
        // restarted every second forever.
        failures = 0;
        if (status === 'starting') status = 'running';
      }
      publishState();
      return;
    }
    if (stopped) return;

    if (now() < nextStartAt) {
      publishState();
      return;
    }

    try {
      const spec = buildSpec(settings, binary);
      outputBuffer = '';
      const child = await launch(spec);
      const pid = Number(child?.pid);
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('未能创建 cloudflared 进程');
      if (stopped) {
        try { kill(pid, 'SIGTERM'); } catch { /* already gone */ }
        return;
      }
      managedPid = pid;
      managedChild = child;
      startedAt = now();
      signature = wantedSignature;
      lastError = '';
      status = 'starting';
      url = `https://${hostname}`;
      attachOutput(child);
      attachExit(child);
      log(`html preview tunnel started (${tunnelName}, pid=${pid}, ${hostname}${restarts ? `, restart #${restarts}` : ''})`);
    } catch (error) {
      failures += 1;
      lastError = `启动隧道失败：${error?.message || error}`;
      nextStartAt = now() + backoffDelay();
      status = 'error';
      errorLog(lastError);
    }
    publishState();
  }

  // Serialise passes like the execution tunnel: the supervisor calls reconcile
  // on every loop tick while a pass may still be running; only the newest
  // settings are kept. `active` is false while the bridge is disconnected:
  // the tunnel stops (the execution service stops too) and the saved intent
  // brings it back on reconnect.
  function reconcile(settings, {active = true} = {}) {
    lastSettings = settings || {};
    queued = {settings: lastSettings, active: active !== false};
    if (queueRunning) return chain;
    queueRunning = true;
    chain = (async () => {
      try {
        while (queued && !stopped) {
          const current = queued;
          queued = null;
          desired = current.active && current.settings.htmlPreviewTunnel === 'on' ? 'on' : 'off';
          await reconcileOnce(current.settings);
        }
      } catch (error) {
        errorLog(`html preview tunnel reconcile failed: ${error?.message || error}`);
      } finally {
        queueRunning = false;
      }
    })();
    return chain;
  }

  async function shutdown() {
    stopped = true;
    queued = null;
    try { await chain; } catch { /* ignore */ }
    if (managedPid) {
      log('stopping html preview tunnel (bridge supervisor shutdown)');
      await terminateManaged();
    }
    status = 'stopped';
    url = '';
    publishState();
  }

  if (manageExit) {
    process.once('exit', () => {
      if (!managedPid) return;
      try { kill(managedPid, 'SIGTERM'); } catch { /* exiting */ }
    });
  }

  return {reconcile, shutdown, readState: () => readHtmlPreviewTunnelState(root), lastSettings: () => lastSettings};
}
