import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { installGlobal } from '../scripts/install-global.mjs';

// Exercise the installed declarations, not the source entrypoints. The host
// envelope is synthetic here; the desktop remains the owner of that evidence.
test('installed manifest and exact hook matcher sign a native Explorer handoff', { timeout: 10000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'global-installed-flow-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'empty project'), codexHome = join(home, 'codex');
  mkdirSync(codexHome, { mode: 0o700 }); execFileSync('git',['init','-q',root]);
  const pkg = installGlobal({ home, projects: [root], codexBin: '/usr/bin/false', model: 'gpt-6-astra', codexHome, experimentalTaskPane: true });
  const load = path => JSON.parse(readFileSync(join(pkg,path), 'utf8'));
  const [serverName, spec] = Object.entries(load('mcp_config.json').mcpServers)[0];
  const fullName = `mcp_${load('plugin.json').name}_${serverName}_team_run`;
  const rules = load('hooks.json')[load('plugin.json').name].PreToolUse;
  const hook = rules.find(r => new RegExp(r.matcher).test(fullName)).hooks[0];
  const args = { role: 'explorer', title: '核对测试规则', goal: 'Read the rule.\nReport its source.', files: [], auto_route: true, toolSummary: '核对规则' };
  const proof = spawnSync('/bin/sh',['-c',hook.command],{encoding:'utf8',timeout:10000,input:JSON.stringify({
    hookEventName:'PreToolUse',workspacePaths:[root],conversationId:'desktop-fixture',toolCall:{name:fullName,args}
  })});
  assert.equal(proof.status,0,proof.stderr);
  const decision = JSON.parse(proof.stdout); assert.equal(decision.decision,'allow');
  const call = {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'team_run',arguments:{...args,...decision.overwrite}}};
  // A live MCP client keeps stdin open until its response arrives. EOF is
  // cancellation, not a request to keep an owned child running after disconnect.
  const child = spawn(spec.command, spec.args.map(s=>s.replaceAll('${PLUGIN_ROOT}',pkg)));
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let stderr = '';
  child.stderr.on('data', c => stderr += c);
  const output = createInterface({ input: child.stdout });
  let requestId = 10;
  function request(method, params) {
    const response = new Promise((resolve, reject) => {
      const onExit = code => reject(Error(`MCP exited before response (${code}): ${stderr}`));
      child.once('error', reject);
      child.once('exit', onExit);
      output.once('line', line => {
        child.off('error', reject);
        child.off('exit', onExit);
        try { resolve(JSON.parse(line)); } catch (e) { reject(e); }
      });
  });
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++requestId,method,params})+'\n');
    return response;
  }
  const manual = await request('tools/call', {name:'team_status',arguments:{}});
  assert.equal(manual.result.structuredContent.view, 'welcome');
  assert.equal(manual.result._meta, undefined);
  assert.equal(manual.result.structuredContent.id, undefined);
  const benign = await request('tools/call', {name:'team_status',arguments:{toolSummary:'打开任务面板'}});
  assert.deepEqual(benign.result, manual.result);
  const bad = await request('tools/call', {name:'team_status',arguments:{job_id:'bad',stamp:'bad'}});
  assert.ok(bad.error); assert.equal(bad.result, undefined);
  const emptyHook = spawnSync('/bin/sh',['-c',hook.command],{encoding:'utf8',timeout:10000,input:JSON.stringify({
    hookEventName:'PreToolUse',workspacePaths:[root],conversationId:'desktop-fixture',
    toolCall:{name:fullName.replace(/team_run$/, 'team_status'),args:{}}
  })});
  assert.equal(JSON.parse(emptyHook.stdout).decision,'deny');
  const resourceList = await request('resources/list', {});
  const resource = await request('resources/read', {uri:resourceList.result.resources[0].uri});
  const html = resource.result.contents[0].text;
  const sent = []; let receive;
  const parent = {postMessage:m=>sent.push(m)};
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    parent, document:{querySelector:()=>({}),documentElement:{dataset:{}}},
    window:{addEventListener:(_name,fn)=>{receive=fn;}}
  });
  assert.equal(sent[0].method,'ui/initialize');
  assert.equal(sent[0].params.protocolVersion,'2026-01-26');
  assert.deepEqual(Object.keys(sent[0].params).sort(),['appCapabilities','appInfo','protocolVersion']);
  receive({source:parent,data:{jsonrpc:'2.0',id:sent[0].id,result:{hostContext:{theme:'dark'}}}});
  assert.equal(sent[1].method,'ui/notifications/initialized');
  const message = await request(call.method,call.params);
  const data = message.result?.structuredContent;
  assert.equal(data?.agent,'gg-explorer-flash',JSON.stringify(message)); assert.equal(data.started,false);
  assert.ok(data.task.startsWith(args.goal));
  assert.ok(data.task.includes(root));
  assert.deepEqual((await request('tools/call', {name:'team_status',arguments:{}})).result, manual.result);
  mkdirSync(join(root,'ops'));
  for (const path of ['field/policy.md','ops']) {
    const missingArgs = { ...args, files: [path] };
    const signed = spawnSync('/bin/sh',['-c',hook.command],{encoding:'utf8',input:JSON.stringify({
      hookEventName:'PreToolUse', workspacePaths:[root], conversationId:'desktop-fixture', toolCall:{name:fullName,args:missingArgs}
    })});
    const missing = await request('tools/call',{name:'team_run',arguments:{...missingArgs,...JSON.parse(signed.stdout).overwrite}});
    assert.equal(missing.result.structuredContent.dispatch,'host_required');
    assert.ok(missing.result.structuredContent.task.includes(JSON.stringify([path])));
  }
  const config = JSON.parse(readFileSync(spec.args.at(-1),'utf8'));
  const presets = presetStore(root,config.stateDir);
  presets.save({preset:'Visual review',bindings:{
    explorer:{provider:'disabled'},reviewer:{provider:'disabled'},oracle:{provider:'disabled'},
    observer:{provider:'antigravity',tier:'flash'}
  }});
  writeFileSync(join(root,'board.css'),'button { display: block; }');
  writeFileSync(join(root,'phone.png'),'visual handoff fixture');
  for(const files of [['phone.png','board.css'],['phone.png']]){
    const visualArgs={...args,role:'observer',files};
    const proof=spawnSync('/bin/sh',['-c',hook.command],{encoding:'utf8',input:JSON.stringify({
      hookEventName:'PreToolUse',workspacePaths:[root],conversationId:'desktop-fixture',toolCall:{name:fullName,args:visualArgs}
    })});
    const visual=await request('tools/call',{name:'team_run',arguments:{...visualArgs,...JSON.parse(proof.stdout).overwrite}});
    assert.equal(visual.result?.structuredContent.dispatch,files.length===1?'host_required':'observer_media_required');
  }
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  assert.equal(await exited, 0, stderr);
});
