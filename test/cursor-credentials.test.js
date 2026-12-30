import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {readCursorAccessToken} from '../lib/cursor-credentials.js';

function makeJwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({alg: 'HS256', typ: 'JWT'})}.${encode(payload)}.signature`;
}

function encryptSafeStorage(plain, password) {
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `cursor-safe-storage:v1:${Buffer.concat([Buffer.from('v10', 'latin1'), data]).toString('base64')}`;
}

function fakeSqlite(values) {
  return async (dbPath, sql) => {
    for (const [key, value] of Object.entries(values)) {
      if (sql.includes(`'${key}'`) && value) return JSON.stringify([{value}]);
    }
    return '[]';
  };
}

test('readCursorAccessToken decrypts cursorAuth/accessToken with the keychain secret', async () => {
  const token = makeJwt({sub: 'u', exp: 1900000000});
  const result = await readCursorAccessToken({
    homeDir: '/tmp/home',
    platformName: 'darwin',
    keychainPassword: 'pw',
    readSqlite: fakeSqlite({'cursorAuth/accessToken': encryptSafeStorage(token, 'pw')}),
    now: () => 1800000000 * 1000
  });
  assert.equal(result.token, token);
  assert.equal(result.expMs, 1900000000 * 1000);
  assert.equal(result.key, 'cursorAuth/accessToken');
});

test('readCursorAccessToken skips an expired legacy token and prefers the encrypted slot', async () => {
  const good = makeJwt({sub: 'u', exp: 1900000000});
  const expired = makeJwt({sub: 'old', exp: 1000000000});
  const result = await readCursorAccessToken({
    homeDir: '/tmp/home',
    platformName: 'darwin',
    keychainPassword: 'pw',
    readSqlite: fakeSqlite({'cursorAuth/accessToken': encryptSafeStorage(good, 'pw'), 'cursor.accessToken': expired}),
    now: () => 1800000000 * 1000
  });
  assert.equal(result.token, good);
});

test('readCursorAccessToken accepts a plaintext legacy token when the encrypted slot is absent', async () => {
  const token = makeJwt({sub: 'plain', exp: 1900000000});
  const result = await readCursorAccessToken({
    homeDir: '/tmp/home',
    platformName: 'darwin',
    keychainPassword: 'pw',
    readSqlite: fakeSqlite({'cursor.accessToken': token}),
    now: () => 1800000000 * 1000
  });
  assert.equal(result.token, token);
  assert.equal(result.key, 'cursor.accessToken');
});

test('readCursorAccessToken rejects expired tokens and missing rows', async () => {
  const expired = makeJwt({sub: 'old', exp: 1000000000});
  await assert.rejects(() => readCursorAccessToken({
    homeDir: '/tmp/home',
    platformName: 'darwin',
    keychainPassword: 'pw',
    readSqlite: fakeSqlite({'cursor.accessToken': expired}),
    now: () => 1800000000 * 1000
  }), /已过期/);
  await assert.rejects(() => readCursorAccessToken({
    homeDir: '/tmp/home',
    platformName: 'darwin',
    keychainPassword: 'pw',
    readSqlite: fakeSqlite({}),
    now: () => 1800000000 * 1000
  }), /未找到 Cursor 登录凭据/);
});

test('readCursorAccessToken decrypts the Windows safeStorage format with the DPAPI key', async () => {
  const key = crypto.randomBytes(32);
  const token = makeJwt({sub: 'win', exp: 1900000000});
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  const stored = `cursor-safe-storage:v1:${Buffer.concat([Buffer.from('v10', 'latin1'), nonce, data]).toString('base64')}`;
  const result = await readCursorAccessToken({
    homeDir: '/tmp/home',
    platformName: 'win32',
    windowsKey: key,
    readSqlite: fakeSqlite({'cursorAuth/accessToken': stored}),
    now: () => 1800000000 * 1000
  });
  assert.equal(result.token, token);
});
