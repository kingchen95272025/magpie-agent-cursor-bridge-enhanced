import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {magpieConfigDirFor} from '../lib/platform.js';
import * as defaultBotMemory from './bot-memory.js';
import * as defaultBotContext from './bot-context.js';
import {nextRun as cronNextRun, normalizeCronExpression} from './bot-cron.js';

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
export const AUTOMATIONS_FILE_NAME = 'automations.json';
export const RUNS_FILE_NAME = 'runs.jsonl';
export const EVENTS_FILE_NAME = 'events.jsonl';
export const CANDIDATES_FILE_NAME = 'memory-candidates.json';

// 记忆整理（二期，设计 §6.1）：Bot 记录字段 memoryTidy 的缺省值与校验规则。
// 默认 on:true（Orca 默认；§11 遗留 #14：若主代理偏好上线默认关闭，只改这一处）。
export const DEFAULT_MEMORY_TIDY = Object.freeze({on: true, every: 'night', at: '03:00'});
export const MEMORY_TIDY_EVERY_VALUES = Object.freeze(['night', 'week']);
export const MEMORY_TIDY_AT_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

// 自动化规则（§3.5）与 runs.jsonl / events.jsonl（§3.6、§3.1）
export const AUTOMATION_ID_PATTERN = /^[a-z0-9-]+$/;
export const AUTOMATION_NAME_MAX = 60;
export const AUTOMATION_PROMPT_MAX = 2000;
export const AUTOMATION_KINDS = Object.freeze(['schedule', 'once', 'event']);
export const AUTOMATION_RUN_IN_VALUES = Object.freeze(['home', 'new']);
export const RUN_SUMMARY_MAX = 200;
export const RUN_STATUSES = Object.freeze(['running', 'completed', 'failed', 'timeout', 'interrupted', 'skipped']);
export const RUN_TERMINAL_STATUSES = Object.freeze(['completed', 'failed', 'timeout', 'interrupted', 'skipped']);
export const RUN_TRIGGERS = Object.freeze(['manual', 'schedule', 'once', 'event', 'voice']);
export const JSONL_MAX_BYTES = 5 * 1024 * 1024;
export const JSONL_KEEP_ROLLED = 3;
const AUTO_TRIGGER_FIELDS = new Set(['schedule', 'once', 'event']);

export const HOME_CHAT_TITLE = 'Home Chat';
export const DEFAULT_CHAT_TITLE = '新 Chat';
export const BOT_ID_PATTERN = /^[a-z0-9-]+$/;
export const BOT_NAME_MAX = 64;
// 默认工作目录（未显式指定 workspace 时）：<home>/.cursor-bridge/bots/<Bot 名 slug>。
export const BOT_WORKSPACE_PARENT_DIR = '.cursor-bridge';
export const BOT_WORKSPACE_SLUG_MAX = 40;
export const WORKSPACE_SOURCE_VALUES = Object.freeze(['default', 'custom']);

export function botWorkspaceRootFor(home = os.homedir()) {
  return path.join(home, BOT_WORKSPACE_PARENT_DIR, BOTS_DIR_NAME);
}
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
  'workspaceSource',
  'initGit',
  'modelId',
  'parameters',
  'codeWork',
  'questions',
  'channels',
  'paused',
  'memoryTidy',
  'memoryAutoCapture',
  'tidyUp',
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

export function ensureDirPrivate(dir) {
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows 上可忽略
  }
}

export function atomicWriteFile(filePath, text) {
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

export function atomicWriteJson(filePath, value) {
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

// memoryTidy 读取归一化（宽容：缺失/非法字段回退默认值）。
export function normalizeMemoryTidySetting(value) {
  const out = {...DEFAULT_MEMORY_TIDY};
  if (!isPlainObject(value)) return out;
  if (typeof value.on === 'boolean') out.on = value.on;
  if (typeof value.every === 'string' && MEMORY_TIDY_EVERY_VALUES.includes(value.every)) out.every = value.every;
  if (typeof value.at === 'string' && MEMORY_TIDY_AT_PATTERN.test(value.at.trim())) out.at = value.at.trim();
  return out;
}

// memoryTidy 写入校验（严格：类型/枚举/时刻非法 → 400 invalid_request）；
// 支持部分字段，与 base（当前值）合并。
function validateMemoryTidyPatch(value, base) {
  if (!isPlainObject(value)) throw invalid('memoryTidy 必须是对象');
  const next = normalizeMemoryTidySetting(base);
  if (Object.hasOwn(value, 'on')) {
    if (typeof value.on !== 'boolean') throw invalid('memoryTidy.on 必须是布尔值');
    next.on = value.on;
  }
  if (Object.hasOwn(value, 'every')) {
    if (typeof value.every !== 'string' || !MEMORY_TIDY_EVERY_VALUES.includes(value.every)) {
      throw invalid('memoryTidy.every 只能是 night 或 week');
    }
    next.every = value.every;
  }
  if (Object.hasOwn(value, 'at')) {
    if (typeof value.at !== 'string' || !MEMORY_TIDY_AT_PATTERN.test(value.at.trim())) {
      throw invalid('memoryTidy.at 需为 HH:MM 格式');
    }
    next.at = value.at.trim();
  }
  return next;
}

// tidyUp 运行状态（服务端维护，写回 bots.json）：last / failureCount / turnedOff / slot
// 为设计字段；lastSuccessAt / lastDay / fp / turnedOffAt / lastSkip 为调度内部字段。
export function normalizeTidyState(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const stamp = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.trunc(Number(value)) : 0);
  const tidy = {
    last: isPlainObject(source.last) ? source.last : null,
    failureCount: Number.isFinite(Number(source.failureCount)) && Number(source.failureCount) > 0
      ? Math.trunc(Number(source.failureCount))
      : 0,
    turnedOff: source.turnedOff === true,
    slot: typeof source.slot === 'string' ? source.slot : '',
    lastSuccessAt: stamp(source.lastSuccessAt),
    lastDay: typeof source.lastDay === 'string' ? source.lastDay : '',
    fp: typeof source.fp === 'string' ? source.fp : '',
    turnedOffAt: stamp(source.turnedOffAt),
    lastSkip: isPlainObject(source.lastSkip)
      ? {at: Number(source.lastSkip.at) || 0, reason: typeof source.lastSkip.reason === 'string' ? source.lastSkip.reason : ''}
      : null
  };
  return tidy;
}

function normalizeBotRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !BOT_ID_PATTERN.test(id)) return null;
  const name = typeof raw.name === 'string' ? raw.name : '';
  const bot = {...raw, id, name};
  bot.glyph = typeof raw.glyph === 'string' && raw.glyph.trim() ? raw.glyph.trim() : deriveGlyph(name);
  bot.tone = TONE_SET.has(raw.tone) ? raw.tone : 'a';
  bot.workspace = typeof raw.workspace === 'string' ? raw.workspace : '';
  // 缺省（旧记录）视为 custom；仅服务端生成默认目录时写 default。
  bot.workspaceSource = raw.workspaceSource === 'default' ? 'default' : 'custom';
  bot.modelId = typeof raw.modelId === 'string' ? raw.modelId : '';
  bot.parameters = Array.isArray(raw.parameters) ? raw.parameters : [];
  bot.codeWork = CODE_WORK_SET.has(raw.codeWork) ? raw.codeWork : 'self';
  bot.questions = QUESTIONS_SET.has(raw.questions) ? raw.questions : 'needs-you';
  bot.channels = Array.isArray(raw.channels) ? raw.channels : [];
  bot.paused = raw.paused === true;
  // 二期字段：记忆整理设置/自动候选开关（默认关闭）与运行状态
  bot.memoryTidy = normalizeMemoryTidySetting(raw.memoryTidy);
  bot.memoryAutoCapture = raw.memoryAutoCapture === true;
  bot.tidyUp = normalizeTidyState(raw.tidyUp);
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
// 自动化规则（automations.json）与 runs.jsonl / events.jsonl
// ---------------------------------------------------------------------------

function normalizeAutomationId(id) {
  const text = typeof id === 'string' ? id.trim() : '';
  if (!text || !AUTOMATION_ID_PATTERN.test(text)) throw invalid('自动化规则 ID 无效');
  return text;
}

function normalizeAutomationName(value) {
  if (typeof value !== 'string') throw invalid('自动化名称必须是字符串');
  const name = value.trim();
  if (!name) throw invalid('自动化名称不能为空');
  if (name.length > AUTOMATION_NAME_MAX) throw invalid(`自动化名称不能超过 ${AUTOMATION_NAME_MAX} 字符`);
  return name;
}

function normalizeAutomationPrompt(value) {
  if (typeof value !== 'string') throw invalid('执行提示词必须是字符串');
  const prompt = value.trim();
  if (!prompt) throw invalid('执行提示词不能为空');
  if (prompt.length > AUTOMATION_PROMPT_MAX) throw invalid(`执行提示词不能超过 ${AUTOMATION_PROMPT_MAX} 字符`);
  return prompt;
}

function normalizeBooleanField(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw invalid(`${field} 必须是布尔值`);
  return value;
}

function normalizeEventFilter(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw invalid('event.trigger.filter 必须是对象');
  const filter = {};
  for (const key of ['repo', 'contains']) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (typeof raw[key] !== 'string') throw invalid(`event.trigger.filter.${key} 必须是字符串`);
    const text = raw[key].trim();
    if (!text) continue;
    if (text.length > 200) throw invalid(`event.trigger.filter.${key} 不能超过 200 字符`);
    filter[key] = text;
  }
  return Object.keys(filter).length ? filter : null;
}

function normalizeAutomationTrigger(kind, raw) {
  if (!isPlainObject(raw)) throw invalid('trigger 必须是对象');
  const triggerKindRaw = raw.kind === undefined || raw.kind === null ? '' : String(raw.kind).trim();
  if (triggerKindRaw && triggerKindRaw !== kind) throw invalid('trigger.kind 与 kind 不一致');
  if (kind === 'schedule') {
    const cronRaw = typeof raw.cron === 'string' ? raw.cron : '';
    let cron;
    try {
      cron = normalizeCronExpression(cronRaw);
    } catch (error) {
      throw invalid(`cron 表达式无效：${error?.message || error}`);
    }
    const tzRaw = raw.timezone === undefined || raw.timezone === null ? 'local' : String(raw.timezone).trim();
    if (tzRaw && tzRaw.toLowerCase() !== 'local') throw invalid('仅支持本机时区（local）');
    return {cron, timezone: 'local'};
  }
  if (kind === 'once') {
    const atRaw = raw.at;
    const at = typeof atRaw === 'number' ? atRaw : Number(atRaw);
    if (!Number.isFinite(at) || !Number.isInteger(at) || at <= 0) {
      throw invalid('once.trigger.at 必须是毫秒时间戳');
    }
    return {at};
  }
  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  if (!source) throw invalid('event.trigger.source 不能为空');
  if (source.length > 40) throw invalid('event.trigger.source 不能超过 40 字符');
  const eventName = typeof raw.event === 'string' ? raw.event.trim() : '';
  if (!eventName) throw invalid('event.trigger.event 不能为空');
  if (eventName.length > 64) throw invalid('event.trigger.event 不能超过 64 字符');
  const trigger = {source, event: eventName};
  const filter = normalizeEventFilter(raw.filter);
  if (filter) trigger.filter = filter;
  return trigger;
}

function computeNextRunAt(kind, trigger, fromMs) {
  if (kind === 'once') return trigger.at;
  if (kind === 'schedule') {
    try {
      return cronNextRun(trigger.cron, fromMs, trigger.timezone || 'local');
    } catch (error) {
      throw invalid(`cron 表达式无效：${error?.message || error}`);
    }
  }
  return null;
}

function normalizeAutomationRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const botId = typeof raw.botId === 'string' ? raw.botId.trim() : '';
  if (!id || !AUTOMATION_ID_PATTERN.test(id) || !botId || !BOT_ID_PATTERN.test(botId)) return null;
  const kind = raw.kind;
  if (!AUTOMATION_KINDS.includes(kind)) return null;
  let name;
  let prompt;
  let trigger;
  try {
    name = normalizeAutomationName(raw.name);
    prompt = normalizeAutomationPrompt(raw.prompt);
    trigger = normalizeAutomationTrigger(kind, raw.trigger);
  } catch {
    return null;
  }
  const runIn = AUTOMATION_RUN_IN_VALUES.includes(raw.runIn) ? raw.runIn : 'home';
  const active = raw.active !== false;
  const allowWrite = raw.allowWrite === true;
  const nextRunAtRaw = raw.nextRunAt;
  const nextRunAt = typeof nextRunAtRaw === 'number' && Number.isFinite(nextRunAtRaw) ? nextRunAtRaw : null;
  const lastRunAtRaw = raw.lastRunAt;
  const lastRunAt = typeof lastRunAtRaw === 'number' && Number.isFinite(lastRunAtRaw) ? lastRunAtRaw : null;
  const lastRunId = typeof raw.lastRunId === 'string' && raw.lastRunId.trim() ? raw.lastRunId.trim() : null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
  return {
    id,
    botId,
    name,
    active,
    kind,
    trigger,
    prompt,
    runIn,
    allowWrite,
    nextRunAt,
    lastRunAt,
    lastRunId,
    createdAt,
    updatedAt
  };
}

// 折叠 runs.jsonl：同一 runId 后写事件覆盖前写字段（started 给基础字段，finished 补终态）；
// 只有 started 的 run 状态为 running；只有 finished 的 run（如 skipped）也可折叠。
export function foldRuns(events) {
  const map = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!isPlainObject(event)) continue;
    const runId = typeof event.runId === 'string' ? event.runId.trim() : '';
    if (!runId) continue;
    const current = map.get(runId) || {runId, status: 'running'};
    const next = {...current};
    for (const [key, value] of Object.entries(event)) {
      if (key === 'event' || value === undefined) continue;
      next[key] = value;
    }
    if (event.event === 'finished') {
      next.status = typeof event.status === 'string' && event.status ? event.status : next.status;
    }
    map.set(runId, next);
  }
  return [...map.values()];
}

// summary 最长 200 字：压缩空白后截断（不带省略号，保证 ≤ 上限）。
export function clipRunSummary(value, max = RUN_SUMMARY_MAX) {
  const limit = Math.max(0, Math.floor(Number(max) || 0));
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text || limit <= 0) return '';
  return text.length > limit ? text.slice(0, limit) : text;
}

function runSortAt(run) {
  const finished = Number(run?.finishedAt);
  if (Number.isFinite(finished) && finished > 0) return finished;
  const started = Number(run?.startedAt);
  return Number.isFinite(started) ? started : 0;
}

function compareRunsNewestFirst(a, b) {
  const diff = runSortAt(b) - runSortAt(a);
  if (diff !== 0) return diff;
  return String(b.runId).localeCompare(String(a.runId));
}

// ---------------------------------------------------------------------------
// createBotStore
// ---------------------------------------------------------------------------

export function createBotStore({
  configDir,
  workspaceRoot,
  control,
  now = () => Date.now(),
  isBotModeEnabled,
  botMemory = defaultBotMemory,
  botContext = defaultBotContext,
  jsonlMaxBytes,
  jsonlKeepRolled
} = {}) {
  const rootDir = typeof configDir === 'string' && configDir.trim()
    ? path.resolve(configDir.trim())
    : path.resolve(magpieConfigDirFor(os.homedir()));
  const botsRootDir = path.join(rootDir, BOTS_DIR_NAME);
  // Bot 默认工作目录根（与 configDir 下的 Bot 私有数据目录 bots/<id>/ 独立）；
  // 执行服务传入 <home>/.cursor-bridge/bots，测试可注入临时目录。
  const defaultWorkspaceRoot = typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? path.resolve(workspaceRoot.trim())
    : path.resolve(botWorkspaceRootFor(os.homedir()));
  const botsFile = path.join(rootDir, BOTS_FILE_NAME);
  const sessionsFile = path.join(rootDir, BOT_SESSIONS_FILE_NAME);
  const automationsFile = path.join(rootDir, AUTOMATIONS_FILE_NAME);
  const runsFile = path.join(rootDir, RUNS_FILE_NAME);
  const eventsFile = path.join(rootDir, EVENTS_FILE_NAME);
  const uiSettingsFile = path.join(rootDir, UI_SETTINGS_FILE_NAME);
  const memoryModule = botMemory || defaultBotMemory;
  const contextModule = botContext || defaultBotContext;
  const jsonlLimitBytes = Number.isFinite(Number(jsonlMaxBytes)) && Number(jsonlMaxBytes) > 0
    ? Math.trunc(Number(jsonlMaxBytes))
    : JSONL_MAX_BYTES;
  const jsonlRolledKeep = Number.isFinite(Number(jsonlKeepRolled)) && Number(jsonlKeepRolled) >= 0
    ? Math.trunc(Number(jsonlKeepRolled))
    : JSONL_KEEP_ROLLED;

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

  // ---- automations.json（§3.5）----

  function writeAutomationsFile(automations) {
    atomicWriteJson(automationsFile, {version: 1, automations});
  }

  function readAutomationsFile() {
    const loaded = readJsonIfExists(automationsFile);
    const raw = loaded.value;
    let repaired = false;
    if (isPlainObject(raw)) {
      const version = Number(raw.version);
      if (!(Number.isFinite(version) && version > 0)) repaired = loaded.exists;
    }
    const automations = isPlainObject(raw) && Array.isArray(raw.automations)
      ? raw.automations.map(normalizeAutomationRecord).filter(Boolean)
      : [];
    const data = {version: 1, automations};
    if (repaired) {
      try {
        writeAutomationsFile(automations);
      } catch {
        // 回写失败不影响读取（下次写入会补齐）
      }
    }
    return data;
  }

  function listAutomations(filter = {}) {
    const opts = isPlainObject(filter) ? filter : {};
    const botId = typeof opts.botId === 'string' && opts.botId.trim() ? normalizeBotId(opts.botId) : '';
    const automationId = typeof opts.automationId === 'string' && opts.automationId.trim()
      ? normalizeAutomationId(opts.automationId)
      : '';
    return readAutomationsFile().automations.filter((item) => {
      if (botId && item.botId !== botId) return false;
      if (automationId && item.id !== automationId) return false;
      if (opts.kind && item.kind !== opts.kind) return false;
      return true;
    });
  }

  function getAutomation(ruleId) {
    const id = normalizeAutomationId(ruleId);
    const found = readAutomationsFile().automations.find((item) => item.id === id);
    if (!found) throw new BotStoreError(404, 'automation_not_found', '自动化规则不存在');
    return found;
  }

  function createAutomation(botId, input) {
    const bot = getBot(botId);
    if (!isPlainObject(input)) throw invalid('请求体必须是对象');
    const name = normalizeAutomationName(input.name);
    const kindRaw = input.kind !== undefined
      ? input.kind
      : (isPlainObject(input.trigger) ? input.trigger.kind : undefined);
    const kind = typeof kindRaw === 'string' ? kindRaw.trim() : '';
    if (!AUTOMATION_KINDS.includes(kind)) throw invalid('kind 必须是 schedule / once / event');
    const trigger = normalizeAutomationTrigger(kind, input.trigger);
    const prompt = normalizeAutomationPrompt(input.prompt);
    const runInRaw = input.runIn === undefined || input.runIn === null || input.runIn === ''
      ? 'home'
      : String(input.runIn).trim();
    if (!AUTOMATION_RUN_IN_VALUES.includes(runInRaw)) throw invalid('runIn 必须是 home / new');
    const allowWrite = normalizeBooleanField(input.allowWrite, false, 'allowWrite');
    const active = normalizeBooleanField(input.active, true, 'active');
    const stamp = clock();
    if (kind === 'once' && trigger.at <= stamp) throw invalid('一次性触发时间必须在未来');
    const nextRunAt = computeNextRunAt(kind, trigger, stamp);
    const data = readAutomationsFile();
    let id = `a-${randomUUID()}`;
    while (data.automations.some((item) => item.id === id)) id = `a-${randomUUID()}`;
    const automation = {
      id,
      botId: bot.id,
      name,
      active,
      kind,
      trigger,
      prompt,
      runIn: runInRaw,
      allowWrite,
      nextRunAt,
      lastRunAt: null,
      lastRunId: null,
      createdAt: stamp,
      updatedAt: stamp
    };
    data.automations.push(automation);
    writeAutomationsFile(data.automations);
    return automation;
  }

  function updateAutomation(ruleId, patch) {
    const id = normalizeAutomationId(ruleId);
    if (!isPlainObject(patch)) throw invalid('请求体必须是对象');
    const data = readAutomationsFile();
    const index = data.automations.findIndex((item) => item.id === id);
    if (index < 0) throw new BotStoreError(404, 'automation_not_found', '自动化规则不存在');
    const current = data.automations[index];
    const next = {...current};
    const stamp = clock();
    let triggerChanged = false;
    let activeToggleOn = false;

    if (Object.hasOwn(patch, 'name')) next.name = normalizeAutomationName(patch.name);
    if (Object.hasOwn(patch, 'prompt')) next.prompt = normalizeAutomationPrompt(patch.prompt);
    if (Object.hasOwn(patch, 'runIn')) {
      const runIn = patch.runIn === null || patch.runIn === undefined ? '' : String(patch.runIn).trim();
      if (!AUTOMATION_RUN_IN_VALUES.includes(runIn)) throw invalid('runIn 必须是 home / new');
      next.runIn = runIn;
    }
    if (Object.hasOwn(patch, 'allowWrite')) next.allowWrite = normalizeBooleanField(patch.allowWrite, false, 'allowWrite');
    if (Object.hasOwn(patch, 'active')) {
      const active = normalizeBooleanField(patch.active, current.active, 'active');
      if (active === true && current.active === false) activeToggleOn = true;
      next.active = active;
    }
    if (Object.hasOwn(patch, 'kind') || Object.hasOwn(patch, 'trigger')) {
      const kindRaw = Object.hasOwn(patch, 'kind') ? patch.kind : current.kind;
      const nextKind = typeof kindRaw === 'string' ? kindRaw.trim() : '';
      if (!AUTOMATION_KINDS.includes(nextKind)) throw invalid('kind 必须是 schedule / once / event');
      if (!Object.hasOwn(patch, 'trigger')) {
        if (nextKind !== current.kind) throw invalid('修改 kind 时必须同时提供 trigger');
      } else {
        const trigger = normalizeAutomationTrigger(nextKind, patch.trigger);
        if (nextKind === 'once') {
          const previousAt = current.kind === 'once' ? current.trigger.at : null;
          if (trigger.at !== previousAt && trigger.at <= stamp) throw invalid('一次性触发时间必须在未来');
        }
        next.kind = nextKind;
        next.trigger = trigger;
        triggerChanged = true;
      }
    }
    // 改 trigger，或 active 由 false→true：从当前时间重算 nextRunAt（不补跑）
    if (triggerChanged || activeToggleOn) {
      if (next.kind === 'once') next.nextRunAt = next.trigger.at;
      else if (next.kind === 'schedule') next.nextRunAt = computeNextRunAt('schedule', next.trigger, stamp);
      else next.nextRunAt = null;
    }
    next.updatedAt = stamp;
    data.automations[index] = next;
    writeAutomationsFile(data.automations);
    return next;
  }

  // 调度器 / runner 内部状态写回（nextRunAt / active / lastRunAt / lastRunId），
  // 不做 trigger 校验与 nextRunAt 重算；规则已被删除时返回 null。
  function setAutomationState(ruleId, patch) {
    const id = normalizeAutomationId(ruleId);
    if (!isPlainObject(patch)) throw invalid('patch 必须是对象');
    const data = readAutomationsFile();
    const index = data.automations.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const next = {...data.automations[index]};
    if (Object.hasOwn(patch, 'nextRunAt')) {
      if (patch.nextRunAt === null || patch.nextRunAt === undefined) next.nextRunAt = null;
      else if (Number.isFinite(Number(patch.nextRunAt))) next.nextRunAt = Number(patch.nextRunAt);
      else throw invalid('nextRunAt 必须是毫秒时间戳或 null');
    }
    if (Object.hasOwn(patch, 'active')) {
      if (typeof patch.active !== 'boolean') throw invalid('active 必须是布尔值');
      next.active = patch.active;
    }
    if (Object.hasOwn(patch, 'lastRunAt')) {
      if (patch.lastRunAt === null || patch.lastRunAt === undefined) next.lastRunAt = null;
      else if (Number.isFinite(Number(patch.lastRunAt))) next.lastRunAt = Number(patch.lastRunAt);
      else throw invalid('lastRunAt 必须是毫秒时间戳或 null');
    }
    if (Object.hasOwn(patch, 'lastRunId')) {
      next.lastRunId = typeof patch.lastRunId === 'string' && patch.lastRunId.trim() ? patch.lastRunId.trim() : null;
    }
    data.automations[index] = next;
    writeAutomationsFile(data.automations);
    return next;
  }

  function deleteAutomation(ruleId) {
    const id = normalizeAutomationId(ruleId);
    const data = readAutomationsFile();
    const index = data.automations.findIndex((item) => item.id === id);
    if (index < 0) throw new BotStoreError(404, 'automation_not_found', '自动化规则不存在');
    const [removed] = data.automations.splice(index, 1);
    writeAutomationsFile(data.automations);
    return removed;
  }

  function deleteAutomationsForBot(botId) {
    const id = normalizeBotId(botId);
    const data = readAutomationsFile();
    const remaining = data.automations.filter((item) => item.botId !== id);
    const removed = data.automations.length - remaining.length;
    if (removed > 0) writeAutomationsFile(remaining);
    return removed;
  }

  function automationsCount(botId) {
    const id = normalizeBotId(botId);
    return readAutomationsFile().automations.filter((item) => item.botId === id).length;
  }

  // ---- runs.jsonl / events.jsonl（append-only，单文件 5MB 滚动保留 3 个）----

  function jsonlPathsOldestFirst(filePath) {
    const parsed = path.parse(filePath);
    const names = [];
    for (let i = jsonlRolledKeep; i >= 1; i -= 1) {
      names.push(path.join(parsed.dir, `${parsed.name}.${i}${parsed.ext}`));
    }
    names.push(filePath);
    return names;
  }

  function rotateJsonl(filePath) {
    const parsed = path.parse(filePath);
    const rolledPath = (i) => path.join(parsed.dir, `${parsed.name}.${i}${parsed.ext}`);
    const keep = jsonlRolledKeep;
    if (keep <= 0) {
      try {
        fs.rmSync(filePath, {force: true});
      } catch {
        // 忽略
      }
      return;
    }
    try {
      fs.rmSync(rolledPath(keep), {force: true});
    } catch {
      // 忽略
    }
    for (let i = keep - 1; i >= 1; i -= 1) {
      try {
        fs.renameSync(rolledPath(i), rolledPath(i + 1));
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    try {
      fs.renameSync(filePath, rolledPath(1));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  function appendJsonl(filePath, record) {
    ensureDirPrivate(path.dirname(filePath));
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    let size = 0;
    try {
      size = fs.statSync(filePath).size;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    if (size > 0 && size + bytes > jsonlLimitBytes) rotateJsonl(filePath);
    const fd = fs.openSync(filePath, 'a', 0o600);
    try {
      fs.writeFileSync(fd, line, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows 上可忽略
    }
  }

  function readJsonlLines(filePath) {
    let raw;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return [];
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
      throw error;
    }
    const out = [];
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        const parsed = JSON.parse(text);
        if (isPlainObject(parsed)) out.push(parsed);
      } catch {
        // 损坏行跳过
      }
    }
    return out;
  }

  function readAllJsonl(filePath) {
    const out = [];
    for (const file of jsonlPathsOldestFirst(filePath)) out.push(...readJsonlLines(file));
    return out;
  }

  function appendRunEvent(event) {
    if (!isPlainObject(event)) throw invalid('run 事件必须是对象');
    const record = {...event};
    const kind = record.event === 'started' || record.event === 'finished' ? record.event : '';
    if (!kind) throw invalid('run 事件 event 必须为 started 或 finished');
    record.event = kind;
    const runId = typeof record.runId === 'string' ? record.runId.trim() : '';
    if (!runId) throw invalid('run 事件缺少 runId');
    record.runId = runId;
    if (kind === 'finished') {
      record.summary = clipRunSummary(record.summary);
      if (!Number.isFinite(Number(record.finishedAt))) record.finishedAt = clock();
      else record.finishedAt = Number(record.finishedAt);
      if (record.error !== undefined) record.error = String(record.error ?? '').slice(0, 500);
    } else if (!Number.isFinite(Number(record.startedAt))) {
      record.startedAt = clock();
    } else {
      record.startedAt = Number(record.startedAt);
    }
    appendJsonl(runsFile, record);
    return record;
  }

  function appendWakeEvent(event) {
    if (!isPlainObject(event)) throw invalid('唤醒事件必须是对象');
    const record = {...event};
    record.eventId = typeof record.eventId === 'string' && record.eventId.trim()
      ? record.eventId.trim()
      : `e-${randomUUID()}`;
    record.kind = typeof record.kind === 'string' && record.kind.trim() ? record.kind.trim() : 'wake';
    record.at = Number.isFinite(Number(record.at)) ? Number(record.at) : clock();
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
    const botId = typeof record.botId === 'string' ? record.botId.trim() : '';
    if (!sessionId && !botId) throw invalid('唤醒事件缺少 sessionId / botId');
    if (sessionId) record.sessionId = sessionId;
    if (botId) record.botId = botId;
    record.trigger = typeof record.trigger === 'string' ? record.trigger.trim() : '';
    record.label = typeof record.label === 'string' ? record.label.trim() : '';
    appendJsonl(eventsFile, record);
    return record;
  }

  // 折叠读取 runs.jsonl（新→旧）；支持 botId / automationId / runId / since（终态 finishedAt）/
  // before（分页：sortAt < before）/ limit。
  function readRuns(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const botId = typeof opts.botId === 'string' && opts.botId.trim() ? opts.botId.trim() : '';
    const automationId = typeof opts.automationId === 'string' && opts.automationId.trim() ? opts.automationId.trim() : '';
    const runIdFilter = typeof opts.runId === 'string' && opts.runId.trim() ? opts.runId.trim() : '';
    const since = opts.since !== undefined && opts.since !== null && opts.since !== '' && Number.isFinite(Number(opts.since))
      ? Number(opts.since)
      : null;
    const before = opts.before !== undefined && opts.before !== null && opts.before !== '' && Number.isFinite(Number(opts.before))
      ? Number(opts.before)
      : null;
    const limitRaw = Number(opts.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.trunc(limitRaw)) : 20;
    let runs = foldRuns(readAllJsonl(runsFile));
    runs = runs.filter((run) => {
      if (botId && run.botId !== botId) return false;
      if (automationId && run.automationId !== automationId) return false;
      if (runIdFilter && run.runId !== runIdFilter) return false;
      if (since !== null) {
        const finishedAt = Number(run.finishedAt);
        if (!run.status || run.status === 'running' || !Number.isFinite(finishedAt) || finishedAt <= since) return false;
      }
      if (before !== null && !(runSortAt(run) < before)) return false;
      return true;
    });
    runs.sort(compareRunsNewestFirst);
    return runs.slice(0, limit);
  }

  function findRun(runId) {
    const id = typeof runId === 'string' ? runId.trim() : '';
    if (!id) return null;
    return readRuns({runId: id, limit: 1})[0] || null;
  }

  // 尾部扫描 events.jsonl（新→旧凑够 limit 后反转为旧→新）；支持 sessionId / botId / since（at > since）。
  function readEvents(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const sessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : '';
    const botId = typeof opts.botId === 'string' && opts.botId.trim() ? opts.botId.trim() : '';
    const since = opts.since !== undefined && opts.since !== null && opts.since !== '' && Number.isFinite(Number(opts.since))
      ? Number(opts.since)
      : null;
    const limitRaw = Number(opts.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(2000, Math.trunc(limitRaw)) : 500;
    const filesNewestFirst = [...jsonlPathsOldestFirst(eventsFile)].reverse();
    const collected = [];
    for (const file of filesNewestFirst) {
      if (collected.length >= limit) break;
      const lines = readJsonlLines(file);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const event = lines[i];
        if (sessionId && event.sessionId !== sessionId) continue;
        if (botId && event.botId !== botId) continue;
        if (since !== null) {
          const at = Number(event.at);
          if (!Number.isFinite(at) || at <= since) continue;
        }
        collected.push(event);
        if (collected.length >= limit) break;
      }
    }
    collected.reverse();
    return collected;
  }

  // 启动恢复：把只有 started 没有 finished 的遗留 running run 补写 finished:interrupted(startup)。
  function recoverInterruptedRuns(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const stamp = Number.isFinite(Number(opts.now)) ? Number(opts.now) : clock();
    const skip = new Set();
    if (opts.skipRunIds && typeof opts.skipRunIds[Symbol.iterator] === 'function') {
      for (const id of opts.skipRunIds) {
        if (typeof id === 'string' && id.trim()) skip.add(id.trim());
      }
    }
    const runs = foldRuns(readAllJsonl(runsFile));
    const runIds = [];
    for (const run of runs) {
      if (run.status !== 'running') continue;
      if (skip.has(run.runId)) continue;
      appendRunEvent({
        event: 'finished',
        runId: run.runId,
        status: 'interrupted',
        reason: 'startup',
        finishedAt: stamp,
        summary: '',
        error: ''
      });
      runIds.push(run.runId);
    }
    return {recovered: runIds.length, runIds};
  }

  // 每日限额口径（§7.2）：只计 executed 的自动 run（trigger ∈ schedule/once/event 且非 skipped）。
  function countExecutedAutoRunsSince(botId, sinceMs) {
    const id = normalizeBotId(botId);
    const since = Number(sinceMs);
    if (!Number.isFinite(since)) return 0;
    let count = 0;
    for (const run of foldRuns(readAllJsonl(runsFile))) {
      if (run.botId !== id) continue;
      if (!AUTO_TRIGGER_FIELDS.has(run.trigger)) continue;
      if (run.status === 'skipped') continue;
      const startedAt = Number(run.startedAt);
      const at = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : (Number(run.finishedAt) || 0);
      if (at >= since) count += 1;
    }
    return count;
  }

  // 事件规则限频计数（10 分钟内非 skipped 的自动 run 数）；派发入口在 M4，
  // runner 用其做 rule-limit 门控（手动「立即运行」不计）。
  function countRuleRunsSince(automationId, sinceMs) {
    const id = typeof automationId === 'string' ? automationId.trim() : '';
    const since = Number(sinceMs);
    if (!id || !Number.isFinite(since)) return 0;
    let count = 0;
    for (const run of foldRuns(readAllJsonl(runsFile))) {
      if (run.automationId !== id) continue;
      if (!AUTO_TRIGGER_FIELDS.has(run.trigger)) continue;
      if (run.status === 'skipped') continue;
      const startedAt = Number(run.startedAt);
      const at = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : (Number(run.finishedAt) || 0);
      if (at >= since) count += 1;
    }
    return count;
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

  // 服务端写回 tidy-up 运行状态（不视为用户编辑：不改 updatedAt）。
  // updater(bot) 返回 {tidyUp?: object, memoryTidy?: object}（按当前记录合并写回）。
  function updateBotTidyState(id, updater) {
    const botId = normalizeBotId(id);
    const data = readBotsFile();
    const index = data.bots.findIndex((bot) => bot.id === botId);
    if (index < 0) throw notFound();
    const current = data.bots[index];
    const outcome = typeof updater === 'function' ? updater(current) : updater;
    if (!isPlainObject(outcome)) return current;
    const next = {...current};
    if (isPlainObject(outcome.tidyUp)) {
      next.tidyUp = normalizeTidyState({...normalizeTidyState(current.tidyUp), ...outcome.tidyUp});
    }
    if (isPlainObject(outcome.memoryTidy)) {
      next.memoryTidy = normalizeMemoryTidySetting({...normalizeMemoryTidySetting(current.memoryTidy), ...outcome.memoryTidy});
    }
    data.bots[index] = next;
    writeBotsFile(data.bots, data.updatedAt || clock());
    return next;
  }

  // 候选记忆存储（bots/<id>/memory-candidates.json，0600 原子写）。
  function candidatesFilePath(botId) {
    return path.join(botDirPath(normalizeBotId(botId)), CANDIDATES_FILE_NAME);
  }

  function readMemoryCandidates(id) {
    const botId = normalizeBotId(id);
    const loaded = readJsonIfExists(candidatesFilePath(botId));
    const raw = loaded.value;
    const candidates = isPlainObject(raw) && Array.isArray(raw.candidates)
      ? raw.candidates.filter((item) => isPlainObject(item) && typeof item.id === 'string' && typeof item.text === 'string')
      : [];
    const updatedAt = isPlainObject(raw) && Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0;
    return {version: 1, updatedAt, candidates};
  }

  function writeMemoryCandidates(id, data = {}) {
    const botId = normalizeBotId(id);
    const candidates = Array.isArray(data?.candidates)
      ? data.candidates.filter((item) => isPlainObject(item) && typeof item.id === 'string' && typeof item.text === 'string')
      : [];
    const updatedAt = Number.isFinite(Number(data?.updatedAt)) ? Number(data.updatedAt) : clock();
    const payload = {version: 1, updatedAt, candidates};
    atomicWriteJson(candidatesFilePath(botId), payload);
    return payload;
  }

  // ---- 默认工作目录（未显式指定 workspace 时）----

  // Bot 名称 → 子目录名：保留 Unicode 字母/数字（含中文），空白/符号折叠为 '-'，
  // 去掉首尾 '-'，按字符（码点）截断 ≤40；空/全非法回退 bot-<id前8>。
  function workspaceSlugFor(name, id) {
    let slug = '';
    let pendingDash = false;
    for (const ch of String(name ?? '')) {
      if (/[\p{L}\p{N}]/u.test(ch)) {
        if (pendingDash && slug) slug += '-';
        pendingDash = false;
        slug += ch;
      } else {
        pendingDash = true;
      }
    }
    const trimmed = Array.from(slug).slice(0, BOT_WORKSPACE_SLUG_MAX).join('').replace(/^-+|-+$/g, '');
    return trimmed || `bot-${String(id || '').slice(0, 8)}`;
  }

  // 在默认根下创建独立子目录（0755）：与已有目录 / bots.json 现有 workspace 冲突
  // （大小写不敏感）时依次追加 -2、-3…，并保证总长 ≤40；返回 realpath。
  function createDefaultWorkspace(name, id, existingWorkspaces = []) {
    let root = defaultWorkspaceRoot;
    let rootCreated = false;
    try {
      try { rootCreated = !fs.existsSync(root); } catch { rootCreated = false; }
      fs.mkdirSync(root, {recursive: true, mode: 0o755});
      root = fs.realpathSync(root);
    } catch (error) {
      throw new BotStoreError(500, 'workspace_create_failed', `创建默认工作目录失败：${error?.message || error}`);
    }
    if (rootCreated) {
      try { fs.chmodSync(root, 0o755); } catch { /* Windows 忽略 */ }
    }
    const takenNames = new Set();
    try {
      for (const entry of fs.readdirSync(root)) takenNames.add(entry.toLowerCase());
    } catch { /* 目录读取失败按空处理，交给 mkdir 兜底 */ }
    const takenPaths = new Set();
    for (const item of existingWorkspaces) {
      const raw = typeof item === 'string' ? item.trim() : '';
      if (!raw) continue;
      let real = raw;
      try { real = fs.realpathSync(raw); } catch { real = path.resolve(raw); }
      takenPaths.add(real.toLowerCase());
    }
    const taken = (candidate) => takenNames.has(candidate.toLowerCase())
      || takenPaths.has(path.join(root, candidate).toLowerCase());
    const base = workspaceSlugFor(name, id);
    let candidate = '';
    for (let n = 1; n <= 1000; n += 1) {
      const suffix = n === 1 ? '' : `-${n}`;
      const room = Math.max(1, BOT_WORKSPACE_SLUG_MAX - suffix.length);
      let stem = Array.from(base).slice(0, room).join('').replace(/-+$/g, '');
      if (!stem) stem = base;
      const next = `${stem}${suffix}`;
      if (!taken(next)) {
        candidate = next;
        break;
      }
    }
    if (!candidate) throw new BotStoreError(500, 'workspace_create_failed', '无法生成默认工作目录名称');
    const dir = path.join(root, candidate);
    try {
      fs.mkdirSync(dir, {mode: 0o755});
      try { fs.chmodSync(dir, 0o755); } catch { /* Windows 忽略 */ }
    } catch (error) {
      throw new BotStoreError(500, 'workspace_create_failed', `创建默认工作目录失败：${error?.message || error}`);
    }
    try { return fs.realpathSync(dir); } catch { return dir; }
  }

  function createBot(input) {
    if (!isPlainObject(input)) throw invalid('请求体必须是对象');
    const name = normalizeName(input.name);
    const soul = normalizeSoul(input.soul === undefined || input.soul === null ? '' : input.soul);
    // workspace 缺省/空 → 服务端生成默认目录；显式传入 → 保持原校验（绝对路径/存在/目录）
    const workspaceEmpty = input.workspace === undefined || input.workspace === null
      || (typeof input.workspace === 'string' && !input.workspace.trim());
    const explicitWorkspace = workspaceEmpty ? '' : normalizeWorkspace(input.workspace);
    const codeWork = normalizeEnum(input.codeWork, CODE_WORK_SET, 'self', 'codeWork');
    const questions = normalizeEnum(input.questions, QUESTIONS_SET, 'needs-you', 'questions');
    const tone = normalizeEnum(input.tone, TONE_SET, 'a', 'tone');
    const glyph = normalizeGlyph(input.glyph, name);
    const modelId = normalizeOptionalString(input.modelId, 'modelId');
    const parameters = normalizeParameters(input.parameters);
    const channels = normalizeChannels(input.channels);
    const memoryTidy = input.memoryTidy === undefined || input.memoryTidy === null
      ? {...DEFAULT_MEMORY_TIDY}
      : validateMemoryTidyPatch(input.memoryTidy, DEFAULT_MEMORY_TIDY);
    let memoryAutoCapture = false;
    if (input.memoryAutoCapture !== undefined && input.memoryAutoCapture !== null) {
      if (typeof input.memoryAutoCapture !== 'boolean') throw invalid('memoryAutoCapture 必须是布尔值');
      memoryAutoCapture = input.memoryAutoCapture;
    }

    const extras = {};
    for (const [key, value] of Object.entries(input)) {
      if (RESERVED_BOT_FIELDS.has(key)) continue;
      extras[key] = value;
    }

    const data = readBotsFile();
    let id = randomUUID();
    while (data.bots.some((bot) => bot.id === id)) id = randomUUID();
    // 默认目录按 Bot 名生成（创建后固定，改名不搬目录）；冲突检测覆盖根下已有目录与现有 Bot workspace
    const workspaceSource = explicitWorkspace ? 'custom' : 'default';
    const workspace = explicitWorkspace
      || createDefaultWorkspace(name, id, data.bots.map((bot) => bot.workspace));
    const stamp = clock();
    const bot = {
      ...extras,
      id,
      name,
      glyph,
      tone,
      workspace,
      workspaceSource,
      modelId,
      parameters,
      codeWork,
      questions,
      channels,
      paused: false,
      memoryTidy,
      memoryAutoCapture,
      tidyUp: normalizeTidyState(null),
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
    if (Object.hasOwn(patch, 'workspace')) {
      next.workspace = normalizeWorkspace(patch.workspace);
      // 显式改 workspace 一律视为自定义目录（只改其它字段时保持原 workspaceSource）
      next.workspaceSource = 'custom';
    }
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
    if (Object.hasOwn(patch, 'memoryTidy')) {
      next.memoryTidy = validateMemoryTidyPatch(patch.memoryTidy, next.memoryTidy);
      // 自动关闭（连续失败 10 次）后由用户重新开启：清 turnedOff 与失败计数（不自动恢复）
      if (next.memoryTidy.on === true && next.tidyUp?.turnedOff === true) {
        next.tidyUp = normalizeTidyState({...normalizeTidyState(next.tidyUp), turnedOff: false, failureCount: 0, turnedOffAt: 0});
      }
    }
    if (Object.hasOwn(patch, 'memoryAutoCapture')) {
      if (typeof patch.memoryAutoCapture !== 'boolean') throw invalid('memoryAutoCapture 必须是布尔值');
      next.memoryAutoCapture = patch.memoryAutoCapture;
    }

    // 未知字段透传保留；tidyUp 为服务端运行状态（不接受客户端写入）；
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
    // 级联删除该 Bot 的自动化规则（runs / events 历史保留）
    const removedAutomations = deleteAutomationsForBot(botId);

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
      removedAutomations,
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

  // 当前 home 映射（不 ensure-home、不建会话）；无映射或失效返回空串。
  function homeSessionId(id) {
    const botId = normalizeBotId(id);
    const file = readSessionsFile();
    const sid = typeof file.home[botId] === 'string' ? file.home[botId] : '';
    if (!sid) return '';
    const entry = file.sessions[sid];
    if (!entry || entry.botId !== botId || entry.isOldHome === true) return '';
    return sid;
  }

  // 自动化唤醒成功后记录会话最近唤醒时间（listChats 的 lastActivityAt 使用）。
  function markSessionWake(sessionId, at = clock()) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return false;
    const stamp = Number.isFinite(Number(at)) ? Number(at) : clock();
    const file = readSessionsFile();
    const entry = file.sessions[sid];
    if (!entry) return false;
    file.sessions[sid] = {...entry, lastWakeAt: stamp};
    writeSessionsFile(file);
    return true;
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
    if (options.automationName !== undefined) reminderOpts.automationName = options.automationName;
    if (options.triggerKind !== undefined) reminderOpts.triggerKind = options.triggerKind;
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
    updateBotTidyState,
    readMemoryCandidates,
    writeMemoryCandidates,
    ensureHome,
    listChats,
    createChat,
    renameChat,
    resetHome,
    findBotBySession,
    sessionIdsForBot,
    homeSessionId,
    markSessionWake,
    forgetSession,
    contextForSession,
    commitContextState,
    annotateSession,
    annotateSessions,
    botModeEnabled,
    // automations.json（§3.5）
    listAutomations,
    getAutomation,
    createAutomation,
    updateAutomation,
    setAutomationState,
    deleteAutomation,
    deleteAutomationsForBot,
    automationsCount,
    // runs.jsonl / events.jsonl（§3.6）
    appendRunEvent,
    appendWakeEvent,
    readRuns,
    findRun,
    readEvents,
    recoverInterruptedRuns,
    countExecutedAutoRunsSince,
    countRuleRunsSince
  };
}

export default createBotStore;
