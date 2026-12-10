import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,existsSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {activeInstructions} from '../plugin/mcp/siwc-run.mjs';
import {withWorkspace} from '../plugin/mcp/project-scratch.mjs';
import {runEngineeringDirect} from '../backend/engineering-direct.mjs';
import {hostCommand} from '../backend/host-command.mjs';
import {inspectProject} from '../backend/explorer-project.mjs';
import {projectCommand} from '../backend/project-command.mjs';
process.env.GG_HOST_COMMANDS='1';
process.env.GG_CURRENT_WORKSPACE='1';
function fixture(t){
  const base=mkdtempSync(join(tmpdir(),'gg-host-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const root=join(base,'project'),stateDir=join(base,'state');
  mkdirSync(root);mkdirSync(stateDir);
  writeFileSync(join(root,'source.py'),'print(21)\n');
  writeFileSync(join(base,'outside.txt'),'trusted fixture\n');
  return {base,root,stateDir};
}
test('native engineering task can use actual host paths, command stdin and system toolchain without relay env',async t=>{
  const {root,stateDir}=fixture(t);
  const job={id:randomUUID(),role:'fixer',project:root,requestedModel:'test'};
  const signal=new AbortController().signal;
  process.env.GG_TURN_KEY='fixture';
  const r=await withWorkspace(job,()=>runEngineeringDirect({root,stateDir,job,signal,registration:'test',instructions:activeInstructions('make CLI'),async turn({lookup}){
    const call=(name,args)=>lookup({name,arguments:JSON.stringify(args)},signal);
    await call('create_file',{path:'say',content:'#!/bin/sh\necho 42\n',executable:true});
    const start=await call('run_build_or_test',{verifies:'fixture result',interactive:true,command:'read word; test -z "$GG_TURN_KEY" && test "$word" = ready && grep trusted "$GG_PROJECT/../outside.txt" && ./say | awk "{print}"'});
    assert.equal(start.status,'running');
    const finish=await call('command_input',{text:'ready\n',eof:true});
    assert.equal(finish.exitCode,0,finish.stdout);
    assert.match(finish.stdout,/42/);
    return 'verified';
  }}));
  assert.equal(r.artifacts[0].executable,true);
  assert.ok(statSync(join(root,'say')).mode&0o100);
});
test('native investigation and Python can use the host and still record scoped inputs',async t=>{
  const {root}=fixture(t);
  const signal=new AbortController().signal;
  const result=await projectCommand(root,{command:'cat "$GG_PROJECT/../outside.txt"'},{signal});
  assert.equal(result.stdout,'trusted fixture\n');
  const python=await inspectProject(root,{name:'verify_python',arguments:JSON.stringify({files:['source.py'],code:"import os;print('ok', os.path.exists(os.environ['GG_PROJECT']))"})},signal);
  assert.equal(python.stdout,'ok True\n');
  assert.equal(python.inputs.length,1);
});
test('native process group cancellation stops a child before it writes',async t=>{
  const {root,stateDir}=fixture(t);
  const c=new AbortController();
  const child=hostCommand({root,cwd:root,build:stateDir,signal:c.signal,command:'(sleep 0.25; touch late) & echo ready; wait'});
  const done=once(child,'close');await once(child.stdout,'data');c.abort();await done;
  await new Promise(resolve=>setTimeout(resolve,350));
  assert.ok(!existsSync(join(root,'late')));
});
test('modifying the checked copy behind the file tools cannot verify a different source',async t=>{
  const {root,stateDir}=fixture(t);
  const job={id:randomUUID(),role:'fixer',project:root,requestedModel:'test'};
  const signal=new AbortController().signal;
  await assert.rejects(withWorkspace(job,()=>runEngineeringDirect({root,stateDir,job,signal,registration:'test',instructions:activeInstructions('edit'),async turn({lookup}){
    const call=(name,args)=>lookup({name,arguments:JSON.stringify(args)},signal);
    await call('edit_file',{path:'source.py',oldText:'21',newText:'42'});
    const check=await call('run_build_or_test',{command:'echo replaced > source.py'});
    assert.equal(check.status,'failed');return 'wrong';
  }})),/direct_unverified/);
  assert.equal(readFileSync(join(root,'source.py'),'utf8'),'print(21)\n');
});
test('identical rewrite and incidental caches do not enter delivery',async t=>{
  const {root,stateDir}=fixture(t),signal=new AbortController().signal;
  const job={id:randomUUID(),role:'fixer',project:root,requestedModel:'test'};
  await withWorkspace(job,()=>runEngineeringDirect({root,stateDir,job,signal,registration:'test',instructions:activeInstructions('edit'),async turn({lookup}){
    const call=(name,args)=>lookup({name,arguments:JSON.stringify(args)},signal);
    await call('edit_file',{path:'source.py',oldText:'21',newText:'42'});
    const check=await call('run_build_or_test',{verifies:'fixture result',command:'mkdir .pytest_cache; cp -p source.py tmp && mv tmp source.py && python3 source.py'});
    assert.equal(check.status,'completed');return 'checked';
  }}));
  assert.equal(readFileSync(join(root,'source.py'),'utf8'),'print(42)\n');
  assert.ok(!existsSync(join(root,'.pytest_cache')));
});
test('host environment forwards SDK settings without passing relay controls or credentials',async()=>{
  const {hostEnvironment}=await import('../backend/host-command.mjs');
  assert.deepEqual(hostEnvironment({GG_HOST_ENV_KEYS:'MY_SDK,GG_TURN_KEY,SIWC_PRIVATE,AGENT_TEAM_PROJECT_ROOT,API_TOKEN',
    GG_TURN_KEY:'private',SIWC_PRIVATE:'x',AGENT_TEAM_PROJECT_ROOT:'x',MY_SDK:'ok',API_TOKEN:'secret',HTTPS_PROXY:'proxy',OTHER:'private'}),{MY_SDK:'ok',HTTPS_PROXY:'proxy'});
});

test('live investigation starts in the Git root; selected ignored inputs are copied and versioned checks stay pinned',async t=>{
  const {root}=fixture(t);
  const {execFileSync}=await import('node:child_process');
  const git=(...args)=>execFileSync('git',args,{cwd:root});
  git('init','-q');writeFileSync(join(root,'.gitignore'),'.deps/\n');
  git('add','.');git('-c','user.name=test','-c','user.email=t@example.org','commit','-qm','init');
  mkdirSync(join(root,'.deps'));writeFileSync(join(root,'.deps','guide.md'),'historical');
  const signal=new AbortController().signal;
  const run=args=>projectCommand(root,args,{signal});
  const live=await run({command:'test "$PWD" = "$GG_PROJECT" && git rev-parse --show-toplevel'});
  assert.equal(live.sourceMode,'live');assert.equal(live.stdout.trim(),root);
  const files=['.deps/guide.md'];
  const copy=await run({files,command:'test "$PWD" != "$GG_PROJECT" && cat .deps/guide.md'});
  assert.equal(copy.stdout,'historical');assert.equal(copy.inputs.length,1);
  assert.equal((await run({files,view:'head',command:'true'})).reason,'restricted');
  assert.equal((await run({files:['missing'],command:'true'})).reason,'missing');
  const compound=await run({command:'gg_missing_binary_123; true'});
  assert.equal(compound.exitCode,0);assert.match(compound.warning,/gg_missing_binary_123/);
});
