import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {magpieConfigDirFor} from '../lib/platform.js';
import * as defaultBotMemory from './bot-memory.js';
import * as defaultBotContext from './bot-context.js';

// Bot 存储模块：Bot 注册表（bots.json）、会话映射（bot-sessions.json）、
// 每个 Bot 的私有目录（bots/<id>/：SOUL.md、MEMORY.md、memory/ 等）与
// 两层注入上下文装配（contextForSession / commitContextState）。
//
// 目录布局（E2E §3.1 / 记忆与上下文设计 §2.1）：
//   <configDir>/bots.json            {version:1, updatedAt, bots:[...]}
//   <configDir>/bot-sessions.json    {version:1, sessions:{sessionId:{...}}, home:{botId:sessionId}}
//   <configDir>/bots/<id>/SOUL.md
//   <configDir>/bots/<id>/MEMORY.md
//   <configDir>/bots/<id>/memory/<topic>.md（含 archive.md）
//   <configDir>/bots/<id>/state/、reference/
//   <configDir>/bots/<id>/memory-history.json、context-state.json
//
// 原子写：写 *.tmp.<pid> → rename；文件 0600、目录 0700。记忆/历史/主题/上下文状态的
// 解析与读写委托 control/bot-memory.js 与 control/bot-context.js；本模块只负责
// 注册表、会话映射、文件生命周期与注入门控装配。

export const BOTS_DIR_NAME = 'bots';
export const BOTS_FILE_NAME = 'bots.json';
export const BOT_SESSIONS_FILE_NAME = 'bot-sessions.json';
export const SOUL_FILE_NAME = 'SOUL.md';
export const MEMORY_FILE_NAME = 'MEMORY.md';
export const MEMORY_DIR_NAME = 'memory';
export const STATE_DIR_NAME = 'state';
export const REFERENCE_DIR_NAME = 'reference';
export const HISTORY_FILE_NAME = 'memory-history.json';
export const CONTEXT_STATE_FILE_NAME = 'context-state.json';
export const UI_SETTINGS_FILE_NAME = 'execution-ui-settings.json';

export const HOME_CHAT_TITLE = 'Home Chat';
export const DEFAULT_CHAT_TITLE = '新 Chat';
export const BOT_ID_PATTERN = /^[a-z0-9-]+$/;
export const BOT_NAME_MAX = 64;
export const SOUL_MAX = 4000;
export const SOUL_SUMMARY_MAX = 120;
export const TONE_VALUES = Object.freeze(['a', 'b', 'c', 'd']);
export const CODE_WORK_VALUES = Object.freeze(['self', 'workers']);
export const QUESTIONS_VALUES = Object.freeze(['chat', 'needs-you']);
// keepFiles 删除时保留的顶层条目（§7.5）：SOUL.md / MEMORY.md / memory/（含 archive.md、主题文件）
export const KEEP_FILES_ON_DELETE = Object.freeze([SOUL_FILE_NAME, MEMORY_FILE_NAME, MEMORY_DIR_NAME]);
// removedFiles 输出顺序（§7.5 示例顺序；未知条目排在后面按字典序）
export const BOT_DIR_ENTRIES_ORDER = Object.freeze([
  SOUL_FILE_NAME,
  MEMORY_FILE_NAME,
  MEMORY_DIR_NAME,
  HISTORY_FILE_NAME,
  CONTEXT_STATE_FILE_NAME,
  STATE_DIR_NAME,
  REFERENCE_DIR_NAME
]);

const MEMORY_HEADER_FALLBACK = '# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n';

const TONE_SET = new Set(TONE_VALUES);
const CODE_WORK_SET = new Set(CODE_WORK_VALUES);
const QUESTIONS_SET = new Set(QUESTIONS_VALUES);
const RESERVED_BOT_FIELDS = new Set([
  'id',
  'soul',
  'name',
  'glyph',
  'tone',
  'workspace',
  'modelId',
  'parameters',
  'codeWork',
  'questions',
  'channels',
  'paused',
  'createdAt',
  'updatedAt'
]);

export class BotStoreError extends Error {
  constructor(status, code, message, extra = null) {
    super(message);
    this.name = 'BotStoreError';
    this.status = status;
    this.code = code;
    if (extra && typeof extra === 'object') Object.assign(this, extra);
  }
}

// 兼容 E2E 引用：旧的 buildBotReminder 出口转发到 control/bot-context.js（§9.1）。
export function buildBotReminder(bot, opts = {}) {
  return defaultBotContext.buildBotReminder(bot, opts);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message, extra = null) {
  return new BotStoreError(400, 'invalid_request', message, extra);
}

function notFound() {
  return new BotStoreError(404, 'bot_not_found', 'Bot 不存在');
}

// ---------------------------------------------------------------------------
// 校验与规范化
// ---------------------------------------------------------------------------

export function normalizeBotId(id) {
  const text = typeof id === 'string' ? id.trim() : '';
  if (!text || !BOT_ID_PATTERN.test(text)) throw invalid('Bot ID 无效');
  return text;
}

function normalizeName(value) {
  if (typeof value !== 'string') throw invalid('名称必须是字符串');
  const name = value.trim();
  if (!name) throw invalid('名称不能为空');
  if (name.length > BOT_NAME_MAX) throw invalid(`名称不能超过 ${BOT_NAME_MAX} 字符`);
  return name;
}

function normalizeSoul(value) {
  if (typeof value !== 'string') throw invalid('SOUL 必须是字符串');
  if (value.length > SOUL_MAX) throw invalid(`SOUL 不能超过 ${SOUL_MAX} 字符`);
  return value;
}

function normalizeWorkspace(value) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('工作区路径不能为空');
  const raw = value.trim();
  if (!path.isAbsolute(raw)) throw invalid('工作区必须是绝对路径');
  let real;
  try {
    real = fs.realpathSync(raw);
  } catch {
    throw invalid('工作区不存在');
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw invalid('工作区不存在');
  }
  if (!stat.isDirectory()) throw invalid('工作区不是目录');
  return real;
}

function normalizeEnum(value, allowed, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw invalid(`${field} 取值无效`);
  }
  return value;
}

export function deriveGlyph(name) {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text) return 'B';
  const cjk = text.match(/[\u3400-\u9fff]/);
  const ch = cjk ? cjk[0] : Array.from(text)[0];
  return String(ch).toUpperCase();
}

function normalizeGlyph(value, name) {
  if (value === undefined || value === null) return deriveGlyph(name);
  if (typeof value !== 'string') throw invalid('glyph 必须是字符串');
  const trimmed = value.trim();
  if (!trimmed) return deriveGlyph(name);
  return Array.from(trimmed)[0].toUpperCase();
}

function normalizeOptionalString(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(`${field} 必须是字符串`);
  return value.trim();
}

function normalizeParameters(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid('parameters 必须是数组');
  const out = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const next = {...item, id};
    next.value = item.value === undefined || item.value === null ? '' : String(item.value);
    out.push(next);
  }
  return out;
}

function normalizeChannels(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid('channels 必须是数组');
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

// SOUL 摘要：取第一个非标题段落，截 ≤120 字符（E2E §3.4）。
export function summarizeSoul(soul, max = SOUL_SUMMARY_MAX) {
  const text = String(soul ?? '').replace(/\r\n?/g, '\n');
  const blocks = [];
  let current = [];
  const flush = () => {
    if (current.length) {
      blocks.push(current.join(' ').trim());
      current = [];
    }
  };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^#{1,6}(\s|$)/.test(line)) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  const paragraph = blocks.find((block) => block) || '';
  const limit = Math.max(0, Math.floor(Number(max) || 0));
  if (!paragraph || limit <= 0) return '';
  return paragraph.length > limit ? paragraph.slice(0, limit) : paragraph;
}

// ---------------------------------------------------------------------------
// 文件系统（原子写 / 权限 / 损坏容错）
// ---------------------------------------------------------------------------

function ensureDirPrivate(dir) {
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows 上可忽略
  }
}

function atomicWriteFile(filePath, text) {
  const dir = path.dirname(filePath);
  ensureDirPrivate(dir);
  const temp = `${filePath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(temp, text, {encoding: 'utf8', mode: 0o600});
    try {
      fs.chmodSync(temp, 0o600);
    } catch {
      // 已设 mode 或 Windows 忽略
    }
    fs.renameSync(temp, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // 已设 mode 或 Windows 忽略
    }
  } catch (error) {
    try {
      fs.rmSync(temp, {force: true});
    } catch {
      // 清理失败忽略
    }
    throw error;
  }
}

function atomicWriteJson(filePath, value) {
  atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonIfExists(filePath) {
  let raw;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return {exists: false, value: null};
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return {exists: false, value: null};
    throw error;
  }
  if (!raw.trim()) return {exists: true, value: null};
  try {
    return {exists: true, value: JSON.parse(raw)};
  } catch {
    return {exists: true, value: null, corrupt: true};
  }
}

function readTextIfExists(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return '';
    throw error;
  }
}

function normalizeKeepFiles(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function compareEntryNames(a, b) {
  const order = BOT_DIR_ENTRIES_ORDER;
  const rank = (name) => {
    const index = order.indexOf(name);
    return index >= 0 ? index : order.length;
  };
  const diff = rank(a) - rank(b);
  if (diff !== 0) return diff;
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 数据模型规范化（读取容错）
// ---------------------------------------------------------------------------

function normalizeBotRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !BOT_ID_PATTERN.test(id)) return null;
  const name = typeof raw.name === 'string' ? raw.name : '';
  const bot = {...raw, id, name};
  bot.glyph = typeof raw.glyph === 'string' && raw.glyph.trim() ? raw.glyph.trim() : deriveGlyph(name);
  bot.tone = TONE_SET.has(raw.tone) ? raw.tone : 'a';
  bot.workspace = typeof raw.workspace === 'string' ? raw.workspace : '';
  bot.modelId = typeof raw.modelId === 'string' ? raw.modelId : '';
  bot.parameters = Array.isArray(raw.parameters) ? raw.parameters : [];
  bot.codeWork = CODE_WORK_SET.has(raw.codeWork) ? raw.codeWork : 'self';
  bot.questions = QUESTIONS_SET.has(raw.questions) ? raw.questions : 'needs-you';
  bot.channels = Array.isArray(raw.channels) ? raw.channels : [];
  bot.paused = raw.paused === true;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
  bot.createdAt = createdAt;
  bot.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
  return bot;
}

function normalizeSessionEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const botId = typeof raw.botId === 'string' ? raw.botId.trim() : '';
  if (!botId || !BOT_ID_PATTERN.test(botId)) return null;
  const entry = {...raw, botId};
  const chatId = typeof raw.chatId === 'string' && raw.chatId.trim() ? raw.chatId.trim() : 'home';
  entry.chatId = chatId;
  entry.title = typeof raw.title === 'string' ? raw.title : '';
  entry.kind = raw.kind === 'home' || raw.kind === 'chat' ? raw.kind : (chatId === 'home' ? 'home' : 'chat');
  entry.createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
  if (raw.isOldHome === true) entry.isOldHome = true;
  else delete entry.isOldHome;
  if (raw.lastWakeAt !== undefined) {
    const stamp = Number(raw.lastWakeAt);
    if (Number.isFinite(stamp)) entry.lastWakeAt = stamp;
    else delete entry.lastWakeAt;
  }
  return entry;
}

function normalizeSessionsData(raw) {
  const out = {version: 1, sessions: {}, home: {}};
  if (!isPlainObject(raw)) return out;
  const sessions = isPlainObject(raw.sessions) ? raw.sessions : {};
  for (const [sessionId, entry] of Object.entries(sessions)) {
    const sid = String(sessionId || '').trim();
    if (!sid) continue;
    const normalized = normalizeSessionEntry(entry);
    if (normalized) out.sessions[sid] = normalized;
  }
  const home = isPlainObject(raw.home) ? raw.home : {};
  for (const [botId, sessionId] of Object.entries(home)) {
    if (typeof botId !== 'string' || !botId) continue;
    if (typeof sessionId !== 'string' || !sessionId) continue;
    out.home[botId] = sessionId;
  }
  return out;
}

function sessionIdOf(session) {
  if (!isPlainObject(session)) return '';
  for (const key of ['id', 'sessionId', 'conversationId']) {
    const value = session[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

// ---------------------------------------------------------------------------
// createBotStore
// ---------------------------------------------------------------------------

export function createBotStore({
  configDir,
  control,
  now = () => Date.now(),
  isBotModeEnabled,
  botMemory = defaultBotMemory,
  botContext = defaultBotContext
} = {}) {
  const rootDir = typeof configDir === 'string' && configDir.trim()
    ? path.resolve(configDir.trim())
    : path.resolve(magpieConfigDirFor(os.homedir()));
  const botsRootDir = path.join(rootDir, BOTS_DIR_NAME);
  const botsFile = path.join(rootDir, BOTS_FILE_NAME);
  const sessionsFile = path.join(rootDir, BOT_SESSIONS_FILE_NAME);
  const uiSettingsFile = path.join(rootDir, UI_SETTINGS_FILE_NAME);
  const memoryModule = botMemory || defaultBotMemory;
  const contextModule = botContext || defaultBotContext;

  const botLocks = new Map();

  function clock() {
    const value = typeof now === 'function' ? Number(now()) : Number(now);
    return Number.isFinite(value) ? value : Date.now();
  }

  function withBotLock(botId, task) {
    const previous = botLocks.get(botId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate, () => gate);
    botLocks.set(botId, tail);
    return previous.catch(() => {}).then(async () => {
      try {
        return await task();
      } finally {
        release();
        if (botLocks.get(botId) === tail) botLocks.delete(botId);
      }
    });
  }

  function controlMethod(name) {
    if (!control || typeof control !== 'object' || typeof control[name] !== 'function') {
      throw new BotStoreError(500, 'control_unavailable', `缺少 control.${name}`);
    }
    return control[name].bind(control);
  }

  // ---- 路径 ----

  function botDir(id) {
    const botId = normalizeBotId(id);
    return path.join(botsRootDir, botId);
  }

  function botDirPath(botId) {
    return path.join(botsRootDir, botId);
  }

  // ---- bots.json ----

  function writeBotsFile(bots, updatedAt = clock()) {
    atomicWriteJson(botsFile, {version: 1, updatedAt, bots});
  }

  function readBotsFile() {
    const loaded = readJsonIfExists(botsFile);
    const raw = loaded.value;
    let repaired = false;
    if (isPlainObject(raw)) {
      const version = Number(raw.version);
      if (!(Number.isFinite(version) && version > 0)) repaired = loaded.exists;
    }
    const bots = isPlainObject(raw) && Array.isArray(raw.bots)
      ? raw.bots.map(normalizeBotRecord).filter(Boolean)
      : [];
    const updatedAt = isPlainObject(raw) && Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0;
    const data = {version: 1, updatedAt, bots};
    if (repaired) {
      try {
        writeBotsFile(data.bots, updatedAt || clock());
      } catch {
        // 回写失败不影响读取（下次写入会补齐）
      }
    }
    return data;
  }

  // ---- bot-sessions.json ----

  function readSessionsFile() {
    return normalizeSessionsData(readJsonIfExists(sessionsFile).value);
  }

  function writeSessionsFile(data) {
    const normalized = normalizeSessionsData(data);
    atomicWriteJson(sessionsFile, {
      version: 1,
      sessions: normalized.sessions,
      home: normalized.home
    });
  }

  // ---- 会话注册表（可选 control.listSessions） ----

  async function sessionRegistryIds() {
    if (!control || typeof control !== 'object' || typeof control.listSessions !== 'function') return null;
    try {
      const result = await control.listSessions({allWorkspaces: true});
      const list = Array.isArray(result)
        ? result
        : (isPlainObject(result) && Array.isArray(result.sessions) ? result.sessions : null);
      if (!list) return null;
      const ids = new Set();
      for (const item of list) {
        if (typeof item === 'string') {
          if (item.trim()) ids.add(item.trim());
          continue;
        }
        if (!isPlainObject(item)) continue;
        const sid = item.sessionId || item.session_id || item.id;
        if (typeof sid === 'string' && sid.trim()) ids.add(sid.trim());
      }
      return ids;
    } catch {
      // 无法确认会话是否仍存在时降级为按映射复用（失效由 forgetSession/调用方清理）
      return null;
    }
  }

  async function createSessionWithTitle(workspace, title) {
    const createSession = controlMethod('createSession');
    const setSessionTitle = controlMethod('setSessionTitle');
    let created;
    try {
      created = await createSession({workspace});
    } catch (error) {
      throw new BotStoreError(502, 'session_create_failed', `创建会话失败：${error?.message || error}`, {cause: error});
    }
    const sessionId = typeof created?.sessionId === 'string' ? created.sessionId.trim() : '';
    if (!sessionId) throw new BotStoreError(502, 'session_create_failed', '创建会话失败：未返回 sessionId');
    try {
      await setSessionTitle({sessionId, title});
    } catch (error) {
      throw new BotStoreError(502, 'session_title_failed', `设置会话标题失败：${error?.message || error}`, {cause: error});
    }
    return {sessionId, title};
  }

  // ---- context-state 辅助 ----

  function removeContextStateEntry(botId, sessionId) {
    const dir = botDirPath(botId);
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return;
    let state;
    try {
      state = typeof contextModule.readContextState === 'function'
        ? contextModule.readContextState(dir)
        : null;
    } catch {
      return;
    }
    if (!state || !isPlainObject(state.sessions) || !Object.hasOwn(state.sessions, sid)) return;
    const sessions = {...state.sessions};
    delete sessions[sid];
    try {
      if (typeof contextModule.writeContextState === 'function') {
        contextModule.writeContextState(dir, {version: 1, sessions});
      }
    } catch {
      // 清理失败不阻断主流程
    }
  }

  function clearContextState(dir) {
    if (typeof contextModule.clearBotContextState === 'function') {
      try {
        return contextModule.clearBotContextState(dir);
      } catch {
        // 降级为直接删文件
      }
    }
    try {
      fs.rmSync(path.join(dir, CONTEXT_STATE_FILE_NAME), {force: true});
    } catch {
      // 忽略
    }
    return {version: 1, sessions: {}};
  }

  // ---- SOUL ----

  function readSoulFile(dir) {
    return readTextIfExists(path.join(dir, SOUL_FILE_NAME));
  }

  // ---- Bots CRUD ----

  function listBots() {
    return readBotsFile().bots;
  }

  function getBot(id) {
    const botId = normalizeBotId(id);
    const data = readBotsFile();
    const bot = data.bots.find((item) => item.id === botId);
    if (!bot) throw notFound();
    return bot;
  }

  function readSoul(id) {
    const botId = normalizeBotId(id);
    getBot(botId);
    return readSoulFile(botDirPath(botId));
  }

  function soulSummary(id) {
    return summarizeSoul(readSoul(id));
  }

  function createBot(input) {
    if (!isPlainObject(input)) throw invalid('请求体必须是对象');
    const name = normalizeName(input.name);
    const soul = normalizeSoul(input.soul === undefined || input.soul === null ? '' : input.soul);
    const workspace = normalizeWorkspace(input.workspace);
    const codeWork = normalizeEnum(input.codeWork, CODE_WORK_SET, 'self', 'codeWork');
    const questions = normalizeEnum(input.questions, QUESTIONS_SET, 'needs-you', 'questions');
    const tone = normalizeEnum(input.tone, TONE_SET, 'a', 'tone');
    const glyph = normalizeGlyph(input.glyph, name);
    const modelId = normalizeOptionalString(input.modelId, 'modelId');
    const parameters = normalizeParameters(input.parameters);
    const channels = normalizeChannels(input.channels);

    const extras = {};
    for (const [key, value] of Object.entries(input)) {
      if (RESERVED_BOT_FIELDS.has(key)) continue;
      extras[key] = value;
    }

    const data = readBotsFile();
    let id = randomUUID();
    while (data.bots.some((bot) => bot.id === id)) id = randomUUID();
    const stamp = clock();
    const bot = {
      ...extras,
      id,
      name,
      glyph,
      tone,
      workspace,
      modelId,
      parameters,
      codeWork,
      questions,
      channels,
      paused: false,
      createdAt: stamp,
      updatedAt: stamp
    };

    const dir = botDirPath(id);
    ensureDirPrivate(botsRootDir);
    ensureDirPrivate(dir);
    atomicWriteFile(path.join(dir, SOUL_FILE_NAME), soul);
    const header = typeof memoryModule.MEMORY_HEADER === 'string' ? memoryModule.MEMORY_HEADER : MEMORY_HEADER_FALLBACK;
    atomicWriteFile(path.join(dir, MEMORY_FILE_NAME), header);
    ensureDirPrivate(path.join(dir, MEMORY_DIR_NAME));
    ensureDirPrivate(path.join(dir, STATE_DIR_NAME));
    ensureDirPrivate(path.join(dir, REFERENCE_DIR_NAME));

    data.bots.push(bot);
    writeBotsFile(data.bots, stamp);
    return bot;
  }

  function updateBot(id, patch) {
    const botId = normalizeBotId(id);
    if (!isPlainObject(patch)) throw invalid('请求体必须是对象');
    const data = readBotsFile();
    const index = data.bots.findIndex((bot) => bot.id === botId);
    if (index < 0) throw notFound();
    const next = {...data.bots[index]};

    let soul;
    if (Object.hasOwn(patch, 'name')) next.name = normalizeName(patch.name);
    if (Object.hasOwn(patch, 'soul')) soul = normalizeSoul(patch.soul);
    if (Object.hasOwn(patch, 'workspace')) next.workspace = normalizeWorkspace(patch.workspace);
    if (Object.hasOwn(patch, 'modelId')) next.modelId = normalizeOptionalString(patch.modelId, 'modelId');
    if (Object.hasOwn(patch, 'parameters')) next.parameters = normalizeParameters(patch.parameters);
    if (Object.hasOwn(patch, 'codeWork')) next.codeWork = normalizeEnum(patch.codeWork, CODE_WORK_SET, 'self', 'codeWork');
    if (Object.hasOwn(patch, 'questions')) next.questions = normalizeEnum(patch.questions, QUESTIONS_SET, 'needs-you', 'questions');
    if (Object.hasOwn(patch, 'channels')) next.channels = normalizeChannels(patch.channels);
    if (Object.hasOwn(patch, 'paused')) {
      if (typeof patch.paused !== 'boolean') throw invalid('paused 必须是布尔值');
      next.paused = patch.paused;
    }
    if (Object.hasOwn(patch, 'tone')) next.tone = normalizeEnum(patch.tone, TONE_SET, 'a', 'tone');
    if (Object.hasOwn(patch, 'glyph')) next.glyph = normalizeGlyph(patch.glyph, next.name);

    // 未知字段 / 二期字段（memoryTidy / memoryAutoCapture 等）透传保留；
    // id / createdAt / updatedAt / soul 不写入 bot 记录（SOUL 走文件）。
    for (const [key, value] of Object.entries(patch)) {
      if (RESERVED_BOT_FIELDS.has(key)) continue;
      next[key] = value;
    }

    const stamp = clock();
    next.updatedAt = stamp;

    if (soul !== undefined) {
      const dir = botDirPath(botId);
      ensureDirPrivate(dir);
      atomicWriteFile(path.join(dir, SOUL_FILE_NAME), soul);
    }

    data.bots[index] = next;
    writeBotsFile(data.bots, stamp);
    const result = {bot: next};
    if (soul !== undefined) result.soul = soul;
    return result;
  }

  function deleteBot(id, options = {}) {
    const botId = normalizeBotId(id);
    const opts = isPlainObject(options) ? options : {};
    const keepFiles = normalizeKeepFiles(opts.keepFiles);

    const data = readBotsFile();
    const index = data.bots.findIndex((bot) => bot.id === botId);
    if (index < 0) throw notFound();

    // 先落盘注册表移除，再清理派生数据（E2E §5.12）
    const stamp = clock();
    const remaining = data.bots.filter((bot) => bot.id !== botId);
    writeBotsFile(remaining, stamp);

    const sessionsData = readSessionsFile();
    let sessionsChanged = false;
    for (const [sessionId, entry] of Object.entries(sessionsData.sessions)) {
      if (entry && entry.botId === botId) {
        delete sessionsData.sessions[sessionId];
        sessionsChanged = true;
      }
    }
    if (Object.hasOwn(sessionsData.home, botId)) {
      delete sessionsData.home[botId];
      sessionsChanged = true;
    }
    if (sessionsChanged) writeSessionsFile(sessionsData);

    const dir = botDirPath(botId);
    if (typeof memoryModule.forgetBotCache === 'function') memoryModule.forgetBotCache(dir);

    const removedFiles = [];
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    if (keepFiles) {
      const keep = new Set(KEEP_FILES_ON_DELETE);
      for (const name of names) {
        if (keep.has(name)) continue;
        try {
          fs.rmSync(path.join(dir, name), {recursive: true, force: true});
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        removedFiles.push(name);
      }
    } else {
      try {
        fs.rmSync(dir, {recursive: true, force: true});
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      removedFiles.push(...names);
    }
    removedFiles.sort(compareEntryNames);

    return {
      ok: true,
      removedAutomations: 0,
      cancelledPending: 0,
      removedFiles
    };
  }

  // ---- 会话 / Chat 映射 ----

  function nextChatId(file, botId) {
    const existing = new Set();
    for (const entry of Object.values(file.sessions)) {
      if (entry && entry.botId === botId && typeof entry.chatId === 'string') existing.add(entry.chatId);
    }
    let stamp = Math.max(0, Math.floor(clock()));
    let chatId = `c${stamp.toString(36)}`;
    let guard = 0;
    while (existing.has(chatId) && guard < 1000) {
      stamp += 1;
      chatId = `c${stamp.toString(36)}`;
      guard += 1;
    }
    return chatId;
  }

  async function ensureHome(id) {
    const botId = normalizeBotId(id);
    return withBotLock(botId, async () => {
      const bot = getBot(botId);
      const file = readSessionsFile();
      const homeSid = typeof file.home[botId] === 'string' ? file.home[botId] : '';
      if (homeSid) {
        const entry = file.sessions[homeSid];
        if (entry && entry.botId === botId) {
          const registry = await sessionRegistryIds();
          if (registry === null || registry.has(homeSid)) {
            return {
              chat: {chatId: 'home', sessionId: homeSid, title: entry.title || HOME_CHAT_TITLE},
              created: false
            };
          }
          // 映射指向的会话已不在会话注册表：清理失效映射与 context-state 条目后重建
          delete file.sessions[homeSid];
        }
        delete file.home[botId];
        if (entry && entry.botId === botId) removeContextStateEntry(botId, homeSid);
        writeSessionsFile(file);
      }

      const {sessionId, title} = await createSessionWithTitle(bot.workspace, HOME_CHAT_TITLE);
      file.sessions[sessionId] = {
        botId,
        chatId: 'home',
        title,
        kind: 'home',
        createdAt: clock()
      };
      file.home[botId] = sessionId;
      writeSessionsFile(file);
      return {chat: {chatId: 'home', sessionId, title}, created: true};
    });
  }

  async function createChat(id, options = {}) {
    const botId = normalizeBotId(id);
    return withBotLock(botId, async () => {
      const bot = getBot(botId);
      const opts = isPlainObject(options) ? options : {};
      let title = DEFAULT_CHAT_TITLE;
      if (opts.title !== undefined && opts.title !== null) {
        if (typeof opts.title !== 'string') throw invalid('Chat 标题必须是字符串');
        const trimmed = opts.title.trim();
        if (trimmed) title = trimmed;
      }
      const file = readSessionsFile();
      const chatId = nextChatId(file, botId);
      const created = await createSessionWithTitle(bot.workspace, title);
      file.sessions[created.sessionId] = {
        botId,
        chatId,
        title,
        kind: 'chat',
        createdAt: clock()
      };
      writeSessionsFile(file);
      return {
        chat: {chatId, title, sessionId: created.sessionId},
        created: true
      };
    });
  }

  async function renameChat(id, chatId, title) {
    const botId = normalizeBotId(id);
    return withBotLock(botId, async () => {
      getBot(botId);
      const targetChatId = typeof chatId === 'string' ? chatId.trim() : '';
      if (!targetChatId) throw invalid('chatId 无效');
      if (typeof title !== 'string' || !title.trim()) throw invalid('Chat 标题不能为空');
      const nextTitle = title.trim();
      const file = readSessionsFile();
      const candidates = Object.entries(file.sessions)
        .filter(([, entry]) => entry && entry.botId === botId && entry.chatId === targetChatId);
      let targetSid = '';
      if (targetChatId === 'home' && file.home[botId] && candidates.some(([sid]) => sid === file.home[botId])) {
        targetSid = file.home[botId];
      } else {
        const active = candidates.find(([, entry]) => entry.isOldHome !== true);
        targetSid = (active || candidates[0] || [])[0] || '';
      }
      if (!targetSid) throw new BotStoreError(404, 'chat_not_found', 'Chat 不存在');

      const setSessionTitle = controlMethod('setSessionTitle');
      try {
        await setSessionTitle({sessionId: targetSid, title: nextTitle});
      } catch (error) {
        if (error instanceof BotStoreError) throw error;
        throw new BotStoreError(502, 'session_title_failed', `设置会话标题失败：${error?.message || error}`, {cause: error});
      }
      file.sessions[targetSid] = {...file.sessions[targetSid], title: nextTitle};
      writeSessionsFile(file);
      return {chat: {chatId: targetChatId, title: nextTitle, sessionId: targetSid}};
    });
  }

  function listChats(id) {
    const botId = normalizeBotId(id);
    getBot(botId);
    const file = readSessionsFile();
    const homeSid = typeof file.home[botId] === 'string' ? file.home[botId] : '';
    const chats = [];
    for (const [sessionId, entry] of Object.entries(file.sessions)) {
      if (!entry || entry.botId !== botId) continue;
      const chat = {
        chatId: entry.chatId,
        title: entry.title,
        sessionId,
        kind: entry.kind,
        createdAt: entry.createdAt,
        lastActivityAt: entry.lastWakeAt !== undefined ? entry.lastWakeAt : entry.createdAt
      };
      if (entry.isOldHome === true) chat.isOldHome = true;
      if (entry.lastWakeAt !== undefined) chat.lastWakeAt = entry.lastWakeAt;
      chats.push(chat);
    }
    const rank = (chat) => {
      if (chat.isOldHome) return 2;
      if (chat.sessionId === homeSid) return 0;
      return 1;
    };
    chats.sort((a, b) => {
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0;
    });
    return chats;
  }

  async function resetHome(id) {
    const botId = normalizeBotId(id);
    return withBotLock(botId, async () => {
      const bot = getBot(botId);
      const file = readSessionsFile();
      const registry = await sessionRegistryIds();
      const oldRaw = typeof file.home[botId] === 'string' ? file.home[botId] : '';
      let oldSid = null;
      let staleEntry = false;
      if (oldRaw) {
        const entry = file.sessions[oldRaw];
        const entryValid = Boolean(entry) && entry.botId === botId && (registry === null || registry.has(oldRaw));
        if (entryValid) {
          oldSid = oldRaw;
        } else if (entry && entry.botId === botId) {
          delete file.sessions[oldRaw];
          staleEntry = true;
        }
      }

      // 先建新会话成功后再写映射与清理（失败不破坏旧 home 映射）
      const created = await createSessionWithTitle(bot.workspace, HOME_CHAT_TITLE);
      if (oldSid) {
        const oldEntry = file.sessions[oldSid];
        file.sessions[oldSid] = {...oldEntry, isOldHome: true, kind: 'chat'};
      }
      if (oldRaw) delete file.home[botId];
      file.sessions[created.sessionId] = {
        botId,
        chatId: 'home',
        title: created.title,
        kind: 'home',
        createdAt: clock()
      };
      file.home[botId] = created.sessionId;
      writeSessionsFile(file);
      if (staleEntry) removeContextStateEntry(botId, oldRaw);
      clearContextState(botDirPath(botId));
      return {
        chat: {chatId: 'home', sessionId: created.sessionId, title: created.title},
        oldChatId: oldSid
      };
    });
  }

  function findBotBySession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return null;
    const file = readSessionsFile();
    const entry = file.sessions[sid];
    if (!entry) return null;
    const data = readBotsFile();
    return data.bots.find((bot) => bot.id === entry.botId) || null;
  }

  function sessionIdsForBot(id) {
    const botId = normalizeBotId(id);
    const file = readSessionsFile();
    const ids = [];
    for (const [sessionId, entry] of Object.entries(file.sessions)) {
      if (entry && entry.botId === botId) ids.push(sessionId);
    }
    return ids;
  }

  function forgetSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return {removed: false, botId: null};
    const file = readSessionsFile();
    const entry = file.sessions[sid];
    if (!entry) {
      let homeChanged = false;
      for (const [botId, homeSid] of Object.entries(file.home)) {
        if (homeSid === sid) {
          delete file.home[botId];
          homeChanged = true;
        }
      }
      if (homeChanged) writeSessionsFile(file);
      return {removed: false, botId: null};
    }
    const botId = entry.botId;
    delete file.sessions[sid];
    if (file.home[botId] === sid) delete file.home[botId];
    writeSessionsFile(file);
    removeContextStateEntry(botId, sid);
    return {removed: true, botId};
  }

  // ---- 上下文装配 / 写回 ----

  function readBotModeSettingFile() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(uiSettingsFile, 'utf8'));
    } catch {
      return false;
    }
    if (!isPlainObject(parsed)) return false;
    const settings = isPlainObject(parsed.settings) ? parsed.settings : parsed;
    if (!isPlainObject(settings)) return false;
    if (isPlainObject(settings.botMode) && settings.botMode.enabled === true) return true;
    return settings.botsEnabled === true;
  }

  function botModeEnabled() {
    if (typeof isBotModeEnabled === 'function') {
      try {
        return isBotModeEnabled() === true;
      } catch {
        return false;
      }
    }
    if (typeof isBotModeEnabled === 'boolean') return isBotModeEnabled;
    return readBotModeSettingFile();
  }

  function contextForSession(sessionId, opts = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return null;
    const options = isPlainObject(opts) ? opts : {};
    const sessionsData = readSessionsFile();
    const entry = sessionsData.sessions[sid];
    if (!entry) return null;

    // Bot 模式门控：关闭时不读不写 context-state（也不读记忆文件），保留原指纹
    const enabled = options.botModeEnabled !== undefined && options.botModeEnabled !== null
      ? Boolean(options.botModeEnabled)
      : botModeEnabled();
    if (!enabled) return null;

    const botsData = readBotsFile();
    const bot = botsData.bots.find((item) => item.id === entry.botId);
    if (!bot) return null;

    const dir = botDirPath(bot.id);
    const stamp = options.now !== undefined && options.now !== null && Number.isFinite(Number(options.now))
      ? Number(options.now)
      : clock();
    const soul = readSoulFile(dir);
    if (typeof memoryModule.syncExternalMemory === 'function') memoryModule.syncExternalMemory(dir, {now: stamp});
    const memoryResult = memoryModule.readMemory(dir);
    const memoryRaw = typeof memoryResult === 'string'
      ? memoryResult
      : (typeof memoryResult?.memory === 'string' ? memoryResult.memory : '');

    const topics = [];
    const listed = typeof memoryModule.listTopics === 'function' ? memoryModule.listTopics(dir) : [];
    for (const item of Array.isArray(listed) ? listed : []) {
      if (!item || typeof item.name !== 'string') continue;
      if (item.isArchive === true || item.name === 'archive.md') continue;
      try {
        const read = memoryModule.readTopic(dir, item.name);
        const content = typeof read === 'string' ? read : (typeof read?.content === 'string' ? read.content : '');
        topics.push({name: item.name, content});
      } catch {
        // 文件在列表后消失：忽略该主题
      }
    }

    const state = typeof contextModule.readContextState === 'function'
      ? contextModule.readContextState(dir)
      : {version: 1, sessions: {}};
    const prevCtx = state && isPlainObject(state.sessions) && state.sessions[sid]
      ? state.sessions[sid]
      : null;

    const trigger = options.trigger !== undefined && options.trigger !== null
      ? options.trigger
      : (options.kind === 'voice'
        ? {kind: 'voice', label: '语音'}
        : {kind: 'manual', label: '手动消息'});

    const reminderOpts = {
      soul,
      memoryRaw,
      topics,
      prevCtx,
      forceFull: options.forceFull === true,
      trigger,
      automationPrompt: options.automationPrompt,
      allowWrite: options.allowWrite,
      event: options.event,
      homeSummary: options.homeSummary,
      contextWindowTokens: options.contextWindowTokens,
      now: stamp
    };
    if (typeof memoryModule.versionByHash === 'function') {
      reminderOpts.prevByHash = (hash) => memoryModule.versionByHash(dir, hash);
    }
    // 透传上下文模块支持的其余可选字段（runIn=new 首轮 Home 摘要与 B 档预算等）
    if (options.automation !== undefined) reminderOpts.automation = options.automation;
    if (options.firstTurnNewChat !== undefined) reminderOpts.firstTurnNewChat = options.firstTurnNewChat;
    if (options.firstTurn !== undefined) reminderOpts.firstTurn = options.firstTurn;
    if (options.runIn !== undefined) reminderOpts.runIn = options.runIn;
    if (options.budgetB !== undefined) reminderOpts.budgetB = options.budgetB;
    if (options.mode !== undefined) reminderOpts.mode = options.mode;

    const reminder = contextModule.buildBotReminder(bot, reminderOpts);
    return {
      botId: bot.id,
      bot,
      text: reminder?.text ?? '',
      nextCtx: reminder?.nextCtx ?? null
    };
  }

  function commitContextState(botId, sessionId, nextCtx) {
    const id = normalizeBotId(botId);
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) throw invalid('sessionId 不能为空');
    if (!isPlainObject(nextCtx)) throw invalid('nextCtx 必须是对象');
    const data = readBotsFile();
    if (!data.bots.some((bot) => bot.id === id)) return null;
    const dir = botDirPath(id);
    const state = typeof contextModule.readContextState === 'function'
      ? contextModule.readContextState(dir)
      : {version: 1, sessions: {}};
    const sessions = {...(isPlainObject(state?.sessions) ? state.sessions : {}), [sid]: {...nextCtx}};
    return contextModule.writeContextState(dir, {version: 1, sessions});
  }

  // ---- 会话注解 ----

  function annotateSession(session) {
    if (!isPlainObject(session)) return session;
    const sid = sessionIdOf(session);
    if (!sid) return session;
    const sessionsData = readSessionsFile();
    const entry = sessionsData.sessions[sid];
    if (!entry) return session;
    const botsData = readBotsFile();
    const bot = botsData.bots.find((item) => item.id === entry.botId);
    return {
      ...session,
      botId: entry.botId,
      chatId: entry.chatId,
      botName: bot ? bot.name : ''
    };
  }

  function annotateSessions(list) {
    if (!Array.isArray(list)) return [];
    let sessionsMap = null;
    let botsMap = null;
    const load = () => {
      if (sessionsMap) return;
      sessionsMap = readSessionsFile().sessions;
      botsMap = new Map(readBotsFile().bots.map((bot) => [bot.id, bot]));
    };
    return list.map((session) => {
      if (!isPlainObject(session)) return session;
      const sid = sessionIdOf(session);
      if (!sid) return session;
      load();
      const entry = sessionsMap[sid];
      if (!entry) return session;
      const bot = botsMap.get(entry.botId);
      return {
        ...session,
        botId: entry.botId,
        chatId: entry.chatId,
        botName: bot ? bot.name : ''
      };
    });
  }

  return {
    botDir,
    readSoul,
    soulSummary,
    listBots,
    getBot,
    createBot,
    updateBot,
    deleteBot,
    ensureHome,
    listChats,
    createChat,
    renameChat,
    resetHome,
    findBotBySession,
    sessionIdsForBot,
    forgetSession,
    contextForSession,
    commitContextState,
    annotateSession,
    annotateSessions,
    botModeEnabled
  };
}

export default createBotStore;
