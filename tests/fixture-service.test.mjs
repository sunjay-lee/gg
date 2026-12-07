import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { startLocalService } from '../backend/local-service.mjs';
import { applyFixtureEdit } from '../backend/fixture-edit.mjs';

const exec = promisify(execFile);
const replacement = '{\n  "value": "right"\n}\n';
const checker = "import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict'; assert.equal(JSON.parse(readFileSync(new URL('./expected.json', import.meta.url))).value, 'right');\n";

// Each request ends its connection; subsequent reads are reconnects, not a
// continuation of the creating client's connection.
function rpc(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = '';
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => {
      try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
    });
  });
}

async function terminal(socketPath, id) {
  for (let i = 0; i < 200; i++) {
    const response = await rpc(socketPath, { op: 'status', id });
    assert.equal(response.ok, true);
    if (!['queued', 'running'].includes(response.result.status)) return response.result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('synthetic task did not finish');
}

for (const invalid of [false, true]) {
  test(`fixture service: ${invalid ? 'invalid structured output fails without preview' : 'trusted red to green, immutable reconnect checkpoint'}`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'gg-fixture-service-'));
    let service;
    t.after(async () => {
      try { await service?.close(); }
      finally {
        // Only the freshly allocated synthetic repository and SQLite are removed.
        await rm(root, { recursive: true, force: true });
      }
    });
    const repo = path.join(root, 'repo');
    const stateDir = path.join(root, 'state');
    await mkdir(repo);
    await mkdir(stateDir, { mode: 0o700 });
    const git = async (...args) => (await exec('git',
      ['-c', 'core.hooksPath=/dev/null', '-C', repo, ...args])).stdout;
    await git('init', '-q');
    await git('config', 'user.name', 'Synthetic');
    await git('config', 'user.email', 'synthetic@example.invalid');
    await writeFile(path.join(repo, 'expected.json'), '{"value":"wrong"}\n');
    await writeFile(path.join(repo, 'check.mjs'), checker);
    await git('add', '.');
    await git('commit', '-qm', 'synthetic baseline');
    const baseline = (await git('rev-parse', 'HEAD')).trim();
    // Synthetic staged/unstaged data must never be consumed as the baseline.
    await writeFile(path.join(repo, 'expected.json'), '{"value":"staged synthetic"}\n');
    await git('add', 'expected.json');
    await writeFile(path.join(repo, 'expected.json'), '{"value":"unstaged synthetic"}\n');
    const snapshot = async () => ({
      head: await git('rev-parse', 'HEAD'),
      index: await readFile(path.join(repo, '.git', 'index')),
      expected: await readFile(path.join(repo, 'expected.json'), 'utf8'),
      checker: await readFile(path.join(repo, 'check.mjs'), 'utf8'),
      status: await git('status', '--porcelain'),
    });
    const original = await snapshot();
    let calls = 0;
    const evidence = [];
    const diagnostics = [];
    let reportFailure;
    const failureReported = new Promise(resolve => { reportFailure = resolve; });
    service = await startLocalService({
      project: repo, stateDir,
      onDiagnostic: event => {
        diagnostics.push(event);
        if (event.code === 'execution_failed') reportFailure();
      },
      executor: async ({ candidate }) => {
        calls++;
        assert.equal(candidate.baseline, baseline);
        await assert.rejects(exec(process.execPath, ['check.mjs'], { cwd: candidate.path }),
          error => error.code === 1 && /AssertionError/.test(error.stderr));
        evidence.push('red');
        // Fixed trusted structured substitute only: no model, shell output,
        // client-provided paths, or arbitrary file edits.
        const output = invalid
          ? { expected: { value: 'wrong' }, replacement: { value: 4 } }
          : { expected: { value: 'wrong' }, replacement: { value: 'right' } };
        await applyFixtureEdit(candidate, output);
        const green = await exec(process.execPath, ['check.mjs'], { cwd: candidate.path });
        assert.equal(green.stdout, '');
        assert.equal(green.stderr, '');
        evidence.push('green');
      },
    });
    const created = await rpc(service.socketPath, {
      op: 'create', requestKey: 'synthetic-fixture', goal: 'fixed synthetic fixture repair',
    });
    assert.equal(created.ok, true);
    assert.equal(created.result.status, 'queued');
    const id = created.result.id;
    assert.equal((await terminal(service.socketPath, id)).status, invalid ? 'failed' : 'completed');
    const preview = await rpc(service.socketPath, { op: 'preview', id });
    assert.equal(calls, 1);
    if (invalid) {
      assert.deepEqual(evidence, ['red']);
      assert.deepEqual(preview, { ok: false, error: 'request rejected' });
      assert.deepEqual(await rpc(service.socketPath, { op: 'preview', id }), preview);
      // failed is persisted before asynchronous candidate cleanup finishes.
      await failureReported;
    } else {
      assert.deepEqual(evidence, ['red', 'green']);
      assert.equal(preview.ok, true);
      const { commit, diff } = preview.result;
      assert.match(commit, /^[a-f0-9]{40,64}$/);
      assert.equal(preview.result.baseline, baseline);
      assert.equal(await git('show', `${commit}:expected.json`), replacement);
      assert.equal(await git('show', `${commit}:check.mjs`), checker);
      assert.equal(await git('show', '--format=', '--name-only', commit), 'expected.json\n');
      assert.equal(await git('show', '--format=%P', '--no-patch', commit), baseline + '\n');
      assert.equal(diff, await git('diff', '--no-ext-diff', '--no-textconv',
        '--no-renames', '--binary', baseline, commit, '--'));
      assert.equal((diff.match(/^diff --git /gm) || []).length, 1);
      assert.match(diff, /a\/expected.json b\/expected.json/);
      assert.deepEqual(await rpc(service.socketPath, { op: 'preview', id }), preview);
      assert.deepEqual(diagnostics, []);
    }
    await service.close();
    assert.deepEqual(await snapshot(), original);
    assert.equal((await readFile(path.join(stateDir, 'tasks.sqlite'))).subarray(0, 16).toString(),
      'SQLite format 3\0');
    if (invalid) assert.deepEqual(diagnostics, [{ code: 'execution_failed', id }]);
  });
}
