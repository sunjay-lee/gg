import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Test-only capability: every command and write is confined to our own mkdtemp.
// No caller-supplied repository path and no production apply API.
export function maintenanceFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'gg-maintenance-'));
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  const run = (...args) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: directory, encoding: 'utf8',
    env: { ...inheritedEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null', GIT_TEMPLATE_DIR: '',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  const git = (...args) => {
    const result = run(...args);
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout.trim();
  };
  const write = (name, text) => writeFileSync(join(directory, name), text);
  const read = name => readFileSync(join(directory, name), 'utf8');
  git('init', '--template=', '-b', 'maintenance');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', 'ignored.txt\n');
  write('tracked.txt', 'base\n');
  git('add', '.');
  git('commit', '-m', 'B');
  const B = git('rev-parse', 'HEAD');
  git('switch', '-c', 'candidate');
  write('tracked.txt', 'candidate\n');
  write('ignored.txt', 'candidate-owned\n');
  git('add', 'tracked.txt');
  git('add', '-f', 'ignored.txt');
  git('commit', '-m', 'C');
  const C = git('rev-parse', 'HEAD');
  // Generate rollback independently through Git, not by resetting the branch.
  git('revert', '--no-edit', C);
  const R = git('rev-parse', 'HEAD');
  if (git('rev-parse', `${R}^`) !== C ||
      git('rev-parse', `${R}^{tree}`) !== git('rev-parse', `${B}^{tree}`)) {
    throw new Error('invalid rollback fixture');
  }
  git('switch', 'maintenance');
  const observe = () => ({
    branch: git('symbolic-ref', 'HEAD'),
    head: git('rev-parse', 'HEAD'),
  });
  const advance = (expected, target) => {
    const current = observe();
    if (current.branch !== expected.branch || current.head !== expected.head) {
      throw new Error('branch changed since observation');
    }
    if (git('status', '--porcelain=v1', '--untracked-files=all')) {
      throw new Error('dirty index/worktree');
    }
    // Maintenance-window assumption: no concurrent writer after these checks.
    // Native Git owns lock acquisition and ignored-path collision handling.
    const result = run('-c', 'core.hooksPath=/dev/null', '-c', 'merge.autoStash=false',
      'merge', '--ff-only', '--no-overwrite-ignore', target);
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  };
  return {
    B, C, R, git, write, read, observe, advance,
    exists: name => existsSync(join(directory, name)),
    installHook() {
      mkdirSync(join(directory, '.git', 'fixture-hooks'), { recursive: true });
      writeFileSync(join(directory, '.git', 'fixture-hooks', 'post-merge'),
        '#!/bin/sh\nprintf fired > .git/hook-fired\n', { mode: 0o755 });
      git('config', 'core.hooksPath', '.git/fixture-hooks');
      git('config', 'merge.autoStash', 'true');
    },
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}
