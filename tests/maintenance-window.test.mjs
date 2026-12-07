import test from 'node:test';
import assert from 'node:assert/strict';
import { maintenanceFixture } from './helpers/maintenance-fixture.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

test('inherited GIT_* cannot redirect fixture writes or inject templates/hooks', t => {
  const external = mkdtempSync(join(tmpdir(), 'gg-external-canary-'));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  const env = { ...cleanEnv, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', LC_ALL: 'C' };
  const init = spawnSync('git', ['-c', 'core.hooksPath=/dev/null',
    'init', '--template=', '-b', 'canary', external], { env, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  writeFileSync(join(external, 'untouched.txt'), 'external worktree\n');
  mkdirSync(join(external, 'template', 'hooks'), { recursive: true });
  const hook = '#!/bin/sh\nprintf unsafe > "' + join(external, 'hook-fired') + '"\nexit 1\n';
  writeFileSync(join(external, 'template', 'hooks', 'pre-commit'), hook, { mode: 0o755 });
  writeFileSync(join(external, 'external.config'),
    `[core]\n hooksPath = ${join(external, 'template', 'hooks')}\n`);
  const snapshot = () => {
    const files = {};
    function visit(path, prefix = '') {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const name = prefix + entry.name;
        if (entry.isDirectory()) visit(join(path, entry.name), `${name}/`);
        else files[name] = readFileSync(join(path, entry.name)).toString('base64');
      }
    }
    visit(external);
    return files;
  };
  const before = snapshot();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { maintenanceFixture } from ${JSON.stringify(new URL('./helpers/maintenance-fixture.mjs', import.meta.url).href)};
    const f = maintenanceFixture();
    try {
      assert.equal(f.observe().head, f.B);
      f.advance(f.observe(), f.C);
      f.advance(f.observe(), f.R);
      assert.equal(f.git('status', '--porcelain=v1'), '');
      console.log('isolated fixture B -> C -> R completed');
    } finally { f.cleanup(); }
  `], {
    encoding: 'utf8',
    env: { ...env, GIT_DIR: join(external, '.git'), GIT_WORK_TREE: external,
      GIT_COMMON_DIR: join(external, '.git'), GIT_INDEX_FILE: join(external, 'external.index'),
      GIT_OBJECT_DIRECTORY: join(external, '.git', 'objects'),
      GIT_TEMPLATE_DIR: join(external, 'template'),
      GIT_CONFIG: join(external, 'external.config'),
      GIT_CONFIG_GLOBAL: join(external, 'external.config'),
      GIT_CONFIG_SYSTEM: join(external, 'external.config'),
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: join(external, 'template', 'hooks'),
      GIT_CONFIG_PARAMETERS: "'core.hooksPath'='invalid-external-hooks'",
    },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /isolated fixture B -> C -> R completed/);
  assert.deepEqual(snapshot(), before, 'external repository and canaries must remain byte-identical');
});

function fixture(t) {
  const f = maintenanceFixture();
  t.after(() => f.cleanup());
  return f;
}

test('maintenance window: native ff-only B → C → independent revert R preserves history', t => {
  const f = fixture(t);
  f.installHook();
  const before = f.observe();
  assert.equal(f.git('rev-list', '--parents', '-n', '1', f.C), `${f.C} ${f.B}`);
  assert.equal(f.git('rev-list', '--parents', '-n', '1', f.R), `${f.R} ${f.C}`);
  assert.equal(f.git('rev-parse', `${f.R}^{tree}`), f.git('rev-parse', `${f.B}^{tree}`));
  f.advance(before, f.C);
  assert.deepEqual(f.observe(), { branch: before.branch, head: f.C });
  assert.equal(f.read('tracked.txt'), 'candidate\n');
  assert.equal(f.read('ignored.txt'), 'candidate-owned\n');
  assert.equal(f.git('diff', '--cached', f.C), '');
  assert.equal(f.git('diff'), '');
  f.advance(f.observe(), f.R);
  assert.deepEqual(f.observe(), { branch: before.branch, head: f.R });
  assert.equal(f.read('tracked.txt'), 'base\n');
  assert.equal(f.exists('ignored.txt'), false);
  assert.equal(f.git('status', '--porcelain=v1'), '');
  assert.equal(f.git('diff', '--cached', f.B), '');
  assert.equal(f.git('rev-list', '--first-parent', 'HEAD'), `${f.R}\n${f.C}\n${f.B}`);
  assert.equal(f.exists('.git/hook-fired'), false);
  assert.equal(f.exists('.git/MERGE_AUTOSTASH'), false);
  assert.equal(f.git('stash', 'list'), '');
});

for (const staged of [false, true]) {
  test(`reject ${staged ? 'staged' : 'unstaged'} dirt without autostashing or changing it`, t => {
    const f = fixture(t);
    f.installHook();
    const before = f.observe();
    f.write('tracked.txt', 'external dirt\n');
    if (staged) f.git('add', 'tracked.txt');
    const status = f.git('status', '--porcelain=v1');
    assert.throws(() => f.advance(before, f.C), /dirty index\/worktree/);
    assert.deepEqual(f.observe(), before);
    assert.equal(f.read('tracked.txt'), 'external dirt\n');
    assert.equal(f.git('status', '--porcelain=v1'), status);
    assert.equal(f.git('stash', 'list'), '');
  });
}

test('native --no-overwrite-ignore refuses an ignored candidate-path collision', t => {
  const f = fixture(t);
  const before = f.observe();
  f.write('ignored.txt', 'external ignored content\n');
  assert.equal(f.git('status', '--porcelain=v1'), '');
  assert.throws(() => f.advance(before, f.C), /overwritten|untracked/i);
  assert.deepEqual(f.observe(), before);
  assert.equal(f.read('ignored.txt'), 'external ignored content\n');
  assert.equal(f.read('tracked.txt'), 'base\n');
  assert.equal(f.git('diff', '--cached', f.B), '');
});

test('native lock refusal preserves an existing external index.lock', t => {
  const f = fixture(t);
  const before = f.observe();
  const index = f.read('.git/index');
  f.write('.git/index.lock', 'external lock\n');
  assert.throws(() => f.advance(before, f.C), /index\.lock/);
  assert.equal(f.read('.git/index.lock'), 'external lock\n');
  assert.equal(f.read('.git/index'), index);
  assert.deepEqual(f.observe(), before);
  assert.equal(f.read('tracked.txt'), 'base\n');
});

for (const change of ['advance', 'switch']) {
  test(`reject branch ${change} after observation without undoing external changes`, t => {
    const f = fixture(t);
    const before = f.observe();
    if (change === 'advance') f.git('commit', '--allow-empty', '-m', 'external advance');
    else f.git('switch', '-c', 'external');
    const external = f.observe();
    assert.throws(() => f.advance(before, f.C), /branch changed/);
    assert.deepEqual(f.observe(), external);
    assert.equal(f.read('tracked.txt'), 'base\n');
    assert.equal(f.git('status', '--porcelain=v1'), '');
  });
}
