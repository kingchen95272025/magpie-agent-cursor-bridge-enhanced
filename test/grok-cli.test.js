import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BLOCK_BEGIN,
  BLOCK_END,
  MODEL_PREFIX,
  grokHomeFor,
  grokConfigFor,
  modelSlug,
  grokBlockLines,
  stripBlock,
  blockModels,
  installGrokConfig,
  removeGrokConfig,
  grokCliStatus,
  syncGrokConfig
} from '../lib/grok-cli.js';

function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cli-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  return {base, home: path.join(base, 'home'), root: path.join(base, 'root')};
}

const connection = {
  enabled: true,
  gateway: 'http://127.0.0.1:3425/v1',
  key: 'placeholder',
  models: [
    {id: 'group/opus', name: 'Opus · routing group', context: 1000000},
    {id: 'gpt/gpt-6.2-sol', name: 'GPT "Sol"', context: 200000}
  ]
};

test('grokHomeFor honours GROK_HOME and defaults to ~/.grok', () => {
  assert.equal(grokHomeFor({home: '/home/u', plat: 'darwin', environment: {}}), '/home/u/.grok');
  // GROK_HOME is returned verbatim; joining would rewrite it on Windows.
  assert.equal(grokHomeFor({home: '/home/u', plat: 'darwin', environment: {GROK_HOME: '/custom/grok'}}), '/custom/grok');
  assert.equal(grokConfigFor({home: '/home/u', plat: 'darwin', environment: {}}), '/home/u/.grok/config.toml');
  assert.equal(grokConfigFor({home: 'C:\\Users\\u', plat: 'win32', environment: {}}), 'C:\\Users\\u\\.grok\\config.toml');
});

test('modelSlug is stable and disambiguates collisions', () => {
  const used = new Set();
  assert.equal(modelSlug('group/opus', used), `${MODEL_PREFIX}group-opus`);
  assert.equal(modelSlug('group-opus', used), `${MODEL_PREFIX}group-opus-2`);
  assert.equal(modelSlug('///', used), `${MODEL_PREFIX}model`);
});

test('grokBlockLines writes quoted TOML keys and escapes user values', () => {
  const lines = grokBlockLines({gateway: connection.gateway, key: connection.key, models: connection.models});
  const text = lines.join('\n');
  assert.match(text, /^# >>> magpie-bridge >>>/);
  assert.match(text, /\[model\."magpie-group-opus"\]/);
  assert.match(text, /model = "group\/opus"/);
  assert.match(text, /base_url = "http:\/\/127\.0\.0\.1:3425\/v1"/);
  assert.match(text, /api_key = "placeholder"/);
  assert.match(text, /api_backend = "chat_completions"/);
  assert.match(text, /context_window = 1000000/);
  assert.match(text, /name = "GPT \\"Sol\\""/);
  assert.match(text, new RegExp(BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('blockModels reads only the managed block', () => {
  const text = [
    '[cli]',
    'channel = "unified"',
    '',
    BLOCK_BEGIN,
    '[model."magpie-group-opus"]',
    'model = "group/opus"',
    BLOCK_END
  ].join('\n');
  assert.deepEqual(blockModels(text), ['magpie-group-opus']);
  assert.equal(blockModels('[cli]\n'), null);
});

test('stripBlock removes the block and keeps the user content intact', () => {
  const original = '[cli]\nchannel = "unified"\n\n[cli.channels.unified]\nbinary = "agent-host"\n';
  const withBlock = `${original}\n${BLOCK_BEGIN}\n[model."magpie-x"]\nmodel = "x"\n${BLOCK_END}\n`;
  const stripped = stripBlock(withBlock);
  assert.equal(stripped.removed, true);
  assert.equal(stripped.text, original);
  assert.equal(stripBlock(original).removed, false);
});

test('stripBlock only touches the block and its boundary newlines', () => {
  // Trailing spaces and runs of blank lines inside a multi-line string are
  // user content, not something the block removal may normalise away.
  const user = '[cli]\r\nchannel = "unified"\r\n\r\n[model.user]\r\nprompt = """\r\nkeep   \r\n\r\n\r\nend"""\r\n';
  const withBlock = `${user}\n${BLOCK_BEGIN}\n[model."magpie-x"]\nmodel = "x"\n${BLOCK_END}\n`;
  const stripped = stripBlock(withBlock);
  assert.equal(stripped.removed, true);
  assert.equal(stripped.text, user);

  // A BEGIN without an END is not a removable block.
  const broken = `[cli]\nchannel = "unified"\n${BLOCK_BEGIN}\nfoo = 1\n`;
  const untouched = stripBlock(broken);
  assert.equal(untouched.removed, false);
  assert.equal(untouched.text, broken);
});

test('install and remove keep user content outside the block byte-for-byte', (t) => {
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  const original = [
    '[cli]',
    'channel = "unified"',
    '',
    '[model.user]',
    'prompt = """',
    'trailing spaces stay   ',
    '',
    '',
    '',
    'end"""',
    ''
  ].join('\n');
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, original);

  assert.equal(installGrokConfig({home, plat: 'darwin', environment: {}, connection}).ok, true);
  const injected = fs.readFileSync(configPath, 'utf8');
  assert.ok(injected.startsWith(original));
  assert.match(injected, /# >>> magpie-bridge >>>/);

  const removed = removeGrokConfig({home, plat: 'darwin', environment: {}});
  assert.equal(removed.removed, true);
  assert.equal(fs.readFileSync(configPath, 'utf8'), original);
});

test('a CRLF config is restored byte-for-byte after removal', (t) => {
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  const original = '[cli]\r\nchannel = "unified"\r\n\r\n[model.user]\r\nprompt = """\r\nkeep   \r\n\r\n\r\nend"""\r\n';
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, original);

  assert.equal(installGrokConfig({home, plat: 'darwin', environment: {}, connection}).ok, true);
  assert.equal(removeGrokConfig({home, plat: 'darwin', environment: {}}).removed, true);
  assert.equal(fs.readFileSync(configPath, 'utf8'), original);
});

test('a whole-file CRLF conversion around the block is still removable', (t) => {
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  const original = '[cli]\r\nchannel = "unified"\r\n';
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, original);
  assert.equal(installGrokConfig({home, plat: 'darwin', environment: {}, connection}).ok, true);
  // An editor saved the whole file, block included, with Windows line endings.
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(/\r?\n/g, '\r\n'));

  assert.equal(removeGrokConfig({home, plat: 'darwin', environment: {}}).removed, true);
  assert.equal(fs.readFileSync(configPath, 'utf8'), original);
  assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /\r\r|\n\r/);
});

test('content appended after the block is not glued to the preceding line', (t) => {
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  const original = '[cli]\nx = 1';
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, original);
  assert.equal(installGrokConfig({home, plat: 'darwin', environment: {}, connection}).ok, true);
  // No trailing newline in the original config, and the user added their own
  // table after the managed block.
  fs.appendFileSync(configPath, '[user.after]\nx = 1\n');

  assert.equal(removeGrokConfig({home, plat: 'darwin', environment: {}}).removed, true);
  const restored = fs.readFileSync(configPath, 'utf8');
  assert.equal(restored, '[cli]\nx = 1\n[user.after]\nx = 1\n');
  assert.doesNotMatch(restored, /x = 1\[user/);
});

test('removeGrokConfig never claims success for an unterminated block', (t) => {
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  const broken = `[cli]\nchannel = "unified"\n${BLOCK_BEGIN}\n[model."magpie-x"]\nmodel = "x"\n`;
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, broken);

  const result = removeGrokConfig({home, plat: 'darwin', environment: {}});
  assert.equal(result.ok, true);
  assert.equal(result.removed, false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), broken);
});

test('installGrokConfig is idempotent and removable', (t) => {
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, '[cli]\nchannel = "unified"\n');

  const first = installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  const text = fs.readFileSync(configPath, 'utf8');
  assert.match(text, /^\[cli\]\nchannel = "unified"/);
  assert.match(text, /# >>> magpie-bridge >>>/);

  const second = installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  assert.equal(second.changed, false);

  const removed = removeGrokConfig({home, plat: 'darwin', environment: {}});
  assert.equal(removed.removed, true);
  assert.equal(fs.readFileSync(configPath, 'utf8'), '[cli]\nchannel = "unified"\n');
  assert.equal(removeGrokConfig({home, plat: 'darwin', environment: {}}).removed, false);
});

test('installGrokConfig tightens an existing config.toml to 0600', {skip: process.platform === 'win32'}, (t) => {
  // The generated block carries the Magpie api_key; an existing 0644 file must
  // not stay readable to other users just because the target already existed.
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, '[cli]\nchannel = "unified"\n');
  fs.chmodSync(configPath, 0o644);
  const result = installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  assert.equal(result.ok, true);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600 & ~process.umask());
});

test('installGrokConfig replaces a symlinked config instead of writing the key through it', {skip: process.platform === 'win32'}, (t) => {
  // A config.toml linked into a dotfiles repository must not receive the
  // Magpie API key merely because grok is configured through a symlink.
  const {base, home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  const real = path.join(base, 'dotfiles', 'config.toml');
  fs.mkdirSync(path.dirname(real), {recursive: true});
  fs.writeFileSync(real, '[cli]\nchannel = "unified"\n');
  fs.symlinkSync(real, configPath);
  const result = installGrokConfig({
    home, plat: 'darwin', environment: {},
    connection: {...connection, key: 'SECRET-MAGPIE-KEY'}
  });
  assert.equal(result.ok, true);
  assert.doesNotMatch(fs.readFileSync(real, 'utf8'), /SECRET-MAGPIE-KEY/, 'the linked dotfile never sees the key');
  assert.equal(fs.lstatSync(configPath).isSymbolicLink(), false, 'the link is replaced, not written through');
  assert.match(fs.readFileSync(configPath, 'utf8'), /SECRET-MAGPIE-KEY/);
});

test('installGrokConfig refuses to collide with a user-owned magpie model', (t) => {
  const {home} = workspace(t);
  const configPath = grokConfigFor({home, plat: 'darwin', environment: {}});
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  fs.writeFileSync(configPath, '[model."magpie-mine"]\nmodel = "mine"\n');
  const result = installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'conflict');
  assert.equal(fs.readFileSync(configPath, 'utf8'), '[model."magpie-mine"]\nmodel = "mine"\n');
});

test('installGrokConfig creates the config when grok never wrote one', (t) => {
  const {home} = workspace(t);
  const result = installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  assert.equal(result.ok, true);
  const text = fs.readFileSync(grokConfigFor({home, plat: 'darwin', environment: {}}), 'utf8');
  assert.match(text, /^# >>> magpie-bridge >>>/);
});

test('installGrokConfig declines without a live Magpie connection', (t) => {
  const {home} = workspace(t);
  const result = installGrokConfig({home, plat: 'darwin', environment: {}, connection: {enabled: false}});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-connection');
});

test('grokCliStatus reports the injected catalogue and staleness', (t) => {
  const {home} = workspace(t);
  const status = grokCliStatus({home, plat: 'darwin', environment: {PATH: ''}, connection});
  assert.equal(status.injected, false);
  assert.equal(status.installed, false);
  installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  const injected = grokCliStatus({home, plat: 'darwin', environment: {PATH: ''}, connection});
  assert.equal(injected.injected, true);
  assert.equal(injected.modelCount, 2);
  assert.equal(injected.expectedModels, 2);
  assert.equal(injected.stale, false);
  const stale = grokCliStatus({
    home,
    plat: 'darwin',
    environment: {PATH: ''},
    connection: {...connection, models: connection.models.slice(0, 1)}
  });
  assert.equal(stale.stale, true);
});

test('syncGrokConfig injects then restores and skips machines without grok', (t) => {
  const {home} = workspace(t);
  fs.mkdirSync(path.join(home, '.grok'), {recursive: true});
  const installed = syncGrokConfig({home, plat: 'darwin', environment: {}, connection});
  assert.equal(installed.ok, true);
  assert.equal(installed.changed, true);
  const cleared = syncGrokConfig({home, plat: 'darwin', environment: {}, connection: {enabled: false}});
  assert.equal(cleared.removed, true);
  const missing = syncGrokConfig({home: path.join(home, 'nobody'), plat: 'darwin', environment: {}, connection});
  assert.equal(missing.reason, 'not-installed');
});

test('model display names, order and hidden list reach the grok block', (t) => {
  const {home} = workspace(t);
  installGrokConfig({
    home,
    plat: 'darwin',
    environment: {},
    connection,
    preferences: {
      modelNames: {'group/opus': 'Opus · 自定义'},
      modelOrder: ['gpt/gpt-6.2-sol'],
      modelHidden: ['group/opus'],
      keep: null
    }
  });
  const text = fs.readFileSync(grokConfigFor({home, plat: 'darwin', environment: {}}), 'utf8');
  // The hidden model leaves the block entirely; the remaining one keeps its
  // catalogue name (no custom name was set for it) and moves to the front.
  assert.equal(text.includes('model = "group/opus"'), false);
  assert.match(text, /name = "GPT \\"Sol\\""/);
  assert.ok(text.indexOf('magpie-gpt-gpt-6-2-sol') >= 0);
});

test('status counts hidden models out of the expected catalogue', (t) => {
  const {home} = workspace(t);
  installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  const before = grokCliStatus({home, plat: 'darwin', environment: {PATH: ''}, connection, preferences: {modelHidden: ['group/opus']}});
  assert.equal(before.modelCount, 2);
  assert.equal(before.expectedModels, 1);
  assert.equal(before.stale, true);
  installGrokConfig({home, plat: 'darwin', environment: {}, connection, preferences: {modelHidden: ['group/opus']}});
  const after = grokCliStatus({home, plat: 'darwin', environment: {PATH: ''}, connection, preferences: {modelHidden: ['group/opus']}});
  assert.equal(after.modelCount, 1);
  assert.equal(after.expectedModels, 1);
  assert.equal(after.stale, false);
});

test('a saved off intent wins over a live connection on every reconnect', (t) => {
  const {home} = workspace(t);
  fs.mkdirSync(path.join(home, '.grok'), {recursive: true});
  installGrokConfig({home, plat: 'darwin', environment: {}, connection});
  const result = syncGrokConfig({home, plat: 'darwin', environment: {}, connection, takeover: 'off'});
  assert.equal(result.removed, true);
  assert.equal(grokCliStatus({home, plat: 'darwin', environment: {PATH: ''}, connection}).injected, false);
  const again = syncGrokConfig({home, plat: 'darwin', environment: {}, connection, takeover: 'off'});
  assert.equal(again.removed, false);
});
