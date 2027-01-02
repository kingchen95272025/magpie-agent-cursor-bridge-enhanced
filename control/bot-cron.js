// 5 段 cron 解析与 nextRun（零依赖纯函数；设计 §7.1）。
//
// 支持：`分 时 日 月 周`；语法 `*`、数字、`,`、`-`、`/n`；周 0-7（0/7 = 周日）。
// 不支持 `L` / `W` / `#`（含字母直接判非法）。仅支持本机时区（timezone 固定 'local'，
// 不落 IANA 时区名）；nextRun 按本地日历字段进位搜索（不逐分钟遍历），上限 366 天。
// 日字段与周字段同时受限（都不为 `*`）时按 Vixie cron 语义取「或」：任一匹配即触发。
//
// 错误统一抛 BotCronError（status 400 / code invalid_request），供 store 校验与路由映射。

export class BotCronError extends Error {
  constructor(message, code = 'invalid_request') {
    super(message);
    this.name = 'BotCronError';
    this.status = 400;
    this.code = code;
  }
}

const FIELD_DEFS = Object.freeze([
  {label: '分钟', min: 0, max: 59, sundayAlias: false},
  {label: '小时', min: 0, max: 23, sundayAlias: false},
  {label: '日', min: 1, max: 31, sundayAlias: false},
  {label: '月', min: 1, max: 12, sundayAlias: false},
  {label: '周', min: 0, max: 7, sundayAlias: true}
]);

const MINUTE_MS = 60 * 1000;
// 搜索上限：366 天（设计 §7.1「上限 366 天滚动」）
const MAX_SCAN_MS = 366 * 24 * 60 * MINUTE_MS;
const MAX_LOOP_GUARD = 600000;
const PARSE_CACHE_MAX = 200;
const parseCache = new Map();

function fail(message) {
  throw new BotCronError(message);
}

function toInt(text) {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function parseField(raw, def) {
  const text = String(raw ?? '');
  if (!text) fail(`${def.label}字段为空`);
  if (/[LW#]/i.test(text)) fail(`${def.label}字段不支持 L/W/# 语法`);
  if (!/^[0-9*/,^-]+$/.test(text)) fail(`${def.label}字段含有非法字符：${text}`);
  const values = new Set();
  for (const part of text.split(',')) {
    if (!part) fail(`${def.label}字段含有空的列表项`);
    const pieces = part.split('/');
    if (pieces.length > 2) fail(`${def.label}字段步长语法无效：${part}`);
    const base = pieces[0];
    let step = 1;
    if (pieces.length === 2) {
      const parsedStep = toInt(pieces[1]);
      if (parsedStep === null || parsedStep < 1) fail(`${def.label}字段步长必须为正整数：${part}`);
      step = parsedStep;
    }
    let start;
    let end;
    if (base === '*') {
      start = def.min;
      end = def.max;
    } else if (/^\d+$/.test(base)) {
      const value = toInt(base);
      if (value === null || value < def.min || value > def.max) {
        fail(`${def.label}字段超出范围 ${def.min}-${def.max}：${base}`);
      }
      start = value;
      end = pieces.length === 2 ? def.max : value;
    } else if (/^\d+-\d+$/.test(base)) {
      const [rawStart, rawEnd] = base.split('-');
      const a = toInt(rawStart);
      const b = toInt(rawEnd);
      if (a === null || b === null || a < def.min || a > def.max || b < def.min || b > def.max) {
        fail(`${def.label}字段超出范围 ${def.min}-${def.max}：${base}`);
      }
      if (a > b) fail(`${def.label}字段范围起点大于终点：${base}`);
      start = a;
      end = b;
    } else {
      fail(`${def.label}字段语法无效：${part}`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(def.sundayAlias && value === 7 ? 0 : value);
    }
  }
  if (!values.size) fail(`${def.label}字段没有有效取值`);
  return {values, wildcard: text === '*'};
}

// 解析 5 段 cron 表达式，返回规范化后的字段集合（非法表达式抛 BotCronError）。
export function parseCron(expr) {
  const text = typeof expr === 'string' ? expr.trim() : '';
  if (!text) fail('cron 表达式不能为空');
  const cached = parseCache.get(text);
  if (cached) return cached;
  const parts = text.split(/\s+/);
  if (parts.length !== 5) fail('cron 表达式必须为 5 段（分 时 日 月 周）');
  const [minute, hour, day, month, dow] = parts.map((part, index) => parseField(part, FIELD_DEFS[index]));
  const spec = {
    expression: parts.join(' '),
    minute: minute.values,
    hour: hour.values,
    day: day.values,
    month: month.values,
    dow: dow.values,
    domWildcard: day.wildcard,
    dowWildcard: dow.wildcard
  };
  if (parseCache.size >= PARSE_CACHE_MAX) parseCache.clear();
  parseCache.set(text, spec);
  return spec;
}

// 规范化（折叠多余空白）并校验；返回标准 5 段文本。
export function normalizeCronExpression(expr) {
  return parseCron(expr).expression;
}

function dayMatches(spec, date) {
  if (spec.domWildcard && spec.dowWildcard) return true;
  if (spec.domWildcard) return spec.dow.has(date.getDay());
  if (spec.dowWildcard) return spec.day.has(date.getDate());
  return spec.day.has(date.getDate()) || spec.dow.has(date.getDay());
}

// 下一次触发时间（毫秒时间戳，严格晚于 fromMs 的分钟边界）。
// tz 仅接受 'local'（或空）；其他时区名抛错（不落 IANA）。
export function nextRun(expr, fromMs = Date.now(), tz = 'local') {
  const zone = tz === undefined || tz === null ? 'local' : String(tz).trim().toLowerCase();
  if (zone && zone !== 'local') fail('仅支持本机时区（local）');
  const spec = parseCron(expr);
  const from = Number(fromMs);
  if (!Number.isFinite(from)) fail('起始时间无效');
  const limit = from + MAX_SCAN_MS;
  // 严格晚于 from：从 from 所在分钟的下一分钟开始
  let cursor = Math.floor(from / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let guard = 0; guard < MAX_LOOP_GUARD && cursor <= limit; guard += 1) {
    const date = new Date(cursor);
    if (!spec.month.has(date.getMonth() + 1)) {
      cursor = new Date(date.getFullYear(), date.getMonth() + 1, 1, 0, 0, 0, 0).getTime();
      continue;
    }
    if (!dayMatches(spec, date)) {
      cursor = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime();
      continue;
    }
    if (!spec.hour.has(date.getHours())) {
      const nextHour = new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours() + 1, 0, 0, 0).getTime();
      // 夏令时回拨时本地小时可能不前进：兜底按真实时间推进一小时
      cursor = nextHour > cursor ? nextHour : cursor + 60 * MINUTE_MS;
      continue;
    }
    if (!spec.minute.has(date.getMinutes())) {
      cursor += MINUTE_MS;
      continue;
    }
    return cursor;
  }
  fail('cron 表达式在 366 天内没有可执行的时刻');
}
