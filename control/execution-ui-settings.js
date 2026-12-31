import fs from 'node:fs';
import path from 'node:path';
import {atomic} from '../lib/settings.js';

// Server-side persistence for the standalone 远程控制 page preferences:
// project layout (groups / pinned projects / pinned sessions / collapse and
// expand state), theme, sidebar visibility & width, jump-button position,
// composer fold state, new-session prefs and per-conversation run modes.
// Every browser keeps a localStorage copy as a fast first-paint cache, but the
// file here is the source of truth so multiple devices stay in sync.
//
// Stored beside the other bridge state as <config>/execution-ui-settings.json.
// Writes are per key (no whole-document overwrite between devices), deduplicated
// against the current value, and validated/normalized before they land on disk.

export const EXECUTION_UI_SETTINGS_FILE = 'execution-ui-settings.json';
export const EXECUTION_UI_SETTING_KEYS = Object.freeze([
  'layout', 'theme', 'sidebar', 'sidebarWidth', 'jumpPosition', 'composerCollapsed', 'newSession', 'conversationModes', 'fontSize', 'zoom', 'conversationDensity', 'voiceButtons', 'homeSections', 'promptTemplates', 'favorites'
]);
// 快捷短语 / 提示词模板：{id, name, text, pinned}，最多 50 条；置顶最多 5 条
// （置顶的在输入框上方显示为快捷按钮）。单条正文最多 2000 字符。
export const EXECUTION_UI_PROMPT_TEMPLATE_LIMIT = 50;
export const EXECUTION_UI_PROMPT_PIN_LIMIT = 5;
const PROMPT_TEMPLATE_NAME_MAX = 40;
const PROMPT_TEMPLATE_TEXT_MAX = 2000;
// 收藏消息（跨会话收藏夹）：{conversationId, stepId, kind, snippet, title, createdAt}，
// 按 conversationId + stepId 去重，最多 200 条；摘录最多 200 字符。
export const EXECUTION_UI_FAVORITE_LIMIT = 200;
const FAVORITE_SNIPPET_MAX = 200;
// 首页快捷区块：上次会话 / 活跃会话（运行中 + 24 小时内更新）各自可开关，
// 活跃会话默认展示 3 个，可配置 1–10 个，超出部分由「更多」展开。
export const EXECUTION_UI_HOME_ACTIVE_COUNT_RANGE = Object.freeze({min: 1, max: 10, fallback: 3});
export const EXECUTION_UI_MODES = Object.freeze(['agent', 'plan', 'debug', 'multitask', 'ask']);
// 会话详情「对话密度」：精简只留单行摘要，平衡为默认折叠（可展开），详细全部展开。
export const EXECUTION_UI_DENSITIES = Object.freeze(['compact', 'balanced', 'detailed']);
// 远程控制页显示缩放：字体大小与缩放比例都是「整体界面缩放」，两者相乘生效。
// 存整数百分比，按 5% 步进归一，范围以外钳制、非数字拒绝。
export const EXECUTION_UI_FONT_SIZE_RANGE = Object.freeze({min: 80, max: 160, step: 5, fallback: 100});
export const EXECUTION_UI_ZOOM_RANGE = Object.freeze({min: 50, max: 200, step: 5, fallback: 100});
const SETTING_JSON_LIMIT = 128 * 1024;

function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, cap) {
  return typeof value === 'string' ? value.trim().slice(0, cap) : '';
}

function cleanStringList(value, maxItems, maxLength) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || text.length > maxLength || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function boundedNumber(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.min(max, Math.max(min, number));
}

function percentSetting(value, range, label) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') throw invalid(`${label}无效`);
  const number = Number(value);
  if (!Number.isFinite(number)) throw invalid(`${label}无效`);
  const clamped = Math.min(range.max, Math.max(range.min, number));
  return Math.round(clamped / range.step) * range.step;
}

export function normalizeExecutionUiLayout(raw) {
  const layout = {
    version: 1,
    groups: [],
    assignments: {},
    pinned: [],
    orders: {},
    pinnedSessions: {},
    sessionNames: {},
    sessionOriginalTitles: {},
    expandedPinnedSessions: [],
    expandedSessionSubagents: [],
    collapsedProjects: [],
    collapsedGroups: [],
    projectNotes: {}
  };
  if (!isPlainObject(raw)) return layout;
  if (Array.isArray(raw.groups)) {
    const seen = new Set();
    for (const group of raw.groups.slice(0, 100)) {
      const id = cleanText(group?.id, 64);
      const name = cleanText(group?.name, 60);
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      const entry = {id, name};
      // 项目组说明与约束：多行文本，空的省略字段，保持旧数据形状不变
      const note = cleanText(group?.note, 1000);
      const constraints = cleanText(group?.constraints, 1000);
      if (note) entry.note = note;
      if (constraints) entry.constraints = constraints;
      layout.groups.push(entry);
    }
  }
  // 项目说明（按项目 key 即工作区绝对路径存）：仅保留非空文本，最多 200 项、每项 500 字
  if (isPlainObject(raw.projectNotes)) {
    let count = 0;
    for (const [key, value] of Object.entries(raw.projectNotes)) {
      if (count >= 200) break;
      const cleanKey = String(key ?? '').trim().slice(0, 500);
      const note = cleanText(value, 500);
      if (!cleanKey || !note) continue;
      layout.projectNotes[cleanKey] = note;
      count += 1;
    }
  }
  if (isPlainObject(raw.assignments)) {
    let count = 0;
    for (const [key, value] of Object.entries(raw.assignments)) {
      if (count >= 300) break;
      if (typeof value !== 'string' || !layout.groups.some((group) => group.id === value)) continue;
      const cleanKey = String(key).slice(0, 500);
      if (!cleanKey) continue;
      layout.assignments[cleanKey] = value;
      count += 1;
    }
  }
  layout.pinned = cleanStringList(raw.pinned, 200, 500);
  if (isPlainObject(raw.orders)) {
    let containers = 0;
    for (const [key, list] of Object.entries(raw.orders)) {
      if (containers >= 200 || !Array.isArray(list)) continue;
      const cleanKey = String(key).slice(0, 100);
      if (!cleanKey) continue;
      layout.orders[cleanKey] = cleanStringList(list, 300, 200);
      containers += 1;
    }
  }
  if (isPlainObject(raw.pinnedSessions)) {
    let count = 0;
    for (const [id, value] of Object.entries(raw.pinnedSessions)) {
      if (count >= 300 || !isPlainObject(value)) continue;
      const cleanId = String(id).slice(0, 200);
      const projectKey = cleanText(value.projectKey, 500);
      if (!cleanId || !projectKey) continue;
      layout.pinnedSessions[cleanId] = {
        id: cleanId,
        projectKey,
        projectName: cleanText(value.projectName, 200),
        title: cleanText(value.title, 500),
        updatedAt: Number(value.updatedAt) || 0,
        status: cleanText(value.status, 32),
        running: Boolean(value.running)
      };
      count += 1;
    }
  }
  if (isPlainObject(raw.sessionNames)) {
    let count = 0;
    for (const [id, name] of Object.entries(raw.sessionNames)) {
      if (count >= 500) break;
      const cleanId = String(id || '').trim().slice(0, 200);
      const label = cleanText(name, 100);
      if (!cleanId || !label) continue;
      layout.sessionNames[cleanId] = label;
      count += 1;
    }
  }
  // Cursor 侧的原始会话标题快照（首次从远端改名时记录）：清除远端别名时
  // 用它回写，恢复 Cursor 原本的标题。允许空串，表示当时 Cursor 没有自定义标题。
  if (isPlainObject(raw.sessionOriginalTitles)) {
    let count = 0;
    for (const [id, title] of Object.entries(raw.sessionOriginalTitles)) {
      if (count >= 500) break;
      const cleanId = String(id || '').trim().slice(0, 200);
      if (!cleanId || typeof title !== 'string') continue;
      layout.sessionOriginalTitles[cleanId] = title.replace(/\s+/g, ' ').trim().slice(0, 200);
      count += 1;
    }
  }
  layout.collapsedProjects = cleanStringList(raw.collapsedProjects, 300, 500);
  const groupIds = new Set(layout.groups.map((group) => group.id));
  layout.collapsedGroups = cleanStringList(raw.collapsedGroups, 100, 64).filter((id) => groupIds.has(id));
  layout.expandedPinnedSessions = cleanStringList(raw.expandedPinnedSessions, 200, 500);
  layout.expandedSessionSubagents = cleanStringList(raw.expandedSessionSubagents, 200, 200);
  return layout;
}

function normalizeNewSession(raw) {
  if (!isPlainObject(raw)) throw invalid('新建会话偏好无效');
  const parameters = {};
  if (isPlainObject(raw.parameters)) {
    let count = 0;
    for (const [key, value] of Object.entries(raw.parameters)) {
      if (count >= 100) break;
      const name = cleanText(key, 64);
      const text = typeof value === 'string' ? value.slice(0, 200) : '';
      if (!name || !text) continue;
      parameters[name] = text;
      count += 1;
    }
  }
  return {
    mode: EXECUTION_UI_MODES.includes(raw.mode) ? raw.mode : 'agent',
    model: cleanText(raw.model, 200),
    workspace: cleanText(raw.workspace, 1000),
    parameters
  };
}

function normalizeConversationModes(raw) {
  if (!isPlainObject(raw)) throw invalid('会话模式偏好无效');
  const out = {};
  let count = 0;
  for (const [id, mode] of Object.entries(raw)) {
    if (count >= 500) break;
    const conversationId = String(id).slice(0, 160);
    if (!conversationId || !EXECUTION_UI_MODES.includes(mode)) continue;
    out[conversationId] = mode;
    count += 1;
  }
  return out;
}

// 语音按钮显示开关：麦克风（Voice Input）与波形（Voice Chat）两个按钮各自独立，
// 默认都不显示；缺省或非布尔值按 false 处理，未知字段丢弃。
export function normalizeExecutionUiVoiceButtons(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {input: source.input === true, chat: source.chat === true};
}

// 首页快捷区块设置：缺省显示两个区块、活跃会话显示 3 个；数量按 1–10
// 取整钳制，非数字回退默认值，未知字段丢弃。
export function normalizeExecutionUiHomeSections(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const rawCount = source.activeCount;
  const numeric = typeof rawCount === 'number' || (typeof rawCount === 'string' && rawCount.trim() !== '')
    ? Number(rawCount)
    : NaN;
  const range = EXECUTION_UI_HOME_ACTIVE_COUNT_RANGE;
  const activeCount = Number.isFinite(numeric)
    ? Math.min(range.max, Math.max(range.min, Math.floor(numeric)))
    : range.fallback;
  return {
    showLast: source.showLast !== false,
    showActive: source.showActive !== false,
    activeCount
  };
}

// 快捷短语 / 提示词模板：缺省或非数组按空表；无名称时用正文首行兜底，
// 重复 id 去重，置顶超出上限的按未置顶处理。
export function normalizeExecutionUiPromptTemplates(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  let pinnedCount = 0;
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (out.length >= EXECUTION_UI_PROMPT_TEMPLATE_LIMIT) break;
    const id = cleanText(String(item.id ?? ''), 64);
    const text = typeof item.text === 'string' ? item.text.trim().slice(0, PROMPT_TEMPLATE_TEXT_MAX) : '';
    if (!id || !text || seen.has(id)) continue;
    seen.add(id);
    let name = cleanText(String(item.name ?? '').replace(/\s+/g, ' '), PROMPT_TEMPLATE_NAME_MAX);
    if (!name) name = text.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, PROMPT_TEMPLATE_NAME_MAX);
    let pinned = item.pinned === true;
    if (pinned && pinnedCount >= EXECUTION_UI_PROMPT_PIN_LIMIT) pinned = false;
    if (pinned) pinnedCount += 1;
    out.push({id, name, text, pinned});
  }
  return out;
}

// 收藏消息：kind 仅 user / round（只收藏消息文本，不收藏工具输出）；
// 缺 snippet 的条目丢弃（由前端传摘录）。
export function normalizeExecutionUiFavorites(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (out.length >= EXECUTION_UI_FAVORITE_LIMIT) break;
    const conversationId = cleanText(String(item.conversationId ?? ''), 160);
    const stepId = cleanText(String(item.stepId ?? ''), 200);
    const kind = item.kind === 'user' ? 'user' : (item.kind === 'round' ? 'round' : '');
    const snippet = cleanText(item.snippet, FAVORITE_SNIPPET_MAX);
    if (!conversationId || !stepId || !kind || !snippet) continue;
    const key = `${conversationId}\u0000${stepId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const createdAt = Number(item.createdAt);
    out.push({
      conversationId,
      stepId,
      kind,
      snippet,
      title: cleanText(String(item.title ?? '').replace(/\s+/g, ' '), 100),
      createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.floor(createdAt) : 0
    });
  }
  return out;
}

// Validate + normalize one setting value. Throws an Error with statusCode 400
// for unknown keys or malformed payloads; callers (migrate) may skip invalid
// entries instead.
export function sanitizeExecutionUiSetting(key, value) {
  if (!EXECUTION_UI_SETTING_KEYS.includes(key)) throw invalid(`未知设置项：${key || '（空）'}`);
  if (JSON.stringify(value ?? null).length > SETTING_JSON_LIMIT) throw invalid('设置内容过大');
  switch (key) {
    case 'layout':
      return normalizeExecutionUiLayout(value);
    case 'theme': {
      const theme = String(value ?? '').trim();
      if (theme !== 'dark' && theme !== 'light') throw invalid('主题取值无效');
      return theme;
    }
    case 'sidebar':
      return Boolean(value);
    case 'sidebarWidth': {
      const width = boundedNumber(value, 200, 800);
      if (width === null) throw invalid('侧栏宽度无效');
      return Math.round(width);
    }
    case 'jumpPosition': {
      if (value === null) return null;
      if (!isPlainObject(value)) throw invalid('跳转按钮位置无效');
      const left = boundedNumber(value.left, -100000, 100000);
      const top = boundedNumber(value.top, -100000, 100000);
      if (left === null || top === null) throw invalid('跳转按钮位置无效');
      return {left: Math.round(left), top: Math.round(top)};
    }
    case 'composerCollapsed':
      return Boolean(value);
    case 'newSession':
      return normalizeNewSession(value);
    case 'conversationModes':
      return normalizeConversationModes(value);
    case 'fontSize':
      return percentSetting(value, EXECUTION_UI_FONT_SIZE_RANGE, '字体大小');
    case 'zoom':
      return percentSetting(value, EXECUTION_UI_ZOOM_RANGE, '缩放比例');
    case 'conversationDensity': {
      if (typeof value !== 'string' || !EXECUTION_UI_DENSITIES.includes(value)) throw invalid('对话密度取值无效');
      return value;
    }
    case 'voiceButtons':
      return normalizeExecutionUiVoiceButtons(value);
    case 'homeSections':
      return normalizeExecutionUiHomeSections(value);
    case 'promptTemplates':
      return normalizeExecutionUiPromptTemplates(value);
    case 'favorites':
      return normalizeExecutionUiFavorites(value);
    default:
      throw invalid(`未知设置项：${key || '（空）'}`);
  }
}

function emptySnapshot() {
  return {version: 0, updatedAt: 0, settings: {}};
}

export function readExecutionUiSettingsFile(file) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
  if (!isPlainObject(raw)) return emptySnapshot();
  const source = isPlainObject(raw.settings) ? raw.settings : raw;
  const settings = {};
  for (const key of EXECUTION_UI_SETTING_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    try { settings[key] = sanitizeExecutionUiSetting(key, source[key]); } catch { /* drop malformed values */ }
  }
  const version = Number.isFinite(Number(raw.version)) && Number(raw.version) > 0 ? Math.floor(Number(raw.version)) : 0;
  return {version, updatedAt: Number(raw.updatedAt) || 0, settings};
}

export function createExecutionUiSettingsStore({root, now = Date.now} = {}) {
  if (!root) throw new Error('缺少执行页设置存储目录');
  const file = path.join(root, EXECUTION_UI_SETTINGS_FILE);
  const clock = () => (typeof now === 'function' ? Number(now()) || Date.now() : Number(now) || Date.now());
  let current = readExecutionUiSettingsFile(file);

  const snapshot = () => ({version: current.version, updatedAt: current.updatedAt, settings: {...current.settings}});
  const persist = () => {
    atomic(file, `${JSON.stringify({version: current.version, updatedAt: current.updatedAt, settings: current.settings}, null, 2)}\n`);
  };

  return {
    file,
    snapshot,
    set(key, value) {
      const normalized = sanitizeExecutionUiSetting(key, value);
      if (Object.hasOwn(current.settings, key) && JSON.stringify(current.settings[key]) === JSON.stringify(normalized)) {
        return {changed: false, ...snapshot()};
      }
      current = {version: current.version + 1, updatedAt: clock(), settings: {...current.settings, [key]: normalized}};
      persist();
      return {changed: true, ...snapshot()};
    },
    // First-run adoption of settings a browser already kept in localStorage:
    // only keys the server does not have yet are accepted, so several devices
    // opening for the first time cannot overwrite each other's saved settings.
    migrate(values) {
      if (!isPlainObject(values)) return {changed: false, adopted: [], ...snapshot()};
      const next = {...current.settings};
      const adopted = [];
      for (const key of EXECUTION_UI_SETTING_KEYS) {
        if (Object.hasOwn(next, key) || !Object.hasOwn(values, key)) continue;
        try {
          next[key] = sanitizeExecutionUiSetting(key, values[key]);
          adopted.push(key);
        } catch { /* skip malformed local values */ }
      }
      if (!adopted.length) return {changed: false, adopted, ...snapshot()};
      current = {version: current.version + 1, updatedAt: clock(), settings: next};
      persist();
      return {changed: true, adopted, ...snapshot()};
    }
  };
}
