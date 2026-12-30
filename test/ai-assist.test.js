import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMMIT_DIFF_MAX_CHARS,
  DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS,
  DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS,
  PROMPT_OPTIMIZE_MAX_CHARS,
  buildCommitMessagePrompt,
  commitMessageInstructions,
  commitMessageOutput,
  createAiAssist,
  promptOptimizeInstructions,
  promptOptimizeOutput,
  truncateCommitDiff
} from '../lib/ai-assist.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-assist-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function writeConnection(dir, value) {
  const file = path.join(dir, 'connection.json');
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

const CONNECTION = {
  enabled: true,
  gateway: 'http://127.0.0.1:4567/v1',
  key: 'secret-key',
  model: 'group/opus',
  models: [{id: 'group/opus', name: 'Opus'}]
};

function fakeFetch(calls, reply = 'optimized text') {
  return async (url, options) => {
    calls.push({url, options, body: JSON.parse(options.body)});
    return new Response(JSON.stringify({choices: [{message: {content: reply}}]}), {
      status: 200,
      headers: {'content-type': 'application/json'}
    });
  };
}

test('built-in prompts carry the Alma rules with the minimal adaptation', () => {
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /You are a prompt optimizer/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /EXACT SAME LANGUAGE/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /@file, @path, @agent, \$skill/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /repository workspace/);
  // The optimizer is told to use the supplied workspace context without copying it.
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /<workspace_context>/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /Cursor Rules/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /global User Rules/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /do NOT copy or quote the context or rules into the output/);
  // Feature drafts become an engineering brief: benchmark, feature points, scope.
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /existing best practices/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /对标与参考/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /功能点/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /需求范围/);
  assert.match(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /bullet points/);
  // The Alma-only inline reference bullet must not leak into the default.
  assert.doesNotMatch(DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS, /alma:\/\//);
  assert.match(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS, /Conventional Commits/);
  assert.match(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS, /Simplified Chinese/);
  assert.match(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS, /first line is the subject/);
  assert.match(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS, /one blank line/);
  assert.match(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS, /bullet points/);
  assert.doesNotMatch(DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS, /Powered-by/);
  // Defaults are returned for empty/whitespace custom prompts and replaced otherwise.
  assert.equal(promptOptimizeInstructions(''), DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS);
  assert.equal(promptOptimizeInstructions('   '), DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS);
  assert.equal(promptOptimizeInstructions('custom'), 'custom');
  assert.equal(commitMessageInstructions(null), DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS);
  assert.equal(commitMessageInstructions(' own '), 'own');
});

test('prompt optimizer output strips outer fences and quote wrappers only when safe', () => {
  assert.equal(promptOptimizeOutput('```markdown\nhello\n```', 'hi'), 'hello');
  assert.equal(promptOptimizeOutput('```\na\n```\nb\n```', 'hi'), '```\na\n```\nb\n```');
  assert.equal(promptOptimizeOutput('```js\nconst a = 1;\n```', 'hi'), '```js\nconst a = 1;\n```');
  assert.equal(promptOptimizeOutput('```\nhello\n```', '```\nold\n```'), '```\nhello\n```');
  assert.equal(promptOptimizeOutput('"hello"', 'hi'), 'hello');
  assert.equal(promptOptimizeOutput('「你好」', 'hi'), '你好');
  assert.equal(promptOptimizeOutput('“hello”', 'hi'), 'hello');
  assert.equal(promptOptimizeOutput('   ', 'original draft'), 'original draft');
});

test('commit output strips quotes and the diff is truncated at the Alma limit', () => {
  assert.equal(commitMessageOutput('  "feat: 新增功能"\n'), 'feat: 新增功能');
  assert.equal(commitMessageOutput("'fix: 修复问题'"), 'fix: 修复问题');
  assert.equal(commitMessageOutput(''), '');
  // Input spec: subject line, blank line, bullet body — preserved verbatim.
  const multi = '"feat: 支持提交信息生成\n\n- 支持标题与正文\n- 保留空行与要点"';
  assert.equal(commitMessageOutput(multi), 'feat: 支持提交信息生成\n\n- 支持标题与正文\n- 保留空行与要点');
  const long = 'x'.repeat(COMMIT_DIFF_MAX_CHARS + 50);
  const clipped = truncateCommitDiff(long);
  assert.equal(clipped.length, COMMIT_DIFF_MAX_CHARS + '\n\n... (diff truncated)'.length);
  assert.ok(clipped.endsWith('\n\n... (diff truncated)'));
  assert.equal(truncateCommitDiff('short diff'), 'short diff');
  assert.ok(buildCommitMessagePrompt('diff').endsWith('\n\ndiff'));
});

test('optimizePrompt calls the Magpie gateway with the connected model and system prompt', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '```\nrewritten draft\n```')});
  const result = await ai.optimizePrompt({prompt: 'please fix bug'});
  assert.equal(result, 'rewritten draft');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:4567/v1/chat/completions');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer secret-key');
  assert.equal(calls[0].body.model, 'group/opus');
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.messages[0].role, 'system');
  assert.equal(calls[0].body.messages[0].content, DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS);
  assert.equal(calls[0].body.messages[1].content, 'please fix bug');
});

test('custom prompt overrides the built-in default and long drafts are clipped', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, 'ok')});
  const long = 'a'.repeat(PROMPT_OPTIMIZE_MAX_CHARS + 100);
  const result = await ai.optimizePrompt({prompt: long, instructions: 'custom system'});
  assert.equal(result, 'ok');
  assert.equal(calls[0].body.messages[0].content, 'custom system');
  assert.equal(calls[0].body.messages[1].content.length, PROMPT_OPTIMIZE_MAX_CHARS);
});

test('optimizePrompt wraps workspace context around the draft prompt', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, 'rewritten')});
  const context = '## Workspace status\nWorkspace: /tmp/demo\n\n## Global User Rules\n- 中文输出';
  const result = await ai.optimizePrompt({prompt: '修复登录', context});
  assert.equal(result, 'rewritten');
  const user = calls[0].body.messages[1].content;
  assert.ok(user.startsWith('<workspace_context>\n'));
  assert.ok(user.includes(context));
  assert.ok(user.includes('</workspace_context>\n\n<draft_prompt>\n修复登录\n</draft_prompt>'));
  // Whitespace-only context keeps the plain draft message.
  await ai.optimizePrompt({prompt: '修复登录', context: '   '});
  assert.equal(calls[1].body.messages[1].content, '修复登录');
});

test('generateCommitMessage sends the staged diff and strips surrounding quotes', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '"feat: 支持提示词优化"')});
  const message = await ai.generateCommitMessage({diff: 'diff --git a/a b/a\n+hello', instructions: 'own rule'});
  assert.equal(message, 'feat: 支持提示词优化');
  assert.equal(calls[0].body.messages[0].content, 'own rule');
  assert.equal(calls[0].body.messages[1].content, 'Generate a conventional commit message for these changes:\n\ndiff --git a/a b/a\n+hello');
  assert.equal(calls[0].body.max_tokens, 1024);
});

test('missing connection, disabled connection, missing model and gateway failures are reported', async (t) => {
  const dir = tempDir(t);
  const noConnection = createAiAssist({connectionFiles: [path.join(dir, 'missing.json')], fetchImpl: fakeFetch([])});
  await assert.rejects(noConnection.optimizePrompt({prompt: 'x'}), (error) => error.code === 'not_connected' && error.statusCode === 503);
  for (const value of [
    {...CONNECTION, enabled: false},
    {...CONNECTION, key: ''},
    {...CONNECTION, model: ''},
    {...CONNECTION, gateway: 'http://example.com/v1'}
  ]) {
    const file = writeConnection(dir, value);
    const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([])});
    await assert.rejects(ai.optimizePrompt({prompt: 'x'}), (error) => error.code === 'not_connected');
  }
  const file = writeConnection(dir, CONNECTION);
  const failing = createAiAssist({
    connectionFiles: [file],
    fetchImpl: async () => new Response(JSON.stringify({error: 'boom'}), {status: 500, headers: {'content-type': 'application/json'}})
  });
  await assert.rejects(failing.optimizePrompt({prompt: 'x'}), (error) => error.code === 'model_error' && error.statusCode === 502);
  const empty = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([], '   ')});
  await assert.rejects(empty.optimizePrompt({prompt: 'x'}), (error) => error.code === 'empty_response');
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([])});
  await assert.rejects(ai.generateCommitMessage({diff: '   '}), (error) => error.code === 'nothing_staged' && error.statusCode === 409);
});

test('a timed-out or cancelled call aborts instead of hanging', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const hangingFetch = async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})), {once: true});
  });
  const slow = createAiAssist({connectionFiles: [file], fetchImpl: hangingFetch, timeoutMs: 15});
  await assert.rejects(slow.optimizePrompt({prompt: 'x'}), (error) => error.code === 'model_timeout' && error.statusCode === 504);

  const controller = new AbortController();
  const cancelled = createAiAssist({connectionFiles: [file], fetchImpl: hangingFetch});
  const pending = cancelled.optimizePrompt({prompt: 'x', signal: controller.signal});
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
});
