import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { installGlobal, globalLayout } from '../scripts/install-global.mjs';
import { readConfig, siwcModelCatalogDto, createPluginConnect, pluginConnectTool } from '../plugin/global/runtime.mjs';
import { createPresetControl } from '../plugin/global/preset-control.mjs';
import { randomUUID } from 'node:crypto';

test('opt-in staged package isolates credentials and exposes only safe UI metadata', async () => {
  // Store deliberately rejects "opencode" ancestry; use a plugin-only fixture.
  const temp = mkdtempSync(join(tmpdir(), 'siwc-package-home-'));
  const project = mkdtempSync(join(tmpdir(), 'siwc-package-project-'));
  let child;
  try {
    const home = join(temp, 'home');
    mkdirSync(home);
    assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
    const options = { home, projects: [project], pluginAccount: true, experimentalTeamHistory: true };
    assert.throws(() => installGlobal({ ...options, codexHome: '/missing/legacy' }), /legacy Codex/);
    assert.throws(() => installGlobal({ ...options, codexBin: '/missing/legacy' }), /legacy Codex/);
    const dest = installGlobal(options);
    const configPath = join(globalLayout(home).privateDir, 'config.json');
    const config = readConfig(configPath);
    const server = JSON.parse(readFileSync(join(dest,'mcp_config.json'))).mcpServers.team;
    assert.equal(server.timeoutSeconds,-1);
    assert.equal(server.tools.team_explorer_wait.background,'always');
    assert.deepEqual(server.tools,{team_history:{eager:true},team_explorer_wait:{eager:true,background:'always'}});
    assert.equal(existsSync(join(dest,'rules/team-orchestrator.md')),false);
    assert.match(readFileSync(join(dest,'agents/gg-team.md'),'utf8'),/mainAgent: true\nsubagent: false/);
    const hooks=JSON.parse(readFileSync(join(dest,'hooks.json')))['agent-team-global'];
    assert.equal(hooks.PreInvocation,undefined);
    for(const conversationId of ['native-A','team-B','native-A']){
      const result=spawnSync('/bin/sh',['-c',hooks.SessionStart[0].command],{encoding:'utf8',
        input:JSON.stringify({hookEventName:'SessionStart',conversationId,workspacePaths:[project]})});
      assert.equal(result.status,0);assert.equal(result.stdout,'');
    }
    assert.equal(config.pluginAccount, true);
    const libraryFile = JSON.parse(readFileSync(join(config.stateDir, 'team-templates/templates.json'), 'utf8'));
    assert.equal(libraryFile.version, 2);
    const seed = libraryFile.templates;
    assert.deepEqual(Object.keys(seed).sort(), ['mixed-team','仅 Explorer','Slim 完整团队'].sort());
    assert.deepEqual(seed['mixed-team'], { base: null, agents: {
      explorer: { provider: 'antigravity', tier: 'flash' }, reviewer: { provider: 'codex', model: null },
      oracle: { provider: 'antigravity', tier: 'pro' }
    } });
    assert.deepEqual(seed['仅 Explorer'].agents.reviewer, { provider: 'disabled' });
    assert.deepEqual(seed['Slim 完整团队'].agents.fixer, seed['mixed-team'].agents.reviewer);
    assert.equal(seed['Slim 完整团队'].agents.observer.provider, 'antigravity');
    assert.equal(config.modelPolicy, 'account-catalog');
    assert.equal(statSync(config.pluginStateDir).mode & 0o777, 0o700);
    assert.equal('codexHome' in config, false);
    assert.equal('codexBin' in config, false);
    assert.equal('model' in config, false);
    assert.equal(existsSync(join(home, '.codex')), false);
    for (const path of ['backend/siwc-session-controller.mjs', 'backend/siwc-tokens.mjs',
      'backend/siwc-account-store.mjs', 'backend/siwc-control-page.mjs', 'plugin/mcp/siwc-run.mjs']) {
      assert.ok(existsSync(join(dest, path)), path);
    }
    const { createSiwcSessionController } = await import(pathToFileURL(join(dest, 'backend/siwc-session-controller.mjs')));
    const probe = createSiwcSessionController({ pluginStateDir: config.pluginStateDir, agentName: 'Agent Team' });
    assert.equal(probe.status().status, 'signed_out');
    await probe.close();
    child = spawn(process.execPath, [join(dest, 'plugin/global/cli.mjs'), 'mcp', '--config', configPath],
      { env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const tracePath=join(config.stateDir,'lifecycle-probe.jsonl');
    assert.equal(existsSync(tracePath),false);
    writeFileSync(tracePath,'',{mode:0o600,flag:'wx'});
    const hookProbe=spawnSync('/bin/sh',['-c',hooks.SessionStart[0].command],{encoding:'utf8',
      input:JSON.stringify({hookEventName:'SessionStart',workspacePaths:[project],conversationId:'probe-conversation',
        branchId:'private-branch-value',userInput:'private-goal'})});
    assert.equal(hookProbe.stdout,'');
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{
      requestId:'private-request',reason:'private-reason'}})+'\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/list' }) + '\n');
    const listed = JSON.parse((await output.next()).value).result.tools;
    const rawProbe=readFileSync(tracePath,'utf8');
    assert.doesNotMatch(rawProbe,/private-|probe-conversation/);
    const events=rawProbe.trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.map(e=>e.event),['SessionStart','cancel-notification']);
    assert.ok(events[0].identifiers.branchId && events[1].request);
    assert.deepEqual(listed.map(t => t.name), ['team_run', 'team_status', 'team_continue',
      'team_history', 'team_history_maintenance', 'team_activity_read', 'team_preset_begin', 'team_preset_apply',
      'team_model_catalog_read', 'team_account_status_read', 'team_template_begin', 'team_template_apply', 'team_pending_config', 'team_template_catalog_read', 'team_explorer_wait', 'team_explorer_cancel', 'team_account_connect_start']);
    assert.deepEqual(listed.at(-1)._meta.ui.visibility, ['app']);
    async function call(name, args = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
        params: { name, arguments: args } }) + '\n');
      const line = await output.next();
      assert.equal(line.done, false);
      const reply = JSON.parse(line.value);
      assert.equal(reply.error, undefined, line.value);
      return reply.result;
    }
    const lazyHook = hooks.PreToolUse[0];
    assert.ok(new RegExp(lazyHook.matcher).test('call_mcp_tool'));
    const lazy = (ServerName,Arguments,ToolName="team_history") => JSON.parse(spawnSync('/bin/sh',['-c',lazyHook.hooks[0].command],{
      encoding:'utf8',input:JSON.stringify({hookEventName:'PreToolUse',workspacePaths:[project],conversationId:'team-B',
        toolCall:{name:'call_mcp_tool',args:{ServerName,ToolName,Arguments}}})
    }).stdout);
    assert.deepEqual(lazy('other',{}),{decision:'allow'});
    assert.equal(lazy('agent-team-global_team',{stamp:'supplied'}).decision,'deny');
    const badRun = lazy('agent-team-global_team',{role:'explorer',title:'库存交接',objective:'核对库存'},'team_run');
    assert.equal(badRun.decision,'deny');
    assert.match(badRun.reason,/Required fields: title, goal, role/);
    assert.ok(lazy('agent-team-global_team',{role:'explorer',title:'库存交接',goal:'核对库存'},'team_run').overwrite.Arguments.stamp);
    const signedPlanning=lazy('agent-team-global_team',{for_planning:true}).overwrite.Arguments;
    assert.equal(signedPlanning.for_planning,true);
    assert.ok((await call('team_history',signedPlanning))._meta['gg/teamHistory']);
    const first = await call('team_account_status_read');
    const library = await call('team_template_catalog_read');
    assert.deepEqual(Object.keys(library._meta), ['gg/templateCatalog']);
    assert.ok(Array.isArray(library._meta['gg/templateCatalog'].templates));
    assert.deepEqual(library.content, []);
    const meta = first._meta['gg/pluginAccount'];
    assert.equal(meta.version, 1);
    assert.equal(meta.status, 'disconnected');
    assert.equal(meta.planAuthorized, false);
    assert.match(meta.controlPage, /^http:\/\/127\.0\.0\.1:\d+\/confirm\/[A-Za-z0-9_-]+$/);
    assert.equal((await call('team_account_status_read'))._meta['gg/pluginAccount'].controlPage, meta.controlPage);
    const catalog = await call('team_model_catalog_read');
    assert.equal(catalog._meta['gg/modelCatalog'].source, 'siwc');
    assert.deepEqual(catalog._meta['gg/modelCatalog'].models, []);
    assert.equal('gg/pluginAccount' in catalog._meta, false);
    assert.equal('defaultModel' in catalog._meta['gg/modelCatalog'], false);
    assert.equal('gg/accountCommands' in first._meta, false);
    // Cold pane: no SessionStart, signed history or conversation metadata.
    const native = Object.fromEntries(['explorer', 'reviewer', 'oracle'].map(id =>
      [id, { provider: 'antigravity', tier: 'inherit' }]));
    assert.ok(existsSync(join(dest, 'backend/pending-team-config.mjs')));
    assert.deepEqual((await call('team_pending_config', { action: 'status' }))._meta['gg/pendingTeam'], { pending: null });
    const staged = await call('team_pending_config', { action: 'stage', preset: 'Next chat', bindings: native, confirm: true });
    assert.deepEqual(staged.content, []);
    const pending = staged._meta['gg/pendingTeam'].pending;
    assert.equal(pending.preset, 'Next chat');
    assert.deepEqual(pending.bindings, native);
    assert.ok(pending.expiresAt > Date.now());
    assert.deepEqual((await call('team_pending_config', { action: 'status' }))._meta['gg/pendingTeam'].pending, pending);
    assert.deepEqual((await call('team_pending_config', { action: 'cancel', id: pending.id, confirm: true }))
      ._meta['gg/pendingTeam'], { pending: null });
    const manage = (await call('team_template_begin', { action: 'manage' }))._meta['gg/templateEditor'];
    const created = (await call('team_template_apply', { token: manage.token, action: 'create',
      preset: 'Cold reusable', bindings: native, catalogRevision: manage.catalog.revision, confirm: true
    }))._meta['gg/templateCatalog'];
    assert.ok(created.templates.some(p => p.id === 'Cold reusable'));
    const again = (await call('team_template_begin', { action: 'manage' }))._meta['gg/templateEditor'];
    const deleted = (await call('team_template_apply', { token: again.token, action: 'delete',
      preset: 'Cold reusable', catalogRevision: created.revision, confirm: true
    }))._meta['gg/templateCatalog'];
    assert.deepEqual(deleted.templates.map(p => p.id).sort(), Object.keys(seed).sort());
    // The same installed stdio process observes an ordinary editor save.
    const templateFile = join(config.stateDir, 'team-templates', 'templates.json');
    const external = {version:1, templates:{'只读调查':{base:'mixed-team',agents:{explorer:{provider:'antigravity',tier:'pro'}}}}};
    writeFileSync(templateFile, JSON.stringify(external, null, 2));
    const readLibrary = async () => (await call('team_template_catalog_read'))._meta;
    assert.equal((await readLibrary())['gg/templateCatalog'].templates.find(t=>t.id==='只读调查').bindings.explorer.tier,'pro');
    writeFileSync(templateFile, '{');
    assert.deepEqual(await readLibrary(), {'gg/templateCatalogError':'template_file_unavailable'});
    assert.equal(readFileSync(templateFile,'utf8'),'{');
    writeFileSync(templateFile, JSON.stringify(external));
    assert.ok((await readLibrary())['gg/templateCatalog']);
    assert.doesNotMatch(JSON.stringify(first), /auth\.openai\.com|Bearer|refresh_token/);
    const exit = new Promise(resolve => child.once('exit', resolve));
    child.stdin.end();
    assert.equal(await exit, 0);
    child = null;
    assert.equal(readFileSync(configPath, 'utf8').includes('pluginStateDir'), true);
    const original = readFileSync(configPath, 'utf8');
    for (const altered of [
      { ...JSON.parse(original), pluginStateDir: undefined },
      { ...JSON.parse(original), pluginStateDir: config.stateDir },
      { ...JSON.parse(original), codexHome: '/missing/legacy' },
      { ...JSON.parse(original), codexBin: '/missing/legacy' },
      { ...JSON.parse(original), pluginAccount: false },
      { ...JSON.parse(original), modelPolicy: 'pinned' },
    ]) {
      writeFileSync(configPath, JSON.stringify(altered));
      assert.throws(() => readConfig(configPath));
    }
    writeFileSync(configPath, original);
    chmodSync(config.pluginStateDir, 0o755);
    assert.throws(() => readConfig(configPath));
  } finally {
    child?.kill();
    // Only this test's freshly allocated fixture tree is removed.
    rmSync(temp, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('direct panel login has exact app-only arguments, bounded pending/cooldown, meta-only OAuth URL', async () => {
  assert.deepEqual(pluginConnectTool._meta.ui.visibility, ['app']);
  assert.deepEqual(pluginConnectTool.inputSchema.properties, {});
  let time = 1000, calls = 0, complete;
  const authorizationUrl = 'https://auth.openai.com/api/accounts/authorize?state=fixture-secret';
  const connect = createPluginConnect({ now: () => time, controller: {
    async connectStart(args) {
      assert.deepEqual(args, { consent: true });
      calls++;
      return { status: 'pending', authorizationUrl,
        completion: new Promise(resolve => { complete = resolve; }) };
    },
  } });
  try {
    for (const args of [undefined, null, [], { consent: true }, { toolSummary: 'connect' }]) {
      await assert.rejects(connect.start(args), /global_request_rejected/);
    }
    assert.equal(calls, 0);
    const result = await connect.start({});
    assert.deepEqual(result, { content: [], _meta: { 'gg/pluginLogin': { authorizationUrl } } });
    await assert.rejects(connect.start({}), /global_request_rejected/);
    time += 31000;
    await assert.rejects(connect.start({}), /global_request_rejected/);
    complete();
    await new Promise(resolve => setImmediate(resolve));
    await connect.start({});
    complete();
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(connect.start({}), /global_request_rejected/);
    assert.equal(calls, 2);
    connect.close();
    time += 31000;
    await assert.rejects(connect.start({}), /global_request_rejected/);
  } finally { complete?.(); connect.close(); }
});

test('direct login sanitizes failures and rejects nonofficial URLs', async () => {
  for (const controller of [
    { connectStart: async () => { throw Error('secret'); } },
    { connectStart: async () => ({ status: 'pending', authorizationUrl: 'https://evil.invalid',
      completion: Promise.resolve() }) },
  ]) {
    const connect = createPluginConnect({ controller });
    await assert.rejects(connect.start({}), error => error.message === 'global_request_rejected');
    connect.close();
  }
});

test('official SIWC model shape satisfies the actual panel validator without stale defaults', () => {
  const html = readFileSync(new URL('../plugin/global/ui/team-history.html', import.meta.url), 'utf8');
  const source = html.match(/function validateModels\(raw\)\{[^\n]+/u)?.[0];
  assert.ok(source);
  const validate = new Function(`${source}; return validateModels;`)();
  for (const models of [[], [
    { slug: 'model-one', display_name: 'Model One' },
    { slug: 'model-two', display_name: 'Model Two' },
  ]]) {
    for (const model of [undefined, null, 'missing-default', 'model-two']) {
      const raw = { status: 'ready', models };
      const dto = siwcModelCatalogDto(raw, { modelPolicy: 'account-catalog', model });
      assert.ok(validate(dto));
      assert.deepEqual(dto.models.map(m => m.id), models.map(m => m.slug));
      assert.equal(Object.hasOwn(dto, 'defaultModel'), models.some(m => m.slug === model));
      assert.deepEqual(raw.models, models);
    }
  }
});

test('SIWC preset membership uses exact controller slugs, never legacy model IDs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'siwc-presets-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  let control;
  try {
    let calls = 0;
    control = createPresetControl({ roots: [root], stateDir, model: 'legacy-model',
      modelPolicy: 'account-catalog', codexBin: '/does-not-exist',
      siwcController: { catalog: async () => {
        calls++; return { status: 'ready', models: [{ slug: 'siwc-exact', display_name: 'Exact' }] };
      } } });
    const conversationId = randomUUID(), meta = { conversationId };
    control.enroll({ root, conversationId }, meta);
    const editor = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'];
    await assert.rejects(control.apply({ token: editor.token, action: 'save_template',
      preset: 'Rejected', catalogRevision: control.catalog().revision, bindings: {
        explorer: { provider: 'antigravity', tier: 'flash' },
        reviewer: { provider: 'codex', model: 'legacy-model' },
        oracle: { provider: 'antigravity', tier: 'pro' },
      } }, meta), /preset_control_rejected/);
    assert.equal(calls, 1);
    const next = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'];
    await control.apply({ token: next.token, action: 'save_template',
      preset: 'Accepted', catalogRevision: control.catalog().revision, bindings: {
        explorer: { provider: 'antigravity', tier: 'flash' },
        reviewer: { provider: 'codex', model: 'siwc-exact' },
        oracle: { provider: 'antigravity', tier: 'pro' },
      } }, meta);
    assert.equal(calls, 2);
  } finally { control?.close(); rmSync(root, { recursive: true, force: true }); }
});
