import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AI_CONTEXT_LIMITS, buildWorkspaceContext, listWorkspaceRuleEntries, parseRuleFrontmatter} from '../lib/ai-context.js';

function tempDir(t, prefix = 'ai-context-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}

test('parseRuleFrontmatter separates metadata from the body', () => {
  const parsed = parseRuleFrontmatter('---\ndescription: "(Enum)枚举规范"\nalwaysApply: true\nglobs: "**/*.php"\n---\n# 枚举\n正文');
  assert.equal(parsed.meta.description, '(Enum)枚举规范');
  assert.equal(parsed.meta.alwaysApply, 'true');
  assert.equal(parsed.meta.globs, '**/*.php');
  assert.equal(parsed.body.trim(), '# 枚举\n正文');
  assert.equal(parseRuleFrontmatter('no frontmatter').body, 'no frontmatter');
});

test('buildWorkspaceContext collects workspace state, global User Rules and project rules', (t) => {
  const home = tempDir(t, 'ai-context-home-');
  const repo = tempDir(t, 'ai-context-repo-');

  writeFile(path.join(home, '.claude', 'CLAUDE.md'), '# 全局行为规范\nGLOBAL_MARKER 输出必须使用简体中文');
  writeFile(path.join(home, '.grok', 'rules', 'global-rule.md'), 'GROK_HOME_RULE_MARKER');
  writeFile(path.join(home, 'team-rules', 'team.md'), 'TEAM_RULE_MARKER');
  writeFile(path.join(home, '.grok', 'config.toml'), '[paths]\nextra_rule_dirs = ["~/team-rules"]\n');

  writeFile(path.join(repo, 'AGENTS.md'), '# Demo 项目\nAGENTS_MARKER 使用 Laravel 分层结构');
  writeFile(path.join(repo, '.cursorrules'), 'LEGACY_CURSORRULES_MARKER');
  writeFile(path.join(repo, '.cursor', 'rules', 'enum-conventions.mdc'), [
    '---', 'description: (Enum)枚举层编写规范', 'alwaysApply: true', '---',
    '# 枚举层规范', 'ENUM_BODY_UNIQUE 使用 PHP 枚举类'
  ].join('\n'));
  writeFile(path.join(repo, '.cursor', 'rules', 'shopify-conventions.mdc'), [
    '---', 'description: Shopify 开放平台规范', 'globs: "**/*.php"', '---',
    '# Shopify 规范', 'SHOPIFY_BODY_MARKER 门面唯一入口'
  ].join('\n'));
  writeFile(path.join(repo, '.cursor', 'rules', 'secret-rule.mdc'), [
    '---', 'description: Unrelated internal rule', '---',
    '# 无关规则', 'UNRELATED_BODY_MARKER'
  ].join('\n'));
  writeFile(path.join(repo, 'app', 'Domain', 'Supplier', 'Book.php'), "<?php\n");
  writeFile(path.join(repo, 'app', 'Domain', 'Purchase', 'Order.php'), "<?php\n");
  // Same content as the enum rule under .claude/rules: deduplicated by hash.
  writeFile(path.join(repo, '.claude', 'rules', 'enum-copy.md'), [
    '---', 'description: (Enum)枚举层编写规范', 'alwaysApply: true', '---',
    '# 枚举层规范', 'ENUM_BODY_UNIQUE 使用 PHP 枚举类'
  ].join('\n'));

  const status = {
    repo: {branch: 'main', ahead: 1, behind: 0, detached: false, unborn: false},
    totals: {staged: 1, unstaged: 2, conflicted: 0},
    files: {
      staged: [{path: 'app/Domain/Supplier/BookStatusEnum.php', status: 'A'}],
      unstaged: [{path: 'config/shopify.php', status: 'M'}, {path: 'README.md', status: 'M'}],
      conflicted: []
    }
  };
  const commits = [{short: 'abc1234', subject: 'feat: 之前的提交'}];

  const context = buildWorkspaceContext({
    workspace: repo, root: repo, home, draft: '实现 Shopify 的枚举同步', status, commits
  });

  assert.ok(context.includes('## Workspace status'));
  assert.ok(context.includes(`Workspace: ${repo}`));
  assert.ok(context.includes('branch main · ahead 1'));
  assert.ok(context.includes('staged 1, unstaged 2, conflicted 0'));
  assert.ok(context.includes('- [staged] A app/Domain/Supplier/BookStatusEnum.php'));
  assert.ok(context.includes('- [unstaged] M config/shopify.php'));
  assert.ok(context.includes('abc1234 feat: 之前的提交'));
  // Top-level layout lists real modules for benchmark suggestions.
  assert.ok(context.includes('Workspace layout (top levels):'));
  assert.ok(context.includes('- app/'));
  assert.ok(context.includes('- app/Domain/'));
  assert.ok(context.includes('- app/Domain/Supplier/'));

  assert.ok(context.includes('## Global User Rules'));
  assert.ok(context.includes('GLOBAL_MARKER'));
  assert.ok(context.includes('GROK_HOME_RULE_MARKER'));
  assert.ok(context.includes('TEAM_RULE_MARKER'));

  assert.ok(context.includes('## Project instructions'));
  assert.ok(context.includes('AGENTS_MARKER'));
  assert.ok(context.includes('LEGACY_CURSORRULES_MARKER'));

  assert.ok(context.includes('## Project rules index'));
  assert.ok(context.includes('.cursor/rules/enum-conventions.mdc [alwaysApply]'));
  assert.ok(context.includes('.cursor/rules/shopify-conventions.mdc [globs: **/*.php]'));
  assert.ok(context.includes('secret-rule.mdc'));

  // Draft keywords select the relevant rule bodies; unrelated bodies stay out.
  assert.ok(context.includes('## Relevant project rules'));
  assert.ok(context.includes('ENUM_BODY_UNIQUE'));
  assert.ok(context.includes('SHOPIFY_BODY_MARKER'));
  assert.equal(context.split('ENUM_BODY_UNIQUE').length - 1, 1, 'duplicate rule content is included once');
  assert.equal(context.includes('UNRELATED_BODY_MARKER'), false);

  assert.ok(context.length <= AI_CONTEXT_LIMITS.maxTotal);
  assert.ok(context.length > 500);
});

test('buildWorkspaceContext truncates oversized rules and returns empty for empty input', (t) => {
  const home = tempDir(t, 'ai-context-home-');
  const repo = tempDir(t, 'ai-context-repo-');
  writeFile(path.join(repo, '.cursor', 'rules', 'big.mdc'), `# Big\n${'X'.repeat(5000)}`);
  const context = buildWorkspaceContext({
    workspace: repo, root: repo, home, draft: 'big',
    limits: {ruleExcerpts: 600, excerptPerFile: 300, maxTotal: 4000}
  });
  assert.ok(context.includes('... [truncated]'));
  assert.ok(context.length <= 4000);
  assert.equal(buildWorkspaceContext({home}), '');
});

test('listWorkspaceRuleEntries returns structured metadata without bodies', (t) => {
  const home = tempDir(t, 'ai-context-home-');
  const repo = tempDir(t, 'ai-context-repo-');
  writeFile(path.join(home, '.claude', 'CLAUDE.md'), '# 全局\nGLOBAL_MARKER');
  writeFile(path.join(repo, 'AGENTS.md'), '# Demo\nAGENTS_MARKER');
  writeFile(path.join(repo, '.cursor', 'rules', 'enum-conventions.mdc'), [
    '---', 'description: (Enum)枚举层编写规范', 'alwaysApply: true', 'globs: "**/*.php"', '---', '# 枚举', 'BODY_SECRET_MARKER'
  ].join('\n'));
  const entries = listWorkspaceRuleEntries({workspace: repo, root: repo, home});
  const global = entries.find((item) => item.label === '~/.claude/CLAUDE.md');
  assert.ok(global, 'global user rule is listed');
  assert.equal(global.scope, 'global');
  const agents = entries.find((item) => item.kind === 'instruction' && item.name === 'AGENTS.md');
  assert.ok(agents, 'project instruction is listed');
  const rule = entries.find((item) => item.name === 'enum-conventions.mdc');
  assert.ok(rule, 'project rule is listed');
  assert.equal(rule.scope, 'project');
  assert.equal(rule.alwaysApply, true);
  assert.equal(rule.globs, '**/*.php');
  assert.match(rule.description, /枚举层编写规范/);
  assert.ok(rule.bytes > 0);
  assert.equal(Object.hasOwn(rule, 'body'), false, 'bodies are not exposed in the inventory');
  assert.equal(JSON.stringify(entries).includes('BODY_SECRET_MARKER'), false);
  const homeOnly = listWorkspaceRuleEntries({home});
  assert.ok(homeOnly.some((item) => item.scope === 'global' && item.label === '~/.claude/CLAUDE.md'));
  assert.equal(homeOnly.some((item) => item.scope === 'project'), false);
});
