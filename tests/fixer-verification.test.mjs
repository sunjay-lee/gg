import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { candidateReviewSnapshot, runScopedFixer } from '../backend/scoped-fixer.mjs';

test('SQL evidence stays on the same checkpoint, survives late reviews and cannot extend edits', async t => {
  const dir=mkdtempSync(join(tmpdir(),'gg-verify-sql-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'repo'), stateDir=join(dir,'state');
  mkdirSync(stateDir,{mode:0o700});
  execFileSync('git',['init','-q',root]);
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  writeFileSync(join(root,'report.sql'),'select 0');
  writeFileSync(join(root,'sample.sql'),"create table sales(n); insert into sales values (43);\n"+' '.repeat(50000));
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@local','commit','-qm','baseline');
  writeFileSync(join(root,'sample.sql'),'dirty working tree');
  const jobId=randomUUID(), registrationId='registration';
  const args={jobId,root,stateDir,model:'fix',reviewer:{provider:'codex',model:'review'},files:['report.sql'],goal:'total sales'};
  const call=(proposal,previous,inspect=()=>{},verifyFiles)=>runScopedFixer({...args,previous,verifyFiles,controller:{async run(model,input){
    await inspect(model,input);
    const value=model==='review'?{verdict:'accept',findings:[]}:typeof proposal==='function'?proposal(input):proposal;
    return {status:'completed',registrationId,reportedModel:model,answer:JSON.stringify(value)};
  }}});
  const first=await call([{path:'report.sql',content:'select sum(n) from sales'}]);
  const candidate=first.candidate;
  const previous={candidate,siwcRegistrationId:registrationId};
  const refs=git('show-ref');
  const code="import sqlite3\ndb=sqlite3.connect(':memory:')\ndb.executescript(open('sample.sql').read())\nassert db.execute(open('report.sql').read()).fetchone()==(43,)\nprint('x'*3500+' SQL PASS')";
  const verifyPython={files:['sample.sql','report.sql'],code};
  let steps=0;
  const ok=await call(input=>{
    if (++steps===1) return {listFiles:true};
    if (steps===2) {assert.match(input,/sample.sql/);return {readOnlyFiles:['sample.sql']};}
    assert.match(input,/create table sales/);assert.doesNotMatch(input,/dirty working tree/);
    return {verifyPython};
  },previous);
  assert.equal(ok.candidate.commit,candidate.commit);
  assert.equal(ok.candidate.id,candidate.id);
  assert.equal(ok.candidate.verification.exitCode,0);
  assert.deepEqual(ok.candidate.files,['report.sql']);
  assert.match(JSON.parse(ok.answer).verification.stdout,/SQL PASS/);
  const evidence=await candidateReviewSnapshot({root,stateDir,target:{fixer_job_id:jobId,commit:candidate.commit}});
  assert.match(evidence,/SQL PASS/);
  assert.match(evidence,/db\.executescript/);
  await assert.rejects(call([{path:'sample.sql',content:'changed'}],previous,(model,input)=>{
    const payload=JSON.parse(input.slice(input.indexOf('\n')+1));
    assert.deepEqual(payload.readOnlyPathHints,['sample.sql']);
    assert.deepEqual(payload.sources.map(item=>item.path),['report.sql']);
  },['sample.sql']),/Invalid proposed edit: scope/);
  const db=new DatabaseSync(join(stateDir,'fixer-candidates.sqlite'));
  t.after(()=>db.close());
  const gate=()=>db.prepare('SELECT verdict FROM fixer_reviews WHERE task=?').get(candidate.id).verdict;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  const older=call({verifyPython},previous,async model=>{
    if (model==='review') {entered.resolve(); await release.promise;}
  });
  await entered.promise;
  try {
    assert.equal(gate(),'pending');
    const failed=await call({verifyPython:{...verifyPython,code:'assert False'}},previous);
    assert.equal(failed.candidate.review.verdict,'request_changes');
  } finally { release.resolve(); }
  await assert.rejects(older,/candidate_stale/);
  assert.equal(gate(),'request_changes');
  assert.throws(()=>db.prepare("UPDATE tasks SET approval='approved' WHERE id=?").run(candidate.id),/accepted Fixer/);
  const history=db.prepare('SELECT receipt,review FROM fixer_verifications WHERE task=? ORDER BY seq').all(candidate.id);
  assert.equal(history.length,4);
  assert.equal(JSON.parse(history.at(-2).review).verdict,'accept');
  assert.equal(JSON.parse(history.at(-1).receipt).exitCode,1);
  const skipped=await call({verifyPython:{files:['absent.sql'],code:'pass'}},previous);
  assert.equal(skipped.candidate.verification.status,'unavailable');
  assert.equal(skipped.candidate.verification.error,'candidate_file_missing');
  assert.equal(git('show-ref'),refs);
  assert.equal(readFileSync(join(root,'report.sql'),'utf8'),'select 0');
});

for(const role of ['fixer','designer']){
  test(role+' and its internal reviewer execute against the same candidate',async t=>{
    const dir=mkdtempSync(join(tmpdir(),'gg-pinned-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const root=join(dir,'repo'),stateDir=join(dir,'state');mkdirSync(stateDir);
    const git=(...args)=>execFileSync('git',['-C',root,...args]);
    execFileSync('git',['init','-q',root]);
    writeFileSync(join(root,'value'),'old');git('add','value');
    git('-c','user.name=test','-c','user.email=test@local','commit','-qm','base');
    const verifyCommand={command:'test "$(cat value)" = new && echo verified',files:['value']};
    let reviews=0;
    const controller={async run(model,input){
      const proposal=model==='writer'?{edits:[{path:'value',content:'new'}],verifyCommand}:
        (++reviews===1?{verifyCommand}:{verdict:'accept',findings:[]});
      return {status:'completed',reportedModel:model,registrationId:'local',answer:JSON.stringify(proposal)};
    }};
    const result=await runScopedFixer({controller,jobId:randomUUID(),root,stateDir,role,model:'writer',reviewer:{provider:'codex',model:'review'},files:['value'],goal:'change value'});
    const c=result.candidate;
    assert.equal(c.review.verdict,'accept');
    for(const receipt of [c.verification,c.review.verification]){
      assert.equal(receipt.revision,c.commit);assert.equal(receipt.exitCode,0);assert.equal(receipt.stdout,'verified\n');
    }
    assert.equal(readFileSync(join(root,'value'),'utf8'),'old');
  });
}
