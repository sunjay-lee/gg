import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {runEngineeringFixer,confirmedDiff} from '../backend/engineering-fixer.mjs';
import {candidateStore} from '../backend/scoped-fixer.mjs';
import {activeInstructions} from '../plugin/mcp/siwc-run.mjs';
import {finishVerification} from '../backend/fixer-verifications.mjs';
import {cacheRoot} from '../backend/engineering-workspace.mjs';

test('same Fixer iterates, freezes a large change and independently builds only the final SHA',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'gg-engineering-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const root=join(dir,'repo'),stateDir=join(dir,'state');
  mkdirSync(root);mkdirSync(stateDir);
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');
  const write=(name,text)=>writeFileSync(join(root,name),text);
  write('CMakeLists.txt','cmake_minimum_required(VERSION 3.16)\nproject(sample CXX)\nadd_executable(check main.cpp)\n');
  write('main.cpp','// '+'x'.repeat(100000)+'\nint main(){return missing;}\n');
  for(let i=0;i<31;i++)write('data'+i+'.txt','before');
  write('password.txt','private');git('add','.');
  git('-c','user.name=test','-c','user.email=t@test','commit','-qm','base');
  write('main.cpp','uncommitted');
  mkdirSync(join(root,'.deps'));write('.deps/guide.md','reference');
  const job={id:randomUUID(),goal:'fix',requestedModel:'fix',requestedEffort:'high'};
  const signal=new AbortController().signal;
  const build='cmake -S . -B /build && cmake --build /build && /build/check';
  let reviewCount=0;
  const options={root,stateDir,job,registration:'fixture',signal,reviewer:{provider:'codex',model:'review',effort:'medium'},
    onCheckpoint(){},onThread(id){job.engineeringThread=id;},
    async turn({model,effort,threadId,onThread,lookup,tools}){
      const call=(name,args)=>lookup({name,arguments:JSON.stringify(args)},signal);
      const command=command=>call('run_build_or_test',{verifies:'CMake build and executable',command});
      if(model==='fix'){
        const ref=await call('read_file',{path:'.deps/guide.md',view:'worktree'});
        assert.equal(ref.lines[0][1],'reference');assert.equal(ref.source.referenceOnly,true);
        assert.ok((await call('read_file',{path:'.deps/guide.md'})).error);
        if(threadId){
          assert.equal(threadId,'same');
          assert.equal((await command('test -f /build/CMakeCache.txt')).exitCode,0);
          await call('edit_file',{path:'main.cpp',oldText:'return 0;',newText:'return 0+0;'});
          assert.equal((await command(build)).exitCode,0);
          return 'updated';
        }
        onThread('same');
        assert.equal(effort,'high');
        const failed=await command(build);
        assert.equal(failed.status,'failed',JSON.stringify(failed));
        assert.match(failed.stdout,/missing/);
        assert.ok((await call('edit_file',{path:'../other',oldText:'a',newText:'b'})).error);
        await call('edit_file',{path:'main.cpp',oldText:'return missing;',newText:'return 0;'});
        for(let i=0;i<31;i++)await call('edit_file',{path:'data'+i+'.txt',oldText:'before',newText:'a'.repeat(1900)});
        await call('create_file',{path:'test/new.txt',content:'ok'});
        const result=await command('test ! -e password.txt && touch /build/author && '+build);
        assert.equal(result.exitCode,0,JSON.stringify(result));
        return 'compiled';
      }
      reviewCount++;
      assert.ok((await call('read_file',{path:'.deps/guide.md',view:'worktree'})).error);
      assert.equal(effort,'medium');
      assert.ok(!tools.some(t=>t.name==='edit_file'));
      assert.ok((await call('edit_file',{path:'main.cpp'})).error);
      let offset=0,text='';
      while(offset!==null){
        const page=await call('read_diff',{offset});
        text+=page.text;offset=page.nextOffset;
      }
      assert.ok(text.length>48000);
      const result=await command('test ! -e /build/author && '+build);
      assert.equal(result.source.view,'candidate');assert.equal(result.source.commit,result.commit);
      assert.equal(result.exitCode,0,JSON.stringify(result));
      return JSON.stringify({verdict:'accept',summary:'verified'});
    }};
  const first=await runEngineeringFixer({...options,instructions:activeInstructions(job.goal)});
  assert.equal(first.candidate.review.verdict,'accept');
  assert.equal(first.candidate.changedFiles.length,33);
  const second=await runEngineeringFixer({...options,previous:{candidate:first.candidate},instructions:activeInstructions('update')});
  assert.equal(reviewCount,2);
  assert.notEqual(first.candidate.commit,second.candidate.commit);
  assert.equal(second.candidate.verification.commit,second.candidate.commit);
  assert.equal(second.candidate.review.verdict,'accept');
  assert.equal(readFileSync(join(root,'main.cpp'),'utf8'),'uncommitted');
  const store=await candidateStore(stateDir);
  try{
    const task=store.getTask({project:root,id:second.candidate.id});
    assert.match(await confirmedDiff(root,task),/return 0\+0/);
    assert.equal(finishVerification(store.db,first.candidate,1),false);
    const approve=c=>store.recordApproval({project:root,id:c.id,decision:'approved',checkpointCommit:c.commit});
    assert.throws(()=>approve(first.candidate));
    assert.equal(approve(second.candidate),true);
  }finally{store.close();}
  assert.ok(existsSync(join(cacheRoot(stateDir,root),job.id,'build')));
});

test('manual cache cleanup covers both locations and clears logs and preserves busy jobs and other projects',async t=>{
  const {clearProjectCache}=await import('../backend/engineering-cache.mjs');
  const base=mkdtempSync(join(tmpdir(),'gg-build-cache-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const root=base+'/repo',state=base+'/state',id=randomUUID();
  mkdirSync(root);mkdirSync(state);
  const build=join(cacheRoot(state,root),id,'build');
  mkdirSync(build,{recursive:true,mode:0o700});
  writeFileSync(join(build,'output'),'compiled');
  const lock=join(state,id+'.lock');
  writeFileSync(lock,'');
  const {withWorkspace,taskScratch}=await import('../plugin/mcp/project-scratch.mjs');
  const scratch=withWorkspace({project:root,role:'fixer',id},()=>taskScratch(root));
  const other=join(cacheRoot(state,base),id,'build'),logs=join(build,'..','logs');
  mkdirSync(other,{recursive:true});mkdirSync(logs);
  assert.deepEqual(clearProjectCache(state,root),{removed:0,skipped:1});
  assert.ok(existsSync(build)&&existsSync(scratch)&&existsSync(lock));
  rmSync(lock);
  assert.deepEqual(clearProjectCache(state,root),{removed:1,skipped:0});
  assert.ok(!existsSync(build)&&!existsSync(scratch));
  assert.ok(existsSync(other)&&!existsSync(logs));
  assert.deepEqual(clearProjectCache(state,root),{removed:0,skipped:0});
});

test('a missing diff page or a failed command cannot approve an engineering candidate',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'gg-review-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=dir+'/repo',stateDir=dir+'/state';
  mkdirSync(root);mkdirSync(stateDir);
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'});
  git('init','-q');
  writeFileSync(join(root,'a.txt'),'old');git('add','.');
  git('-c','user.name=test','-c','user.email=t@test','commit','-qm','base');
  const signal=new AbortController().signal;
  const job={id:randomUUID(),goal:'edit',writeScope:['a.txt'],requestedModel:'fix'};
  let reviews=0;
  const options={job,root,stateDir,registration:'fixture',signal,reviewer:{provider:'codex',model:'review'},onCheckpoint(){},
    async turn({model,lookup}){
      const call=(name,args)=>lookup({name,arguments:JSON.stringify(args)},signal);
      if(model==='fix'){
        assert.ok((await call('create_file',{path:'b.txt',content:'outside'})).error);
        await call('edit_file',{path:'a.txt',oldText:'old',newText:'new'});
        return 'edited';
      }
      if(++reviews>1)await call('read_diff',{});
      const failed=await call('run_build_or_test',{command:'exit 1'});
      const passed=await call('run_build_or_test',{verifies:'fixture result',command:'grep new a.txt'});
      if(reviews===3){
        assert.equal((await call('resolve_check',{failed:'old',passed:passed.log,reason:'old'})).error,'invalid_evidence');
        assert.equal((await call('resolve_check',{failed:failed.log,passed:passed.log,reason:'Equivalent content check after probe'})).resolved,failed.log);
      }
      return JSON.stringify({verdict:'accept',summary:'checked'});
    }};
  let previous;
  for(const expected of ['diff_incomplete','failed_check',undefined]){
    previous=await runEngineeringFixer({...options,previous,retryReview:previous?.candidate.commit,instructions:activeInstructions('verify')});
    assert.equal(previous.candidate.review.gap,expected);
    assert.equal(previous.candidate.review.verdict,expected?'unavailable':'accept');
  }
});
