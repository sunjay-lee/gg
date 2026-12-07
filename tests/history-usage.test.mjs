import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, statSync, symlinkSync, linkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { historyUsage } from '../plugin/mcp/history-usage.mjs';

const scope = 'a'.repeat(64);
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'history-usage-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project'), stateDir = join(base, 'state');
  mkdirSync(root); mkdirSync(stateDir);
  let next = 0;
  return { root, stateDir, conversationScope: scope, add(extra = {}) {
    const id = `00000000-0000-0000-0000-${String(++next).padStart(12, '0')}`;
    const path = join(stateDir, `${id}.json`);
    writeFileSync(path, JSON.stringify({ id, project: root, conversationScope: scope, status: 'completed', ...extra }));
    return path;
  } };
}
test('counts only verified scope/root; status and logical bytes', t => {
  const f = fixture(t);
  const paths = [f.add({ status: 'running' }), f.add(), f.add({ status: 'mystery' })];
  f.add({ conversationScope: 'b'.repeat(64) });
  f.add({ project: '/foreign' });
  f.add({ conversationScope: null });
  const usage = historyUsage(f);
  assert.equal(usage.completeness, 'complete');
  assert.equal(usage.records, 3);
  assert.equal(usage.bytes, paths.reduce((n, p) => n + statSync(p).size, 0));
  for (const category of ['active', 'terminal', 'unknown']) assert.equal(usage.statuses[category].records, 1);
  assert.equal(JSON.stringify(usage).includes('foreign'), false);
});
test('malformed, symlink and hardlink records never contribute', t => {
  const f = fixture(t);
  const path = f.add();
  linkSync(path, join(f.stateDir, 'hardlink'));
  const bad = f.add(); writeFileSync(bad, '{');
  symlinkSync(bad, join(f.stateDir, '00000000-0000-0000-0000-999999999999.json'));
  const usage = historyUsage(f);
  assert.equal(usage.records, 0);
  assert.equal(usage.completeness, 'partial');
});
test('budgets include unrelated entries and foreign record reads', t => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) writeFileSync(join(f.stateDir, `unrelated-${i}`), '');
  assert.equal(historyUsage({ ...f, limits: { maxEntries: 2 } }).completeness, 'partial');
  f.add({ conversationScope: 'b'.repeat(64) });
  f.add();
  const limited = historyUsage({ ...f, limits: { maxRecordBytes: 1 } });
  assert.equal(limited.records, 0);
  assert.equal(limited.completeness, 'partial');
  assert.equal(historyUsage({ ...f, limits: { maxReadBytes: 1 } }).completeness, 'partial');
});
test('legacy absence differs from null; unavailable directories are unknown', t => {
  const f = fixture(t);
  f.add({ conversationScope: undefined });
  f.add({ conversationScope: null });
  assert.equal(historyUsage({ ...f, conversationScope: null }).records, 1);
  assert.equal(historyUsage({ ...f, stateDir: join(f.stateDir, 'missing') }).completeness, 'unknown');
  const alias = join(f.root, 'alias');
  symlinkSync(f.stateDir, alias);
  assert.equal(historyUsage({ ...f, stateDir: alias }).completeness, 'unknown');
  assert.throws(() => historyUsage({ ...f, limits: { maxEntries: Infinity } }));
});
