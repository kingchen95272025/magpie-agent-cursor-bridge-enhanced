import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  hotpCode,
  normalizeRecoveryCode,
  otpauthUri,
  totpCode,
  verifyTotp
} from '../lib/totp.js';

// RFC 6238 Appendix B uses the ASCII key "12345678901234567890" (20 bytes).
const RFC_KEY = Buffer.from('12345678901234567890', 'ascii');
const RFC_SECRET = base32Encode(RFC_KEY);

test('base32 round-trips and matches RFC 4648 ("12345678901234567890")', () => {
  assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(base32Decode(RFC_SECRET).toString('ascii'), '12345678901234567890');
  assert.deepEqual(base32Decode(RFC_SECRET.toLowerCase()).toString('ascii'), '12345678901234567890');
  assert.deepEqual(base32Decode(`${RFC_SECRET}====`).toString('ascii'), '12345678901234567890');
  assert.deepEqual(base32Decode(''), Buffer.alloc(0));
  assert.throws(() => base32Decode('not base32!'), /Base32 密钥格式无效/);
  const secret = generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(secret).length, 20);
});

test('RFC 6238 Appendix B test vectors (SHA1, 8 digits)', () => {
  const vectors = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130']
  ];
  for (const [atSeconds, expected] of vectors) {
    assert.equal(hotpCode(RFC_SECRET, Math.floor(atSeconds / 30), 8), expected, `T=${atSeconds}`);
    assert.equal(totpCode(RFC_SECRET, {at: atSeconds * 1000, digits: 8}), expected, `totp T=${atSeconds}`);
  }
});

test('verifyTotp accepts the current step and ±1 window, rejects outside steps', () => {
  const secret = generateTotpSecret();
  const at = 1_700_000_000_000;
  const step = Math.floor(at / 1000 / 30);
  const code = totpCode(secret, {at});
  assert.deepEqual(verifyTotp(secret, code, {at}), {ok: true, step});
  assert.deepEqual(verifyTotp(secret, totpCode(secret, {at: at - 30_000}), {at}), {ok: true, step: step - 1});
  assert.deepEqual(verifyTotp(secret, totpCode(secret, {at: at + 30_000}), {at}), {ok: true, step: step + 1});
  assert.equal(verifyTotp(secret, totpCode(secret, {at: at + 90_000}), {at}).ok, false);
  assert.equal(verifyTotp(secret, totpCode(secret, {at: at - 90_000}), {at}).ok, false);
  // Spaces are tolerated; wrong shapes are rejected before any HMAC work.
  assert.deepEqual(verifyTotp(secret, ` ${code.slice(0, 3)} ${code.slice(3)} `, {at}), {ok: true, step});
  assert.deepEqual(verifyTotp(secret, '12345', {at}), {ok: false, reason: 'format'});
  assert.deepEqual(verifyTotp(secret, 'abcdef', {at}), {ok: false, reason: 'format'});
  assert.deepEqual(verifyTotp(secret, '000000', {at}).ok, false);
  assert.deepEqual(verifyTotp('bad!', code, {at}), {ok: false, reason: 'secret'});
});

test('verifyTotp rejects replay of an already-consumed step', () => {
  const secret = generateTotpSecret();
  const at = 1_700_000_000_000;
  const step = Math.floor(at / 1000 / 30);
  const code = totpCode(secret, {at});
  assert.deepEqual(verifyTotp(secret, code, {at, lastStep: step - 1}), {ok: true, step}, 'older marker still allows this step');
  assert.deepEqual(verifyTotp(secret, code, {at, lastStep: step}), {ok: false, reason: 'mismatch'}, 'same step is consumed');
  // A step older than the marker (inside the window) is rejected too.
  assert.equal(verifyTotp(secret, totpCode(secret, {at: at - 30_000}), {at, lastStep: step}).ok, false);
  // The next step is accepted again.
  assert.deepEqual(verifyTotp(secret, totpCode(secret, {at: at + 30_000}), {at, lastStep: step}), {ok: true, step: step + 1});
});

test('otpauth URI carries the base32 secret and display-only labels', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const uri = otpauthUri({secret, issuer: 'Grok Build Bridge', account: '我的手机'});
  assert.match(uri, /^otpauth:\/\/totp\/Grok%20Build%20Bridge:%E6%88%91%E7%9A%84%E6%89%8B%E6%9C%BA\?/);
  assert.ok(uri.includes(`secret=${secret}`));
  assert.ok(uri.includes('issuer=Grok%20Build%20Bridge'));
  assert.ok(uri.includes('algorithm=SHA1'));
  assert.ok(uri.includes('digits=6'));
  assert.ok(uri.includes('period=30'));
  assert.ok(!secret.includes('='), 'secret is not padded');
  const bare = otpauthUri({secret, account: 'phone'});
  assert.match(bare, /^otpauth:\/\/totp\/phone\?/);
  assert.ok(!bare.includes('issuer='));
});

test('recovery codes are one-time style tokens that normalize and hash', () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  for (const code of codes) assert.match(code, /^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
  assert.equal(normalizeRecoveryCode(codes[0].toLowerCase().replace('-', ' ')), normalizeRecoveryCode(codes[0]));
  assert.equal(normalizeRecoveryCode('  ab12-cd34 '), 'AB12CD34');
  const hash = hashRecoveryCode(codes[0]);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hashRecoveryCode(` ${codes[0].toLowerCase()} `), hash, 'case and separators do not change the hash');
  assert.notEqual(hashRecoveryCode(codes[1]), hash);
});
