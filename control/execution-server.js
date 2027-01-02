#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import {gzipSync} from 'node:zlib';
import {randomBytes, timingSafeEqual, createHash, createHmac} from 'node:crypto';
import {isIP} from 'node:net';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform, {localNetworkUrls} from '../lib/platform.js';
import {read as readBridgeSettings, readForEnforcement, hostIdentity, EXECUTION_AUTH_MODES, HTML_PREVIEW_DEFAULT_PORT, validExecutionHostname, validHtmlPreviewTunnelName} from '../lib/bridge-settings.js';
import {atomic} from '../lib/settings.js';
import {readExecutionTotpStore, totpFingerprintFor, verifyExecutionTotp} from '../lib/execution-totp.js';
import {
  readExecutionState,
  readExecutionOverview,
  readExecutionProjectSessions,
  readExecutionTrace,
  readMessageImage,
  readExecutionWorkspace,
  readExecutionLiveState,
  readConversationFingerprints,
  readGlobalConversationsSignature,
  readModelConfigsSignature,
  fingerprintRevision,
  conversationExists,
  readRunningTurnId,
  readFinishedRuns,
  settleStaleRuns,
  resolveUserTurnTarget,
  cutTraceForFork,
  traceFromAgentHostMessages,
  lightenTrace,
  sliceTraceWindow,
  traceCallDetail,
  validStepId,
  executionEtag,
  deleteExecutionConversations,
  searchExecutionMessages,
  searchExecution,
  computeDiffRows,
  cleanWorkspace,
  projectKeyFor,
  projectNameFor
} from './execution.js';
import {createExecutionUiSettingsStore} from './execution-ui-settings.js';
import {createExecutionVoice, VOICE_MAX_PCM_BYTES} from './execution-voice.js';
import {createAgentHostControl, createAgentHostKeepalive, readCommands, AGENT_MODES} from './agent-host.js';
import {createCursorIdeSync} from './cursor-ide-sync.js';
import {
  UPLOADS_DIR_NAME,
  ATTACHMENT_ID,
  ATTACHMENT_TOTAL_LIMIT,
  IMAGE_PER_MESSAGE_LIMIT,
  FILE_PER_MESSAGE_LIMIT,
  formatAttachmentSize,
  isInlineTextCandidate,
  createUploadStore
} from './execution-uploads.js';
import {createHtmlPreviewService, htmlPreviewPublicUrl} from './html-preview.js';
import {readHtmlPreviewTunnelState, hasHtmlPreviewTunnelToken} from '../lib/html-preview-tunnel.js';
import {createGitService} from './execution-git.js';
import {createAiAssist, promptAdjustInstructions} from '../lib/ai-assist.js';
import {buildWorkspaceContext, listWorkspaceRuleEntries} from '../lib/ai-context.js';
import {createBotStore, BotStoreError, BOT_SESSIONS_FILE_NAME, BOTS_FILE_NAME, botWorkspaceRootFor} from './bot-store.js';
import {createBotAi, toHttpError} from './bot-ai.js';
import {createBotRunner} from './bot-runner.js';
import {createBotScheduler} from './bot-scheduler.js';
import {createBotEvents, HOOK_BODY_LIMIT} from './bot-events.js';
import {createBotTidy} from './bot-tidy.js';
import {annotateBotFeed} from './bot-notify.js';
import {sqlite, quoteText} from './database.js';
import * as botMemory from './bot-memory.js';
import * as botContext from './bot-context.js';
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
// Mermaid / KaTeX 静态资源（⑩-5）：只在消息里出现 ```mermaid 或 $公式$ 时由页面懒加载（同源自托管）。
ASSETS.set('/vendor/mermaid.min.js', {file: 'vendor/mermaid/mermaid.min.js', type: 'text/javascript; charset=utf-8'});
ASSETS.set('/vendor/katex/katex.min.js', {file: 'vendor/katex/katex.min.js', type: 'text/javascript; charset=utf-8'});
ASSETS.set('/vendor/katex/katex.min.css', {file: 'vendor/katex/katex.min.css', type: 'text/css; charset=utf-8'});
for (const font of [
  'KaTeX_AMS-Regular', 'KaTeX_Caligraphic-Bold', 'KaTeX_Caligraphic-Regular', 'KaTeX_Fraktur-Bold',
  'KaTeX_Fraktur-Regular', 'KaTeX_Main-Bold', 'KaTeX_Main-BoldItalic', 'KaTeX_Main-Italic',
  'KaTeX_Main-Regular', 'KaTeX_Math-BoldItalic', 'KaTeX_Math-Italic', 'KaTeX_SansSerif-Bold',
  'KaTeX_SansSerif-Italic', 'KaTeX_SansSerif-Regular', 'KaTeX_Script-Regular', 'KaTeX_Size1-Regular',
  'KaTeX_Size2-Regular', 'KaTeX_Size3-Regular', 'KaTeX_Size4-Regular', 'KaTeX_Typewriter-Regular'
]) {
  ASSETS.set(`/vendor/katex/fonts/${font}.woff2`, {file: `vendor/katex/fonts/${font}.woff2`, type: 'font/woff2'});
}
// System-bar / splash colors per page theme. Mirrored by THEME_BAR_COLORS /
// THEME_NAV_COLORS in execution-ui.js so server-rendered HTML + manifest and
// runtime meta updates always agree — both match the page canvas (--bg) so the
// system bars and every page share one seamless surface (#F5F5F5 / #101217).
const PWA_THEME = Object.freeze({
  light: {themeColor: '#F5F5F5', backgroundColor: '#F5F5F5', navColor: '#F5F5F5'},
  dark: {themeColor: '#101217', backgroundColor: '#101217', navColor: '#101217'}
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
  return "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' blob:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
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

// Resolve a workspace-relative / absolute / ~ path to a real file inside the
// conversation workspace (after realpath, so symlinks cannot escape); only
// regular files within that boundary are accepted. Shared by the text preview
// (readWorkspacePreview) and the raw download route (file/raw).
export function resolveWorkspaceFile(workspace, requested, {homeDir = os.homedir()} = {}) {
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
  const displayPath = rawPath.startsWith('~') || path.isAbsolute(rawPath)
    ? rawPath
    : relative.split(path.sep).join('/');
  return {real, stat, relative, displayPath};
}

// Read a text file for the file-reference preview. The path is resolved inside
// the conversation workspace (after realpath, so symlinks cannot escape); only
// regular files within that boundary are readable.
export function readWorkspacePreview(workspace, requested, {homeDir = os.homedir(), limit = FILE_PREVIEW_LIMIT} = {}) {
  const {real, stat, displayPath} = resolveWorkspaceFile(workspace, requested, {homeDir});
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
  return {
    path: displayPath,
    text,
    truncated: stat.size > read,
    bytes: stat.size,
    lines: Math.max(lines, normalized ? 1 : 0),
    modifiedAt: Math.round(Number(stat.mtimeMs) || 0)
  };
}

// Raw download (⑮-4 文件下载到手机): only bounded regular files; the route
// streams the bytes with an attachment Content-Disposition.
const RAW_FILE_LIMIT = 50 * 1024 * 1024;
const RAW_FILE_MIME_TYPES = new Map(Object.entries({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8'
}));

function rawFileContentType(filePath) {
  return RAW_FILE_MIME_TYPES.get(path.extname(String(filePath || '')).toLowerCase()) || 'application/octet-stream';
}

function rawFileDisposition(name) {
  const base = String(name || 'file');
  const fallback = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}

// 文件查看器的常见图片格式预览：/api/execution/file 只返回元数据（kind=image），
// 像素数据由前端经 /api/execution/file/raw 取回后转 blob URL 渲染。
// SVG 是文本，仍走 readWorkspacePreview（查看器内以图片模式渲染并保留源码 / 变更标签）。
const WORKSPACE_IMAGE_MIME_TYPES = new Map(Object.entries({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif'
}));

export function readWorkspaceImagePreview(workspace, requested, {homeDir = os.homedir(), limit = RAW_FILE_LIMIT} = {}) {
  const {real, stat, displayPath} = resolveWorkspaceFile(workspace, requested, {homeDir});
  const mimeType = WORKSPACE_IMAGE_MIME_TYPES.get(path.extname(real).toLowerCase());
  if (!mimeType) return null;
  const maxBytes = Math.max(1, Number(limit) || RAW_FILE_LIMIT);
  if (stat.size > maxBytes) {
    throw filePreviewError(413, `图片过大（最大 ${Math.round(maxBytes / 1024 / 1024)}MB），请下载后查看`);
  }
  return {
    kind: 'image',
    mimeType,
    path: displayPath,
    bytes: stat.size,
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

const WORKSPACE_TREE_LIMIT = 1000;

// 新建会话的目录选择器：列出服务端电脑某个目录的直接子目录（只返回目录名，
// 不读文件）。path 为空或 ~ 指向系统用户主目录；支持 ~ 前缀与绝对路径。
// 返回的路径保留用户看到的路径形状（不展开符号链接），这样选出的工作目录能
// 与会话项目的路径（如 /tmp/xxx 而不是 /private/tmp/xxx）对齐；验证目录存在
// 时才解析符号链接。隐藏目录（以 . 开头）不列出。
const SERVER_DIRS_LIMIT = 400;
export function listServerDirectories(requested = '', {homeDir = os.homedir(), limit = SERVER_DIRS_LIMIT} = {}) {
  const raw = String(requested ?? '').trim();
  if (raw.length > 2048 || raw.includes('\0')) throw filePreviewError(400, '目录路径无效');
  let display;
  if (!raw || raw === '~') display = path.resolve(homeDir);
  else if (raw.startsWith('~/') || raw.startsWith('~\\')) display = path.resolve(path.join(homeDir, raw.slice(1)));
  else if (path.isAbsolute(raw)) display = path.resolve(raw);
  else throw filePreviewError(400, '请输入绝对路径');
  let real;
  try {
    real = fs.realpathSync(display);
    if (!fs.statSync(real).isDirectory()) throw new Error('not a directory');
  } catch {
    throw filePreviewError(404, `目录不存在：${raw || display}`);
  }
  let dirents;
  try {
    dirents = fs.readdirSync(real, {withFileTypes: true});
  } catch (error) {
    throw filePreviewError(403, `无法读取目录：${error?.code || error?.message || error}`);
  }
  const max = Math.max(1, Math.min(1000, Number(limit) || SERVER_DIRS_LIMIT));
  const dirs = [];
  let truncated = false;
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.')) continue;
    let isDir = dirent.isDirectory();
    if (!isDir && dirent.isSymbolicLink()) {
      try { isDir = fs.statSync(path.join(real, dirent.name)).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    if (dirs.length >= max) { truncated = true; break; }
    dirs.push({name: dirent.name, path: path.join(display, dirent.name)});
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const parentDir = path.dirname(display);
  return {
    path: display,
    parent: parentDir && parentDir !== display ? parentDir : '',
    home: path.resolve(homeDir),
    dirs,
    truncated
  };
}

// Directory argument for the file tree: same lexical rules as the git path
// validation (no absolute paths, no `..`, no `.git` segments) but directories
// are allowed and the empty string means the workspace root.
export function normalizeTreeDir(value) {
  let raw = String(value ?? '').trim();
  if (!raw) return '';
  raw = raw.replace(/\\/g, '/');
  if (raw.length > 1024) throw filePreviewError(400, '目录路径过长');
  if (raw.includes('\0') || /[\u0000-\u001f\u007f]/.test(raw)) throw filePreviewError(400, '目录路径无效');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw filePreviewError(403, '路径越界');
  if (raw.startsWith('-') || raw.startsWith(':')) throw filePreviewError(400, '目录路径无效');
  const out = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') throw filePreviewError(403, '路径越界');
    if (segment === '.git') throw filePreviewError(403, '不允许访问 .git 目录');
    out.push(segment);
  }
  return out.join('/');
}

// One directory level for the 文件 panel: async readdir, dirs first, symlinks
// are reported but never followed, `.git` (dir or worktree pointer file) is
// skipped, and the listing is capped so huge directories stay responsive.
export async function readWorkspaceTree(workspace, dir = '', {limit = WORKSPACE_TREE_LIMIT} = {}) {
  const rawWorkspace = String(workspace || '').trim();
  if (!rawWorkspace) throw filePreviewError(404, '未找到会话工作区');
  let workspaceReal;
  try {
    workspaceReal = fs.realpathSync(rawWorkspace);
    if (!fs.statSync(workspaceReal).isDirectory()) throw new Error('not a directory');
  } catch {
    throw filePreviewError(404, '工作区目录不存在');
  }
  const cleanDir = normalizeTreeDir(dir);
  const candidate = cleanDir ? path.join(workspaceReal, ...cleanDir.split('/')) : workspaceReal;
  let targetReal;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch {
    throw filePreviewError(404, '目录不存在');
  }
  if (!(targetReal === workspaceReal || targetReal.startsWith(workspaceReal + path.sep))) {
    throw filePreviewError(403, '仅支持查看当前工作区内的目录');
  }
  let stat;
  try { stat = fs.statSync(targetReal); } catch { throw filePreviewError(404, '目录不存在'); }
  if (!stat.isDirectory()) throw filePreviewError(400, '不是目录');
  let dirents;
  try {
    dirents = await fs.promises.readdir(targetReal, {withFileTypes: true});
  } catch (error) {
    throw filePreviewError(500, `读取目录失败：${error?.message || error}`);
  }
  const max = Math.max(1, Math.min(WORKSPACE_TREE_LIMIT, Number(limit) || WORKSPACE_TREE_LIMIT));
  const entries = [];
  let truncated = false;
  for (const dirent of dirents) {
    if (dirent.name === '.git') continue;
    if (entries.length >= max) { truncated = true; break; }
    const rel = cleanDir ? `${cleanDir}/${dirent.name}` : dirent.name;
    if (dirent.isSymbolicLink()) {
      entries.push({name: dirent.name, path: rel, type: 'symlink'});
    } else if (dirent.isDirectory()) {
      entries.push({name: dirent.name, path: rel, type: 'dir'});
    } else if (dirent.isFile()) {
      let size = null;
      try { size = (await fs.promises.stat(path.join(targetReal, dirent.name))).size; } catch { /* keep null */ }
      entries.push({name: dirent.name, path: rel, type: 'file', size});
    }
  }
  entries.sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1;
    const bDir = b.type === 'dir' ? 0 : 1;
    return (aDir - bDir) || a.name.localeCompare(b.name);
  });
  return {workspace: workspaceReal, dir: cleanDir, entries, truncated};
}

function sendJson(res, status, body) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  };
  const text = JSON.stringify(body);
  if (text.length > 1024 && acceptsGzip(res._acceptEncoding)) {
    const zipped = gzipSync(Buffer.from(text, 'utf8'), {level: 4});
    res.writeHead(status, {
      ...headers,
      'content-encoding': 'gzip',
      'content-length': zipped.length,
      'vary': 'Accept-Encoding'
    });
    return res.end(zipped);
  }
  res.writeHead(status, headers);
  res.end(text);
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

function readRawBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    // Reject over-sized uploads before reading: destroying the socket mid-body
    // would surface as a network error ("Failed to fetch") instead of a 413.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new Error('请求体过大'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(new Error('请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!settled) resolve(Buffer.concat(chunks)); });
    req.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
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
// ino/ctimeMs cover same-size/same-mtime atomic replacements (restores).
function executionFileSignature(files) {
  const part = (file) => {
    try {
      const info = fs.statSync(file);
      return `${info.size}:${Math.floor(info.mtimeMs)}:${info.ino || 0}:${Math.floor(info.ctimeMs || 0)}`;
    } catch {
      return '0';
    }
  };
  return `${part(files.database)}|${part(files.databaseWal)}|${part(files.databaseShm)}`;
}

function acceptsGzip(header) {
  const value = String(header || '').toLowerCase();
  if (!value.includes('gzip')) return false;
  for (const part of value.split(',')) {
    const [coding, ...params] = part.trim().split(';');
    if (coding.trim() !== 'gzip') continue;
    const q = params.map((item) => item.trim()).find((item) => item.startsWith('q='));
    if (q) {
      const weight = Number(q.slice(2));
      if (Number.isFinite(weight) && weight <= 0) return false;
    }
    return true;
  }
  return false;
}

function etagMatches(header, etag) {
  const raw = String(header || '').trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const normalize = (value) => String(value || '').trim().replace(/^W\//, '');
  const wanted = normalize(etag);
  return raw.split(',').some((item) => normalize(item) === wanted);
}

// ---------- App notification feed helpers (GET /api/execution/notifications) ----------
// The App polls this feed while it is in the foreground; the bridge derives a
// small, stateless snapshot per request instead of keeping a server-side
// journal: pending interactions come from the Agent Host watches, finished
// runs from a time window over bridge.db (an App-held cursor is the only state,
// so a service restart does not lose events the App has not collected yet).
const NOTIFY_SETTLE_MS = 1500; // let a just-finished run settle before reading it as stopped
const NOTIFY_MAX_EVENTS = 50;
const NOTIFY_LOOKBACK_MS = 12 * 60 * 60 * 1000;
const NOTIFY_OVERLAP_MS = 1000;
const NOTIFY_COMMAND_CAP = 300;
// Live-activity snapshot bounds (the App's ongoing "task running" notification).
const NOTIFY_ACTIVE_MAX = 20;
const NOTIFY_ACTIVE_TITLE_CAP = 40;
const NOTIFY_ACTIVE_TOOLS_MAX = 3;

function clipNoticeText(value, cap = 240) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

// Maps a run's terminal status to the notification event type; empty means
// no notification (the user stopped the task, or a state the App ignores).
export function notificationEventType(status) {
  const value = String(status || '').trim().toLowerCase();
  if (value === 'completed') return 'done';
  if (value === 'failed' || value === 'error') return 'failed';
  return '';
}

// One finished run as a notification event, or null when it should not be
// announced (unknown status, still running, not a main session).
export function notificationEventFromRun(run, session) {
  if (!run || !session) return null;
  const type = notificationEventType(run.status);
  if (!type || session.running) return null;
  const conversationId = String(run.conversationId || '').trim();
  const runId = String(run.runId || '').trim();
  if (!runId || !conversationId || !CONVERSATION_ID.test(conversationId)) return null;
  return {
    id: `${runId}:${String(run.status || '').trim()}`,
    type,
    runId,
    conversationId,
    title: clipNoticeText(session.title, 160),
    projectName: clipNoticeText(session.projectName, 120),
    at: Number(run.updatedAt) || 0,
    failure: type === 'failed' ? clipNoticeText(run.failure, 200) : ''
  };
}

// One pending interaction as a compact feed item. `item` is what
// control.interactionsFor returns (exec_approval / ask_question, possibly
// bubbled from a subagent); the target conversation is the parent that owns
// the approval card, so tapping the notification lands where the user can act.
export function notificationPendingItem(item, {conversationId = '', conversationTitle = '', projectName = ''} = {}) {
  if (!item || typeof item !== 'object') return null;
  const interactionId = String(item.interactionId || '').trim();
  const kind = String(item.kind || '').trim();
  const source = String(conversationId || '').trim();
  const target = String(item.ownerConversationId || source).trim();
  if (!interactionId || !target || !CONVERSATION_ID.test(target)) return null;
  if (kind !== 'exec_approval' && kind !== 'ask_question') return null;
  const parts = interactionId.split(':');
  const subagent = Boolean(item.subagent) || parts[1] === 'subagent' || parts[1] === 'subagent-surfaced';
  const out = {
    interactionId,
    kind,
    conversationId: target,
    conversationTitle: clipNoticeText(conversationTitle, 160),
    projectName: clipNoticeText(projectName, 120),
    subagent
  };
  if (kind === 'exec_approval') {
    const operation = String(item.operation || '').trim();
    if (operation) out.operation = operation;
    const path = clipNoticeText(item.path, 200);
    if (path) out.path = path;
    const command = clipNoticeText(item.command, NOTIFY_COMMAND_CAP);
    if (command) out.command = command;
    const toolName = clipNoticeText(item.toolName, 80);
    if (toolName) out.toolName = toolName;
    const toolTitle = clipNoticeText(item.toolTitle, 120);
    if (toolTitle) out.toolTitle = toolTitle;
    const reason = clipNoticeText(item.reason, 200);
    if (reason) out.reason = reason;
  } else {
    const title = clipNoticeText(item.title, 120);
    if (title) out.title = title;
    const questions = Array.isArray(item.questions) ? item.questions : [];
    const question = clipNoticeText(questions[0]?.prompt || '', 240);
    if (question) out.question = question;
    if (questions.length) out.questionCount = questions.length;
  }
  return out;
}

// Per-conversation pending-interaction counts for the Web session list.
// `watches` is [{id, interactions}] built from each running main conversation
// (data.active). Subagent items bubble to the parent conversation that owns
// the approval card (ownerConversationId); duplicate interactionIds collapse.
// Returns [{conversationId, approval, question}] — only non-zero counts.
export function pendingInteractionSummary(watches) {
  const out = new Map();
  const seen = new Set();
  for (const watch of Array.isArray(watches) ? watches : []) {
    const source = String(watch?.id || '').trim();
    for (const item of Array.isArray(watch?.interactions) ? watch.interactions : []) {
      const key = String(item?.interactionId || '').trim();
      const kind = String(item?.kind || '').trim();
      if (!key || seen.has(key)) continue;
      if (kind !== 'exec_approval' && kind !== 'ask_question') continue;
      const target = String(item?.ownerConversationId || source).trim();
      if (!target || !CONVERSATION_ID.test(target)) continue;
      seen.add(key);
      const entry = out.get(target) || {conversationId: target, approval: 0, question: 0};
      if (kind === 'exec_approval') entry.approval += 1;
      else entry.question += 1;
      out.set(target, entry);
    }
  }
  return [...out.values()];
}

// One running main conversation as a live-activity feed item. `session` is an
// overviewSnapshot().data.active entry ({id, title, projectName, updatedAt})
// and `live` is readExecutionLiveState()'s result. This is a current-state
// snapshot (no cursor): the App renders its own wording per state and drops
// the live notification as soon as `active` is empty. An `idle` reading for a
// still-running session falls back to `waiting` so the App never flickers
// between two labels.
export function notificationActiveItem(session, live) {
  if (!session) return null;
  const id = String(session.id || '').trim();
  if (!id || !CONVERSATION_ID.test(id)) return null;
  const rawState = String(live?.state || '').trim();
  const state = rawState === 'model' || rawState === 'tool' ? rawState : 'waiting';
  const label = state === 'model'
    ? '模型生成中'
    : state === 'tool' ? '等待客户端返回工具结果' : '等待客户端响应';
  const model = state === 'model' ? clipNoticeText(live?.model, 60) : '';
  const tools = [];
  if (state === 'tool') {
    for (const name of Array.isArray(live?.names) ? live.names : []) {
      const text = clipNoticeText(name, 40);
      if (text && !tools.includes(text)) tools.push(text);
      if (tools.length >= NOTIFY_ACTIVE_TOOLS_MAX) break;
    }
  }
  const startedAt = Number(live?.startedAt) || Number(session.updatedAt) || 0;
  return {
    conversationId: id,
    conversationTitle: clipNoticeText(session.title, NOTIFY_ACTIVE_TITLE_CAP),
    projectName: clipNoticeText(session.projectName, 120),
    state,
    label,
    model,
    tools,
    startedAt
  };
}

export function createExecutionServer({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  home,
  log = () => {},
  now = Date.now,
  agentHost = null,
  agentHostKeepalive = false,
  newSessionWaitMs = 3000,
  authFailureDelayMs = 100,
  gitRunner = null,
  ghRunner = null,
  workspaceRateLimits = null,
  streamHeartbeatMs = 25000,
  streamQueuePollMs = 2000,
  streamWatchDebounceMs = 250,
  streamStatFallbackMs = 2500,
  streamMaxAgeMs = 12 * 60 * 60 * 1000,
  streamMaxPerClient = 6,
  streamMaxGlobal = 64,
  streamBacklogLimitBytes = 256 * 1024,
  streamBacklogMaxMs = 10000,
  voice = null,
  ai = null,
  // Bot 自动化运行时（M2）测试注入点：轮询/超时/定时参数覆盖（向后兼容，缺省走生产值）。
  botRunnerOptions = null,
  botSchedulerOptions = null,
  botSchedulerTickMs = null,
  // Bot 事件与渠道（M4）测试注入点（定时器 / 轮询间隔 / 限流窗口覆盖）。
  botEventsOptions = null,
  botEventsPollMs = null,
  // Bot 记忆整理与候选（M6）测试注入点（定时 tick / 候选防抖等覆盖）。
  botTidyOptions = null,
  botTidyTickMs = null
} = {}) {
  const homeDir = home || process.env.CURSOR_BRIDGE_HOME || os.homedir();
  const root = platform.current.paths(homeDir).config;
  const database = path.join(root, 'data', 'bridge.db');
  const statusFile = path.join(root, 'status.json');
  const files = {database, databaseWal: `${database}-wal`, databaseShm: `${database}-shm`};
  const settingsStore = createExecutionUiSettingsStore({root, now});
  // 远程 HTML 预览静态服务：独立回环端口，由桥接后台托管的 Cloudflare 固定隧道
  // （lib/html-preview-tunnel.js）发布到公网；按需在首个预览请求时启动。
  const htmlPreview = createHtmlPreviewService({now, log: (line) => log(line)});
  const control = agentHost || createAgentHostControl({home: homeDir, log});
  // Bot 模式存储（M0/M1）：bots.json / bot-sessions.json / bots/<id>/ 与上下文装配。
  // configDir 与 settingsStore 同为 root（execution-ui-settings.json 所在目录），
  // 测试通过注入 home 使用临时目录；默认工作目录固定落在 <home>/.cursor-bridge/bots。
  const botStore = createBotStore({
    configDir: root,
    workspaceRoot: botWorkspaceRootFor(homeDir),
    control,
    now
  });
  // 记忆整理/候选（M6）：独立后台任务（不属 bot-scheduler、不产生 runs run、不占并发槽）；
  // 在 aiAssist 创建后（下方）初始化，这里先声明供 runner 回合终态回调引用。
  let botTidy = null;
  // Bot 自动化运行时（M2，E2E §5.5 / §7.2）：runner 执行单次 run，scheduler 负责
  // tick / 恢复 / 立即运行。依赖全部由执行服务注入（bot* 适配函数在下方 Bot 区块定义，
  // 函数声明会被提升）；runner 自己装配 reminder 并回写指纹，因此 send 直接走
  // control.sendUserMessage（agent-host 原生支持 botContext → subagentSystemReminder），
  // 不能再包 sendBotAwareUserMessage（会重复装配）。
  const botRunner = createBotRunner({
    ...(botRunnerOptions && typeof botRunnerOptions === 'object' ? botRunnerOptions : {}),
    store: botStore,
    control,
    send: (payload) => control.sendUserMessage(payload),
    ensureHome: (botId) => botStore.ensureHome(botId),
    createChat: (botId, options) => botStore.createChat(botId, options),
    isSessionBusy: botSessionBusy,
    getRunStatus: botRunStatusFor,
    interrupt: botInterruptTurn,
    getPendingInteractions: botPendingInteractions,
    getExtraContext: (bot) => memoryExtraContextFor(bot?.workspace),
    readHomeSummary: botReadHomeSummary,
    resolveModel: botResolveModel,
    resolveContextWindow: botResolveContextWindow,
    // 自动 run 回合终态 → 候选记忆提炼入队（M6 §5.5；memoryAutoCapture 开且 Bot 模式开才生效）
    onRunFinished: (result) => {
      if (!result || result.status === 'skipped' || !result.sessionId) return;
      try {
        void Promise.resolve(botTidy?.notifyTurnFinished?.(result.sessionId, {
          botId: result.botId,
          turnId: result.turnId,
          at: result.finishedAt
        })).catch(() => {});
      } catch { /* 入队失败不影响 run 结果 */ }
    },
    now,
    log: (line) => log(line)
  });
  const schedulerOptionValues = {
    ...(botSchedulerOptions && typeof botSchedulerOptions === 'object' ? botSchedulerOptions : {})
  };
  if (botSchedulerTickMs !== null && botSchedulerTickMs !== undefined) schedulerOptionValues.tickMs = botSchedulerTickMs;
  const botScheduler = createBotScheduler({
    store: botStore,
    runner: botRunner,
    now,
    botModeEnabled: () => botStore.botModeEnabled(),
    log: (line) => log(line),
    ...schedulerOptionValues
  });
  // Mirrors sessions created / forked outside the IDE into Cursor's own chat
  // history (composerHeaders + composerData + bubble rows), so the IDE's Chat
  // History lists them and opens the transcript. Best effort: a failure only
  // logs; Cursor shows new rows after its next window reload.
  const ideSync = createCursorIdeSync({
    home: homeDir,
    root,
    log,
    now,
    readState: typeof control.sessionConversationState === 'function'
      ? (sessionId) => control.sessionConversationState({sessionId})
      : null
  });
  // Forked sessions exist only in Agent Host until the first message lands in
  // bridge.db. Remember the fork cut point so the page can open the new
  // session immediately and preview the inherited history from the parent.
  const FORK_STORE_FILE = 'execution-forks.json';
  const FORK_PREVIEW_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  let forkPreviews = null;
  // 自动生成的 copy 名：`源(copy)`、`源(copy 2)`、`源(copy 3)`…（重名时序号递增）。
  function splitCopyTitle(title) {
    const text = String(title || '').trim();
    const match = /^(.*?)\s*\(copy(?:\s+(\d+))?\)$/i.exec(text);
    if (!match) return {base: text, index: 1};
    const parsed = Number(match[2]);
    return {base: String(match[1] || '').trim(), index: Number.isFinite(parsed) && parsed > 1 ? Math.floor(parsed) : 1};
  }
  function copyTitleFor(base, index = 1) {
    const suffix = index <= 1 ? '(copy)' : `(copy ${index})`;
    const text = String(base || '').trim() || '分支会话';
    return `${text.slice(0, Math.max(1, 120 - suffix.length))}${suffix}`;
  }
  function nextUniqueCopyTitle(base, used, maxIndex = 999) {
    const cleanBase = String(base || '').trim() || '分支会话';
    for (let index = 1; index <= maxIndex; index += 1) {
      const candidate = copyTitleFor(cleanBase, index);
      if (!used.has(candidate)) return candidate;
    }
    return `${cleanBase.slice(0, 90)}(copy ${Date.now().toString(36)})`.slice(0, 120);
  }
  function loadForkPreviews() {
    if (forkPreviews) return forkPreviews;
    forkPreviews = new Map();
    let normalized = false;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(root, FORK_STORE_FILE), 'utf8'));
      const list = Array.isArray(raw?.forks) ? raw.forks : [];
      const stamp = now();
      const entries = [];
      for (const entry of list) {
        const forkId = String(entry?.forkId || '').trim();
        const parentId = String(entry?.parentId || '').trim();
        const throughTurnId = String(entry?.throughTurnId || '').trim();
        if (!CONVERSATION_ID.test(forkId) || !CONVERSATION_ID.test(parentId)) continue;
        // throughTurnId 为空 = 整份复制的分支（列表快捷复制），不再要求必须有回合。
        const createdAt = Number(entry.createdAt) || 0;
        if (createdAt && stamp - createdAt > FORK_PREVIEW_TTL_MS) continue;
        let title = String(entry.title || '').slice(0, 200);
        // 旧版分支命名「源 · 分支」统一迁移为「源(copy)」。
        if (/\s*·\s*分支/.test(title)) {
          const base = title.replace(/(?:\s*·\s*分支)+/g, '').replace(/(?:\(copy(?:\s+\d+)?\))+$/i, '').trim();
          if (base) title = copyTitleFor(base, 1);
          normalized = true;
        }
        entries.push({forkId, parentId, throughTurnId, title, workspace: cleanWorkspace(String(entry?.workspace || '')).trim(), createdAt});
      }
      // 按创建时间排序后给重名的 copy 标题依次编号（源(copy)、源(copy 2)…）。
      entries.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.forkId).localeCompare(String(b.forkId)));
      const used = new Set();
      for (const entry of entries) {
        let title = entry.title;
        if (/\(copy(?:\s+\d+)?\)$/i.test(title) && used.has(title)) {
          const next = nextUniqueCopyTitle(splitCopyTitle(title).base, used, 200);
          if (next !== title) { title = next; normalized = true; }
        }
        entry.title = title;
        used.add(title);
        forkPreviews.set(entry.forkId, entry);
      }
    } catch { /* no forks recorded yet */ }
    if (normalized) {
      try { persistForkPreviews(); } catch { /* best effort */ }
    }
    return forkPreviews;
  }
  function persistForkPreviews() {
    try {
      const stamp = now();
      const forks = [...loadForkPreviews().values()]
        .filter((entry) => !entry.createdAt || stamp - entry.createdAt < FORK_PREVIEW_TTL_MS);
      atomic(path.join(root, FORK_STORE_FILE), `${JSON.stringify({version: 1, forks}, null, 2)}\n`);
    } catch { /* preview persistence is best effort */ }
  }
  function rememberForkPreview(entry) {
    loadForkPreviews().set(entry.forkId, entry);
    forkPreviewTraces.delete(entry.forkId);
    persistForkPreviews();
    sessionsMemo.clear();
  }
  function forgetForkPreview(forkId) {
    forkPreviewTraces.delete(forkId);
    if (!loadForkPreviews().delete(forkId)) return;
    persistForkPreviews();
    sessionsMemo.clear();
  }
  function forkPreviewFor(conversationId) {
    return loadForkPreviews().get(conversationId) || null;
  }
  // 以该会话为父的分支会话记录（删除父会话前必须检查并在 UI 上二次确认）。
  function forkChildrenOf(parentId) {
    const id = String(parentId || '').trim();
    if (!id) return [];
    const children = [];
    for (const entry of loadForkPreviews().values()) {
      if (!entry || entry.parentId !== id || entry.forkId === id) continue;
      children.push(entry);
    }
    return children;
  }
  function forkPreviewRevision(preview) {
    return shortHash({fork: preview.forkId, parent: preview.parentId, turn: preview.throughTurnId, title: preview.title || ''});
  }
  function forkPreviewsSignature() {
    const rows = [...loadForkPreviews().values()]
      .map((entry) => [entry.forkId, entry.parentId, entry.throughTurnId, entry.title || '', entry.workspace || '', Number(entry.createdAt) || 0])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return shortHash(rows);
  }
  // 所有已显示/已落库的会话标题（含 fork 覆盖后的名称），用于 fork 自动命名去重。
  async function usedForkTitles() {
    const titles = new Set();
    const previews = loadForkPreviews();
    for (const preview of previews.values()) {
      if (preview && preview.title) titles.add(preview.title);
    }
    try {
      const overview = await readExecutionOverview(database, {limit: 100});
      for (const project of overview?.allProjects || []) {
        for (const session of project.sessions || []) {
          const id = String(session?.id || '');
          if (!id) continue;
          const title = previews.get(id)?.title || String(session.title || '');
          if (title) titles.add(title);
        }
      }
    } catch { /* best effort: fork 仍然继续 */ }
    return titles;
  }
  // 把分支会话并进 overview：
  //   - 尚未落库的 fork：直接作为 forked 条目出现在父会话所在项目的会话列表里
  //     （标题「源(copy)」），不必等首条新消息落库；
  //   - 原会话已删除（不在 bridge.db）时，用 fork 记录的工作区把它留在原项目，
  //     不能因为找不到父会话就从列表消失（Grok Build 里它仍然存在）；
  //   - 已落库的 fork：不出新条目，但用 fork 记录里的标题覆盖 DB 推导出的标题
  //     （否则列表会显示源会话的首条消息内容）；改名前一直是「源(copy)」。
  function mergeForkPreviews(loaded, {limit = 5} = {}) {
    const previews = [...loadForkPreviews().values()].filter((entry) => entry && entry.forkId);
    if (!previews.length || loaded?.exists === false) return loaded;
    const allProjects = (Array.isArray(loaded?.allProjects) ? loaded.allProjects : []).map((project) => ({
      ...project,
      sessions: Array.isArray(project.sessions) ? project.sessions.slice() : []
    }));
    const knownIds = new Set();
    const parentProject = new Map();
    const projectByKey = new Map();
    for (const project of allProjects) {
      if (!projectByKey.has(project.key)) projectByKey.set(project.key, project);
      for (const session of project.sessions) {
        if (!session?.id) continue;
        knownIds.add(session.id);
        if (!parentProject.has(session.id)) parentProject.set(session.id, project.key);
      }
    }
    let changed = false;
    for (const preview of previews) {
      const title = String(preview.title || '').trim();
      if (!title || !knownIds.has(preview.forkId)) continue;
      for (const project of allProjects) {
        for (const session of project.sessions) {
          if (session.id === preview.forkId && session.title !== title) {
            session.title = title;
            changed = true;
          }
        }
      }
    }
    for (const preview of previews) {
      if (knownIds.has(preview.forkId)) continue;
      let workspace = cleanWorkspace(String(preview.workspace || '')).trim();
      let projectKey = parentProject.get(preview.parentId) || '';
      // 父会话本身可能是未落库的分支（预览）：沿 parent 链找到落在 DB 项目里的根。
      for (let hop = 0, cursor = preview; !projectKey && hop < 8 && cursor; hop += 1) {
        const parent = loadForkPreviews().get(cursor.parentId);
        if (!parent || parent === cursor) break;
        projectKey = parentProject.get(parent.parentId) || '';
        if (!workspace) workspace = cleanWorkspace(String(parent.workspace || '')).trim();
        if (!projectKey && workspace) projectKey = projectKeyFor(workspace);
        cursor = parent;
      }
      // 原会话已删除（或从未经过桥接）：用 fork 自己的工作区定位项目。
      if (!projectKey && workspace) projectKey = projectKeyFor(workspace);
      if (!projectKey) continue;
      let project = projectByKey.get(projectKey) || null;
      if (!project) {
        project = {key: projectKey, path: workspace, name: projectNameFor(workspace), total: 0, running: false, updatedAt: 0, sessions: []};
        allProjects.push(project);
        projectByKey.set(projectKey, project);
      }
      project.sessions.push({
        id: preview.forkId,
        title: preview.title || '分支会话',
        running: false,
        status: 'forked',
        activeRunId: null,
        runId: '',
        updatedAt: Number(preview.createdAt) || 0
      });
      project.sessions.sort((a, b) => Number(b.running) - Number(a.running)
        || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
        || String(a.id).localeCompare(String(b.id)));
      project.total = project.sessions.length;
      project.updatedAt = project.sessions.reduce((max, session) => Math.max(max, Number(session.updatedAt) || 0), 0);
      knownIds.add(preview.forkId);
      changed = true;
    }
    const active = (Array.isArray(loaded?.active) ? loaded.active : []).map((entry) => {
      const preview = previews.find((item) => item.forkId === entry?.id);
      const title = preview && String(preview.title || '').trim();
      return title && entry.title !== title ? {...entry, title} : entry;
    });
    if (changed) {
      allProjects.sort((a, b) => Number(Boolean(b.running)) - Number(Boolean(a.running))
        || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
        || String(a.key).localeCompare(String(b.key)));
    }
    return {
      ...loaded,
      allProjects,
      projects: allProjects.map((project) => ({...project, sessions: project.sessions.slice(0, limit)})),
      active
    };
  }
  // 旧的 fork 记录没有保存工作区：原会话不在 bridge.db 时按会话 id 向 Agent Host
  // 查一次工作区并写回记录（每个 fork 一次，5 分钟内不重复探测）。
  const forkWorkspaceProbes = new Map();
  const FORK_WORKSPACE_PROBE_MS = 5 * 60 * 1000;
  async function backfillForkWorkspaces(loaded) {
    const previews = [...loadForkPreviews().values()].filter((entry) => entry && entry.forkId && !entry.workspace);
    if (!previews.length) return false;
    const knownIds = new Set();
    for (const project of loaded?.allProjects || []) {
      for (const session of project.sessions || []) {
        if (session?.id) knownIds.add(session.id);
      }
    }
    let updated = false;
    for (const preview of previews) {
      if (knownIds.has(preview.forkId) || knownIds.has(preview.parentId)) continue;
      const parent = loadForkPreviews().get(preview.parentId);
      const parentWorkspace = cleanWorkspace(String(parent?.workspace || '')).trim();
      if (parentWorkspace) {
        preview.workspace = parentWorkspace;
        updated = true;
        continue;
      }
      if (typeof control.sessionState !== 'function') continue;
      const stamp = now();
      if (stamp - (forkWorkspaceProbes.get(preview.forkId) || 0) < FORK_WORKSPACE_PROBE_MS) continue;
      forkWorkspaceProbes.set(preview.forkId, stamp);
      try {
        const state = await control.sessionState({sessionId: preview.forkId});
        const workspace = cleanWorkspace(String(state?.workspace || '')).trim();
        if (workspace) {
          preview.workspace = workspace;
          updated = true;
        }
      } catch { /* probe is best effort */ }
    }
    if (updated) persistForkPreviews();
    return updated;
  }
  const forkPreviewTraces = new Map();
  const FORK_PREVIEW_CACHE_MS = 60 * 1000;
  // 父会话已删除/不在 bridge.db 时的预览兜底：Agent Host 的 ForkSession 会把历史
  // 拷贝进分支会话自己的存储，直接读该会话的消息（不依赖父会话）。
  async function readForkAgentHostTrace(preview) {
    if (!preview || typeof control.sessionMessages !== 'function') return null;
    try {
      const result = await control.sessionMessages({sessionId: preview.forkId});
      const messages = Array.isArray(result?.messages) ? result.messages : [];
      if (!messages.length) return null;
      let workspace = cleanWorkspace(String(preview.workspace || '')).trim();
      if (!workspace && typeof control.sessionState === 'function') {
        try {
          const state = await control.sessionState({sessionId: preview.forkId});
          workspace = cleanWorkspace(String(state?.workspace || '')).trim();
        } catch { /* workspace is optional for display */ }
      }
      return traceFromAgentHostMessages(messages, {
        conversationId: preview.forkId,
        title: preview.title || '',
        workspace,
        createdAt: Number(preview.createdAt) || 0
      });
    } catch {
      return null;
    }
  }

  async function readForkPreviewTrace(conversationId) {
    const preview = forkPreviewFor(conversationId);
    if (!preview) return null;
    let existsInDb = false;
    try { existsInDb = await conversationExists(database, conversationId); } catch { existsInDb = false; }
    // 已落库：trace 走 DB 路径（标题由 ensureTraceEntry 按 fork 记录覆盖），
    // 但保留 fork 元数据——它是该会话的标题来源（改名也会更新它）。
    if (existsInDb) return null;
    const cached = forkPreviewTraces.get(conversationId);
    const revision = forkPreviewRevision(preview);
    if (cached && cached.throughTurnId === preview.throughTurnId && cached.parentId === preview.parentId
      && cached.value?.revision === revision && now() - cached.at < FORK_PREVIEW_CACHE_MS) {
      return cached.value;
    }
    let parentTrace = null;
    try {
      parentTrace = (await ensureTraceEntry(preview.parentId))?.entry?.trace || null;
    } catch { parentTrace = null; }
    if (!parentTrace) {
      try { parentTrace = await readExecutionTrace(database, {conversationId: preview.parentId}); } catch { parentTrace = null; }
    }
    let trace = parentTrace
      ? cutTraceForFork(parentTrace, {
          forkId: conversationId,
          title: preview.title,
          throughTurnId: preview.throughTurnId
        })
      : null;
    // 父会话不可用（已删除/从未落库）：用分支会话自己在 Agent Host 里的历史拷贝。
    if (!trace) trace = await readForkAgentHostTrace(preview);
    if (!trace) return null;
    const lightResult = lightenTrace(trace);
    const light = lightResult.trace;
    const value = {trace, light, fileChanges: lightResult.fileChanges, revision};
    forkPreviewTraces.set(conversationId, {
      at: now(), parentId: preview.parentId, throughTurnId: preview.throughTurnId, value
    });
    if (forkPreviewTraces.size > 16) {
      const oldest = [...forkPreviewTraces.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) forkPreviewTraces.delete(oldest[0]);
    }
    return value;
  }
  // Voice Input / Voice Chat for the remote page (docs/remote-voice-design.md).
  // Routes reuse the /api/ auth guard; credentials stay inside this service.
  // 语音任务发送：已有会话直接发送；首页没有会话时按所选工作目录自动创建新会话，
  // 后续同一通话的 send_task 复用这个新会话。
  // Cursor's Agents Window shows a daemon session's title; a session created
  // through the remote page starts with an empty title and would read「新建智能体」.
  // Mirror the trace list's first-message snippet as the title right after the
  // first message is sent (fork already passes its own title).
  // 引用回复的发送文本形如「> 被引用内容\n\n用户输入」：生成会话标题时剥掉
  // 引用块，只用用户自己写的正文（避免标题变成被引用的旧消息）。
  function stripQuotedPrefix(text) {
    const value = String(text || '').replace(/\r\n/g, '\n');
    const lines = value.split('\n');
    let i = 0;
    while (i < lines.length && /^\s*>/.test(lines[i])) i += 1;
    if (!i) return value;
    while (i < lines.length && !lines[i].trim()) i += 1;
    return lines.slice(i).join('\n');
  }
  function sessionTitleFromText(text, cap = 96) {
    const line = stripQuotedPrefix(text).replace(/\s+/g, ' ').trim();
    if (!line) return '';
    return line.length > cap ? `${line.slice(0, cap)}…` : line;
  }
  async function setNewSessionTitle(sessionId, text) {
    const title = sessionTitleFromText(text);
    if (!title || !sessionId || typeof control.setSessionTitle !== 'function') return '';
    try {
      await control.setSessionTitle({sessionId, title});
    } catch (error) {
      log(`execution session auto title failed conversation=${sessionId}: ${error?.message || error}`);
    }
    // 后台用 AI 把截断标题改写成 4–8 字摘要标题（未连接/失败时保留上面的截断标题）。
    void scheduleAiSessionTitle(sessionId, text);
    return title;
  }

  // AI 自动会话标题：生成成功后写回 Cursor（SetSessionTitle）并记录到 ui settings
  // 的 layout 别名（sessionNames / sessionOriginalTitles），前端通过 settings-changed
  // 自动重渲染。用户在生成期间手动改名（layout.sessionNames[id] 已存在）则放弃。
  function scheduleAiSessionTitle(sessionId, text) {
    const prompt = stripQuotedPrefix(text).trim() || String(text || '').trim();
    if (!sessionId || !prompt || !aiAssist || typeof aiAssist.generateSessionTitle !== 'function') return null;
    return (async () => {
      const started = now();
      let title = '';
      try {
        title = await aiAssist.generateSessionTitle({prompt});
      } catch (error) {
        log(`execution session ai title skipped conversation=${sessionId} code=${error?.code || ''}`);
        return;
      }
      if (!title) return;
      const layoutNames = () => {
        const layout = settingsStore.snapshot().settings?.layout || {};
        return layout.sessionNames && typeof layout.sessionNames === 'object' ? layout.sessionNames : {};
      };
      // 用户先手改了名：不再覆盖。
      if (layoutNames()[sessionId]) {
        log(`execution session ai title skipped conversation=${sessionId} reason=renamed`);
        return;
      }
      try {
        await control.setSessionTitle({sessionId, title});
      } catch (error) {
        log(`execution session ai title sync failed conversation=${sessionId}: ${error?.message || error}`);
      }
      const latest = settingsStore.snapshot().settings?.layout || {};
      const latestNames = latest.sessionNames && typeof latest.sessionNames === 'object' ? latest.sessionNames : {};
      if (latestNames[sessionId]) return;
      const original = sessionTitleFromText(text);
      const saved = settingsStore.set('layout', {
        ...latest,
        sessionNames: {...latestNames, [sessionId]: title},
        sessionOriginalTitles: {...(latest.sessionOriginalTitles || {}), [sessionId]: original}
      });
      if (saved?.changed) broadcastStreamSettings();
      sessionsMemo.clear();
      try { void ideSync.renameSession(sessionId, title); } catch { /* best effort */ }
      log(`execution session ai title ok conversation=${sessionId} length=${title.length} ms=${now() - started}`);
    })();
  }
  async function voiceSendTask(sessionId, request, workspace) {
    let target = String(sessionId || '').trim();
    const targetWorkspace = String(workspace || '').trim();
    let modelId = '';
    let parameters = [];
    let createdNew = false;
    if (!target) {
      if (!targetWorkspace || !path.isAbsolute(targetWorkspace)) throw new Error('未选择工作目录');
      try {
        if (!fs.statSync(targetWorkspace).isDirectory()) throw new Error('not a directory');
      } catch {
        throw new Error(`工作区目录不存在：${targetWorkspace}`);
      }
      let listed = null;
      try { listed = await control.options({workspace: targetWorkspace}); } catch { listed = null; }
      const models = listed?.models || [];
      const model = models.find((item) => item.id === listed?.defaultModelId) || models[0] || null;
      if (model) {
        modelId = model.id;
        parameters = resolveModelParameters(model, []);
      }
      const created = await control.createSession({workspace: targetWorkspace});
      target = String(created?.sessionId || '').trim();
      if (!target) throw new Error('创建新会话失败');
      createdNew = true;
    }
    // 语音发送同样走 Bot 上下文包装（命中 Bot 会话且 Bot 模式开启时注入并回写指纹）。
    const sent = await sendBotAwareUserMessage({
      sessionId: target,
      text: request,
      mode: 'agent',
      modelId,
      parameters,
      workspace: targetWorkspace,
      voiceCall: true
    }, {kind: 'voice', trigger: {kind: 'voice', label: '语音'}});
    if (createdNew) {
      const autoTitle = await setNewSessionTitle(target, request);
      ideSync.schedule({id: target, title: autoTitle || sessionTitleFromText(request), workspace: targetWorkspace, createdAt: now()});
    }
    return {...sent, sessionId: target};
  }

  // ---------- Voice Chat tools (docs/remote-voice-design.md §5.4 M3) ----------
  // Read-only lookups bridged into the realtime voice model: recall_text_messages,
  // search_conversations, peek_changes, peek_runs, peek_agents (send_task lives
  // above; stay_silent / end_the_call are handled inside execution-voice.js).
  // Also exposes the work_landed watcher that reports a dispatched task's final
  // answer back to the live call.

  function voiceClipText(value, max = 1200) {
    const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(1, max - 1))}…`;
  }

  function voiceLocalStamp(ms) {
    const value = Number(ms) || 0;
    if (!value) return '';
    const d = new Date(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function voiceResolveWorkspace({sessionId = '', workspace = ''} = {}) {
    const configured = String(workspace || '').trim();
    if (configured && path.isAbsolute(configured)) {
      try { if (fs.statSync(configured).isDirectory()) return configured; } catch { /* fall through */ }
    }
    const id = String(sessionId || '').trim();
    if (id && CONVERSATION_ID.test(id)) {
      try {
        const found = await resolveConversationWorkspace(id);
        if (found) {
          const real = fs.realpathSync(found);
          if (fs.statSync(real).isDirectory()) return real;
        }
      } catch { /* ignore */ }
    }
    return '';
  }

  function voicePrSummary(data) {
    if (!data) return null;
    if (data.available === false) return {available: false, reason: String(data.reason || ''), message: String(data.message || '')};
    const pr = data.pr;
    if (!pr) return {available: true, pr: null};
    const checks = pr.checks || {};
    return {
      available: true,
      pr: {
        number: Number(pr.number) || 0,
        title: String(pr.title || '').slice(0, 160),
        state: String(pr.state || ''),
        isDraft: Boolean(pr.isDraft),
        url: String(pr.url || ''),
        checks: {
          state: String(checks.state || 'none'),
          failing: Array.isArray(checks.failing) ? checks.failing.length : 0,
          pending: Array.isArray(checks.pending) ? checks.pending.length : 0,
          passed: Array.isArray(checks.passed) ? checks.passed.length : 0
        }
      }
    };
  }

  async function voiceRecallMessages({sessionId = ''} = {}) {
    const id = String(sessionId || '').trim();
    if (!id || !CONVERSATION_ID.test(id)) return {ok: true, messages: [], note: '当前还没有会话聊天记录。'};
    let result = null;
    try { result = await ensureTraceEntry(id); } catch { result = null; }
    const steps = result?.entry?.light?.steps || result?.entry?.trace?.steps || [];
    const messages = [];
    for (const step of steps) {
      if (step.kind !== 'user' && step.kind !== 'round') continue;
      const text = voiceClipText(step.text?.text || '', 1000);
      if (!text) continue;
      messages.push({role: step.kind === 'user' ? 'user' : 'assistant', text, when: voiceLocalStamp(step.at), at: Number(step.at) || 0});
    }
    const recent = messages.slice(-40);
    return {ok: true, messages: recent, total: messages.length, note: recent.length ? '' : '当前会话还没有可读的聊天文本。'};
  }

  async function voiceSearchConversations({sessionId = '', query = '', scope = 'everything', id = '', from = '', to = '', ifMissing = ''} = {}) {
    try {
      const result = await searchExecutionMessages(database, {sessionId, query, scope, id, from, to});
      const hits = result.hits || [];
      return {ok: true, hits, scope: result.scope || scope, ifMissing: ifMissing || '', note: hits.length ? '' : '没有找到匹配的聊天记录。'};
    } catch (error) {
      return {ok: false, error: String(error?.message || error)};
    }
  }

  async function voicePeekChanges({sessionId = '', workspace = '', file = ''} = {}) {
    const target = await voiceResolveWorkspace({sessionId, workspace});
    if (!target) return {ok: false, error: 'no_workspace'};
    let snapshot;
    try { snapshot = await git.status(target); } catch (error) { return {ok: false, error: String(error?.message || error)}; }
    const entries = [];
    for (const [scope, list] of [
      ['unstaged', snapshot.files?.unstaged || []],
      ['staged', snapshot.files?.staged || []],
      ['conflicted', snapshot.files?.conflicted || []]
    ]) {
      for (const entry of list) entries.push({...entry, scope});
    }
    const filter = String(file || '').trim().toLowerCase();
    const matched = filter
      ? entries.filter((entry) => String(entry.path || '').toLowerCase().includes(filter) || String(entry.origPath || '').toLowerCase().includes(filter))
      : entries;
    const files = matched.slice(0, 40).map((entry) => ({
      path: String(entry.path || ''),
      status: String(entry.status || ''),
      scope: entry.scope,
      additions: Number.isFinite(entry.additions) ? entry.additions : null,
      deletions: Number.isFinite(entry.deletions) ? entry.deletions : null,
      ...(entry.origPath ? {origPath: String(entry.origPath)} : {}),
      ...(entry.binary ? {binary: true} : {})
    }));
    const hunks = [];
    let budget = 4200;
    for (const entry of matched.slice(0, 8)) {
      if (budget <= 80) break;
      const scope = entry.scope === 'conflicted' ? 'unstaged' : (entry.untracked ? 'untracked' : entry.scope);
      try {
        const diff = await git.diff(target, {path: entry.path, scope, origPath: entry.origPath || ''});
        if (diff.binary) continue;
        const rows = computeDiffRows(diff.before || '', diff.after || '');
        const lines = [];
        for (const row of rows) {
          if (row.type === 'same') continue;
          lines.push(`${row.type === 'add' ? '+' : '-'}${String(row.text ?? '')}`.slice(0, 240));
          if (lines.length >= 20) break;
        }
        if (!lines.length) continue;
        const text = voiceClipText(lines.join('\n'), Math.min(1100, budget));
        if (!text) continue;
        budget -= text.length;
        hunks.push({path: entry.path, status: entry.status, scope: entry.scope, lines: text});
      } catch { /* skip files that cannot be diffed */ }
    }
    return {
      ok: true,
      branch: snapshot.repo?.branch || '',
      state: snapshot.repo?.state || '',
      totals: snapshot.totals || null,
      files,
      hunks,
      note: matched.length ? '' : '当前没有匹配的未提交变更。'
    };
  }

  async function voicePeekRuns({sessionId = '', workspace = '', query = ''} = {}) {
    const id = String(sessionId || '').trim();
    const filter = String(query || '').trim().toLowerCase();
    const runs = [];
    if (id && CONVERSATION_ID.test(id)) {
      let result = null;
      try { result = await ensureTraceEntry(id); } catch { result = null; }
      const steps = result?.entry?.trace?.steps || result?.entry?.light?.steps || [];
      const callEntries = [];
      for (const step of steps) {
        if (step.kind !== 'round') continue;
        for (const call of step.calls || []) {
          const name = String(call.name || '');
          if (!['Shell', 'Bash', 'run_terminal_cmd', 'Await', 'AwaitShell'].includes(name)) continue;
          const command = String(call.fields?.command?.text || call.summary || '').replace(/\s+/g, ' ').trim().slice(0, 240);
          const output = String(call.result?.text || '');
          const exitMatch = /(?:exit\s*(?:code|status)|退出码)[^\d-]*(-?\d+)/i.exec(output);
          const exitValue = exitMatch ? Number(exitMatch[1]) : null;
          callEntries.push({
            name,
            command,
            status: String(call.status || ''),
            exitCode: Number.isFinite(exitValue) ? exitValue : null,
            isError: Boolean(call.result?.isError),
            outputTail: voiceClipText(output.slice(-600), 420),
            when: voiceLocalStamp(step.at),
            at: Number(step.at) || 0
          });
        }
      }
      callEntries.sort((a, b) => a.at - b.at);
      const filtered = filter
        ? callEntries.filter((item) => item.command.toLowerCase().includes(filter) || item.outputTail.toLowerCase().includes(filter))
        : callEntries;
      for (const item of filtered.slice(-8)) runs.push(item);
    }
    let pr = null;
    const target = await voiceResolveWorkspace({sessionId, workspace});
    if (target) {
      try { pr = voicePrSummary(await git.pr(target, {fresh: false})); } catch { pr = null; }
    }
    return {ok: true, runs, pr, note: runs.length || pr ? '' : '当前会话还没有记录到命令或测试运行。'};
  }

  async function voicePeekAgents({sessionId = '', workspace = ''} = {}) {
    const id = String(sessionId || '').trim();
    const target = await voiceResolveWorkspace({sessionId, workspace});
    const agents = [];
    let projectName = '';
    try {
      const snapshot = await overviewSnapshot();
      const projects = snapshot?.data?.allProjects || snapshot?.data?.projects || [];
      const project = (target && projects.find((item) => String(item.path || '') === target))
        || projects.find((item) => (item.sessions || []).some((session) => session.id === id))
        || null;
      if (project) {
        projectName = String(project.name || '');
        for (const session of (project.sessions || []).slice(0, 8)) {
          agents.push({
            id: session.id,
            title: String(session.title || ''),
            running: Boolean(session.running),
            status: String(session.status || ''),
            updatedAt: Number(session.updatedAt) || 0
          });
        }
      }
    } catch { /* overview is optional */ }
    let subagents = [];
    let parent = null;
    if (id && CONVERSATION_ID.test(id)) {
      try {
        const result = await ensureTraceEntry(id);
        const nav = result?.entry?.light?.navigation || result?.entry?.trace?.navigation || null;
        if (nav) {
          parent = nav.parent || null;
          subagents = (nav.subagents || []).map((item) => ({
            id: String(item.conversationId || ''),
            title: String(item.title || ''),
            running: Boolean(item.running),
            status: String(item.status || ''),
            description: String(item.description || '').slice(0, 160)
          }));
        }
      } catch { /* navigation is optional */ }
    }
    let pr = null;
    if (target) {
      try { pr = voicePrSummary(await git.pr(target, {fresh: false})); } catch { pr = null; }
    }
    return {ok: true, project: projectName, agents, subagents, parent, pr};
  }

  function voiceLatestAnswer(steps) {
    let latest = null;
    for (const step of steps || []) {
      if (step.kind !== 'round') continue;
      const text = String(step.text?.text || '').trim();
      if (!text) continue;
      const at = Number(step.updatedAt || step.at) || 0;
      if (!latest || at >= latest.at) latest = {text, at};
    }
    return latest;
  }

  // Polls the dispatched conversation until its turn settles, then hands the
  // final assistant text to the live voice call (work_landed). Stops when the
  // reply is delivered, the call is cancelled, or 10 minutes pass.
  function voiceWatchWork({sessionId = '', sentAt = now(), onWork = null} = {}) {
    const target = String(sessionId || '').trim();
    if (!target || !CONVERSATION_ID.test(target) || typeof onWork !== 'function') return () => {};
    const startedAt = now();
    const maxMs = 10 * 60 * 1000;
    const pollMs = 2500;
    const quietMs = 15000;
    let cancelled = false;
    let timer = null;
    let sawRunning = false;
    let polling = false;
    const elapsedNow = () => now() - startedAt;
    const cancel = () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const failStatuses = new Set(['failed', 'error', 'cancelled', 'canceled', 'interrupted', 'stopped']);
    const schedule = (delay = pollMs) => {
      if (cancelled) return;
      timer = setTimeout(() => { timer = null; void poll(); }, delay);
      try { timer.unref?.(); } catch { /* optional */ }
    };
    async function poll() {
      if (cancelled || polling) return;
      polling = true;
      try {
        let result = null;
        try { result = await ensureTraceEntry(target); } catch { result = null; }
        const entry = result?.entry || null;
        const conversation = entry?.trace?.conversation || entry?.light?.conversation || null;
        const live = entry?.trace?.live || entry?.live || {state: 'idle'};
        const running = conversation?.status === 'running' || Boolean(live?.state && live.state !== 'idle');
        if (running) sawRunning = true;
        const elapsed = elapsedNow();
        if (!running && (sawRunning || elapsed >= 1500)) {
          const steps = entry?.trace?.steps || entry?.light?.steps || [];
          const answer = voiceLatestAnswer(steps);
          if (answer && answer.at >= Number(sentAt) - 5000) {
            onWork({kind: 'result', texts: [voiceClipText(answer.text, 1200)]});
            cancel();
            return;
          }
          const runs = conversation?.runs || [];
          const lastRun = runs[runs.length - 1] || null;
          const lastStatus = String(lastRun?.status || '').toLowerCase();
          const recentRun = Boolean(lastRun) && Number(lastRun.updatedAt) >= Number(sentAt) - 5000;
          if (failStatuses.has(lastStatus) && (sawRunning || recentRun)) {
            const detail = String(lastRun.failure || '').trim();
            const label = lastStatus === 'cancelled' || lastStatus === 'canceled' || lastStatus === 'stopped' || lastStatus === 'interrupted' ? '任务已取消' : '任务失败';
            onWork({kind: 'result', texts: [detail ? `${label}：${voiceClipText(detail, 300)}` : `${label}。`]});
            cancel();
            return;
          }
          if (elapsed >= quietMs) { cancel(); return; }
        }
        if (elapsed >= maxMs) { cancel(); return; }
        schedule(pollMs);
      } catch {
        if (elapsedNow() >= maxMs) cancel();
        else schedule(pollMs);
      } finally {
        polling = false;
      }
    }
    schedule(1200);
    return cancel;
  }

  const voiceTools = {
    recallTextMessages: voiceRecallMessages,
    searchConversations: voiceSearchConversations,
    peekChanges: voicePeekChanges,
    peekRuns: voicePeekRuns,
    peekAgents: voicePeekAgents
  };
  const voiceApi = voice || createExecutionVoice({
    root,
    homeDir,
    log,
    sendTask: voiceSendTask,
    voiceTools,
    watchWork: voiceWatchWork
  });

  // ---------- 流式语音输入会话（边录音边按 seq 并发上传 PCM 分块） ----------
  // start 打开 StreamStt 会话；audio 乱序到达时按 seq 重排写入（缺口超时跳过）；
  // stop 返回最终文本；120 秒 TTL 自动回收，避免异常断开泄漏。
  const voiceSttSessions = new Map();
  const VOICE_STT_SESSION_TTL_MS = 120 * 1000;
  const VOICE_STT_CHUNK_LIMIT = 256 * 1024;
  const VOICE_STT_PENDING_LIMIT = 256;
  const VOICE_STT_GAP_MS = 1500;
  // stop 等待在途分块补齐（客户端把尾部音频随 stop 一起发来，省掉一次 RTT）
  const VOICE_STT_FINISH_WAIT_MS = 1500;

  function voiceRouteError(statusCode, code, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code || '';
    return error;
  }

  function cleanupVoiceSttSession(entry, {abort = false} = {}) {
    if (!entry || entry.closed) return;
    entry.closed = true;
    clearTimeout(entry.ttlTimer);
    clearTimeout(entry.gapTimer);
    entry.gapTimer = null;
    entry.pending?.clear?.();
    voiceSttSessions.delete(entry.id);
    if (abort) {
      try { entry.stream?.abort?.(); } catch { /* ignore */ }
    }
  }

  function armVoiceSttGap(entry) {
    if (entry.gapTimer || entry.closed || !entry.pending?.size) return;
    entry.gapTimer = setTimeout(() => {
      entry.gapTimer = null;
      if (entry.closed || !entry.pending.size) return;
      let smallest = Infinity;
      for (const key of entry.pending.keys()) if (key < smallest) smallest = key;
      entry.nextSeq = smallest;
      drainVoiceSttSession(entry);
    }, VOICE_STT_GAP_MS);
    try { entry.gapTimer.unref?.(); } catch { /* ignore */ }
  }

  function drainVoiceSttSession(entry) {
    while (!entry.closed && entry.pending.has(entry.nextSeq)) {
      const chunk = entry.pending.get(entry.nextSeq);
      entry.pending.delete(entry.nextSeq);
      entry.nextSeq += 1;
      try {
        entry.stream.write(chunk);
      } catch (error) {
        entry.writeError = error;
        cleanupVoiceSttSession(entry, {abort: true});
        return;
      }
    }
    if (entry.closed || !entry.pending.size) {
      if (entry.gapTimer) {
        clearTimeout(entry.gapTimer);
        entry.gapTimer = null;
      }
      return;
    }
    armVoiceSttGap(entry);
  }

  function applyVoiceSttChunk(entry, seq, bytes) {
    if (seq === null || seq === undefined) {
      entry.stream.write(bytes);
      return {ok: true};
    }
    const index = Number(seq);
    if (!Number.isInteger(index) || index < 0) throw voiceRouteError(400, 'invalid_request', '序号无效');
    if (index < entry.nextSeq) return {ok: true, duplicate: true, ack: entry.nextSeq - 1};
    if (index === entry.nextSeq) {
      entry.stream.write(bytes);
      entry.nextSeq += 1;
      drainVoiceSttSession(entry);
      return {ok: true, ack: entry.nextSeq - 1};
    }
    if (entry.pending.size >= VOICE_STT_PENDING_LIMIT) {
      throw voiceRouteError(429, 'audio_backlog', '音频积压过多');
    }
    if (!entry.pending.has(index)) entry.pending.set(index, bytes);
    drainVoiceSttSession(entry);
    return {ok: true, ack: entry.nextSeq - 1};
  }
  // While the remote control service runs, keep Cursor's Agent Host daemon
  // alive (it otherwise idle-exits 60 s after the IDE stops holding a surface
  // channel) and start it again if it is already gone. Tests and callers can
  // leave this off; main() enables it for the real service.
  const keepalive = agentHostKeepalive
    ? createAgentHostKeepalive({
        home: homeDir,
        root,
        log,
        environment: process.env,
        ...(typeof agentHostKeepalive === 'object' ? agentHostKeepalive : {})
      })
    : null;
  const token = randomBytes(32).toString('hex');
  let ownPort = port;
  let memo = null;

  // Remote-chat attachments: uploaded files spool under data/execution-uploads
  // until sent; sent images are served from bridge.db (messages.payload_json)
  // through a small authenticated LRU cache.
  const uploads = createUploadStore({dir: path.join(root, 'data', UPLOADS_DIR_NAME), homeDir, now, log});
  const MESSAGE_IMAGE_CACHE_ENTRIES = 24;
  const MESSAGE_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
  const messageImageCache = new Map();
  let messageImageCacheBytes = 0;
  try { uploads.cleanup(); } catch { /* best effort on boot */ }
  const uploadCleanupTimer = setInterval(() => {
    try { uploads.cleanup(); } catch (error) { log(`upload cleanup failed: ${error?.message || error}`); }
  }, 60 * 60 * 1000);
  try { uploadCleanupTimer.unref?.(); } catch { /* older runtime */ }

  // Workspace panel (git status/diff/mutations + file tree + PR checks) shares
  // the existing auth/origin/token guards; command execution lives in
  // control/execution-git.js so it can be unit-tested with injected runners.
  const git = createGitService({gitRunner, ghRunner, now, log});
  // Bot 事件与渠道（M4，E2E §5.6 / §7.3-7.5）：webhook 入站、GitHub 轮询、hooks 管理、
  // 渠道连接。gh api 与 `gh auth status` 探测复用 git service（同一 GH_BIN_CANDIDATES
  // 与 withProcSlot 并发闸）；轮询定时器随服务启停（listen start / close stop，unref）。
  const BOT_GITHUB_REPO_CACHE_MS = 5 * 60 * 1000;
  const botGithubRepoCache = new Map();
  async function resolveGitHubRepoForWorkspace(workspace) {
    const key = String(workspace || '').trim();
    if (!key) return '';
    const hit = botGithubRepoCache.get(key);
    if (hit && now() - hit.at < BOT_GITHUB_REPO_CACHE_MS) return hit.repo;
    let repo = '';
    try { repo = await git.githubRepoFor(key); } catch { repo = ''; }
    botGithubRepoCache.set(key, {at: now(), repo: repo || ''});
    if (botGithubRepoCache.size > 500) {
      const oldest = botGithubRepoCache.keys().next().value;
      if (oldest !== undefined) botGithubRepoCache.delete(oldest);
    }
    return repo || '';
  }
  const botEventsOptionValues = {
    ...(botEventsOptions && typeof botEventsOptions === 'object' ? botEventsOptions : {})
  };
  if (botEventsPollMs !== null && botEventsPollMs !== undefined) botEventsOptionValues.pollIntervalMs = botEventsPollMs;
  const botEvents = createBotEvents({
    ...botEventsOptionValues,
    configDir: root,
    store: botStore,
    scheduler: botScheduler,
    botModeEnabled: () => botStore.botModeEnabled(),
    ghApi: (args, options) => git.ghApi(args, options),
    ghAuthStatus: () => git.ghAuthStatus(),
    resolveRepo: (workspace) => resolveGitHubRepoForWorkspace(workspace),
    now,
    log: (line) => log(line)
  });
  // Prompt optimization / commit-message generation: calls the Magpie gateway
  // with the connected model (see lib/ai-assist.js). Tests inject a stub.
  const aiAssist = ai || createAiAssist({home: homeDir});
  // Bot AI 协助（M1）：5 个具名方法走 aiAssist；会话摘录现算（不依赖持久化摘要）。
  const botAi = createBotAi({
    aiAssist,
    store: botStore,
    botMemory,
    readBotChatExcerpts: (botId, chatLimit) => readBotChatExcerpts(botId, chatLimit)
  });
  // 记忆整理与候选记忆（M6）：独立 60s tick（unref，listen 时启动、close 时停止）。
  {
    const tidyOptionValues = {
      ...(botTidyOptions && typeof botTidyOptions === 'object' ? botTidyOptions : {})
    };
    if (botTidyTickMs !== null && botTidyTickMs !== undefined) tidyOptionValues.tickMs = botTidyTickMs;
    botTidy = createBotTidy({
      ...tidyOptionValues,
      store: botStore,
      ai: aiAssist,
      botMemory,
      botModeEnabled: () => botStore.botModeEnabled(),
      isBotBusy: botBotBusyForTidy,
      getTurnStatus: botRunStatusFor,
      readChatTranscript: botReadTidyTranscript,
      now,
      log: (line) => log(line)
    });
  }

  function normalizeAttachmentIds(raw) {
    if (raw === undefined || raw === null) return {ids: []};
    if (!Array.isArray(raw)) return {error: '附件格式无效'};
    if (raw.length > ATTACHMENT_TOTAL_LIMIT) return {error: `单条消息最多 ${ATTACHMENT_TOTAL_LIMIT} 个附件`};
    const ids = [];
    for (const item of raw) {
      const id = String(item || '').trim();
      if (!ATTACHMENT_ID.test(id)) return {error: '附件标识无效'};
      if (!ids.includes(id)) ids.push(id);
    }
    return {ids};
  }

  // Turns uploaded attachment ids into the pieces the send layer needs:
  //   images — inline SelectedImage payloads (base64) for the Agent Host;
  //   files   — small UTF-8 text bodies inlined via selectedContext.files;
  //   notes   — path references appended to the message text for any file.
  function prepareOutgoingAttachments(rawIds, {workspace = ''} = {}) {
    const normalized = normalizeAttachmentIds(rawIds);
    if (normalized.error) return normalized;
    const images = [];
    const files = [];
    const notes = [];
    const fileNames = [];
    const metas = [];
    let imageCount = 0;
    let fileCount = 0;
    for (const id of normalized.ids) {
      const meta = uploads.readMeta(id);
      const buffer = meta ? uploads.readBlob(id) : null;
      if (!meta || !buffer) return {error: '附件不存在或已过期，请重新上传'};
      if (meta.kind === 'image') {
        imageCount += 1;
        if (imageCount > IMAGE_PER_MESSAGE_LIMIT) return {error: `单条消息最多 ${IMAGE_PER_MESSAGE_LIMIT} 张图片`};
        images.push({
          mimeType: meta.mime,
          data: buffer.toString('base64'),
          width: meta.width,
          height: meta.height,
          name: meta.name
        });
      } else {
        fileCount += 1;
        if (fileCount > FILE_PER_MESSAGE_LIMIT) return {error: `单条消息最多 ${FILE_PER_MESSAGE_LIMIT} 个文件`};
        // Place under ~/.cursor/projects/<slug(workspace)>/magpie-uploads so the
        // model's Read tool can reach the file without dirtying the repository.
        const placed = uploads.placeInWorkspace(meta.id, workspace);
        const filePath = placed || path.join(uploads.dir, meta.id);
        notes.push(`[上传文件] ${meta.name}（${meta.mime} · ${formatAttachmentSize(meta.size)}）\n本地路径：${filePath}`);
        fileNames.push(meta.name);
        if (isInlineTextCandidate(meta, buffer)) {
          files.push({path: filePath, content: buffer.toString('utf8')});
        }
      }
      metas.push(meta);
    }
    const summary = fileNames.length ? `[附件] ${fileNames.join('、')}` : '';
    return {ids: normalized.ids, metas, images, files, notes: summary ? [summary] : [], extraContext: notes};
  }

  function messageTextWithAttachments(text, notes) {
    if (!Array.isArray(notes) || !notes.length) return text;
    return [text, notes.join('\n\n')].filter(Boolean).join('\n\n');
  }

  // Rebuilds a SelectedContext for a queued turn when the daemon did not keep
  // the original selectedContext (the queue resend path must not lose images).
  function selectedContextFromAttachments(metas) {
    const context = {};
    const images = [];
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (!meta || meta.kind !== 'image') continue;
      const buffer = uploads.readBlob(meta.id);
      if (!buffer) continue;
      const entry = {uuid: randomBytes(8).toString('hex'), mimeType: meta.mime, data: buffer.toString('base64')};
      if (Number(meta.width) > 0 && Number(meta.height) > 0) entry.dimension = {width: meta.width, height: meta.height};
      if (meta.name) entry.path = meta.name;
      images.push(entry);
    }
    if (images.length) context.selectedImages = images;
    const files = [];
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (!meta || meta.kind !== 'file') continue;
      const buffer = uploads.readBlob(meta.id);
      if (!buffer) continue;
      if (isInlineTextCandidate(meta, buffer)) {
        const filePath = String(meta.placedPath || '').trim() || path.join(uploads.dir, meta.id);
        files.push({path: filePath, content: buffer.toString('utf8')});
      }
    }
    if (files.length) context.files = files;
    const extra = [];
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (!meta || meta.kind !== 'file') continue;
      const filePath = String(meta.placedPath || '').trim() || path.join(uploads.dir, meta.id);
      extra.push(`[上传文件] ${meta.name}（${meta.mime} · ${formatAttachmentSize(meta.size)}）\n本地路径：${filePath}`);
    }
    if (extra.length) context.extraContext = extra;
    return Object.keys(context).length ? context : null;
  }

  function keepMessageImage(cacheKey, entry) {
    messageImageCache.set(cacheKey, entry);
    messageImageCacheBytes += entry.data.length;
    while (messageImageCache.size > MESSAGE_IMAGE_CACHE_ENTRIES || messageImageCacheBytes > MESSAGE_IMAGE_CACHE_BYTES) {
      const oldest = messageImageCache.keys().next().value;
      if (oldest === undefined) break;
      const old = messageImageCache.get(oldest);
      messageImageCache.delete(oldest);
      messageImageCacheBytes -= old?.data?.length || 0;
    }
  }

  // The daemon may omit selectedContext from ListQueuedTurns; fall back to the
  // spool metadata recorded when the queued message was sent so queue cards
  // can still show "含附件" and the resend path can rebuild the attachments.
  function decorateQueuedTurns(conversationId, turns) {
    return (Array.isArray(turns) ? turns : []).map((turn) => {
      if (!turn || Number(turn.attachmentCount) > 0) return turn;
      const count = uploads.attachmentCountForTurn({
        conversation: conversationId,
        turnId: String(turn.turnId || '')
      });
      return count > 0 ? {...turn, attachmentCount: count} : turn;
    });
  }

  // ---------- split endpoint caches (overview / trace / live) ----------
  const OVERVIEW_MEMO_TTL = 60 * 1000;
  // 历史会话分页专用缓存：活跃会话会持续写库让 overview 文件签名变化，
  // 按项目缓存 30 秒避免每次打开/翻页都全量扫描 loadMainProjects。
  const SESSIONS_MEMO_TTL = 30 * 1000;
  const sessionsMemo = new Map();
  const TRACE_CACHE_TTL = 30 * 1000;
  const TRACE_CACHE_UNSTABLE_TTL = 2500;
  const QUEUE_CACHE_TTL = 2000;
  const TRACE_CACHE_MAX_ENTRIES = 6;
  const TRACE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
  let overviewMemo = null;
  const traceCache = new Map();
  const traceMeta = new Map();
  const fingerprintJobs = new Map();
  const traceBuildJobs = new Map();
  const queueCache = new Map();
  const queueJobs = new Map();
  let modelConfigCache = {signature: '', at: 0};
  let modelConfigJob = null;

  const missingSchemaError = (error) => /no such table|no such column/i.test(String(error?.message || error));
  const shortHash = (value) => createHash('sha1').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 24);
  const readMode = () => readJson(statusFile)?.mode || null;

  async function overviewSnapshot({force = false} = {}) {
    const stamp = now();
    const mode = readMode();
    const botSig = botMappingSignature();
    const signature = `${executionFileSignature(files)}|forks:${forkPreviewsSignature()}|bots:${botSig}`;
    if (!force && overviewMemo && overviewMemo.signature === signature && overviewMemo.mode === mode
      && stamp - overviewMemo.at < OVERVIEW_MEMO_TTL) {
      return overviewMemo;
    }
    const loaded = await readExecutionOverview(database, {limit: 5});
    await backfillForkWorkspaces(loaded);
    const merged = mergeForkPreviews(loaded, {limit: 5});
    const data = {
      exists: merged.exists,
      selected: merged.selected || null,
      projects: merged.projects,
      active: merged.active,
      allProjects: merged.allProjects || []
    };
    // Bot 映射（bot-sessions.json）与 Bot 名（bots.json）变化会改变 etag，触发页面刷新注解；
    // context-state.json 不参与任何 etag / 缓存签名。
    const etag = shortHash({
      exists: data.exists,
      selected: data.selected,
      projects: data.projects,
      active: data.active,
      mode,
      bots: botSig
    });
    const finalSignature = `${executionFileSignature(files)}|forks:${forkPreviewsSignature()}|bots:${botMappingSignature()}`;
    overviewMemo = {signature: finalSignature, mode, etag, at: stamp, data};
    return overviewMemo;
  }

  async function modelConfigsSig() {
    const stamp = now();
    if (modelConfigCache.at && stamp - modelConfigCache.at < 30000) return modelConfigCache.signature;
    if (!modelConfigJob) {
      modelConfigJob = readModelConfigsSignature(database)
        .then((signature) => {
          modelConfigCache = {signature: signature || '', at: now()};
          return modelConfigCache.signature;
        })
        .catch(() => '')
        .finally(() => { modelConfigJob = null; });
    }
    return modelConfigJob;
  }

  function relatedIdsFromTrace(conversationId, trace) {
    const ids = new Set([conversationId]);
    const nav = trace?.navigation;
    if (nav?.parent?.conversationId) ids.add(String(nav.parent.conversationId));
    for (const sub of nav?.subagents || []) {
      if (sub?.conversationId) ids.add(String(sub.conversationId));
    }
    return [...ids].sort();
  }

  function traceIsUnstable(trace) {
    if (!trace) return false;
    if (trace.conversation?.subagent && !trace.navigation?.parent?.conversationId) return true;
    for (const step of trace.steps || []) {
      if (step.kind !== 'round') continue;
      for (const call of step.calls || []) {
        if (call.name === 'Task' && !call.subagent) return true;
      }
    }
    return false;
  }

  // ---------- 子代理会话的待授权合并 ----------
  // 子代理里触发的审批（Delete/Write/Shell/Read/MCP）会被 daemon bubble 到父会话的
  // interaction registry，只挂在父会话的 watch 上（interactionId 形如
  // `<turnId>:subagent:<childSessionId>:<parentToolCallId>:...`）。
  // 查看子代理会话时按 childSessionId 从父会话合并这些待授权，并标注
  // ownerConversationId（父会话 ID）供前端提交，这样子代理页面也能看到并审批。
  const SUBAGENT_PARENT_TTL_MS = 5 * 60 * 1000;
  const subagentParents = new Map();

  function rememberSubagentParent(conversationId, trace) {
    const id = String(conversationId || '').trim();
    if (!id || !CONVERSATION_ID.test(id)) return;
    const parentId = String(trace?.navigation?.parent?.conversationId || '').trim();
    if (!parentId || parentId === id || !CONVERSATION_ID.test(parentId)) return;
    subagentParents.set(id, {id: parentId, at: now()});
  }

  function parentConversationFor(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id || !CONVERSATION_ID.test(id)) return '';
    const cached = subagentParents.get(id);
    if (cached) {
      if (now() - cached.at < SUBAGENT_PARENT_TTL_MS) return cached.id;
      subagentParents.delete(id);
    }
    const entry = traceCache.get(id);
    const parentId = String(entry?.trace?.navigation?.parent?.conversationId || '').trim();
    if (parentId && parentId !== id && CONVERSATION_ID.test(parentId)) {
      subagentParents.set(id, {id: parentId, at: now()});
      return parentId;
    }
    return '';
  }

  function interactionsWatchFor(conversationId) {
    if (typeof control.interactionsFor !== 'function') return {interactions: [], version: 0, error: ''};
    const id = String(conversationId || '').trim();
    if (!id) return {interactions: [], version: 0, error: ''};
    let own;
    try { own = control.interactionsFor(id); } catch (error) {
      return {interactions: [], version: 0, error: String(error?.message || error)};
    }
    const ownList = Array.isArray(own?.interactions) ? own.interactions : [];
    const ownVersion = Number(own?.version) || 0;
    const ownError = own?.error ? String(own.error) : '';
    // bubble 交互的 interactionId 自带子代理归属（子代理会话页据此合并父会话待授权）
    for (const item of ownList) {
      const childId = String(item?.subagent?.childSessionId || '').trim();
      if (childId && childId !== id && CONVERSATION_ID.test(childId)) {
        subagentParents.set(childId, {id, at: now()});
      }
    }
    const parentId = parentConversationFor(id);
    if (!parentId) return {interactions: ownList, version: ownVersion, error: ownError};
    if (typeof control.subscribe === 'function' && streamHub.subscriptions.has(id)) {
      ensureStreamParentSubscription(id, parentId);
    }
    let parentWatch = null;
    try { parentWatch = control.interactionsFor(parentId); } catch { parentWatch = null; }
    const parentList = Array.isArray(parentWatch?.interactions) ? parentWatch.interactions : [];
    const bubbled = parentList
      .filter((item) => item && item.subagent && String(item.subagent.childSessionId || '') === id)
      .map((item) => ({...item, ownerConversationId: parentId}));
    const seen = new Set(ownList.map((item) => item?.interactionId));
    const interactions = [...ownList, ...bubbled.filter((item) => !seen.has(item.interactionId))];
    const parentVersion = Number(parentWatch?.version) || 0;
    const error = ownError || (parentWatch?.error ? String(parentWatch.error) : '');
    return {interactions, version: `${ownVersion}:${parentVersion}`, error};
  }

  async function ensureRevision(conversationId, {force = false} = {}) {
    if (!CONVERSATION_ID.test(conversationId)) return null;
    const stamp = now();
    const mode = readMode();
    const fsig = executionFileSignature(files);
    const existing = traceMeta.get(conversationId);
    const ttl = existing?.unstable ? TRACE_CACHE_UNSTABLE_TTL : TRACE_CACHE_TTL;
    if (!force && existing && existing.mode === mode && existing.checkedSig === fsig
      && stamp - existing.checkedAt < ttl) {
      return existing;
    }
    if (!force && fingerprintJobs.has(conversationId)) return fingerprintJobs.get(conversationId);
    const job = (async () => {
      try {
        if (!fs.existsSync(database)) {
          const next = {
            revision: '', fingerprint: '', relatedIds: [conversationId], exists: false, pending: false,
            mode, checkedSig: fsig, checkedAt: stamp, unstable: false, globalSig: ''
          };
          traceMeta.set(conversationId, next);
          return next;
        }
        const relatedIds = existing?.relatedIds?.length ? existing.relatedIds : [conversationId];
        const configSig = await modelConfigsSig();
        const rows = await readConversationFingerprints(database, relatedIds);
        const unstable = Boolean(existing?.unstable);
        const globalSig = unstable ? await readGlobalConversationsSignature(database) : '';
        const own = rows.find((row) => String(row.id || '') === conversationId);
        const exists = Boolean(own && own.conv_at !== null && own.conv_at !== undefined);
        const revision = exists ? fingerprintRevision(rows, `${configSig}|${globalSig}`) : '';
        const next = {
          revision,
          fingerprint: JSON.stringify(rows),
          relatedIds,
          exists,
          pending: exists ? false : true,
          mode,
          checkedSig: fsig,
          checkedAt: stamp,
          unstable,
          globalSig
        };
        traceMeta.set(conversationId, next);
        return next;
      } catch (error) {
        if (missingSchemaError(error)) {
          const next = {
            revision: '', fingerprint: '', relatedIds: [conversationId], exists: fs.existsSync(database),
            pending: false, mode, checkedSig: fsig, checkedAt: stamp, unstable: false, globalSig: '',
            error: String(error?.message || error)
          };
          traceMeta.set(conversationId, next);
          return next;
        }
        if (existing) return {...existing, degradedError: String(error?.message || error)};
        return {
          revision: '', fingerprint: '', relatedIds: [conversationId], exists: true, pending: false,
          mode, checkedSig: '', checkedAt: 0, unstable: false, globalSig: '',
          degradedError: String(error?.message || error)
        };
      }
    })();
    fingerprintJobs.set(conversationId, job);
    try {
      return await job;
    } finally {
      if (fingerprintJobs.get(conversationId) === job) fingerprintJobs.delete(conversationId);
    }
  }

  function evictTraceCache() {
    let total = 0;
    for (const entry of traceCache.values()) total += entry.bytes || 0;
    while (traceCache.size > TRACE_CACHE_MAX_ENTRIES || total > TRACE_CACHE_MAX_BYTES) {
      const firstKey = traceCache.keys().next().value;
      if (firstKey === undefined) break;
      const entry = traceCache.get(firstKey);
      traceCache.delete(firstKey);
      total -= entry?.bytes || 0;
    }
  }

  async function ensureTraceEntry(conversationId, {force = false} = {}) {
    if (!CONVERSATION_ID.test(conversationId)) return null;
    const meta = await ensureRevision(conversationId, {force});
    const mode = meta.mode;
    const stamp = now();
    const existing = traceCache.get(conversationId);
    const ttl = meta.unstable ? TRACE_CACHE_UNSTABLE_TTL : TRACE_CACHE_TTL;
    if (!force && existing && existing.revision === meta.revision && existing.mode === mode
      && meta.exists !== false && stamp - existing.at < ttl) {
      traceCache.delete(conversationId);
      traceCache.set(conversationId, existing);
      return {entry: existing, exists: true, pending: false, revision: existing.revision, mode};
    }
    if (!force && traceBuildJobs.has(conversationId)) return traceBuildJobs.get(conversationId);
    const job = (async () => {
      const buildStamp = now();
      const buildMode = readMode();
      const fsig = executionFileSignature(files);
      if (!fs.existsSync(database)) {
        traceMeta.set(conversationId, {
          revision: '', fingerprint: '', relatedIds: [conversationId], exists: false, pending: false,
          mode: buildMode, checkedSig: fsig, checkedAt: buildStamp, unstable: false, globalSig: ''
        });
        return {entry: null, exists: false, pending: false, revision: '', mode: buildMode};
      }
      let trace = null;
      try {
        trace = await readExecutionTrace(database, {conversationId});
      } catch (error) {
        if (!missingSchemaError(error)) throw error;
        trace = null;
      }
      const forkTitle = String(forkPreviewFor(conversationId)?.title || '').trim();
      if (trace && forkTitle && trace.conversation) trace.conversation.title = forkTitle;
      if (!trace) {
        let exists = fs.existsSync(database);
        let pending = false;
        if (exists) {
          try { pending = !(await conversationExists(database, conversationId)); } catch { pending = false; }
        }
        traceMeta.set(conversationId, {
          revision: '', fingerprint: '', relatedIds: [conversationId], exists, pending,
          mode: buildMode, checkedSig: fsig, checkedAt: buildStamp, unstable: false, globalSig: ''
        });
        return {entry: null, exists, pending, revision: '', mode: buildMode};
      }
      const relatedIds = relatedIdsFromTrace(conversationId, trace);
      rememberSubagentParent(conversationId, trace);
      let rows = [];
      try { rows = await readConversationFingerprints(database, relatedIds); } catch { rows = []; }
      const configSig = await modelConfigsSig();
      const unstable = traceIsUnstable(trace);
      const globalSig = unstable ? await readGlobalConversationsSignature(database) : '';
      const revision = fingerprintRevision(rows, `${configSig}|${globalSig}`);
      const lightResult = lightenTrace(trace);
      const lightTrace = lightResult.trace;
      const serialized = JSON.stringify(trace);
      const lightSerialized = JSON.stringify(lightTrace);
      const entry = {
        id: conversationId,
        trace,
        light: lightTrace,
        fileChanges: lightResult.fileChanges,
        live: trace.live || {state: 'idle'},
        revision,
        mode: buildMode,
        at: buildStamp,
        bytes: Buffer.byteLength(serialized) + Buffer.byteLength(lightSerialized)
      };
      traceCache.delete(conversationId);
      traceCache.set(conversationId, entry);
      evictTraceCache();
      traceMeta.set(conversationId, {
        revision,
        fingerprint: JSON.stringify(rows),
        relatedIds,
        exists: true,
        pending: false,
        mode: buildMode,
        checkedSig: fsig,
        checkedAt: buildStamp,
        unstable,
        globalSig
      });
      try { control.noteSessionChanged?.(conversationId); } catch { /* optional */ }
      // 子代理会话的父级刚解析出来时，已有 SSE 订阅需要立刻拿到合并后的待授权
      if (streamHub.byConversation.get(conversationId)?.size) {
        refreshStreamConversation(conversationId, {forceRevision: false, forceQueue: false}).catch(() => {});
      }
      return {entry, exists: true, pending: false, revision, mode: buildMode};
    })();
    traceBuildJobs.set(conversationId, job);
    try {
      return await job;
    } finally {
      if (traceBuildJobs.get(conversationId) === job) traceBuildJobs.delete(conversationId);
    }
  }

  async function queueForLive(conversationId, {force = false} = {}) {
    if (!conversationId || typeof control.listQueuedTurns !== 'function') return {turns: [], queueRevision: 0};
    const cached = queueCache.get(conversationId);
    const stamp = now();
    if (!force && cached && stamp - cached.at < QUEUE_CACHE_TTL) return cached.value;
    if (queueJobs.has(conversationId)) return queueJobs.get(conversationId);
    const job = (async () => {
      try {
        const result = await control.listQueuedTurns({sessionId: conversationId});
        const value = {
          turns: decorateQueuedTurns(conversationId, result?.turns),
          queueRevision: Number(result?.queueRevision) || 0
        };
        queueCache.set(conversationId, {value, at: now()});
        return value;
      } catch (error) {
        const base = cached?.value ? {...cached.value} : {turns: [], queueRevision: 0};
        base.error = String(error?.message || error);
        queueCache.set(conversationId, {value: base, at: now()});
        return base;
      }
    })();
    queueJobs.set(conversationId, job);
    try {
      return await job;
    } finally {
      if (queueJobs.get(conversationId) === job) queueJobs.delete(conversationId);
    }
  }

  function invalidateConversationCaches(ids = []) {
    const list = (Array.isArray(ids) ? ids : [ids]).map((id) => String(id || '').trim()).filter(Boolean);
    if (!list.length) {
      traceCache.clear();
      traceMeta.clear();
      queueCache.clear();
      overviewMemo = null;
      memo = null;
      return;
    }
    const targets = new Set(list);
    for (const [key, meta] of [...traceMeta]) {
      if (targets.has(key) || (meta.relatedIds || []).some((rid) => targets.has(rid))) {
        targets.add(key);
        traceMeta.delete(key);
      }
    }
    for (const key of [...traceCache.keys()]) {
      if (targets.has(key)) traceCache.delete(key);
    }
    for (const key of [...queueCache.keys()]) {
      if (targets.has(key)) queueCache.delete(key);
    }
    overviewMemo = null;
    memo = null;
    for (const id of targets) {
      if (streamHub.byConversation.has(id)) {
        refreshStreamConversation(id, {forceRevision: true, forceQueue: true}).catch(() => {});
      }
    }
  }

  function invalidateQueueCache(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return;
    queueCache.delete(id);
    kickStreamQueue(id);
  }

  function noteSessionTouched(conversationId) {
    try { control.noteSessionChanged?.(conversationId); } catch { /* optional */ }
  }

  // ---------- P1.5 SSE stream hub ----------
  const streamHeartbeatInterval = Math.max(20, Number(streamHeartbeatMs) || 25000);
  const streamQueueInterval = Math.max(20, Number(streamQueuePollMs) || 2000);
  const streamWatchDebounce = Math.max(0, Number(streamWatchDebounceMs) || 250);
  const streamStatInterval = Math.max(40, Number(streamStatFallbackMs) || 2500);
  const streamLifeMs = Math.max(10, Number(streamMaxAgeMs) || 12 * 60 * 60 * 1000);
  const streamPerClientLimit = Math.max(1, Number(streamMaxPerClient) || 6);
  const streamGlobalLimit = Math.max(1, Number(streamMaxGlobal) || 64);
  const streamBacklogBytes = Math.max(1024, Number(streamBacklogLimitBytes) || 256 * 1024);
  const streamBacklogMs = Math.max(50, Number(streamBacklogMaxMs) || 10000);
  const STREAM_QUEUE_BACKOFF_MS = [2000, 5000, 15000, 30000];
  const streamDbFiles = new Set([
    path.basename(database), `${path.basename(database)}-wal`,
    `${path.basename(database)}-shm`, `${path.basename(database)}-journal`
  ]);
  const streamHub = {
    clients: new Set(),
    byConversation: new Map(),
    snapshots: new Map(),
    subscriptions: new Map(),
    liveJobs: new Map(),
    livePending: new Set(),
    dirtyTimer: null,
    dirtyFirstAt: 0,
    dirtyQueued: false,
    dirtyRunning: false,
    dbWatcher: null,
    watcherErrorAt: 0,
    statSig: '',
    timers: {heartbeat: null, queue: null, stat: null},
    queueKick: new Set(),
    queueKickTimer: null,
    queueBackoff: new Map(),
    clientCounter: 0
  };
  const unrefTimer = (timer) => {
    try { timer?.unref?.(); } catch { /* ignore */ }
    return timer;
  };
  const streamLogThrottle = new Map();
  const logStreamIssue = (key, message) => {
    const stamp = now();
    const last = streamLogThrottle.get(key) || 0;
    if (stamp - last < 5 * 60 * 1000) return;
    streamLogThrottle.set(key, stamp);
    log(message);
  };

  function streamEnvelopeKey(env) {
    return JSON.stringify({
      exists: Boolean(env.exists),
      pending: Boolean(env.pending),
      traceRevision: env.traceRevision || '',
      live: env.live || null,
      interactions: Array.isArray(env.interactions) ? env.interactions : [],
      queue: env.queue || null,
      interactionError: env.interactionError || ''
    });
  }

  function streamSnapshotNow(conversationId, auth = null) {
    const meta = traceMeta.get(conversationId) || null;
    // 分支会话在首条消息落库前只存在于 Agent Host：按预览结构（继承父会话
    // 截至分支点的历史）报告为已就绪，避免首屏被当成 pending 新会话。
    const forkPreview = (!meta || meta.exists === false || meta.pending) ? forkPreviewFor(conversationId) : null;
    const exists = forkPreview ? true : (meta ? meta.exists !== false : true);
    // 尚未有指纹缓存的会话无法同步判定是否已落库：先按 pending 发送 hello，
    // 异步 init 会立刻用真实指纹/状态推 live 纠正；pending 新会话因此天然满足契约。
    const pending = forkPreview ? false : (meta ? Boolean(meta.pending) : true);
    const traceRevision = forkPreview ? forkPreviewRevision(forkPreview) : (meta?.exists ? (meta?.revision || '') : '');
    const mode = readMode();
    const entry = traceCache.get(conversationId);
    let live = {state: 'idle'};
    if (entry && entry.revision === traceRevision && entry.mode === mode) {
      live = entry.live || {state: 'idle'};
    }
    let interactions = [];
    let interactionError = '';
    if (exists && !pending) {
      try {
        const watch = interactionsWatchFor(conversationId);
        interactions = Array.isArray(watch?.interactions) ? watch.interactions : [];
        interactionError = watch?.error ? String(watch.error) : '';
      } catch (error) {
        interactionError = String(error?.message || error);
      }
    }
    const cachedQueue = queueCache.get(conversationId)?.value;
    const queue = exists && !pending && cachedQueue
      ? cachedQueue
      : {turns: [], queueRevision: 0};
    const enforcement = auth ? null : readForEnforcement(root);
    const settings = auth ? auth.settings : (enforcement?.ok ? enforcement.settings : {});
    return {
      conversationId,
      exists,
      pending,
      traceRevision,
      live,
      interactions,
      queue,
      ...(interactionError ? {interactionError} : {}),
      mode: auth?.mode || mode,
      settingsVersion: auth?.settingsVersion ?? settingsStore.snapshot().version,
      host: auth?.host || hostIdentity(settings || {})
    };
  }

  async function readStreamConversation(conversationId, {forceRevision = false, forceQueue = false} = {}) {
    const meta = await ensureRevision(conversationId, {force: forceRevision});
    const mode = readMode();
    const forkPreview = (meta?.exists === false || meta?.pending) ? forkPreviewFor(conversationId) : null;
    const traceRevision = forkPreview ? forkPreviewRevision(forkPreview) : (meta?.exists ? (meta?.revision || '') : '');
    const exists = forkPreview ? true : meta?.exists !== false;
    const pending = forkPreview ? false : Boolean(meta?.pending);
    let live = {state: 'idle'};
    let interactions = [];
    let interactionError = '';
    const entry = traceCache.get(conversationId);
    if (entry && entry.revision === traceRevision && entry.mode === mode) {
      live = entry.live || {state: 'idle'};
      traceCache.delete(conversationId);
      traceCache.set(conversationId, entry);
    } else if (exists && !pending) {
      try { live = await readExecutionLiveState(database, conversationId); } catch { live = {state: 'idle'}; }
    }
    if (exists && !pending) {
      try {
        const watch = interactionsWatchFor(conversationId);
        interactions = Array.isArray(watch?.interactions) ? watch.interactions : [];
        interactionError = watch?.error ? String(watch.error) : '';
      } catch (error) {
        interactionError = String(error?.message || error);
      }
    }
    let queue = {turns: [], queueRevision: 0};
    if (exists && !pending) queue = await queueForLive(conversationId, {force: forceQueue});
    const enforcement = readForEnforcement(root);
    const settings = enforcement.ok ? enforcement.settings : {};
    return {
      conversationId,
      exists,
      pending,
      traceRevision,
      live,
      interactions,
      queue,
      ...(interactionError ? {interactionError} : {}),
      mode: meta?.mode || mode,
      settingsVersion: settingsStore.snapshot().version,
      host: hostIdentity(settings || {})
    };
  }

  function queueStreamPending(client, type, payload) {
    const pending = client.pending;
    if (type === 'trace-changed' && pending.has('live')) {
      const live = pending.get('live');
      if (live && typeof live === 'object') pending.set('live', {...live, traceRevision: payload.traceRevision});
    }
    if (type === 'live' && pending.has('trace-changed')) {
      const changed = pending.get('trace-changed');
      if (changed && changed.traceRevision && payload.traceRevision !== changed.traceRevision) {
        pending.set('trace-changed', {conversationId: payload.conversationId, traceRevision: payload.traceRevision});
      }
    }
    pending.delete(type);
    pending.set(type, payload);
    let pendingBytes = 0;
    for (const item of pending.values()) {
      try { pendingBytes += Buffer.byteLength(JSON.stringify(item)); } catch { /* ignore */ }
    }
    const total = pendingBytes + Number(client.res.writableLength || 0);
    if (total > streamBacklogBytes) {
      try { client.res.destroy(); } catch { /* ignore */ }
      cleanupStreamClient(client, 'backlog-limit');
    }
  }

  function sendStreamEvent(client, type, payload, {seqOverride} = {}) {
    if (!client || client.closed) return false;
    const res = client.res;
    if (!res || res.writableEnded || res.destroyed) return false;
    const seq = seqOverride === undefined ? client.seq : seqOverride;
    if (seqOverride === undefined) client.seq += 1;
    let frame;
    try { frame = `event: ${type}\ndata: ${JSON.stringify({seq, ...payload})}\n\n`; } catch { return false; }
    if (client.backpressured) {
      queueStreamPending(client, type, payload);
      return false;
    }
    try {
      const ok = res.write(frame);
      if (ok === false) {
        client.backpressured = true;
        client.backlogSince = now();
        if (!client.drainAttached) {
          client.drainAttached = true;
          res.once('drain', () => {
            client.drainAttached = false;
            client.backpressured = false;
            if (client.backlogTimer) { clearTimeout(client.backlogTimer); client.backlogTimer = null; }
            flushStreamPending(client);
          });
        }
        if (client.backlogTimer) clearTimeout(client.backlogTimer);
        client.backlogTimer = unrefTimer(setTimeout(() => {
          client.backlogTimer = null;
          if (client.closed || !client.backpressured) return;
          try { res.destroy(); } catch { /* ignore */ }
          cleanupStreamClient(client, 'backlog-timeout');
        }, streamBacklogMs));
        if (Number(res.writableLength || 0) > streamBacklogBytes) {
          try { res.destroy(); } catch { /* ignore */ }
          cleanupStreamClient(client, 'backlog-limit');
        }
      }
      return true;
    } catch {
      cleanupStreamClient(client, 'write-error');
      return false;
    }
  }

  function flushStreamPending(client) {
    if (client.closed) return;
    if (!client.pending.size) return;
    const pending = client.pending;
    client.pending = new Map();
    const order = ['trace-changed', 'live', 'settings-changed', 'ping', 'error'];
    for (const type of order) {
      if (!pending.has(type)) continue;
      const payload = pending.get(type);
      pending.delete(type);
      if (type === 'error') {
        sendStreamEvent(client, type, payload);
        try { client.res.end(); } catch { /* ignore */ }
        cleanupStreamClient(client, 'error-event');
        return;
      }
      sendStreamEvent(client, type, payload);
      if (client.closed) return;
      if (client.backpressured) {
        for (const [restType, restPayload] of pending) queueStreamPending(client, restType, restPayload);
        return;
      }
    }
    for (const [type, payload] of pending) {
      sendStreamEvent(client, type, payload);
      if (client.closed || client.backpressured) break;
    }
  }

  function endStreamWithError(client, code, message) {
    if (!client || client.closed) return;
    const seq = client.seq;
    client.seq += 1;
    try {
      if (client.res && !client.res.writableEnded && !client.res.destroyed) {
        client.res.write(`event: error\ndata: ${JSON.stringify({seq, code, message})}\n\n`);
      }
    } catch { /* ignore */ }
    try { client.res?.end(); } catch { /* ignore */ }
    cleanupStreamClient(client, code);
  }

  function pushStreamConversation(conversationId, data, {forceLive = false} = {}) {
    const clients = streamHub.byConversation.get(conversationId);
    if (!clients || !clients.size) return;
    const envelope = {
      exists: Boolean(data.exists),
      pending: Boolean(data.pending),
      traceRevision: data.traceRevision || '',
      live: data.live || {state: 'idle'},
      interactions: Array.isArray(data.interactions) ? data.interactions : [],
      queue: data.queue || {turns: [], queueRevision: 0},
      ...(data.interactionError ? {interactionError: data.interactionError} : {})
    };
    const liveKey = streamEnvelopeKey(envelope);
    streamHub.snapshots.set(conversationId, envelope);
    for (const client of [...clients]) {
      if (client.closed) continue;
      if (envelope.traceRevision !== client.lastTraceRevision) {
        client.lastTraceRevision = envelope.traceRevision;
        sendStreamEvent(client, 'trace-changed', {
          conversationId,
          traceRevision: envelope.traceRevision
        });
        if (client.closed) continue;
      }
      if (forceLive || liveKey !== client.lastLiveKey) {
        client.lastLiveKey = liveKey;
        sendStreamEvent(client, 'live', {conversationId, ...envelope});
      }
    }
  }

  function refreshStreamConversation(conversationId, options = {}) {
    if (!streamHub.byConversation.get(conversationId)?.size) return Promise.resolve();
    const running = streamHub.liveJobs.get(conversationId);
    if (running) {
      streamHub.livePending.add(conversationId);
      return running;
    }
    let job = null;
    job = (async () => {
      try {
        let opts = {...options};
        for (;;) {
          if (!streamHub.byConversation.get(conversationId)?.size) break;
          const data = await readStreamConversation(conversationId, opts);
          if (!streamHub.byConversation.get(conversationId)?.size) break;
          pushStreamConversation(conversationId, data, {forceLive: Boolean(opts.forceLive)});
          if (!streamHub.livePending.has(conversationId)) break;
          streamHub.livePending.delete(conversationId);
          opts = {forceRevision: true, forceQueue: true, forceLive: false};
        }
      } catch (error) {
        logStreamIssue(`refresh:${conversationId}`, `execution stream refresh failed (${conversationId}): ${error?.message || error}`);
      } finally {
        streamHub.livePending.delete(conversationId);
        if (streamHub.liveJobs.get(conversationId) === job) streamHub.liveJobs.delete(conversationId);
      }
    })();
    streamHub.liveJobs.set(conversationId, job);
    return job;
  }

  function scheduleStreamDirty() {
    if (!streamHub.clients.size) return;
    const stamp = now();
    if (!streamHub.dirtyFirstAt) streamHub.dirtyFirstAt = stamp;
    if (streamHub.dirtyTimer) {
      if (stamp - streamHub.dirtyFirstAt >= 1000) return;
      clearTimeout(streamHub.dirtyTimer);
    }
    streamHub.dirtyTimer = unrefTimer(setTimeout(() => {
      streamHub.dirtyTimer = null;
      streamHub.dirtyFirstAt = 0;
      processStreamDirty();
    }, streamWatchDebounce));
  }

  function noteStreamDirty() {
    if (!streamHub.clients.size) return;
    if (streamHub.dirtyRunning) {
      streamHub.dirtyQueued = true;
      return;
    }
    scheduleStreamDirty();
  }

  async function processStreamDirty() {
    if (!streamHub.clients.size) return;
    if (streamHub.dirtyRunning) {
      streamHub.dirtyQueued = true;
      return;
    }
    streamHub.dirtyRunning = true;
    try {
      streamHub.statSig = executionFileSignature(files);
      const ids = [...streamHub.byConversation.keys()];
      let cursor = 0;
      const workers = Array.from({length: Math.min(2, ids.length)}, async () => {
        while (cursor < ids.length) {
          const id = ids[cursor];
          cursor += 1;
          if (!streamHub.byConversation.get(id)?.size) continue;
          await refreshStreamConversation(id, {forceRevision: true, forceQueue: false});
        }
      });
      await Promise.all(workers);
    } catch (error) {
      logStreamIssue('dirty', `execution stream dirty pass failed: ${error?.message || error}`);
    } finally {
      streamHub.dirtyRunning = false;
      if (streamHub.dirtyQueued) {
        streamHub.dirtyQueued = false;
        if (streamHub.clients.size) scheduleStreamDirty();
      }
    }
  }

  function ensureStreamDbWatcher() {
    if (streamHub.dbWatcher) return;
    const dir = path.dirname(database);
    try {
      const watcher = fs.watch(dir, {persistent: false}, (eventType, filename) => {
        const name = filename == null ? '' : String(filename);
        if (name && !streamDbFiles.has(name)) return;
        noteStreamDirty();
      });
      watcher.on('error', (error) => {
        try { watcher.close(); } catch { /* ignore */ }
        if (streamHub.dbWatcher === watcher) streamHub.dbWatcher = null;
        logStreamIssue('watch', `execution stream db watch unavailable, using stat polling: ${error?.message || error}`);
      });
      streamHub.dbWatcher = watcher;
      streamHub.statSig = executionFileSignature(files);
    } catch (error) {
      streamHub.dbWatcher = null;
      logStreamIssue('watch', `execution stream db watch unavailable, using stat polling: ${error?.message || error}`);
    }
  }

  function ensureStreamSubscription(conversationId) {
    if (typeof control.subscribe !== 'function') return;
    if (streamHub.subscriptions.has(conversationId)) return;
    try {
      let subscribing = true;
      const unsubscribe = control.subscribe(conversationId, () => {
        // subscribe() 会同步回调一次当前快照；紧接着的 initializeStreamClient
        // 已完成首帧刷新，这里忽略这次同步回调，避免抢占 forceLive 初始化。
        if (subscribing) return;
        if (!streamHub.byConversation.get(conversationId)?.size) return;
        refreshStreamConversation(conversationId, {forceRevision: false, forceQueue: false});
      });
      subscribing = false;
      streamHub.subscriptions.set(conversationId, {unsubscribe: typeof unsubscribe === 'function' ? unsubscribe : null});
      const parentId = parentConversationFor(conversationId);
      if (parentId) ensureStreamParentSubscription(conversationId, parentId);
    } catch (error) {
      streamHub.subscriptions.set(conversationId, {unsubscribe: null});
      logStreamIssue(`subscribe:${conversationId}`, `execution stream subscribe failed (${conversationId}): ${error?.message || error}`);
    }
  }

  // 子代理会话同时订阅父会话的 interaction 快照：bubble 到父会话的审批出现/消失时刷新子代理页
  function ensureStreamParentSubscription(conversationId, parentId) {
    if (typeof control.subscribe !== 'function' || !parentId) return;
    const sub = streamHub.subscriptions.get(conversationId);
    if (!sub) return;
    if (sub.parentId === parentId && sub.parentSubscribed) return;
    try { sub.parentUnsubscribe?.(); } catch { /* ignore */ }
    sub.parentId = parentId;
    sub.parentSubscribed = true;
    let subscribing = true;
    let unsubscribe = null;
    try {
      unsubscribe = control.subscribe(parentId, () => {
        if (subscribing) return;
        if (!streamHub.byConversation.get(conversationId)?.size) return;
        refreshStreamConversation(conversationId, {forceRevision: false, forceQueue: false});
      });
    } catch (error) {
      sub.parentSubscribed = false;
      logStreamIssue(`subscribe-parent:${conversationId}`, `execution stream parent subscribe failed (${conversationId}): ${error?.message || error}`);
    }
    subscribing = false;
    sub.parentUnsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null;
  }

  function releaseStreamConversation(conversationId) {
    const sub = streamHub.subscriptions.get(conversationId);
    if (sub) {
      try { sub.unsubscribe?.(); } catch { /* ignore */ }
      try { sub.parentUnsubscribe?.(); } catch { /* ignore */ }
      streamHub.subscriptions.delete(conversationId);
    }
    streamHub.snapshots.delete(conversationId);
    streamHub.livePending.delete(conversationId);
    streamHub.queueKick.delete(conversationId);
    streamHub.queueBackoff.delete(conversationId);
  }

  async function refreshStreamQueue(conversationId) {
    if (!streamHub.byConversation.get(conversationId)?.size) return;
    const current = streamHub.snapshots.get(conversationId);
    if (!current || !current.exists || current.pending) return;
    const stamp = now();
    const backoff = streamHub.queueBackoff.get(conversationId);
    if (backoff && stamp < backoff.nextAt) return;
    let queue = null;
    try {
      queue = await queueForLive(conversationId, {force: true});
    } catch (error) {
      queue = {turns: current.queue?.turns || [], queueRevision: current.queue?.queueRevision || 0, error: String(error?.message || error)};
    }
    const nextQueue = {
      turns: Array.isArray(queue?.turns) ? queue.turns : [],
      queueRevision: Number(queue?.queueRevision) || 0,
      ...(queue?.error ? {error: String(queue.error)} : {})
    };
    if (queue?.error) {
      const failures = (backoff?.failures || 0) + 1;
      streamHub.queueBackoff.set(conversationId, {
        failures,
        nextAt: now() + STREAM_QUEUE_BACKOFF_MS[Math.min(failures - 1, STREAM_QUEUE_BACKOFF_MS.length - 1)],
        lastError: nextQueue.error
      });
    } else {
      streamHub.queueBackoff.delete(conversationId);
    }
    let interactions = current.interactions || [];
    let interactionError = current.interactionError || '';
    if (!streamHub.subscriptions.has(conversationId)) {
      try {
        const watch = interactionsWatchFor(conversationId);
        interactions = Array.isArray(watch?.interactions) ? watch.interactions : [];
        interactionError = watch?.error ? String(watch.error) : '';
      } catch (error) {
        interactionError = String(error?.message || error);
      }
    }
    const next = {...current, interactions, queue: nextQueue};
    if (interactionError) next.interactionError = interactionError;
    else delete next.interactionError;
    const keyBefore = streamEnvelopeKey(current);
    const keyAfter = streamEnvelopeKey(next);
    if (keyAfter !== keyBefore) pushStreamConversation(conversationId, next, {forceLive: true});
  }

  async function streamQueueTick() {
    if (!streamHub.clients.size) return;
    const stamp = now();
    const ids = [...streamHub.byConversation.keys()];
    let cursor = 0;
    const workers = Array.from({length: Math.min(2, ids.length)}, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor];
        cursor += 1;
        if (!streamHub.byConversation.get(id)?.size) continue;
        const backoff = streamHub.queueBackoff.get(id);
        if (backoff && stamp < backoff.nextAt) continue;
        try { await refreshStreamQueue(id); } catch (error) {
          logStreamIssue(`queue:${id}`, `execution stream queue refresh failed (${id}): ${error?.message || error}`);
        }
      }
    });
    await Promise.all(workers);
  }

  function kickStreamQueue(conversationId) {
    if (!conversationId || !streamHub.clients.size) return;
    if (!streamHub.byConversation.get(conversationId)?.size) return;
    streamHub.queueBackoff.delete(conversationId);
    streamHub.queueKick.add(conversationId);
    if (streamHub.queueKickTimer) return;
    streamHub.queueKickTimer = unrefTimer(setTimeout(() => {
      streamHub.queueKickTimer = null;
      const ids = [...streamHub.queueKick];
      streamHub.queueKick.clear();
      for (const id of ids) {
        refreshStreamQueue(id).catch((error) => {
          logStreamIssue(`queue:${id}`, `execution stream queue kick failed (${id}): ${error?.message || error}`);
        });
      }
    }, 0));
  }

  function streamStatTick() {
    if (!streamHub.clients.size) return;
    try {
      const sig = executionFileSignature(files);
      if (sig !== streamHub.statSig) {
        streamHub.statSig = sig;
        noteStreamDirty();
      }
    } catch { /* ignore */ }
  }

  // Shared authorization for the SSE handshake and the heartbeat re-check.
  // Keeping one implementation guarantees a stream can never keep a weaker
  // policy than a normal /api/* request.
  function authorizeStreamRequest(req, pre = {}) {
    const enforcement = pre.enforcement || readForEnforcement(root);
    if (!enforcement.ok) return {ok: false, status: 503, reason: 'unavailable'};
    const settings = enforcement.settings || {};
    const armed = Boolean(settings.executionAccessRequired === true
      && (settings.executionAccessKeys || []).some((entry) => entry.enabled === true));
    const access = executionAllowedHosts(ownPort, {
      bindHost: host,
      remoteUrl: settings.executionRemoteUrl || '',
      armed
    });
    const hostHeader = parseHostHeader(req.headers.host);
    if (!hostAllowed(ownPort, access, hostHeader)) return {ok: false, status: 421, reason: 'host'};
    const origin = req.headers.origin;
    if (origin !== undefined && !originAllowed(ownPort, access, origin)) return {ok: false, status: 403, reason: 'origin'};
    if (!tokenMatches(req.headers[TOKEN_HEADER])) return {ok: false, status: 403, reason: 'token'};
    const required = settings.executionAccessRequired === true;
    let localTotp = null;
    const readTotp = pre.totpStore || (() => {
      if (!localTotp) localTotp = readExecutionTotpStore(root);
      return localTotp;
    });
    const keyEntry = required ? findEnabledKey(settings, req.headers[ACCESS_KEY_HEADER]) : null;
    const cookieEntry = required && !keyEntry ? findSessionKey(settings, parseCookies(req.headers.cookie), readTotp) : null;
    const authModeOf = (entry) => (entry && EXECUTION_AUTH_MODES.includes(entry.authMode) ? entry.authMode : 'key');
    const authorized = !required || Boolean(cookieEntry || (keyEntry && authModeOf(keyEntry) === 'key'));
    if (!authorized) return {ok: false, status: 401, reason: 'access'};
    const clientId = authClientId(req, hostHeader, access);
    const isRemoteHost = Boolean(access.remote && hostHeader && hostHeader.hostname === access.remote.hostname);
    const bucketSource = isRemoteHost && !clientId.startsWith('cf:') ? 'remote-unidentified' : clientId;
    const principal = required ? (cookieEntry?.id || keyEntry?.id || 'unknown') : 'open';
    return {
      ok: true,
      required,
      settings,
      access,
      hostHeader,
      clientId,
      bucketSource,
      principal,
      bucketKey: `${principal}|${bucketSource}`,
      mode: readMode(),
      settingsVersion: settingsStore.snapshot().version,
      host: hostIdentity(settings)
    };
  }

  async function streamHeartbeatTick() {
    if (!streamHub.clients.size) return;
    const stamp = now();
    const enforcement = readForEnforcement(root);
    let sharedTotp = null;
    const totpStore = () => {
      if (!sharedTotp) sharedTotp = readExecutionTotpStore(root);
      return sharedTotp;
    };
    for (const client of [...streamHub.clients]) {
      if (client.closed) continue;
      if (stamp - client.createdAt >= streamLifeMs) {
        endStreamWithError(client, 'auth', '连接已到期，请重新连接');
        continue;
      }
      try {
        const auth = authorizeStreamRequest(client.req, {enforcement, totpStore});
        if (!auth.ok) {
          endStreamWithError(client, 'auth', '认证已失效，请重新连接');
          continue;
        }
        if (auth.settingsVersion !== client.lastSettingsVersion) {
          client.lastSettingsVersion = auth.settingsVersion;
          sendStreamEvent(client, 'settings-changed', {settingsVersion: auth.settingsVersion});
          if (client.closed) continue;
        }
        sendStreamEvent(client, 'ping', {
          now: stamp,
          mode: auth.mode,
          settingsVersion: auth.settingsVersion,
          host: auth.host
        });
      } catch (error) {
        logStreamIssue('heartbeat', `execution stream heartbeat failed: ${error?.message || error}`);
        endStreamWithError(client, 'internal', '实时连接校验失败');
      }
    }
  }

  function ensureStreamTimers() {
    if (!streamHub.timers.heartbeat) {
      streamHub.timers.heartbeat = unrefTimer(setInterval(() => {
        streamHeartbeatTick().catch((error) => logStreamIssue('heartbeat', `execution stream heartbeat failed: ${error?.message || error}`));
      }, streamHeartbeatInterval));
    }
    if (!streamHub.timers.queue) {
      streamHub.timers.queue = unrefTimer(setInterval(() => {
        streamQueueTick().catch((error) => logStreamIssue('queue', `execution stream queue tick failed: ${error?.message || error}`));
      }, streamQueueInterval));
    }
    if (!streamHub.timers.stat) {
      streamHub.timers.stat = unrefTimer(setInterval(streamStatTick, streamStatInterval));
    }
    ensureStreamDbWatcher();
  }

  function stopStreamTimers() {
    for (const key of ['heartbeat', 'queue', 'stat']) {
      if (streamHub.timers[key]) {
        clearInterval(streamHub.timers[key]);
        streamHub.timers[key] = null;
      }
    }
    if (streamHub.dirtyTimer) {
      clearTimeout(streamHub.dirtyTimer);
      streamHub.dirtyTimer = null;
    }
    if (streamHub.queueKickTimer) {
      clearTimeout(streamHub.queueKickTimer);
      streamHub.queueKickTimer = null;
    }
    streamHub.dirtyFirstAt = 0;
    streamHub.dirtyQueued = false;
    if (streamHub.dbWatcher) {
      try { streamHub.dbWatcher.close(); } catch { /* ignore */ }
      streamHub.dbWatcher = null;
    }
    streamHub.statSig = '';
  }

  function cleanupStreamClient(client, reason = '') {
    if (!client || client.closed) return;
    client.closed = true;
    client.closedReason = reason;
    if (client.lifeTimer) { clearTimeout(client.lifeTimer); client.lifeTimer = null; }
    if (client.backlogTimer) { clearTimeout(client.backlogTimer); client.backlogTimer = null; }
    if (client.drainTimer) { clearTimeout(client.drainTimer); client.drainTimer = null; }
    try {
      client.res?.removeListener('close', client.onClose);
      client.res?.removeListener('error', client.onClose);
      client.req?.removeListener('error', client.onClose);
      client.req?.removeListener('aborted', client.onClose);
    } catch { /* ignore */ }
    streamHub.clients.delete(client);
    const set = streamHub.byConversation.get(client.conversationId);
    if (set) {
      set.delete(client);
      if (!set.size) {
        streamHub.byConversation.delete(client.conversationId);
        releaseStreamConversation(client.conversationId);
      }
    }
    if (!streamHub.clients.size) stopStreamTimers();
  }

  function createStreamClient({req, res, conversationId, auth, snapshot}) {
    const stamp = now();
    streamHub.clientCounter += 1;
    const client = {
      id: streamHub.clientCounter,
      req,
      res,
      conversationId,
      principal: auth.principal,
      required: auth.required,
      bucketKey: auth.bucketKey,
      createdAt: stamp,
      closed: false,
      seq: 0,
      lastTraceRevision: snapshot.traceRevision || '',
      lastLiveKey: streamEnvelopeKey(snapshot),
      lastSettingsVersion: snapshot.settingsVersion,
      backpressured: false,
      drainAttached: false,
      backlogSince: 0,
      backlogTimer: null,
      drainTimer: null,
      lifeTimer: null,
      pending: new Map(),
      onClose: null
    };
    client.onClose = () => cleanupStreamClient(client, 'client-close');
    res.on('close', client.onClose);
    res.on('error', client.onClose);
    req.on('error', client.onClose);
    req.on('aborted', client.onClose);
    streamHub.clients.add(client);
    let set = streamHub.byConversation.get(conversationId);
    if (!set) {
      set = new Set();
      streamHub.byConversation.set(conversationId, set);
    }
    set.add(client);
    streamHub.snapshots.set(conversationId, {
      exists: Boolean(snapshot.exists),
      pending: Boolean(snapshot.pending),
      traceRevision: snapshot.traceRevision || '',
      live: snapshot.live || {state: 'idle'},
      interactions: snapshot.interactions || [],
      queue: snapshot.queue || {turns: [], queueRevision: 0},
      ...(snapshot.interactionError ? {interactionError: snapshot.interactionError} : {})
    });
    client.lifeTimer = unrefTimer(setTimeout(() => {
      client.lifeTimer = null;
      if (client.closed) return;
      endStreamWithError(client, 'auth', '连接已到期，请重新连接');
    }, streamLifeMs));
    return client;
  }

  function initializeStreamClient(client) {
    if (client.closed) return Promise.resolve();
    ensureStreamTimers();
    ensureStreamSubscription(client.conversationId);
    return refreshStreamConversation(client.conversationId, {
      forceRevision: true,
      forceQueue: true,
      forceLive: true
    });
  }

  function broadcastStreamSettings() {
    if (!streamHub.clients.size) return;
    const version = settingsStore.snapshot().version;
    for (const client of [...streamHub.clients]) {
      if (client.closed) continue;
      client.lastSettingsVersion = version;
      sendStreamEvent(client, 'settings-changed', {settingsVersion: version});
    }
  }

  function closeAllStreams(reason = 'shutdown') {
    for (const client of [...streamHub.clients]) {
      if (!client.closed) {
        try { client.res?.end(); } catch { /* ignore */ }
        cleanupStreamClient(client, reason);
      }
    }
    for (const [conversationId, sub] of [...streamHub.subscriptions]) {
      try { sub.unsubscribe?.(); } catch { /* ignore */ }
      try { sub.parentUnsubscribe?.(); } catch { /* ignore */ }
      streamHub.subscriptions.delete(conversationId);
    }
    streamHub.snapshots.clear();
    streamHub.livePending.clear();
    stopStreamTimers();
  }

  // Registration/timers are per stream hub, but the route itself keeps the
  // traditional JSON error shape for bad requests and quota rejections.
  function handleStreamRequest(req, res, url) {
    const conversationId = String(url.searchParams.get('conversation') || '').trim();
    if (!CONVERSATION_ID.test(conversationId)) {
      return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
    }
    const auth = authorizeStreamRequest(req);
    if (!auth.ok) {
      return sendJson(res, auth.status || 401, {ok: false, code: 'auth', error: '认证已失效，请重新登录'});
    }
    let principalCount = 0;
    let bucketCount = 0;
    for (const client of streamHub.clients) {
      if (auth.required && client.principal === auth.principal) principalCount += 1;
      if (client.bucketKey === auth.bucketKey) bucketCount += 1;
    }
    if (streamHub.clients.size >= streamGlobalLimit
      || bucketCount >= streamPerClientLimit
      || (auth.required && principalCount >= streamPerClientLimit)) {
      res.setHeader('retry-after', '10');
      return sendJson(res, 429, {ok: false, code: 'too_many_streams', error: '实时连接数已达上限'});
    }
    try { req.setTimeout(0); } catch { /* ignore */ }
    try { req.socket?.setTimeout?.(0); } catch { /* ignore */ }
    const snapshot = streamSnapshotNow(conversationId, auth);
    const client = createStreamClient({req, res, conversationId, auth, snapshot});
    try {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
      });
      res.flushHeaders?.();
    } catch (error) {
      cleanupStreamClient(client, 'headers-error');
      throw error;
    }
    const stamp = now();
    sendStreamEvent(client, 'hello', {
      ok: true,
      conversationId,
      exists: Boolean(snapshot.exists),
      pending: Boolean(snapshot.pending),
      traceRevision: snapshot.traceRevision || '',
      live: snapshot.live || {state: 'idle'},
      interactions: snapshot.interactions || [],
      queue: snapshot.queue || {turns: [], queueRevision: 0},
      ...(snapshot.interactionError ? {interactionError: snapshot.interactionError} : {}),
      mode: snapshot.mode,
      settingsVersion: snapshot.settingsVersion,
      host: snapshot.host,
      now: stamp
    }, {seqOverride: 0});
    client.seq = 1;
    if (!client.closed) {
      initializeStreamClient(client).catch((error) => {
        logStreamIssue(`init:${conversationId}`, `execution stream init failed (${conversationId}): ${error?.message || error}`);
      });
    }
    return undefined;
  }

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

  const assetStamp = (file) => {
    try {
      const info = fs.statSync(path.join(here, file));
      return `${version}-${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}`;
    } catch {
      return version;
    }
  };

  const pageHtml = (theme = 'light', xiaomi = false) => {
    const colors = PWA_THEME[theme] || PWA_THEME.light;
    const shell = xiaomi ? '&shell=xiaomi' : '';
    let html = fs.readFileSync(path.join(here, 'execution.html'), 'utf8')
      .replace('href="/manifest.webmanifest"', `href="/manifest.webmanifest?v=${encodeURIComponent(version)}&theme=${theme}${shell}"`)
      // 版本+文件指纹查询串避免浏览器/Cloudflare 对 JS/CSS 的 4 小时强缓存挡住更新
      .replace('href="execution.css"', `href="/execution.css?v=${encodeURIComponent(assetStamp('execution.css'))}"`)
      .replace('src="execution-ui.js"', `src="/execution-ui.js?v=${encodeURIComponent(assetStamp('execution-ui.js'))}"`);
    if (xiaomi && theme !== 'dark') {
      // 小米外壳会把浅色 theme-color 压暗成灰色：浅色不声明主题色，交给外壳默认浅灰底兜底（与首页同色）。
      return html
        .replace(/<meta name="theme-color" content="#F5F5F5">\r?\n?/, '')
        .replace(/<meta name="android-navigation-bar-color" content="#F5F5F5">\r?\n?/, '');
    }
    return html
      .replace('<meta name="theme-color" content="#F5F5F5">', `<meta name="theme-color" content="${colors.themeColor}">`)
      .replace('<meta name="android-navigation-bar-color" content="#F5F5F5">', `<meta name="android-navigation-bar-color" content="${colors.navColor}">`);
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

  // ---------- workspace panel helpers (git routes + file tree) ----------
  // The existing auth flow only throttles failed logins; the new workspace
  // routes add a simple per-client sliding window (writes 60/min, reads 180/min)
  // so a phone stuck in a retry loop cannot spawn unbounded git processes.
  const WORKSPACE_WRITE_RATE_LIMIT = Math.max(1, Number(workspaceRateLimits?.write) || 60);
  const WORKSPACE_READ_RATE_LIMIT = Math.max(1, Number(workspaceRateLimits?.read) || 180);
  // Model-backed helpers get their own bucket so a burst of AI calls never
  // consumes the git read/write budget (and vice versa).
  const WORKSPACE_AI_RATE_LIMIT = Math.max(1, Number(workspaceRateLimits?.ai) || 20);
  const WORKSPACE_RATE_WINDOW_MS = 60 * 1000;
  const workspaceRateBuckets = new Map();

  function rateLimitAllow(kind, client) {
    const limit = kind === 'ai' ? WORKSPACE_AI_RATE_LIMIT : (kind === 'write' ? WORKSPACE_WRITE_RATE_LIMIT : WORKSPACE_READ_RATE_LIMIT);
    const key = `${kind}:${client || 'unknown'}`;
    const stamp = now();
    const list = (workspaceRateBuckets.get(key) || []).filter((at) => stamp - at < WORKSPACE_RATE_WINDOW_MS);
    if (list.length >= limit) {
      workspaceRateBuckets.set(key, list);
      return {ok: false, retryAfter: Math.max(1, Math.ceil((WORKSPACE_RATE_WINDOW_MS - (stamp - list[0])) / 1000))};
    }
    list.push(stamp);
    workspaceRateBuckets.set(key, list);
    if (workspaceRateBuckets.size > 2000) {
      for (const [bucketKey, stamps] of workspaceRateBuckets) {
        if (workspaceRateBuckets.size <= 1000) break;
        if (!stamps.length || stamp - stamps[stamps.length - 1] >= WORKSPACE_RATE_WINDOW_MS) workspaceRateBuckets.delete(bucketKey);
      }
    }
    return {ok: true};
  }

  function enforceWorkspaceRate(res, kind, req, hostHeader, access) {
    const verdict = rateLimitAllow(kind, authClientId(req, hostHeader, access));
    if (verdict.ok) return true;
    res.setHeader('retry-after', String(verdict.retryAfter));
    sendJson(res, 429, {ok: false, code: 'rate_limited', error: '请求过于频繁，请稍后再试'});
    return false;
  }

  function workspaceRouteError(message, statusCode, code) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    return error;
  }

  // Resolves a conversation's workspace from server-side sources only (never
  // from a client-supplied path):
  //   1. bridge.db first user prompt (`<user_info>` Workspace Path)
  //   2. fork preview record (`execution-forks.json`, incl. its parent chain) —
  //      forks listed in the overview before their first message lands in DB
  //   3. Agent Host `sessionState` — pending / not-yet-flushed sessions
  const CONVERSATION_WORKSPACE_CACHE_MS = 30 * 1000;
  const conversationWorkspaceCache = new Map();
  // 项目使用指南内存缓存：workspace → {at, guide}（30 分钟，可 refresh 强制重算）
  const PROJECT_GUIDE_CACHE_MS = 30 * 60 * 1000;
  const projectGuideCache = new Map();

  async function resolveConversationWorkspace(conversationId, seen = new Set()) {
    const id = String(conversationId || '').trim();
    if (!CONVERSATION_ID.test(id) || seen.has(id)) return '';
    seen.add(id);
    let workspace = '';
    try { workspace = await readExecutionWorkspace(database, id); } catch { workspace = ''; }
    if (workspace) return workspace;
    const preview = forkPreviewFor(id);
    if (preview) {
      workspace = cleanWorkspace(String(preview.workspace || '')).trim();
      if (workspace) return workspace;
      if (preview.parentId) {
        workspace = await resolveConversationWorkspace(preview.parentId, seen);
        if (workspace) return workspace;
      }
    }
    const cached = conversationWorkspaceCache.get(id);
    if (cached && now() - cached.at < CONVERSATION_WORKSPACE_CACHE_MS) return cached.workspace;
    if (typeof control.sessionState === 'function'
      && (typeof control.available !== 'function' || control.available())) {
      try {
        const state = await control.sessionState({sessionId: id});
        workspace = cleanWorkspace(String(state?.workspace || '')).trim();
        if (workspace) {
          conversationWorkspaceCache.set(id, {at: now(), workspace});
          if (conversationWorkspaceCache.size > 200) {
            for (const [key, item] of conversationWorkspaceCache) {
              if (conversationWorkspaceCache.size <= 100) break;
              if (now() - item.at >= CONVERSATION_WORKSPACE_CACHE_MS) conversationWorkspaceCache.delete(key);
            }
          }
          return workspace;
        }
      } catch { /* Agent Host unavailable or session unknown */ }
    }
    return '';
  }

  async function resolveGitWorkspace(conversation) {
    const id = String(conversation || '').trim();
    if (!CONVERSATION_ID.test(id)) throw workspaceRouteError('会话 ID 无效', 400, 'invalid_request');
    const workspace = await resolveConversationWorkspace(id);
    if (!workspace) throw workspaceRouteError('未找到会话工作区', 404, 'workspace_not_found');
    try {
      const real = fs.realpathSync(workspace);
      if (!fs.statSync(real).isDirectory()) throw new Error('not a directory');
      return real;
    } catch {
      throw workspaceRouteError('工作区目录不存在', 404, 'workspace_not_found');
    }
  }

  async function sendGitRouteError(res, error, workspace = '') {
    const statusCode = Number(error?.statusCode) || 500;
    const payload = {ok: false, error: String(error?.message || error)};
    if (typeof error?.code === 'string' && error.code) payload.code = error.code;
    if (workspace && statusCode >= 409) {
      try { payload.status = await git.status(workspace); } catch { /* best effort */ }
    }
    return sendJson(res, statusCode, payload);
  }

  // Custom prompts saved from the console (bridge-settings.json). Empty means
  // "use the built-in default" (lib/ai-assist.js). A damaged file falls back
  // to the defaults instead of failing the AI route.
  function aiAssistPrompts() {
    try {
      const value = readBridgeSettings(root)?.aiAssist;
      return {
        promptOptimize: typeof value?.promptOptimize === 'string' ? value.promptOptimize : '',
        commitMessage: typeof value?.commitMessage === 'string' ? value.commitMessage : ''
      };
    } catch {
      return {promptOptimize: '', commitMessage: ''};
    }
  }

  // Abort the upstream model call as soon as the client disconnects (button
  // cancel or a dropped network); a finished response keeps writableEnded true.
  function aiRouteAbort(res) {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    return controller;
  }

  // Context for the prompt optimizer: workspace state + global User Rules +
  // project Cursor Rules, resolved from the conversation (server-side paths
  // only). Best effort — an unavailable workspace/repo simply yields no context.
  async function workspaceContextFor(workspace, draft = '') {
    if (!workspace) return '';
    try {
      let root = workspace;
      try { root = (await git.resolveRepo(workspace)).repoRoot || workspace; } catch { /* not a git repo */ }
      let status = null;
      try { status = await git.status(workspace); } catch { status = null; }
      let commits = [];
      try { commits = (await git.log(workspace, {limit: 6}))?.commits || []; } catch { commits = []; }
      return buildWorkspaceContext({workspace, root, home: homeDir, draft, status, commits});
    } catch {
      return '';
    }
  }

  async function promptOptimizeContextFor(conversation, draft) {
    const id = String(conversation || '').trim();
    if (!id || !CONVERSATION_ID.test(id)) return '';
    try {
      const workspace = await resolveConversationWorkspace(id);
      if (!workspace) return '';
      return await workspaceContextFor(workspace, draft);
    } catch {
      return '';
    }
  }

  function sendAiRouteError(res, error) {
    if (res.writableEnded) return;
    const status = Number(error?.statusCode) || 502;
    const payload = {ok: false, code: typeof error?.code === 'string' && error.code ? error.code : 'ai_failed', error: String(error?.message || error)};
    return sendJson(res, status, payload);
  }

  // 会话总结 / 交接：从 trace steps 抽 user / assistant 文本（跳过工具输出与思考），
  // 超长时保留前段 + 最近一段，避免上下文爆掉。
  const SUMMARY_TRANSCRIPT_MAX = 24000;
  const SUMMARY_TRANSCRIPT_HEAD = 8000;

  function transcriptFromSteps(steps) {
    const blocks = [];
    for (const step of Array.isArray(steps) ? steps : []) {
      if (!step) continue;
      const kind = step.kind === 'user' ? 'user' : (step.kind === 'round' ? 'assistant' : '');
      if (!kind) continue;
      const text = String(step.text?.text || '').trim();
      if (!text) continue;
      blocks.push(`[${kind}]\n${text}`);
    }
    return blocks.join('\n\n');
  }

  function clipSummaryTranscript(text, max = SUMMARY_TRANSCRIPT_MAX) {
    const value = String(text || '');
    if (value.length <= max) return value;
    const head = Math.min(SUMMARY_TRANSCRIPT_HEAD, Math.max(0, max - 100));
    const tail = Math.max(0, max - head - 30);
    return `${value.slice(0, head)}\n\n...[中间部分已省略]...\n\n${value.slice(value.length - tail)}`;
  }

  async function sessionStepsFor(conversation) {
    let steps = [];
    try {
      const result = await ensureTraceEntry(conversation);
      const entry = result?.entry || null;
      steps = entry?.trace?.steps || entry?.light?.steps || [];
    } catch { steps = []; }
    if (!steps.length) {
      try {
        const preview = await readForkPreviewTrace(conversation);
        steps = preview?.light?.steps || [];
      } catch { steps = []; }
    }
    if (!steps.length) {
      try {
        const trace = await readExecutionTrace(database, {conversationId: conversation});
        steps = trace?.steps || [];
      } catch { steps = []; }
    }
    return steps;
  }

  async function sessionTranscriptFor(conversation) {
    const steps = await sessionStepsFor(conversation);
    return clipSummaryTranscript(transcriptFromSteps(steps));
  }

  // 最近一两轮 user / assistant 文本（下轮输入预测用）：从末尾向前取，总长 ≤ max。
  function recentTranscriptFromSteps(steps, max = 4000) {
    const blocks = [];
    for (const step of Array.isArray(steps) ? steps : []) {
      if (!step) continue;
      const kind = step.kind === 'user' ? 'user' : (step.kind === 'round' ? 'assistant' : '');
      if (!kind) continue;
      const text = String(step.text?.text || '').trim();
      if (!text) continue;
      blocks.push(`[${kind}]\n${text}`);
    }
    let out = '';
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const next = out ? `${blocks[i]}\n\n${out}` : blocks[i];
      if (next.length > max) break;
      out = next;
      if (blocks.length - i >= 4) break;
    }
    return out;
  }

  // ---------- 记忆卡（㉒-2）：ui settings memories 中 enabled 且作用域命中的条目 ----------
  // 作用域：global（所有工作区）或 workspace（仅指定工作区路径）；注入顺序 global → workspace。
  function activeMemoriesFor(workspace) {
    let list = [];
    try {
      const value = settingsStore.snapshot().settings?.memories;
      if (Array.isArray(value)) list = value;
    } catch { list = []; }
    const target = cleanWorkspace(String(workspace || '').trim());
    const global = [];
    const scoped = [];
    for (const item of list) {
      if (!item || item.enabled === false || !String(item.text || '').trim()) continue;
      if (item.scope === 'workspace') {
        if (target && cleanWorkspace(String(item.workspace || '').trim()) === target) scoped.push(item);
      } else {
        global.push(item);
      }
    }
    return [...global, ...scoped];
  }

  // 记忆卡注入文本：拼成 extraContext 片段（总量 ≤ 4000 字符）。
  function memoryExtraContextFor(workspace) {
    const list = activeMemoriesFor(workspace);
    if (!list.length) return '';
    const lines = [];
    let used = 0;
    for (const item of list) {
      const line = `[记忆] ${String(item.text || '').trim()}`;
      if (used + line.length > 4000) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }

  // ---------- 会话 @ 引用（⑮-6）：被引用会话的最近对话截断后拼进 extraContext ----------
  // 最多 3 个引用、每个最近 ≤ 2000 字符、总量 ≤ 6000 字符；排除当前会话本身。
  async function conversationRefsExtraContext(rawRefs, {exclude = ''} = {}) {
    const ids = [];
    for (const raw of Array.isArray(rawRefs) ? rawRefs : []) {
      const id = String(raw || '').trim();
      if (!id || !CONVERSATION_ID.test(id) || id === exclude || ids.includes(id)) continue;
      ids.push(id);
      if (ids.length >= 3) break;
    }
    if (!ids.length) return '';
    const blocks = [];
    for (const id of ids) {
      try {
        const steps = await sessionStepsFor(id);
        const transcript = recentTranscriptFromSteps(steps, 2000);
        if (!transcript) continue;
        let title = '';
        for (let i = 0; i < steps.length; i += 1) {
          const text = String(steps[i]?.kind === 'user' ? (steps[i]?.text?.text || '') : '').trim();
          if (text) { title = text.replace(/\s+/g, ' ').slice(0, 60); break; }
        }
        blocks.push(`[引用会话${title ? `：${title}` : ''}]\n${transcript}`);
      } catch { /* 单条引用失败忽略 */ }
    }
    if (!blocks.length) return '';
    const text = blocks.join('\n\n');
    return text.length > 6000 ? `${text.slice(0, 6000)}\n...[引用内容已截断]` : text;
  }

  function stepDurationMs(step) {
    const llmMs = Number(step?.llm?.durationMs);
    if (Number.isFinite(llmMs) && llmMs > 0) return llmMs;
    const at = Number(step?.at) || 0;
    const updated = Number(step?.updatedAt) || at;
    return Math.max(0, updated - at);
  }

  // 会话复盘（㉒-6）的机器统计：轮数、时长、慢步、失败/重试工具与错误摘录。
  function retroFactsFromSteps(steps) {
    const list = Array.isArray(steps) ? steps : [];
    const users = list.filter((step) => step?.kind === 'user').length;
    const rounds = list.filter((step) => step?.kind === 'round');
    const stamps = list.map((step) => Number(step?.at) || 0).filter((value) => value > 0);
    const endStamps = list.map((step) => Number(step?.updatedAt || step?.at) || 0).filter((value) => value > 0);
    const firstAt = stamps.length ? Math.min(...stamps) : 0;
    const lastAt = endStamps.length ? Math.max(...endStamps) : 0;
    const totalMs = firstAt && lastAt > firstAt ? lastAt - firstAt : 0;
    const fmtMs = (ms) => (ms >= 60000 ? `${Math.round(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s` : `${(ms / 1000).toFixed(1)}s`);
    const slowRounds = rounds
      .map((step) => ({ms: stepDurationMs(step), ttftMs: Number(step.llm?.ttftMs) || 0, model: String(step.llm?.model || '')}))
      .filter((item) => item.ms > 0)
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 5);
    const calls = [];
    for (const step of rounds) {
      for (const call of step.calls || []) {
        calls.push({
          name: String(call?.name || ''),
          status: String(call?.status || ''),
          isError: Boolean(call?.result?.isError),
          ms: Number(call?.durationMs) || 0,
          text: String(call?.result?.text || '')
        });
      }
    }
    const failedCalls = calls.filter((call) => call.isError || /error|fail|denied|cancel/i.test(call.status));
    const failedNames = [...new Set(failedCalls.map((call) => call.name).filter(Boolean))].slice(0, 6);
    const repeatCounts = new Map();
    for (const call of calls) repeatCounts.set(call.name, (repeatCounts.get(call.name) || 0) + 1);
    const repeated = [...repeatCounts.entries()].filter(([name, count]) => name && count >= 3)
      .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, count]) => `${name}×${count}`);
    const slowCalls = calls.filter((call) => call.ms > 0).sort((a, b) => b.ms - a.ms).slice(0, 5);
    const errors = [];
    for (const step of rounds) {
      const err = String(step.llm?.error || '').trim();
      if (err) errors.push(err);
      for (const call of step.calls || []) {
        if (call?.result?.isError) {
          const text = String(call.result.text || '').trim();
          if (text) errors.push(text);
        }
      }
      if (errors.length >= 3) break;
    }
    return [
      `用户消息轮数: ${users}`,
      `模型回合数: ${rounds.length}`,
      `总时长: ${totalMs ? fmtMs(totalMs) : '未知'}`,
      `工具调用总数: ${calls.length}`,
      `失败或异常的调用: ${failedCalls.length}${failedCalls.length ? `（${failedNames.join('、')}）` : ''}`,
      `重复调用 (≥3 次): ${repeated.length ? repeated.join(', ') : '无'}`,
      `最慢模型回合: ${slowRounds.length ? slowRounds.map((item) => `${fmtMs(item.ms)}${item.ttftMs ? `(TTFT ${fmtMs(item.ttftMs)})` : ''}${item.model ? ` ${item.model}` : ''}`).join('; ') : '无数据'}`,
      `最慢工具调用: ${slowCalls.length ? slowCalls.map((call) => `${call.name} ${fmtMs(call.ms)}`).join('; ') : '无数据'}`,
      `错误摘录: ${errors.length ? errors.map((item) => item.replace(/\s+/g, ' ').slice(0, 200)).join(' | ') : '无'}`
    ].join('\n');
  }

  // ---------- .cursor 写接口（⑧-6 命令/技能管理、⑩-1 沉淀 Rule/命令共用） ----------
  const CURSOR_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
  const CURSOR_FILE_CONTENT_LIMIT = 64 * 1024;

  function normalizeCursorArea(value) {
    return value === 'rules' || value === 'commands' ? value : '';
  }

  // 作用域：workspace（当前项目 .cursor/…）或 user（用户全局 ~/.cursor/…）。
  function normalizeCursorScope(value) {
    return value === 'user' ? 'user' : 'workspace';
  }

  function cursorFileTarget(workspace, area, name, {scope = 'workspace', home = homeDir} = {}) {
    const safeName = String(name || '').trim();
    if (!CURSOR_FILE_NAME_RE.test(safeName) || safeName.includes('..')) {
      throw workspaceRouteError('名称无效：仅支持字母、数字、点、下划线和连字符', 400, 'invalid_request');
    }
    const userScope = scope === 'user';
    const base = userScope ? path.resolve(String(home || '')) : path.resolve(String(workspace || ''));
    if (!userScope && !workspace) throw workspaceRouteError('请选择工作区', 400, 'invalid_request');
    if (userScope && !String(home || '')) throw workspaceRouteError('无法定位用户主目录', 400, 'invalid_request');
    const dir = path.join(base, '.cursor', area);
    const ext = area === 'rules' ? '.mdc' : '.md';
    const file = path.join(dir, `${safeName}${ext}`);
    const rel = path.relative(base, path.resolve(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw workspaceRouteError('文件路径无效', 400, 'invalid_request');
    }
    return {name: safeName, dir, file, ext, scope: userScope ? 'user' : 'workspace'};
  }

  // 工作区解析：会话优先（服务端来源）；无会话时允许显式绝对路径目录（已认证页面）。
  async function resolveCommandWorkspace({conversation = '', workspace: explicit = ''} = {}) {
    const id = String(conversation || '').trim();
    if (id) {
      if (!CONVERSATION_ID.test(id)) throw workspaceRouteError('会话 ID 无效', 400, 'invalid_request');
      const workspace = await resolveConversationWorkspace(id);
      if (!workspace) throw workspaceRouteError('未找到会话工作区', 404, 'workspace_not_found');
      return workspace;
    }
    const raw = String(explicit || '').trim();
    if (!raw || !path.isAbsolute(raw) || raw.length > 1024) throw workspaceRouteError('请选择工作区', 400, 'invalid_request');
    try {
      const real = fs.realpathSync(raw);
      if (!fs.statSync(real).isDirectory()) throw new Error('not a directory');
      return real;
    } catch {
      throw workspaceRouteError('工作区目录不存在', 404, 'workspace_not_found');
    }
  }

  async function readWorkspaceJsonBody(req) {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') throw workspaceRouteError('请求格式无效：需要 application/json', 415, 'unsupported_media_type');
    try {
      return await readJsonBody(req);
    } catch (error) {
      // readJsonBody 抛普通 Error（非法 JSON / 非对象 JSON / 过大）→ 统一 400 invalid_request，避免落到 500
      throw workspaceRouteError(String(error?.message || '请求格式无效'), 400, 'invalid_request');
    }
  }

  // 导出文件保存（长图 / Markdown）：文件名白名单（无路径分隔符），扩展名按类型强制；
  // 目标目录必须已存在的绝对路径目录；重名自动追加 -1/-2…，不覆盖已有文件。
  const EXPORT_IMAGE_MAX_BASE64 = 30 * 1024 * 1024;
  const EXPORT_MARKDOWN_MAX_CHARS = 2 * 1024 * 1024;
  const EXPORT_SAVE_BODY_LIMIT = 24 * 1024 * 1024;

  function exportSaveTarget(dir, rawName, kind) {
    const ext = kind === 'image' ? '.png' : '.md';
    let base = path.basename(String(rawName || '').trim());
    base = base.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (base.toLowerCase().endsWith(ext)) base = base.slice(0, -ext.length).trim();
    if (!base) base = kind === 'image' ? 'export' : 'conversation';
    let file = path.join(dir, `${base}${ext}`);
    for (let i = 1; i < 200 && fs.existsSync(file); i += 1) {
      file = path.join(dir, `${base}-${i}${ext}`);
    }
    const rel = path.relative(dir, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw workspaceRouteError('文件名无效', 400, 'invalid_request');
    }
    return file;
  }

  // ---------- 消息内 URL 链接预览（⑬-1）：服务端抓取（SSRF 防护）→ og/title/description/favicon ----------
  const LINK_PREVIEW_TIMEOUT_MS = 4500;
  const LINK_PREVIEW_MAX_BYTES = 512 * 1024;
  const LINK_PREVIEW_MAX_REDIRECTS = 3;
  const LINK_PREVIEW_CACHE_LIMIT = 200;
  const LINK_PREVIEW_CACHE_TTL_MS = 60 * 60 * 1000;
  const LINK_PREVIEW_FAIL_TTL_MS = 10 * 60 * 1000;
  const LINK_PREVIEW_FAVICON_MAX_BYTES = 96 * 1024;
  const linkPreviewCache = new Map();

  // 私网 / 环回 / 链路本地 / 保留地址判定（IPv4 + IPv6，含 IPv4-mapped）。
  function linkPreviewPrivateIp(raw) {
    const value = String(raw || '').toLowerCase().replace(/^\[|\]$/g, '');
    const family = isIP(value);
    if (family === 4) {
      const parts = value.split('.').map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
      const [a, b, c] = parts;
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
      if (a === 198 && (b === 18 || b === 19)) return true;
      if (a === 198 && b === 51 && c === 100) return true;
      if (a === 203 && b === 0 && c === 113) return true;
      if (a >= 224) return true;
      return false;
    }
    if (family === 6) {
      if (value === '::' || value === '::1') return true;
      if (value.startsWith('fc') || value.startsWith('fd')) return true;
      if (/^fe[89ab]/.test(value)) return true;
      if (value.startsWith('ff')) return true;
      const mapped = /^::ffff:(.+)$/.exec(value);
      if (mapped) return linkPreviewPrivateIp(mapped[1]);
      return false;
    }
    return true;
  }

  async function linkPreviewResolveHost(hostname) {
    const name = String(hostname || '').replace(/^\[|\]$/g, '').trim().toLowerCase();
    if (!name) return null;
    const literal = isIP(name);
    if (literal) return linkPreviewPrivateIp(name) ? null : {address: name, family: literal};
    let list = [];
    try { list = await dns.promises.lookup(name, {all: true, verbatim: true}); } catch { return null; }
    if (!list.length) return null;
    // 任一解析结果为私网 / 环回 / 保留地址即拒绝整个域名（防混合解析绕过）
    if (list.some((item) => !item?.address || linkPreviewPrivateIp(item.address))) return null;
    const first = list[0];
    return {address: first.address, family: first.family === 6 ? 6 : 4};
  }

  // 单次 GET 抓取：自定义 lookup 固定到已校验 IP（防 DNS rebinding），逐跳校验重定向。
  function linkPreviewFetch(targetUrl, {
    deadline,
    accept = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    maxBytes = LINK_PREVIEW_MAX_BYTES,
    redirects = LINK_PREVIEW_MAX_REDIRECTS
  } = {}) {
    return new Promise((resolve, reject) => {
      const attempt = (url, left) => {
        if (url.protocol !== 'http:' && url.protocol !== 'https:') { reject(new Error('bad_protocol')); return; }
        if (url.username || url.password) { reject(new Error('bad_url')); return; }
        linkPreviewResolveHost(url.hostname).then((resolved) => {
          if (!resolved) { reject(new Error('blocked_host')); return; }
          const remaining = deadline - now();
          if (remaining <= 0) { reject(new Error('timeout')); return; }
          const isHttps = url.protocol === 'https:';
          const transport = isHttps ? https : http;
          const req = transport.request({
            protocol: url.protocol,
            hostname: url.hostname.replace(/^\[|\]$/g, ''),
            port: url.port || (isHttps ? 443 : 80),
            path: `${url.pathname}${url.search}`,
            method: 'GET',
            headers: {
              accept,
              'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6',
              'user-agent': 'Mozilla/5.0 (compatible; MagpieBridgeLinkPreview/1.0)'
            },
            lookup: (_hostname, options, callback) => {
              if (typeof options === 'function') { callback = options; options = {}; }
              if (options && options.all) callback(null, [{address: resolved.address, family: resolved.family}]);
              else callback(null, resolved.address, resolved.family);
            }
          }, (response) => {
            const status = Number(response.statusCode) || 0;
            if (status >= 300 && status < 400 && response.headers.location && left > 0) {
              try {
                const next = new URL(response.headers.location, url);
                response.resume();
                attempt(next, left - 1);
                return;
              } catch { /* fall through: treat as final response */ }
            }
            const chunks = [];
            let size = 0;
            const finish = () => resolve({
              status,
              contentType: String(response.headers['content-type'] || ''),
              finalUrl: url.toString(),
              body: Buffer.concat(chunks)
            });
            response.on('data', (chunk) => {
              const room = maxBytes - size;
              if (room <= 0) { try { response.destroy(); } catch { /* ignore */ } return; }
              chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
              size += Math.min(chunk.length, room);
              if (chunk.length > room) { try { response.destroy(); } catch { /* ignore */ } }
            });
            response.on('close', finish);
            response.on('error', finish);
          });
          req.on('error', (error) => reject(error));
          req.setTimeout(Math.max(200, remaining), () => { try { req.destroy(new Error('timeout')); } catch { /* ignore */ } });
          req.end();
        }).catch((error) => reject(error));
      };
      let initial;
      try { initial = new URL(targetUrl); } catch { reject(new Error('bad_url')); return; }
      attempt(initial, redirects);
    });
  }

  function linkPreviewDecodeEntities(text) {
    return String(text || '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; } })
      .replace(/&#(\d+);/g, (_, dec) => { try { return String.fromCodePoint(Number(dec)); } catch { return ''; } });
  }

  function linkPreviewParseHtml(html, baseUrl) {
    const source = String(html || '');
    const metas = new Map();
    for (const match of source.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = match[0];
      const attr = (name) => {
        const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
        return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
      };
      const key = (attr('property') || attr('name') || '').trim().toLowerCase();
      const value = attr('content').replace(/\s+/g, ' ').trim();
      if (key && value && !metas.has(key)) metas.set(key, value);
    }
    const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source);
    const clean = (value, cap) => linkPreviewDecodeEntities(String(value || '').replace(/\s+/g, ' ').trim()).slice(0, cap);
    const title = clean(metas.get('og:title') || metas.get('twitter:title') || (titleTag ? titleTag[1] : ''), 140);
    const description = clean(metas.get('og:description') || metas.get('twitter:description') || metas.get('description') || '', 260);
    const siteName = clean(metas.get('og:site_name') || metas.get('application-name') || '', 60);
    let faviconUrl = '';
    for (const match of source.matchAll(/<link\b[^>]*>/gi)) {
      const tag = match[0];
      const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      const relValue = String(rel ? (rel[1] ?? rel[2] ?? rel[3] ?? '') : '').toLowerCase();
      const hrefValue = String(href ? (href[1] ?? href[2] ?? href[3] ?? '') : '').trim();
      if (!hrefValue || !/(^|\s)icon(\s|$)|shortcut icon/.test(relValue)) continue;
      try { faviconUrl = new URL(linkPreviewDecodeEntities(hrefValue), baseUrl).toString(); } catch { faviconUrl = ''; }
      if (faviconUrl) break;
    }
    if (!faviconUrl) {
      try { faviconUrl = new URL('/favicon.ico', baseUrl).toString(); } catch { faviconUrl = ''; }
    }
    return {title, description, siteName, faviconUrl};
  }

  async function linkPreviewFor(rawUrl) {
    const key = String(rawUrl || '').trim().slice(0, 2048);
    const hit = linkPreviewCache.get(key);
    if (hit && now() - hit.at < (hit.result?.ok ? LINK_PREVIEW_CACHE_TTL_MS : LINK_PREVIEW_FAIL_TTL_MS)) {
      linkPreviewCache.delete(key);
      linkPreviewCache.set(key, hit);
      return hit.result;
    }
    let result = {ok: false, code: 'preview_failed'};
    try {
      const page = await linkPreviewFetch(key, {deadline: now() + LINK_PREVIEW_TIMEOUT_MS});
      if (page.status >= 200 && page.status < 300 && /text\/html|application\/xhtml/i.test(page.contentType)) {
        const parsed = linkPreviewParseHtml(page.body.toString('utf8'), page.finalUrl);
        let favicon = '';
        if (parsed.faviconUrl) {
          try {
            const icon = await linkPreviewFetch(parsed.faviconUrl, {
              deadline: now() + 2500,
              accept: 'image/*,*/*;q=0.5',
              maxBytes: LINK_PREVIEW_FAVICON_MAX_BYTES,
              redirects: 2
            });
            if (icon.status >= 200 && icon.status < 300 && /^image\//i.test(icon.contentType) && icon.body.length) {
              favicon = `data:${icon.contentType.split(';')[0].trim()};base64,${icon.body.toString('base64')}`;
            }
          } catch { /* favicon is optional */ }
        }
        let domain = '';
        try { domain = new URL(page.finalUrl).hostname; } catch { domain = ''; }
        if (parsed.title || parsed.description || parsed.siteName) {
          result = {
            ok: true,
            preview: {
              url: page.finalUrl,
              domain,
              title: parsed.title,
              description: parsed.description,
              siteName: parsed.siteName,
              favicon
            }
          };
        }
      }
    } catch { /* keep failed result */ }
    linkPreviewCache.delete(key);
    linkPreviewCache.set(key, {at: now(), result});
    while (linkPreviewCache.size > LINK_PREVIEW_CACHE_LIMIT) {
      const oldest = linkPreviewCache.keys().next().value;
      if (oldest === undefined) break;
      linkPreviewCache.delete(oldest);
    }
    return result;
  }

  async function workspaceTreePayload(workspace, dir) {
    const tree = await readWorkspaceTree(workspace, dir);
    if (tree.entries.length) {
      try {
        const ignored = await git.ignored(workspace, tree.entries.map((entry) => entry.path));
        const ignoredSet = new Set(ignored);
        for (const entry of tree.entries) entry.ignored = ignoredSet.has(entry.path);
      } catch {
        for (const entry of tree.entries) entry.ignored = false;
      }
    }
    return tree;
  }

  // ---------------------------------------------------------------------------
  // Bot 模式（M0/M1）：上下文注入包装、会话注解、/api/execution/bots/* 路由
  // 设计：docs/bot-mode/bot-memory-context-design.md §3/§4/§7、docs/bot-mode/bot-mode-e2e-design.md §4.2/§4.3/§4.5
  // ---------------------------------------------------------------------------
  const BOT_JSON_LIMIT = 256 * 1024;
  // 错误对象上的附加字段随 {ok:false, code, error} 一起返回（设计 §7.3：currentHash /
  // duplicate / entry / 上限等），便于前端提示与刷新。
  const BOT_ERROR_EXTRA_FIELDS = Object.freeze([
    'duplicate', 'entry', 'currentHash', 'entryId', 'lines', 'chars', 'lineLimit', 'charLimit',
    'count', 'limit', 'reason', 'detail'
  ]);

  // bot-sessions.json / bots.json 的 mtime+size：映射或 Bot 名变化时让 overview 的
  // memo 失效并刷新 etag（context-state.json 不纳入任何 etag / 缓存签名）。
  function botMappingSignature() {
    const parts = [];
    for (const name of [BOT_SESSIONS_FILE_NAME, BOTS_FILE_NAME]) {
      try {
        const info = fs.statSync(path.join(root, name));
        parts.push(`${name}:${info.size}:${Math.floor(info.mtimeMs)}`);
      } catch {
        parts.push(`${name}:-`);
      }
    }
    return parts.join(',');
  }

  // 会话对象注解（botId / chatId / botName）：只浅拷贝命中的会话，不改源对象。
  function annotateBotSessions(list) {
    if (!Array.isArray(list)) return [];
    if (!botStore || !list.length) return list;
    try {
      return botStore.annotateSessions(list);
    } catch {
      return list;
    }
  }

  function annotateBotProjects(projects) {
    if (!Array.isArray(projects) || !botStore) return projects;
    return projects.map((project) => {
      if (!project || !Array.isArray(project.sessions)) return project;
      return {...project, sessions: annotateBotSessions(project.sessions)};
    });
  }

  // GET /bots/:id/memory 的 inject 窗口（A 档 ≤200 行且 ≤6000 字符，按行拼接计换行）。
  function computeMemoryInjectWindow(raw) {
    const text = String(raw ?? '').replace(/\r\n?/g, '\n');
    const lines = text === '' ? [] : text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const loaded = [];
    let chars = 0;
    for (const line of lines) {
      if (loaded.length >= botContext.MEM_A_LINES) break;
      const next = chars + (loaded.length ? 1 : 0) + line.length;
      if (next > botContext.MEM_A_CHARS) break;
      loaded.push(line);
      chars = next;
    }
    return {lines: loaded.length, chars, truncated: loaded.length < lines.length};
  }

  // 发送前装配 Bot 上下文（不写 context-state）：命中映射且 Bot 模式开启时返回
  // {botId, bot, text, nextCtx}，否则 null（普通会话 / Bot 模式关闭不读不写 state）。
  function prepareBotContextForSession(sessionId, ctx = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || !botStore) return null;
    try {
      const options = ctx && typeof ctx === 'object' ? ctx : {};
      return botStore.contextForSession(sid, {
        kind: options.kind || 'manual',
        trigger: options.trigger,
        ...(options.opts && typeof options.opts === 'object' ? options.opts : {})
      });
    } catch {
      return null;
    }
  }

  // 发送成功后回写 nextCtx（失败不写，下一轮按旧指纹重算）。
  function commitBotContextAfterSend(prepared, sessionId) {
    if (!prepared || !prepared.botId || !prepared.nextCtx) return;
    try {
      botStore.commitContextState(prepared.botId, String(sessionId || '').trim(), prepared.nextCtx);
    } catch { /* 回写失败不影响发送结果 */ }
  }

  // sendUserMessage 统一包装：注入 botContext 并在成功后提交指纹（设计 §3.8）。
  async function sendBotAwareUserMessage(sendArgs, ctx = {}) {
    const sid = String(sendArgs?.sessionId || '').trim();
    const prepared = prepareBotContextForSession(sid, ctx);
    const payload = {...sendArgs};
    if (prepared?.text) payload.botContext = prepared.text;
    const sent = await control.sendUserMessage(payload);
    if (sent && !sent.error) {
      commitBotContextAfterSend(prepared, sid);
      if (prepared?.botId) {
        // 记录会话最近活动（idle 判断与列表活动时间用）并跟踪回合终态 → 候选记忆提炼（M6）
        try { botStore.markSessionWake(sid, now()); } catch { /* 忽略 */ }
        try {
          botTidy?.watchTurn?.({sessionId: sid, turnId: String(sent.turnId || ''), sentAt: now()});
        } catch { /* 忽略 */ }
      }
    }
    return sent;
  }

  // ai/memories v2 的会话摘录：最近 chatLimit 个 Bot chat 的现算转录摘要
  // （按 lastActivityAt||createdAt 倒序；单 chat ≤1500、总 ≤6000；异常返回 []）。
  async function readBotChatExcerpts(botId, chatLimit) {
    try {
      const rawLimit = Number(chatLimit);
      const limit = Number.isFinite(rawLimit) ? Math.min(5, Math.max(1, Math.trunc(rawLimit))) : 5;
      const chats = botStore.listChats(botId);
      const ordered = (Array.isArray(chats) ? chats : [])
        .filter((chat) => chat && typeof chat.sessionId === 'string' && chat.sessionId.trim())
        .map((chat) => ({...chat, activityAt: Number(chat.lastActivityAt ?? chat.createdAt) || 0}))
        .sort((a, b) => b.activityAt - a.activityAt)
        .slice(0, limit);
      const excerpts = [];
      let used = 0;
      for (const chat of ordered) {
        let text = '';
        try {
          const steps = await sessionStepsFor(chat.sessionId.trim());
          text = clipSummaryTranscript(transcriptFromSteps(steps), 1500);
        } catch {
          text = '';
        }
        const clean = String(text || '').trim();
        if (!clean) continue;
        const sep = excerpts.length ? 1 : 0;
        const room = Math.min(1500, 6000 - used - sep);
        if (room <= 0) break;
        const clipped = clean.length > room ? clean.slice(0, room).trimEnd() : clean;
        if (!clipped) continue;
        excerpts.push({
          chatId: String(chat.chatId || ''),
          title: String(chat.title || ''),
          at: chat.activityAt,
          text: clipped
        });
        used += sep + clipped.length;
      }
      return excerpts;
    } catch {
      return [];
    }
  }

  // context-sources 的 Bot 块（设计 §3.9）：会话命中映射且 Bot 模式开启时返回，
  // 否则 null（旧响应不变）。失败降级省略该块。
  function botContextSourcesFor(conversation) {
    const id = String(conversation || '').trim();
    if (!id || !botStore) return null;
    try {
      if (!botStore.botModeEnabled()) return null;
      const bot = botStore.findBotBySession(id);
      if (!bot) return null;
      const dir = botStore.botDir(bot.id);
      const state = botContext.readContextState(dir);
      const entry = state && state.sessions && state.sessions[id] ? state.sessions[id] : null;
      const prevTopics = entry && entry.topics && typeof entry.topics === 'object' ? entry.topics : {};
      const soul = botStore.readSoul(bot.id);
      const soulHash = botContext.sha16(soul);
      try { botMemory.syncExternalMemory(dir, {now: now()}); } catch { /* best effort */ }
      const mem = botMemory.readMemory(dir);
      const memoryRaw = typeof mem?.memory === 'string' ? mem.memory : '';
      const inject = computeMemoryInjectWindow(memoryRaw);
      const topics = [];
      for (const item of botMemory.listTopics(dir)) {
        if (!item || item.isArchive === true || item.name === 'archive.md') continue;
        let injected = false;
        try {
          const read = botMemory.readTopic(dir, item.name);
          const hash = botContext.sha16(typeof read?.content === 'string' ? read.content : '');
          injected = Boolean(entry && typeof prevTopics[item.name] === 'string' && prevTopics[item.name] === hash);
        } catch {
          injected = false;
        }
        topics.push({name: item.name, bytes: Number(item.bytes) || 0, injected});
      }
      return {
        kind: 'bot',
        soul: {chars: soul.length, hash: soulHash, injected: Boolean(entry && entry.soulHash && entry.soulHash === soulHash)},
        memory: {lines: inject.lines, chars: inject.chars, truncated: inject.truncated},
        topics,
        refreshedAt: Number(entry?.lastFullAt) || 0
      };
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Bot 自动化运行时适配（M2，E2E §5.5 / §5.11 / §7.2）：
  //   runner 依赖（忙判定 / 终态查询 / 中断 / pending / 记忆卡 / Home 摘要 / 模型 /
  //   上下文窗口）、调度器 retick、事件源校验、通知 feed 注解用的只读查询辅助。
  // 全部做成函数声明（提升），可在 botStore 旁的 runner 初始化处直接引用。
  // ---------------------------------------------------------------------------

  const BOT_MSG_TEXT_EXPR = "CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json,'$.content.parts[0].text'), json_extract(payload_json,'$.content.text'), '') ELSE '' END";

  // 只读查询 bridge.db（sqlite3 子进程，不放长连接；任何失败返回空数组，降级不阻断）。
  async function botQueryDb(sqlText, options = {}) {
    if (!fs.existsSync(database)) return [];
    try {
      const output = await sqlite(database, sqlText, {
        readonly: true, json: true, timeout: 8000, busyTimeout: 3000, ...options
      });
      const text = String(output || '').trim();
      if (!text) return [];
      try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    } catch {
      return [];
    }
  }

  // 按 turnId ↔ bridge.db runs.cursor_request_id 查本次运行的 run 行；查不到时回退到
  // 本次发送时间之后的最近一条（兼容旧库无 cursor_request_id 列）。查询分「带失败/游标列」
  // 与「核心列」两级，任何 schema 差异都不抛错。
  async function botFindRunRow({sid, tid = '', sentAt = 0} = {}) {
    if (!fs.existsSync(database)) return null;
    const core = 'run_id, status, created_at_ms, updated_at_ms';
    const extended = `${core}, COALESCE(failure_category,'') AS failure_category,
      COALESCE(failure_summary,'') AS failure_summary, COALESCE(cursor_request_id,'') AS cursor_request_id`;
    if (tid) {
      let rows = await botQueryDb(`SELECT ${extended} FROM runs
        WHERE conversation_id = ${quoteText(sid)} AND cursor_request_id = ${quoteText(tid)}
        ORDER BY created_at_ms DESC, run_id DESC LIMIT 1;`);
      if (!rows.length) {
        rows = await botQueryDb(`SELECT ${core} FROM runs
          WHERE conversation_id = ${quoteText(sid)} AND cursor_request_id = ${quoteText(tid)}
          ORDER BY created_at_ms DESC, run_id DESC LIMIT 1;`);
      }
      if (rows[0]) return rows[0];
    }
    const since = Number(sentAt) > 0 ? Math.floor(Number(sentAt) - 2000) : 0;
    const where = `conversation_id = ${quoteText(sid)}${since > 0 ? ` AND (created_at_ms >= ${since} OR updated_at_ms >= ${since})` : ''}`;
    let rows = await botQueryDb(`SELECT ${extended} FROM runs WHERE ${where}
      ORDER BY created_at_ms DESC, run_id DESC LIMIT 1;`);
    if (!rows.length) {
      rows = await botQueryDb(`SELECT ${core} FROM runs WHERE ${where}
        ORDER BY created_at_ms DESC, run_id DESC LIMIT 1;`);
    }
    const candidate = rows[0] || null;
    if (!candidate) return null;
    const candidateTurn = String(candidate.cursor_request_id || '').trim();
    if (tid && candidateTurn && candidateTurn !== tid) return null;
    return candidate;
  }

  // 终态 run 的助手文本摘要（≤1000 字，runner 会裁到 200）：优先 tool_rounds 末轮文本，
  // 其次 assistant checkpoint 消息；读取失败返回空串（不影响终态判定）。
  async function botRunSummaryFor(sessionId, row = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || !fs.existsSync(database)) return '';
    let text = '';
    try {
      const runId = String(row.run_id || '').trim();
      if (runId) {
        const rounds = await botQueryDb(`SELECT substr(COALESCE(json_extract(assistant_json,'$.text'),''), 1, 1000) AS text
          FROM tool_rounds WHERE run_id = ${quoteText(runId)} AND json_valid(assistant_json)
            AND COALESCE(json_extract(assistant_json,'$.text'),'') <> ''
          ORDER BY created_at_ms DESC, round_id DESC LIMIT 1;`);
        if (rounds[0]?.text) text = String(rounds[0].text).trim();
      }
      if (!text) {
        const started = Number(row.created_at_ms) || 0;
        const until = Number(row.updated_at_ms) || 0;
        const rows = await botQueryDb(`SELECT substr(${BOT_MSG_TEXT_EXPR}, 1, 1000) AS text
          FROM messages WHERE conversation_id = ${quoteText(sid)} AND role='assistant' AND json_valid(payload_json)
            ${started > 0 ? `AND created_at_ms >= ${Math.floor(started - 1000)}` : ''}
            ${until > 0 ? `AND created_at_ms <= ${Math.floor(until + 2000)}` : ''}
          ORDER BY created_at_ms DESC, message_id DESC LIMIT 1;`);
        if (rows[0]?.text) text = String(rows[0].text).trim();
      }
    } catch { /* 摘要失败不影响终态 */ }
    return text.replace(/\s+/g, ' ').trim().slice(0, 1000);
  }

  // bot-runner::getRunStatus：{state, summary?, failure?}。
  // 「run 行尚未落库」的连续落空计数：强制完成前先等待引擎写入窗口，
  // 避免 send 刚返回、sessionState 暂时无 runningTurnId 时提前判完成。
  const botRunLookupMisses = new Map();
  async function botRunStatusFor({sessionId, turnId = '', sentAt = 0} = {}) {
    const sid = String(sessionId || '').trim();
    const tid = String(turnId || '').trim();
    if (!sid) return {state: 'completed'};
    const missKey = `${sid}|${tid}`;
    const dbExists = fs.existsSync(database);
    const row = await botFindRunRow({sid, tid, sentAt});
    if (row) {
      botRunLookupMisses.delete(missKey);
      const rawState = String(row.status || '').trim().toLowerCase();
      if (rawState === 'running') return {state: 'running'};
      if (rawState === 'completed') {
        return {state: 'completed', summary: await botRunSummaryFor(sid, row), failure: ''};
      }
      if (rawState === 'failed' || rawState === 'error') {
        const failure = [row.failure_category, row.failure_summary]
          .map((item) => String(item || '').trim()).filter(Boolean).join(': ');
        return {state: 'failed', summary: '', failure: failure || '运行失败'};
      }
      if (rawState === 'cancelled' || rawState === 'canceled' || rawState === 'stopped') return {state: 'cancelled'};
      if (rawState === 'interrupted') return {state: 'interrupted'};
      if (rawState === 'timeout') return {state: 'timeout'};
      return {state: rawState};
    }
    // 没有 bridge.db：精简 control / 单测环境，直接视为完成，避免 watch 悬挂到超时。
    if (!dbExists) return {state: 'completed'};
    // bridge.db 存在但 run 行尚未落库：回退 Agent Host 会话状态。
    let sessionStateKnown = false;
    if (typeof control.sessionState === 'function') {
      try {
        const state = await control.sessionState({sessionId: sid});
        if (state && state.found === false) return {state: 'completed'};
        const runningTurnId = String(state?.runningTurnId || '').trim();
        if (runningTurnId) {
          botRunLookupMisses.delete(missKey);
          return {state: 'running'};
        }
        if (state && typeof state === 'object') sessionStateKnown = true;
      } catch { /* 忽略 */ }
    }
    const misses = (botRunLookupMisses.get(missKey) || 0) + 1;
    const threshold = sessionStateKnown ? 3 : 5;
    if (misses >= threshold) {
      botRunLookupMisses.delete(missKey);
      return {state: 'completed'};
    }
    if (botRunLookupMisses.size > 200) {
      botRunLookupMisses.delete(botRunLookupMisses.keys().next().value);
    }
    botRunLookupMisses.set(missKey, misses);
    return {state: 'running'};
  }

  // bot-runner::isSessionBusy：QUEUED turn / 进行中 turn / bridge.db running run 任一命中即忙。
  async function botSessionBusy(sessionId, botId = '') {
    const sid = String(sessionId || '').trim();
    if (!sid) return false;
    void botId;
    if (typeof control.listQueuedTurns === 'function') {
      try {
        const listed = await control.listQueuedTurns({sessionId: sid});
        const turns = Array.isArray(listed?.turns) ? listed.turns : [];
        if (turns.length > 0) return true;
      } catch { /* 查询失败继续后续判定 */ }
    }
    if (typeof control.sessionState === 'function') {
      try {
        const state = await control.sessionState({sessionId: sid});
        if (state && typeof state.runningTurnId === 'string' && state.runningTurnId.trim()) return true;
      } catch { /* 忽略 */ }
    }
    try {
      const runningTurn = await readRunningTurnId(database, sid);
      if (runningTurn) return true;
    } catch { /* 忽略 */ }
    return false;
  }

  // bot-runner::interrupt：复用现有控制能力（先按已知 turnId；无则由 bridge.db
  // running run 的 cursor_request_id 兜底），成功后清理队列/会话缓存。
  async function botInterruptTurn({sessionId, turnId = '', reason = ''} = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return {interrupted: false};
    if (typeof control.interruptTurn !== 'function') return {interrupted: false, reason: 'unsupported'};
    const requested = String(turnId || '').trim();
    let result = null;
    try {
      result = await control.interruptTurn({sessionId: sid, turnId: requested});
    } catch (error) {
      log(`[bot] interrupt ${sid} failed: ${error?.message || error}`);
      result = null;
    }
    if (!result?.interrupted && !requested) {
      const dbTurnId = await readRunningTurnId(database, sid).catch(() => '');
      if (dbTurnId) {
        try {
          result = await control.interruptTurn({sessionId: sid, turnId: dbTurnId});
        } catch { /* 忽略 */ }
      }
    }
    if (result?.interrupted) {
      try { invalidateQueueCache(sid); } catch { /* ignore */ }
      try { noteSessionTouched(sid); } catch { /* ignore */ }
    }
    void reason;
    return result || {interrupted: false};
  }

  // bot-runner::getPendingInteractions：复用 interactionsWatchFor（含子代理冒泡）。
  async function botPendingInteractions(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return false;
    try {
      const watch = interactionsWatchFor(sid);
      const list = Array.isArray(watch?.interactions) ? watch.interactions : [];
      return list.some((item) => item && (item.kind === 'exec_approval' || item.kind === 'ask_question'));
    } catch {
      return false;
    }
  }

  // bot-runner::readHomeSummary：Home Chat 最近几轮对话摘录（≤ max 字符）。
  async function botReadHomeSummary(homeSessionId, max = 2000) {
    const sid = String(homeSessionId || '').trim();
    if (!sid) return '';
    const limit = Math.max(200, Math.min(4000, Number(max) || 2000));
    try {
      const steps = await sessionStepsFor(sid);
      const text = recentTranscriptFromSteps(steps, limit);
      return text.length > limit ? text.slice(0, limit) : text;
    } catch {
      return '';
    }
  }

  // bot-tidy::isBotBusy：运行中自动 run / Bot 会话进行中 turn / 排队 turn 任一命中即忙。
  async function botBotBusyForTidy(botId) {
    const id = String(botId || '').trim();
    if (!id) return false;
    try {
      if (botRunner.isBotActive(id)) return true;
    } catch { /* 忽略 */ }
    let sessionIds = [];
    try { sessionIds = botStore.sessionIdsForBot(id); } catch { sessionIds = []; }
    for (const sid of Array.isArray(sessionIds) ? sessionIds : []) {
      if (await botSessionBusy(sid, id)) return true;
    }
    return false;
  }

  // bot-tidy::readChatTranscript：会话转录尾部（transcriptFromSteps 输出，≤ max 字符）。
  async function botReadTidyTranscript(sessionId, max = 3000) {
    const sid = String(sessionId || '').trim();
    if (!sid) return '';
    const limit = Math.max(200, Math.min(12000, Number(max) || 3000));
    try {
      const steps = await sessionStepsFor(sid);
      const text = transcriptFromSteps(steps);
      if (!text) return '';
      return text.length > limit ? text.slice(text.length - limit) : text;
    } catch {
      return '';
    }
  }

  // bot-runner::resolveModel：Bot 指定模型优先；否则取工作区默认模型并解析参数。
  async function botResolveModel(bot) {
    let modelId = String(bot?.modelId || '').trim();
    let parameters = Array.isArray(bot?.parameters) ? bot.parameters : [];
    if (!modelId) {
      try {
        const listed = await control.options({workspace: bot?.workspace || ''});
        const models = Array.isArray(listed?.models) ? listed.models : [];
        const model = models.find((item) => item.id === listed?.defaultModelId) || models[0] || null;
        if (model?.id) {
          modelId = String(model.id);
          parameters = resolveModelParameters(model, parameters);
        }
      } catch { /* 保持空模型（由 daemon/session 决定） */ }
    }
    return {modelId, parameters};
  }

  // bot-runner::resolveContextWindow：模型上下文窗口 tokens（用于 B 档预算判定）；
  // 读取 model_configs，查不到回 0（runner 按 A 档处理）。
  async function botResolveContextWindow(bot) {
    let modelId = String(bot?.modelId || '').trim();
    if (!modelId) {
      try {
        const resolved = await botResolveModel(bot);
        modelId = String(resolved?.modelId || '').trim();
      } catch { modelId = ''; }
    }
    if (!modelId) return 0;
    const rows = await botQueryDb(`SELECT context_window_tokens FROM model_configs
      WHERE model_id = ${quoteText(modelId)} LIMIT 1;`);
    const tokens = Number(rows[0]?.context_window_tokens) || 0;
    return tokens > 0 ? tokens : 0;
  }

  // 事件源校验（§4.4）：github 为内置源，其余 source 必须已在 hooks.json 中配置
  // （存在 sources[source] 条目；读取与归一化由 bot-events 统一负责）。
  function validateEventSourceConfigured(trigger) {
    const source = trigger && typeof trigger === 'object' ? String(trigger.source || '').trim() : '';
    if (!source || source === 'github') return;
    let configured = false;
    try {
      configured = botEvents.hasSource(source);
    } catch {
      configured = false;
    }
    if (!configured) {
      throw new BotStoreError(400, 'invalid_request', `事件源未配置：${source}`);
    }
  }

  // 通用 webhook 入站（M4 §7.5）：在 /api/* 鉴权闸之前显式分叉处理，仍受外层 Host/Origin
  // 白名单保护，独立 HMAC 验签 / 限流 / 去重 / Bot 模式门控均在 bot-events 内完成。
  async function handleHookInboundRequest(req, res, url, {hostHeader, access} = {}) {
    const match = /^\/api\/execution\/hooks\/([^/]+)$/.exec(url.pathname);
    if (!match) return sendJson(res, 404, {ok: false, code: 'not_found', error: '接口不存在'});
    let source = '';
    try {
      source = decodeURIComponent(match[1]);
    } catch {
      source = '';
    }
    let rawBody;
    try {
      rawBody = await readRawBody(req, HOOK_BODY_LIMIT);
    } catch (error) {
      try { req.resume?.(); } catch { /* ignore */ }
      const tooLarge = /过大/.test(String(error?.message || error));
      return sendJson(res, tooLarge ? 413 : 400, {
        ok: false,
        code: tooLarge ? 'too_large' : 'invalid_request',
        error: tooLarge ? '请求体过大' : '读取请求体失败'
      });
    }
    let result;
    try {
      result = botEvents.handleInboundHook({
        source,
        headers: req.headers,
        rawBody,
        clientId: authClientId(req, hostHeader, access)
      });
    } catch (error) {
      log(`[bot] hook inbound failed: ${String(error?.message || error)}`);
      return sendJson(res, 500, {ok: false, code: 'internal_error', error: '服务器内部错误'});
    }
    if (result.retryAfter) res.setHeader('retry-after', String(result.retryAfter));
    return sendJson(res, result.status, result.payload);
  }

  // 调度器重排（不阻塞 HTTP）：automations / settings 变更后调用。
  function retickBotScheduler() {
    try {
      Promise.resolve(botScheduler.retick()).catch((error) => {
        log(`[bot] scheduler retick failed: ${error?.message || error}`);
      });
    } catch (error) {
      log(`[bot] scheduler retick failed: ${error?.message || error}`);
    }
  }

  // 自动化规则归属校验：Bot 不存在 → 404 bot_not_found；规则不存在或属于其它 Bot
  // 统一 → 404 automation_not_found（不泄露其它 Bot 的规则）。
  function loadBotRule(botId, ruleId) {
    const bot = botStore.getBot(botId);
    const rule = botStore.getAutomation(ruleId);
    if (rule.botId !== bot.id) {
      throw new BotStoreError(404, 'automation_not_found', '自动化规则不存在');
    }
    return {bot, rule};
  }

  // bot-sessions.json 映射原文（供通知 feed 注解与 Bot 列表聚合）；读取失败返回 null。
  function readBotSessionsJson() {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(root, BOT_SESSIONS_FILE_NAME), 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  // 通知 feed 用：bridge.db runId → cursor_request_id（turnId），一次批量查询。
  async function botTurnIdMapForRuns(dbRunIds) {
    const map = new Map();
    const ids = [...new Set((Array.isArray(dbRunIds) ? dbRunIds : [])
      .map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 200);
    if (!ids.length) return map;
    const rows = await botQueryDb(`SELECT run_id, COALESCE(cursor_request_id,'') AS turn_id FROM runs
      WHERE run_id IN (${ids.map((id) => quoteText(id)).join(', ')});`);
    for (const row of rows) {
      const runId = String(row.run_id || '').trim();
      const turnId = String(row.turn_id || '').trim();
      if (runId && turnId) map.set(runId, turnId);
    }
    return map;
  }

  // GET /bots 的 pending 聚合：复用与 feed / interactions pending 同源的 running 主会话
  // watch（interactionsWatchFor + pendingInteractionSummary），按 Bot 会话归属累加。
  async function botPendingCountsByBot() {
    const byBot = new Map();
    const runningBotIds = new Set();
    const total = {question: 0, approval: 0};
    try {
      const snapshot = await overviewSnapshot();
      const active = Array.isArray(snapshot?.data?.active) ? snapshot.data.active : [];
      const watches = [];
      for (const item of active) {
        const id = String(item?.id || '').trim();
        if (!id || !CONVERSATION_ID.test(id)) continue;
        const watch = interactionsWatchFor(id);
        watches.push({id, interactions: Array.isArray(watch?.interactions) ? watch.interactions : []});
        try {
          const bot = botStore.findBotBySession(id);
          if (bot?.id) runningBotIds.add(bot.id);
        } catch { /* 忽略 */ }
      }
      for (const entry of pendingInteractionSummary(watches)) {
        let bot = null;
        try { bot = botStore.findBotBySession(entry.conversationId); } catch { bot = null; }
        if (!bot?.id) continue;
        const current = byBot.get(bot.id) || {question: 0, approval: 0};
        current.question += Number(entry.question) || 0;
        current.approval += Number(entry.approval) || 0;
        byBot.set(bot.id, current);
        total.question += Number(entry.question) || 0;
        total.approval += Number(entry.approval) || 0;
      }
    } catch { /* 概览读取失败时 pending 按 0 返回 */ }
    return {byBot, total, runningBotIds};
  }

  // 首页首屏 / GET /bots 共用的 Bot 列表：每个 Bot 附 soulSummary、运行状态与
  // 待办计数（/api/execution/bots 与 /api/execution/home 同一口径）。
  async function botsListPayload() {
    const pendingCounts = await botPendingCountsByBot();
    const bots = botStore.listBots().map((bot) => {
      let soulSummary = '';
      try { soulSummary = botStore.soulSummary(bot.id); } catch { soulSummary = ''; }
      let botRuns = [];
      try { botRuns = botStore.readRuns({botId: bot.id, limit: 20}); } catch { botRuns = []; }
      const runtime = botRuntimeSummaryFor(bot, botRuns, pendingCounts.runningBotIds);
      const pending = pendingCounts.byBot.get(bot.id) || {question: 0, approval: 0};
      return {
        ...bot,
        soulSummary,
        status: runtime.status,
        activity: runtime.activity,
        pending: {question: pending.question, approval: pending.approval}
      };
    });
    return {
      ok: true,
      available: true,
      bots,
      pending: {question: pendingCounts.total.question, approval: pendingCounts.total.approval}
    };
  }

  // GET /bots 的 status / activity（§4.2）：running 由在途自动 run、running 状态 run
  // 或活动 watch（runningBotIds 来自 overview active 的 Bot 会话）判定；
  // activity 为最近 run/事件摘要（≤60 字）。
  function botRuntimeSummaryFor(bot, runsForBot, runningSet = null) {
    const list = Array.isArray(runsForBot) ? runsForBot : [];
    let status = 'idle';
    if (botRunner.isBotActive(bot.id)
      || list.some((run) => run && run.status === 'running')
      || (runningSet && typeof runningSet.has === 'function' && runningSet.has(bot.id))) {
      status = 'running';
    } else if (bot.paused === true) {
      status = 'paused';
    }
    let activity = '';
    const latest = list[0] || null;
    if (latest) {
      const raw = latest.summary || latest.error || latest.label || latest.automationName || latest.status || '';
      activity = String(raw).replace(/\s+/g, ' ').trim().slice(0, 60);
    }
    if (!activity) {
      try {
        const event = botStore.readEvents({botId: bot.id, limit: 1})[0];
        if (event?.label) activity = String(event.label).replace(/\s+/g, ' ').trim().slice(0, 60);
      } catch { /* 忽略 */ }
    }
    return {status, activity};
  }

  // Bot 路由统一错误映射：BotAiError / BotMemoryError / BotStoreError / ai-assist / AbortError
  // → {ok:false, code, error}（+ 附加字段）；未知错误 500 且不透传内部细节。
  function sendBotRouteError(res, error) {
    if (res.writableEnded) return;
    const mapped = toHttpError(error);
    const payload = {ok: false, code: mapped.code, error: mapped.message};
    if (error && typeof error === 'object') {
      for (const key of BOT_ERROR_EXTRA_FIELDS) {
        if (error[key] !== undefined && payload[key] === undefined) payload[key] = error[key];
      }
    }
    if (mapped.status >= 500) {
      log(`bot route error status=${mapped.status} code=${mapped.code} message=${String(error?.message || error)}`);
    }
    sendJson(res, mapped.status, payload);
  }

  // /api/execution/bots/* 路由链（鉴权沿用外层 /api/execution 门禁）。
  // 顺序：/ai/*（静态段）→ /bots 集合 → /:id → chats（reset-home 先于 :chatId）
  // → memory（entries/archive/topics/history/undo）；未匹配返回 JSON 404。
  async function handleBotRoutes(req, res, url, {hostHeader, access} = {}) {
    const method = req.method;
    const segments = url.pathname.slice('/api/execution/bots'.length).split('/').filter(Boolean).map((raw) => {
      try { return decodeURIComponent(raw); } catch { return raw; }
    });
    const reply = (status, payload) => { sendJson(res, status, payload); return true; };
    const replyError = (error) => { sendBotRouteError(res, error); return true; };
    const allow = (kind) => enforceWorkspaceRate(res, kind, req, hostHeader, access);
    const readBody = async () => {
      try {
        return {ok: true, body: await readJsonBody(req, BOT_JSON_LIMIT)};
      } catch (error) {
        return {ok: false, message: String(error?.message || '请求格式无效')};
      }
    };
    const notFound = () => reply(404, {ok: false, code: 'not_found', error: '接口不存在'});
    const botId = segments[0] || '';

    // ---- 事件渠道（hooks）管理（M4 §4.4 / §7.5；静态段必须先于 /:id 匹配）----
    if (segments[0] === 'hooks') {
      if (segments.length === 1) {
        if (method !== 'GET') return notFound();
        if (!allow('read')) return true;
        try {
          return reply(200, {ok: true, hooks: botEvents.listHooks()});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 2 && method === 'PATCH') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        try {
          const result = botEvents.setHookEnabled(segments[1], parsed.body.enabled);
          return reply(200, {ok: true, source: result.source, enabled: result.enabled});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 3 && segments[2] === 'secret' && method === 'POST') {
        if (!allow('write')) return true;
        try {
          const result = botEvents.rotateHookSecret(segments[1]);
          return reply(200, {ok: true, source: result.source, secret: result.secret});
        } catch (error) {
          return replyError(error);
        }
      }
      return notFound();
    }

    // ---- 渠道连接（connectors，M4 §4.4 / §7.4；GitHub 仅探测本机 gh 登录）----
    if (segments[0] === 'connectors') {
      if (segments.length === 1) {
        if (method !== 'GET') return notFound();
        if (!allow('read')) return true;
        try {
          const result = await botEvents.connectorStatus();
          return reply(200, {ok: true, ...result});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 3 && segments[1] === 'github' && segments[2] === 'connect' && method === 'POST') {
        if (!allow('write')) return true;
        try {
          const result = await botEvents.connectGitHub();
          return reply(200, {ok: true, ...result});
        } catch (error) {
          return replyError(error);
        }
      }
      return notFound();
    }

    // ---- AI 协助（静态段 /ai/* 必须先于 /:id 匹配）----
    if (segments[0] === 'ai') {
      const handlers = {
        generate: (body) => botAi.generate({brief: body.brief, templates: body.templates}),
        'rewrite-soul': (body) => botAi.rewriteSoul({botId: body.botId, soul: body.soul, brief: body.brief, mode: body.mode, custom: body.custom}),
        memories: (body) => botAi.suggestMemories({botId: body.botId, confirmed: body.confirmed, chatLimit: body.chatLimit}),
        automation: (body) => botAi.generateAutomation({brief: body.brief, bots: body.bots}),
        'polish-prompt': (body) => botAi.polishPrompt({prompt: body.prompt})
      };
      const action = segments.length === 2 ? segments[1] : '';
      const handler = action && Object.hasOwn(handlers, action) ? handlers[action] : null;
      if (method !== 'POST' || !handler) return notFound();
      if (!allow('ai')) return true;
      const parsed = await readBody();
      if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
      try {
        const result = await handler(parsed.body);
        return reply(200, {ok: true, ...(result && typeof result === 'object' ? result : {})});
      } catch (error) {
        return replyError(error);
      }
    }

    // ---- 自动化运行历史 / 唤醒事件（静态段必须先于 /bots/:id）----
    if (segments.length === 1 && segments[0] === 'runs') {
      if (method !== 'GET') return notFound();
      if (!allow('read')) return true;
      try {
        const options = {};
        const botIdParam = String(url.searchParams.get('botId') || '').trim();
        if (botIdParam) options.botId = botIdParam;
        const automationId = String(url.searchParams.get('automationId') || '').trim();
        if (automationId) options.automationId = automationId;
        const rawLimit = url.searchParams.get('limit');
        if (rawLimit !== null && rawLimit !== '') {
          const parsedLimit = Number(rawLimit);
          if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
            return reply(400, {ok: false, code: 'invalid_request', error: 'limit 必须是正整数'});
          }
          options.limit = Math.min(200, Math.max(1, Math.trunc(parsedLimit)));
        }
        const rawBefore = url.searchParams.get('before');
        if (rawBefore !== null && rawBefore !== '' && Number.isFinite(Number(rawBefore))) options.before = Number(rawBefore);
        const rawSince = url.searchParams.get('since');
        if (rawSince !== null && rawSince !== '' && Number.isFinite(Number(rawSince))) options.since = Number(rawSince);
        return reply(200, {ok: true, runs: botStore.readRuns(options)});
      } catch (error) {
        return replyError(error);
      }
    }

    if (segments.length === 1 && segments[0] === 'events') {
      if (method !== 'GET') return notFound();
      if (!allow('read')) return true;
      try {
        const options = {};
        const conversationId = String(url.searchParams.get('conversationId') || '').trim();
        if (conversationId) {
          if (!CONVERSATION_ID.test(conversationId)) {
            return reply(400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
          }
          options.sessionId = conversationId;
        }
        const rawSince = url.searchParams.get('since');
        if (rawSince !== null && rawSince !== '' && Number.isFinite(Number(rawSince))) options.since = Number(rawSince);
        const rawLimit = url.searchParams.get('limit');
        if (rawLimit !== null && rawLimit !== '') {
          const parsedLimit = Number(rawLimit);
          if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
            return reply(400, {ok: false, code: 'invalid_request', error: 'limit 必须是正整数'});
          }
          options.limit = Math.min(1000, Math.max(1, Math.trunc(parsedLimit)));
        }
        const events = botStore.readEvents(options).map((event) => {
          const item = {
            eventId: String(event.eventId || ''),
            at: Number(event.at) || 0,
            label: String(event.label || ''),
            trigger: String(event.trigger || '')
          };
          if (event.botId) item.botId = String(event.botId);
          return item;
        });
        return reply(200, {ok: true, events});
      } catch (error) {
        return replyError(error);
      }
    }

    // ---- 集合：GET /bots 列表 / POST /bots 创建 ----
    if (segments.length === 0) {
      if (method === 'GET') {
        if (!allow('read')) return true;
        try {
          return reply(200, await botsListPayload());
        } catch (error) {
          return replyError(error);
        }
      }
      if (method === 'POST') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        // 请求控制项 initGit（缺省 true）不写入 Bot 记录；仅接受 boolean / 省略
        const rawBody = parsed.body;
        let initGit = true;
        let input = rawBody;
        if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && Object.hasOwn(rawBody, 'initGit')) {
          if (typeof rawBody.initGit !== 'boolean') {
            return reply(400, {ok: false, code: 'invalid_request', error: 'initGit 必须是布尔值'});
          }
          initGit = rawBody.initGit;
          const {initGit: _initGit, ...rest} = rawBody;
          input = rest;
        }
        try {
          const bot = botStore.createBot(input);
          // 创建后按开关初始化 Git：失败/跳过不阻断 Bot 创建，结果放在 gitInit
          let gitInit = null;
          if (initGit) {
            try {
              const result = await git.init(bot.workspace);
              const {status: _status, ...meta} = result;
              gitInit = meta;
            } catch (error) {
              gitInit = {ok: false, code: String(error?.code || 'git_failed'), error: String(error?.message || error)};
              log(`bot git init failed bot=${bot.id} code=${gitInit.code}`);
            }
          }
          return reply(200, {ok: true, bot, ...(gitInit ? {gitInit} : {})});
        } catch (error) {
          return replyError(error);
        }
      }
      return notFound();
    }

    // ---- 单个 Bot：/bots/:id ----
    if (segments.length === 1) {
      if (method === 'GET') {
        if (!allow('read')) return true;
        try {
          const bot = botStore.getBot(botId);
          const dir = botStore.botDir(bot.id);
          const soul = botStore.readSoul(bot.id);
          const mem = botMemory.readMemory(dir);
          const chats = botStore.listChats(bot.id);
          const detail = {
            ok: true,
            bot,
            soul,
            memory: mem.memory,
            memoryHash: mem.memoryHash,
            memorySummary: {lines: mem.stats.lines, chars: mem.stats.chars},
            tidyUp: botTidy.statusFor(bot),
            chats,
            automationsCount: botStore.automationsCount(bot.id)
          };
          return reply(200, detail);
        } catch (error) {
          return replyError(error);
        }
      }
      if (method === 'PATCH') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        try {
          const result = botStore.updateBot(botId, parsed.body);
          return reply(200, {ok: true, ...result});
        } catch (error) {
          return replyError(error);
        }
      }
      if (method === 'DELETE') {
        if (!allow('write')) return true;
        let body = {};
        try { body = await readJsonBody(req, BOT_JSON_LIMIT); } catch { body = {}; }
        const keepFiles = url.searchParams.get('keepFiles') === '1' || body?.keepFiles === true;
        try {
          const result = botStore.deleteBot(botId, {keepFiles});
          return reply(200, {ok: true, ...result});
        } catch (error) {
          return replyError(error);
        }
      }
      return notFound();
    }

    // ---- 自动化规则：/bots/:id/automations/**（M2，E2E §4.4 / §5.5 / §5.7）----
    if (segments[1] === 'automations') {
      // 集合：GET 列表（含 botName / lastRun） / POST 创建
      if (segments.length === 2 && method === 'GET') {
        if (!allow('read')) return true;
        try {
          const bot = botStore.getBot(botId);
          const rules = botStore.listAutomations({botId: bot.id});
          let runs = [];
          try { runs = botStore.readRuns({botId: bot.id, limit: 200}); } catch { runs = []; }
          const lastByRule = new Map();
          for (const run of runs) {
            const automationId = String(run?.automationId || '').trim();
            if (automationId && !lastByRule.has(automationId)) lastByRule.set(automationId, run);
          }
          const automations = rules.map((rule) => {
            let run = lastByRule.get(rule.id) || null;
            if (!run && rule.lastRunId) {
              try { run = botStore.findRun(rule.lastRunId); } catch { run = null; }
            }
            let lastRun = null;
            if (run) {
              const finishedAt = Number(run.finishedAt);
              lastRun = {
                status: String(run.status || ''),
                finishedAt: Number.isFinite(finishedAt) && finishedAt > 0 ? finishedAt : null,
                summary: String(run.summary || '')
              };
            }
            return {...rule, botName: bot.name, lastRun};
          });
          return reply(200, {ok: true, automations});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 2 && method === 'POST') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        try {
          const bot = botStore.getBot(botId);
          const body = parsed.body;
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return reply(400, {ok: false, code: 'invalid_request', error: '请求体必须是对象'});
          }
          const rawKind = typeof body.kind === 'string'
            ? body.kind.trim()
            : (body.trigger && typeof body.trigger === 'object' ? String(body.trigger.kind || '').trim() : '');
          if (rawKind === 'event') validateEventSourceConfigured(body.trigger);
          const automation = botStore.createAutomation(bot.id, body);
          retickBotScheduler();
          return reply(200, {ok: true, automation});
        } catch (error) {
          return replyError(error);
        }
      }
      // 单规则：PATCH 更新 / DELETE 删除
      if (segments.length === 3 && method === 'PATCH') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        try {
          const {rule} = loadBotRule(botId, segments[2]);
          const body = parsed.body;
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return reply(400, {ok: false, code: 'invalid_request', error: '请求体必须是对象'});
          }
          const nextKind = Object.hasOwn(body, 'kind') ? String(body.kind || '').trim() : rule.kind;
          const hasTrigger = Object.hasOwn(body, 'trigger');
          if (nextKind === 'event' && (hasTrigger || Object.hasOwn(body, 'kind'))) {
            validateEventSourceConfigured(hasTrigger ? body.trigger : rule.trigger);
          }
          const automation = botStore.updateAutomation(rule.id, body);
          retickBotScheduler();
          return reply(200, {ok: true, automation});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 3 && method === 'DELETE') {
        if (!allow('write')) return true;
        try {
          const {rule} = loadBotRule(botId, segments[2]);
          botStore.deleteAutomation(rule.id);
          retickBotScheduler();
          return reply(200, {ok: true});
        } catch (error) {
          return replyError(error);
        }
      }
      // 立即运行：忽略 botMode / active / paused 门控，不计限额；返回 runId 不等待终态
      if (segments.length === 4 && segments[3] === 'run' && method === 'POST') {
        if (!allow('write')) return true;
        try {
          const {rule} = loadBotRule(botId, segments[2]);
          const started = await botScheduler.runNow(rule.id);
          try { started?.done?.catch?.(() => {}); } catch { /* ignore */ }
          if (!started || started.ok !== true) {
            throw new BotStoreError(409, 'bot_busy', '无法启动自动化运行', {reason: started?.reason || 'skipped'});
          }
          return reply(200, {ok: true, runId: started.runId});
        } catch (error) {
          return replyError(error);
        }
      }
      return notFound();
    }

    // ---- Chats：/bots/:id/chats（reset-home 与 context/refresh 先于通用 :chatId）----
    if (segments[1] === 'chats') {
      if (segments.length === 2 && method === 'GET') {
        if (!allow('read')) return true;
        try {
          return reply(200, {ok: true, chats: botStore.listChats(botId), home: 'home'});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 2 && method === 'POST') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        try {
          const body = parsed.body;
          if (body.home === true) {
            const result = await botStore.ensureHome(botId);
            return reply(200, {ok: true, chat: result.chat, created: result.created === true});
          }
          const result = await botStore.createChat(botId, {title: body.title});
          return reply(200, {ok: true, chat: result.chat, created: result.created === true});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 3 && segments[2] === 'reset-home' && method === 'POST') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        if (parsed.body.home !== true) {
          return reply(400, {ok: false, code: 'invalid_request', error: '需要 {home:true}'});
        }
        try {
          const result = await botStore.resetHome(botId);
          return reply(200, {ok: true, chat: result.chat, oldChatId: result.oldChatId});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 3 && method === 'PATCH') {
        if (!allow('write')) return true;
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        try {
          const result = await botStore.renameChat(botId, segments[2], parsed.body.title);
          return reply(200, {ok: true, ...result});
        } catch (error) {
          return replyError(error);
        }
      }
      if (segments.length === 5 && segments[3] === 'context' && segments[4] === 'refresh' && method === 'POST') {
        if (!allow('write')) return true;
        try {
          const bot = botStore.getBot(botId);
          const chatId = segments[2];
          const chats = botStore.listChats(bot.id);
          // 旧 Home 保留 chatId:'home'：优先当前 home，其次同名/同 sessionId（旧 home 可按旧 sessionId 刷新）
          const target = chats.find((chat) => chat.chatId === chatId && chat.isOldHome !== true)
            || chats.find((chat) => chat.chatId === chatId)
            || chats.find((chat) => chat.sessionId === chatId);
          if (!target || !target.sessionId) throw new BotStoreError(404, 'chat_not_found', 'Chat 不存在');
          botContext.resetSessionContext(botStore.botDir(bot.id), target.sessionId, now());
          return reply(200, {ok: true});
        } catch (error) {
          return replyError(error);
        }
      }
      return notFound();
    }

    // ---- Memory：/bots/:id/memory/**（先校验 Bot 存在，避免对不存在 Bot 建目录/写文件）----
    if (segments[1] === 'memory') {
      const sub = segments.slice(2);
      let kind = '';
      if (sub.length === 0 && method === 'GET') kind = 'read';
      else if (sub.length === 0 && method === 'PUT') kind = 'write';
      else if (sub.length === 1 && sub[0] === 'entries' && method === 'POST') kind = 'write';
      else if (sub.length === 2 && sub[0] === 'entries' && (method === 'PATCH' || method === 'DELETE')) kind = 'write';
      else if (sub.length === 1 && sub[0] === 'archive' && method === 'POST') kind = 'write';
      else if (sub.length === 1 && sub[0] === 'topics' && method === 'GET') kind = 'read';
      else if (sub.length === 2 && sub[0] === 'topics' && method === 'GET') kind = 'read';
      else if (sub.length === 2 && sub[0] === 'topics' && method === 'PUT') kind = 'write';
      else if (sub.length === 1 && sub[0] === 'history' && method === 'GET') kind = 'read';
      else if (sub.length === 3 && sub[0] === 'history' && sub[2] === 'undo' && method === 'POST') kind = 'write';
      else if (sub.length === 1 && sub[0] === 'candidates' && method === 'GET') kind = 'read';
      else if (sub.length === 3 && sub[0] === 'candidates' && sub[2] === 'accept' && method === 'POST') kind = 'write';
      else if (sub.length === 3 && sub[0] === 'candidates' && sub[2] === 'ignore' && method === 'POST') kind = 'write';
      else if (sub.length === 1 && sub[0] === 'tidy-up' && method === 'POST') kind = 'write';
      if (!kind) return notFound();
      if (!allow(kind)) return true;
      let body = {};
      if (kind === 'write') {
        const parsed = await readBody();
        if (!parsed.ok) return reply(400, {ok: false, code: 'invalid_request', error: parsed.message});
        body = parsed.body;
      }
      try {
        const bot = botStore.getBot(botId);
        const dir = botStore.botDir(bot.id);
        if (sub.length === 0 && method === 'GET') {
          const mem = botMemory.readMemory(dir);
          return reply(200, {
            ok: true,
            memory: mem.memory,
            memoryHash: mem.memoryHash,
            entries: mem.entries,
            stats: mem.stats,
            topics: botMemory.listTopics(dir),
            inject: computeMemoryInjectWindow(mem.memory)
          });
        }
        if (sub.length === 0 && method === 'PUT') {
          const result = botMemory.putMemory(dir, {memory: body.memory, expectedHash: body.expectedHash});
          return reply(200, {
            ok: true, memory: result.memory, entries: result.entries, warnings: result.warnings, hash: result.hash
          });
        }
        if (sub.length === 1 && sub[0] === 'entries' && method === 'POST') {
          const result = botMemory.addEntry(dir, {
            text: body.text, date: body.date, source: body.source, actor: body.actor
          });
          return reply(200, {ok: true, entry: result.entry, memory: result.memory});
        }
        if (sub.length === 2 && sub[0] === 'entries' && method === 'PATCH') {
          const result = botMemory.editEntry(dir, sub[1], {text: body.text, expectedHash: body.expectedHash});
          return reply(200, {ok: true, entry: result.entry, memory: result.memory});
        }
        if (sub.length === 2 && sub[0] === 'entries' && method === 'DELETE') {
          const expectedHash = body.expectedHash !== undefined
            ? body.expectedHash
            : (url.searchParams.get('expectedHash') ?? undefined);
          const result = botMemory.deleteEntry(dir, sub[1], {expectedHash});
          return reply(200, {ok: true, memory: result.memory});
        }
        if (sub.length === 1 && sub[0] === 'archive' && method === 'POST') {
          const result = botMemory.archiveEntries(dir, body.entryIds, {actor: body.actor});
          return reply(200, {
            ok: true, archived: result.archived, memory: result.memory, archiveBytes: result.archiveBytes
          });
        }
        if (sub.length === 1 && sub[0] === 'topics' && method === 'GET') {
          return reply(200, {ok: true, topics: botMemory.listTopics(dir)});
        }
        if (sub.length === 2 && sub[0] === 'topics' && method === 'GET') {
          return reply(200, botMemory.readTopic(dir, sub[1]));
        }
        if (sub.length === 2 && sub[0] === 'topics' && method === 'PUT') {
          return reply(200, botMemory.writeTopic(dir, sub[1], body.content));
        }
        if (sub.length === 1 && sub[0] === 'history' && method === 'GET') {
          const options = {};
          const rawLimit = url.searchParams.get('limit');
          if (rawLimit !== null && rawLimit !== '') options.limit = Number(rawLimit);
          const before = String(url.searchParams.get('before') || '').trim();
          if (before) options.before = before;
          const result = botMemory.readHistory(dir, options);
          return reply(200, {ok: true, entries: result.entries, undoableCount: result.undoableCount, total: result.total});
        }
        if (sub.length === 3 && sub[0] === 'history' && sub[2] === 'undo' && method === 'POST') {
          const result = botMemory.undoHistoryEntry(dir, sub[1]);
          return reply(200, {ok: true, memory: result.memory, entryId: result.entryId});
        }
        if (sub.length === 1 && sub[0] === 'candidates' && method === 'GET') {
          return reply(200, botTidy.listCandidates(bot.id, {status: String(url.searchParams.get('status') || '')}));
        }
        if (sub.length === 3 && sub[0] === 'candidates' && sub[2] === 'accept' && method === 'POST') {
          return reply(200, botTidy.acceptCandidate(bot.id, sub[1]));
        }
        if (sub.length === 3 && sub[0] === 'candidates' && sub[2] === 'ignore' && method === 'POST') {
          return reply(200, botTidy.ignoreCandidate(bot.id, sub[1]));
        }
        if (sub.length === 1 && sub[0] === 'tidy-up' && method === 'POST') {
          // 手动触发（异步执行；忽略 botMode/paused；不产生 runs.jsonl run）
          await botTidy.startManual(bot.id);
          return reply(202, {ok: true, running: true});
        }
        return notFound();
      } catch (error) {
        return replyError(error);
      }
    }

    return notFound();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${urlHost(host)}:${ownPort}`);
      res._acceptEncoding = String(req.headers['accept-encoding'] || '');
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

      // 通用 webhook 入站（M4 §7.5）：必须在 /api/* 鉴权闸之前显式分叉处理
      // （Host/Origin 白名单已在上方校验；独立 HMAC 验签 + 限流见 bot-events.js）。
      if (url.pathname === '/api/execution/hooks' || url.pathname.startsWith('/api/execution/hooks/')) {
        if (req.method !== 'POST') return sendJson(res, 404, {ok: false, code: 'not_found', error: '接口不存在'});
        return handleHookInboundRequest(req, res, url, {hostHeader, access});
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
        const assetPath = path.join(here, asset.file);
        let info = null;
        try { info = fs.statSync(assetPath); } catch { info = null; }
        if (info) {
          const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
          if (etagMatches(req.headers['if-none-match'], etag)) {
            res.writeHead(304, {
              'etag': etag,
              'cache-control': 'no-cache',
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer'
            });
            return res.end();
          }
          res.writeHead(200, {
            'content-type': asset.type,
            'cache-control': 'no-cache',
            'etag': etag,
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer'
          });
          return res.end(fs.readFileSync(assetPath));
        }
        return sendText(res, 404, 'not found');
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

      if (req.method === 'POST' && url.pathname === '/api/execution/attachments') {
        const kind = String(url.searchParams.get('kind') || 'file').toLowerCase() === 'image' ? 'image' : 'file';
        try {
          const meta = await uploads.saveFromRequest(req, {
            kind,
            name: url.searchParams.get('name') || '',
            width: url.searchParams.get('width') || 0,
            height: url.searchParams.get('height') || 0
          });
          return sendJson(res, 200, {ok: true, attachment: meta});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {ok: false, error: String(error?.message || '上传失败')});
        }
      }

      const attachmentMatch = /^\/api\/execution\/attachments\/([a-f0-9]{24})$/.exec(url.pathname);
      if (attachmentMatch) {
        const id = attachmentMatch[1];
        if (req.method === 'GET') {
          const meta = uploads.readMeta(id);
          const data = meta ? uploads.readBlob(id) : null;
          if (!meta || !data) return sendJson(res, 404, {ok: false, error: '附件不存在或已过期'});
          if (meta.kind === 'image') {
            const etag = `"${String(meta.sha256 || '').slice(0, 24)}"`;
            if (etag.length > 2 && String(req.headers['if-none-match'] || '') === etag) {
              res.writeHead(304, {etag, 'cache-control': 'private, max-age=3600'});
              return res.end();
            }
            res.writeHead(200, {
              'content-type': meta.mime,
              'content-length': data.length,
              'cache-control': 'private, max-age=3600',
              ...(etag.length > 2 ? {etag} : {}),
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer'
            });
            return res.end(data);
          }
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': data.length,
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer'
          });
          return res.end(data);
        }
        if (req.method === 'DELETE') {
          const meta = uploads.readMeta(id);
          if (meta?.sentAt) return sendJson(res, 409, {ok: false, code: 'already_sent', error: '附件已随消息发送，无法删除'});
          uploads.delete(id);
          return sendJson(res, 200, {ok: true});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/message-image') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const message = String(url.searchParams.get('message') || '').trim();
        const index = Number(url.searchParams.get('index') || 0);
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!message || message.length > 300) return sendJson(res, 400, {ok: false, error: '消息 ID 无效'});
        if (!Number.isInteger(index) || index < 0 || index > 63) return sendJson(res, 400, {ok: false, error: '图片编号无效'});
        const cacheKey = `${conversation}|${message}|${index}`;
        let cached = messageImageCache.get(cacheKey);
        if (!cached) {
          let image = null;
          try {
            image = await readMessageImage(database, {conversationId: conversation, messageId: message, index});
          } catch (error) {
            return sendJson(res, 500, {ok: false, error: `读取图片失败：${error.message}`});
          }
          if (!image) return sendJson(res, 404, {ok: false, error: '图片不存在'});
          cached = {
            mimeType: image.mimeType,
            data: image.data,
            etag: `"${createHash('sha1').update(image.data).digest('hex')}"`
          };
          keepMessageImage(cacheKey, cached);
        }
        if (String(req.headers['if-none-match'] || '') === cached.etag) {
          res.writeHead(304, {etag: cached.etag, 'cache-control': 'private, max-age=3600'});
          return res.end();
        }
        res.writeHead(200, {
          'content-type': cached.mimeType,
          'content-length': cached.data.length,
          'cache-control': 'private, max-age=3600',
          etag: cached.etag,
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer'
        });
        return res.end(cached.data);
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/stream') {
        return handleStreamRequest(req, res, url);
      }

      // ---------- Bot 模式（M0/M1）：/api/execution/bots/*（设计 §7；鉴权沿用外层门禁）----------
      if (url.pathname === '/api/execution/bots' || url.pathname.startsWith('/api/execution/bots/')) {
        await handleBotRoutes(req, res, url, {hostHeader, access});
        return;
      }

      // 首页首屏的 pending 快照：与 /api/execution/notifications 同一口径（运行中
      // 主会话的等待回答 / 工具授权交互，去重 + Bot 归属注解；botMode 关闭时经
      // annotateBotFeed 过滤 Bot 项）。
      function pendingInteractionsSnapshot(data) {
        const sessionMap = new Map();
        for (const project of Array.isArray(data.allProjects) ? data.allProjects : []) {
          for (const session of Array.isArray(project?.sessions) ? project.sessions : []) {
            if (!session?.id) continue;
            sessionMap.set(String(session.id), {
              title: String(session.title || ''),
              projectName: String(project.name || ''),
              running: Boolean(session.running)
            });
          }
        }
        const pending = [];
        const seenInteractions = new Set();
        for (const active of Array.isArray(data.active) ? data.active : []) {
          const id = String(active?.id || '').trim();
          if (!id || !CONVERSATION_ID.test(id)) continue;
          const watch = interactionsWatchFor(id);
          const list = Array.isArray(watch?.interactions) ? watch.interactions : [];
          for (const item of list) {
            const key = String(item?.interactionId || '').trim();
            if (!key || seenInteractions.has(key)) continue;
            const target = String(item?.ownerConversationId || id).trim();
            const info = sessionMap.get(target) || sessionMap.get(id) || {};
            const entry = notificationPendingItem(item, {
              conversationId: id,
              conversationTitle: info.title || String(active?.title || ''),
              projectName: info.projectName || String(active?.projectName || '')
            });
            if (!entry) continue;
            seenInteractions.add(key);
            pending.push(entry);
          }
        }
        if (!pending.length) return pending;
        try {
          const annotated = annotateBotFeed({
            feed: {pending, events: [], active: []},
            botModeEnabled: () => botStore.botModeEnabled(),
            bots: botStore.listBots(),
            botSessions: readBotSessionsJson(),
            runs: [],
            automations: botStore.listAutomations(),
            sessions: sessionMap,
            resolveTurnId: () => '',
            window: null,
            synthesizeEvents: false,
            now: () => Math.floor(Number(now()) || Date.now())
          });
          if (annotated && Array.isArray(annotated.pending)) return annotated.pending;
        } catch (error) {
          log(`home pending annotate failed: ${error?.message || error}`);
        }
        return pending;
      }

      // 首页首屏聚合（GET /api/execution/home）：overview + 服务端设置 + Bot 列表 +
      // 待办快照一次返回，页面据此一次渲染首页三栏——不再分别等 overview /
      // settings / bots / notifications 四个接口逐个到达而多次重排。之后的轮询
      // 仍走各自的接口（overview etag / bots / notifications / settings）。
      if (req.method === 'GET' && url.pathname === '/api/execution/home') {
        const stamp = now();
        const settingsSnapshot = settingsStore.snapshot();
        const settingsVersion = settingsSnapshot.version;
        const host = hostIdentity(enforcement.settings);
        try {
          const snapshot = await overviewSnapshot();
          const data = snapshot.data || {};
          let bots = {ok: true, available: false, bots: [], pending: {question: 0, approval: 0}};
          try { bots = await botsListPayload(); } catch (error) { log(`home bots failed: ${error?.message || error}`); }
          let pending = [];
          try { pending = pendingInteractionsSnapshot(data); } catch (error) { log(`home pending failed: ${error?.message || error}`); }
          return sendJson(res, 200, {
            ok: true,
            etag: snapshot.etag,
            now: stamp,
            mode: snapshot.mode,
            settingsVersion,
            settings: settingsSnapshot.settings || {},
            host,
            exists: data.exists,
            selected: data.selected,
            projects: annotateBotProjects(data.projects),
            active: annotateBotSessions(data.active),
            bots,
            notifications: {ok: true, pending}
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取首页数据失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/overview') {
        const etagParam = String(url.searchParams.get('etag') || '').trim();
        const stamp = now();
        const settingsVersion = settingsStore.snapshot().version;
        const host = hostIdentity(enforcement.settings);
        try {
          const snapshot = await overviewSnapshot();
          const mode = snapshot.mode;
          const etag = snapshot.etag;
          if (etagParam && etagParam === etag) {
            return sendJson(res, 200, {ok: true, unchanged: true, etag, now: stamp, mode, settingsVersion, host});
          }
          const data = snapshot.data;
          return sendJson(res, 200, {
            ok: true, etag, now: stamp, mode, settingsVersion, host,
            exists: data.exists,
            selected: data.selected,
            projects: annotateBotProjects(data.projects),
            active: annotateBotSessions(data.active)
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取执行概览失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/notifications') {
        const stamp = Math.floor(Number(now()) || Date.now());
        const settingsVersion = settingsStore.snapshot().version;
        const host = hostIdentity(enforcement.settings);
        const rawSince = String(url.searchParams.get('since') || '').trim();
        const sinceMs = /^\d{1,16}$/.test(rawSince) ? Number(rawSince) : 0;
        try {
          const snapshot = await overviewSnapshot();
          const data = snapshot.data || {};
          const sessionMap = new Map();
          for (const project of Array.isArray(data.allProjects) ? data.allProjects : []) {
            for (const session of Array.isArray(project?.sessions) ? project.sessions : []) {
              if (!session?.id) continue;
              sessionMap.set(String(session.id), {
                title: String(session.title || ''),
                projectName: String(project.name || ''),
                running: Boolean(session.running)
              });
            }
          }
          // Pending interactions of every running main conversation, deduped by
          // interactionId (a subagent approval shows up on both the parent's and
          // the child's watch); the target is always the parent conversation.
          const pending = [];
          const seenInteractions = new Set();
          for (const active of Array.isArray(data.active) ? data.active : []) {
            const id = String(active?.id || '').trim();
            if (!id || !CONVERSATION_ID.test(id)) continue;
            const watch = interactionsWatchFor(id);
            const list = Array.isArray(watch?.interactions) ? watch.interactions : [];
            for (const item of list) {
              const key = String(item?.interactionId || '').trim();
              if (!key || seenInteractions.has(key)) continue;
              const target = String(item?.ownerConversationId || id).trim();
              const info = sessionMap.get(target) || sessionMap.get(id) || {};
              const entry = notificationPendingItem(item, {
                conversationId: id,
                conversationTitle: info.title || String(active?.title || ''),
                projectName: info.projectName || String(active?.projectName || '')
              });
              if (!entry) continue;
              seenInteractions.add(key);
              pending.push(entry);
            }
          }
          // Finished runs since the App's cursor. The first request (no since)
          // is a baseline: it only returns the cursor and the pending snapshot.
          const eventUntil = Math.max(0, stamp - NOTIFY_SETTLE_MS);
          let since = eventUntil;
          let initial = true;
          if (sinceMs > 0 && sinceMs <= stamp) {
            initial = false;
            since = sinceMs;
          }
          const floor = eventUntil - NOTIFY_LOOKBACK_MS;
          if (since < floor) since = floor;
          const events = [];
          const deferredAt = [];
          let cursor = eventUntil;
          if (!initial) {
            const runs = await readFinishedRuns(database, {
              since, until: eventUntil, limit: NOTIFY_MAX_EVENTS, overlapMs: NOTIFY_OVERLAP_MS
            });
            for (const run of runs) {
              const session = sessionMap.get(run.conversationId);
              if (!session) continue; // subagent or non-main conversation
              const event = notificationEventFromRun(run, session);
              if (!event) continue;
              // A queued follow-up turn means the task has not really stopped:
              // leave the cursor before this run so the next poll re-checks it.
              let queuedTurns = 0;
              try {
                const queued = await queueForLive(run.conversationId);
                queuedTurns = Array.isArray(queued?.turns) ? queued.turns.length : 0;
              } catch { queuedTurns = 0; }
              if (queuedTurns > 0) {
                deferredAt.push(Number(run.updatedAt) || 0);
                continue;
              }
              events.push(event);
            }
            if (deferredAt.length) {
              const hold = Math.min(...deferredAt) - 1;
              cursor = Math.max(since, Math.min(eventUntil, hold));
            }
            events.sort((a, b) => a.at - b.at || String(a.id).localeCompare(String(b.id)));
          }
          // Live-activity snapshot: running main conversations and what each
          // is doing right now (the App's ongoing "task running" notification).
          // Not cursor-based — it is the current state and vanishes once no
          // task runs. Only the 20 most recently updated sessions are sent; a
          // session whose live state cannot be read counts as waiting.
          const running = [];
          for (const active of Array.isArray(data.active) ? data.active : []) {
            const id = String(active?.id || '').trim();
            if (!id || !CONVERSATION_ID.test(id) || !sessionMap.has(id)) continue;
            running.push(active);
          }
          running.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || String(a.id).localeCompare(String(b.id)));
          const liveStates = await Promise.all(running.slice(0, NOTIFY_ACTIVE_MAX).map((active) =>
            readExecutionLiveState(database, String(active.id).trim()).catch(() => ({state: 'idle'}))));
          const activeItems = [];
          for (let i = 0; i < liveStates.length; i += 1) {
            const entry = notificationActiveItem(running[i], liveStates[i]);
            if (entry) activeItems.push(entry);
          }
          // Bot 通知注解（M2，E2E §5.11）：自动化 run → bot_done/bot_failed（抑制通用
          // done/failed，缺失注解的终态由 runs.jsonl 合成 botrun:<runId>）；手动 Bot 会话
          // 保留 done/failed + botId/botName；pending/active 附 Bot 归属；botMode 关闭时
          // 过滤全部 Bot 项。首次基线（无 since）不合成事件。注解失败降级为原始 feed。
          let feedPending = pending;
          let feedEvents = events;
          let feedActive = activeItems;
          try {
            let botRuns = [];
            if (!initial) {
              try {
                botRuns = botStore.readRuns({
                  since: Math.max(0, since - NOTIFY_OVERLAP_MS - 60 * 1000),
                  limit: 200
                });
              } catch { botRuns = []; }
            }
            let turnIdMap = new Map();
            if (!initial && events.length) {
              try { turnIdMap = await botTurnIdMapForRuns(events.map((event) => event.runId)); } catch { turnIdMap = new Map(); }
            }
            const annotated = annotateBotFeed({
              feed: {pending, events, active: activeItems},
              botModeEnabled: () => botStore.botModeEnabled(),
              bots: botStore.listBots(),
              botSessions: readBotSessionsJson(),
              runs: botRuns,
              automations: botStore.listAutomations(),
              sessions: sessionMap,
              resolveTurnId: (dbRunId) => turnIdMap.get(String(dbRunId || '').trim()) || '',
              window: initial ? null : {since, until: eventUntil, overlapMs: NOTIFY_OVERLAP_MS},
              synthesizeEvents: !initial,
              now: () => stamp
            });
            if (annotated && typeof annotated === 'object') {
              if (Array.isArray(annotated.pending)) feedPending = annotated.pending;
              if (Array.isArray(annotated.events)) feedEvents = annotated.events;
              if (Array.isArray(annotated.active)) feedActive = annotated.active;
            }
          } catch (error) {
            log(`notifications bot annotate failed: ${error?.message || error}`);
          }
          return sendJson(res, 200, {
            ok: true,
            now: stamp,
            cursor: String(cursor),
            host,
            settingsVersion,
            pending: feedPending,
            events: feedEvents,
            active: feedActive
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取通知事件失败：${error.message}`});
        }
      }

      // Lightweight pending-interaction counts for the Web session list badges.
      // Unlike the App notification feed it carries no cursor / events / active
      // snapshot — only per-conversation {approval, question} counts of running
      // main conversations. The page polls it on its own short cadence.
      if (req.method === 'GET' && url.pathname === '/api/execution/interactions/pending') {
        const stamp = Math.floor(Number(now()) || Date.now());
        try {
          const snapshot = await overviewSnapshot();
          const data = snapshot.data || {};
          const watches = [];
          for (const active of Array.isArray(data.active) ? data.active : []) {
            const id = String(active?.id || '').trim();
            if (!id || !CONVERSATION_ID.test(id)) continue;
            const watch = interactionsWatchFor(id);
            watches.push({id, interactions: Array.isArray(watch?.interactions) ? watch.interactions : []});
          }
          return sendJson(res, 200, {ok: true, now: stamp, pending: pendingInteractionSummary(watches)});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取待处理交互失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/trace') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        if (!CONVERSATION_ID.test(conversation)) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
        }
        const etagParam = String(url.searchParams.get('etag') || '').trim();
        const before = String(url.searchParams.get('before') || '').trim();
        const rawMinRounds = Number(url.searchParams.get('minRounds'));
        const rawMaxSteps = Number(url.searchParams.get('maxSteps'));
        const minRounds = Number.isFinite(rawMinRounds) && rawMinRounds > 0 ? Math.min(100, Math.max(1, Math.floor(rawMinRounds))) : 24;
        const maxSteps = Number.isFinite(rawMaxSteps) && rawMaxSteps > 0 ? Math.min(1000, Math.max(10, Math.floor(rawMaxSteps))) : 240;
        const stamp = now();
        const mode = readMode();
        const settingsVersion = settingsStore.snapshot().version;
        const host = hostIdentity(enforcement.settings);
        try {
          const result = await ensureTraceEntry(conversation);
          const entry = result?.entry || null;
          if (!entry) {
            const preview = await readForkPreviewTrace(conversation);
            if (preview) {
              const light = preview.light;
              const revision = preview.revision;
              const sliced = sliceTraceWindow(light, {conversationId: conversation, before, minRounds, maxSteps});
              const responseCore = {
                conversationId: conversation,
                revision,
                mode,
                conversation: light.conversation || null,
                navigation: light.navigation || null,
                live: light.live || {state: 'idle'},
                steps: sliced.steps,
                window: sliced.window
              };
              const etag = shortHash(responseCore);
              if (etagParam && etagParam === etag) {
                return sendJson(res, 200, {
                  ok: true, unchanged: true, etag, now: stamp, mode, settingsVersion, host,
                  conversationId: conversation, revision, detailMode: 'lazy', exists: true, pending: false
                });
              }
              return sendJson(res, 200, {
                ok: true, etag, now: stamp, mode, settingsVersion, host,
                exists: true, pending: false, detailMode: 'lazy',
                ...responseCore
              });
            }
            const exists = Boolean(result?.exists);
            const pending = Boolean(result?.pending);
            const etag = shortHash({conversationId: conversation, exists, pending, mode});
            if (etagParam && etagParam === etag) {
              return sendJson(res, 200, {
                ok: true, unchanged: true, etag, now: stamp, mode, settingsVersion, host,
                conversationId: conversation, revision: '', detailMode: 'lazy', exists, pending
              });
            }
            return sendJson(res, 200, {
              ok: true, etag, now: stamp, mode, settingsVersion, host, exists, pending,
              conversationId: conversation, revision: '', detailMode: 'lazy',
              conversation: null, navigation: null, live: {state: 'idle'}, steps: [], window: null
            });
          }
          const light = entry.light;
          const revision = entry.revision;
          const sliced = sliceTraceWindow(light, {conversationId: conversation, before, minRounds, maxSteps});
          const responseCore = {
            conversationId: conversation,
            revision,
            mode,
            conversation: light.conversation || null,
            navigation: light.navigation || null,
            live: light.live || {state: 'idle'},
            steps: sliced.steps,
            window: sliced.window
          };
          const etag = shortHash(responseCore);
          if (etagParam && etagParam === etag) {
            return sendJson(res, 200, {
              ok: true, unchanged: true, etag, now: stamp, mode, settingsVersion, host,
              conversationId: conversation, revision, detailMode: 'lazy', exists: true, pending: false
            });
          }
          return sendJson(res, 200, {
            ok: true, etag, now: stamp, mode, settingsVersion, host,
            exists: true, pending: false, detailMode: 'lazy',
            ...responseCore
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取会话轨迹失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/call') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        if (!CONVERSATION_ID.test(conversation)) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
        }
        const roundId = String(url.searchParams.get('round') || '').trim();
        if (!validStepId(roundId)) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '步骤 ID 无效'});
        }
        const rawIndex = url.searchParams.get('index');
        let index = null;
        if (rawIndex !== null && String(rawIndex).trim() !== '') {
          const parsed = Number(rawIndex);
          if (!Number.isInteger(parsed) || parsed < 0) {
            return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '调用序号无效'});
          }
          index = parsed;
        }
        const callParam = String(url.searchParams.get('call') || '').trim();
        if (callParam && !validStepId(callParam)) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '调用 ID 无效'});
        }
        const etagParam = String(url.searchParams.get('etag') || '').trim();
        const stamp = now();
        const mode = readMode();
        const settingsVersion = settingsStore.snapshot().version;
        const host = hostIdentity(enforcement.settings);
        try {
          const result = await ensureTraceEntry(conversation);
          let entry = result?.entry || null;
          let fileChanges = entry?.fileChanges || null;
          if (!entry) {
            const preview = await readForkPreviewTrace(conversation).catch(() => null);
            if (preview?.trace) {
              entry = {id: conversation, trace: preview.trace};
              fileChanges = preview.fileChanges || null;
            }
          }
          if (!entry) {
            return sendJson(res, 404, {ok: false, code: 'step_not_found', error: '步骤不存在或已更新'});
          }
          const detail = traceCallDetail(entry.trace, fileChanges, {roundId, index, callId: callParam});
          if (!detail) {
            return sendJson(res, 404, {ok: false, code: 'step_not_found', error: '步骤不存在或已更新'});
          }
          const etag = shortHash({conversationId: conversation, mode, ...detail});
          if (etagParam && etagParam === etag) {
            return sendJson(res, 200, {
              ok: true, unchanged: true, etag, now: stamp, mode, settingsVersion, host,
              conversationId: conversation, round: detail.round, index: detail.index,
              call: detail.call, detailHash: detail.detailHash
            });
          }
          return sendJson(res, 200, {
            ok: true, etag, now: stamp, mode, settingsVersion, host,
            conversationId: conversation,
            ...detail
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取步骤详情失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/live') {
        let conversation = String(url.searchParams.get('conversation') || '').trim();
        const etagParam = String(url.searchParams.get('etag') || '').trim();
        const stamp = now();
        const mode = readMode();
        const settingsVersion = settingsStore.snapshot().version;
        const host = hostIdentity(enforcement.settings);
        try {
          if (!conversation) {
            try {
              const snapshot = await overviewSnapshot();
              conversation = String(snapshot.data.selected || '').trim();
            } catch { conversation = ''; }
          }
          if (conversation && !CONVERSATION_ID.test(conversation)) {
            return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
          }
          let revision = '';
          let exists = false;
          let pending = false;
          let live = {state: 'idle'};
          if (conversation) {
            const meta = await ensureRevision(conversation);
            revision = meta?.revision || '';
            exists = meta?.exists !== false;
            pending = Boolean(meta?.pending);
            const forkPreview = (!meta || meta.exists === false || meta.pending) ? forkPreviewFor(conversation) : null;
            if (forkPreview) {
              exists = true;
              pending = false;
              revision = forkPreviewRevision(forkPreview);
            }
            const entry = traceCache.get(conversation);
            if (entry && entry.revision === revision && entry.mode === mode) {
              live = entry.live || {state: 'idle'};
              traceCache.delete(conversation);
              traceCache.set(conversation, entry);
            } else if (exists && !pending) {
              try { live = await readExecutionLiveState(database, conversation); } catch { live = {state: 'idle'}; }
            }
          }
          const interactions = conversation && exists && !pending
            ? (interactionsWatchFor(conversation)?.interactions || [])
            : [];
          const queue = conversation && exists && !pending
            ? await queueForLive(conversation)
            : {turns: [], queueRevision: 0};
          const etag = shortHash({conversation: conversation || null, exists, pending, revision, live, interactions, queue, mode});
          if (etagParam && etagParam === etag) {
            return sendJson(res, 200, {
              ok: true, unchanged: true, etag, now: stamp, mode, settingsVersion, host,
              conversationId: conversation || null, traceRevision: revision
            });
          }
          return sendJson(res, 200, {
            ok: true, etag, now: stamp, mode, settingsVersion, host,
            conversationId: conversation || null, exists, pending,
            traceRevision: revision, live, interactions, queue
          });
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取实时状态失败：${error.message}`});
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
              turns: decorateQueuedTurns(id, result?.turns),
              queueRevision: Number(result?.queueRevision) || 0
            };
          } catch (error) {
            return {turns: [], queueRevision: 0, error: String(error?.message || error)};
          }
        };
        const previewId = conversation || memo?.selected || '';
        const preview = previewId ? interactionsWatchFor(previewId) : emptyWatch;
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
          rememberSubagentParent(state.selected || '', state.trace);
          const watchId = state.selected || previewId || '';
          const watch = watchId ? interactionsWatchFor(watchId) : emptyWatch;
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
          if (result?.changed) {
            broadcastStreamSettings();
            // botMode 开关即时同步调度器门控（开启后 once 补跑 / 到点恢复；关闭后 skip）。
            if (key === 'botMode') retickBotScheduler();
          }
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
          if (result?.changed) {
            broadcastStreamSettings();
            if (Array.isArray(result.adopted) && result.adopted.includes('botMode')) retickBotScheduler();
          }
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 500, {ok: false, error: String(error?.message || error)});
        }
      }

      // ---------- voice (Voice Input / Voice Chat), docs/remote-voice-design.md ----------

      if (req.method === 'GET' && url.pathname === '/api/execution/voice/status') {
        try {
          const value = await voiceApi.status();
          return sendJson(res, 200, {...value, ok: true});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/stt') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let pcm;
        let language = String(url.searchParams.get('language') || '').trim();
        try {
          const raw = await readRawBody(req, VOICE_MAX_PCM_BYTES + 512 * 1024);
          if (contentType.includes('application/json')) {
            let body;
            try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, {ok: false, error: '请求格式无效'}); }
            pcm = Buffer.from(String(body.pcmBase64 || body.audio || ''), 'base64');
            if (!language) language = String(body.language || '').trim();
          } else {
            pcm = raw;
          }
        } catch (error) {
          return sendJson(res, 413, {ok: false, code: 'too_large', error: '录音过长或请求体过大（最多 60 秒）'});
        }
        try {
          const result = await voiceApi.transcribe({pcm, language: language || 'zh'});
          return sendJson(res, 200, {ok: true, text: result.text});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      // 流式语音输入：start 打开 StreamStt 会话，audio 按 seq 并发增量上传（服务端重排
      // 后写入引擎），stop 返回最终文本；录音期间即可完成识别，松开后只等尾部结果。
      if (req.method === 'POST' && url.pathname === '/api/execution/voice/stt/start') {
        if (typeof voiceApi.transcribeOpen !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前语音服务不支持流式转写'});
        }
        const language = String(url.searchParams.get('language') || 'zh').trim() || 'zh';
        try {
          if (voiceSttSessions.size >= 8) {
            const oldest = voiceSttSessions.values().next().value;
            cleanupVoiceSttSession(oldest, {abort: true});
          }
          const stream = await voiceApi.transcribeOpen({language});
          const id = `stt-${randomBytes(9).toString('hex')}`;
          const entry = {id, stream, nextSeq: 0, pending: new Map(), closed: false, gapTimer: null, ttlTimer: null, writeError: null};
          entry.ttlTimer = setTimeout(() => cleanupVoiceSttSession(entry, {abort: true}), VOICE_STT_SESSION_TTL_MS);
          try { entry.ttlTimer.unref?.(); } catch { /* ignore */ }
          voiceSttSessions.set(id, entry);
          return sendJson(res, 200, {ok: true, sessionId: id});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/stt/audio') {
        const sessionId = String(url.searchParams.get('sessionId') || '').trim();
        const entry = voiceSttSessions.get(sessionId);
        if (!entry || entry.closed) {
          return sendJson(res, 404, {ok: false, code: 'not_found', error: '语音输入会话不存在或已结束'});
        }
        let bytes;
        try {
          bytes = await readRawBody(req, VOICE_STT_CHUNK_LIMIT);
        } catch {
          return sendJson(res, 413, {ok: false, code: 'too_large', error: '音频块过大'});
        }
        if (!bytes.length) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '音频为空'});
        try {
          const seqRaw = url.searchParams.get('seq');
          const result = applyVoiceSttChunk(entry, seqRaw === null || seqRaw === '' ? null : seqRaw, bytes);
          if (entry.writeError) {
            const error = entry.writeError;
            return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
          }
          // 顺带返回当前的中间转写文本，让输入区边录边显示（感知延迟更低）
          const latest = typeof entry.stream?.text === 'function' ? entry.stream.text() : null;
          return sendJson(res, 200, {
            ...result,
            ...(latest ? {text: String(latest.text || ''), final: Boolean(latest.final)} : {})
          });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/stt/stop') {
        let body;
        try { body = await readJsonBody(req, 256 * 1024); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const entry = voiceSttSessions.get(String(body.sessionId || '').trim());
        if (!entry || entry.closed) {
          return sendJson(res, 404, {ok: false, code: 'not_found', error: '语音输入会话不存在或已结束'});
        }
        if (body.discard === true) {
          cleanupVoiceSttSession(entry, {abort: true});
          return sendJson(res, 200, {ok: true, discarded: true});
        }
        let finalSeq = null;
        if (body.finalSeq !== undefined && body.finalSeq !== null && body.finalSeq !== '') {
          const parsed = Number(body.finalSeq);
          if (Number.isInteger(parsed) && parsed >= 0) finalSeq = parsed;
        }
        // stop 可携带最后一段尚未发出的音频（seq + pcm16 base64），与停止信号同一趟到达
        if (typeof body.pcm16 === 'string' && body.pcm16 && body.seq !== undefined && body.seq !== null && body.seq !== '') {
          const decoded = Buffer.from(body.pcm16, 'base64');
          if (decoded.length > VOICE_STT_CHUNK_LIMIT * 2) {
            return sendJson(res, 413, {ok: false, code: 'too_large', error: '尾部音频过大'});
          }
          if (decoded.length) {
            try {
              applyVoiceSttChunk(entry, body.seq, decoded);
              if (finalSeq === null) {
                const parsed = Number(body.seq);
                if (Number.isInteger(parsed) && parsed >= 0) finalSeq = parsed;
              }
            } catch (error) {
              return sendJson(res, Number(error?.statusCode) || 400, {ok: false, code: error?.code || '', error: String(error?.message || error)});
            }
            if (entry.writeError) {
              const error = entry.writeError;
              cleanupVoiceSttSession(entry, {abort: true});
              return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
            }
          }
        }
        // 等待仍在途的分块补齐到 finalSeq（重复 seq 幂等，缺口最多等 1.5 s）
        if (finalSeq !== null) {
          const deadline = Date.now() + VOICE_STT_FINISH_WAIT_MS;
          while (!entry.closed && !entry.writeError && entry.nextSeq <= finalSeq && Date.now() < deadline) {
            await sleep(20);
          }
        }
        if (entry.writeError) {
          const error = entry.writeError;
          cleanupVoiceSttSession(entry, {abort: true});
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
        // 收尾时把乱序缓存中的分块按 seq 写入（忽略缺口），再结束识别拿到最终文本
        for (const key of [...entry.pending.keys()].sort((a, b) => a - b)) {
          try { entry.stream.write(entry.pending.get(key)); } catch { break; }
        }
        entry.pending.clear();
        try {
          const result = await entry.stream.finish();
          cleanupVoiceSttSession(entry);
          return sendJson(res, 200, {ok: true, text: String(result?.text || '')});
        } catch (error) {
          cleanupVoiceSttSession(entry, {abort: true});
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/call/start') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          // 语音绑定 Bot（M4 / §5.8）：带 botId 时先 ensure-home 得到 sessionId，并受 Bot 模式
          // 门控（关闭 403 / Bot 不存在 404）；不带 botId 时行为不变；会话命中 Bot 映射时
          // 补 botName 供 voice instructions 提示（仅 Bot 模式开启时）。
          let sessionId = String(body.sessionId || '').trim();
          let title = String(body.title || '');
          let workspace = String(body.workspace || '');
          const botIdRaw = String(body.botId || '').trim();
          let botName = '';
          if (botIdRaw) {
            if (!botStore.botModeEnabled()) {
              return sendJson(res, 403, {ok: false, code: 'bot_mode_disabled', error: 'Bot 模式未开启'});
            }
            let bot;
            try {
              bot = botStore.getBot(botIdRaw);
            } catch (error) {
              const status = Number(error?.statusCode) || (error?.code === 'bot_not_found' ? 404 : 400);
              const code = error?.code || (status === 404 ? 'bot_not_found' : 'invalid_request');
              return sendJson(res, status, {ok: false, code, error: String(error?.message || 'Bot 不存在')});
            }
            const home = await botStore.ensureHome(bot.id);
            const homeSid = String(home?.chat?.sessionId || '').trim();
            if (!homeSid) {
              return sendJson(res, 502, {ok: false, code: 'session_create_failed', error: '准备 Home Chat 失败'});
            }
            sessionId = homeSid;
            botName = String(bot.name || '');
            if (!workspace) workspace = String(bot.workspace || '');
            if (!title) title = String(home?.chat?.title || 'Home Chat');
          } else if (sessionId && botStore.botModeEnabled()) {
            try {
              const bot = botStore.findBotBySession(sessionId);
              if (bot?.name) botName = String(bot.name);
            } catch { /* 非 Bot 会话 */ }
          }
          const started = await voiceApi.callStart({
            sessionId,
            language: String(body.language || 'zh'),
            speed: body.speed,
            voiceId: String(body.voiceId || ''),
            audioFormat: String(body.audioFormat || ''),
            title,
            workspace,
            ...(botName ? {botName} : {})
          });
          return sendJson(res, 200, {ok: true, ...started});
        } catch (error) {
          log(`voice call start failed: code=${error?.code || ''} ${String(error?.message || error)}`);
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/call/config') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          if (typeof voiceApi.callConfigure !== 'function') {
            return sendJson(res, 501, {ok: false, error: '当前语音服务不支持通话中配置'});
          }
          const result = voiceApi.callConfigure(body.callId, {
            voiceId: body.voiceId,
            speed: body.speed,
            language: body.language,
            audioFormat: body.audioFormat
          });
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/call/audio') {
        let body;
        try { body = await readJsonBody(req, 256 * 1024); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          const input = {callId: body.callId, pcmBase64: String(body.pcm16 || body.audio || '')};
          if (body.seq !== undefined) input.seq = body.seq;
          const result = voiceApi.callAudio(input);
          return sendJson(res, 200, {ok: true, ...(result && typeof result === 'object' ? result : {})});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/call/cancel-response') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          voiceApi.callCancelResponse(body.callId);
          return sendJson(res, 200, {ok: true});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/voice/call/stop') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        try {
          voiceApi.callStop(body.callId);
          return sendJson(res, 200, {ok: true});
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 502, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/voice/call/events') {
        const callId = String(url.searchParams.get('callId') || '').trim();
        const send = (event) => {
          try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* client went away */ }
        };
        let unsubscribe;
        try {
          unsubscribe = voiceApi.callEvents(callId, send);
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 404, {ok: false, code: error?.code || '', error: String(error?.message || error)});
        }
        try {
          req.setTimeout(0);
          req.socket?.setTimeout?.(0);
        } catch { /* ignore */ }
        try {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'connection': 'keep-alive',
            'x-accel-buffering': 'no',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer'
          });
          res.flushHeaders?.();
        } catch (error) {
          try { unsubscribe?.(); } catch { /* ignore */ }
          return sendJson(res, 500, {ok: false, error: String(error?.message || error)});
        }
        send({type: 'state', state: 'live', callId});
        const ping = setInterval(() => {
          try {
            const auth = authorizeStreamRequest(req);
            if (!auth.ok) { try { res.end(); } catch { /* ignore */ } return; }
            res.write(': ping\n\n');
          } catch { try { res.end(); } catch { /* ignore */ } }
        }, 20000);
        ping.unref?.();
        let sseCleaned = false;
        const cleanup = () => {
          if (sseCleaned) return;
          sseCleaned = true;
          clearInterval(ping);
          try { unsubscribe?.(); } catch { /* ignore */ }
          // 事件流断开（页面关闭/刷新/被替换）即结束该通话，释放并发额度
          try { if (typeof voiceApi.callStop === 'function') voiceApi.callStop(callId); } catch { /* ignore */ }
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/file') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const requested = String(url.searchParams.get('path') || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        try {
          const workspace = await resolveConversationWorkspace(conversation);
          const image = readWorkspaceImagePreview(workspace, requested, {homeDir});
          if (image) return sendJson(res, 200, {ok: true, ...image});
          const preview = readWorkspacePreview(workspace, requested, {homeDir});
          return sendJson(res, 200, {ok: true, ...preview});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, error: `读取文件失败：${error?.message || error}`});
        }
      }

      // 文件下载到手机（⑮-4）：原样流式返回工作区内的普通文件（≤ 50MB）。
      if (req.method === 'GET' && url.pathname === '/api/execution/file/raw') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const requested = String(url.searchParams.get('path') || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        try {
          const workspace = await resolveConversationWorkspace(conversation);
          const file = resolveWorkspaceFile(workspace, requested, {homeDir});
          if (file.stat.size > RAW_FILE_LIMIT) {
            return sendJson(res, 413, {ok: false, error: `文件过大（最大 ${Math.round(RAW_FILE_LIMIT / 1024 / 1024)}MB）`});
          }
          const name = path.basename(file.real);
          res.writeHead(200, {
            'content-type': rawFileContentType(file.real),
            'content-length': String(file.stat.size),
            'content-disposition': rawFileDisposition(name),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer'
          });
          const stream = fs.createReadStream(file.real);
          stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
          stream.pipe(res);
          return;
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, error: `下载文件失败：${error?.message || error}`});
        }
      }

      // 远程 HTML 预览配置状态：远程控制页进入文件视图时读取，长按 HTML 文件前用它
      // 判断控制台是否已配好预览隧道（未配好时长按保持静默、不弹任何菜单）。
      if (req.method === 'GET' && url.pathname === '/api/execution/html-preview') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        try {
          const settings = readBridgeSettings(root);
          const configured = settings.htmlPreviewTunnel === 'on'
            && validHtmlPreviewTunnelName(settings.htmlPreviewTunnelName)
            && validExecutionHostname(settings.htmlPreviewHostname)
            && hasHtmlPreviewTunnelToken(root);
          const state = configured ? (readHtmlPreviewTunnelState(root) || {}) : {};
          return sendJson(res, 200, {ok: true, configured, ready: configured && state.status === 'running'});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取远程 HTML 预览状态失败：${error?.message || error}`});
        }
      }

      // 远程 HTML 预览：把工作区内的 HTML 文件登记到回环预览服务，返回经桥接后台
      // 固定隧道发布的公网链接（/p/<随机 slug>/<文件名>，24 小时滑动有效）。
      // 文件路径由会话工作区解析并限定在工作区内（resolveWorkspaceFile）。
      if (req.method === 'POST' && url.pathname === '/api/execution/html-preview') {
        if (!enforceWorkspaceRate(res, 'write', req, hostHeader, access)) return;
        let body;
        try { body = await readJsonBody(req, 4096); } catch (error) { return sendJson(res, 400, {ok: false, code: 'invalid_request', error: String(error?.message || error)}); }
        const conversation = String(body?.conversation || '').trim();
        const requested = String(body?.path || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!requested) return sendJson(res, 400, {ok: false, error: '缺少文件路径'});
        try {
          const workspace = await resolveConversationWorkspace(conversation);
          const file = resolveWorkspaceFile(workspace, requested, {homeDir});
          if (!/\.html?$/i.test(file.real)) return sendJson(res, 400, {ok: false, error: '仅支持远程预览 .html / .htm 文件'});
          const settings = readBridgeSettings(root);
          if (settings.htmlPreviewTunnel !== 'on') {
            return sendJson(res, 409, {ok: false, code: 'html_preview_disabled', error: '远程 HTML 预览未开启：请先在桥接控制台「远程控制 → 远程 HTML 预览」中开启隧道'});
          }
          const state = readHtmlPreviewTunnelState(root) || {};
          if (state.status !== 'running' || !settings.htmlPreviewHostname) {
            const pending = state.status === 'starting';
            return sendJson(res, 409, {
              ok: false,
              code: 'html_preview_tunnel_not_ready',
              error: pending ? '远程 HTML 预览隧道正在启动，请稍后重试' : '远程 HTML 预览隧道未运行：请先在桥接控制台「远程控制 → 远程 HTML 预览」中开启隧道'
            });
          }
          const port = Number(settings.htmlPreviewPort) || HTML_PREVIEW_DEFAULT_PORT;
          try {
            await htmlPreview.ensureStarted(port);
          } catch (error) {
            return sendJson(res, 500, {ok: false, code: 'html_preview_server_failed', error: `预览服务启动失败：${String(error?.message || error)}`});
          }
          const entry = htmlPreview.register({filePath: file.real, workspace});
          const previewUrl = htmlPreviewPublicUrl(settings.htmlPreviewHostname, entry.slug, entry.name);
          log(`html preview registered: ${file.relative} (slug ${entry.slug.slice(0, 6)}…)`);
          return sendJson(res, 200, {
            ok: true,
            url: previewUrl,
            slug: entry.slug,
            name: entry.name,
            path: file.displayPath,
            expiresAt: new Date(entry.expiresAt).toISOString()
          });
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, error: `生成远程预览失败：${error?.message || error}`});
        }
      }

      // 导出文件保存到服务端目录（导出长图 / 导出 Markdown）：用户选择保存路径后写入电脑。
      if (req.method === 'POST' && url.pathname === '/api/execution/export/save') {
        if (!enforceWorkspaceRate(res, 'write', req, hostHeader, access)) return;
        let body;
        try { body = await readJsonBody(req, EXPORT_SAVE_BODY_LIMIT); } catch (error) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: String(error?.message || error)});
        }
        const kind = body.kind === 'markdown' ? 'markdown' : (body.kind === 'image' ? 'image' : '');
        if (!kind) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '导出类型无效'});
        const rawDir = String(body.dir || '').trim();
        if (!rawDir || !path.isAbsolute(rawDir) || rawDir.length > 1024) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '请选择保存路径（服务端目录）'});
        }
        let dirReal = '';
        try {
          dirReal = fs.realpathSync(rawDir);
          if (!fs.statSync(dirReal).isDirectory()) throw new Error('not a directory');
        } catch {
          return sendJson(res, 404, {ok: false, code: 'dir_not_found', error: `保存目录不存在：${rawDir}`});
        }
        let buffer = null;
        if (kind === 'image') {
          const data = typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
          if (!data) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '缺少图片数据'});
          if (data.length > EXPORT_IMAGE_MAX_BASE64) return sendJson(res, 413, {ok: false, code: 'too_large', error: '图片过大（最大 30MB）'});
          try { buffer = Buffer.from(data, 'base64'); } catch { buffer = null; }
          if (!buffer?.length) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '图片数据无效'});
        } else {
          const content = typeof body.content === 'string' ? body.content : '';
          if (!content.trim()) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: 'Markdown 内容为空'});
          if (content.length > EXPORT_MARKDOWN_MAX_CHARS) return sendJson(res, 413, {ok: false, code: 'too_large', error: 'Markdown 内容过大（最大 2MB）'});
          buffer = Buffer.from(content, 'utf8');
        }
        try {
          const file = exportSaveTarget(dirReal, body.filename, kind);
          atomic(file, buffer);
          log(`export save ok kind=${kind} dir=${path.basename(dirReal)} size=${buffer.length}`);
          return sendJson(res, 200, {ok: true, path: file, size: buffer.length});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          log(`export save failed kind=${kind} code=${error?.code || ''}`);
          return sendJson(res, status, {ok: false, code: typeof error?.code === 'string' ? error.code : 'write_failed', error: `保存失败：${String(error?.message || error)}`});
        }
      }

      // 消息内 URL 链接预览（⑬-1）：服务端抓取（SSRF 防护）+ LRU 缓存；失败静默返回 ok:false。
      if (req.method === 'GET' && url.pathname === '/api/execution/link-preview') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const target = String(url.searchParams.get('url') || '').trim();
        if (!/^https?:\/\//i.test(target) || target.length > 2048) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '链接无效'});
        }
        // 总开关（ui settings linkPreview.enabled，默认开）：关闭后不发任何外网抓取请求。
        if (settingsStore.snapshot().settings?.linkPreview?.enabled === false) {
          return sendJson(res, 200, {ok: false, code: 'disabled'});
        }
        try {
          const result = await linkPreviewFor(target);
          return sendJson(res, 200, result);
        } catch {
          return sendJson(res, 200, {ok: false, code: 'preview_failed'});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/workspace-files') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const requestedWorkspace = String(url.searchParams.get('workspace') || '').trim();
        const query = String(url.searchParams.get('q') || '').trim().slice(0, 200);
        if (conversation && !CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        try {
          let workspace = requestedWorkspace;
          if (conversation && !workspace) workspace = await resolveConversationWorkspace(conversation);
          const listed = listWorkspaceEntries(workspace, query, {limit: WORKSPACE_LIST_LIMIT});
          return sendJson(res, 200, {ok: true, ...listed});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, error: String(error?.message || error)});
        }
      }

      // 新建会话：浏览服务端电脑的任意目录（目录选择器）
      if (req.method === 'GET' && url.pathname === '/api/execution/dirs') {
        const requested = url.searchParams.get('path') || '';
        try {
          const listed = listServerDirectories(requested, {homeDir: os.homedir()});
          return sendJson(res, 200, {ok: true, ...listed});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, error: `读取目录失败：${error?.message || error}`});
        }
      }

      // ---------- workspace panel: file tree + git routes (all behind /api auth guard) ----------
      if (req.method === 'GET' && url.pathname === '/api/execution/workspace/tree') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const dir = url.searchParams.get('dir') || '';
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const tree = await workspaceTreePayload(workspace, dir);
          return sendJson(res, 200, {ok: true, ...tree});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/status') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const snapshot = await git.status(workspace);
          return sendJson(res, 200, {ok: true, ...snapshot});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/diff') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const filePath = String(url.searchParams.get('path') || '');
        const scope = String(url.searchParams.get('scope') || 'unstaged');
        const commit = String(url.searchParams.get('commit') || '');
        const origPath = String(url.searchParams.get('origPath') || '');
        const base = String(url.searchParams.get('base') || '');
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.diff(workspace, {path: filePath, scope, commit, origPath, base});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/log') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.log(workspace, {limit: url.searchParams.get('limit'), skip: url.searchParams.get('skip')});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/commit') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const sha = String(url.searchParams.get('sha') || '');
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.commitDetail(workspace, {sha});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      // 文件历史版本（⑪-3）：按文件过滤的提交历史（git log --follow --numstat）。
      if (req.method === 'GET' && url.pathname === '/api/execution/git/file-log') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const filePath = String(url.searchParams.get('path') || '');
        if (!filePath) return sendJson(res, 400, {ok: false, error: '缺少文件路径'});
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.fileLog(workspace, {path: filePath, limit: url.searchParams.get('limit'), skip: url.searchParams.get('skip')});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      // 文件历史版本（⑪-3）：单个提交下该文件的差异（复用 commit diff 的 before/after）。
      if (req.method === 'GET' && url.pathname === '/api/execution/git/file-diff') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const filePath = String(url.searchParams.get('path') || '');
        const sha = String(url.searchParams.get('sha') || '');
        if (!filePath || !sha) return sendJson(res, 400, {ok: false, error: '缺少文件路径或提交'});
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.diff(workspace, {path: filePath, scope: 'commit', commit: sha});
          return sendJson(res, 200, {ok: true, sha, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/branches') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.branches(workspace);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/pr') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const fresh = url.searchParams.get('fresh') === '1';
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.pr(workspace, {fresh});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      // GitHub Issue 列表 / 详情（⑧-5 Issue → 会话），经 gh CLI。
      if (req.method === 'GET' && url.pathname === '/api/execution/git/issues') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const state = String(url.searchParams.get('state') || 'open');
        const limit = url.searchParams.get('limit');
        const fresh = url.searchParams.get('fresh') === '1';
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.issues(workspace, {state, limit, fresh});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/issue') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const number = Number(url.searchParams.get('number') || 0);
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.issueDetail(workspace, {number});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/git/branch-compare') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        try {
          const workspace = await resolveGitWorkspace(conversation);
          const result = await git.branchCompare(workspace);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendGitRouteError(res, error);
        }
      }

      // 工作区面板非 Git 兼容：为会话工作区初始化 Git 仓库（幂等；只作用于会话解析出的 workspace，
      // Bot 会话与普通会话通用；不接受客户端路径）。
      if (req.method === 'POST' && url.pathname === '/api/execution/git/init') {
        if (!enforceWorkspaceRate(res, 'write', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendGitRouteError(res, error); }
        const conversation = String(body.conversation || '').trim();
        let workspace = '';
        try {
          workspace = await resolveGitWorkspace(conversation);
          const result = await git.init(workspace);
          const {status, ...meta} = result;
          log(`workspace git init ok conversation=${conversation} already=${meta.already ? 1 : 0} initialCommit=${meta.initialCommit ? 1 : 0}`);
          return sendJson(res, 200, {...meta, gitInit: meta, status});
        } catch (error) {
          log(`workspace git init failed conversation=${conversation} code=${error?.code || ''}`);
          return sendGitRouteError(res, error, workspace);
        }
      }

      const gitWriteMatch = /^\/api\/execution\/git\/(stage|unstage|discard|commit|push|pull|sync|checkout|fetch|fast-forward|rebase|force-push)$/.exec(url.pathname);
      if (req.method === 'POST' && gitWriteMatch) {
        const action = gitWriteMatch[1];
        if (!enforceWorkspaceRate(res, 'write', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendGitRouteError(res, error); }
        const conversation = String(body.conversation || '').trim();
        let workspace = '';
        try {
          workspace = await resolveGitWorkspace(conversation);
          let result;
          if (action === 'stage') result = await git.stage(workspace, {paths: body.paths, all: body.all === true});
          else if (action === 'unstage') result = await git.unstage(workspace, {paths: body.paths, all: body.all === true});
          else if (action === 'discard') result = await git.discard(workspace, {paths: body.paths});
          else if (action === 'commit') result = await git.commit(workspace, {message: body.message});
          else if (action === 'push') result = await git.push(workspace);
          else if (action === 'pull') result = await git.pull(workspace);
          else if (action === 'sync') result = await git.sync(workspace);
          else if (action === 'checkout') result = await git.checkout(workspace, {branch: body.branch});
          else if (action === 'fast-forward') result = await git.fastForward(workspace);
          else if (action === 'rebase') result = await git.rebase(workspace, {baseRef: body.baseRef});
          else if (action === 'force-push') result = await git.forcePush(workspace);
          else result = await git.fetch(workspace);
          log(`workspace git ${action} ok conversation=${conversation}${body.branch ? ` branch=${String(body.branch).slice(0, 80)}` : ''}${Array.isArray(body.paths) ? ` paths=${body.paths.length}` : ''}`);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          log(`workspace git ${action} failed conversation=${conversation} code=${error?.code || ''}`);
          return sendGitRouteError(res, error, workspace);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/prompt/optimize') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        const prompt = typeof body.prompt === 'string' ? body.prompt : '';
        const conversation = typeof body.conversation === 'string' ? body.conversation.trim() : '';
        const mode = typeof body.mode === 'string' ? body.mode.trim() : '';
        if (!prompt.trim()) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '请输入要优化的提示词'});
        const controller = aiRouteAbort(res);
        const started = now();
        // 微调模式（⑩-4）：服务端固定映射内置指令，不接受客户端指令文本
        const adjust = promptAdjustInstructions(mode);
        try {
          const context = adjust || controller.signal.aborted ? '' : await promptOptimizeContextFor(conversation, prompt);
          if (controller.signal.aborted) {
            log(`prompt optimize cancelled chars=${prompt.length}`);
            return;
          }
          const optimized = await aiAssist.optimizePrompt({
            prompt,
            instructions: aiAssistPrompts().promptOptimize,
            context,
            signal: controller.signal,
            mode: adjust ? mode : ''
          });
          log(`prompt optimize ok chars=${prompt.length} result=${optimized.length} context=${context.length} mode=${adjust ? mode : 'optimize'} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, prompt: optimized});
        } catch (error) {
          if (error?.name === 'AbortError') {
            log(`prompt optimize cancelled chars=${prompt.length}`);
            return;
          }
          log(`prompt optimize failed code=${error?.code || ''} ms=${now() - started}`);
          return sendAiRouteError(res, error);
        }
      }

      // 引导式新建会话（㉖-3）：3–4 问向导答案 + 工作区上下文 → 结构化 prompt（填进输入框，不落盘）。
      if (req.method === 'POST' && url.pathname === '/api/execution/prompt/guided') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        if (typeof aiAssist.generateGuidedPrompt !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持引导式提问'});
        }
        const answers = {
          goal: String(body.goal || '').slice(0, 2000),
          modules: String(body.modules || '').slice(0, 1000),
          constraints: String(body.constraints || '').slice(0, 1000),
          expected: String(body.expected || '').slice(0, 1000)
        };
        if (!answers.goal.trim()) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '请先填写要做的事情（目标）'});
        const controller = aiRouteAbort(res);
        const started = now();
        try {
          let workspace = '';
          try {
            if (body.conversation) workspace = await resolveConversationWorkspace(String(body.conversation).trim());
            if (!workspace && body.workspace) workspace = await resolveCommandWorkspace({workspace: String(body.workspace)});
          } catch { workspace = ''; }
          const context = workspace ? await workspaceContextFor(workspace, answers.goal) : '';
          const prompt = await aiAssist.generateGuidedPrompt({answers, context, signal: controller.signal});
          log(`guided prompt ok goal=${answers.goal.length} context=${context.length} result=${prompt.length} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, prompt});
        } catch (error) {
          if (error?.name === 'AbortError') {
            log('guided prompt cancelled');
            return;
          }
          log(`guided prompt failed code=${error?.code || ''} ms=${now() - started}`);
          return sendAiRouteError(res, error);
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/git/commit-message') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendGitRouteError(res, error); }
        const conversation = String(body.conversation || '').trim();
        const controller = aiRouteAbort(res);
        const started = now();
        let workspace = '';
        try {
          workspace = await resolveGitWorkspace(conversation);
          let diff = await git.stagedDiff(workspace);
          // Nothing staged yet: summarize every uncommitted change (tracked
          // diff + untracked file list) so the ✨ button works before staging.
          if (!diff) diff = await git.changesDiff(workspace);
          const message = await aiAssist.generateCommitMessage({diff, instructions: aiAssistPrompts().commitMessage, signal: controller.signal});
          log(`workspace git commit-message ok conversation=${conversation} diff=${diff.length} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, message});
        } catch (error) {
          if (error?.name === 'AbortError') {
            log(`workspace git commit-message cancelled conversation=${conversation}`);
            return;
          }
          log(`workspace git commit-message failed conversation=${conversation} code=${error?.code || ''}`);
          return sendGitRouteError(res, error, workspace);
        }
      }

      // 会话总结 / 交接：读取会话 trace → user/assistant 文本 → AI 生成交接摘要。
      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/summary') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
        if (typeof aiAssist.generateConversationSummary !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持会话总结'});
        }
        const controller = aiRouteAbort(res);
        const started = now();
        try {
          const transcript = await sessionTranscriptFor(conversation);
          if (!transcript) return sendJson(res, 409, {ok: false, code: 'empty_conversation', error: '这个会话还没有可总结的消息'});
          const summary = await aiAssist.generateConversationSummary({
            transcript,
            signal: controller.signal
          });
          log(`session summary ok conversation=${conversation} transcript=${transcript.length} result=${summary.length} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, summary});
        } catch (error) {
          if (error?.name === 'AbortError') {
            log(`session summary cancelled conversation=${conversation}`);
            return;
          }
          log(`session summary failed conversation=${conversation} code=${error?.code || ''} ms=${now() - started}`);
          return sendAiRouteError(res, error);
        }
      }

      // 对话沉淀为 Cursor Rule / 命令（⑩-1）：读会话 → AI 生成草稿（不落盘，保存走 cursor/save）。
      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/distill') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        const conversation = String(body.conversation || '').trim();
        const kind = body.kind === 'command' ? 'command' : 'rule';
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
        if (typeof aiAssist.generateDistilledMarkdown !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持对话沉淀'});
        }
        const controller = aiRouteAbort(res);
        const started = now();
        try {
          const transcript = await sessionTranscriptFor(conversation);
          if (!transcript) return sendJson(res, 409, {ok: false, code: 'empty_conversation', error: '这个会话还没有可沉淀的消息'});
          const result = await aiAssist.generateDistilledMarkdown({transcript, kind, signal: controller.signal});
          const fallbackName = kind === 'rule' ? 'session-rule' : 'session-command';
          log(`session distill ok conversation=${conversation} kind=${kind} transcript=${transcript.length} result=${result.content.length} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, kind, name: result.name || fallbackName, content: result.content});
        } catch (error) {
          if (error?.name === 'AbortError') {
            log(`session distill cancelled conversation=${conversation}`);
            return;
          }
          log(`session distill failed conversation=${conversation} code=${error?.code || ''} ms=${now() - started}`);
          return sendAiRouteError(res, error);
        }
      }

      // 会话复盘（㉒-6）：机器统计 + 精简 transcript → AI 复盘报告。
      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/retro') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
        if (typeof aiAssist.generateSessionRetrospective !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持会话复盘'});
        }
        const controller = aiRouteAbort(res);
        const started = now();
        try {
          const steps = await sessionStepsFor(conversation);
          if (!steps.length) return sendJson(res, 409, {ok: false, code: 'empty_conversation', error: '这个会话还没有可复盘的内容'});
          const facts = retroFactsFromSteps(steps);
          const transcript = clipSummaryTranscript(transcriptFromSteps(steps), 12000);
          const report = await aiAssist.generateSessionRetrospective({facts, transcript, signal: controller.signal});
          log(`session retro ok conversation=${conversation} steps=${steps.length} result=${report.length} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, report});
        } catch (error) {
          if (error?.name === 'AbortError') {
            log(`session retro cancelled conversation=${conversation}`);
            return;
          }
          log(`session retro failed conversation=${conversation} code=${error?.code || ''} ms=${now() - started}`);
          return sendAiRouteError(res, error);
        }
      }

      // 项目使用指南（㉒-8）：buildWorkspaceContext → AI 速查指南；按工作区内存缓存 30 分钟。
      if (req.method === 'POST' && url.pathname === '/api/execution/project/guide') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        if (typeof aiAssist.generateProjectGuide !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持项目使用指南'});
        }
        const conversation = String(body.conversation || '').trim();
        const refresh = body.refresh === true;
        const controller = aiRouteAbort(res);
        const started = now();
        try {
          let workspace = '';
          if (conversation) {
            if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
            workspace = await resolveConversationWorkspace(conversation);
          } else {
            workspace = await resolveCommandWorkspace({workspace: body.workspace});
          }
          if (!workspace) return sendJson(res, 404, {ok: false, code: 'workspace_not_found', error: '未找到工作区'});
          const hit = projectGuideCache.get(workspace);
          if (!refresh && hit && now() - hit.at < PROJECT_GUIDE_CACHE_MS) {
            return sendJson(res, 200, {ok: true, guide: hit.guide, cached: true, workspace});
          }
          const context = await workspaceContextFor(workspace, '请基于工作区现状说明这个项目如何安装、构建、测试和运行');
          if (!context.trim()) return sendJson(res, 409, {ok: false, code: 'empty_context', error: '无法读取工作区上下文（目录不存在或无内容）'});
          const guide = await aiAssist.generateProjectGuide({context, signal: controller.signal});
          projectGuideCache.set(workspace, {at: now(), guide});
          if (projectGuideCache.size > 50) {
            for (const [key, item] of projectGuideCache) {
              if (projectGuideCache.size <= 25) break;
              if (now() - item.at >= PROJECT_GUIDE_CACHE_MS) projectGuideCache.delete(key);
            }
          }
          log(`project guide ok workspace=${workspace} context=${context.length} result=${guide.length} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, guide, cached: false, workspace});
        } catch (error) {
          if (error?.name === 'AbortError') {
            log('project guide cancelled');
            return;
          }
          log(`project guide failed code=${error?.code || ''} ms=${now() - started}`);
          return sendAiRouteError(res, error);
        }
      }

      // 下轮输入预测（⑨-补）：最近一两轮 → 2–4 条建议；无内容直接返回空数组。
      if (req.method === 'POST' && url.pathname === '/api/execution/suggestions') {
        if (!enforceWorkspaceRate(res, 'ai', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
        if (typeof aiAssist.generateFollowUps !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持输入预测'});
        }
        const controller = aiRouteAbort(res);
        const started = now();
        try {
          const steps = await sessionStepsFor(conversation);
          const transcript = recentTranscriptFromSteps(steps, 4000);
          if (!transcript) return sendJson(res, 200, {ok: true, suggestions: []});
          const suggestions = await aiAssist.generateFollowUps({transcript, signal: controller.signal});
          log(`suggestions ok conversation=${conversation} count=${suggestions.length} ms=${now() - started}`);
          return sendJson(res, 200, {ok: true, suggestions});
        } catch (error) {
          if (error?.name === 'AbortError') return;
          log(`suggestions failed conversation=${conversation} code=${error?.code || ''}`);
          return sendAiRouteError(res, error);
        }
      }

      // 上下文来源清单（㉔-1）：实际会带给模型的规则文件 / 记忆卡 / 本会话附件（只读）。
      if (req.method === 'GET' && url.pathname === '/api/execution/context-sources') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const explicit = String(url.searchParams.get('workspace') || '').trim();
        if (conversation && !CONVERSATION_ID.test(conversation)) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '会话 ID 无效'});
        }
        try {
          let workspace = '';
          if (conversation) workspace = await resolveConversationWorkspace(conversation);
          if (!workspace && explicit) {
            try { workspace = await resolveCommandWorkspace({workspace: explicit}); } catch { workspace = ''; }
          }
          let root = workspace;
          if (workspace) {
            try { root = (await git.resolveRepo(workspace)).repoRoot || workspace; } catch { root = workspace; }
          }
          const rules = listWorkspaceRuleEntries({workspace, root, home: homeDir}).map((item) => ({
            label: item.label,
            scope: item.scope,
            kind: item.kind,
            name: item.name,
            description: item.description,
            alwaysApply: item.alwaysApply,
            globs: item.globs,
            bytes: item.bytes
          }));
          const memories = activeMemoriesFor(workspace).map((item) => ({
            id: item.id,
            scope: item.scope,
            text: item.text,
            ...(item.workspace ? {workspace: item.workspace} : {})
          }));
          let attachments = [];
          if (conversation) {
            try {
              attachments = uploads.listMetas()
                .filter((meta) => meta && meta.conversation === conversation)
                .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
                .slice(0, 30)
                .map((meta) => ({name: meta.name || '', kind: meta.kind || 'file', mime: meta.mime || '', size: Number(meta.size) || 0}));
            } catch { attachments = []; }
          }
          // Bot 块（设计 §3.9，可选）：会话属 Bot 且 Bot 模式开启时追加；失败/无映射不返回该字段。
          const bot = conversation ? botContextSourcesFor(conversation) : null;
          const payload = {ok: true, workspace, rules, memories, attachments};
          if (bot) payload.bot = bot;
          return sendJson(res, 200, payload);
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, code: typeof error?.code === 'string' ? error.code : '', error: String(error?.message || error)});
        }
      }

      // 全局搜索（批次 D）：跨项目会话标题（含别名）+ 消息正文；消息命中带 stepKey 供前端跳转定位。
      if (req.method === 'GET' && url.pathname === '/api/execution/search') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const q = String(url.searchParams.get('q') || '').trim();
        if (q.length > 100) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '搜索词过长（最多 100 字）'});
        }
        const rawLimit = Number(url.searchParams.get('limit') || 20);
        const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;
        if (!q) return sendJson(res, 200, {ok: true, query: '', sessions: [], messages: []});
        try {
          const layout = settingsStore.snapshot().settings?.layout || {};
          const result = await searchExecution(database, {
            query: q,
            limit,
            sessionNames: layout.sessionNames || {},
            projectNames: layout.projectNames || {}
          });
          return sendJson(res, 200, {
            ok: true, query: result.query, sessions: annotateBotSessions(result.sessions), messages: result.messages
          });
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, code: typeof error?.code === 'string' ? error.code : '', error: String(error?.message || error)});
        }
      }

      // 命令管理（⑧-6）：列出工作区 + 用户的自定义斜杠命令（readCommands）。
      if (req.method === 'GET' && url.pathname === '/api/execution/commands') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const explicit = String(url.searchParams.get('workspace') || '').trim();
        try {
          let workspace = '';
          if (conversation || explicit) workspace = await resolveCommandWorkspace({conversation, workspace: explicit});
          const commands = readCommands({home: homeDir, workspacePaths: workspace ? [workspace] : []}).map((item) => ({
            name: item.name,
            description: item.description || '',
            scope: item.scope,
            sourceLabel: item.sourceLabel || '',
            content: item.content || ''
          }));
          return sendJson(res, 200, {ok: true, workspace, commands});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, code: typeof error?.code === 'string' ? error.code : '', error: String(error?.message || error)});
        }
      }

      // 技能正文预览（命令与技能弹层点行展开）：按名称经 Agent Host ListSkills
      // 定位 fullPath 后读文件（只读；未知技能 404，没有文件同样 404）。
      if (req.method === 'GET' && url.pathname === '/api/execution/skill-content') {
        if (!enforceWorkspaceRate(res, 'read', req, hostHeader, access)) return;
        const name = String(url.searchParams.get('name') || '').trim();
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const workspace = String(url.searchParams.get('workspace') || '').trim();
        if (!name || name.length > 200) {
          return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '缺少技能名称'});
        }
        try {
          const skill = await control.skillContent({conversation, workspace, name});
          return sendJson(res, 200, {ok: true, name: skill.name, description: skill.description || '', content: skill.content || ''});
        } catch (error) {
          const status = Number(error?.statusCode) || 502;
          return sendJson(res, status, {ok: false, code: typeof error?.code === 'string' ? error.code : '', error: String(error?.message || error)});
        }
      }

      // .cursor 写入（⑧-6 命令保存 / ⑩-1 Rule 保存）：工作区 .cursor/commands|rules 或
      // 用户全局 ~/.cursor/commands|rules（scope=user），文件名白名单。
      if (req.method === 'POST' && url.pathname === '/api/execution/cursor/save') {
        if (!enforceWorkspaceRate(res, 'write', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        const area = normalizeCursorArea(body.area);
        if (!area) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '目标类型无效（仅支持 commands / rules）'});
        const scope = normalizeCursorScope(body.scope);
        try {
          const workspace = scope === 'user' ? '' : await resolveCommandWorkspace({conversation: body.conversation, workspace: body.workspace});
          const target = cursorFileTarget(workspace, area, body.name, {scope, home: homeDir});
          const content = typeof body.content === 'string' ? body.content : '';
          if (!content.trim()) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '内容不能为空'});
          if (content.length > CURSOR_FILE_CONTENT_LIMIT) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '内容过长（最多 64KB）'});
          // 命令同名 .txt（历史写法）视为同一命令：覆盖时清理旧 .txt
          const altFile = area === 'commands' ? path.join(target.dir, `${target.name}.txt`) : '';
          const existsMd = fs.existsSync(target.file);
          const existsAlt = Boolean(altFile) && fs.existsSync(altFile);
          if ((existsMd || existsAlt) && body.overwrite !== true) {
            return sendJson(res, 409, {ok: false, code: 'file_exists', error: `已存在同名文件：${target.name}${existsMd ? target.ext : '.txt'}`});
          }
          fs.mkdirSync(target.dir, {recursive: true});
          atomic(target.file, content.endsWith('\n') ? content : `${content}\n`);
          if (existsAlt) { try { fs.unlinkSync(altFile); } catch { /* ignore */ } }
          log(`cursor ${area} save ok scope=${scope} name=${target.name} bytes=${content.length} overwrite=${existsMd || existsAlt ? 1 : 0}`);
          return sendJson(res, 200, {ok: true, area, scope, name: target.name, file: path.basename(target.file), created: !existsMd && !existsAlt});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          log(`cursor save failed code=${error?.code || ''} status=${status}`);
          return sendJson(res, status, {ok: false, code: typeof error?.code === 'string' ? error.code : '', error: String(error?.message || error)});
        }
      }

      // .cursor 删除：只删除 .cursor/commands|rules 下与名称匹配的文件（工作区或用户全局）。
      if (req.method === 'POST' && url.pathname === '/api/execution/cursor/delete') {
        if (!enforceWorkspaceRate(res, 'write', req, hostHeader, access)) return;
        let body;
        try { body = await readWorkspaceJsonBody(req); } catch (error) { return sendAiRouteError(res, error); }
        const area = normalizeCursorArea(body.area);
        if (!area) return sendJson(res, 400, {ok: false, code: 'invalid_request', error: '目标类型无效（仅支持 commands / rules）'});
        const scope = normalizeCursorScope(body.scope);
        try {
          const workspace = scope === 'user' ? '' : await resolveCommandWorkspace({conversation: body.conversation, workspace: body.workspace});
          const target = cursorFileTarget(workspace, area, body.name, {scope, home: homeDir});
          const candidates = [target.file];
          if (area === 'commands') candidates.push(path.join(target.dir, `${target.name}.txt`));
          const removed = [];
          for (const file of candidates) {
            if (!fs.existsSync(file)) continue;
            fs.unlinkSync(file);
            removed.push(path.basename(file));
          }
          if (!removed.length) return sendJson(res, 404, {ok: false, code: 'not_found', error: `未找到命令文件：${target.name}`});
          log(`cursor ${area} delete ok scope=${scope} name=${target.name} files=${removed.join(',')}`);
          return sendJson(res, 200, {ok: true, area, scope, name: target.name, removed});
        } catch (error) {
          const status = Number(error?.statusCode) || 500;
          return sendJson(res, status, {ok: false, code: typeof error?.code === 'string' ? error.code : '', error: String(error?.message || error)});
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
        const prepared = prepareOutgoingAttachments(body.attachments, {workspace});
        if (prepared.error) return sendJson(res, 400, {ok: false, error: prepared.error});
        if (!text && !prepared.ids.length) return sendJson(res, 400, {ok: false, error: '请输入提示词'});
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
          let requestedModelId = modelId;
          if (requestedModelId) {
            const listed = await control.options({workspace});
            const model = (listed.models || []).find((item) => item.id === requestedModelId);
            if (!model) return sendJson(res, 400, {ok: false, error: `模型不可用：${requestedModelId}`});
            parameters = resolveModelParameters(model, body.parameters);
          } else {
            // 调用方没带模型时自动取当前连接模型的默认项：否则 Agent Host 会回退到
            // 它自己的官方默认模型（桥接不提供），新会话将无法进入执行、也不会落库。
            try {
              const listed = await control.options({workspace});
              const models = Array.isArray(listed?.models) ? listed.models : [];
              const model = models.find((item) => item.id === listed?.defaultModelId) || models[0] || null;
              if (model) {
                requestedModelId = model.id;
                parameters = resolveModelParameters(model, body.parameters);
              }
            } catch { /* Agent Host 不可用时保持原行为 */ }
          }
          const created = await control.createSession({workspace});
          const sessionId = created.sessionId;
          const sendArgs = {
            sessionId,
            text: messageTextWithAttachments(text, prepared.notes),
            mode, modelId: requestedModelId, parameters, skills, commands, workspace
          };
          if (prepared.images.length) sendArgs.images = prepared.images;
          if (prepared.files.length) sendArgs.files = prepared.files;
          const extraContext = prepared.extraContext?.length ? [...prepared.extraContext] : [];
          const memoryText = memoryExtraContextFor(workspace);
          if (memoryText) extraContext.push(memoryText);
          const refsText = await conversationRefsExtraContext(body.conversationRefs, {exclude: ''});
          if (refsText) extraContext.push(refsText);
          if (extraContext.length) sendArgs.extraContext = extraContext;
          const sent = await control.sendUserMessage(sendArgs);
          const autoTitle = await setNewSessionTitle(sessionId, text);
          // 无痕会话（㉓-7）：不写 Cursor IDE 历史镜像；由前端离开时自动彻底删除。
          if (body.ephemeral !== true) {
            ideSync.schedule({id: sessionId, title: autoTitle || sessionTitleFromText(text), workspace, createdAt: now()});
          }
          if (prepared.ids.length) {
            uploads.markSent(prepared.ids, {
              conversation: sessionId,
              messageId: sent?.messageId || '',
              turnId: sent?.turnId || '',
              queued: /QUEUE/i.test(String(sent?.deliveredAs || ''))
            });
          }
          // The engine registers the conversation in bridge.db within a few
          // hundred milliseconds; wait briefly so the page can select it.
          let ready = false;
          const waitMs = Math.max(0, Number(newSessionWaitMs) || 0);
          const deadline = now() + waitMs;
          for (;;) {
            try {
              if (await conversationExists(database, sessionId)) { ready = true; break; }
            } catch { /* keep waiting for the engine write */ }
            if (now() >= deadline) break;
            await sleep(80);
          }
          traceMeta.delete(sessionId);
          queueCache.delete(sessionId);
          sessionsMemo.clear();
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
        const normalizedAttachments = normalizeAttachmentIds(body.attachments);
        if (normalizedAttachments.error) return sendJson(res, 400, {ok: false, error: normalizedAttachments.error});
        if (!text && !normalizedAttachments.ids.length) return sendJson(res, 400, {ok: false, error: '请输入消息内容'});
        if (text.length > 100000) return sendJson(res, 400, {ok: false, error: '消息过长（最多 10 万字符）'});
        const mode = AGENT_MODE_IDS.has(body.mode) ? body.mode : '';
        const skills = normalizeNameList(body.skills);
        const commands = normalizeNameList(body.commands);
        try {
          let workspace = String(body.workspace || '').trim();
          let tracedModel = '';
          try {
            const cachedEntry = traceCache.get(conversation);
            const trace = cachedEntry?.trace || (await readExecutionTrace(database, {conversationId: conversation}));
            workspace = workspace || trace?.conversation?.workspace || '';
            const rounds = (trace?.steps || []).filter((step) => step.kind === 'round' && step.llm?.model);
            tracedModel = rounds.length ? rounds[rounds.length - 1].llm.model : (trace?.conversation?.models?.at(-1) || '');
          } catch { /* trace lookup is best effort */ }
          const prepared = prepareOutgoingAttachments(normalizedAttachments.ids, {workspace});
          if (prepared.error) return sendJson(res, 400, {ok: false, error: prepared.error});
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
          const sendArgs = {
            sessionId: conversation,
            text: messageTextWithAttachments(text, prepared.notes),
            mode, modelId, parameters, skills, commands, workspace
          };
          if (prepared.images.length) sendArgs.images = prepared.images;
          if (prepared.files.length) sendArgs.files = prepared.files;
          const extraContext = prepared.extraContext?.length ? [...prepared.extraContext] : [];
          const memoryText = memoryExtraContextFor(workspace);
          if (memoryText) extraContext.push(memoryText);
          const refsText = await conversationRefsExtraContext(body.conversationRefs, {exclude: conversation});
          if (refsText) extraContext.push(refsText);
          if (extraContext.length) sendArgs.extraContext = extraContext;
          // Bot 会话（命中映射且 Bot 模式开启）注入 reminder 并在成功后回写指纹；普通会话行为不变。
          const sent = await sendBotAwareUserMessage(sendArgs, {
            kind: 'manual', trigger: {kind: 'manual', label: '手动消息'}
          });
          if (prepared.ids.length) {
            uploads.markSent(prepared.ids, {
              conversation,
              messageId: sent?.messageId || '',
              turnId: sent?.turnId || '',
              queued: /QUEUE/i.test(String(sent?.deliveredAs || ''))
            });
          }
          invalidateQueueCache(conversation);
          noteSessionTouched(conversation);
          return sendJson(res, 200, {ok: true, ...sent});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `发送消息失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/message/edit') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        const text = String(body.text || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!text) return sendJson(res, 400, {ok: false, error: '请输入消息内容'});
        if (text.length > 100000) return sendJson(res, 400, {ok: false, error: '消息过长（最多 10 万字符）'});
        const messageId = String(body.messageId || '').trim();
        const turnId = String(body.turnId || '').trim();
        if (!messageId && !turnId) return sendJson(res, 400, {ok: false, error: '缺少要编辑的消息'});
        if (typeof control.editUserMessage !== 'function' || typeof control.conversationStateBeforeTurn !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持编辑历史消息'});
        }
        try {
          const target = await resolveUserTurnTarget(database, conversation, {messageId, turnId});
          if (!target?.turnId) {
            return sendJson(res, 409, {ok: false, code: 'no_checkpoint', error: '无法定位这条消息的检查点（会话历史已被清理或不可用）'});
          }
          const state = typeof control.sessionState === 'function'
            ? await control.sessionState({sessionId: conversation})
            : null;
          if (state?.runningTurnId) {
            return sendJson(res, 409, {ok: false, code: 'running', error: '会话正在运行，请先停止当前回合后再编辑重发'});
          }
          const captured = await control.conversationStateBeforeTurn({sessionId: conversation, turnId: target.turnId});
          if (!captured?.baseHistory) {
            return sendJson(res, 409, {ok: false, code: 'no_checkpoint', error: '无法定位这条消息的检查点（会话历史已被清理或不可用）'});
          }
          const result = await control.editUserMessage({
            sessionId: conversation,
            text,
            messageId: target.messageId || '',
            baseHistory: captured.baseHistory,
            restoreFileCheckpoints: body.restoreFiles === true
          });
          invalidateConversationCaches([conversation]);
          noteSessionTouched(conversation);
          log(`execution message edited conversation=${conversation} turn=${target.turnId} restoreFiles=${body.restoreFiles === true}`);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          if (error?.code === 'SESSION_RUNNING') return sendJson(res, 409, {ok: false, code: 'running', error: error.message});
          return sendJson(res, 502, {ok: false, error: `编辑消息失败：${error.message}`});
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
          const queuedMetas = uploads.attachmentsForTurn({conversation, turnId});
          const fallbackContext = selectedContextFromAttachments(queuedMetas);
          const editArgs = {sessionId: conversation, turnId, text};
          if (fallbackContext) editArgs.selectedContext = fallbackContext;
          const result = await control.editQueuedTurn(editArgs);
          invalidateQueueCache(conversation);
          noteSessionTouched(conversation);
          if (!result.edited) return sendJson(res, 409, {ok: false, code: 'not_queued', error: '排队消息已开始执行或不存在'});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          invalidateQueueCache(conversation);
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
          invalidateQueueCache(conversation);
          noteSessionTouched(conversation);
          if (!result.cancelled) return sendJson(res, 409, {ok: false, code: 'not_queued', error: '排队消息已开始执行或不存在'});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          invalidateQueueCache(conversation);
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
          const fallbackContext = selectedContextFromAttachments(uploads.attachmentsForTurn({conversation, turnId}));
          const sendArgs = {sessionId: conversation, turnId};
          if (fallbackContext) sendArgs.selectedContext = fallbackContext;
          // 排队立即发送：发送前现算 Bot 上下文（编辑排队消息时不重算），成功后回写指纹。
          const prepared = prepareBotContextForSession(conversation, {
            kind: 'manual', trigger: {kind: 'manual', label: '手动消息'}
          });
          if (prepared?.text) sendArgs.botContext = prepared.text;
          const result = await control.sendQueuedTurnNow(sendArgs);
          if (result && !result.error) {
            commitBotContextAfterSend(prepared, conversation);
            if (prepared?.botId) {
              try { botStore.markSessionWake(conversation, now()); } catch { /* 忽略 */ }
              try {
                botTidy?.watchTurn?.({sessionId: conversation, turnId: String(result.turnId || turnId || ''), sentAt: now()});
              } catch { /* 忽略 */ }
            }
          }
          if (fallbackContext) uploads.clearQueued(turnId, {turnId: result?.turnId || turnId});
          invalidateQueueCache(conversation);
          noteSessionTouched(conversation);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          invalidateQueueCache(conversation);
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
          invalidateQueueCache(conversation);
          noteSessionTouched(conversation);
          return sendJson(res, 200, {ok: true});
        } catch (error) {
          invalidateQueueCache(conversation);
          return sendJson(res, 502, {ok: false, error: `调整排队顺序失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/interrupt') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        try {
          const requestedTurnId = String(body.turnId || '').trim();
          const force = body.force === true;
          let result = await control.interruptTurn({sessionId: conversation, turnId: requestedTurnId});
          if (!result?.interrupted && !requestedTurnId
            && (result?.reason === 'not_running' || result?.reason === 'still_running')) {
            // Agent Host 未报告运行中的回合（列表摘要缺 runningTurnId / 会话刚重载）
            // 或报了一个无法打断的回合：用 bridge.db 里运行中 run 的 cursor_request_id
            // 再试一次，它即 Agent Host 的 turnId。
            const dbTurnId = await readRunningTurnId(database, conversation).catch(() => '');
            if (dbTurnId && dbTurnId !== String(result?.turnId || '')) {
              let retry = null;
              try {
                retry = await control.interruptTurn({sessionId: conversation, turnId: dbTurnId});
              } catch {
                // 未知回合无法打断：与 not_running 同等对待，交给下面的残留收尾。
                retry = {interrupted: false, reason: 'not_running', turnId: dbTurnId};
              }
              if (retry?.interrupted) result = retry;
              else if (retry?.reason === 'not_running') result = {...result, reason: 'not_running'};
            }
          }
          if (!result?.interrupted && (result?.reason === 'not_running' || force)) {
            // Agent Host 已没有运行中的回合（daemon 重启/回合丢失），但 bridge.db 里
            // 还留着 running run（僵尸运行状态），或用户明确选择了强制终止：把残留
            // 收尾，会话才会离开活跃列表，停止/删除也不再被拦。
            try {
              const settled = await settleStaleRuns(database, conversation, {
                now: now(),
                reason: force ? 'force_stop' : 'stale_run'
              });
              if (settled.runs > 0) {
                log(`execution interrupt settled ${settled.runs} stale run(s) conversation=${conversation} force=${force}`);
                result = {
                  interrupted: true,
                  settled: true,
                  forced: force === true,
                  turnId: String(result?.turnId || ''),
                  reason: force ? 'force_stopped' : 'settled'
                };
                invalidateConversationCaches([conversation]);
              }
            } catch (error) {
              log(`execution interrupt settle failed conversation=${conversation}: ${error?.message || error}`);
            }
          }
          invalidateQueueCache(conversation);
          noteSessionTouched(conversation);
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
        const kind = String(body.kind || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (!interactionId) return sendJson(res, 400, {ok: false, error: '缺少交互 ID'});
        // 工具授权（Delete/Write/Shell/Read/MCP）：approved 布尔值，走 RespondToInteraction
        // 的 execApproval oneof；与 AskQuestion 的 interactionResponse 分开处理。
        if (kind === 'exec_approval') {
          if (typeof body.approved !== 'boolean') return sendJson(res, 400, {ok: false, error: '缺少授权结论'});
          if (typeof control.respondExecApproval !== 'function') {
            return sendJson(res, 501, {ok: false, error: '当前 Agent Host 暂不支持工具授权'});
          }
          try {
            const result = await control.respondExecApproval({
              sessionId: conversation,
              interactionId,
              approved: body.approved,
              reason: String(body.reason || '')
            });
            noteSessionTouched(conversation);
            return sendJson(res, 200, {ok: true, ...result});
          } catch (error) {
            return sendJson(res, 502, {ok: false, error: `提交授权失败：${error.message}`});
          }
        }
        const queryId = Number(body.queryId);
        const answers = Array.isArray(body.answers) ? body.answers : [];
        if (!Number.isInteger(queryId) || queryId <= 0) return sendJson(res, 400, {ok: false, error: '提问交互编号无效'});
        if (!answers.length) return sendJson(res, 400, {ok: false, error: '缺少回答内容'});
        try {
          const result = await control.respondAskQuestion({sessionId: conversation, interactionId, queryId, answers});
          noteSessionTouched(conversation);
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `提交回答失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/fork') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        const turnId = String(body.turnId || '').trim();
        const messageId = String(body.messageId || '').trim();
        if (typeof control.forkSession !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持创建分支会话'});
        }
        try {
          let targetTurnId = turnId;
          if (!targetTurnId && messageId) {
            const target = await resolveUserTurnTarget(database, conversation, {messageId});
            targetTurnId = target?.turnId || '';
            if (!targetTurnId) return sendJson(res, 400, {ok: false, error: '无法定位要创建分支的回合'});
          }
          // 既没有 turnId 也没有 messageId：列表里的快捷复制——克隆整个会话
          // （daemon 侧不传 throughTurnId），daemon 重启后丢事件历史的旧会话也能复制。
          const state = typeof control.sessionState === 'function'
            ? await control.sessionState({sessionId: conversation})
            : null;
          if (state?.runningTurnId) {
            return sendJson(res, 409, {ok: false, code: 'running', error: '会话正在运行，请先停止后再创建分支'});
          }
          let sourceTitle = state?.title || '';
          if (!sourceTitle) {
            try {
              const cached = traceCache.get(conversation)?.trace;
              const trace = cached || await readExecutionTrace(database, {conversationId: conversation});
              sourceTitle = trace?.conversation?.title || '';
            } catch { /* title is optional */ }
          }
          if (!sourceTitle) sourceTitle = forkPreviewFor(conversation)?.title || '';
          let forkWorkspace = '';
          try {
            const cachedTrace = traceCache.get(conversation)?.trace;
            const forkTrace = cachedTrace || await readExecutionTrace(database, {conversationId: conversation});
            forkWorkspace = String(forkTrace?.conversation?.workspace || '').trim();
          } catch { /* workspace is optional for the IDE mirror */ }
          const requestedTitle = String(body.title || '').replace(/\s+/g, ' ').trim();
          let title;
          if (requestedTitle) {
            title = requestedTitle.slice(0, 120);
          } else {
            const baseTitle = splitCopyTitle(String(sourceTitle || '').trim().replace(/(?:\s*·\s*分支)+$/g, '')).base || '分支会话';
            const usedTitles = await usedForkTitles();
            title = nextUniqueCopyTitle(baseTitle, usedTitles);
          }
          const result = await control.forkSession({sessionId: conversation, throughTurnId: targetTurnId, title});
          if (!result?.sessionId) return sendJson(res, 502, {ok: false, error: '创建分支会话失败：未返回新会话 ID'});
          let forkWorkspacePath = cleanWorkspace(String(forkWorkspace || '')).trim();
          if (!forkWorkspacePath && typeof control.sessionState === 'function') {
            try {
              const forkState = await control.sessionState({sessionId: result.sessionId});
              forkWorkspacePath = cleanWorkspace(String(forkState?.workspace || '')).trim();
            } catch { /* workspace lookup is best effort */ }
          }
          rememberForkPreview({
            forkId: result.sessionId,
            parentId: conversation,
            throughTurnId: targetTurnId,
            title,
            workspace: forkWorkspacePath,
            createdAt: now()
          });
          log(`execution session forked parent=${conversation} turn=${targetTurnId || 'all'} fork=${result.sessionId} title=${title}`);
          ideSync.schedule({id: result.sessionId, title, workspace: forkWorkspacePath, createdAt: now()});
          return sendJson(res, 200, {ok: true, ...result, title});
        } catch (error) {
          return sendJson(res, 502, {ok: false, error: `创建分支会话失败：${error.message}`});
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/title') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        const title = typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim() : '';
        if (title.length > 200) return sendJson(res, 400, {ok: false, error: '会话名称过长（最多 200 字符）'});
        if (typeof control.setSessionTitle !== 'function') {
          return sendJson(res, 501, {ok: false, code: 'unsupported', error: '当前版本不支持同步会话名称到 Grok Build'});
        }
        try {
          // capture: 首次远端改名时记录 Cursor 原标题，供以后“恢复默认”回写。
          let previousTitle = '';
          let captured = false;
          if (body.capture === true && typeof control.sessionTitle === 'function') {
            try {
              const current = await control.sessionTitle({sessionId: conversation});
              previousTitle = String(current?.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
              captured = true;
            } catch { /* best effort: setSessionTitle below reports a real failure */ }
          }
          const result = await control.setSessionTitle({sessionId: conversation, title});
          // 未落库的分支会话：标题存在 fork 预览里（列表/预览 trace 都读它），
          // 改名后立刻同步并让预览缓存重建。
          const forkPreview = forkPreviewFor(conversation);
          if (forkPreview && title && title !== forkPreview.title) {
            forkPreview.title = title.slice(0, 200);
            forkPreviewTraces.delete(conversation);
            persistForkPreviews();
            invalidateConversationCaches([conversation]);
          }
          if (title) void ideSync.renameSession(conversation, title);
          log(`execution session title ${title ? 'updated' : 'cleared'} conversation=${conversation}${title ? ` length=${title.length}` : ''}`);
          sessionsMemo.clear();
          return sendJson(res, 200, {ok: true, synced: true, title: String(result?.title ?? title), previousTitle, captured});
        } catch (error) {
          const message = String(error?.message || error);
          const notFound = /not found/i.test(message);
          return sendJson(res, notFound ? 404 : 502, {
            ok: false,
            code: notFound ? 'session_not_found' : 'agent_host_error',
            error: `同步会话名称到 Grok Build 失败：${message}`
          });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/execution/sessions/delete') {
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, {ok: false, error: error.message}); }
        const conversation = String(body.conversation || '').trim();
        if (!CONVERSATION_ID.test(conversation)) return sendJson(res, 400, {ok: false, error: '会话 ID 无效'});
        if (body.confirm !== true) return sendJson(res, 400, {ok: false, error: '删除会话需要二次确认'});
        const force = body.force === true;
        const acknowledgeForks = body.acknowledgeForks === true;
        try {
          // 删除父会话前检查分支会话：分支历史是 Agent Host 侧的独立拷贝，不会被连带
          // 删除；但必须让用户明确知晓并二次确认，不能直接删。
          const forkChildren = forkChildrenOf(conversation);
          if (forkChildren.length && !acknowledgeForks) {
            return sendJson(res, 409, {
              ok: false,
              code: 'fork_children',
              error: `该会话有 ${forkChildren.length} 个分支会话，请确认后再删除`,
              forks: forkChildren.map((item) => ({id: item.forkId, title: item.title || ''}))
            });
          }
          let trace = null;
          try { trace = await readExecutionTrace(database, {conversationId: conversation}); } catch { trace = null; }
          const traceRunning = Boolean(trace && (trace.conversation?.status === 'running'
            || (trace.live && trace.live.state && trace.live.state !== 'idle')));
          if (traceRunning) {
            // 区分「Agent Host 真在运行」与「残留运行状态（daemon 重启/回合丢失）」：
            // 后者直接允许删除（删除本身会清掉运行行）；前者只有 force 显式确认才强制删除。
            let agentRunningTurn = 'unknown';
            if (typeof control.sessionState === 'function') {
              try {
                const state = await control.sessionState({sessionId: conversation});
                agentRunningTurn = state?.found === false ? '' : String(state?.runningTurnId || '').trim();
              } catch { agentRunningTurn = 'unknown'; }
            }
            if (agentRunningTurn) {
              if (!force) {
                return sendJson(res, 409, {ok: false, code: 'running', error: '会话正在运行，请先停止后再删除'});
              }
              log(`execution session force delete conversation=${conversation} agentTurn=${agentRunningTurn}`);
              try {
                await control.interruptTurn({sessionId: conversation, turnId: agentRunningTurn});
              } catch { /* force delete continues even when the turn cannot be interrupted */ }
            } else {
              log(`execution session stale-state delete conversation=${conversation}`);
            }
            try {
              await settleStaleRuns(database, conversation, {now: now(), reason: force ? 'force_delete' : 'stale_delete'});
            } catch { /* the delete below clears the run rows anyway */ }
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
          if (forkPreviewFor(conversation)) forgetForkPreview(conversation);
          for (const id of ids) {
            try { await ideSync.forgetSession(id); } catch { /* IDE mirror cleanup is best effort */ }
          }
          // Bot 会话删除：清理映射并同步清掉 context-state 条目（best effort）。
          if (botStore) {
            for (const id of ids) {
              try { botStore.forgetSession(id); } catch { /* 清理失败不阻断删除 */ }
            }
          }
          memo = null;
          invalidateConversationCaches(ids);
          sessionsMemo.clear();
          return sendJson(res, 200, {ok: true, deleted: deleted?.deleted || ids, agentHostWarning, forkChildren: forkChildren.length});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `删除会话失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/sessions') {
        const project = String(url.searchParams.get('project') ?? '');
        const fresh = url.searchParams.get('fresh') === '1';
        const rawOffset = Number(url.searchParams.get('offset'));
        const rawLimit = Number(url.searchParams.get('limit'));
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
        try {
          const key = String(project || '');
          let found = null;
          const cached = sessionsMemo.get(key);
          if (!fresh && cached && now() - cached.at < SESSIONS_MEMO_TTL) found = cached.found;
          if (!found) {
            // fresh 只绕过按项目缓存；是否重建仍由 overview 的文件签名 + TTL 决定
            const snapshot = await overviewSnapshot();
            const all = snapshot.data.allProjects || [];
            found = all.find((entry) => entry.key === key) || null;
            if (found) sessionsMemo.set(key, {at: now(), found});
            else sessionsMemo.delete(key);
          }
          const cap = Number.isFinite(Number(limit)) && Number(limit) >= 1 ? Math.min(100, Math.floor(Number(limit))) : 5;
          if (!found) return sendJson(res, 200, {ok: true, project: null, sessions: [], offset, limit: cap, hasMore: false});
          // 注解在响应路径做（sessionsMemo 可能缓存了映射变化前的项目对象）
          const sessions = annotateBotSessions(found.sessions.slice(offset, offset + cap));
          const {sessions: _all, ...summary} = found;
          return sendJson(res, 200, {
            ok: true, project: summary, sessions, offset, limit: cap,
            hasMore: offset + sessions.length < found.total
          });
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

  // ---------- IDE 历史镜像（远程新建 / fork 的会话写入 Cursor 索引） ----------
  // 每 25 秒看一次 overview：新出现的会话补写，已镜像且 updatedAt 变过的会话
  // 重写（回合完成后把最终回复带进去）。Cursor 侧要刷新窗口/重启才看到新行。
  let ideSyncTimer = null;
  let ideSyncSweeping = false;
  const IDE_SYNC_SWEEP_MS = 25000;

  async function ideSyncTick() {
    if (ideSyncSweeping) return;
    ideSyncSweeping = true;
    try {
      const snapshot = await overviewSnapshot();
      const projects = Array.isArray(snapshot?.data?.allProjects) ? snapshot.data.allProjects : [];
      const candidates = [];
      for (const project of projects) {
        for (const session of project?.sessions || []) {
          if (!session?.id) continue;
          candidates.push({
            id: session.id,
            title: session.title || '',
            workspace: session.workspace || project.path || '',
            updatedAt: Number(session.updatedAt) || 0
          });
        }
      }
      if (candidates.length) await ideSync.sweep(candidates);
    } finally {
      ideSyncSweeping = false;
    }
  }

  // Bot 运行时清理：停止调度器与事件轮询定时器，并取消在途自动 run（不阻塞关闭）。
  let botRuntimeStopping = false;
  function stopBotRuntime() {
    try { botScheduler.stop(); } catch { /* ignore */ }
    try { botEvents.stop(); } catch { /* ignore */ }
    try { botTidy?.stop?.(); } catch { /* ignore */ }
    if (botRuntimeStopping) return;
    botRuntimeStopping = true;
    try {
      for (const runId of botRunner.activeRunIds()) {
        void Promise.resolve(botRunner.interruptRun(runId)).catch(() => {});
      }
    } catch { /* ignore */ }
  }

  const originalClose = server.close.bind(server);
  server.close = (callback) => {
    try { stopBotRuntime(); } catch { /* ignore */ }
    try { closeAllStreams('shutdown'); } catch { /* ignore */ }
    try { keepalive?.stop(); } catch { /* ignore */ }
    try { if (ideSyncTimer) { clearInterval(ideSyncTimer); ideSyncTimer = null; } } catch { /* ignore */ }
    try { htmlPreview.close?.(); } catch { /* ignore */ }
    return originalClose(callback);
  };

  server.on('close', () => {
    try { stopBotRuntime(); } catch { /* ignore */ }
    try { closeAllStreams('server-close'); } catch { /* ignore */ }
    try { clearInterval(uploadCleanupTimer); } catch { /* ignore */ }
    try { keepalive?.stop(); } catch { /* ignore */ }
    for (const entry of [...voiceSttSessions.values()]) cleanupVoiceSttSession(entry, {abort: true});
    try { voiceApi.close?.(); } catch { /* ignore */ }
    try { htmlPreview.close?.(); } catch { /* ignore */ }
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
      try { keepalive?.start(); } catch { /* keepalive must never block startup */ }
      // 启动 Bot 调度器：启动恢复（遗留 running→interrupted、关机期间错过的 schedule/once
      // 补跑一次）+ 立即 tick + 15s 定时器（unref，close 时清理）。
      try {
        Promise.resolve(botScheduler.start()).catch((error) => {
          log(`[bot] scheduler start failed: ${error?.message || error}`);
        });
      } catch (error) {
        log(`[bot] scheduler start failed: ${error?.message || error}`);
      }
      // 启动 GitHub 事件轮询器（60s unref 定时器；无启用 github 事件规则时 poll 直接跳过）。
      try {
        botEvents.start();
      } catch (error) {
        log(`[bot] events start failed: ${error?.message || error}`);
      }
      // 启动记忆整理定时器（M6：独立 60s unref tick；窗口 03:00–08:00 + 抖动）。
      try {
        botTidy?.start?.();
      } catch (error) {
        log(`[bot] tidy start failed: ${error?.message || error}`);
      }
      ideSyncTimer = unrefTimer(setInterval(() => {
        ideSyncTick().catch((error) => log(`cursor ide sweep failed: ${error?.message || error}`));
      }, IDE_SYNC_SWEEP_MS));
      resolve({server, port: ownPort, token, url, lanUrls, database, voice: voiceApi, botStore, botRunner, botScheduler, botEvents, botTidy});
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
    const {url, lanUrls} = await createExecutionServer({port, host, log: (line) => console.log(line), agentHostKeepalive: true});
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
