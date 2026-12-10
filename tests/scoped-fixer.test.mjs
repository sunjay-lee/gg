import { activeInstructions } from '../plugin/mcp/siwc-run.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { runScopedFixer } from '../backend/scoped-fixer.mjs';
import { OperationStore } from '../backend/operation-store.mjs';
import { executeMaintenance } from '../backend/maintenance-execution.mjs';
import { prepareRevert } from '../backend/prepare-revert.mjs';
import { TaskStore } from '../backend/task-store.mjs';

test('Fixer proposals are limited to committed scoped files, reworked from C1, independently reviewed and kept pending', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gg-fixer-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo'), stateDir = join(dir, 'state');
  await mkdir(root); await mkdir(stateDir, { mode: 0o700 });
  const git = async (...args) => (await promisify(execFile)('git', args, { cwd: root })).stdout;
  await git('init', '-q', '-b', 'main');
  await writeFile(join(root, 'answer.txt'), '0\n');
  await writeFile(join(root,'unchanged.txt'),'keep');
  await git('add', 'answer.txt','unchanged.txt');
  await git('-c','user.name=Test','-c','user.email=test@local.invalid','commit','-qm','baseline');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  const originalIndex = await readFile(join(root, '.git/index'));
  await writeFile(join(root, 'answer.txt'), 'private dirty user data\n');
  let turns = 0, badPath = false, badReview = false;
  const controller = { async run(model,input,opts){
    const payload = JSON.parse(input.split('\n').slice(1).join('\n'));
    assert.doesNotMatch(input,/private dirty user data/);
    assert.equal(opts.effort,model === 'fix' ? 'low' : 'high');
    let response;
    if (model === 'fix'){
      turns++;
      if (turns === 2){
        assert.equal(opts.expectedRegistrationId,'user-registration');
        assert.equal(payload.sources[0].content,'41\n');
        assert.equal(payload.review.findings[0].action,'Use 42');
      }
      response=[{path:badPath?'other.txt':'answer.txt',content:turns===1?'41\n':'42\n'}];
    }else{
      assert.equal(model,'review');
      assert.equal(opts.expectedRegistrationId,'user-registration');
      const line=payload.diff.find(([,text])=>text==='+41');
      response=line?{verdict:'request_changes',findings:[{line:line[0],problem:'Incorrect result',action:'Use 42'}]}:
        {verdict:'accept',findings:[]};
      if(badReview)response={verdict:'accept',findings:null};
    }
    return {status:'completed',answer:JSON.stringify(response),registrationId:'user-registration',reportedModel:model};
  }};
  const args = {root,stateDir,jobId:randomUUID(),model:'fix',effort:'low', files:['answer.txt','unchanged.txt'], goal:'Answer must be 42.',
    reviewer:{provider:'codex',model:'review',effort:'high'},controller};
  for (const role of ['fixer','designer']) {
    let pass = false;
    const controller = {async run(model,input) {
      const result = model === 'fix' ? {
        edits:[{path:'answer.txt',content:'42\n'}],
        verifyPython:{files:['answer.txt'],code:pass ? "v=open('answer.txt').read().strip(); print(v); assert v=='42'" : 'assert False'},
      } : {verdict:'accept',findings:[]};
      if (model === 'review') {
        const evidence = JSON.parse(input.split('\n').slice(1).join('\n')).verification;
        assert.equal(evidence.stdout,'42\n');
        assert.equal(evidence.exitCode,0);
        assert.match(evidence.code,/assert v==/);
        assert.equal(evidence.codeTruncated,false);
      }
      return {status:'completed',answer:JSON.stringify(result),registrationId:'user-registration',reportedModel:model};
    }};
    for (pass of [false,true]) {
      const check = await runScopedFixer({...args,role,jobId:randomUUID(),controller});
      assert.equal(check.candidate.verification.commit,check.candidate.commit);
      assert.equal(check.candidate.verification.exitCode,pass ? 0 : 1);
      assert.equal(check.candidate.review.verdict,pass ? 'accept' : 'request_changes');
      assert.equal(await readFile(join(root,'answer.txt'),'utf8'),'private dirty user data\n');
    }
  }
  const c1=await runScopedFixer(args);
  assert.equal(c1.candidate.review.verdict,'request_changes');
  assert.equal(JSON.parse(c1.answer).review.commit,c1.candidate.commit);
  assert.deepEqual(JSON.parse(c1.answer).changedFiles,['answer.txt']);
  const previous={siwcRegistrationId:'user-registration',model:'fix',candidate:c1.candidate};
  await assert.rejects(runScopedFixer({...args,previous,files:['other.txt']}),/scope/);
  const store=new TaskStore(join(stateDir,'fixer-candidates.sqlite')); t.after(()=>store.close());
  const approve=c=>store.recordApproval({project:root,id:c.id,decision:'approved',checkpointCommit:c.commit});
  assert.throws(()=>approve(c1.candidate),/accepted Fixer candidate/);
  badReview=true;
  const c2=await runScopedFixer({...args,previous,goal:'Repair the cited error.'});
  assert.equal(c2.candidate.review.verdict,'unavailable');
  badReview=false;
  const retry=await runScopedFixer({...args,retryReview:c2.candidate.commit,previous:{...previous,candidate:c2.candidate}});
  assert.equal(turns,2);
  assert.equal(retry.candidate.commit,c2.candidate.commit);
  assert.equal(retry.candidate.review.verdict,'accept');
  for(const [version,text] of [[c1,'41\n'],[c2,'42\n']]){
    const c=version.candidate;
    assert.equal(await git('show',c.commit+':answer.txt'),text);
    assert.equal((await git('rev-parse',c.commit+'^')).trim(),baseline);
    assert.equal((await git('rev-parse','refs/gg/candidate-checkpoints/'+c.id)).trim(),c.commit);
    assert.equal(store.getTask({project:root,id:c.id}).approval,'pending');
  }
  // 三轮真实候选提交配合确定性模型，验证后续生成和复核都能读取中间要求。
  let version=0;
  const prompts=[];
  const cumulative={...args,jobId:randomUUID(),controller:{async run(model,input){
    prompts.push(JSON.parse(input.slice(input.indexOf('\n')+1)));
    const answer=model==='fix'?[{path:'answer.txt',content:String(++version)}]:{verdict:'accept',findings:[]};
    return {status:'completed',answer:JSON.stringify(answer),registrationId:'user-registration',reportedModel:model};
  }}};
  let lastCandidate;
  for(const goal of ['first requirement','second requirement','third requirement']){
    const turn=await runScopedFixer({...cumulative,goal,previous:lastCandidate&&{...previous,candidate:lastCandidate}});
    lastCandidate=turn.candidate;
  }
  assert.match(prompts[4].originalGoal,/first requirement[\s\S]*second requirement/);
  assert.equal(prompts[4].goal,'third requirement');
  assert.match(prompts[5].goal,/first requirement[\s\S]*second requirement[\s\S]*third requirement/);
  badReview=true;
  const missedReview=await runScopedFixer({...args,jobId:cumulative.jobId,previous:{...previous,candidate:lastCandidate}});
  assert.equal(missedReview.candidate.review.verdict,'unavailable');
  badReview=false;
  const changed=await runScopedFixer({...cumulative,goal:'Use the revised requirement',previous:{...previous,candidate:missedReview.candidate}});
  assert.equal(prompts.at(-2).goal,'Use the revised requirement');
  assert.match(prompts.at(-1).goal,/Use the revised requirement/);
  assert.notEqual(changed.candidate.commit,missedReview.candidate.commit);
  assert.equal(changed.candidate.review.verdict,'accept');
  const instructions=activeInstructions('Use old requirement');
  const correctedFixer=await runScopedFixer({...args,goal:'Use old requirement',jobId:randomUUID(),instructions,
    controller:{ async run(model,input){
      if(model==='fix'&&!input.includes('use new requirement')){
        instructions.amend('use new requirement');
        return {status:'completed',answer:'obsolete invalid edit',registrationId:'user-registration'};
      }
      assert.match(input,/use new requirement/);
      return {status:'completed',answer:JSON.stringify(model==='fix'?[{path:'answer.txt',content:'corrected'}]:
        {verdict:'accept',findings:[]}),registrationId:'user-registration',reportedModel:model};
    }}});
  assert.equal(correctedFixer.candidate.review.verdict,'accept');
  assert.equal(await git('show',correctedFixer.candidate.commit+':answer.txt'),'corrected');
  badPath=true;
  await assert.rejects(runScopedFixer({...args,jobId:randomUUID()}),/Invalid proposed edit/);
  assert.equal(await readFile(join(root,'answer.txt'),'utf8'),'private dirty user data\n');
  assert.deepEqual(await readFile(join(root,'.git/index')),originalIndex);
  assert.equal((await git('rev-parse','HEAD')).trim(),baseline);
  // 独立从两个 SHA 读取并执行同一数值约束，验证后才批准 C2。
  const check=async commit=>Number((await git('show',commit+':answer.txt')).trim())===42;
  assert.equal(await check(c1.candidate.commit),false);
  assert.equal(await check(c2.candidate.commit),true);
  assert.throws(()=>approve(c1.candidate),/accepted Fixer candidate/);
  assert.equal(approve(c2.candidate),true);
  await writeFile(join(root,'answer.txt'),'0\n');
  const operations=new OperationStore(join(stateDir,'operations.sqlite'));t.after(()=>operations.close());
  const commonGitDir=(await git('rev-parse','--path-format=absolute','--git-common-dir')).trim();
  const request={requestKey:'apply',action:'apply',taskId:c2.candidate.id,project:root,commonGitDir,
    worktreeGitDir:commonGitDir,branch:'refs/heads/main',expectedOld:baseline,targetOid:c2.candidate.commit};
  const maintain=request=>executeMaintenance({taskStore:store,operationStore:operations,request,confirmExecution:async()=>true});
  assert.equal((await maintain(request)).phase,'succeeded');
  assert.equal(await readFile(join(root,'answer.txt'),'utf8'),'42\n');
  // 第二个候选也改 answer.txt。第一次合入后，旧候选不能覆盖当前 HEAD。
  const stale = correctedFixer.candidate;
  await assert.rejects(maintain({...request,requestKey:'stale',taskId:stale.id,targetOid:stale.commit}),/HEAD\/branch identity mismatch/);
  assert.equal(await readFile(join(root,'answer.txt'),'utf8'),'42\n');
  const replay = await runScopedFixer({...args,jobId:store.db.prepare('SELECT job FROM fixer_reviews WHERE task=?').get(stale.id).job,
    previous:{...previous,candidate:stale},goal:'Keep the existing answer and add a units label.',
    controller:{async run(model,input){
      const payload=JSON.parse(input.slice(input.indexOf('\n')+1));
      if(model==='fix'){
        assert.equal(payload.sources[0].content,'42\n');
        assert.match(payload.concurrentChange,/\+42/);
        assert.match(payload.previousChange,/\+corrected/);
      } else assert.match(payload.concurrentChange,/\+42/);
      return {status:'completed',answer:JSON.stringify(model==='fix'?[{path:'answer.txt',content:'42 units\n'}]:{verdict:'accept',findings:[]}),registrationId:'user-registration',reportedModel:model};
    }}});
  assert.equal(replay.candidate.baseline,c2.candidate.commit);
  assert.equal(await git('show',replay.candidate.commit+':answer.txt'),'42 units\n');
  assert.throws(()=>approve(stale),/accepted Fixer candidate/);
  await prepareRevert({taskStore:store,project:root,taskId:c2.candidate.id,baseline,candidateCommit:c2.candidate.commit});
  const revert=(await git('rev-parse','refs/gg/revert-checkpoints/'+c2.candidate.id)).trim();
  assert.equal((await maintain({...request,action:'revert',requestKey:'revert',expectedOld:c2.candidate.commit,targetOid:revert})).phase,'succeeded');
  assert.equal(await readFile(join(root,'answer.txt'),'utf8'),'0\n');
  assert.equal((await git('rev-list','--first-parent','HEAD')).trim(),[revert,c2.candidate.commit,baseline].join('\n'));
});

test('normal scoped stdio entry retries a failed rework on the original candidate and retains its GPT bindings', async t => {
  const dir=await mkdtemp(join(tmpdir(),'gg-fixer-stdio-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'repo'),state=join(dir,'state'),pkg=join(dir,'package'),backend=join(pkg,'backend');
  for(const path of [root,state,pkg,backend,join(pkg,'plugin'),join(dir,'subscription')])await mkdir(path,{mode:0o700});
  await cp(new URL('../plugin/mcp',import.meta.url),join(pkg,'plugin/mcp'),{recursive:true});
  for(const name of ['scoped-fixer','fixer-verifications','explorer-project','project-command','host-command','workspace-policy','review-packet','review-result','run-review','task-store']){
    await cp(new URL('../backend/'+name+'.mjs',import.meta.url),join(backend,name+'.mjs'));
  }
  await writeFile(join(backend,'siwc-session-controller.mjs'), `
    let fixerTurns=0, designerTurns=0, reviewTurns=0, reviewRetried=false;
    export function createSiwcSessionController(){return {close(){}, status(){return {activeId:'same-account'}},async run(model,input,options){
      if (options.expectedRegistrationId !== 'same-account') throw Error('Wrong registration');
      if(input.startsWith('Read-only explorer.')){
        if(input.includes('hold for amendment')&&!input.includes('correct to B')){
          await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
          return {status:'completed',registrationId:'same-account',reportedModel:model,answer:'obsolete'};
        }
        const snapshot=input.split('\\nScoped snapshot:\\n').at(-1);
        const hasHistory=input.includes('first attachment receipt');
        return {status:'completed',registrationId:'same-account',reportedModel:model,
          answer:JSON.stringify({snapshot,hasHistory,corrected:input.includes('correct to B'),marker:'first attachment receipt'})};
      }
      if(input.startsWith('Read-only reviewer.')){
        if (++reviewTurns===2) return {status:'unavailable',reason:'request_failed'};
        const packet=JSON.parse(input.split('report evidence gaps explicitly.\\n').at(-1));
        return {status:'completed',registrationId:'same-account',reportedModel:model,answer:packet.facts.checkpointCommit+' '+packet.reviewData.diff};
      }
      const payload=JSON.parse(input.slice(input.indexOf('\\n')+1));
      if(model==='fix'&&++fixerTurns===2)return {status:'unavailable',reason:'request_failed'};
      if(model==='fix'&&fixerTurns===3&&(!payload.review.findings.length||options.expectedRegistrationId!=='same-account'))throw Error();
      if(model==='design') {
        if(++designerTurns===2)return {status:'unavailable',reason:'request_failed'};
        return {status:'completed',registrationId:'same-account',reportedModel:model,answer:JSON.stringify([{path:'answer.txt',content:designerTurns===1?'design one':'design three'}])};
      }
      if (model==='review' && !reviewRetried && payload.goal==='retry exact fixture') {
        reviewRetried=true;
        return {status:'unavailable',reason:'request_failed'};
      }
      const changed=payload.diff?.find(([,text])=>text==='+41');
      const result=model==='fix'?[{path:'answer.txt',content:fixerTurns===1?'41\\n':'42\\n'}]:
        changed?{verdict:'request_changes',findings:[{line:changed[0],problem:'Incorrect',action:'Use 42'}]}:{verdict:'accept',findings:[]};
      return {status:'completed',registrationId:'same-account',reportedModel:model,answer:JSON.stringify(result)};
    }}};`);
  const git=async (...args)=>(await promisify(execFile)('git',args,{cwd:root})).stdout;
  await git('init','-q','-b','main');await writeFile(join(root,'answer.txt'),'0\n');await git('add','answer.txt');
  await git('-c','user.email=a@local.invalid','-c','user.name=Test','commit','-qm','base');
  const head=(await git('rev-parse','HEAD')).trim();
  const conversation='fixer-test',scope=createHash('sha256').update('agent-team/conversation/v1\0').update(conversation).digest('hex');
  const store=presetStore(root,state,scope);
  const disabled={provider:'disabled'};
  const bindings={explorer:disabled,oracle:disabled,observer:disabled,designer:disabled,fixer:{provider:'codex',model:'fix'},reviewer:disabled};
  store.save({preset:'Disabled reviewer',bindings});
  assert.equal(store.binding('reviewer').provider,'disabled');
  assert.throws(()=>store.save({preset:'No model',bindings:{...bindings,fixer:{provider:'codex',model:null}}}),/Fixer/);
  store.save({preset:'Draft',bindings:{...bindings,fixer:disabled}});
  function openConversation(owner) {
    const proc=spawn(process.execPath,[join(pkg,'plugin/mcp/server.mjs')],{cwd:root,env:{...process.env,
      AGENT_TEAM_SIWC_STATE_DIR:join(dir,'subscription'),AGENT_TEAM_PROJECT_ROOT:root,
      AGENT_TEAM_STATE_DIR:state,AGENT_TEAM_CONVERSATION_ID:owner},stdio:['pipe','pipe','ignore']});
    const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
    t.after(()=>{proc.stdin.end();proc.kill()});
    let id=0;
    return async (name,args)=>{
      proc.stdin.write(JSON.stringify({id:++id,method:'tools/call',params:{name,arguments:args}})+'\n');
      const output=await lines.next();
      assert.equal(output.done,false);
      const result=JSON.parse(output.value).result;assert.notEqual(result.isError,true,result.content?.[0]?.text);
      return result.structuredContent;
    };
  }
  const call=openConversation(conversation);
  const wait=async job=>{
    const deadline=Date.now()+10000;
    while(job.status==='running'&&Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,15));
      job=await call('team_status',{job_id:job.id});
    }
    assert.notEqual(job.status,'running');return job;
  };
  const notification=async job=>{
    const turn=job.retainedDialogue.turns.at(-1).sequence;
    if(turn>1) await assert.rejects(call('team_explorer_wait',{job_id:job.id,turn:turn-1}));
    const result=await call('team_explorer_wait',{job_id:job.id,turn});
    assert.equal(result.id,job.id);
    assert.equal(result.retainedDialogue.turns.at(-1).sequence,turn);
    assert.ok(['completed','failed'].includes(result.status));
    return result;
  };
  const args={role:'fixer',goal:'Return 42.',files:['answer.txt']};
  assert.equal((await call('team_run',args)).dispatch,'role_disabled');
  store.save({preset:'Team',bindings:{...bindings,reviewer:{provider:'codex',model:'review'}}});
  assert.equal((await call('team_run',{...args,files:[]})).dispatch,'configuration_required');
  await writeFile(join(root,'untracked.txt'),'local only');
  const ineligible=await call('team_run',{...args,files:['untracked.txt']});
  assert.equal(ineligible.started,false);assert.equal(ineligible.dispatch,'configuration_required');
  assert.match(ineligible.instructions,/Git HEAD/);
  const first=await notification(await call('team_run',args));
  assert.equal(first.status,'completed');assert.equal(first.candidate.review.verdict,'request_changes');
  await call('team_set_preset',{preset:'Draft'});
  const followup={role:'fixer',job_id:first.id,goal:'Resolve the issue.'};
  const refused=await call('team_continue',{...followup,files:['answer.txt','sample.sql']});
  assert.equal(refused.dispatch,'scope_expansion_denied');
  assert.equal(refused.started,false);
  for(const token of [first.id,first.candidate.commit,'verify_files']) assert.ok(refused.instructions.includes(token));
  assert.deepEqual((await call('team_status',{job_id:first.id})).retainedDialogue,first.retainedDialogue);
  const failed=await notification(await call('team_continue',followup));
  assert.equal(failed.status,'failed');assert.equal(failed.candidate.commit,first.candidate.commit);
  const retried=await notification(await call('team_continue',followup));
  assert.equal(retried.id,first.id);assert.equal(retried.status,'completed');assert.equal(retried.candidate.review.verdict,'accept');
  assert.deepEqual(retried.retainedDialogue.turns.map(turn=>turn.status),['completed','failed','completed']);
  await call('team_set_preset',{preset:'Team'});
  const unavailable=await notification(await call('team_run',{...args,goal:'retry exact fixture'}));
  assert.equal(unavailable.candidate.review.verdict,'unavailable');
  const reviewOnly={role:'fixer',job_id:unavailable.id,retry_review:unavailable.candidate.commit};
  await assert.rejects(call('team_continue',{...reviewOnly,goal:'change the result'}));
  await assert.rejects(call('team_continue',{...reviewOnly,retry_review:'0'.repeat(40)}));
  const same=await notification(await call('team_continue',reviewOnly));
  assert.equal(same.id,unavailable.id);
  assert.equal(same.candidate.commit,unavailable.candidate.commit);
  assert.equal(same.candidate.review.verdict,'accept');
  await writeFile(join(root,'answer.txt'),'unrelated working tree content');
  const candidate = { fixer_job_id:first.id, commit:first.candidate.commit };
  const request = { role:'reviewer', goal:'Inspect the specified candidate.', candidate };
  const review = await notification(await call('team_run',request));
  assert.equal(review.status,'completed');
  assert.deepEqual(review.reviewTarget,candidate);
  assert.match(review.currentAssistantMessages.join(''),/\+41/);
  assert.doesNotMatch(review.currentAssistantMessages.join(''),/unrelated working tree content/);
  const cont = { role:'reviewer', job_id:review.id, goal:'Check again.' };
  const failedReview=await notification(await call('team_continue',cont));
  assert.equal(failedReview.status,'failed');
  assert.deepEqual(failedReview.reviewTarget,candidate);
  const pinned = await notification(await call('team_continue',cont));
  assert.equal(pinned.status,'completed');
  assert.equal(pinned.id,failedReview.id);
  assert.deepEqual(pinned.reviewTarget,candidate);
  assert.equal((await call('team_continue',{...cont,files:['answer.txt']})).dispatch,'candidate_unavailable');
  const revision = { ...candidate,commit:retried.candidate.commit };
  const revised = await notification(await call('team_continue',{...cont,candidate:revision}));
  assert.equal(revised.id,review.id);
  assert.deepEqual(revised.reviewTarget,revision);
  assert.match(revised.currentAssistantMessages.join(''),/\+42/);
  for (const target of [{...candidate,commit:head},{...candidate,fixer_job_id:randomUUID()}]) {
    assert.equal((await call('team_run',{...request,candidate:target})).dispatch,'candidate_unavailable');
  }
  store.save({preset:'Design',bindings:{...bindings,designer:{provider:'codex',model:'design'},reviewer:{provider:'codex',model:'review'}}});
  const design=await notification(await call('team_run',{role:'designer',implementation:true,files:['answer.txt'],goal:'Improve layout.'}));
  assert.equal(design.status,'completed');
  const adjust={role:'designer',job_id:design.id,goal:'Improve spacing.'};
  const interrupted=await notification(await call('team_continue',adjust));
  assert.equal(interrupted.status,'failed');
  assert.equal(interrupted.candidate.commit,design.candidate.commit);
  const recovered=await notification(await call('team_continue',adjust));
  assert.equal(recovered.id,design.id);
  assert.equal(recovered.status,'completed');
  await assert.rejects(openConversation('different-conversation')('team_explorer_wait',{job_id:design.id,turn:3}));
  store.save({preset:'Native review',bindings:{...bindings,fixer:disabled,reviewer:{provider:'antigravity',tier:'pro'}}});
  const native=await call('team_run',request);
  assert.equal(native.started,false);assert.equal(native.dispatch,'host_required');
  assert.deepEqual(native.reviewTarget,candidate);assert.match(native.task,/\+41/);
  assert.doesNotMatch(native.task,/unrelated working tree content/);
  const other='another-test-owner';
  const otherScope=createHash('sha256').update('agent-team/conversation/v1\0').update(other).digest('hex');
  presetStore(root,state,otherScope).save({preset:'Reviewer only',bindings:{...bindings,fixer:disabled,reviewer:{provider:'antigravity',tier:'pro'}}});
  const denied=await openConversation(other)('team_run',request);
  assert.equal(denied.dispatch,'candidate_unavailable');assert.equal(denied.started,false);
  await t.test('Explorer continuation keeps history and attaches only explicitly selected files', async () => {
    store.save({preset:'Explorer',bindings:{...bindings,fixer:disabled,explorer:{provider:'codex',model:'explore'}}});
    await writeFile(join(root,'README.md'),'original README');
    const first=await wait(await call('team_run',{role:'explorer',goal:'First lookup'}));
    const reply=job=>JSON.parse(job.currentAssistantMessages.at(-1));
    assert.equal(reply(first).snapshot,'FILE README.md\noriginal README');
    const held=await call('team_run',{role:'explorer',goal:'hold for amendment'});
    const changed=await call('team_continue',{role:'explorer',job_id:held.id,amend:true,goal:'correct to B'});
    assert.equal(changed.updateDelivery,'revised_generation');
    const updated=await wait(changed);
    assert.equal(updated.id,held.id);
    assert.equal(reply(updated).corrected,true);
    assert.equal(reply(updated).snapshot,'FILE README.md\noriginal README');
    assert.equal(updated.retainedDialogue.turns.length,1);
    await writeFile(join(root,'README.md'),'updated README');
    const follow={role:'explorer',job_id:first.id,goal:'Follow up'};
    for (const [args,expected] of [
      [{},''],
      [{files:['answer.txt']},'FILE answer.txt\nunrelated working tree content'],
      [{files:['README.md']},'FILE README.md\nupdated README'],
    ]) {
      const job=await wait(await call('team_continue',{...follow,...args}));
      assert.equal(job.id,first.id);
      assert.equal(job.status,'completed');
      assert.equal(reply(job).hasHistory,true);
      assert.equal(reply(job).snapshot,expected);
    }
  });
  assert.equal((await git('rev-parse','HEAD')).trim(),head);
});
