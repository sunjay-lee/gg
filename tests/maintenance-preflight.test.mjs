import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { preflightMaintenance } from '../backend/maintenance-preflight.mjs';

function fixture(t) {
  const project = realpathSync(mkdtempSync(path.join(tmpdir(), 'maintenance-preflight-')));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' });
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', ...args], { cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--template=', '-b', 'main');
  writeFileSync(path.join(project, 'file'), 'base\n');
  git('add', '.'); git('commit', '-m', 'base');
  const expectedOld = git('rev-parse', 'HEAD');
  writeFileSync(path.join(project, 'file'), 'candidate\n');
  git('commit', '-am', 'candidate');
  const targetCommit = git('rev-parse', 'HEAD');
  git('reset', '--hard', expectedOld);
  const input = { project, expectedCommonGitDir: realpathSync(path.join(project, '.git')),
    expectedWorktreeGitDir: realpathSync(path.join(project, '.git')),
    expectedBranchRef: 'refs/heads/main', expectedOld, targetCommit };
  return { project, git, input };
}

test('clean identity succeeds without changing index, HEAD or refs; ignored paths are deferred', async t => {
  const f = fixture(t);
  mkdirSync(path.join(f.project, '.git/info'), { recursive: true });
  writeFileSync(path.join(f.project, '.git/info/exclude'), 'ignored\n');
  writeFileSync(path.join(f.project, 'ignored'), 'keep\n');
  const index = readFileSync(path.join(f.project, '.git/index'));
  const refs = f.git('show-ref');
  const result = await preflightMaintenance(f.input);
  assert.equal(result.ok, true);
  assert.match(result.notice, /not execution permission/);
  assert.deepEqual(readFileSync(path.join(f.project, '.git/index')), index);
  assert.equal(f.git('show-ref'), refs);
  assert.equal(f.git('rev-parse', 'HEAD'), f.input.expectedOld);
});

test('inherited Git redirection is discarded in an isolated process', t => {
  const target = fixture(t);
  const external = fixture(t);
  const index = readFileSync(path.join(external.project, '.git/index'));
  const refs = external.git('show-ref');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { preflightMaintenance } from ${JSON.stringify(new URL('../backend/maintenance-preflight.mjs', import.meta.url).href)};
    const result = await preflightMaintenance(${JSON.stringify(target.input)});
    if (!result.ok) process.exit(2);
  `], { encoding: 'utf8', env: { ...process.env,
    GIT_DIR: external.input.expectedCommonGitDir, GIT_WORK_TREE: external.project,
    GIT_COMMON_DIR: external.input.expectedCommonGitDir,
    GIT_INDEX_FILE: path.join(external.project, 'redirected-index'),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.sparseCheckout', GIT_CONFIG_VALUE_0: 'true',
  } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(readFileSync(path.join(external.project, '.git/index')), index);
  assert.equal(external.git('show-ref'), refs);
  assert.equal(external.git('status', '--porcelain=v1'), '');
});

for (const scenario of ['dirty', 'staged', 'untracked', 'sparse', 'assume', 'skip',
  'submodule', 'lock', 'ref-lock', 'operation', 'branch', 'old', 'parent', 'identity', 'short']) {
  test(`reject ${scenario}`, async t => {
    const f = fixture(t);
    const file = path.join(f.project, 'file');
    switch (scenario) {
      case 'dirty': writeFileSync(file, 'dirty'); break;
      case 'staged': writeFileSync(file, 'dirty'); f.git('add', 'file'); break;
      case 'untracked': writeFileSync(path.join(f.project, 'extra'), 'extra'); break;
      case 'sparse': f.git('config', 'core.sparseCheckout', 'true'); break;
      case 'assume': f.git('update-index', '--assume-unchanged', 'file'); break;
      case 'skip': f.git('update-index', '--skip-worktree', 'file'); break;
      case 'submodule': f.git('update-index', '--add', '--cacheinfo', `160000,${f.input.expectedOld},sub`); break;
      case 'lock': writeFileSync(path.join(f.project, '.git/index.lock'), 'external'); break;
      case 'ref-lock': writeFileSync(path.join(f.project, '.git/refs/heads/main.lock'), 'external'); break;
      case 'operation': mkdirSync(path.join(f.project, '.git/rebase-merge')); break;
      case 'branch': f.git('switch', '-c', 'other'); break;
      case 'old': f.input.expectedOld = f.input.targetCommit; break;
      case 'parent': f.input.targetCommit = f.input.expectedOld; break;
      case 'identity': f.input.expectedCommonGitDir = f.project; break;
      case 'short': f.input.expectedOld = f.input.expectedOld.slice(0, 12); break;
    }
    const index = readFileSync(path.join(f.project, '.git/index'));
    await assert.rejects(preflightMaintenance(f.input));
    assert.deepEqual(readFileSync(path.join(f.project, '.git/index')), index);
    if (scenario === 'lock') assert.equal(readFileSync(path.join(f.project, '.git/index.lock'), 'utf8'), 'external');
  });
}

test('linked worktree identity distinguishes common and worktree Git directories', async t => {
  const f = fixture(t);
  const linked = path.join(f.project, 'linked');
  f.git('worktree', 'add', '-b', 'linked', linked, f.input.expectedOld);
  const worktreeGitDir = realpathSync(f.git('-C', linked, 'rev-parse', '--absolute-git-dir'));
  const input = { ...f.input, project: realpathSync(linked), expectedWorktreeGitDir: worktreeGitDir,
    expectedBranchRef: 'refs/heads/linked' };
  assert.equal((await preflightMaintenance(input)).ok, true);
  await assert.rejects(preflightMaintenance({ ...input, expectedWorktreeGitDir: f.input.expectedCommonGitDir }));
});
