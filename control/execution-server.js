#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomBytes, timingSafeEqual, createHash, createHmac} from 'node:crypto';
import {isIP} from 'node:net';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform, {localNetworkUrls} from '../lib/platform.js';
import {read as readBridgeSettings, readForEnforcement, hostIdentity, EXECUTION_AUTH_MODES} from '../lib/bridge-settings.js';
import {readExecutionTotpStore, totpFingerprintFor, verifyExecutionTotp} from '../lib/execution-totp.js';
import {readExecutionState, readExecutionProjectSessions, readExecutionTrace, readExecutionWorkspace, executionEtag, deleteExecutionConversations} from './execution.js';
import {createExecutionUiSettingsStore} from './execution-ui-settings.js';
import {createAgentHostControl, AGENT_MODES} from './agent-host.js';
import {version} from '../version.js';

// Standalone HTTP service for the 执行过程（实时） page.
//
// The bridge console (control/server.js) intentionally carries no route and no
// menu entry for this view: the execution page is its own process on its own
// port, so the console and the execution view can evolve (and later be exposed
// remotely) independently. It reads bridge.db through control/execution.js and
// drives input / stop / AskQuestion answers through Cursor's local Agent Host
// daemon (control/agent-host.js, the same process the IDE uses). Run it in a
// browser:
//
//   node control/execution-server.js [--port 3590] [--host 0.0.0.0] [--open]
//
// The service binds 0.0.0.0 by default so phones on the same LAN can open
// http://<lan-ip>:<port>/; pass --host 127.0.0.1 (or set
// CURSOR_BRIDGE_EXECUTION_HOST) to keep it loopback-only. The per-process
// control token is no longer inlined into the page: the page exchanges a
// connection key (URL fragment #k=) or its HttpOnly session cookie at
// POST /api/execution/auth for the token. Host/Origin checks reject
// DNS-rebinding hostnames; a configured remote https origin is only allowed
// while access control is armed (required + at least one enabled key).

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3590;
const DEFAULT_HOST = '0.0.0.0';
const TOKEN_HEADER = 'x-magpiebridge-token';
const ACCESS_KEY_HEADER = 'x-magpiebridge-key';
const SESSION_COOKIE = 'bridge_exec_session';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const AUTH_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 60 * 1000;
const AUTH_BLOCK_MS = 30 * 1000;
const AUTH_GLOBAL_LIMIT = 200;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

function isLoopbackAddress(value) {
  const raw = String(value || '').trim();
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
}
const EXECUTION_MEMO_TTL = 4000;
const FILE_PREVIEW_LIMIT = 1536 * 1024;
const WORKSPACE_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'vendor', 'target', '.next', '.nuxt',
  '.cache', 'coverage', '.idea', '.vscode', '__pycache__'
]);
const WORKSPACE_LIST_LIMIT = 40;
const WORKSPACE_SCAN_MAX = 16000;
const WORKSPACE_SCAN_DEADLINE = 400;
const WORKSPACE_INDEX_TTL = 30000;
const workspaceIndexCache = new Map();
const ASSETS = new Map([
  ['/execution.css', {file: 'execution.css', type: 'text/css; charset=utf-8'}],
  ['/execution-ui.js', {file: 'execution-ui.js', type: 'text/javascript; charset=utf-8'}],
  // PWA installability assets (Chromium-based browsers offer "安装网页应用"
  // only with a linked manifest, 192/512 icons and a fetch-handling worker).
  ['/manifest.webmanifest', {file: 'pwa/manifest.webmanifest', type: 'application/manifest+json; charset=utf-8'}],
  ['/sw.js', {file: 'pwa/sw.js', type: 'text/javascript; charset=utf-8'}],
  ['/pwa/icon-192.png', {file: 'pwa/icon-192.png', type: 'image/png'}],
  ['/pwa/icon-512.png', {file: 'pwa/icon-512.png', type: 'image/png'}],
  ['/pwa/icon-maskable-512.png', {file: 'pwa/icon-maskable-512.png', type: 'image/png'}]
]);
// System-bar / splash colors per page theme. Mirrored by THEME_BAR_COLORS /
// THEME_NAV_COLORS in execution-ui.js so server-rendered HTML + manifest and
// runtime meta updates always agree (light: white glass header, dark: dark glass).
const PWA_THEME = Object.freeze({
  light: {themeColor: '#FFFFFF', backgroundColor: '#F1F4F9', navColor: '#FFFFFF'},
  dark: {themeColor: '#191C24', backgroundColor: '#101217', navColor: '#101217'}
});

function normalizeHostname(value) {
  return String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
}

function urlHost(host) {
  const raw = String(host || '').trim();
  if (!raw || raw === '0.0.0.0') return '127.0.0.1';
  if (raw === '::') return '[::1]';
  return raw.includes(':') ? `[${raw}]` : raw;
}

// Host/Origin allow-list for one request. Loopback names are always accepted;
// when bound to a LAN-reachable address (0.0.0.0 / :: / a specific interface),
// the machine's own interface addresses and hostname are accepted too. A
// public hostname such as evil.example stays rejected to block DNS rebinding.
// `remoteUrl` (https only) is added only when access control is armed
// (required=true and at least one enabled key), so a filled-in remote link
// can never expose an unauthenticated server.
export function executionAllowedHosts(port, {bindHost = DEFAULT_HOST, interfaces = os.networkInterfaces(), hostname = os.hostname(), remoteUrl = '', armed = false} = {}) {
  const value = Number(port);
  const bind = normalizeHostname(bindHost);
  const loopbackOnly = bind === 'localhost' || bind === '::1' || /^127\./.test(bind);
  const hostnames = new Set(['localhost', '127.0.0.1', '::1']);
  if (!loopbackOnly) {
    for (const entries of Object.values(interfaces || {})) {
      for (const info of entries || []) {
        if (!info || info.internal) continue;
        const address = normalizeHostname(info.address);
        if (!address || address === '0.0.0.0' || address === '::') continue;
        if (/^169\.254\./.test(address) || /^fe80:/.test(address)) continue;
        hostnames.add(address);
      }
    }
    const localName = normalizeHostname(hostname);
    if (localName) {
      hostnames.add(localName);
      if (!localName.includes('.')) hostnames.add(`${localName}.local`);
      else if (localName.endsWith('.local')) hostnames.add(localName.slice(0, -'.local'.length));
    }
    if (bind && bind !== '0.0.0.0' && bind !== '::') hostnames.add(bind);
  }
  const hosts = new Set();
  for (const name of hostnames) hosts.add(name.includes(':') ? `[${name}]:${value}` : `${name}:${value}`);
  let remote = null;
  if (armed === true && typeof remoteUrl === 'string' && remoteUrl.trim()) {
    try {
      const parsed = new URL(remoteUrl.trim());
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
        const remoteName = normalizeHostname(parsed.hostname);
        const remotePort = parsed.port ? Number(parsed.port) : 443;
        if (remoteName && Number.isInteger(remotePort) && remotePort >= 1 && remotePort <= 65535) {
          remote = {hostname: remoteName, port: remotePort, origin: parsed.origin};
        }
      }
    } catch { /* an invalid remote link must never widen the allow-list */ }
  }
  return {hostnames, hosts, loopbackOnly, remote};
}

// Host header parser: accepts `name:port`, `[v6]:port` and (for the remote
// https entry) a bare `name` / `[v6]` with port=null. Anything with spaces,
// commas or extra colons is rejected as malformed.
function parseHostHeader(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || /[\s,]/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 2) return null;
    const hostname = normalizeHostname(raw.slice(1, end));
    if (!hostname) return null;
    const rest = raw.slice(end + 1);
    if (rest === '') return {hostname, port: null};
    if (!/^:\d+$/.test(rest)) return null;
    const port = Number(rest.slice(1));
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? {hostname, port} : null;
  }
  const match = /^([^:]+)(?::(\d+))?$/.exec(raw);
  if (!match) return null;
  const hostname = normalizeHostname(match[1]);
  if (!hostname) return null;
  if (match[2] === undefined) return {hostname, port: null};
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? {hostname, port} : null;
}

// Local names need `:ownPort`; the armed remote https entry accepts its exact
// port, and port 443 without a port (what browsers send for https).
function hostAllowed(port, access, hostHeader) {
  if (!hostHeader) return false;
  if (hostHeader.port === port && access.hostnames.has(hostHeader.hostname)) return true;
  if (access.remote && hostHeader.hostname === access.remote.hostname) {
    if (hostHeader.port === access.remote.port) return true;
    if (hostHeader.port === null && access.remote.port === 443) return true;
  }
  return false;
}

// Missing Origin is allowed (non-browser clients still need the token and the
// access key/cookie). Any present Origin must match exactly: local http on
// ownPort, or the configured https remote origin. `null` is rejected.
function originAllowed(port, access, origin) {
  if (typeof origin !== 'string' || !origin || origin === 'null') return false;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.username || parsed.password) return false;
  if (parsed.origin !== origin) return false;
  if (parsed.protocol === 'http:') {
    return Number(parsed.port || 80) === port && access.hostnames.has(normalizeHostname(parsed.hostname));
  }
  if (parsed.protocol === 'https:') {
    return Boolean(access.remote) && parsed.origin === access.remote.origin;
  }
  return false;
}

function pageCsp() {
  return "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function filePreviewError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function findWorkspaceBasename(workspaceReal, name) {
  if (!name || /[\\/]/.test(name)) return {match: '', ambiguous: false};
  const skipDirs = WORKSPACE_SKIP_DIRS;
  const queue = [workspaceReal];
  const matches = [];
  let visited = 0;
  const deadline = Date.now() + 400;
  while (queue.length && visited < 12000 && Date.now() < deadline) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 12000 || Date.now() > deadline) break;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) queue.push(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name === name) {
        matches.push(path.join(dir, entry.name));
        if (matches.length > 1) return {match: '', ambiguous: true};
      }
    }
  }
  return {match: matches.length === 1 ? matches[0] : '', ambiguous: false};
}

// Read a text file for the file-reference preview. The path is resolved inside
// the conversation workspace (after realpath, so symlinks cannot escape); only
// regular files within that boundary are readable.
export function readWorkspacePreview(workspace, requested, {homeDir = os.homedir(), limit = FILE_PREVIEW_LIMIT} = {}) {
  const rawWorkspace = String(workspace || '').trim();
  const rawPath = String(requested || '').trim();
  if (!rawWorkspace) throw filePreviewError(404, '未找到会话工作区');
  if (!rawPath || rawPath.length > 1024 || rawPath.includes('\0')) throw filePreviewError(400, '文件路径无效');
  let workspaceReal;
  try {
    workspaceReal = fs.realpathSync(rawWorkspace);
    if (!fs.statSync(workspaceReal).isDirectory()) throw new Error('not a directory');
  } catch {
    throw filePreviewError(404, '工作区目录不存在');
  }
  let candidate;
  if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    candidate = path.join(homeDir, rawPath.slice(1));
  } else if (path.isAbsolute(rawPath)) {
    candidate = rawPath;
  } else {
    candidate = path.resolve(workspaceReal, rawPath);
  }
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    if (!/[\\/]/.test(rawPath) && !rawPath.startsWith('~') && !path.isAbsolute(rawPath)) {
      const found = findWorkspaceBasename(workspaceReal, rawPath);
      if (found.ambiguous) throw filePreviewError(409, `工作区内存在多个同名文件，请使用完整路径：${rawPath}`);
      if (found.match) {
        try { real = fs.realpathSync(found.match); } catch { /* stays missing */ }
      }
    }
    if (!real) throw filePreviewError(404, `文件不存在：${rawPath}`);
  }
  const relative = path.relative(workspaceReal, real);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw filePreviewError(403, '仅支持预览当前工作区内的文件');
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw filePreviewError(404, `文件不存在：${rawPath}`);
  }
  if (!stat.isFile()) throw filePreviewError(400, '仅支持预览普通文件');
  const maxBytes = Math.max(1, Number(limit) || FILE_PREVIEW_LIMIT);
  const want = Math.min(stat.size, maxBytes);
  const buffer = Buffer.alloc(want);
  const fd = fs.openSync(real, 'r');
  let read = 0;
  try {
    while (read < want) {
      const count = fs.readSync(fd, buffer, read, want - read, read);
      if (!count) break;
      read += count;
    }
  } finally {
    fs.closeSync(fd);
  }
  const data = buffer.subarray(0, read);
  if (data.subarray(0, Math.min(data.length, 8192)).includes(0)) {
    throw filePreviewError(415, '暂不支持预览二进制文件');
  }
  const text = data.toString('utf8');
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized ? normalized.split('\n').length - (normalized.endsWith('\n') ? 1 : 0) : 0;
  const displayPath = rawPath.startsWith('~') || path.isAbsolute(rawPath)
    ? rawPath
    : relative.split(path.sep).join('/');
  return {
    path: displayPath,
    text,
    truncated: stat.size > read,
    bytes: stat.size,
    lines: Math.max(lines, normalized ? 1 : 0),
    modifiedAt: Math.round(Number(stat.mtimeMs) || 0)
  };
}

function buildWorkspaceIndex(workspaceReal, {maxEntries = WORKSPACE_SCAN_MAX, deadlineMs = WORKSPACE_SCAN_DEADLINE} = {}) {
  const entries = [];
  const queue = [{rel: '', full: workspaceReal}];
  const deadline = Date.now() + deadlineMs;
  let truncated = false;
  while (queue.length && entries.length < maxEntries) {
    const current = queue.shift();
    let dirents;
    try {
      dirents = fs.readdirSync(current.full, {withFileTypes: true});
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (entries.length >= maxEntries || Date.now() > deadline) { truncated = true; break; }
      const rel = current.rel ? `${current.rel}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (WORKSPACE_SKIP_DIRS.has(dirent.name)) continue;
        entries.push({path: rel, name: dirent.name, dir: current.rel, type: 'dir'});
        queue.push({rel, full: path.join(current.full, dirent.name)});
      } else if (dirent.isFile()) {
        entries.push({path: rel, name: dirent.name, dir: current.rel, type: 'file'});
      }
    }
    if (truncated) break;
  }
  return {entries, truncated: truncated || queue.length > 0};
}

function workspaceIndex(workspaceReal, {now = Date.now()} = {}) {
  const cached = workspaceIndexCache.get(workspaceReal);
  if (cached && now - cached.at < WORKSPACE_INDEX_TTL) return cached;
  const built = buildWorkspaceIndex(workspaceReal);
  const entry = {at: now, ...built};
  workspaceIndexCache.set(workspaceReal, entry);
  while (workspaceIndexCache.size > 3) {
    const oldest = [...workspaceIndexCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!oldest) break;
    workspaceIndexCache.delete(oldest[0]);
  }
  return entry;
}

// List files and folders inside a workspace for the composer @ reference menu.
// Only workspace-relative paths are returned; heavy directories are skipped and
// the scan is bounded by entry count and a short deadline, cached briefly so
// typing a query does not rescan the tree every keystroke.
export function listWorkspaceEntries(workspace, query = '', {limit = WORKSPACE_LIST_LIMIT, now = Date.now()} = {}) {
  const rawWorkspace = String(workspace || '').trim();
  const rawQuery = String(query || '').trim().slice(0, 200);
  if (!rawWorkspace) throw filePreviewError(400, '请选择工作区');
  if (!path.isAbsolute(rawWorkspace) && !rawWorkspace.startsWith('~')) throw filePreviewError(400, '工作区路径无效');
  let workspaceReal;
  try {
    const resolved = rawWorkspace.startsWith('~') ? path.join(os.homedir(), rawWorkspace.slice(1)) : rawWorkspace;
    workspaceReal = fs.realpathSync(resolved);
    if (!fs.statSync(workspaceReal).isDirectory()) throw new Error('not a directory');
  } catch {
    throw filePreviewError(404, '工作区目录不存在');
  }
  const indexed = workspaceIndex(workspaceReal, {now});
  const q = rawQuery.toLowerCase().replace(/\\/g, '/');
  const max = Math.max(1, Math.min(60, Number(limit) || WORKSPACE_LIST_LIMIT));
  let items;
  if (!q) {
    items = indexed.entries
      .filter((entry) => !entry.dir)
      .sort((a, b) => (a.type === b.type ? 0 : a.type === 'dir' ? -1 : 1) || a.name.localeCompare(b.name))
      .slice(0, max);
  } else {
    const scored = [];
    for (const entry of indexed.entries) {
      const lowerPath = entry.path.toLowerCase();
      const lowerName = entry.name.toLowerCase();
      let score = -1;
      if (lowerPath.startsWith(q)) score = 0;
      else if (lowerName.startsWith(q)) score = 1;
      else if (lowerName.includes(q)) score = 2;
      else if (lowerPath.includes(q)) score = 3;
      if (score < 0) continue;
      scored.push({entry, score});
    }
    scored.sort((a, b) => a.score - b.score
      || a.entry.path.length - b.entry.path.length
      || a.entry.path.localeCompare(b.entry.path));
    items = scored.slice(0, max).map((item) => item.entry);
  }
  return {
    workspace: workspaceReal,
    query: rawQuery,
    items,
    total: items.length,
    truncated: Boolean(indexed.truncated)
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  });
  res.end(JSON.stringify(body));
}

function sendText(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  });
  res.end(body);
}

function readJsonBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const value = JSON.parse(text);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return reject(new Error('请求格式无效'));
        resolve(value);
      } catch {
        reject(new Error('请求格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeNameList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  for (const item of value) {
    const name = String(item || '').trim();
    if (!/^[^\u0000-\u001f\s/\\]{1,120}$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    if (seen.size >= 32) break;
  }
  return [...seen];
}

const CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const TURN_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const AGENT_MODE_IDS = new Set(AGENT_MODES.map((mode) => mode.id));

function resolveModelParameters(model, raw) {
  const provided = Array.isArray(raw) ? raw : [];
  const definitions = Array.isArray(model?.parameters) ? model.parameters : [];
  const defaults = Array.isArray(model?.defaults) ? model.defaults : [];
  const resolved = [];
  for (const definition of definitions) {
    const options = Array.isArray(definition.options) ? definition.options.map((option) => String(option.value)) : [];
    const given = provided.find((item) => item && String(item.id) === String(definition.id));
    const fallback = defaults.find((item) => String(item.id) === String(definition.id))?.value
      ?? options[0]
      ?? '';
    let value = String(fallback ?? '');
    if (given !== undefined && options.includes(String(given.value))) value = String(given.value);
    if (value !== '') resolved.push({id: String(definition.id), value});
  }
  if (resolved.length) return resolved;
  if (defaults.length) return defaults.map((item) => ({id: String(item.id), value: String(item.value)}));
  return provided.filter((item) => item && item.id).map((item) => ({id: String(item.id), value: String(item.value ?? '')}));
}

// Cheap change detector: when the page repeats its etag and bridge.db (plus
// WAL/SHM) has not been touched, the whole trace does not need to be re-read.
// A short TTL bounds any filesystem timestamp coarseness on Windows.
function executionFileSignature(files) {
  const part = (file) => {
    try {
      const info = fs.statSync(file);
      return `${info.size}:${info.mtimeMs}`;
    } catch {
      return '0';
    }
  };
  return `${part(files.database)}|${part(files.databaseWal)}|${part(files.databaseShm)}`;
}

export function createExecutionServer({port = DEFAULT_PORT, host = DEFAULT_HOST, home, log = () => {}, now = Date.now, agentHost = null, newSessionWaitMs = 3000, authFailureDelayMs = 100} = {}) {
  const homeDir = home || process.env.CURSOR_BRIDGE_HOME || os.homedir();
  const root = platform.current.paths(homeDir).config;
  const database = path.join(root, 'data', 'bridge.db');
  const statusFile = path.join(root, 'status.json');
  const files = {database, databaseWal: `${database}-wal`, databaseShm: `${database}-shm`};
  const settingsStore = createExecutionUiSettingsStore({root, now});
  const control = agentHost || createAgentHostControl({home: homeDir, log});
  const token = randomBytes(32).toString('hex');
  let ownPort = port;
  let memo = null;

  const tokenMatches = (given) => {
    const got = Buffer.from(String(given || ''));
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  // The manifest link carries the plugin version so an installed PWA re-fetches
  // a fresh manifest after each release, and the saved/requested theme so the
  // manifest theme_color (system status/navigation bars) matches the page
  // instead of staying on the install-time light color.
  function requestedTheme(req, url) {
    const explicit = String(url.searchParams.get('theme') || '');
    if (explicit === 'dark' || explicit === 'light') return explicit;
    const stored = settingsStore.snapshot().settings?.theme;
    if (stored === 'dark' || stored === 'light') return stored;
    const hinted = String(req.headers['sec-ch-prefers-color-scheme'] || '').trim();
    if (hinted === 'dark' || hinted === 'light') return hinted;
    return 'light';
  }

  // Xiaomi's browser PWA shell ignores light theme_color (it dims it ~40% and
  // keeps white status icons, leaving a grey bar) and never colors the bottom
  // navigation bar. For that shell: omit the light theme_color so the shell's
  // default white bar is used; keep dark theme_color (dimmed ≈ page canvas);
  // request fullscreen so any version honoring it can hide both system bars.
  // Other browsers keep standalone + dynamic theme_color. The `shell=xiaomi`
  // query marker keeps the behavior even when the shell fetches the manifest
  // without its browser UA.
  const XIAOMI_UA = /XiaoMi\/MiuiBrowser|MiuiBrowser|MIBrowser/i;
  const isXiaomiBrowser = (req, url = null) => {
    if (url && String(url.searchParams.get('shell') || '').toLowerCase() === 'xiaomi') return true;
    return XIAOMI_UA.test(String(req?.headers?.['user-agent'] || ''));
  };

  const pageHtml = (theme = 'light', xiaomi = false) => {
    const colors = PWA_THEME[theme] || PWA_THEME.light;
    const shell = xiaomi ? '&shell=xiaomi' : '';
    let html = fs.readFileSync(path.join(here, 'execution.html'), 'utf8')
      .replace('href="/manifest.webmanifest"', `href="/manifest.webmanifest?v=${encodeURIComponent(version)}&theme=${theme}${shell}"`);
    if (xiaomi && theme !== 'dark') {
      // 小米外壳会把浅色 theme-color 压暗成灰色：浅色不声明主题色，交给外壳默认白色兜底。
      return html
        .replace(/<meta name="theme-color" content="#FFFFFF">\r?\n?/, '')
        .replace(/<meta name="android-navigation-bar-color" content="#FFFFFF">\r?\n?/, '');
    }
    return html
      .replace('<meta name="theme-color" content="#FFFFFF">', `<meta name="theme-color" content="${colors.themeColor}">`)
      .replace('<meta name="android-navigation-bar-color" content="#FFFFFF">', `<meta name="android-navigation-bar-color" content="${colors.navColor}">`);
  };

  const themedManifest = (theme = 'light', req = null, url = null) => {
    const colors = PWA_THEME[theme] || PWA_THEME.light;
    const base = JSON.parse(fs.readFileSync(path.join(here, 'pwa/manifest.webmanifest'), 'utf8'));
    const manifest = {...base, theme_color: colors.themeColor, background_color: colors.backgroundColor};
    const xiaomi = Boolean(req || url) && isXiaomiBrowser(req, url);
    if (xiaomi) {
      manifest.display = 'fullscreen';
      manifest.display_override = ['fullscreen'];
      if (theme !== 'dark') delete manifest.theme_color;
    }
    if (log && req) log(`manifest: display=${manifest.display} theme=${theme} xiaomi=${xiaomi} ua=${String(req.headers['user-agent'] || '').slice(0, 120)}`);
    return `${JSON.stringify(manifest, null, 2)}\n`;
  };

  const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest();
  // v2 binds the cookie to the key's current TOTP binding state (fingerprint):
  // binding, rebinding or removing a secret changes the fingerprint and
  // revokes every cookie issued before it. Older v1 cookies are rejected and
  // the browser logs in again once.
  const sessionHmac = (key, id, fingerprint = 'none') => createHmac('sha256', key).update(`v2:${id}:${fingerprint}`).digest('base64url');

  // Compare the candidate against every enabled key (sha256 digests, fixed
  // length) without short-circuiting, so timing does not reveal match order.
  const findEnabledKey = (settings, given) => {
    const value = typeof given === 'string' ? given.trim() : '';
    if (!value) return null;
    const digest = sha256(value);
    let matched = null;
    for (const entry of settings.executionAccessKeys || []) {
      if (!entry || entry.enabled !== true || typeof entry.key !== 'string') continue;
      const candidate = sha256(entry.key);
      if (candidate.length === digest.length && timingSafeEqual(candidate, digest)) matched = entry;
    }
    return matched;
  };

  const parseCookies = (header) => {
    const out = new Map();
    for (const part of String(header || '').split(';')) {
      const index = part.indexOf('=');
      if (index <= 0) continue;
      const name = part.slice(0, index).trim();
      if (!name || out.has(name)) continue;
      out.set(name, part.slice(index + 1).trim());
    }
    return out;
  };

  // Cookie value: keyId.hmac(key, "v2:keyId:totpFingerprint"). Looking the key
  // up among the currently enabled entries makes disable/delete/regenerate
  // revoke the session on the very next request; the TOTP fingerprint does the
  // same when the dynamic-password binding changes.
  const findSessionKey = (settings, cookies, storeState) => {
    const raw = cookies.get(SESSION_COOKIE);
    if (!raw) return null;
    const dot = raw.indexOf('.');
    if (dot <= 0) return null;
    const id = raw.slice(0, dot);
    const provided = raw.slice(dot + 1);
    if (!id || !provided || !/^[A-Za-z0-9_-]+$/.test(provided)) return null;
    const entry = (settings.executionAccessKeys || []).find((item) => item && item.id === id && item.enabled === true && typeof item.key === 'string');
    if (!entry) return null;
    const expected = sessionHmac(entry.key, id, totpFingerprintFor(storeState(), id));
    const got = Buffer.from(provided);
    const want = Buffer.from(expected);
    return got.length === want.length && timingSafeEqual(got, want) ? entry : null;
  };

  // Failed-access-key throttle: per client bucket plus a global ceiling so
  // rotating source addresses does not make guessing cheap. Remote requests go
  // through cloudflared (socket address is loopback), so the visitor's address
  // comes from Cloudflare's CF-Connecting-IP when the Host is our remote entry.
  const authBuckets = new Map();
  let globalAuthFailures = [];
  let globalBlockedUntil = 0;

  const pruneAuthEntry = (entry, stamp) => {
    if (!entry) return null;
    entry.failures = entry.failures.filter((at) => stamp - at < AUTH_FAILURE_WINDOW_MS);
    return entry;
  };

  const authClientId = (req, hostHeader, access) => {
    const socketAddress = req.socket?.remoteAddress || '';
    const isRemote = Boolean(access.remote && hostHeader && hostHeader.hostname === access.remote.hostname);
    // CF-Connecting-IP is only meaningful when the request really came through
    // cloudflared on loopback; LAN clients cannot mint fresh buckets by
    // spoofing the public Host plus a rotating header.
    if (isRemote && isLoopbackAddress(socketAddress)) {
      const forward = req.headers['cf-connecting-ip'];
      const value = typeof forward === 'string' ? forward.trim() : '';
      if (value && isIP(value) !== 0) return `cf:${value}`;
    }
    return `sock:${socketAddress || 'unknown'}`;
  };

  const authThrottleSeconds = (client) => {
    const stamp = now();
    globalAuthFailures = globalAuthFailures.filter((at) => stamp - at < AUTH_FAILURE_WINDOW_MS);
    if (globalBlockedUntil > stamp) return Math.max(1, Math.ceil((globalBlockedUntil - stamp) / 1000));
    const entry = pruneAuthEntry(authBuckets.get(client), stamp);
    if (entry) authBuckets.set(client, entry);
    if (entry && entry.blockedUntil > stamp) return Math.max(1, Math.ceil((entry.blockedUntil - stamp) / 1000));
    if (authBuckets.size > 1000) {
      for (const [key, value] of authBuckets) {
        if (authBuckets.size <= 500) break;
        if (!value.blockedUntil || value.blockedUntil <= stamp) authBuckets.delete(key);
      }
    }
    return 0;
  };

  const noteAuthFailure = (client) => {
    const stamp = now();
    const entry = pruneAuthEntry(authBuckets.get(client), stamp) || {failures: [], blockedUntil: 0};
    entry.failures.push(stamp);
    if (entry.failures.length >= AUTH_FAILURE_LIMIT) {
      entry.blockedUntil = stamp + AUTH_BLOCK_MS;
      entry.failures = [];
    }
    authBuckets.set(client, entry);
    globalAuthFailures.push(stamp);
    if (globalAuthFailures.length >= AUTH_GLOBAL_LIMIT) {
      globalBlockedUntil = stamp + AUTH_BLOCK_MS;
      globalAuthFailures = [];
    }
  };

  const clearAuthFailures = (client) => authBuckets.delete(client);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${urlHost(host)}:${ownPort}`);
      // Fail-closed read for access control: a corrupt file never falls back
      // to "not required"; it turns every /api/* into a 503 until fixed.
      const enforcement = readForEnforcement(root);
      const settings = enforcement.ok ? enforcement.settings : null;
      const armed = Boolean(settings && settings.executionAccessRequired === true
        && (settings.executionAccessKeys || []).some((entry) => entry.enabled === true));
      const access = executionAllowedHosts(ownPort, {
        bindHost: host,
        remoteUrl: settings?.executionRemoteUrl || '',
        armed
      });
      const hostHeader = parseHostHeader(req.headers.host);
      if (!hostAllowed(ownPort, access, hostHeader)) {
        return sendText(res, 421, 'misdirected request');
      }
      const origin = req.headers.origin;
      if (origin !== undefined && !originAllowed(ownPort, access, origin)) {
        return sendText(res, 403, 'origin not allowed');
      }

      if (req.method === 'GET' && url.pathname === '/healthz') {
        if (hostHeader && LOOPBACK_HOSTNAMES.has(hostHeader.hostname) && isLoopbackAddress(req.socket?.remoteAddress)) {
          return sendJson(res, 200, {ok: true, port: ownPort, pid: process.pid});
        }
        return sendJson(res, 200, {ok: true});
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/execution.html' || url.pathname === '/execution')) {
        const html = pageHtml(requestedTheme(req, url), isXiaomiBrowser(req, url));
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'accept-ch': 'Sec-CH-Prefers-Color-Scheme',
          'content-security-policy': pageCsp()
        });
        return res.end(html);
      }

      const asset = ASSETS.get(url.pathname);
      if (req.method === 'GET' && asset) {
        if (asset.file === 'pwa/manifest.webmanifest') {
          return sendText(res, 200, themedManifest(requestedTheme(req, url), req, url), asset.type);
        }
        return sendText(res, 200, fs.readFileSync(path.join(here, asset.file)), asset.type);
      }

      if (url.pathname.startsWith('/api/')) {
        if (!enforcement.ok) {
          return sendJson(res, 503, {ok: false, error: '读取访问控制配置失败，请稍后重试'});
        }
        const current = enforcement.settings;
        const required = current.executionAccessRequired === true;
        const client = authClientId(req, hostHeader, access);
        const keyEntry = required ? findEnabledKey(current, req.headers[ACCESS_KEY_HEADER]) : null;
        // TOTP bindings are read lazily: plain "key" logins never touch the file.
        let totpState = null;
        const totpStore = () => {
          if (!totpState) totpState = readExecutionTotpStore(root);
          return totpState;
        };
        const cookieEntry = required && !keyEntry ? findSessionKey(current, parseCookies(req.headers.cookie), totpStore) : null;
        const authModeOf = (entry) => (entry && EXECUTION_AUTH_MODES.includes(entry.authMode) ? entry.authMode : 'key');
        // A header key on its own only authorises unaware requests when the
        // key's login mode is plain "key"; totp / key+totp keys must complete
        // /api/execution/auth (code verified) before their cookie counts.
        const authorized = !required || Boolean(cookieEntry || (keyEntry && authModeOf(keyEntry) === 'key'));

        if (req.method === 'POST' && url.pathname === '/api/execution/auth') {
          if (required) {
            const issueCookie = (entry) => {
              if (!entry) return;
              const secure = Boolean(access.remote && hostHeader && hostHeader.hostname === access.remote.hostname);
              const fingerprint = totpFingerprintFor(totpStore(), entry.id);
              const cookie = `${SESSION_COOKIE}=${entry.id}.${sessionHmac(entry.key, entry.id, fingerprint)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? '; Secure' : ''}`;
              res.setHeader('set-cookie', cookie);
            };
            let body = {};
            try { body = await readJsonBody(req, 4096); } catch { body = {}; }
            const code = typeof body.totp === 'string' ? body.totp.trim() : '';
            // Existing cookie session, or a plain "key" mode key: the current
            // behaviour where the key alone is the credential.
            if (cookieEntry || (keyEntry && authModeOf(keyEntry) === 'key')) {
              // Legitimate key/cookie holders are never throttled or locked out
              // by other clients' failed attempts.
              clearAuthFailures(client);
              if (keyEntry) issueCookie(keyEntry);
              return sendJson(res, 200, {ok: true, token, accessRequired: true});
            }
            if (keyEntry) {
              // TOTP mode: the connection key only identifies the device; a
              // 6-digit code from the authenticator app (or a one-time recovery
              // code) is required before the session token/cookie is issued.
              const mode = authModeOf(keyEntry);
              if (!code) {
                return sendJson(res, 401, {ok: false, code: 'totp_required', mode, error: '需要动态密码'});
              }
              const state = totpStore();
              if (!state.ok || !state.keys?.[keyEntry.id]?.secret) {
                return sendJson(res, 503, {ok: false, code: 'totp_unavailable', error: '动态密码配置不可用，请在控制台重新绑定'});
              }
              const verdict = verifyExecutionTotp(root, keyEntry.id, code, {at: now()});
              if (verdict.ok) {
                clearAuthFailures(client);
                issueCookie(keyEntry);
                return sendJson(res, 200, {ok: true, token, accessRequired: true});
              }
              if (verdict.reason === 'unavailable') {
                return sendJson(res, 503, {ok: false, code: 'totp_unavailable', error: '动态密码配置不可用，请在控制台重新绑定'});
              }
              const retryAfter = authThrottleSeconds(client);
              if (retryAfter > 0) {
                res.setHeader('retry-after', String(retryAfter));
                return sendJson(res, 429, {ok: false, error: '尝试过于频繁，请稍后再试'});
              }
              noteAuthFailure(client);
              if (authFailureDelayMs > 0) await sleep(authFailureDelayMs);
              return sendJson(res, 401, {ok: false, code: 'totp_invalid', error: '动态码不正确或已过期'});
            }
            if (code) {
              // Dynamic-code-only login (「仅动态密码」 keys): the gate no longer
              // carries the key in the URL, so the code alone is matched
              // against every enabled TOTP-only key. "key+totp" keys are never
              // matched here — they still need the key as the first factor.
              const candidates = (current.executionAccessKeys || []).filter((entry) => entry && entry.enabled === true && authModeOf(entry) === 'totp');
              if (!candidates.length) {
                return sendJson(res, 401, {ok: false, code: 'totp_not_configured', error: '没有启用「仅动态密码」的设备，请用连接密钥登录'});
              }
              const state = totpStore();
              if (!state.ok) {
                return sendJson(res, 503, {ok: false, code: 'totp_unavailable', error: '动态密码配置不可用，请在控制台重新绑定'});
              }
              const bound = candidates.filter((entry) => Boolean(state.keys?.[entry.id]?.secret));
              if (!bound.length) {
                return sendJson(res, 503, {ok: false, code: 'totp_unavailable', error: '动态密码配置不可用，请在控制台重新绑定'});
              }
              for (const entry of bound) {
                const verdict = verifyExecutionTotp(root, entry.id, code, {at: now()});
                if (verdict.ok) {
                  clearAuthFailures(client);
                  issueCookie(entry);
                  return sendJson(res, 200, {ok: true, token, accessRequired: true});
                }
                if (verdict.reason === 'unavailable') {
                  return sendJson(res, 503, {ok: false, code: 'totp_unavailable', error: '动态密码配置不可用，请在控制台重新绑定'});
                }
              }
              const retryAfter = authThrottleSeconds(client);
              if (retryAfter > 0) {
                res.setHeader('retry-after', String(retryAfter));
                return sendJson(res, 429, {ok: false, error: '尝试过于频繁，请稍后再试'});
              }
              noteAuthFailure(client);
              if (authFailureDelayMs > 0) await sleep(authFailureDelayMs);
              return sendJson(res, 401, {ok: false, code: 'totp_invalid', error: '动态码不正确或已过期'});
            }
            const retryAfter = authThrottleSeconds(client);
            if (retryAfter > 0) {
              res.setHeader('retry-after', String(retryAfter));
              return sendJson(res, 429, {ok: false, error: '尝试过于频繁，请稍后再试'});
            }
            noteAuthFailure(client);
            if (authFailureDelayMs > 0) await sleep(authFailureDelayMs);
            return sendJson(res, 401, {ok: false, code: 'access_key_required', error: '需要连接密钥'});
          }
          return sendJson(res, 200, {ok: true, token, accessRequired: required});
        }

        if (req.method === 'POST' && url.pathname === '/api/execution/auth/logout') {
          // Sign out this browser: expire the HttpOnly session cookie. Allowed
          // without a valid session so a stale cookie can always be cleared;
          // the page then reloads into the access gate to sign in again.
          const secure = Boolean(access.remote && hostHeader && hostHeader.hostname === access.remote.hostname);
          res.setHeader('set-cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`);
          return sendJson(res, 200, {ok: true});
        }

        if (required && !authorized) {
          const retryAfter = authThrottleSeconds(client);
          if (retryAfter > 0) {
            res.setHeader('retry-after', String(retryAfter));
            return sendJson(res, 429, {ok: false, error: '尝试过于频繁，请稍后再试'});
          }
          noteAuthFailure(client);
          if (authFailureDelayMs > 0) await sleep(authFailureDelayMs);
          return sendJson(res, 401, {ok: false, code: 'access_key_required', error: '需要连接密钥'});
        }
        if (required) clearAuthFailures(client);
        if (!tokenMatches(req.headers[TOKEN_HEADER])) {
          return sendJson(res, 403, {ok: false, error: '控制口令无效'});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/state') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const etagParam = String(url.searchParams.get('etag') || '').trim();
        const stamp = now();
        const mode = readJson(statusFile)?.mode || null;
        const settingsVersion = settingsStore.snapshot().version;
        // Machine identity for the page header (custom label or OS hostname).
        // Included in every response, including the unchanged (etag) replies,
        // so a label change made in the console reaches open pages without
        // invalidating the transcript cache.
        const host = hostIdentity(enforcement.settings);
        const emptyWatch = {interactions: [], version: 0, error: ''};
        const queueFor = async (id) => {
          if (!id || typeof control.listQueuedTurns !== 'function') return {turns: [], queueRevision: 0};
          try {
            const result = await control.listQueuedTurns({sessionId: id});
            return {
              turns: Array.isArray(result?.turns) ? result.turns : [],
              queueRevision: Number(result?.queueRevision) || 0
            };
          } catch (error) {
            return {turns: [], queueRevision: 0, error: String(error?.message || error)};
          }
        };
        const previewId = conversation || memo?.selected || '';
        const preview = previewId ? control.interactionsFor(previewId) : emptyWatch;
        const previewQueue = await queueFor(previewId);
        const previewKey = `${previewId}:${preview.version}:${preview.error || ''}`;
        const previewQueueKey = `${previewId}:${JSON.stringify(previewQueue)}`;
        try {
          const signature = executionFileSignature(files);
          if (etagParam && memo && memo.etag === etagParam && memo.signature === signature
            && memo.mode === mode && memo.watchKey === previewKey && memo.queueKey === previewQueueKey
            && stamp - memo.at < EXECUTION_MEMO_TTL) {
            return sendJson(res, 200, {ok: true, unchanged: true, etag: etagParam, now: stamp, mode, settingsVersion, host});
          }
          const state = await readExecutionState(database, {conversation, now: stamp});
          const watchId = state.selected || previewId || '';
          const watch = watchId === previewId ? preview : (watchId ? control.interactionsFor(watchId) : emptyWatch);
          const queue = watchId === previewId ? previewQueue : await queueFor(watchId);
          const interactions = watch.interactions || [];
          const full = {...state, mode, interactions, queue, settingsVersion, host};
          const etag = executionEtag(full);
          memo = {
            signature, etag, mode, at: stamp,
            watchKey: `${watchId}:${watch.version}:${watch.error || ''}`,
            queueKey: `${watchId}:${JSON.stringify(queue)}`,
            selected: state.selected || ''
          };
          if (etagParam && etagParam === etag) {
            return sendJson(res, 200, {ok: true, unchanged: true, etag, now: stamp, mode, settingsVersion, host});
          }
          return sendJson(res, 200, {ok: true, etag, ...full});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取执行过程失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/settings') {
        const snap = settingsStore.snapshot();
        return sendJson(res, 200, {ok: true, exists: snap.version > 0, ...snap});
      }

      if (req.method === 'PUT' && url.pathname === '/api/execution/settings') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const key = String(body.key || '').trim();
        if (!key || !Object.hasOwn(body, 'value')) return sendJson(res, 400, {ok: false, error: '设置项或取值无效'});
        try {
          const result = settingsStore.set(key, body.value);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 500, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/settings/migrate') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const values = body.settings;
        if (!values || typeof values !== 'object' || Array.isArray(values)) {
          return sendJson(res, 400, {ok: false, error: '设置格式无效'});
        }
        try {
          const result = settingsStore.migrate(values);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 500, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/file') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const requested = String(url.searchParams.get('path') || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        try {
          const workspace = await readExecutionWorkspace(database, conversation);
          const preview = readWorkspacePreview(workspace, requested, {homeDir});
          return sendJson(res, 200, {ok: true, ...preview});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, error: `读取文件失败：${error?.message || error}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/workspace-files') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const requestedWorkspace = String(url.searchParams.get('workspace') || '').trim();
        const query = String(url.searchParams.get('q') || '').trim().slice(0, 200);
        if (conversation && !CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        try {
          let workspace = requestedWorkspace;
          if (conversation && !workspace) workspace = await readExecutionWorkspace(database, conversation);
          const listed = listWorkspaceEntries(workspace, query, {limit: WORKSPACE_LIST_LIMIT});
          return sendJson(res, 200, {ok: true, ...listed});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/options') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const workspace = String(url.searchParams.get('workspace') || '').trim();
        try {
          const options = await control.options({conversation, workspace});
          return sendJson(res, 200, {ok: true, ...options});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取会话选项失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/new') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const workspace = String(body.workspace || '').trim();
        const text = String(body.text || '').trim();
        const mode = AGENT_MODE_IDS.has(body.mode) ? body.mode : 'agent';
        const modelId = String(body.modelId || '').trim();
        if (!text) return sendJson(res, 400, {ok: false, error: '请输入提示词'});
        if (text.length > 100000) return sendJson(res, 400, {ok: false, error: '提示词过长（最多 10 万字符）'});
        if (!workspace || !path.isAbsolute(workspace)) return sendJson(res, 400, {ok: false, error: '请选择工作区'});
        try {
          if (!fs.statSync(workspace).isDirectory()) return sendJson(res, 400, {ok: false, error: `工作区不是目录：${workspace}`});
        } catch {
          return sendJson(res, 400, {ok: false, error: `工作区目录不存在：${workspace}`});
        }
        const skills = normalizeNameList(body.skills);
        const commands = normalizeNameList(body.commands);
        try {
          let parameters = [];
          if (modelId) {
            const listed = await control.options({workspace});
            const model = (listed.models || []).find((item) => item.id === modelId);
            if (!model) return sendJson(res, 400, {ok: false, error: `模型不可用：${modelId}`});
            parameters = resolveModelParameters(model, body.parameters);
          }
          const created = await control.createSession({workspace});
          const sessionId = created.sessionId;
          const sent = await control.sendUserMessage({
            sessionId, text, mode, modelId, parameters, skills, commands, workspace
          });
          // The engine registers the conversation in bridge.db within a few
          // hundred milliseconds; wait briefly so the page can select it.
          let ready = false;
          const waitMs = Math.max(0, Number(newSessionWaitMs) || 0);
          const deadline = now() + waitMs;
          for (;;) {
            try {
              const trace = await readExecutionTrace(database, {conversationId: sessionId});
              if (trace) { ready = true; break; }
            } catch { /* keep waiting for the engine write */ }
            if (now() >= deadline) break;
            await sleep(80);
          }
          return sendJson(res, 200, {
            ok: true, conversationId: sessionId, turnId: sent.turnId, deliveredAs: sent.deliveredAs, ready, mode
          });
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `新建会话失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/message') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        const text = String(body.text || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!text) return sendJson(res, 400, {ok: false, error: '请输入消息内容'});
        if (text.length > 100000) return sendJson(res, 400, {ok: false, error: '消息过长（最多 10 万字符）'});
        const mode = AGENT_MODE_IDS.has(body.mode) ? body.mode : '';
        const skills = normalizeNameList(body.skills);
        const commands = normalizeNameList(body.commands);
        try {
          let workspace = String(body.workspace || '').trim();
          let tracedModel = '';
          try {
            const trace = await readExecutionTrace(database, {conversationId: conversation});
            workspace = workspace || trace?.conversation?.workspace || '';
            const rounds = (trace?.steps || []).filter((step) => step.kind === 'round' && step.llm?.model);
            tracedModel = rounds.length ? rounds[rounds.length - 1].llm.model : (trace?.conversation?.models?.at(-1) || '');
          } catch { /* trace lookup is best effort */ }
          let modelId = String(body.modelId || '').trim();
          let parameters = [];
          let modelDef = null;
          if (modelId) {
            try {
              const listed = typeof control.models === 'function'
                ? await control.models()
                : await control.options({conversation, workspace});
              modelDef = (listed.models || []).find((model) => model.id === modelId) || null;
            } catch { /* handled below */ }
            if (!modelDef) return sendJson(res, 400, {ok: false, error: `模型不可用：${modelId}`});
            parameters = resolveModelParameters(modelDef, body.parameters);
          } else if (tracedModel) {
            try {
              const listed = typeof control.models === 'function'
                ? await control.models()
                : await control.options({conversation, workspace});
              const match = (listed.models || []).find((model) => model.name === tracedModel || model.id === tracedModel);
              if (match) {
                modelId = match.id;
                parameters = resolveModelParameters(match, body.parameters);
              }
            } catch { /* daemon resolves its own default */ }
          }
          const sent = await control.sendUserMessage({
            sessionId: conversation, text, mode, modelId, parameters, skills, commands, workspace
          });
          return sendJson(res, 200, {ok: true, ...sent});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `发送消息失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/queue/edit') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        const turnId = String(body.turnId || '').trim();
        const text = String(body.text || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!TURN_ID.test(turnId)) return sendJson(res, 400, {ok: false, error: '排队消息 ID 无效'});
        if (!text) return sendJson(res, 400, {ok: false, error: '请输入消息内容'});
        if (text.length > 100000) return sendJson(res, 400, {ok: false, error: '消息过长（最多 10 万字符）'});
        try {
          const result = await control.editQueuedTurn({sessionId: conversation, turnId, text});
          if (!result.edited) return sendJson(res, 409, {ok: false, code: 'not_queued', error: '排队消息已开始执行或不存在'});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `修改排队消息失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/queue/cancel') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        const turnId = String(body.turnId || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!TURN_ID.test(turnId)) return sendJson(res, 400, {ok: false, error: '排队消息 ID 无效'});
        try {
          const result = await control.cancelQueuedTurn({sessionId: conversation, turnId});
          if (!result.cancelled) return sendJson(res, 409, {ok: false, code: 'not_queued', error: '排队消息已开始执行或不存在'});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `删除排队消息失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/queue/send-now') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        const turnId = String(body.turnId || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!TURN_ID.test(turnId)) return sendJson(res, 400, {ok: false, error: '排队消息 ID 无效'});
        try {
          const result = await control.sendQueuedTurnNow({sessionId: conversation, turnId});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          if (error?.code === 'QUEUED_TURN_NOT_FOUND') return sendJson(res, 409, {ok: false, code: 'not_queued', error: error.message});
          return sendJson(res, 502, {ok: false, error: `立即发送排队消息失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/queue/reorder') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        const turnIds = (Array.isArray(body.turnIds) ? body.turnIds : []).map((item) => String(item || '').trim());
        if (!turnIds.length || turnIds.length > 100 || turnIds.some((id) => !TURN_ID.test(id))) {
          return sendJson(res, 400, {ok: false, error: '排队顺序无效'});
        }
        try {
          await control.reorderQueuedTurns({sessionId: conversation, turnIds});
          return sendJson(res, 200, {ok: true});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `调整排队顺序失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/interrupt') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        try {
          const result = await control.interruptTurn({sessionId: conversation, turnId: String(body.turnId || '')});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `停止会话失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/interactions/respond') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        const interactionId = String(body.interactionId || '').trim();
        const queryId = Number(body.queryId);
        const answers = Array.isArray(body.answers) ? body.answers : [];
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!interactionId) return sendJson(res, 400, {ok: false, error: '缺少提问交互 ID'});
        if (!Number.isInteger(queryId) || queryId <= 0) return sendJson(res, 400, {ok: false, error: '提问交互编号无效'});
        if (!answers.length) return sendJson(res, 400, {ok: false, error: '缺少回答内容'});
        try {
          const result = await control.respondAskQuestion({sessionId: conversation, interactionId, queryId, answers});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `提交回答失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/delete') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (body.confirm !== true) return sendJson(res, 400, {ok: false, error: '删除会话需要二次确认'});
        try {
          let trace = null;
          try { trace = await readExecutionTrace(database, {conversationId: conversation}); } catch { trace = null; }
          if (trace && (trace.conversation?.status === 'running' || (trace.live && trace.live.state && trace.live.state !== 'idle'))) {
            return sendJson(res, 409, {ok: false, code: 'running', error: '会话正在运行，请先停止后再删除'});
          }
          const ids = [conversation];
          if (trace && !trace.conversation?.subagent) {
            for (const sub of trace.navigation?.subagents || []) {
              const id = String(sub?.conversationId || '').trim();
              if (id && id !== conversation && CONVERSATION_ID.test(id) && !ids.includes(id)) ids.push(id);
            }
          }
          let deleted = null;
          if (typeof deleteExecutionConversations === 'function') {
            deleted = await deleteExecutionConversations(database, ids);
          }
          let agentHostWarning = '';
          if (typeof control.deleteSessions === 'function') {
            try {
              const result = await control.deleteSessions({sessionIds: ids});
              const failed = (result?.results || []).filter((item) => item?.error);
              if (failed.length) agentHostWarning = failed.map((item) => item.error).join('; ');
            } catch (error) {
              agentHostWarning = String(error?.message || error);
            }
          }
          memo = null;
          return sendJson(res, 200, {ok: true, deleted: deleted?.deleted || ids, agentHostWarning});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `删除会话失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/sessions') {
        const project = String(url.searchParams.get('project') ?? '');
        const rawOffset = Number(url.searchParams.get('offset'));
        const rawLimit = Number(url.searchParams.get('limit'));
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
        try {
          const result = await readExecutionProjectSessions(database, {project, offset, limit});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取执行会话失败：${error.message}`});
        }
      }

      return sendText(res, 404, 'not found');
    } catch (error) {
      log(`execution request failed: ${error?.stack || error}`);
      if (!res.headersSent) sendJson(res, 500, {ok: false, error: String(error?.message || error)});
      else res.end();
    }
  });

  server.on('close', () => {
    try { control.close?.(); } catch { /* best effort */ }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      ownPort = server.address().port;
      const url = `http://${urlHost(host)}:${ownPort}/`;
      const lanUrls = host === '0.0.0.0' || host === '::' ? localNetworkUrls(ownPort) : [];
      log(`execution view: ${url}`);
      for (const lanUrl of lanUrls) log(`execution view (LAN): ${lanUrl}`);
      resolve({server, port: ownPort, token, url, lanUrls, database});
    });
  });
}

function parsePort(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : NaN;
}

function parseHost(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim();
  return value && !/\s/.test(value) && !value.startsWith('-') ? value : NaN;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: node control/execution-server.js [--port 3590] [--host 0.0.0.0] [--open]\n  独立执行过程服务（读取 bridge.db，控制经本机 Cursor Agent Host）；默认监听 0.0.0.0:3590（本机 http://127.0.0.1:3590/，局域网 http://<本机局域网IP>:3590/）；--host 127.0.0.1 可仅监听本机回环（也可用 CURSOR_BRIDGE_EXECUTION_HOST）；--open 自动打开浏览器');
    return;
  }
  const portAt = args.indexOf('--port');
  const rawPort = portAt >= 0 ? args[portAt + 1] : process.env.CURSOR_BRIDGE_EXECUTION_PORT;
  const parsed = parsePort(rawPort);
  let port = Number.isInteger(parsed) ? parsed : DEFAULT_PORT;
  if (Number.isNaN(parsed)) {
    console.error(`无效端口：${rawPort}（需为 1024–65535 的整数）`);
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(parsed)) {
    // No explicit --port/env: reuse the port saved from the console card.
    try {
      const homeDir = process.env.CURSOR_BRIDGE_HOME || os.homedir();
      const root = platform.current.paths(homeDir).config;
      const saved = Number(readBridgeSettings(root)?.executionPort);
      if (Number.isInteger(saved) && saved >= 1024 && saved <= 65535) port = saved;
    } catch { /* fall back to DEFAULT_PORT */ }
  }
  const hostAt = args.indexOf('--host');
  const rawHost = hostAt >= 0 ? args[hostAt + 1] : process.env.CURSOR_BRIDGE_EXECUTION_HOST;
  const parsedHost = parseHost(rawHost);
  if (Number.isNaN(parsedHost) || (hostAt >= 0 && rawHost === undefined)) {
    console.error(`无效监听地址：${rawHost ?? ''}（例如 0.0.0.0、127.0.0.1 或本机局域网 IP）`);
    process.exitCode = 1;
    return;
  }
  const host = parsedHost || DEFAULT_HOST;
  try {
    const {url, lanUrls} = await createExecutionServer({port, host, log: (line) => console.log(line)});
    console.log(`实时执行页已启动：${url}`);
    if (lanUrls.length) console.log(`局域网访问：${lanUrls.join('  ')}`);
    const loopbackOnly = host === 'localhost' || host === '::1' || /^127\./.test(host);
    console.log(loopbackOnly
      ? '读取 bridge.db；输入、停止与问答经本机 Cursor Agent Host；仅监听本机回环；按 Ctrl+C 退出。'
      : '读取 bridge.db；输入、停止与问答经本机 Cursor Agent Host；已开启局域网访问（页面含控制口令，请仅在可信局域网使用）；按 Ctrl+C 退出。');
    if (args.includes('--open')) {
      const opener = platform.current.openCommand(url);
      if (opener) execFile(opener.command, opener.args, {timeout: 10000}, () => {});
    }
  } catch (error) {
    const reason = String(error?.code || error?.message || error);
    if (reason === 'EADDRINUSE') console.error(`端口 ${port} 已被占用：请用 --port 指定其他端口，或关闭占用该端口的进程。`);
    else console.error(`启动失败：${reason}`);
    process.exitCode = 1;
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && entry === fileURLToPath(import.meta.url)) main();
