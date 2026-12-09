import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,symlinkSync,existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID,createHash } from 'node:crypto';
import { installGlobal,globalLayout } from '../scripts/install-global.mjs';
import { spawnSync } from 'node:child_process';
import { workspaceIssue,workspaceKind } from '../backend/workspace-policy.mjs';
import { rememberPendingTeamSessionStart } from '../backend/pending-team-config.mjs';
import { issueConversationToolDispatch, consumeConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';
import { projectPaths } from '../backend/explorer-project.mjs';
import { runDirectWork } from '../backend/direct-work.mjs';
import { withWorkspaceLock } from '../backend/workspace-lock.mjs';

function setup(t) {
  const create = () => mkdtempSync(join(tmpdir(),'gg-work-test-'));
  const a=create(),b=create(),internal=create(),stateDir=join(internal,'jobs');
  mkdirSync(stateDir,{mode:0o700});
  t.after(()=>{ for(const dir of [a,b,internal])rmSync(dir,{recursive:true,force:true}); });
  process.env.GG_CURRENT_WORKSPACE='1';
  t.after(()=>delete process.env.GG_CURRENT_WORKSPACE);
  return {a,b,internal,stateDir};
}
test('host enrollment binds an unlisted directory and rejects cross-folder dispatch and replay',t=>{
  const {a,b,internal,stateDir}=setup(t);
  const key=Buffer.alloc(32,5), config={stateDir,key,projects:[],currentWorkspace:true};
  for(const root of [a,b])assert.equal(workspaceIssue(root,stateDir),null);
  for(const root of [internal,homedir(),'/','/tmp','/etc'])assert.ok(workspaceIssue(root,stateDir));
  const ledger=join(internal,'ledger');mkdirSync(ledger,{mode:0o700});
  const gate={...config,roots:[],ledger,toolNames:Object.fromEntries(['team_run','team_continue','team_status'].map(t=>[t,'mcp_demo_'+t]))};
  const conversationId=randomUUID(), context={workspacePaths:[a],conversationId,toolName:gate.toolNames.team_run,args:{role:'explorer',goal:'check'}};
  assert.throws(()=>issueConversationToolDispatch(gate,context));
  rememberPendingTeamSessionStart(config,context);
  const stamp=issueConversationToolDispatch(gate,context);
  const call={...context,args:{...context.args,stamp}};
  assert.throws(()=>consumeConversationToolDispatch(gate,{...call,workspacePaths:[b]}));
  assert.equal(consumeConversationToolDispatch(gate,call).root,a);
  assert.throws(()=>consumeConversationToolDispatch(gate,call));
  const writer = {...context,args:{role:'fixer',goal:'revise',replace_files:['a.csv']}};
  const ticket = issueConversationToolDispatch(gate,writer);
  assert.throws(()=>consumeConversationToolDispatch(gate,{...writer,args:{...writer.args,replace_files:['b.csv'],stamp:ticket}}));
  assert.equal(consumeConversationToolDispatch(gate,{...writer,args:{...writer.args,stamp:ticket}}).root,a);
  for (const args of [{role:'explorer'},{replace_files:['../a']},{replace_files:Array(10).fill('a')}]) {
    assert.throws(()=>issueConversationToolDispatch(gate,{...writer,args:{...writer.args,...args}}));
  }
});
test('ordinary folder and Git subfolder discovery retain the opened boundary',async t=>{
  const {a,b}=setup(t);
  writeFileSync(join(a,'local.txt'),'A'); mkdirSync(join(a,'vendor'));writeFileSync(join(a,'vendor','omit'),'x');
  symlinkSync(b,join(a,'external'));writeFileSync(join(a,'.secret'),'x');
  assert.equal(workspaceKind(a),'plain_dir');
  assert.deepEqual((await projectPaths(a)).paths,['local.txt']);
  execFileSync('git',['init','-q',a]);
  const sub=join(a,'child');mkdirSync(sub);writeFileSync(join(sub,'local.txt'),'B');
  assert.equal(workspaceKind(a),'git_root');assert.equal(workspaceKind(sub),'git_subdir');
  assert.deepEqual((await projectPaths(sub)).paths,['local.txt']);
});
test('overlapping plugin writes conflict while sibling writes can run',async t=>{
  const {a}=setup(t);const sub=join(a,'one'),other=join(a,'two');mkdirSync(sub);mkdirSync(other);
  await withWorkspaceLock(sub,async()=>{
    await assert.rejects(withWorkspaceLock(a,async()=>{}),/workspace_busy/);
    await withWorkspaceLock(other,async()=>{});
  });
  await withWorkspaceLock(a,async()=>assert.rejects(withWorkspaceLock(sub,async()=>{}),/workspace_busy/));
});
test('approved Python runs offline and publishes only the script and authorized new CSV',async t=>{
  const {a,stateDir}=setup(t);
  writeFileSync(join(a,'a.csv'),'7');writeFileSync(join(a,'b.csv'),'5');
  const plan={inputs:['a.csv','b.csv'],outputs:['total.csv'],deliverScript:true,script:'sum.py',code:[
    'import pathlib, socket','p=pathlib.Path','assert not p("/home").exists() and not p(".git").exists()',
    'assert not socket.if_nameindex() or all(name=="lo" for index,name in socket.if_nameindex())',
    'p("total.csv").write_text(str(sum(int(p(n).read_text()) for n in ["a.csv","b.csv"])))','print("checked")'].join('\n')};
  const launch=(code,mode='approve')=>{
    const ac=new AbortController();
    if(mode==='cancel')ac.abort();
    const replaceFiles=['replace','changed'].includes(mode)?['sum.py','total.csv']:[];
    return runDirectWork({root:a,stateDir,turn:1,goal:'total',replaceFiles,model:'fixture',signal:ac.signal,
      controller:{run:async()=>{
        if(mode==='changed')writeFileSync(join(a,'total.csv'),'external');
        return {status:'completed',answer:JSON.stringify({...plan,code})};
      }},notify:()=>{}});
  };
  await assert.rejects(launch(plan.code,'cancel'),{name:'AbortError'});
  await assert.rejects(launch('raise Exception()'),/direct_execution_failed/);
  assert.ok(!existsSync(join(a,'sum.py')));
  const result=await launch(plan.code);
  const receipt=JSON.parse(result.answer);
  assert.deepEqual(receipt.delivered,['sum.py','total.csv']);
  assert.deepEqual(result.artifacts.map(a=>a.path),receipt.delivered);
  assert.equal(readFileSync(join(a,'sum.py'),'utf8'),plan.code);
  assert.equal(receipt.exitCode,0);assert.equal(readFileSync(join(a,'total.csv'),'utf8'),'12');
  await assert.rejects(launch(plan.code,'changed'),/direct_changed/);
  assert.equal(readFileSync(join(a,'total.csv'),'utf8'),'external');
  await assert.rejects(launch(plan.code),/direct_exists/);
  await launch(plan.code,'replace');
  assert.equal(readFileSync(join(a,'total.csv'),'utf8'),'12');
  execFileSync('git',['init','-q',a]); await assert.rejects(launch(plan.code),/direct_exists/);
  rmSync(join(a,'.git'),{recursive:true});

  assert.equal(readFileSync(join(a,'a.csv'),'utf8'),'7');assert.ok(!existsSync(join(a,'.git')));
});

test('result-only delivery runs a private script and receipts list only the requested output', async t => {
  const {a} = setup(t);
  const plan = {
    inputs:[], script:'estimate.py', deliverScript:false, outputs:['估值.csv'],
    code:'from pathlib import Path\nPath("估值.csv").write_text(str(4 * 17 + 11 * 73))'
  };
  const launch = () => runDirectWork({
    root:a, goal:'只交付估值.csv', model:'fixture', signal:new AbortController().signal,
    controller:{run:async () => ({status:'completed', answer:JSON.stringify(plan)})}, notify:()=>{}
  });
  const result = await launch();
  assert.deepEqual(readdirSync(a), ['估值.csv']);
  assert.equal(readFileSync(join(a,'估值.csv'),'utf8'), '871');
  assert.deepEqual(JSON.parse(result.answer).delivered, ['估值.csv']);
  assert.deepEqual(result.artifacts, [{path:'估值.csv',sha256:createHash('sha256').update('871').digest('hex')}]);

  writeFileSync(join(a,'estimate.py'), 'existing workspace file');
  plan.outputs = [];
  plan.code = 'print(871)';
  const check = await launch();
  assert.equal(JSON.parse(check.answer).stdout.trim(), '871');
  assert.deepEqual(check.artifacts, []);
  assert.equal(readFileSync(join(a,'estimate.py'),'utf8'), 'existing workspace file');

  plan.deliverScript = 'false';
  await assert.rejects(launch(), /direct_invalid/);
});

test('policy command validates the destination and recovers from a deleted registered project', t=>{
  const {a:home,b:root}=setup(t);
  installGlobal({home,projects:[],pluginAccount:true,experimentalTeamHistory:true});
  const policy=mode=>spawnSync(process.execPath,['scripts/workspace-policy.mjs',mode],{env:{...process.env,HOME:home},encoding:'utf8'});
  assert.notEqual(policy('allowlist').status,0);
  assert.equal(policy('status').stdout.trim(),'current');
  execFileSync('git',['init','-q',root]);
  const path=join(globalLayout(home).privateDir,'config.json');
  const config=JSON.parse(readFileSync(path));config.projects=[root];writeFileSync(path,JSON.stringify(config));
  assert.equal(policy('allowlist').status,0);
  rmSync(root,{recursive:true});
  assert.notEqual(policy('status').status,0);
  assert.equal(policy('current').status,0);
  assert.notEqual(policy('allowlist').status,0);
  assert.equal(policy('status').stdout.trim(),'current');
});
test('failed Git detection cannot enable plain-directory writes',t=>{
  const {a}=setup(t);
  writeFileSync(join(a,'.git'),'gitdir: /missing-directory');
  assert.throws(()=>workspaceKind(a),/Git/);
});

test('direct Node and shell plans export only declared results',async t=>{
  const {a,stateDir}=setup(t);
  writeFileSync(join(a,'value'),'7');
  for(const [script,code] of [
    ['check.mjs',"import fs from 'node:fs'; fs.writeFileSync('node-out',fs.readFileSync('value'));"],
    ['check.sh','cat value > sh-out']]){
    const output=script.endsWith('.sh')?'sh-out':'node-out';
    const plan={inputs:['value'],outputs:[output],script,code,deliverScript:false};
    const result=await runDirectWork({root:a,stateDir,model:'fixture',goal:'copy',signal:new AbortController().signal,
      controller:{run:async()=>({status:'completed',answer:JSON.stringify(plan)})},notify:()=>{}});
    assert.equal(JSON.parse(result.answer).exitCode,0);
    assert.equal(readFileSync(join(a,output),'utf8'),'7');
    assert.equal(existsSync(join(a,script)),false);
  }
});

test('plain writer resumes a failed draft with a read-only dependency and preserves the published file until success',async t=>{
  const {withWorkspace}=await import('../plugin/mcp/project-scratch.mjs');
  const {a:root}=setup(t);
  const job={project:root,role:'fixer',id:randomUUID()};
  const original='#'.repeat(700)+'\nold';
  writeFileSync(join(root,'app.py'),original);writeFileSync(join(root,'expected.txt'),'second');
  let attempt;
  const launch=(retry)=>withWorkspace(job,()=>runDirectWork({
    root,model:'fixture',goal:'repair',replaceFiles:['app.py'],previousAttempt:retry?attempt:undefined,
    signal:new AbortController().signal,notify:()=>{},onAttempt:value=>{attempt=value;},
    controller:{run:async(_model,input)=>{
      const context=JSON.parse(input.slice(input.lastIndexOf('\n')+1));
      assert.equal(context.samples.find(row=>row[0]==='app.py')[1],original);
      const draft=context.previousAttempt;
      if(retry){assert.deepEqual(draft.files,['build.py','app.py']);assert.match(draft.diagnostic,/missing second/);}
      const code=retry?[
        'from pathlib import Path', 'p=Path("app.py")',
        'assert p.read_text().endswith("old")',
        'first=Path('+JSON.stringify(draft.directory+'/app.py')+').read_text()',
        'assert first=="first"', 'p.write_text(first+" "+Path("expected.txt").read_text())',
      ].join('\n'):'from pathlib import Path\nPath("app.py").write_text("first")\nprint("missing second")\nraise SystemExit(1)';
      return {status:'completed',answer:JSON.stringify({inputs:['app.py','expected.txt'],script:'build.py',code,outputs:['app.py'],deliverScript:false})};
    }}
  }));
  await assert.rejects(launch(false),/direct_execution_failed/);
  assert.equal(readFileSync(join(root,'app.py'),'utf8'),original);
  await launch(true);
  assert.equal(readFileSync(join(root,'app.py'),'utf8'),'first second');
  assert.equal(readFileSync(join(root,'expected.txt'),'utf8'),'second');
});

test('direct follow-up keeps the complete current goal within the encoded inference budget',async t=>{
  const {a:root}=setup(t);
  const previousGoal='旧要求𠮷'.repeat(3800),goal='复核"最终值"'.repeat(2000);
  const controller={async run(model,input){
    assert.ok(Buffer.byteLength(input)<=65536);
    const payload=JSON.parse(input.slice(input.indexOf('\n')+1));
    assert.equal(payload.goal,goal);
    assert.equal(payload.previousGoalTruncated,true);
    assert.ok(payload.previousGoal && previousGoal.startsWith(payload.previousGoal));
    assert.ok(payload.previousGoal.isWellFormed());
    return {status:'completed',answer:JSON.stringify({externalRead:{path:'/outside/data',reason:'check'}})};
  }};
  assert.ok((await runDirectWork({controller,root,goal,previousGoal,files:[]})).resolutionRequired);
  await assert.rejects(runDirectWork({controller,root,goal:'\u0001'.repeat(16000),files:[]}),{name:'Error',message:/input|budget|limit/i});
});
