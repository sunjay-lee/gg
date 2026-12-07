import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, symlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { layout } from '../scripts/project-install-layout.mjs';

// The real loader's strict check is run separately; this test targets the installer transaction.
test('project install pins local paths, never overwrites, and rolls back a failed validation', () => {
  const root = mkdtempSync(join(tmpdir(), 'team-install-'));
  const script = fileURLToPath(new URL('../scripts/install-project.mjs', import.meta.url));
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  const target = layout(root).dest;
  const install = validator => spawnSync(process.execPath, [script, root, process.execPath], {
    env: { ...process.env, AGY_BIN: validator }, encoding: 'utf8'
  });
  try {
    assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
    assert.notEqual(install('/bin/false').status, 0);
    assert.equal(existsSync(target), false);
    const first = install('/bin/true');
    assert.equal(first.status, 0, first.stderr);
    const config = readFileSync(join(target, 'mcp_config.json'), 'utf8');
    const [server] = Object.values(JSON.parse(config).mcpServers);
    assert.equal(server.command, process.execPath);
    assert.equal(server.env.AGENT_TEAM_PROJECT_ROOT, root);
    assert.equal(server.env.CODEX_BIN, process.execPath);
    assert.notEqual(install('/bin/true').status, 0);
    assert.equal(readFileSync(join(target, 'mcp_config.json'), 'utf8'), config);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const installScript = fileURLToPath(new URL('../scripts/install-project.mjs', import.meta.url));
const uninstallScript = fileURLToPath(new URL('../scripts/uninstall-project.mjs', import.meta.url));
function run(script, root) {
  return spawnSync(process.execPath, [script, root, ...(script === installScript ? [process.execPath] : [])], {
    env: { ...process.env, AGY_BIN: '/bin/true', AGENT_TEAM_CODEX_MODEL: 'test-model' }, encoding: 'utf8'
  });
}
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'team-lifecycle-'));
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  return root;
}
test('two roots have distinct stable identities; uninstall quarantines only its unchanged plugin', () => {
  const roots = [repo(), repo()];
  try {
    assert.notEqual(layout(roots[0]).name, layout(roots[1]).name);
    for (const root of roots) {
      const { dest, name, serverKey, parent } = layout(root);
      // Longest enabled tool, including the optional background tools.
      assert.equal(`mcp_${name}_${serverKey}_team_background_preview`.length, 64);
      assert.ok(`mcp_${name}_${serverKey}_team_run`.length <= 64);
      mkdirSync(join(parent, 'unrelated'), { recursive: true });
      writeFileSync(join(parent, 'unrelated', 'keep'), 'other plugin');
      writeFileSync(join(root, 'tasks.json'), 'task data');
      writeFileSync(join(root, 'login.json'), 'login data');
      assert.equal(run(installScript, root).status, 0);
      assert.equal(layout(root).name, name);
      const config = JSON.parse(readFileSync(join(dest, 'mcp_config.json')));
      assert.deepEqual(Object.keys(config.mcpServers), [serverKey]);
      assert.equal(config.mcpServers[serverKey].tools.team_run.eager, true);
      assert.equal(config.mcpServers[serverKey].env.AGENT_TEAM_CODEX_MODEL, 'test-model');
      assert.equal(JSON.parse(readFileSync(join(dest, 'plugin.json'))).name, name);
      assert.ok(existsSync(join(dest, 'rules/team-orchestrator.md')));
      const original = readFileSync(join(dest, 'mcp_config.json'), 'utf8');
      const result = run(uninstallScript, root);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(dest), false);
      const backup = readdirSync(join(root, '.agents')).find(entry => entry.startsWith('.agent-team-uninstalled-'));
      assert.equal(readFileSync(join(root, '.agents', backup, name, 'mcp_config.json'), 'utf8'), original);
      assert.equal(readFileSync(join(parent, 'unrelated', 'keep'), 'utf8'), 'other plugin');
      assert.equal(readFileSync(join(root, 'tasks.json'), 'utf8'), 'task data');
      assert.equal(readFileSync(join(root, 'login.json'), 'utf8'), 'login data');
      assert.notEqual(run(uninstallScript, root).status, 0);
    }
  } finally {
    roots.forEach(root => rmSync(root, { recursive: true, force: true }));
  }
});

test('legacy installs, symlink paths, modified/missing receipts and files fail closed', () => {
  for (const scenario of ['legacy', 'parent-link', 'root-link', 'changed', 'missing', 'binding', 'file-link', 'extra', 'nested']) {
    const root = repo();
    try {
      const { parent, dest } = layout(root);
      if (scenario === 'legacy') {
        mkdirSync(join(parent, 'agent-team'), { recursive: true });
        assert.notEqual(run(installScript, root).status, 0);
        assert.ok(existsSync(join(parent, 'agent-team')));
        continue;
      }
      if (scenario === 'parent-link') {
        mkdirSync(join(root, 'outside'));
        symlinkSync(join(root, 'outside'), join(root, '.agents'));
        assert.notEqual(run(installScript, root).status, 0);
        assert.deepEqual(readdirSync(join(root, 'outside')), []);
        continue;
      }
      if (scenario === 'root-link') {
        symlinkSync(root, join(root, 'alias'));
        assert.notEqual(run(installScript, join(root, 'alias')).status, 0);
        continue;
      }
      assert.equal(run(installScript, root).status, 0);
      const receiptFile = join(dest, '.agent-team-install-receipt.json');
      if (scenario === 'changed') writeFileSync(join(dest, 'plugin.json'), '{}');
      if (scenario === 'missing') rmSync(receiptFile);
      if (scenario === 'binding') {
        const receipt = JSON.parse(readFileSync(receiptFile));
        receipt.root = root + '-different';
        writeFileSync(receiptFile, JSON.stringify(receipt));
      }
      if (scenario === 'file-link') symlinkSync(join(root, 'login.json'), join(dest, 'unexpected'));
      if (scenario === 'extra') writeFileSync(join(dest, 'unexpected'), 'keep');
      let target = root;
      if (scenario === 'nested') {
        target = join(root, 'nested');
        mkdirSync(target);
      }
      const before = readdirSync(dest);
      assert.notEqual(run(uninstallScript, target).status, 0, scenario);
      assert.deepEqual(readdirSync(dest), before);
      assert.ok(existsSync(dest));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
