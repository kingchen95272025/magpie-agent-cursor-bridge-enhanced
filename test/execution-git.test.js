import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {
  createGitService,
  createProcessRunner,
  parsePorcelainV2Status,
  parseNumstatZ,
  parseNameStatusZ,
  normalizeStatusCheckRollup,
  normalizeDisplayPath,
  gitEnv,
  ghEnv,
  parseGitHubRepoFromUrl,
  parseGhAuthAccount
} from '../control/execution-git.js';

let hasGit = true;
try { execFileSync('git', ['--version'], {stdio: 'ignore'}); } catch { hasGit = false; }
const SKIP = hasGit ? false : '需要 git 可执行文件';
const IS_WIN = process.platform === 'win32';
const NULL_DEVICE = IS_WIN ? 'NUL' : '/dev/null';
const BASE_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@t.io',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@t.io'
};

function gitIn(cwd, args, {allowFailure = false} = {}) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {encoding: 'utf8', env: BASE_ENV, stdio: ['ignore', 'pipe', 'pipe']}).trim();
  } catch (error) {
    if (allowFailure) return '';
    throw new Error(`git ${args.join(' ')} failed: ${error.stderr || error.message}`);
  }
}

// Windows 上 git 输出与 fs.realpathSync 可能在 8.3 短路径 / 长路径、盘符大小写与
// 斜杠方向上有差异；统一 realpathSync.native 归一后比较（语义仍是同一路径）。
function samePath(a, b) {
  const normalize = (value) => {
    let out = String(value || '').replace(/\\/g, '/');
    try { out = fs.realpathSync.native(out).replace(/\\/g, '/'); } catch { /* 保留原值 */ }
    return IS_WIN ? out.toLowerCase() : out;
  };
  return normalize(a) === normalize(b);
}

function tempDir(t, prefix = 'exec-git-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function initRepo(dir) {
  fs.mkdirSync(dir, {recursive: true});
  gitIn(dir, ['init', '-q', '-b', 'main']);
  gitIn(dir, ['config', 'user.email', 't@t.io']);
  gitIn(dir, ['config', 'user.name', 'T']);
  gitIn(dir, ['config', 'commit.gpgsign', 'false']);
  gitIn(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

function commitAll(dir, message = 'commit') {
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-q', '--no-verify', '-m', message]);
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}

async function expectCode(promise, code, statusCode) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    if (statusCode !== undefined) assert.equal(error.statusCode, statusCode);
    return true;
  });
}

function makeRepo(t) {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, 'base.txt'), 'base\n');
  commitAll(repo, 'base');
  return {root, repo};
}

function makeSvc(extra = {}) {
  return createGitService({log: () => {}, statusCacheMs: 0, ...extra});
}

test('status reports clean, untracked, modified and staged files', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  let status = await svc.status(repo);
  assert.equal(status.repo.branch, 'main');
  assert.equal(status.repo.detached, false);
  assert.equal(status.repo.unborn, false);
  assert.equal(status.repo.state, 'unpublished');
  assert.equal(status.totals.unstaged, 0);
  assert.equal(status.totals.staged, 0);

  writeFile(path.join(repo, 'new.txt'), 'one\ntwo\n');
  writeFile(path.join(repo, 'base.txt'), 'base\nchanged\n');
  status = await svc.status(repo);
  const untracked = status.files.unstaged.find((item) => item.path === 'new.txt');
  assert.ok(untracked);
  assert.equal(untracked.status, 'U');
  assert.equal(untracked.untracked, true);
  assert.equal(untracked.additions, 2);
  assert.equal(untracked.deletions, 0);
  const modified = status.files.unstaged.find((item) => item.path === 'base.txt');
  assert.ok(modified);
  assert.equal(modified.status, 'M');
  assert.equal(modified.untracked, false);
  assert.equal(modified.additions, 1);
  assert.equal(modified.deletions, 0);
  assert.equal(status.totals.unstaged, 2);

  gitIn(repo, ['add', 'new.txt']);
  status = await svc.status(repo);
  assert.equal(status.files.staged.length, 1);
  assert.equal(status.files.staged[0].path, 'new.txt');
  assert.equal(status.files.staged[0].status, 'A');
  assert.equal(status.files.unstaged.some((item) => item.path === 'new.txt'), false);
});

test('status handles an unborn repository and the first commit', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'empty'));
  writeFile(path.join(repo, 'first.txt'), 'hello\n');
  const svc = makeSvc();
  let status = await svc.status(repo);
  assert.equal(status.repo.unborn, true);
  assert.equal(status.repo.state, 'unborn');
  assert.equal(status.repo.head, '');
  assert.equal((await svc.log(repo)).commits.length, 0);
  const staged = await svc.stage(repo, {all: true});
  assert.equal(staged.status.files.staged[0].status, 'A');
  const unstaged = await svc.unstage(repo, {all: true});
  assert.equal(unstaged.status.files.staged.length, 0);
  await svc.stage(repo, {paths: ['first.txt']});
  const committed = await svc.commit(repo, {message: 'first'});
  assert.equal(committed.status.repo.unborn, false);
  assert.equal(committed.commit.subject, 'first');
  assert.ok(/^[0-9a-f]{7,}$/.test(committed.commit.sha));
});

test('staged rename exposes origPath and diff returns before/after', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  gitIn(repo, ['mv', 'base.txt', 'renamed.txt']);
  const svc = makeSvc();
  const status = await svc.status(repo);
  const staged = status.files.staged.find((item) => item.path === 'renamed.txt');
  assert.ok(staged);
  assert.equal(staged.status, 'R');
  assert.equal(staged.origPath, 'base.txt');
  const diff = await svc.diff(repo, {path: 'renamed.txt', scope: 'staged', origPath: 'base.txt'});
  assert.equal(diff.origPath, 'base.txt');
  assert.equal(diff.before, 'base\n');
  assert.equal(diff.after, 'base\n');
  await expectCode(svc.diff(repo, {path: 'renamed.txt', scope: 'staged', origPath: 'wrong.txt'}), 'invalid_request', 400);
  const unstaged = await svc.unstage(repo, {paths: ['renamed.txt'], origPath: 'base.txt'});
  assert.equal(unstaged.status.files.staged.length, 0);
});

test('diff: unstaged, staged, untracked and commit scopes', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  writeFile(path.join(repo, 'base.txt'), 'base\nwork\n');
  let diff = await svc.diff(repo, {path: 'base.txt', scope: 'unstaged'});
  assert.equal(diff.before, 'base\n');
  assert.equal(diff.after, 'base\nwork\n');
  assert.equal(diff.binary, false);

  await svc.stage(repo, {paths: ['base.txt']});
  diff = await svc.diff(repo, {path: 'base.txt', scope: 'staged'});
  assert.equal(diff.before, 'base\n');
  assert.equal(diff.after, 'base\nwork\n');

  writeFile(path.join(repo, 'fresh.txt'), 'x\ny\n');
  diff = await svc.diff(repo, {path: 'fresh.txt', scope: 'untracked'});
  assert.equal(diff.before, '');
  assert.equal(diff.after, 'x\ny\n');

  await svc.commit(repo, {message: 'update'});
  const head = gitIn(repo, ['rev-parse', 'HEAD']);
  diff = await svc.diff(repo, {path: 'base.txt', scope: 'commit', commit: head});
  assert.equal(diff.before, 'base\n');
  assert.equal(diff.after, 'base\nwork\n');
  await expectCode(svc.diff(repo, {path: 'base.txt', scope: 'bogus'}), 'invalid_request', 400);
});

test('diff: binary files and bounded truncation of large blobs', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  fs.writeFileSync(path.join(repo, 'data.bin'), Buffer.from([0x00, 0x01, 0x02, 0x41, 0x42]));
  let diff = await svc.diff(repo, {path: 'data.bin', scope: 'untracked'});
  assert.equal(diff.binary, true);
  assert.equal(diff.before, '');
  assert.equal(diff.after, '');

  const big = 'a'.repeat(3 * 1024 * 1024);
  writeFile(path.join(repo, 'big.txt'), big);
  await svc.stage(repo, {paths: ['big.txt']});
  diff = await svc.diff(repo, {path: 'big.txt', scope: 'staged'});
  assert.equal(diff.truncated, true);
  assert.equal(diff.after.length, 128 * 1024);
  assert.equal(diff.note.includes('128 KiB'), true);
  await svc.unstage(repo, {paths: ['big.txt']});
});

test('stagedDiff returns the staged patch, scopes to the workspace and truncates', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  writeFile(path.join(repo, 'base.txt'), 'base\nchanged\n');
  assert.equal(await svc.stagedDiff(repo), '', 'unstaged changes are not part of the staged diff');
  await svc.stage(repo, {paths: ['base.txt']});
  const diff = await svc.stagedDiff(repo);
  assert.match(diff, /diff --git a\/base\.txt b\/base\.txt/);
  assert.match(diff, /\+changed/);
  const clipped = await svc.stagedDiff(repo, {maxChars: 20});
  assert.ok(clipped.startsWith(diff.slice(0, 20)));
  assert.ok(clipped.endsWith('\n\n... (diff truncated)'));

  // Subdirectory workspaces only see staged files inside their prefix.
  const root = tempDir(t);
  const subRepo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(subRepo, 'sub', 'a.txt'), 'a\n');
  writeFile(path.join(subRepo, 'other.txt'), 'other\n');
  commitAll(subRepo, 'base');
  writeFile(path.join(subRepo, 'sub', 'a.txt'), 'a2\n');
  writeFile(path.join(subRepo, 'other.txt'), 'other2\n');
  gitIn(subRepo, ['add', 'sub/a.txt', 'other.txt']);
  const subDiff = await svc.stagedDiff(path.join(subRepo, 'sub'));
  assert.match(subDiff, /sub\/a\.txt/);
  assert.doesNotMatch(subDiff, /other\.txt/);

  // Unborn repositories have no HEAD; the first staged file still diffs.
  const unborn = initRepo(path.join(root, 'unborn'));
  writeFile(path.join(unborn, 'first.txt'), 'hello\n');
  gitIn(unborn, ['add', 'first.txt']);
  const firstDiff = await svc.stagedDiff(unborn);
  assert.match(firstDiff, /new file mode/);
  assert.match(firstDiff, /\+hello/);
});

test('changesDiff covers unstaged tracked changes, untracked files and previews', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  assert.equal(await svc.changesDiff(repo), '');
  writeFile(path.join(repo, 'base.txt'), 'base\nchanged\n');
  writeFile(path.join(repo, 'fresh.txt'), 'hello world\n');
  writeFile(path.join(repo, '.gitignore'), '*.log\n');
  writeFile(path.join(repo, 'ignored.log'), 'ignored\n');
  const diff = await svc.changesDiff(repo);
  assert.match(diff, /diff --git a\/base\.txt b\/base\.txt/);
  assert.match(diff, /\+changed/);
  assert.match(diff, /Untracked files:/);
  assert.match(diff, /new file: fresh\.txt/);
  assert.match(diff, /new file: \.gitignore/);
  assert.doesNotMatch(diff, /ignored\.log/);
  assert.match(diff, /--- new file: fresh\.txt\n\+hello world/);
  const clipped = await svc.changesDiff(repo, {maxChars: 30});
  assert.ok(clipped.endsWith('\n\n... (diff truncated)'));

  // Subdirectory workspaces only include their own changes.
  const root = tempDir(t);
  const subRepo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(subRepo, 'sub', 'a.txt'), 'a\n');
  writeFile(path.join(subRepo, 'other.txt'), 'other\n');
  commitAll(subRepo, 'base');
  writeFile(path.join(subRepo, 'sub', 'a.txt'), 'a2\n');
  writeFile(path.join(subRepo, 'other.txt'), 'other2\n');
  const subDiff = await svc.changesDiff(path.join(subRepo, 'sub'));
  assert.match(subDiff, /sub\/a\.txt/);
  assert.doesNotMatch(subDiff, /other\.txt/);

  // Unborn repositories have no HEAD; untracked files still show up.
  const unborn = initRepo(path.join(root, 'unborn'));
  writeFile(path.join(unborn, 'first.txt'), 'hello\n');
  const firstDiff = await svc.changesDiff(unborn);
  assert.match(firstDiff, /new file: first\.txt/);
});

test('stage/unstage accept bracketed filenames like Next.js [id] routes', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  writeFile(path.join(repo, 'app', '[id]', 'page.tsx'), 'export default 1;\n');
  let status = await svc.status(repo);
  assert.ok(status.files.unstaged.some((item) => item.path === 'app/[id]/page.tsx'));
  const diff = await svc.diff(repo, {path: 'app/[id]/page.tsx', scope: 'untracked'});
  assert.equal(diff.after, 'export default 1;\n');
  const staged = await svc.stage(repo, {paths: ['app/[id]/page.tsx']});
  assert.equal(staged.status.files.staged[0].path, 'app/[id]/page.tsx');
  const unstaged = await svc.unstage(repo, {paths: ['app/[id]/page.tsx']});
  assert.equal(unstaged.status.files.staged.length, 0);
});

test('discard: restores tracked changes, deletes untracked files, enforces whitelist', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  writeFile(path.join(repo, 'base.txt'), 'changed\n');
  writeFile(path.join(repo, 'extra.txt'), 'extra\n');
  writeFile(path.join(repo, 'staged.txt'), 'staged\n');
  await svc.stage(repo, {paths: ['staged.txt']});
  writeFile(path.join(repo, 'multi.txt'), 'v1\n');
  await svc.stage(repo, {paths: ['multi.txt']});
  writeFile(path.join(repo, 'multi.txt'), 'v2\n');

  await expectCode(svc.discard(repo, {paths: ['.git/config']}), 'path_outside_workspace', 403);
  await expectCode(svc.discard(repo, {paths: ['staged.txt']}), 'path_not_in_status', 409);
  await expectCode(svc.discard(repo, {paths: ['missing.txt']}), 'path_not_in_status', 409);
  await expectCode(svc.discard(repo, {paths: ['../outside.txt']}), 'path_outside_workspace', 403);

  let result = await svc.discard(repo, {paths: ['base.txt', 'extra.txt', 'multi.txt']});
  assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'base\n');
  assert.equal(fs.existsSync(path.join(repo, 'extra.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'multi.txt'), 'utf8'), 'v1\n');
  const multiStaged = result.status.files.staged.find((item) => item.path === 'multi.txt');
  assert.ok(multiStaged);
  assert.equal(result.status.files.unstaged.some((item) => item.path === 'multi.txt'), false);

  // A tracked file deleted in the worktree can be restored from the index.
  fs.rmSync(path.join(repo, 'base.txt'));
  result = await svc.discard(repo, {paths: ['base.txt']});
  assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'base\n');

  if (!IS_WIN) {
    fs.symlinkSync('/etc/hosts', path.join(repo, 'outside-link'));
    await expectCode(svc.discard(repo, {paths: ['outside-link']}), 'path_not_in_status', 409);
    fs.rmSync(path.join(repo, 'outside-link'));
  }
});

test('commit validates message, staged scope and supports subdirectory workspaces', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, 'sub', 'a.txt'), 'a\n');
  writeFile(path.join(repo, 'other.txt'), 'other\n');
  commitAll(repo, 'base');
  writeFile(path.join(repo, 'sub', 'a.txt'), 'a2\n');
  writeFile(path.join(repo, 'other.txt'), 'other2\n');
  gitIn(repo, ['add', 'other.txt']);
  const svc = makeSvc();
  const workspace = path.join(repo, 'sub');

  await expectCode(svc.commit(workspace, {message: '   '}), 'invalid_request', 400);
  await expectCode(svc.commit(workspace, {message: 'bad\0msg'}), 'invalid_request', 400);

  // Stage only the workspace file: commit must be rejected because an outside
  // file is staged in the same index.
  await svc.stage(workspace, {paths: ['a.txt']});
  await expectCode(svc.commit(workspace, {message: 'both'}), 'staged_outside_workspace', 409);

  // Unstage the outside file through raw git, then the scoped commit works.
  gitIn(repo, ['restore', '--staged', 'other.txt']);
  const committed = await svc.commit(workspace, {message: 'sub only'});
  assert.equal(committed.status.repo.state !== 'unborn', true);
  const names = gitIn(repo, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
  assert.deepEqual(names, ['sub/a.txt']);
  await expectCode(svc.commit(workspace, {message: 'again'}), 'nothing_staged', 409);

  // status in a subdirectory only lists files inside that directory
  writeFile(path.join(repo, 'other.txt'), 'other3\n');
  writeFile(path.join(repo, 'sub', 'a.txt'), 'a3\n');
  const status = await svc.status(workspace);
  assert.equal(status.files.unstaged.length, 1);
  assert.equal(status.files.unstaged[0].path, 'a.txt');
  // stage all is scoped to the subdirectory
  const staged = await svc.stage(workspace, {all: true});
  assert.equal(staged.status.files.staged.length, 1);
  assert.equal(staged.status.files.staged[0].path, 'a.txt');
  assert.equal(gitIn(repo, ['diff', '--cached', '--name-only']), 'sub/a.txt');
});

test('merge conflicts are surfaced and block stage-all, commit and discard', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, 'conflict.txt'), 'base\n');
  commitAll(repo, 'base');
  gitIn(repo, ['checkout', '-q', '-b', 'side']);
  writeFile(path.join(repo, 'conflict.txt'), 'side\n');
  commitAll(repo, 'side');
  gitIn(repo, ['checkout', '-q', 'main']);
  writeFile(path.join(repo, 'conflict.txt'), 'main\n');
  commitAll(repo, 'main');
  gitIn(repo, ['merge', 'side'], {allowFailure: true});

  const svc = makeSvc();
  const status = await svc.status(repo);
  assert.equal(status.operation.kind, 'merge');
  assert.equal(status.operation.conflicts, 1);
  assert.equal(status.files.conflicted[0].path, 'conflict.txt');
  await expectCode(svc.stage(repo, {all: true}), 'conflicts_unresolved', 409);
  await expectCode(svc.stage(repo, {paths: ['conflict.txt']}), 'conflicts_unresolved', 409);
  await expectCode(svc.unstage(repo, {all: true}), 'conflicts_unresolved', 409);
  await expectCode(svc.unstage(repo, {paths: ['conflict.txt']}), 'conflicts_unresolved', 409);
  await expectCode(svc.commit(repo, {message: 'x'}), 'conflicts_unresolved', 409);
  await expectCode(svc.discard(repo, {paths: ['conflict.txt']}), 'conflicts_unresolved', 409);
});

test('push publishes branches, fetch/pull fast-forward and divergence is rejected', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, 'base.txt'), 'base\n');
  commitAll(repo, 'base');
  const remote = path.join(root, 'remote.git');
  gitIn(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  gitIn(repo, ['remote', 'add', 'origin', remote]);
  const svc = makeSvc();

  let status = await svc.status(repo);
  assert.equal(status.repo.unpublished, true);
  assert.equal(status.repo.state, 'unpublished');
  await svc.push(repo);
  status = await svc.status(repo);
  assert.equal(status.repo.upstream, 'origin/main');
  assert.equal(status.repo.state, 'uptodate');

  // A second clone pushes a new commit; fetch then pull fast-forwards.
  const other = path.join(root, 'other');
  gitIn(root, ['clone', '-q', remote, other]);
  gitIn(other, ['config', 'user.email', 't@t.io']);
  gitIn(other, ['config', 'user.name', 'T']);
  writeFile(path.join(other, 'other.txt'), 'from other\n');
  commitAll(other, 'other');
  gitIn(other, ['push', '-q']);
  await svc.fetch(repo);
  status = await svc.status(repo);
  assert.equal(status.repo.state, 'behind');
  assert.equal(status.repo.behind, 1);
  status = (await svc.pull(repo)).status;
  assert.equal(status.repo.state, 'uptodate');
  assert.equal(fs.existsSync(path.join(repo, 'other.txt')), true);

  // Local commit + remote commit => diverged; pull/sync refuse.
  writeFile(path.join(repo, 'local.txt'), 'local\n');
  gitIn(repo, ['add', 'local.txt']);
  gitIn(repo, ['commit', '-q', '--no-verify', '-m', 'local']);
  writeFile(path.join(other, 'remote2.txt'), 'remote2\n');
  commitAll(other, 'remote2');
  gitIn(other, ['push', '-q']);
  await svc.fetch(repo);
  status = await svc.status(repo);
  assert.equal(status.repo.state, 'diverged');
  assert.equal(status.repo.ahead, 1);
  assert.equal(status.repo.behind, 1);
  await expectCode(svc.pull(repo), 'non_fast_forward', 409);
  await expectCode(svc.sync(repo), 'diverged', 409);
});

test('branch compare, fast-forward, rebase and force-with-lease push', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const remote = path.join(root, 'remote.git');
  gitIn(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, 'base.txt'), 'base\n');
  commitAll(repo, 'base');
  gitIn(repo, ['remote', 'add', 'origin', remote]);
  const svc = makeSvc();
  await svc.push(repo);

  gitIn(repo, ['switch', '-q', '-c', 'feature']);
  writeFile(path.join(repo, 'feat.txt'), 'one\ntwo\n');
  commitAll(repo, 'feature work');
  await svc.push(repo);

  let compare = await svc.branchCompare(repo);
  assert.equal(compare.status, 'ready');
  assert.equal(compare.baseRef, 'origin/main');
  assert.equal(compare.commitsAhead, 1);
  const added = compare.files.find((entry) => entry.path === 'feat.txt');
  assert.ok(added, 'branch compare lists the committed file');
  assert.equal(added.status, 'A');
  assert.equal(added.additions, 2);

  const branchDiff = await svc.diff(repo, {path: 'feat.txt', scope: 'branch', base: compare.baseRef});
  assert.equal(branchDiff.before, '');
  assert.equal(branchDiff.after, 'one\ntwo\n');

  // Another clone advances main; fetch + fast-forward updates a checked-out main.
  const other = path.join(root, 'other');
  gitIn(root, ['clone', '-q', remote, other]);
  gitIn(other, ['config', 'user.email', 't@t.io']);
  gitIn(other, ['config', 'user.name', 'T']);
  gitIn(other, ['switch', '-q', 'main']);
  writeFile(path.join(other, 'main2.txt'), 'main\n');
  commitAll(other, 'main advances');
  gitIn(other, ['push', '-q']);
  await svc.fetch(repo);
  await svc.checkout(repo, {branch: 'main'});
  const fastForwarded = await svc.fastForward(repo);
  assert.equal(fastForwarded.status.repo.state, 'uptodate');
  assert.equal(fs.existsSync(path.join(repo, 'main2.txt')), true);

  // Rebase the feature branch onto the advanced origin/main and force-push with lease.
  await svc.checkout(repo, {branch: 'feature'});
  await svc.rebase(repo, {baseRef: 'origin/main'});
  assert.equal(fs.existsSync(path.join(repo, 'main2.txt')), true);
  assert.match(gitIn(repo, ['log', '--oneline', '-1']), /feature work/);
  const forcePushed = await svc.forcePush(repo);
  assert.equal(forcePushed.status.repo.ahead, 0);
  assert.equal(gitIn(remote, ['rev-parse', 'refs/heads/feature']), gitIn(repo, ['rev-parse', 'HEAD']));

  // Rebase without an explicit base refuses cleanly when no remote base exists.
  const bare = initRepo(path.join(root, 'bare-repo'));
  writeFile(path.join(bare, 'a.txt'), 'a\n');
  commitAll(bare, 'a');
  await expectCode(svc.rebase(bare, {baseRef: 'nope'}), 'base_branch_not_found', 404);
});

test('push without a remote fails cleanly; detached HEAD has no branch', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  writeFile(path.join(repo, 'base.txt'), 'changed\n');
  commitAll(repo, 'change');
  await expectCode(svc.push(repo), 'no_remote', 409);
  gitIn(repo, ['checkout', '-q', '--detach', 'HEAD']);
  const status = await svc.status(repo);
  assert.equal(status.repo.detached, true);
  assert.equal(status.repo.state, 'detached');
  await expectCode(svc.push(repo), 'no_branch', 409);
  await expectCode(svc.pull(repo), 'no_branch', 409);
});

test('branches list and checkout respect other worktrees', {skip: SKIP}, async (t) => {
  const {root, repo} = makeRepo(t);
  gitIn(repo, ['branch', 'feature']);
  gitIn(repo, ['branch', 'taken']);
  const worktree = path.join(root, 'wt');
  gitIn(repo, ['worktree', 'add', '-q', worktree, 'taken']);
  const svc = makeSvc();
  const listed = await svc.branches(repo);
  assert.equal(listed.current, 'main');
  const taken = listed.branches.find((item) => item.name === 'taken');
  assert.ok(taken.occupiedBy);
  const canonicalWorktree = (fs.realpathSync.native ? fs.realpathSync.native(worktree) : fs.realpathSync(worktree)).replace(/^\\\\\?\\/, '');
  assert.equal(taken.occupiedBy, canonicalWorktree);
  const feature = listed.branches.find((item) => item.name === 'feature');
  assert.equal(feature.occupiedBy, '');
  await expectCode(svc.checkout(repo, {branch: 'taken'}), 'branch_in_use', 409);
  await expectCode(svc.checkout(repo, {branch: '-bad'}), 'invalid_request', 400);
  await expectCode(svc.checkout(repo, {branch: 'nope'}), 'branch_not_found', 404);
  const switched = await svc.checkout(repo, {branch: 'feature'});
  assert.equal(switched.status.repo.branch, 'feature');
});

test('log pagination and commit detail for root, normal and merge commits', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, 'a.txt'), 'a\n');
  commitAll(repo, 'root commit');
  const rootSha = gitIn(repo, ['rev-parse', 'HEAD']);
  writeFile(path.join(repo, 'b.txt'), 'b\nb\n');
  commitAll(repo, 'second commit');
  gitIn(repo, ['checkout', '-q', '-b', 'side']);
  writeFile(path.join(repo, 'side.txt'), 'side\n');
  commitAll(repo, 'side commit');
  gitIn(repo, ['checkout', '-q', 'main']);
  writeFile(path.join(repo, 'main.txt'), 'main\n');
  commitAll(repo, 'main commit');
  gitIn(repo, ['merge', '--no-ff', '-q', '-m', 'merge side', 'side']);
  const mergeSha = gitIn(repo, ['rev-parse', 'HEAD']);

  const svc = makeSvc();
  const page1 = await svc.log(repo, {limit: 2});
  assert.equal(page1.commits.length, 2);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.commits[0].isHead, true);
  const page3 = await svc.log(repo, {limit: 2, skip: 4});
  assert.equal(page3.commits.length, 1);
  assert.equal(page3.commits[0].subject, 'root commit');
  assert.equal(page3.hasMore, false);

  const rootDetail = await svc.commitDetail(repo, {sha: rootSha});
  assert.deepEqual(rootDetail.commit.parents, []);
  assert.deepEqual(rootDetail.files.map((item) => item.path), ['a.txt']);
  assert.equal(rootDetail.files[0].status, 'A');

  const mergeDetail = await svc.commitDetail(repo, {sha: mergeSha});
  assert.equal(mergeDetail.commit.parents.length, 2);
  assert.deepEqual(mergeDetail.files.map((item) => item.path), ['side.txt']);
  assert.equal(mergeDetail.files[0].status, 'A');
  await expectCode(svc.commitDetail(repo, {sha: 'deadbeef'}), 'commit_not_found', 404);
});

test('fileLog follows one file across commits with per-commit numstat totals', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, 'keep.txt'), 'one\ntwo\n');
  writeFile(path.join(repo, 'other.txt'), 'x\n');
  commitAll(repo, 'first');
  writeFile(path.join(repo, 'keep.txt'), 'one\ntwo\nthree\n');
  writeFile(path.join(repo, 'other.txt'), 'x\ny\n');
  commitAll(repo, 'second');
  writeFile(path.join(repo, 'keep.txt'), 'one\n');
  commitAll(repo, 'third');

  const svc = makeSvc();
  const result = await svc.fileLog(repo, {path: 'keep.txt', limit: 10});
  assert.equal(result.path, 'keep.txt');
  assert.deepEqual(result.commits.map((item) => item.subject), ['third', 'second', 'first']);
  assert.equal(result.commits[0].additions, 0);
  assert.equal(result.commits[0].deletions, 2);
  assert.equal(result.commits[1].additions, 1);
  assert.equal(result.commits[1].deletions, 0);
  assert.equal(result.commits[2].additions, 2);
  assert.equal(result.commits[2].deletions, 0);
  assert.equal(result.commits[0].author, 'T');
  assert.ok(Number(result.commits[0].date) > 0);
  assert.equal(result.hasMore, false);

  const page = await svc.fileLog(repo, {path: 'keep.txt', limit: 1});
  assert.equal(page.commits.length, 1);
  assert.equal(page.hasMore, true);

  const none = await svc.fileLog(repo, {path: 'untracked.txt'});
  assert.deepEqual(none.commits, []);
  assert.equal(none.hasMore, false);
});

test('ignored resolves gitignore entries relative to the repository root', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const repo = initRepo(path.join(root, 'repo'));
  writeFile(path.join(repo, '.gitignore'), '/sub/secret.log\n');
  writeFile(path.join(repo, 'sub', 'secret.log'), 'x\n');
  writeFile(path.join(repo, 'sub', 'normal.txt'), 'y\n');
  commitAll(repo, 'base');
  const svc = makeSvc();
  const ignored = await svc.ignored(path.join(repo, 'sub'), ['secret.log', 'normal.txt']);
  assert.deepEqual(ignored, ['secret.log']);
  const ignoredRoot = await svc.ignored(repo, ['sub/secret.log', 'sub/normal.txt']);
  assert.deepEqual(ignoredRoot, ['sub/secret.log']);
});

test('path validation rejects traversal, magic prefixes, control chars and directories', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  await expectCode(svc.stage(repo, {paths: ['../outside.txt']}), 'path_outside_workspace', 403);
  await expectCode(svc.stage(repo, {paths: ['/etc/passwd']}), 'path_outside_workspace', 403);
  await expectCode(svc.stage(repo, {paths: ['C:\\Windows\\system.ini']}), 'path_outside_workspace', 403);
  await expectCode(svc.stage(repo, {paths: ['..\\outside.txt']}), 'path_outside_workspace', 403);
  await expectCode(svc.stage(repo, {paths: ['-rf']}), 'invalid_request', 400);
  await expectCode(svc.stage(repo, {paths: [':(top)base.txt']}), 'invalid_request', 400);
  await expectCode(svc.stage(repo, {paths: ['.git/config']}), 'path_outside_workspace', 403);
  await expectCode(svc.stage(repo, {paths: ['bad\0name']}), 'invalid_request', 400);
  await expectCode(svc.stage(repo, {paths: ['bad\u0007name']}), 'invalid_request', 400);
  await expectCode(svc.stage(repo, {paths: ['not-here.txt']}), 'path_not_in_status', 409);
  await expectCode(svc.stage(repo, {paths: []}), 'invalid_request', 400);
  assert.equal(normalizeDisplayPath('./a//b.txt'), 'a/b.txt');
});

test('non-UTF-8 file names are flagged and cannot be staged', {skip: SKIP || IS_WIN || process.platform === 'darwin'}, async (t) => {
  const {repo} = makeRepo(t);
  const weirdName = Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff, 0xfe]), Buffer.from('.txt')]);
  fs.writeFileSync(Buffer.concat([Buffer.from(`${repo}${path.sep}`), weirdName]), 'x\n');
  const svc = makeSvc();
  const status = await svc.status(repo);
  const entry = status.files.unstaged.find((item) => item.unsupported);
  assert.ok(entry, 'expected an unsupported file entry');
  await expectCode(svc.stage(repo, {paths: [entry.path]}), 'unsupported_path', 409);
});

test('remote operations lock out concurrent writes', {skip: SKIP}, async (t) => {
  const {root, repo} = makeRepo(t);
  const remote = path.join(root, 'remote.git');
  gitIn(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  gitIn(repo, ['remote', 'add', 'origin', remote]);
  writeFile(path.join(repo, 'dirty.txt'), 'dirty\n');
  let releasePush = () => {};
  let markPushStarted = () => {};
  const pushStarted = new Promise((resolve) => { markPushStarted = resolve; });
  const baseRunner = createProcessRunner();
  const slowRunner = async (binary, args, options) => {
    if (args.includes('push')) {
      markPushStarted();
      await new Promise((resolve) => { releasePush = resolve; });
    }
    return baseRunner(binary, args, options);
  };
  const svc = makeSvc({gitRunner: slowRunner});
  const pushPromise = svc.push(repo);
  await pushStarted;
  await expectCode(svc.stage(repo, {paths: ['dirty.txt']}), 'remote_operation_in_progress', 409);
  releasePush();
  const pushed = await pushPromise;
  assert.equal(pushed.status.repo.upstream, 'origin/main');
  // A queued write after a failed write still works (queue not poisoned).
  await expectCode(svc.stage(repo, {paths: ['missing.txt']}), 'path_not_in_status', 409);
  const staged = await svc.stage(repo, {paths: ['dirty.txt']});
  assert.equal(staged.status.files.staged.length, 1);
});

test('pull with no upstream fails; sync rejects diverged', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  await expectCode(svc.pull(repo), 'no_upstream', 409);
  await expectCode(svc.sync(repo), 'no_upstream', 409);
});

test('gh PR view: availability fallbacks, no PR, checks normalization and caching', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  let calls = 0;
  let reply = {code: 0, stdout: '{}', stderr: ''};
  const ghRunner = async () => {
    calls += 1;
    return reply;
  };
  let clock = 1000;
  const svc = makeSvc({ghRunner, now: () => clock});

  reply = {code: null, stdout: '', stderr: '', failure: 'not_found'};
  let result = await svc.pr(repo, {fresh: true});
  assert.equal(result.available, false);
  assert.equal(result.reason, 'gh_missing');

  const svc2 = makeSvc({ghRunner});
  reply = {code: 1, stdout: '', stderr: 'no pull requests found for branch "main"', failure: ''};
  result = await svc2.pr(repo);
  assert.equal(result.available, true);
  assert.equal(result.pr, null);

  const svc3 = makeSvc({ghRunner});
  reply = {code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login', failure: ''};
  result = await svc3.pr(repo);
  assert.equal(result.available, false);
  assert.equal(result.reason, 'gh_unauthenticated');

  const svc4 = makeSvc({ghRunner});
  reply = {code: 1, stdout: '', stderr: 'none of the git remotes configured for this repository point to a known GitHub host', failure: ''};
  result = await svc4.pr(repo);
  assert.equal(result.available, false);
  assert.equal(result.reason, 'no_github_remote');

  // gh 新措辞 `no git remotes found`（检查项/PR 页面常见）同样映射为 no_github_remote
  const svcNoRemotes = makeSvc({ghRunner});
  reply = {code: 1, stdout: '', stderr: 'no git remotes found', failure: ''};
  result = await svcNoRemotes.pr(repo);
  assert.equal(result.available, false);
  assert.equal(result.reason, 'no_github_remote');
  assert.equal(result.message, '当前仓库没有配置 GitHub 远端');

  const svc5 = makeSvc({ghRunner, now: () => clock});
  reply = {
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      number: 63,
      title: 'Workspace panel',
      state: 'OPEN',
      url: 'https://github.com/example/repo/pull/63',
      headRefName: 'main',
      baseRefName: 'main',
      isDraft: false,
      mergeable: 'MERGEABLE',
      reviewDecision: '',
      updatedAt: '2026-12-29T00:00:00Z',
      statusCheckRollup: [
        {__typename: 'CheckRun', name: 'test', workflowName: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/x/1'},
        {__typename: 'CheckRun', name: 'lint', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/x/2'},
        {__typename: 'CheckRun', name: 'slow', workflowName: 'ci', status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://github.com/x/3'},
        {__typename: 'StatusContext', context: 'deploy', state: 'PENDING', targetUrl: 'https://example.com/deploy'},
        {__typename: 'CheckRun', name: 'skipped', workflowName: 'ci', status: 'COMPLETED', conclusion: 'SKIPPED', detailsUrl: 'https://github.com/x/4'}
      ]
    })
  };
  calls = 0;
  result = await svc5.pr(repo, {fresh: true});
  assert.equal(result.available, true);
  assert.equal(result.pr.number, 63);
  assert.equal(result.pr.checks.state, 'failing');
  assert.equal(result.pr.checks.failing.length, 1);
  assert.equal(result.pr.checks.pending.length, 2);
  assert.equal(result.pr.checks.passed.length, 1);
  assert.equal(result.pr.checks.neutral.length, 1);
  assert.equal(result.pr.checks.pending.find((item) => item.name === 'deploy').url, 'https://example.com/deploy');
  assert.equal(calls, 1);
  clock += 5000;
  await svc5.pr(repo, {fresh: true});
  assert.equal(calls, 1, 'fresh within 10s reuses the cache');
  clock += 6000;
  await svc5.pr(repo, {fresh: true});
  assert.equal(calls, 2, 'fresh after 10s refreshes');
  clock += 1000;
  await svc5.pr(repo);
  assert.equal(calls, 2, 'normal calls reuse the cached PR');
});

test('gh issue list / view: fallbacks, normalization, detail clipping and validation', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const ghArgs = [];
  let reply = {code: 0, stdout: '[]', stderr: ''};
  const ghRunner = async (binary, args) => {
    ghArgs.push(args);
    return reply;
  };
  const svc = makeSvc({ghRunner});

  reply = {
    code: 0,
    stderr: '',
    stdout: JSON.stringify([
      {number: 12, title: 'Fix login', state: 'OPEN', labels: [{name: 'bug'}, {name: 'ui'}], author: {login: 'alice'}, updatedAt: '2026-12-31T00:00:00Z', url: 'https://github.com/example/repo/issues/12'},
      {number: 0, title: 'invalid entry', state: 'OPEN'}
    ])
  };
  let result = await svc.issues(repo, {fresh: true});
  assert.equal(result.available, true);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].number, 12);
  assert.equal(result.issues[0].title, 'Fix login');
  assert.deepEqual(result.issues[0].labels, ['bug', 'ui']);
  assert.equal(result.issues[0].author, 'alice');
  assert.ok(ghArgs[0].includes('issue') && ghArgs[0].includes('list'));

  const unauth = makeSvc({ghRunner: async () => ({code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login', failure: ''})});
  result = await unauth.issues(repo, {fresh: true});
  assert.equal(result.available, false);
  assert.equal(result.reason, 'gh_unauthenticated');

  const missing = makeSvc({ghRunner: async () => ({code: null, stdout: '', stderr: '', failure: 'not_found'})});
  result = await missing.issues(repo, {fresh: true});
  assert.equal(result.reason, 'gh_missing');

  const noRemote = makeSvc({ghRunner: async () => ({code: 1, stdout: '', stderr: 'none of the git remotes configured for this repository', failure: ''})});
  result = await noRemote.issues(repo, {fresh: true});
  assert.equal(result.reason, 'no_github_remote');

  // `no git remotes found`（含大小写差异）同样映射为中文 no_github_remote 提示
  const noRemotesFound = makeSvc({ghRunner: async () => ({code: 1, stdout: '', stderr: 'No git remotes found', failure: ''})});
  result = await noRemotesFound.issues(repo, {fresh: true});
  assert.equal(result.available, false);
  assert.equal(result.reason, 'no_github_remote');
  assert.equal(result.message, '当前仓库没有配置 GitHub 远端');

  const longBody = 'x'.repeat(6500);
  const detailSvc = makeSvc({ghRunner: async () => ({
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      number: 12, title: 'Fix login', body: longBody, state: 'OPEN',
      labels: [{name: 'bug'}], author: {login: 'alice'},
      updatedAt: '2026-12-31T00:00:00Z', url: 'https://github.com/example/repo/issues/12'
    })
  })});
  const detail = await detailSvc.issueDetail(repo, {number: 12});
  assert.equal(detail.available, true);
  assert.equal(detail.issue.number, 12);
  assert.equal(detail.issue.body.length, 6001);
  assert.equal(detail.issue.bodyTruncated, true);
  await expectCode(detailSvc.issueDetail(repo, {number: 0}), 'invalid_request', 400);
  const notFoundSvc = makeSvc({ghRunner: async () => ({code: 1, stdout: '', stderr: 'GraphQL: Could not resolve to an Issue with the number of 99.', failure: ''})});
  const notFound = await notFoundSvc.issueDetail(repo, {number: 99});
  assert.equal(notFound.available, true);
  assert.equal(notFound.issue, null);
});

test('normalizeStatusCheckRollup maps both shapes and unknown conclusions', () => {
  const checks = normalizeStatusCheckRollup([
    {name: 'a', status: 'COMPLETED', conclusion: 'TIMED_OUT', detailsUrl: 'https://x/1'},
    {context: 'b', state: 'FAILURE', targetUrl: 'http://insecure/2'},
    {name: 'c', status: 'COMPLETED', conclusion: 'STALE', detailsUrl: 'http://insecure/3'},
    {name: 'd', status: 'QUEUED', conclusion: null},
    {name: 'e', status: 'COMPLETED', conclusion: 'WEIRD_NEW_STATE'}
  ]);
  assert.equal(checks.state, 'failing');
  assert.deepEqual(checks.failing.map((item) => item.name), ['a', 'b']);
  assert.equal(checks.failing[1].url, '');
  assert.deepEqual(checks.neutral.map((item) => item.name), ['c', 'e']);
  assert.deepEqual(checks.pending.map((item) => item.name), ['d']);
  assert.equal(checks.passed.length, 0);
});

test('parsers handle porcelain details, numstat rename/binary and name-status shapes', () => {
  const porcelain = parsePorcelainV2Status(Buffer.from(
    '# branch.oid (initial)\0# branch.head main\0? newdir/\0? file.txt\0'
  ));
  assert.equal(porcelain.branch.unborn, true);
  assert.equal(porcelain.branch.head, 'main');
  assert.equal(porcelain.untracked[0].path, 'newdir');
  assert.equal(porcelain.untracked[0].untrackedDir, true);

  const detached = parsePorcelainV2Status(
    '# branch.oid 1234567\0# branch.head (detached)\0# branch.ab +2 -1\0'
  );
  assert.equal(detached.branch.detached, true);
  assert.equal(detached.branch.ahead, 2);
  assert.equal(detached.branch.behind, 1);

  const invalidName = parsePorcelainV2Status(Buffer.concat([
    Buffer.from('? bad-'), Buffer.from([0xff, 0xfe]), Buffer.from('.txt\0')
  ]));
  assert.equal(invalidName.untracked.length, 1);
  assert.equal(invalidName.untracked[0].unsupported, true);

  const ordinary = parsePorcelainV2Status(
    '1 M. N... 100644 100644 100644 abc def staged.txt\0'
    + '1 .M N... 100644 100644 100644 abc def unstaged.txt\0'
    + '2 R. N... 100644 100644 100644 abc def R100 new name.txt\0old name.txt\0'
    + 'u UU N... 100644 100644 100644 100644 a b c conflict.txt\0'
  );
  assert.equal(ordinary.staged.find((item) => item.path === 'staged.txt').status, 'M');
  assert.equal(ordinary.unstaged.find((item) => item.path === 'unstaged.txt').status, 'M');
  const renamed = ordinary.staged.find((item) => item.path === 'new name.txt');
  assert.equal(renamed.origPath, 'old name.txt');
  assert.equal(renamed.status, 'R');
  assert.equal(ordinary.conflicted[0].path, 'conflict.txt');
  assert.equal(ordinary.conflicted[0].status, 'U');

  const numstat = parseNumstatZ('1\t2\tplain.txt\x00-\t-\timage.png\x003\t4\t\x00old.txt\x00new.txt\x00');
  assert.deepEqual(numstat.get('plain.txt'), {additions: 1, deletions: 2, binary: false});
  assert.deepEqual(numstat.get('image.png'), {additions: 0, deletions: 0, binary: true});
  assert.deepEqual(numstat.get('new.txt'), {additions: 3, deletions: 4, binary: false});

  const nameStatus = parseNameStatusZ('M\0a.txt\0R100\0old.txt\0new.txt\0A\0added.txt\0');
  assert.deepEqual(nameStatus.get('a.txt'), {status: 'M', origPath: ''});
  assert.deepEqual(nameStatus.get('new.txt'), {status: 'R', origPath: 'old.txt'});
  assert.deepEqual(nameStatus.get('added.txt'), {status: 'A', origPath: ''});
});

test('git and gh environments are whitelisted per platform', () => {
  const posix = {...gitEnv({PATH: '/bin', HOME: '/home/u', SECRET: 'nope', HTTP_PROXY: 'http://proxy', TMPDIR: '/tmp'}, 'linux')};
  assert.equal(posix.PATH, '/bin');
  assert.equal(posix.HOME, '/home/u');
  assert.equal(posix.HTTP_PROXY, 'http://proxy');
  assert.equal(posix.SECRET, undefined);
  assert.equal(posix.GIT_TERMINAL_PROMPT, '0');
  assert.equal(posix.LC_ALL, 'C');

  const win = gitEnv({PATH: 'C:\\Windows', SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\a\\AppData\\Roaming', SECRET: 'nope'}, 'win32');
  assert.equal(win.SystemRoot, 'C:\\Windows');
  assert.equal(win.APPDATA, 'C:\\Users\\a\\AppData\\Roaming');
  assert.equal(win.SECRET, undefined);
  assert.equal(win.HOME, undefined, '未注入 HOME 时不透传（保持正常 Windows 行为）');
  assert.equal(win.USERPROFILE, undefined);
  const winIsolated = gitEnv({PATH: 'C:\\Windows', HOME: 'C:\\home\\u', USERPROFILE: 'C:\\home\\u', USERNAME: 'u'}, 'win32');
  assert.equal(winIsolated.HOME, 'C:\\home\\u');
  assert.equal(winIsolated.USERPROFILE, 'C:\\home\\u');

  const gh = ghEnv({PATH: '/bin', GH_TOKEN: 'tok', GITHUB_TOKEN: 'tok2', SECRET: 'nope'}, 'linux');
  assert.equal(gh.GH_TOKEN, 'tok');
  assert.equal(gh.GITHUB_TOKEN, 'tok2');
  assert.equal(gh.GH_PROMPT_DISABLED, '1');
  assert.equal(gh.SECRET, undefined);
});

test('parseGitHubRepoFromUrl and parseGhAuthAccount parse common shapes', () => {
  assert.equal(parseGitHubRepoFromUrl('git@github.com:Owner/Repo.git'), 'Owner/Repo');
  assert.equal(parseGitHubRepoFromUrl('git@github.com:Owner/Repo'), 'Owner/Repo');
  assert.equal(parseGitHubRepoFromUrl('https://github.com/Owner/Repo.git'), 'Owner/Repo');
  assert.equal(parseGitHubRepoFromUrl('https://github.com/Owner/Repo'), 'Owner/Repo');
  assert.equal(parseGitHubRepoFromUrl('https://user:pass@github.com/Owner/Repo.git'), 'Owner/Repo');
  assert.equal(parseGitHubRepoFromUrl('ssh://git@github.com:22/Owner/Repo.git'), 'Owner/Repo');
  assert.equal(parseGitHubRepoFromUrl('git://github.com/Owner/Repo.git'), 'Owner/Repo');
  assert.equal(parseGitHubRepoFromUrl('https://gitlab.com/Owner/Repo.git'), '');
  assert.equal(parseGitHubRepoFromUrl('not a url'), '');
  assert.equal(parseGitHubRepoFromUrl(''), '');

  assert.equal(parseGhAuthAccount('github.com\n  ✓ Logged in to github.com account octocat (keyring)'), 'octocat');
  assert.equal(parseGhAuthAccount('✓ Logged in to github.com as old-user (oauth_token)'), 'old-user');
  assert.equal(parseGhAuthAccount('You are not logged into any GitHub hosts'), '');
});

test('ghApi wrapper runs `gh api` through the proc slot, parses JSON and maps failures', async () => {
  const calls = [];
  let reply = {code: 0, stdout: JSON.stringify([{number: 1}]), stderr: '', failure: ''};
  const ghRunner = async (binary, args, options) => {
    calls.push({binary, args, options});
    return reply;
  };
  const svc = makeSvc({ghRunner});
  let result = await svc.ghApi(['repos/o/r/issues?state=all', '--method', 'GET']);
  assert.equal(result.ok, true);
  assert.equal(result.available, true);
  assert.deepEqual(result.data, [{number: 1}]);
  assert.equal(calls[0].args[0], 'api');
  assert.deepEqual(calls[0].args.slice(1), ['repos/o/r/issues?state=all', '--method', 'GET']);
  assert.equal(calls[0].options.env.GH_PROMPT_DISABLED, '1');

  // 非 JSON 输出需显式 parseJson:false；默认 JSON 解析
  reply = {code: 0, stdout: 'hello', stderr: '', failure: ''};
  result = await svc.ghApi(['user', '--jq', '.login'], {parseJson: false});
  assert.equal(result.ok, true);
  assert.equal(result.data, 'hello');
  // 空输出按 null
  reply = {code: 0, stdout: '  ', stderr: '', failure: ''};
  result = await svc.ghApi(['repos/o/r']);
  assert.equal(result.ok, true);
  assert.equal(result.data, null);
  // JSON 解析失败
  reply = {code: 0, stdout: '{bad', stderr: '', failure: ''};
  result = await svc.ghApi(['repos/o/r']);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid_response');
  // 未登录 / 缺 gh 映射
  reply = {code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login', failure: ''};
  result = await svc.ghApi(['repos/o/r/issues']);
  assert.equal(result.ok, false);
  assert.equal(result.available, false);
  assert.equal(result.reason, 'gh_unauthenticated');
  reply = {code: null, stdout: '', stderr: '', failure: 'not_found'};
  result = await svc.ghApi(['repos/o/r/issues']);
  assert.equal(result.reason, 'gh_missing');
  // 参数校验
  result = await svc.ghApi('repos/o/r');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid_args');
  result = await svc.ghApi([]);
  assert.equal(result.reason, 'invalid_args');
});

test('ghAuthStatus probes `gh auth status` and parses account or guidance', async () => {
  const argsLog = [];
  let reply = {code: 0, stdout: '', stderr: 'github.com\n  ✓ Logged in to github.com account octocat (keyring)\n', failure: ''};
  const svc = makeSvc({ghRunner: async (binary, args) => { argsLog.push(args); return reply; }});
  let status = await svc.ghAuthStatus();
  assert.deepEqual(status, {available: true, connected: true, account: 'octocat', reason: '', message: ''});
  assert.deepEqual(argsLog[0], ['auth', 'status']);

  reply = {code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n', failure: ''};
  status = await svc.ghAuthStatus();
  assert.equal(status.connected, false);
  assert.equal(status.account, '');
  assert.equal(status.reason, 'gh_unauthenticated');
  assert.match(status.message, /gh auth login/);

  reply = {code: null, stdout: '', stderr: '', failure: 'not_found'};
  status = await svc.ghAuthStatus();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'gh_missing');

  reply = {code: null, stdout: '', stderr: '', failure: 'timeout'};
  status = await svc.ghAuthStatus();
  assert.equal(status.reason, 'error');
});

test('githubRepoFor resolves origin remote to owner/name via git', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = makeSvc();
  assert.equal(await svc.githubRepoFor(repo), '');
  gitIn(repo, ['remote', 'add', 'origin', 'git@github.com:Acme/App.git']);
  assert.equal(await svc.githubRepoFor(repo), 'Acme/App');
  gitIn(repo, ['remote', 'set-url', 'origin', 'https://github.com/Acme/Web.git']);
  assert.equal(await svc.githubRepoFor(repo), 'Acme/Web');
  assert.equal(await svc.githubRepoFor('/nonexistent/path'), '');
});

// init 相关：隔离 HOME，避免本机全局 git 身份/配置影响兜底断言
function initSvcWithEnv(t, {globalConfig = ''} = {}) {
  const home = tempDir(t, 'exec-git-home-');
  if (globalConfig) fs.writeFileSync(path.join(home, '.gitconfig'), globalConfig);
  return makeSvc({environment: {...process.env, HOME: home, USERPROFILE: home}});
}

test('init initializes an empty workspace with main branch, initial commit and identity fallback', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const ws = path.join(root, 'empty');
  fs.mkdirSync(ws);
  const svc = initSvcWithEnv(t);

  const result = await svc.init(ws);
  const realWs = fs.realpathSync(ws);
  assert.equal(result.ok, true);
  assert.equal(result.already, false);
  assert.equal(result.initialCommit, true);
  assert.equal(result.nested, undefined);
  assert.equal(result.status.workspace, realWs);
  assert.equal(result.status.repo.root, realWs);
  assert.equal(result.status.repo.branch, 'main');
  assert.equal(result.status.repo.unborn, false);
  assert.equal(result.status.repo.state, 'unpublished');
  assert.equal(result.status.totals.staged, 0);
  assert.equal(result.status.totals.unstaged, 0);

  // 分支 main + 初始提交 + .gitignore + repo 级身份兜底（隔离 HOME 下无全局 user.*）
  assert.equal(gitIn(ws, ['symbolic-ref', '--short', 'HEAD']), 'main');
  assert.equal(gitIn(ws, ['rev-list', '--count', 'HEAD']), '1');
  assert.equal(gitIn(ws, ['log', '-1', '--format=%s']), 'Initial commit');
  assert.equal(fs.readFileSync(path.join(ws, '.gitignore'), 'utf8'), '.DS_Store\nThumbs.db\n');
  const localName = gitIn(ws, ['config', '--local', '--get', 'user.name']);
  const localEmail = gitIn(ws, ['config', '--local', '--get', 'user.email']);
  assert.ok(localName.length > 0);
  assert.equal(localEmail, `${localName}@localhost`);
  assert.equal(gitIn(ws, ['log', '-1', '--format=%an']), localName);
  assert.equal(gitIn(ws, ['log', '-1', '--format=%ae']), localEmail);
  const log = await svc.log(ws);
  assert.equal(log.commits.length, 1);
  assert.equal(log.commits[0].subject, 'Initial commit');

  // 幂等：再次 init → already:true，不新增提交、不重复动 .gitignore
  const again = await svc.init(ws);
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.equal(again.initialCommit, false);
  assert.equal(again.status.repo.branch, 'main');
  assert.equal(gitIn(ws, ['rev-list', '--count', 'HEAD']), '1');
  assert.equal(fs.readFileSync(path.join(ws, '.gitignore'), 'utf8'), '.DS_Store\nThumbs.db\n');
});

test('init keeps global git identity when configured and does not write repo overrides', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const ws = path.join(root, 'empty-global');
  fs.mkdirSync(ws);
  const svc = initSvcWithEnv(t, {
    globalConfig: '[user]\n\tname = Global User\n\temail = global@example.com\n'
  });
  const result = await svc.init(ws);
  assert.equal(result.initialCommit, true);
  assert.equal(gitIn(ws, ['config', '--local', '--get', 'user.name'], {allowFailure: true}), '');
  assert.equal(gitIn(ws, ['config', '--local', '--get', 'user.email'], {allowFailure: true}), '');
  assert.equal(gitIn(ws, ['log', '-1', '--format=%an|%ae']), 'Global User|global@example.com');
  assert.equal(fs.existsSync(path.join(ws, '.gitignore')), true);
});

test('init on a non-empty workspace only initializes without committing (opts override)', {skip: SKIP}, async (t) => {
  const root = tempDir(t);
  const ws = path.join(root, 'nonempty');
  fs.mkdirSync(ws);
  writeFile(path.join(ws, 'notes.txt'), 'keep me\n');
  const svc = initSvcWithEnv(t);

  const result = await svc.init(ws);
  assert.equal(result.ok, true);
  assert.equal(result.already, false);
  assert.equal(result.initialCommit, false);
  assert.equal(result.status.repo.branch, 'main');
  assert.equal(result.status.repo.unborn, true);
  assert.equal(result.status.repo.state, 'unborn');
  assert.equal(result.status.files.unstaged.some((item) => item.path === 'notes.txt' && item.untracked === true), true);
  // 非空目录不写 .gitignore、不提交
  assert.equal(fs.existsSync(path.join(ws, '.gitignore')), false);
  assert.equal(gitIn(ws, ['rev-list', '--count', 'HEAD'], {allowFailure: true}), '');
  assert.equal(gitIn(ws, ['ls-files']), '');

  // 显式 initialCommit:true 强制初始提交（包含已有文件）
  const wsForce = path.join(root, 'nonempty-force');
  fs.mkdirSync(wsForce);
  writeFile(path.join(wsForce, 'notes.txt'), 'keep me\n');
  const forced = await svc.init(wsForce, {initialCommit: true});
  assert.equal(forced.initialCommit, true);
  assert.equal(forced.status.repo.unborn, false);
  assert.equal(gitIn(wsForce, ['rev-list', '--count', 'HEAD']), '1');
  assert.equal(gitIn(wsForce, ['log', '-1', '--format=%s']), 'Initial commit');
  const tracked = gitIn(wsForce, ['ls-files']).split('\n').sort();
  assert.deepEqual(tracked, ['.gitignore', 'notes.txt']);

  // 显式 initialCommit:false 时空目录也不提交
  const wsNoCommit = path.join(root, 'empty-no-commit');
  fs.mkdirSync(wsNoCommit);
  const skipped = await svc.init(wsNoCommit, {initialCommit: false});
  assert.equal(skipped.initialCommit, false);
  assert.equal(skipped.status.repo.unborn, true);
  assert.equal(fs.existsSync(path.join(wsNoCommit, '.gitignore')), false);
});

test('init on an existing repository root is idempotent (committed and unborn)', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const svc = initSvcWithEnv(t);
  const headBefore = gitIn(repo, ['rev-parse', 'HEAD']);
  const result = await svc.init(repo);
  assert.equal(result.ok, true);
  assert.equal(result.already, true);
  assert.equal(result.initialCommit, false);
  assert.equal(result.status.repo.branch, 'main');
  assert.equal(result.status.repo.root, fs.realpathSync(repo));
  assert.equal(gitIn(repo, ['rev-parse', 'HEAD']), headBefore);
  assert.equal(gitIn(repo, ['rev-list', '--count', 'HEAD']), '1');
  assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);

  // 已有仓库根但尚未提交（unborn）→ 幂等返回，不自动补提交
  const root = tempDir(t);
  const unbornRepo = initRepo(path.join(root, 'unborn'));
  const unborn = await svc.init(unbornRepo);
  assert.equal(unborn.already, true);
  assert.equal(unborn.initialCommit, false);
  assert.equal(unborn.status.repo.unborn, true);
  assert.equal(gitIn(unbornRepo, ['rev-list', '--count', 'HEAD'], {allowFailure: true}), '');
  assert.equal(fs.existsSync(path.join(unbornRepo, '.gitignore')), false);
});

test('init inside an outer repository creates a nested repository rooted at the workspace', {skip: SKIP}, async (t) => {
  const {repo} = makeRepo(t);
  const sub = path.join(repo, 'feature');
  fs.mkdirSync(sub);
  writeFile(path.join(sub, 'work.txt'), 'wip\n');
  const svc = initSvcWithEnv(t);
  const realSub = fs.realpathSync(sub);
  const realRepo = fs.realpathSync(repo);

  // 初始化前 status 会把子目录解析到外层仓库根（验证 init 后缓存被清理）
  const before = await svc.status(sub);
  assert.ok(samePath(before.repo.root, realRepo), `before.repo.root ${before.repo.root} 应等于 ${realRepo}`);
  assert.ok(samePath(before.workspace, realSub), `before.workspace ${before.workspace} 应等于 ${realSub}`);

  const result = await svc.init(sub);
  assert.equal(result.ok, true);
  assert.equal(result.already, false);
  assert.equal(result.nested, true);
  assert.equal(result.initialCommit, false);
  assert.ok(samePath(result.status.repo.root, realSub), `result.status.repo.root ${result.status.repo.root} 应等于 ${realSub}`);
  assert.ok(samePath(result.status.workspace, realSub), `result.status.workspace ${result.status.workspace} 应等于 ${realSub}`);
  assert.ok(samePath(gitIn(sub, ['rev-parse', '--show-toplevel']), realSub), 'git 顶层目录应为子仓库');
  assert.ok(samePath(gitIn(repo, ['rev-parse', '--show-toplevel']), realRepo), 'git 顶层目录应仍为外层仓库');
  assert.equal(fs.existsSync(path.join(sub, '.git')), true);
  // 外层仓库 HEAD 不受影响
  assert.equal(gitIn(repo, ['rev-list', '--count', 'HEAD']), '1');
  // 之后 status 直接识别嵌套仓库根
  const after = await svc.status(sub);
  assert.ok(samePath(after.repo.root, realSub), `after.repo.root ${after.repo.root} 应等于 ${realSub}`);

  // 外层仓库内的空子目录 → 嵌套 init + 初始提交
  const emptySub = path.join(repo, 'empty-sub');
  fs.mkdirSync(emptySub);
  const realEmptySub = fs.realpathSync(emptySub);
  const nestedEmpty = await svc.init(emptySub);
  assert.equal(nestedEmpty.nested, true);
  assert.equal(nestedEmpty.initialCommit, true);
  assert.ok(samePath(nestedEmpty.status.repo.root, realEmptySub), `nestedEmpty.status.repo.root ${nestedEmpty.status.repo.root} 应等于 ${realEmptySub}`);
  assert.equal(gitIn(emptySub, ['rev-list', '--count', 'HEAD']), '1');
  assert.equal(gitIn(emptySub, ['log', '-1', '--format=%s']), 'Initial commit');
});

test('init maps git_unavailable, init failure and invalid workspace errors', async (t) => {
  const tmp = tempDir(t);
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);

  // git 不可用 → 424 git_unavailable
  const missing = makeSvc({gitRunner: async () => ({code: null, stdout: '', stderr: '', failure: 'not_found'})});
  await expectCode(missing.init(ws), 'git_unavailable', 424);

  // init 命令失败（非 not_found）→ 409 git_failed
  const failing = makeSvc({
    gitRunner: async (binary, args) => {
      if (args.includes('rev-parse')) return {code: 128, stdout: '', stderr: 'fatal: not a git repository', failure: ''};
      return {code: 128, stdout: '', stderr: 'fatal: cannot create .git', failure: ''};
    }
  });
  await expectCode(failing.init(ws), 'git_failed', 409);

  // 空路径 / 不存在 / 文件 → 404 workspace_not_found（不触发 git）
  const svc = makeSvc();
  await expectCode(svc.init(''), 'workspace_not_found', 404);
  await expectCode(svc.init(path.join(tmp, 'missing')), 'workspace_not_found', 404);
  const file = path.join(tmp, 'file.txt');
  fs.writeFileSync(file, 'x');
  await expectCode(svc.init(file), 'workspace_not_found', 404);
});
