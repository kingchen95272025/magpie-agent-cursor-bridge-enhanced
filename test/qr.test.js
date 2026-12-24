import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'control/qr.js'), 'utf8');

function loadQr() {
  const context = vm.createContext({TextEncoder, console});
  vm.runInContext(source, context, {filename: 'control/qr.js'});
  return context.CxQr;
}

function digest(qr) {
  const flat = qr.modules.map((row) => row.map((dark) => (dark ? '1' : '0')).join('')).join('');
  return createHash('sha256').update(flat).digest('hex');
}

test('qr encoder produces scannable byte-mode matrices across versions', () => {
  const CxQr = loadQr();
  const lan = CxQr.encode('http://192.168.24.167:13590/');
  assert.equal(lan.version, 3);
  assert.equal(lan.size, 29);
  assert.equal(lan.modules.length, 29);
  assert.ok(lan.modules.every((row) => row.length === 29 && row.every((value) => typeof value === 'boolean')));
  // Matrix digests were verified by decoding the rendered PNGs with macOS Vision.
  assert.equal(digest(lan), 'f5c1a000f4af97e654663a89f3331cc66cc790c0f10741bffb3cedf6cc11427e');

  const local = CxQr.encode('http://127.0.0.1:13590/');
  assert.equal(local.version, 2);
  assert.equal(local.size, 25);
  assert.equal(digest(local), 'bb46cf6f41d43e61f7f373739a3a547beaa4dec419feb2f3d2baca7967e75c09');

  const version7 = CxQr.encode('http://example.local/' + 'd'.repeat(89));
  assert.equal(version7.version, 7);
  assert.equal(version7.size, 45);
  assert.equal(digest(version7), '306eb013707d176b664df1cb8ffad7690b6b283aba9c9ceced03cb23d94b8349');

  assert.equal(CxQr.encode('a'.repeat(213)).version, 10);
  assert.throws(() => CxQr.encode('a'.repeat(214)), /二维码内容过长/);
});
