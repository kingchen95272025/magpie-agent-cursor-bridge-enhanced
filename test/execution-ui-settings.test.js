import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXECUTION_UI_SETTING_KEYS,
  EXECUTION_UI_SETTINGS_FILE,
  EXECUTION_UI_TOP_MENU_ITEMS,
  createExecutionUiSettingsStore,
  normalizeExecutionUiBotMode,
  normalizeExecutionUiBotNotify,
  sanitizeExecutionUiSetting
} from '../control/execution-ui-settings.js';

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('botMode is a first-class ui setting key with default disabled', () => {
  assert.ok(EXECUTION_UI_SETTING_KEYS.includes('botMode'));
  assert.deepEqual(normalizeExecutionUiBotMode(undefined), {enabled: false});
  assert.deepEqual(normalizeExecutionUiBotMode({}), {enabled: false});
  assert.deepEqual(normalizeExecutionUiBotMode({enabled: 'yes'}), {enabled: false});
  assert.deepEqual(normalizeExecutionUiBotMode({enabled: true}), {enabled: true});
  assert.deepEqual(normalizeExecutionUiBotMode(true), {enabled: true});
  assert.deepEqual(normalizeExecutionUiBotMode({botsEnabled: true}), {enabled: true});
  assert.deepEqual(sanitizeExecutionUiSetting('botMode', {enabled: true}), {enabled: true});
  assert.deepEqual(sanitizeExecutionUiSetting('botMode', undefined), {enabled: false});
});

test('saving another setting keeps botMode persisted', () => {
  const root = tmpRoot('ui-botmode-');
  const file = path.join(root, EXECUTION_UI_SETTINGS_FILE);
  const store = createExecutionUiSettingsStore({root, now: () => 1000});
  const set1 = store.set('botMode', {enabled: true});
  assert.equal(set1.changed, true);
  assert.deepEqual(set1.settings.botMode, {enabled: true});
  // Reproduce the M1 live failure: a page save of an unrelated setting used to
  // drop botMode as an unknown key.
  store.set('conversationModes', {'11111111-1111-4111-8111-111111111111': 'agent'});
  store.set('theme', 'dark');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(disk.settings.botMode, {enabled: true});
  assert.equal(disk.settings.theme, 'dark');
  const reloaded = createExecutionUiSettingsStore({root}).snapshot();
  assert.deepEqual(reloaded.settings.botMode, {enabled: true});
  store.set('botMode', {enabled: false});
  assert.deepEqual(createExecutionUiSettingsStore({root}).snapshot().settings.botMode, {enabled: false});
});

test('reading a settings file keeps botMode; migrate accepts a cached botMode', () => {
  const root = tmpRoot('ui-botmode-file-');
  const file = path.join(root, EXECUTION_UI_SETTINGS_FILE);
  fs.writeFileSync(file, JSON.stringify({version: 3, updatedAt: 1, settings: {botMode: {enabled: true}, theme: 'light'}}));
  const snap = createExecutionUiSettingsStore({root}).snapshot();
  assert.deepEqual(snap.settings.botMode, {enabled: true});
  assert.equal(snap.settings.theme, 'light');

  fs.writeFileSync(file, JSON.stringify({version: 1, updatedAt: 1, settings: {theme: 'light'}}));
  const fresh = createExecutionUiSettingsStore({root});
  const migrated = fresh.migrate({botMode: {enabled: true}});
  assert.equal(migrated.changed, true);
  assert.deepEqual(fresh.snapshot().settings.botMode, {enabled: true});
});

test('botNotify is a first-class ui setting key normalized to four switches defaulting on', () => {
  assert.ok(EXECUTION_UI_SETTING_KEYS.includes('botNotify'));
  const defaults = {autoDone: true, autoFailed: true, ask: true, approval: true};
  assert.deepEqual(normalizeExecutionUiBotNotify(undefined), defaults);
  assert.deepEqual(normalizeExecutionUiBotNotify(null), defaults);
  assert.deepEqual(normalizeExecutionUiBotNotify({}), defaults);
  assert.deepEqual(normalizeExecutionUiBotNotify('bad'), defaults);
  assert.deepEqual(normalizeExecutionUiBotNotify([]), defaults);
  assert.deepEqual(normalizeExecutionUiBotNotify(false), defaults);
  // 显式 false 保留，其他缺省为 true，未知字段丢弃
  assert.deepEqual(normalizeExecutionUiBotNotify({autoDone: false}), {
    autoDone: false, autoFailed: true, ask: true, approval: true
  });
  assert.deepEqual(normalizeExecutionUiBotNotify({
    autoDone: 'no', autoFailed: false, ask: 0, approval: null, extra: false
  }), {
    autoDone: true, autoFailed: false, ask: true, approval: true
  });
  assert.deepEqual(sanitizeExecutionUiSetting('botNotify', {ask: false, approval: false}), {
    autoDone: true, autoFailed: true, ask: false, approval: false
  });
  assert.deepEqual(sanitizeExecutionUiSetting('botNotify', undefined), defaults);
  assert.deepEqual(sanitizeExecutionUiSetting('botNotify', {autoFailed: false}), {
    autoDone: true, autoFailed: false, ask: true, approval: true
  });
});

test('saving botNotify persists partial switches and normalizes malformed values', () => {
  const root = tmpRoot('ui-botnotify-');
  const file = path.join(root, EXECUTION_UI_SETTINGS_FILE);
  const store = createExecutionUiSettingsStore({root, now: () => 2000});
  const saved = store.set('botNotify', {autoDone: false});
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.settings.botNotify, {autoDone: false, autoFailed: true, ask: true, approval: true});
  // 保存其它设置不会丢掉 botNotify（键已纳入白名单）
  store.set('theme', 'dark');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(disk.settings.botNotify, {autoDone: false, autoFailed: true, ask: true, approval: true});
  assert.equal(disk.settings.theme, 'dark');
  assert.deepEqual(createExecutionUiSettingsStore({root}).snapshot().settings.botNotify, {
    autoDone: false, autoFailed: true, ask: true, approval: true
  });
  // 非对象值归一化为默认全开；无变化时 changed=false
  const malformed = store.set('botNotify', 'bad');
  assert.equal(malformed.changed, true);
  assert.deepEqual(malformed.settings.botNotify, {autoDone: true, autoFailed: true, ask: true, approval: true});
  assert.equal(store.set('botNotify', {ask: 'yes'}).changed, false);
  // 读取损坏文件值不回退为崩溃，按默认丢弃/归一化
  fs.writeFileSync(file, JSON.stringify({version: 2, updatedAt: 3, settings: {botNotify: {approval: false}, theme: 'light'}}));
  const reloaded = createExecutionUiSettingsStore({root}).snapshot();
  assert.deepEqual(reloaded.settings.botNotify, {autoDone: true, autoFailed: true, ask: true, approval: false});
  // migrate 接受本地缓存的 botNotify
  const freshRoot = tmpRoot('ui-botnotify-migrate-');
  const fresh = createExecutionUiSettingsStore({root: freshRoot});
  const migrated = fresh.migrate({botNotify: {ask: false}});
  assert.equal(migrated.changed, true);
  assert.ok(migrated.adopted.includes('botNotify'));
  assert.deepEqual(fresh.snapshot().settings.botNotify, {autoDone: true, autoFailed: true, ask: false, approval: true});
});

test('homeSections.showBots defaults on and stays compatible with legacy values', () => {
  const defaults = {showLast: true, showActive: true, activeCount: 3, showBots: true, botCount: 3};
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', undefined), defaults);
  // 旧配置（不含 showBots / botCount）归一化后补齐默认 true / 3，行为不变
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {showLast: false, activeCount: 5}), {
    showLast: false, showActive: true, activeCount: 5, showBots: true, botCount: 3
  });
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {showBots: false, extra: true}), {
    showLast: true, showActive: true, activeCount: 3, showBots: false, botCount: 3
  });
  // 非布尔值按默认 true 处理
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {showBots: 'no'}), defaults);
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {showBots: 0}), defaults);

  const root = tmpRoot('ui-homesections-');
  const store = createExecutionUiSettingsStore({root, now: () => 3000});
  const saved = store.set('homeSections', {showLast: false, showActive: true, activeCount: 2, showBots: false});
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.settings.homeSections, {showLast: false, showActive: true, activeCount: 2, showBots: false, botCount: 3});
  assert.deepEqual(createExecutionUiSettingsStore({root}).snapshot().settings.homeSections, {
    showLast: false, showActive: true, activeCount: 2, showBots: false, botCount: 3
  });
  const legacy = createExecutionUiSettingsStore({root: tmpRoot('ui-homesections-legacy-')});
  const migrated = legacy.migrate({homeSections: {showLast: true, showActive: true, activeCount: 3}});
  assert.equal(migrated.changed, true);
  assert.deepEqual(legacy.snapshot().settings.homeSections, defaults);
});

test('homeSections.botCount defaults to 3, clamps to 1-10 and round-trips through the store', () => {
  const base = {showLast: true, showActive: true, activeCount: 3, showBots: true};
  assert.equal(sanitizeExecutionUiSetting('homeSections', undefined).botCount, 3);
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: 5}), {...base, botCount: 5});
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: '7'}), {...base, botCount: 7});
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: 4.8}), {...base, botCount: 4});
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: 0}), {...base, botCount: 1});
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: 99}), {...base, botCount: 10});
  // 非数字 / 布尔值回退默认 3
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: 'abc'}), {...base, botCount: 3});
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {botCount: true}), {...base, botCount: 3});
  // 旧配置不含 botCount：回退默认 3
  assert.deepEqual(sanitizeExecutionUiSetting('homeSections', {showLast: false, activeCount: 5, showBots: true}), {
    showLast: false, showActive: true, activeCount: 5, showBots: true, botCount: 3
  });

  const root = tmpRoot('ui-home-botcount-');
  const store = createExecutionUiSettingsStore({root, now: () => 5000});
  const saved = store.set('homeSections', {botCount: 6});
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.settings.homeSections, {...base, botCount: 6});
  assert.deepEqual(createExecutionUiSettingsStore({root}).snapshot().settings.homeSections, {...base, botCount: 6});
  assert.equal(store.set('homeSections', {botCount: 6}).changed, false);

  const legacy = createExecutionUiSettingsStore({root: tmpRoot('ui-home-botcount-legacy-')});
  const migrated = legacy.migrate({homeSections: {showLast: false, showActive: true, activeCount: 5, showBots: true}});
  assert.equal(migrated.changed, true);
  assert.deepEqual(legacy.snapshot().settings.homeSections, {
    showLast: false, showActive: true, activeCount: 5, showBots: true, botCount: 3
  });
});

test('topMenu whitelist includes bot and automation while rejecting unknown ids', () => {
  assert.ok(EXECUTION_UI_TOP_MENU_ITEMS.includes('bot'));
  assert.ok(EXECUTION_UI_TOP_MENU_ITEMS.includes('automation'));
  assert.deepEqual(
    sanitizeExecutionUiSetting('topMenu', {hidden: ['bot', 'automation', 'bot', 'bogus', ' search ']}),
    {hidden: ['bot', 'automation', 'search']}
  );
  const root = tmpRoot('ui-topmenu-');
  const store = createExecutionUiSettingsStore({root, now: () => 4000});
  const saved = store.set('topMenu', {hidden: ['bot']});
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.settings.topMenu, {hidden: ['bot']});
  // 保存其它设置不会丢掉已纳入白名单的 bot / automation
  store.set('theme', 'dark');
  assert.deepEqual(createExecutionUiSettingsStore({root}).snapshot().settings.topMenu, {hidden: ['bot']});
});
