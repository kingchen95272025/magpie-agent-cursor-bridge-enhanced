import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BOT_AUTOMATION_NAME_MAX_CHARS,
  BOT_AUTOMATION_PROMPT_MAX_CHARS,
  BOT_BRIEF_MAX_CHARS,
  BOT_REASON_MAX_CHARS,
  BOT_SOUL_MAX_CHARS,
  BOT_SOUL_REWRITE_MODES,
  COMMIT_DIFF_MAX_CHARS,
  DEFAULT_BOT_AUTOMATION_INSTRUCTIONS,
  DEFAULT_BOT_GENERATE_INSTRUCTIONS,
  DEFAULT_BOT_POLISH_PROMPT_INSTRUCTIONS,
  DEFAULT_BOT_SOUL_REWRITE_INSTRUCTIONS,
  DEFAULT_BOT_SUGGEST_MEMORIES_INSTRUCTIONS,
  DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS,
  DEFAULT_DISTILL_INSTRUCTIONS,
  DEFAULT_FOLLOW_UP_INSTRUCTIONS,
  DEFAULT_GUIDED_PROMPT_INSTRUCTIONS,
  DEFAULT_PROJECT_GUIDE_INSTRUCTIONS,
  DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS,
  DEFAULT_RETRO_INSTRUCTIONS,
  DEFAULT_SESSION_SUMMARY_INSTRUCTIONS,
  DEFAULT_SESSION_TITLE_INSTRUCTIONS,
  FOLLOW_UP_ITEM_MAX_CHARS,
  FOLLOW_UP_MAX_ITEMS,
  FOLLOW_UP_TRANSCRIPT_MAX_CHARS,
  MEMORY_SUGGESTIONS_MAX,
  MEMORY_SUGGESTION_TEXT_MAX_CHARS,
  PROMPT_OPTIMIZE_MAX_CHARS,
  SESSION_SUMMARY_MAX_CHARS,
  SESSION_TITLE_MAX_CHARS,
  buildCommitMessagePrompt,
  commitMessageInstructions,
  commitMessageOutput,
  createAiAssist,
  distillOutput,
  followUpOutput,
  guidedPromptInstructions,
  promptAdjustInstructions,
  promptOptimizeInstructions,
  promptOptimizeOutput,
  sessionSummaryInstructions,
  sessionTitleInstructions,
  sessionTitleOutput,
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

function fakeJsonFetch(calls, payload) {
  return fakeFetch(calls, typeof payload === 'string' ? payload : JSON.stringify(payload));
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

test('session title instructions default and custom override', () => {
  assert.match(DEFAULT_SESSION_TITLE_INSTRUCTIONS, /EXACT SAME LANGUAGE/);
  assert.match(DEFAULT_SESSION_TITLE_INSTRUCTIONS, /4–8 characters|4–8/);
  assert.match(DEFAULT_SESSION_TITLE_INSTRUCTIONS, /ONE concise title/);
  assert.match(DEFAULT_SESSION_SUMMARY_INSTRUCTIONS, /## 目标/);
  assert.match(DEFAULT_SESSION_SUMMARY_INSTRUCTIONS, /## 已完成/);
  assert.match(DEFAULT_SESSION_SUMMARY_INSTRUCTIONS, /## 当前状态/);
  assert.match(DEFAULT_SESSION_SUMMARY_INSTRUCTIONS, /## 下一步/);
  assert.match(DEFAULT_SESSION_SUMMARY_INSTRUCTIONS, /## 关键文件/);
  assert.equal(sessionTitleInstructions(''), DEFAULT_SESSION_TITLE_INSTRUCTIONS);
  assert.equal(sessionTitleInstructions('  '), DEFAULT_SESSION_TITLE_INSTRUCTIONS);
  assert.equal(sessionTitleInstructions(' own title prompt '), 'own title prompt');
  assert.equal(sessionSummaryInstructions(null), DEFAULT_SESSION_SUMMARY_INSTRUCTIONS);
  assert.equal(sessionSummaryInstructions('custom summary'), 'custom summary');
});

test('sessionTitleOutput cleans model replies into a single short title', () => {
  assert.equal(sessionTitleOutput('  修复登录页样式  '), '修复登录页样式');
  assert.equal(sessionTitleOutput('"Fix login page"'), 'Fix login page');
  assert.equal(sessionTitleOutput('「重构配置加载」'), '重构配置加载');
  assert.equal(sessionTitleOutput('标题：修复会话标题\n\n说明文字'), '修复会话标题');
  assert.equal(sessionTitleOutput('Session title: Fix login page.'), 'Fix login page');
  assert.equal(sessionTitleOutput('```markdown\n重构配置加载\n```'), '重构配置加载');
  assert.equal(sessionTitleOutput('```\n重构配置加载\n```'), '重构配置加载');
  assert.equal(sessionTitleOutput('# 重构配置加载\n\n正文'), '重构配置加载');
  assert.equal(sessionTitleOutput('Add auto session titles**。'), 'Add auto session titles');
  assert.equal(sessionTitleOutput('修复登录页样式。'), '修复登录页样式');

  // A title longer than the limit is clipped with an ellipsis.
  const long = sessionTitleOutput('一'.repeat(60));
  assert.equal(long.length, SESSION_TITLE_MAX_CHARS);
  assert.ok(long.endsWith('…'));

  // Whitespace-only / empty model output produces an empty title.
  assert.equal(sessionTitleOutput(''), '');
  assert.equal(sessionTitleOutput('   \n  '), '');
  assert.equal(sessionTitleOutput(null), '');
});

test('generateSessionTitle calls the gateway with the title prompt and cleans the answer', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '「修复登录页样式」')});
  const title = await ai.generateSessionTitle({prompt: '帮我修复登录页的样式问题，按钮错位了'});
  assert.equal(title, '修复登录页样式');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.messages[0].content, DEFAULT_SESSION_TITLE_INSTRUCTIONS);
  assert.equal(calls[0].body.messages[1].content, '帮我修复登录页的样式问题，按钮错位了');
  assert.equal(calls[0].body.max_tokens, 64);

  // Custom instructions are passed through; an empty prompt is rejected locally.
  await ai.generateSessionTitle({prompt: '重构配置加载', instructions: 'own rule'});
  assert.equal(calls[1].body.messages[0].content, 'own rule');
  await assert.rejects(ai.generateSessionTitle({prompt: '   '}), (error) => error.code === 'invalid_request' && error.statusCode === 400);

  // Model answer that cleans to an empty title reports empty_response.
  const empty = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([], '""')});
  await assert.rejects(empty.generateSessionTitle({prompt: 'x'}), (error) => error.code === 'empty_response');
});

test('generateConversationSummary sends the transcript and unwraps an outer fence', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '```markdown\n## 目标\n- 修复登录\n```')});
  const summary = await ai.generateConversationSummary({transcript: '[user]\n修复登录\n\n[assistant]\n已修复'});
  assert.equal(summary, '## 目标\n- 修复登录');
  assert.equal(calls[0].body.messages[0].content, DEFAULT_SESSION_SUMMARY_INSTRUCTIONS);
  assert.equal(calls[0].body.messages[1].content, '[user]\n修复登录\n\n[assistant]\n已修复');
  assert.equal(calls[0].body.max_tokens, 1024);

  // Long transcripts are clipped to the summary limit; empty transcripts are rejected.
  const long = 'a'.repeat(SESSION_SUMMARY_MAX_CHARS + 100);
  await ai.generateConversationSummary({transcript: long, instructions: 'own summary'});
  assert.equal(calls[1].body.messages[0].content, 'own summary');
  assert.equal(calls[1].body.messages[1].content.length, SESSION_SUMMARY_MAX_CHARS);
  await assert.rejects(ai.generateConversationSummary({transcript: '  '}), (error) => error.code === 'invalid_request' && error.statusCode === 409);
});

// ---------- 批次 B：提示词微调 / 下轮输入预测 / 沉淀 / 项目指南 / 会话复盘 ----------

test('promptAdjustInstructions maps fixed modes and ignores unknown ones', () => {
  assert.match(promptAdjustInstructions('shorter'), /MORE CONCISE/);
  assert.match(promptAdjustInstructions('detailed'), /MORE DETAILED/);
  assert.match(promptAdjustInstructions('translate_en'), /into natural, idiomatic English/);
  assert.match(promptAdjustInstructions('translate_zh'), /Simplified Chinese/);
  assert.equal(promptAdjustInstructions('optimize'), '');
  assert.equal(promptAdjustInstructions('custom-instructions'), '');
  assert.equal(promptAdjustInstructions(''), '');
});

test('optimizePrompt with an adjust mode uses the built-in instruction and skips workspace context', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '更短的提示词')});
  const result = await ai.optimizePrompt({prompt: '请帮我看看这个按钮错位的问题', mode: 'shorter', context: '<workspace_context>CTX</workspace_context>'});
  assert.equal(result, '更短的提示词');
  assert.equal(calls[0].body.messages[0].content, promptAdjustInstructions('shorter'));
  assert.equal(calls[0].body.messages[1].content, '请帮我看看这个按钮错位的问题');
  assert.doesNotMatch(calls[0].body.messages[1].content, /workspace_context/);
  // Unknown mode falls back to the normal optimizer path (with context).
  await ai.optimizePrompt({prompt: 'draft', mode: 'nonsense', context: 'CTX'});
  assert.equal(calls[1].body.messages[0].content, DEFAULT_PROMPT_OPTIMIZE_INSTRUCTIONS);
  assert.match(calls[1].body.messages[1].content, /<workspace_context>\nCTX\n<\/workspace_context>/);
});

test('followUpOutput cleans numbering, quotes, duplicates and over-long lines', () => {
  const answer = [
    '1. 继续',
    '- 跑一下测试',
    '「继续」',
    '2) 提交改动',
    '看看还有没有报错和需要继续处理的细节问题请继续深入分析全部内容',
    '- 解释更多',
    '多出来的一条'
  ].join('\n');
  const items = followUpOutput(answer);
  assert.equal(items.length, FOLLOW_UP_MAX_ITEMS);
  assert.equal(items[0], '继续');
  assert.equal(items[1], '跑一下测试');
  assert.equal(items[2], '提交改动');
  // 超长行被截断到上限（含省略号）
  assert.equal(items[3].length, FOLLOW_UP_ITEM_MAX_CHARS);
  assert.ok(items[3].endsWith('…'));
  assert.deepEqual(followUpOutput(''), []);
});

test('generateFollowUps sends the transcript tail and returns cleaned suggestions', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '1. 继续\n2. 跑一下测试\n3. 提交改动')});
  const suggestions = await ai.generateFollowUps({transcript: '[assistant]\n已修复登录页样式'});
  assert.deepEqual(suggestions, ['继续', '跑一下测试', '提交改动']);
  assert.equal(calls[0].body.messages[0].content, DEFAULT_FOLLOW_UP_INSTRUCTIONS);
  assert.equal(calls[0].body.messages[1].content, '[assistant]\n已修复登录页样式');
  assert.equal(calls[0].body.max_tokens, 128);

  // 超长 transcript 取尾部（最近内容）
  const long = `${'a'.repeat(FOLLOW_UP_TRANSCRIPT_MAX_CHARS + 100)}TAIL`;
  await ai.generateFollowUps({transcript: long});
  assert.equal(calls[1].body.messages[1].content.length, FOLLOW_UP_TRANSCRIPT_MAX_CHARS);
  assert.ok(calls[1].body.messages[1].content.endsWith('TAIL'));
  await assert.rejects(ai.generateFollowUps({transcript: '  '}), (error) => error.code === 'invalid_request' && error.statusCode === 409);
});

test('distillOutput parses the name line and keeps the rest as file content', () => {
  const parsed = distillOutput('name: Login-Flow Rules\n---\ndescription: login flow\nglobs:\nalwaysApply: false\n---\n\n# 正文');
  assert.equal(parsed.name, 'login-flow-rules');
  assert.match(parsed.content, /^---\ndescription: login flow/);
  // 没有 name 行时整段内容保留
  const plain = distillOutput('```markdown\n# Command\nDo the thing\n```');
  assert.equal(plain.name, '');
  assert.equal(plain.content, '# Command\nDo the thing');
});

test('generateDistilledMarkdown states the target kind and returns name + content', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, 'name: commit-style\n---\ndescription: 提交风格\n---\n\n使用 Conventional Commits')});
  const result = await ai.generateDistilledMarkdown({transcript: '[user]\n以后提交都用 Conventional Commits', kind: 'rule'});
  assert.equal(result.name, 'commit-style');
  assert.match(result.content, /使用 Conventional Commits/);
  assert.equal(calls[0].body.messages[0].content, DEFAULT_DISTILL_INSTRUCTIONS);
  assert.match(calls[0].body.messages[1].content, /^Target kind: rule/);
  assert.match(calls[0].body.messages[1].content, /<transcript>\n\[user\]/);
  await ai.generateDistilledMarkdown({transcript: 'x', kind: 'command'});
  assert.match(calls[1].body.messages[1].content, /^Target kind: command/);
  await assert.rejects(ai.generateDistilledMarkdown({transcript: ''}), (error) => error.code === 'invalid_request' && error.statusCode === 409);
});

test('generateProjectGuide sends the workspace context and unwraps an outer fence', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '```markdown\n## 安装\n- pnpm i\n```')});
  const guide = await ai.generateProjectGuide({context: '<workspace_context>...package.json...</workspace_context>'});
  assert.equal(guide, '## 安装\n- pnpm i');
  assert.equal(calls[0].body.messages[0].content, DEFAULT_PROJECT_GUIDE_INSTRUCTIONS);
  assert.match(calls[0].body.messages[1].content, /package\.json/);
  await assert.rejects(ai.generateProjectGuide({context: '  '}), (error) => error.code === 'invalid_request' && error.statusCode === 409);
});

test('generateSessionRetrospective combines stats + transcript and unwraps fences', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '```markdown\n## 总览\n一切正常\n```')});
  const report = await ai.generateSessionRetrospective({facts: '模型回合数: 2', transcript: '[user]\n修 bug'});
  assert.equal(report, '## 总览\n一切正常');
  assert.equal(calls[0].body.messages[0].content, DEFAULT_RETRO_INSTRUCTIONS);
  assert.match(calls[0].body.messages[1].content, /<session_stats>\n模型回合数: 2\n<\/session_stats>/);
  assert.match(calls[0].body.messages[1].content, /<transcript>\n\[user\]\n修 bug\n<\/transcript>/);
  await assert.rejects(ai.generateSessionRetrospective({facts: '', transcript: ''}), (error) => error.code === 'invalid_request' && error.statusCode === 409);
});

test('guidedPromptInstructions default and custom override', () => {
  assert.match(DEFAULT_GUIDED_PROMPT_INSTRUCTIONS, /engineering brief/);
  assert.match(DEFAULT_GUIDED_PROMPT_INSTRUCTIONS, /<answers>/);
  assert.equal(guidedPromptInstructions('  '), DEFAULT_GUIDED_PROMPT_INSTRUCTIONS);
  assert.equal(guidedPromptInstructions('CUSTOM'), 'CUSTOM');
});

test('generateGuidedPrompt sends answers + workspace context and unwraps an outer fence', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '```markdown\n## 目标\n给会话列表加筛选\n```')});
  const prompt = await ai.generateGuidedPrompt({
    answers: {goal: '给会话列表加筛选', modules: '侧栏会话列表', constraints: '不加依赖', expected: '可点击筛选'},
    context: '<workspace_context>\nlayout\n</workspace_context>'
  });
  assert.equal(prompt, '## 目标\n给会话列表加筛选');
  assert.equal(calls[0].body.messages[0].content, DEFAULT_GUIDED_PROMPT_INSTRUCTIONS);
  const user = calls[0].body.messages[1].content;
  assert.match(user, /<workspace_context>\nlayout\n<\/workspace_context>/);
  assert.match(user, /<answers>\n目标: 给会话列表加筛选/);
  assert.match(user, /涉及模块 \/ 文件: 侧栏会话列表/);
  assert.match(user, /约束: 不加依赖/);
  assert.match(user, /期望输出: 可点击筛选/);
  await assert.rejects(ai.generateGuidedPrompt({answers: {goal: '  '}}), (error) => error.code === 'invalid_request' && error.statusCode === 400);
});

// ---------- Bot 模式：5 个具名 AI 协助方法 ----------

test('createAiAssist exposes the five Bot AI methods without exposing the private complete helper', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([])});
  for (const name of ['generateBot', 'rewriteSoul', 'suggestMemories', 'generateAutomation', 'polishPrompt']) {
    assert.equal(typeof ai[name], 'function');
  }
  assert.equal(typeof ai.complete, 'undefined');
  assert.equal(ai.complete, undefined);
  for (const name of [
    'optimizePrompt', 'generateCommitMessage', 'generateSessionTitle', 'generateConversationSummary',
    'generateSessionRetrospective', 'generateProjectGuide', 'generateFollowUps',
    'generateDistilledMarkdown', 'generateGuidedPrompt'
  ]) {
    assert.equal(typeof ai[name], 'function');
  }
});

test('generateBot sends the brief and cleans the returned draft', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const payload = {
    name: '  "issue 值班"  ',
    glyph: '',
    tone: 'Z',
    soul: 'a'.repeat(BOT_SOUL_MAX_CHARS + 300),
    workspace: ' /tmp/demo ',
    modelId: '',
    codeWork: 'workers',
    questions: {value: 'CHAT', why: '简单问题直接进会话'},
    channels: ['GitHub', 'github', ' 飞书 ', '', 3],
    auto: {
      name: ' Issue 巡检 ',
      kind: 'schedule',
      trigger: {cron: '  30   9 * * * '},
      prompt: '按值班手册巡检 open issue。',
      runIn: 'new',
      allowWrite: 'yes'
    },
    firstMessage: ' 看一下现在的 open issue，有新回复的列出来。 '
  };
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, payload)});
  const draft = await ai.generateBot({
    brief: '每天 9:30 巡检 open issue，有新回复就整理分析卡',
    templates: [{id: 'pr-review', name: 'PR 审查', line: '审查等待 review 的 PR'}]
  });
  assert.equal(draft.name, 'issue 值班');
  assert.equal(draft.glyph, '值');
  assert.equal(draft.tone, 'a');
  assert.equal(draft.soul.length, BOT_SOUL_MAX_CHARS);
  assert.equal(draft.workspace, '/tmp/demo');
  assert.equal('modelId' in draft, false);
  assert.deepEqual(draft.codeWork, {value: 'workers', why: ''});
  assert.deepEqual(draft.questions, {value: 'chat', why: '简单问题直接进会话'});
  assert.deepEqual(draft.channels, ['GitHub', '飞书']);
  assert.deepEqual(draft.auto, {
    name: 'Issue 巡检',
    kind: 'schedule',
    trigger: {kind: 'schedule', cron: '30 9 * * *'},
    prompt: '按值班手册巡检 open issue。',
    runIn: 'new',
    allowWrite: false
  });
  assert.equal(draft.firstMessage, '看一下现在的 open issue，有新回复的列出来。');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.messages[0].content, DEFAULT_BOT_GENERATE_INSTRUCTIONS);
  assert.equal(calls[0].body.max_tokens, 4096);
  const user = calls[0].body.messages[1].content;
  assert.match(user, /<now>当前时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}（本机时间；epoch ms: \d+）<\/now>/);
  assert.match(user, /<brief>\n每天 9:30 巡检 open issue，有新回复就整理分析卡\n<\/brief>/);
  assert.match(user, /<templates>\n- pr-review: PR 审查 — 审查等待 review 的 PR\n<\/templates>/);
});

test('generateBot normalizes enum fallbacks, flat auto variants and missing fields', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, {
    name: 'PR 审查助手',
    soul: '  # PR 审查助手\n\n只负责 PR 审查。  ',
    tone: 'b',
    glyph: 'PR',
    modelId: 'group/opus',
    codeWork: {value: 'nonsense', why: '理由'},
    questions: 'needs_you',
    channels: 'GitHub、飞书',
    auto: {name: 'PR Review', kind: 'event', source: 'github', event: 'review_requested', filter: 'owner/repo', prompt: '列出风险与缺失测试。', runIn: 'weird'},
    firstMessage: ''
  })});
  const draft = await ai.generateBot({brief: '审查等我 review 的 PR'});
  assert.equal(draft.glyph, 'PR');
  assert.equal(draft.modelId, 'group/opus');
  assert.equal('workspace' in draft, false);
  assert.deepEqual(draft.codeWork, {value: 'self', why: '理由'});
  assert.deepEqual(draft.questions, {value: 'needs-you', why: ''});
  assert.deepEqual(draft.channels, ['GitHub', '飞书']);
  assert.deepEqual(draft.auto, {
    name: 'PR Review',
    kind: 'event',
    trigger: {kind: 'event', source: 'github', event: 'review_requested', filter: 'owner/repo'},
    prompt: '列出风险与缺失测试。',
    runIn: 'home',
    allowWrite: false
  });
  assert.equal(draft.firstMessage, '');
  assert.equal('template' in draft, false);

  // auto 内容不完整（cron 非法）→ 降级为 null，草稿仍可用；glyph 缺省时由名称派生
  const second = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {
    name: '依赖更新助手',
    soul: '# 依赖更新助手\n\n检查依赖。',
    tone: 'c',
    codeWork: {value: 'workers', why: '适合派子代理'},
    questions: {value: 'needs-you', why: '提 PR 前批准'},
    auto: {name: '依赖巡检', kind: 'schedule', trigger: {cron: 'not a cron'}, prompt: 'x'},
    firstMessage: '检查过期依赖'
  })});
  const fallback = await second.generateBot({brief: '每周检查依赖漏洞'});
  assert.equal(fallback.auto, null);
  assert.equal(fallback.glyph, '依');
  assert.equal(fallback.tone, 'c');
  assert.equal(fallback.firstMessage, '检查过期依赖');
});

test('generateBot rejects empty input, invalid JSON and incomplete drafts', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, 'not json at all')});
  await assert.rejects(ai.generateBot({brief: '   '}), (error) => error.code === 'invalid_request' && error.statusCode === 400);
  assert.equal(calls.length, 0);
  await assert.rejects(ai.generateBot({brief: '做一个巡检 Bot'}), (error) => error.code === 'ai_invalid' && error.statusCode === 502);
  assert.equal(calls.length, 1);
  // 超长 brief 按上限截断
  const longBrief = 'b'.repeat(BOT_BRIEF_MAX_CHARS + 50);
  await assert.rejects(ai.generateBot({brief: longBrief}), (error) => error.code === 'ai_invalid');
  assert.equal(calls[1].body.messages[1].content.includes(`<brief>\n${'b'.repeat(BOT_BRIEF_MAX_CHARS)}\n</brief>`), true);

  // 缺少必填 name / soul → ai_invalid
  const missing = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {name: '只有名字'})});
  await assert.rejects(missing.generateBot({brief: 'x'}), (error) => error.code === 'ai_invalid');
  const emptySoul = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {name: '名字', soul: '   '})});
  await assert.rejects(emptySoul.generateBot({brief: 'x'}), (error) => error.code === 'ai_invalid');

  // 围栏 JSON 也能解析；缺省枚举走安全默认
  const fenced = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([], '```json\n{"name":"文档助手","soul":"# 文档助手\\n\\n整理文档。"}\n```')});
  const draft = await fenced.generateBot({brief: '整理文档'});
  assert.equal(draft.name, '文档助手');
  assert.equal(draft.soul, '# 文档助手\n\n整理文档。');
  assert.equal(draft.glyph, '文');
  assert.equal(draft.tone, 'a');
  assert.deepEqual(draft.channels, []);
  assert.equal(draft.auto, null);
});

test('rewriteSoul returns a cleaned soul and applies built-in modes and custom requirements', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, {soul: `  ${'s'.repeat(BOT_SOUL_MAX_CHARS + 100)}  `})});
  const first = await ai.rewriteSoul({soul: '# issue 值班\n\n负责巡检。'});
  assert.equal(first.soul.length, BOT_SOUL_MAX_CHARS);
  assert.equal(calls[0].body.messages[0].content, DEFAULT_BOT_SOUL_REWRITE_INSTRUCTIONS);
  assert.equal(calls[0].body.messages[1].content, '<soul>\n# issue 值班\n\n负责巡检。\n</soul>');
  assert.equal(calls[0].body.max_tokens, 3072);

  await ai.rewriteSoul({soul: '原 SOUL', mode: 'guards', brief: 'issue 值班'});
  assert.match(calls[1].body.messages[0].content, /guards/);
  assert.match(calls[1].body.messages[0].content, /未经 owner 批准/);
  assert.equal(calls[1].body.messages[1].content, '<brief>\nissue 值班\n</brief>\n\n<soul>\n原 SOUL\n</soul>');
  assert.equal(BOT_SOUL_REWRITE_MODES.includes('guards'), true);

  await ai.rewriteSoul({soul: '原 SOUL', mode: 'calm', custom: '  更口语一点  '});
  assert.match(calls[2].body.messages[0].content, /calm/);
  assert.match(calls[2].body.messages[1].content, /<requirements>\n更口语一点\n<\/requirements>$/);

  await ai.rewriteSoul({soul: '原 SOUL', mode: 'shorter'});
  assert.match(calls[3].body.messages[0].content, /shorter/);
  // 未知 mode 退回默认改写；围栏包裹的 JSON 也能解析
  await ai.rewriteSoul({soul: '原 SOUL', mode: 'nonsense'});
  assert.equal(calls[4].body.messages[0].content, DEFAULT_BOT_SOUL_REWRITE_INSTRUCTIONS);
  const fenced = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([], '```json\n{"soul":"# 新 SOUL\\n\\n- 禁区"}\n```')});
  const rewritten = await fenced.rewriteSoul({soul: '旧 SOUL', mode: 'shorter'});
  assert.deepEqual(rewritten, {soul: '# 新 SOUL\n\n- 禁区'});
});

test('rewriteSoul rejects empty input, invalid JSON and empty soul output', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '不是 JSON')});
  await assert.rejects(ai.rewriteSoul({soul: '   '}), (error) => error.code === 'invalid_request' && error.statusCode === 400);
  assert.equal(calls.length, 0);
  await assert.rejects(ai.rewriteSoul({soul: '原 SOUL'}), (error) => error.code === 'ai_invalid' && error.statusCode === 502);
  const empty = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {soul: '  '})});
  await assert.rejects(empty.rewriteSoul({soul: '原 SOUL'}), (error) => error.code === 'ai_invalid');
  const wrongShape = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {text: 'x'})});
  await assert.rejects(wrongShape.rewriteSoul({soul: '原 SOUL'}), (error) => error.code === 'ai_invalid');
});

test('suggestMemories cleans, filters and caps model suggestions', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const excerpts = [
    {chatId: 'home', title: 'Home Chat', at: 1767221900000, text: '用户：以后发版先跑测试，再打 tag。'},
    {chatId: 'c72', title: '#72 根因分析', at: 1767221900001, text: '助手：根因是会话状态缓存未清理。'}
  ];
  const soul = '# 发布管家\n\n负责发版检查。\n\n- 未经批准不执行写操作。';
  const memory = '# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n\n- 2026-12-30：发版顺序：先 darwin-arm64 实测。\n';
  const payload = {
    suggestions: [
      {text: '#75 根因：导出流结束时没有 flush 尾部缓冲。', date: '2026-12-31', sourceChat: 2, reason: '来自会话 #75 分析'},
      {text: '  #75 根因：导出流结束时没有 flush 尾部缓冲。 ', date: '2026-12-31'},
      {text: '- 2026-12-29：批准是唯一开关：写操作先等 owner 批准再执行。', sourceChat: 1},
      {text: '发版顺序：先 darwin-arm64 实测。'},
      {text: '未经批准不执行写操作'},
      {text: 'token: abcdef123456'},
      {text: '   '},
      {text: 'b'.repeat(600), date: '2026-13-45', sourceChat: 99, reason: 'r'.repeat(BOT_REASON_MAX_CHARS + 50)},
      {text: '发版前必须先在 darwin-arm64 实测通过。', date: '2026-12-28', sourceChat: 1},
      {text: '只在有新回复或正文变化时提醒。'},
      {text: '第七条有效建议。'},
      {text: '第八条超出上限应被截断。'}
    ]
  };
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, payload)});
  const result = await ai.suggestMemories({soul, memory, excerpts});
  assert.equal(result.suggestions.length, MEMORY_SUGGESTIONS_MAX);
  const [first, second, third, fourth, fifth] = result.suggestions;
  assert.equal(first.text, '#75 根因：导出流结束时没有 flush 尾部缓冲。');
  assert.equal(first.date, '2026-12-31');
  assert.deepEqual(first.source, {chatId: 'c72', title: '#72 根因分析', at: 1767221900001});
  assert.equal(first.reason, '来自会话 #75 分析');
  assert.equal(second.text, '批准是唯一开关：写操作先等 owner 批准再执行。');
  assert.equal(second.date, '2026-12-29');
  assert.deepEqual(second.source, {chatId: 'home', title: 'Home Chat', at: 1767221900000});
  assert.equal('reason' in second, false);
  assert.equal(third.text.length, MEMORY_SUGGESTION_TEXT_MAX_CHARS);
  assert.equal(third.date, '');
  assert.equal(third.source, null);
  assert.equal(third.reason.length, BOT_REASON_MAX_CHARS);
  assert.equal(fourth.text, '发版前必须先在 darwin-arm64 实测通过。');
  assert.equal(fifth.text, '只在有新回复或正文变化时提醒。');

  assert.equal(calls[0].body.messages[0].content, DEFAULT_BOT_SUGGEST_MEMORIES_INSTRUCTIONS);
  assert.equal(calls[0].body.max_tokens, 2048);
  const user = calls[0].body.messages[1].content;
  assert.match(user, /^<soul>\n# 发布管家/);
  assert.match(user, /<memory>\n# Memory\n/);
  assert.match(user, /<chats>\n<chat index="1" title="Home Chat">\n用户：以后发版先跑测试，再打 tag。\n<\/chat>\n\n<chat index="2" title="#72 根因分析">\n助手：根因是会话状态缓存未清理。\n<\/chat>\n<\/chats>$/);
});

test('suggestMemories accepts string excerpts and rejects empty input or invalid JSON', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, {
    suggestions: [{text: '用户偏好先结论后依据。', sourceChat: 1}]
  })});
  const result = await ai.suggestMemories({excerpts: '[user]\n以后先结论后依据。'});
  assert.deepEqual(result.suggestions, [{text: '用户偏好先结论后依据。', date: '', source: null}]);
  const user = calls[0].body.messages[1].content;
  assert.equal(user, '<chats>\n<chat index="1">\n[user]\n以后先结论后依据。\n</chat>\n</chats>');
  assert.doesNotMatch(user, /<soul>|<memory>/);
  await assert.rejects(ai.suggestMemories({}), (error) => error.code === 'invalid_request' && error.statusCode === 400);
  await assert.rejects(ai.suggestMemories({soul: ' ', memory: ' ', excerpts: []}), (error) => error.code === 'invalid_request');
  const bad = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch([], '抱歉，我不能返回 JSON')});
  await assert.rejects(bad.suggestMemories({soul: 's'}), (error) => error.code === 'ai_invalid' && error.statusCode === 502);
  const noList = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {items: []})});
  await assert.rejects(noList.suggestMemories({soul: 's'}), (error) => error.code === 'ai_invalid');
});

test('suggestMemories clips oversized inputs and keeps at most five excerpt blocks', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, {suggestions: []})});
  const result = await ai.suggestMemories({
    soul: 's'.repeat(BOT_SOUL_MAX_CHARS + 100),
    memory: 'm'.repeat(7000),
    excerpts: Array.from({length: 7}, (_, i) => ({
      chatId: `c${i + 1}`,
      title: `Chat ${i + 1}`,
      at: 1000 + i,
      text: `${i + 1}:${'e'.repeat(2000)}`
    }))
  });
  assert.deepEqual(result.suggestions, []);
  const user = calls[0].body.messages[1].content;
  assert.equal(user.includes(`<soul>\n${'s'.repeat(BOT_SOUL_MAX_CHARS)}\n</soul>`), true);
  assert.equal(user.includes(`<memory>\n${'m'.repeat(6000)}\n</memory>`), true);
  assert.match(user, /<chat index="1" title="Chat 1">/);
  assert.match(user, /<chat index="4" title="Chat 4">/);
  assert.doesNotMatch(user, /<chat index="5"/);
  const chatsBlock = /<chats>\n([\s\S]*)\n<\/chats>$/.exec(user);
  assert.ok(chatsBlock);
  assert.equal(chatsBlock[1].length, 6000);
});

test('generateAutomation cleans the draft, clamps limits and validates botId', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const payload = {
    draft: {
      name: 'n'.repeat(BOT_AUTOMATION_NAME_MAX_CHARS + 20),
      trigger: {kind: 'schedule', cron: '  30   9 * * * '},
      prompt: 'p'.repeat(BOT_AUTOMATION_PROMPT_MAX_CHARS + 50),
      botId: 'duty',
      runIn: 'elsewhere',
      allowWrite: true,
      notes: ['「每天 9:30」→ 定时每天 09:30', '「每天 9:30」→ 定时每天 09:30', 'x'.repeat(200), '', 'a', 'b', 'c', 'd']
    }
  };
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, payload)});
  const {draft} = await ai.generateAutomation({
    brief: '每天早上 9:30 巡检 open issue，有新回复才提醒我',
    bots: [{id: 'duty', name: 'issue 值班'}, {id: 'docs', name: '文档助手'}]
  });
  assert.equal(draft.name.length, BOT_AUTOMATION_NAME_MAX_CHARS);
  assert.deepEqual(draft.trigger, {kind: 'schedule', cron: '30 9 * * *'});
  assert.equal(draft.prompt.length, BOT_AUTOMATION_PROMPT_MAX_CHARS);
  assert.equal(draft.botId, 'duty');
  assert.equal(draft.runIn, 'home');
  assert.equal(draft.allowWrite, true);
  assert.deepEqual(draft.notes, ['「每天 9:30」→ 定时每天 09:30', 'x'.repeat(120), 'a', 'b', 'c']);
  assert.equal(calls[0].body.messages[0].content, DEFAULT_BOT_AUTOMATION_INSTRUCTIONS);
  assert.equal(calls[0].body.max_tokens, 1400);
  const user = calls[0].body.messages[1].content;
  assert.match(user, /<now>当前时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}（本机时间；epoch ms: \d+）<\/now>/);
  assert.match(user, /<brief>\n每天早上 9:30 巡检 open issue，有新回复才提醒我\n<\/brief>/);
  assert.match(user, /<bots>\n- duty: issue 值班\n- docs: 文档助手\n<\/bots>/);

  // 省略 bots 时丢弃模型给出的 botId；once 时间戳字符串转数字；无 draft 包装也可解析
  const second = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, {
    name: '复盘提醒',
    trigger: {kind: 'once', at: '1767225600000'},
    prompt: '到点提醒我整理本周复盘。',
    botId: 'ghost',
    runIn: 'new'
  })});
  const once = await second.generateAutomation({brief: '明天 10 点提醒我整理本周复盘'});
  assert.deepEqual(once.draft, {
    name: '复盘提醒',
    trigger: {kind: 'once', at: 1767225600000},
    prompt: '到点提醒我整理本周复盘。',
    runIn: 'new',
    allowWrite: false,
    notes: []
  });
  assert.doesNotMatch(calls[1].body.messages[1].content, /<bots>/);

  // event 触发器保留过滤条件；bots 可传 id 字符串数组
  const third = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {
    draft: {name: 'PR CI 失败分析', trigger: {kind: 'event', source: 'github', event: 'ci_failed', filter: {repo: 'owner/name', contains: ''}}, prompt: 'CI 失败时分析原因。'}
  })});
  const event = await third.generateAutomation({brief: 'PR 的 CI 失败时分析原因', bots: ['duty']});
  assert.deepEqual(event.draft.trigger, {kind: 'event', source: 'github', event: 'ci_failed', filter: {repo: 'owner/name'}});
  assert.equal('botId' in event.draft, false);
});

test('generateAutomation rejects empty input, invalid JSON and invalid triggers', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '抱歉，无法解析')});
  await assert.rejects(ai.generateAutomation({brief: '  '}), (error) => error.code === 'invalid_request' && error.statusCode === 400);
  assert.equal(calls.length, 0);
  await assert.rejects(ai.generateAutomation({brief: '每天巡检'}), (error) => error.code === 'ai_invalid' && error.statusCode === 502);
  const badCron = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {draft: {name: 'x', trigger: {kind: 'schedule', cron: 'every day'}, prompt: 'p'}})});
  await assert.rejects(badCron.generateAutomation({brief: 'x'}), (error) => error.code === 'ai_invalid');
  const badOnce = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {draft: {name: 'x', trigger: {kind: 'once', at: 'not-a-time'}, prompt: 'p'}})});
  await assert.rejects(badOnce.generateAutomation({brief: 'x'}), (error) => error.code === 'ai_invalid');
  const badEvent = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {draft: {name: 'x', trigger: {kind: 'event', source: 'github'}, prompt: 'p'}})});
  await assert.rejects(badEvent.generateAutomation({brief: 'x'}), (error) => error.code === 'ai_invalid');
  const missingPrompt = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {draft: {name: 'x', trigger: {kind: 'schedule', cron: '0 9 * * *'}, prompt: '  '}})});
  await assert.rejects(missingPrompt.generateAutomation({brief: 'x'}), (error) => error.code === 'ai_invalid');
});

test('polishPrompt returns the polished prompt within the 2000 char limit', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, {
    prompt: '  检查过期依赖。\n\n边界：只读优先；写操作先等批准。\n输出：简体中文，先结论后依据。  '
  })});
  const result = await ai.polishPrompt({prompt: '检查过期依赖。'});
  assert.equal(result.prompt, '检查过期依赖。\n\n边界：只读优先；写操作先等批准。\n输出：简体中文，先结论后依据。');
  assert.equal(calls[0].body.messages[0].content, DEFAULT_BOT_POLISH_PROMPT_INSTRUCTIONS);
  assert.equal(calls[0].body.messages[1].content, '<prompt>\n检查过期依赖。\n</prompt>');
  assert.equal(calls[0].body.max_tokens, 1024);
  assert.match(DEFAULT_BOT_POLISH_PROMPT_INSTRUCTIONS, /边界/);
  assert.match(DEFAULT_BOT_POLISH_PROMPT_INSTRUCTIONS, /输出格式/);

  // 输出超长截断到 2000；输入超长先截断到 2000
  const longOut = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch(calls, {prompt: 'q'.repeat(BOT_AUTOMATION_PROMPT_MAX_CHARS + 80)})});
  const clippedOut = await longOut.polishPrompt({prompt: 'p'});
  assert.equal(clippedOut.prompt.length, BOT_AUTOMATION_PROMPT_MAX_CHARS);
  const longInput = 'i'.repeat(BOT_AUTOMATION_PROMPT_MAX_CHARS + 50);
  await longOut.polishPrompt({prompt: longInput});
  assert.equal(calls[2].body.messages[1].content, `<prompt>\n${'i'.repeat(BOT_AUTOMATION_PROMPT_MAX_CHARS)}\n</prompt>`);
});

test('polishPrompt rejects empty input, invalid JSON and empty output', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const calls = [];
  const ai = createAiAssist({connectionFiles: [file], fetchImpl: fakeFetch(calls, '不是 JSON')});
  await assert.rejects(ai.polishPrompt({prompt: '   '}), (error) => error.code === 'invalid_request' && error.statusCode === 400);
  assert.equal(calls.length, 0);
  await assert.rejects(ai.polishPrompt({prompt: 'x'}), (error) => error.code === 'ai_invalid' && error.statusCode === 502);
  const empty = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {prompt: '  '})});
  await assert.rejects(empty.polishPrompt({prompt: 'x'}), (error) => error.code === 'ai_invalid');
  const wrong = createAiAssist({connectionFiles: [file], fetchImpl: fakeJsonFetch([], {text: 'x'})});
  await assert.rejects(wrong.polishPrompt({prompt: 'x'}), (error) => error.code === 'ai_invalid');
});

test('Bot AI methods share the timeout and abort behavior', async (t) => {
  const dir = tempDir(t);
  const file = writeConnection(dir, CONNECTION);
  const hangingFetch = async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})), {once: true});
  });
  const slow = createAiAssist({connectionFiles: [file], fetchImpl: hangingFetch, timeoutMs: 15});
  await assert.rejects(slow.polishPrompt({prompt: 'x'}), (error) => error.code === 'model_timeout' && error.statusCode === 504);
  const controller = new AbortController();
  const cancelled = createAiAssist({connectionFiles: [file], fetchImpl: hangingFetch});
  const pending = cancelled.generateBot({brief: '巡检 issue', signal: controller.signal});
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
});
