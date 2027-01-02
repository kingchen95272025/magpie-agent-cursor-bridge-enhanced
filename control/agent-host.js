import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http2 from 'node:http2';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {cursorDirFor, cursorSettingsFor} from '../lib/platform.js';
import {document as settingsDocument, protocolFromSettings} from '../lib/settings.js';
import {cursorProxyEnv} from '../lib/agents-window-repair.js';
import {decodeJwtPayload, readCursorAccessToken} from '../lib/cursor-credentials.js';
import {sqlite} from './database.js';

// Minimal client for Cursor's local Agent Host daemon (the `grok-agents`
// process that owns session turns, tool execution and AskQuestion
// interactions). The daemon serves the Connect RPC service
// `agent.v1.AgentHostService` over a Unix socket using JSON payloads:
//
//   unary    POST /agent.v1.AgentHostService/<Method>  application/json
//   stream   POST /agent.v1.AgentHostService/<Method>  application/connect+json
//            (5-byte envelope prefix per message: flag + big-endian length)
//
// The execution page uses this module to create conversations, submit
// follow-up messages, stop turns and answer AskQuestion interactions. It only
// talks to the daemon the IDE itself uses; it never rewrites Cursor data.

const SERVICE = 'agent.v1.AgentHostService';
const SOCKET_REL = path.join('.grok', 'agent-host-daemon', 'daemon.sock');
// Windows has no Unix socket for the daemon: Cursor's agent host listens on
// a named pipe whose name is derived from the daemon storage root (see below).
const WINDOWS_PIPE_ROOT = '\\\\.\\pipe\\';
const WINDOWS_PIPE_PREFIXES = ['grok-build-desktop', 'molten-glass', 'cursor-agents'];
const WINDOWS_PIPE_NAME = /^(?:grok-build-desktop|molten-glass|cursor-agents)-.+-[0-9a-f]{12}$/;
const MODE_ENUM = {agent: 1, ask: 2, plan: 3, debug: 4, multitask: 7};
const MODE_ENUM_BY_STATE = {AGENT: 1, ASK: 2, PLAN: 3, DEBUG: 4, TRIAGE: 5, MULTITASK: 7, CUSTOM: 8};
const SKILL_CONTENT_LIMIT = 256 * 1024;
const COMMAND_CONTENT_LIMIT = 128 * 1024;
const COMMAND_DESCRIPTION_LIMIT = 140;
const SKILL_DESCRIPTION_LIMIT = 240;
const WATCH_IDLE_MS = 60 * 1000;
const WATCH_RETRY_MS = 2500;
const WATCH_BACKOFF_MS = [2500, 5000, 10000, 30000, 60000];
const WATCH_LOG_COOLDOWN_MS = 5 * 60 * 1000;
const RPC_IDLE_MS = 15 * 1000;
const MODEL_CACHE_MS = 30 * 1000;
// The Agent Host daemon only holds auth in memory: it receives credentials
// when the IDE (or CLI) pushes them via UpdateDaemonAuth. After a daemon
// restart (Cursor update, crash, idle exit) no client may have pushed again
// yet, so ListModels fails with "listing models needs an access token" until
// the next push. The bridge repairs this by pushing the local Cursor
// credential itself; a stable clientInstanceId keeps the push idempotent.
const AUTH_REPAIR_CLIENT_ID = 'magpie-cursor-bridge-auth-repair';
const AUTH_REPAIR_OK_COOLDOWN_MS = 30 * 1000;
const AUTH_REPAIR_FAILURE_COOLDOWN_MS = 60 * 1000;
// The daemon installs the pushed token asynchronously (credential change →
// transport refresh), so ListModels can need a moment after UpdateDaemonAuth.
const AUTH_REPAIR_RETRY_DELAYS_MS = [120, 200, 350, 500];

// Cursor starts the Agent Host daemon (`grok-agents`) with `--detached`, whose
// preset includes a 60 s no-client grace: once the IDE holds no surface
// channel (OpenAgentHostSurfaceChannel) and nothing is running, the daemon
// exits with reason "idle". The remote control service talks to the daemon
// with short RPCs only, so keeping one long-lived surface channel open is what
// keeps the daemon available while the remote page is being served.
const AGENT_HOST_KEEPALIVE_CLIENT = 'magpie-execution-keepalive';
// Daemon declarations record an empty handled-kind set for unknown names, so
// this non-empty list makes the channel decline every surface callback while
// still counting as an open client for the idle-exit clock.
const AGENT_HOST_KEEPALIVE_KINDS = ['magpie-keepalive'];
const KEEPALIVE_HEARTBEAT_TIMEOUT_MS = 45 * 1000;
const KEEPALIVE_RETRY_MS = [2000, 5000, 10000, 20000, 30000];
const KEEPALIVE_WAKE_POLL_MS = 500;
const KEEPALIVE_WAKE_WAIT_MS = 8000;
const KEEPALIVE_WAKE_COOLDOWN_MS = 30 * 1000;
const KEEPALIVE_WAKE_UNAVAILABLE_MS = 5 * 60 * 1000;
const DAEMON_LOG_LIMIT_MS = 5 * 60 * 1000;

// Shared http2 sessions for unary RPCs, keyed by Unix socket / named pipe path.
// One request must never close the shared client (other calls may be in
// flight); sessions are closed on error/close/goaway, after an idle period or
// from control.close(). Non-idempotent methods are never retried automatically.
const rpcPool = new Map();
const watchLogAt = new Map();

function rpcSessionFor(socketPath) {
  let session = rpcPool.get(socketPath);
  if (session && !session.client.closed && !session.client.destroyed) return session;
  if (session) dropRpcSession(socketPath, session);
  const client = http2.connect('http://localhost', {path: socketPath});
  session = {socketPath, client, inflight: 0, idleTimer: null, pending: new Set()};
  rpcPool.set(socketPath, session);
  const drop = () => dropRpcSession(socketPath, session);
  client.on('error', drop);
  client.on('close', drop);
  client.on('goaway', drop);
  return session;
}

function dropRpcSession(socketPath, session) {
  const current = rpcPool.get(socketPath);
  if (current !== session) return;
  rpcPool.delete(socketPath);
  clearTimeout(session.idleTimer);
  session.idleTimer = null;
  const error = Object.assign(new Error('Agent Host 连接已断开'), {code: 'ECONNRESET'});
  for (const fail of [...session.pending]) {
    try { fail(error); } catch { /* listener guard */ }
  }
  session.pending.clear();
  try { session.client.close(); } catch { /* already closed */ }
}

function releaseRpcSession(session) {
  session.inflight = Math.max(0, session.inflight - 1);
  if (session.inflight > 0) return;
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    const current = rpcPool.get(session.socketPath);
    if (current === session && session.inflight === 0) dropRpcSession(session.socketPath, session);
  }, RPC_IDLE_MS);
  session.idleTimer.unref?.();
  try { session.client.unref?.(); } catch { /* older runtime */ }
}

function closeRpcSessions() {
  for (const session of [...rpcPool.values()]) dropRpcSession(session.socketPath, session);
  rpcPool.clear();
}

// Drop the pooled connection for one socket so the next call reconnects on a
// fresh stream. Used after a transport-level failure (socket/pipe reset,
// GOAWAY) where retrying on the same wedged session would fail again.
function resetRpcSession(socketPath) {
  const session = rpcPool.get(socketPath);
  if (session) dropRpcSession(socketPath, session);
}

function isTransientRpcFailure(error) {
  const code = String(error?.code || error?.rpcCode || '');
  if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ERR_HTTP2_GOAWAY_SESSION', 'ERR_HTTP2_INVALID_SESSION',
    'ERR_HTTP2_STREAM_ERROR', 'ERR_HTTP2_INVALID_STREAM'].includes(code)) return true;
  return /Agent Host 连接已断开|socket hang up|ECONNRESET|ECONNREFUSED|GOAWAY/i.test(String(error?.message || ''));
}

function watchRetryDelay(failures) {
  const index = Math.min(Math.max(Number(failures) - 1, 0), WATCH_BACKOFF_MS.length - 1);
  return WATCH_BACKOFF_MS[index];
}

function logWatchFailure(sessionId, errorText, logger = null) {
  const key = `${sessionId}\u0000${errorText}`;
  const stamp = Date.now();
  const previous = watchLogAt.get(key);
  if (previous && stamp - previous < WATCH_LOG_COOLDOWN_MS) return;
  if (watchLogAt.size > 200) {
    for (const [entryKey, at] of watchLogAt) {
      if (watchLogAt.size <= 100) break;
      if (stamp - at >= WATCH_LOG_COOLDOWN_MS) watchLogAt.delete(entryKey);
    }
  }
  watchLogAt.set(key, stamp);
  try {
    if (typeof logger === 'function') logger(`agent host interactions watch failed: ${errorText}`);
  } catch { /* logging must never break the watcher */ }
}

export const AGENT_MODES = [
  {id: 'agent', label: 'Agent', hint: '默认执行：读写文件、运行命令'},
  {id: 'plan', label: 'Plan', hint: '只读规划：先调研并给出计划'},
  {id: 'debug', label: 'Debug', hint: '调试：结合运行轨迹系统排查问题'},
  {id: 'multitask', label: 'Multitask', hint: '多任务：并行运行并协调多个任务'},
  {id: 'ask', label: 'Ask', hint: '只读问答：解释代码与方案'}
];

const SKILL_SOURCES = {
  AGENT_HOST_SKILL_SOURCE_WORKSPACE: {label: '工作区', rank: 0},
  AGENT_HOST_SKILL_SOURCE_NESTED_WORKSPACE: {label: '工作区', rank: 0},
  AGENT_HOST_SKILL_SOURCE_USER: {label: '用户', rank: 1},
  AGENT_HOST_SKILL_SOURCE_TEAM: {label: '团队', rank: 1},
  AGENT_HOST_SKILL_SOURCE_PLUGIN: {label: '插件', rank: 2},
  AGENT_HOST_SKILL_SOURCE_BUILT_IN: {label: '内置', rank: 3}
};

function textOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function clip(value, cap) {
  const text = textOf(value).trim();
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

function errorMessage(error) {
  return String(error?.message || error || '未知错误');
}

function sanitizeWindowsUser(value) {
  return textOf(value).replace(/[^A-Za-z0-9._-]/g, '_') || 'user';
}

function defaultUserName(environment = process.env) {
  try {
    const name = os.userInfo().username;
    if (name) return name;
  } catch { /* fall back to environment */ }
  return textOf(environment?.USERNAME).trim() || textOf(environment?.USER).trim() || 'user';
}

function isWindowsPipePath(value) {
  return textOf(value).toLowerCase().startsWith('\\\\.\\pipe\\');
}

// Cursor lowercases/normalizes the daemon storage root before hashing so the
// pipe name stays stable across casings and trailing separators.
function windowsRootKey(root) {
  let value = textOf(root).trim();
  if (value.startsWith('\\\\?\\UNC\\')) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\')) value = value.slice(4);
  const normalized = path.win32.normalize(value);
  const head = path.win32.parse(normalized).root;
  const trimmed = normalized.length <= head.length ? normalized : normalized.replace(/[\\/]+$/, '');
  return trimmed.toLowerCase();
}

// Cursor's agent host daemon names its Windows pipe
//   \\.\pipe\<pipePrefix>-<user>-<sha256(lowercasedRoot)[:12]>
// (agentHostDaemonEndpoint in @cursor/agent-host-daemon). Reproduce that
// derivation so the execution page reaches the same daemon the IDE uses.
export function agentHostWindowsPipe(root, {userName = '', pipePrefix = WINDOWS_PIPE_PREFIXES[0]} = {}) {
  const user = sanitizeWindowsUser(userName);
  const digest = createHash('sha256').update(windowsRootKey(root)).digest('hex').slice(0, 12);
  return `${WINDOWS_PIPE_ROOT}${pipePrefix}-${user}-${digest}`;
}

function windowsDaemonRoots({home, environment}) {
  const p = path.win32;
  const roots = [];
  const seen = new Set();
  const add = (root, prefixes) => {
    const key = windowsRootKey(root);
    if (!key || seen.has(key)) return;
    seen.add(key);
    roots.push({root, prefixes});
  };
  const custom = textOf(environment.MOLTEN_GLASS_DAEMON_DIR).trim();
  if (custom) {
    add(custom, ['grok-build-desktop', 'molten-glass']);
    add(p.join(custom, 'build-desktop'), ['grok-build-desktop', 'molten-glass']);
  }
  add(p.join(home, '.grok', 'agent-host-daemon'), ['grok-build-desktop']);
  add(p.join(home, '.grok', 'build-desktop'), ['grok-build-desktop']);
  add(p.join(home, '.molten-glass'), ['molten-glass']);
  add(p.join(home, '.cursor-agents'), ['molten-glass', 'grok-build-desktop']);
  return roots;
}

// Filter and rank pipe names returned by `fs.readdirSync('\\\\.\\pipe\\')`:
// keep only daemon-shaped names (this drops the sibling `-grep` pipe and
// unrelated pipes), preferring the current user and hosted Grok Build first.
export function windowsAgentHostPipeCandidates(names = [], {userName = ''} = {}) {
  const user = sanitizeWindowsUser(userName);
  return (Array.isArray(names) ? names : [])
    .map((name) => textOf(name))
    .map((name, index) => {
      if (!WINDOWS_PIPE_NAME.test(name)) return null;
      const prefixAt = WINDOWS_PIPE_PREFIXES.findIndex((prefix) => name.startsWith(`${prefix}-`));
      if (prefixAt < 0) return null;
      const own = name.startsWith(`${WINDOWS_PIPE_PREFIXES[prefixAt]}-${user}-`);
      return {pipe: `${WINDOWS_PIPE_ROOT}${name}`, rank: prefixAt * 2 + (own ? 0 : 1), index};
    })
    .filter(Boolean)
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.pipe);
}

function endpointPresent(candidate) {
  try {
    const info = fs.statSync(candidate);
    // Windows named pipes stat as regular files and are addressed directly.
    if (isWindowsPipePath(candidate)) return true;
    return info.isSocket();
  } catch {
    return false;
  }
}

// Look in every location the managed / standalone / legacy agents daemon can
// use. A caller can override everything with CURSOR_BRIDGE_AGENT_HOST_SOCKET.
export function agentHostSocketCandidates({
  home = os.homedir(),
  environment = process.env,
  platform = process.platform,
  userName = defaultUserName(environment)
} = {}) {
  const list = [];
  const explicit = textOf(environment.CURSOR_BRIDGE_AGENT_HOST_SOCKET).trim();
  if (explicit) list.push(explicit);
  if (platform === 'win32') {
    for (const {root, prefixes} of windowsDaemonRoots({home, environment})) {
      for (const pipePrefix of prefixes) {
        list.push(agentHostWindowsPipe(root, {userName, pipePrefix}));
      }
    }
    return [...new Set(list)];
  }
  const custom = textOf(environment.MOLTEN_GLASS_DAEMON_DIR).trim();
  if (custom) {
    list.push(path.join(custom, 'daemon.sock'));
    list.push(path.join(custom, 'agent-host-daemon', 'daemon.sock'));
  }
  list.push(
    path.join(home, SOCKET_REL),
    path.join(home, '.grok', 'agent-host', 'daemon.sock'),
    path.join(home, '.molten-glass', 'agent-host-daemon', 'daemon.sock'),
    path.join(home, '.cursor-agents', 'daemon.sock'),
    path.join(home, '.cursor-agents-dev', 'daemon.sock')
  );
  return [...new Set(list)];
}

export function findAgentHostSocket({
  home = os.homedir(),
  environment = process.env,
  socketPath = '',
  platform = process.platform,
  userName = defaultUserName(environment)
} = {}) {
  const explicit = textOf(socketPath).trim();
  if (explicit && endpointPresent(explicit)) return explicit;
  for (const candidate of agentHostSocketCandidates({home, environment, platform, userName})) {
    if (endpointPresent(candidate)) return candidate;
  }
  if (platform === 'win32') {
    // Custom roots / backend profiles can produce a pipe name that is not in
    // the static list; the system pipe namespace still tells us it exists.
    let names = [];
    try { names = fs.readdirSync(WINDOWS_PIPE_ROOT); } catch { /* no pipe namespace */ }
    for (const pipe of windowsAgentHostPipeCandidates(names, {userName})) {
      if (endpointPresent(pipe)) return pipe;
    }
  }
  return '';
}

function rpcFailure(method, data, status, text) {
  const error = new Error(`Agent Host ${method} 调用失败：${data?.message || data?.error || text || `HTTP ${status}`}`);
  error.rpcCode = textOf(data?.code);
  error.status = status;
  return error;
}

export function rpcCall(socketPath, method, body = {}, {timeoutMs = 15000} = {}) {
  return new Promise((resolve, reject) => {
    const session = rpcSessionFor(socketPath);
    const client = session.client;
    session.inflight += 1;
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
    try { client.ref?.(); } catch { /* older runtime */ }
    let settled = false;
    let timer = null;
    let request = null;
    const fail = (error) => finish(reject, error, {closeRequest: true});
    const finish = (callback, value, {closeRequest = false} = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.pending.delete(fail);
      if (closeRequest) {
        try { request?.close(); } catch { /* ignore */ }
      }
      releaseRpcSession(session);
      callback(value);
    };
    session.pending.add(fail);
    timer = setTimeout(() => {
      finish(reject, Object.assign(new Error(`Agent Host ${method} 调用超时`), {code: 'ETIMEDOUT'}), {closeRequest: true});
    }, timeoutMs);
    try {
      request = client.request({
        ':method': 'POST',
        ':path': `/${SERVICE}/${method}`,
        'content-type': 'application/json',
        'accept': 'application/json',
        'connect-protocol-version': '1'
      });
    } catch (error) {
      finish(reject, error);
      return;
    }
    request.on('error', fail);
    let status = 0;
    request.on('response', (headers) => { status = Number(headers[':status']) || 0; });
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let data = null;
      try { data = text ? JSON.parse(text) : {}; } catch { /* keep raw text */ }
      const errorEnvelope = data && typeof data === 'object'
        && typeof data.code === 'string' && typeof data.message === 'string'
        && Object.keys(data).every((key) => key === 'code' || key === 'message' || key === 'details');
      if (status >= 200 && status < 300 && !errorEnvelope) {
        // Connect errors may arrive with HTTP 200 and {code, message}.
        return finish(resolve, data ?? {});
      }
      finish(reject, rpcFailure(method, data, status, text));
    });
    request.end(JSON.stringify(body ?? {}));
  });
}

function envelopeFrame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const head = Buffer.alloc(5);
  head.writeUInt8(0, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

// Opens a Connect server-streaming call (JSON envelopes) and feeds each
// message payload to onEvent. Returns a close handle.
export function openConnectStream(socketPath, method, body = {}, {onEvent = () => {}, onError = () => {}, onEnd = () => {}} = {}) {
  const client = http2.connect('http://localhost', {path: socketPath});
  let closed = false;
  let request = null;
  let buffer = Buffer.alloc(0);
  const close = () => {
    if (closed) return;
    closed = true;
    try { request?.close(); } catch { /* ignore */ }
    try { client.close(); } catch { /* ignore */ }
  };
  const fail = (error) => {
    if (closed) return;
    close();
    onError(error);
  };
  client.on('error', fail);
  client.on('close', () => { if (!closed) { closed = true; onEnd(); } });
  try {
    request = client.request({
      ':method': 'POST',
      ':path': `/${SERVICE}/${method}`,
      'content-type': 'application/connect+json',
      'accept': 'application/connect+json',
      'connect-protocol-version': '1',
      'accept-encoding': 'identity'
    });
  } catch (error) {
    fail(error);
    return {close};
  }
  request.on('error', fail);
  request.on('response', (headers) => {
    const status = Number(headers[':status']) || 0;
    if (status < 200 || status >= 300) {
      fail(new Error(`Agent Host ${method} HTTP ${status}`));
    }
  });
  request.on('data', (chunk) => {
    if (closed) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 5) {
      const flags = buffer.readUInt8(0);
      const length = buffer.readUInt32BE(1);
      if (buffer.length < 5 + length) break;
      const payload = buffer.subarray(5, 5 + length).toString('utf8');
      buffer = buffer.subarray(5 + length);
      let value = null;
      try { value = payload ? JSON.parse(payload) : null; } catch { continue; }
      if (flags & 0x02) {
        if (value?.error) fail(new Error(value.error.message || 'Agent Host stream error'));
        else { close(); onEnd(); }
        return;
      }
      if (flags & 0x01) continue; // compressed frame; daemon answers identity on request
      if (value) onEvent(value);
    }
  });
  request.on('end', () => {
    if (closed) return;
    close();
    onEnd();
  });
  request.end(envelopeFrame(body));
  return {close};
}

// --- connect+proto AttachSession: raw ConversationStateStructure -------------
//
// The IDE stores a composer's conversation state in composerData.conversationState
// as "~" + base64(ConversationStateStructure protobuf). The JSON Connect stream
// above only yields a JSON projection of that message, which does not round-trip
// byte for byte, so the same endpoint is asked for application/connect+proto
// frames and the first event's field 3 (conversation_state) is returned verbatim.
// control/cursor-ide-sync.js uses this to mirror a remotely created session into
// Cursor's chat history with a state the IDE accepts as its own.

export function encodeProtoVarint(value) {
  let v = BigInt(value);
  const out = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return Buffer.from(out);
}

function protoVarintField(tag, value) {
  return Buffer.concat([encodeProtoVarint((tag << 3) | 0), encodeProtoVarint(value)]);
}

function protoBytesField(tag, bytes) {
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([encodeProtoVarint((tag << 3) | 2), encodeProtoVarint(payload.length), payload]);
}

function protoStringField(tag, text) {
  return protoBytesField(tag, Buffer.from(String(text), 'utf8'));
}

export function readProtoVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  let i = pos;
  for (;;) {
    if (i >= buf.length) return null;
    const byte = buf[i++];
    result |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
    shift += 7n;
    if (shift > 63n) return null;
  }
  return {value: Number(result), next: i};
}

// Walks one protobuf message and returns its top-level fields. Length-delimited
// fields keep their payload as Buffer; varints keep the JS number.
export function scanProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const key = readProtoVarint(buf, pos);
    if (!key) break;
    const tag = key.value >>> 3;
    const wire = key.value & 7;
    pos = key.next;
    if (wire === 0) {
      const v = readProtoVarint(buf, pos);
      if (!v) break;
      pos = v.next;
      fields.push({tag, wire, value: v.value});
    } else if (wire === 1) {
      pos += 8;
      fields.push({tag, wire});
    } else if (wire === 2) {
      const l = readProtoVarint(buf, pos);
      if (!l) break;
      pos = l.next;
      const end = pos + l.value;
      if (end > buf.length) break;
      fields.push({tag, wire, bytes: buf.subarray(pos, end)});
      pos = end;
    } else if (wire === 5) {
      pos += 4;
      fields.push({tag, wire});
    } else {
      break;
    }
  }
  return fields;
}

// agent.v1.AttachAgentHostSessionRequest:
//   1 session_id, 3 background_task_completions_only, 4 client_instance_id,
//   7 include_saved_conversation_state.
export function buildAttachSessionProtoRequest({sessionId, clientInstanceId = ''} = {}) {
  return Buffer.concat([
    protoStringField(1, sessionId),
    protoVarintField(3, 0),
    protoStringField(4, clientInstanceId),
    protoVarintField(7, 1)
  ]);
}

// AgentHostSessionEvent oneof: field 3 carries conversation_state (message).
export function conversationStateFromSessionEvent(eventBytes) {
  if (!eventBytes || eventBytes.length < 2) return null;
  for (const field of scanProtoFields(eventBytes)) {
    if (field.tag === 3 && field.wire === 2 && field.bytes && field.bytes.length) return field.bytes;
  }
  return null;
}

// Reads the raw ConversationStateStructure bytes for a session from the local
// daemon. Resolves null on timeout, missing socket or any transport error —
// callers treat the state as best effort.
export function readSessionConversationState(socketPath, sessionId, {timeoutMs = 5000, clientInstanceId = ''} = {}) {
  return new Promise((resolve) => {
    const id = String(sessionId || '').trim();
    if (!socketPath || !id) { resolve(null); return; }
    let settled = false;
    let client = null;
    let request = null;
    let buffer = Buffer.alloc(0);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { request?.close(); } catch { /* ignore */ }
      try { client?.close(); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), Math.max(200, Number(timeoutMs) || 5000));
    timer.unref?.();
    try {
      client = http2.connect('http://localhost', {path: socketPath});
      client.on('error', () => finish(null));
      request = client.request({
        ':method': 'POST',
        ':path': `/${SERVICE}/AttachSession`,
        'content-type': 'application/connect+proto',
        'accept-encoding': 'identity',
        'connect-protocol-version': '1'
      });
      request.on('error', () => finish(null));
      request.on('data', (chunk) => {
        if (settled) return;
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        while (buffer.length >= 5) {
          const flags = buffer.readUInt8(0);
          const length = buffer.readUInt32BE(1);
          if (buffer.length < 5 + length) break;
          const payload = buffer.subarray(5, 5 + length);
          buffer = buffer.subarray(5 + length);
          if (flags & 0x02) { finish(null); return; }
          if (flags & 0x01) continue; // compressed frame: daemon answers identity
          const state = conversationStateFromSessionEvent(payload);
          if (state) { finish(Buffer.from(state)); return; }
        }
      });
      request.on('end', () => finish(null));
      const body = buildAttachSessionProtoRequest({
        sessionId: id,
        clientInstanceId: clientInstanceId || `magpie-ide-sync-${process.pid}-${Date.now().toString(36)}`
      });
      const head = Buffer.alloc(5);
      head.writeUInt8(0, 0);
      head.writeUInt32BE(body.length, 1);
      request.end(Buffer.concat([head, body]));
    } catch {
      finish(null);
    }
  });
}

// Opens a long-lived bidi Connect stream on OpenAgentHostSurfaceChannel. The
// daemon counts this stream as a connected client for its idle-exit clock and
// pushes heartbeats every 15 s. Unlike openConnectStream this keeps the
// request body open (it never calls request.end) and answers any unexpected
// surface callback with UNIMPLEMENTED_KIND so the daemon routes it elsewhere
// instead of waiting for a timeout. Returns {close}.
export function openAgentHostSurfaceKeepalive(socketPath, {
  clientInstanceId = `${AGENT_HOST_KEEPALIVE_CLIENT}-${process.pid}`,
  heartbeatTimeoutMs = KEEPALIVE_HEARTBEAT_TIMEOUT_MS,
  onReady = () => {},
  onError = () => {},
  onEnd = () => {}
} = {}) {
  const client = http2.connect('http://localhost', {path: socketPath});
  let closed = false;
  let request = null;
  let buffer = Buffer.alloc(0);
  let beatTimer = null;
  const clearBeat = () => {
    if (beatTimer) { clearTimeout(beatTimer); beatTimer = null; }
  };
  const armBeat = () => {
    clearBeat();
    beatTimer = setTimeout(() => fail(new Error('Agent Host 保活通道心跳超时')), heartbeatTimeoutMs);
    beatTimer.unref?.();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearBeat();
    try { request?.close(); } catch { /* ignore */ }
    try { client.close(); } catch { /* ignore */ }
  };
  const fail = (error) => {
    if (closed) return;
    close();
    onError(error);
  };
  const end = () => {
    if (closed) return;
    close();
    onEnd();
  };
  const answerInvocation = (invocation) => {
    const callbackId = textOf(invocation?.callbackId).trim();
    if (!callbackId) return;
    const target = textOf(invocation?.targetClientInstanceId).trim() || clientInstanceId;
    rpcCall(socketPath, 'RespondAgentHostSurfaceCallback', {
      callbackId,
      clientInstanceId: target,
      error: {code: 'UNIMPLEMENTED_KIND', message: 'magpie remote control keepalive channel handles no surface callbacks'}
    }, {timeoutMs: 5000}).catch(() => {});
  };
  client.on('error', fail);
  client.on('close', () => { if (!closed) end(); });
  try {
    request = client.request({
      ':method': 'POST',
      ':path': `/${SERVICE}/OpenAgentHostSurfaceChannel`,
      'content-type': 'application/connect+json',
      'accept': 'application/connect+json',
      'connect-protocol-version': '1',
      'accept-encoding': 'identity'
    });
  } catch (error) {
    fail(error);
    return {close};
  }
  request.on('error', fail);
  request.on('response', (headers) => {
    const status = Number(headers[':status']) || 0;
    if (status < 200 || status >= 300) fail(new Error(`Agent Host OpenAgentHostSurfaceChannel HTTP ${status}`));
  });
  request.on('data', (chunk) => {
    if (closed) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 5) {
      const flags = buffer.readUInt8(0);
      const length = buffer.readUInt32BE(1);
      if (buffer.length < 5 + length) break;
      const payload = buffer.subarray(5, 5 + length).toString('utf8');
      buffer = buffer.subarray(5 + length);
      let value = null;
      try { value = payload ? JSON.parse(payload) : null; } catch { continue; }
      if (flags & 0x02) {
        if (value?.error) fail(new Error(value.error.message || 'Agent Host 保活通道错误'));
        else end();
        return;
      }
      if (flags & 0x01) continue; // compressed frame; daemon answers identity on request
      if (!value) continue;
      if (value.invocation) {
        answerInvocation(value.invocation);
        continue;
      }
      if (value.heartbeat) {
        armBeat();
        onReady();
      }
    }
  });
  request.on('end', () => { if (!closed) end(); });
  armBeat();
  request.write(envelopeFrame({
    clientInstanceId,
    handledKinds: AGENT_HOST_KEEPALIVE_KINDS,
    hookSteps: []
  }));
  return {close};
}

function bridgeProxyFromRoot(root) {
  if (!root) return '';
  try {
    const status = JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8'));
    // Only a live connection has a proxy to inject: status.json keeps
    // `lastProxy` after a disconnect for port reuse, but handing that dead
    // port to a freshly spawned daemon would pin it on a closed listener
    // (issue #52).
    const live = status?.state === 'connected' || status?.state === 'standby';
    const proxy = live ? textOf(status?.proxy).trim() : '';
    if (proxy) return proxy;
  } catch { /* fall through to agent-env */ }
  try {
    const text = fs.readFileSync(path.join(root, 'agent-env'), 'utf8');
    const match = /^export HTTPS_PROXY=(.+)$/m.exec(text);
    if (match) return match[1].trim().replace(/^['"]|['"]$/g, '');
  } catch { /* bridge env not available */ }
  return '';
}

// Cursor ships the daemon as plain JS beside its bundled Node binary, so the
// bridge can restart a daemon that idle-exited without relaunching the IDE or
// closing the user's windows. Layouts: macOS Contents/Resources/app, then
// Windows/Linux resources/app.
function agentHostDaemonResources(appPath) {
  if (!appPath) return null;
  const bases = [
    path.join(appPath, 'Contents', 'Resources', 'app'),
    path.join(appPath, 'resources', 'app'),
    appPath
  ];
  for (const base of bases) {
    const nodePath = path.join(base, 'resources', 'helpers', 'node');
    const daemonScript = path.join(base, 'extensions', 'cursor-agent-host', 'dist', 'agent-host-daemon', 'dist', 'bin', 'daemon.cjs');
    if (!fs.existsSync(nodePath) || !fs.existsSync(daemonScript)) continue;
    const sandboxHelper = path.join(base, 'resources', 'helpers', 'cursorsandbox');
    return {base, nodePath, daemonScript, sandboxHelper: fs.existsSync(sandboxHelper) ? sandboxHelper : ''};
  }
  return null;
}

// Starts the same detached daemon Cursor uses, with the bridge proxy injected
// into its environment (the daemon builds turns through the local engine).
export function spawnAgentHostDaemon({
  home = os.homedir(),
  root = '',
  environment = process.env,
  platform = process.platform,
  socketPath = '',
  appPath = '',
  launch = null,
  spawnImpl = spawn,
  log = () => {}
} = {}) {
  if (platform === 'win32') return {ok: false, reason: 'unsupported-platform'};
  if (textOf(environment.CURSOR_BRIDGE_AGENT_HOST_SOCKET).trim()
    || textOf(environment.MOLTEN_GLASS_DAEMON_DIR).trim()) {
    return {ok: false, reason: 'custom-daemon-dir'};
  }
  const resolvedApp = textOf(appPath).trim() || cursorDirFor(home, platform, environment);
  const bundle = launch || agentHostDaemonResources(resolvedApp);
  if (!bundle) return {ok: false, reason: 'cursor-bundle-not-found'};
  const daemonRoot = path.join(home, '.grok', 'agent-host-daemon');
  const sock = textOf(socketPath).trim() || path.join(daemonRoot, 'daemon.sock');
  const cwd = path.join(daemonRoot, 'daemon-cwd');
  let logFd = null;
  try {
    fs.mkdirSync(cwd, {recursive: true, mode: 0o700});
    try { logFd = fs.openSync(path.join(daemonRoot, 'daemon.log'), 'a', 0o600); } catch { logFd = null; }
    const proxy = bridgeProxyFromRoot(root);
    const caPath = root ? path.join(root, 'data', 'ca', 'ca.crt') : '';
    const proxyEnv = proxy ? cursorProxyEnv({proxy, caPath: caPath && fs.existsSync(caPath) ? caPath : null}) : {};
    const identity = agentHostDaemonIdentityForSpawn({
      home, root, environment, platform, appPath: resolvedApp, sandboxHelper: bundle.sandboxHelper || ''
    });
    const env = {
      ...environment,
      ...proxyEnv,
      HOME: home,
      NODE_COMPILE_CACHE: textOf(environment.NODE_COMPILE_CACHE).trim() || path.join(daemonRoot, 'node-compile-cache'),
      ...(identity ? {[AGENT_HOST_BUILD_IDENTITY_ENV]: identity} : {})
    };
    const args = [
      bundle.daemonScript,
      '--detached',
      '--listen', `unix://${sock}`,
      '--blobs-dir', daemonRoot,
      '--agents-dir', daemonRoot,
      '--third-party-extensibility', 'off',
      ...(bundle.sandboxHelper ? ['--sandbox-helper', bundle.sandboxHelper] : []),
      '--metrics',
      '--process-metrics',
      '--link-shared-payment-token-log-redaction'
    ];
    const child = spawnImpl(bundle.nodePath, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
      windowsHide: true
    });
    child.on('error', (error) => {
      try { log(`agent host daemon spawn error: ${errorMessage(error)}`); } catch { /* logging guard */ }
    });
    child.unref?.();
    return {ok: true, pid: child.pid || null, daemonRoot, socketPath: sock};
  } catch (error) {
    return {ok: false, reason: errorMessage(error)};
  } finally {
    if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
  }
}

// Cursor 3.37+ replaces an outdated Agent Host daemon by itself, but its
// ShutdownDaemon request carries `only_if_no_other_client`: every other open
// surface channel — including this keepalive — makes the daemon refuse it
// (`ShutdownDaemon(only_if_no_other_client=true) refused:
// otherOpenSurfaceChannels=1`). The old daemon then stays alive (the keepalive
// holds its idle-exit clock) and the app reports 「本地智能体不可用」until
// someone kills grok-agents by hand (issue #74). The helpers below let the
// keepalive reconcile the daemon build itself: compare daemon.json with the
// app's product.json, ask the daemon to stop only when idle, release our
// channel once that is accepted, then start the daemon of the app now on disk.
const DAEMON_VERSION_CHECK_MS = 30 * 1000;
const DAEMON_STOP_WAIT_MS = 15 * 1000;
const DAEMON_STOP_SIGNAL_MS = 10 * 1000;
const DAEMON_STOP_POLL_MS = 250;
const DAEMON_RECONCILE_REASON = 'magpie-bridge: replace stale daemon after app update';

function parseSemver(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(textOf(value).trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareSemver(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

// product.json rewrites the last character of `commit` to commitLastCharacter
// (Cursor 3.37: `…ee90` while the daemon reports the real `…ee92`); the true
// value lives in `realCommit`. Accept the rewritten form too so the same build
// is never mistaken for a different one.
function buildCommitMatches(daemonCommit, appBuild) {
  const daemon = textOf(daemonCommit).trim();
  const app = textOf(appBuild?.commit).trim();
  if (!daemon || !app) return false;
  if (daemon === app) return true;
  const last = textOf(appBuild?.commitLastCharacter).trim();
  return Boolean(last)
    && daemon.length === app.length
    && app.slice(-1) === last
    && daemon.slice(0, -1) === app.slice(0, -1);
}

// Mirrors the Cursor engine's own build comparison (Gu in engine.cjs): commit
// first, then the cursor version, then the build date.
export function compareAgentHostBuilds(daemon, app) {
  if (!daemon || !app) return 'unknown';
  if (buildCommitMatches(daemon.commit, app)) return 'same';
  const daemonVersion = parseSemver(daemon.cursorVersion);
  const appVersion = parseSemver(app.version);
  if (daemonVersion && appVersion) {
    const order = compareSemver(daemonVersion, appVersion);
    if (order !== 0) return order < 0 ? 'older' : 'newer';
  }
  const daemonTime = Date.parse(textOf(daemon.buildDate));
  const appTime = Date.parse(textOf(app.date));
  if (Number.isFinite(daemonTime) && Number.isFinite(appTime) && daemonTime !== appTime) {
    return daemonTime < appTime ? 'older' : 'newer';
  }
  return 'unknown';
}

export function readCursorAppBuild(appPath) {
  const root = textOf(appPath).trim();
  if (!root) return null;
  for (const base of [
    path.join(root, 'Contents', 'Resources', 'app'),
    path.join(root, 'resources', 'app'),
    root
  ]) {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(path.join(base, 'product.json'), 'utf8')); } catch { continue; }
    const version = textOf(data?.version).trim();
    const commit = textOf(data?.realCommit).trim() || textOf(data?.commit).trim();
    if (!version && !commit) continue;
    return {
      version,
      commit,
      commitLastCharacter: textOf(data?.commitLastCharacter).trim(),
      date: textOf(data?.date).trim()
    };
  }
  return null;
}

export function readAgentHostDaemonBuild(daemonRoot) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(daemonRoot, 'daemon.json'), 'utf8'));
    if (!data || typeof data !== 'object') return null;
    // A version file without build fields cannot be compared: leave it alone.
    if (!textOf(data.cursorVersion).trim() && !textOf(data.commit).trim()) return null;
    return {
      pid: Number(data.pid) || 0,
      cursorVersion: textOf(data.cursorVersion).trim(),
      commit: textOf(data.commit).trim(),
      buildDate: textOf(data.buildDate).trim(),
      hostname: textOf(data.hostname).trim(),
      built: data.built !== false
    };
  } catch {
    return null;
  }
}

function posixAgentHostDaemonPids() {
  try {
    const result = spawnSync('pgrep', ['-x', 'grok-agents'], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    if (result.status !== 0 || !result.stdout) return [];
    return String(result.stdout).trim().split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

// The Cursor app only accepts an Agent Host daemon it can attribute to itself:
// it spawns its daemon with AGENT_HOST_DAEMON_BUILD_IDENTITY and parses that
// string (cvn() in the app's engine) into launcher + bundle + contract
// fingerprint. A daemon the bridge starts without it reports
// `1.0.0+start:<pid>` and the app rejects it as a foreign daemon, showing
// 「智能体主机不可用」 (issue #74). Rebuild the identity the app expects for
// its detached molten-glass daemon, and remember the identity of a daemon the
// app started whenever the keepalive sees one.
const AGENT_HOST_BUILD_IDENTITY_ENV = 'AGENT_HOST_DAEMON_BUILD_IDENTITY';
const AGENT_HOST_IDENTITY_FILE = 'agent-host-daemon-identity.json';

function realpathOrSelf(file) {
  try { return fs.realpathSync(file); } catch { return file; }
}

function cursorRipgrepBin(appPath, platform = process.platform) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const target = `${platform}-${arch}`;
  const exe = platform === 'win32' ? 'rg.exe' : 'rg';
  for (const base of [
    path.join(appPath, 'Contents', 'Resources', 'app'),
    path.join(appPath, 'resources', 'app'),
    appPath
  ]) {
    for (const rel of [
      path.join('node_modules', '@cursor', `ripgrep-${target}`, 'bin', exe),
      path.join('node_modules', '@vscode', 'ripgrep', 'bin', exe)
    ]) {
      const candidate = path.join(base, rel);
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* try next */ }
    }
  }
  return '';
}

// Mirrors fvn()/OLi() in the app's engine for the launcher=molten-glass,
// mode=detached daemon the bridge starts. Optional gates this build does not
// set (localLoop, updater, localDataRetention, hooks, ...) stay out.
export function buildAgentHostDaemonIdentity({
  appPath = '',
  home = os.homedir(),
  environment = process.env,
  platform = process.platform,
  appBuild = null,
  sandboxHelper = '',
  httpCompatibility = ''
} = {}) {
  const resolvedApp = textOf(appPath).trim() || cursorDirFor(home, platform, environment);
  const build = appBuild || readCursorAppBuild(resolvedApp);
  if (!build || !build.version || !build.commit) return '';
  const helper = textOf(sandboxHelper).trim() || agentHostDaemonResources(resolvedApp)?.sandboxHelper || '';
  const helperReal = helper && platform !== 'win32' ? realpathOrSelf(helper) : '';
  let protocol = textOf(httpCompatibility).trim();
  if (!protocol) {
    protocol = 'http2';
    try {
      protocol = protocolFromSettings(settingsDocument(cursorSettingsFor(home, platform, environment)).data);
    } catch { /* unreadable settings follow the app default */ }
  }
  const parts = [
    '--conversation-state-layout', 'linear',
    '--end-command-groups-at-exit', 'on',
    '--canvas-kit', 'cursor-pages',
    '--turn-mode-read-only', 'on',
    '--trusted-workspaces', 'on',
    '--third-party-extensibility', 'off',
    ...(protocol === 'http2' ? [] : ['--http-compatibility', protocol]),
    ...(helperReal ? ['--sandbox-helper'] : []),
    '--metrics'
  ];
  const contract = parts.join(':').replace(
    /^--conversation-state-layout:linear:/,
    '--conversation-state-layout:linear:--detached:'
  );
  const rg = cursorRipgrepBin(resolvedApp, platform) ? ':rg' : '';
  const launcherExtra = helperReal ? `:--sandbox-helper:${helperReal}` : '';
  return `molten-glass:${build.version}:${build.commit}${rg}:${contract}${launcherExtra}`;
}

function agentHostIdentityCacheFile(root) {
  return root ? path.join(root, 'data', AGENT_HOST_IDENTITY_FILE) : '';
}

function readCachedAgentHostIdentity(root, appBuild) {
  const file = agentHostIdentityCacheFile(root);
  if (!file || !appBuild?.version || !appBuild?.commit) return '';
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.version === appBuild.version && data?.commit === appBuild.commit && textOf(data?.identity).trim()) {
      return textOf(data.identity).trim();
    }
  } catch { /* no cache yet */ }
  return '';
}

// The identity the app itself gives its daemon is the ground truth (it moves
// with settings and gates). Remember it while the keepalive is connected so a
// later bridge restart can spawn a daemon the app still accepts.
export async function rememberAgentHostDaemonIdentity({
  root = '',
  socketPath = '',
  appBuild = null
} = {}) {
  const file = agentHostIdentityCacheFile(root);
  const sock = textOf(socketPath).trim();
  if (!file || !sock || !appBuild?.version || !appBuild?.commit) return '';
  try {
    const info = await rpcCall(sock, 'GetDaemonInfo', {expectedApiSchemaRevision: '1'}, {timeoutMs: 5000});
    const identity = textOf(info?.buildIdentity).trim();
    if (!/^(?:molten-glass|cursor-ide-shared):/.test(identity)) return '';
    const prefix = `${appBuild.version}:${appBuild.commit}`;
    if (!identity.startsWith(`molten-glass:${prefix}`) && !identity.startsWith(`cursor-ide-shared:${prefix}`)) return '';
    try {
      fs.mkdirSync(path.dirname(file), {recursive: true});
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({
        version: appBuild.version,
        commit: appBuild.commit,
        identity,
        updatedAt: new Date().toISOString()
      }), {mode: 0o600});
      fs.renameSync(temporary, file);
    } catch { /* best effort */ }
    return identity;
  } catch {
    return '';
  }
}

export function agentHostDaemonIdentityForSpawn({
  home = os.homedir(),
  root = '',
  environment = process.env,
  platform = process.platform,
  appPath = '',
  sandboxHelper = ''
} = {}) {
  const resolvedApp = textOf(appPath).trim() || cursorDirFor(home, platform, environment);
  const build = readCursorAppBuild(resolvedApp);
  return readCachedAgentHostIdentity(root, build)
    || buildAgentHostDaemonIdentity({appPath: resolvedApp, home, environment, platform, appBuild: build, sandboxHelper});
}

function daemonProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

// Decides whether the running daemon should be replaced by the build of the
// app currently on disk. File reads only (plus one `pgrep` once the daemon is
// actually older), so the keepalive can call it on every check without side
// effects.
export function planAgentHostDaemonReconcile({
  home = os.homedir(),
  environment = process.env,
  platform = process.platform,
  socketPath = '',
  appPath = '',
  daemonPids = posixAgentHostDaemonPids,
  hostname = os.hostname()
} = {}) {
  if (platform === 'win32') return {action: 'skip', reason: 'unsupported-platform'};
  if (textOf(environment.CURSOR_BRIDGE_AGENT_HOST_SOCKET).trim()
    || textOf(environment.MOLTEN_GLASS_DAEMON_DIR).trim()) {
    return {action: 'skip', reason: 'custom-daemon-dir'};
  }
  const socket = textOf(socketPath).trim();
  if (!socket) return {action: 'skip', reason: 'no-socket'};
  const daemonRoot = path.dirname(socket);
  const daemon = readAgentHostDaemonBuild(daemonRoot);
  if (!daemon) return {action: 'skip', reason: 'daemon-build-unreadable'};
  const resolvedApp = textOf(appPath).trim() || cursorDirFor(home, platform, environment);
  const app = readCursorAppBuild(resolvedApp);
  if (!app) return {action: 'skip', reason: 'app-build-unreadable'};
  const relation = compareAgentHostBuilds(daemon, app);
  if (relation !== 'older') return {action: 'none', reason: relation, daemon, app};
  if (daemon.built === false) return {action: 'skip', reason: 'daemon-not-built'};
  if (daemon.hostname && hostname && daemon.hostname.toLowerCase() !== String(hostname).toLowerCase()) {
    return {action: 'skip', reason: 'other-host'};
  }
  if (!Number.isInteger(daemon.pid) || daemon.pid <= 0 || daemon.pid === process.pid) {
    return {action: 'skip', reason: 'daemon-pid-invalid'};
  }
  let pids = null;
  try { pids = typeof daemonPids === 'function' ? daemonPids() : null; } catch { pids = null; }
  if (!Array.isArray(pids) || !pids.map(Number).includes(daemon.pid)) {
    return {action: 'skip', reason: 'daemon-pid-not-running'};
  }
  return {action: 'replace', reason: 'older-build', daemonRoot, socketPath: socket, pid: daemon.pid, daemon, app};
}

// Stops a daemon that is strictly older than the app on disk (only when the
// daemon itself confirms it is idle) and starts the app's current daemon. The
// request deliberately omits onlyIfNoOtherClient: the replacement must succeed
// while other surface channels — the app's own or ours — are open, and the
// daemon's only-if-idle checks already refuse to interrupt running work.
export async function reconcileAgentHostDaemonBuild({
  home = os.homedir(),
  root = '',
  environment = process.env,
  platform = process.platform,
  socketPath = '',
  appPath = '',
  log = () => {},
  spawnDaemon = spawnAgentHostDaemon,
  rpc = rpcCall,
  isAlive = daemonProcessAlive,
  terminate = (pid, signal) => process.kill(pid, signal),
  daemonPids = posixAgentHostDaemonPids,
  hostname = os.hostname(),
  stopWaitMs = DAEMON_STOP_WAIT_MS,
  stopSignalMs = DAEMON_STOP_SIGNAL_MS,
  pollMs = DAEMON_STOP_POLL_MS,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); }),
  onShutdownAccepted = null,
  plan: presetPlan = null
} = {}) {
  const plan = presetPlan || planAgentHostDaemonReconcile({
    home, environment, platform, socketPath, appPath, daemonPids, hostname
  });
  if (plan.action !== 'replace') return plan;
  const {daemon, app, pid, daemonRoot, socketPath: sock} = plan;
  const from = {version: daemon.cursorVersion, commit: daemon.commit};
  const to = {version: app.version, commit: app.commit};
  let reply = null;
  try {
    reply = await rpc(sock, 'ShutdownDaemon', {
      reason: DAEMON_RECONCILE_REASON,
      onlyIfIdle: true,
      onlyIfNoRunningWork: true,
      stopLimitMs: stopWaitMs
    }, {timeoutMs: 5000});
  } catch (error) {
    return {action: 'waiting', reason: errorMessage(error), from, to, pid};
  }
  if (reply?.refusedOtherClient === true) {
    return {action: 'waiting', reason: textOf(reply?.refusalReason) || 'refused-other-client', from, to, pid};
  }
  if (reply?.shutdownScheduled !== true) {
    return {action: 'waiting', reason: textOf(reply?.refusalReason) || 'shutdown-not-scheduled', from, to, pid};
  }
  if (typeof onShutdownAccepted === 'function') {
    try { onShutdownAccepted(); } catch { /* caller cleanup must not break the stop */ }
  }
  let deadline = now() + stopWaitMs;
  let signalled = false;
  for (;;) {
    if (!isAlive(pid)) break;
    const current = readAgentHostDaemonBuild(daemonRoot);
    if (current && current.pid && current.pid !== pid) break; // another daemon already took over
    const time = now();
    if (!signalled && time >= deadline) {
      signalled = true;
      try { terminate(pid, 'SIGTERM'); } catch { /* already stopped */ }
      try { log(`agent host daemon 未在 ${Math.round(stopWaitMs / 1000)}s 内退出，已发送 SIGTERM（pid=${pid}）`); } catch { /* logging guard */ }
      deadline = time + stopSignalMs;
    } else if (signalled && time >= deadline) {
      return {action: 'waiting', reason: 'stop-timeout', from, to, pid};
    }
    await sleep(pollMs);
  }
  const current = readAgentHostDaemonBuild(daemonRoot);
  if (current && current.pid !== pid && compareAgentHostBuilds(current, app) === 'same') {
    return {action: 'replaced', reason: 'started-by-app', from, to, pid: current.pid || null};
  }
  let launched = null;
  try {
    launched = spawnDaemon({home, root, environment, platform, socketPath: sock, log});
  } catch (error) {
    launched = {ok: false, reason: errorMessage(error)};
  }
  if (!launched?.ok) {
    return {action: 'failed', reason: textOf(launched?.reason) || 'spawn-failed', from, to, pid};
  }
  return {action: 'replaced', reason: 'restarted', from, to, pid: launched.pid || null};
}

// Keeps the Agent Host daemon alive while the remote control service runs:
//   1) holds an OpenAgentHostSurfaceChannel stream (beats every 15 s);
//   2) when the socket is missing, starts Cursor's bundled daemon and polls
//      for its socket;
//   3) never throws into the caller and retries with backoff.
export function createAgentHostKeepalive({
  home = os.homedir(),
  root = '',
  environment = process.env,
  platform = process.platform,
  socketPath = '',
  clientInstanceId = '',
  resolveSocket = null,
  openChannel = openAgentHostSurfaceKeepalive,
  spawnDaemon = spawnAgentHostDaemon,
  heartbeatTimeoutMs = KEEPALIVE_HEARTBEAT_TIMEOUT_MS,
  retryMs = KEEPALIVE_RETRY_MS,
  wakePollMs = KEEPALIVE_WAKE_POLL_MS,
  wakeWaitMs = KEEPALIVE_WAKE_WAIT_MS,
  wakeCooldownMs = KEEPALIVE_WAKE_COOLDOWN_MS,
  wakeUnavailableMs = KEEPALIVE_WAKE_UNAVAILABLE_MS,
  autoWake = true,
  log = () => {},
  now = () => Date.now(),
  appPath = '',
  versionCheckMs = DAEMON_VERSION_CHECK_MS,
  daemonPids = posixAgentHostDaemonPids,
  reconcileDaemon = reconcileAgentHostDaemonBuild
} = {}) {
  const userName = defaultUserName(environment);
  const channelClientId = textOf(clientInstanceId).trim()
    || `${AGENT_HOST_KEEPALIVE_CLIENT}-${process.pid}-${randomUUID().slice(0, 8)}`;
  let stopped = true;
  let channel = null;
  let reconciling = false;
  let lastVersionCheckAt = 0;
  let timer = null;
  let opening = false;
  let failures = 0;
  let state = 'idle';
  let lastError = '';
  let lastSpawnAt = 0;
  let wakeUntil = 0;
  let wakeDisabledUntil = 0;
  let wakeUnavailableReason = '';
  const logAt = new Map();

  function logLimited(key, message, windowMs = DAEMON_LOG_LIMIT_MS) {
    const time = now();
    const previous = logAt.get(key);
    if (previous !== undefined && time - previous < windowMs) return;
    logAt.set(key, time);
    try { log(message); } catch { /* logging guard */ }
  }

  function socket() {
    try {
      if (typeof resolveSocket === 'function') return textOf(resolveSocket()).trim();
      return findAgentHostSocket({home, environment, socketPath, platform, userName});
    } catch {
      return '';
    }
  }

  function retryDelay() {
    const index = Math.min(Math.max(failures - 1, 0), retryMs.length - 1);
    return retryMs[index];
  }

  function clearTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function schedule(delay) {
    if (stopped) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      ensure().catch(() => {});
    }, Math.max(0, delay));
    timer.unref?.();
  }

  function noteClosed(error) {
    if (stopped) return;
    const reason = errorMessage(error);
    const wasConnected = state === 'connected';
    lastError = reason;
    failures = Math.max(1, failures + 1);
    state = 'waiting';
    if (wasConnected) logLimited('disconnected', `agent host keepalive disconnected: ${reason}; retrying`, 30 * 1000);
    else logLimited('connect-failed', `agent host keepalive connect failed: ${reason}; retrying`, 60 * 1000);
    schedule(retryDelay());
  }

  function tryWakeDaemon() {
    const time = now();
    if (wakeUntil > time) return {started: true, polling: true};
    if (!autoWake) return {started: false, reason: 'disabled'};
    if (platform === 'win32') return {started: false, reason: 'unsupported-platform'};
    if (textOf(environment.CURSOR_BRIDGE_AGENT_HOST_SOCKET).trim()
      || textOf(environment.MOLTEN_GLASS_DAEMON_DIR).trim()) {
      return {started: false, reason: 'custom-daemon-dir'};
    }
    if (time < wakeDisabledUntil) return {started: false, reason: wakeUnavailableReason || 'unavailable'};
    if (lastSpawnAt && time - lastSpawnAt < wakeCooldownMs) return {started: false, reason: 'cooldown'};
    lastSpawnAt = time;
    let launched = null;
    try {
      launched = spawnDaemon({home, root, environment, platform, socketPath, log});
    } catch (error) {
      launched = {ok: false, reason: errorMessage(error)};
    }
    if (launched?.ok) {
      wakeUntil = time + wakeWaitMs;
      wakeUnavailableReason = '';
      state = 'waking';
      logLimited('wake-started', `agent host daemon 未运行，尝试启动 Cursor 自带 daemon（pid=${launched.pid || 'unknown'}）`, 60 * 1000);
      return {started: true, pid: launched.pid || null};
    }
    wakeUnavailableReason = textOf(launched?.reason) || 'unavailable';
    wakeDisabledUntil = time + wakeUnavailableMs;
    logLimited('wake-unavailable', `agent host daemon 暂不可用（${wakeUnavailableReason}）；将继续自动重试`, wakeUnavailableMs);
    return {started: false, reason: wakeUnavailableReason};
  }

  // Cursor's own daemon replacement is refused while another surface channel
  // (ours) is open, so a daemon left over from the previous app build would
  // never be replaced and the app stays on 「本地智能体不可用」(issue #74).
  // Every heartbeat calls onReady; check the daemon build there (throttled)
  // and act only when the daemon is strictly older than the app on disk.
  function versionTick() {
    if (stopped || reconciling) return;
    if (!channel || state !== 'connected') return;
    const time = now();
    if (lastVersionCheckAt && time - lastVersionCheckAt < versionCheckMs) return;
    lastVersionCheckAt = time;
    const sock = socket();
    if (!sock) return;
    let plan = null;
    try {
      plan = planAgentHostDaemonReconcile({home, environment, platform, socketPath: sock, appPath, daemonPids});
    } catch {
      return;
    }
    if (plan?.action !== 'replace') {
      if (plan?.action === 'none') {
        rememberAgentHostDaemonIdentity({root, socketPath: sock, appBuild: plan.app}).catch(() => {});
      } else if (plan?.action === 'skip' && plan.reason === 'daemon-pid-not-running') {
        logLimited('version-stale', 'agent host daemon 版本落后但旧进程已不在运行；将按需拉起当前应用自带的 daemon', 60 * 1000);
      }
      return;
    }
    reconciling = true;
    const fromLabel = `${plan.daemon.cursorVersion || 'unknown'}（commit ${(plan.daemon.commit || 'unknown').slice(0, 8)}）`;
    const toLabel = `${plan.app.version || 'unknown'}`;
    const releaseChannel = () => {
      // Only release the channel once the daemon accepted the stop: a refused
      // request (running work) must not interrupt the keepalive.
      const current = channel;
      channel = null;
      try { current?.close?.(); } catch { /* already closed */ }
    };
    reconcileDaemon({
      home,
      root,
      environment,
      platform,
      socketPath: sock,
      appPath,
      log,
      plan,
      daemonPids,
      onShutdownAccepted: releaseChannel
    }).then((result) => {
      reconciling = false;
      if (stopped) return;
      if (result?.action === 'replaced') {
        try {
          log(`agent host daemon 已按新版应用重建（${fromLabel} → ${toLabel}，pid=${result.pid || 'unknown'}）`);
        } catch { /* logging guard */ }
        wakeUntil = now() + wakeWaitMs;
        state = 'waking';
        schedule(wakePollMs);
        return;
      }
      if (result?.action === 'waiting') {
        logLimited('version-waiting', `agent host daemon 版本落后（${fromLabel} → ${toLabel}）但暂不可替换：${textOf(result.reason) || 'busy'}；稍后重试`, 60 * 1000);
      } else if (result?.action === 'failed') {
        logLimited('version-failed', `agent host daemon 版本替换失败（${textOf(result.reason) || 'unknown'}）；稍后重试`, 60 * 1000);
      }
      schedule(0);
    }).catch((error) => {
      reconciling = false;
      if (stopped) return;
      logLimited('version-failed', `agent host daemon 版本替换异常：${errorMessage(error)}`, 60 * 1000);
      schedule(0);
    });
  }

  async function ensure() {
    if (stopped || opening || channel || reconciling) return;
    opening = true;
    try {
      const sock = socket();
      if (sock) {
        let handle = null;
        let active = true;
        const onReady = () => {
          if (!active || stopped) return;
          const wasConnected = state === 'connected';
          failures = 0;
          lastError = '';
          wakeUntil = 0;
          wakeDisabledUntil = 0;
          wakeUnavailableReason = '';
          state = 'connected';
          if (!wasConnected) {
            try { log('agent host keepalive connected（远程控制运行期间 daemon 不会空闲退出）'); } catch { /* logging guard */ }
          }
          versionTick();
        };
        const onClosed = (error) => {
          if (!active || stopped) return;
          active = false;
          if (channel === handle) channel = null;
          noteClosed(error);
          try { handle?.close?.(); } catch { /* already closed */ }
        };
        try {
          handle = openChannel(sock, {
            clientInstanceId: channelClientId,
            heartbeatTimeoutMs,
            onReady,
            onError: onClosed,
            onEnd: () => onClosed(new Error('Agent Host 保活通道已断开'))
          });
        } catch (error) {
          active = false;
          failures = Math.max(1, failures + 1);
          state = 'waiting';
          lastError = errorMessage(error);
          logLimited('connect-failed', `agent host keepalive connect failed: ${lastError}; retrying`, 60 * 1000);
          schedule(retryDelay());
          return;
        }
        if (!active || stopped) {
          try { handle?.close?.(); } catch { /* already closed */ }
          return;
        }
        channel = handle;
        if (state !== 'connected') state = 'connecting';
        return;
      }
      if (wakeUntil > now()) {
        schedule(wakePollMs);
        return;
      }
      const woke = tryWakeDaemon();
      if (woke.started) {
        schedule(wakePollMs);
        return;
      }
      failures = Math.max(1, failures + 1);
      state = 'waiting';
      lastError = woke.reason || 'Agent Host daemon 未运行';
      schedule(retryDelay());
    } finally {
      opening = false;
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    state = 'idle';
    failures = 0;
    lastError = '';
    schedule(0);
  }

  function stop() {
    stopped = true;
    clearTimer();
    const current = channel;
    channel = null;
    try { current?.close?.(); } catch { /* already closed */ }
    state = 'stopped';
  }

  function status() {
    return {
      state,
      socket: socket(),
      lastError,
      failures,
      clientInstanceId: channelClientId
    };
  }

  return {start, stop, status, ensure};
}

function defaultVariant(model) {  const variants = Array.isArray(model?.variants) ? model.variants : [];
  return variants.find((variant) => variant.isDefaultNonMax || variant.isDefaultMax)
    || variants.find((variant) => variant.isDefaultMax)
    || variants[0]
    || null;
}

export function normalizeModels(payload) {
  const models = Array.isArray(payload?.models) ? payload.models : [];
  return models.map((model) => {
    const variant = defaultVariant(model);
    const parameters = (model.parameters || []).map((parameter) => ({
      id: textOf(parameter.id),
      name: textOf(parameter.displayName) || textOf(parameter.id),
      cycleable: Boolean(parameter.isCycleable),
      boolean: Boolean(parameter.isBoolean),
      options: (parameter.options || []).map((option) => ({
        value: textOf(option.value),
        label: textOf(option.displayName) || textOf(option.value),
        increasesCost: Boolean(option.increasesModelCost)
      }))
    })).filter((parameter) => parameter.id);
    return {
      id: textOf(model.modelId),
      name: textOf(model.displayName) || textOf(model.modelId),
      tagline: textOf(model.tagline),
      maxModeOnly: Boolean(model.maxModeOnly),
      parameters,
      defaults: (variant?.parameters || []).map((item) => ({id: textOf(item.id), value: textOf(item.value)})),
      // Supported parameter combinations advertised by the daemon; the UI
      // keeps selects within these values and the server validates requests.
      variants: (model.variants || []).map((entry) => (entry.parameters || []).map((item) => ({id: textOf(item.id), value: textOf(item.value)})))
    };
  }).filter((model) => model.id);
}

function skillNameOf(entry) {
  const qualified = textOf(entry?.qualifiedName).trim();
  if (qualified) {
    const tail = qualified.split(':').pop().trim();
    if (tail) return tail;
  }
  const full = textOf(entry?.skill?.fullPath).replace(/\\/g, '/');
  const parts = full.split('/').filter(Boolean);
  if (parts.length >= 2 && parts[parts.length - 1] === 'SKILL.md') return parts[parts.length - 2];
  return textOf(parts[parts.length - 1]).replace(/\.(md|txt)$/i, '');
}

function skillSource(source) {
  const info = SKILL_SOURCES[source];
  return info || {label: '技能', rank: 4};
}

export function normalizeSkills(entries) {
  const byName = new Map();
  for (const entry of entries || []) {
    const skill = entry?.skill || {};
    if (skill.disableUserInvocation) continue;
    const name = skillNameOf(entry);
    if (!name) continue;
    const source = skillSource(entry.source);
    const item = {
      name,
      qualifiedName: textOf(entry.qualifiedName) || name,
      description: clip(skill.description, SKILL_DESCRIPTION_LIMIT),
      source: textOf(entry.source),
      sourceLabel: source.label,
      fullPath: textOf(skill.fullPath)
    };
    const previous = byName.get(name);
    if (!previous || source.rank < skillSource(previous.source).rank) byName.set(name, item);
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function readTextCapped(file, cap) {
  const text = fs.readFileSync(file, 'utf8');
  return text.length > cap ? text.slice(0, cap) : text;
}

function commandDescription(content) {
  const text = textOf(content);
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (front) {
    const match = /^description:\s*["']?(.+?)["']?\s*$/mi.exec(front[1]);
    if (match) return clip(match[1], COMMAND_DESCRIPTION_LIMIT);
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('---')) continue;
    return clip(trimmed.replace(/^[-*>]\s*/, ''), COMMAND_DESCRIPTION_LIMIT);
  }
  return '';
}

// Cursor custom slash commands live as markdown/text files in
// <workspace>/.cursor/commands and ~/.cursor/commands; the filename is the
// command name and the file body is injected into selectedContext.cursorCommands.
export function readCommands({home = os.homedir(), workspacePaths = []} = {}) {
  const dirs = [];
  for (const workspace of workspacePaths) {
    if (workspace) dirs.push({dir: path.join(workspace, '.cursor', 'commands'), scope: 'workspace', label: '工作区'});
  }
  dirs.push({dir: path.join(home, '.cursor', 'commands'), scope: 'user', label: '用户'});
  const byName = new Map();
  for (const source of dirs) {
    let entries;
    try { entries = fs.readdirSync(source.dir, {withFileTypes: true}); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(md|txt)$/i.test(entry.name)) continue;
      const name = entry.name.replace(/\.(md|txt)$/i, '');
      if (!/^[A-Za-z0-9_.-]+$/.test(name) || byName.has(name)) continue;
      const fullPath = path.join(source.dir, entry.name);
      let content;
      try { content = readTextCapped(fullPath, COMMAND_CONTENT_LIMIT); } catch { continue; }
      byName.set(name, {
        name,
        description: commandDescription(content),
        scope: source.scope,
        sourceLabel: source.label,
        fullPath,
        content
      });
    }
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function normalizeAnswerList(answers) {
  const list = Array.isArray(answers) ? answers : [];
  return list.map((answer) => ({
    questionId: textOf(answer?.questionId),
    selectedOptionIds: Array.isArray(answer?.selectedOptionIds) ? answer.selectedOptionIds.map(textOf) : [],
    freeformText: textOf(answer?.freeformText)
  }));
}

// AgentHostApprovalOperationType（proto 枚举）→ 前端使用的操作标识。
// Connect JSON 把枚举编码成字符串名（AGENT_HOST_APPROVAL_OPERATION_TYPE_DELETE），
// 旧版本或二进制桥接也可能给数字 1..5，这里统一兼容。
const APPROVAL_OPERATION_TYPES = {
  1: 'write',
  2: 'read',
  3: 'shell',
  4: 'delete',
  5: 'mcp',
  AGENT_HOST_APPROVAL_OPERATION_TYPE_WRITE: 'write',
  AGENT_HOST_APPROVAL_OPERATION_TYPE_READ: 'read',
  AGENT_HOST_APPROVAL_OPERATION_TYPE_SHELL: 'shell',
  AGENT_HOST_APPROVAL_OPERATION_TYPE_DELETE: 'delete',
  AGENT_HOST_APPROVAL_OPERATION_TYPE_MCP: 'mcp'
};

function approvalOperationType(value) {
  if (typeof value === 'number') return APPROVAL_OPERATION_TYPES[value] || '';
  const text = textOf(value).trim().toUpperCase();
  if (!text) return '';
  return APPROVAL_OPERATION_TYPES[text] || APPROVAL_OPERATION_TYPES[text.replace(/^AGENT_HOST_APPROVAL_OPERATION_TYPE_/, '')] || '';
}

// 子代理气泡到父会话的交互 ID（见 daemon interaction listener）：
//   <turnId>:subagent:<childSessionId>:<parentToolCallId>:<queryId>:<scope>:<seq>
//   <turnId>:subagent-surfaced:<childSessionId>:<parentToolCallId>:<queryId>:<scope>:<seq>
// 父会话页面据此把审批标记为「来自子代理」，并关联到父会话的 Task 工具调用。
function approvalSubagent(interactionId) {
  const parts = textOf(interactionId).split(':');
  if (parts.length < 7) return null;
  const marker = parts[1];
  if (marker !== 'subagent' && marker !== 'subagent-surfaced') return null;
  const childSessionId = textOf(parts[2]);
  const parentToolCallId = textOf(parts[3]);
  if (!childSessionId) return null;
  return {childSessionId, parentToolCallId, surfaced: marker === 'subagent-surfaced'};
}

// 工具授权（exec approval）待处理项：WatchSessionInteractions 的
// AgentHostPendingInteraction.question oneof = {execApproval: AgentHostApprovalRequest}。
// 只提取展示/审批需要的字段；write 的 diffString/before/after 可能非常大，不带进列表。
function normalizeExecApproval(item, interactionId, turnId) {
  const approval = item?.execApproval;
  if (!approval || typeof approval !== 'object') return null;
  const operation = approval.operation && typeof approval.operation === 'object' ? approval.operation : {};
  const type = approvalOperationType(operation.type);
  const details = type && operation[type] && typeof operation[type] === 'object' ? operation[type] : {};
  const out = {
    interactionId,
    turnId,
    kind: 'exec_approval',
    toolCallId: textOf(approval.toolCallId),
    operation: type
  };
  const path = textOf(details.path);
  if (path) out.path = path;
  const command = textOf(details.command);
  if (command) out.command = command;
  const workingDirectory = textOf(details.workingDirectory);
  if (workingDirectory) out.workingDirectory = workingDirectory;
  const reason = textOf(details.reason);
  if (reason) out.reason = reason;
  const toolName = textOf(details.toolName);
  if (toolName) out.toolName = toolName;
  const toolTitle = textOf(details.toolTitle);
  if (toolTitle) out.toolTitle = toolTitle;
  if (details.isNewFile) out.isNewFile = true;
  const blockReason = textOf(details.blockReason);
  if (blockReason) out.blockReason = blockReason;
  const allowlistEntries = (Array.isArray(approval.offeredAllowlistEntries) ? approval.offeredAllowlistEntries : [])
    .map(textOf)
    .filter(Boolean);
  if (allowlistEntries.length) out.allowlistEntries = allowlistEntries;
  const subagent = approvalSubagent(interactionId);
  if (subagent) out.subagent = subagent;
  return out;
}

export function normalizeInteractions(items) {
  const out = [];
  for (const item of items || []) {
    const interactionId = textOf(item?.interactionId);
    const turnId = textOf(item?.turnId);
    const approval = normalizeExecApproval(item, interactionId, turnId);
    if (approval) {
      out.push(approval);
      continue;
    }
    const query = item?.interactionQuery || {};
    const ask = query.askQuestionInteractionQuery;
    if (!ask) continue;
    const args = ask.args || {};
    const questions = (args.questions || []).map((question) => ({
      id: textOf(question.id),
      prompt: textOf(question.prompt),
      allowMultiple: Boolean(question.allowMultiple),
      options: (question.options || []).map((option) => ({
        id: textOf(option.id),
        label: textOf(option.label) || textOf(option.id)
      }))
    }));
    out.push({
      interactionId,
      turnId,
      queryId: Number(query.id) || 0,
      toolCallId: textOf(ask.toolCallId),
      kind: 'ask_question',
      title: textOf(args.title),
      questions
    });
  }
  return out;
}

function modeFromWire(value) {
  if (typeof value === 'number') {
    for (const [id, code] of Object.entries(MODE_ENUM)) if (code === value) return id;
    return '';
  }
  const text = textOf(value).trim();
  if (!text) return '';
  const match = /^(?:AGENT_MODE_)?([A-Z]+)$/.exec(text);
  if (!match) return '';
  const id = match[1].toLowerCase();
  return Object.hasOwn(MODE_ENUM, id) ? id : '';
}

// The session's current agent mode lives in the conversation checkpoint, not
// in ListSessions. AttachSession starts with a conversationState event; take
// the mode from it and close the stream immediately.
function fetchSessionMode(sock, sessionId) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let handle = null;
    const finish = (mode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { handle?.close(); } catch { /* ignore */ }
      resolve(mode || '');
    };
    timer = setTimeout(() => finish(''), 2500);
    try {
      handle = openConnectStream(sock, 'AttachSession', {
        sessionId,
        clientInstanceId: 'magpie-execution-view',
        includeSavedConversationState: false
      }, {
        onEvent: (event) => {
          if (event?.conversationState) finish(modeFromWire(event.conversationState.mode));
        },
        onError: () => finish(''),
        onEnd: () => finish('')
      });
      if (settled) {
        try { handle.close(); } catch { /* ignore */ }
      }
    } catch {
      finish('');
    }
  });
}

export function normalizeQueuedTurn(turn, {includeContext = false} = {}) {
  const action = turn?.action || {};
  const message = action?.userMessageAction?.userMessage
    || action?.action?.value?.userMessage
    || action?.value?.userMessage
    || null;
  const kind = message ? 'user_message' : 'other';
  const selectedContext = message?.selectedContext && typeof message.selectedContext === 'object'
    ? message.selectedContext
    : null;
  const imageCount = Array.isArray(selectedContext?.selectedImages) ? selectedContext.selectedImages.length : 0;
  const fileCount = Array.isArray(selectedContext?.files) ? selectedContext.files.length : 0;
  const out = {
    turnId: textOf(turn?.turnId).trim(),
    kind,
    text: textOf(message?.text),
    messageId: textOf(message?.messageId).trim(),
    mode: textOf(message?.mode),
    held: Boolean(turn?.held)
  };
  if (imageCount + fileCount > 0) out.attachmentCount = imageCount + fileCount;
  // The raw selectedContext may hold base64 images: keep it out of the queue
  // summary sent to the page, and hand it back only to the resend path.
  if (includeContext && selectedContext) out.selectedContext = selectedContext;
  return out;
}

export function createAgentHostControl({
  home = os.homedir(),
  environment = process.env,
  socketPath = '',
  platform = process.platform,
  userName = defaultUserName(environment),
  log = () => {},
  readAuthToken = null
} = {}) {
  const watchers = new Map();
  let modelCache = {socket: '', at: 0, payload: null};
  const authRepair = {at: 0, ok: false, pending: null};

  const socket = () => findAgentHostSocket({home, environment, socketPath, platform, userName});
  const requireSocket = () => {
    const found = socket();
    if (!found) throw new Error('未检测到 Cursor Agent Host（请先打开 Grok Build / Cursor，并确认当前版本使用本地 Agent Host）');
    return found;
  };

  function needsDaemonAuthRepair(error) {
    return /needs an access token/i.test(String(error?.message || error || ''));
  }

  async function readLocalAuthToken() {
    if (typeof readAuthToken === 'function') {
      const value = await readAuthToken();
      if (typeof value === 'string') return {token: value};
      return value && typeof value === 'object' ? value : null;
    }
    return readCursorAccessToken({homeDir: home, platformName: platform, readSqlite: sqlite});
  }

  // Push the local Cursor access token to the daemon (UpdateDaemonAuth) so a
  // daemon that started without auth recovers without the user signing in
  // again. Returns true when the daemon accepted and installed the token.
  async function repairDaemonAuth(sock) {
    if (authRepair.pending) return authRepair.pending;
    if (authRepair.at) {
      const cooldown = authRepair.ok ? AUTH_REPAIR_OK_COOLDOWN_MS : AUTH_REPAIR_FAILURE_COOLDOWN_MS;
      if (Date.now() - authRepair.at < cooldown) return false;
    }
    const task = (async () => {
      try {
        const credential = await readLocalAuthToken();
        const token = textOf(credential?.token).trim();
        if (!token) throw new Error('未找到 Cursor 登录凭据');
        const payload = decodeJwtPayload(token);
        const expiresAtMs = Number(credential?.expMs) || (payload?.exp ? Number(payload.exp) * 1000 : 0);
        const nowMs = Date.now();
        if (expiresAtMs && expiresAtMs <= nowMs) throw new Error('Cursor 登录凭据已过期');
        const issuedAtMs = payload?.iat ? Number(payload.iat) * 1000 : nowMs;
        const body = {
          accessToken: token,
          issuedAtMs: String(issuedAtMs),
          clientInstanceId: AUTH_REPAIR_CLIENT_ID,
          signedOut: false
        };
        if (expiresAtMs > 0) body.expiresAtMs = String(expiresAtMs);
        const result = await rpcCall(sock, 'UpdateDaemonAuth', body, {timeoutMs: 15000});
        if (result?.accepted !== true) {
          throw new Error(`Agent Host 拒绝凭据${result?.rejectionReason ? `：${result.rejectionReason}` : ''}`);
        }
        authRepair.at = Date.now();
        authRepair.ok = true;
        log('agent host auth repaired from the local Cursor credential');
        return true;
      } catch (error) {
        authRepair.at = Date.now();
        authRepair.ok = false;
        log(`agent host auth repair failed: ${error?.message || error}`);
        return false;
      } finally {
        authRepair.pending = null;
      }
    })();
    authRepair.pending = task;
    return task;
  }

  async function listModelsAfterAuthRepair(sock) {
    let lastError = null;
    for (let attempt = 0; attempt <= AUTH_REPAIR_RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, AUTH_REPAIR_RETRY_DELAYS_MS[attempt - 1]));
      try {
        return await rpcCall(sock, 'ListModels', {}, {timeoutMs: 12000});
      } catch (error) {
        lastError = error;
        if (!needsDaemonAuthRepair(error)) throw error;
      }
    }
    throw lastError;
  }

  async function listModels(sock, {refresh = false, nowMs = Date.now()} = {}) {
    if (!refresh && modelCache.payload && modelCache.socket === sock && nowMs - modelCache.at < MODEL_CACHE_MS) {
      return modelCache.payload;
    }
    let payload;
    try {
      payload = await rpcCall(sock, 'ListModels', {}, {timeoutMs: 12000});
    } catch (error) {
      if (!needsDaemonAuthRepair(error) || !(await repairDaemonAuth(sock))) throw error;
      payload = await listModelsAfterAuthRepair(sock);
    }
    modelCache = {socket: sock, at: nowMs, payload};
    return payload;
  }

  async function rawSkills(sock, {conversation = '', workspace = ''} = {}) {
    const sessionId = textOf(conversation).trim();
    const workspacePaths = textOf(workspace).trim() ? [textOf(workspace).trim()] : [];
    if (!sessionId && !workspacePaths.length) return {skills: []};
    try {
      return await rpcCall(sock, 'ListSkills', sessionId ? {sessionId} : {workspacePaths}, {timeoutMs: 15000});
    } catch (error) {
      if (sessionId && workspacePaths.length) {
        return await rpcCall(sock, 'ListSkills', {workspacePaths}, {timeoutMs: 15000});
      }
      throw error;
    }
  }

  async function models() {
    const sock = requireSocket();
    const listed = await listModels(sock);
    return {models: normalizeModels(listed), defaultModelId: textOf(listed?.defaultModelId)};
  }

  async function options({conversation = '', workspace = ''} = {}) {
    const sock = socket();
    const workspacePath = textOf(workspace).trim();
    const base = {
      available: Boolean(sock),
      modes: AGENT_MODES,
      models: [],
      defaultModelId: '',
      skills: [],
      commands: readCommands({home, workspacePaths: workspacePath ? [workspacePath] : []}).map(({content: _content, ...command}) => command),
      error: ''
    };
    if (!sock) {
      base.error = '未检测到 Cursor Agent Host（请先打开 Grok Build / Cursor）';
      return base;
    }
    try {
      const models = await listModels(sock);
      base.models = normalizeModels(models);
      base.defaultModelId = textOf(models?.defaultModelId);
    } catch (error) {
      base.error = `读取模型失败：${errorMessage(error)}`;
    }
    const sessionId = textOf(conversation).trim();
    if (sessionId) {
      const modePromise = fetchSessionMode(sock, sessionId);
      try {
        const listed = await rpcCall(sock, 'ListSessions', {allWorkspaces: true, sessionId}, {timeoutMs: 8000});
        const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
        const session = sessions.find((item) => item.sessionId === sessionId) || null;
        const mode = await modePromise;
        if (session?.requestedModel?.modelId) {
          base.session = {
            modelId: textOf(session.requestedModel.modelId),
            parameters: (session.requestedModel.parameters || []).map((item) => ({id: textOf(item.id), value: textOf(item.value)})),
            runningTurnId: textOf(session.runningTurnId),
            mode: mode || 'agent'
          };
        } else if (mode) {
          base.session = {modelId: '', parameters: [], runningTurnId: textOf(session?.runningTurnId), mode};
        }
      } catch {
        await modePromise;
      }
    }
    try {
      const listed = await rawSkills(sock, {conversation, workspace: workspacePath});
      base.skills = normalizeSkills(listed?.skills || []);
    } catch (error) {
      base.skillsError = `读取技能失败：${errorMessage(error)}`;
    }
    return base;
  }

  // 技能正文预览：按名称在 Agent Host ListSkills 结果里找到 fullPath 再读文件
  // （只读，最多 SKILL_CONTENT_LIMIT）。列表用 normalizeSkills 去重后的名字匹配。
  async function skillContent({conversation = '', workspace = '', name = ''} = {}) {
    const wanted = textOf(name).trim();
    if (!wanted) throw new Error('缺少技能名称');
    const sock = requireSocket();
    const listed = await rawSkills(sock, {conversation, workspace: textOf(workspace).trim()});
    const entries = Array.isArray(listed?.skills) ? listed.skills : [];
    const entry = entries.find((item) => !item?.skill?.disableUserInvocation
      && (skillNameOf(item) === wanted || textOf(item.qualifiedName) === wanted));
    if (!entry) {
      const error = new Error(`未找到技能：${wanted}`);
      error.statusCode = 404;
      throw error;
    }
    const fullPath = textOf(entry.skill?.fullPath);
    if (!fullPath) {
      const error = new Error('该技能没有可预览的文件');
      error.statusCode = 404;
      throw error;
    }
    let content;
    try {
      content = readTextCapped(fullPath, SKILL_CONTENT_LIMIT);
    } catch (error) {
      const wrapped = new Error(`读取技能文件失败：${errorMessage(error)}`);
      wrapped.statusCode = 502;
      throw wrapped;
    }
    return {
      name: wanted,
      description: clip(entry.skill?.description, SKILL_DESCRIPTION_LIMIT),
      fullPath,
      content
    };
  }

  async function resolveAttachments({sock, sessionId, workspace, skillNames = [], commandNames = [], images = [], files = [], extraContext = []}) {
    const selected = {};
    const wantedSkills = [...new Set((skillNames || []).map((name) => textOf(name).trim()).filter(Boolean))];
    if (wantedSkills.length) {
      let listed = null;
      try { listed = await rawSkills(sock, {conversation: sessionId, workspace}); } catch (error) {
        log(`agent host ListSkills failed: ${errorMessage(error)}`);
      }
      const entries = listed?.skills || [];
      const picked = [];
      for (const wanted of wantedSkills) {
        const entry = entries.find((item) => skillNameOf(item) === wanted
          || textOf(item.qualifiedName) === wanted
          || textOf(item.skill?.fullPath) === wanted);
        if (!entry) continue;
        const fullPath = textOf(entry.skill?.fullPath);
        if (!fullPath) continue;
        let content;
        try { content = readTextCapped(fullPath, SKILL_CONTENT_LIMIT); } catch { continue; }
        if (!content.trim()) continue;
        picked.push({fullPath, content, description: textOf(entry.skill?.description)});
      }
      if (picked.length) selected.selectedSkills = picked;
    }
    const wantedCommands = [...new Set((commandNames || []).map((name) => textOf(name).trim()).filter(Boolean))];
    if (wantedCommands.length) {
      const commands = readCommands({home, workspacePaths: workspace ? [workspace] : []});
      const picked = [];
      for (const wanted of wantedCommands) {
        const command = commands.find((item) => item.name === wanted);
        if (command) picked.push({name: command.name, content: command.content});
      }
      if (picked.length) selected.cursorCommands = picked;
    }
    // SelectedImage matches the Cursor desktop attach shape: bytes travel as
    // base64 in `data` (protojson); the bridge engine compiles them from
    // selectedContext.selectedImages into ContentPart::Image for the model.
    const imageEntries = [];
    for (const image of Array.isArray(images) ? images : []) {
      if (!image || !image.mimeType || image.data === undefined || image.data === null) continue;
      const data = Buffer.isBuffer(image.data) ? image.data.toString('base64') : textOf(image.data);
      if (!data) continue;
      const entry = {
        uuid: textOf(image.uuid) || randomUUID(),
        mimeType: textOf(image.mimeType),
        data
      };
      const width = Math.trunc(Number(image.width)) || 0;
      const height = Math.trunc(Number(image.height)) || 0;
      if (width > 0 && height > 0) entry.dimension = {width, height};
      if (image.name) entry.path = textOf(image.name);
      imageEntries.push(entry);
    }
    if (imageEntries.length) selected.selectedImages = imageEntries;
    // SelectedFile injects small text bodies into the prompt context; binary
    // uploads are referenced by path in the message text instead.
    const fileEntries = [];
    for (const file of Array.isArray(files) ? files : []) {
      if (!file || !file.path || file.content === undefined || file.content === null) continue;
      const content = textOf(file.content);
      if (!content) continue;
      fileEntries.push({path: textOf(file.path), content});
    }
    if (fileEntries.length) selected.files = fileEntries;
    // extraContext rides inside the prompt's <selected_context> block (before
    // <user_query>), so upload path notes reach the model without polluting
    // the visible user message text.
    const extraEntries = (Array.isArray(extraContext) ? extraContext : [])
      .map((item) => textOf(item).trim())
      .filter(Boolean);
    if (extraEntries.length) selected.extraContext = extraEntries;
    return Object.keys(selected).length ? selected : null;
  }

  async function createSession({workspace}) {
    const sock = requireSocket();
    const workspacePath = textOf(workspace).trim();
    if (!workspacePath) throw new Error('缺少工作区路径');
    const sessionId = randomUUID();
    await rpcCall(sock, 'CreateSession', {
      sessionId,
      sessionOptions: {workspacePaths: [workspacePath]}
    });
    return {sessionId, socket: sock};
  }

  async function sendUserMessage({sessionId, text, mode = '', modelId = '', parameters = [], skills = [], commands = [], workspace = '', images = [], files = [], extraContext = [], voiceCall = false, botContext = ''}) {
    const sock = requireSocket();
    const content = textOf(text).trim();
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!content && !hasImages) throw new Error('消息内容不能为空');
    const attachments = await resolveAttachments({sock, sessionId, workspace, skillNames: skills, commandNames: commands, images, files, extraContext});
    const userMessage = {text: content, messageId: randomUUID()};
    if (mode && Object.hasOwn(MODE_ENUM, mode)) userMessage.mode = MODE_ENUM[mode];
    // 语音对话发起的任务与 Cursor 桌面端一致：UserMessage 带 sentByVoiceCall，
    // 引擎据此注入语音提醒并在本轮结束产出 voice call 话语（见 docs/voice-call 设计）。
    if (voiceCall === true) userMessage.sentByVoiceCall = true;
    // Bot 模式上下文（SOUL / 记忆 / 唤醒来源等已由桥接层拼成单个字符串）：
    // 写入官方字段 subagentSystemReminder，引擎并入本轮 action_context（模型可见、用户不可见）。
    if (typeof botContext === 'string' && botContext.trim()) userMessage.subagentSystemReminder = botContext;
    if (attachments) userMessage.selectedContext = attachments;
    const request = {sessionId, action: {userMessageAction: {userMessage}}};
    let requestedModel = null;
    const wantedModel = textOf(modelId).trim();
    if (wantedModel) {
      requestedModel = {
        modelId: wantedModel,
        parameters: (Array.isArray(parameters) ? parameters : [])
          .filter((item) => item && item.id)
          .map((item) => ({id: textOf(item.id), value: textOf(item.value)}))
      };
    } else {
      // Follow-ups must stay on the session's model. Without an explicit
      // requestedModel the daemon falls back to its own default (an official
      // Cursor model), which the bridge does not serve.
      try {
        const listed = await rpcCall(sock, 'ListSessions', {allWorkspaces: true, sessionId}, {timeoutMs: 8000});
        const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
        const session = sessions.find((item) => item.sessionId === sessionId) || sessions[0] || null;
        const current = session?.requestedModel;
        if (current?.modelId) {
          requestedModel = {
            modelId: textOf(current.modelId),
            parameters: (current.parameters || []).map((item) => ({id: textOf(item.id), value: textOf(item.value)}))
          };
        }
      } catch { /* let the daemon decide when the session cannot be listed */ }
    }
    if (requestedModel) request.requestedModel = requestedModel;
    const sent = await rpcCall(sock, 'SendAction', request, {timeoutMs: 20000});
    return {turnId: textOf(sent?.turnId), deliveredAs: textOf(sent?.deliveredAs)};
  }

  async function listQueuedTurns({sessionId, includeContext = false}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) return {turns: [], queueRevision: 0};
    const response = await rpcCall(sock, 'ListQueuedTurns', {sessionId: id}, {timeoutMs: 8000});
    const turns = (Array.isArray(response?.turns) ? response.turns : [])
      .map((turn) => normalizeQueuedTurn(turn, {includeContext}))
      .filter((turn) => turn.turnId);
    return {turns, queueRevision: Number(response?.queueRevision) || 0};
  }

  async function editQueuedTurn({sessionId, turnId, text, selectedContext = null}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    const turn = textOf(turnId).trim();
    const content = textOf(text).trim();
    if (!id || !turn) throw new Error('排队消息标识无效');
    if (!content) throw new Error('消息内容不能为空');
    const userMessage = {text: content};
    // Editing only changes the text; carry the original attachments back so
    // the queued turn never loses its images/files.
    if (selectedContext && typeof selectedContext === 'object' && Object.keys(selectedContext).length) {
      userMessage.selectedContext = selectedContext;
    }
    const response = await rpcCall(sock, 'EditQueuedTurn', {
      sessionId: id,
      turnId: turn,
      userMessage
    }, {timeoutMs: 12000});
    return {edited: Boolean(response?.edited)};
  }

  async function cancelQueuedTurn({sessionId, turnId, reason = ''}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    const turn = textOf(turnId).trim();
    if (!id || !turn) throw new Error('排队消息标识无效');
    const response = await rpcCall(sock, 'CancelQueuedTurn', {
      sessionId: id,
      turnId: turn,
      reason: textOf(reason).trim() || '用户从实时执行页删除排队消息',
      initiatedBy: 1
    }, {timeoutMs: 12000});
    return {cancelled: Boolean(response?.cancelled)};
  }

  async function reorderQueuedTurns({sessionId, turnIds}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    const list = (Array.isArray(turnIds) ? turnIds : []).map((item) => textOf(item).trim()).filter(Boolean);
    if (!id) throw new Error('会话 ID 无效');
    await rpcCall(sock, 'ReorderQueuedTurns', {sessionId: id, turnIds: list}, {timeoutMs: 12000});
    return {ok: true};
  }

  async function sendQueuedTurnNow({sessionId, turnId, selectedContext = null, botContext = ''}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    const turn = textOf(turnId).trim();
    if (!id || !turn) throw new Error('排队消息标识无效');
    const listed = await listQueuedTurns({sessionId: id, includeContext: true});
    const entry = listed.turns.find((item) => item.turnId === turn);
    if (!entry) {
      const error = new Error('排队消息已开始执行或不存在');
      error.code = 'QUEUED_TURN_NOT_FOUND';
      throw error;
    }
    const context = entry.selectedContext
      || (selectedContext && typeof selectedContext === 'object' ? selectedContext : null);
    const userMessage = {
      text: entry.text || ' ',
      messageId: entry.messageId || randomUUID()
    };
    if (context) userMessage.selectedContext = context;
    // 排队消息立即发送时由调用方补算 Bot 上下文（编辑排队消息时不重算）。
    if (typeof botContext === 'string' && botContext.trim()) userMessage.subagentSystemReminder = botContext;
    const sent = await rpcCall(sock, 'SendAction', {
      sessionId: id,
      action: {userMessageAction: {userMessage}},
      delivery: 'AGENT_HOST_SEND_DELIVERY_NOW',
      replaceQueuedTurnId: turn
    }, {timeoutMs: 20000});
    return {turnId: textOf(sent?.turnId), deliveredAs: textOf(sent?.deliveredAs)};
  }

  async function deleteSessions({sessionIds}) {
    const sock = requireSocket();
    const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((item) => textOf(item).trim()).filter(Boolean))];
    if (!ids.length) return {results: []};
    for (const id of ids) {
      const entry = watchers.get(id);
      if (entry) {
        closeWatcher(entry);
        notifyWatcherClosed(id, entry);
        watchers.delete(id);
      }
    }
    const response = await rpcCall(sock, 'DeleteSessions', {sessionIds: ids}, {timeoutMs: 15000});
    const listed = Array.isArray(response?.results) ? response.results : [];
    const byId = new Map(listed.map((item) => [textOf(item?.sessionId), textOf(item?.error)]));
    return {results: ids.map((sessionId) => ({sessionId, error: byId.get(sessionId) || ''}))};
  }

  // 会话标题读写走 Agent Host 的同一对通道：ListSessions 返回当前 title，
  // SetSessionTitle 设置/清除标题。清除时显式发送空串而不是省略字段：daemon
  // 在 title 省略时只清 sidecar，内存里 live.title 仍残留，ListSessions 会继续
  // 返回旧标题；空串会同时清掉 live.title 与 sidecar 的 title。Cursor 自己在
  // 界面里重命名也是调用 SetSessionTitle，daemon 随后通过 WatchSessions 推送
  // 给 IDE 并对账回 composerHeaders。
  async function sessionTitle({sessionId}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) throw new Error('会话 ID 无效');
    const listed = await rpcCall(sock, 'ListSessions', {allWorkspaces: true, sessionId: id}, {timeoutMs: 8000});
    const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
    const session = sessions.find((item) => textOf(item?.sessionId) === id) || null;
    if (!session) throw new Error(`Agent host session not found: ${id}`);
    return {title: textOf(session.title).trim()};
  }

  async function setSessionTitle({sessionId, title = ''}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) throw new Error('会话 ID 无效');
    const next = textOf(title).trim();
    await rpcCall(sock, 'SetSessionTitle', {sessionId: id, title: next}, {timeoutMs: 12000});
    return {title: next};
  }

  function stopRpc(sock, method, body, timeoutMs) {
    // A single retry on a fresh connection covers daemon pipe/socket resets
    // while leaving timeouts alone (they already consumed the caller's budget).
    return rpcCall(sock, method, body, {timeoutMs}).catch((error) => {
      if (!isTransientRpcFailure(error)) throw error;
      resetRpcSession(sock);
      return rpcCall(sock, method, body, {timeoutMs});
    });
  }

  async function runningTurnIdOf(sock, sessionId) {
    const listed = await stopRpc(sock, 'ListSessions', {allWorkspaces: true, sessionId}, 5000);
    const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
    // Only trust the requested session: falling back to another session's
    // runningTurnId would interrupt an unrelated turn.
    const session = sessions.find((item) => textOf(item?.sessionId) === sessionId) || null;
    return textOf(session?.runningTurnId).trim();
  }

  async function interruptTurn({sessionId, turnId = ''}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) throw new Error('会话 ID 无效');
    const requestedTurnId = textOf(turnId).trim();
    let activeTurnId = requestedTurnId || await runningTurnIdOf(sock, id);
    if (!activeTurnId) return {interrupted: false, reason: 'not_running'};
    const sendInterrupt = () => stopRpc(sock, 'InterruptTurn', {
      sessionId: id,
      turnId: activeTurnId,
      reason: '用户从实时执行页停止会话',
      initiatedBy: 1
    }, 8000);
    let response = await sendInterrupt();
    if (!response?.interrupted && !requestedTurnId) {
      // The running turn may have been replaced between ListSessions and
      // InterruptTurn (new generation / queued turn started); re-read the
      // current id once and retry so a single stop tap still lands.
      const refreshed = await runningTurnIdOf(sock, id).catch(() => '');
      if (refreshed && refreshed !== activeTurnId) {
        activeTurnId = refreshed;
        response = await sendInterrupt();
      }
    }
    if (!response?.interrupted) {
      const stillRunning = await runningTurnIdOf(sock, id).catch(() => '');
      return {interrupted: false, reason: stillRunning ? 'still_running' : 'not_running', turnId: activeTurnId};
    }
    return {interrupted: true, turnId: activeTurnId};
  }

  async function sessionState({sessionId}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) throw new Error('会话 ID 无效');
    const listed = await stopRpc(sock, 'ListSessions', {allWorkspaces: true, sessionId: id}, 8000);
    const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
    const session = sessions.find((item) => textOf(item?.sessionId) === id) || null;
    if (!session) return {found: false, sessionId: id, runningTurnId: '', title: '', requestedModel: null, forkedFromSessionId: '', workspace: ''};
    const model = session.requestedModel?.modelId ? {
      modelId: textOf(session.requestedModel.modelId),
      parameters: (session.requestedModel.parameters || []).map((item) => ({id: textOf(item.id), value: textOf(item.value)}))
    } : null;
    const workspacePaths = Array.isArray(session.workspace?.workspacePaths) ? session.workspace.workspacePaths : [];
    const workspace = textOf(workspacePaths[0] || session.workspace?.displayPath || session.workspace?.worktreeMainPath).trim();
    return {
      found: true,
      sessionId: id,
      runningTurnId: textOf(session.runningTurnId).trim(),
      status: textOf(session.status),
      title: textOf(session.title),
      requestedModel: model,
      forkedFromSessionId: textOf(session.forkedFromSessionId),
      workspace
    };
  }

  // Raw ConversationStateStructure, "~"+base64 like Cursor stores it in
  // composerData.conversationState. Empty string when the socket or the state
  // is unavailable — the IDE sync treats it as best effort.
  async function sessionConversationState({sessionId, timeoutMs = 5000} = {}) {
    const id = textOf(sessionId).trim();
    const sock = socket();
    if (!sock || !id) return '';
    try {
      const bytes = await readSessionConversationState(sock, id, {timeoutMs, clientInstanceId: `magpie-ide-sync-${process.pid}`});
      return bytes && bytes.length ? `~${bytes.toString('base64')}` : '';
    } catch {
      return '';
    }
  }

  // 会话自己的对话消息（含 fork 复制到该会话的历史）：AttachSession 的
  // conversationState.rootPromptMessagesJson 给出消息 blobId（base64），
  // 再用 GetSessionBlobs（每次最多 64 个）取回 JSON 消息体。
  // 失败返回 null / 空列表，调用方降级，不抛错。
  function readSessionConversationStateJson(sock, sessionId, timeoutMs = 5000) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let stream = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { stream?.close(); } catch { /* ignore */ }
        resolve(value || null);
      };
      timer = setTimeout(() => finish(null), Math.max(300, Number(timeoutMs) || 5000));
      timer.unref?.();
      try {
        stream = openConnectStream(sock, 'AttachSession', {
          sessionId,
          lastEventId: '0',
          backgroundTaskCompletionsOnly: false,
          clientInstanceId: `magpie-session-messages-${process.pid}-${Date.now().toString(36)}`,
          includeMessageReactions: false,
          includeSavedConversationState: true
        }, {
          onEvent: (event) => {
            if (event?.conversationState && typeof event.conversationState === 'object') {
              finish(event.conversationState);
            }
          },
          onError: () => finish(null),
          onEnd: () => finish(null)
        });
      } catch {
        finish(null);
      }
    });
  }

  async function sessionMessages({sessionId, timeoutMs = 8000} = {}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) return null;
    const state = await readSessionConversationStateJson(sock, id);
    if (!state) return null;
    const blobIds = (Array.isArray(state.rootPromptMessagesJson) ? state.rootPromptMessagesJson : [])
      .filter((item) => typeof item === 'string' && item.trim());
    if (!blobIds.length) return {messages: []};
    const messages = [];
    const queue = blobIds.slice();
    const seen = new Set();
    const maxPerRequest = 32;
    for (let page = 0; page < 64 && queue.length; page += 1) {
      const batch = [];
      while (queue.length && batch.length < maxPerRequest) {
        const next = queue.shift();
        if (!next || seen.has(next)) continue;
        seen.add(next);
        batch.push(next);
      }
      if (!batch.length) break;
      let response = null;
      try {
        response = await rpcCall(sock, 'GetSessionBlobs', {
          sessionId: id,
          blobIds: batch,
          maxResponseBytes: 32 * 1024 * 1024,
          withoutLoading: false
        }, {timeoutMs: Math.max(2000, Number(timeoutMs) || 8000)});
      } catch {
        break;
      }
      let progressed = false;
      for (const blob of Array.isArray(response?.blobs) ? response.blobs : []) {
        const data = typeof blob?.data === 'string' ? blob.data : '';
        if (!data) continue;
        progressed = true;
        try {
          const parsed = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) messages.push(parsed);
        } catch { /* 非 JSON blob 是内部状态，不是消息 */ }
      }
      const remaining = Array.isArray(response?.remainingBlobIds) ? response.remainingBlobIds : [];
      for (const item of remaining) if (typeof item === 'string' && !seen.has(item)) queue.push(item);
      if (!progressed && !remaining.length) break;
    }
    return {messages};
  }

  // Replay the session's turn history through AttachSession and capture the
  // conversation state right before `turnId` started. The daemon emits a
  // conversationState snapshot at each checkpoint; editing a previous message
  // needs that exact pre-turn state as SendAction.baseHistory.
  function conversationStateBeforeTurn({sessionId, turnId, timeoutMs = 3500} = {}) {
    return new Promise((resolve) => {
      const sock = socket();
      const id = textOf(sessionId).trim();
      const wantedTurn = textOf(turnId).trim();
      if (!sock || !id || !wantedTurn) { resolve(null); return; }
      let settled = false;
      let stream = null;
      let current = null;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { stream?.close(); } catch { /* ignore */ }
        resolve(value);
      };
      timer = setTimeout(() => finish(null), Math.max(500, Number(timeoutMs) || 3500));
      timer.unref?.();
      try {
        stream = openConnectStream(sock, 'AttachSession', {
          sessionId: id,
          lastEventId: '0',
          backgroundTaskCompletionsOnly: false,
          clientInstanceId: `magpie-edit-state-${process.pid}-${Date.now().toString(36)}`,
          includeMessageReactions: false,
          includeSavedConversationState: true
        }, {
          onEvent: (event) => {
            if (settled) return;
            if (event?.conversationState && typeof event.conversationState === 'object') {
              current = event.conversationState;
            }
            if (textOf(event?.turnStarted?.turnId).trim() === wantedTurn) {
              finish({baseHistory: current || {}});
            }
          },
          onError: () => finish(null),
          onEnd: () => finish(null)
        });
      } catch {
        finish(null);
      }
    });
  }

  function editModeEnum(mode, baseHistory) {
    const explicit = textOf(mode).trim().toLowerCase();
    if (explicit && Object.hasOwn(MODE_ENUM, explicit)) return MODE_ENUM[explicit];
    const stateMode = textOf(baseHistory?.mode).trim().toUpperCase();
    const match = /^AGENT_MODE_([A-Z_]+)$/.exec(stateMode);
    if (match && Object.hasOwn(MODE_ENUM_BY_STATE, match[1])) return MODE_ENUM_BY_STATE[match[1]];
    return MODE_ENUM.agent;
  }

  // Edit a previous user message and re-run from its checkpoint: SendAction
  // with the pre-turn baseHistory truncates later turns; reusing the original
  // messageId matches Cursor's edit-resend (same user_message_id, new text,
  // new runtime event).
  async function editUserMessage({sessionId, text, messageId = '', baseHistory = null, restoreFileCheckpoints = false, mode = ''}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) throw new Error('会话 ID 无效');
    const content = textOf(text).trim();
    if (!content) throw new Error('消息内容不能为空');
    if (!baseHistory || typeof baseHistory !== 'object' || Array.isArray(baseHistory)) {
      throw new Error('缺少该消息的检查点状态');
    }
    const state = await sessionState({sessionId: id});
    if (state.runningTurnId) {
      const error = new Error('会话正在运行，请先停止当前回合后再编辑重发');
      error.code = 'SESSION_RUNNING';
      throw error;
    }
    const userMessage = {
      text: content,
      messageId: textOf(messageId).trim() || randomUUID(),
      mode: editModeEnum(mode, baseHistory)
    };
    const request = {
      sessionId: id,
      action: {userMessageAction: {userMessage}},
      baseHistory
    };
    if (state.requestedModel?.modelId) request.requestedModel = state.requestedModel;
    if (restoreFileCheckpoints === true) request.restoreFileCheckpoints = true;
    const sent = await rpcCall(sock, 'SendAction', request, {timeoutMs: 20000});
    return {turnId: textOf(sent?.turnId), deliveredAs: textOf(sent?.deliveredAs), messageId: userMessage.messageId};
  }

  // Fork a new Agent Host session containing the source history through the
  // given turn (inclusive of that turn's reply). A client-minted forkSessionId
  // keeps the new session id deterministic; the call itself is not retried to
  // avoid creating duplicates.
  // Fork a new Agent Host session containing the source history through the
  // given turn (inclusive of that turn's reply); an empty throughTurnId copies
  // the whole session (the daemon clones its current conversation state when
  // throughTurnId is omitted, which also works for sessions whose event
  // history was dropped by a daemon restart). A client-minted forkSessionId
  // keeps the new session id deterministic; the call itself is not retried to
  // avoid creating duplicates.
  async function forkSession({sessionId, throughTurnId = '', title = ''}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    const turnId = textOf(throughTurnId).trim();
    if (!id) throw new Error('会话 ID 无效');
    const forkSessionId = randomUUID();
    const request = {sessionId: id, forkSessionId};
    if (turnId) request.throughTurnId = turnId;
    const nextTitle = textOf(title).trim();
    if (nextTitle) request.title = nextTitle;
    const response = await rpcCall(sock, 'ForkSession', request, {timeoutMs: 20000});
    return {
      sessionId: textOf(response?.sessionId) || forkSessionId,
      copied: response?.copied || null,
      seedTurnCount: Number(response?.seedTurnCount) || 0
    };
  }

  async function respondAskQuestion({sessionId, interactionId, queryId, answers}) {
    const sock = requireSocket();
    const id = Number(queryId);
    if (!textOf(interactionId).trim() || !Number.isInteger(id) || id <= 0) {
      throw new Error('提问交互已失效，请刷新后重试');
    }
    const response = await rpcCall(sock, 'RespondToInteraction', {
      sessionId,
      interactionId: textOf(interactionId),
      interactionResponse: {
        id,
        askQuestionInteractionResponse: {
          result: {success: {answers: normalizeAnswerList(answers)}}
        }
      }
    }, {timeoutMs: 12000});
    return {status: textOf(response?.status)};
  }

  // 工具授权（Delete/Write/Shell/Read/MCP 的 pending approval）。
  // 响应走 RespondToInteraction 的 execApproval oneof（不是 interactionResponse）：
  //   {sessionId, interactionId, execApproval: {approved, reason?, answeredByThePerson?}}
  // 子代理审批（interactionId 含 :subagent:）同样发到父会话的 sessionId。
  async function respondExecApproval({sessionId, interactionId, approved = false, reason = ''}) {
    const sock = requireSocket();
    const id = textOf(interactionId).trim();
    if (!id) throw new Error('授权请求已失效，请刷新后重试');
    const payload = {approved: Boolean(approved), answeredByThePerson: true};
    const why = textOf(reason).trim();
    // 拒绝必须带 reason：空 reason 会让工具结果为空的错误，模型可能误判操作已成功。
    if (!payload.approved) payload.reason = why || 'User rejected the operation';
    const response = await rpcCall(sock, 'RespondToInteraction', {
      sessionId,
      interactionId: id,
      execApproval: payload
    }, {timeoutMs: 12000});
    return {status: textOf(response?.status)};
  }

  function closeWatcher(entry) {
    if (!entry) return;
    entry.closed = true;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    clearTimeout(entry.notifyTimer);
    entry.notifyTimer = null;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    try { entry.close?.(); } catch { /* ignore */ }
  }

  function watcherSnapshot(entry, override = {}) {
    return {
      interactions: entry?.interactions || [],
      version: entry?.version || 0,
      error: entry?.error || '',
      closed: Boolean(entry?.closed),
      ...override
    };
  }

  function notifyWatcher(sessionId, entry) {
    if (!entry || !entry.subscribers || !entry.subscribers.size) return;
    clearTimeout(entry.notifyTimer);
    entry.notifyTimer = setTimeout(() => {
      entry.notifyTimer = null;
      const current = watchers.get(sessionId);
      if (!current || current !== entry) return;
      const snapshot = watcherSnapshot(current);
      const key = JSON.stringify(snapshot);
      if (key === current.lastNotifyKey) return;
      current.lastNotifyKey = key;
      for (const listener of [...current.subscribers]) {
        try { listener(snapshot); } catch { /* listener errors must not break the watcher */ }
      }
    }, 60);
    entry.notifyTimer?.unref?.();
  }

  function notifyWatcherClosed(sessionId, entry) {
    if (!entry?.subscribers?.size) return;
    entry.version = (entry.version || 0) + 1;
    const snapshot = watcherSnapshot(entry, {closed: true});
    for (const listener of [...entry.subscribers]) {
      try { listener(snapshot); } catch { /* listener errors must not break the watcher */ }
    }
  }

  function scheduleWatchRetry(sessionId, entry) {
    if (!entry || !entry.closed) return;
    if (!entry.subscribers || !entry.subscribers.size) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
      return;
    }
    clearTimeout(entry.retryTimer);
    const delay = Math.max(0, (entry.retryAt || 0) - Date.now());
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      const id = textOf(sessionId).trim();
      const current = watchers.get(id);
      if (!current || current !== entry || !current.closed || !current.subscribers?.size) return;
      if (!socket()) {
        current.retryAt = Date.now() + WATCH_RETRY_MS;
        scheduleWatchRetry(id, current);
        return;
      }
      try { watch(id); } catch { /* the next retry handles it */ }
    }, delay + 20);
    entry.retryTimer?.unref?.();
  }

  function scheduleIdleCleanup(sessionId, entry) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      const current = watchers.get(sessionId);
      if (!current || current !== entry || current.subscribers?.size) return;
      if (Date.now() - (current.at || 0) < WATCH_IDLE_MS) {
        scheduleIdleCleanup(sessionId, current);
        return;
      }
      closeWatcher(current);
      watchers.delete(sessionId);
    }, WATCH_IDLE_MS);
    entry.idleTimer?.unref?.();
  }

  function watch(sessionId) {
    const sock = socket();
    if (!sock) return null;
    const stamp = Date.now();
    let entry = watchers.get(sessionId);
    if (entry && entry.socket === sock && !entry.closed) {
      entry.at = stamp;
      return entry;
    }
    if (entry && entry.socket === sock && entry.closed && stamp < (entry.retryAt || 0)) {
      entry.at = stamp;
      return entry;
    }
    if (entry) closeWatcher(entry);
    const sameSocket = Boolean(entry && entry.socket === sock);
    const created = {
      socket: sock,
      interactions: sameSocket ? (entry.interactions || []) : [],
      version: sameSocket ? (entry.version || 0) + 1 : 0,
      error: sameSocket ? (entry.error || '') : '',
      at: stamp,
      retryAt: 0,
      failures: sameSocket ? (entry.failures || 0) : 0,
      retryTimer: null,
      notifyTimer: null,
      idleTimer: null,
      lastNotifyKey: '',
      subscribers: new Set(entry?.subscribers || []),
      closed: false,
      close: null
    };
    watchers.set(sessionId, created);
    try {
      const stream = openConnectStream(sock, 'WatchSessionInteractions', {sessionId}, {
        onEvent: (event) => {
          const payload = event?.snapshot || event?.state;
          if (!payload) return;
          created.interactions = normalizeInteractions(payload.interactions || []);
          created.version += 1;
          created.error = '';
          created.retryAt = 0;
          created.failures = 0;
          created.at = Date.now();
          clearTimeout(created.retryTimer);
          created.retryTimer = null;
          notifyWatcher(sessionId, created);
        },
        onError: (error) => {
          created.error = errorMessage(error);
          created.closed = true;
          created.failures = (created.failures || 0) + 1;
          created.retryAt = Date.now() + watchRetryDelay(created.failures);
          created.version += 1;
          logWatchFailure(sessionId, created.error, log);
          notifyWatcher(sessionId, created);
          scheduleWatchRetry(sessionId, created);
        },
        onEnd: () => {
          created.closed = true;
          created.retryAt = Date.now() + (created.failures ? watchRetryDelay(created.failures) : WATCH_RETRY_MS);
          notifyWatcher(sessionId, created);
          scheduleWatchRetry(sessionId, created);
        }
      });
      created.close = stream.close;
    } catch (error) {
      created.error = errorMessage(error);
      created.closed = true;
      created.failures = (created.failures || 0) + 1;
      created.retryAt = Date.now() + watchRetryDelay(created.failures);
      logWatchFailure(sessionId, created.error, log);
      notifyWatcher(sessionId, created);
      scheduleWatchRetry(sessionId, created);
    }
    return created;
  }

  function noteSessionChanged(sessionId) {
    const target = textOf(sessionId).trim();
    const ids = target ? [target] : [...watchers.keys()];
    for (const id of ids) {
      const entry = watchers.get(id);
      if (!entry) continue;
      entry.retryAt = 0;
      entry.failures = 0;
      if (entry.closed && entry.subscribers?.size) {
        if (socket()) {
          try { watch(id); } catch { /* retry timer below handles it */ }
        } else {
          entry.retryAt = Date.now() + WATCH_RETRY_MS;
          scheduleWatchRetry(id, entry);
        }
      }
    }
  }

  function subscribe(sessionId, listener) {
    const id = textOf(sessionId).trim();
    if (!id || typeof listener !== 'function') return () => {};
    let entry = watchers.get(id);
    if (!entry) {
      entry = watch(id);
      if (!entry) {
        entry = {
          socket: socket(),
          interactions: [],
          version: 0,
          error: '未检测到 Cursor Agent Host（请先打开 Grok Build / Cursor）',
          at: Date.now(),
          retryAt: Date.now() + WATCH_RETRY_MS,
          failures: 0,
          retryTimer: null,
          notifyTimer: null,
          idleTimer: null,
          lastNotifyKey: '',
          subscribers: new Set(),
          closed: true,
          close: null
        };
        watchers.set(id, entry);
        scheduleWatchRetry(id, entry);
      }
    }
    if (!entry.subscribers) entry.subscribers = new Set();
    entry.subscribers.add(listener);
    entry.at = Date.now();
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    try { listener(watcherSnapshot(entry)); } catch { /* listener errors must not break the watcher */ }
    if (entry.closed && socket() && Date.now() >= (entry.retryAt || 0)) {
      try { watch(id); } catch { /* retry timer will handle it */ }
    } else if (entry.closed) {
      scheduleWatchRetry(id, entry);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = watchers.get(id);
      if (!current?.subscribers) return;
      current.subscribers.delete(listener);
      if (!current.subscribers.size) {
        clearTimeout(current.retryTimer);
        current.retryTimer = null;
        clearTimeout(current.notifyTimer);
        current.notifyTimer = null;
        scheduleIdleCleanup(id, current);
      }
    };
  }

  function interactionsFor(sessionId) {
    const id = textOf(sessionId).trim();
    if (!id) return {interactions: [], version: 0, error: ''};
    const sock = socket();
    if (!sock) return {interactions: [], version: 0, error: ''};
    const stamp = Date.now();
    for (const [key, entry] of watchers) {
      if (key === id) continue;
      if (entry.subscribers && entry.subscribers.size) continue;
      if (stamp - (entry.at || 0) > WATCH_IDLE_MS) {
        closeWatcher(entry);
        watchers.delete(key);
      }
    }
    const entry = watch(id);
    if (!entry) return {interactions: [], version: 0, error: ''};
    return {interactions: entry.interactions, version: entry.version, error: entry.error};
  }

  function close() {
    for (const [id, entry] of watchers) {
      closeWatcher(entry);
      notifyWatcherClosed(id, entry);
    }
    watchers.clear();
    closeRpcSessions();
  }

  return {
    socket,
    available: () => Boolean(socket()),
    models,
    options,
    skillContent,
    createSession,
    sendUserMessage,
    listQueuedTurns,
    editQueuedTurn,
    cancelQueuedTurn,
    reorderQueuedTurns,
    sendQueuedTurnNow,
    deleteSessions,
    sessionTitle,
    setSessionTitle,
    interruptTurn,
    sessionState,
    sessionConversationState,
    sessionMessages,
    conversationStateBeforeTurn,
    editUserMessage,
    forkSession,
    respondAskQuestion,
    respondExecApproval,
    interactionsFor,
    subscribe,
    noteSessionChanged,
    close
  };
}
