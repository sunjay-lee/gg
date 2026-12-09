import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { readConfig, cleanHistoryArgs, historyReceipt, historyUri, historyToolName } from '../plugin/global/runtime.mjs';
import { installGlobal } from '../scripts/install-global.mjs';

test('real packaged SessionStart authorizes isolated config-only editors, never dispatch/history', async t => {
  const base = mkdtempSync(join(tmpdir(), 'registry-package-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home'), root = join(base, 'allowed'), outside = join(base, 'outside');
  for (const p of [home, root, outside]) mkdirSync(p, { mode: 0o700 });
  execFileSync('git', ['init', '-q', root]);
  const pkg = installGlobal({ home, projects: [root], pluginAccount: true, experimentalTeamHistory: true });
  const hooks = JSON.parse(readFileSync(join(pkg, 'hooks.json')))['agent-team-global'];
  const config = join(home, '.config/agent-team-global/config.json');
  const a = '00000000-0000-4000-8000-000000000001', b = '00000000-0000-4000-8000-000000000002';
  for (const [conversationId, workspacePaths] of [[a, [outside]], [b, []]]) {
    const hook = spawnSync('/bin/sh', ['-c', hooks.SessionStart[0].command], {
      input: JSON.stringify({ hookEventName: 'SessionStart', conversationId, workspacePaths }),
      encoding: 'utf8',
    });
    assert.equal(hook.status, 0, hook.stderr);
  }
  const child = spawn(process.execPath, [join(pkg, 'plugin/global/cli.mjs'), 'mcp', '--config', config]);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const call = rpcHarness(child);
  const begin = owner => call('tools/call', { name: 'team_preset_begin', arguments: { action: 'edit' },
    _meta: { conversationId: owner } });
  const ar = await begin(a), br = await begin(b);
  assert.ok(ar.result?._meta['gg/presetEditor'], JSON.stringify(ar));
  assert.ok(br.result?._meta['gg/presetEditor'], JSON.stringify(br));
  assert.ok((await begin('00000000-0000-4000-8000-000000000003')).error);
  assert.ok((await call('tools/call', { name: 'team_preset_begin', arguments: { action: 'edit', root: outside },
    _meta: { conversationId: a } })).error);
  assert.ok((await call('tools/call', { name: 'team_preset_begin', arguments: { action: 'edit' },
    _meta: { conversationId: a, 'host/conversationId': a } })).error);
  const editor = ar.result._meta['gg/presetEditor'];
  const bindings = Object.fromEntries(['explorer', 'reviewer', 'oracle'].map(r => [r, { provider: 'antigravity', tier: 'inherit' }]));
  const edit = { name: 'team_preset_apply', arguments: { token: editor.token, action: 'save', preset: 'Private A',
    revision: editor.revision, bindings }, _meta: { conversationId: a } };
  assert.ok((await call('tools/call', { ...edit, _meta: { conversationId: b } })).error);
  const saved = (await call('tools/call', edit)).result;
  assert.equal(saved._meta['gg/presetEditor'].active, 'Private A');
  assert.notEqual((await begin(b)).result._meta['gg/presetEditor'].active, 'Private A');
  const templateEditor = saved._meta['gg/presetEditor'];
  const template = (await call('tools/call', { name: 'team_preset_apply', arguments: {
    token: templateEditor.token, action: 'save_template', preset: 'Reusable',
    catalogRevision: saved._meta['gg/templateCatalog'].revision, bindings,
  }, _meta: { conversationId: a } })).result;
  const deleted = (await call('tools/call', { name: 'team_preset_apply', arguments: {
    token: template._meta['gg/presetEditor'].token, action: 'delete_template', preset: 'Reusable', confirm: true,
    catalogRevision: template._meta['gg/templateCatalog'].revision,
  }, _meta: { conversationId: a } })).result;
  assert.deepEqual(deleted._meta['gg/templateCatalog'].templates, saved._meta['gg/templateCatalog'].templates);
  const manual = (await call('tools/call', { name: 'team_history', arguments: {}, _meta: { conversationId: a } })).result;
  assert.equal(manual.structuredContent.view, 'welcome');
  assert.equal(manual._meta['gg/editorBinding'], undefined);
  for (const name of ['team_history', 'team_run']) {
    const hook = spawnSync('/bin/sh', ['-c', hooks.PreToolUse[0].hooks[0].command], { encoding: 'utf8',
      input: JSON.stringify({ hookEventName: 'PreToolUse', workspacePaths: [outside], conversationId: a,
        toolCall: { name: `mcp_agent-team-global_team_${name}`, args: name === 'team_history' ? {}
          : { title: 'Denied', goal: 'Denied', role: 'reviewer' } } }) });
    assert.equal(JSON.parse(hook.stdout).decision, 'deny');
  }
  const exited = new Promise(resolve => child.once('exit', resolve)); child.stdin.end();
  assert.equal(await exited, 0);
});

function rpcHarness(child) {
  const pending = new Map();
  let next = 0, stopped;
  const fail = error => {
    stopped = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  child.once('error', fail);
  child.once('exit', (code, signal) => fail(new Error(`RPC child exited: ${code ?? signal}`)));
  child.stdin.on('error', fail);
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const message = JSON.parse(line);
      pending.get(message.id)?.resolve(message);
      pending.delete(message.id);
    } catch (error) { fail(error); child.kill('SIGTERM'); }
  });
  return (method, params) => new Promise((resolve, reject) => {
    if (stopped) return reject(stopped);
    const id = ++next;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

const historyInventory = ['team_run', 'team_status', 'team_continue', 'team_history',
  'team_history_maintenance', 'team_activity_read', 'team_preset_begin', 'team_preset_apply', 'team_model_catalog_read', 'team_account_status_read',
  'team_template_begin', 'team_template_apply', 'team_pending_config', 'team_template_catalog_read'];

test('history arguments and metadata-only receipt are exact and bounded', () => {
  assert.deepEqual(cleanHistoryArgs({ toolSummary: 'Open history' }), {});
  for (const v of [null, [], { job_id: 'job' }, { toolSummary: 1 }, { stamp: 'unsigned' }])
    assert.throws(() => cleanHistoryArgs(v));
  assert.throws(() => cleanHistoryArgs({ stamp: '' }, true));
  const bundle = { rounds: [{ goal: 'Private fixture goal', answer: 'Private fixture answer' }] };
  const result = historyReceipt({ structuredContent: bundle });
  assert.deepEqual(result._meta['gg/teamHistory'], bundle);
  assert.equal(result.structuredContent, undefined);
  assert.ok(!JSON.stringify(result.content).includes('Private fixture'));
  assert.throws(() => historyReceipt({ structuredContent: { text: 'x'.repeat(262144) } }));
});

test('installed history joins real scoped router, Reviewer continuation and A/B histories', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'history-installed-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'project'), codexHome = join(home, 'codex-home');
  mkdirSync(codexHome, { mode: 0o700 });
  execFileSync('git', ['init','-q',root]);
  const mock = join(home,'codex-fixture.mjs'), bin = join(home,'codex-fixture');
  writeFileSync(mock, `
import {createInterface} from 'node:readline';
const send=v=>console.log(JSON.stringify(v));
let turns=0;
createInterface({input:process.stdin}).on('line',async line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='config/read')send({id:m.id,result:{config:{}}});
  if(m.method==='thread/start'||m.method==='thread/resume'){
   const fs=await import('node:fs');
   fs.appendFileSync(${JSON.stringify(join(home,'thread-events'))},JSON.stringify({method:m.method,params:m.params})+'\\n');
   send({id:m.id,result:{thread:{id:'fixture-thread'},model:'fixture'}});
  }
 if(m.method==='turn/start'){
  if(++turns!==1)throw Error('Duplicate semantic turn');
  send({id:m.id,result:{turn:{id:'fixture-turn'}}});
  if(m.params.input[0].text.startsWith('A-first-goal')){
   send({method:'item/agentMessage/delta',params:{itemId:'answer',delta:'Partial review'}});
   await import('node:fs/promises').then(fs=>fs.writeFile(${JSON.stringify(join(home,'partial-ready'))},'ready'));
   const fs=await import('node:fs');while(!fs.existsSync(${JSON.stringify(join(home,'release-turn'))}))await new Promise(r=>setTimeout(r,25));
  }
  setTimeout(()=>{
   send({method:'item/completed',params:{item:{id:'answer',type:'agentMessage',text:'Reply '+m.params.input[0].text.split('\\n')[0]}}});
   send({method:'turn/completed',params:{turn:{status:'completed'}}});
  },30);
 }
});`);
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  writeFileSync(bin,`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(mock)}\n`,{mode:0o700});
  const pkg = installGlobal({home,projects:[root],codexHome,codexBin:bin,model:'fixture',experimentalTeamHistory:true});
  const load = p => JSON.parse(readFileSync(join(pkg,p),'utf8'));
  const plugin = load('plugin.json').name;
  const [serverName,spec] = Object.entries(load('mcp_config.json').mcpServers)[0];
  assert.equal(spec.tools.team_history.eager,true);
  const rules = load('hooks.json')[plugin].PreToolUse;
  const child=spawn(spec.command,spec.args.map(s=>s.replaceAll('${PLUGIN_ROOT}',pkg)));
  t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM');});
  let stderr='';
  child.stderr.on('data',b=>stderr+=b);
  const call=rpcHarness(child);
  async function signed(owner,name,args) {
    owner = owner === 'A' ? '01be0ab5-ac5d-441a-91c1-5db373dc7d63' : '9da2ab42-5dcc-46a2-b788-53a1d46e69cb';
    const fullName=`mcp_${plugin}_${serverName}_${name}`;
    const command=rules.find(r=>new RegExp(r.matcher).test(fullName))?.hooks[0].command;
    assert.ok(command,fullName);
    const hook=spawn('/bin/sh',['-c',command]);let out='';
    hook.stdout.on('data',b=>out+=b);
    const exited=new Promise(r=>hook.once('exit',r));
    hook.stdin.end(JSON.stringify({hookEventName:'PreToolUse',workspacePaths:[root],conversationId:owner,
      toolCall:{name:fullName,args:{...args,toolSummary:'Synthetic history test'}}}));
    assert.equal(await exited,0);
    const proof=JSON.parse(out);assert.equal(proof.decision,'allow',out);
    return {name,arguments:{...args,...proof.overwrite},_meta:{conversationId:owner}};
  }
  const listed=(await call('tools/list',{})).result.tools;
  assert.deepEqual(listed.map(v=>v.name),historyInventory);
  assert.deepEqual(listed.find(v=>v.name==='team_account_status_read')._meta.ui.visibility,['app']);
  assert.deepEqual(listed.find(v=>v.name==='team_activity_read')._meta.ui.visibility,['app']);
  assert.deepEqual(listed.filter(v=>v._meta?.['com.google.antigravity/ui']?.entrypoints?.some(e=>e.type==='aux_pane')).map(v=>v.name),['team_history']);
  assert.ok(listed.filter(v=>!historyInventory.slice(3).includes(v.name)).every(v=>v._meta===undefined));
  const manual=(await call('tools/call',{name:'team_history',arguments:{}})).result;
  assert.equal(manual.structuredContent.view,'welcome');
  assert.equal(manual._meta['gg/presetEditor'],undefined);
  assert.equal(manual._meta['gg/editorBinding'],undefined);
  const catalog=manual._meta['gg/templateCatalog'];
  assert.deepEqual(catalog.templates.map(p=>p.id),['mixed-team']);
  assert.equal(catalog.templates[0].bindings.reviewer.model,'fixture');
  assert.ok(!JSON.stringify(catalog).includes(root));
  assert.ok((await call('tools/call',{name:'team_preset_begin',arguments:{action:'edit'}})).error);
  const opener = await signed('A','team_history',{});
  const enrollment=(await call('tools/call',opener)).result;
  assert.deepEqual(enrollment._meta['gg/editorBinding'],{status:'enrolled'});
  assert.deepEqual(enrollment._meta['gg/templateCatalog'],catalog);
  assert.ok(!JSON.stringify(enrollment.content).includes('mixed-team'));
  assert.ok(!JSON.stringify(manual.content).includes('mixed-team'));
  assert.equal(enrollment._meta['gg/presetEditor'],undefined);
  const detail=async(job,_meta=opener._meta)=> (await call('tools/call',{name:'team_activity_read',arguments:{job_id:job},_meta})).result._meta['gg/historyPage'].rows;
  const restore={name:'team_activity_read',arguments:{restore:true},_meta:opener._meta};
  assert.deepEqual((await call('tools/call',restore)).result._meta['gg/teamHistory'],enrollment._meta['gg/teamHistory']);
  assert.equal((await call('tools/call',{...restore,_meta:{conversationId:'9da2ab42-5dcc-46a2-b788-53a1d46e69cb'}})).result.structuredContent.view,'welcome');
  const begin={name:'team_preset_begin',arguments:{action:'edit'},_meta:opener._meta};
  assert.ok((await call('tools/call',{...begin,_meta:{conversationId:'9da2ab42-5dcc-46a2-b788-53a1d46e69cb'}})).error);
  assert.ok((await call('tools/call',{...begin,_meta:{'host/conversationId':opener._meta.conversationId}})).error);
  assert.ok((await call('tools/call',{...begin,arguments:{action:'edit',root,conversationId:opener._meta.conversationId}})).error);
  const editor = (await call('tools/call',begin)).result._meta['gg/presetEditor'];
  assert.equal(editor.active,'mixed-team');
  assert.ok((await call('tools/call',opener)).error);
  const mismatched=await signed('A','team_history',{});
  mismatched._meta={conversationId:'0c026853-6547-4534-8139-63c5df787575'};
  const unavailable=(await call('tools/call',mismatched)).result;
  assert.deepEqual(unavailable._meta['gg/editorBinding'],{status:'unavailable'});
  assert.ok(unavailable._meta['gg/teamHistory']);
  assert.ok((await call('tools/call',{...begin,_meta:mismatched._meta})).error);
  const apply = {name:'team_preset_apply',arguments:{token:editor.token,action:'select',preset:editor.active,revision:editor.revision},_meta:opener._meta};
  assert.ok((await call('tools/call',{...apply,_meta:{conversationId:'9da2ab42-5dcc-46a2-b788-53a1d46e69cb'}})).error);
  const rotated = (await call('tools/call',apply)).result._meta['gg/presetEditor'];
  assert.notEqual(rotated.token,editor.token);
  assert.ok((await call('tools/call',apply)).error);
  const resources=(await call('resources/list',{})).result.resources;
  assert.equal(resources[0].uri,historyUri);
  assert.ok((await call('resources/read',{uri:historyUri})).result.contents[0].text.includes('<html'));
  const firstRequest=await signed('A','team_run',{role:'reviewer',title:'History A',goal:'A-first-goal',files:[]});
  const authorized=(await call('tools/call',await signed('A','team_history',{}))).result;
  assert.deepEqual(authorized._meta['gg/templateCatalog'],catalog);
  assert.equal(authorized._meta['gg/presetEditor'],undefined);
  const lease=authorized._meta['gg/activityLease'];
  assert.equal(typeof lease,'string');
  const running=call('tools/call',firstRequest);
  const fs=await import('node:fs');
  try {
    const deadline=Date.now()+4000;
    while(!fs.existsSync(join(home,'partial-ready')) && Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
    assert.ok(fs.existsSync(join(home,'partial-ready')));
    const input={name:'team_activity_read',arguments:{lease}};
    assert.ok((await call('tools/call',{...input,_meta:{conversationId:'9da2ab42-5dcc-46a2-b788-53a1d46e69cb'}})).error);
    const polled=(await call('tools/call',{...input,_meta:firstRequest._meta})).result;
    assert.equal(polled._meta['gg/editorBinding'],undefined);
    const partial=polled._meta['gg/teamHistory'].tasks[0];
    assert.equal(partial.status,'running');
    assert.deepEqual(partial.turns,[]);
    assert.equal((await detail(partial.id)).at(-1).text,'Partial review');
    const sibling=(await call('tools/call',await signed('A','team_run',{
      role:'reviewer',title:'Independent review',goal:'Sibling review',files:[],
    }))).result.structuredContent;
    assert.equal(sibling.status,'completed');
    await new Promise(r=>setTimeout(r,1100));
    const separate=(await call('tools/call',{...input,_meta:firstRequest._meta})).result._meta['gg/teamHistory'].tasks;
    assert.equal(separate.length,2);
    assert.equal((await detail(sibling.id)).at(-1).text,'Reply Sibling review');
    assert.equal(separate.find(v=>v.id===partial.id).status,'running');
    assert.equal((await detail(partial.id)).at(-1).text,'Partial review');
  } finally {writeFileSync(join(home,'release-turn'),'go')}
  const first=(await running).result;
  assert.equal(first.structuredContent.status,'completed',JSON.stringify(first));
  assert.deepEqual(first.structuredContent.currentAssistantMessages,['Reply A-first-goal']);
  assert.equal(first._meta,undefined);
  assert.ok((await call('tools/call',firstRequest)).error);
  const id=first.structuredContent.id;
  const editRequest=begin;
  const draft=(await call('tools/call',begin)).result._meta['gg/presetEditor'];
  const nativeBindings=structuredClone(draft.presets.find(p=>p.id===draft.active).bindings);
  nativeBindings.reviewer={provider:'antigravity',tier:'inherit'};
  const saved=(await call('tools/call',{name:'team_preset_apply',arguments:{
    token:draft.token,action:'save',preset:'native-review',revision:draft.revision,bindings:nativeBindings,toolSummary:'Save conversation preset',
  },_meta:editRequest._meta})).result;
  assert.equal(saved._meta['gg/presetEditor'].active,'native-review');
  const handoff=(await call('tools/call',await signed('A','team_run',{
    role:'reviewer',title:'Native after edit',goal:'A-native-goal',files:[],
  }))).result.structuredContent;
  assert.equal(handoff.dispatch,'host_required');
  assert.equal(handoff.started,false);
  const beforeResume=readFileSync(join(home,'thread-events'),'utf8').trim().split('\n').map(JSON.parse);
  const continued=(await call('tools/call',await signed('A','team_continue',{
    job_id:id,role:'reviewer',goal:'A-second-goal',files:[],
  }))).result;
  assert.equal(continued.structuredContent.status,'completed');
  assert.deepEqual(continued.structuredContent.currentAssistantMessages,['Reply A-second-goal']);
  assert.equal(continued._meta,undefined);
  const afterResume=readFileSync(join(home,'thread-events'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(afterResume.length,beforeResume.length+1);
  assert.equal(afterResume.at(-1).method,'thread/resume');
  assert.equal(afterResume.at(-1).params.threadId,'fixture-thread');
  const historyRequest=await signed('A','team_history',{});
  const history=(await call('tools/call',historyRequest)).result;
  assert.equal(history.structuredContent,undefined);
  assert.ok(!JSON.stringify(history.content).includes('A-first-goal'));
  const bundle=history._meta['gg/teamHistory'];
  const task=bundle.tasks.find(v=>v.id===id);
  assert.deepEqual(task.turns,[]);
  assert.deepEqual((await detail(id)).map(r=>r.text),['A-first-goal','Reply A-first-goal','A-second-goal','Reply A-second-goal']);
  assert.ok((await call('tools/call',historyRequest)).error);
  const emptyB=(await call('tools/call',await signed('B','team_history',{}))).result;
  assert.deepEqual(emptyB._meta['gg/teamHistory'].tasks,[]);
  assert.ok((await call('tools/call',await signed('B','team_status',{job_id:id}))).error);
  const b=(await call('tools/call',await signed('B','team_run',{role:'reviewer',title:'History B',goal:'B-only-goal',files:[]}))).result;
  assert.equal(b.structuredContent.status,'completed');
  const historyB=(await call('tools/call',await signed('B','team_history',{}))).result._meta['gg/teamHistory'];
  assert.equal(historyB.tasks.length,1);
  assert.equal((await detail(b.structuredContent.id,{conversationId:'9da2ab42-5dcc-46a2-b788-53a1d46e69cb'}))[0].text,'B-only-goal');
  assert.ok((await call('tools/call',{name:'team_activity_read',arguments:{job_id:b.structuredContent.id},_meta:opener._meta})).error);
  const againAMeta=(await call('tools/call',await signed('A','team_history',{}))).result._meta;
  const againA=againAMeta['gg/teamHistory'];
  const installedConfig=readConfig(spec.args.at(-1));
  assert.ok(!readFileSync(join(installedConfig.stateDir,'pane-replay-v1.json'),'utf8').includes('templateCatalog'));
  assert.ok(!readFileSync(join(installedConfig.stateDir,'pane-replay-v1.json'),'utf8').includes('editorBinding'));
  assert.equal(againA.tasks.length,2);assert.ok(againA.tasks.some(task=>task.id===id));
  assert.ok(!JSON.stringify(againA).includes('B-only-goal'));
  for (const [owner,expected] of [['01be0ab5-ac5d-441a-91c1-5db373dc7d63',againA],['9da2ab42-5dcc-46a2-b788-53a1d46e69cb',historyB],['01be0ab5-ac5d-441a-91c1-5db373dc7d63',againA]]) {
    const reopened=(await call('tools/call',{name:'team_history',arguments:{},_meta:{conversationId:owner}})).result;
    assert.deepEqual(reopened._meta['gg/teamHistory'],expected);
    assert.equal(reopened._meta['gg/editorBinding'],undefined);
    if(expected===againA)assert.equal(reopened._meta['gg/activityLease'],againAMeta['gg/activityLease']);
  }
  assert.deepEqual((await call('tools/call',{name:'team_history',arguments:{toolSummary:'Open'}})).result,manual);
  const maintain = args => call('tools/call',{name:'team_history_maintenance',arguments:args,_meta:opener._meta});
  const scan=(await maintain({action:'global'})).result._meta['gg/historyMaintenance'];
  assert.equal(scan.count,0);
  const plan=(await maintain({action:'preview'})).result._meta['gg/historyMaintenance'];
  assert.equal(plan.count,2);
  const cleaned=(await maintain({action:'confirm',confirm:true,token:plan.token})).result._meta['gg/historyMaintenance'];
  assert.equal(cleaned.removed,2);
  const fresh=(await call('tools/call',await signed('A','team_history',{}))).result._meta['gg/teamHistory'];
  assert.equal(fresh.preset,againA.preset);
  assert.deepEqual(fresh.tasks,[]);
  assert.ok((await call('tools/call',await signed('A','team_status',{job_id:id}))).error);
  const resumedB=(await call('tools/call',await signed('B','team_continue',{
    job_id:b.structuredContent.id,role:'reviewer',goal:'Continue B after A cleanup',files:[]
  }))).result.structuredContent;
  assert.equal(resumedB.status,'completed');assert.equal(resumedB.id,b.structuredContent.id);
  const exited=new Promise(r=>child.once('exit',r));child.stdin.end();assert.equal(await exited,0,stderr);
  // A new MCP process has no live leases. Reopening is an empty host call,
  // not a new dispatch, a prompt, or a read through the old process.
  const restarted=spawn(spec.command,spec.args.map(s=>s.replaceAll('${PLUGIN_ROOT}',pkg)));
  const replies=createInterface({input:restarted.stdout});
  t.after(()=>{if(restarted.exitCode===null)restarted.kill('SIGTERM')});
  for(const [i,owner,expected] of [
    [1,'01be0ab5-ac5d-441a-91c1-5db373dc7d63',fresh],
    [2,'9da2ab42-5dcc-46a2-b788-53a1d46e69cb',historyB],
    [3,'0c026853-6547-4534-8139-63c5df787575',null],
  ]){
    const reply=new Promise(r=>replies.once('line',line=>r(JSON.parse(line))));
    restarted.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i,method:'tools/call',params:{
      name:'team_history',arguments:{},_meta:{conversationId:owner}}})+'\n');
    const {result}=await reply;
    assert.equal(result._meta?.['gg/editorBinding'],undefined);
    if(expected)assert.deepEqual(result._meta['gg/teamHistory'],expected);
    else assert.equal(result.structuredContent.view,'welcome');
    const denied=new Promise(r=>replies.once('line',line=>r(JSON.parse(line))));
    restarted.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i+100,method:'tools/call',params:{
      name:'team_preset_begin',arguments:{action:'edit'},_meta:{conversationId:owner}}})+'\n');
    assert.ok((await denied).error);
  }
  // 新进程没有轮询令牌；使用已验证的持久归属直接清理 B，再从同一面板回读。
  const coldCall=async (id,name,args,owner)=>{
    const line=new Promise(resolve=>replies.once('line',resolve));
    restarted.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',
      params:{name,arguments:args,_meta:{conversationId:owner}}})+'\n');
    return JSON.parse(await line);
  };
  const ownerB='9da2ab42-5dcc-46a2-b788-53a1d46e69cb';
  const coldPreview=(await coldCall(210,'team_history_maintenance',{action:'preview'},ownerB)).result._meta['gg/historyMaintenance'];
  assert.equal(coldPreview.count,1);
  assert.ok((await coldCall(211,'team_history_maintenance',{action:'confirm',confirm:true,token:coldPreview.token},opener._meta.conversationId)).error);
  assert.equal((await coldCall(212,'team_history_maintenance',{action:'confirm',confirm:true,token:coldPreview.token},ownerB)).result._meta['gg/historyMaintenance'].removed,1);
  assert.deepEqual((await coldCall(213,'team_history',{},ownerB)).result._meta['gg/teamHistory'].tasks,[]);
  const end=new Promise(r=>restarted.once('exit',r));restarted.stdin.end();assert.equal(await end,0);
});

test('history CLI opt-in, manual neutral, signed metadata, replay/forgery rejection', { timeout: 10000 }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'history-global-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project'), state = join(base, 'private'), pkg = join(base, 'package');
  for (const p of [root, state, pkg, join(state,'ledger'), join(state,'jobs'), join(base,'home'),
    join(pkg,'backend'), join(pkg,'plugin'), join(pkg,'plugin/global'), join(pkg,'plugin/global/ui')])
    mkdirSync(p, { mode: 0o700 });
  execFileSync('git', ['init','-q',root]);
  for (const name of ['cli','runtime','lifecycle-probe','pane-replay','live-read','durable-pane','preset-control','model-catalog','account-status']) cpSync(resolve(`plugin/global/${name}.mjs`), join(pkg,`plugin/global/${name}.mjs`));
  cpSync(resolve('backend/workspace-policy.mjs'), join(pkg,'backend/workspace-policy.mjs'));
  cpSync(resolve('backend/chatgpt-login.mjs'), join(pkg,'backend/chatgpt-login.mjs'));
  cpSync(resolve('backend/scoped-preset-editor.mjs'), join(pkg,'backend/scoped-preset-editor.mjs'));
  cpSync(resolve('backend/team-template-store.mjs'), join(pkg,'backend/team-template-store.mjs'));
  mkdirSync(join(pkg,'plugin/mcp'));
  for (const name of ['presets','roles']) cpSync(resolve(`plugin/mcp/${name}.mjs`), join(pkg,`plugin/mcp/${name}.mjs`));
  writeFileSync(join(pkg,'plugin/global/ui/team-history.html'), '<!doctype html><title>Static history fixture</title>');
  // Isolated adapter fake exercises CLI boundaries while the backend lane lands.
  // It verifies a keyed scoped token; it has no model, filesystem lookup, or job API.
  writeFileSync(join(pkg,'backend/conversation-tool-dispatch.mjs'), `
import {createHmac} from 'node:crypto';
export const sign=(c,v)=>createHmac('sha256',c.key).update(JSON.stringify(v)).digest('hex');
export function issueConversationToolDispatch(c,v){
 if(v.toolName!==c.toolNames.team_history||JSON.stringify(v.args)!=='{}')throw Error();
 return sign(c,v);
}`);
  writeFileSync(join(pkg,'backend/conversation-run-router.mjs'), `
import {sign} from './conversation-tool-dispatch.mjs';
export const defaultConversationLimit = 4, defaultPendingLimit = 4;
export class TeamCapacityError extends Error { dispatch='conversation_capacity'; }
export function createConversationRunRouter({dispatchConfig:c}){
 const used=new Set();
 return {close:async()=>{},dispatch:async v=>{
  const {stamp,...args}=v.args;
  if(used.has(stamp)||stamp!==sign(c,{...v,args}))throw Error();
  if(v.conversationId==='busy')throw new TeamCapacityError('4 个对话进程均在使用');
  if(v.conversationId!=='owner')throw Error();
  used.add(stamp);
  return {structuredContent:{rounds:[{goal:'PRIVATE_GOAL',answer:'PRIVATE_REPLY'}]}};
 }};
}`);
  const config = join(state,'config.json');
  const c = { version:1,key:randomBytes(32).toString('hex'),ledger:join(state,'ledger'),stateDir:join(state,'jobs'),
    projects:[root],codexBin:'/usr/bin/false',codexHome:join(base,'home'),model:'fixture',experimentalTeamHistory:true };
  const save = () => writeFileSync(config,JSON.stringify(c),{mode:0o600});
  save();
  assert.equal(readConfig(config).dispatchConfig.toolNames.team_history, historyToolName);
  c.experimentalTaskPane=true; save(); assert.throws(()=>readConfig(config));
  delete c.experimentalTaskPane; save();
  const cli = join(pkg,'plugin/global/cli.mjs');
  async function hook(args, owner='owner') {
    const child=spawn(process.execPath,[cli,'hook','--config',config]);
    let out='';child.stdout.on('data',b=>out+=b);
    const done=new Promise(r=>child.once('exit',r));
    child.stdin.end(JSON.stringify({hookEventName:'PreToolUse',workspacePaths:[root],conversationId:owner,
      toolCall:{name:historyToolName,args}}));
    await done;return JSON.parse(out);
  }
  const child=spawn(process.execPath,[cli,'mcp','--config',config]);
  t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM');});
  const call=rpcHarness(child);
  const listed=(await call('tools/list',{})).result.tools;
  assert.deepEqual(listed.map(v=>v.name),historyInventory);
  assert.deepEqual(listed.find(v=>v.name==='team_account_status_read')._meta.ui.visibility,['app']);
  const history=listed.find(v=>v.name==='team_history');
  const models=(await call('tools/call',{name:'team_model_catalog_read',arguments:{}})).result;
  assert.deepEqual(models._meta['gg/modelCatalog'].models,[]);
  assert.equal(models._meta['gg/modelCatalog'].status,'unavailable');
  assert.equal(models._meta['gg/defaultPreset'].bindings.reviewer.model,'fixture');
  assert.ok(!JSON.stringify(models.content).includes('fixture'));
  assert.equal(history._meta.ui.resourceUri,historyUri);
  assert.equal(history._meta['com.google.antigravity/ui'].entrypoints[0].type,'aux_pane');
  assert.ok(listed.filter(v=>!historyInventory.slice(3).includes(v.name)).every(v=>!v._meta));
  const accountReply=(await call('tools/call',{name:'team_account_status_read',arguments:{}})).result;
  assert.deepEqual(accountReply._meta['gg/accountStatus'],{account:'unknown'});
  const {accountCommands}=await import('../plugin/global/account-status.mjs');
  assert.deepEqual(accountReply._meta['gg/accountCommands'],accountCommands(c));
  assert.ok(!JSON.stringify(accountReply.content).includes(c.codexHome));
  assert.ok((await call('tools/call',{name:'team_account_status_read',arguments:{userGesture:true}})).error);
  assert.ok((await call('tools/call',{name:'team_account_login',arguments:{userGesture:true}})).error);
  assert.ok((await call('tools/call',{name:'team_account_logout',arguments:{userGesture:true}})).error);
  assert.ok((await call('tools/call',{name:'team_account_status_read',arguments:{codexBin:'/untrusted'}})).error);
  const resource=await call('resources/read',{uri:historyUri});
  assert.match(resource.result.contents[0].text,/Static history fixture/);
  assert.ok((await call('resources/read',{uri:'file:///private'})).error);
  const manual=await call('tools/call',{name:'team_history',arguments:{}});
  assert.equal(manual.result.structuredContent.view,'welcome');
  assert.equal(manual.result._meta['gg/presetEditor'],undefined);
  assert.equal(manual.result._meta['gg/templateCatalog'].templates[0].id,'mixed-team');
  assert.deepEqual((await call('tools/call',{name:'team_history',arguments:{toolSummary:'Open history'}})).result,manual.result);
  assert.equal((await hook({toolSummary:'Read history'})).decision,'allow');
  assert.equal((await hook({job_id:'foreign'})).decision,'deny');
  const proof=await hook({});
  const signed={name:'team_history',arguments:{stamp:proof.overwrite.stamp}};
  const result=(await call('tools/call',signed)).result;
  assert.deepEqual(result._meta['gg/teamHistory'],{rounds:[{goal:'PRIVATE_GOAL',answer:'PRIVATE_REPLY'}]});
  assert.equal(result.structuredContent,undefined);
  assert.ok(!JSON.stringify(result.content).includes('PRIVATE_'));
  assert.ok((await call('tools/call',signed)).error);
  for(const args of [{stamp:'forged'},{job_id:'foreign'},{stamp:proof.overwrite.stamp,extra:true}])
    assert.ok((await call('tools/call',{name:'team_history',arguments:args})).error);
  const busy=await hook({},'busy');
  const capacity=(await call('tools/call',{name:'team_history',arguments:busy.overwrite})).result;
  assert.equal(capacity.structuredContent.dispatch,'conversation_capacity');
  assert.match(capacity.content[0].text,/4 个对话/);
  const foreign=await hook({},'foreign');
  assert.ok((await call('tools/call',{name:'team_history',arguments:foreign.overwrite})).error);
  assert.deepEqual((await call('tools/call',{name:'team_history',arguments:{}})).result,manual.result);
  const exited=new Promise(r=>child.once('exit',r));child.stdin.end();assert.equal(await exited,0);
  delete c.experimentalTeamHistory;save();
  assert.equal(readConfig(config).dispatchConfig.toolNames.team_history,undefined);
  const baseline=spawn(process.execPath,[cli,'mcp','--config',config]);
  t.after(()=>{if(baseline.exitCode===null)baseline.kill('SIGTERM');});
  const baselineCall=rpcHarness(baseline);
  assert.ok((await baselineCall('tools/list',{})).result.tools.every(v=>v.name!=='team_history'&&!v._meta));
  assert.ok((await baselineCall('resources/list',{})).error);
  assert.ok((await baselineCall('tools/call',{name:'team_history',arguments:{}})).error);
  assert.ok((await baselineCall('tools/call',{name:'team_account_status_read',arguments:{}})).error);
  const baselineExited=new Promise(r=>baseline.once('exit',r));
  baseline.stdin.end();assert.equal(await baselineExited,0);
});
