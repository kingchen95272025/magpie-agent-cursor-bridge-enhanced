import test from 'node:test';
import assert from 'node:assert/strict';
import {BotCronError, nextRun, normalizeCronExpression, parseCron} from '../control/bot-cron.js';

// 用本地时间构造时间戳（nextRun 固定本机时区）。
function local(y, m, d, h = 0, min = 0, s = 0, ms = 0) {
  return new Date(y, m - 1, d, h, min, s, ms).getTime();
}

function fmt(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function expectCronError(fn, pattern) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BotCronError, `expected BotCronError, got ${caught}`);
  assert.equal(caught.status, 400);
  assert.equal(caught.code, 'invalid_request');
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

test('parseCron accepts 5-field expressions and normalizes whitespace', () => {
  const spec = parseCron('  30   9 * * *  ');
  assert.equal(spec.expression, '30 9 * * *');
  assert.deepEqual([...spec.minute], [30]);
  assert.deepEqual([...spec.hour], [9]);
  assert.equal(spec.domWildcard, true);
  assert.equal(spec.dowWildcard, true);
  assert.equal(normalizeCronExpression('*/15\t*  * * *'), '*/15 * * * *');

  const ranges = parseCron('1-5,10,20-22/2 * * * *');
  assert.deepEqual([...ranges.minute].sort((a, b) => a - b), [1, 2, 3, 4, 5, 10, 20, 22]);

  const step = parseCron('*/15 */6 * * *');
  assert.deepEqual([...step.minute], [0, 15, 30, 45]);
  assert.deepEqual([...step.hour], [0, 6, 12, 18]);

  // 周 0-7，7 归一化为 0（周日）
  const dow = parseCron('0 8 * * 7');
  assert.deepEqual([...dow.dow], [0]);
  const dowAll = parseCron('0 8 * * 0-7');
  assert.deepEqual([...dowAll.dow].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);
  const dowRange = parseCron('0 8 * * 5-7');
  assert.deepEqual([...dowRange.dow].sort((a, b) => a - b), [0, 5, 6]);
});

test('parseCron rejects invalid syntax including L/W/# and out-of-range values', () => {
  for (const bad of ['', '   ', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 0 *', '* * * 13 *', '* * * * 8']) {
    expectCronError(() => parseCron(bad));
  }
  expectCronError(() => parseCron('* * * * L'), /L\/W\/#/);
  expectCronError(() => parseCron('* * 15W * *'), /L\/W\/#/);
  expectCronError(() => parseCron('* * * * 1#2'), /L\/W\/#/);
  expectCronError(() => parseCron('a * * * *'));
  expectCronError(() => parseCron('*/0 * * * *'), /步长/);
  expectCronError(() => parseCron('5-1 * * * *'), /起点大于终点/);
  expectCronError(() => parseCron('1,,2 * * * *'));
  expectCronError(() => parseCron('1/2/3 * * * *'));
});

test('nextRun returns strictly the next matching minute in local time', () => {
  // 分钟步进：恰好落在边界时取下一次（严格晚于 from）
  assert.equal(fmt(nextRun('*/15 * * * *', local(2024, 1, 1, 10, 7))), '2024-01-01 10:15');
  assert.equal(fmt(nextRun('*/15 * * * *', local(2024, 1, 1, 10, 15))), '2024-01-01 10:30');
  assert.equal(fmt(nextRun('*/15 * * * *', local(2024, 1, 1, 10, 15, 0, 1))), '2024-01-01 10:30');
  assert.equal(fmt(nextRun('*/15 * * * *', local(2024, 1, 1, 23, 59))), '2024-01-02 00:00');

  // 跨日
  assert.equal(fmt(nextRun('30 9 * * *', local(2024, 3, 10, 9, 0))), '2024-03-10 09:30');
  assert.equal(fmt(nextRun('30 9 * * *', local(2024, 3, 10, 9, 30))), '2024-03-11 09:30');
  assert.equal(fmt(nextRun('30 9 * * *', local(2024, 3, 10, 10, 0))), '2024-03-11 09:30');

  // 跨月 / 月末
  assert.equal(fmt(nextRun('0 0 1 * *', local(2024, 1, 31, 12, 0))), '2024-02-01 00:00');
  assert.equal(fmt(nextRun('0 0 31 * *', local(2024, 1, 31, 0, 0))), '2024-03-31 00:00');

  // 跨年
  assert.equal(fmt(nextRun('0 0 1 1 *', local(2024, 12, 31, 23, 59))), '2025-01-01 00:00');
  assert.equal(fmt(nextRun('*/15 * * * *', local(2024, 12, 31, 23, 59))), '2025-01-01 00:00');
});

test('nextRun handles ranges, weekday 0/7 and leap day', () => {
  // 1-5：周五之后跳到周一
  const friday = local(2024, 1, 5, 12, 0); // 2024-01-05 是周五
  assert.equal(new Date(friday).getDay(), 5);
  assert.equal(fmt(nextRun('0 12 * * 1-5', friday)), '2024-01-08 12:00');
  assert.equal(fmt(nextRun('0 12 * * 1-5', local(2024, 1, 6, 0, 0))), '2024-01-08 12:00');

  // 周日 0 与 7 等价
  const saturday = local(2024, 1, 6, 12, 0);
  assert.equal(fmt(nextRun('0 8 * * 0', saturday)), '2024-01-07 08:00');
  assert.equal(fmt(nextRun('0 8 * * 7', saturday)), '2024-01-07 08:00');

  // 闰年 2 月 29 日
  assert.equal(fmt(nextRun('0 0 29 2 *', local(2024, 2, 28, 12, 0))), '2024-02-29 00:00');
  assert.equal(fmt(nextRun('0 0 29 2 *', local(2024, 2, 28, 23, 59))), '2024-02-29 00:00');
  // 闰日之后下一次 2/29 超过 366 天搜索上限 → 明确报错（设计 §7.1）
  expectCronError(() => nextRun('0 0 29 2 *', local(2024, 3, 1, 0, 0)), /366 天/);

  // 不可能日期
  expectCronError(() => nextRun('0 0 31 2 *', local(2024, 1, 1, 0, 0)), /366 天/);
});

test('nextRun handles DOM/DOW both restricted with Vixie OR semantics', () => {
  // 15 号或周一：从周二 2024-01-02 出发，先命中 2024-01-08（周一）
  assert.equal(fmt(nextRun('0 9 15 * 1', local(2024, 1, 2, 0, 0))), '2024-01-08 09:00');
  // 从 1 月 9 日出发 → 先命中 15 号（1 月 15 日恰好也是周一）
  assert.equal(fmt(nextRun('0 9 15 * 1', local(2024, 1, 9, 0, 0))), '2024-01-15 09:00');
  // 两者取或：从 1 月 16 日出发 → 下一个周一 1 月 22 日早于 2 月 15 日
  assert.equal(fmt(nextRun('0 9 15 * 1', local(2024, 1, 16, 0, 0))), '2024-01-22 09:00');
});

test('nextRun only accepts local timezone', () => {
  assert.equal(fmt(nextRun('0 9 * * *', local(2024, 1, 1, 0, 0), 'local')), '2024-01-01 09:00');
  assert.equal(fmt(nextRun('0 9 * * *', local(2024, 1, 1, 0, 0), 'LOCAL')), '2024-01-01 09:00');
  assert.equal(fmt(nextRun('0 9 * * *', local(2024, 1, 1, 0, 0), '')), '2024-01-01 09:00');
  expectCronError(() => nextRun('0 9 * * *', local(2024, 1, 1, 0, 0), 'Asia/Shanghai'), /本机时区/);
  expectCronError(() => nextRun('0 9 * * *', NaN), /起始时间/);
});
