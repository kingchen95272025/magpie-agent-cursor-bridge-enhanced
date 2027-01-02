import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';

// Bot 长期记忆模块：MEMORY.md（一行一条事实的索引）、memory/<topic>.md 主题文件、
// memory/archive.md 归档与 memory-history.json 变更历史（含 Undo）。
//
// 文件布局（bots/<id>/ 下）：
//   MEMORY.md             固定头 + `- YYYY-MM-DD：<事实>`（可选 ` · from: <来源>`），newest-first
//   memory/<topic>.md     主题文件（文件名 [a-z0-9][a-z0-9-]*.md，archive.md 保留）
//   memory-history.json   变更历史 {version:1, entries:[...]}，保留 90 天 / 1000 条
//
// 所有服务端写入都走 applyMemoryChange（读 → 校验 → 规范化/密钥脱敏 → 原子写 →
// 写历史 → 更新进程内缓存）；读接口触发外部手改检测（记 by:{kind:'file'}，不改文件）。
// 文件 0600、目录 0700，写入用 *.tmp.<pid> + rename 原子替换。

export const MEMORY_LINE_LIMIT = 200;
export const MEMORY_CHAR_LIMIT = 16000;
export const MEMORY_ENTRY_TEXT_MAX = 500;
export const TOPIC_FILE_MAX = 16000;
export const TOPIC_FILE_LIMIT = 50;
export const MEMORY_HISTORY_DAYS = 90;
export const MEMORY_HISTORY_MAX = 1000;
export const MEMORY_HEADER = '# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n';

export const MEMORY_FILE = 'MEMORY.md';
export const MEMORY_DIR = 'memory';
export const ARCHIVE_TOPIC_NAME = 'archive.md';
export const HISTORY_FILE = 'memory-history.json';
export const SOURCE_SEPARATOR = ' · from: ';
export const SECRET_PLACEHOLDER = '[line left out: it looked like it held a secret]';
export const TOPIC_SOURCE_MAX = 60;
export const HISTORY_LIMIT_DEFAULT = 30;
export const HISTORY_LIMIT_MAX = 100;
export const ARCHIVE_BATCH_MAX = 50;
export const VERSION_CACHE_LIMIT = 16;
export const TOPIC_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*\.md$/;
export const ENTRY_ID_PATTERN = /^e-[0-9a-f]{12}(-\d+)?$/;

const HEADER_TITLE = '# Memory';
const HEADER_DESCRIPTION = 'One line per fact, newest first. Longer notes go in memory/<topic>.md.';
const HEADER_LINES = Object.freeze([HEADER_TITLE, '', HEADER_DESCRIPTION]);

// 事实列表行：只有 `- ` / `* ` 开头（允许前导空白）的行才是事实。
const LIST_LINE_RE = /^(\s*[-*]\s+)(.*)$/;
// 日期前缀（兼容全角冒号、半角冒号、短横、空格与全角破折号）。
const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:\s*[–—]\s*|[：:\-]\s*|\s+[：:\-](?:\s+|$)|\s+)(.*)$/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})\s*$/;
const RULE_LINE_RE = /^(?:-(?:\s*-){2,}|_(?:\s*_){2,}|\*(?:\s*\*){2,})\s*$/;

const WARNING_MESSAGES = Object.freeze({
  undated_line: '列表行缺少日期前缀',
  invalid_date: '日期不合法，应为有效的 YYYY-MM-DD',
  duplicate_line_removed: '重复的条目已移除（保留第一条）',
  secret_redacted: '疑似密钥已替换为占位符',
  non_list_line: '非列表行已原样保留（不计入事实）'
});

const BY_KINDS = new Set(['manual', 'ai', 'tidy-up', 'undo', 'archive', 'file']);

const DAY_MS = 24 * 60 * 60 * 1000;
const DIFF_LCS_CELL_LIMIT = 4_000_000;

export class BotMemoryError extends Error {
  constructor(status, code, message, extra = null) {
    super(message);
    this.name = 'BotMemoryError';
    this.status = status;
    this.code = code;
    if (extra && typeof extra === 'object') Object.assign(this, extra);
  }
}

function warningRecord(line, code) {
  return {line, code, message: WARNING_MESSAGES[code] || code};
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export function sha16(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

function splitRawLines(raw) {
  const text = String(raw ?? '');
  if (text === '') return [];
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function joinLines(lines) {
  return lines.length ? `${lines.join('\n')}\n` : '';
}

export function validDateString(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ''));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1];
}

function localDateString(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeBotDir(botDir) {
  if (typeof botDir !== 'string' || !botDir.trim()) {
    throw new BotMemoryError(400, 'invalid_request', 'botDir 不能为空');
  }
  return path.resolve(botDir);
}

function memoryFilePath(dir) {
  return path.join(dir, MEMORY_FILE);
}

function memoryDirPath(dir) {
  return path.join(dir, MEMORY_DIR);
}

function historyFilePath(dir) {
  return path.join(dir, HISTORY_FILE);
}

// ---------------------------------------------------------------------------
// 文本归一化 / 条目格式化
// ---------------------------------------------------------------------------

// 用于去重的归一化文本：去日期前缀与来源后缀 → 折叠空白（含全角空格）→
// 仅对 ASCII 字母小写（不做标点全半角转换，不改非 ASCII 字符）。
export function normalizeFactText(text) {
  let value = String(text ?? '');
  const trimmed = value.trim();
  const match = DATE_PREFIX_RE.exec(trimmed);
  if (match && validDateString(match[1])) value = match[2];
  const index = value.lastIndexOf(SOURCE_SEPARATOR);
  if (index >= 0) value = value.slice(0, index);
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

// 条目正文清洗：换行/制表符折叠为空格、去控制字符、去首尾空白（不截断，长度上限由调用方校验）。
function sanitizeEntryText(text) {
  return String(text ?? '')
    .replace(/[\t\r\n]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

function normalizeSource(source) {
  if (source == null) return '';
  return String(source)
    .replace(/[\t\r\n]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s*·\s*from:\s*/gi, ' · ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TOPIC_SOURCE_MAX);
}

// `- YYYY-MM-DD：<事实>` + 可选 ` · from: <来源>`（无日期/日期非法时省略日期前缀）。
export function formatEntry({date = '', text = '', source = ''} = {}) {
  const cleanText = sanitizeEntryText(text).slice(0, MEMORY_ENTRY_TEXT_MAX);
  const cleanSource = normalizeSource(source);
  // 正文里出现 ` · from: ` 且没有来源后缀时，会被解析误判为来源，做无害转义。
  const bodyText = !cleanSource ? cleanText.replace(/ · from: /g, ' · from : ') : cleanText;
  const prefix = validDateString(date) ? `- ${date}：` : '- ';
  return `${prefix}${bodyText}${cleanSource ? `${SOURCE_SEPARATOR}${cleanSource}` : ''}`;
}

// 拆一行事实正文：日期（兼容格式）、正文（去最后一个 ` · from: ` 后缀）、来源。
function parseFactBody(body) {
  const trimmed = String(body ?? '').trim();
  const match = DATE_PREFIX_RE.exec(trimmed);
  let date = '';
  let rest = trimmed;
  let warning = null;
  if (match) {
    if (validDateString(match[1])) {
      date = match[1];
      rest = match[2];
    } else {
      warning = 'invalid_date';
    }
  } else {
    warning = 'undated_line';
  }
  let source = '';
  let text = rest;
  const index = rest.lastIndexOf(SOURCE_SEPARATOR);
  if (index >= 0) {
    source = rest.slice(index + SOURCE_SEPARATOR.length).trim();
    text = rest.slice(0, index);
  }
  return {date, text: text.trim(), source, undated: date === '', warning};
}

// 条目 id：`e-` + sha256(canonicalLine=整行 trimEnd) 前 12 hex；重复行由 parseMemory 追加 `-2`/`-3`。
export function entryId(line) {
  const canonical = String(line ?? '').trimEnd();
  return `e-${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// 行分类（列表行 / 标题 / 表格 / 注释 / 分隔线 / 代码围栏）
// ---------------------------------------------------------------------------

function isRuleLine(trimmed) {
  return RULE_LINE_RE.test(trimmed);
}

function isListLineText(line) {
  const trimmed = String(line ?? '').trim();
  return LIST_LINE_RE.test(line) && !isRuleLine(trimmed);
}

function lineKinds(lines) {
  const kinds = new Array(lines.length);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (fence) {
      const close = FENCE_CLOSE_RE.exec(trimmed);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        fence = null;
        kinds[i] = {kind: 'fence'};
      } else {
        kinds[i] = {kind: 'fence-content'};
      }
      continue;
    }
    const open = FENCE_OPEN_RE.exec(trimmed);
    if (open) {
      fence = {char: open[1][0], length: open[1].length};
      kinds[i] = {kind: 'fence'};
      continue;
    }
    if (trimmed === '') {
      kinds[i] = {kind: 'blank'};
      continue;
    }
    if (trimmed.startsWith('#')) {
      kinds[i] = {kind: 'heading'};
      continue;
    }
    if (trimmed.startsWith('|')) {
      kinds[i] = {kind: 'table'};
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      kinds[i] = {kind: 'comment'};
      continue;
    }
    if (isRuleLine(trimmed)) {
      kinds[i] = {kind: 'hr'};
      continue;
    }
    const list = LIST_LINE_RE.exec(line);
    if (list) {
      kinds[i] = {kind: 'list', body: list[2]};
      continue;
    }
    kinds[i] = {kind: 'text'};
  }
  return kinds;
}

// ---------------------------------------------------------------------------
// 解析（parseMemory）
// ---------------------------------------------------------------------------

// 解析 MEMORY.md：
// - 仅列表行（`- `/`* `，允许缩进，且不在代码围栏内）是事实；
// - `- YYYY-MM-DD：<事实>` + 可选 ` · from: <来源>`（取最后一个 ` · from: ` 拆分）；
// - 无日期/日期非法的列表行仍是事实（undated:true、date:''，正文为整行内容）；
// - 同一行重复出现时 id 追加 `-2`/`-3`；parseMemory 不去重（去重在 normalizeMemory）。
export function parseMemory(raw) {
  const text = String(raw ?? '');
  const lines = splitRawLines(text);
  const kinds = lineKinds(lines);
  const entries = [];
  const warnings = [];
  const seenIds = new Map();
  for (let i = 0; i < lines.length; i++) {
    if (kinds[i].kind !== 'list') continue;
    const parsed = parseFactBody(kinds[i].body);
    const baseId = entryId(lines[i]);
    const count = (seenIds.get(baseId) || 0) + 1;
    seenIds.set(baseId, count);
    const entry = {
      id: count === 1 ? baseId : `${baseId}-${count}`,
      date: parsed.date,
      text: parsed.text,
      source: parsed.source,
      line: i + 1
    };
    if (parsed.undated) entry.undated = true;
    entries.push(entry);
    if (parsed.warning) warnings.push(warningRecord(i + 1, parsed.warning));
  }
  return {
    entries,
    warnings,
    stats: {lines: entries.length, chars: text.length}
  };
}

// ---------------------------------------------------------------------------
// 密钥扫描（scanSecretLine / redactLine / redactSecretLines）
// ---------------------------------------------------------------------------

// 四类疑似密钥形态：敏感词赋值、常见密钥前缀、PEM 私钥块、URL 凭据/查询参数。
const SECRET_PATTERNS = [
  /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization)s?\s*[:=：]\s*\S{6,}/i,
  /sk-ant-[A-Za-z0-9_-]{8,}/,
  /sk-[A-Za-z0-9_-]{8,}/,
  /xox[abprs]-[A-Za-z0-9-]{8,}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{20,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /[?&](token|key|secret|sig|signature|access_token)=[^&\s]+/i
];

export function scanSecretLine(line) {
  const text = String(line ?? '');
  if (!text) return false;
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

// 命中密钥的行换成占位符：列表行保留 `- YYYY-MM-DD：` 前缀（来源后缀一并去掉），
// 无日期列表行保留 `- `，非列表行整行替换。
export function redactLine(line) {
  const text = String(line ?? '');
  if (!scanSecretLine(text)) return text;
  const list = LIST_LINE_RE.exec(text.trimEnd());
  if (list) {
    const body = list[2].trim();
    const match = DATE_PREFIX_RE.exec(body);
    if (match && validDateString(match[1])) return `- ${match[1]}：${SECRET_PLACEHOLDER}`;
    return `- ${SECRET_PLACEHOLDER}`;
  }
  return SECRET_PLACEHOLDER;
}

// 整段文本逐行脱敏（保留换行与行尾符）。
export function redactSecretLines(text) {
  const original = String(text ?? '');
  if (!original) return original;
  return original
    .split('\n')
    .map((line) => {
      const hasCr = line.endsWith('\r');
      const body = hasCr ? line.slice(0, -1) : line;
      if (!scanSecretLine(body)) return line;
      return `${redactLine(body)}${hasCr ? '\r' : ''}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// 规范化（normalizeMemory）
// ---------------------------------------------------------------------------

// 规范化写回：
// - 补齐固定头（缺失 → 前置 `# Memory` + 空行 + 说明行）；
// - 列表标记统一 `- `、去缩进、去行尾空白；日期规范为 `YYYY-MM-DD：`，来源规范为 ` · from: `；
// - 去重保留第一条（warnings: duplicate_line_removed）；
// - 命中密钥行替换占位符（warnings: secret_redacted），并置空来源；
// - 非法行（标题/表格/注释/分隔线/代码围栏/无日期行）原样保留并回报 warnings
//   （non_list_line / undated_line / invalid_date）；warnings.line 为输入文本的行号（1 起始）。
export function normalizeMemory(raw) {
  const original = String(raw ?? '');
  const lines = splitRawLines(original);
  const kinds = lineKinds(lines);
  let firstNonBlank = 0;
  while (firstNonBlank < lines.length && lines[firstNonBlank].trim() === '') firstNonBlank++;
  let bodyStart = firstNonBlank;
  if (firstNonBlank < lines.length && lines[firstNonBlank].trim() === HEADER_TITLE) {
    let descIndex = -1;
    for (let i = firstNonBlank + 1; i < lines.length && i <= firstNonBlank + 3; i++) {
      if (lines[i].trim() === '') continue;
      if (lines[i].trim() === HEADER_DESCRIPTION) descIndex = i;
      break;
    }
    bodyStart = descIndex >= 0 ? descIndex + 1 : firstNonBlank + 1;
  }
  const warnings = [];
  const outBody = [];
  const seenTexts = new Set();
  for (let i = bodyStart; i < lines.length; i++) {
    const line = lines[i];
    const rawLineNo = i + 1;
    const info = kinds[i];
    if (info.kind === 'blank') {
      outBody.push('');
      continue;
    }
    if (info.kind === 'fence' || info.kind === 'fence-content') {
      warnings.push(warningRecord(rawLineNo, 'non_list_line'));
      if (scanSecretLine(line)) {
        outBody.push(SECRET_PLACEHOLDER);
        warnings.push(warningRecord(rawLineNo, 'secret_redacted'));
      } else {
        outBody.push(line);
      }
      continue;
    }
    if (info.kind !== 'list') {
      warnings.push(warningRecord(rawLineNo, 'non_list_line'));
      if (scanSecretLine(line)) {
        outBody.push(SECRET_PLACEHOLDER);
        warnings.push(warningRecord(rawLineNo, 'secret_redacted'));
      } else {
        outBody.push(line.trimEnd());
      }
      continue;
    }
    const body = info.body.trimEnd();
    if (scanSecretLine(line)) {
      const match = DATE_PREFIX_RE.exec(body.trim());
      const prefix = match && validDateString(match[1]) ? `- ${match[1]}：` : '- ';
      outBody.push(`${prefix}${SECRET_PLACEHOLDER}`);
      warnings.push(warningRecord(rawLineNo, 'secret_redacted'));
      continue;
    }
    const parsed = parseFactBody(body);
    const key = normalizeFactText(parsed.text);
    if (seenTexts.has(key)) {
      warnings.push(warningRecord(rawLineNo, 'duplicate_line_removed'));
      continue;
    }
    seenTexts.add(key);
    if (parsed.warning) {
      warnings.push(warningRecord(rawLineNo, parsed.warning));
      outBody.push(line.trimEnd());
      continue;
    }
    const suffix = parsed.source ? `${SOURCE_SEPARATOR}${parsed.source}` : '';
    outBody.push(`- ${parsed.date}：${parsed.text}${suffix}`);
  }
  let body = outBody;
  while (body.length && body[0].trim() === '') body = body.slice(1);
  while (body.length && body[body.length - 1].trim() === '') body = body.slice(0, -1);
  const out = body.length ? [...HEADER_LINES, '', ...body] : [...HEADER_LINES];
  const text = `${out.join('\n')}\n`;
  const parsedOut = parseMemory(text);
  return {
    text,
    entries: parsedOut.entries,
    warnings,
    changed: text !== original,
    stats: {lines: parsedOut.stats.lines, chars: text.length}
  };
}

// ---------------------------------------------------------------------------
// 插入（insertEntry）/ 行级 diff（diffLines）
// ---------------------------------------------------------------------------

// 新条目插到第一条列表行（围栏外）之前；无列表行时追加在头部块之后（与上一行空一行分隔）。
export function insertEntry(lines, line) {
  const input = Array.isArray(lines) ? lines.map((item) => String(item ?? '')) : splitRawLines(lines);
  const entryLine = String(line ?? '').trimEnd();
  const kinds = lineKinds(input);
  for (let i = 0; i < input.length; i++) {
    if (kinds[i].kind === 'list') {
      return [...input.slice(0, i), entryLine, ...input.slice(i)];
    }
  }
  const out = [...input];
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  if (out.length) out.push('');
  out.push(entryLine);
  return out;
}

// 行级 diff：`added[]` / `removed[]` 每项 `{line, after}`。
// 只比较非空行（空行是与布局相关的分隔，不进入变更记录，避免首条插入/删除时多出空行记录）；
// `after` = 该行之前最近的「非空行」（新文件中的前一行用于 added，旧文件中的前一行用于 removed；
// 首条列表行前插入时自然得到固定说明行；文件开头无前驱时为空串）。
// 正常文件走 LCS；超大输入退化为前后缀对比（MEMORY.md 有 16000 字符上限，不会触发）。
export function diffLines(oldRaw, newRaw) {
  const collect = (raw) => {
    const items = [];
    for (const line of splitRawLines(raw)) {
      if (line.trim() === '') continue;
      items.push({line, after: items.length ? items[items.length - 1].line : ''});
    }
    return items;
  };
  const a = collect(oldRaw);
  const b = collect(newRaw);
  const aLines = a.map((item) => item.line);
  const bLines = b.map((item) => item.line);
  const added = [];
  const removed = [];
  if (aLines.length * bLines.length > DIFF_LCS_CELL_LIMIT) {
    let prefix = 0;
    while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < aLines.length - prefix &&
      suffix < bLines.length - prefix &&
      aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
    ) suffix++;
    for (let i = prefix; i < aLines.length - suffix; i++) removed.push({line: a[i].line, after: a[i].after});
    for (let j = prefix; j < bLines.length - suffix; j++) added.push({line: b[j].line, after: b[j].after});
    return {added, removed};
  }
  const n = aLines.length;
  const m = bLines.length;
  const dp = Array.from({length: n + 1}, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = aLines[i] === bLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aLines[i] === bLines[j]) {
      i++;
      j++;
      continue;
    }
    if (dp[i + 1][j] >= dp[i][j + 1]) {
      removed.push({line: a[i].line, after: a[i].after});
      i++;
    } else {
      added.push({line: b[j].line, after: b[j].after});
      j++;
    }
  }
  while (i < n) {
    removed.push({line: a[i].line, after: a[i].after});
    i++;
  }
  while (j < m) {
    added.push({line: b[j].line, after: b[j].after});
    j++;
  }
  return {added, removed};
}

// ---------------------------------------------------------------------------
// 动态围栏
// ---------------------------------------------------------------------------

// 统计内容中「以 `>` 为行首（允许前导空白）的连续行段」里行首连续 `>` 字符数之和的最大值 `r`，
// 围栏长度 `n = max(3, r + 1)`：开头 `<`×n、结尾 `>`×n。
// 因为任意内容行的行首 `>` 个数 ≤ r < n，且以 `>` 开头的连续行数 ≤ r < n，
// 内容中不可能出现等于或前缀于闭合围栏的行，闭合位置唯一。
// 例：无 `>` → 3；一行 `>>>` → 4；一行 `>>>>` → 5；连续 10 行 `>` → 11；`> > >`（单行）→ 3。
export function dynamicFence(content) {
  // 与 control/bot-context.js 的统一规则：取「连续以 >（trimStart 后）开头的行数」与
  // 「单行 trimStart 后连续 > 字符数」的较大值 r，围栏长度 n = max(3, r + 1)。
  const lines = String(content ?? '').split(/\r?\n/);
  let maxLineRun = 0;
  let currentLineRun = 0;
  let maxLeadingGt = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('>')) {
      currentLineRun = 0;
      continue;
    }
    currentLineRun += 1;
    if (currentLineRun > maxLineRun) maxLineRun = currentLineRun;
    const depth = /^>+/.exec(trimmed)[0].length;
    if (depth > maxLeadingGt) maxLeadingGt = depth;
  }
  const length = Math.max(3, Math.max(maxLineRun, maxLeadingGt) + 1);
  return {open: '<'.repeat(length), close: '>'.repeat(length), length};
}

// ---------------------------------------------------------------------------
// 文件 IO / 原子写 / 进程内缓存
// ---------------------------------------------------------------------------

function ensureDir(dir) {
  let created = false;
  try {
    const stat = fs.statSync(dir);
    if (stat.isDirectory()) return;
    created = false;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    created = true;
  }
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  if (created) {
    try { fs.chmodSync(dir, 0o700); } catch { /* 保留既有权限即可 */ }
  }
}

function atomicWrite(filePath, text) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, {encoding: 'utf8', mode: 0o600});
    try { fs.chmodSync(tmp, 0o600); } catch { /* 已设 mode */ }
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* 已设 mode */ }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败忽略 */ }
    throw error;
  }
}

function readFileIfExists(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return {exists: false, raw: '', mtimeMs: null};
    return {exists: true, raw: fs.readFileSync(filePath, 'utf8'), mtimeMs: stat.mtimeMs};
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return {exists: false, raw: '', mtimeMs: null};
    throw error;
  }
}

// 进程内缓存：每个 botDir 一份基线（已知文件内容/哈希，用于外部手改检测）与
// 按哈希索引的版本缓存（LRU 16，含 MEMORY 与主题原文，不落盘）。
const botCaches = new Map();

function cacheFor(dir) {
  let cache = botCaches.get(dir);
  if (!cache) {
    cache = {baselineHash: null, baselineRaw: null, versions: new Map()};
    botCaches.set(dir, cache);
  }
  return cache;
}

export function rememberVersion(botDir, raw, hash) {
  const dir = normalizeBotDir(botDir);
  const text = String(raw ?? '');
  const key = typeof hash === 'string' && hash ? hash : sha16(text);
  const versions = cacheFor(dir).versions;
  if (versions.has(key)) versions.delete(key);
  versions.set(key, text);
  while (versions.size > VERSION_CACHE_LIMIT) {
    const oldest = versions.keys().next().value;
    versions.delete(oldest);
  }
  return key;
}

export function versionByHash(botDir, hash) {
  if (typeof hash !== 'string' || !hash) return null;
  const dir = normalizeBotDir(botDir);
  const cache = botCaches.get(dir);
  if (!cache || !cache.versions.has(hash)) return null;
  const versions = cache.versions;
  const value = versions.get(hash);
  versions.delete(hash);
  versions.set(hash, value);
  return value;
}

// 清理某个 Bot 的进程内缓存（DELETE /bots/:id 时调用）；不传参清空全部。
export function forgetBotCache(botDir) {
  if (botDir == null) {
    botCaches.clear();
    return;
  }
  botCaches.delete(normalizeBotDir(botDir));
}

// ---------------------------------------------------------------------------
// 历史（memory-history.json）
// ---------------------------------------------------------------------------

function loadHistory(dir) {
  const file = readFileIfExists(historyFilePath(dir));
  if (!file.exists || !file.raw.trim()) return {version: 1, entries: []};
  try {
    const parsed = JSON.parse(file.raw);
    const entries = parsed && Array.isArray(parsed.entries)
      ? parsed.entries.filter((item) => item && typeof item === 'object')
      : [];
    return {version: 1, entries};
  } catch {
    return {version: 1, entries: []};
  }
}

function saveHistory(dir, history) {
  atomicWrite(historyFilePath(dir), `${JSON.stringify({version: 1, entries: history.entries}, null, 2)}\n`);
}

function normalizeBy(by) {
  const out = {kind: 'manual'};
  if (by && typeof by === 'object') {
    if (BY_KINDS.has(by.kind)) out.kind = by.kind;
    if (typeof by.actor === 'string' && by.actor.trim()) out.actor = by.actor.trim();
    if (typeof by.source === 'string' && by.source.trim()) out.source = by.source.trim();
    if (typeof by.of === 'string' && by.of) out.of = by.of;
  }
  return out;
}

function normalizeRecord(record) {
  if (typeof record === 'string') return {line: record, after: ''};
  if (!record || typeof record !== 'object' || typeof record.line !== 'string') return null;
  return {line: record.line, after: typeof record.after === 'string' ? record.after : ''};
}

function normalizeChange(change) {
  const added = Array.isArray(change?.added) ? change.added.map(normalizeRecord).filter(Boolean) : [];
  const removed = Array.isArray(change?.removed) ? change.removed.map(normalizeRecord).filter(Boolean) : [];
  return {added, removed};
}

function cloneData(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function pruneEntries(entries, now) {
  const cutoff = now - MEMORY_HISTORY_DAYS * DAY_MS;
  let list = entries.filter((entry) => {
    const at = Number(entry?.at);
    return !Number.isFinite(at) || at >= cutoff;
  });
  if (list.length > MEMORY_HISTORY_MAX) list = list.slice(list.length - MEMORY_HISTORY_MAX);
  return list;
}

function newHistoryId(at, entries) {
  const existing = new Set((entries || []).map((item) => item?.id));
  let id = '';
  do {
    id = `h-${at}-${randomBytes(2).toString('hex')}`;
  } while (existing.has(id));
  return id;
}

// 历史变更里的行同样不落密钥原文：命中密钥的行替换为占位符，并标记 secret。
function redactChangeRecords(change) {
  let secret = false;
  const convert = (record) => {
    let line = record.line;
    if (scanSecretLine(line)) {
      secret = true;
      line = redactLine(line);
    }
    let after = record.after;
    if (typeof after === 'string' && after && scanSecretLine(after)) {
      secret = true;
      after = redactLine(after);
    }
    return {line, after: typeof after === 'string' ? after : ''};
  };
  const added = Array.isArray(change?.added) ? change.added.map(normalizeRecord).filter(Boolean).map(convert) : [];
  const removed = Array.isArray(change?.removed) ? change.removed.map(normalizeRecord).filter(Boolean).map(convert) : [];
  return {change: {added, removed}, secret};
}

// 追加一条历史记录（自动生成 id、按 90 天 / 1000 条清理），返回写入的记录。
export function appendHistory(botDir, entry = {}, options = {}) {
  const dir = normalizeBotDir(botDir);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const history = loadHistory(dir);
  const at = Number.isFinite(entry.at) ? entry.at : now;
  const id = typeof entry.id === 'string' && entry.id ? entry.id : newHistoryId(at, history.entries);
  const record = {
    id,
    at,
    by: normalizeBy(entry.by),
    change: normalizeChange(entry.change),
    undoable: entry.undoable === true
  };
  history.entries = pruneEntries([...history.entries, record], now);
  saveHistory(dir, history);
  return record;
}

// 清理历史：先删超过 90 天的，再只保留最新 1000 条（超出的从最旧删）。
export function pruneHistory(botDir, now = Date.now()) {
  const dir = normalizeBotDir(botDir);
  const time = Number.isFinite(now) ? now : Date.now();
  const history = loadHistory(dir);
  const before = history.entries.length;
  const entries = pruneEntries(history.entries, time);
  const removed = before - entries.length;
  if (removed > 0) {
    history.entries = entries;
    saveHistory(dir, history);
  }
  return {ok: true, removed, remaining: entries.length};
}

// 读取历史（新 → 旧）：limit 1–100 默认 30；before 为游标（某条 entry.id，返回比它更旧的条目）。
export function readHistory(botDir, options = {}) {
  const dir = normalizeBotDir(botDir);
  const history = loadHistory(dir);
  const total = history.entries.length;
  const undoableCount = history.entries.filter((entry) => entry && entry.undoable === true).length;
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(HISTORY_LIMIT_MAX, Math.max(1, Math.trunc(rawLimit)))
    : HISTORY_LIMIT_DEFAULT;
  const newestFirst = history.entries.slice().reverse();
  let list = newestFirst;
  if (typeof options.before === 'string' && options.before) {
    const index = newestFirst.findIndex((entry) => entry.id === options.before);
    if (index < 0) throw new BotMemoryError(404, 'history_not_found', '没有找到指定的历史游标');
    list = newestFirst.slice(index + 1);
  }
  return {
    ok: true,
    entries: list.slice(0, limit).map((entry) => cloneData(entry)),
    undoableCount,
    total
  };
}

// ---------------------------------------------------------------------------
// 外部手改检测
// ---------------------------------------------------------------------------

// 读取/写入前与进程内基线比对：hash 变化（非服务端写入）→ 记一条 by:{kind:'file'} 历史，
// 不回填、不改写文件；同一内容 hash 只记一次；首次读取仅建立基线。
export function syncExternalMemory(botDir, options = {}) {
  const dir = normalizeBotDir(botDir);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cache = cacheFor(dir);
  const file = readFileIfExists(memoryFilePath(dir));
  const currentRaw = file.exists ? file.raw : MEMORY_HEADER;
  const currentHash = sha16(currentRaw);
  if (cache.baselineHash == null) {
    cache.baselineHash = currentHash;
    cache.baselineRaw = currentRaw;
    rememberVersion(dir, currentRaw, currentHash);
    return {ok: true, changed: false, recorded: false, hash: currentHash};
  }
  if (cache.baselineHash === currentHash) {
    rememberVersion(dir, currentRaw, currentHash);
    return {ok: true, changed: false, recorded: false, hash: currentHash};
  }
  const previousRaw = cache.baselineRaw ?? '';
  const diff = diffLines(previousRaw, currentRaw);
  const redacted = redactChangeRecords(diff);
  const hasLines = redacted.change.added.length + redacted.change.removed.length > 0;
  const record = appendHistory(dir, {
    at: now,
    by: {kind: 'file'},
    change: redacted.change,
    undoable: hasLines && !redacted.secret
  }, {now});
  rememberVersion(dir, previousRaw);
  cache.baselineHash = currentHash;
  cache.baselineRaw = currentRaw;
  rememberVersion(dir, currentRaw, currentHash);
  return {ok: true, changed: true, recorded: true, hash: currentHash, historyEntry: record};
}

// ---------------------------------------------------------------------------
// MEMORY.md 读写与变更
// ---------------------------------------------------------------------------

function statsFor(text, parsed) {
  return {
    lines: parsed.stats.lines,
    chars: text.length,
    lineLimit: MEMORY_LINE_LIMIT,
    charLimit: MEMORY_CHAR_LIMIT
  };
}

function enforceLimits(text, parsed) {
  if (parsed.stats.lines > MEMORY_LINE_LIMIT || text.length > MEMORY_CHAR_LIMIT) {
    throw new BotMemoryError(
      409,
      'memory_full',
      `记忆已满（最多 ${MEMORY_LINE_LIMIT} 条事实、${MEMORY_CHAR_LIMIT} 字符），请删除、归档或等待整理`,
      {lines: parsed.stats.lines, chars: text.length, lineLimit: MEMORY_LINE_LIMIT, charLimit: MEMORY_CHAR_LIMIT}
    );
  }
}

// 原子写 MEMORY.md 并同步进程内基线/版本缓存（服务端自身写入不会触发 file 历史）。
export function writeMemoryAtomic(botDir, text) {
  const dir = normalizeBotDir(botDir);
  const value = String(text ?? '');
  ensureDir(dir);
  atomicWrite(memoryFilePath(dir), value);
  const cache = cacheFor(dir);
  cache.baselineHash = sha16(value);
  cache.baselineRaw = value;
  rememberVersion(dir, value, cache.baselineHash);
  return {ok: true, memory: value, memoryHash: cache.baselineHash, hash: cache.baselineHash};
}

// 读取 MEMORY.md（触发外部手改检测）。文件不存在时按固定头返回。
export function readMemory(botDir) {
  const dir = normalizeBotDir(botDir);
  syncExternalMemory(dir);
  const file = readFileIfExists(memoryFilePath(dir));
  const memory = file.exists ? file.raw : MEMORY_HEADER;
  const parsed = parseMemory(memory);
  const memoryHash = sha16(memory);
  return {
    ok: true,
    exists: file.exists,
    memory,
    memoryHash,
    hash: memoryHash,
    updatedAt: file.mtimeMs,
    entries: parsed.entries,
    warnings: parsed.warnings,
    stats: statsFor(memory, parsed)
  };
}

function assertExpectedHash(currentHash, expectedHash) {
  if (expectedHash == null || expectedHash === '') return;
  if (String(expectedHash) !== currentHash) {
    throw new BotMemoryError(409, 'memory_conflict', '记忆已在别处被修改，请刷新后重试', {currentHash});
  }
}

// 统一写入临界区：读（含外部手改检测）→ mutator 产生新的 MEMORY 文本 → 规范化/密钥脱敏 →
// 上限校验 → 原子写 → 写 history（change 由 diffLines(old,new) 计算，含密钥则 undoable:false）。
// mutator(context) 返回：
//   - 字符串 或 {memory, ...extras}：新的完整 MEMORY 文本（extras 原样合并进结果）；
//   - null / undefined / false：不做变更。
// context = {exists, raw, memory, hash, memoryHash, entries, warnings, stats, lines}。
export function applyMemoryChange(botDir, mutator, options = {}) {
  const dir = normalizeBotDir(botDir);
  if (typeof mutator !== 'function') throw new BotMemoryError(400, 'invalid_request', 'mutator 必须是函数');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const by = normalizeBy(options.by);
  syncExternalMemory(dir, {now});
  const file = readFileIfExists(memoryFilePath(dir));
  const raw = file.exists ? file.raw : MEMORY_HEADER;
  const parsed = parseMemory(raw);
  const currentHash = sha16(raw);
  const context = {
    exists: file.exists,
    raw,
    memory: raw,
    hash: currentHash,
    memoryHash: currentHash,
    entries: parsed.entries,
    warnings: parsed.warnings,
    stats: statsFor(raw, parsed),
    lines: splitRawLines(raw)
  };
  const outcome = mutator(context);
  if (outcome == null || outcome === false) {
    return {
      ok: true,
      changed: false,
      memory: raw,
      memoryHash: currentHash,
      hash: currentHash,
      entries: parsed.entries,
      warnings: parsed.warnings,
      stats: context.stats
    };
  }
  let proposed;
  let extras = {};
  if (typeof outcome === 'string') {
    proposed = outcome;
  } else if (outcome && typeof outcome === 'object' && typeof (outcome.memory ?? outcome.raw) === 'string') {
    proposed = outcome.memory ?? outcome.raw;
    const {memory: _memory, raw: _raw, ...rest} = outcome;
    extras = rest;
  } else {
    throw new BotMemoryError(400, 'invalid_request', 'mutator 返回值无效');
  }
  const normalized = normalizeMemory(proposed);
  enforceLimits(normalized.text, {stats: {lines: normalized.stats.lines}});
  const nextHash = sha16(normalized.text);
  const stats = {
    lines: normalized.stats.lines,
    chars: normalized.text.length,
    lineLimit: MEMORY_LINE_LIMIT,
    charLimit: MEMORY_CHAR_LIMIT
  };
  if (normalized.text === raw) {
    return {
      ...extras,
      ok: true,
      changed: false,
      memory: normalized.text,
      memoryHash: nextHash,
      hash: nextHash,
      entries: normalized.entries,
      warnings: normalized.warnings,
      stats
    };
  }
  const diff = diffLines(raw, normalized.text);
  const redacted = redactChangeRecords(diff);
  const hasChanges = redacted.change.added.length + redacted.change.removed.length > 0;
  const hasSecret = redacted.secret || normalized.warnings.some((item) => item.code === 'secret_redacted');
  writeMemoryAtomic(dir, normalized.text);
  const historyEntry = appendHistory(dir, {
    at: now,
    by,
    change: redacted.change,
    undoable: !hasSecret && hasChanges
  }, {now});
  return {
    ...extras,
    ok: true,
    changed: true,
    memory: normalized.text,
    memoryHash: nextHash,
    hash: nextHash,
    entries: normalized.entries,
    warnings: normalized.warnings,
    stats,
    history: historyEntry
  };
}

function requireEntryText(text) {
  if (typeof text !== 'string') throw new BotMemoryError(400, 'invalid_request', 'text 必须是字符串');
  const clean = sanitizeEntryText(text);
  if (!clean) throw new BotMemoryError(400, 'invalid_request', 'text 不能为空');
  if (clean.length > MEMORY_ENTRY_TEXT_MAX) {
    throw new BotMemoryError(400, 'invalid_request', `text 不能超过 ${MEMORY_ENTRY_TEXT_MAX} 字符`);
  }
  return clean;
}

function requireEntryDate(date) {
  if (date == null || date === '') return null;
  if (typeof date !== 'string' || !validDateString(date.trim())) {
    throw new BotMemoryError(400, 'invalid_request', 'date 需为有效的 YYYY-MM-DD');
  }
  return date.trim();
}

// 历史归属：actor:'ai' → {kind:'ai', source:source||'AI 整理'}；其余 → {kind:'manual', actor?}。
function entryHistoryBy(actor, source) {
  const value = typeof actor === 'string' ? actor.trim() : '';
  if (value === 'ai') {
    return {kind: 'ai', source: source || 'AI 整理'};
  }
  const out = {kind: 'manual'};
  if (value) out.actor = value;
  return out;
}

function locateEntry(result, expected) {
  const lines = splitRawLines(result.memory || '');
  const lineIndex = lines.indexOf(expected.line);
  if (lineIndex >= 0) {
    const byLine = result.entries.find((entry) => entry.line === lineIndex + 1);
    if (byLine) return byLine;
  }
  const match = result.entries.find((entry) =>
    entry.text === expected.text &&
    entry.date === (expected.date || '') &&
    entry.source === (expected.source || '')
  );
  if (match) return match;
  return {
    id: entryId(expected.line),
    date: expected.date || '',
    text: expected.text,
    source: expected.source || '',
    line: lineIndex >= 0 ? lineIndex + 1 : 0
  };
}

// 手动添加 / AI 采纳：按归一化正文去重（409 memory_duplicate）、前插、写 history。
export function addEntry(botDir, options = {}) {
  const cleanText = requireEntryText(options.text);
  const providedDate = requireEntryDate(options.date);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const date = providedDate || localDateString(new Date(now));
  const cleanSource = normalizeSource(options.source);
  const formattedLine = formatEntry({date, text: cleanText, source: cleanSource});
  const normalizedKey = normalizeFactText(cleanText);
  const result = applyMemoryChange(botDir, (current) => {
    const duplicate = current.entries.find((entry) => normalizeFactText(entry.text) === normalizedKey);
    if (duplicate) {
      throw new BotMemoryError(409, 'memory_duplicate', '这条事实已在记忆中', {duplicate: true, entry: duplicate});
    }
    return {memory: joinLines(insertEntry(current.lines, formattedLine))};
  }, {by: entryHistoryBy(options.actor, cleanSource), now});
  const secret = scanSecretLine(formattedLine);
  const finalLine = secret ? redactLine(formattedLine) : formattedLine;
  const entry = locateEntry(result, {
    line: finalLine,
    text: secret ? SECRET_PLACEHOLDER : cleanText,
    date,
    source: secret ? '' : cleanSource
  });
  return {...result, entry};
}

// 编辑条目正文：保留原日期与来源后缀；与其他条目归一化重复 → 409 memory_duplicate。
export function editEntry(botDir, targetId, options = {}) {
  const cleanText = requireEntryText(options.text);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const normalizedKey = normalizeFactText(cleanText);
  let finalLine = '';
  let formatted = '';
  let targetSnapshot = null;
  const result = applyMemoryChange(botDir, (current) => {
    assertExpectedHash(current.hash, options.expectedHash);
    const target = current.entries.find((entry) => entry.id === targetId);
    if (!target) throw new BotMemoryError(404, 'memory_entry_not_found', '记忆条目不存在');
    const duplicate = current.entries.find(
      (entry) => entry.id !== targetId && normalizeFactText(entry.text) === normalizedKey
    );
    if (duplicate) {
      throw new BotMemoryError(409, 'memory_duplicate', '这条事实已在记忆中', {duplicate: true, entry: duplicate});
    }
    targetSnapshot = target;
    formatted = formatEntry({date: target.date, text: cleanText, source: target.source});
    finalLine = scanSecretLine(formatted) ? redactLine(formatted) : formatted;
    const lines = current.lines.slice();
    const index = target.line - 1;
    if (index < 0 || index >= lines.length) {
      throw new BotMemoryError(404, 'memory_entry_not_found', '记忆条目不存在');
    }
    lines[index] = formatted;
    return {memory: joinLines(lines)};
  }, {by: entryHistoryBy(options.actor, ''), now});
  const secret = formatted ? scanSecretLine(formatted) : false;
  const entry = targetSnapshot
    ? locateEntry(result, {
        line: finalLine,
        text: secret ? SECRET_PLACEHOLDER : cleanText,
        date: targetSnapshot.date,
        source: secret ? '' : targetSnapshot.source
      })
    : null;
  return {...result, entry};
}

// 删除条目（按 id 定位当前行并移除）。
export function deleteEntry(botDir, targetId, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  return applyMemoryChange(botDir, (current) => {
    assertExpectedHash(current.hash, options.expectedHash);
    const target = current.entries.find((entry) => entry.id === targetId);
    if (!target) throw new BotMemoryError(404, 'memory_entry_not_found', '记忆条目不存在');
    const lines = current.lines.slice();
    const index = target.line - 1;
    if (index < 0 || index >= lines.length) {
      throw new BotMemoryError(404, 'memory_entry_not_found', '记忆条目不存在');
    }
    lines.splice(index, 1);
    return {memory: joinLines(lines)};
  }, {by: entryHistoryBy(options.actor, ''), now});
}

function appendArchive(dir, movedLines) {
  const memoryDir = memoryDirPath(dir);
  const archivePath = path.join(memoryDir, ARCHIVE_TOPIC_NAME);
  const existing = readFileIfExists(archivePath);
  let text;
  if (!existing.exists || existing.raw === '') {
    text = `# Archive\n\n${movedLines.join('\n')}\n`;
  } else {
    const base = existing.raw.endsWith('\n') ? existing.raw : `${existing.raw}\n`;
    text = `${base}${movedLines.join('\n')}\n`;
  }
  ensureDir(dir);
  ensureDir(memoryDir);
  atomicWrite(archivePath, text);
  return {archiveBytes: Buffer.byteLength(text, 'utf8')};
}

// 手动归档：把条目行追加到 memory/archive.md（行尾 ` · moved`）并从 MEMORY.md 移除；
// 任一 id 不存在 → 404 且整个操作不写；一次最多 50 个 id。
export function archiveEntries(botDir, entryIds, options = {}) {
  const dir = normalizeBotDir(botDir);
  if (!Array.isArray(entryIds) || entryIds.length === 0) {
    throw new BotMemoryError(400, 'invalid_request', 'entryIds 不能为空');
  }
  if (entryIds.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new BotMemoryError(400, 'invalid_request', 'entryIds 必须是条目 id 字符串数组');
  }
  const ids = [...new Set(entryIds.map((id) => id.trim()))];
  if (ids.length > ARCHIVE_BATCH_MAX) {
    throw new BotMemoryError(400, 'invalid_request', `一次最多归档 ${ARCHIVE_BATCH_MAX} 条`);
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const actor = typeof options.actor === 'string' && options.actor.trim() ? options.actor.trim() : '';
  const by = actor ? {kind: 'archive', actor} : {kind: 'archive'};
  return applyMemoryChange(dir, (current) => {
    const byId = new Map(current.entries.map((entry) => [entry.id, entry]));
    const selected = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry) throw new BotMemoryError(404, 'memory_entry_not_found', '记忆条目不存在', {entryId: id});
      selected.push(entry);
    }
    selected.sort((a, b) => a.line - b.line);
    const lines = current.lines;
    const removedIndexes = new Set(selected.map((entry) => entry.line - 1));
    const movedLines = selected.map((entry) => `${redactLine(lines[entry.line - 1] ?? '')} · moved`);
    const {archiveBytes} = appendArchive(dir, movedLines);
    const remaining = lines.filter((_, index) => !removedIndexes.has(index));
    return {memory: joinLines(remaining), archived: selected.length, archiveBytes};
  }, {by, now});
}

// 全文保存（PUT）：规范化（补齐头行、* → -、日期/来源规范、去重、非法行保留、密钥行替换）+
// 上限校验 + diff 写历史；expectedHash 不符 → 409 memory_conflict。
export function putMemory(botDir, options = {}) {
  if (typeof options.memory !== 'string') {
    throw new BotMemoryError(400, 'invalid_request', 'memory 必须是字符串');
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const proposed = options.memory;
  return applyMemoryChange(botDir, (current) => {
    assertExpectedHash(current.hash, options.expectedHash);
    return {memory: proposed};
  }, {by: entryHistoryBy(options.actor, ''), now});
}

// ---------------------------------------------------------------------------
// tidy-up 应用（二期）：校验并发后原子替换 MEMORY.md 并写 kind:'tidy-up' 历史
// ---------------------------------------------------------------------------

// 由 control/bot-tidy.js 在写完侧文件（archive/topic 副本）后调用：
// 1) 重读当前 MEMORY.md，与旧快照 hash 不一致 → 抛 409 changed（不写任何文件）；
// 2) 上限校验（200 行 / 16000 字符，超限抛 memory_full，由调用方映射 tooLong）；
// 3) 原子写 newRaw（不做 normalize，保留未改动行原文，保证 undo 锚点一致）；
// 4) 写 memory-history.json：{by:{kind:'tidy-up'}, change:diff(old,new)}，
//    含疑似密钥（记录被脱敏）时 undoable:false，否则 undoable:true。
// 撤销走通用 undoHistoryEntry：只回滚 MEMORY.md（主题/归档副本保留），
// 目标行被后续变更覆盖时返回 409 undo_superseded。
export function applyTidyUpResult(botDir, {oldRaw = '', newRaw = '', now} = {}) {
  const dir = normalizeBotDir(botDir);
  const stamp = Number.isFinite(now) ? now : Date.now();
  const before = String(oldRaw ?? '');
  const after = String(newRaw ?? '');
  const file = readFileIfExists(memoryFilePath(dir));
  const currentRaw = file.exists ? file.raw : MEMORY_HEADER;
  if (sha16(currentRaw) !== sha16(before)) {
    throw new BotMemoryError(409, 'changed', '记忆在整理期间被修改，已放弃本次整理');
  }
  const parsed = parseMemory(after);
  enforceLimits(after, parsed);
  writeMemoryAtomic(dir, after);
  const diff = diffLines(before, after);
  const redacted = redactChangeRecords(diff);
  const hasChanges = redacted.change.added.length + redacted.change.removed.length > 0;
  const hasSecret = redacted.secret;
  const historyEntry = appendHistory(dir, {
    at: stamp,
    by: {kind: 'tidy-up'},
    change: redacted.change,
    undoable: hasChanges && !hasSecret
  }, {now: stamp});
  return {
    ok: true,
    changed: hasChanges,
    memory: after,
    memoryHash: sha16(after),
    hash: sha16(after),
    historyEntry
  };
}

// ---------------------------------------------------------------------------
// 撤销（undoHistoryEntry）
// ---------------------------------------------------------------------------

function firstListLineIndex(lines) {
  const kinds = lineKinds(lines);
  for (let i = 0; i < lines.length; i++) {
    if (kinds[i].kind === 'list') return i;
  }
  return -1;
}

// 把 removed 行插回 after 锚点之后：
// - 锚点为空串 / 固定说明行 / `# Memory` → 首个列表行之前；无列表行则追加在头部块后；
// - 锚点是列表行 → 紧接其后；
// - 其他非列表行 → 跳过锚点后的空行再插入（还原 header 与条目间的空行布局）。
function insertRestoredLine(lines, after, line) {
  const anchor = typeof after === 'string' ? after : '';
  if (!anchor || anchor === HEADER_DESCRIPTION || anchor === HEADER_TITLE) {
    const listIndex = firstListLineIndex(lines);
    if (listIndex >= 0) {
      lines.splice(listIndex, 0, line);
      return true;
    }
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(line);
    return true;
  }
  const index = lines.indexOf(anchor);
  if (index < 0) return false;
  if (isListLineText(anchor)) {
    lines.splice(index + 1, 0, line);
    return true;
  }
  let position = index + 1;
  while (position < lines.length && lines[position].trim() === '') position++;
  lines.splice(position, 0, line);
  return true;
}

// 撤销一条历史记录：
// 1) 校验 undoable、是否已撤销；2) 校验行与当前 MEMORY.md 一致（added 存在且次数足够、
//    removed 不存在、非空锚点仍存在）；不一致 → 409 undo_stale（tidy-up 条目 → undo_superseded）；
// 3) 反向应用（移除 added、按锚点插回 removed）；4) 校验上限后原子写；
// 5) 追加反向条目 {by:{kind:'undo', of:<id>}, change:{added:removed, removed:added}, undoable:false}。
export function undoHistoryEntry(botDir, historyId, options = {}) {
  const dir = normalizeBotDir(botDir);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  syncExternalMemory(dir, {now});
  const history = loadHistory(dir);
  const target = history.entries.find((entry) => entry.id === historyId);
  if (!target) throw new BotMemoryError(404, 'history_not_found', '没有这条记忆历史记录');
  const change = normalizeChange(target.change);
  if (target.undoable !== true) {
    const secretEntry = [...change.added, ...change.removed].some(
      (record) => record.line.includes(SECRET_PLACEHOLDER) || scanSecretLine(record.line)
    );
    const undoRecord = target.by?.kind === 'undo';
    const message = secretEntry
      ? '该变更含疑似密钥，不能撤销'
      : undoRecord
        ? '撤销记录不能再撤销'
        : '该变更不可撤销';
    throw new BotMemoryError(409, 'undo_not_possible', message, {
      reason: secretEntry ? 'secret' : undoRecord ? 'undo_entry' : 'not_undoable'
    });
  }
  const alreadyUndone = history.entries.some(
    (entry) => entry?.by?.kind === 'undo' && entry.by.of === target.id
  );
  if (alreadyUndone) {
    throw new BotMemoryError(409, 'undo_not_possible', '该变更已被撤销，不能再次撤销', {reason: 'already_undone'});
  }
  const isTidyUp = target.by?.kind === 'tidy-up';
  const staleCode = isTidyUp ? 'undo_superseded' : 'undo_stale';
  const staleMessage = isTidyUp ? '记忆整理之后记忆又有变更，无法撤销' : '这些行之后又变过，无法撤销';
  const failStale = (detail) => {
    throw new BotMemoryError(409, staleCode, staleMessage, detail ? {detail} : null);
  };
  const file = readFileIfExists(memoryFilePath(dir));
  const currentRaw = file.exists ? file.raw : MEMORY_HEADER;
  const lines = splitRawLines(currentRaw);
  const countLine = (text) => lines.reduce((total, item) => total + (item === text ? 1 : 0), 0);
  const addedCounts = new Map();
  for (const record of change.added) addedCounts.set(record.line, (addedCounts.get(record.line) || 0) + 1);
  for (const [line, times] of addedCounts) {
    if (countLine(line) < times) failStale('added_missing');
  }
  for (const record of change.added) {
    if (record.after && !lines.includes(record.after)) failStale('added_anchor_missing');
  }
  for (const record of change.removed) {
    if (lines.includes(record.line)) failStale('removed_present');
  }
  const removedLineSet = new Set(change.removed.map((record) => record.line));
  for (const record of change.removed) {
    if (record.after && !lines.includes(record.after) && !removedLineSet.has(record.after)) {
      failStale('removed_anchor_missing');
    }
  }
  const nextLines = lines.slice();
  for (const record of change.added) {
    const index = nextLines.indexOf(record.line);
    if (index < 0) failStale('added_missing');
    nextLines.splice(index, 1);
  }
  for (const record of change.removed) {
    if (!insertRestoredLine(nextLines, record.after, record.line)) failStale('removed_anchor_missing');
  }
  // 规范文件不保留尾部空行：移除最后一条/全部条目后清掉多余的空行
  while (nextLines.length && nextLines[nextLines.length - 1].trim() === '') nextLines.pop();
  const nextRaw = joinLines(nextLines);
  const nextParsed = parseMemory(nextRaw);
  enforceLimits(nextRaw, nextParsed);
  const nextHash = sha16(nextRaw);
  writeMemoryAtomic(dir, nextRaw);
  const reverseEntry = appendHistory(dir, {
    at: now,
    by: {kind: 'undo', of: target.id},
    change: normalizeChange({added: change.removed, removed: change.added}),
    undoable: false
  }, {now});
  return {
    ok: true,
    memory: nextRaw,
    memoryHash: nextHash,
    hash: nextHash,
    entryId: target.id,
    historyEntry: reverseEntry,
    entries: nextParsed.entries,
    warnings: nextParsed.warnings,
    stats: statsFor(nextRaw, nextParsed)
  };
}

// ---------------------------------------------------------------------------
// 主题文件（memory/<topic>.md）
// ---------------------------------------------------------------------------

function normalizeTopicName(name) {
  if (typeof name !== 'string') throw new BotMemoryError(400, 'invalid_topic_name', '主题文件名不合法');
  const value = name.trim().toLowerCase();
  if (!TOPIC_NAME_PATTERN.test(value)) {
    throw new BotMemoryError(400, 'invalid_topic_name', '主题文件名需为 [a-z0-9][a-z0-9-]*.md');
  }
  return value;
}

// 主题内容规范化：CRLF → LF、去每行尾随空白、去整体尾随空白（不追加结尾换行）。
function normalizeTopicContent(content) {
  return String(content ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\s+$/, '');
}

function countTopicFiles(memoryDir) {
  let names = [];
  try {
    names = fs.readdirSync(memoryDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  let count = 0;
  for (const name of names) {
    if (name === ARCHIVE_TOPIC_NAME || !TOPIC_NAME_PATTERN.test(name)) continue;
    try {
      if (fs.statSync(path.join(memoryDir, name)).isFile()) count++;
    } catch { /* 消失的文件忽略 */ }
  }
  return count;
}

// 主题文件列表：按名称排序（archive.md 置末并标 isArchive:true），只含合法主题名文件。
export function listTopics(botDir) {
  const dir = normalizeBotDir(botDir);
  const memoryDir = memoryDirPath(dir);
  let names = [];
  try {
    names = fs.readdirSync(memoryDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const topics = [];
  for (const name of names) {
    if (!TOPIC_NAME_PATTERN.test(name)) continue;
    let stat;
    try {
      stat = fs.statSync(path.join(memoryDir, name));
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const item = {name, bytes: stat.size, updatedAt: stat.mtimeMs};
    if (name === ARCHIVE_TOPIC_NAME) item.isArchive = true;
    topics.push(item);
  }
  topics.sort((a, b) => {
    if (a.name === ARCHIVE_TOPIC_NAME) return 1;
    if (b.name === ARCHIVE_TOPIC_NAME) return -1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return topics;
}

export function readTopic(botDir, name) {
  const dir = normalizeBotDir(botDir);
  const topicName = normalizeTopicName(name);
  const file = readFileIfExists(path.join(memoryDirPath(dir), topicName));
  if (!file.exists) throw new BotMemoryError(404, 'topic_not_found', '主题文件不存在');
  return {
    ok: true,
    name: topicName,
    content: file.raw,
    bytes: Buffer.byteLength(file.raw, 'utf8'),
    updatedAt: file.mtimeMs
  };
}

// 写主题文件：名校验（统一小写）、规范化（去行尾空白、LF、结尾单换行）、≤16000 字符、
// 非归档主题文件 ≤50 个、密钥扫描命中 409 memory_secret_detected（不落盘）。
export function writeTopic(botDir, name, content) {
  const dir = normalizeBotDir(botDir);
  const topicName = normalizeTopicName(name);
  if (topicName === ARCHIVE_TOPIC_NAME) {
    throw new BotMemoryError(400, 'invalid_topic_name', 'archive.md 为保留的归档文件名，不能通过主题接口写入');
  }
  if (typeof content !== 'string') throw new BotMemoryError(400, 'invalid_request', 'content 必须是字符串');
  const normalized = normalizeTopicContent(content);
  if (normalized.length > TOPIC_FILE_MAX) {
    throw new BotMemoryError(409, 'memory_topic_full', `主题文件不能超过 ${TOPIC_FILE_MAX} 字符`, {
      chars: normalized.length,
      limit: TOPIC_FILE_MAX
    });
  }
  const memoryDir = memoryDirPath(dir);
  const target = path.join(memoryDir, topicName);
  const existing = readFileIfExists(target);
  if (!existing.exists) {
    const count = countTopicFiles(memoryDir);
    if (count >= TOPIC_FILE_LIMIT) {
      throw new BotMemoryError(409, 'memory_topic_limit', `非归档主题文件最多 ${TOPIC_FILE_LIMIT} 个`, {
        count,
        limit: TOPIC_FILE_LIMIT
      });
    }
  }
  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (scanSecretLine(lines[i])) {
      throw new BotMemoryError(409, 'memory_secret_detected', '主题内容疑似包含密钥，未写入', {line: i + 1});
    }
  }
  ensureDir(dir);
  ensureDir(memoryDir);
  atomicWrite(target, normalized);
  rememberVersion(dir, normalized);
  const stat = fs.statSync(target);
  return {
    ok: true,
    name: topicName,
    bytes: Buffer.byteLength(normalized, 'utf8'),
    updatedAt: stat.mtimeMs
  };
}
