// Shared Cursor credential helpers.
//
// Cursor keeps the signed-in account's access token in its Electron
// `state.vscdb` (`cursorAuth/accessToken`, wrapped in Electron safeStorage;
// older builds kept a plain `cursor.accessToken`). The same token is needed
// by two callers inside the bridge:
//
//   - the remote voice service (STT / Voice Chat) calls Cursor's backend;
//   - the Agent Host client pushes it back to the Agent Host daemon
//     (`UpdateDaemonAuth`) when the daemon started without auth — a daemon
//     restart (Cursor update, crash, idle exit) clears its in-memory auth
//     slots, and until a client pushes credentials again ListModels fails with
//     "listing models needs an access token".
//
// Decryption mirrors Cursor's own safeStorage: macOS uses the Keychain secret
// (`Cursor Safe Storage` / `Cursor Key`) with Chromium's v10 AES-128-CBC
// derivation; Windows uses the DPAPI-protected AES-256 key in `Local State`
// with Chromium's v10 AES-256-GCM payload.
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import platform, {cursorUserDirFor} from './platform.js';
import {powershellExecutable} from './install.js';

export const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken';
export const LEGACY_ACCESS_TOKEN_KEY = 'cursor.accessToken';
export const SAFE_STORAGE_PREFIX = 'cursor-safe-storage:v1:';
export const KEYCHAIN_SERVICE = 'Cursor Safe Storage';
export const KEYCHAIN_ACCOUNT = 'Cursor Key';
export const SAFE_STORAGE_SALT = 'saltysalt';
export const SAFE_STORAGE_ITERATIONS = 1003;

// Cursor stores `cursorAuth/accessToken` as `<prefix><base64(v10|payload)>`
// where the payload is Electron safeStorage AES-128-CBC data keyed by the
// macOS Keychain secret (`PBKDF2-SHA1`, salt `saltysalt`, 1003 iterations,
// 16-byte key, IV = 16 spaces). `v10` is Chromium's macOS key-derivation tag.
export function decryptCursorSafeStorage(encoded, keychainPassword) {
  if (typeof encoded !== 'string' || !encoded.startsWith(SAFE_STORAGE_PREFIX)) {
    throw new Error('凭据编码格式不支持');
  }
  if (!keychainPassword) throw new Error('缺少钥匙串密钥');
  const raw = Buffer.from(encoded.slice(SAFE_STORAGE_PREFIX.length), 'base64');
  if (raw.length < 4) throw new Error('凭据内容无效');
  const data = raw[0] === 0x76 && raw[1] === 0x31 && raw[2] === 0x30 ? raw.subarray(3) : raw;
  const key = crypto.pbkdf2Sync(String(keychainPassword), SAFE_STORAGE_SALT, SAFE_STORAGE_ITERATIONS, 16, 'sha1');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// Windows: Electron's os_crypt keeps a random 256-bit AES key in `Local State`
// as `os_crypt.encrypted_key` (base64, `DPAPI` prefix + DPAPI blob, current-user
// scope) and encrypts each value as `v10 || 12-byte nonce || AES-256-GCM
// (ciphertext || 16-byte tag)` — Chromium's Windows v10 format. Cursor wraps
// that buffer with the same `cursor-safe-storage:v1:` prefix it uses on macOS.
export function decryptCursorWindowsSafeStorage(encoded, aesKey) {
  if (typeof encoded !== 'string' || !encoded.startsWith(SAFE_STORAGE_PREFIX)) {
    throw new Error('凭据编码格式不支持');
  }
  const key = Buffer.isBuffer(aesKey) ? aesKey : (aesKey instanceof Uint8Array ? Buffer.from(aesKey) : null);
  if (!key || key.length !== 32) throw new Error('缺少 Windows 凭据密钥');
  const raw = Buffer.from(encoded.slice(SAFE_STORAGE_PREFIX.length), 'base64');
  if (raw.length < 3 + 12 + 16) throw new Error('凭据内容无效');
  if (!(raw[0] === 0x76 && raw[1] === 0x31 && raw[2] === 0x30)) throw new Error('凭据编码格式不支持');
  const nonce = raw.subarray(3, 15);
  const body = raw.subarray(15, raw.length - 16);
  const tag = raw.subarray(raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function runCommand(file, args, {timeout = 6000} = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {encoding: 'utf8', timeout, windowsHide: true}, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message || error).trim() || '命令执行失败'));
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

function quoteSqlText(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function keychainSecretFor({keychainPassword, runCommandImpl, platformName}) {
  if (keychainPassword) return String(keychainPassword);
  if (platformName !== 'darwin') throw new Error('当前平台暂不支持读取 Cursor 凭据');
  const output = await runCommandImpl('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w']);
  const secret = String(output || '').trim();
  if (!secret) throw new Error('未能读取 Cursor 钥匙串凭据');
  return secret;
}

async function windowsSafeStorageKeyFor({windowsKey, runCommandImpl, homeDir, platformName}) {
  if (windowsKey) {
    const value = Buffer.isBuffer(windowsKey) ? Buffer.from(windowsKey) : Buffer.from(String(windowsKey), 'base64');
    if (value.length !== 32) throw new Error('Windows 凭据密钥长度无效');
    return value;
  }
  if (platformName !== 'win32') throw new Error('当前平台暂不支持读取 Cursor 凭据');
  const localState = path.join(path.dirname(cursorUserDirFor(homeDir, platformName)), 'Local State');
  // PowerShell is not guaranteed on the plugin host's PATH (issue #53), so
  // resolve it by absolute path; the DPAPI blob never crosses the command
  // line, PowerShell reads `Local State` itself and prints only the base64
  // unwrapped AES key on stdout.
  const quoted = localState.replace(/'/g, "''");
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$s = Get-Content -Raw -LiteralPath '${quoted}'`,
    '$k = [Convert]::FromBase64String(($s | ConvertFrom-Json).os_crypt.encrypted_key)',
    "if ([Text.Encoding]::ASCII.GetString($k, 0, 5) -ne 'DPAPI') { throw 'encrypted_key is not DPAPI' }",
    '[byte[]]$blob = $k[5..($k.Length - 1)]',
    '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($plain)'
  ].join('; ');
  const output = await runCommandImpl(powershellExecutable(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {timeout: 15000});
  const key = Buffer.from(String(output || '').trim(), 'base64');
  if (key.length !== 32) throw new Error('未能读取 Cursor Windows 凭据密钥');
  return key;
}

// Read and decrypt the local Cursor access token.
//
// `readSqlite(dbPath, sql, options)` is the bridge's sqlite runner
// (`control/database.js`), injected so this module stays free of control/
// imports. Returns `{token, expMs, key}`; throws when no usable credential
// exists (missing row, undecryptable value, or an expired JWT — an expired
// legacy `cursor.accessToken` is skipped in favour of the encrypted
// `cursorAuth/accessToken` slot).
export async function readCursorAccessToken({
  homeDir = os.homedir(),
  platformName = process.platform,
  runCommandImpl = runCommand,
  readSqlite = null,
  keychainPassword = null,
  windowsKey = null,
  now = Date.now,
} = {}) {
  if (typeof readSqlite !== 'function') throw new Error('缺少 sqlite 读取器');
  const stateDb = path.join(platform.current.cursorGlobalStorage(homeDir), 'state.vscdb');
  let lastError = null;
  for (const key of [ACCESS_TOKEN_KEY, LEGACY_ACCESS_TOKEN_KEY]) {
    let stored = '';
    try {
      const output = await readSqlite(stateDb, `SELECT value FROM ItemTable WHERE key = ${quoteSqlText(key)};`, {
        readonly: true, json: true, timeout: 15000, busyTimeout: 4000
      });
      const rows = JSON.parse(String(output || '[]').trim() || '[]');
      stored = Array.isArray(rows) && rows[0] ? String(rows[0].value || '').trim() : '';
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!stored) continue;
    let token = stored;
    try {
      if (stored.startsWith(SAFE_STORAGE_PREFIX)) {
        token = platformName === 'win32'
          ? decryptCursorWindowsSafeStorage(stored, await windowsSafeStorageKeyFor({windowsKey, runCommandImpl, homeDir, platformName}))
          : decryptCursorSafeStorage(stored, await keychainSecretFor({keychainPassword, runCommandImpl, platformName}));
      }
    } catch (error) {
      lastError = error;
      continue;
    }
    token = String(token || '').trim();
    if (!token) continue;
    const payload = decodeJwtPayload(token);
    const expMs = payload && Number.isFinite(Number(payload.exp)) ? Number(payload.exp) * 1000 : 0;
    if (expMs && expMs <= now()) {
      lastError = new Error('Cursor 登录凭据已过期');
      continue;
    }
    return {token, expMs, key};
  }
  throw lastError || new Error('未找到 Cursor 登录凭据');
}
