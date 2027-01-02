import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import * as defaultBotMemory from './bot-memory.js';
import {
  MEMORY_CHAR_LIMIT,
  MEMORY_ENTRY_TEXT_MAX,
  MEMORY_HEADER,
  MEMORY_LINE_LIMIT,
  TOPIC_FILE_LIMIT,
  TOPIC_FILE_MAX,
  formatEntry,
  insertEntry,
  normalizeFactText,
  parseMemory,
  redactLine,
  scanSecretLine,
  validDateString
} from './bot-memory.js';
import {atomicWriteFile, ensureDirPrivate, summarizeSoul} from './bot-store.js';
import {CANDIDATE_TIMEOUT_MS, TIDY_MAX_TOKENS, TIDY_TIMEOUT_MS} from '../lib/ai-assist.js';

// Bot 记忆二期（M6）：tidy-up 记忆整理 + 候选记忆提炼（设计 docs/bot-mode/bot-memory-context-design.md
// §5.5 / §6 / §7.2-7.3）。
//
// 职责：
//   1) tidy-up 定时调度：独立 60s tick（不属于 bot-scheduler、不产生 runs.jsonl run、
//      不占 bot-runner 并发槽）；窗口 03:00–08:00 本机时区 + 按 botId 抖动
//      sha256(botId) % 3600000（≤1h）；night 每日 ≤1、week 距上次成功 ≥6 天；slot 去重；
//      跳过 botMode 关 / paused / 忙碌 / 无模型（no_model 不计失败）/ idle / asleep；
//      连续失败 10 次自动 on:false + turnedOff:true（通知由 bot-notify 从 bots 状态合成）。
//   2) tidy-up 执行：构造结构化输入（MEMORY 带行引用 L<n>#<hash4>、主题、归档尾部、最近会话）
//      → aiAssist.tidyUpMemory（10 分钟超时 / maxTokens 2000）→ 解析 ops →
//      planTidyOps 纯函数校验（badRef/protected/secret/badTopic/tooManyRemoved/
//      tooManyFiled/tooManyAdded/tooLong/noOps；并发 changed；失败 notApplied/timedOut）→
//      先写侧文件（archive/topic）→ 原子替换 MEMORY → 写 history {kind:'tidy-up'}（可撤销，
//      只回滚 MEMORY.md）→ 写运行摘要 tidyUp.last 与 failureCount/slot。
//   3) 候选记忆：回合终态（自动 run 回调 / 手动·语音 watchTurn）且 memoryAutoCapture 开且
//      Bot 模式开 → 同 Bot 串行 60s 防抖合并 → aiAssist.extractMemoryCandidates（45s）→
//      服务端过滤/去重/密钥丢弃 → bots/<id>/memory-candidates.json；不自动写入；
//      accept 走 botMemory.addEntry（history kind:'ai'、source 'AI 提炼'），ignore 置 ignored。
//
// 依赖注入（store / ai / now / timers / readChatTranscript / isBotBusy / getTurnStatus 等），
// 不在模块内直接触达 Agent Host 或执行服务闭包，便于单测与 execution-server 集成。

export {CANDIDATE_TIMEOUT_MS, TIDY_MAX_TOKENS, TIDY_TIMEOUT_MS};

// 设计常量（docs/bot-mode/bot-memory-context-design.md §6.1 / §6.4 / §9.1）
export const TIDY_WINDOW = Object.freeze({from: 3, until: 8});
export const TIDY_TICK_MS = 60 * 1000;
export const TIDY_FAIL_MAX = 10;
export const TIDY_GOAL_LINES = 60;
export const TIDY_MAX_REMOVED_RATIO = 0.25;
export const TIDY_MAX_FILED = 20;
export const TIDY_MAX_ADDS = 6;
export const TIDY_WEEK_GAP_DAYS = 6;
export const TIDY_JITTER_MS = 3600000;
export const TIDY_INPUT_TOPIC_MAX = 3000;
export const TIDY_INPUT_TOPICS_TOTAL_MAX = 12000;
export const TIDY_INPUT_ARCHIVE_TAIL_MAX = 6000;
export const TIDY_INPUT_CHATS_MAX = 10;
export const TIDY_INPUT_CHAT_MAX = 2000;
export const TIDY_INPUT_CHATS_TOTAL_MAX = 12000;
export const TIDY_INPUT_IGNORED_MAX = 20;
export const TIDY_INPUT_IGNORED_CHARS = 3000;
export const CANDIDATE_PENDING_MAX = 20;
export const CANDIDATE_KEEP = 100;
export const CANDIDATE_IGNORED_DAYS = 30;
export const CANDIDATE_DEBOUNCE_MS = 60 * 1000;
export const CANDIDATE_MAX = 5;
export const CANDIDATE_TEXT_MAX = 500;
export const CANDIDATE_TRANSCRIPT_MAX = 3000;
export const CANDIDATE_MEMORY_MAX = 3000;
export const CANDIDATE_SOUL_MAX = 500;
export const TIDY_TURN_POLL_MS = 2500;
export const TIDY_TURN_WATCH_MAX_MS = 15 * 60 * 1000;
export const BOT_TIDY_EVENT_PREFIX = 'tidyup:';
export const RETIRE_REASONS = Object.freeze(['stale', 'done', 'wrong', 'not-a-lesson']);
export const TIDY_TOPIC_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const CANDIDATE_STATUSES = Object.freeze(['pending', 'accepted', 'ignored']);
export const CANDIDATE_SOURCE_LABEL = 'AI 提炼';

const DAY_MS = 24 * 60 * 60 * 1000;
const REF_PATTERN = /^L(\d+)#([0-9a-f]{4})$/;
const TERMINAL_TURN_STATES = new Set([
  'completed', 'complete', 'done', 'success',
  'failed', 'failure', 'error',
  'timeout', 'timedout', 'timed_out',
  'interrupted', 'cancelled', 'canceled', 'stopped'
]);
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const LIST_MARKER_RE = /^\s*[-*]\s+(.*)$/;
const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:\s*[–—]\s*|[：:\-]\s*|\s+[：:\-](?:\s+|$)|\s+)(.*)$/;
const SOURCE_SUFFIX = ' · from: ';

export class BotTidyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BotTidyError';
    this.status = status;
    this.statusCode = status;
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function clipChars(text, max) {
  const value = String(text ?? '');
  if (!Number.isFinite(max) || max <= 0 || value.length <= max) return value;
  return value.slice(0, Math.floor(max));
}

function cleanSingleLine(value, max = 0) {
  let text = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (max > 0 && text.length > max) text = text.slice(0, max).trimEnd();
  return text;
}

function splitRawLines(raw) {
  const text = String(raw ?? '');
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function joinLines(lines) {
  return lines.length ? `${lines.join('\n')}\n` : '';
}

// ---------------------------------------------------------------------------
// 时间 / 窗口 / 槽位 / 抖动（纯函数，便于注入时钟单测）
// ---------------------------------------------------------------------------

export function localDateString(ms = Date.now()) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

// ISO 周键（YYYY-Www，周一为一周开始）。
export function isoWeekKey(ms = Date.now()) {
  const source = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  const date = new Date(source.getFullYear(), source.getMonth(), source.getDate());
  const dayNum = (date.getDay() + 6) % 7; // 周一 = 0
  date.setDate(date.getDate() - dayNum + 3); // 周四所在年份决定 ISO 周年
  const firstThursday = new Date(date.getFullYear(), 0, 4);
  const firstDayNum = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDayNum + 3);
  const week = 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * DAY_MS));
  return `${date.getFullYear()}-W${pad2(week)}`;
}

export function tidySlotFor(every, ms = Date.now()) {
  return every === 'week' ? isoWeekKey(ms) : localDateString(ms);
}

// 每 Bot 抖动：sha256(botId) % 3600000（≤ 1 小时）。
export function tidyJitterMs(botId) {
  const hex = createHash('sha256').update(String(botId ?? ''), 'utf8').digest('hex').slice(0, 16);
  return Number(BigInt(`0x${hex}`) % BigInt(TIDY_JITTER_MS));
}

function parseAtMinute(at) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(at ?? '').trim());
  if (!match) return TIDY_WINDOW.from * 60;
  return Number(match[1]) * 60 + Number(match[2]);
}

// 窗口信息：窗口 03:00–08:00 本机时区；base 分钟取 memoryTidy.at（落在窗口内才采用，
// 缺省/越界回退窗口起点 03:00），实际触发时间 = 当日 base + jitter（≤1h，夹在窗口内）。
export function tidyWindowInfo(ms, setting = {}) {
  const stamp = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  const date = new Date(stamp);
  const hour = date.getHours();
  const minute = date.getMinutes();
  const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
  const windowStart = dayStart + TIDY_WINDOW.from * 3600000;
  const windowEnd = dayStart + TIDY_WINDOW.until * 3600000;
  const rawBase = parseAtMinute(setting?.at);
  const baseMinute = rawBase >= TIDY_WINDOW.from * 60 && rawBase < TIDY_WINDOW.until * 60
    ? rawBase
    : TIDY_WINDOW.from * 60;
  const jitterMs = setting && setting.jitterMs !== undefined && Number.isFinite(Number(setting.jitterMs))
    ? Math.max(0, Math.min(TIDY_JITTER_MS, Math.trunc(Number(setting.jitterMs))))
    : tidyJitterMs(setting?.botId || '');
  const triggerAt = Math.min(dayStart + baseMinute * 60000 + jitterMs, windowEnd - 60000);
  return {
    at: stamp,
    date: localDateString(stamp),
    hour,
    minute,
    dayStart,
    windowStart,
    windowEnd,
    baseMinute,
    jitterMs,
    triggerAt,
    inWindow: stamp >= windowStart && stamp < windowEnd,
    slot: setting?.every === 'week' ? isoWeekKey(stamp) : localDateString(stamp)
  };
}

// ---------------------------------------------------------------------------
// 行引用与 transcript 格式
// ---------------------------------------------------------------------------

// 行引用 L<n>#<hash4>：n 为输入快照 MEMORY.md 的 1 起始行号，hash4 = sha256(line.trimEnd()).slice(0,4)。
export function hash4Line(line) {
  return createHash('sha256').update(String(line ?? '').trimEnd(), 'utf8').digest('hex').slice(0, 4);
}

export function memoryLineRef(n, line) {
  return `L${n}#${hash4Line(line)}`;
}

// transcriptFromSteps（`[user]`/`[assistant]` 块）→ `Owner:`/`You:` 形式抽取。
export function formatOwnerYouTranscript(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\[user\][ \t]*$/gm, 'Owner:')
    .replace(/^\[assistant\][ \t]*$/gm, 'You:')
    .replace(/^\[user\][ \t]+/gm, 'Owner: ')
    .replace(/^\[assistant\][ \t]+/gm, 'You: ')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
}

// ---------------------------------------------------------------------------
// tidy-up ops 校验与计划（纯函数）
// ---------------------------------------------------------------------------

function sanitizeAddText(value) {
  let text = String(value ?? '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  const list = LIST_MARKER_RE.exec(text);
  if (list) text = list[1].trim();
  const dateMatch = DATE_PREFIX_RE.exec(text);
  if (dateMatch && validDateString(dateMatch[1])) text = dateMatch[2].trim();
  const sourceAt = text.lastIndexOf(SOURCE_SUFFIX);
  if (sourceAt > 0) text = text.slice(0, sourceAt).trim();
  return text;
}

function topicTitle(topic) {
  const value = String(topic ?? '');
  return value ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : value;
}

function appendTopicContent(topic, existingContent, exists, lines) {
  const block = lines.join('\n');
  if (!exists || !String(existingContent || '').trim()) {
    return `# ${topicTitle(topic)}\n\n${block}\n`;
  }
  const base = String(existingContent).replace(/\s+$/, '');
  return base ? `${base}\n${block}\n` : `# ${topicTitle(topic)}\n\n${block}\n`;
}

// 计划校验（§6.4 / §6.5）：对快照与 ops 计算最终变更与摘要，不写任何文件。
// 返回：
//   status: 'ok' | 'noop' | 'rejected'
//   rejection: '' | 'tooManyRemoved' | 'tooManyFiled' | 'tooLong'
//   skipped: [{op, reason}]（reason: badRef/protected/secret/badTopic/tooManyAdded/duplicate/...）
//   newRaw / archiveAppend[] / topicAppend[{topic, lines}] / learned[] / replaced[] /
//   filed[{topic, count}] / moved / merged / factCount / newFactCount
//
// 保护规则：无日期事实行（undated）与疑似密钥行不可被 merge/retire/demote（protected）；
// 行引用必须与快照行号+hash4 完全一致（badRef）；本轮 add 的新行不可被引用（快照无此 ref）；
// 移出（merge 被并走 + retire）≤25% 事实行（至少允许 1 行）；归档/写入主题 ≤20 行；
// add ≤6 条（超出裁剪 tooManyAdded）；结果 >200 行 / >16000 字符 → tooLong；
// 当前 >60 行时结果未变短（newFactCount >= factCount）→ tooLong（目标约 60 行）。
export function planTidyOps({ops = [], memoryRaw = '', existingTopics = [], today = '', ignoredTexts = []} = {}) {
  const raw = String(memoryRaw ?? '');
  const lines = splitRawLines(raw);
  const parsed = parseMemory(raw);
  const entriesByLine = new Map();
  for (const entry of parsed.entries) entriesByLine.set(entry.line, entry);
  const refEntries = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    refEntries.set(memoryLineRef(i + 1, lines[i]), {n: i + 1, line: lines[i]});
  }
  const factCount = parsed.entries.length;
  const cleanToday = validDateString(today) ? today : localDateString(Date.now());
  const snapshotKeys = new Set();
  for (const entry of parsed.entries) {
    const key = normalizeFactText(entry.text);
    if (key) snapshotKeys.add(key);
  }
  // 用户已忽略的候选记忆：add 命中即跳过（ignored），避免 tidy-up 把用户明确忽略的内容重新写入 MEMORY。
  const ignoredKeys = new Set();
  for (const item of Array.isArray(ignoredTexts) ? ignoredTexts : []) {
    const key = normalizeFactText(typeof item === 'string' ? item : '');
    if (key) ignoredKeys.add(key);
  }

  const skipped = [];
  const claimed = new Set();
  const removedLines = new Set();
  const archiveAppend = [];
  const topicPlans = new Map(); // topic → {exists, content}（含本轮已追加内容，用于容量校验）
  const topicAppendLines = new Map(); // topic → [lines]（本轮追加行）
  let topicTotal = 0;
  for (const item of Array.isArray(existingTopics) ? existingTopics : []) {
    if (!isPlainObject(item) || typeof item.name !== 'string') continue;
    const name = item.name.trim().toLowerCase().replace(/\.md$/, '');
    if (!TIDY_TOPIC_PATTERN.test(name) || name === 'archive') continue;
    topicTotal += 1;
    topicPlans.set(name, {exists: true, content: String(item.content ?? '')});
  }
  const addLines = [];
  const addKeys = new Set();
  const learned = [];
  const replaced = [];
  const filedCounts = new Map();
  let mergedGroups = 0;
  let removedCount = 0; // merge 被并走 + retire
  let filedCount = 0; // 归档 + 主题移动（合计 ≤20 行/晚）
  let movedCount = 0;

  const finish = (status, extra = {}) => ({
    status,
    rejection: extra.rejection || '',
    skipped,
    newRaw: extra.newRaw !== undefined ? extra.newRaw : raw,
    archiveAppend: extra.archiveAppend || [],
    topicAppend: extra.topicAppend || [],
    learned: extra.learned || [],
    replaced: extra.replaced || [],
    filed: extra.filed || [],
    moved: extra.moved || 0,
    merged: extra.merged || 0,
    factCount,
    newFactCount: extra.newFactCount !== undefined ? extra.newFactCount : factCount
  });

  const resolveTarget = (ref) => {
    if (typeof ref !== 'string') return {reason: 'badRef'};
    const value = ref.trim();
    if (!REF_PATTERN.test(value)) return {reason: 'badRef'};
    const found = refEntries.get(value);
    if (!found) return {reason: 'badRef'};
    const entry = entriesByLine.get(found.n);
    if (!entry) return {reason: 'badRef'};
    if (entry.undated === true || !validDateString(entry.date) || scanSecretLine(found.line)) {
      return {reason: 'protected'};
    }
    return {n: found.n, line: found.line};
  };

  for (const rawOp of Array.isArray(ops) ? ops : []) {
    if (!isPlainObject(rawOp)) continue;
    const op = typeof rawOp.op === 'string' ? rawOp.op.trim().toLowerCase() : '';
    if (!op) continue;
    const skip = (reason) => skipped.push({op, reason});

    if (op === 'merge') {
      const refs = Array.isArray(rawOp.lines) ? rawOp.lines.map((value) => String(value ?? '').trim()) : [];
      const keepRef = typeof rawOp.keep === 'string' ? rawOp.keep.trim() : '';
      if (refs.length < 2 || refs.length > 8 || !keepRef || !refs.includes(keepRef) || new Set(refs).size !== refs.length) {
        skip('badRef');
        continue;
      }
      const targets = [];
      let failed = '';
      for (const ref of refs) {
        const target = resolveTarget(ref);
        if (target.reason) { failed = target.reason; break; }
        if (claimed.has(target.n)) { failed = 'badRef'; break; }
        targets.push({ref, ...target});
      }
      if (failed) { skip(failed); continue; }
      const removed = targets.filter((item) => item.ref !== keepRef);
      for (const item of targets) claimed.add(item.n);
      for (const item of removed) {
        removedLines.add(item.n);
        archiveAppend.push(`${item.line} · merged`);
        replaced.push(item.line);
      }
      mergedGroups += 1;
      removedCount += removed.length;
      filedCount += removed.length;
      movedCount += removed.length;
      continue;
    }

    if (op === 'retire') {
      const ref = typeof rawOp.line === 'string' ? rawOp.line.trim() : '';
      const reason = typeof rawOp.reason === 'string' ? rawOp.reason.trim().toLowerCase() : '';
      if (!RETIRE_REASONS.includes(reason)) { skip('badRef'); continue; }
      const target = resolveTarget(ref);
      if (target.reason) { skip(target.reason); continue; }
      if (claimed.has(target.n)) { skip('badRef'); continue; }
      claimed.add(target.n);
      removedLines.add(target.n);
      archiveAppend.push(`${target.line} · retired (${reason})`);
      replaced.push(target.line);
      removedCount += 1;
      filedCount += 1;
      movedCount += 1;
      continue;
    }

    if (op === 'demote') {
      const topicName = typeof rawOp.topic === 'string' ? rawOp.topic.trim().toLowerCase() : '';
      if (!TIDY_TOPIC_PATTERN.test(topicName) || topicName === 'archive') { skip('badTopic'); continue; }
      const hasLines = Array.isArray(rawOp.lines);
      const hasRange = Array.isArray(rawOp.range);
      if (!hasLines && !hasRange) { skip('badRef'); continue; }
      const targets = [];
      let failed = '';
      if (hasLines) {
        const refs = rawOp.lines.map((value) => String(value ?? '').trim()).filter(Boolean);
        if (!refs.length || refs.length > 50 || new Set(refs).size !== refs.length) { skip('badRef'); continue; }
        for (const ref of refs) {
          const target = resolveTarget(ref);
          if (target.reason) { failed = target.reason; break; }
          if (claimed.has(target.n)) { failed = 'badRef'; break; }
          targets.push(target);
        }
      } else {
        if (rawOp.range.length !== 2) { skip('badRef'); continue; }
        const start = resolveTarget(String(rawOp.range[0] ?? '').trim());
        if (start.reason) { skip(start.reason); continue; }
        const end = resolveTarget(String(rawOp.range[1] ?? '').trim());
        if (end.reason) { skip(end.reason); continue; }
        if (start.n > end.n) { skip('badRef'); continue; }
        for (let lineNo = start.n; lineNo <= end.n; lineNo += 1) {
          const entry = entriesByLine.get(lineNo);
          if (!entry) continue;
          const lineText = lines[lineNo - 1] ?? '';
          if (entry.undated === true || !validDateString(entry.date) || scanSecretLine(lineText)) {
            failed = 'protected';
            break;
          }
          if (claimed.has(lineNo)) { failed = 'badRef'; break; }
          targets.push({n: lineNo, line: lineText});
        }
        if (!failed && !targets.length) failed = 'badRef';
      }
      if (failed) { skip(failed); continue; }
      const existingPlan = topicPlans.get(topicName);
      if (!existingPlan && topicTotal >= TOPIC_FILE_LIMIT) { skip('badTopic'); continue; }
      const content = appendTopicContent(topicName, existingPlan?.content ?? '', Boolean(existingPlan), targets.map((item) => item.line));
      if (content.length > TOPIC_FILE_MAX) { skip('badTopic'); continue; }
      if (!existingPlan) topicTotal += 1;
      topicPlans.set(topicName, {exists: true, content});
      const appended = topicAppendLines.get(topicName) || [];
      for (const target of targets) {
        claimed.add(target.n);
        removedLines.add(target.n);
        replaced.push(target.line);
        appended.push(target.line);
      }
      topicAppendLines.set(topicName, appended);
      filedCount += targets.length;
      movedCount += targets.length;
      filedCounts.set(topicName, (filedCounts.get(topicName) || 0) + targets.length);
      continue;
    }

    if (op === 'add') {
      const text = sanitizeAddText(typeof rawOp.text === 'string' ? rawOp.text : '');
      if (!text || text.length > MEMORY_ENTRY_TEXT_MAX) { skip('badRef'); continue; }
      if (scanSecretLine(text)) { skip('secret'); continue; }
      const rawDate = typeof rawOp.date === 'string' ? rawOp.date.trim() : '';
      const date = validDateString(rawDate) ? rawDate : cleanToday;
      const formatted = formatEntry({date, text});
      if (scanSecretLine(formatted)) { skip('secret'); continue; }
      const key = normalizeFactText(text);
      if (!key) { skip('duplicate'); continue; }
      if (ignoredKeys.has(key)) { skip('ignored'); continue; }
      if (snapshotKeys.has(key) || addKeys.has(key)) { skip('duplicate'); continue; }
      if (addLines.length >= TIDY_MAX_ADDS) { skip('tooManyAdded'); continue; }
      addKeys.add(key);
      addLines.push(formatted);
      learned.push(formatted);
      continue;
    }

    skip('badRef');
  }

  // 空操作（noOps）：不算失败，清零失败计数
  if (removedLines.size === 0 && addLines.length === 0) {
    return finish('noop', {skipped});
  }

  // 整轮拒绝：移出比例 / 归档与主题限额
  const allowedRemoved = Math.max(1, Math.floor(factCount * TIDY_MAX_REMOVED_RATIO));
  if (removedCount > allowedRemoved) {
    return finish('rejected', {rejection: 'tooManyRemoved', skipped});
  }
  if (filedCount > TIDY_MAX_FILED) {
    return finish('rejected', {rejection: 'tooManyFiled', skipped});
  }

  // 结果文本：移除被移出的行；add 行插到首个列表行前（保持 ops 顺序，newest-first）
  let keptLines = lines.filter((_, index) => !removedLines.has(index + 1));
  for (const addLine of [...addLines].reverse()) keptLines = insertEntry(keptLines, addLine);
  while (keptLines.length && keptLines[keptLines.length - 1].trim() === '') keptLines.pop();
  const newRaw = joinLines(keptLines);
  const newParsed = parseMemory(newRaw);
  const newFactCount = newParsed.stats.lines;
  if (newFactCount > MEMORY_LINE_LIMIT || newRaw.length > MEMORY_CHAR_LIMIT) {
    return finish('rejected', {rejection: 'tooLong', skipped});
  }
  if (factCount > TIDY_GOAL_LINES && newFactCount >= factCount) {
    return finish('rejected', {rejection: 'tooLong', skipped});
  }

  const topicAppend = [...topicAppendLines.entries()].map(([topic, topicLines]) => ({topic, lines: topicLines}));
  const filed = [...filedCounts.entries()].map(([topic, count]) => ({topic, count}));
  return finish('ok', {
    newRaw,
    archiveAppend: archiveAppend.slice(),
    topicAppend,
    learned,
    replaced,
    filed,
    moved: movedCount,
    merged: mergedGroups,
    newFactCount
  });
}

// ---------------------------------------------------------------------------
// 内部 IO 辅助
// ---------------------------------------------------------------------------

function readTextFileSafe(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    return null;
  }
}

function readTopicsForTidy(dir) {
  const out = [];
  let listed = [];
  try { listed = defaultBotMemory.listTopics(dir); } catch { listed = []; }
  for (const item of Array.isArray(listed) ? listed : []) {
    if (!item || typeof item.name !== 'string') continue;
    if (item.isArchive === true || item.name === 'archive.md') continue;
    let content = '';
    try {
      const read = defaultBotMemory.readTopic(dir, item.name);
      content = typeof read?.content === 'string' ? read.content : '';
    } catch {
      content = '';
    }
    out.push({name: item.name.replace(/\.md$/, ''), content});
  }
  return out;
}

function readArchiveTail(dir) {
  const raw = readTextFileSafe(path.join(dir, 'memory', 'archive.md'));
  if (!raw) return '';
  return raw.length > TIDY_INPUT_ARCHIVE_TAIL_MAX ? raw.slice(raw.length - TIDY_INPUT_ARCHIVE_TAIL_MAX) : raw;
}

function writeArchiveSideFile(dir, lines) {
  const memoryDir = path.join(dir, 'memory');
  ensureDirPrivate(dir);
  ensureDirPrivate(memoryDir);
  const target = path.join(memoryDir, 'archive.md');
  const existing = readTextFileSafe(target) || '';
  const safeLines = lines.map((line) => (scanSecretLine(line) ? redactLine(line) : line));
  let content;
  if (!existing || !existing.trim()) content = `# Archive\n\n${safeLines.join('\n')}\n`;
  else content = `${existing.endsWith('\n') ? existing : `${existing}\n`}${safeLines.join('\n')}\n`;
  atomicWriteFile(target, content);
}

function writeTopicSideFile(dir, topic, lines) {
  const memoryDir = path.join(dir, 'memory');
  ensureDirPrivate(dir);
  ensureDirPrivate(memoryDir);
  const target = path.join(memoryDir, `${topic}.md`);
  const existing = readTextFileSafe(target) || '';
  const safeLines = lines.map((line) => (scanSecretLine(line) ? redactLine(line) : line));
  const content = appendTopicContent(topic, existing, Boolean(existing.trim()), safeLines);
  if (content.length > TOPIC_FILE_MAX) throw new Error('topic_full');
  atomicWriteFile(target, content);
}

function cleanCandidateText(value) {
  let text = cleanSingleLine(value);
  const list = LIST_MARKER_RE.exec(text);
  if (list) text = list[1].trim();
  const dateMatch = DATE_PREFIX_RE.exec(text);
  if (dateMatch && validDateString(dateMatch[1])) text = dateMatch[2].trim();
  const sourceAt = text.lastIndexOf(SOURCE_SUFFIX);
  if (sourceAt > 0) text = text.slice(0, sourceAt).trim();
  return text;
}

// 已忽略候选（新→旧）：仅 status === 'ignored' 且文本非空的记录。
function normalizeIgnoredCandidates(data) {
  const list = Array.isArray(data?.candidates) ? data.candidates : [];
  return list
    .filter((item) => item && item.status === 'ignored' && typeof item.text === 'string')
    .map((item) => ({text: cleanCandidateText(item.text), createdAt: Number(item.createdAt) || 0}))
    .filter((item) => item.text)
    .sort((a, b) => b.createdAt - a.createdAt);
}

// 传给 tidy-up 模型/落盘校验的忽略清单：最多 TIDY_INPUT_IGNORED_MAX 条、总长 ≤ TIDY_INPUT_IGNORED_CHARS
// （不显著挤占 ≤46k 输入预算；AI 侧还会再做一次同样的限长与数据围栏）。
function buildIgnoredCandidateInput(ignored) {
  const out = [];
  let used = 0;
  for (const item of Array.isArray(ignored) ? ignored : []) {
    if (out.length >= TIDY_INPUT_IGNORED_MAX) break;
    const raw = cleanSingleLine(item?.text, CANDIDATE_TEXT_MAX);
    if (!raw) continue;
    const sep = out.length ? 1 : 0;
    const room = TIDY_INPUT_IGNORED_CHARS - used - sep;
    if (room <= 0) break;
    const text = raw.length > room ? raw.slice(0, Math.floor(room)).trimEnd() : raw;
    if (!text) continue;
    out.push(text);
    used += sep + text.length;
  }
  return out;
}

function makeCandidateId(at, existing) {
  const ids = new Set((existing || []).map((item) => item?.id));
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = `c-${at}-${randomBytes(2).toString('hex')}`;
    if (!ids.has(id)) return id;
  }
  return `c-${at}-${randomBytes(2).toString('hex')}`;
}

function normalizeCandidateSource(source, fallbackAt) {
  const src = isPlainObject(source) ? source : {};
  const at = Number(src.at);
  return {
    chatId: typeof src.chatId === 'string' ? cleanSingleLine(src.chatId, 80) : '',
    title: typeof src.title === 'string' ? cleanSingleLine(src.title, 120) : '',
    at: Number.isFinite(at) && at > 0 ? Math.trunc(at) : fallbackAt
  };
}

// ---------------------------------------------------------------------------
// 工厂：createBotTidy
// ---------------------------------------------------------------------------

export function createBotTidy({
  store,
  ai,
  botMemory = defaultBotMemory,
  botModeEnabled = null,
  isBotBusy = null,
  getTurnStatus = null,
  readChatTranscript = null,
  now = () => Date.now(),
  timers = null,
  log = () => {},
  tickMs = TIDY_TICK_MS,
  timeoutMs = TIDY_TIMEOUT_MS,
  pollMs = TIDY_TURN_POLL_MS,
  candidateDebounceMs = CANDIDATE_DEBOUNCE_MS,
  turnWatchMaxMs = TIDY_TURN_WATCH_MAX_MS
} = {}) {
  if (!store || typeof store !== 'object') throw new Error('createBotTidy 需要注入 store');
  const memory = botMemory || defaultBotMemory;
  const timerApi = timers || {setTimeout, clearTimeout, setInterval, clearInterval};
  const clock = () => {
    const value = typeof now === 'function' ? Number(now()) : Number(now);
    return Number.isFinite(value) ? value : Date.now();
  };
  const timeoutLimit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : TIDY_TIMEOUT_MS;
  const intervalMs = Number.isFinite(Number(tickMs)) && Number(tickMs) >= 0 ? Number(tickMs) : TIDY_TICK_MS;
  const debounceMs = Number.isFinite(Number(candidateDebounceMs)) && Number(candidateDebounceMs) >= 0
    ? Number(candidateDebounceMs)
    : CANDIDATE_DEBOUNCE_MS;
  const turnPoll = Number.isFinite(Number(pollMs)) && Number(pollMs) >= 0 ? Number(pollMs) : TIDY_TURN_POLL_MS;
  const watchMaxMs = Number.isFinite(Number(turnWatchMaxMs)) && Number(turnWatchMaxMs) > 0
    ? Number(turnWatchMaxMs)
    : TIDY_TURN_WATCH_MAX_MS;

  const inflight = new Map(); // botId → token（tidy-up 运行中）
  const tasks = new Set(); // 在途 tidy / 候选任务 promise（waitForIdle 用）
  const activeControllers = new Set();
  const candidatePending = new Map(); // botId → {timer, firstAt, transcript, source, sessionId}
  const candidateChains = new Map(); // botId → Promise（同 Bot 串行）
  const watches = new Map(); // `${sessionId}|${turnId}|${sentAt}` → {timer}
  let interval = null;
  let ticking = false;
  let stopped = false;

  function botModeOn() {
    try {
      if (typeof botModeEnabled === 'function') return botModeEnabled() === true;
      if (botModeEnabled !== null && botModeEnabled !== undefined) return Boolean(botModeEnabled);
      if (typeof store.botModeEnabled === 'function') return store.botModeEnabled() === true;
    } catch {
      return false;
    }
    return false;
  }

  async function botBusyFor(botId) {
    if (typeof isBotBusy !== 'function') return false;
    try {
      return Boolean(await isBotBusy(botId));
    } catch {
      return false;
    }
  }

  async function readTranscript(sessionId, max) {
    if (typeof readChatTranscript !== 'function') return '';
    try {
      const value = await readChatTranscript(sessionId, max);
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  }

  function modelStatus() {
    if (typeof ai?.tidyUpMemory !== 'function') {
      return {ok: false, unsupported: true, message: '未找到 Magpie 连接配置，请先在 Magpie → Agents 连接模型'};
    }
    if (typeof ai.checkConnection === 'function') {
      try {
        const result = ai.checkConnection();
        if (result === false) return {ok: false, message: 'Magpie 尚未连接模型，请在 Magpie → Agents 选择模型后重试'};
        if (result && typeof result === 'object' && result.ok === false) {
          return {ok: false, message: String(result.message || 'Magpie 尚未连接模型，请在 Magpie → Agents 选择模型后重试')};
        }
      } catch (error) {
        return {ok: false, message: String(error?.message || 'Magpie 尚未连接模型')};
      }
    }
    return {ok: true};
  }

  function readMemoryFile(dir) {
    const raw = readTextFileSafe(path.join(dir, 'MEMORY.md'));
    return raw === null ? MEMORY_HEADER : raw;
  }

  // idle 指纹：MEMORY 全文 + 全部非归档主题内容 + Bot 会话列表活动（会话/最近活动）。
  function computeBotFingerprint(botId, dir, memoryRaw) {
    const parts = [String(memoryRaw ?? '')];
    for (const topic of readTopicsForTidy(dir)) parts.push(`topic:${topic.name}\0${topic.content}`);
    try {
      for (const chat of store.listChats(botId)) {
        parts.push(`chat:${chat.sessionId}\0${chat.title || ''}\0${Number(chat.createdAt) || 0}\0${Number(chat.lastActivityAt) || 0}`);
      }
    } catch { /* 忽略 */ }
    return createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex').slice(0, 16);
  }

  function recordSkip(bot, info, reason, {consume = false} = {}) {
    try {
      store.updateBotTidyState(bot.id, () => {
        const patch = {lastDay: info.date, lastSkip: {at: clock(), reason}};
        if (consume) patch.slot = info.slot;
        return {tidyUp: patch};
      });
    } catch (error) {
      log(`[bot] tidy skip record failed bot=${bot.id}: ${error?.message || error}`);
    }
  }

  // ---- 调度评估 ----

  async function evaluateScheduledBot(bot, stamp) {
    // 测试替身 / 旧配置：ai 未提供 tidyUpMemory 时视为本环境不支持，不写任何状态
    if (typeof ai?.tidyUpMemory !== 'function') return null;
    if (!bot || !bot.id) return null;
    if (bot.memoryTidy?.on !== true || bot.tidyUp?.turnedOff === true) return null;
    const state = bot.tidyUp || {};
    const every = bot.memoryTidy?.every === 'week' ? 'week' : 'night';
    if (every === 'week' && Number(state.lastSuccessAt) > 0 && stamp - Number(state.lastSuccessAt) < TIDY_WEEK_GAP_DAYS * DAY_MS) {
      return null;
    }
    if (inflight.has(bot.id)) return null;
    const info = tidyWindowInfo(stamp, {every, at: bot.memoryTidy?.at, botId: bot.id});
    if (info.inWindow) {
      if (state.slot === info.slot) return null; // 同槽位已跑过
      if (stamp < info.triggerAt) return null;
      if (!botModeOn()) return null;
      if (bot.paused === true) return null;
      if (await botBusyFor(bot.id)) return null;
      const model = modelStatus();
      if (!model.ok) {
        if (model.unsupported) return null;
        recordSkip(bot, info, 'no_model', {consume: every !== 'week'});
        return {skipped: 'no_model'};
      }
      const fp = computeBotFingerprint(bot.id, store.botDir(bot.id), readMemoryFile(store.botDir(bot.id)));
      if (state.fp && fp === state.fp) {
        recordSkip(bot, info, 'idle', {consume: every !== 'week'});
        return {skipped: 'idle'};
      }
      return {run: {slot: info.slot, date: info.date}};
    }
    // 窗口外（08:00 之后）：记 asleep（窗口内不记；出窗口弃本次）
    if (info.hour >= TIDY_WINDOW.until) {
      if (!botModeOn() || bot.paused === true) return null;
      if (every === 'week' && state.slot === info.slot) return null;
      if (state.lastDay === info.date) return null;
      recordSkip(bot, info, 'asleep', {consume: every !== 'week'});
      return {skipped: 'asleep'};
    }
    return null;
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const stamp = clock();
      let bots = [];
      try { bots = store.listBots(); } catch { bots = []; }
      for (const bot of Array.isArray(bots) ? bots : []) {
        if (!bot || !bot.id) continue;
        let outcome = null;
        try {
          outcome = await evaluateScheduledBot(bot, stamp);
        } catch (error) {
          log(`[bot] tidy tick bot=${bot.id} failed: ${error?.message || error}`);
          continue;
        }
        if (outcome?.run) startScheduledTidy(bot.id, outcome.run);
      }
    } finally {
      ticking = false;
    }
  }

  function startScheduledTidy(botId, info) {
    if (inflight.has(botId) || stopped) return null;
    const token = {};
    inflight.set(botId, token);
    return spawnTidy(botId, token, {manual: false, slot: info.slot, date: info.date});
  }

  // ---- tidy-up 执行 ----

  function spawnTidy(botId, token, options) {
    const promise = executeTidy(botId, options)
      .catch((error) => {
        log(`[bot] tidy bot=${botId} failed: ${error?.code || error?.message || 'error'}`);
        return {status: 'failed', error: 'internal'};
      })
      .finally(() => {
        if (inflight.get(botId) === token) inflight.delete(botId);
        tasks.delete(promise);
      });
    tasks.add(promise);
    return promise;
  }

  async function persistOutcome(botId, {
    last,
    slot = '',
    date = '',
    consumeSlot = true,
    success = false,
    failure = false,
    fp = ''
  }) {
    let next = null;
    try {
      next = store.updateBotTidyState(botId, (current) => {
        const tidy = current.tidyUp || {};
        const patch = {last, lastSkip: null};
        if (consumeSlot) {
          patch.slot = slot;
          patch.lastDay = date;
        }
        if (success) {
          patch.failureCount = 0;
          patch.lastSuccessAt = Number(last?.at) || clock();
          if (fp) patch.fp = fp;
          return {tidyUp: patch};
        }
        if (failure) {
          const count = (Number(tidy.failureCount) || 0) + 1;
          patch.failureCount = count;
          if (count >= TIDY_FAIL_MAX) {
            patch.turnedOff = true;
            patch.turnedOffAt = Number(last?.at) || clock();
            return {tidyUp: patch, memoryTidy: {...(current.memoryTidy || {}), on: false}};
          }
          return {tidyUp: patch};
        }
        // changed：不计成功也不计失败（failureCount / lastSuccessAt / fp 均不变）
        return {tidyUp: patch};
      });
    } catch (error) {
      log(`[bot] tidy persist failed bot=${botId}: ${error?.message || error}`);
    }
    if (next?.tidyUp?.turnedOff === true && next?.memoryTidy?.on === false && failure && Number(last?.at) === Number(next?.tidyUp?.turnedOffAt)) {
      log(`[bot] tidy auto-off bot=${botId} failures=${next.tidyUp.failureCount}`);
    }
    return next;
  }

  async function executeTidy(botId, {manual = false, slot = '', date = ''} = {}) {
    const startedAt = clock();
    let bot = null;
    try {
      bot = store.getBot(botId);
    } catch {
      return {status: 'failed', error: 'bot_not_found'};
    }
    const dir = store.botDir(bot.id);
    const every = bot.memoryTidy?.every === 'week' ? 'week' : 'night';
    const info = tidyWindowInfo(startedAt, {every, at: bot.memoryTidy?.at, botId: bot.id});
    const runSlot = slot || info.slot;
    const runDate = date || info.date;

    const buildLast = (status, fields = {}) => {
      const finishedAt = clock();
      const last = {
        at: finishedAt,
        tookMs: Math.max(0, finishedAt - startedAt),
        chats: Number(fields.chats) || 0,
        status,
        learned: fields.learned || [],
        replaced: fields.replaced || [],
        filed: fields.filed || [],
        moved: Number(fields.moved) || 0,
        merged: Number(fields.merged) || 0,
        skipped: fields.skipped || []
      };
      if (fields.error) last.error = clipChars(String(fields.error), 160);
      return last;
    };

    try {
      // 1. 快照
      let memoryRaw = '';
      try {
        const mem = memory.readMemory(dir);
        memoryRaw = typeof mem?.memory === 'string' ? mem.memory : '';
      } catch {
        memoryRaw = readMemoryFile(dir);
      }
      if (!memoryRaw) memoryRaw = MEMORY_HEADER;
      const H0 = memoryLineHash(memoryRaw);
      const lines = splitRawLines(memoryRaw);
      const memoryLines = lines.map((line, index) => ({
        n: index + 1,
        hash4: hash4Line(line),
        ref: memoryLineRef(index + 1, line),
        line
      }));
      const topicsFull = readTopicsForTidy(dir);
      const topicsInput = [];
      {
        let used = 0;
        for (const topic of topicsFull) {
          let content = topic.content;
          if (content.length > TIDY_INPUT_TOPIC_MAX) content = content.slice(0, TIDY_INPUT_TOPIC_MAX);
          const sep = topicsInput.length ? 2 : 0;
          if (used + sep >= TIDY_INPUT_TOPICS_TOTAL_MAX) break;
          const room = TIDY_INPUT_TOPICS_TOTAL_MAX - used - sep;
          if (content.length > room) content = content.slice(0, room);
          if (!content) continue;
          topicsInput.push({name: `${topic.name}.md`, content});
          used += sep + content.length;
        }
      }
      const archiveTail = readArchiveTail(dir);
      const lastAt = Number(bot.tidyUp?.last?.at) || 0;
      let chatList = [];
      try {
        chatList = store.listChats(bot.id).map((chat) => ({
          ...chat,
          activityAt: Number(chat.lastActivityAt ?? chat.createdAt) || 0
        }));
      } catch {
        chatList = [];
      }
      chatList.sort((a, b) => b.activityAt - a.activityAt || String(a.chatId).localeCompare(String(b.chatId)));
      let selectedChats = chatList.filter((chat) => chat.activityAt > lastAt);
      if (!selectedChats.length) selectedChats = chatList;
      selectedChats = selectedChats.slice(0, TIDY_INPUT_CHATS_MAX);
      const chatsInput = [];
      {
        let used = 0;
        for (const chat of selectedChats) {
          const rawTranscript = await readTranscript(chat.sessionId, TIDY_INPUT_CHAT_MAX);
          const formatted = formatOwnerYouTranscript(rawTranscript);
          if (!formatted) continue;
          const sep = chatsInput.length ? 2 : 0;
          if (used + sep >= TIDY_INPUT_CHATS_TOTAL_MAX) break;
          const room = Math.min(TIDY_INPUT_CHAT_MAX, TIDY_INPUT_CHATS_TOTAL_MAX - used - sep);
          if (room <= 0) break;
          const text = formatted.length > room ? formatted.slice(0, room) : formatted;
          if (!text) continue;
          chatsInput.push({chatId: chat.chatId || '', title: chat.title || '', at: chat.activityAt, text});
          used += sep + text.length;
        }
      }
      const chatCount = chatsInput.length;

      // 用户已忽略的候选记忆：附给模型作「不要写入 MEMORY」的数据参考（围栏在 ai-assist 内加），
      // 同时作为 planTidyOps 的 add 拒绝清单，防止被忽略内容经整理重新落盘。
      let ignoredCandidates = [];
      try {
        ignoredCandidates = normalizeIgnoredCandidates(store.readMemoryCandidates(bot.id));
      } catch {
        ignoredCandidates = [];
      }
      const ignoredInput = buildIgnoredCandidateInput(ignoredCandidates);

      if (stopped) return {status: 'stopped'};

      // 2. AI 调用（10 分钟超时；AbortController 兜底）
      if (typeof ai?.tidyUpMemory !== 'function') {
        return {status: 'failed', error: 'not_connected'};
      }
      const controller = new AbortController();
      activeControllers.add(controller);
      let timer = null;
      let timedOut = false;
      const timeoutPromise = new Promise((_, reject) => {
        timer = timerApi.setTimeout(() => {
          timedOut = true;
          try { controller.abort(); } catch { /* 忽略 */ }
          const error = new Error('记忆整理超时');
          error.code = 'timedOut';
          reject(error);
        }, timeoutLimit);
        try { timer?.unref?.(); } catch { /* 忽略 */ }
      });
      let response = null;
      try {
        response = await Promise.race([
          Promise.resolve().then(() => ai.tidyUpMemory({
            now: startedAt,
            today: runDate,
            memoryLines,
            topics: topicsInput,
            archiveTail,
            chats: chatsInput,
            ignoredCandidates: ignoredInput,
            signal: controller.signal,
            timeoutMs: timeoutLimit,
            maxTokens: TIDY_MAX_TOKENS
          })),
          timeoutPromise
        ]);
      } catch (error) {
        if (timer) { try { timerApi.clearTimeout(timer); } catch { /* 忽略 */ } timer = null; }
        activeControllers.delete(controller);
        if (stopped) return {status: 'stopped'};
        const code = String(error?.code || '').trim();
        if (timedOut || code === 'timedOut' || code === 'model_timeout' || code === 'aborted') {
          const last = buildLast('timed_out', {chats: chatCount, error: 'timedOut'});
          await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, failure: true});
          return {status: 'timed_out', last};
        }
        if (!manual && code === 'not_connected') {
          recordSkip(bot, info, 'no_model', {consume: every !== 'week'});
          return {status: 'skipped', reason: 'no_model'};
        }
        const errorCode = code === 'ai_invalid' ? 'invalidOutput' : (code || 'ai_failed');
        const last = buildLast('failed', {chats: chatCount, error: errorCode});
        await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, failure: true});
        return {status: 'failed', error: errorCode, last};
      }
      if (timer) { try { timerApi.clearTimeout(timer); } catch { /* 忽略 */ } timer = null; }
      activeControllers.delete(controller);
      if (stopped) return {status: 'stopped'};

      const ops = Array.isArray(response?.ops) ? response.ops : null;
      if (!ops) {
        const last = buildLast('failed', {chats: chatCount, error: 'invalidOutput'});
        await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, failure: true});
        return {status: 'failed', error: 'invalidOutput', last};
      }

      // 3. 校验（纯函数，不写文件）
      const plan = planTidyOps({
        ops,
        memoryRaw,
        existingTopics: topicsFull.map((topic) => ({name: topic.name, content: topic.content})),
        today: runDate,
        ignoredTexts: ignoredCandidates.map((item) => item.text)
      });

      if (plan.status === 'noop') {
        const last = buildLast('noop', {chats: chatCount, skipped: plan.skipped});
        const fp = computeBotFingerprint(bot.id, dir, readMemoryFile(dir));
        await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, success: true, fp});
        return {status: 'noop', last};
      }

      if (plan.status === 'rejected') {
        const last = buildLast('failed', {chats: chatCount, error: plan.rejection, skipped: plan.skipped});
        await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, failure: true});
        return {status: 'failed', error: plan.rejection, last};
      }

      // 4. 并发检查：重新读取 MEMORY.md（与快照 hash H0 比对；不同 → changed 放弃，不写任何文件）
      const currentRaw = readMemoryFile(dir);
      if (memoryLineHash(currentRaw) !== H0) {
        const last = buildLast('changed', {
          chats: chatCount,
          error: 'changed',
          skipped: [...plan.skipped, {op: 'apply', reason: 'changed'}]
        });
        await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual});
        return {status: 'changed', last};
      }

      // 5. 先写侧文件（archive / 主题追加；原子替换；已写入的副本不因后续失败回滚）
      try {
        if (plan.archiveAppend.length) writeArchiveSideFile(dir, plan.archiveAppend);
        for (const item of plan.topicAppend) writeTopicSideFile(dir, item.topic, item.lines);
      } catch (error) {
        log(`[bot] tidy side write failed bot=${bot.id} code=${error?.message || error}`);
        const last = buildLast('failed', {
          chats: chatCount,
          error: 'notApplied',
          replaced: plan.replaced,
          filed: plan.filed,
          moved: plan.moved,
          merged: plan.merged,
          skipped: plan.skipped
        });
        await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, failure: true});
        return {status: 'failed', error: 'notApplied', last};
      }

      // 6. 原子替换 MEMORY.md + 写 history {kind:'tidy-up'}（只回滚 MEMORY 的撤销语义）
      try {
        memory.applyTidyUpResult
          ? memory.applyTidyUpResult(dir, {oldRaw: memoryRaw, newRaw: plan.newRaw, now: clock()})
          : defaultBotMemory.applyTidyUpResult(dir, {oldRaw: memoryRaw, newRaw: plan.newRaw, now: clock()});
      } catch (error) {
        if (error?.code === 'changed') {
          const last = buildLast('changed', {
            chats: chatCount,
            error: 'changed',
            skipped: [...plan.skipped, {op: 'apply', reason: 'changed'}]
          });
          await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual});
          return {status: 'changed', last};
        }
        const errorCode = error?.code === 'memory_full' ? 'tooLong' : 'notApplied';
        log(`[bot] tidy apply failed bot=${bot.id} code=${String(error?.code || error?.message || 'error')}`);
        const last = buildLast('failed', {
          chats: chatCount,
          error: errorCode,
          replaced: plan.replaced,
          filed: plan.filed,
          moved: plan.moved,
          merged: plan.merged,
          skipped: plan.skipped
        });
        await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, failure: true});
        return {status: 'failed', error: errorCode, last};
      }

      // 7. 成功：写摘要、清零失败计数、更新 fingerprint
      const last = buildLast('ok', {
        chats: chatCount,
        learned: plan.learned,
        replaced: plan.replaced,
        filed: plan.filed,
        moved: plan.moved,
        merged: plan.merged,
        skipped: plan.skipped
      });
      const fp = computeBotFingerprint(bot.id, dir, plan.newRaw);
      await persistOutcome(bot.id, {last, slot: runSlot, date: runDate, consumeSlot: !manual, success: true, fp});
      log(`[bot] tidy bot=${bot.id} status=ok moved=${plan.moved} merged=${plan.merged} added=${plan.learned.length} took=${last.tookMs}ms`);
      return {status: 'ok', last};
    } catch (error) {
      log(`[bot] tidy unexpected error bot=${bot.id}: ${error?.message || error}`);
      return {status: 'failed', error: 'internal'};
    }
  }

  // 手动触发（显式用户操作：忽略 botMode / paused / memoryTidy.on）：
  // 409 tidy_running / bot_busy、503 not_connected；立即返回 {ok:true,running:true}，后台执行。
  async function startManual(rawBotId) {
    const bot = store.getBot(rawBotId);
    if (inflight.has(bot.id)) throw new BotTidyError(409, 'tidy_running', '记忆整理正在进行中');
    const token = {};
    inflight.set(bot.id, token);
    try {
      if (await botBusyFor(bot.id)) throw new BotTidyError(409, 'bot_busy', 'Bot 正在运行，请稍后再试');
      const model = modelStatus();
      if (!model.ok) throw new BotTidyError(503, 'not_connected', model.message);
    } catch (error) {
      if (inflight.get(bot.id) === token) inflight.delete(bot.id);
      throw error;
    }
    const stamp = clock();
    const every = bot.memoryTidy?.every === 'week' ? 'week' : 'night';
    const info = tidyWindowInfo(stamp, {every, at: bot.memoryTidy?.at, botId: bot.id});
    const done = spawnTidy(bot.id, token, {manual: true, slot: info.slot, date: info.date});
    return {ok: true, running: true, done};
  }

  function isRunning(botId) {
    return inflight.has(String(botId || '').trim());
  }

  function statusFor(bot) {
    const tidyUp = bot?.tidyUp || {};
    return {
      setting: bot?.memoryTidy || {on: true, every: 'night', at: '03:00'},
      last: tidyUp.last || null,
      running: inflight.has(String(bot?.id || '').trim()),
      failureCount: Number(tidyUp.failureCount) || 0,
      turnedOff: tidyUp.turnedOff === true
    };
  }

  // ---- 候选记忆 ----

  function mergeCandidateTranscript(previous, next) {
    const left = String(previous || '').trim();
    const right = String(next || '').trim();
    if (!left) return clipTail(right, CANDIDATE_TRANSCRIPT_MAX);
    if (!right) return clipTail(left, CANDIDATE_TRANSCRIPT_MAX);
    const merged = `${left}\n\n${right}`;
    return clipTail(merged, CANDIDATE_TRANSCRIPT_MAX);
  }

  function clipTail(text, max) {
    const value = String(text ?? '');
    return value.length > max ? value.slice(value.length - max) : value;
  }

  function enqueueCandidateJob(botId, entry) {
    if (stopped) return;
    const existing = candidatePending.get(botId);
    if (existing) {
      if (existing.timer) { try { timerApi.clearTimeout(existing.timer); } catch { /* 忽略 */ } }
      const elapsed = clock() - existing.firstAt;
      const wait = elapsed > 5 * 60 * 1000 ? 0 : debounceMs;
      const next = {
        firstAt: existing.firstAt,
        transcript: mergeCandidateTranscript(existing.transcript, entry.transcript),
        source: entry.source || existing.source,
        sessionId: entry.sessionId || existing.sessionId,
        timer: null
      };
      next.timer = timerApi.setTimeout(() => {
        candidatePending.delete(botId);
        void flushCandidateJob(botId, next);
      }, wait);
      try { next.timer?.unref?.(); } catch { /* 忽略 */ }
      candidatePending.set(botId, next);
      return;
    }
    const pending = {
      firstAt: clock(),
      transcript: clipTail(entry.transcript, CANDIDATE_TRANSCRIPT_MAX),
      source: entry.source || null,
      sessionId: entry.sessionId || '',
      timer: null
    };
    pending.timer = timerApi.setTimeout(() => {
      candidatePending.delete(botId);
      void flushCandidateJob(botId, pending);
    }, debounceMs);
    try { pending.timer?.unref?.(); } catch { /* 忽略 */ }
    candidatePending.set(botId, pending);
  }

  function flushCandidateJob(botId, job) {
    const previous = candidateChains.get(botId) || Promise.resolve();
    const task = previous
      .catch(() => {})
      .then(() => runCandidateJob(botId, job))
      .catch((error) => {
        log(`[bot] candidate extract bot=${botId} error=${String(error?.code || error?.message || 'error')}`);
      })
      .finally(() => {
        if (candidateChains.get(botId) === task) candidateChains.delete(botId);
        tasks.delete(task);
      });
    candidateChains.set(botId, task);
    tasks.add(task);
    return task;
  }

  async function runCandidateJob(botId, job) {
    if (stopped) return;
    let bot = null;
    try {
      bot = store.getBot(botId);
    } catch {
      return;
    }
    if (!botModeOn() || bot.memoryAutoCapture !== true) return;
    if (typeof ai?.extractMemoryCandidates !== 'function') return;
    const dir = store.botDir(botId);
    let memoryRaw = '';
    try {
      const mem = memory.readMemory(dir);
      memoryRaw = typeof mem?.memory === 'string' ? mem.memory : '';
    } catch {
      memoryRaw = readMemoryFile(dir);
    }
    let soul = '';
    try {
      soul = summarizeSoul(store.readSoul(botId), CANDIDATE_SOUL_MAX) || '';
    } catch {
      soul = '';
    }
    const transcript = clipChars(job.transcript, CANDIDATE_TRANSCRIPT_MAX).trim();
    if (!transcript) return;
    let result = null;
    try {
      result = await ai.extractMemoryCandidates({
        transcript,
        memory: clipChars(memoryRaw, CANDIDATE_MEMORY_MAX),
        soul: clipChars(soul, CANDIDATE_SOUL_MAX),
        now: clock()
      });
    } catch (error) {
      log(`[bot] candidate extract bot=${botId} error=${String(error?.code || error?.message || 'error')}`);
      return;
    }
    if (stopped) return;
    const incoming = Array.isArray(result?.candidates) ? result.candidates : [];
    if (!incoming.length) return;
    mergeCandidatesIntoStore(botId, incoming, job.source, memoryRaw);
  }

  function mergeCandidatesIntoStore(botId, incoming, source, memoryRaw) {
    const nowMs = clock();
    let data;
    try {
      data = store.readMemoryCandidates(botId);
    } catch {
      data = {version: 1, updatedAt: 0, candidates: []};
    }
    let candidates = Array.isArray(data.candidates) ? data.candidates.slice() : [];
    // 清理：ignored 保留 30 天后清理
    const cutoff = nowMs - CANDIDATE_IGNORED_DAYS * DAY_MS;
    candidates = candidates.filter((item) => !(item?.status === 'ignored' && Number(item?.createdAt) > 0 && Number(item.createdAt) < cutoff));
    const parsed = parseMemory(String(memoryRaw || ''));
    const memoryKeys = new Set();
    for (const entry of parsed.entries) {
      const key = normalizeFactText(entry.text);
      if (key) memoryKeys.add(key);
    }
    const candidateKeys = new Set();
    for (const item of candidates) {
      const key = normalizeFactText(item?.text);
      if (key) candidateKeys.add(key);
    }
    const added = [];
    for (const raw of Array.isArray(incoming) ? incoming : []) {
      if (added.length >= CANDIDATE_MAX) break;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const text = cleanCandidateText(typeof raw.text === 'string' ? raw.text : '');
      if (!text || text.length > CANDIDATE_TEXT_MAX) continue;
      if (scanSecretLine(text)) continue;
      const key = normalizeFactText(text);
      // 与任意已有候选（pending / accepted / ignored）重复即丢弃：
      // ignored 不再重新进入 pending（用户忽略的决定必须尊重），accepted 也不重复冒出。
      if (!key || memoryKeys.has(key) || candidateKeys.has(key)) continue;
      candidateKeys.add(key);
      const record = {
        id: makeCandidateId(nowMs, candidates),
        text,
        date: validDateString(raw.date) ? raw.date.trim() : '',
        reason: cleanSingleLine(typeof raw.reason === 'string' ? raw.reason : '', 200),
        source: normalizeCandidateSource(source, nowMs),
        createdAt: nowMs,
        status: 'pending'
      };
      candidates.push(record);
      added.push(record);
    }
    if (!added.length) return;
    // 待确认上限 CANDIDATE_PENDING_MAX=20：超出丢弃最旧 pending
    const pending = candidates.filter((item) => item.status === 'pending');
    if (pending.length > CANDIDATE_PENDING_MAX) {
      const sorted = pending.slice().sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.id).localeCompare(String(b.id)));
      const drop = new Set(sorted.slice(0, pending.length - CANDIDATE_PENDING_MAX).map((item) => item.id));
      candidates = candidates.filter((item) => !drop.has(item.id));
    }
    // 总记录上限 CANDIDATE_KEEP=100（保留最新）
    if (candidates.length > CANDIDATE_KEEP) {
      const indexed = candidates.map((item, index) => ({item, index}));
      indexed.sort((a, b) => (Number(a.item.createdAt) || 0) - (Number(b.item.createdAt) || 0) || a.index - b.index);
      const keep = new Set(indexed.slice(indexed.length - CANDIDATE_KEEP).map((entry) => entry.item.id));
      candidates = candidates.filter((item) => keep.has(item.id));
    }
    try {
      store.writeMemoryCandidates(botId, {candidates, updatedAt: nowMs});
    } catch (error) {
      log(`[bot] candidate write failed bot=${botId}: ${error?.message || error}`);
    }
  }

  // 回合终态挂钩（自动 run 完成 / 手动与语音 watchTurn 终态 / 外部显式调用）：
  // memoryAutoCapture 开且 Bot 模式开 → 入队 60s 防抖候选提炼（同 Bot 串行）。
  async function notifyTurnFinished(sessionId, info = {}) {
    const sid = String(sessionId || '').trim();
    const opts = isPlainObject(info) ? info : {};
    let bot = null;
    try {
      if (opts.botId) bot = store.getBot(String(opts.botId));
      else if (sid) bot = store.findBotBySession(sid);
    } catch {
      bot = null;
    }
    if (!bot) return {queued: false, reason: 'bot_not_found'};
    if (!botModeOn()) return {queued: false, reason: 'botmode'};
    if (bot.memoryAutoCapture !== true) return {queued: false, reason: 'disabled'};
    if (typeof ai?.extractMemoryCandidates !== 'function') return {queued: false, reason: 'unsupported'};
    let transcript = typeof opts.transcript === 'string' ? opts.transcript : '';
    if (!transcript && sid) transcript = await readTranscript(sid, CANDIDATE_TRANSCRIPT_MAX);
    transcript = formatOwnerYouTranscript(transcript);
    transcript = clipTail(transcript, CANDIDATE_TRANSCRIPT_MAX).trim();
    if (!transcript) return {queued: false, reason: 'empty'};
    let chat = null;
    try {
      chat = store.listChats(bot.id).find((item) => item.sessionId === sid) || null;
    } catch {
      chat = null;
    }
    const source = {
      chatId: chat?.chatId || '',
      title: chat?.title || '',
      at: Number(opts.at) || Number(chat?.lastActivityAt ?? chat?.createdAt) || clock()
    };
    enqueueCandidateJob(bot.id, {transcript, source, sessionId: sid});
    return {queued: true, botId: bot.id};
  }

  // 手动/语音回合：发送成功后轮询 getTurnStatus 直到终态，再触发候选提炼。
  function watchTurn({sessionId, turnId = '', sentAt = 0} = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || stopped) return false;
    if (typeof getTurnStatus !== 'function') return false;
    let bot = null;
    try {
      bot = store.findBotBySession(sid);
    } catch {
      bot = null;
    }
    if (!bot || bot.memoryAutoCapture !== true || !botModeOn()) return false;
    if (typeof ai?.extractMemoryCandidates !== 'function') return false;
    const tid = String(turnId || '').trim();
    const key = `${sid}|${tid}|${Number(sentAt) || 0}`;
    if (watches.has(key) || watches.size >= 200) return false;
    const started = clock();
    const entry = {timer: null};
    watches.set(key, entry);
    const finish = () => {
      if (entry.timer) {
        try { timerApi.clearTimeout(entry.timer); } catch { /* 忽略 */ }
        entry.timer = null;
      }
      watches.delete(key);
    };
    const schedule = (delay) => {
      if (stopped || !watches.has(key)) {
        finish();
        return;
      }
      entry.timer = timerApi.setTimeout(() => {
        entry.timer = null;
        void poll();
      }, delay);
      try { entry.timer?.unref?.(); } catch { /* 忽略 */ }
    };
    const poll = async () => {
      if (stopped || !watches.has(key)) {
        finish();
        return;
      }
      if (clock() - started > watchMaxMs) {
        finish();
        return;
      }
      let state = '';
      try {
        const status = await getTurnStatus({sessionId: sid, turnId: tid, sentAt: Number(sentAt) || started});
        state = String(status?.state || status?.status || '').trim().toLowerCase();
      } catch {
        state = '';
      }
      if (TERMINAL_TURN_STATES.has(state)) {
        finish();
        void notifyTurnFinished(sid, {botId: bot.id, turnId: tid, at: clock()}).catch(() => {});
        return;
      }
      schedule(turnPoll);
    };
    schedule(turnPoll);
    return true;
  }

  // ---- 候选列表 / 采纳 / 忽略（路由层） ----

  function listCandidates(rawBotId, {status = ''} = {}) {
    const bot = store.getBot(rawBotId);
    const filter = String(status || '').trim().toLowerCase();
    if (filter && !CANDIDATE_STATUSES.includes(filter)) {
      throw new BotTidyError(400, 'invalid_request', 'status 取值无效');
    }
    const data = store.readMemoryCandidates(bot.id);
    const all = Array.isArray(data.candidates) ? data.candidates.slice() : [];
    const pending = all.filter((item) => item.status === 'pending').length;
    const list = all
      .filter((item) => !filter || item.status === filter)
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) || String(b.id).localeCompare(String(a.id)));
    return {
      ok: true,
      candidates: list,
      pending,
      pendingMax: CANDIDATE_PENDING_MAX,
      updatedAt: Number(data.updatedAt) || 0
    };
  }

  // 采纳：写 MEMORY（source 'AI 提炼'、history kind:'ai'）→ 候选置 accepted；
  // 重复/满额按 addEntry 错误码（409 memory_duplicate / memory_full）传播，候选保持 pending。
  function acceptCandidate(rawBotId, cid) {
    const bot = store.getBot(rawBotId);
    const id = String(cid || '').trim();
    const data = store.readMemoryCandidates(bot.id);
    const candidates = data.candidates.slice();
    const index = candidates.findIndex((item) => item.id === id);
    if (index < 0) throw new BotTidyError(404, 'candidate_not_found', '候选记忆不存在');
    const current = candidates[index];
    if (current.status !== 'pending') {
      throw new BotTidyError(409, 'candidate_not_pending', '候选记忆已处理');
    }
    const dir = store.botDir(bot.id);
    const result = memory.addEntry(dir, {
      text: current.text,
      date: validDateString(current.date) ? current.date : undefined,
      source: CANDIDATE_SOURCE_LABEL,
      actor: 'ai'
    });
    const updated = {...current, status: 'accepted'};
    candidates[index] = updated;
    store.writeMemoryCandidates(bot.id, {candidates, updatedAt: clock()});
    return {ok: true, candidate: updated, entry: result.entry, memory: result.memory};
  }

  function ignoreCandidate(rawBotId, cid) {
    const bot = store.getBot(rawBotId);
    const id = String(cid || '').trim();
    const data = store.readMemoryCandidates(bot.id);
    const candidates = data.candidates.slice();
    const index = candidates.findIndex((item) => item.id === id);
    if (index < 0) throw new BotTidyError(404, 'candidate_not_found', '候选记忆不存在');
    const current = candidates[index];
    if (current.status === 'accepted') {
      throw new BotTidyError(409, 'candidate_not_pending', '候选记忆已采纳');
    }
    if (current.status === 'ignored') return {ok: true, candidate: current};
    const updated = {...current, status: 'ignored'};
    candidates[index] = updated;
    store.writeMemoryCandidates(bot.id, {candidates, updatedAt: clock()});
    return {ok: true, candidate: updated};
  }

  // 测试辅助：立即 flush 所有 pending 候选防抖任务。
  async function flushCandidates() {
    const entries = [...candidatePending.entries()];
    candidatePending.clear();
    const jobs = [];
    for (const [botId, pending] of entries) {
      if (pending.timer) { try { timerApi.clearTimeout(pending.timer); } catch { /* 忽略 */ } }
      jobs.push(flushCandidateJob(botId, pending));
    }
    await Promise.allSettled(jobs);
  }

  async function waitForIdle() {
    for (;;) {
      const pending = [...tasks];
      if (!pending.length) break;
      await Promise.allSettled(pending);
    }
  }

  // ---- 生命周期 ----

  function start() {
    if (stopped) stopped = false;
    if (interval) return;
    interval = timerApi.setInterval(() => { void tick(); }, intervalMs);
    try { interval?.unref?.(); } catch { /* 忽略 */ }
    void tick();
  }

  function stop() {
    stopped = true;
    if (interval) {
      try { timerApi.clearInterval(interval); } catch { /* 忽略 */ }
      interval = null;
    }
    for (const pending of candidatePending.values()) {
      if (pending.timer) { try { timerApi.clearTimeout(pending.timer); } catch { /* 忽略 */ } }
    }
    candidatePending.clear();
    for (const entry of watches.values()) {
      if (entry.timer) { try { timerApi.clearTimeout(entry.timer); } catch { /* 忽略 */ } }
    }
    watches.clear();
    for (const controller of activeControllers) {
      try { controller.abort(); } catch { /* 忽略 */ }
    }
    activeControllers.clear();
  }

  return {
    start,
    stop,
    tick,
    startManual,
    notifyTurnFinished,
    watchTurn,
    isRunning,
    statusFor,
    listCandidates,
    acceptCandidate,
    ignoreCandidate,
    flushCandidates,
    waitForIdle
  };
}

function memoryLineHash(raw) {
  return createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex').slice(0, 16);
}

export default createBotTidy;
