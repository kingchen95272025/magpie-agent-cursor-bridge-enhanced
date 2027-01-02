import * as defaultBotMemory from './bot-memory.js';
import {BotMemoryError} from './bot-memory.js';
import {
  BOT_BRIEF_MAX_CHARS,
  BOT_REASON_MAX_CHARS,
  BOT_SOUL_MAX_CHARS,
  MEMORY_SUGGESTIONS_MAX,
  MEMORY_SUGGESTION_EXCERPTS_MAX,
  MEMORY_SUGGESTION_EXCERPTS_TOTAL_MAX_CHARS,
  MEMORY_SUGGESTION_EXCERPT_MAX_CHARS,
  MEMORY_SUGGESTION_INPUT_MEMORY_MAX_CHARS,
  MEMORY_SUGGESTION_TEXT_MAX_CHARS
} from '../lib/ai-assist.js';

// Bot 模式 AI 协助业务模块（M1）：入参校验、输入拼装、模型结果的服务端二次校验
// 与错误码映射。设计文档：docs/bot-mode/bot-memory-context-design.md §7.4（ai/memories v2）
// 与 §7（错误码）、docs/bot-mode/bot-mode-e2e-design.md §4.3（AI 协助接口）。
//
// 模型调用一律委托给 lib/ai-assist.js 的 5 个具名方法：
//   generateBot / rewriteSoul / suggestMemories / generateAutomation / polishPrompt
// 本模块只负责边界：
//   - 入参校验（brief / prompt 1–2000、SOUL 非空且 ≤4000 等）；
//   - ai/memories v2 外发确认（confirmed === true，先于任何读取/模型调用）；
//   - 输入裁剪（SOUL ≤4000、MEMORY 注入窗口 ≤200 行/≤6000 字符、会话摘录 ≤5 条×1500/总 ≤6000）；
//   - 输出权威过滤（与现有 MEMORY/SOUL 去重、密钥剔除、空文本剔除、≤5 条）；
//   - 错误统一映射（BotAiError / BotMemoryError / store / ai-assist / AbortError）。

export const BOT_AI_CONFIRM_REQUIRED_MESSAGE = '调用前需确认会将 SOUL、MEMORY 与最近 Bot 会话摘要发送给模型';

const MEMORY_WINDOW_LINES = 200;
const MEMORY_WINDOW_CHARS = MEMORY_SUGGESTION_INPUT_MEMORY_MAX_CHARS;
const CHAT_LIMIT_MIN = 1;
const CHAT_LIMIT_MAX = 5;
const CHAT_LIMIT_DEFAULT = 5;
const SUGGESTION_SOURCE_CHAT_ID_MAX = 80;
const SUGGESTION_SOURCE_TITLE_MAX = 120;
const BOT_CHOICE_ID_MAX = 80;
const BOT_CHOICE_NAME_MAX = 60;
const BOT_CHOICES_MAX = 50;

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const LIST_MARKER_RE = /^[-*]\s+(.*)$/;
const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:\s*[–—]\s*|[：:\-]\s*|\s+[：:\-](?:\s+|$)|\s+)(.*)$/;
const SOURCE_SUFFIX = ' · from: ';

// 错误码 → HTTP 状态兜底表：仅当错误对象缺少合法 status/statusCode 时使用
// （ai-assist 错误通常自带 statusCode；store/BotMemoryError 自带 status）。
const ERROR_STATUS_BY_CODE = Object.freeze({
  invalid_request: 400,
  invalid_topic_name: 400,
  bot_not_found: 404,
  memory_entry_not_found: 404,
  topic_not_found: 404,
  history_not_found: 404,
  chat_not_found: 404,
  not_found: 404,
  confirm_required: 409,
  empty_input: 409,
  bot_busy: 409,
  memory_conflict: 409,
  memory_duplicate: 409,
  memory_full: 409,
  memory_secret_detected: 409,
  memory_topic_full: 409,
  memory_topic_limit: 409,
  undo_stale: 409,
  undo_superseded: 409,
  undo_not_possible: 409,
  tidy_running: 409,
  conflict: 409,
  rate_limited: 429,
  too_many_requests: 429,
  aborted: 499,
  ai_invalid: 502,
  ai_failed: 502,
  empty_response: 502,
  model_unavailable: 502,
  model_error: 502,
  not_connected: 503,
  model_timeout: 504,
  internal_error: 500
});

export class BotAiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BotAiError';
    this.status = status;
    // 与 ai-assist 的 statusCode 约定保持兼容（路由若复用 sendAiRouteError 也能透传状态）。
    this.statusCode = status;
    this.code = code;
  }
}

function invalidRequest(message) {
  return new BotAiError(400, 'invalid_request', message);
}

function clipText(text, max) {
  const value = String(text ?? '');
  if (!Number.isFinite(max) || max <= 0 || value.length <= max) return value;
  return value.slice(0, Math.floor(max));
}

// 单行文本清洗：换行/制表符折叠为空格、去控制字符、折叠空白、去首尾空白、按上限截断。
function cleanSingleLine(value, max = 0) {
  let text = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (max > 0 && text.length > max) text = clipText(text, max).trimEnd();
  return text;
}

function requireBrief(value, emptyMessage) {
  if (typeof value !== 'string') throw invalidRequest(emptyMessage);
  const brief = value.trim();
  if (!brief) throw invalidRequest(emptyMessage);
  if (brief.length > BOT_BRIEF_MAX_CHARS) {
    throw invalidRequest(`描述过长（最多 ${BOT_BRIEF_MAX_CHARS} 字符）`);
  }
  return brief;
}

function requirePrompt(value) {
  if (typeof value !== 'string') throw invalidRequest('请输入要润色的提示词');
  const prompt = value.trim();
  if (!prompt) throw invalidRequest('请输入要润色的提示词');
  if (prompt.length > BOT_BRIEF_MAX_CHARS) {
    throw invalidRequest(`提示词过长（最多 ${BOT_BRIEF_MAX_CHARS} 字符）`);
  }
  return prompt;
}

// store.readSoul(id) 预期返回字符串；同时兼容 {soul} 形态（T5 口径待最终对齐）。
function extractSoulText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.soul === 'string') return value.soul;
  return '';
}

function clipSoul(value) {
  const text = extractSoulText(value).trim();
  if (!text) return '';
  return text.length > BOT_SOUL_MAX_CHARS ? clipText(text, BOT_SOUL_MAX_CHARS).trimEnd() : text;
}

function validYmd(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1];
}

function normalizeSuggestionDate(value) {
  if (typeof value !== 'string') return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!validYmd(year, month, day)) return '';
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function normalizeAt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function clampChatLimit(value) {
  let number = NaN;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value);
  if (!Number.isFinite(number)) return CHAT_LIMIT_DEFAULT;
  return Math.min(CHAT_LIMIT_MAX, Math.max(CHAT_LIMIT_MIN, Math.trunc(number)));
}

// 与 bot-memory 的 splitRawLines 保持一致（CRLF 归一、去掉末尾空行），
// 以便用 parseMemory(entries[].line) 回切原始事实行。
function splitRawLines(raw) {
  const text = String(raw ?? '');
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// MEMORY 注入窗口（A 档）：只取事实条目行（不含固定头/空行），≤200 行 且 ≤6000 字符。
// 无事实条目时返回 ''（固定头不算可发送内容，保证 empty_input 可触发）。
function buildMemoryWindow(memoryRaw, entries) {
  const rawLines = splitRawLines(memoryRaw);
  const candidateLines = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const lineNo = Number.isInteger(entry.line) ? entry.line : 0;
    let line = lineNo >= 1 && lineNo <= rawLines.length ? rawLines[lineNo - 1] : '';
    if (!line) {
      const text = typeof entry.text === 'string' ? entry.text.trim() : '';
      if (!text) continue;
      const date = normalizeSuggestionDate(entry.date);
      const source = typeof entry.source === 'string' ? entry.source.trim() : '';
      line = `- ${date ? `${date}：` : ''}${text}${source ? `${SOURCE_SUFFIX}${source}` : ''}`;
    }
    const trimmed = line.trim();
    if (trimmed) candidateLines.push(trimmed);
  }
  const kept = [];
  let used = 0;
  for (const line of candidateLines) {
    if (kept.length >= MEMORY_WINDOW_LINES) break;
    if (used >= MEMORY_WINDOW_CHARS) break;
    const sep = kept.length ? 1 : 0;
    const room = MEMORY_WINDOW_CHARS - used - sep;
    if (room <= 0) break;
    const clipped = line.length > room ? clipText(line, room).trimEnd() : line;
    if (!clipped) continue;
    kept.push(clipped);
    used += sep + clipped.length;
  }
  return kept.join('\n');
}

function cleanExcerptText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
}

// 会话摘录规范化：最多 5 条、每条 ≤1500 字符、按换行拼接后的文本总长 ≤6000 字符。
// 逐项保留 {text, chatId?, title?, at?}；空文本/非法项跳过；超出总量的末条按剩余额度截断。
function normalizeExcerpts(rawExcerpts) {
  if (!Array.isArray(rawExcerpts)) return [];
  const out = [];
  let used = 0;
  for (const raw of rawExcerpts) {
    if (out.length >= MEMORY_SUGGESTION_EXCERPTS_MAX) break;
    if (used >= MEMORY_SUGGESTION_EXCERPTS_TOTAL_MAX_CHARS) break;
    let rawText = '';
    let chatId = '';
    let title = '';
    let at = null;
    if (typeof raw === 'string') {
      rawText = raw;
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const candidate = raw.text ?? raw.excerpt ?? raw.transcript ?? raw.content ?? '';
      rawText = typeof candidate === 'string' ? candidate : '';
      chatId = typeof raw.chatId === 'string' ? cleanSingleLine(raw.chatId, SUGGESTION_SOURCE_CHAT_ID_MAX) : '';
      title = typeof raw.title === 'string' ? cleanSingleLine(raw.title, SUGGESTION_SOURCE_TITLE_MAX) : '';
      at = normalizeAt(raw.at);
    } else {
      continue;
    }
    let text = cleanExcerptText(rawText);
    if (!text) continue;
    const sep = out.length ? 1 : 0;
    const room = Math.min(
      MEMORY_SUGGESTION_EXCERPT_MAX_CHARS,
      MEMORY_SUGGESTION_EXCERPTS_TOTAL_MAX_CHARS - used - sep
    );
    if (room <= 0) break;
    if (text.length > room) text = clipText(text, room).trimEnd();
    if (!text) continue;
    const item = {text};
    if (chatId) item.chatId = chatId;
    if (title) item.title = title;
    if (at != null) item.at = at;
    out.push(item);
    used += sep + text.length;
  }
  return out;
}

function normalizeBotChoices(bots) {
  const out = [];
  const seen = new Set();
  for (const item of (Array.isArray(bots) ? bots : []).slice(0, BOT_CHOICES_MAX)) {
    let id = '';
    let name = '';
    if (typeof item === 'string') {
      id = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      id = typeof item.id === 'string' ? item.id.trim() : '';
      name = typeof item.name === 'string' ? item.name.trim() : '';
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: clipText(id, BOT_CHOICE_ID_MAX),
      name: clipText(name, BOT_CHOICE_NAME_MAX)
    });
  }
  return out;
}

// ai-assist.generateBot 直接返回 draft 对象，generateAutomation 返回 {draft}；
// 两种形态都兼容（若外层带 draft 对象则解包），非对象一律视为 ai_invalid。
function unwrapDraft(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const inner = result.draft;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
  return result;
}

// 建议正文：折叠单行、去控制字符、剥离列表标记/日期前缀/来源后缀；同时回收日期前缀。
function cleanSuggestionText(rawText) {
  const line = cleanSingleLine(rawText);
  let text = line;
  const list = LIST_MARKER_RE.exec(text);
  if (list) text = list[1].trim();
  let derivedDate = '';
  const dateMatch = DATE_PREFIX_RE.exec(text);
  if (dateMatch) {
    const date = normalizeSuggestionDate(dateMatch[1]);
    if (date) {
      derivedDate = date;
      text = dateMatch[2].trim();
    }
  }
  const suffix = text.lastIndexOf(SOURCE_SUFFIX);
  if (suffix > 0) text = text.slice(0, suffix).trim();
  return {
    text: clipText(text, MEMORY_SUGGESTION_TEXT_MAX_CHARS).trimEnd(),
    date: derivedDate
  };
}

function normalizeSuggestionSource(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const chatId = typeof value.chatId === 'string'
    ? cleanSingleLine(value.chatId, SUGGESTION_SOURCE_CHAT_ID_MAX)
    : '';
  const title = typeof value.title === 'string'
    ? cleanSingleLine(value.title, SUGGESTION_SOURCE_TITLE_MAX)
    : '';
  const at = normalizeAt(value.at);
  if (!chatId && !title && at == null) return null;
  return {chatId, title, at};
}

function normalizeSubstring(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

// 服务端权威过滤：不依赖 ai-assist 已做的清洗（测试替身/未来变更都可绕过）。
function filterSuggestions(rawSuggestions, {memoryEntries, soul, botMemory}) {
  const memoryKeys = new Set();
  for (const entry of Array.isArray(memoryEntries) ? memoryEntries : []) {
    const text = typeof entry?.text === 'string' ? entry.text : '';
    const key = botMemory.normalizeFactText(text);
    if (key) memoryKeys.add(key);
  }
  const soulNorm = normalizeSubstring(soul);
  const seen = new Set();
  const accepted = [];
  for (const raw of Array.isArray(rawSuggestions) ? rawSuggestions : []) {
    if (accepted.length >= MEMORY_SUGGESTIONS_MAX) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const cleaned = cleanSuggestionText(typeof raw.text === 'string' ? raw.text : '');
    const text = cleaned.text;
    if (!text) continue;
    if (botMemory.scanSecretLine(text)) continue;
    const key = botMemory.normalizeFactText(text);
    if (!key) continue;
    if (memoryKeys.has(key) || seen.has(key)) continue;
    if (key.length >= 2 && soulNorm && soulNorm.includes(key)) continue;
    const date = normalizeSuggestionDate(raw.date) || cleaned.date || '';
    const source = normalizeSuggestionSource(raw.source);
    const suggestion = {text, date, source};
    const reason = cleanSingleLine(typeof raw.reason === 'string' ? raw.reason : '', BOT_REASON_MAX_CHARS);
    if (reason) suggestion.reason = reason;
    seen.add(key);
    accepted.push(suggestion);
  }
  return accepted;
}

function normalizeHttpStatus(value) {
  const status = Number(value);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 0;
}

function defaultCodeForStatus(status) {
  if (status === 429) return 'rate_limited';
  if (status === 499) return 'aborted';
  if (status === 400 || status === 422) return 'invalid_request';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status >= 500) return 'internal_error';
  return 'request_failed';
}

function errorMessageOf(error, fallback = '请求失败') {
  if (typeof error === 'string') return error || fallback;
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message;
  return fallback;
}

// 统一错误映射：返回 {status, code, message}。
// - BotAiError / BotMemoryError：按自身 status/code/message；
// - AbortError（或 code=aborted/ABORT_ERR）：499 aborted '已取消'；
// - 带合法 status/statusCode 的结构化错误（store / ai-assist）：保留 status 与 code；
// - 仅带已知 code 的错误：按 ERROR_STATUS_BY_CODE 兜底；
// - 其余未知错误：500 internal_error（不透传内部 message）。
export function toHttpError(error) {
  if (error instanceof BotAiError) {
    return {
      status: normalizeHttpStatus(error.status) || 500,
      code: typeof error.code === 'string' && error.code ? error.code : 'internal_error',
      message: errorMessageOf(error)
    };
  }
  const name = typeof error?.name === 'string' ? error.name : '';
  const rawCode = typeof error?.code === 'string' ? error.code.trim() : '';
  if (name === 'AbortError' || rawCode === 'aborted' || rawCode === 'ABORT_ERR') {
    return {status: 499, code: 'aborted', message: '已取消'};
  }
  if (error instanceof BotMemoryError) {
    const status = normalizeHttpStatus(error.status) || ERROR_STATUS_BY_CODE[rawCode] || 500;
    return {status, code: rawCode || 'internal_error', message: errorMessageOf(error)};
  }
  const status = normalizeHttpStatus(error?.statusCode) || normalizeHttpStatus(error?.status);
  if (status) {
    return {
      status,
      code: rawCode || defaultCodeForStatus(status),
      message: errorMessageOf(error)
    };
  }
  if (rawCode && ERROR_STATUS_BY_CODE[rawCode]) {
    return {status: ERROR_STATUS_BY_CODE[rawCode], code: rawCode, message: errorMessageOf(error)};
  }
  return {status: 500, code: 'internal_error', message: '服务器内部错误'};
}

export function createBotAi({
  aiAssist,
  store,
  botMemory = defaultBotMemory,
  readBotChatExcerpts = null,
  // now 预留给时间相关规则；当前无此类规则（date 非法置空，由前端显示今天）。
  now = () => Date.now()
} = {}) {
  const memory = botMemory || defaultBotMemory;
  void now;

  async function loadExcerpts(botId, chatLimit) {
    if (typeof readBotChatExcerpts !== 'function') return [];
    try {
      const value = await readBotChatExcerpts(botId, chatLimit);
      return Array.isArray(value) ? value : [];
    } catch {
      // 会话摘录属于增强输入：读取失败降级为空（不阻断 AI 整理）。
      return [];
    }
  }

  // AI 生成 Bot 草稿：只发送用户输入的 brief（与可选模板列表），无需外发确认。
  async function generate(input = {}) {
    const {brief, templates} = input && typeof input === 'object' ? input : {};
    const briefText = requireBrief(brief, '请先描述你想让 Bot 做什么');
    const result = await aiAssist.generateBot({brief: briefText, templates: templates ?? null});
    const draft = unwrapDraft(result);
    if (!draft) {
      throw new BotAiError(502, 'ai_invalid', 'AI 返回的 Bot 配置不完整，请重试');
    }
    return {draft};
  }

  // AI 改写 SOUL：传 botId 时以 store.readSoul(botId) 为准（bot 不存在由 store 抛 404），
  // 否则使用传入 soul（非空且 ≤4000，超长按 400 拒绝）。
  async function rewriteSoul(input = {}) {
    const {botId, soul, brief, mode, custom} = input && typeof input === 'object' ? input : {};
    let botIdValue = '';
    if (botId != null && botId !== '') {
      if (typeof botId !== 'string') throw invalidRequest('botId 格式无效');
      botIdValue = botId.trim();
    }
    let soulText = '';
    if (botIdValue) {
      const stored = await store.readSoul(botIdValue);
      soulText = clipSoul(stored);
      if (!soulText) throw invalidRequest('缺少要改写的 SOUL');
    } else {
      if (typeof soul !== 'string') throw invalidRequest('缺少要改写的 SOUL');
      const trimmed = soul.trim();
      if (!trimmed) throw invalidRequest('缺少要改写的 SOUL');
      if (trimmed.length > BOT_SOUL_MAX_CHARS) {
        throw invalidRequest(`SOUL 过长（最多 ${BOT_SOUL_MAX_CHARS} 字符）`);
      }
      soulText = trimmed;
    }
    const result = await aiAssist.rewriteSoul({
      soul: soulText,
      brief: typeof brief === 'string' ? brief.trim() : '',
      mode: typeof mode === 'string' ? mode.trim() : '',
      custom: typeof custom === 'string' ? custom.trim() : ''
    });
    const nextSoulRaw = typeof result === 'string' ? result : result?.soul;
    const nextSoul = typeof nextSoulRaw === 'string' ? nextSoulRaw.trim() : '';
    if (!nextSoul) throw new BotAiError(502, 'ai_invalid', 'AI 返回的 SOUL 为空，请重试');
    return {soul: clipText(nextSoul, BOT_SOUL_MAX_CHARS).trimEnd()};
  }

  // AI 记忆建议 v2：必须 confirmed === true；输入 = SOUL（≤4000）+ MEMORY 注入窗口
  // （≤200 行/≤6000 字符）+ 现算最近会话摘录（≤5 条×1500/总 ≤6000）；输出服务端权威过滤。
  async function suggestMemories(input = {}) {
    const {botId, confirmed, chatLimit} = input && typeof input === 'object' ? input : {};
    if (confirmed !== true) {
      throw new BotAiError(409, 'confirm_required', BOT_AI_CONFIRM_REQUIRED_MESSAGE);
    }
    if (typeof botId !== 'string' || !botId.trim()) {
      throw invalidRequest('缺少 botId');
    }
    const id = botId.trim();
    const limit = clampChatLimit(chatLimit);
    const bot = await store.getBot(id);
    if (!bot) throw new BotAiError(404, 'bot_not_found', 'Bot 不存在');
    const soul = clipSoul(await store.readSoul(id));
    const botDir = await store.botDir(id);
    const memoryResult = await memory.readMemory(botDir);
    const memoryRaw = typeof memoryResult?.memory === 'string' ? memoryResult.memory : '';
    const parsedMemory = memory.parseMemory(memoryRaw);
    const memoryEntries = Array.isArray(parsedMemory?.entries) ? parsedMemory.entries : [];
    const memoryWindow = buildMemoryWindow(memoryRaw, memoryEntries);
    const rawExcerpts = await loadExcerpts(id, limit);
    const excerpts = normalizeExcerpts(rawExcerpts);
    if (!soul && !memoryWindow && excerpts.length === 0) {
      throw new BotAiError(409, 'empty_input', '没有可发送给模型的内容');
    }
    const result = await aiAssist.suggestMemories({soul, memory: memoryWindow, excerpts});
    const rawSuggestions = Array.isArray(result) ? result : result?.suggestions;
    if (!Array.isArray(rawSuggestions)) {
      throw new BotAiError(502, 'ai_invalid', 'AI 返回的记忆建议格式无效，请重试');
    }
    const suggestions = filterSuggestions(rawSuggestions, {memoryEntries, soul, botMemory: memory});
    return {suggestions};
  }

  // 自动化规则解析：只发送 brief（1–2000）与可用 Bot 列表（id/name）；bots 缺省取 store.listBots()。
  async function generateAutomation(input = {}) {
    const {brief, bots} = input && typeof input === 'object' ? input : {};
    const briefText = requireBrief(brief, '请先描述自动化需求');
    let botChoices;
    if (bots == null) {
      const list = await store.listBots();
      botChoices = normalizeBotChoices(Array.isArray(list) ? list : []);
    } else {
      if (!Array.isArray(bots)) throw invalidRequest('bots 格式无效');
      botChoices = normalizeBotChoices(bots);
    }
    const result = await aiAssist.generateAutomation({brief: briefText, bots: botChoices});
    const draft = unwrapDraft(result);
    if (!draft) {
      throw new BotAiError(502, 'ai_invalid', 'AI 返回的自动化草稿不完整，请重试');
    }
    return {draft};
  }

  // 提示词润色：prompt 1–2000；返回 {prompt}（≤2000）。
  async function polishPrompt(input = {}) {
    const {prompt} = input && typeof input === 'object' ? input : {};
    const promptText = requirePrompt(prompt);
    const result = await aiAssist.polishPrompt({prompt: promptText});
    const polishedRaw = typeof result === 'string' ? result : result?.prompt;
    const polished = typeof polishedRaw === 'string' ? polishedRaw.trim() : '';
    if (!polished) throw new BotAiError(502, 'ai_invalid', 'AI 返回的提示词为空，请重试');
    return {prompt: clipText(polished, BOT_BRIEF_MAX_CHARS).trimEnd()};
  }

  return {
    generate,
    rewriteSoul,
    suggestMemories,
    generateAutomation,
    polishPrompt,
    toHttpError
  };
}
