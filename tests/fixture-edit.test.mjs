import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, unlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCandidate, discardCandidate, previewCandidate } from '../backend/candidate.mjs';
import { applyFixtureEdit, MAX_FIXTURE_BYTES } from '../backend/fixture-edit.mjs';

const exec = promisify(execFile);
const request = { expected: { value: 'wrong' }, replacement: { value: 'right' } };

async function setup(t) {
  const repo = await mkdtemp(path.join(tmpdir(), 'gg-fixture-test-'));
  const git = async (...args) => (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo })).stdout;
  await git('init');
  await git('config', 'user.name', 'Synthetic');
  await git('config', 'user.email', 'synthetic@example.invalid');
  await writeFile(path.join(repo, 'expected.json'), '{"value":"wrong"}\n');
  await writeFile(path.join(repo, 'check.mjs'),
    "import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict'; assert.equal(JSON.parse(readFileSync(new URL('./expected.json', import.meta.url))).value, 'right');\n");
  await git('add', '.');
  await git('commit', '-m', 'synthetic baseline');
  await writeFile(path.join(repo, 'expected.json'), '{"value":"staged user data"}\n');
  await git('add', 'expected.json');
  await writeFile(path.join(repo, 'expected.json'), '{"value":"unstaged user data"}\n');
  const candidate = await createCandidate(repo);
  let discarded = false;
  t.after(async () => {
    if (!discarded) await discardCandidate(candidate);
    // Only this test's freshly allocated synthetic repository is removed.
    await rm(repo, { recursive: true, force: true });
  });
  return { repo, git, candidate, discard: async () => {
    await discardCandidate(candidate);
    discarded = true;
  } };
}

test('synthetic baseline red, structured edit green, one-file diff; discard preserves original HEAD/files/index', async t => {
  const { repo, git, candidate, discard } = await setup(t);
  const snapshot = async () => ({
    head: await git('rev-parse', 'HEAD'),
    file: await readFile(path.join(repo, 'expected.json'), 'utf8'),
    index: await readFile(path.join(repo, '.git', 'index')),
    status: await git('status', '--porcelain'),
  });
  const original = await snapshot();
  await assert.rejects(exec(process.execPath, ['check.mjs'], { cwd: candidate.path }), error => error.code === 1);
  assert.deepEqual(await applyFixtureEdit(candidate, request), {
    file: 'expected.json', bytes: Buffer.byteLength('{\n  "value": "right"\n}\n'),
  });
  const green = await exec(process.execPath, ['check.mjs'], { cwd: candidate.path });
  assert.equal(green.stderr, '');
  const preview = await previewCandidate(candidate);
  assert.equal((preview.diff.match(/^diff --git /gm) || []).length, 1);
  assert.match(preview.diff, /a\/expected.json b\/expected.json/);
  await discard();
  assert.deepEqual(await snapshot(), original);
});

test('strict schema, bounds and stale preconditions do not change files', async t => {
  const { candidate } = await setup(t);
  const target = path.join(candidate.path, 'expected.json');
  for (const invalid of [
    { ...request, path: '../escape' },
    { ...request, command: 'anything' },
    { ...request, operation: 'delete' },
    { ...request, replacement: { value: 'right', extra: true } },
    { ...request, replacement: { value: 'x'.repeat(4097) } },
    { ...request, expected: { value: 'stale' } },
    { ...request, replacement: { value: 4 } },
  ]) {
    const before = await readFile(target);
    await assert.rejects(applyFixtureEdit(candidate, invalid));
    assert.deepEqual(await readFile(target), before);
  }
  const large = ' '.repeat(MAX_FIXTURE_BYTES + 1);
  await writeFile(target, large);
  await assert.rejects(applyFixtureEdit(candidate, request), /too large/);
  assert.equal(await readFile(target, 'utf8'), large);
  assert.equal((await readdir(candidate.path)).some(name => name.startsWith('.fixture-edit-')), false);
});

test('symlinks, hardlinks, non-regular files and forged/discarded handles rejected', async t => {
  const { candidate, discard } = await setup(t);
  const target = path.join(candidate.path, 'expected.json');
  const other = path.join(candidate.path, 'other.json');
  await writeFile(other, '{"value":"wrong"}\n');
  const before = await readFile(other);
  await unlink(target);
  await symlink(other, target);
  await assert.rejects(applyFixtureEdit(candidate, request), /regular/);
  assert.deepEqual(await readFile(other), before);
  await unlink(target);
  await link(other, target);
  await assert.rejects(applyFixtureEdit(candidate, request), /single-link/);
  assert.deepEqual(await readFile(other), before);
  await unlink(target);
  await mkdir(target);
  await assert.rejects(applyFixtureEdit(candidate, request), /regular/);
  await assert.rejects(applyFixtureEdit({ ...candidate }, request), /Unknown/);
  await discard();
  await assert.rejects(applyFixtureEdit(candidate, request), /Unknown/);
});
