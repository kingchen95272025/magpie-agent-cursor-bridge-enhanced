import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {
  EXECUTION_NOTIFY_MAIL_FILE,
  TUNNEL_TEST_TITLE,
  TUNNEL_URL_TITLE,
  buildNoticeMailMessage,
  clearNotifyMailPassword,
  composeTunnelTestMail,
  composeTunnelUrlMail,
  executionNotifyMailFile,
  hasNotifyMailPassword,
  notifyMailProblem,
  readNotifyMailPassword,
  sendTunnelMail,
  sendTunnelTestMail,
  sendTunnelUrlNoticeMail,
  tunnelTestSubject,
  tunnelUrlSubject,
  validNotifyMailPassword,
  writeNotifyMailPassword
} from '../lib/mail-notify.js';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-mail-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

const notifySettings = (extra = {}) => ({
  executionNotifyEmail: 'on',
  executionNotifySmtpHost: 'smtp.qq.com',
  executionNotifySmtpPort: 465,
  executionNotifySmtpUser: 'me@qq.com',
  executionNotifyEmailTo: '',
  ...extra
});

function decodeBody(message) {
  const [, body = ''] = String(message).split('\r\n\r\n');
  return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
}

function decodeSubject(message) {
  const header = String(message).split('\r\n\r\n')[0];
  const unfolded = header.replace(/\r\n[ \t]+/g, ' ');
  const match = /^Subject: (.+)$/m.exec(unfolded);
  if (!match) return '';
  return match[1].split(' ').map((word) => {
    const encoded = /^=\?UTF-8\?B\?([^?]+)\?=$/.exec(word);
    return encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') : word;
  }).join('');
}

// Fake curl: records argv/stdin config and reads the upload-file while it
// still exists (the caller removes the temp dir after `close`).
function makeFakeCurl() {
  const calls = [];
  let next = {code: 0, stderr: '', hang: false, error: null};
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.pid = 9000 + calls.length;
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = (text) => {
      const call = {command, args, options, config: String(text || ''), message: '', messageFile: '', closed: false};
      const match = /^upload-file = "(.+)"$/m.exec(call.config);
      if (match) {
        call.messageFile = match[1];
        try { call.message = fs.readFileSync(call.messageFile, 'utf8'); } catch { call.message = ''; }
      }
      calls.push(call);
      setImmediate(() => {
        if (next.error) { child.emit('error', next.error); return; }
        if (next.hang) return;
        if (next.stderr) child.stderr.emit('data', Buffer.from(next.stderr));
        call.closed = true;
        child.emit('close', next.code, null);
      });
    };
    return child;
  };
  return {
    spawnImpl,
    calls,
    setNext: (value = {}) => { next = {code: 0, stderr: '', hang: false, error: null, ...value}; }
  };
}

test('notify SMTP password file validates input, stays 0600 and never enters settings', (t) => {
  const root = tempRoot(t);
  assert.equal(executionNotifyMailFile(root), path.join(root, EXECUTION_NOTIFY_MAIL_FILE));
  assert.equal(validNotifyMailPassword(''), '');
  assert.equal(validNotifyMailPassword('abc'), '');
  assert.equal(validNotifyMailPassword('auth code\nnewline'), '');
  assert.equal(validNotifyMailPassword('  abcd efgh ijkl mnop  '), 'abcdefghijklmnop');
  assert.equal(validNotifyMailPassword('授权码'), '');
  assert.equal(hasNotifyMailPassword(root), false);
  assert.equal(readNotifyMailPassword(root), '');
  assert.throws(() => writeNotifyMailPassword(root, 'x'), /授权码格式无效/);
  writeNotifyMailPassword(root, 'abcd efgh ijkl mnop');
  assert.equal(hasNotifyMailPassword(root), true);
  assert.equal(readNotifyMailPassword(root), 'abcdefghijklmnop');
  if (process.platform !== 'win32') assert.equal(fs.statSync(executionNotifyMailFile(root)).mode & 0o777, 0o600);
  clearNotifyMailPassword(root);
  assert.equal(hasNotifyMailPassword(root), false);
});

test('notifyMailProblem reports each missing setting and accepts a complete one', () => {
  assert.match(notifyMailProblem({}, {passwordSet: true}), /发件邮箱/);
  assert.match(notifyMailProblem({executionNotifySmtpUser: 'me@qq.com'}, {passwordSet: true}), /SMTP 服务器/);
  assert.match(notifyMailProblem({executionNotifySmtpUser: 'me@qq.com', executionNotifySmtpHost: 'smtp.qq.com', executionNotifySmtpPort: 465}, {passwordSet: false}), /授权码/);
  assert.match(notifyMailProblem({...notifySettings(), executionNotifyEmailTo: 'bad'}, {passwordSet: true}), /收件邮箱/);
  assert.match(notifyMailProblem({...notifySettings(), executionNotifySmtpPort: 0}, {passwordSet: true}), /端口/);
  assert.equal(notifyMailProblem(notifySettings(), {passwordSet: true}), '');
  assert.equal(notifyMailProblem({...notifySettings(), executionNotifyEmailTo: 'dest@example.com'}, {passwordSet: true}), '');
});

test('URL change mail names the new and previous address without any connection key', () => {
  const systemHostname = 'office-mac.local';
  const first = composeTunnelUrlMail({url: 'https://first-tunnel.trycloudflare.com', at: new Date(2026, 11, 27, 20, 0, 0), systemHostname});
  assert.equal(first.subject, '【Grok Build 桥接】office-mac.local · 快速隧道地址已更新');
  assert.equal(first.subject, tunnelUrlSubject({systemHostname}));
  assert.match(first.text, /主机：office-mac\.local/);
  assert.match(first.text, /新地址：https:\/\/first-tunnel\.trycloudflare\.com/);
  assert.match(first.text, /首次开启/);
  assert.doesNotMatch(first.text, /#k=/);
  const changed = composeTunnelUrlMail({
    url: 'https://second-tunnel.trycloudflare.com',
    previousUrl: 'https://first-tunnel.trycloudflare.com',
    restarts: 2,
    at: new Date(2026, 11, 27, 20, 0, 0),
    systemHostname
  });
  assert.match(changed.text, /新地址：https:\/\/second-tunnel\.trycloudflare\.com/);
  assert.match(changed.text, /原地址：https:\/\/first-tunnel\.trycloudflare\.com/);
  assert.match(changed.text, /隧道重启次数：2/);
  assert.match(changed.text, /不包含连接密钥/);
  assert.match(changed.text, /2026-12-27 20:00:00/);
  const same = composeTunnelUrlMail({url: 'https://same.trycloudflare.com', previousUrl: 'https://same.trycloudflare.com', systemHostname});
  assert.doesNotMatch(same.text, /原地址：https:\/\/same/);
});

test('mail subjects and bodies identify the host with a custom label or the OS hostname', () => {
  const systemHostname = 'office-mac.local';
  const custom = composeTunnelUrlMail({url: 'https://a.trycloudflare.com', hostLabel: ' 办公室 Mac ', systemHostname});
  assert.equal(custom.subject, '【Grok Build 桥接】办公室 Mac · 快速隧道地址已更新');
  assert.equal(custom.subject, tunnelUrlSubject({hostLabel: '办公室 Mac', systemHostname}));
  assert.match(custom.text, /主机：办公室 Mac（office-mac\.local）/);
  assert.equal(TUNNEL_URL_TITLE, '快速隧道地址已更新');

  const fallback = composeTunnelUrlMail({url: 'https://a.trycloudflare.com', hostLabel: '', systemHostname});
  assert.equal(fallback.subject, '【Grok Build 桥接】office-mac.local · 快速隧道地址已更新');
  assert.match(fallback.text, /主机：office-mac\.local\n/);

  // A custom label equal to the system hostname is only shown once.
  const duplicate = composeTunnelUrlMail({url: 'https://a.trycloudflare.com', hostLabel: systemHostname, systemHostname});
  assert.match(duplicate.text, /主机：office-mac\.local\n/);
  assert.doesNotMatch(duplicate.text, /（office-mac\.local）/);

  const testMail = composeTunnelTestMail({hostLabel: '办公室 Mac', systemHostname});
  assert.equal(testMail.subject, '【Grok Build 桥接】办公室 Mac · 邮件通知测试');
  assert.equal(testMail.subject, tunnelTestSubject({hostLabel: '办公室 Mac', systemHostname}));
  assert.match(testMail.text, /主机：办公室 Mac（office-mac\.local）/);
  assert.equal(TUNNEL_TEST_TITLE, '邮件通知测试');

  // No hostname at all (rare: empty hostname passed explicitly) drops the prefix.
  assert.equal(tunnelUrlSubject({hostLabel: '  ', systemHostname: ''}), '【Grok Build 桥接】快速隧道地址已更新');
  assert.equal(tunnelTestSubject({hostLabel: '', systemHostname: ''}), '【Grok Build 桥接】邮件通知测试');
});

test('MIME message encodes UTF-8 subject/body with CRLF headers and no header injection', () => {
  const text = '新地址：https://tunnel.trycloudflare.com\n第二行';
  const subject = tunnelUrlSubject({hostLabel: '办公室 Mac', systemHostname: 'office-mac.local'});
  const message = buildNoticeMailMessage({
    from: 'me@qq.com',
    to: 'dest@example.com',
    subject,
    text,
    at: new Date(0)
  });
  const [headers, body] = message.split('\r\n\r\n');
  assert.ok(headers.startsWith('From: me@qq.com\r\nTo: dest@example.com\r\n'));
  assert.match(headers, /Message-ID: <[0-9a-f]{24}@qq\.com>/);
  assert.match(headers, /Date: Thu, 01 Jan 1970 00:00:00 GMT/);
  assert.match(headers, /Content-Transfer-Encoding: base64/);
  assert.equal(decodeSubject(message), subject);
  assert.equal(decodeBody(message), text);
  assert.ok(!headers.split('\r\n').some((line) => line === '' || line.startsWith('\n')));
  assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), text);
});

test('sendTunnelMail hands the auth code to curl via stdin config, never argv, and cleans up', async (t) => {
  const fake = makeFakeCurl();
  const subject = tunnelUrlSubject({systemHostname: 'office-mac.local'});
  const result = await sendTunnelMail({
    settings: notifySettings(),
    password: 'abcd efgh ijkl mnop',
    subject,
    text: '新地址：https://new-tunnel.trycloudflare.com\n',
    at: new Date(0),
    curlPath: '/fake/curl',
    spawnImpl: fake.spawnImpl
  });
  assert.deepEqual(result, {ok: true, to: 'me@qq.com', from: 'me@qq.com', host: 'smtp.qq.com', port: 465});
  assert.equal(fake.calls.length, 1);
  const call = fake.calls[0];
  assert.equal(call.command, '/fake/curl');
  assert.deepEqual(call.args, ['--silent', '--show-error', '--fail', '--max-time', '15', '--config', '-']);
  assert.ok(call.args.every((arg) => !arg.includes('abcdefghijklmnop')), 'the password never appears in argv');
  assert.match(call.config, /^url = "smtps:\/\/smtp\.qq\.com:465"$/m);
  assert.match(call.config, /^user = "me@qq\.com:abcdefghijklmnop"$/m);
  assert.match(call.config, /^login-options = "AUTH=LOGIN"$/m);
  assert.match(call.config, /^mail-from = "me@qq\.com"$/m);
  assert.match(call.config, /^mail-rcpt = "me@qq\.com"$/m);
  assert.doesNotMatch(call.config, /^ssl-reqd$/m);
  assert.match(call.message, /^From: me@qq\.com\r\nTo: me@qq\.com\r\n/m);
  assert.equal(decodeSubject(call.message), subject);
  assert.equal(decodeSubject(call.message), '【Grok Build 桥接】office-mac.local · 快速隧道地址已更新');
  assert.match(decodeBody(call.message), /https:\/\/new-tunnel\.trycloudflare\.com/);
  assert.equal(fs.existsSync(call.messageFile), false, 'the message temp file is removed');
  assert.equal(fs.existsSync(path.dirname(call.messageFile)), false, 'the temp directory is removed');
});

test('sendTunnelMail uses STARTTLS for non-465 ports and an explicit recipient', async () => {
  const fake = makeFakeCurl();
  const result = await sendTunnelMail({
    settings: notifySettings({
      executionNotifySmtpHost: 'smtp.gmail.com',
      executionNotifySmtpPort: 587,
      executionNotifySmtpUser: 'me@gmail.com',
      executionNotifyEmailTo: 'dest@example.com'
    }),
    password: 'apppassw ord1234',
    subject: '测试',
    text: 'body',
    curlPath: '/fake/curl',
    spawnImpl: fake.spawnImpl
  });
  assert.deepEqual(result, {ok: true, to: 'dest@example.com', from: 'me@gmail.com', host: 'smtp.gmail.com', port: 587});
  const config = fake.calls[0].config;
  assert.match(config, /^url = "smtp:\/\/smtp\.gmail\.com:587"$/m);
  assert.match(config, /^ssl-reqd$/m);
  assert.match(config, /^mail-rcpt = "dest@example\.com"$/m);
});

test('sendTunnelMail reports curl failures, timeouts and missing settings', async () => {
  const fake = makeFakeCurl();
  await assert.rejects(
    () => sendTunnelMail({settings: {executionNotifySmtpUser: 'me@qq.com'}, password: 'abcd1234', subject: 's', text: 't', curlPath: '/fake/curl', spawnImpl: fake.spawnImpl}),
    /SMTP 服务器/
  );
  assert.equal(fake.calls.length, 0, 'an incomplete configuration never spawns curl');

  fake.setNext({code: 67, stderr: 'curl: (67) Login denied\nsecond line'});
  await assert.rejects(
    () => sendTunnelMail({settings: notifySettings(), password: 'abcd1234', subject: 's', text: 't', curlPath: '/fake/curl', spawnImpl: fake.spawnImpl}),
    /curl 退出码 67：curl: \(67\) Login denied second line/
  );
  assert.equal(fs.existsSync(path.dirname(fake.calls[0].messageFile)), false, 'cleanup also runs on failure');

  fake.setNext({hang: true});
  const hanging = sendTunnelMail({settings: notifySettings(), password: 'abcd1234', subject: 's', text: 't', curlPath: '/fake/curl', spawnImpl: fake.spawnImpl, timeoutMs: 20});
  await assert.rejects(hanging, /发送超时/);
});

test('sendTunnelUrlNoticeMail and sendTunnelTestMail compose the bodies they deliver', async (t) => {
  const fake = makeFakeCurl();
  const systemHostname = 'office-mac.local';
  await sendTunnelUrlNoticeMail({
    settings: notifySettings({hostLabel: '办公室 Mac'}),
    password: 'abcd1234',
    url: 'https://next-tunnel.trycloudflare.com',
    previousUrl: 'https://old-tunnel.trycloudflare.com',
    restarts: 1,
    systemHostname,
    curlPath: '/fake/curl',
    spawnImpl: fake.spawnImpl
  });
  assert.equal(decodeSubject(fake.calls[0].message), '【Grok Build 桥接】办公室 Mac · 快速隧道地址已更新');
  assert.match(decodeBody(fake.calls[0].message), /主机：办公室 Mac（office-mac\.local）/);
  assert.match(decodeBody(fake.calls[0].message), /原地址：https:\/\/old-tunnel\.trycloudflare\.com/);

  await sendTunnelTestMail({
    settings: notifySettings(),
    password: 'abcd1234',
    url: 'https://live-tunnel.trycloudflare.com',
    systemHostname,
    curlPath: '/fake/curl',
    spawnImpl: fake.spawnImpl
  });
  assert.equal(decodeSubject(fake.calls[1].message), '【Grok Build 桥接】office-mac.local · 邮件通知测试');
  assert.match(decodeBody(fake.calls[1].message), /主机：office-mac\.local/);
  assert.match(decodeBody(fake.calls[1].message), /当前远程访问地址：https:\/\/live-tunnel\.trycloudflare\.com/);
  assert.match(composeTunnelTestMail({}).text, /测试邮件/);
});
