import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {applyModelNames, applyModelPreferences, defaults, generateExecutionAccessKey, generateExecutionKeyId, hostIdentity, normalize, patch, presetSupported, read, readForEnforcement, redactSettingsForLog, resolveDefaultExecutionKey, settingsFile, supportedPresetContexts, validExecutionHostname, write} from '../lib/bridge-settings.js';

const setup = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-settings-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
};

test('agent review budget defaults to standard and rejects unknown values', (t) => {
  const root = setup(t);
  assert.equal(defaults.agentReview.budget, 'standard');
  assert.equal(normalize({agentReview: {mode: 'magpie', model: 'group/opus'}}).agentReview.budget, 'standard');
  assert.equal(normalize({agentReview: {mode: 'magpie', model: 'group/opus', budget: 'economy'}}).agentReview.budget, 'economy');
  assert.equal(normalize({agentReview: {mode: 'magpie', model: 'group/opus', budget: 'huge'}}).agentReview.budget, 'standard');
  assert.throws(() => write(root, {agentReview: {mode: 'magpie', model: 'group/opus', budget: 'huge'}}), /上下文预算/);
  const saved = write(root, {agentReview: {mode: 'magpie', model: 'group/opus', budget: 'deep'}});
  assert.equal(saved.agentReview.budget, 'deep');
});

test('agent review instructions default to empty and are length limited', (t) => {
  const root = setup(t);
  assert.equal(normalize({}).agentReview.instructions, '');
  assert.equal(normalize({agentReview: {mode: 'magpie', model: 'group/opus', instructions: 'custom'}}).agentReview.instructions, 'custom');
  assert.throws(() => write(root, {agentReview: {mode: 'magpie', model: 'group/opus', instructions: 'x'.repeat(16001)}}), /提示词/);
  const saved = write(root, {agentReview: {mode: 'magpie', model: 'group/opus', instructions: 'custom'}});
  assert.equal(saved.agentReview.instructions, 'custom');
});

test('ai assist prompts default to empty, override, and are length limited', (t) => {
  const root = setup(t);
  assert.deepEqual(defaults.aiAssist, {promptOptimize: '', commitMessage: ''});
  assert.deepEqual(normalize({}).aiAssist, {promptOptimize: '', commitMessage: ''});
  assert.deepEqual(normalize({aiAssist: {promptOptimize: 'custom optimize', commitMessage: 'custom commit'}}).aiAssist, {
    promptOptimize: 'custom optimize',
    commitMessage: 'custom commit'
  });
  // Non-string fields fall back on read and reject strictly.
  assert.deepEqual(normalize({aiAssist: {promptOptimize: 42, commitMessage: null}}).aiAssist, {promptOptimize: '', commitMessage: ''});
  assert.throws(() => write(root, {aiAssist: {promptOptimize: 42}}), /优化提示词需为文本/);
  assert.throws(() => write(root, {aiAssist: {commitMessage: 'y'.repeat(16001)}}), /提交信息提示词不能超过/);
  const saved = write(root, {aiAssist: {promptOptimize: 'custom optimize', commitMessage: 'custom commit'}});
  assert.deepEqual(saved.aiAssist, {promptOptimize: 'custom optimize', commitMessage: 'custom commit'});
  assert.deepEqual(read(root).aiAssist, {promptOptimize: 'custom optimize', commitMessage: 'custom commit'});
  // Empty strings clear the customization back to the built-in defaults.
  assert.deepEqual(write(root, {aiAssist: {promptOptimize: '', commitMessage: ''}}).aiAssist, {promptOptimize: '', commitMessage: ''});
});

test('auto review classifier defaults to official and validates mode, model, timeouts and backup', (t) => {
  const root = setup(t);
  const defaultsAutoReview = {mode: 'official', model: '', officialTimeoutSeconds: 15, magpieTimeoutSeconds: 15, retryOnce: true, backup: {enabled: false, model: ''}, plainApprovalOnFailure: false};
  assert.deepEqual(defaults.autoReview, defaultsAutoReview);
  assert.deepEqual(normalize({}).autoReview, defaultsAutoReview);
  assert.deepEqual(normalize({autoReview: {mode: 'magpie', model: ' group/opus '}}).autoReview, {...defaultsAutoReview, mode: 'magpie', model: 'group/opus'});
  assert.equal(normalize({autoReview: {mode: 'magpie'}}).autoReview.mode, 'official');
  assert.throws(() => write(root, {autoReview: {mode: 'magpie'}}), /必须指定模型/);
  assert.throws(() => write(root, {autoReview: {mode: 'local'}}), /Auto-Review 分类器来源/);
  const saved = write(root, {autoReview: {mode: 'magpie', model: 'group/opus'}});
  assert.deepEqual(saved.autoReview, {...defaultsAutoReview, mode: 'magpie', model: 'group/opus'});

  // Timeouts are 5–120 integer seconds: out-of-range reads fall back, saves reject.
  assert.equal(normalize({autoReview: {officialTimeoutSeconds: 30, magpieTimeoutSeconds: '20'}}).autoReview.officialTimeoutSeconds, 30);
  assert.equal(normalize({autoReview: {officialTimeoutSeconds: 30, magpieTimeoutSeconds: '20'}}).autoReview.magpieTimeoutSeconds, 20);
  assert.equal(normalize({autoReview: {officialTimeoutSeconds: 1}}).autoReview.officialTimeoutSeconds, 15);
  assert.throws(() => write(root, {autoReview: {officialTimeoutSeconds: 4}}), /官方分类超时需为 5–120/);
  assert.throws(() => write(root, {autoReview: {magpieTimeoutSeconds: 121}}), /Magpie 分类超时需为 5–120/);
  assert.throws(() => write(root, {autoReview: {officialTimeoutSeconds: 15.5}}), /官方分类超时需为 5–120/);

  // Retry is on by default; backup review is opt-in and needs its own model.
  assert.equal(normalize({autoReview: {retryOnce: 'yes'}}).autoReview.retryOnce, true);
  assert.throws(() => write(root, {autoReview: {retryOnce: 'on'}}), /重试需为开关值/);
  assert.equal(normalize({autoReview: {plainApprovalOnFailure: 'yes'}}).autoReview.plainApprovalOnFailure, false);
  assert.throws(() => write(root, {autoReview: {plainApprovalOnFailure: 'on'}}), /普通手动审批兼容开关需为开关值/);
  assert.equal(normalize({autoReview: {backup: {enabled: true}}}).autoReview.backup.enabled, false);
  assert.throws(() => write(root, {autoReview: {backup: {enabled: true, model: '  '}}}), /必须指定备用模型/);
  const withOptions = write(root, {autoReview: {
    mode: 'official',
    officialTimeoutSeconds: 30,
    magpieTimeoutSeconds: 20,
    retryOnce: false,
    backup: {enabled: true, model: ' group/backup '},
    plainApprovalOnFailure: true
  }});
  assert.deepEqual(withOptions.autoReview, {
    mode: 'official',
    model: '',
    officialTimeoutSeconds: 30,
    magpieTimeoutSeconds: 20,
    retryOnce: false,
    backup: {enabled: true, model: 'group/backup'},
    plainApprovalOnFailure: true
  });
});

test('missing or malformed bridge settings fall back to defaults', (t) => {
  const root = setup(t);
  assert.deepEqual(read(root), defaults);
  fs.writeFileSync(settingsFile(root), '{"refreshSeconds": 0, "logLimitMB": "x"}');
  assert.deepEqual(read(root), defaults);
});

test('out-of-range values fall back per key when read', (t) => {
  const root = setup(t);
  fs.writeFileSync(settingsFile(root), JSON.stringify({refreshSeconds: 30, gatewayGraceSeconds: 9999, logLimitMB: 8}));
  assert.deepEqual(read(root), {runMode: 'default', subagentMode: 'async', orcaTakeover: 'on', grokTakeover: 'on', showOfficialModels: false, httpProtocol: 'auto', refreshSeconds: 30, gatewayGraceSeconds: defaults.gatewayGraceSeconds, logLimitMB: 8, logsMaxMB: defaults.logsMaxMB, diagnosticsKeep: defaults.diagnosticsKeep, diagnosticsMaxMB: defaults.diagnosticsMaxMB, databaseSoftLimitMB: defaults.databaseSoftLimitMB, tracesRetentionDays: defaults.tracesRetentionDays, sessionsRetentionDays: defaults.sessionsRetentionDays, executionPort: 3590, executionRemoteUrl: '', executionService: 'off', executionAccessKeys: [], executionAccessRequired: false, executionDefaultKeyId: '', executionTunnel: 'off', executionTunnelProvider: 'quick', executionTunnelHostname: '', executionTunnelConfigPath: '', executionTunnelBinary: '', htmlPreviewTunnel: 'off', htmlPreviewTunnelName: '', htmlPreviewHostname: '', htmlPreviewPort: 3591, executionNotifyEmail: 'off', executionNotifyEmailTo: '', executionNotifySmtpHost: '', executionNotifySmtpPort: 465, executionNotifySmtpUser: '', hostLabel: '', modelNames: {}, modelOrder: [], modelHidden: [], modelEndpoints: {}, modelPresets: {}, agentReview: {mode: 'official', model: '', budget: 'standard', instructions: ''}, autoReview: {mode: 'official', model: '', officialTimeoutSeconds: 15, magpieTimeoutSeconds: 15, retryOnce: true, backup: {enabled: false, model: ''}, plainApprovalOnFailure: false}, aiAssist: {promptOptimize: '', commitMessage: ''}, remoteSsh: {hosts: [], port: 18672}});
});

test('official models are off by default and validated strictly', (t) => {
  const root = setup(t);
  assert.equal(defaults.showOfficialModels, false);
  assert.equal(normalize({}).showOfficialModels, false);
  fs.writeFileSync(settingsFile(root), JSON.stringify({showOfficialModels: 'yes'}));
  assert.equal(read(root).showOfficialModels, false, 'a malformed value falls back on read');
  assert.throws(() => write(root, {showOfficialModels: 'yes'}), /显示 Grok Build 官方模型需为开关值/);
  assert.equal(write(root, {showOfficialModels: true}).showOfficialModels, true);
  assert.equal(read(root).showOfficialModels, true);
});

test('grok takeover defaults to on and is validated strictly', (t) => {
  const root = setup(t);
  assert.equal(defaults.grokTakeover, 'on');
  assert.equal(normalize({}).grokTakeover, 'on');
  fs.writeFileSync(settingsFile(root), JSON.stringify({grokTakeover: 'maybe'}));
  assert.equal(read(root).grokTakeover, 'on', 'a malformed value falls back on read');
  assert.throws(() => write(root, {grokTakeover: 'maybe'}), /接管 Grok CLI 需为/);
  assert.equal(write(root, {grokTakeover: 'off'}).grokTakeover, 'off');
  assert.equal(read(root).grokTakeover, 'off');
});

test('orca takeover defaults to on and is validated strictly', (t) => {
  const root = setup(t);
  assert.equal(defaults.orcaTakeover, 'on');
  assert.equal(normalize({}).orcaTakeover, 'on');
  fs.writeFileSync(settingsFile(root), JSON.stringify({orcaTakeover: 'sometimes'}));
  assert.equal(read(root).orcaTakeover, 'on', 'a malformed value falls back on read');
  assert.throws(() => write(root, {orcaTakeover: 'sometimes'}), /接管 Orca 需为 on 或 off/);
  assert.equal(write(root, {orcaTakeover: 'off'}).orcaTakeover, 'off');
  assert.equal(read(root).orcaTakeover, 'off');
});

test('run mode falls back when read and is rejected strictly', (t) => {
  const root = setup(t);
  fs.writeFileSync(settingsFile(root), JSON.stringify({runMode: 'turbo'}));
  assert.equal(read(root).runMode, 'default');
  assert.throws(() => write(root, {runMode: 'turbo'}), /default 或 lite/);
  assert.deepEqual(normalize({runMode: 'lite'}), {...defaults, runMode: 'lite'});
});

test('subagent mode defaults to async and rejects unknown values strictly', (t) => {
  const root = setup(t);
  fs.writeFileSync(settingsFile(root), JSON.stringify({subagentMode: 'parallel'}));
  assert.equal(read(root).subagentMode, 'async');
  assert.throws(() => write(root, {subagentMode: 'parallel'}), /async 或 sync/);
  assert.deepEqual(normalize({subagentMode: 'sync'}), {...defaults, subagentMode: 'sync'});
});

test('writes validate strictly, round-trip and keep the file private', (t) => {
  const root = setup(t);
  assert.throws(() => write(root, {refreshSeconds: 1}), /5–300/);
  const saved = write(root, {runMode: 'lite', subagentMode: 'sync', refreshSeconds: 30, gatewayGraceSeconds: 120, logLimitMB: 8});
  assert.deepEqual(saved, {runMode: 'lite', subagentMode: 'sync', orcaTakeover: 'on', grokTakeover: 'on', showOfficialModels: false, httpProtocol: 'auto', refreshSeconds: 30, gatewayGraceSeconds: 120, logLimitMB: 8, logsMaxMB: defaults.logsMaxMB, diagnosticsKeep: defaults.diagnosticsKeep, diagnosticsMaxMB: defaults.diagnosticsMaxMB, databaseSoftLimitMB: defaults.databaseSoftLimitMB, tracesRetentionDays: defaults.tracesRetentionDays, sessionsRetentionDays: defaults.sessionsRetentionDays, executionPort: 3590, executionRemoteUrl: '', executionService: 'off', executionAccessKeys: [], executionAccessRequired: false, executionDefaultKeyId: '', executionTunnel: 'off', executionTunnelProvider: 'quick', executionTunnelHostname: '', executionTunnelConfigPath: '', executionTunnelBinary: '', htmlPreviewTunnel: 'off', htmlPreviewTunnelName: '', htmlPreviewHostname: '', htmlPreviewPort: 3591, executionNotifyEmail: 'off', executionNotifyEmailTo: '', executionNotifySmtpHost: '', executionNotifySmtpPort: 465, executionNotifySmtpUser: '', hostLabel: '', modelNames: {}, modelOrder: [], modelHidden: [], modelEndpoints: {}, modelPresets: {}, agentReview: {mode: 'official', model: '', budget: 'standard', instructions: ''}, autoReview: {mode: 'official', model: '', officialTimeoutSeconds: 15, magpieTimeoutSeconds: 15, retryOnce: true, backup: {enabled: false, model: ''}, plainApprovalOnFailure: false}, aiAssist: {promptOptimize: '', commitMessage: ''}, remoteSsh: {hosts: [], port: 18672}});
  assert.deepEqual(read(root), saved);
  if (process.platform !== 'win32') assert.equal(fs.statSync(settingsFile(root)).mode & 0o777, 0o600);
  assert.deepEqual(normalize({}), defaults);
});

test('a transient Windows rename violation retries instead of losing the save', {skip: process.platform !== 'win32'}, (t) => {
  const root = setup(t);
  const original = fs.renameSync;
  let attempts = 0;
  fs.renameSync = (...args) => {
    attempts += 1;
    if (attempts <= 2) {
      const error = new Error('EPERM: operation not permitted, rename');
      error.code = 'EPERM';
      throw error;
    }
    return original(...args);
  };
  try {
    assert.equal(write(root, {showOfficialModels: true}).showOfficialModels, true);
  } finally {
    fs.renameSync = original;
  }
  assert.equal(attempts, 3, 'the save is retried while the target is briefly locked');
  assert.equal(read(root).showOfficialModels, true);
  assert.equal(fs.existsSync(`${settingsFile(root)}.${process.pid}.tmp`), false, 'no temp file is left behind');
});

test('a transient Windows read failure reuses the last good settings', {skip: process.platform !== 'win32'}, (t) => {
  const root = setup(t);
  write(root, {showOfficialModels: true});
  const original = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (String(file) === settingsFile(root)) {
      const error = new Error('EBUSY: resource busy or locked');
      error.code = 'EBUSY';
      throw error;
    }
    return original(file, ...rest);
  };
  try {
    // Falling back to defaults here would make the supervisor restart the
    // engine with the wrong catalogue mode on a transient lock.
    assert.equal(read(root).showOfficialModels, true);
  } finally {
    fs.readFileSync = original;
  }
});

test('retention days accept zero to disable and reject negatives strictly', (t) => {
  const root = setup(t);
  const saved = write(root, {tracesRetentionDays: 0, sessionsRetentionDays: 30});
  assert.equal(saved.tracesRetentionDays, 0);
  assert.equal(saved.sessionsRetentionDays, 30);
  assert.throws(() => write(root, {tracesRetentionDays: -1}), /0–3650/);
  fs.writeFileSync(settingsFile(root), JSON.stringify({tracesRetentionDays: 99999, sessionsRetentionDays: 'x'}));
  assert.equal(read(root).tracesRetentionDays, defaults.tracesRetentionDays);
  assert.equal(read(root).sessionsRetentionDays, defaults.sessionsRetentionDays);
});

test('model display names trim, drop empty values and round-trip', (t) => {
  const root = setup(t);
  const saved = write(root, {modelNames: {' group/opus ': '  Opus 4.5  ', 'group/sonnet': '', 'group/gpt': 'GPT-5'}});
  assert.deepEqual(saved.modelNames, {'group/opus': 'Opus 4.5', 'group/gpt': 'GPT-5'});
  assert.deepEqual(read(root).modelNames, saved.modelNames);
  assert.throws(() => write(root, {modelNames: {'group/opus': 'x'.repeat(81)}}), /80 个字符/);
  assert.throws(() => write(root, {modelNames: {'': 'x'}}), /模型 ID 不能为空/);
  assert.throws(() => write(root, {modelNames: {'group/opus': 42}}), /需为文本/);
  assert.throws(() => write(root, {modelNames: []}), /模型 ID → 名称/);
});

test('model display names override only the catalogue name, never the id', () => {
  const models = [
    {id: 'group/opus', name: 'Opus · group/opus', context: 200000},
    {id: 'group/gpt', name: 'GPT'}
  ];
  // A custom display name is an alias: it rides along marked with `alias: true`
  // so the engine shows it verbatim instead of deriving a provider label.
  assert.deepEqual(applyModelNames(models, {'group/opus': 'Opus 4.5'}), [
    {id: 'group/opus', name: 'Opus 4.5', context: 200000, alias: true},
    {id: 'group/gpt', name: 'GPT'}
  ]);
  assert.equal(applyModelNames(models, {})[0], models[0]);
  assert.equal(applyModelNames(models, {unknown: 'X'})[0], models[0]);
});

test('hidden models trim, dedupe and reject malformed values', (t) => {
  const root = setup(t);
  const saved = write(root, {modelHidden: [' group/opus ', 'group/gpt', 'group/opus', '']});
  assert.deepEqual(saved.modelHidden, ['group/opus', 'group/gpt']);
  assert.deepEqual(read(root).modelHidden, saved.modelHidden);
  assert.throws(() => write(root, {modelHidden: 'group/opus'}), /需为模型 ID 数组/);
  assert.throws(() => write(root, {modelHidden: [42]}), /需为文本/);
});

test('model order trims, dedupes and rejects malformed values', (t) => {
  const root = setup(t);
  const saved = write(root, {modelOrder: [' group/opus ', 'group/gpt', 'group/opus', '']});
  assert.deepEqual(saved.modelOrder, ['group/opus', 'group/gpt']);
  assert.deepEqual(read(root).modelOrder, saved.modelOrder);
  assert.throws(() => write(root, {modelOrder: 'group/opus'}), /需为模型 ID 数组/);
  assert.throws(() => write(root, {modelOrder: [42]}), /需为文本/);
});

test('model order reorders the catalogue and keeps unlisted models after it', () => {
  const models = [
    {id: 'a', name: 'A'},
    {id: 'b', name: 'B'},
    {id: 'c', name: 'C'}
  ];
  assert.deepEqual(
    applyModelPreferences(models, {modelOrder: ['c', 'a'], modelNames: {b: 'Bee'}}).map((model) => [model.id, model.name]),
    [['c', 'C'], ['a', 'A'], ['b', 'Bee']]
  );
  assert.deepEqual(applyModelPreferences(models, {modelOrder: ['unknown']}).map((model) => model.id), ['a', 'b', 'c']);
  assert.deepEqual(applyModelPreferences(models, {}).map((model) => model.id), ['a', 'b', 'c']);
});

test('hidden models leave the menu except the currently selected one', () => {
  const models = [
    {id: 'a', name: 'A'},
    {id: 'b', name: 'B'},
    {id: 'c', name: 'C'}
  ];
  assert.deepEqual(applyModelPreferences(models, {modelHidden: ['b']}).map((model) => model.id), ['a', 'c']);
  assert.deepEqual(applyModelPreferences(models, {modelHidden: ['b'], keep: 'b'}).map((model) => model.id), ['a', 'b', 'c']);
  assert.deepEqual(applyModelPreferences(models, {modelHidden: ['b'], modelOrder: ['c', 'a'], modelNames: {a: 'Ay'}}).map((model) => [model.id, model.name]), [['c', 'C'], ['a', 'Ay']]);
});

test('model endpoints trim, validate strictly and never default an unset model', (t) => {
  const root = setup(t);
  // grpc is not a valid format, so strict write rejects the whole payload.
  assert.throws(() => write(root, {modelEndpoints: {'group/bad': 'grpc'}}), /请求格式需为/);
  // Valid values round-trip; empty drops the override (keeps bridge default).
  assert.deepEqual(write(root, {modelEndpoints: {' deepseek-v4-pro ': ' chat ', 'group/gpt': ''}}).modelEndpoints, {'deepseek-v4-pro': 'chat'});
  assert.deepEqual(read(root).modelEndpoints, {'deepseek-v4-pro': 'chat'});
  assert.throws(() => write(root, {modelEndpoints: {'': 'chat'}}), /模型 ID 不能为空/);
  assert.throws(() => write(root, {modelEndpoints: {'group/opus': 42}}), /需为文本/);
  assert.throws(() => write(root, {modelEndpoints: []}), /模型 ID → 格式/);
});

test('model endpoints ride the catalogue only when explicitly set', () => {
  const models = [
    {id: 'a', name: 'A'},
    {id: 'b', name: 'B'}
  ];
  const emptyPreset = {context: '', effort: '', fast: ''};
  // No endpoint configured: models stay untouched (no endpoint field).
  assert.deepEqual(applyModelPreferences(models, {}), [
    {id: 'a', name: 'A', preset: emptyPreset},
    {id: 'b', name: 'B', preset: emptyPreset}
  ]);
  // Explicit endpoint: the field rides along, other models unchanged.
  const out = applyModelPreferences(models, {modelEndpoints: {a: 'chat'}});
  assert.deepEqual(out, [
    {id: 'a', name: 'A', endpoint: 'chat', preset: emptyPreset},
    {id: 'b', name: 'B', preset: emptyPreset}
  ]);
});

test('model presets normalize, validate strictly and ride the catalogue', (t) => {
  const root = setup(t);
  assert.deepEqual(
    normalize({modelPresets: {' group/opus ': {context: '200K', effort: 'Medium', fast: true}}}).modelPresets,
    {'group/opus': {context: '200k', effort: 'medium', fast: true}}
  );
  assert.deepEqual(normalize({modelPresets: {a: {fast: false}}}).modelPresets, {a: {fast: false}});
  // A numeric value equal to a standard option canonicalises to its spelling.
  assert.deepEqual(normalize({modelPresets: {a: {context: '1000000'}}}).modelPresets, {a: {context: '1m'}});
  // Other numeric values stay verbatim (valid only while the model declares them).
  assert.deepEqual(
    normalize({modelPresets: {a: {context: '128000', effort: ''}}}).modelPresets,
    {a: {context: '128000'}}
  );
  assert.deepEqual(normalize({modelPresets: {a: {context: '', effort: '', fast: ''}}}).modelPresets, {});

  assert.equal(write(root, {modelPresets: {'group/opus': {context: '1m', effort: 'medium', fast: true}}}).modelPresets['group/opus'].effort, 'medium');
  assert.deepEqual(read(root).modelPresets, {'group/opus': {context: '1m', effort: 'medium', fast: true}});
  assert.equal(write(root, {modelPresets: {a: {fast: false}}}).modelPresets.a.fast, false);
  assert.throws(() => write(root, {modelPresets: {a: {context: 'huge'}}}), /Context 预设需为/);
  assert.throws(() => write(root, {modelPresets: {a: {context: '0'}}}), /Context 预设需为/);
  assert.throws(() => write(root, {modelPresets: {a: {effort: 'turbo'}}}), /Effort 预设需为/);
  assert.throws(() => write(root, {modelPresets: {a: {fast: 'on'}}}), /Fast 预设需为/);
  assert.throws(() => write(root, {modelPresets: {a: {context: 200}}}), /Context 预设需为文本/);
  assert.throws(() => write(root, {modelPresets: []}), /模型 ID → \{context, effort, fast\}/);

  assert.deepEqual(supportedPresetContexts(1000000).includes('1m'), true);
  assert.deepEqual(supportedPresetContexts(128000).includes('128000'), true);
  assert.deepEqual(supportedPresetContexts(null).includes('128000'), false);
  assert.deepEqual(presetSupported({context: '128000'}, 1000000), {context: false, effort: true});
  assert.deepEqual(presetSupported({context: '128000'}, 128000), {context: true, effort: true});
  assert.deepEqual(presetSupported({effort: 'max'}, null), {context: true, effort: true});

  const models = [{id: 'a', name: 'A'}, {id: 'b', name: 'B'}, {id: 'c', name: 'C'}];
  const out = applyModelPreferences(models, {modelPresets: {a: {context: '200k', effort: 'low', fast: true}, c: {fast: false}}});
  assert.deepEqual(out[0].preset, {context: '200k', effort: 'low', fast: 'true'});
  assert.deepEqual(out[2].preset, {context: '', effort: '', fast: 'false'});
  // Always present so an explicit clear is distinguishable from an old catalogue.
  assert.deepEqual(out[1].preset, {context: '', effort: '', fast: ''});
});


test('request protocol selection defaults to auto and is validated strictly', (t) => {
  const root = setup(t);
  assert.equal(defaults.httpProtocol, 'auto');
  assert.equal(normalize({}).httpProtocol, 'auto');
  fs.writeFileSync(settingsFile(root), JSON.stringify({httpProtocol: 'http3'}));
  assert.equal(read(root).httpProtocol, 'auto', 'a malformed value falls back on read');
  assert.throws(() => write(root, {httpProtocol: 'http3'}), /请求协议选择需为/);
  assert.throws(() => write(root, {httpProtocol: 2}), /请求协议选择需为文本/);
  for (const value of ['auto', 'http1.1', 'http1.0', 'http2']) {
    assert.equal(write(root, {httpProtocol: value}).httpProtocol, value);
    assert.equal(read(root).httpProtocol, value);
  }
});

test('capacity budgets default conservatively and validate strictly', (t) => {
  const root = setup(t);
  assert.equal(defaults.logsMaxMB, 4);
  assert.equal(defaults.diagnosticsKeep, 20);
  assert.equal(defaults.diagnosticsMaxMB, 50);
  assert.equal(defaults.databaseSoftLimitMB, 4096);
  const normalized = normalize({logsMaxMB: 8, diagnosticsKeep: 5, diagnosticsMaxMB: 120, databaseSoftLimitMB: 0});
  assert.deepEqual(
    {logsMaxMB: normalized.logsMaxMB, diagnosticsKeep: normalized.diagnosticsKeep, diagnosticsMaxMB: normalized.diagnosticsMaxMB, databaseSoftLimitMB: normalized.databaseSoftLimitMB},
    {logsMaxMB: 8, diagnosticsKeep: 5, diagnosticsMaxMB: 120, databaseSoftLimitMB: 0}
  );
  fs.writeFileSync(settingsFile(root), JSON.stringify({logsMaxMB: 0, diagnosticsKeep: 999, diagnosticsMaxMB: 'x', databaseSoftLimitMB: -1}));
  assert.deepEqual(
    (({logsMaxMB, diagnosticsKeep, diagnosticsMaxMB, databaseSoftLimitMB}) => ({logsMaxMB, diagnosticsKeep, diagnosticsMaxMB, databaseSoftLimitMB}))(read(root)),
    {logsMaxMB: 4, diagnosticsKeep: 20, diagnosticsMaxMB: 50, databaseSoftLimitMB: 4096},
    'out-of-range capacity values fall back per key'
  );
  assert.throws(() => write(root, {logsMaxMB: 0}), /后台\/执行服务日志上限（MB）需为 1–64 的整数/);
  assert.throws(() => write(root, {diagnosticsKeep: 0}), /诊断包保留份数需为 1–200 的整数/);
  assert.throws(() => write(root, {databaseSoftLimitMB: -1}), /数据库容量软上限（MB，0=关闭）需为 0–65536 的整数/);
  assert.equal(write(root, {databaseSoftLimitMB: 0}).databaseSoftLimitMB, 0, '0 disables the soft limit');
});

test('execution access keys normalize, validate and stay fail-safe', (t) => {
  const root = setup(t);
  const keyA = 'A'.repeat(32);
  const keyB = 'b'.repeat(24) + 'C_d-9';
  const single = normalize({executionAccessKeys: [{id: 'ek_1', name: ' 我的手机 ', key: keyA, enabled: true, createdAt: 1234}]});
  assert.deepEqual(single.executionAccessKeys, [{id: 'ek_1', name: '我的手机', key: keyA, enabled: true, createdAt: 1234, authMode: 'key'}]);
  // authMode defaults to "key"; the TOTP modes survive lenient reads and
  // invalid values are rejected on strict writes.
  assert.equal(normalize({executionAccessKeys: [{id: 'ek_1', key: keyA, authMode: 'totp'}]}).executionAccessKeys[0].authMode, 'totp');
  assert.equal(normalize({executionAccessKeys: [{id: 'ek_1', key: keyA, authMode: 'key+totp'}]}).executionAccessKeys[0].authMode, 'key+totp');
  assert.equal(normalize({executionAccessKeys: [{id: 'ek_1', key: keyA, authMode: 'weird'}]}).executionAccessKeys[0].authMode, 'key');
  assert.throws(() => write(root, {executionAccessKeys: [{id: 'ek_1', key: keyA, authMode: 'weird'}]}), /认证方式/);
  assert.equal(single.executionAccessRequired, true, 'a key list implies required on lenient read');
  assert.equal(normalize({executionAccessKeys: [{id: 'ek_1', key: keyA}], executionAccessRequired: false}).executionAccessRequired, false);
  assert.equal(normalize({}).executionAccessRequired, false);
  assert.equal(normalize({executionAccessKeys: [{id: 'ek_1', key: keyA}]}).executionAccessKeys[0].enabled, true);
  // Invalid entries are dropped on lenient reads and rejected on strict saves.
  const dropped = normalize({executionAccessKeys: [{id: 'ek_short', key: 'short'}, {id: 'ek_2', key: keyB}]});
  assert.deepEqual(dropped.executionAccessKeys.map((entry) => entry.id), ['ek_2']);
  assert.equal(dropped.executionAccessKeys[0].key, keyB);
  assert.throws(() => write(root, {executionAccessKeys: [{id: 'ek_1', key: 'short'}]}), /连接密钥需为 16–64/);
  assert.throws(() => write(root, {executionAccessKeys: [{id: 'ek_1', key: keyA}, {id: 'ek_1', key: keyB}]}), /ID 重复/);
  assert.throws(() => write(root, {executionAccessKeys: [{id: 'ek_1', key: keyA}, {id: 'ek_2', key: keyA}]}), /不能重复/);
  assert.throws(() => write(root, {executionAccessKeys: [{id: 'ek_1', key: keyA}], executionAccessRequired: 'yes'}), /开关值/);
  const many = Array.from({length: 21}, (_, index) => ({id: `ek_${index}`, key: `${String(index).padStart(20, 'a')}${'x'.repeat(12)}`}));
  assert.throws(() => write(root, {executionAccessKeys: many}), /最多 20 个/);
});

test('default access key resolution falls back to the first enabled key', () => {
  const keyA = 'A'.repeat(32);
  const keyB = 'B'.repeat(32);
  const keyC = 'C'.repeat(32);
  const base = {executionAccessRequired: true, executionAccessKeys: [
    {id: 'ek_a', key: keyA, enabled: true},
    {id: 'ek_b', key: keyB, enabled: false},
    {id: 'ek_c', key: keyC, enabled: true}
  ]};
  assert.equal(resolveDefaultExecutionKey(normalize(base)).id, 'ek_a');
  assert.equal(resolveDefaultExecutionKey(normalize({...base, executionDefaultKeyId: 'ek_c'})).id, 'ek_c');
  assert.equal(resolveDefaultExecutionKey(normalize({...base, executionDefaultKeyId: 'ek_b'})).id, 'ek_a', 'disabled default falls back');
  assert.equal(resolveDefaultExecutionKey(normalize({...base, executionDefaultKeyId: 'missing'})).id, 'ek_a');
  assert.equal(resolveDefaultExecutionKey(normalize({...base, executionAccessRequired: false})), null);
  assert.equal(resolveDefaultExecutionKey(normalize({executionAccessRequired: true, executionAccessKeys: []})), null);
  assert.equal(normalize({executionAccessKeys: [{id: 'ek_a', key: keyA}], executionDefaultKeyId: 'nope'}).executionDefaultKeyId, '');
  assert.equal(normalize({executionAccessKeys: [{id: 'ek_a', key: keyA}], executionDefaultKeyId: 'ek_a'}).executionDefaultKeyId, 'ek_a');
  const generated = generateExecutionAccessKey();
  assert.match(generated, /^[A-Za-z0-9_-]{32}$/);
  assert.match(generateExecutionKeyId(), /^ek_[0-9a-f]{12}$/);
});

test('executionRemoteUrl accepts only https without credentials or fragment', () => {
  assert.equal(normalize({executionRemoteUrl: ' https://cursor.example.com/app '}, {strict: true}).executionRemoteUrl, 'https://cursor.example.com/app');
  assert.throws(() => normalize({executionRemoteUrl: 'http://cursor.example.com'}, {strict: true}), /https:\/\//);
  assert.throws(() => normalize({executionRemoteUrl: 'https://user:secret@cursor.example.com'}, {strict: true}), /远程控制链接/);
  assert.throws(() => normalize({executionRemoteUrl: 'https://cursor.example.com/#k=abc'}, {strict: true}), /# 片段/);
  assert.equal(normalize({executionRemoteUrl: 'http://cursor.example.com'}).executionRemoteUrl, '');
  assert.equal(normalize({executionRemoteUrl: 'https://user:secret@cursor.example.com'}).executionRemoteUrl, '');
});

test('tunnel settings validate provider, hostname, intent and paths', (t) => {
  const root = setup(t);
  const defaulted = normalize({});
  assert.equal(defaulted.executionTunnel, 'off');
  assert.equal(defaulted.executionTunnelProvider, 'quick');
  assert.equal(defaulted.executionTunnelHostname, '');
  assert.equal(validExecutionHostname('cursor.example.com'), true);
  assert.equal(validExecutionHostname('a-b.example.co.uk'), true);
  assert.equal(validExecutionHostname('localhost'), false);
  assert.equal(validExecutionHostname('192.168.1.1'), false);
  assert.equal(validExecutionHostname('a..b.com'), false);
  assert.equal(validExecutionHostname('-bad.example.com'), false);
  assert.equal(validExecutionHostname('cursor.example.com:443'), false);
  const saved = normalize({
    executionTunnel: 'on',
    executionTunnelProvider: 'named-token',
    executionTunnelHostname: ' Cursor.Example.com ',
    executionTunnelConfigPath: '~/cloudflared/config.yml',
    executionTunnelBinary: '/opt/homebrew/bin/cloudflared'
  }, {strict: true});
  assert.equal(saved.executionTunnel, 'on');
  assert.equal(saved.executionTunnelProvider, 'named-token');
  assert.equal(saved.executionTunnelHostname, 'cursor.example.com');
  assert.equal(saved.executionTunnelConfigPath, '~/cloudflared/config.yml');
  assert.equal(saved.executionTunnelBinary, '/opt/homebrew/bin/cloudflared');
  assert.throws(() => normalize({executionTunnelProvider: 'ngrok'}, {strict: true}), /隧道方式需为/);
  assert.throws(() => normalize({executionTunnelHostname: 'bad host'}, {strict: true}), /固定域名格式无效/);
  assert.throws(() => normalize({executionTunnel: 'yes'}, {strict: true}), /远程隧道需为 on 或 off/);
  assert.throws(() => normalize({executionTunnelConfigPath: 'x'.repeat(501)}, {strict: true}), /不能超过 500/);
  const round = write(root, {executionTunnel: 'on', executionTunnelProvider: 'named-config', executionTunnelHostname: 'cursor.example.com', executionTunnelConfigPath: '/tmp/config.yml'});
  assert.equal(read(root).executionTunnelProvider, 'named-config');
  assert.equal(round.executionTunnelHostname, 'cursor.example.com');
});

test('readForEnforcement fails closed on corrupt settings and tolerates a fresh install', (t) => {
  const broken = setup(t);
  fs.writeFileSync(settingsFile(broken), '{not json');
  const failed = readForEnforcement(broken);
  assert.equal(failed.ok, false);
  assert.ok(failed.error);
  const freshRoot = setup(t);
  const fresh = readForEnforcement(freshRoot);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.settings.executionAccessRequired, false);
  // Reading the defaults first must NOT make a later corrupt file fall back to
  // that open state.
  fs.writeFileSync(settingsFile(freshRoot), '{broken after defaults');
  assert.equal(readForEnforcement(freshRoot).ok, false);
  // Once a good value was seen, a corrupt file reuses it (still required=true)
  // instead of opening up.
  const goodRoot = setup(t);
  write(goodRoot, {executionAccessRequired: true, executionAccessKeys: [{id: 'ek_1', key: 'A'.repeat(32)}]});
  const first = readForEnforcement(goodRoot);
  assert.equal(first.ok, true);
  fs.writeFileSync(settingsFile(goodRoot), '{broken again');
  const reused = readForEnforcement(goodRoot);
  assert.equal(reused.ok, true);
  assert.equal(reused.settings.executionAccessRequired, true);
  assert.equal(reused.settings.executionAccessKeys[0].id, 'ek_1');
  // Deleting an armed settings file also fails closed to the last good value.
  fs.rmSync(settingsFile(goodRoot), {force: true});
  const afterDelete = readForEnforcement(goodRoot);
  assert.equal(afterDelete.ok, true);
  assert.equal(afterDelete.settings.executionAccessRequired, true);
});

test('patch merges under the lock, skips no-op writes and refuses corrupt files', (t) => {
  const root = setup(t);
  write(root, {executionPort: 3610});
  const same = patch(root, (current) => current);
  assert.equal(same.executionPort, 3610);
  assert.equal(fs.existsSync(path.join(root, 'bridge-settings.lock')), false, 'lock is released');
  const added = patch(root, (current) => ({...current, executionAccessRequired: true, executionAccessKeys: [{id: 'ek_1', key: 'A'.repeat(32)}]}));
  assert.equal(added.executionAccessKeys.length, 1);
  assert.equal(added.executionAccessRequired, true);
  assert.equal(added.executionPort, 3610, 'other fields survive the patch');
  assert.equal(read(root).executionAccessKeys[0].id, 'ek_1');
  assert.equal(fs.existsSync(path.join(root, 'bridge-settings.lock')), false);
  const broken = setup(t);
  fs.writeFileSync(settingsFile(broken), '{oops');
  assert.throws(() => patch(broken, (current) => current), /设置文件损坏/);
  assert.equal(fs.existsSync(path.join(broken, 'bridge-settings.lock')), false);
});

test('redactSettingsForLog hides access keys and tunnel tokens', () => {
  const settings = normalize({executionAccessKeys: [{id: 'ek_1', name: '我的手机', key: 'A'.repeat(32)}]});
  const redacted = redactSettingsForLog(settings);
  assert.equal(redacted.executionAccessKeys[0].key, '***');
  assert.equal(redacted.executionAccessKeys[0].name, '我的手机');
  assert.equal(settings.executionAccessKeys[0].key, 'A'.repeat(32), 'the original is untouched');
  assert.equal(redactSettingsForLog({executionTunnelToken: 'secret'}).executionTunnelToken, '***');
});

test('mail notification settings default off and validate address, host and port', (t) => {
  const root = setup(t);
  assert.equal(defaults.executionNotifyEmail, 'off');
  assert.equal(defaults.executionNotifySmtpPort, 465);
  assert.equal(normalize({}).executionNotifyEmail, 'off');
  assert.equal(normalize({}).executionNotifySmtpHost, '');
  assert.equal(normalize({}).executionNotifySmtpPort, 465);
  assert.equal(normalize({}).executionNotifySmtpUser, '');
  assert.equal(normalize({}).executionNotifyEmailTo, '');

  const saved = write(root, {
    executionNotifyEmail: 'on',
    executionNotifySmtpHost: ' SMTP.QQ.COM ',
    executionNotifySmtpPort: 465,
    executionNotifySmtpUser: ' me@qq.com ',
    executionNotifyEmailTo: 'dest@example.com'
  });
  assert.equal(saved.executionNotifyEmail, 'on');
  assert.equal(saved.executionNotifySmtpHost, 'smtp.qq.com');
  assert.equal(saved.executionNotifySmtpUser, 'me@qq.com');
  assert.equal(saved.executionNotifyEmailTo, 'dest@example.com');
  assert.equal(read(root).executionNotifySmtpHost, 'smtp.qq.com');

  assert.throws(() => write(root, {...saved, executionNotifyEmail: 'yes'}), /邮件通知需为 on 或 off/);
  assert.throws(() => write(root, {...saved, executionNotifySmtpUser: 'not-an-email'}), /发件邮箱格式无效/);
  assert.throws(() => write(root, {...saved, executionNotifyEmailTo: 'a@b'}), /收件邮箱格式无效/);
  assert.throws(() => write(root, {...saved, executionNotifySmtpHost: 'bad host'}), /SMTP 服务器格式无效/);
  assert.throws(() => write(root, {...saved, executionNotifySmtpPort: 70000}), /邮件通知 SMTP 端口需为 1–65535/);

  // Non-strict reads fall back to the safe defaults instead of throwing.
  assert.equal(normalize({executionNotifySmtpUser: 'not-an-email'}).executionNotifySmtpUser, '');
  assert.equal(normalize({executionNotifySmtpHost: 'bad host'}).executionNotifySmtpHost, '');
  assert.equal(normalize({executionNotifySmtpPort: 70000}).executionNotifySmtpPort, 465);
  assert.equal(normalize({executionNotifyEmail: 'yes'}).executionNotifyEmail, 'off');
});

test('custom host label trims, validates and falls back to the OS hostname', (t) => {
  const root = setup(t);
  assert.equal(defaults.hostLabel, '');
  assert.equal(normalize({}).hostLabel, '');
  assert.equal(normalize({hostLabel: '  办公室 Mac  '}).hostLabel, '办公室 Mac');
  assert.equal(write(root, {hostLabel: ' 办公室 Mac '}).hostLabel, '办公室 Mac');
  assert.equal(read(root).hostLabel, '办公室 Mac');
  assert.throws(() => write(root, {hostLabel: 'x'.repeat(61)}), /主机名称不能超过 60 个字符/);
  assert.throws(() => write(root, {hostLabel: 'bad\nname'}), /主机名称包含无效字符/);
  assert.throws(() => write(root, {hostLabel: 42}), /主机名称需为文本/);
  assert.equal(normalize({hostLabel: 'x'.repeat(61)}).hostLabel, '');
  assert.equal(normalize({hostLabel: 'bad\u0000name'}).hostLabel, '');

  assert.deepEqual(hostIdentity({hostLabel: ''}, 'Demo-Mac.local'), {name: 'Demo-Mac.local', system: 'Demo-Mac.local', custom: false});
  assert.deepEqual(hostIdentity({hostLabel: '办公室 Mac'}, 'Demo-Mac.local'), {name: '办公室 Mac', system: 'Demo-Mac.local', custom: true});
  assert.deepEqual(hostIdentity({}, ''), {name: '', system: '', custom: false});
});
