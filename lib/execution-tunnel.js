import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import {spawn, execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {atomic} from './settings.js';
import {trimLogFile} from './capacity.js';
import {read as readBridgeSettings, patch as patchBridgeSettings, validExecutionHostname} from './bridge-settings.js';
import {executionPortFor, EXECUTION_DEFAULT_PORT} from './execution-service.js';
import {defaultDownload} from './engine-assets.js';
import {notifyMailProblem, hasNotifyMailPassword, readNotifyMailPassword, sendTunnelUrlNoticeMail} from './mail-notify.js';

// Bridge-supervised lifecycle for the Cloudflare tunnel that exposes the
// standalone 执行过程 service (control/execution-server.js) on a public HTTPS
// origin. Mirrors lib/execution-service.js: the console only records the
// durable intent (`executionTunnel: on|off` in bridge-settings.json) and the
// bridge supervisor owns the cloudflared child process.
//
// Providers:
//   quick         cloudflared tunnel --url http://127.0.0.1:<port>  (random trycloudflare.com URL)
//   named-token   cloudflared tunnel run + TUNNEL_TOKEN_FILE        (fixed domain, routed in Cloudflare)
//   named-config  cloudflared tunnel --config <config.yml> run      (fixed domain, local ingress)
//
// Safety: the tunnel never starts unless access control is armed
// (executionAccessRequired + at least one enabled key) and the execution
// service is healthy. The captured/public URL is written back into
// bridge-settings.executionRemoteUrl so the execution service whitelists that
// origin; the tunnel token lives in a 0600 file (never inside the settings
// JSON) and is handed to cloudflared via TUNNEL_TOKEN_FILE (never argv).

export const EXECUTION_TUNNEL_STATE_FILE = 'execution-tunnel.json';
export const EXECUTION_TUNNEL_LOG_FILE = 'execution-tunnel.log';
export const EXECUTION_TUNNEL_TOKEN_FILE = 'execution-tunnel.token';
export const EXECUTION_TUNNEL_NOTIFY_FILE = 'execution-tunnel.notify';
export const EXECUTION_TUNNEL_TOKEN_ENV = 'TUNNEL_TOKEN_FILE';
export const CLOUDFLARED_RELEASE_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
export const CLOUDFLARED_QUICK_URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

const START_BACKOFF_MS = 1000;
const START_MAX_BACKOFF_MS = 30000;
const START_GRACE_MS = 8000;
const STOP_GRACE_MS = 2500;
// A quick tunnel that never prints its trycloudflare.com address is stuck:
// cloudflared can pass its precheck and then sit idle at 0% CPU with no
// output. Kill it and let the normal crash backoff respawn a fresh process
// instead of staying "starting" forever.
export const QUICK_START_TIMEOUT_MS = 45 * 1000;
// Cloudflare's quick-tunnel provisioning API (api.trycloudflare.com) answers
// 429 Too Many Requests when the network egress IP is rate limited (shared
// NAT, proxy/VPN exit, or many recent quick-tunnel requests). cloudflared
// exits immediately; retrying on the normal 1s→30s crash schedule keeps
// hammering the same API. Rate-limited exits use a slower 30s→5min schedule
// and keep the cooldown across console off→on / restart toggles.
export const QUICK_RATE_LIMIT_BACKOFF_MS = 30 * 1000;
export const QUICK_RATE_LIMIT_MAX_BACKOFF_MS = 5 * 60 * 1000;
export const QUICK_RATE_LIMIT_PATTERN = /quick tunnel provisioning failed with status 429\b|failed to request quick Tunnel[^\n]*\b429\b/i;
export const QUICK_RATE_LIMIT_MESSAGE = 'Cloudflare 快速隧道创建被限流（HTTP 429 Too Many Requests）：当前网络出口（共享 IP / 代理 / VPN）短时间内创建隧道过多或出口已被 Cloudflare 限流；已自动放慢重试，也可切换网络/代理出口、等待一段时间或改用固定域名隧道';
// URL change notification: after one email, further changes wait for the
// cooldown and then send only the latest address (crash loops would restart
// cloudflared every 1–30s and each restart gets a new random hostname).
export const EXECUTION_NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;
const NOTIFY_RETRY_MS = 60 * 1000;
const NOTIFY_MAX_RETRIES = 3;

function expandHome(value, home) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(home, raw.slice(2));
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(home, raw);
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function tailText(file, maxChars = 300) {
  try {
    return fs.readFileSync(file, 'utf8').slice(-maxChars).trim();
  } catch {
    return '';
  }
}

export function executionTunnelTokenFile(root) {
  return path.join(root, EXECUTION_TUNNEL_TOKEN_FILE);
}

export function validTunnelToken(value) {
  const token = typeof value === 'string' ? value.trim() : '';
  if (token.length < 40 || token.length > 1024) return '';
  if (!/^[A-Za-z0-9+/=_-]+$/.test(token)) return '';
  return token;
}

export function hasTunnelToken(root) {
  try {
    return fs.statSync(executionTunnelTokenFile(root)).size > 0;
  } catch {
    return false;
  }
}

export function readTunnelToken(root) {
  try {
    return validTunnelToken(fs.readFileSync(executionTunnelTokenFile(root), 'utf8'));
  } catch {
    return '';
  }
}

export function writeTunnelToken(root, value) {
  const token = validTunnelToken(value);
  if (!token) throw new Error('命名隧道 Token 格式无效（应为 cloudflared 生成的 Token）');
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  atomic(executionTunnelTokenFile(root), `${token}\n`);
  try { fs.chmodSync(executionTunnelTokenFile(root), 0o600); } catch { /* Windows */ }
  return true;
}

export function clearTunnelToken(root) {
  try { fs.rmSync(executionTunnelTokenFile(root), {force: true}); } catch { /* best effort */ }
}

export function readExecutionTunnelState(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, EXECUTION_TUNNEL_STATE_FILE), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

// Manual console operations (restart tunnel / restart execution service /
// explicit start) drop this marker so the next new quick-tunnel address is
// emailed immediately, bypassing the cooldown. Crash-loop and timeout
// restarts never write it, so the cooldown still coalesces those.
export function requestExecutionUrlNotify(root) {
  try {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(root, EXECUTION_TUNNEL_NOTIFY_FILE), `${Date.now()}\n`, {mode: 0o600});
    return true;
  } catch {
    return false;
  }
}

function consumeExecutionUrlNotify(root) {
  const file = path.join(root, EXECUTION_TUNNEL_NOTIFY_FILE);
  try {
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file, {force: true});
    return true;
  } catch {
    return false;
  }
}

function writeExecutionTunnelState(root, state) {
  try {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    atomic(path.join(root, EXECUTION_TUNNEL_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
  } catch { /* state publishing must never break the supervisor */ }
}

export function executionTunnelArmed(settings = {}) {
  return settings?.executionAccessRequired === true
    && Array.isArray(settings?.executionAccessKeys)
    && settings.executionAccessKeys.some((entry) => entry && entry.enabled === true && typeof entry.key === 'string' && entry.key);
}

// Console view: joins the published supervisor state with the saved intent and
// whether the named-tunnel token exists (the token itself is never returned).
export function readExecutionTunnelStatus({root, settings = null} = {}) {
  const config = settings || readBridgeSettings(root);
  const state = readExecutionTunnelState(root) || {};
  const desired = config.executionTunnel === 'on' ? 'on' : 'off';
  const provider = config.executionTunnelProvider || 'quick';
  const savedStatus = typeof state.status === 'string' ? state.status : '';
  const notifyEnabled = config.executionNotifyEmail === 'on';
  const passwordSet = hasNotifyMailPassword(root);
  return {
    ok: true,
    desired,
    status: savedStatus || (desired === 'on' ? 'starting' : 'stopped'),
    provider,
    hostname: config.executionTunnelHostname || '',
    url: typeof state.url === 'string' ? state.url : '',
    pid: Number.isInteger(Number(state.pid)) && Number(state.pid) > 0 ? Number(state.pid) : null,
    restarts: Number(state.restarts) || 0,
    retryAt: typeof state.retryAt === 'string' ? state.retryAt : '',
    lastError: typeof state.lastError === 'string' ? state.lastError : '',
    warning: typeof state.warning === 'string' ? state.warning : '',
    lastAutoUrl: typeof state.lastAutoUrl === 'string' ? state.lastAutoUrl : '',
    armed: executionTunnelArmed(config),
    tokenSet: hasTunnelToken(root),
    notify: {
      enabled: notifyEnabled,
      passwordSet,
      problem: notifyEnabled ? notifyMailProblem(config, {passwordSet}) : '',
      lastNotifiedUrl: typeof state.lastNotifiedUrl === 'string' ? state.lastNotifiedUrl : '',
      lastNotifyAt: typeof state.lastNotifyAt === 'string' ? state.lastNotifyAt : '',
      lastNotifyError: typeof state.lastNotifyError === 'string' ? state.lastNotifyError : '',
      pendingNotifyUrl: typeof state.pendingNotifyUrl === 'string' ? state.pendingNotifyUrl : ''
    },
    updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : ''
  };
}

export function setExecutionTunnelDesired(root, value) {
  const next = value === 'on' ? 'on' : 'off';
  return patchBridgeSettings(root, (current) => ({...current, executionTunnel: next}));
}

export function cloudflaredAssetName(platformName = process.platform, arch = process.arch) {
  if (platformName === 'darwin') {
    if (arch === 'arm64') return 'cloudflared-darwin-arm64.tgz';
    if (arch === 'x64') return 'cloudflared-darwin-amd64.tgz';
    return '';
  }
  if (platformName === 'linux') {
    if (arch === 'x64') return 'cloudflared-linux-amd64';
    if (arch === 'arm64') return 'cloudflared-linux-arm64';
    return '';
  }
  if (platformName === 'win32') {
    if (arch === 'x64') return 'cloudflared-windows-amd64.exe';
    return '';
  }
  return '';
}

export function cloudflaredToolPath(root, platformName = process.platform) {
  return path.join(root, 'tools', platformName === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}

// Detection order: CURSOR_BRIDGE_CLOUDFLARED env -> executionTunnelBinary
// setting -> the one-click download location -> PATH.
export function findCloudflaredExecutable({root, settings = {}, environment = process.env, home = os.homedir(), platformName = process.platform} = {}) {
  const exe = platformName === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [];
  const fromEnv = expandHome(environment.CURSOR_BRIDGE_CLOUDFLARED, home);
  if (fromEnv) candidates.push({path: fromEnv, source: 'env'});
  const fromSetting = expandHome(settings?.executionTunnelBinary, home);
  if (fromSetting) candidates.push({path: fromSetting, source: 'setting'});
  candidates.push({path: cloudflaredToolPath(root, platformName), source: 'downloaded'});
  const pathVar = String(environment.PATH || environment.Path || '');
  for (const dir of pathVar.split(path.delimiter)) {
    if (dir) candidates.push({path: path.join(dir, exe), source: 'path'});
  }
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate.path).isFile()) continue;
      if (platformName !== 'win32') {
        try { fs.accessSync(candidate.path, fs.constants.X_OK); } catch { continue; }
      }
      return {available: true, path: candidate.path, source: candidate.source};
    } catch { /* try next */ }
  }
  return {available: false, path: '', source: ''};
}

export function probeCloudflaredVersion(binaryPath) {
  return new Promise((resolve) => {
    if (!binaryPath) return resolve('');
    try {
      execFile(binaryPath, ['--version'], {timeout: 4000, windowsHide: true}, (error, stdout) => {
        if (error) return resolve('');
        const text = String(stdout || '');
        const match = /cloudflared version\s+([^\s]+)/i.exec(text) || /([0-9]{4}\.[0-9]+\.[0-9]+)/.exec(text);
        resolve(match ? match[1] : '');
      });
    } catch {
      resolve('');
    }
  });
}

function extractCloudflaredTgz(tgzPath, outputPath) {
  const archive = zlib.gunzipSync(fs.readFileSync(tgzPath));
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    let allZero = true;
    for (const byte of header) {
      if (byte !== 0) { allZero = false; break; }
    }
    if (allZero) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const name = rawName.replace(/^\.\//, '');
    const typeFlag = String.fromCharCode(header[156] || 48);
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeText || '0', 8) || 0;
    const contentStart = offset + 512;
    if (contentStart + size > archive.length) throw new Error('cloudflared 归档不完整');
    const isRegular = typeFlag === '0' || typeFlag === '\0';
    if (isRegular && (name === 'cloudflared' || name.endsWith('/cloudflared'))) {
      if (name.startsWith('/') || name.split('/').includes('..')) throw new Error('cloudflared 归档包含不安全路径');
      fs.writeFileSync(outputPath, archive.subarray(contentStart, contentStart + size), {mode: 0o700});
      return;
    }
    offset = contentStart + Math.ceil(size / 512) * 512;
  }
  throw new Error('cloudflared 归档中未找到可执行文件');
}

// Download the current platform binary from the official GitHub release, verify
// it against the sha256 digest reported by the release API (fail closed when
// the digest is missing), probe `--version` and atomically move it into
// <config>/tools/. Reuses the engine downloader (curl + proxy env + resume).
export async function installCloudflared({
  root,
  platformName = process.platform,
  arch = process.arch,
  fetchImpl = fetch,
  download = defaultDownload,
  probeVersion = probeCloudflaredVersion,
  log = () => {},
  now = () => Date.now()
} = {}) {
  const asset = cloudflaredAssetName(platformName, arch);
  if (!asset) throw new Error('当前平台暂不支持一键安装 cloudflared，请手动安装并配置路径');
  let release;
  try {
    const response = await fetchImpl(CLOUDFLARED_RELEASE_API, {
      headers: {'user-agent': 'magpie-agent-cursor-bridge', accept: 'application/vnd.github+json'},
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    release = await response.json();
  } catch (error) {
    throw new Error(`读取 cloudflared 最新版本失败：${error?.message || error}`);
  }
  const entry = Array.isArray(release?.assets) ? release.assets.find((item) => item?.name === asset) : null;
  if (!entry) throw new Error(`未找到适用于当前平台的 cloudflared 资产：${asset}`);
  const digestMatch = /^sha256:([0-9a-f]{64})$/i.exec(String(entry.digest || ''));
  if (!digestMatch) throw new Error('无法校验下载内容（缺少 sha256 摘要），已取消安装');
  const expected = digestMatch[1].toLowerCase();
  const url = String(entry.browser_download_url || '');
  if (!/^https:\/\//.test(url)) throw new Error('cloudflared 下载地址无效');
  const toolsDir = path.join(root, 'tools');
  fs.mkdirSync(toolsDir, {recursive: true, mode: 0o700});
  const workDir = fs.mkdtempSync(path.join(toolsDir, '.install-'));
  try {
    const downloadPath = path.join(workDir, asset.replace(/[^A-Za-z0-9._-]/g, '_'));
    await download(url, downloadPath, {});
    const actual = await sha256File(downloadPath);
    if (actual !== expected) throw new Error('cloudflared 下载校验失败：sha256 不匹配');
    const staged = path.join(workDir, platformName === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    if (asset.endsWith('.tgz')) extractCloudflaredTgz(downloadPath, staged);
    else fs.copyFileSync(downloadPath, staged);
    fs.chmodSync(staged, 0o700);
    const version = await probeVersion(staged);
    if (!version) throw new Error('cloudflared 可执行文件校验失败（--version 无输出）');
    const destination = cloudflaredToolPath(root, platformName);
    let backup = '';
    try {
      if (fs.existsSync(destination)) {
        backup = `${destination}.old-${process.pid}-${Date.now()}`;
        fs.renameSync(destination, backup);
      }
      fs.renameSync(staged, destination);
    } catch (error) {
      if (backup && !fs.existsSync(destination)) {
        try { fs.renameSync(backup, destination); } catch { /* best effort */ }
      }
      throw error;
    }
    if (backup) { try { fs.rmSync(backup, {force: true}); } catch { /* best effort */ } }
    fs.writeFileSync(path.join(toolsDir, 'cloudflared.json'), `${JSON.stringify({version, asset, sha256: expected, downloadedAt: new Date(now()).toISOString()}, null, 2)}\n`, {mode: 0o600});
    log(`cloudflared installed: ${version} (${asset})`);
    return {path: destination, version, asset, sha256: expected};
  } finally {
    try { fs.rmSync(workDir, {recursive: true, force: true}); } catch { /* best effort */ }
  }
}

async function pickFreeLoopbackPort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(0));
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = Number(address?.port) || 0;
      srv.close(() => resolve(port));
    });
  });
}

async function defaultProbeExecution(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {signal: AbortSignal.timeout(800)});
    return response.ok;
  } catch {
    return false;
  }
}

function defaultAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function createExecutionTunnelManager({
  root,
  home = process.env.CURSOR_BRIDGE_HOME || os.homedir(),
  spawnTunnel = null,
  findBinary = (settings) => findCloudflaredExecutable({root, settings, environment: process.env, home}),
  probeExecution = defaultProbeExecution,
  kill = (pid, signal) => process.kill(pid, signal),
  isAlive = defaultAlive,
  log = () => {},
  errorLog = () => {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pickMetricsPort = pickFreeLoopbackPort,
  restartBackoffMs = START_BACKOFF_MS,
  restartMaxBackoffMs = START_MAX_BACKOFF_MS,
  quickStartTimeoutMs = QUICK_START_TIMEOUT_MS,
  quickRateLimitBackoffMs = QUICK_RATE_LIMIT_BACKOFF_MS,
  quickRateLimitMaxBackoffMs = QUICK_RATE_LIMIT_MAX_BACKOFF_MS,
  manageExit = false,
  sendMailNotice = sendTunnelUrlNoticeMail,
  notifyCooldownMs = EXECUTION_NOTIFY_COOLDOWN_MS,
  notifyRetryMs = NOTIFY_RETRY_MS,
  notifyMaxRetries = NOTIFY_MAX_RETRIES
} = {}) {
  let stopped = false;
  let desired = 'off';
  let provider = 'quick';
  let hostname = '';
  let configPath = '';
  let targetPort = EXECUTION_DEFAULT_PORT;
  let managedPid = null;
  let managedChild = null;
  let managedPort = 0;
  let spawnLogFd = null;
  let metricsPort = 0;
  let signature = '';
  let status = 'stopped';
  let url = '';
  let lastAutoUrl = '';
  let lastError = '';
  let warning = '';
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
  // Quick-tunnel provisioning rate-limit state (Cloudflare HTTP 429): a
  // dedicated retry counter/backoff and a cooldown deadline that survives
  // console off→on toggles and bridge restarts (persisted in the state file).
  let rateLimitRetries = 0;
  let rateLimitedUntil = 0;
  let childRateLimited = false;
  // URL change notification state. `lastNotifiedUrl`/`lastNotifyAt` survive
  // bridge restarts (execution-tunnel.json), so restarts within the cooldown
  // cannot spam the mailbox; `pendingNotifyUrl` is the newest address waiting
  // for the cooldown to elapse.
  let lastNotifiedUrl = '';
  let lastNotifyAt = 0;
  let lastNotifyError = '';
  let pendingNotifyUrl = '';
  let notifyInFlight = false;
  let notifyRetryAt = 0;
  let notifyFailures = 0;
  let notifyPaused = false;
  let notifyFailureSignature = '';
  // Manual operations (bridge restart → new manager, desired off→on, config or
  // port change, console marker file) must not be swallowed by the cooldown:
  // the next new URL is emailed immediately. Crash-loop restarts leave this
  // false and keep the coalescing window.
  let forceNotify = true;

  const initial = readExecutionTunnelState(root);
  if (initial) {
    lastAutoUrl = typeof initial.lastAutoUrl === 'string' ? initial.lastAutoUrl : '';
    restarts = Number(initial.restarts) || 0;
    lastNotifiedUrl = typeof initial.lastNotifiedUrl === 'string' ? initial.lastNotifiedUrl : '';
    lastNotifyAt = Date.parse(initial.lastNotifyAt || '') || 0;
    lastNotifyError = typeof initial.lastNotifyError === 'string' ? initial.lastNotifyError : '';
    pendingNotifyUrl = typeof initial.pendingNotifyUrl === 'string' ? initial.pendingNotifyUrl : '';
    const savedRateLimitedUntil = Date.parse(initial.rateLimitedUntil || '') || 0;
    if (savedRateLimitedUntil > now()) {
      rateLimitedUntil = savedRateLimitedUntil;
      rateLimitRetries = 1;
      nextStartAt = Math.max(nextStartAt, savedRateLimitedUntil);
    }
  }

  function backoffDelay() {
    const attempt = Math.max(0, failures - 1);
    return Math.min(restartMaxBackoffMs, restartBackoffMs * 2 ** attempt);
  }

  function rateLimitDelay() {
    const attempt = Math.max(0, rateLimitRetries - 1);
    return Math.min(quickRateLimitMaxBackoffMs, quickRateLimitBackoffMs * 2 ** attempt);
  }

  function resetRateLimit() {
    rateLimitRetries = 0;
    rateLimitedUntil = 0;
  }

  function rateLimitPending() {
    return provider === 'quick' && rateLimitedUntil > now();
  }

  function stateSnapshot() {
    const retryPending = !managedPid && status === 'error' && nextStartAt > now();
    return {
      managedBy: 'bridge-supervisor',
      desired,
      provider,
      status,
      pid: managedPid && isAlive(managedPid) ? managedPid : null,
      hostname: provider === 'quick' ? '' : hostname,
      url: url || '',
      lastAutoUrl: lastAutoUrl || '',
      lastNotifiedUrl: lastNotifiedUrl || '',
      lastNotifyAt: lastNotifyAt ? new Date(lastNotifyAt).toISOString() : '',
      lastNotifyError: lastNotifyError || '',
      pendingNotifyUrl: pendingNotifyUrl || '',
      restarts,
      retryAt: retryPending ? new Date(nextStartAt).toISOString() : '',
      rateLimitedUntil: rateLimitedUntil > now() ? new Date(rateLimitedUntil).toISOString() : '',
      lastError: lastError || '',
      warning: warning || '',
      updatedAt: new Date(now()).toISOString()
    };
  }

  function publishState() {
    const state = stateSnapshot();
    const key = JSON.stringify({...state, updatedAt: ''});
    if (key === published) return;
    published = key;
    writeExecutionTunnelState(root, state);
  }

  function closeSpawnLog() {
    if (spawnLogFd !== null) {
      try { fs.closeSync(spawnLogFd); } catch { /* ignore */ }
      spawnLogFd = null;
    }
  }

  function defaultSpawn(spec) {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    const logFile = path.join(root, EXECUTION_TUNNEL_LOG_FILE);
    let logLimitMB = 4;
    try { logLimitMB = Number(readBridgeSettings(root).logsMaxMB) || 4; } catch { /* defaults */ }
    trimLogFile(logFile, logLimitMB * 1024 * 1024);
    const fd = fs.openSync(logFile, 'a', 0o600);
    try {
      fs.writeSync(fd, `\n[${new Date().toISOString()}] bridge supervisor starting execution tunnel (${spec.provider})\n`);
    } catch { /* ignore */ }
    const baseEnv = {...process.env};
    // The parent environment's TUNNEL_TOKEN(_FILE) would override the tunnel
    // token/config we pass explicitly (cloudflared prefers the env token).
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
      errorLog(`execution tunnel spawn error: ${error?.message || error}`);
      if (!child.pid) closeSpawnLog();
    });
    try { child.unref(); } catch { /* ignore */ }
    return child;
  }

  const launch = spawnTunnel || defaultSpawn;

  async function applyAutoUrl(nextUrl) {
    if (!nextUrl) return;
    try {
      const saved = patchBridgeSettings(root, (current) => {
        if (current.executionTunnel !== 'on') return current;
        if (current.executionRemoteUrl === nextUrl) return current;
        return {...current, executionRemoteUrl: nextUrl};
      });
      if (saved.executionRemoteUrl === nextUrl) lastAutoUrl = nextUrl;
    } catch (error) {
      errorLog(`execution tunnel remote url backfill failed: ${error?.message || error}`);
    }
  }

  async function clearAutoRemoteUrl() {
    if (!lastAutoUrl) return;
    const previous = lastAutoUrl;
    try {
      patchBridgeSettings(root, (current) => (
        current.executionRemoteUrl === previous ? {...current, executionRemoteUrl: ''} : current
      ));
      lastAutoUrl = '';
    } catch (error) {
      // Keep lastAutoUrl so a later reconcile / shutdown can retry the cleanup.
      errorLog(`execution tunnel remote url cleanup failed: ${error?.message || error}`);
    }
  }

  // Quick-tunnel URL change notification. Only the quick provider changes
  // address (named tunnels are fixed); the live URL is the source of truth so
  // a persisted `pendingNotifyUrl` from a previous process is never sent after
  // a restart (that process would have a stale address anyway). The send is
  // fire-and-forget: failures are recorded in the state file and retried on a
  // later supervisor tick, never blocking the tunnel state machine.
  function notifyConfigSignature(settings, password) {
    return JSON.stringify([
      settings.executionNotifySmtpHost,
      settings.executionNotifySmtpPort,
      settings.executionNotifySmtpUser,
      settings.executionNotifyEmailTo,
      password
    ]);
  }

  async function flushUrlNotify() {
    if (stopped || notifyInFlight) return;
    if (desired !== 'on' || provider !== 'quick') {
      if (pendingNotifyUrl) {
        pendingNotifyUrl = '';
        publishState();
      }
      return;
    }
    const candidate = url && status === 'running' ? url : '';
    if (!candidate) return;
    if (candidate !== pendingNotifyUrl) {
      pendingNotifyUrl = candidate;
      notifyFailures = 0;
      notifyRetryAt = 0;
      notifyPaused = false;
    }
    if (candidate === lastNotifiedUrl) {
      if (pendingNotifyUrl) {
        pendingNotifyUrl = '';
        publishState();
      }
      return;
    }
    const settings = readBridgeSettings(root);
    if (settings.executionNotifyEmail !== 'on') {
      if (pendingNotifyUrl || lastNotifyError) {
        pendingNotifyUrl = '';
        lastNotifyError = '';
        publishState();
      }
      return;
    }
    const problem = notifyMailProblem(settings, {passwordSet: hasNotifyMailPassword(root)});
    if (problem) {
      const message = `邮件通知配置不完整：${problem}`;
      if (lastNotifyError !== message) {
        lastNotifyError = message;
        publishState();
      }
      return;
    }
    if (notifyPaused) {
      // Paused after repeated failures: only a changed configuration (host,
      // port, account, recipient or auth code) lifts the pause; otherwise the
      // same failing address would be retried forever.
      const currentPassword = readNotifyMailPassword(root);
      if (notifyConfigSignature(settings, currentPassword) === notifyFailureSignature) return;
      notifyPaused = false;
      notifyFailures = 0;
      notifyRetryAt = 0;
      notifyFailureSignature = '';
    }
    // A manual restart/reopen (desired off → on) announces its new address
    // immediately instead of waiting out the cooldown.
    const t = now();
    if (consumeExecutionUrlNotify(root)) forceNotify = true;
    if (!forceNotify && lastNotifyAt && t < lastNotifyAt + notifyCooldownMs) {
      // Inside the cooldown window (automatic restart / crash loop): keep
      // only the newest address; a later reconcile tick sends it once the
      // window has elapsed.
      publishState();
      return;
    }
    if (t < notifyRetryAt) return;
    notifyInFlight = true;
    const previousUrl = lastNotifiedUrl || '';
    let password = '';
    try {
      password = readNotifyMailPassword(root);
      await sendMailNotice({settings, password, url: candidate, previousUrl, at: new Date(t), restarts});
      lastNotifiedUrl = candidate;
      lastNotifyAt = now();
      lastNotifyError = '';
      if (pendingNotifyUrl === candidate) pendingNotifyUrl = '';
      notifyFailures = 0;
      notifyRetryAt = 0;
      notifyPaused = false;
      notifyFailureSignature = '';
      forceNotify = false;
      log(`execution tunnel url notification sent (${candidate})`);
    } catch (error) {
      notifyFailures += 1;
      lastNotifyError = `邮件通知发送失败：${error?.message || error}`;
      if (!pendingNotifyUrl) pendingNotifyUrl = candidate;
      notifyRetryAt = now() + notifyRetryMs;
      if (notifyFailures >= notifyMaxRetries) {
        notifyPaused = true;
        notifyFailureSignature = notifyConfigSignature(settings, password);
      }
      errorLog(`execution tunnel url notification failed: ${error?.message || error}`);
    } finally {
      notifyInFlight = false;
      publishState();
    }
  }

  function handleOutput(chunk) {
    const text = String(chunk || '');
    if (!text) return;
    try { if (spawnLogFd !== null) fs.writeSync(spawnLogFd, text); } catch { /* ignore */ }
    outputBuffer = (outputBuffer + text).slice(-4000);
    if (provider === 'quick') {
      if (QUICK_RATE_LIMIT_PATTERN.test(text)) childRateLimited = true;
      // Use the newest URL in the buffer (cloudflared can print the previous
      // quick-tunnel address again in reconnect logs).
      const pattern = new RegExp(CLOUDFLARED_QUICK_URL_PATTERN.source, 'g');
      let newest = '';
      for (const match of outputBuffer.matchAll(pattern)) newest = match[0];
      if (newest && newest !== url) {
        url = newest;
        status = 'running';
        lastError = '';
        resetRateLimit();
        void applyAutoUrl(url);
        void flushUrlNotify();
        publishState();
      }
    } else if (/Registered tunnel connection/i.test(text)) {
      if (status === 'starting') {
        status = 'running';
        publishState();
      }
    }
  }

  function attachOutput(child) {
    const consume = (chunk) => handleOutput(chunk);
    child?.stdout?.on?.('data', consume);
    child?.stderr?.on?.('data', consume);
  }

  function attachExit(child, spawnSignature) {
    child?.once?.('exit', () => {
      if (!child?.pid || managedPid !== child.pid) return;
      managedPid = null;
      managedChild = null;
      managedPort = 0;
      startedAt = 0;
      signature = '';
      closeSpawnLog();
      failures += 1;
      restarts += 1;
      url = '';
      status = 'error';
      const rateLimitedExit = provider === 'quick' && (childRateLimited || QUICK_RATE_LIMIT_PATTERN.test(outputBuffer));
      if (rateLimitedExit) {
        rateLimitRetries += 1;
        const delay = rateLimitDelay();
        nextStartAt = now() + delay;
        rateLimitedUntil = nextStartAt;
        lastError = QUICK_RATE_LIMIT_MESSAGE;
        errorLog(`execution tunnel ${lastError}; restart #${restarts} in ${delay}ms`);
      } else {
        resetRateLimit();
        const tail = outputBuffer.slice(-240).trim().split(/\r?\n/).pop() || '';
        lastError = tail ? `隧道进程已退出：${tail}` : '隧道进程已退出，正在自动重启';
        nextStartAt = now() + backoffDelay();
        errorLog(`execution tunnel ${lastError}; restart #${restarts} in ${backoffDelay()}ms`);
      }
      publishState();
      void spawnSignature;
    });
  }

  async function terminateManaged() {
    const pid = managedPid;
    const child = managedChild;
    managedPid = null;
    managedChild = null;
    managedPort = 0;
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
    await clearAutoRemoteUrl();
    url = '';
    warning = '';
    signature = '';
    failures = 0;
    if (rateLimitPending()) {
      // Keep the Cloudflare rate-limit cooldown across off→on toggles and
      // config changes so a manual restart does not immediately hit the API
      // again; drop the counters once the cooldown has elapsed.
      nextStartAt = rateLimitedUntil;
    } else {
      nextStartAt = 0;
      resetRateLimit();
    }
    pendingNotifyUrl = '';
    notifyFailures = 0;
    notifyRetryAt = 0;
    notifyPaused = false;
    status = nextStatus;
    lastError = message;
    publishState();
  }

  function requirementProblem(settings, binary) {
    const currentProvider = settings.executionTunnelProvider || 'quick';
    const currentHost = settings.executionTunnelHostname || '';
    if (!executionTunnelArmed(settings)) {
      return '未启用访问控制或没有启用的连接密钥，隧道不会启动';
    }
    if (currentProvider === 'named-token' || currentProvider === 'named-config') {
      if (!validExecutionHostname(currentHost)) return '固定域名格式无效（示例：cursor.example.com）';
    }
    if (currentProvider === 'named-token' && !readTunnelToken(root)) {
      return '未设置命名隧道 Token，无法启动固定域名隧道';
    }
    if (currentProvider === 'named-config') {
      const configAbs = expandHome(settings.executionTunnelConfigPath, home);
      if (!configAbs) return '未设置本地隧道配置文件路径';
      try {
        if (!fs.statSync(configAbs).isFile()) return `隧道配置文件不存在：${configAbs}`;
      } catch {
        return `隧道配置文件不存在：${configAbs}`;
      }
    }
    if (!binary.available) return '未找到 cloudflared，请先安装';
    return '';
  }

  function buildSpec(settings, binary, metrics) {
    const port = targetPort;
    if (provider === 'quick') {
      const args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
      if (metrics > 0) args.push('--metrics', `127.0.0.1:${metrics}`);
      return {binary: binary.path, args, env: {}, cwd: root, provider};
    }
    if (provider === 'named-token') {
      const args = ['tunnel', '--no-autoupdate'];
      if (metrics > 0) args.push('--metrics', `127.0.0.1:${metrics}`);
      args.push('run');
      return {
        binary: binary.path,
        args,
        env: {[EXECUTION_TUNNEL_TOKEN_ENV]: executionTunnelTokenFile(root)},
        cwd: root,
        provider
      };
    }
    const configAbs = expandHome(settings.executionTunnelConfigPath, home);
    const args = ['tunnel', '--no-autoupdate', '--config', configAbs, 'run'];
    return {binary: binary.path, args, env: {}, cwd: path.dirname(configAbs), provider};
  }

  function tunnelSignature(settings, binary, tokenHash) {
    const sig = {
      provider,
      hostname: provider === 'quick' ? '' : hostname,
      configPath: provider === 'named-config' ? configPath : '',
      tokenHash: provider === 'named-token' ? tokenHash : '',
      binary: binary.path,
      armed: executionTunnelArmed(settings)
    };
    if (provider === 'quick') sig.port = targetPort;
    return JSON.stringify(sig);
  }

  async function reconcileOnce(settings) {
    if (stopped) return;
    provider = settings.executionTunnelProvider || 'quick';
    hostname = settings.executionTunnelHostname || '';
    configPath = provider === 'named-config' ? String(settings.executionTunnelConfigPath || '') : '';
    targetPort = executionPortFor(settings);
    if (provider !== 'quick') resetRateLimit();
    // URL changes trigger a send directly; this per-tick check drives cooldown
    // expiry and retries without blocking the reconcile pass.
    void flushUrlNotify();
    try {
      const logLimit = Math.max(1, Number(settings.logsMaxMB) || 4) * 1024 * 1024;
      trimLogFile(path.join(root, EXECUTION_TUNNEL_LOG_FILE), logLimit);
    } catch { /* trimming is best effort */ }

    if (desired !== 'on') {
      if (managedPid) log('execution tunnel stopped');
      await stopWithCleanup('stopped', '');
      restarts = 0;
      publishState();
      return;
    }

    const binary = findBinary(settings);
    const problem = requirementProblem(settings, binary);
    if (problem) {
      if (managedPid) log(`execution tunnel stopping: ${problem}`);
      await stopWithCleanup('error', problem);
      return;
    }

    const healthy = await probeExecution(targetPort);
    if (stopped) return;
    if (!healthy) {
      if (managedPid) log('execution tunnel stopped: execution service is not healthy');
      await stopWithCleanup('waiting', '');
      return;
    }

    // Port change for fixed-domain providers: cloudflared itself is fine, the
    // Cloudflare route / config.yml points at the old port, so keep running
    // and surface a warning instead of restarting.
    if (managedPid && provider !== 'quick' && managedPort && managedPort !== targetPort) {
      warning = `执行端口已变更：请把 Cloudflare 回源（或 config.yml 的 service）改为 http://127.0.0.1:${targetPort}`;
      managedPort = targetPort;
      publishState();
    }

    const tokenHash = provider === 'named-token' ? sha256Hex(readTunnelToken(root)) : '';
    const wantedSignature = tunnelSignature(settings, binary, tokenHash);
    if (managedPid && (!isAlive(managedPid) || signature !== wantedSignature)) {
      const configChanged = signature !== wantedSignature;
      log(`execution tunnel restarting (${configChanged ? 'configuration changed' : 'process gone'})`);
      await terminateManaged();
      if (configChanged) forceNotify = true; // manual config / port / provider change
      failures = 0;
      nextStartAt = 0;
      signature = '';
    }

    // Quick-tunnel startup watchdog: no URL after the timeout means the child
    // is stuck (alive, idle, no output). Kill it and schedule a crash-style
    // backoff restart so the tunnel does not sit in "starting" forever; the
    // next URL change notification then fires normally once it recovers.
    if (managedPid && provider === 'quick' && !url && status === 'starting'
      && now() - startedAt > quickStartTimeoutMs) {
      const seconds = Math.max(1, Math.round(quickStartTimeoutMs / 1000));
      log(`execution tunnel start timed out after ${seconds}s; restarting`);
      await terminateManaged();
      failures += 1;
      restarts += 1;
      url = '';
      signature = '';
      resetRateLimit();
      lastError = `快速隧道启动超时（${seconds} 秒内未分配到地址），正在自动重启`;
      status = 'error';
      nextStartAt = now() + backoffDelay();
      errorLog(lastError);
      publishState();
      return;
    }

    if (managedPid) {
      if (now() - startedAt > START_GRACE_MS) {
        // Only a child that survived the grace window resets the crash
        // backoff; otherwise an immediately crashing cloudflared would be
        // restarted every 1s forever.
        failures = 0;
        if (provider !== 'quick' && status === 'starting') status = 'running';
      }
      // Retry the URL backfill if a previous patch failed (settings lagging
      // behind the captured URL would leave remote requests rejected).
      if (url && settings.executionRemoteUrl !== url) await applyAutoUrl(url);
      publishState();
      return;
    }
    if (stopped) return;

    // Cloudflare 429 cooldown: keep the friendly error + retry time visible and
    // never let a config change or off→on toggle jump the queue.
    if (rateLimitPending()) nextStartAt = Math.max(nextStartAt, rateLimitedUntil);
    if (now() < nextStartAt) {
      if (rateLimitPending()) {
        status = 'error';
        lastError = QUICK_RATE_LIMIT_MESSAGE;
      }
      publishState();
      return;
    }

    try {
      const metrics = provider === 'quick' ? await pickMetricsPort() : 0;
      if (stopped) return;
      metricsPort = Number(metrics) || 0;
      const spec = buildSpec(settings, binary, metricsPort);
      outputBuffer = '';
      childRateLimited = false;
      const child = await launch(spec);
      const pid = Number(child?.pid);
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('未能创建 cloudflared 进程');
      if (stopped) {
        try { kill(pid, 'SIGTERM'); } catch { /* already gone */ }
        return;
      }
      managedPid = pid;
      managedChild = child;
      managedPort = targetPort;
      startedAt = now();
      signature = wantedSignature;
      lastError = '';
      warning = '';
      status = 'starting';
      if (provider !== 'quick') {
        url = `https://${hostname}`;
        await applyAutoUrl(url);
      } else {
        url = '';
      }
      attachOutput(child);
      attachExit(child);
      log(`execution tunnel started (${provider}, pid=${pid}, port=${targetPort}${restarts ? `, restart #${restarts}` : ''})`);
    } catch (error) {
      failures += 1;
      resetRateLimit();
      lastError = `启动隧道失败：${error?.message || error}`;
      nextStartAt = now() + backoffDelay();
      status = 'error';
      errorLog(lastError);
    }
    publishState();
  }

  // Serialise passes: the supervisor calls reconcile on every loop tick while a
  // pass may still be waiting for a probe; only the newest settings are kept.
  // `active` is false while the bridge is disconnected: the tunnel stops with
  // the execution service (issue #52) and the saved intent brings it back on
  // reconnect.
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
          const nextDesired = current.active && current.settings.executionTunnel === 'on' ? 'on' : 'off';
          if (nextDesired === 'on' && desired === 'off') forceNotify = true; // manual restart / reopen
          desired = nextDesired;
          await reconcileOnce(current.settings);
        }
      } catch (error) {
        errorLog(`execution tunnel reconcile failed: ${error?.message || error}`);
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
      log('stopping execution tunnel (bridge supervisor shutdown)');
      await terminateManaged();
    }
    status = 'stopped';
    url = '';
    pendingNotifyUrl = '';
    publishState();
  }

  if (manageExit) {
    process.once('exit', () => {
      if (!managedPid) return;
      try { kill(managedPid, 'SIGTERM'); } catch { /* exiting */ }
    });
  }

  return {reconcile, shutdown, readState: () => readExecutionTunnelState(root), lastSettings: () => lastSettings};
}
