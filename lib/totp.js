// RFC 6238 TOTP (+ RFC 4226 HOTP) and RFC 4648 base32, dependency-free.
//
// Shared secrets are 160-bit random values rendered as base32 (no padding).
// The 6-digit / 30-second / HMAC-SHA1 defaults are the common subset every
// authenticator app (Google, Microsoft, 1Password, iCloud Passwords, ...)
// implements from an otpauth:// URI. Nothing here needs a domain, a network
// call or a certificate: the phone computes the same code offline and the
// server verifies it locally with node:crypto only.
import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;
export const RECOVERY_CODE_COUNT = 8;

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = String(text ?? '').toUpperCase().replace(/\s+/g, '').replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('Base32 密钥格式无效');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// 20 random bytes -> 32 base32 characters (160 bits), the RFC 4226 recommendation.
export function generateTotpSecret() {
  return base32Encode(randomBytes(20));
}

export function hotpCode(secret, counter, digits = TOTP_DIGITS) {
  const key = Buffer.isBuffer(secret) ? secret : base32Decode(secret);
  if (!key.length) throw new Error('TOTP 密钥为空');
  const count = BigInt(counter);
  if (count < 0n) throw new Error('TOTP 计数器无效');
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(count);
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % (10 ** digits)).padStart(digits, '0');
}

export function totpCode(secret, {at = Date.now(), period = TOTP_PERIOD_SECONDS, digits = TOTP_DIGITS} = {}) {
  const step = Math.floor(at / 1000 / period);
  return hotpCode(secret, step, digits);
}

// Checks a code against the current step ± window (clock drift), rejecting
// steps already consumed (replay protection). Returns {ok:true, step} so the
// caller can persist the accepted step, or {ok:false, reason}.
export function verifyTotp(secret, code, {at = Date.now(), period = TOTP_PERIOD_SECONDS, digits = TOTP_DIGITS, window = TOTP_WINDOW, lastStep = 0} = {}) {
  const normalized = String(code ?? '').replace(/\s+/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) return {ok: false, reason: 'format'};
  let key;
  try { key = base32Decode(secret); } catch { return {ok: false, reason: 'secret'}; }
  if (!key.length) return {ok: false, reason: 'secret'};
  const current = Math.floor(at / 1000 / period);
  const span = Math.max(0, Math.floor(Number(window) || 0));
  const last = Number.isFinite(Number(lastStep)) ? Number(lastStep) : 0;
  const given = Buffer.from(normalized);
  for (let delta = -span; delta <= span; delta += 1) {
    const step = current + delta;
    if (step < 0 || step <= last) continue;
    const expected = Buffer.from(hotpCode(key, step, digits));
    if (expected.length === given.length && timingSafeEqual(expected, given)) return {ok: true, step};
  }
  return {ok: false, reason: 'mismatch'};
}

// otpauth:// URI: issuer and account are display labels only — never a domain.
// Query: secret (base32), issuer, algorithm=SHA1, digits, period.
export function otpauthUri({secret, issuer = '', account = '', digits = TOTP_DIGITS, period = TOTP_PERIOD_SECONDS} = {}) {
  const label = issuer
    ? `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
    : encodeURIComponent(account);
  const query = [`secret=${encodeURIComponent(secret)}`];
  if (issuer) query.push(`issuer=${encodeURIComponent(issuer)}`);
  query.push('algorithm=SHA1', `digits=${digits}`, `period=${period}`);
  return `otpauth://totp/${label}?${query.join('&')}`;
}

export function normalizeRecoveryCode(value) {
  return String(value ?? '').toUpperCase().replace(/[\s-]+/g, '');
}

// One-time recovery codes: 8 characters from 5 random bytes, shown as XXXX-XXXX.
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = new Set();
  while (codes.size < count) {
    const raw = base32Encode(randomBytes(5));
    codes.add(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return [...codes];
}

export function hashRecoveryCode(code) {
  return createHash('sha256').update(normalizeRecoveryCode(code), 'utf8').digest('hex');
}
