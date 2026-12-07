import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { issueDispatch } from '../backend/dispatch-binding.mjs';
import { routeBoundDispatch } from '../backend/route-bound-dispatch.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';

// Synthetic hook inputs, real scoped team_run server. A native handoff is not
// a launched native session. Never contact a provider in this test.
test('interleaved bound dispatches reach the correct project file and preset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bound-run-'));
  try {
    const roots = ['A', 'B'].map(p => join(dir, p));
    const ledger = join(dir, 'ledger'), state = join(dir, 'state');
    mkdirSync(ledger, { mode: 0o700 });
    const toolName = 'mcp_agent-team_global_team_run';
    const cfg = { roots, ledger, key: randomBytes(32), toolName };
    for (const root of roots) mkdirSync(root);
    const tokens = roots.map((root, i) => {
      writeFileSync(join(root, `fixture-${i}.txt`), `Public synthetic input ${i}`);
      const tier = i ? 'pro' : 'flash';
      const bindings = Object.fromEntries(['explorer','oracle','reviewer'].map(role =>
        [role, {provider:'antigravity', tier}]));
      presetStore(root, state).save({preset:`demo-${i}`, bindings});
      const args = {goal:'Compare the supplied sample.', role:'explorer', auto_route:true, files:[`fixture-${i}.txt`]};
      return { ...args, stamp:issueDispatch(cfg, {workspacePaths:[root], toolName, args}) };
    });
    for (const i of [1, 0]) {
      const p = routeBoundDispatch(cfg, {toolName,args:tokens[i]}, (root, params) => {
        const req = {id:1,jsonrpc:'2.0',method:'tools/call',params};
        return spawnSync(process.execPath,[fileURLToPath(new URL('../plugin/mcp/server.mjs',import.meta.url))],{
          input:JSON.stringify(req)+'\n',encoding:'utf8',timeout:5000,
          env:{...process.env,AGENT_TEAM_PROJECT_ROOT:root,AGENT_TEAM_STATE_DIR:state,CODEX_BIN:'/bin/false'}
        });
      });
      assert.equal(p.status,0,p.stderr);
      const r = JSON.parse(p.stdout).result;
      assert.notEqual(r.isError,true,JSON.stringify(r.content));
      assert.equal(r.structuredContent.project,roots[i]);
      assert.equal(r.structuredContent.agent,`gg-explorer-${i ? 'pro' : 'flash'}`);
      assert.equal(r.structuredContent.started,false);
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
