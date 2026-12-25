import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http2 from 'node:http2';
import {createHash, randomUUID} from 'node:crypto';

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
const SKILL_CONTENT_LIMIT = 256 * 1024;
const COMMAND_CONTENT_LIMIT = 128 * 1024;
const COMMAND_DESCRIPTION_LIMIT = 140;
const SKILL_DESCRIPTION_LIMIT = 240;
const WATCH_IDLE_MS = 60 * 1000;
const WATCH_RETRY_MS = 2500;
const MODEL_CACHE_MS = 30 * 1000;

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
    const client = http2.connect('http://localhost', {path: socketPath});
    let settled = false;
    let timer = null;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.close(); } catch { /* already closed */ }
      callback(value);
    };
    timer = setTimeout(() => {
      finish(reject, Object.assign(new Error(`Agent Host ${method} 调用超时`), {code: 'ETIMEDOUT'}));
    }, timeoutMs);
    client.on('error', (error) => finish(reject, error));
    let request;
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
    request.on('error', (error) => finish(reject, error));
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

export function normalizeInteractions(items) {
  const out = [];
  for (const item of items || []) {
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
      interactionId: textOf(item.interactionId),
      turnId: textOf(item.turnId),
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

function normalizeQueuedTurn(turn) {
  const action = turn?.action || {};
  const message = action?.userMessageAction?.userMessage
    || action?.action?.value?.userMessage
    || action?.value?.userMessage
    || null;
  const kind = message ? 'user_message' : 'other';
  return {
    turnId: textOf(turn?.turnId).trim(),
    kind,
    text: textOf(message?.text),
    messageId: textOf(message?.messageId).trim(),
    mode: textOf(message?.mode),
    held: Boolean(turn?.held)
  };
}

export function createAgentHostControl({
  home = os.homedir(),
  environment = process.env,
  socketPath = '',
  platform = process.platform,
  userName = defaultUserName(environment),
  log = () => {}
} = {}) {
  const watchers = new Map();
  let modelCache = {socket: '', at: 0, payload: null};

  const socket = () => findAgentHostSocket({home, environment, socketPath, platform, userName});
  const requireSocket = () => {
    const found = socket();
    if (!found) throw new Error('未检测到 Cursor Agent Host（请先打开 Grok Build / Cursor，并确认当前版本使用本地 Agent Host）');
    return found;
  };

  async function listModels(sock, {refresh = false, nowMs = Date.now()} = {}) {
    if (!refresh && modelCache.payload && modelCache.socket === sock && nowMs - modelCache.at < MODEL_CACHE_MS) {
      return modelCache.payload;
    }
    const payload = await rpcCall(sock, 'ListModels', {}, {timeoutMs: 12000});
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

  async function resolveAttachments({sock, sessionId, workspace, skillNames = [], commandNames = []}) {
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

  async function sendUserMessage({sessionId, text, mode = '', modelId = '', parameters = [], skills = [], commands = [], workspace = ''}) {
    const sock = requireSocket();
    const content = textOf(text).trim();
    if (!content) throw new Error('消息内容不能为空');
    const attachments = await resolveAttachments({sock, sessionId, workspace, skillNames: skills, commandNames: commands});
    const userMessage = {text: content, messageId: randomUUID()};
    if (mode && Object.hasOwn(MODE_ENUM, mode)) userMessage.mode = MODE_ENUM[mode];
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

  async function listQueuedTurns({sessionId}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    if (!id) return {turns: [], queueRevision: 0};
    const response = await rpcCall(sock, 'ListQueuedTurns', {sessionId: id}, {timeoutMs: 8000});
    const turns = (Array.isArray(response?.turns) ? response.turns : [])
      .map(normalizeQueuedTurn)
      .filter((turn) => turn.turnId);
    return {turns, queueRevision: Number(response?.queueRevision) || 0};
  }

  async function editQueuedTurn({sessionId, turnId, text}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    const turn = textOf(turnId).trim();
    const content = textOf(text).trim();
    if (!id || !turn) throw new Error('排队消息标识无效');
    if (!content) throw new Error('消息内容不能为空');
    const response = await rpcCall(sock, 'EditQueuedTurn', {
      sessionId: id,
      turnId: turn,
      userMessage: {text: content}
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

  async function sendQueuedTurnNow({sessionId, turnId}) {
    const sock = requireSocket();
    const id = textOf(sessionId).trim();
    const turn = textOf(turnId).trim();
    if (!id || !turn) throw new Error('排队消息标识无效');
    const listed = await listQueuedTurns({sessionId: id});
    const entry = listed.turns.find((item) => item.turnId === turn);
    if (!entry) {
      const error = new Error('排队消息已开始执行或不存在');
      error.code = 'QUEUED_TURN_NOT_FOUND';
      throw error;
    }
    const sent = await rpcCall(sock, 'SendAction', {
      sessionId: id,
      action: {
        userMessageAction: {
          userMessage: {
            text: entry.text || ' ',
            messageId: entry.messageId || randomUUID()
          }
        }
      },
      delivery: 'AGENT_HOST_SEND_DELIVERY_NOW',
      replaceQueuedTurnId: turn
    }, {timeoutMs: 20000});
    return {turnId: textOf(sent?.turnId), deliveredAs: textOf(sent?.deliveredAs)};
  }

  async function deleteSessions({sessionIds}) {
    const sock = requireSocket();
    const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((item) => textOf(item).trim()).filter(Boolean))];
    if (!ids.length) return {results: []};
    const response = await rpcCall(sock, 'DeleteSessions', {sessionIds: ids}, {timeoutMs: 15000});
    const listed = Array.isArray(response?.results) ? response.results : [];
    const byId = new Map(listed.map((item) => [textOf(item?.sessionId), textOf(item?.error)]));
    return {results: ids.map((sessionId) => ({sessionId, error: byId.get(sessionId) || ''}))};
  }

  async function interruptTurn({sessionId, turnId = ''}) {
    const sock = requireSocket();
    let activeTurnId = textOf(turnId).trim();
    if (!activeTurnId) {
      const listed = await rpcCall(sock, 'ListSessions', {allWorkspaces: true, sessionId}, {timeoutMs: 8000});
      const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
      const session = sessions.find((item) => item.sessionId === sessionId) || sessions[0] || null;
      activeTurnId = textOf(session?.runningTurnId).trim();
    }
    if (!activeTurnId) return {interrupted: false, reason: 'not_running'};
    const response = await rpcCall(sock, 'InterruptTurn', {
      sessionId,
      turnId: activeTurnId,
      reason: '用户从实时执行页停止会话',
      initiatedBy: 1
    }, {timeoutMs: 12000});
    return {interrupted: Boolean(response?.interrupted), turnId: activeTurnId};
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

  function closeWatcher(entry) {
    if (!entry) return;
    entry.closed = true;
    try { entry.close?.(); } catch { /* ignore */ }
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
    if (entry && entry.socket === sock && entry.closed && stamp < entry.retryAt) {
      entry.at = stamp;
      return entry;
    }
    if (entry) closeWatcher(entry);
    const created = {
      socket: sock,
      interactions: [],
      version: entry?.socket === sock ? (entry.version || 0) + 1 : 0,
      error: '',
      at: stamp,
      retryAt: 0,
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
          created.at = Date.now();
        },
        onError: (error) => {
          created.error = errorMessage(error);
          created.closed = true;
          created.retryAt = Date.now() + WATCH_RETRY_MS;
          created.version += 1;
          log(`agent host interactions watch failed: ${created.error}`);
        },
        onEnd: () => {
          created.closed = true;
          created.retryAt = Date.now() + WATCH_RETRY_MS;
        }
      });
      created.close = stream.close;
    } catch (error) {
      created.error = errorMessage(error);
      created.closed = true;
      created.retryAt = Date.now() + WATCH_RETRY_MS;
    }
    return created;
  }

  function interactionsFor(sessionId) {
    const id = textOf(sessionId).trim();
    if (!id) return {interactions: [], version: 0, error: ''};
    const sock = socket();
    if (!sock) return {interactions: [], version: 0, error: ''};
    const stamp = Date.now();
    for (const [key, entry] of watchers) {
      if (key !== id && stamp - (entry.at || 0) > WATCH_IDLE_MS) {
        closeWatcher(entry);
        watchers.delete(key);
      }
    }
    const entry = watch(id);
    if (!entry) return {interactions: [], version: 0, error: ''};
    return {interactions: entry.interactions, version: entry.version, error: entry.error};
  }

  function close() {
    for (const entry of watchers.values()) closeWatcher(entry);
    watchers.clear();
  }

  return {
    socket,
    available: () => Boolean(socket()),
    models,
    options,
    createSession,
    sendUserMessage,
    listQueuedTurns,
    editQueuedTurn,
    cancelQueuedTurn,
    reorderQueuedTurns,
    sendQueuedTurnNow,
    deleteSessions,
    interruptTurn,
    respondAskQuestion,
    interactionsFor,
    close
  };
}
