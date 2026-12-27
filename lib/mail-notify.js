import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {atomic} from './settings.js';
import platform from './platform.js';
import {validNotifyEmail, validNotifySmtpHost, hostIdentity} from './bridge-settings.js';

// Email notification for quick-tunnel URL changes. The quick tunnel gets a
// random trycloudflare.com address on every restart; this module delivers the
// new address to the user's own mailbox over SMTP via curl (the project's
// existing outbound binary, no npm dependencies):
//
//   - `smtps://host:465` for implicit TLS (QQ / 163 / Gmail); any other port
//     uses `smtp://host:<port>` with `ssl-reqd` (STARTTLS required).
//   - The SMTP auth code lives in a 0600 JSON file (never in
//     bridge-settings.json); it is handed to curl through stdin (`--config -`)
//     so it never appears in argv or in a persistent file.
//   - The message is sent once per new URL by lib/execution-tunnel.js; this
//     module only composes and delivers. Mail bodies never contain the
//     connection key: only the bare https URL.

export const EXECUTION_NOTIFY_MAIL_FILE = 'execution-tunnel-mail.json';
export const NOTIFY_SMTP_DEFAULT_PORT = 465;
export const TUNNEL_URL_TITLE = '快速隧道地址已更新';
export const TUNNEL_TEST_TITLE = '邮件通知测试';
const MAIL_PASSWORD_MIN = 4;
const MAIL_PASSWORD_MAX = 512;
const CURL_STDERR_LIMIT = 2000;
const CURL_ERROR_TAIL_LIMIT = 300;

// Subject lines carry the machine name so notifications from several
// computers landing in one mailbox stay distinguishable. With no custom
// label the OS hostname is used; an empty hostname (tests) leaves it out.
export function tunnelUrlSubject({hostLabel = '', systemHostname = os.hostname()} = {}) {
  const host = hostIdentity({hostLabel}, systemHostname);
  return `【Grok Build 桥接】${host.name ? `${host.name} · ` : ''}${TUNNEL_URL_TITLE}`;
}

export function tunnelTestSubject({hostLabel = '', systemHostname = os.hostname()} = {}) {
  const host = hostIdentity({hostLabel}, systemHostname);
  return `【Grok Build 桥接】${host.name ? `${host.name} · ` : ''}${TUNNEL_TEST_TITLE}`;
}

export function executionNotifyMailFile(root) {
  return path.join(root, EXECUTION_NOTIFY_MAIL_FILE);
}

// SMTP auth codes / app passwords: printable ASCII, no whitespace (Gmail
// shows app passwords grouped with spaces, so spaces are stripped; other
// control characters are rejected rather than rewritten).
export function validNotifyMailPassword(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const compact = trimmed.replace(/ /g, '');
  if (compact.length < MAIL_PASSWORD_MIN || compact.length > MAIL_PASSWORD_MAX) return '';
  if (!/^[\x21-\x7e]+$/.test(compact)) return '';
  return compact;
}

export function hasNotifyMailPassword(root) {
  try {
    return fs.statSync(executionNotifyMailFile(root)).size > 0;
  } catch {
    return false;
  }
}

export function readNotifyMailPassword(root) {
  try {
    const value = JSON.parse(fs.readFileSync(executionNotifyMailFile(root), 'utf8'));
    return validNotifyMailPassword(value?.password);
  } catch {
    return '';
  }
}

export function writeNotifyMailPassword(root, value) {
  const password = validNotifyMailPassword(value);
  if (!password) throw new Error('SMTP 授权码格式无效（应为邮箱服务商生成的授权码或应用专用密码）');
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  atomic(executionNotifyMailFile(root), `${JSON.stringify({password}, null, 2)}\n`, {mode: 0o600});
  try { fs.chmodSync(executionNotifyMailFile(root), 0o600); } catch { /* Windows */ }
  return true;
}

export function clearNotifyMailPassword(root) {
  try { fs.rmSync(executionNotifyMailFile(root), {force: true}); } catch { /* best effort */ }
}

// Missing/incomplete configuration, as a user-facing sentence; '' when the
// notification can be sent. The password itself is stored in a separate 0600
// file, so the caller passes only whether it exists.
export function notifyMailProblem(settings = {}, {passwordSet = false} = {}) {
  if (!validNotifyEmail(settings?.executionNotifySmtpUser)) return '请填写发件邮箱（SMTP 账号）';
  const to = typeof settings?.executionNotifyEmailTo === 'string' ? settings.executionNotifyEmailTo.trim() : '';
  if (to && !validNotifyEmail(to)) return '收件邮箱格式无效';
  if (!validNotifySmtpHost(settings?.executionNotifySmtpHost)) return '请填写 SMTP 服务器';
  const port = Number(settings?.executionNotifySmtpPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'SMTP 端口无效';
  if (!passwordSet) return '请保存 SMTP 授权码';
  return '';
}

function localTimeText(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// 主机：自定义名称（系统主机名）；自定义名与系统主机名相同时只写一次。
function notifyHostLine(host) {
  const detail = host.custom && host.system && host.name !== host.system
    ? `${host.name}（${host.system}）`
    : host.name;
  return `主机：${detail}`;
}

export function composeTunnelUrlMail({url, previousUrl = '', at = new Date(), restarts = 0, hostLabel = '', systemHostname = os.hostname()} = {}) {
  const host = hostIdentity({hostLabel}, systemHostname);
  const lines = ['你的 Grok Build 桥接远程访问地址已更新。', '', notifyHostLine(host), `新地址：${url}`];
  if (previousUrl && previousUrl !== url) lines.push(`原地址：${previousUrl}`);
  else lines.push('原地址：（首次开启，此前没有可用地址）');
  lines.push(`变更时间：${localTimeText(at)}`);
  if (Number(restarts) > 0) lines.push(`隧道重启次数：${Number(restarts)}`);
  lines.push('');
  lines.push('旧书签与旧二维码已失效，请使用新地址重新访问或重新扫码。');
  lines.push('安全提示：本邮件只包含裸地址，不包含连接密钥；打开页面后仍需输入你的连接密钥。请勿转发本邮件。');
  return {subject: tunnelUrlSubject({hostLabel, systemHostname}), text: `${lines.join('\n')}\n`};
}

export function composeTunnelTestMail({url = '', at = new Date(), hostLabel = '', systemHostname = os.hostname()} = {}) {
  const host = hostIdentity({hostLabel}, systemHostname);
  const lines = [
    '这是一封来自 Grok Build 桥接控制台的测试邮件：地址变化邮件通知配置正常。',
    '',
    notifyHostLine(host),
    '当快速隧道重启并分配到新地址时，新地址会发送到这个邮箱。'
  ];
  if (url) lines.push(`当前远程访问地址：${url}`);
  lines.push(`发送时间：${localTimeText(at)}`);
  lines.push('');
  lines.push('安全提示：本邮件只包含裸地址，不包含连接密钥。');
  return {subject: tunnelTestSubject({hostLabel, systemHostname}), text: `${lines.join('\n')}\n`};
}

// RFC 2047 encoded-words, split so no word exceeds ~75 octets.
function encodeHeaderWord(text) {
  const words = [];
  let chunk = '';
  for (const char of String(text)) {
    if (chunk && Buffer.byteLength(chunk + char, 'utf8') > 30) {
      words.push(chunk);
      chunk = char;
    } else {
      chunk += char;
    }
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`).join('\r\n ');
}

function base64Body(text) {
  return Buffer.from(String(text), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
}

// All header values come from validated fields (validNotifyEmail) or fixed
// constants; subject is RFC 2047 encoded so no raw newline can reach a header.
export function buildNoticeMailMessage({from, to, subject, text, at = new Date()} = {}) {
  const date = at instanceof Date ? at : new Date(at);
  const domain = String(from || '').split('@')[1] || 'localhost';
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64'
  ];
  return `${headers.join('\r\n')}\r\n\r\n${base64Body(text)}\r\n`;
}

function curlConfigQuote(value) {
  const escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
  return `"${escaped}"`;
}

function curlConfigFor({host, port, user, password, from, to, messageFile}) {
  const implicitTls = port === 465;
  const lines = [
    `url = ${curlConfigQuote(`${implicitTls ? 'smtps' : 'smtp'}://${host}:${port}`)}`,
    `user = ${curlConfigQuote(`${user}:${password}`)}`,
    // curl otherwise negotiates AUTH PLAIN first; QQ Mail rejects that
    // exchange (334 twice), while AUTH LOGIN works on QQ / 163 / Gmail.
    'login-options = "AUTH=LOGIN"',
    `mail-from = ${curlConfigQuote(from)}`,
    `mail-rcpt = ${curlConfigQuote(to)}`,
    `upload-file = ${curlConfigQuote(messageFile)}`
  ];
  // 465 is implicit TLS (QQ / 163 / Gmail); every other port must upgrade.
  if (!implicitTls) lines.push('ssl-reqd');
  return `${lines.join('\n')}\n`;
}

async function runCurlMail({curlPath, config, timeoutMs = 15000, spawnImpl = spawn}) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve({ok: true});
    };
    let child;
    try {
      child = spawnImpl(curlPath, [
        '--silent',
        '--show-error',
        '--fail',
        '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
        '--config', '-'
      ], {stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true});
    } catch (error) {
      finish(new Error(`curl 启动失败：${error?.message || error}`));
      return;
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(new Error('发送超时（curl 未在限定时间内完成）'));
    }, timeoutMs);
    child?.once?.('error', (error) => finish(new Error(`curl 启动失败：${error?.message || error}`)));
    child?.stderr?.on?.('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-CURL_STDERR_LIMIT); });
    child?.once?.('close', (code, signal) => {
      if (code === 0) {
        finish(null);
        return;
      }
      const tail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, CURL_ERROR_TAIL_LIMIT);
      finish(new Error(`curl 退出码 ${code ?? signal ?? '未知'}${tail ? `：${tail}` : ''}`));
    });
    try { child?.stdin?.on?.('error', () => {}); } catch { /* ignore */ }
    try {
      child?.stdin?.end?.(config, 'utf8');
    } catch (error) {
      finish(new Error(`写入 curl 配置失败：${error?.message || error}`));
    }
  });
}

// Core delivery: validate the saved settings + password, compose the MIME
// message in a private temp directory and hand it to curl. Resolves with the
// envelope (never the password) or rejects with a short user-facing error.
export async function sendTunnelMail({
  settings = {},
  password = '',
  subject,
  text,
  at = new Date(),
  spawnImpl = spawn,
  curlPath = null,
  timeoutMs = 15000,
  platformName = process.platform,
  environment = process.env,
  tempDir = os.tmpdir()
} = {}) {
  const code = validNotifyMailPassword(password);
  const problem = notifyMailProblem(settings, {passwordSet: Boolean(code)});
  if (problem) throw new Error(problem);
  const from = validNotifyEmail(settings.executionNotifySmtpUser);
  const to = validNotifyEmail(settings.executionNotifyEmailTo) || from;
  const host = validNotifySmtpHost(settings.executionNotifySmtpHost);
  const port = Number(settings.executionNotifySmtpPort) || NOTIFY_SMTP_DEFAULT_PORT;
  const curl = curlPath || platform.findExecutable(['curl'], {plat: platformName, environment});
  if (!curl) throw new Error('未找到 curl，无法发送邮件（请先安装 curl）');
  const message = buildNoticeMailMessage({from, to, subject, text, at});
  const dir = fs.mkdtempSync(path.join(tempDir, 'bridge-mail-'));
  try {
    const messageFile = path.join(dir, 'message.eml');
    fs.writeFileSync(messageFile, message, {mode: 0o600});
    const config = curlConfigFor({host, port, user: from, password: code, from, to, messageFile});
    await runCurlMail({curlPath: curl, config, timeoutMs, spawnImpl});
    return {ok: true, to, from, host, port};
  } finally {
    try { fs.rmSync(dir, {recursive: true, force: true}); } catch { /* best effort */ }
  }
}

export async function sendTunnelUrlNoticeMail({settings, password, url, previousUrl = '', at = new Date(), restarts = 0, systemHostname = os.hostname(), ...transport} = {}) {
  const {subject, text} = composeTunnelUrlMail({url, previousUrl, at, restarts, hostLabel: settings?.hostLabel, systemHostname});
  return sendTunnelMail({settings, password, subject, text, at, ...transport});
}

export async function sendTunnelTestMail({settings, password, url = '', at = new Date(), systemHostname = os.hostname(), ...transport} = {}) {
  const {subject, text} = composeTunnelTestMail({url, at, hostLabel: settings?.hostLabel, systemHostname});
  return sendTunnelMail({settings, password, subject, text, at, ...transport});
}
