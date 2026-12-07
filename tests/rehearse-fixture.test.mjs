import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { rehearse } from '../backend/rehearse.mjs';

const exec = promisify(execFile);

test('opt-in wrong fixture fails but reverts; default remains generic', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'gg-rehearse-fixture-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', repo, ...args,
  ])).stdout;
  await git('init', '-q');
  await git('config', 'user.name', 'Synthetic');
  await git('config', 'user.email', 'synthetic@example.invalid');
  await writeFile(`${repo}/expected.json`, '{"value":"baseline"}\n');
  await git('add', '.');
  await git('commit', '-qm', 'baseline');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(`${repo}/expected.json`, '{"value":"wrong"}\n');
  await git('commit', '-qam', 'wrong candidate');
  const checkpointCommit = (await git('rev-parse', 'HEAD')).trim();
  const id = '12345678-1234-4234-8234-123456789abc';
  await git('update-ref', `refs/gg/candidate-checkpoints/${id}`, checkpointCommit);
  const store = { getTask: () => ({
    project: repo, id, status: 'completed',
    checkpoint_commit: checkpointCommit, checkpoint_baseline: baseline,
  }) };
  const args = { store, repository: repo, id, checkpointCommit };
  const refs = await git('show-ref');
  const result = await rehearse({ ...args, verifySyntheticFixture: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.fixtureVerification, {
    head: checkpointCommit, result: 'failed', reason: 'Expected exactly {"value":"right"}',
  });
  assert.match(result.revertCommit, /^[0-9a-f]{40,64}$/);
  assert.notEqual(result.revertCommit, checkpointCommit);
  assert.equal(result.baselineTree, (await git('rev-parse', `${baseline}^{tree}`)).trim());
  assert.equal(result.restoredTree, result.baselineTree);
  assert.equal(result.originalRetained, true);
  const generic = await rehearse(args);
  assert.equal(generic.ok, true);
  assert.equal(Object.hasOwn(generic, 'fixtureVerification'), false);
  assert.equal(await git('show-ref'), refs);
  assert.equal((await git('rev-parse', 'HEAD')).trim(), checkpointCommit);
  assert.equal(await git('status', '--porcelain'), '');
  await assert.rejects(rehearse({ ...args, verifySyntheticFixture: () => {} }), /boolean/);
  t.diagnostic(`wrong fixture failed at ${checkpointCommit}; reverted ${result.revertCommit}; restored tree ${result.restoredTree}; default generic rehearsal unchanged`);
});
