import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXECUTION_UI_SETTING_KEYS,
  EXECUTION_UI_SETTINGS_FILE,
  createExecutionUiSettingsStore,
  normalizeExecutionUiBotMode,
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
