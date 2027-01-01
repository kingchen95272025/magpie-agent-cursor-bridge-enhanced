import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFile, spawn} from 'node:child_process';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {read as readBridgeSettings, patch as patchBridgeSettings, defaults as bridgeDefaults, rules as bridgeRules, modes as bridgeModes, subagentModes as bridgeSubagentModes, takeoverModes as bridgeTakeoverModes, httpProtocols as bridgeHttpProtocols, settingsFile, generateExecutionAccessKey, generateExecutionKeyId, redactSettingsForLog, validExecutionHostname, validHtmlPreviewTunnelName, hostIdentity, EXECUTION_ACCESS_KEY_PATTERN, EXECUTION_ACCESS_KEY_MAX, EXECUTION_ACCESS_NAME_LIMIT, EXECUTION_AUTH_MODES} from '../lib/bridge-settings.js';
import {beginExecutionTotp, cancelExecutionTotp, confirmExecutionTotp, executionTotpStatus, readExecutionTotpStore, removeExecutionTotp} from '../lib/execution-totp.js';
import {gatewayModels, magpieGatewayBase, chooseConnection} from '../lib/config.js';
import {atomic, document, restoreProxy} from '../lib/settings.js';
import {cursorCompatibility, compareVersions} from '../lib/compatibility.js';
import {cursorNetworkFor} from '../lib/cursor-network.js';
import {agentStatus, installWrapper, removeWrapper, installShellHook, removeShellHook, installEnvHook, installEntry, removeEntry, agentsWindowStatus, fixAgentsWindowLocalLoop, removeAgentEnv, agentHostDaemonSnapshot, reapStaleAgentHostDaemon} from '../lib/cursor-agent.js';
import {grokCliStatus, installGrokConfig, removeGrokConfig} from '../lib/grok-cli.js';
import {installWindowsLaunchEntry, removeWindowsLaunchEntry, windowsLaunchEntryStatus, grokBuildVersionFor} from '../lib/windows-launch.js';
import {orcaStatus, reconcileOrca} from '../lib/orca.js';
import {version} from '../version.js';
import {readDatabase, readRecentCalls, readOccupancy, previewCleanup} from './database.js';
import {pruneCapacity, capacitySummaryLine} from '../lib/capacity.js';
import {buildRunReport} from './run-report.js';
import {readExecutionServiceStatus, setExecutionServiceDesired, findPortPid} from '../lib/execution-service.js';
import {readExecutionTunnelStatus, setExecutionTunnelDesired, executionTunnelArmed, writeTunnelToken, clearTunnelToken, hasTunnelToken, findCloudflaredExecutable, probeCloudflaredVersion, installCloudflared, requestExecutionUrlNotify} from '../lib/execution-tunnel.js';
import {readHtmlPreviewTunnelStatus, setHtmlPreviewTunnelDesired, writeHtmlPreviewTunnelToken, clearHtmlPreviewTunnelToken, hasHtmlPreviewTunnelToken} from '../lib/html-preview-tunnel.js';
import {writeNotifyMailPassword, clearNotifyMailPassword, readNotifyMailPassword, notifyMailProblem, sendTunnelTestMail} from '../lib/mail-notify.js';
import {cursorStorePaths, readStoreOverview, listWorkspaces, listComposers, readComposer, readSessionSizes, readKvValue, scanCategoryCached, previewComposers, deleteComposers, vacuumStore, storeFreeSpace, cursorRunning, quitCursor, launchCursor, clearStoreCaches, CATEGORIES, OFFICIAL_ACTIONS} from './cursor-store.js';
import {tailFile, redact, classify, extractAssociations, diagnoseInjection} from './diagnostics.js';
import {readTimeline} from '../lib/timeline.js';
import {runSelfTest} from './selftest.js';
import platform from '../lib/platform.js';
import {ensureEngine, engineAssetName, engineBinaryName, engineAssetCompression, engineCachePath} from '../lib/engine-assets.js';
import {certificateThumbprint, machineRootTrusted, powershellExecutable, windowsCertutilExecutable, windowsMachineRootKey, windowsRegExecutable, windowsTrustElevationScript} from '../lib/install.js';
import {discoverSshHosts, readRemoteState, normalizeRemoteSsh, validRemoteHost, validRemotePort, DEFAULT_REMOTE_PORT} from '../lib/remote-ssh.js';
import {DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS} from '../lib/ai-assist.js';

// Built-in prompts for the remote control page's AI helpers. Sent beside the
// editable settings so the console can show/reset the defaults without
// duplicating their text in ui.js; an empty saved prompt means "use default".
const AI_ASSIST_PROMPT_DEFAULTS = Object.freeze({
  promptOptimize: DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS,
  commitMessage: DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS
});

// The control console is served from the Magpie plugin host. It runs the
// same setup.command the user would type in a terminal, so the panel and
// the CLI can never disagree about what "start" or "restart" means.
//
// Security model (mirrors the sandboxed panel that opens it):
//  - loopback only, and the Host header must be this very server;
//  - the page runs in an opaque-origin sandbox, so it needs CORS with
//    Access-Control-Allow-Origin: null and a per-process token;
//  - the token is inline in the HTML only. /api/* without it is refused,
//    which keeps any other opaque-origin frame from driving the bridge.
const TOKEN_HEADER = 'x-magpiebridge-token';
const LABEL = 'local.magpie.cursor-bridge';
const MAX_BODY = 16 * 1024;
const ENGINE_IMPORT_LIMIT = 64 * 1024 * 1024;
// Setup (including the engine download) runs in a detached worker with its own
// long timeout. The console polls the job state file instead of killing a
// child at 180 seconds — that cap used to truncate slow downloads and leave
// half-written temp files behind (issue #43).
const INSTALL_JOB_ACTIONS = {auto: '自动初始化', start: '启动', restart: '重启', reset: '强制重置', setup: '后台初始化', import: '手动导入引擎'};
const INSTALL_WORKER_TIMEOUT_MS = 40 * 60 * 1000;
const INSTALL_RUNNING_LIMIT = 45 * 60 * 1000;
const AUTO_SETUP_ATTEMPTS = 2;
const AUTO_SETUP_RETRY_MS = 15000;

export function paths(repoRoot) {
  // CURSOR_BRIDGE_HOME keeps tests (and a portable copy) away from the real
  // ~/.config; the normal path is always the user's home.
  const home = process.env.CURSOR_BRIDGE_HOME || os.homedir();
  const layout = platform.pathsFor(home);
  const root = layout.config;
  const share = layout.share;
  // Magpie may write the agent connection to a different file on Windows or
  // Linux; `connections` lists the same candidates the supervisor reads.
  const connections = platform.current.connectionFiles(home);
  return {
    home,
    root,
    share,
    data: path.join(root, 'data'),
    database: path.join(root, 'data/bridge.db'),
    databaseWal: path.join(root, 'data/bridge.db-wal'),
    databaseShm: path.join(root, 'data/bridge.db-shm'),
    plist: layout.plist,
    systemdUnit: layout.systemdUnit || null,
    autostart: layout.autostart || null,
    status: path.join(root, 'status.json'),
    installation: path.join(root, 'installation.json'),
    autoSetup: path.join(root, 'auto-setup.json'),
    installJob: path.join(root, 'install-job.json'),
    installLog: path.join(root, 'install-job.log'),
    installExit: path.join(root, 'install-job.exit'),
    engineDownload: path.join(root, 'engine-download.json'),
    lastModel: path.join(root, 'last-model.json'),
    activation: path.join(root, 'activation.json'),
    retention: path.join(root, 'retention.json'),
    connection: connections[0],
    connections,
    supervisorPid: path.join(root, 'supervisor.lock/pid'),
    engineLog: path.join(root, 'engine.log'),
    supervisorLog: path.join(root, 'supervisor.log'),
    supervisorError: path.join(root, 'supervisor-error.log'),
    diagnostics: path.join(root, 'data', 'diagnostics'),
    remoteState: path.join(root, 'remote-ssh.json'),
    remoteRequest: path.join(root, 'remote-ssh-request.json'),
    settings: settingsFile(root),
    setup: path.join(repoRoot, 'setup.command'),
    repo: repoRoot
  };
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
// Magpie keeps its own cached copy of the plugin under node_modules and can
// keep the old host process alive while a marketplace update waits for a
// Magpie restart. A user may also have installed the backend from a source
// checkout. Both paths are valid package sources, so actions that run setup
// must pick the newest one: running the stale console copy's installer would
// silently downgrade the backend, and an older engine cannot open a database
// that a newer engine already migrated.
export function packageSourceVersion(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const value = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
    return /^\d+\.\d+\.\d+$/.test(value) ? value : null;
  } catch { return null; }
}
export function isPackageSource(dir) {
  if (!packageSourceVersion(dir)) return false;
  try {
    return fs.existsSync(path.join(dir, 'install.js')) || fs.existsSync(path.join(dir, 'setup.command'));
  } catch { return false; }
}
export function choosePackageSource(candidates, {fallback = null} = {}) {
  let best = null;
  let bestVersion = null;
  for (const candidate of candidates || []) {
    if (!isPackageSource(candidate)) continue;
    const value = packageSourceVersion(candidate);
    if (!best || compareVersions(value, bestVersion) > 0) {
      best = candidate;
      bestVersion = value;
    }
  }
  return best || fallback || (candidates || []).find(Boolean) || null;
}
export function resolveSetupSource(repoRoot, p = paths(repoRoot)) {
  const installed = readJson(p.installation)?.source;
  return choosePackageSource([installed, repoRoot], {fallback: repoRoot});
}
const readPid = (file) => {
  try {
    const value = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch { return null; }
};
const stat = (file) => {
  try {
    const s = fs.statSync(file);
    return {size: s.size, updated: s.mtime.toISOString()};
  } catch { return null; }
};
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function installJobFiles(p) {
  return {
    state: p.installJob || path.join(p.root, 'install-job.json'),
    log: p.installLog || path.join(p.root, 'install-job.log'),
    exit: p.installExit || path.join(p.root, 'install-job.exit')
  };
}

// The most useful installer failure line: curl's progress bar is written with
// `\r` and thousands of redraws, and the final line of a download failure is
// only the generic "check network" hint. Prefer the line naming the actual
// cause (SHA-256 mismatch, curl exit code, HTTP status, timeout …).
export function lastLogLine(text) {
  const lines = String(text || '').replace(/\r/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean)
    .filter((line) => !/^[#\s]*\d+(?:\.\d+)?%?$/.test(line)
      && !/^#+$/.test(line)
      && !/^#{2,}\s/.test(line));
  const failure = lines.slice().reverse().find((line) => /(失败|错误|不匹配|未受信任|未加入|未完成|无法|缺少|找不到|不存在|超时|timed out|ECONN|ENOTFOUND|EAI_AGAIN|curl 退出码|HTTP\s+\d{3}|校验|异常|failed|error|executable not found|not found|ENOENT|spawn)/i.test(line));
  return (failure || lines.slice(-1)[0] || '').slice(0, 300);
}

export function readEngineDownloadState(p) {
  const file = p.engineDownload || path.join(p.root, 'engine-download.json');
  const data = readJson(file);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return {
    asset: typeof data.asset === 'string' ? data.asset : null,
    url: typeof data.url === 'string' ? data.url : null,
    state: typeof data.state === 'string' ? data.state : null,
    failed: data.failed === true,
    error: typeof data.error === 'string' ? data.error : '',
    attempt: Number.isInteger(data.attempt) ? data.attempt : null,
    attempts: Number.isInteger(data.attempts) ? data.attempts : null,
    bytes: Number.isFinite(data.bytes) ? data.bytes : null,
    total: Number.isFinite(data.total) ? data.total : null,
    percent: Number.isFinite(data.percent) ? data.percent : null,
    updated: typeof data.updated === 'string' ? data.updated : null
  };
}

// Read the detached install job exactly like readUpdateState reads the
// one-click upgrade: the worker writes an exit marker, and a dead worker
// without one is a failed job, not an endless "running" lock.
export function readInstallJobState(p, {now = Date.now} = {}) {
  const files = installJobFiles(p);
  const saved = readJson(files.state);
  const stamp = typeof now === 'function' ? now() : now;
  if (!saved) {
    return {
      state: 'idle', action: null, version: null, from: null, to: null, attempt: null,
      startedAt: null, finishedAt: null, workerPid: null, exit: null,
      error: '', detail: '', errorText: '', logTail: '', progress: null
    };
  }
  const exitText = fs.existsSync(files.exit) ? String(fs.readFileSync(files.exit, 'utf8')).trim() : '';
  const exit = exitText === '' ? null : Number(exitText);
  const savedState = saved.state || 'idle';
  let state = savedState;
  let error = typeof saved.error === 'string' ? saved.error : '';
  if (state === 'running') {
    if (Number.isInteger(exit)) {
      state = exit === 0 ? 'done' : 'failed';
      if (exit !== 0) {
        error = exit === 124
          ? `命令超时（超过 ${Math.round(INSTALL_WORKER_TIMEOUT_MS / 60000)} 分钟）`
          : `命令退出码 ${exit}`;
      }
    } else if (!processAlive(saved.workerPid)) {
      // The worker writes the exit marker before exiting, so a missing marker
      // and a dead pid mean it was killed or the machine restarted.
      state = 'failed';
      error = '安装进程已退出，未留下完成标记';
    } else if (saved.startedAt && Number.isFinite(Date.parse(saved.startedAt)) && stamp - Date.parse(saved.startedAt) > INSTALL_RUNNING_LIMIT) {
      state = 'failed';
      error = `初始化超时（超过 ${Math.round(INSTALL_RUNNING_LIMIT / 60000)} 分钟）`;
    }
  }
  const finished = state === 'running' ? null : (saved.finishedAt || new Date(stamp).toISOString());
  if (state !== savedState) {
    try {
      atomic(files.state, JSON.stringify({...saved, state, finished, ...(error ? {error} : {})}, null, 2) + '\n');
    } catch { /* the poll result is still useful */ }
  }
  const tail = tailFile(files.log, {lines: state === 'running' ? 16 : 250, maxBytes: state === 'running' ? 8000 : 160000});
  const rawTail = String(tail?.text || '');
  const download = readEngineDownloadState(p);
  return {
    state,
    action: saved.action || 'setup',
    version: saved.version || saved.to || null,
    from: saved.from || null,
    to: saved.to || null,
    attempt: Number.isInteger(saved.attempt) ? saved.attempt : 1,
    startedAt: saved.startedAt || null,
    finishedAt: finished,
    workerPid: saved.workerPid || null,
    exit,
    error,
    detail: lastLogLine(rawTail),
    errorText: [error, lastLogLine(rawTail)].filter(Boolean).join('：'),
    logTail: redact(rawTail.replace(/\r/g, '\n')).slice(-4000),
    progress: download && !download.failed ? download : null,
    ...(download && download.failed ? {downloadFailed: true, downloadError: download.error || ''} : {})
  };
}

// Spawn the same detached worker the one-click upgrade uses. The worker keeps
// running if Magpie replaces its plugin host mid-activation, and the console
// follows install-job.json instead of holding a 180-second child timeout.
export function startInstallJob({repoRoot, p = paths(repoRoot), action = 'setup', attempt = 1, log = console.log, environment = process.env} = {}) {
  const files = installJobFiles(p);
  // Prefer the source the backend was installed from when it is newer than
  // this console's cached plugin copy (see resolveSetupSource). Otherwise a
  // restart from an old Magpie plugin host downgrades the service.
  const source = resolveSetupSource(repoRoot, p);
  if (source !== repoRoot) log(`install job uses installed source ${source} (console copy ${repoRoot})`);
  const {command, args, env: installerEnv = {}} = installerCommand(source, 'setup', {environment});
  if (!fs.existsSync(args[0])) throw new Error(`找不到 ${args[0]}`);
  const worker = path.join(here, 'update-worker.js');
  if (!fs.existsSync(worker)) throw new Error('缺少 update-worker.js，无法在后台初始化；请重新安装插件');
  fs.mkdirSync(p.root, {recursive: true, mode: 0o700});
  fs.rmSync(files.exit, {force: true});
  fs.writeFileSync(files.log, '', {mode: 0o600});
  const installed = readJson(p.installation)?.version || null;
  const manifest = readJson(path.join(source, 'package.json'))?.version || null;
  const child = spawn(process.execPath, [worker, command, JSON.stringify(args), files.log, files.exit], {
    cwd: source,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {...environment, TERM: 'dumb', BRIDGE_WORKER_TIMEOUT_MS: String(INSTALL_WORKER_TIMEOUT_MS), ...installerEnv}
  });
  child.on('error', (error) => log(`install worker spawn failed: ${error.message}`));
  child.unref();
  const state = {
    state: 'running',
    action,
    attempt,
    version: manifest,
    from: installed,
    to: manifest,
    startedAt: new Date().toISOString(),
    workerPid: child.pid,
    log: files.log,
    exit: files.exit
  };
  atomic(files.state, JSON.stringify(state, null, 2) + '\n');
  log(`install job started: action=${action} pid=${child.pid}`);
  return state;
}

async function waitForInstallJob(p, {pollMs = 600} = {}) {
  for (;;) {
    const job = readInstallJobState(p);
    if (job.state !== 'running') {
      const files = installJobFiles(p);
      const tail = tailFile(files.log, {lines: 400, maxBytes: 240000});
      const stdout = String(tail?.text || '').replace(/\r/g, '\n');
      if (job.state === 'done') return {ok: true, code: 0, stdout, stderr: '', error: '', job};
      return {ok: false, code: Number.isInteger(job.exit) ? job.exit : null, stdout, stderr: '', error: job.error || '后台初始化失败', detail: job.detail || '', job};
    }
    await wait(pollMs);
  }
}

function run(command, args, {timeout = 15000, env, windowsHide = true} = {}) {
  return new Promise((resolve) => {
    // windowsHide is a no-op off Windows; there it keeps the PowerShell pid
    // probe from flashing a console window on every status poll. GUI openers
    // (explorer.exe) must opt out: libuv maps windowsHide to SW_HIDE in
    // STARTUPINFO, which hides the folder window explorer creates (#71).
    execFile(command, args, {encoding: 'utf8', timeout, maxBuffer: 2 * 1024 * 1024, windowsHide, ...(env ? {env} : {})}, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: typeof error?.code === 'number' ? error.code : (error ? null : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error ? String(error.message || error) : ''
      });
    });
  });
}

function lastOutputLine(result) {
  const lines = String(result?.stderr || result?.stdout || result?.error || '')
    .replace(/\r/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean)
    .filter((line) => !/^[+~]/.test(line) && !/^(CategoryInfo|FullyQualifiedErrorId)/i.test(line));
  const meaningful = lines.find((line) => /error|错误|失败|denied|拒绝|cancel|取消|CertUtil|0x[0-9a-f]+/i.test(line));
  return (meaningful || lines.slice(-1)[0] || '').slice(0, 240);
}

// Find an engine binary that can create the CA files when 安装证书 is clicked
// before any complete installation exists.
function certificateEngineCandidates(repoRoot, p) {
  const candidates = [];
  const installation = readJson(p.installation);
  const integrity = readJson(path.join(repoRoot, 'integrity.json'));
  if (installation?.release) candidates.push(platform.enginePathFor(installation.release));
  candidates.push(platform.enginePathFor(repoRoot));
  if (integrity) {
    try { candidates.push(engineCachePath({root: p.root, target: p.share}, integrity)); } catch { /* no cache */ }
  }
  return [...new Set(candidates)];
}

async function ensureBridgeAuthority(repoRoot, p, {exec, environment, log}) {
  const cert = path.join(p.data, 'ca/ca.crt');
  if (fs.existsSync(cert)) return {cert, created: false, error: ''};
  const engine = certificateEngineCandidates(repoRoot, p).find((candidate) => fs.existsSync(candidate));
  if (!engine) return {cert, created: false, error: '尚未生成桥接证书：请先点「启动」完成初始化（需要先下载原生引擎）'};
  log(`正在初始化桥接证书（${engine}）…`);
  const init = await exec(engine, ['--init-ca'], {timeout: 30000, env: {...environment, CURSOR_BYOK_DATA_DIR: p.data}});
  if (!fs.existsSync(cert)) {
    const detail = lastOutputLine(init);
    return {cert, created: false, error: `生成桥接证书失败${detail ? `：${detail}` : ''}；请先点「启动」完成初始化`};
  }
  return {cert, created: true, error: ''};
}

// Console fallback for issue #53: initializeCertificate() only runs inside
// setup and its failure aborts the whole install. Retrying the trust step
// alone from the console works even while setup is blocked on it. Async so a
// UAC prompt waiting for the user never blocks the control server.
export async function installBridgeCertificate(repoRoot, {
  p = paths(repoRoot),
  exec = run,
  environment = process.env,
  plat = platform,
  log = () => {}
} = {}) {
  const lines = [];
  const say = (line) => { lines.push(line); log(line); };
  const result = {ok: false, trusted: false, already: false, method: '', cert: '', thumbprint: '', code: null, error: '', manualCommand: '', log: lines};
  if (!plat.IS_WIN) {
    result.error = '当前平台无需在控制台安装证书：请点「启动」完成初始化';
    return result;
  }
  const authority = await ensureBridgeAuthority(repoRoot, p, {exec, environment, log: say});
  result.cert = authority.cert;
  if (authority.error) { result.error = authority.error; say(authority.error); return result; }
  if (authority.created) say('已用原生引擎生成桥接证书');
  result.thumbprint = certificateThumbprint(authority.cert);
  result.manualCommand = `certutil -addstore -f Root "${authority.cert}"`;
  const powershell = powershellExecutable(environment);
  // Read the machine Root store through its registry key: reg.exe needs
  // neither elevation nor PowerShell, while the plugin host's PATH may not
  // contain WindowsPowerShell (issue #53). Only an actual install needs
  // PowerShell afterwards, and that resolves by absolute path.
  const reg = windowsRegExecutable(environment);
  const machineRootKey = windowsMachineRootKey(result.thumbprint);
  const probe = () => exec(reg, ['query', machineRootKey], {timeout: 30000});
  const trusted = async () => {
    const probeResult = await probe();
    const exit = Number.isInteger(probeResult?.status)
      ? probeResult.status
      : (Number.isInteger(probeResult?.code) ? probeResult.code : (probeResult?.ok === true ? 0 : null));
    return exit === 0 && String(probeResult?.stdout || '').toUpperCase().includes(result.thumbprint);
  };
  if (await trusted()) {
    result.ok = true;
    result.trusted = true;
    result.already = true;
    result.method = 'existing';
    say('桥接证书已在本机「受信任的根证书颁发机构」中，无需重复安装');
    return result;
  }
  // 1) Direct certutil succeeds when the plugin host already has administrator
  // rights (Magpie started as administrator) and avoids PowerShell entirely.
  const certutil = windowsCertutilExecutable(environment);
  await exec(certutil, ['-addstore', '-f', 'Root', authority.cert], {timeout: 60000});
  if (await trusted()) {
    result.ok = true;
    result.trusted = true;
    result.method = 'direct';
    say('已将桥接证书加入本机「受信任的根证书颁发机构」（当前进程已有管理员权限，无需管理员确认窗口）');
    return result;
  }
  // 2) One UAC elevation fallback, then re-read the machine Root store.
  say('正在将桥接证书加入本机「受信任的根证书颁发机构」；Windows 会弹出一次管理员确认窗口。私钥只保存在本机。');
  const elevated = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsTrustElevationScript(certutil, authority.cert)], {timeout: 150000});
  if (await trusted()) {
    result.ok = true;
    result.trusted = true;
    result.method = 'elevated';
    say('已将桥接证书加入本机「受信任的根证书颁发机构」');
    return result;
  }
  const detail = lastOutputLine(elevated);
  result.code = Number.isInteger(elevated?.code) ? elevated.code : null;
  result.error = `证书未加入本机受信任的根证书${detail ? `：${detail}` : ''}；可在管理员终端运行 ${result.manualCommand}，或双击证书选择「本地计算机 → 受信任的根证书颁发机构」手动导入`;
  say(result.error);
  return result;
}

async function commandOf(pid) {
  if (!alive(pid)) return '';
  const probe = platform.current.processCommand(pid);
  if (!probe) return '';
  const result = await run(probe.command, probe.args, {timeout: 5000});
  return result.ok ? result.stdout.trim() : '';
}

async function stopProcess(pid, marker, graceMs) {
  if (!alive(pid)) return false;
  const command = await commandOf(pid);
  if (!command.includes(marker)) return false;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { process.kill(pid, signal); } catch { return false; }
    const until = Date.now() + graceMs;
    while (Date.now() < until) {
      if (!alive(pid)) return true;
      await wait(150);
    }
  }
  return !alive(pid);
}

// Windows autostart has two user-level forms: the Startup-folder launcher and,
// when security software blocks that .vbs, a launcher beside the bridge state
// registered through HKCU Run. The panel must report either as "loaded".
async function windowsAutostartRegistered(p) {
  if (p.autostart && fs.existsSync(p.autostart)) return true;
  const launcher = path.join(p.root, 'supervisor-launch.vbs');
  if (!fs.existsSync(launcher)) return false;
  const reg = platform.current.reg();
  if (!reg) return false;
  const result = await run(reg, ['query', platform.windowsRunKey, '/v', LABEL], {timeout: 8000});
  return result.ok && String(result.stdout || '').includes(LABEL);
}

async function launchAgentState(repoRoot) {
  if (!platform.serviceSupported) return {registered: false, state: null, pid: null, supported: false};
  if (platform.IS_WIN) {
    // Windows autostart is a launcher script in the user's Startup folder,
    // not a scheduled task: creating an ONLOGON task needs elevation the
    // console cannot request.
    const p = paths(repoRoot);
    const pid = readPid(p.supervisorPid);
    const registered = await windowsAutostartRegistered(p);
    return {
      registered,
      state: pid ? (alive(pid) ? 'running' : 'stopped') : (registered ? 'ready' : null),
      pid,
      supported: true
    };
  }
  if (platform.IS_LINUX) {
    // A systemd unit and the detached fallback both write supervisor.lock, so
    // the pid answers "is it running" without shelling out on every poll. The
    // unit file answers "will it come back at login".
    const p = paths(repoRoot);
    const pid = readPid(p.supervisorPid);
    const registered = !!p.systemdUnit && fs.existsSync(p.systemdUnit);
    return {
      registered,
      state: pid ? (alive(pid) ? 'running' : 'stopped') : (registered ? 'ready' : null),
      pid,
      supported: true
    };
  }
  const domain = `gui/${process.getuid()}`;
  const result = await run('/bin/launchctl', ['print', `${domain}/${LABEL}`], {timeout: 10000});
  if (!result.ok) return {registered: false, state: null, pid: null, supported: true};
  const state = /state = ([^\n]+)/.exec(result.stdout)?.[1]?.trim() || null;
  const pid = Number(/pid = (\d+)/.exec(result.stdout)?.[1] || 0) || null;
  return {registered: true, state, pid, supported: true};
}

// Any candidate may be missing or damaged (a half-written file, a legacy
// location); the next one can still hold the live connection. Never stop at
// the first path that merely exists.
export function readConnection(candidates) {
  // Skip missing/malformed files, and prefer the newest valid candidate when
  // Windows/Linux have more than one connection.json location (issue #52).
  return chooseConnection(candidates)?.data ?? null;
}

function repositoryUrl(root) {
  const manifest = readJson(path.join(root, 'package.json'));
  const homepage = String(manifest?.homepage || '').trim();
  if (/^https:\/\/github\.com\//.test(homepage)) return homepage.replace(/#.*$/, '');
  const repository = String(manifest?.repository?.url || '');
  const match = /github\.com[/:]([^/]+)\/([^/.#?]+?)(?:\.git)?(?:#.*)?$/.exec(repository);
  return match ? `https://github.com/${match[1]}/${match[2]}` : '';
}

// Remember the last model Magpie actually connected so the console can offer
// a one-click reconnect after Magpie resets connection.json (for example when
// a plugin update reloads the agent). Only the model id is kept locally.
function rememberLastModel(p, model) {
  if (!p?.lastModel || typeof model !== 'string' || !model.trim()) return;
  try {
    const saved = readJson(p.lastModel);
    if (saved?.model === model) return;
    atomic(p.lastModel, JSON.stringify({model, updated: new Date().toISOString()}, null, 2) + '\n');
  } catch { /* best effort */ }
}

function safeConnection(repoRoot) {
  const p = paths(repoRoot);
  const data = readConnection(p.connections);
  if (!data) return {exists: false, blank: false};
  const enabled = data.enabled === true;
  const model = typeof data.model === 'string' ? data.model : null;
  if (enabled && model) rememberLastModel(p, model);
  return {
    exists: true,
    enabled,
    // `{}` (or any object without a live connection) is what Magpie may leave
    // after reloading an agent: surface it separately so the console can say
    // "connection is empty" instead of only "not connected".
    blank: !enabled && !data.gateway && !data.key && !data.model,
    model,
    models: Array.isArray(data.models) ? data.models.length : 0,
    // `models` above is a count for the overview. The console also needs the
    // catalogue itself to edit display names while the gateway is offline.
    modelList: Array.isArray(data.models)
      ? data.models
        .filter((entry) => entry && typeof entry.id === 'string' && entry.id)
        .map((entry) => ({id: entry.id, name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id}))
      : [],
    gateway: typeof data.gateway === 'string' ? data.gateway : null
  };
}

// The console can offer the Magpie catalogue before the agent is connected,
// so a fresh install never looks like a broken one: pick a model here and the
// supervisor starts the engine on its own. Magpie publishes its local gateway
// address in gateway.json and serves /v1/models without auth on loopback.
function gatewayBase(home) {
  return magpieGatewayBase(platform.current.magpieConfigDir(home));
}

export async function magpieCatalogue(home) {
  const base = gatewayBase(home);
  if (!base) throw new Error('Magpie 网关未运行，请先打开 Magpie');
  let response;
  try {
    response = await fetch(`${base}/v1/models`, {signal: AbortSignal.timeout(5000), redirect: 'error'});
  } catch (error) {
    throw new Error(`无法访问 Magpie 网关（${base}）：${String(error?.message || error)}`);
  }
  if (!response.ok) throw new Error(`Magpie 网关返回 HTTP ${response.status}`);
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body?.data)) throw new Error('Magpie 模型目录格式无效');
  return body.data
    .filter((entry) => entry && typeof entry.id === 'string' && entry.id)
    .map((entry) => ({
      id: entry.id,
      name: typeof entry.magpie_label === 'string' && entry.magpie_label
        ? entry.magpie_label
        : (typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : entry.id),
      // Declared context window (tokens) used to validate numeric Context presets.
      context: Number.isFinite(entry.context_window) && entry.context_window > 0 ? entry.context_window : null
    }));
}

// The console lists the whole Magpie catalogue (including models Magpie has
// not picked for this agent), so the table needs to know which ids actually
// reach the connected agent. Ask the gateway with the connection key — the
// same call the supervisor makes — and fall back to the copy recorded in
// connection.json when the gateway is unreachable. `null` means there is no
// active connection to compare against (the console then shows no badges).
async function connectedModelIds(p) {
  const connection = readConnection(p.connections);
  if (!connection || connection.enabled !== true) return null;
  try {
    const live = await gatewayModels(connection);
    if (Array.isArray(live?.models)) return live.models.map((model) => model.id);
  } catch { /* gateway offline or the recorded connection is mid-write */ }
  if (Array.isArray(connection.models)) {
    return connection.models
      .filter((model) => model && typeof model.id === 'string' && model.id)
      .map((model) => model.id);
  }
  return null;
}

// A single model check from the model table. The catalogue is refreshed first
// so a removed or renamed model is rejected before spending a request.
async function runModelTest(repoRoot, model) {
  const p = paths(repoRoot);
  const catalogue = await magpieCatalogue(p.home);
  if (!catalogue.some((entry) => entry.id === model)) throw new Error('该模型已不在 Magpie 目录中，请刷新后重试');
  const connection = readConnection(p.connections);
  if (!connection?.key || !connection?.gateway) throw new Error('尚未连接 Magpie 模型');
  const started = Date.now();
  const response = await fetch(`${connection.gateway.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${connection.key}`,
      'User-Agent': `cursor-magpie-bridge/${version}-model-test`
    },
    body: JSON.stringify({
      model,
      messages: [{role: 'user', content: 'Reply with exactly BRIDGE_OK. Do not call any tools.'}],
      max_tokens: 8,
      stream: false
    }),
    signal: AbortSignal.timeout(30000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Magpie 网关 HTTP ${response.status}`);
  return {
    model,
    latencyMs: Date.now() - started,
    text: String(body?.choices?.[0]?.message?.content || '').trim().slice(0, 200)
  };
}

// Connecting through Magpie's own CLI keeps `magpie ls`, its Agents page and
// the connection file in sync; writing the file ourselves would leave the
// app believing no model was chosen.
async function runMagpieConnect(model) {
  const magpie = platform.current.magpieExecutable();
  if (!magpie) throw new Error('找不到 Magpie 可执行文件；请在 Magpie → Agents 中选择模型');
  const result = await run(magpie, ['cursor-bridge', model], {timeout: 30000});
  if (!result.ok) {
    const detail = String(result.stderr || result.stdout || result.error || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^20\d\d[/-]/.test(line) && !line.includes('EADDRINUSE'))
      .slice(-1)[0];
    throw new Error(detail || 'Magpie 未能连接该模型');
  }
}

// The staged release carries a copy of integrity.json (install.js copies it
// beside bridge.js), so its engineVersion is what the installed engine binary
// reports. A source checkout without an installation falls back to the
// repository copy; older packages without the field simply show nothing.
function installedEngineVersion(repoRoot, installation) {
  const candidates = [];
  if (installation?.release) candidates.push(path.join(installation.release, 'integrity.json'));
  candidates.push(path.join(repoRoot, 'integrity.json'));
  for (const file of candidates) {
    const value = readJson(file)?.engineVersion;
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

async function overview(repoRoot, port) {
  const p = paths(repoRoot);
  const settings = readBridgeSettings(p.root);
  const installation = readJson(p.installation);
  const runtime = readJson(p.status);
  const supervisorPid = readPid(p.supervisorPid);
  const supervisorCommand = supervisorPid ? await commandOf(supervisorPid) : '';
  const enginePid = Number(runtime?.pid) || null;
  const engineCommand = enginePid ? await commandOf(enginePid) : '';
  const agent = await launchAgentState(repoRoot);
  const savedAutoSetup = readJson(p.autoSetup);
  const installedCurrent = installation?.version === version
    && !!installation?.release
    && fs.existsSync(path.join(installation.release, 'bridge.js'));
  // The auto-setup record only matters until this version is installed; once
  // the installation matches, a stale error or ok marker is ignored.
  const autoSetup = savedAutoSetup && savedAutoSetup.version === version && !installedCurrent
    ? {
      version: savedAutoSetup.version,
      state: savedAutoSetup.state || null,
      attempt: Number.isInteger(savedAutoSetup.attempt) ? savedAutoSetup.attempt : null,
      startedAt: savedAutoSetup.startedAt || null,
      finishedAt: savedAutoSetup.finishedAt || null,
      error: savedAutoSetup.error || null,
      logTail: typeof savedAutoSetup.log === 'string' ? savedAutoSetup.log.slice(-2000) : ''
    }
    : null;
  const packageIntegrity = readJson(path.join(repoRoot, 'integrity.json'));
  const targetEngineVersion = typeof packageIntegrity?.engineVersion === 'string' && packageIntegrity.engineVersion
    ? packageIntegrity.engineVersion : null;
  const installedVersion = typeof installation?.version === 'string' ? installation.version : null;
  // A stale Magpie plugin-host copy can serve the console while the backend is
  // already on a newer version installed from another source. Report that
  // separately from an unfinished upgrade so the panel does not claim the
  // newer backend is "升级未完成".
  const consoleStale = !!installedVersion && compareVersions(installedVersion, version) > 0;
  const upgradePending = installedVersion ? compareVersions(version, installedVersion) > 0 : true;
  const connection = safeConnection(repoRoot);
  const lastModel = readJson(p.lastModel)?.model || null;
  const installJobState = readInstallJobState(p);
  return {
    now: new Date().toISOString(),
    // Display identity of this machine (custom label or OS hostname); the
    // console header/tab title and the execution page read it from here.
    host: hostIdentity(settings),
    // `version` stays the installed backend version for older callers; the
    // console also receives the plugin package version so an unfinished
    // upgrade is visible instead of showing only the old 0.2.x number.
    version: installedVersion,
    packageVersion: version,
    upgradePending,
    consoleStale,
    targetEngineVersion,
    installation: installation ? {
      version: installation.version || null,
      installed: installation.installed || null,
      release: installation.release || null,
      source: installation.source || null
    } : null,
    autoSetup,
    installJob: {
      state: installJobState.state,
      action: installJobState.action,
      startedAt: installJobState.startedAt,
      finishedAt: installJobState.finishedAt,
      error: installJobState.error,
      detail: installJobState.detail
    },
    engineDownload: readEngineDownloadState(p),
    lastModel,
    runtime: runtime ? {
      state: runtime.state || null,
      // version is the build the supervisor process was started from. After a
      // plugin upgrade the old process keeps running until the service is
      // restarted, and it ignores settings fields it does not know yet.
      version: typeof runtime.version === 'string' ? runtime.version : null,
      model: runtime.model || null,
      models: Number(runtime.models) || 0,
      mode: runtime.mode || null,
      engineMode: runtime.engineMode || null,
      engineOfficialModels: typeof runtime.engineOfficialModels === 'boolean' ? runtime.engineOfficialModels : null,
      proxy: runtime.proxy || null,
      backend: runtime.backend || null,
      pid: Number(runtime.pid) || null,
      updated: runtime.updated || null,
      warning: runtime.warning || null,
      reason: runtime.reason || null
    } : null,
    supervisor: {
      pid: supervisorPid,
      alive: !!supervisorPid && alive(supervisorPid),
      expected: supervisorCommand.includes('bridge.js') && supervisorCommand.includes('supervise')
    },
    engine: {
      pid: enginePid,
      alive: !!enginePid && alive(enginePid),
      expected: engineCommand.includes('cursor-magpie-bridge'),
      version: installedEngineVersion(repoRoot, installation),
      targetVersion: targetEngineVersion
    },
    launchAgent: agent,
    platform: platform.platform,
    serviceSupported: platform.serviceSupported,
    connection,
    cursor: (() => {
      const version = grokBuildVersionFor({root: p.root, home: p.home});
      return {version, ...cursorCompatibility(version)};
    })(),
    // Actual Grok Build transport mode and why (new structured logs, the
    // grok-agents daemon log, then the legacy Agent Host network log). null
    // when none of those logs has a record yet.
    cursorNetwork: cursorNetworkFor(p.home, platform.platform, process.env),
    database: stat(p.database),
    retention: readJson(p.retention),
    settings: {
      values: settings,
      defaults: bridgeDefaults,
      promptDefaults: AI_ASSIST_PROMPT_DEFAULTS,
      rules: bridgeRules,
      modes: bridgeModes,
      subagentModes: bridgeSubagentModes,
      httpProtocols: bridgeHttpProtocols,
      file: p.settings
    },
    // Secret-free TOTP binding status per connection key (bound / recovery
    // codes left / pending bind). Secrets never leave execution-totp.json.
    executionTotp: executionTotpStatus(p.root, (settings.executionAccessKeys || []).map((entry) => entry.id)),
    paths: {
      configDir: p.root,
      installDir: p.share,
      plist: p.plist,
      systemdUnit: p.systemdUnit,
      repo: p.repo,
      setup: p.setup
    },
    logs: {
      engine: stat(p.engineLog),
      supervisor: stat(p.supervisorLog),
      error: stat(p.supervisorError)
    },
    control: {port, pid: process.pid, uptime: Math.round(process.uptime())}
  };
}

// The console host is already running on the runtime Magpie provides (its
// managed Bun, or node for a source checkout). Handing that executable to
// setup.command through MAGPIE_BUN keeps start/upgrade working when Magpie
// moves its runtime directory (0.1.7837 moved it to <config>/magpie/runtimes/bun),
// while an explicit MAGPIE_BUN from the user or service still wins.
export function installerHostEnv(environment = process.env) {
  if (String(environment.MAGPIE_BUN || '').trim()) return {};
  const runtime = String(process.execPath || '');
  if (!runtime) return {};
  try {
    fs.accessSync(runtime, fs.constants.X_OK);
    return {MAGPIE_BUN: runtime};
  } catch {
    return {};
  }
}

export function installerCommand(repoRoot, action, {environment = process.env, windows = platform.IS_WIN} = {}) {
  const p = paths(repoRoot);
  if (!windows) {
    // macOS and Linux share setup.command, which resolves Magpie's own Bun
    // runtime; Windows has no bash and runs install.js through the host.
    const bash = platform.current.bash() || '/bin/bash';
    return {command: bash, args: [p.setup, action], env: installerHostEnv(environment)};
  }
  return {command: process.execPath, args: [path.join(repoRoot, 'install.js'), action], env: {}};
}

// Start (or attach to) the detached install job and wait for its state file.
// The HTTP request no longer owns the installer: a Magpie host reload or a page
// refresh must not kill an upgrade mid-activation, and a slow engine download
// is no longer truncated at 180 seconds.
export function runSetup(repoRoot, {action = 'setup'} = {}) {
  if (!platform.serviceSupported) {
    return Promise.resolve({ok: false, code: null, stdout: '', stderr: '', error: `当前平台（${platform.platform}）暂不支持自动安装后台服务`});
  }
  const p = paths(repoRoot);
  try {
    const current = readInstallJobState(p);
    if (current.state !== 'running') startInstallJob({repoRoot, p, action});
  } catch (error) {
    return Promise.resolve({ok: false, code: null, stdout: '', stderr: '', error: String(error?.message || error)});
  }
  return waitForInstallJob(p);
}

// A failure is worth one automatic retry only when it can plausibly succeed on
// the next attempt (network hiccup, timeout, interrupted transfer). A bad hash,
// a 404 or a certificate refusal is deterministic and stops immediately.
export function isTransientInstallError(text) {
  const value = String(text || '');
  if (!value) return false;
  if (/HTTP\s*(400|401|403|404|410)\b/i.test(value)) return false;
  if (/SHA-256|证书|版本不一致|缺少 integrity|无法在|暂不支持|找不到 Magpie|权限|EACCES|EPERM|语法|标记块/i.test(value)) return false;
  return /下载失败|网络|超时|timed out|timeout|curl|fetch|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket|reset by peer|TLS|SSL|502|503|504|429|HTTP 5\d\d/i.test(value);
}

// First install and plugin upgrades (a Magpie marketplace update replaces the
// package without running setup) are initialised and started automatically, so
// the user never has to press 启动 first. The state file keeps the console
// informed and stops host reloads or a second panel from starting another
// installer for the same version; a transient download failure gets one
// automatic retry after a short backoff, while a deterministic failure is
// reported once instead of retrying in a loop (the user can still press 启动).
export function maybeAutoSetup(repoRoot, {log = console.log, setup = runSetup, alive: isAlive = alive, now = Date.now, sleep = wait, retryDelayMs = AUTO_SETUP_RETRY_MS} = {}) {
  if (!platform.serviceSupported) return Promise.resolve({state: 'skipped', reason: 'unsupported'});
  const p = paths(repoRoot);
  const installation = readJson(p.installation);
  const releaseReady = !!installation?.release && fs.existsSync(path.join(installation.release, 'bridge.js'));
  if (installation?.version === version && releaseReady) return Promise.resolve({state: 'skipped', reason: 'installed'});
  // Never let an older cached console copy auto-reinstall over a newer backend
  // (it would downgrade the engine and can break a migrated database).
  if (releaseReady && typeof installation?.version === 'string' && compareVersions(installation.version, version) > 0) {
    return Promise.resolve({state: 'skipped', reason: 'installed-newer'});
  }
  const saved = readJson(p.autoSetup);
  if (saved?.version === version) {
    if (saved.state === 'running' && Number.isInteger(saved.pid) && (saved.pid === process.pid || isAlive(saved.pid))) return Promise.resolve(saved);
    if (saved.state === 'failed') {
      const attempts = Number(saved.attempt) || 1;
      if (attempts >= AUTO_SETUP_ATTEMPTS || !isTransientInstallError(saved.error)) return Promise.resolve(saved);
    }
  }
  const priorFailed = saved?.version === version && saved.state === 'failed';
  const attempt = priorFailed ? Math.min((Number(saved.attempt) || 1) + 1, AUTO_SETUP_ATTEMPTS) : 1;
  const writeState = (entry) => {
    try { atomic(p.autoSetup, JSON.stringify(entry, null, 2) + '\n'); }
    catch (error) { log(`auto setup state write failed: ${error.message}`); }
  };
  const startedAt = new Date(now()).toISOString();
  writeState({version, state: 'running', pid: process.pid, attempt, startedAt});
  log(`auto setup: installing v${version}${attempt > 1 ? ` (attempt ${attempt}/${AUTO_SETUP_ATTEMPTS})` : ''}`);
  const runAttempt = (currentAttempt, stamp) => Promise.resolve()
    .then(() => setup(repoRoot))
    .then(async (result) => {
      const current = readJson(p.autoSetup);
      if (current?.version !== version || current?.pid !== process.pid) return current || {state: 'skipped'};
      const logText = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      const detail = lastLogLine(logText);
      const baseError = result.error || '后台初始化失败';
      // The worker reports a generic exit code; surface its last line
      // (the download/certificate error the installer printed) to the console.
      const error = /^命令(退出码|超时)/.test(baseError) && detail
        ? `${baseError}：${detail.slice(0, 240)}`
        : baseError;
      if (result.ok) {
        const next = {version, state: 'ok', pid: null, attempt: currentAttempt, startedAt: stamp, finishedAt: new Date(now()).toISOString()};
        writeState(next);
        log('auto setup: ok');
        return next;
      }
      if (currentAttempt < AUTO_SETUP_ATTEMPTS && isTransientInstallError(error)) {
        const nextAttempt = currentAttempt + 1;
        const delay = Math.max(0, Number(retryDelayMs) || 0);
        writeState({
          version, state: 'running', pid: process.pid, attempt: nextAttempt,
          startedAt: new Date(now()).toISOString(),
          retryAt: new Date(now() + delay).toISOString()
        });
        log(`auto setup: retrying in ${Math.round(delay / 1000)}s (attempt ${nextAttempt}/${AUTO_SETUP_ATTEMPTS})`);
        if (delay > 0) await sleep(delay);
        const waiting = readJson(p.autoSetup);
        if (waiting?.version !== version || waiting?.pid !== process.pid || Number(waiting?.attempt) !== nextAttempt) {
          return waiting || {state: 'skipped'};
        }
        return runAttempt(nextAttempt, new Date(now()).toISOString());
      }
      const next = {
        version, state: 'failed', pid: null, attempt: currentAttempt, startedAt: stamp,
        finishedAt: new Date(now()).toISOString(), error, log: logText.slice(-4000)
      };
      writeState(next);
      log(`auto setup: failed (${error})`);
      return next;
    })
    .catch((error) => {
      const next = {
        version, state: 'failed', pid: null, attempt: currentAttempt, startedAt: stamp,
        finishedAt: new Date(now()).toISOString(), error: String(error?.message || error)
      };
      writeState(next);
      log(`auto setup: failed (${next.error})`);
      return next;
    });
  return runAttempt(attempt, startedAt);
}

// One-click upgrades run the installer in a detached worker: Magpie replaces
// its plugin host when the environment changes, and a child of that host would
// die with it mid-activation. The console polls the state file instead of
// waiting on a long request that the host swap can abort.
const UPDATE_RUNNING_LIMIT = 15 * 60 * 1000;
function updateFiles(p) {
  return {
    state: path.join(p.root, 'update.json'),
    log: path.join(p.root, 'update.log'),
    exit: path.join(p.root, 'update.exit')
  };
}
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}
export function readUpdateState(p) {
  const files = updateFiles(p);
  const saved = readJson(files.state);
  if (!saved) return {ok: true, state: 'idle', installed: readJson(p.installation)?.version || null};
  const installed = readJson(p.installation)?.version || null;
  const exitText = fs.existsSync(files.exit) ? String(fs.readFileSync(files.exit, 'utf8')).trim() : '';
  const exit = exitText === '' ? null : Number(exitText);
  const tail = tailFile(files.log, {lines: 30});
  let state = saved.state || 'idle';
  let error = saved.error || '';
  if (state === 'running') {
    if (Number.isInteger(exit)) {
      state = exit === 0 ? 'done' : 'failed';
      if (exit !== 0) error = `安装失败（退出码 ${exit}）`;
    } else if (!processAlive(saved.workerPid)) {
      // The worker writes the exit marker before exiting, so a missing marker
      // and a dead pid mean it was killed or the machine restarted.
      state = 'failed';
      error = '升级进程已退出，未留下完成标记';
    } else if (saved.started && Number.isFinite(Date.parse(saved.started)) && Date.now() - Date.parse(saved.started) > UPDATE_RUNNING_LIMIT) {
      state = 'failed';
      error = '升级超时（超过 15 分钟）';
    }
  }
  const finished = state === 'running' ? null : (saved.finished || new Date().toISOString());
  if (state !== saved.state) {
    try {
      atomic(files.state, JSON.stringify({...saved, state, finished, ...(error ? {error} : {})}, null, 2) + '\n');
    } catch { /* the poll result is still useful */ }
  }
  return {
    ok: true,
    state,
    from: saved.from || null,
    to: saved.to || null,
    started: saved.started || null,
    finished,
    installed,
    error,
    log: files.log,
    logTail: redact(String(tail?.text || '').slice(-2000))
  };
}
function startDetachedSetup({source, p, from, to}) {
  const {command, args, env: installerEnv = {}} = installerCommand(source, 'setup');
  if (!fs.existsSync(args[0])) throw new Error(`找不到 ${args[0]}`);
  const worker = path.join(source, 'control/update-worker.js');
  if (!fs.existsSync(worker)) throw new Error('缺少 update-worker.js，无法在后台升级；请重新安装插件');
  const files = updateFiles(p);
  fs.mkdirSync(p.root, {recursive: true, mode: 0o700});
  fs.rmSync(files.exit, {force: true});
  fs.writeFileSync(files.log, '', {mode: 0o600});
  const child = spawn(process.execPath, [worker, command, JSON.stringify(args), files.log, files.exit], {
    cwd: source,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {...process.env, TERM: 'dumb', ...installerEnv}
  });
  child.unref();
  const state = {
    state: 'running',
    from,
    to,
    started: new Date().toISOString(),
    workerPid: child.pid,
    log: files.log,
    exit: files.exit
  };
  atomic(files.state, JSON.stringify(state, null, 2) + '\n');
  return state;
}

function runStatus(repoRoot) {
  const p = paths(repoRoot);
  if (!platform.serviceSupported) {
    // No service manager on this platform, but status.json is still the
    // source of truth a manually started bridge writes.
    const text = fs.existsSync(p.status) ? fs.readFileSync(p.status, 'utf8') : '未安装或尚未运行';
    return Promise.resolve({ok: true, code: 0, stdout: text, stderr: '', error: ''});
  }
  const {command, args, env: installerEnv = {}} = installerCommand(repoRoot, 'status');
  if (!fs.existsSync(args[0])) {
    return Promise.resolve({ok: false, code: null, stdout: '', stderr: '', error: `找不到 ${args[0]}`});
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: {...process.env, TERM: 'dumb', ...installerEnv},
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      resolve({ok: false, code: null, stdout: '', stderr: '', error: '状态命令超时'});
    }, 20000);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ok: false, code: null, stdout, stderr, error: String(error.message || error)});
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0
        ? {ok: true, code: 0, stdout, stderr, error: ''}
        : {ok: false, code, stdout, stderr, error: `命令退出码 ${code ?? '未知'}`});
    });
  });
}

export async function stopBridge(repoRoot) {
  const p = paths(repoRoot);
  const failures = [];
  const serviceErrors = [];
  // A manually started bridge has no service unit. Asking the manager anyway
  // fails with "not loaded" while nothing is running, which must not read as a
  // failed stop; only involve it when this installation registered one.
  if (platform.IS_WIN) {
    if (p.autostart && fs.existsSync(p.autostart)) {
      const result = await run('schtasks', ['/End', '/TN', platform.serviceName], {timeout: 15000});
      if (!result.ok) serviceErrors.push(`停止计划任务失败：${result.error || result.stderr || result.stdout}`);
    }
  } else if (platform.IS_LINUX) {
    const systemctl = platform.current.systemctl();
    if (systemctl && p.systemdUnit && fs.existsSync(p.systemdUnit)) {
      const result = await run(systemctl, ['--user', 'stop', LABEL], {timeout: 30000});
      if (!result.ok) serviceErrors.push(`停止 systemd 服务失败：${result.error || result.stderr || result.stdout}`);
    }
  } else if (platform.serviceSupported && p.plist && fs.existsSync(p.plist)) {
    // launchd sends SIGTERM and waits up to the plist's ExitTimeOut (20s)
    // before SIGKILL; give bootout more room than that so its result reflects
    // the supervisor's real exit instead of a client-side timeout.
    const result = await run('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], {timeout: 25000});
    if (!result.ok) serviceErrors.push(`停止 launchd 服务失败：${result.error || result.stderr || result.stdout}`);
  }
  const targets = [];
  const supervisorPid = readPid(p.supervisorPid);
  // The supervisor's graceful stop() can wait up to engineStopTimeoutMs (12s)
  // for the engine before its finally block runs; a shorter grace here would
  // SIGKILL it mid-teardown (see the injected-file cleanup below).
  if (supervisorPid) targets.push({pid: supervisorPid, marker: 'bridge.js', graceMs: 20000, label: '监管进程'});
  const runtime = readJson(p.status);
  const enginePid = Number(runtime?.pid) || null;
  if (enginePid) targets.push({pid: enginePid, marker: 'cursor-magpie-bridge', graceMs: 5000, label: '引擎进程'});
  for (const target of targets) {
    // stopProcess refuses to signal a pid whose command no longer matches the
    // marker. That is a safety guard, not proof of success: alive() decides.
    const stopped = await stopProcess(target.pid, target.marker, target.graceMs);
    if (!stopped && alive(target.pid)) failures.push(`${target.label}未能终止（pid ${target.pid}）`);
  }
  // A service-manager error only explains a stop that actually left a recorded
  // process behind; otherwise it is noise from a service that was never loaded.
  if (serviceErrors.length && targets.some((target) => alive(target.pid))) failures.push(...serviceErrors);
  if (failures.length === 0) {
    // A supervisor killed before its finally block (SIGKILL after the grace
    // window, crash, external kill) cannot clean up after itself. Remove the
    // injected environment file and the Grok CLI model block explicitly so a
    // stopped bridge never leaves the Agents Window hook pointing at a dead
    // proxy port (issue #37). The shell rc hook itself stays: without
    // agent-env it is a no-op, and the next start rewrites the file.
    removeAgentEnv(p.root);
    try { removeGrokConfig({home: p.home}); } catch { /* best effort; the supervisor hook already logs */ }
    // An explicit stop is not a brief restart: end Cursor's Agent Host daemon
    // if it still carries the bridge proxy, otherwise Cursor keeps the cached
    // Magpie model list after a restart (issue #52). Isolated roots (tests,
    // portable copies) must never touch the real machine's daemon.
    if (p.home === os.homedir()) {
      try {
        const lastProxy = typeof runtime?.lastProxy === 'string' ? runtime.lastProxy : '';
        const disconnectedAt = Date.parse(runtime?.disconnectedAt || '') || Date.now();
        reapStaleAgentHostDaemon({home: p.home, environment: process.env, plat: platform.platform, proxy: lastProxy, disconnectedAt});
      } catch { /* best effort */ }
    }
  }
  return {stopped: failures.length === 0, failures};
}

// The engine or the supervisor counts as "bridge running". The cleanup worker
// uses this to decide whether it must stop and later restart the bridge; the
// console uses the same answer, so both never disagree about what was running.
export function bridgeRunning(repoRoot) {
  const p = paths(repoRoot);
  const runtime = readJson(p.status);
  const enginePid = Number(runtime?.pid) || null;
  const supervisorPid = readPid(p.supervisorPid);
  return (!!enginePid && alive(enginePid)) || (!!supervisorPid && alive(supervisorPid));
}

// The console's last-resort button. An upgrade or a corrupted runtime state can
// leave the service pointing at a release whose supervisor never comes back,
// and the normal stop/start path refuses to touch processes it has no pid for.
// This path stops the service, kills every stray process from this install's
// releases, backs up and clears the runtime state, then runs setup from
// scratch. User parameters (bridge-settings.json) and the Magpie connection
// (connection.json) are deliberately preserved; the database and logs too.
const RESET_STATE_ENTRIES = ['status.json', 'effective.json', 'agent-env', 'agent-env.cmd', 'settings-journal.json', 'supervisor.lock', 'daemon-reap.json'];

function resetStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

// Reduce `ps`/PowerShell output to the pids that belong to this install:
// - anything launched from <share>/releases (the staged supervisor/engine);
// - the native engine binary by name (a copy left outside releases);
// - a manual `bridge.js supervise` from this very source tree.
// The Magpie host that serves this console runs control/host.js, so it can
// never match; the current process and its parent are excluded as well.
export function parseBridgeProcesses(output, {share, repoRoot, selfPid = process.pid, parentPid = process.ppid} = {}) {
  // Process listings use the host separator, but a command line may carry the
  // other one (Git Bash, mixed launchers). Normalizing both the expected paths
  // and each command keeps the sweep exact on Windows and POSIX alike.
  const normalize = (value) => String(value).replaceAll('\\', '/');
  const releaseRoot = normalize(share ? path.join(share, 'releases') : '');
  const sourceBridge = normalize(repoRoot ? path.join(repoRoot, 'bridge.js') : '');
  const matches = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2].trim();
    const normalized = normalize(command);
    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid || pid === parentPid) continue;
    const ours = (releaseRoot && normalized.includes(releaseRoot))
      || normalized.includes('cursor-magpie-bridge')
      || (sourceBridge && normalized.includes(sourceBridge) && normalized.includes('supervise'));
    if (ours) matches.push({pid, command});
  }
  return matches;
}

async function listBridgeProcesses(p, exec = run) {
  if (platform.IS_WIN) {
    // Windows ships Windows PowerShell but pwsh-only setups exist; reuse the
    // same lookup the installer uses instead of assuming powershell.exe.
    const powershell = platform.findExecutable(['powershell.exe', 'powershell', 'pwsh']);
    if (!powershell) return [];
    const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';
    const result = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {timeout: 15000});
    if (!result.ok) return [];
    try {
      const rows = JSON.parse(result.stdout || '[]');
      const lines = (Array.isArray(rows) ? rows : [rows])
        .filter((row) => row && typeof row.ProcessId !== 'undefined')
        .map((row) => `${row.ProcessId} ${row.CommandLine || ''}`);
      return parseBridgeProcesses(lines.join('\n'), {share: p.share, repoRoot: p.repo});
    } catch { return []; }
  }
  const result = await exec('ps', ['-axo', 'pid=,command='], {timeout: 8000});
  if (!result.ok) return [];
  return parseBridgeProcesses(result.stdout, {share: p.share, repoRoot: p.repo});
}

async function killBridgeStragglers(p, exec = run) {
  const listed = await listBridgeProcesses(p, exec);
  const killed = [];
  for (const {pid} of listed) {
    try { process.kill(pid, 'SIGTERM'); killed.push(pid); } catch { /* already gone */ }
  }
  const until = Date.now() + 3000;
  while (Date.now() < until && listed.some(({pid}) => alive(pid))) await wait(150);
  for (const {pid} of listed) {
    if (!alive(pid)) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  return killed;
}

function backupResetState(p, backupDir) {
  fs.mkdirSync(backupDir, {recursive: true, mode: 0o700});
  const copied = [];
  for (const name of RESET_STATE_ENTRIES) {
    const source = path.join(p.root, name);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(backupDir, name), {recursive: true});
    copied.push(name);
  }
  return copied;
}

function clearResetState(p) {
  const warnings = [];
  const restore = {ok: true, error: ''};
  const journal = path.join(p.root, 'settings-journal.json');
  try {
    restoreProxy(journal);
  } catch (error) {
    // A malformed settings.json is exactly what this button is for: keep it
    // from blocking the fresh start and tell the user what still needs fixing.
    restore.ok = false;
    restore.error = String(error.message || error);
    warnings.push(`Cursor 代理设置未能还原（${restore.error}）；请检查 settings.json 语法，桥接重新连接后会重写代理项`);
  }
  for (const name of RESET_STATE_ENTRIES) {
    try { fs.rmSync(path.join(p.root, name), {recursive: true, force: true}); }
    catch (error) { warnings.push(`${name} 未能删除：${error.message}`); }
  }
  return {restore, warnings};
}

export async function resetBridge(repoRoot, {
  stop = stopBridge,
  setup = runSetup,
  exec = run,
  kill = killBridgeStragglers,
  now = () => new Date()
} = {}) {
  const p = paths(repoRoot);
  const warnings = [];
  // bootout first: a KeepAlive job would otherwise respawn the supervisor the
  // moment the stray sweep kills it.
  const stopped = await stop(repoRoot);
  if (stopped?.failures?.length) warnings.push(`常规停止未完成：${stopped.failures.join('；')}；已转为强制清理`);
  const stragglers = await kill(p, exec);
  const backup = path.join(p.root, 'backups', `reset-${resetStamp(now())}`);
  let backedUp = [];
  try {
    backedUp = backupResetState(p, backup);
  } catch (error) {
    return {
      ok: false, code: null, stdout: '', stderr: '',
      error: `无法创建重置备份（${error.message}），已中止；后台已停止，运行态文件未改动`,
      reset: {backup, backedUp, processes: stragglers, restore: null, warnings}
    };
  }
  const cleared = clearResetState(p);
  warnings.push(...cleared.warnings);
  const result = await setup(repoRoot);
  return {
    ...result,
    error: result.ok ? '' : [result.error || '重新安装或启动后台服务失败', result.detail].filter(Boolean).join('：'),
    reset: {backup, backedUp, processes: stragglers, restore: cleared.restore, warnings}
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...corsHeaders(res.req)
  });
  res.end(JSON.stringify(body));
}

// A hand-edited rc file can leave the marker block orphaned or duplicated.
// install/remove refuse to touch it (see hookStructure), and this message is
// what turns that refusal into an actionable error instead of "ok: true".
function corruptHookError(path) {
  return `${path || 'rc 文件'} 中的桥接标记块已损坏（BEGIN/END 缺失、重复或顺序颠倒）；请手工删除孤立的标记后重试`;
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  return {
    'access-control-allow-origin': origin === 'null' ? 'null' : origin || 'null',
    'access-control-allow-headers': `content-type, ${TOKEN_HEADER}`,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'vary': 'Origin'
  };
}

function readBody(req, {limit = MAX_BODY} = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const fail = (message, statusCode) => {
      if (settled) return;
      settled = true;
      const error = new Error(message);
      error.statusCode = statusCode;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // Keep draining instead of destroying the request: the 413 is written
        // on this same connection, and a reset socket would hide it.
        req.resume();
        fail('请求体过大', 413);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (!chunks.length) {
        settled = true;
        return resolve({});
      }
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return fail('请求不是合法的 JSON', 400); }
      settled = true;
      // A literal `null` body would crash every caller that reads a field.
      resolve(parsed === null ? {} : parsed);
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

// Binary uploads (manual engine import) are streamed to disk instead of being
// buffered in memory: a release asset is up to ~45 MB unpacked.
function readBinaryBody(req, file, {limit = ENGINE_IMPORT_LIMIT} = {}) {
  return new Promise((resolve, reject) => {
    let fd;
    try { fd = fs.openSync(file, 'w', 0o600); }
    catch (error) { reject(error); return; }
    let size = 0;
    let settled = false;
    const fail = (message, statusCode) => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch { /* already closed */ }
      const error = new Error(message);
      error.statusCode = statusCode;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        req.resume();
        fail(`引擎文件过大（上限 ${Math.round(limit / 1024 / 1024)} MB）`, 413);
        return;
      }
      try { fs.writeSync(fd, chunk); }
      catch (error) { fail(String(error?.message || error), 500); }
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch { /* already closed */ }
      if (size === 0) {
        const error = new Error('未收到引擎文件');
        error.statusCode = 400;
        reject(error);
        return;
      }
      resolve({size});
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch { /* already closed */ }
      reject(error);
    });
  });
}


const here = path.dirname(fileURLToPath(import.meta.url));

// The two CLI status panels run blocking probes (`--version` spawns, `ps`
// lookups and config reads). The console opens both on load and refreshes
// them after an action, so concurrent panels would repeat the same work. A
// short TTL collapses those bursts while still surfacing external changes.
const STATUS_CACHE_TTL = 8000;

export function createTtlCache({ttl = STATUS_CACHE_TTL, now = Date.now} = {}) {
  const entries = new Map();
  return {
    get(key, probe) {
      const hit = entries.get(key);
      if (hit && now() - hit.at < ttl) return hit.value;
      const value = probe();
      entries.set(key, {at: now(), value});
      return value;
    },
    clear() {
      entries.clear();
    }
  };
}

// Remote-SSH state combines the saved host list, the SSH hosts shown by the
// IDE/Agents Window, and the supervisor's live tunnel/profile snapshot. The
// console only reads here; enabling or resyncing writes settings or a request
// file that the supervisor consumes on its next loop pass.
export function remoteSshOverview(p) {
  const settings = readBridgeSettings(p.root);
  const remote = normalizeRemoteSsh(settings.remoteSsh);
  const state = readRemoteState(p.root);
  const runtime = readJson(p.status);
  const map = new Map();
  for (const entry of discoverSshHosts({home: p.home, plat: platform.platform, environment: process.env})) {
    map.set(entry.name, {name: entry.name, sources: entry.sources, missing: false});
  }
  for (const host of remote.hosts) {
    if (!map.has(host)) map.set(host, {name: host, sources: [], missing: true});
  }
  for (const host of Object.keys(state.hosts || {})) {
    if (validRemoteHost(host) && !map.has(host)) map.set(host, {name: host, sources: [], missing: true});
  }
  const enabled = new Set(remote.hosts);
  const hosts = [...map.values()].map((entry) => ({
    name: entry.name,
    sources: entry.sources,
    missing: entry.missing,
    enabled: enabled.has(entry.name),
    state: state.hosts?.[entry.name] || null
  })).sort((a, b) => (Number(b.enabled) - Number(a.enabled)) || a.name.localeCompare(b.name));
  const ssh = platform.findExecutable(['ssh'], {plat: platform.platform, environment: process.env});
  return {
    ok: true,
    settings: remote,
    defaults: {port: DEFAULT_REMOTE_PORT},
    hosts,
    proxy: typeof runtime?.proxy === 'string' ? runtime.proxy : null,
    ssh: {available: !!ssh, path: ssh || null},
    stateUpdated: state.updated || null
  };
}

// The execution service is supervised by the bridge background process
// (bridge.js supervise). The console only records intent; a start/stop request
// must be picked up by a live supervisor or it would never take effect.
async function supervisorProcessAlive(p) {
  const pid = readPid(p.supervisorPid);
  if (!pid || !alive(pid)) return false;
  const command = await commandOf(pid);
  return command.includes('bridge.js');
}

// Target of the console's 实时执行 button. The execution page lives in its own
// loopback service (control/execution-server.js); a saved remote link wins
// (managed tunnel or manual external entry), otherwise the configured local
// port. Links stay plain: the connection key is typed into the page's access
// gate (or its dynamic code is), never embedded as a URL fragment.
export function executionOpenUrl(settings = {}) {
  const remote = typeof settings?.executionRemoteUrl === 'string' ? settings.executionRemoteUrl.trim() : '';
  if (remote && !/\s/.test(remote)) {
    try {
      const url = new URL(remote);
      if (url.protocol === 'http:' || url.protocol === 'https:') return remote;
    } catch { /* malformed remote link falls back to the local port */ }
  }
  const rawPort = Number(settings?.executionPort);
  const port = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 3590;
  return `http://127.0.0.1:${port}/`;
}

// Diagnostics exports share the capacity budget with logs and temp dumps;
// every export (and the periodic retention worker) trims the oldest bundles.
function pruneDiagnosticsAfterExport(p, log) {
  try {
    const capacity = pruneCapacity({root: p.root, settings: readBridgeSettings(p.root)});
    const line = capacitySummaryLine(capacity);
    if (line) log?.(`[bridge] ${line}`);
  } catch { /* capacity cleanup is best effort */ }
}

export function createControlServer({
  repoRoot,
  port,
  log = console.log,
  connectAgent = runMagpieConnect,
  certificateInstaller = installBridgeCertificate,
  now = Date.now,
  // Tests replace the blocking readers to observe cache behaviour; production
  // always uses the real status functions.
  statusProbes = {},
  // Tests inject a fake sender for POST /api/execution-tunnel/test-mail.
  sendTestMail = sendTunnelTestMail
}) {
  const readGrokStatus = statusProbes.grok || grokCliStatus;
  const readAgentStatus = statusProbes.agent || agentStatus;
  const readAgentsWindowStatus = statusProbes.agentsWindow || agentsWindowStatus;
  const readOrcaStatus = statusProbes.orca || orcaStatus;
  const grokStatusCache = createTtlCache({ttl: STATUS_CACHE_TTL, now});
  const cursorAgentStatusCache = createTtlCache({ttl: STATUS_CACHE_TTL, now});
  // A successful action rewrites files the probes read; drop the memoised
  // snapshot so the next panel refresh reflects the action immediately.
  const sendGrokChange = (res, status, payload) => {
    if (status < 400) grokStatusCache.clear();
    return sendJson(res, status, payload);
  };
  const sendCursorAgentChange = (res, status, payload) => {
    if (status < 400) cursorAgentStatusCache.clear();
    return sendJson(res, status, payload);
  };
  const token = randomBytes(32).toString('hex');
  const repoUrl = repositoryUrl(repoRoot);
  const htmlFile = path.join(here, 'ui.html');
  const readAsset = (name, type) => {
    const file = path.join(here, name);
    if (!fs.existsSync(file)) return null;
    return {body: fs.readFileSync(file), type};
  };
  // One exclusive job at a time. The lock is a record instead of a bare label
  // so /api/status can show a second console (or a reloaded page) what is
  // running and since when; otherwise the buttons look idle while the server
  // refuses every action.
  let busy = null;
  const BUSY_ALERT_MS = 60 * 60 * 1000;
  const cleanupStatusFile = path.join(paths(repoRoot).data, 'cleanup-status.json');

  // Cleanup runs in a detached worker so it survives a Magpie restart. Its
  // status file, not this process, is the source of truth for that one job.
  function cleanupStatus() {
    try { return JSON.parse(fs.readFileSync(cleanupStatusFile, 'utf8')); } catch { return null; }
  }

  function cleanupRunning() {
    const status = cleanupStatus();
    if (!status || status.finishedAt) return null;
    return Number(status.pid) > 0 && alive(Number(status.pid)) ? status : null;
  }

  function cleanupSnapshot() {
    const status = cleanupStatus();
    if (!status) return null;
    if (!status.finishedAt && !(Number(status.pid) > 0 && alive(Number(status.pid)))) {
      // The worker was killed (host quit, crash) before writing a result. The
      // console must not wait forever for a job that no longer exists.
      return {
        ...status,
        stale: true,
        finishedAt: status.updatedAt || status.startedAt || new Date(now()).toISOString(),
        ok: false,
        error: status.error || '清理进程已退出，未完成清理'
      };
    }
    return status;
  }

  function installJobNow() {
    return readInstallJobState(paths(repoRoot), {now});
  }

  function runningInstallJob() {
    const job = installJobNow();
    return job.state === 'running' ? job : null;
  }

  function busyActive() {
    return !!busy || !!cleanupRunning() || !!runningInstallJob();
  }

  // The detached worker finishes outside this process, so the overview and
  // database caches must be dropped when its result first appears; otherwise
  // the panel would keep showing the pre-cleanup statistics.
  let cleanupSeenFinish = '';
  function noteCleanupFinished() {
    const status = cleanupStatus();
    const finished = status?.finishedAt || '';
    if (!finished || finished === cleanupSeenFinish) return;
    cleanupSeenFinish = finished;
    databaseEpoch += 1;
    databaseCache = {at: 0, data: null, deep: false};
    databasePending = null;
    overviewCache = {at: 0, data: null, pending: null};
  }

  // The install worker finishes outside this process; drop the cached
  // overview once so the version card reflects the result immediately.
  let installJobSeen = 'idle';
  function noteInstallJobFinished(job) {
    const signature = `${job?.state || 'idle'}|${job?.finishedAt || ''}`;
    if (signature === installJobSeen) return;
    installJobSeen = signature;
    if (job?.state === 'done' || job?.state === 'failed') {
      overviewCache = {at: 0, data: null, pending: null};
    }
  }

  function beginBusy(label) {
    const entry = {label, startedAt: now(), alert: null};
    // A large VACUUM legitimately runs for minutes; an hour means the lock
    // leaked. Log the culprit instead of failing later requests in silence.
    entry.alert = setTimeout(() => {
      if (busy === entry) log(`busy lock held for over an hour: ${label}`);
    }, BUSY_ALERT_MS);
    entry.alert.unref?.();
    busy = entry;
    return entry;
  }

  function endBusy(entry) {
    if (entry?.alert) clearTimeout(entry.alert);
    if (busy === entry) busy = null;
  }

  // The status response samples the install job once and passes that snapshot
  // here: re-reading it while the overview awaits could report no busy lock
  // alongside a job that still says "running" in the same payload.
  function busyInfo(job = runningInstallJob()) {
    const active = job?.state === 'running' ? job : null;
    const jobProgress = active?.progress ? {...active.progress} : null;
    const jobExtra = active ? {action: active.action, ...(jobProgress ? {progress: jobProgress} : {})} : {};
    if (busy) {
      return {
        label: busy.label,
        startedAt: new Date(busy.startedAt).toISOString(),
        elapsedMs: Math.max(0, now() - busy.startedAt),
        ...jobExtra
      };
    }
    const running = cleanupRunning();
    if (running) {
      const started = Date.parse(running.startedAt);
      return {
        label: '数据库清理',
        startedAt: running.startedAt,
        elapsedMs: Math.max(0, now() - (Number.isFinite(started) ? started : now())),
        phase: running.phase || '',
        ...jobExtra
      };
    }
    if (active) {
      const started = Date.parse(active.startedAt);
      return {
        label: INSTALL_JOB_ACTIONS[active.action] || '后台初始化',
        startedAt: active.startedAt || new Date(now()).toISOString(),
        elapsedMs: Math.max(0, now() - (Number.isFinite(started) ? started : now())),
        ...jobExtra
      };
    }
    return null;
  }

  function busyReply(res) {
    const info = busyInfo();
    return sendJson(res, 409, {
      ok: false,
      code: 'busy',
      busy: info,
      error: `正在执行「${info?.label || '其他操作'}」，请稍候`
    });
  }

  function spawnCleanupWorker({scope, olderThanDays, vacuum, backup}) {
    const child = spawn(process.execPath, [
      path.join(here, 'cleanup-worker.js'),
      '--repo', repoRoot,
      '--scope', scope,
      '--days', String(olderThanDays),
      '--vacuum', vacuum ? '1' : '0',
      '--backup', backup ? '1' : '0'
    ], {
      cwd: repoRoot,
      env: {...process.env},
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    return child;
  }

  let ownPort = port;
  // Content-byte statistics scan the whole database (seconds on a multi-GB
  // file), so concurrent panels share one read and a short-lived cache.
  let databaseCache = {at: 0, data: null, deep: false};
  let databasePending = null;
  let databaseEpoch = 0;
  const DATABASE_CACHE_MS = 20000;
  // /api/status is polled every five seconds per open console, and each miss
  // spawns ps/launchctl. A two-second cache collapses concurrent panels into
  // one snapshot without making the panel feel stale.
  let overviewCache = {at: 0, data: null, pending: null};
  let settingsQueue = Promise.resolve();
  // Cloudflare tunnel helper state for this console process: the one-shot
  // cloudflared install job and a small cache of the probed binary version.
  let cloudflaredInstall = {running: false, error: ''};
  let cloudflaredVersionCache = {path: '', version: '', at: 0};

  async function cloudflaredStatusFor(p, settings) {
    const binary = findCloudflaredExecutable({root: p.root, settings, environment: process.env, home: p.home});
    if (!binary.available) return {...binary, version: ''};
    const stamp = Date.now();
    if (cloudflaredVersionCache.path !== binary.path || stamp - cloudflaredVersionCache.at > 60000) {
      cloudflaredVersionCache = {path: binary.path, version: await probeCloudflaredVersion(binary.path), at: stamp};
    }
    return {...binary, version: cloudflaredVersionCache.version};
  }

  async function waitForTunnel(p, predicate, timeoutMs) {
    const began = Date.now();
    let status = null;
    while (Date.now() - began < timeoutMs) {
      status = readExecutionTunnelStatus({root: p.root});
      if (predicate(status)) return status;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return status || readExecutionTunnelStatus({root: p.root});
  }

  async function waitForHtmlPreviewTunnel(p, predicate, timeoutMs) {
    const began = Date.now();
    let status = null;
    while (Date.now() - began < timeoutMs) {
      status = readHtmlPreviewTunnelStatus({root: p.root});
      if (predicate(status)) return status;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return status || readHtmlPreviewTunnelStatus({root: p.root});
  }
  let updateCache = {at: 0, data: null};
  // 「检查更新」forces a GitHub lookup, but a held-down button must not burn
  // the unauthenticated 60/hour quota: reuse the last forced answer for a
  // few seconds. A forced check after the normal 10-minute cache still goes
  // to GitHub.
  let updateForcedAt = 0;
  const FORCE_MIN_GAP = 10 * 1000;

  function cachedOverview() {
    if (overviewCache.data && Date.now() - overviewCache.at < 2000) {
      return Promise.resolve(overviewCache.data);
    }
    if (!overviewCache.pending) {
      overviewCache.pending = overview(repoRoot, ownPort)
        .then((data) => {
          overviewCache = {at: Date.now(), data, pending: null};
          return data;
        })
        .catch((error) => {
          overviewCache.pending = null;
          throw error;
        });
    }
    return overviewCache.pending;
  }

  async function buildDiagnostics() {
    const p = paths(repoRoot);
    const snapshot = await cachedOverview();
    const logs = {};
    for (const [name, file] of Object.entries({engine: p.engineLog, supervisor: p.supervisorLog, error: p.supervisorError})) {
      const tail = tailFile(file, {lines: 300});
      logs[name] = {
        exists: tail.exists,
        size: tail.size,
        updated: tail.updated,
        truncated: tail.truncated,
        text: redact(tail.text)
      };
    }
    const hints = new Map();
    for (const entry of Object.values(logs)) {
      for (const hint of classify(entry.text)) hints.set(hint.id, hint);
    }
    const runtime = readJson(p.status) || {};
    // A live warning in status.json (stale selected model, gateway outage) is
    // not always repeated in the log tails; classify it as well so the
    // diagnostics bundle always carries the actionable hint.
    for (const hint of classify(typeof runtime.warning === 'string' ? runtime.warning : '')) hints.set(hint.id, hint);
    const connected = ['connected', 'standby'].includes(runtime.state);
    let cursorProxy = null;
    try {
      const cursorSettings = document(platform.current.cursorSettings(p.home)).data;
      if (typeof cursorSettings?.['http.proxy'] === 'string') cursorProxy = cursorSettings['http.proxy'];
    } catch { /* unreadable settings are reported elsewhere */ }
    const injection = {
      connected,
      cursorProxy,
      journalExists: fs.existsSync(path.join(p.root, 'settings-journal.json')),
      agentEnvExists: fs.existsSync(path.join(p.root, 'agent-env')) || fs.existsSync(path.join(p.root, 'agent-env.cmd')),
      launchEntryInstalled: platform.IS_WIN
        ? Boolean(windowsLaunchEntryStatus({root: p.root, home: p.home}).installed)
        : false,
      // The Agent Host daemon keeps the model list and the environment it was
      // spawned with; a stale one keeps the Magpie list after disconnect.
      agentHostDaemon: agentHostDaemonSnapshot({
        home: p.home,
        environment: process.env,
        plat: platform.platform,
        proxy: typeof runtime.lastProxy === 'string' ? runtime.lastProxy : ''
      })
    };
    for (const hint of diagnoseInjection(injection)) hints.set(hint.id, hint);
    const integrity = readJson(path.join(p.repo, 'integrity.json'));
    // Engine log lines from analytics can be tens of kilobytes each, so the
    // 300-line display tail may cover only a few seconds. Scan a wider tail
    // for the request/tool-call associations (issue #38).
    const associationTail = tailFile(p.engineLog, {lines: 2000, maxBytes: 2 * 1024 * 1024});
    return {
      ok: true,
      generated: new Date().toISOString(),
      platform: {platform: process.platform, arch: process.arch, release: os.release()},
      versions: {plugin: snapshot.version, engine: integrity?.engineVersion || null},
      overview: snapshot,
      settings: readBridgeSettings(p.root),
      logs,
      injection,
      hints: [...hints.values()],
      retention: readJson(p.retention),
      timeline: readTimeline(p.root).events,
      remoteSsh: readRemoteState(p.root),
      associations: extractAssociations(redact(associationTail.text))
    };
  }

  function repositorySlug() {
    const manifest = readJson(path.join(repoRoot, 'package.json'));
    const url = String(manifest?.repository?.url || '');
    const match = /github\.com[/:]([^/]+)\/([^/.#?]+?)(?:\.git)?(?:#.*)?$/.exec(url);
    return match ? `${match[1]}/${match[2]}` : null;
  }

  async function latestRelease(slug) {
    const headers = {'accept': 'application/vnd.github+json', 'user-agent': `cursor-magpie-bridge/${version}`};
    try {
      const response = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
        headers,
        signal: AbortSignal.timeout(8000)
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.message || `GitHub API HTTP ${response.status}`);
      const latestTag = String(body?.tag_name || '');
      if (!latestTag) throw new Error('GitHub Release 缺少版本号');
      return {
        latestTag,
        url: typeof body?.html_url === 'string' ? body.html_url : null,
        name: typeof body?.name === 'string' ? body.name : null,
        published: typeof body?.published_at === 'string' ? body.published_at : null
      };
    } catch (apiError) {
      // GitHub's unauthenticated API allows 60 requests an hour per IP, and a
      // NAT or proxy shares that count with everyone behind it. The release
      // page's redirect answers the same question without the API quota; only
      // the release name and date are missing.
      const response = await fetch(`https://github.com/${slug}/releases/latest`, {
        method: 'HEAD',
        redirect: 'follow',
        headers: {'user-agent': `cursor-magpie-bridge/${version}`},
        signal: AbortSignal.timeout(8000)
      }).catch(() => null);
      const match = response?.ok ? /\/releases\/tag\/([^/?#]+)/.exec(response.url || '') : null;
      if (!match) throw apiError;
      return {latestTag: decodeURIComponent(match[1]), url: response.url, name: null, published: null};
    }
  }

  async function updateStatus({force = false} = {}) {
    const now = Date.now();
    if (!force && updateCache.data && now - updateCache.at < 10 * 60 * 1000) return updateCache.data;
    if (force && updateCache.data && now - updateForcedAt < FORCE_MIN_GAP) return updateCache.data;
    const slug = repositorySlug();
    if (!slug) throw new Error('package.json 中没有可识别的 GitHub 仓库地址');
    const release = await latestRelease(slug);
    const latestTag = release.latestTag;
    const latest = latestTag.replace(/^v/, '');
    if (!latest) throw new Error('GitHub Release 缺少版本号');
    const p = paths(repoRoot);
    const installation = readJson(p.installation);
    const current = String(installation?.version || version);
    const source = installation?.source || repoRoot;
    // A one-click upgrade needs a source checkout whose origin is this
    // repository. Uncommitted edits do not block it: `git merge --ff-only`
    // refuses instead of overwriting when they would collide, and the POST
    // handler reports that refusal verbatim.
    const hasEntry = fs.existsSync(path.join(source, 'setup.command')) || fs.existsSync(path.join(source, 'install.js'));
    const mode = hasEntry ? 'source' : 'unknown';
    let canUpgrade = false;
    let command = '';
    if (mode === 'source' && fs.existsSync(path.join(source, '.git'))) {
      const origin = await run('git', ['-C', source, 'remote', 'get-url', 'origin'], {timeout: 8000});
      const matches = origin.ok && String(origin.stdout).includes(slug);
      canUpgrade = compareVersions(latest, current) > 0 && matches;
      const setup = platform.IS_WIN ? `node "${path.join(source, 'install.js')}" setup` : `bash "${path.join(source, 'setup.command')}"`;
      command = `git -C "${source}" fetch --tags origin && git -C "${source}" merge --ff-only ${latestTag} && ${setup}`;
    } else {
      const magpie = platform.current.magpieExecutable();
      command = magpie ? `${magpie} plugin update` : 'magpie plugin update';
    }
    const data = {
      ok: true,
      current,
      latest,
      latestTag,
      updateAvailable: compareVersions(latest, current) > 0,
      url: release.url,
      name: release.name || `v${latest}`,
      published: release.published,
      mode,
      canUpgrade,
      command
    };
    updateCache = {at: Date.now(), data};
    if (force) updateForcedAt = Date.now();
    return data;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${ownPort}`);
      const host = String(req.headers.host || '').toLowerCase();
      if (host !== `127.0.0.1:${ownPort}` && host !== `localhost:${ownPort}`) {
        res.writeHead(421, {'content-type': 'text/plain; charset=utf-8'});
        return res.end('misdirected request');
      }
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== 'null' && origin !== `http://127.0.0.1:${ownPort}` && origin !== `http://localhost:${ownPort}`) {
        res.writeHead(403, {'content-type': 'text/plain; charset=utf-8'});
        return res.end('origin not allowed');
      }

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, {ok: true, port: ownPort});
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {...corsHeaders(req), 'access-control-max-age': '600'});
        return res.end();
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        // A blank page in Magpie can be a frame that never reached the control
        // service; the User-Agent (Edg/... in WebView2, Chrome/... in a browser)
        // tells support which window asked for the console.
        log(`console page requested (${String(req.headers['user-agent'] || 'unknown').slice(0, 120)})`);
        const html = fs.readFileSync(htmlFile, 'utf8')
          .replace('__CONTROL_TOKEN__', token)
          .replace('__CONTROL_PORT__', String(ownPort))
          .replace('__REPO_URL__', JSON.stringify(repoUrl));
        // A sandboxed frame has an opaque origin, where CSP 'self' matches
        // nothing. Name the loopback sources explicitly or ui.css/ui.js are
        // refused and the page falls back to unstyled HTML with no handlers.
        // 'self' stays for magpie web, where Magpie's service proxy rewrites it
        // to the proxied address the browser can reach.
        const origin = `http://127.0.0.1:${ownPort}`;
        const alt = `http://localhost:${ownPort}`;
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': `default-src 'none'; script-src 'self' ${origin} ${alt} 'unsafe-inline'; style-src 'self' ${origin} ${alt} 'unsafe-inline'; img-src 'self' ${origin} ${alt} data:; connect-src 'self' ${origin} ${alt}; font-src 'self' ${origin} ${alt}; base-uri 'none'; form-action 'none'; frame-ancestors 'self' wails: http://wails.localhost http://localhost:* http://127.0.0.1:*`
        });
        return res.end(html);
      }

      if (req.method === 'GET' && (url.pathname === '/ui.css' || url.pathname === '/ui.js' || url.pathname === '/qr.js')) {
        const asset = readAsset(url.pathname.slice(1), url.pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
        if (!asset) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, {'content-type': asset.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
        return res.end(asset.body);
      }

      if (url.pathname.startsWith('/api/')) {
        const got = Buffer.from(String(req.headers[TOKEN_HEADER] || ''));
        const want = Buffer.from(token);
        if (got.length !== want.length || !timingSafeEqual(got, want)) {
          return sendJson(res, 403, {ok: false, error: '控制口令无效'});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/status') {
        noteCleanupFinished();
        const job = installJobNow();
        noteInstallJobFinished(job);
        return sendJson(res, 200, {
          ok: true,
          overview: await cachedOverview(),
          busy: busyInfo(job),
          cleanup: cleanupSnapshot(),
          job
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/account') {
        const p = paths(repoRoot);
        const backend = readJson(p.status)?.backend || null;
        const running = await cursorRunning();
        if (!backend) {
          return sendJson(res, 200, {ok: true, connected: false, cursorRunning: running, account: null});
        }
        try {
          const response = await fetch(`${String(backend).replace(/\/$/, '')}/__byok-api__/account`, {signal: AbortSignal.timeout(5000)});
          const data = await response.json();
          return sendJson(res, 200, {ok: true, connected: true, cursorRunning: running, account: data?.account || null});
        } catch (error) {
          return sendJson(res, 200, {
            ok: true,
            connected: false,
            cursorRunning: running,
            account: null,
            error: `引擎账号接口不可达：${String(error?.message || error)}`
          });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/account/switch') {
        const body = await readBody(req);
        const mode = String(body.mode || '');
        if (mode !== 'virtual' && mode !== 'real') {
          return sendJson(res, 400, {ok: false, error: `未知的账号模式：${mode || '空'}`});
        }
        const p = paths(repoRoot);
        const backend = readJson(p.status)?.backend || null;
        if (!backend) {
          return sendJson(res, 503, {ok: false, error: '桥接尚未连接：请先启动桥接后再切换账号'});
        }
        // The client rewrites its own login state while it runs, so close it
        // before writing the account rows and relaunch it once the switch is
        // written. The user confirms the restart in the console dialog.
        const wasRunning = await cursorRunning();
        if (wasRunning) {
          const quit = await quitCursor();
          if (!quit.ok) {
            log(`account switch: ${mode} failed (cursor quit: ${quit.error})`);
            return sendJson(res, 500, {
              ok: false,
              code: 'cursor-quit-failed',
              error: `未能自动退出 Grok Build（Cursor）：${quit.error}；请手动退出后重试。`
            });
          }
        }
        let response = null;
        let data = null;
        let failure = '';
        try {
          response = await fetch(`${String(backend).replace(/\/$/, '')}/__byok-api__/account/switch`, {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({mode}),
            signal: AbortSignal.timeout(15000)
          });
          data = await response.json().catch(() => null);
          if (!response.ok || !data?.ok) failure = data?.error || `引擎返回 HTTP ${response.status}`;
        } catch (error) {
          failure = `引擎账号接口不可达：${String(error?.message || error)}`;
        }
        log(`account switch: ${mode} ${failure ? 'failed' : 'ok'}`);
        // On failure while the app was running, bring Cursor back so the user
        // is not left without it; otherwise leave a non-running app closed.
        const launch = (wasRunning || !failure) ? await launchCursor({home: p.home}) : {ok: false, error: null};
        if (failure) {
          return sendJson(res, response && !response.ok ? response.status : 502, {
            ok: false,
            error: failure,
            restarted: wasRunning && launch.ok,
            launched: launch.ok,
            launchError: launch.ok ? null : launch.error
          });
        }
        return sendJson(res, 200, {
          ...data,
          restarted: wasRunning && launch.ok,
          launched: launch.ok,
          launchError: launch.ok ? null : launch.error
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/settings') {
        const p = paths(repoRoot);
        return sendJson(res, 200, {ok: true, settings: readBridgeSettings(p.root), defaults: bridgeDefaults, promptDefaults: AI_ASSIST_PROMPT_DEFAULTS, rules: bridgeRules, modes: bridgeModes, subagentModes: bridgeSubagentModes, takeoverModes: bridgeTakeoverModes, httpProtocols: bridgeHttpProtocols, file: p.settings});
      }

      if (req.method === 'POST' && url.pathname === '/api/settings') {
        // Model display names can list up to 200 entries; the default 16 KiB
        // body cap would reject a legitimate save.
        const body = await readBody(req, {limit: 256 * 1024});
        // Serialise writes so two panels saving at once cannot interleave
        // read-modify-write and leave the file with the older payload.
        const job = settingsQueue.then(() => {
          try {
            // The console has separate forms for run parameters and model
            // preferences; each posts only its own fields. Merge over the
            // current file so one form never resets the other's values, while
            // an explicitly posted {} still clears a list.
            const p = paths(repoRoot);
            // Locked read-modify-write: a corrupt settings file is rejected by
            // patch() (no silent write-back of defaults), and concurrent key /
            // tunnel backfill writers cannot drop each other's fields.
            const saved = patchBridgeSettings(p.root, (current) => {
              const incoming = {...body};
              // While the supervised tunnel owns executionRemoteUrl (and stays
              // on after this save), ignore manual edits from the generic form.
              const tunnelAfter = incoming.executionTunnel !== undefined ? incoming.executionTunnel === 'on' : current.executionTunnel === 'on';
              if (tunnelAfter) delete incoming.executionRemoteUrl;
              return {...current, ...incoming};
            });
            // The overview snapshot embeds the saved settings; drop the cache so
            // the status call that follows a save never echoes the old values.
            overviewCache = {at: 0, data: null, pending: null};
            // The saved intent takes effect immediately; when Orca is open the
            // result is "pending" and the supervisor retries after it exits.
            let orca = null;
            try {
              orca = reconcileOrca({home: p.home, root: p.root, takeover: saved.orcaTakeover});
            } catch (error) {
              orca = {ok: false, reason: 'error', error: String(error.message || error)};
            }
            // Display names, order and hidden models also shape the Grok menu;
            // refresh its marked block here so a save reaches both CLIs.
            try {
              const connection = readConnection(p.connections);
              if (saved.grokTakeover === 'on' && connection) {
                installGrokConfig({home: p.home, connection, preferences: saved});
              }
            } catch { /* a grok write must never fail the settings save */ }
            log(`bridge settings saved: ${JSON.stringify(redactSettingsForLog(saved))}`);
            return {status: 200, body: {ok: true, settings: saved, orca}};
          } catch (error) {
            return {status: 400, body: {ok: false, error: String(error.message || error)}};
          }
        });
        settingsQueue = job.then(() => {}, () => {});
        const result = await job;
        return sendJson(res, result.status, result.body);
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-keys') {
        const p = paths(repoRoot);
        let body;
        try { body = await readBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const action = String(body.action || '').trim();
        const job = settingsQueue.then(() => {
          let created = null;
          try {
            const saved = patchBridgeSettings(p.root, (current) => {
              const keys = Array.isArray(current.executionAccessKeys) ? [...current.executionAccessKeys] : [];
              const findIndex = (id) => keys.findIndex((entry) => entry && entry.id === id);
              const bad = (status, message) => {
                const error = new Error(message);
                error.statusCode = status;
                return error;
              };
              if (action === 'add') {
                if (keys.length >= EXECUTION_ACCESS_KEY_MAX) throw bad(400, `连接密钥最多 ${EXECUTION_ACCESS_KEY_MAX} 个`);
                const manual = typeof body.key === 'string' ? body.key.trim() : '';
                let value = manual;
                if (value) {
                  if (!EXECUTION_ACCESS_KEY_PATTERN.test(value)) throw bad(400, '连接密钥需为 16–64 位字母、数字、下划线或连字符');
                  if (keys.some((entry) => entry.key === value)) throw bad(400, '连接密钥不能重复');
                } else {
                  value = generateExecutionAccessKey();
                }
                let id = generateExecutionKeyId();
                while (keys.some((entry) => entry.id === id)) id = generateExecutionKeyId();
                let name = typeof body.name === 'string' ? body.name.trim() : '';
                if (name.length > EXECUTION_ACCESS_NAME_LIMIT) throw bad(400, `连接密钥名称不能超过 ${EXECUTION_ACCESS_NAME_LIMIT} 个字符`);
                if (!name) name = `设备 ${keys.length + 1}`;
                created = {id, name, key: value, enabled: true, createdAt: Date.now()};
                keys.push(created);
                return {
                  ...current,
                  executionAccessKeys: keys,
                  executionAccessRequired: true,
                  executionDefaultKeyId: current.executionDefaultKeyId || id
                };
              }
              if (action === 'update') {
                const id = String(body.id || '').trim();
                const index = findIndex(id);
                if (index < 0) throw bad(404, '未找到该连接密钥');
                const next = {...keys[index]};
                if (body.name !== undefined) {
                  const name = String(body.name ?? '').trim();
                  if (name.length > EXECUTION_ACCESS_NAME_LIMIT) throw bad(400, `连接密钥名称不能超过 ${EXECUTION_ACCESS_NAME_LIMIT} 个字符`);
                  next.name = name;
                }
                if (body.enabled !== undefined) {
                  if (typeof body.enabled !== 'boolean') throw bad(400, '连接密钥启用状态需为开关值');
                  next.enabled = body.enabled;
                }
                if (body.authMode !== undefined) {
                  if (!EXECUTION_AUTH_MODES.includes(body.authMode)) throw bad(400, '认证方式需为 key、totp 或 key+totp');
                  if (body.authMode !== 'key') {
                    // The totp modes need a confirmed binding in execution-totp.json.
                    const store = readExecutionTotpStore(p.root);
                    if (!store.ok || !store.keys?.[id]?.secret) throw bad(400, '请先为该密钥绑定动态密码');
                  }
                  next.authMode = body.authMode;
                }
                keys[index] = next;
                const armedAfter = current.executionAccessRequired === true && keys.some((entry) => entry.enabled === true);
                return {...current, executionAccessKeys: keys, ...(armedAfter ? {} : {executionTunnel: 'off'})};
              }
              if (action === 'regenerate') {
                const index = findIndex(String(body.id || '').trim());
                if (index < 0) throw bad(404, '未找到该连接密钥');
                let value = generateExecutionAccessKey();
                while (keys.some((entry) => entry.key === value)) value = generateExecutionAccessKey();
                keys[index] = {...keys[index], key: value};
                return {...current, executionAccessKeys: keys};
              }
              if (action === 'remove') {
                const id = String(body.id || '').trim();
                const index = findIndex(id);
                if (index < 0) throw bad(404, '未找到该连接密钥');
                keys.splice(index, 1);
                const armedAfter = current.executionAccessRequired === true && keys.some((entry) => entry.enabled === true);
                return {
                  ...current,
                  executionAccessKeys: keys,
                  executionDefaultKeyId: current.executionDefaultKeyId === id ? '' : current.executionDefaultKeyId,
                  ...(armedAfter ? {} : {executionTunnel: 'off'})
                };
              }
              if (action === 'set-default') {
                const id = String(body.id || '').trim();
                if (findIndex(id) < 0) throw bad(404, '未找到该连接密钥');
                return {...current, executionDefaultKeyId: id};
              }
              if (action === 'set-required') {
                if (typeof body.required !== 'boolean') throw bad(400, '连接密钥校验开关需为开关值');
                const armedAfter = body.required === true && keys.some((entry) => entry.enabled === true);
                return {
                  ...current,
                  executionAccessRequired: body.required,
                  ...(armedAfter ? {} : {executionTunnel: 'off'})
                };
              }
              throw bad(400, '未知操作');
            });
            if (action === 'remove') {
              // Drop the deleted key's TOTP binding too; orphan records would
              // otherwise linger in the 0600 file forever.
              try { removeExecutionTotp(p.root, String(body.id || '').trim()); } catch { /* status filters by live key ids */ }
            }
            overviewCache = {at: 0, data: null, pending: null};
            log(`execution keys updated: action=${action} count=${saved.executionAccessKeys.length} required=${saved.executionAccessRequired}`);
            return {status: 200, body: {ok: true, settings: saved, ...(created ? {key: created} : {})}};
          } catch (error) {
            return {status: Number(error?.statusCode) || 400, body: {ok: false, error: String(error?.message || error)}};
          }
        });
        settingsQueue = job.then(() => {}, () => {});
        const result = await job;
        return sendJson(res, result.status, result.body);
      }

      // Per-key TOTP dynamic-password bindings (Microsoft Authenticator et al).
      // Secrets only travel console -> browser once during the binding dialog
      // and never come back from this API; status carries booleans only.
      if (req.method === 'GET' && url.pathname === '/api/execution-totp') {
        const p = paths(repoRoot);
        try {
          const settings = readBridgeSettings(p.root);
          const ids = (settings.executionAccessKeys || []).map((entry) => entry.id);
          return sendJson(res, 200, {ok: true, ...executionTotpStatus(p.root, ids)});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-totp') {
        const p = paths(repoRoot);
        let body;
        try { body = await readBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const action = String(body.action || '').trim();
        const id = String(body.id || '').trim();
        const job = settingsQueue.then(() => {
          try {
            const settings = readBridgeSettings(p.root);
            const keys = Array.isArray(settings.executionAccessKeys) ? settings.executionAccessKeys : [];
            const entry = keys.find((item) => item && item.id === id);
            const bad = (status, message) => {
              const error = new Error(message);
              error.statusCode = status;
              return error;
            };
            if (!entry) throw bad(404, '未找到该连接密钥');
            const totpState = () => executionTotpStatus(p.root, keys.map((item) => item.id)).keys;
            if (action === 'begin') {
              // Label only: Microsoft Authenticator shows "issuer (account)";
              // keeping the account short keeps the otpauth URI inside the
              // console's QR encoder (byte mode up to version 10, 213 bytes).
              const account = entry.name || '设备';
              const started = beginExecutionTotp(p.root, id, {issuer: 'Grok Build Bridge', account, now: Date.now()});
              log(`execution totp begin: id=${id}`);
              return {status: 200, body: {ok: true, secret: started.secret, uri: started.uri, account, totp: totpState()}};
            }
            if (action === 'confirm') {
              const code = String(body.code ?? '').trim();
              const result = confirmExecutionTotp(p.root, id, code, {now: Date.now()});
              if (!result.ok) throw bad(400, result.error || '动态码校验失败');
              let saved = settings;
              if ((entry.authMode || 'key') === 'key') {
                // Freshly bound: turn on two-factor by default; the console can
                // switch to TOTP-only or back to key-only at any time.
                saved = patchBridgeSettings(p.root, (current) => {
                  const nextKeys = (current.executionAccessKeys || []).map((item) => (item.id === id ? {...item, authMode: 'key+totp'} : item));
                  return {...current, executionAccessKeys: nextKeys};
                });
              }
              overviewCache = {at: 0, data: null, pending: null};
              log(`execution totp confirmed: id=${id}`);
              return {status: 200, body: {ok: true, recoveryCodes: result.recoveryCodes, settings: saved, totp: totpState()}};
            }
            if (action === 'cancel') {
              const result = cancelExecutionTotp(p.root, id);
              if (!result.ok) throw bad(500, result.error || '取消失败');
              overviewCache = {at: 0, data: null, pending: null};
              return {status: 200, body: {ok: true, settings, totp: totpState()}};
            }
            if (action === 'remove') {
              const result = removeExecutionTotp(p.root, id);
              if (!result.ok) throw bad(500, result.error || '解绑失败');
              let saved = settings;
              if ((entry.authMode || 'key') !== 'key') {
                saved = patchBridgeSettings(p.root, (current) => {
                  const nextKeys = (current.executionAccessKeys || []).map((item) => (item.id === id ? {...item, authMode: 'key'} : item));
                  return {...current, executionAccessKeys: nextKeys};
                });
              }
              overviewCache = {at: 0, data: null, pending: null};
              log(`execution totp removed: id=${id}`);
              return {status: 200, body: {ok: true, settings: saved, totp: totpState()}};
            }
            throw bad(400, '未知操作');
          } catch (error) {
            return {status: Number(error?.statusCode) || 400, body: {ok: false, error: String(error?.message || error)}};
          }
        });
        settingsQueue = job.then(() => {}, () => {});
        const result = await job;
        return sendJson(res, result.status, result.body);
      }

      if (req.method === 'GET' && url.pathname === '/api/execution-tunnel') {
        const p = paths(repoRoot);
        try {
          const settings = readBridgeSettings(p.root);
          const tunnel = readExecutionTunnelStatus({root: p.root, settings});
          let execution = {running: false, port: settings.executionPort};
          try {
            const execStatus = await readExecutionServiceStatus({root: p.root, settings});
            execution = {running: Boolean(execStatus.running), port: execStatus.port};
          } catch { /* the tunnel status still renders without the service probe */ }
          return sendJson(res, 200, {
            ...tunnel,
            cloudflared: await cloudflaredStatusFor(p, settings),
            install: {...cloudflaredInstall},
            execution,
            supervisorRunning: await supervisorProcessAlive(p)
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取隧道状态失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-tunnel/start') {
        const p = paths(repoRoot);
        try {
          const settings = readBridgeSettings(p.root);
          if (!(await supervisorProcessAlive(p))) {
            return sendJson(res, 409, {ok: false, code: 'supervisor-not-running', supervisorRunning: false, error: '桥接后台服务未运行：请先在控制台顶部点「启动」'});
          }
          if (!executionTunnelArmed(settings)) {
            return sendJson(res, 409, {ok: false, code: 'access-key-required', error: '请先添加并启用至少一个连接密钥，再开启公网隧道'});
          }
          const provider = settings.executionTunnelProvider || 'quick';
          if ((provider === 'named-token' || provider === 'named-config') && !validExecutionHostname(settings.executionTunnelHostname || '')) {
            return sendJson(res, 400, {ok: false, error: '请填写有效的固定域名（示例：cursor.example.com）'});
          }
          if (provider === 'named-token' && !hasTunnelToken(p.root)) {
            return sendJson(res, 400, {ok: false, error: '请先保存命名隧道 Token'});
          }
          if (provider === 'named-config') {
            const raw = String(settings.executionTunnelConfigPath || '').trim();
            const expanded = raw === '~'
              ? p.home
              : (raw.startsWith('~/') || raw.startsWith('~\\')
                ? path.join(p.home, raw.slice(2))
                : (path.isAbsolute(raw) ? raw : path.join(p.home, raw)));
            let isFile = false;
            try { isFile = Boolean(raw) && fs.statSync(expanded).isFile(); } catch { isFile = false; }
            if (!isFile) return sendJson(res, 400, {ok: false, error: '请填写存在的隧道配置文件路径（config.yml）'});
          }
          const binary = findCloudflaredExecutable({root: p.root, settings, environment: process.env, home: p.home});
          if (!binary.available) {
            return sendJson(res, 409, {ok: false, code: 'cloudflared-missing', error: '未找到 cloudflared：请先点「安装 cloudflared」'});
          }
          const execStatus = await readExecutionServiceStatus({root: p.root, settings});
          if (!execStatus.running) {
            setExecutionServiceDesired(p.root, 'on');
            const began = Date.now();
            let ready = null;
            while (Date.now() - began < 12000) {
              ready = await readExecutionServiceStatus({root: p.root});
              if (ready.running) break;
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            if (!ready?.running) {
              return sendJson(res, 500, {ok: false, code: 'execution-not-running', error: '执行服务尚未启动，无法开启隧道'});
            }
          }
          setExecutionTunnelDesired(p.root, 'on');
          requestExecutionUrlNotify(p.root); // manual start: announce the new URL immediately (cooldown bypass)
          overviewCache = {at: 0, data: null, pending: null};
          const status = await waitForTunnel(p, (item) => item.status === 'running' || item.status === 'error', 25000);
          if (status?.status === 'running') {
            log(`execution tunnel started by bridge supervisor (${status.provider})`);
            return sendJson(res, 200, {...status, ok: true, requested: true});
          }
          if (status?.status === 'error') {
            return sendJson(res, 500, {...status, ok: false, code: 'start-failed', error: status.lastError || '隧道启动失败'});
          }
          return sendJson(res, 202, {...(status || {}), ok: true, requested: true, pending: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `启动隧道失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-tunnel/stop') {
        const p = paths(repoRoot);
        try {
          setExecutionTunnelDesired(p.root, 'off');
          overviewCache = {at: 0, data: null, pending: null};
          const status = await waitForTunnel(p, (item) => item.status === 'stopped' || item.status === 'error', 12000);
          if (status && (status.status === 'running' || status.status === 'starting' || status.status === 'waiting')) {
            return sendJson(res, 500, {...status, ok: false, code: 'stop-timeout', error: '桥接后台尚未停止隧道，请稍后再试'});
          }
          return sendJson(res, 200, {...(status || {}), ok: true, requested: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `停止隧道失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-tunnel/restart') {
        const p = paths(repoRoot);
        try {
          if (!(await supervisorProcessAlive(p))) {
            return sendJson(res, 409, {ok: false, code: 'supervisor-not-running', supervisorRunning: false, error: '桥接后台服务未运行：请先在控制台顶部点「启动」'});
          }
          setExecutionTunnelDesired(p.root, 'off');
          await waitForTunnel(p, (item) => item.status === 'stopped', 10000);
          requestExecutionUrlNotify(p.root); // manual restart: announce the new URL immediately (cooldown bypass)
          setExecutionTunnelDesired(p.root, 'on');
          overviewCache = {at: 0, data: null, pending: null};
          const status = await waitForTunnel(p, (item) => item.status === 'running' || item.status === 'error', 25000);
          if (status?.status === 'running') return sendJson(res, 200, {...status, ok: true, requested: true, restarted: true});
          if (status?.status === 'error') return sendJson(res, 500, {...status, ok: false, code: 'restart-failed', error: status.lastError || '隧道重启失败'});
          return sendJson(res, 202, {...(status || {}), ok: true, requested: true, pending: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `重启隧道失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-tunnel/install') {
        const p = paths(repoRoot);
        if (cloudflaredInstall.running) return sendJson(res, 202, {ok: true, installing: true, install: {...cloudflaredInstall}});
        cloudflaredInstall = {running: true, error: ''};
        installCloudflared({root: p.root, log: (line) => log(line)})
          .then((installed) => {
            cloudflaredInstall = {running: false, error: '', path: installed.path, version: installed.version};
            cloudflaredVersionCache = {path: '', version: '', at: 0};
          })
          .catch((error) => {
            cloudflaredInstall = {running: false, error: String(error?.message || error)};
            log(`cloudflared install failed: ${error?.message || error}`);
          });
        return sendJson(res, 202, {ok: true, installing: true, install: {...cloudflaredInstall}});
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-tunnel/token') {
        const p = paths(repoRoot);
        let body;
        try { body = await readBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          writeTunnelToken(p.root, body.token);
          return sendJson(res, 200, {ok: true, tokenSet: true});
        } catch (error) {
          return sendJson(res, 400, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'DELETE' && url.pathname === '/api/execution-tunnel/token') {
        const p = paths(repoRoot);
        clearTunnelToken(p.root);
        return sendJson(res, 200, {ok: true, tokenSet: false});
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-tunnel/mail-password') {
        const p = paths(repoRoot);
        let body;
        try { body = await readBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          writeNotifyMailPassword(p.root, body.password);
          return sendJson(res, 200, {ok: true, passwordSet: true});
        } catch (error) {
          return sendJson(res, 400, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'DELETE' && url.pathname === '/api/execution-tunnel/mail-password') {
        const p = paths(repoRoot);
        clearNotifyMailPassword(p.root);
        return sendJson(res, 200, {ok: true, passwordSet: false});
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-tunnel/test-mail') {
        const p = paths(repoRoot);
        try {
          const settings = readBridgeSettings(p.root);
          const password = readNotifyMailPassword(p.root);
          const problem = notifyMailProblem(settings, {passwordSet: Boolean(password)});
          if (problem) return sendJson(res, 400, {ok: false, error: problem});
          const tunnel = readExecutionTunnelStatus({root: p.root, settings});
          const result = await sendTestMail({settings, password, url: tunnel.url || ''});
          log(`execution tunnel test mail sent (${result?.host || 'smtp'})`);
          return sendJson(res, 200, {ok: true, to: result?.to || '', host: result?.host || '', port: result?.port || 0});
        } catch (error) {
          log(`execution tunnel test mail failed: ${error?.message || error}`);
          return sendJson(res, 502, {ok: false, error: `发送测试邮件失败：${String(error?.message || error)}`});
        }
      }

      // Remote HTML preview tunnel (lib/html-preview-tunnel.js): a second
      // fixed-domain named Cloudflare tunnel pointing at the execution
      // service's loopback HTML preview server. Same console contract as the
      // execution tunnel: intent + token file + status; the bridge supervisor
      // owns the cloudflared child.
      if (req.method === 'GET' && url.pathname === '/api/html-preview-tunnel') {
        const p = paths(repoRoot);
        try {
          const settings = readBridgeSettings(p.root);
          const tunnel = readHtmlPreviewTunnelStatus({root: p.root, settings});
          return sendJson(res, 200, {
            ...tunnel,
            cloudflared: await cloudflaredStatusFor(p, settings),
            install: {...cloudflaredInstall},
            supervisorRunning: await supervisorProcessAlive(p)
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取远程 HTML 预览隧道状态失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/html-preview-tunnel/start') {
        const p = paths(repoRoot);
        try {
          const settings = readBridgeSettings(p.root);
          if (!(await supervisorProcessAlive(p))) {
            return sendJson(res, 409, {ok: false, code: 'supervisor-not-running', supervisorRunning: false, error: '桥接后台服务未运行：请先在控制台顶部点「启动」'});
          }
          if (!String(settings.htmlPreviewTunnelName || '').trim()) {
            return sendJson(res, 400, {ok: false, error: '请填写隧道名（例如 tunnel-html）'});
          }
          if (!validHtmlPreviewTunnelName(settings.htmlPreviewTunnelName || '')) {
            return sendJson(res, 400, {ok: false, error: '隧道名格式无效（字母、数字、连字符、下划线，最长 64 字符）'});
          }
          if (!validExecutionHostname(settings.htmlPreviewHostname || '')) {
            return sendJson(res, 400, {ok: false, error: '请填写有效的固定域名（示例：preview.example.com）'});
          }
          if (!hasHtmlPreviewTunnelToken(p.root)) {
            return sendJson(res, 400, {ok: false, error: '请先保存远程 HTML 预览隧道 Token'});
          }
          const binary = findCloudflaredExecutable({root: p.root, settings, environment: process.env, home: p.home});
          if (!binary.available) {
            return sendJson(res, 409, {ok: false, code: 'cloudflared-missing', error: '未找到 cloudflared：请先点「安装 cloudflared」'});
          }
          // The preview static server runs inside the execution service, so it
          // must be reachable before the public link can work.
          const execStatus = await readExecutionServiceStatus({root: p.root, settings});
          if (!execStatus.running) {
            setExecutionServiceDesired(p.root, 'on');
            const began = Date.now();
            let ready = null;
            while (Date.now() - began < 12000) {
              ready = await readExecutionServiceStatus({root: p.root});
              if (ready.running) break;
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            if (!ready?.running) {
              return sendJson(res, 500, {ok: false, code: 'execution-not-running', error: '执行服务尚未启动，无法开启远程 HTML 预览隧道'});
            }
          }
          setHtmlPreviewTunnelDesired(p.root, 'on');
          overviewCache = {at: 0, data: null, pending: null};
          const status = await waitForHtmlPreviewTunnel(p, (item) => item.status === 'running' || item.status === 'error', 25000);
          if (status?.status === 'running') {
            log(`html preview tunnel started by bridge supervisor (${status.tunnelName})`);
            return sendJson(res, 200, {...status, ok: true, requested: true});
          }
          if (status?.status === 'error') {
            return sendJson(res, 500, {...status, ok: false, code: 'start-failed', error: status.lastError || '隧道启动失败'});
          }
          return sendJson(res, 202, {...(status || {}), ok: true, requested: true, pending: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `启动远程 HTML 预览隧道失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/html-preview-tunnel/stop') {
        const p = paths(repoRoot);
        try {
          setHtmlPreviewTunnelDesired(p.root, 'off');
          overviewCache = {at: 0, data: null, pending: null};
          const status = await waitForHtmlPreviewTunnel(p, (item) => item.status === 'stopped' || item.status === 'error', 12000);
          if (status && (status.status === 'running' || status.status === 'starting')) {
            return sendJson(res, 500, {...status, ok: false, code: 'stop-timeout', error: '桥接后台尚未停止隧道，请稍后再试'});
          }
          return sendJson(res, 200, {...(status || {}), ok: true, requested: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `停止远程 HTML 预览隧道失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/html-preview-tunnel/restart') {
        const p = paths(repoRoot);
        try {
          if (!(await supervisorProcessAlive(p))) {
            return sendJson(res, 409, {ok: false, code: 'supervisor-not-running', supervisorRunning: false, error: '桥接后台服务未运行：请先在控制台顶部点「启动」'});
          }
          setHtmlPreviewTunnelDesired(p.root, 'off');
          await waitForHtmlPreviewTunnel(p, (item) => item.status === 'stopped', 10000);
          setHtmlPreviewTunnelDesired(p.root, 'on');
          overviewCache = {at: 0, data: null, pending: null};
          const status = await waitForHtmlPreviewTunnel(p, (item) => item.status === 'running' || item.status === 'error', 25000);
          if (status?.status === 'running') return sendJson(res, 200, {...status, ok: true, requested: true, restarted: true});
          if (status?.status === 'error') return sendJson(res, 500, {...status, ok: false, code: 'restart-failed', error: status.lastError || '隧道重启失败'});
          return sendJson(res, 202, {...(status || {}), ok: true, requested: true, pending: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `重启远程 HTML 预览隧道失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/html-preview-tunnel/token') {
        const p = paths(repoRoot);
        let body;
        try { body = await readBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          writeHtmlPreviewTunnelToken(p.root, body.token);
          return sendJson(res, 200, {ok: true, tokenSet: true});
        } catch (error) {
          return sendJson(res, 400, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'DELETE' && url.pathname === '/api/html-preview-tunnel/token') {
        const p = paths(repoRoot);
        clearHtmlPreviewTunnelToken(p.root);
        return sendJson(res, 200, {ok: true, tokenSet: false});
      }

      if (req.method === 'GET' && url.pathname === '/api/execution-service') {
        const p = paths(repoRoot);
        try {
          const status = await readExecutionServiceStatus({root: p.root});
          return sendJson(res, 200, {...status, supervisorRunning: await supervisorProcessAlive(p)});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取执行服务状态失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-service/start') {
        const p = paths(repoRoot);
        try {
          if (!(await supervisorProcessAlive(p))) {
            return sendJson(res, 409, {
              ok: false,
              code: 'supervisor-not-running',
              supervisorRunning: false,
              error: '桥接后台服务未运行：请先在控制台顶部点「启动」，启动后由桥接后台托管实时执行服务'
            });
          }
          setExecutionServiceDesired(p.root, 'on');
          requestExecutionUrlNotify(p.root); // a (re)started service restarts the tunnel: announce the new URL
          overviewCache = {at: 0, data: null, pending: null};
          const began = Date.now();
          let status = null;
          while (Date.now() - began < 12000) {
            status = await readExecutionServiceStatus({root: p.root});
            if (status.running) break;
            if (status.lastError && Date.now() - began >= 3000) break;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          if (!status?.running) {
            return sendJson(res, 500, {
              ...(status || {}),
              ok: false,
              code: 'start-failed',
              supervisorRunning: true,
              error: status?.lastError ? `启动失败：${status.lastError}` : '已请求桥接后台启动执行服务，但尚未就绪；请稍后点「刷新状态」'
            });
          }
          log(`execution service started by bridge supervisor (port ${status.port}, pid ${status.pid})`);
          return sendJson(res, 200, {...status, supervisorRunning: true, requested: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `启动执行服务失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-service/stop') {
        const p = paths(repoRoot);
        try {
          const supervisorRunning = await supervisorProcessAlive(p);
          requestExecutionUrlNotify(p.root); // manual stop/restart: the next tunnel URL bypasses the cooldown
          setExecutionServiceDesired(p.root, 'off');
          overviewCache = {at: 0, data: null, pending: null};
          const initial = await readExecutionServiceStatus({root: p.root});
          if (!supervisorRunning) {
            let status = initial;
            if (status.running) {
              const pid = Number(status.pid) || Number(await findPortPid(status.port));
              if (Number.isInteger(pid) && pid > 0) await stopProcess(pid, 'execution-server', 2500);
              status = await readExecutionServiceStatus({root: p.root});
            }
            if (!status.running) return sendJson(res, 200, {...status, ok: true, supervisorRunning: false, requested: true});
            return sendJson(res, 500, {
              ...status,
              ok: false,
              code: 'supervisor-not-running',
              supervisorRunning: false,
              error: '桥接后台服务未运行，无法停止占用执行端口的进程；请手动结束该进程'
            });
          }
          const killed = new Set();
          const stopExternal = async (status) => {
            if (!status?.running || status.managed) return;
            let pid = Number(status.pid);
            if (!Number.isInteger(pid) || pid <= 0) pid = Number(await findPortPid(status.port));
            if (!Number.isInteger(pid) || pid <= 0 || killed.has(pid)) return;
            killed.add(pid);
            await stopProcess(pid, 'execution-server', 2500);
          };
          await stopExternal(initial);
          const began = Date.now();
          let status = initial;
          while (Date.now() - began < 10000) {
            status = await readExecutionServiceStatus({root: p.root});
            if (!status.running) break;
            await stopExternal(status);
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          if (status?.running) {
            return sendJson(res, 500, {
              ...status,
              ok: false,
              code: 'stop-timeout',
              supervisorRunning: true,
              error: status.managed ? '桥接后台尚未停止执行服务，请稍后再试' : '未能停止外部启动的执行服务，请检查进程权限'
            });
          }
          return sendJson(res, 200, {...(status || {}), ok: true, supervisorRunning: true, requested: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `停止执行服务失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution-service/restart') {
        const p = paths(repoRoot);
        try {
          if (!(await supervisorProcessAlive(p))) {
            return sendJson(res, 409, {
              ok: false,
              code: 'supervisor-not-running',
              supervisorRunning: false,
              error: '桥接后台服务未运行：请先在控制台顶部点「启动」，恢复后才能重启实时执行服务'
            });
          }
          requestExecutionUrlNotify(p.root); // manual restart: announce the new tunnel URL immediately
          const initial = await readExecutionServiceStatus({root: p.root});
          const oldPid = Number(initial.pid) || null;
          if (initial.running) {
            setExecutionServiceDesired(p.root, 'off');
            overviewCache = {at: 0, data: null, pending: null};
            const killed = new Set();
            const stopExternal = async (status) => {
              if (!status?.running || status.managed) return;
              let pid = Number(status.pid);
              if (!Number.isInteger(pid) || pid <= 0) pid = Number(await findPortPid(status.port));
              if (!Number.isInteger(pid) || pid <= 0 || killed.has(pid)) return;
              killed.add(pid);
              await stopProcess(pid, 'execution-server', 2500);
            };
            await stopExternal(initial);
            const stopBegan = Date.now();
            let stopping = initial;
            while (Date.now() - stopBegan < 10000) {
              stopping = await readExecutionServiceStatus({root: p.root});
              if (!stopping.running) break;
              await stopExternal(stopping);
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            if (stopping?.running) {
              return sendJson(res, 500, {
                ...stopping,
                ok: false,
                code: 'restart-stop-timeout',
                supervisorRunning: true,
                error: stopping.managed ? '重启失败：桥接后台未能停止旧服务' : '重启失败：无法停止外部启动的执行服务'
              });
            }
          }
          setExecutionServiceDesired(p.root, 'on');
          overviewCache = {at: 0, data: null, pending: null};
          const began = Date.now();
          let status = null;
          while (Date.now() - began < 15000) {
            status = await readExecutionServiceStatus({root: p.root});
            if (status.running && status.managed && (!oldPid || status.pid !== oldPid)) {
              log(`execution service restarted by bridge supervisor (port ${status.port}, pid ${status.pid})`);
              return sendJson(res, 200, {...status, supervisorRunning: true, requested: true, restarted: true});
            }
            if (status.lastError && Date.now() - began >= 3000) break;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          if (status?.running) {
            return sendJson(res, 500, {
              ...status,
              ok: false,
              code: 'restart-not-managed',
              supervisorRunning: true,
              error: '服务已在运行，但尚未被桥接后台接管，请稍后点「刷新状态」'
            });
          }
          return sendJson(res, 500, {
            ...(status || {}),
            ok: false,
            code: 'restart-failed',
            supervisorRunning: true,
            error: status?.lastError ? `重启失败：${status.lastError}` : '已请求桥接后台重启执行服务，但尚未就绪；请稍后点「刷新状态」'
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `重启执行服务失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/calls') {
        const p = paths(repoRoot);
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 25));
        const errorsOnly = url.searchParams.get('errors') === '1';
        try {
          return sendJson(res, 200, {ok: true, ...(await readRecentCalls(p.database, {limit, errorsOnly}))});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取调用记录失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/database') {
        if (busyActive()) return busyReply(res);
        const p = paths(repoRoot);
        const fresh = url.searchParams.get('refresh') === '1';
        const deep = url.searchParams.get('deep') === '1';
        const usable = () => databaseCache.data
          && Date.now() - databaseCache.at < DATABASE_CACHE_MS
          && (databaseCache.deep || !deep);
        if (!fresh && usable()) {
          return sendJson(res, 200, {ok: true, database: databaseCache.data, cached: true, occupancy: readOccupancy(p)});
        }
        try {
          // A scan already in flight is shared; wait for it and reuse the
          // result when it covers what this request asked for.
          if (databasePending) {
            await databasePending.promise.catch(() => {});
            if (usable()) {
              return sendJson(res, 200, {ok: true, database: databaseCache.data, cached: true, occupancy: readOccupancy(p)});
            }
          }
          if (!databasePending) {
            const epoch = databaseEpoch;
            const promise = readDatabase(p.database, {deep})
              .then((data) => {
                if (epoch === databaseEpoch) databaseCache = {at: Date.now(), data, deep};
                return data;
              })
              .finally(() => {
                if (databasePending?.promise === promise) databasePending = null;
              });
            databasePending = {deep, promise};
          }
          const data = await databasePending.promise;
          return sendJson(res, 200, {ok: true, database: data, cached: false,depth: deep ? 'deep' : 'fast', occupancy: readOccupancy(p)});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取数据库失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/database/cleanup/preview') {
        if (busyActive()) return busyReply(res);
        const p = paths(repoRoot);
        const scope = url.searchParams.get('scope') || 'traces';
        const rawDays = url.searchParams.get('olderThanDays');
        const olderThanDays = rawDays === null || rawDays === '' ? 3 : Number(rawDays);
        const rawTarget = url.searchParams.get('targetBytes');
        const targetBytes = rawTarget === null || rawTarget === '' ? 0 : Number(rawTarget);
        const vacuum = url.searchParams.get('vacuum') !== '0';
        try {
          const preview = await previewCleanup(p.database, {scope, olderThanDays, targetBytes, vacuum});
          return sendJson(res, 200, {ok: true, preview});
        } catch (error) {
          return sendJson(res, 400, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/database/cleanup') {
        const body = await readBody(req);
        if (body.confirm !== true) return sendJson(res, 400, {ok: false, error: '清理需要显式确认'});
        const scope = String(body.scope || '');
        if (!['traces', 'sessions', 'all', 'vacuum'].includes(scope)) {
          return sendJson(res, 400, {ok: false, error: `未知的清理范围：${scope || '空'}`});
        }
        const olderThanDays = body.olderThanDays === undefined ? 3 : Number(body.olderThanDays);
        if (scope === 'sessions' && (!Number.isInteger(olderThanDays) || olderThanDays < 1 || olderThanDays > 3650)) {
          return sendJson(res, 400, {ok: false, error: '保留天数需为 1–3650 的整数'});
        }
        if (busyActive()) return busyReply(res);
        const vacuum = scope === 'vacuum' || body.vacuum !== false;
        // Destructive scopes are backed up by default; diagnostics cleanup
        // (traces) is not, because it can be the largest and least valuable
        // copy. The console sends an explicit value once its toggle is used.
        const backup = body.backup === undefined
          ? ['sessions', 'all'].includes(scope)
          : body.backup === true;
        // Claim the in-process lock before spawning. There is no await between
        // the check and here, so a concurrent request cannot start two jobs.
        const spawnLock = beginBusy('数据库清理');
        let worker = null;
        try {
          worker = spawnCleanupWorker({scope, olderThanDays, vacuum, backup});
        } catch (error) {
          endBusy(spawnLock);
          return sendJson(res, 500, {ok: false, error: `无法启动清理进程：${error?.message || error}`});
        }
        log(`database cleanup: ${scope}${scope === 'sessions' ? ` (>${olderThanDays}d)` : ''} vacuum=${vacuum} backup=${backup} worker=${worker.pid}`);
        // Hold the in-process lock until the worker publishes its status file.
        // From then on the file is the lock, which is what lets the job survive
        // a Magpie restart: an HTTP request cannot.
        const until = Date.now() + 5000;
        while (Date.now() < until) {
          await wait(50);
          const status = cleanupStatus();
          if (status && Number(status.pid) === worker.pid) break;
          if (worker.exitCode !== null) break;
        }
        endBusy(spawnLock);
        if (worker.exitCode !== null && !cleanupStatus()) {
          return sendJson(res, 500, {ok: false, error: '清理进程启动后立即退出，请查看控制服务日志'});
        }
        return sendJson(res, 202, {ok: true, accepted: true, pid: worker.pid});
      }

      // Cursor's own state.vscdb is not the bridge's database: every route
      // here opens it -readonly and never writes. Session lists come from the
      // indexed composerHeaders table; byte totals are explicit per-category
      // scans that the panel triggers one at a time.
      if (url.pathname.startsWith('/api/cursor-store')) {
        const home = paths(repoRoot).home;
        const store = cursorStorePaths(home);
        try {
          if (url.pathname === '/api/cursor-store/overview') {
            const data = await readStoreOverview(store.stateDb, {workspaceRoot: store.workspaceStorage});
            // `probe=1` additionally checks for a live Cursor process; the
            // console only asks for it inside the write-confirmation dialogs.
            const probe = url.searchParams.get('probe') === '1';
            const running = probe ? await cursorRunning() : null;
            return sendJson(res, 200, {ok: true, store: data, categories: CATEGORIES, actions: OFFICIAL_ACTIONS, cursorRunning: running});
          }
          if (url.pathname === '/api/cursor-store/workspaces') {
            return sendJson(res, 200, {ok: true, workspaces: listWorkspaces(store.workspaceStorage)});
          }
          if (url.pathname === '/api/cursor-store/sessions') {
            const data = await listComposers(store.stateDb, {
              workspaceId: url.searchParams.get('workspace') || '',
              kind: url.searchParams.get('kind') || 'all',
              named: url.searchParams.get('named') || 'all',
              mode: url.searchParams.get('mode') || '',
              since: url.searchParams.get('since') || 0,
              until: url.searchParams.get('until') || 0,
              offset: Number(url.searchParams.get('offset')) || 0,
              limit: Number(url.searchParams.get('limit')) || 50
            });
            return sendJson(res, 200, {ok: true, ...data});
          }
          if (url.pathname === '/api/cursor-store/session') {
            const data = await readComposer(store.stateDb, {
              id: url.searchParams.get('id') || '',
              offset: Number(url.searchParams.get('offset')) || 0,
              limit: Number(url.searchParams.get('limit')) || 30,
              includeTools: url.searchParams.get('tools') === '1'
            });
            return sendJson(res, 200, {ok: true, session: data});
          }
          if (url.pathname === '/api/cursor-store/sizes') {
            const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean);
            const data = await readSessionSizes(store.stateDb, ids);
            return sendJson(res, 200, {ok: true, ...data});
          }
          if (url.pathname === '/api/cursor-store/value') {
            const data = await readKvValue(store.stateDb, {key: url.searchParams.get('key') || ''});
            return sendJson(res, 200, {ok: true, value: data});
          }
          if (req.method === 'GET' && url.pathname === '/api/cursor-store/delete-preview') {
            const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean);
            const data = await previewComposers(store.stateDb, ids);
            const free = storeFreeSpace(store.stateDb);
            const size = fs.existsSync(store.stateDb) ? fs.statSync(store.stateDb).size : 0;
            return sendJson(res, 200, {ok: true, preview: data, cursorRunning: await cursorRunning(), free, size});
          }
          if (req.method === 'POST' && url.pathname === '/api/cursor-store/delete') {
            const body = await readBody(req);
            if (body.confirm !== true) return sendJson(res, 400, {ok: false, error: '删除需要明确确认'});
            const ids = Array.isArray(body.ids) ? body.ids : [];
            if (!ids.length) return sendJson(res, 400, {ok: false, error: '未选择会话'});
            if (await cursorRunning()) {
              return sendJson(res, 409, {ok: false, error: 'Grok Build 正在运行：请完全退出 Grok Build 后再删除，否则它会把内存中的会话写回数据库'});
            }
            if (busyActive()) return busyReply(res);
            const busyEntry = beginBusy('删除 Grok Build 会话');
            log(`cursor store delete: ${ids.length} session(s)`);
            try {
              const deleted = await deleteComposers(store.stateDb, ids);
              clearStoreCaches();
              log(`cursor store delete: ${deleted.totalRows} rows / ${deleted.totalBytes} bytes in ${deleted.elapsedMs} ms`);
              return sendJson(res, 200, {ok: true, deleted});
            } finally {
              endBusy(busyEntry);
            }
          }
          if (req.method === 'POST' && url.pathname === '/api/cursor-store/vacuum') {
            const body = await readBody(req);
            if (body.confirm !== true) return sendJson(res, 400, {ok: false, error: '压缩需要明确确认'});
            if (await cursorRunning()) {
              return sendJson(res, 409, {ok: false, error: 'Grok Build 正在运行：请完全退出 Grok Build 后再压缩'});
            }
            if (!fs.existsSync(store.stateDb)) return sendJson(res, 404, {ok: false, error: '未找到 Grok Build 数据库'});
            const size = fs.statSync(store.stateDb).size;
            const free = storeFreeSpace(store.stateDb);
            if (free !== null && free < size * 1.1) {
              return sendJson(res, 409, {ok: false, error: `可用空间不足：压缩需要约 ${Math.round(size / 1024 ** 3)} GB 临时空间`});
            }
            if (busyActive()) return busyReply(res);
            const busyEntry = beginBusy('压缩 Grok Build 数据库');
            log(`cursor store vacuum: ${Math.round(size / 1024 ** 3)} GB`);
            try {
              const result = await vacuumStore(store.stateDb);
              clearStoreCaches();
              log(`cursor store vacuum: ${result.before} -> ${result.after} bytes in ${result.elapsedMs} ms`);
              return sendJson(res, 200, {ok: true, vacuum: result});
            } finally {
              endBusy(busyEntry);
            }
          }
          if (url.pathname === '/api/cursor-store/scan') {
            const data = await scanCategoryCached(store.stateDb, {
              category: url.searchParams.get('category') || '',
              mode: url.searchParams.get('mode') === 'exact' ? 'exact' : 'estimate'
            });
            return sendJson(res, 200, {ok: true, scan: data});
          }
          return sendJson(res, 404, {ok: false, error: '未知的 Grok Build 存储接口'});
        } catch (error) {
          // readBody rejects with 413/400 before any store work happens; the
          // store-specific 500 mapping must not mask those statuses.
          if (error?.statusCode) {
            return sendJson(res, error.statusCode, {ok: false, error: String(error.message || error)});
          }
          // A WAL database without its -shm file is handled inside sqlite()
          // (query_only fallback), so a CANTOPEN here means the file or its
          // directory is genuinely inaccessible. The other common failure is a
          // lock timeout while Cursor writes heavily.
          const message = String(error?.message || '');
          const hint = /database is locked|database table is locked|database is busy/i.test(message)
            ? '（数据库正被 Grok Build 写入占用，请稍后重试或完全退出 Grok Build）'
            : /unable to open database file|SQLITE_CANTOPEN/i.test(message)
              ? '（无法打开数据库文件：请确认文件存在，且当前用户对数据库与所在目录有读写权限）'
              : '';
          return sendJson(res, 500, {ok: false, error: `读取 Grok Build 存储失败：${error.message}${hint}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/logs') {
        const p = paths(repoRoot);
        const names = {engine: p.engineLog, supervisor: p.supervisorLog, error: p.supervisorError};
        const name = String(url.searchParams.get('name') || 'engine');
        const file = names[name];
        if (!file) return sendJson(res, 400, {ok: false, error: `未知的日志：${name}`});
        const lines = Math.min(2000, Math.max(1, Number(url.searchParams.get('tail')) || 200));
        const tail = tailFile(file, {lines});
        return sendJson(res, 200, {
          ok: true,
          name,
          path: file,
          exists: tail.exists,
          size: tail.size,
          updated: tail.updated,
          truncated: tail.truncated,
          lines: tail.lines,
          text: redact(tail.text),
          hints: classify(tail.text)
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/selftest') {
        const body = await readBody(req);
        if (busyActive()) return busyReply(res);
        const busyEntry = beginBusy('自检');
        try {
          const p = paths(repoRoot);
          const result = await runSelfTest({
            installation: readJson(p.installation),
            connection: readConnection(p.connections),
            runtime: readJson(p.status),
            dataDir: p.data,
            gatewayBase: gatewayBase(p.home),
            includeModel: body.model !== false,
            alive,
            systemTrust: platform.IS_WIN ? () => {
              const caFile = path.join(p.data, 'ca', 'ca.crt');
              if (!fs.existsSync(caFile)) throw new Error(`找不到本机 CA：${caFile}`);
              const result = machineRootTrusted(caFile);
              if (!result.trusted) {
                throw new Error('本机受信任的根证书颁发机构中没有桥接 CA；请点「安装证书」或按提示用 certutil 导入');
              }
              return `已受信任（${result.thumbprint.slice(0, 12)}…）`;
            } : undefined
          });
          const failed = result.checks.filter((check) => !check.ok && !check.skipped).map((check) => check.id);
          log(`self-test: ${result.ok ? 'ok' : `failed (${failed.join(',') || 'unknown'})`}`);
          return sendJson(res, 200, {ok: true, result});
        } finally {
          endBusy(busyEntry);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
        const runId = String(url.searchParams.get('run') || '').trim();
        if (runId) {
          const p = paths(repoRoot);
          try {
            return sendJson(res, 200, await buildRunReport({root: p.root, repoRoot: p.repo, runId}));
          } catch (error) {
            return sendJson(res, Number(error?.statusCode) === 404 ? 404 : 502, {ok: false, error: String(error?.message || error)});
          }
        }
        return sendJson(res, 200, await buildDiagnostics());
      }

      if (req.method === 'POST' && url.pathname === '/api/diagnostics') {
        // The control page runs in a WebView where a Blob download may not be
        // wired up; writing the bundle locally and returning its path works on
        // every platform and keeps the text out of the browser.
        let runId = '';
        try { runId = String((await readBody(req))?.run || '').trim(); } catch { /* no body: full bundle */ }
        const p = paths(repoRoot);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        if (runId) {
          try {
            const data = await buildRunReport({root: p.root, repoRoot: p.repo, runId});
            const safe = runId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'run';
            const file = path.join(p.diagnostics, `run-${safe}-${stamp}.json`);
            atomic(file, JSON.stringify(data, null, 2) + '\n');
            pruneDiagnosticsAfterExport(p, log);
            return sendJson(res, 200, {ok: true, file, generated: data.generated, hints: data.hints});
          } catch (error) {
            return sendJson(res, Number(error?.statusCode) === 404 ? 404 : 502, {ok: false, error: String(error?.message || error)});
          }
        }
        const data = await buildDiagnostics();
        const file = path.join(p.diagnostics, `diagnostics-${stamp}.json`);
        atomic(file, JSON.stringify(data, null, 2) + '\n');
        pruneDiagnosticsAfterExport(p, log);
        return sendJson(res, 200, {ok: true, file, generated: data.generated, hints: data.hints});
      }

      if (req.method === 'GET' && url.pathname === '/api/update') {
        try {
          return sendJson(res, 200, await updateStatus({force: url.searchParams.get('force') === '1'}));
        } catch (error) {
          return sendJson(res, 200, {ok: false, error: String(error.message || error)});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/update/state') {
        return sendJson(res, 200, readUpdateState(paths(repoRoot)));
      }

      if (req.method === 'POST' && url.pathname === '/api/update') {
        const body = await readBody(req);
        if (body.confirm !== true) return sendJson(res, 400, {ok: false, error: '升级需要显式确认'});
        if (busyActive()) return busyReply(res);
        const busyEntry = beginBusy('升级');
        try {
          const info = await updateStatus({force: true});
          if (!info.updateAvailable) {
            return sendJson(res, 200, {ok: true, updated: false, message: `已是最新版本 v${info.current}`});
          }
          if (!info.canUpgrade) {
            return sendJson(res, 409, {ok: false, error: '当前安装方式不支持一键升级，请按提示命令手动升级', command: info.command});
          }
          const p = paths(repoRoot);
          const running = readUpdateState(p);
          if (running.state === 'running') {
            return sendJson(res, 409, {ok: false, code: 'busy', error: '升级正在进行，请稍候', update: running});
          }
          const installation = readJson(p.installation);
          const source = installation?.source || repoRoot;
          const fetched = await run('git', ['-C', source, 'fetch', '--tags', 'origin'], {timeout: 60000});
          if (!fetched.ok) throw new Error(`git fetch 失败：${fetched.error || fetched.stderr || fetched.stdout}`);
          const merged = await run('git', ['-C', source, 'merge', '--ff-only', info.latestTag], {timeout: 30000});
          if (!merged.ok) throw new Error(`无法快进到 ${info.latestTag}：${merged.stderr || merged.stdout || merged.error}`);
          const manifest = readJson(path.join(source, 'package.json'));
          if (manifest?.version !== info.latest) {
            throw new Error(`源码版本为 ${manifest?.version || '未知'}，不是 ${info.latest}`);
          }
          // The installer runs detached; the request returns as soon as it is
          // started, and the console polls /api/update/state. This survives a
          // Magpie host replacement during activation.
          const state = startDetachedSetup({source, p, from: info.current, to: info.latest});
          updateCache = {at: 0, data: null};
          log(`update: ${info.current} -> ${info.latest} detached pid=${state.workerPid}`);
          return sendJson(res, 200, {ok: true, updated: true, pending: true, from: info.current, to: info.latest, log: state.log});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: String(error.message || error)});
        } finally {
          endBusy(busyEntry);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/action') {
        const body = await readBody(req);
        const action = String(body.action || '');
        if (!['start', 'status', 'restart', 'stop', 'reset'].includes(action)) {
          return sendJson(res, 400, {ok: false, error: `未知操作：${action || '空'}`});
        }
        if (busyActive()) return busyReply(res);
        // A detached upgrade keeps running after its request returned, so the
        // in-memory lock is gone; the state file is the authoritative guard.
        const updating = readUpdateState(paths(repoRoot));
        if (updating.state === 'running') {
          return sendJson(res, 409, {
            ok: false,
            code: 'busy',
            busy: {label: '升级', startedAt: updating.started, elapsedMs: null},
            error: '正在升级，请稍候'
          });
        }
        // The label is what a second console shows while the action runs; the
        // action itself stays the machine-readable value on the request.
        const busyEntry = beginBusy({start: '启动', stop: '停止', status: '状态', restart: '重启', reset: '强制重置'}[action] || action);
        log(`control action: ${action}`);
        try {
          let result;
          if (action === 'status') {
            result = await runStatus(repoRoot);
          } else if (action === 'stop') {
            const stopped = await stopBridge(repoRoot);
            const p = paths(repoRoot);
            // A force-killed supervisor cannot run its finally block; restore the
            // journal explicitly and leave a stopped status the panel can show.
            // A malformed settings.json must not turn a completed stop into a
            // failure report: the processes are gone, so record the state and
            // surface the restore problem as text.
            let restoreError = '';
            let restoreSkipped = [];
            try {
              const skipped = restoreProxy(path.join(p.root, 'settings-journal.json'));
              if (Array.isArray(skipped) && skipped.length) {
                restoreSkipped = skipped;
                log(`stop: proxy restore skipped externally changed keys: ${skipped.join(', ')}`);
              }
            } catch (error) {
              restoreError = String(error?.message || error);
              log(`stop: proxy restore failed: ${restoreError}`);
            }
            if (stopped.failures.length) {
              // Recording "stopped" here would lie to the next status poll and
              // hide the processes that survived; report them instead.
              result = {ok: false, code: null, stdout: '', stderr: '', error: `后台未能完全停止：${stopped.failures.join('；')}`, stop: stopped};
            } else {
              const current = readJson(p.status) || {};
              // The stopped record must not keep advertising the dead proxy and
              // engine pids: the overview reads these fields directly (#37).
              const stoppedStatus = {...current, state: 'stopped', updated: new Date().toISOString()};
              delete stoppedStatus.proxy;
              delete stoppedStatus.pid;
              delete stoppedStatus.backend;
              atomic(p.status, JSON.stringify(stoppedStatus, null, 2));
              const proxyNote = restoreError
                ? `后台已停止；Cursor 代理设置未能还原（${restoreError}），请检查 settings.json 语法。`
                : restoreSkipped.length
                  ? `后台已停止；Cursor 代理设置未完全还原（连接期间被外部修改：${restoreSkipped.join('、')}）。`
                  : '后台已停止，Grok Build 代理已还原。';
              result = {
                ok: true, code: 0, stderr: '', error: '',
                stdout: `${proxyNote}已打开的 Grok Build 窗口需完全退出后重新打开，才能解除已注入的代理环境。`
              };
            }
          } else if (action === 'restart') {
            const stopped = await stopBridge(repoRoot);
            // Starting on top of a live engine would replace its port/state
            // under it; a failed stop must abort the restart.
            if (stopped.failures.length) {
              result = {ok: false, code: null, stdout: '', stderr: '', error: `后台未能完全停止，未执行重启：${stopped.failures.join('；')}`, stop: stopped};
            } else if (!platform.serviceSupported) {
              result = {ok: false, code: null, stdout: '', stderr: '', error: `当前平台（${platform.platform}）暂不支持自动安装后台服务`};
            } else {
              try {
                startInstallJob({repoRoot, action: 'restart'});
                result = {
                  ok: true, pending: true, code: 0, stdout: '', stderr: '', error: '',
                  job: readInstallJobState(paths(repoRoot), {now})
                };
              } catch (error) {
                result = {ok: false, code: null, stdout: '', stderr: '', error: String(error?.message || error)};
              }
            }
          } else if (action === 'reset') {
            // The last-resort path: it keeps going when the normal stop leaves
            // processes behind, and it never lets a corrupted journal block
            // the fresh install (see resetBridge).
            result = await resetBridge(repoRoot);
          } else if (action === 'start') {
            // The installer is a detached job; the request returns as soon as
            // the worker starts and the console follows /api/status.
            if (!platform.serviceSupported) {
              result = {ok: false, code: null, stdout: '', stderr: '', error: `当前平台（${platform.platform}）暂不支持自动安装后台服务`};
            } else {
              try {
                startInstallJob({repoRoot, action: 'start'});
                result = {
                  ok: true, pending: true, code: 0, stdout: '', stderr: '', error: '',
                  job: readInstallJobState(paths(repoRoot), {now})
                };
              } catch (error) {
                result = {ok: false, code: null, stdout: '', stderr: '', error: String(error?.message || error)};
              }
            }
          } else {
            result = await runSetup(repoRoot);
          }
          result.action = action;
          result.overview = await overview(repoRoot, ownPort);
          overviewCache = {at: Date.now(), data: result.overview, pending: null};
          return sendJson(res, 200, result);
        } finally {
          endBusy(busyEntry);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/engine/import') {
        if (busyActive()) return busyReply(res);
        const p = paths(repoRoot);
        const source = resolveSetupSource(repoRoot, p);
        const integrity = readJson(path.join(source, 'integrity.json'));
        if (!integrity?.platforms) return sendJson(res, 400, {ok: false, error: '缺少 integrity.json，无法校验引擎文件'});
        const key = platform.integrityKeyFor();
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-engine-import-'));
        const busyEntry = beginBusy('导入引擎');
        try {
          const upload = path.join(tempDir, 'upload.part');
          const {size} = await readBinaryBody(req, upload);
          const head = Buffer.alloc(2);
          const handle = fs.openSync(upload, 'r');
          try { fs.readSync(handle, head, 0, 2, 0); } finally { fs.closeSync(handle); }
          const gz = head[0] === 0x1f && head[1] === 0x8b;
          if (gz && engineAssetCompression(integrity, key) !== 'gzip') {
            return sendJson(res, 400, {ok: false, error: '当前平台需要未压缩的引擎可执行文件，请选择正确的 Release 资产'});
          }
          const name = gz ? engineAssetName(integrity, key) : engineBinaryName(integrity, key);
          const staged = path.join(tempDir, name);
          fs.renameSync(upload, staged);
          log(`engine import: received ${name} (${size} bytes)`);
          // engine-assets resolves paths with `target` (the install dir); the
          // console's paths() names it `share`.
          const enginePaths = {home: p.home, root: p.root, target: p.share};
          // localOnly: a rejected file must fail immediately instead of
          // falling back to a download that hides the import mistake.
          const verified = await ensureEngine({
            source, p: enginePaths, integrity, localOnly: true,
            environment: {...process.env, CURSOR_BRIDGE_ENGINE_ASSET_DIR: tempDir},
            log: (line) => log(`engine import: ${line}`)
          });
          const cache = engineCachePath(enginePaths, integrity, key);
          if (path.resolve(verified.path) !== path.resolve(cache)) {
            // A plain executable is verified in the asset directory; keep a
            // copy in the cache so the next setup needs no download.
            fs.mkdirSync(path.dirname(cache), {recursive: true, mode: 0o700});
            const copy = `${cache}.import-${process.pid}-${Date.now().toString(36)}`;
            fs.copyFileSync(verified.path, copy);
            fs.chmodSync(copy, 0o755);
            fs.renameSync(copy, cache);
          }
          // Drop any leftover archive beside the cache entry; only the plain
          // verified binary is kept.
          try { fs.rmSync(path.join(path.dirname(cache), engineAssetName(integrity, key)), {force: true}); } catch { /* best effort */ }
          startInstallJob({repoRoot, p, action: 'import'});
          const job = readInstallJobState(p, {now});
          log(`engine import verified (${verified.origin}), install job started`);
          return sendJson(res, 200, {
            ok: true, pending: true,
            engine: {name: engineBinaryName(integrity, key), digest: verified.digest, origin: verified.origin},
            job
          });
        } catch (error) {
          return sendJson(res, error.statusCode || 400, {ok: false, error: String(error.message || error)});
        } finally {
          try { fs.rmSync(tempDir, {recursive: true, force: true}); } catch { /* best effort */ }
          endBusy(busyEntry);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/certificate') {
        if (busyActive()) return busyReply(res);
        const busyEntry = beginBusy('安装证书');
        log('control action: install-certificate');
        try {
          const result = await certificateInstaller(repoRoot, {log: (line) => log(`certificate: ${line}`)});
          return sendJson(res, 200, result);
        } catch (error) {
          return sendJson(res, 500, {ok: false, trusted: false, error: String(error?.message || error)});
        } finally {
          endBusy(busyEntry);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/agent/models') {
        const p = paths(repoRoot);
        try {
          const models = await magpieCatalogue(p.home);
          const connected = await connectedModelIds(p);
          let current = null;
          for (const candidate of p.connections) {
            const data = readJson(candidate);
            if (data?.model) { current = data.model; break; }
          }
          return sendJson(res, 200, {ok: true, models, current, connected});
        } catch (error) {
          return sendJson(res, 200, {ok: false, error: String(error.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/agent/test') {
        const body = await readBody(req);
        const model = String(body.model || '').trim();
        if (!model) return sendJson(res, 400, {ok: false, error: '请选择一个模型'});
        if (busyActive()) return busyReply(res);
        const busyEntry = beginBusy('模型测试');
        try {
          return sendJson(res, 200, {ok: true, ...(await runModelTest(repoRoot, model))});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: String(error.message || error)});
        } finally {
          endBusy(busyEntry);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/agent/connect') {
        const body = await readBody(req);
        const model = String(body.model || '').trim();
        if (!model) return sendJson(res, 400, {ok: false, error: '请选择一个模型'});
        if (busyActive()) return busyReply(res);
        const busyEntry = beginBusy('连接模型');
        try {
          const p = paths(repoRoot);
          const models = await magpieCatalogue(p.home);
          if (!models.some((entry) => entry.id === model)) {
            return sendJson(res, 400, {ok: false, error: '该模型已不在 Magpie 目录中，请刷新后重试'});
          }
          // One click must also work on a fresh install: start the background
          // service first when the user has not pressed 启动 yet.
          const pid = readPid(p.supervisorPid);
          if (!pid || !alive(pid)) {
            const setup = await runSetup(repoRoot);
            if (!setup.ok) {
              const error = [setup.error || '后台服务启动失败', setup.detail].filter(Boolean).join('：');
              return sendJson(res, 500, {ok: false, error, stdout: setup.stdout, stderr: setup.stderr});
            }
          }
          await connectAgent(model);
          // The supervisor polls every two seconds; give it time to start the
          // engine so the console can report a final state instead of "启动中".
          const until = Date.now() + 20000;
          while (Date.now() < until) {
            const runtime = readJson(p.status);
            if ((runtime?.state === 'connected' && runtime.engineMode) || runtime?.state === 'error') break;
            await wait(500);
          }
          let connection = null;
          for (const candidate of p.connections) {
            const data = readJson(candidate);
            if (data?.model) { connection = data; break; }
          }
          if (!connection || connection.model !== model) {
            return sendJson(res, 500, {ok: false, error: '模型没有写入连接配置；请确认 Magpie 中该 agent 可用'});
          }
          const fresh = await overview(repoRoot, ownPort);
          overviewCache = {at: Date.now(), data: fresh, pending: null};
          return sendJson(res, 200, {ok: true, overview: fresh});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: String(error.message || error)});
        } finally {
          endBusy(busyEntry);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/grok-cli') {
        const p = paths(repoRoot);
        const connection = readConnection(p.connections);
        // The switch follows the saved intent, not the momentary file state:
        // after a manual removal the block is gone, but the intent is what
        // decides whether the supervisor writes it back.
        const saved = readBridgeSettings(p.root);
        const key = JSON.stringify([p.root, p.home, connection, saved]);
        const data = grokStatusCache.get(key, () => ({
          ok: true,
          grok: {...readGrokStatus({home: p.home, connection, preferences: saved}), takeover: saved.grokTakeover}
        }));
        return sendJson(res, 200, data);
      }

      if (req.method === 'POST' && url.pathname === '/api/grok-cli') {
        const body = await readBody(req);
        const p = paths(repoRoot);
        try {
          if (body.action === 'install') {
            const connection = readConnection(p.connections);
            if (!connection) {
              return sendJson(res, 400, {ok: false, reason: 'no-connection', error: '尚未连接 Magpie 模型；请先在 Magpie 中完成连接'});
            }
            // Persist the intent before touching config.toml: the supervisor
            // re-applies it on every reconnect, so the switch must survive.
            const saved = patchBridgeSettings(p.root, (current) => ({...current, grokTakeover: 'on'}));
            const result = installGrokConfig({home: p.home, connection, preferences: saved});
            if (!result.ok) {
              const error = result.reason === 'conflict'
                ? `${result.path} 中已有手动定义的 magpie-* 模型，为避免重复表未写入；请先删除这些条目`
                : '尚未连接 Magpie 模型；请先在 Magpie 中完成连接';
              return sendJson(res, 400, {ok: false, ...result, error});
            }
            log(`grok models injected: ${result.path} (${result.models} models)`);
            return sendGrokChange(res, 200, {ok: true, ...result});
          }
          if (body.action === 'remove') {
            patchBridgeSettings(p.root, (current) => ({...current, grokTakeover: 'off'}));
            const result = removeGrokConfig({home: p.home});
            log(`grok models restored: ${result.path}`);
            return sendGrokChange(res, 200, {ok: true, ...result});
          }
          return sendJson(res, 400, {ok: false, error: '未知操作'});
        } catch (error) {
          return sendJson(res, 400, {ok: false, error: String(error.message || error)});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/remote-ssh') {
        const p = paths(repoRoot);
        return sendJson(res, 200, remoteSshOverview(p));
      }

      if (req.method === 'POST' && url.pathname === '/api/remote-ssh') {
        const body = await readBody(req);
        const p = paths(repoRoot);
        try {
          const action = body.action;
          if (action === 'enable' || action === 'disable') {
            if (!validRemoteHost(body.host)) return sendJson(res, 400, {ok: false, error: 'SSH 主机名格式无效'});
            const job = settingsQueue.then(() => {
              const saved = patchBridgeSettings(p.root, (current) => {
                const remote = normalizeRemoteSsh(current.remoteSsh);
                const hosts = action === 'enable'
                  ? normalizeRemoteSsh({...remote, hosts: [...remote.hosts, body.host]}).hosts
                  : remote.hosts.filter((host) => host !== body.host);
                return {...current, remoteSsh: {...remote, hosts}};
              });
              overviewCache = {at: 0, data: null, pending: null};
              log(`remote ssh ${action}: ${body.host}`);
              return saved;
            });
            settingsQueue = job.then(() => {}, () => {});
            const saved = await job;
            return sendJson(res, 200, {ok: true, settings: normalizeRemoteSsh(saved.remoteSsh)});
          }
          if (action === 'set-port') {
            const port = validRemotePort(body.port);
            if (port === null) return sendJson(res, 400, {ok: false, error: '远端代理端口需为 1024–65535 的整数'});
            const job = settingsQueue.then(() => {
              const saved = patchBridgeSettings(p.root, (current) => {
                const remote = normalizeRemoteSsh(current.remoteSsh);
                return {...current, remoteSsh: {...remote, port}};
              });
              overviewCache = {at: 0, data: null, pending: null};
              log(`remote ssh port: ${port}`);
              return saved;
            });
            settingsQueue = job.then(() => {}, () => {});
            const saved = await job;
            return sendJson(res, 200, {ok: true, settings: normalizeRemoteSsh(saved.remoteSsh)});
          }
          if (action === 'resync') {
            const host = body.host === '*' ? '*' : body.host;
            if (host !== '*' && !validRemoteHost(host)) return sendJson(res, 400, {ok: false, error: 'SSH 主机名格式无效'});
            fs.mkdirSync(p.root, {recursive: true, mode: 0o700});
            atomic(p.remoteRequest, JSON.stringify({action: 'resync', host, at: new Date().toISOString()}));
            log(`remote ssh resync requested: ${host}`);
            return sendJson(res, 200, {ok: true, requested: host});
          }
          return sendJson(res, 400, {ok: false, error: '未知操作'});
        } catch (error) {
          return sendJson(res, 400, {ok: false, error: String(error.message || error)});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/cursor-agent') {
        const p = paths(repoRoot);
        const caPath = path.join(p.data, 'ca/ca.crt');
        // status.json already carries the proxy; reading it directly keeps a
        // cache hit from paying for overview's process and launchctl probes.
        const proxy = readJson(p.status)?.proxy || null;
        const takeover = readBridgeSettings(p.root).orcaTakeover;
        // The key carries every input that changes the answer. Filesystem
        // details (CA present, wrapper on disk) stay out so a cache hit is a
        // hit; the TTL bounds how long such a change can lag behind.
        const key = JSON.stringify([p.root, p.home, proxy, takeover]);
        const data = cursorAgentStatusCache.get(key, () => ({
          ok: true,
          agent: readAgentStatus({
            root: p.root,
            home: p.home,
            proxy,
            caPath: fs.existsSync(caPath) ? caPath : null
          }),
          // Live state of the Agents Window daemon (command line, proxy
          // variables, Statsig cache). Read-only; the actions below only run
          // when the user presses a button.
          agentsWindow: readAgentsWindowStatus({root: p.root, home: p.home, proxy}),
          orca: readOrcaStatus({root: p.root, home: p.home, takeover})
        }));
        return sendJson(res, 200, data);
      }

      if (req.method === 'POST' && url.pathname === '/api/cursor-agent') {
        const body = await readBody(req);
        const p = paths(repoRoot);
        try {
          if (body.action === 'install') {
            const result = installWrapper({root: p.root, home: p.home});
            log(`cursor-agent wrapper installed: ${result.path}`);
            return sendCursorAgentChange(res, 200, {ok: true, ...result});
          }
          if (body.action === 'remove') {
            const result = removeWrapper({root: p.root, home: p.home});
            log(`cursor-agent wrapper removed: ${result.path}`);
            return sendCursorAgentChange(res, 200, {ok: true, ...result});
          }
          if (body.action === 'hook-install') {
            const result = installShellHook({root: p.root, home: p.home});
            // The Agents Window hook is independent of the CLI switch, but
            // enabling takeover is a good moment to make sure an upgraded
            // install has it too.
            try { installEnvHook({root: p.root, home: p.home}); } catch { /* best effort */ }
            log(`cursor-agent shell hook installed: ${result.path}`);
            const error = result.reason === 'corrupt' ? corruptHookError(result.path) : undefined;
            return sendCursorAgentChange(res, error ? 400 : 200, {ok: !error, ...result, error});
          }
          if (body.action === 'env-hook-install') {
            // Setup is not re-run by `magpie plugin update`; this action lets
            // the console repair the missing injection without touching the
            // CLI takeover switch it used to be attached to. Windows has no
            // rc hook, so the same button installs/repairs the launch entry.
            if (platform.IS_WIN) {
              const result = installWindowsLaunchEntry({root: p.root, home: p.home});
              log(`agents-window windows launch entry: ${result.launcher || result.reason}`);
              const error = result.installed ? undefined
                : (result.reason === 'exe-missing'
                  ? '未找到 Grok Build 安装位置；请先安装并启动一次 Grok Build，再重试'
                  : (result.error || 'Windows 启动入口创建失败；请检查安全软件是否拦截 PowerShell/VBS'));
              return sendCursorAgentChange(res, result.installed ? 200 : 400, {ok: result.installed, ...result, error});
            }
            const result = installEnvHook({root: p.root, home: p.home});
            log(`agents-window environment hook installed: ${result.path}`);
            const error = result.reason === 'corrupt' ? corruptHookError(result.path) : undefined;
            return sendCursorAgentChange(res, error ? 400 : 200, {ok: !error, ...result, error});
          }
          if (body.action === 'windows-entry-remove') {
            const result = removeWindowsLaunchEntry({root: p.root, home: p.home});
            log(`agents-window windows launch entry removed: ${result.launcher || result.reason}`);
            return sendCursorAgentChange(res, result.removed ? 200 : 400, {
              ok: result.removed,
              ...result,
              error: result.removed ? undefined : (result.error || result.reason || 'Windows 启动入口恢复失败')
            });
          }
          if (body.action === 'env-fix-local-loop') {
            // Explicit repair for a beta build that kept agent_host_local_loop
            // at true in its own cache. The engine reads this override on its
            // next start; the backup makes the change reversible.
            const result = fixAgentsWindowLocalLoop({home: p.home});
            log(`agents-window local-loop override: ${result.path || result.reason}`);
            return sendCursorAgentChange(res, result.ok ? 200 : 400, {ok: result.ok, ...result});
          }
          if (body.action === 'hook-remove') {
            const result = removeShellHook({home: p.home});
            log(`cursor-agent shell hook removed: ${result.path}`);
            const error = result.reason === 'corrupt' ? corruptHookError(result.path) : undefined;
            return sendCursorAgentChange(res, error ? 400 : 200, {ok: !error, ...result, error});
          }
          if (body.action === 'entry-install') {
            const result = installEntry({root: p.root, home: p.home});
            log(`cursor-agent entry installed: ${result.path}`);
            return sendCursorAgentChange(res, 200, {ok: true, ...result});
          }
          if (body.action === 'entry-remove') {
            const result = removeEntry({home: p.home});
            log(result.reason === 'missing-backup'
              ? `cursor-agent wrapper removed (official backup missing): ${result.path}`
              : `cursor-agent entry restored: ${result.path}`);
            return sendCursorAgentChange(res, 200, {ok: true, ...result});
          }
          if (body.action === 'orca-install' || body.action === 'orca-remove') {
            const want = body.action === 'orca-install' ? 'on' : 'off';
            const status = readOrcaStatus({home: p.home, root: p.root, takeover: want});
            // A command the user configured themselves is never replaced, and
            // their intent is not overwritten either.
            if (status.foreignOverride) {
              return sendJson(res, 409, {ok: false, reason: 'foreign-override', error: 'Orca 已配置自定义 cursor 命令；请先清空该设置再接管'});
            }
            // Persist the intent before touching Orca's file: while Orca runs
            // the panel reports "pending" and the supervisor finishes later.
            const saved = patchBridgeSettings(p.root, (current) => ({...current, orcaTakeover: want}));
            const result = reconcileOrca({home: p.home, root: p.root, running: status.running, takeover: saved.orcaTakeover});
            log(`orca cursor override ${want === 'on' ? 'requested' : 'removal requested'}: ${result.path}`);
            return sendCursorAgentChange(res, 200, {ok: true, ...result});
          }
          return sendJson(res, 400, {ok: false, error: '未知操作'});
        } catch (error) {
          return sendJson(res, 400, {ok: false, error: String(error.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/open') {
        const body = await readBody(req);
        const p = paths(repoRoot);
        const targets = {
          config: p.root,
          data: p.data,
          diagnostics: p.diagnostics,
          'engine-log': p.engineLog,
          'supervisor-log': p.supervisorLog,
          'supervisor-error-log': p.supervisorError,
          install: p.share,
          repo: p.repo,
          plist: p.plist || '',
          // Opening a URL through the host OS is the only reliable way out of
          // Magpie's WebView, where target="_blank" is blocked.
          github: repoUrl
        };
        let target;
        if (body.target === 'release') {
          // Only this repository's release pages may be handed to the OS opener;
          // the console passes the URL it already received from GitHub.
          const slug = repositorySlug();
          const prefix = slug ? `https://github.com/${slug}/releases/` : '';
          const urlText = String(body.url || '');
          if (!prefix || !urlText.startsWith(prefix)) {
            return sendJson(res, 400, {ok: false, error: '无效的 Release 地址'});
          }
          target = urlText;
        } else if (body.target === 'demo') {
          // 在线演示（GitHub Pages 静态演示站）：固定地址，与 release / docs-remote 同为白名单
          target = 'https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/';
        } else if (body.target === 'docs-remote') {
          // Fixed documentation page of this repository only (same allow-list
          // spirit as the release target): never an arbitrary URL.
          if (!repoUrl) return sendJson(res, 400, {ok: false, error: 'package.json 未配置 GitHub 仓库地址'});
          target = `${repoUrl.replace(/\/+$/, '')}/blob/HEAD/docs/remote-control.md`;
        } else if (body.target === 'execution') {
          // The saved port / remote link resolves here so the console button
          // never builds an arbitrary URL itself.
          target = executionOpenUrl(readBridgeSettings(p.root));
        } else {
          target = targets[String(body.target || '')];
        }
        if (!target) {
          return sendJson(res, 400, {
            ok: false,
            error: body.target === 'github' ? 'package.json 未配置 GitHub 仓库地址' : '未知的打开目标'
          });
        }
        const external = /^https?:\/\//i.test(target);
        const opener = platform.current.openCommand(target);
        if (!opener) return sendJson(res, 400, {ok: false, error: `当前平台（${platform.platform}）没有可用的打开命令`});
        // The diagnostics folder only appears after the first export; opening it
        // early should still work instead of reporting a missing path.
        if (body.target === 'diagnostics') {
          try { fs.mkdirSync(target, {recursive: true, mode: 0o700}); } catch { /* report the real path below */ }
        }
        if (!external && !fs.existsSync(target)) return sendJson(res, 404, {ok: false, error: `路径不存在：${target}`});
        // explorer.exe creates its folder window with the STARTUPINFO show
        // state; windowsHide would make it SW_HIDE and the window invisible
        // (#71). The GUI opener must not inherit the hidden console flag.
        const result = await run(opener.command, opener.args, {timeout: 10000, windowsHide: false});
        // explorer.exe exits 1 even when it opened the folder.
        const opened = result.ok || (platform.IS_WIN && result.code === 1);
        return sendJson(res, opened ? 200 : 500, opened ? {ok: true} : {ok: false, error: result.error || '打开失败'});
      }

      res.writeHead(404, {'content-type': 'text/plain; charset=utf-8'});
      res.end('not found');
    } catch (error) {
      log(`control request failed: ${error?.stack || error}`);
      if (!res.headersSent) sendJson(res, error?.statusCode || 500, {ok: false, error: String(error?.message || error)});
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      ownPort = server.address().port;
      log(`listening on http://127.0.0.1:${ownPort}`);
      resolve({server, port: ownPort});
    });
  });
}
