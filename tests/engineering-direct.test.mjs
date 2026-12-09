import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,statSync,readdirSync,existsSync,symlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {activeInstructions} from '../plugin/mcp/siwc-run.mjs';
import {withWorkspace} from '../plugin/mcp/project-scratch.mjs';
import {runEngineeringDirect} from '../backend/engineering-direct.mjs';
import {runEngineeringFixer} from '../backend/engineering-fixer.mjs';

function setup(t){
  const base=mkdtempSync(join(tmpdir(),'gg29-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const root=join(base,'work'),stateDir=join(base,'state');
  mkdirSync(root);mkdirSync(stateDir);
  const job={id:randomUUID(),role:'fixer',project:root,goal:'implement',requestedModel:'model',requestedEffort:'medium'};
  const signal=new AbortController().signal;
  const options={root,stateDir,job,signal,registration:'test',onThread:id=>job.engineeringThread=id};
  const run=turn=>withWorkspace(job,()=>runEngineeringDirect({...options,instructions:activeInstructions(job.goal),turn}));
  return {root,run,job,options,write:(name,body)=>writeFileSync(join(root,name),body)};
}
const client=({lookup,signal})=>(name,args)=>lookup({name,arguments:JSON.stringify(args)},signal);
test('direct task fixes a failing check beyond 8 KiB, verifies executable and resumes same thread',async t=>{
  const {root,run,write}=setup(t);
  write('tokenizer.py','#'+'x'.repeat(18000)+'\nprint(broken)\n');
  write('.env','hidden');
  write('remove.txt','old');
  const first=await run(async a=>{
    a.onThread('thread');const call=client(a);
    const command=command=>call('run_build_or_test',{command});
    assert.equal((await command('python3 tokenizer.py')).status,'failed');
    assert.match((await call('read_file',{path:'tokenizer.py',line:2})).lines[0][1],/broken/);
    await call('edit_file',{path:'tokenizer.py',oldText:'broken',newText:'44'});
    await call('rename_file',{path:'tokenizer.py',to:'lib/tokenizer.py'});
    await call('delete_file',{path:'remove.txt'});
    await call('create_file',{path:'run',content:'#!/bin/sh\npython3 lib/tokenizer.py\n',executable:true});
    const result=await command("test ! -e .env && ./run | grep 44 && python3 -c 'print(\"中\"*5000)'");
    assert.equal(result.exitCode,0,result.stdout);
    let offset=0,out='';
    do{const page=await call('read_log',{log:result.log,offset});out+=page.text;offset=page.nextOffset;}while(offset!==null);
    assert.equal(out,'44\n'+'中'.repeat(5000)+'\n');
    return 'done';
  });
  assert.equal(first.artifacts.length,2);
  assert.equal(execFileSync(join(root,'run'),{cwd:root,encoding:'utf8'}),'44\n');
  assert.deepEqual(readdirSync(root).sort(),['.env','.gg_team','lib','run']);
  await run(async a=>{
    assert.equal(a.threadId,'thread');
    const call=client(a);
    await call('edit_file',{path:'run',oldText:'python3',newText:'exec python3'});
    await call('run_build_or_test',{command:'./run'});
    return 'done';
  });
  assert.equal(statSync(join(root,'run')).mode&0o777,0o700);
});
test('direct Designer rejects stale checks, concurrent user edits and escaping paths',async t=>{
  const {root,run,write,job}=setup(t);
  job.role='designer';write('ui.html','old');
  symlinkSync(tmpdir(),join(root,'outside'));
  await assert.rejects(run(async a=>{
    const call=client(a);await call('run_build_or_test',{command:'true'});
    await call('edit_file',{path:'ui.html',oldText:'old',newText:'new'});return 'done';
  }),/direct_unverified/);
  await assert.rejects(run(async a=>{
    const call=client(a);
    await call('edit_file',{path:'ui.html',oldText:'old',newText:'new'});
    await call('run_build_or_test',{command:'grep new ui.html'});
    write('ui.html','user');return 'done';
  }),/direct_changed/);
  assert.equal(readFileSync(join(root,'ui.html'),'utf8'),'user');
  await assert.rejects(run(async()=>assert.fail('should not launch on conflict')),/direct_draft_conflict/);
  job.id=randomUUID();delete job.draftRetained; // 新任务单独测试符号链接，旧草稿仍与用户文件冲突。
  await assert.rejects(run(async a=>{
    const call=client(a);
    await call('create_file',{path:'outside/escape',content:'x'});
    await call('run_build_or_test',{command:'true'});return 'done';
  }),/ENOTDIR|ELOOP/);
  assert.ok(!existsSync(join(root,'outside','escape')));
});
test('Designer Git candidate automatically repairs, verifies new SHA and retries a transient transport error',async t=>{
  const {root,options,write,job}=setup(t);job.role='designer';
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');write('old.txt','base');git('add','.');
  git('-c','user.name=t','-c','user.email=t@t','commit','-qm','init');
  const commits=[];let reviews=0;
  const result=await runEngineeringFixer({...options,instructions:activeInstructions(job.goal),reviewer:{model:'review',provider:'codex'},onCheckpoint(){},
    async turn(a){
      const call=client(a);
      if(a.model==='model'){
        if(!a.threadId){
          a.onThread('thread');
          await call('rename_file',{path:'old.txt',to:'ui.sh'});
          await call('set_executable',{path:'ui.sh',executable:true});
        }else{
          assert.match(a.goal,/fix title/);
          await call('edit_file',{path:'ui.sh',oldText:'base',newText:'done'});
        }
        return 'done';
      }
      if(++reviews===1)throw Error('engineering_closed');
      commits.push(JSON.parse(a.goal).commit);
      await call('read_diff',{});
      await call('run_build_or_test',{command:'test -x ui.sh && grep done ui.sh'});
      return JSON.stringify(reviews===2?{verdict:'request_changes',summary:'fix title'}:{verdict:'accept',summary:'passed'});
    }});
  assert.equal(reviews,3);
  assert.equal(result.candidate.review.verdict,'accept');
  assert.notEqual(commits[0],commits[1]);
  assert.equal(commits[1],result.candidate.verification.commit);
  assert.equal(git('show',commits[1]+':ui.sh'),'done');
  assert.equal(git('status','--porcelain'),'');
});

test('interactive subprocess, system tools and explicit import only',async t=>{
  const {run,root}=setup(t);
  await run(async a=>{
    const call=client(a);
    const start=await call('run_build_or_test',{command:'read line; echo "$line" | awk "{print}" > /build/greeting.txt',interactive:true});
    assert.equal(start.status,'running',JSON.stringify(start));
    const finish=await call('command_input',{text:'hello\n',eof:true});
    assert.equal(finish.exitCode,0,JSON.stringify(finish));
    await call('import_file',{path:'notes/greeting.txt',source:'greeting.txt'});
    await call('run_build_or_test',{command:'grep hello notes/greeting.txt'});
    return 'done';
  });
  assert.equal(readFileSync(join(root,'notes/greeting.txt'),'utf8'),'hello\n');
});

test('local dependencies are read only, symlinked environments and outside files stay out',async t=>{
  const {run,root}=setup(t);
  mkdirSync(join(root,'node_modules/package'),{recursive:true});
  writeFileSync(join(root,'node_modules/package/index.js'),'module.exports=17');
  symlinkSync(tmpdir(),join(root,'.venv'));
  await run(async a=>{
    const call=client(a);
    await call('create_file',{path:'app.cjs',content:'console.log(require("package"))'});
    const result=await call('run_build_or_test',{command:'test ! -e /venv && ! touch /node_modules/test && node app.cjs | grep 17'});
    assert.equal(result.exitCode,0,result.stdout);
    assert.deepEqual(result.dependencies,['node_modules']);
    return 'done';
  });
});

test('an active correction stays in the original job and only the updated result is delivered',async t=>{
  const {root,options,job}=setup(t);
  const instructions=activeInstructions('first');
  let turns=0;
  await withWorkspace(job,()=>runEngineeringDirect({...options,instructions,async turn(a){
    const call=client(a);
    if(++turns===1){
      a.onThread('original');
      await call('create_file',{path:'result.txt',content:'first'});
      assert.ok(!existsSync(join(root,'result.txt')));
      instructions.amend('Use second instead');
      a.signal.throwIfAborted();
    }
    assert.equal(a.threadId,'original');
    assert.match(a.goal,/Use second instead/);
    await call('edit_file',{path:'result.txt',oldText:'first',newText:'second'});
    await call('run_build_or_test',{command:'grep second result.txt'});
    return 'second';
  }}));
  assert.equal(turns,2);
  assert.equal(readFileSync(join(root,'result.txt'),'utf8'),'second');
});

test('external request never publishes an incomplete direct delivery',async t=>{
  const {root,run,job}=setup(t);
  const result=await run(async a=>{
    await client(a)('create_file',{path:'incomplete',content:'partial'});
    job.accessRequest={operation:'usb_inventory',path:'/sys/bus/usb/devices',reason:'list'};
    return 'waiting';
  });
  assert.ok(result.resolutionRequired);
  assert.ok(!existsSync(join(root,'incomplete')));
});
for(const role of ['fixer','designer'])test(role+' retains an unverified edit, deletion and executable and delivers on recheck',async t=>{
  const {job,root,write,run}=setup(t);
  job.role=role;write('before','old');write('obsolete','delete');
  const draft=join(root,'.gg_team',role,job.id,'draft');
  await assert.rejects(run(async a=>{
    const call=client(a);a.onThread('thread');
    await call('edit_file',{path:'before',oldText:'old',newText:'fixed'});
    await call('delete_file',{path:'obsolete'});
    await call('create_file',{path:'check',content:'#!/bin/sh\ngrep fixed before\n',executable:true});
    await call('run_build_or_test',{command:'exit 1'});
    await call('run_build_or_test',{command:'ls'});
    return 'done';
  }),/direct_unverified_draft/);
  assert.ok(existsSync(draft));assert.equal(readFileSync(join(root,'before'),'utf8'),'old');
  assert.ok(existsSync(join(root,'obsolete')));assert.ok(!existsSync(join(root,'check')));
  const r=await run(async a=>{
    assert.equal(a.threadId,'thread');
    const call=client(a);
    const failed=await call('run_build_or_test',{command:'command -v missing_tool_gg'});
    const passed=await call('run_build_or_test',{command:'test ! -e obsolete && ./check'});
    assert.equal(passed.status,'completed');
    assert.equal((await call('resolve_check',{failed:failed.log,passed:passed.log,reason:'Used the local check instead'})).resolved,failed.log);
    return 'rechecked';
  });
  assert.equal(JSON.parse(r.answer).verificationStatus,'passed');
  assert.ok(!existsSync(draft));assert.ok(!existsSync(join(root,'obsolete')));
  assert.equal(execFileSync(join(root,'check'),{cwd:root,encoding:'utf8'}),'fixed\n');
});
test('explicit draft holds even after a passed check and manual cache cleanup removes it',async t=>{
  const {root,job,run,options}=setup(t);
  const out=await run(async a=>{
    const call=client(a);
    await call('create_file',{path:'result',content:'test'});
    await call('run_build_or_test',{command:'test -f result'});
    await call('keep_draft',{});return 'draft';
  });
  assert.ok(out.resolutionRequired&&job.draftRetained);
  assert.ok(!existsSync(join(root,'result')));
  const draft=join(root,'.gg_team',job.role,job.id,'draft');
  assert.ok(existsSync(draft));
  const {clearProjectCache}=await import('../backend/engineering-cache.mjs');
  clearProjectCache(options.stateDir,root);
  assert.ok(!existsSync(draft));
  await assert.rejects(run(async()=>assert.fail('missing draft must not trigger fresh delivery')),/direct_draft_missing/);
});
for(const role of ['designer','fixer'])test('supervisor holds '+role+' draft across checks until explicit delivery',async t=>{
  const {job,root,run,write}=setup(t);
  job.role=role;job.holdDraft=true;write('label','old');
  const verify=async a=>{
    const call=client(a);
    assert.equal((await call('run_build_or_test',{command:'grep updated label'})).exitCode,0);
    return 'checked';
  };
  const first=await run(async a=>{
    await client(a)('edit_file',{path:'label',oldText:'old',newText:'updated'});
    return verify(a);
  });
  assert.equal(first.resolutionRequired,true);
  assert.ok(job.draftRetained);
  assert.equal((await run(verify)).resolutionRequired,true);
  assert.equal(readFileSync(join(root,'label'),'utf8'),'old');
  job.holdDraft=false;
  assert.equal((await run(verify)).artifacts.length,1);
  assert.equal(readFileSync(join(root,'label'),'utf8'),'updated');
});
for(const role of ['fixer','designer'])test(role+' distinguishes original, edited and restored files from confirmed writeback',async t=>{
  const {root,run,write,job}=setup(t);
  job.role=role;job.holdDraft=true;
  write('balance','32.40');write('remove','old');
  const first=await run(async a=>{
    const call=client(a);
    assert.equal(JSON.parse(a.goal).source.view,'original_copy');
    assert.equal((await call('read_file',{path:'balance'})).source.view,'original_copy');
    const before=await call('run_build_or_test',{command:'cat balance'});
    await call('edit_file',{path:'balance',oldText:'32.40',newText:'27.60',executable:true});
    const previous=await call('read_log',{log:before.log});
    assert.deepEqual(previous.source,before.source);
    assert.equal(previous.source.view,'original_copy');
    await call('delete_file',{path:'remove'});
    const original=await call('read_file',{path:'balance',view:'original'});
    assert.equal(original.source.view,'original');assert.equal(original.lines[0][1],'32.40');
    assert.equal((await call('read_file',{path:'remove',view:'original'})).lines[0][1],'old');
    const copy=await call('read_file',{path:'balance'});
    assert.equal(copy.source.view,'draft');assert.equal(copy.lines[0][1],'27.60');
    const check=await call('run_build_or_test',{command:'grep 27.60 balance'});
    assert.deepEqual(copy.source,check.source);
    return 'checked';
  });
  assert.equal(first.deliveryEvidence.state,'draft');assert.equal(first.deliveryEvidence.verified,true);
  assert.equal(readFileSync(join(root,'balance'),'utf8'),'32.40');
  job.holdDraft=false;
  const end=await run(async a=>{
    const call=client(a);
    assert.equal(JSON.parse(a.goal).source.view,'draft');
    assert.equal((await call('read_file',{path:'balance',view:'original'})).lines[0][1],'32.40');
    assert.equal((await call('read_file',{path:'balance',view:'work'})).lines[0][1],'27.60');
    await call('run_build_or_test',{command:'grep 27.60 balance && test ! -e remove'});return 'checked again';
  });
  assert.equal(end.deliveryEvidence.state,'written');assert.equal(end.deliveryEvidence.writebackChecked,true);
  assert.equal(end.deliveryEvidence.source.view,'draft');
  assert.equal(readFileSync(join(root,'balance'),'utf8'),'27.60');
  assert.equal(existsSync(join(root,'remove')),false);
});
test('original reads reject missing, external and concurrently changed sources',async t=>{
  const {run,write}=setup(t);write('x','baseline');
  await run(async a=>{
    const call=client(a),read=path=>call('read_file',{path,view:'original'});
    await call('create_file',{path:'new',content:'draft'});
    assert.equal((await read('new')).error,'not_in_original');
    assert.equal((await read('../x')).error,'not_in_original');
    write('x','concurrent');
    assert.equal((await read('x')).error,'original_changed');
    assert.equal((await call('read_file',{path:'x'})).lines[0][1],'baseline');
    await call('keep_draft',{});return 'conflict';
  });
});

test('checking the initial copy without edits never confirms writeback',async t=>{
  const {run,write}=setup(t);
  write('x','ok');
  const result=await run(async a=>{
    await client(a)('run_build_or_test',{command:'grep ok x'});
    return 'checked';
  });
  assert.equal(result.deliveryEvidence.source.view,'original_copy');
  assert.equal(result.deliveryEvidence.verified,true);
  assert.equal(result.deliveryEvidence.state,'not_written');
  assert.equal(result.deliveryEvidence.writebackChecked,undefined);
});
