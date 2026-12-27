// Per-key TOTP bindings for the execution service's remote access gate.
//
// Secrets live in a 0600 file beside bridge-settings.json, NOT in the settings
// payload: the console returns settings wholesale and logs/diagnostics redact
// them, and the remote page must never be able to read a secret. The console
// is the only writer of secrets (begin / confirm / cancel / remove); the
// execution server only reads them and advances the replay marker (lastStep)
// after a successful verification.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {atomic} from './settings.js';
import {generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, normalizeRecoveryCode, otpauthUri, verifyTotp} from './totp.js';

export const EXECUTION_TOTP_FILE = 'execution-totp.json';
export const EXECUTION_TOTP_PENDING_TTL_MS = 15 * 60 * 1000;
const SECRET_PATTERN = /^[A-Z2-7]{16,64}$/;
const RECOVERY_HASH_PATTERN = /^[0-9a-f]{64}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

export function executionTotpFile(root) {
  return path.join(root, EXECUTION_TOTP_FILE);
}

function validSecret(value) {
  const secret = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return SECRET_PATTERN.test(secret) ? secret : '';
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = {};
  const secret = validSecret(raw.secret);
  if (secret) {
    record.secret = secret;
    const boundAt = Number(raw.boundAt);
    const lastStep = Number(raw.lastStep);
    record.boundAt = Number.isFinite(boundAt) && boundAt > 0 ? Math.floor(boundAt) : 0;
    record.lastStep = Number.isFinite(lastStep) && lastStep > 0 ? Math.floor(lastStep) : 0;
    record.recovery = Array.isArray(raw.recovery)
      ? raw.recovery.filter((hash) => typeof hash === 'string' && RECOVERY_HASH_PATTERN.test(hash))
      : [];
  }
  if (raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending)) {
    const pendingSecret = validSecret(raw.pending.secret);
    if (pendingSecret) {
      const createdAt = Number(raw.pending.createdAt);
      record.pending = {
        secret: pendingSecret,
        createdAt: Number.isFinite(createdAt) ? Math.floor(createdAt) : 0
      };
    }
  }
  return record.secret || record.pending ? record : null;
}

// Tolerant read: a missing file is "no bindings" (fresh installs). A corrupt
// file returns {ok:false} so callers that REQUIRE a TOTP fail closed instead
// of silently dropping to key-only access.
export function readExecutionTotpStore(root) {
  let text;
  try {
    text = fs.readFileSync(executionTotpFile(root), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return {ok: true, keys: {}};
    return {ok: false, error: String(error?.message || error)};
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return {ok: false, error: '动态密码配置文件损坏'}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {ok: false, error: '动态密码配置文件损坏'};
  }
  const keys = {};
  const rawKeys = parsed.keys && typeof parsed.keys === 'object' && !Array.isArray(parsed.keys) ? parsed.keys : {};
  for (const [id, raw] of Object.entries(rawKeys)) {
    if (!KEY_ID_PATTERN.test(id)) continue;
    const record = normalizeRecord(raw);
    if (record) keys[id] = record;
  }
  return {ok: true, keys};
}

export function writeExecutionTotpStore(root, keys) {
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  const file = executionTotpFile(root);
  atomic(file, `${JSON.stringify({version: 1, keys}, null, 2)}\n`);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

// Cookie-session fingerprint: changes when a secret is bound, rebound or
// removed, which revokes every cookie issued under the previous state. The
// fingerprint is an HMAC input, not a secret — the cookie itself is keyed by
// the connection key.
export function executionTotpFingerprint(record) {
  const secret = record && typeof record.secret === 'string' ? record.secret : '';
  return secret ? createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16) : 'none';
}

export function totpFingerprintFor(storeState, keyId) {
  if (!storeState || storeState.ok !== true) return 'corrupt';
  return executionTotpFingerprint(storeState.keys?.[keyId]);
}

// Secret-free status map for the console: {keyId: {bound, boundAt,
// recoveryRemaining, pending}}. `keyIds` limits the result to keys that are
// still configured; orphan records (deleted keys) are simply not reported.
export function executionTotpStatus(root, keyIds = []) {
  const store = readExecutionTotpStore(root);
  const keys = {};
  if (store.ok) {
    const wanted = Array.isArray(keyIds) && keyIds.length ? new Set(keyIds) : null;
    for (const [id, record] of Object.entries(store.keys)) {
      if (wanted && !wanted.has(id)) continue;
      keys[id] = {
        bound: Boolean(record.secret),
        boundAt: record.boundAt || 0,
        recoveryRemaining: Array.isArray(record.recovery) ? record.recovery.length : 0,
        pending: Boolean(record.pending)
      };
    }
  }
  return {ok: store.ok, keys};
}

// Starts a binding: a pending secret is stored (an existing confirmed secret
// stays active until the new one is confirmed) and the otpauth URI returned
// once so the console can render the QR code locally.
export function beginExecutionTotp(root, keyId, {issuer = '', account = '', now = Date.now()} = {}) {
  const secret = generateTotpSecret();
  const store = readExecutionTotpStore(root);
  if (!store.ok) throw new Error('动态密码配置读取失败，请检查 execution-totp.json');
  const record = store.keys[keyId] || {};
  store.keys[keyId] = {...record, pending: {secret, createdAt: now}};
  writeExecutionTotpStore(root, store.keys);
  return {secret, uri: otpauthUri({secret, issuer, account})};
}

// Confirms the pending secret with the first 6-digit code from the app; on
// success the secret becomes active and a fresh set of one-time recovery codes
// is generated (returned once in plaintext, stored as sha256 hashes).
export function confirmExecutionTotp(root, keyId, code, {now = Date.now()} = {}) {
  const store = readExecutionTotpStore(root);
  if (!store.ok) return {ok: false, error: '读取动态密码配置失败，请稍后重试'};
  const pending = store.keys[keyId]?.pending;
  if (!pending) return {ok: false, error: '没有待确认的绑定，请重新生成二维码'};
  if (now - pending.createdAt > EXECUTION_TOTP_PENDING_TTL_MS) {
    return {ok: false, error: '绑定已过期，请重新生成二维码'};
  }
  const verdict = verifyTotp(pending.secret, code, {at: now});
  if (!verdict.ok) return {ok: false, error: '动态码不正确，请确认手机上显示的最新代码'};
  const recoveryCodes = generateRecoveryCodes();
  store.keys[keyId] = {
    secret: pending.secret,
    boundAt: now,
    lastStep: 0,
    recovery: recoveryCodes.map(hashRecoveryCode)
  };
  writeExecutionTotpStore(root, store.keys);
  return {ok: true, recoveryCodes};
}

// Drops only the pending secret; an existing confirmed binding is untouched.
export function cancelExecutionTotp(root, keyId) {
  const store = readExecutionTotpStore(root);
  if (!store.ok) return {ok: false, error: '读取动态密码配置失败'};
  const record = store.keys[keyId];
  if (!record) return {ok: true};
  if (record.secret) {
    delete record.pending;
    store.keys[keyId] = record;
  } else {
    delete store.keys[keyId];
  }
  writeExecutionTotpStore(root, store.keys);
  return {ok: true};
}

export function removeExecutionTotp(root, keyId) {
  const store = readExecutionTotpStore(root);
  if (!store.ok) return {ok: false, error: '读取动态密码配置失败'};
  if (!(keyId in store.keys)) return {ok: true};
  delete store.keys[keyId];
  writeExecutionTotpStore(root, store.keys);
  return {ok: true};
}

// Verifies a 6-digit TOTP code or a one-time recovery code for one key and
// advances the stored replay marker / consumes the recovery code. `at` is
// milliseconds since the epoch (injectable for tests). `reason` is
// 'unavailable' when the binding cannot be read (caller fails closed).
export function verifyExecutionTotp(root, keyId, token, {at = Date.now()} = {}) {
  const store = readExecutionTotpStore(root);
  if (!store.ok) return {ok: false, reason: 'unavailable'};
  const record = store.keys[keyId];
  if (!record || !record.secret) return {ok: false, reason: 'unavailable'};
  const value = String(token ?? '').trim();
  if (!value) return {ok: false, reason: 'mismatch'};
  if (/^\d{6}$/.test(value)) {
    const verdict = verifyTotp(record.secret, value, {at, lastStep: record.lastStep});
    if (!verdict.ok) return {ok: false, reason: 'mismatch'};
    record.lastStep = verdict.step;
    try { writeExecutionTotpStore(root, store.keys); } catch { return {ok: false, reason: 'unavailable'}; }
    return {ok: true, method: 'totp'};
  }
  const normalized = normalizeRecoveryCode(value);
  if (!normalized) return {ok: false, reason: 'mismatch'};
  const hash = hashRecoveryCode(normalized);
  const index = Array.isArray(record.recovery) ? record.recovery.indexOf(hash) : -1;
  if (index < 0) return {ok: false, reason: 'mismatch'};
  record.recovery.splice(index, 1);
  try { writeExecutionTotpStore(root, store.keys); } catch { return {ok: false, reason: 'unavailable'}; }
  return {ok: true, method: 'recovery'};
}
