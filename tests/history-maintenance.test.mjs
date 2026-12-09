import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { createHash,randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { createHistoryCleanup,globalHistoryScan } from '../plugin/global/history-cleanup.mjs';
import { setWaitMinutes,waitMinutes,waitForActivity,withActivity } from '../plugin/mcp/task-activity.mjs';
import {streamCommand} from '../backend/project-command.mjs';

test('global scan keeps desktop, archived/missing, malformed and CLI-only records; scoped confirmation protects changes and candidates',t=>{
  const folder=mkdtempSync(join(tmpdir(),'gg-clean-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const states=join(folder,'jobs'),desktop=join(folder,'desktop'),cli=join(folder,'cli');
  for(const d of [states,desktop,cli])mkdirSync(d);
  const A={conversationId:randomUUID(),root:folder},B={conversationId:randomUUID(),root:folder};
  const record=(owner,status='completed')=>{
    const job={id:randomUUID(),status,project:owner.root,conversationScope:createHash('sha256').update('agent-team/conversation/v1\0'+owner.conversationId).digest('hex'),updatedAt:new Date().toISOString(),retainedDialogue:{turns:[{sequence:1}]}};
    writeFileSync(join(states,job.id+'.json'),JSON.stringify(job));return job;
  };
  const ordinary=record(A),resumed=record(A),active=record(A,'running'),candidate=record(A),other=record(B);
  const thread=join(states,'explorer-threads',ordinary.id);mkdirSync(thread,{recursive:true});writeFileSync(join(thread,'message'),'fixture');
  writeFileSync(join(desktop,A.conversationId+'.db'),'desktop');
  writeFileSync(join(cli,B.conversationId+'.db'),'cli');
  const db=new DatabaseSync(join(states,'fixer-candidates.sqlite'));
  db.exec('CREATE TABLE tasks(id TEXT,project TEXT,approval TEXT);CREATE TABLE fixer_reviews(job TEXT,task TEXT,current INTEGER)');
  db.prepare('INSERT INTO tasks VALUES (?,?,?)').run('c',folder,'pending');
  db.prepare('INSERT INTO fixer_reviews VALUES (?,?,1)').run(candidate.id,'c');db.close();
  writeFileSync(join(states,randomUUID()+'.json'),'{');
  assert.deepEqual(globalHistoryScan(states,desktop),{retained:4,unknown:2,confirmedDeleted:0});
  assert.equal(globalHistoryScan(states,join(folder,'missing-profile')).unknown,6);
  const summaries=new DatabaseSync(join(folder,'conversation_summaries.db'));
  summaries.exec('CREATE TABLE conversation_summaries(conversation_id TEXT)');
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?)').run(B.conversationId);summaries.close();
  assert.deepEqual(globalHistoryScan(states,desktop),{retained:5,unknown:1,confirmedDeleted:0});
  const cleaner=createHistoryCleanup(states),preview=cleaner.preview(A);
  assert.equal(preview.count,2);
  assert.throws(()=>cleaner.confirm(B,preview.token));
  resumed.retainedDialogue.turns.push({sequence:2});writeFileSync(join(states,resumed.id+'.json'),JSON.stringify(resumed));
  assert.deepEqual(cleaner.confirm(A,preview.token),{removed:1,skipped:1});
  assert.equal(existsSync(thread),false);
  for (const job of [resumed,active,candidate,other])assert.ok(existsSync(join(states,job.id+'.json')));
  assert.throws(()=>cleaner.confirm(A,preview.token));
});

test('silence reminder detaches, re-wait returns the terminal result; Undo leaves worker intact',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const worker={waitEvents:new EventEmitter(),lastProgressAt:1000};
  const waiting=waitForActivity(worker,undefined,100);
  const duplicate=waitForActivity(worker,undefined,100);
  t.mock.timers.tick(80);worker.lastProgressAt=Date.now();
  worker.lastProgressSummary='命令有新输出';
  t.mock.timers.tick(21);let done=false;waiting.then(()=>{done=true});
  await Promise.resolve();assert.equal(done,false);
  t.mock.timers.tick(79);
  assert.equal((await waiting).lastProgressSummary,'命令有新输出');
  const controller=new AbortController();
  const detached=waitForActivity(worker,controller.signal,1000);
  const continued=waitForActivity(worker,undefined,1000);
  controller.abort();await assert.rejects(detached);
  worker.waitEvents.emit('finished',{status:'completed'});
  assert.equal((await continued).result.status,'completed');
  assert.equal((await duplicate).result.status,'completed');
  assert.equal(worker.waitEvents.listenerCount('finished'),0);
});

test('command progress drains verbose output and settings survive reload',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'gg-wait-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  assert.equal(waitMinutes(dir),5);setWaitMinutes(dir,17);assert.equal(waitMinutes(dir),17);
  assert.throws(()=>setWaitMinutes(dir,0));
  const progress=[];
  const result=await withActivity(s=>progress.push(s),()=>streamCommand(process.execPath,['-e',"process.stdout.write('x'.repeat(90000));process.stderr.write('finished')"],{}));
  assert.equal(result.exitCode,0);assert.equal(result.stdout.length,32768);assert.equal(result.stderr,'finished');assert.equal(result.outputTruncated,true);assert.ok(progress.length>0);
});


test('installed agy CLI deletion in a disposable home keeps the same desktop conversation',t=>{
  const binary=join(homedir(),'.gemini/bin/agy');
  if (!existsSync(binary)) return t.skip('Local agy CLI unavailable');
  const home=mkdtempSync(join(tmpdir(),'gg-profile-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const desktop=join(home,'.gemini/antigravity/conversations');
  const cli=join(home,'.gemini/antigravity-cli/conversations');
  const states=join(home,'jobs'), conversation=randomUUID(), control=randomUUID();
  for (const d of [desktop,cli,states]) mkdirSync(d,{recursive:true});
  for(const d of [desktop,cli])for(const id of [conversation,control]){
    const db=new DatabaseSync(join(d,id+'.db'));
    db.exec('CREATE TABLE fixture(value INTEGER)');db.close();
  }
  const id=randomUUID(),scope=createHash('sha256').update('agent-team/conversation/v1\0'+conversation).digest('hex');
  writeFileSync(join(states,id+'.json'),JSON.stringify({id,project:home,conversationScope:scope}));
  const env={HOME:home,PATH:'/usr/bin:/bin',XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),XDG_CACHE_HOME:join(home,'cache')};
  const clean=flag=>execFileSync(binary,['conversations','clean',flag,conversation],{env,timeout:10000});
  clean('--dry-run');assert.ok(existsSync(join(cli,conversation+'.db')));
  clean('--yes');assert.equal(existsSync(join(cli,conversation+'.db')),false);
  assert.ok(existsSync(join(cli,control+'.db')));
  assert.ok(existsSync(join(desktop,conversation+'.db')));
  assert.equal(globalHistoryScan(states,desktop).retained,1);
  rmSync(join(desktop,conversation+'.db'));
  assert.deepEqual(globalHistoryScan(states,desktop),{retained:0,unknown:1,confirmedDeleted:0});
  assert.ok(existsSync(join(states,id+'.json')));
});

test('batch rechecks desktop, workspace, candidate SHA, and optional task cache under confirmation',t=>{
  const root=mkdtempSync(join(tmpdir(),'gg-batch-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const directory=join(root,'jobs'),desktop=join(root,'desktop'),gone=join(root,'gone');
  mkdirSync(directory);mkdirSync(desktop);
  const summaries=new DatabaseSync(join(root,'conversation_summaries.db'));
  summaries.exec('CREATE TABLE conversation_summaries(conversation_id TEXT)');t.after(()=>summaries.close());
  const caller={root,conversationId:randomUUID()};
  const save=j=>writeFileSync(join(directory,j.id+'.json'),JSON.stringify(j));
  const add=(project=gone,status='completed',owner=randomUUID())=>{
    const j={id:randomUUID(),role:'fixer',project,status,updatedAt:'now',conversationScope:createHash('sha256').update('agent-team/conversation/v1\0'+owner).digest('hex')};
    save(j);return j;
  };
  const disappeared=add(),returnedId=randomUUID(),returned=add(gone,'completed',returnedId),current=add(root,'completed',caller.conversationId),unmatched=add(root);
  const running=add(gone,'running');
  const sha='1'.repeat(40), db=new DatabaseSync(join(directory,'fixer-candidates.sqlite'));
  db.exec('CREATE TABLE tasks(id TEXT, project TEXT, approval TEXT,status TEXT,checkpoint_commit TEXT,updated_at TEXT);CREATE TABLE fixer_reviews(job TEXT,task TEXT,current INTEGER,commit_oid TEXT)');
  db.prepare("INSERT INTO tasks VALUES ('candidate',?,'pending','completed',?,'now')").run(gone,sha);
  db.prepare("INSERT INTO fixer_reviews VALUES (?,'candidate',1,?)").run(disappeared.id,sha);
  t.after(()=>db.close());
  const clean=createHistoryCleanup(directory),options={desktop,includeCandidates:true};
  const previous=clean.preview(caller,options);
  db.prepare('UPDATE tasks SET checkpoint_commit=?').run('2'.repeat(40));
  db.prepare('UPDATE fixer_reviews SET commit_oid=?').run('2'.repeat(40));
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?)').run(returnedId);
  assert.deepEqual(clean.confirm(caller,previous.token,null,options),{removed:0,skipped:2});
  assert.equal(db.prepare('SELECT approval FROM tasks').get().approval,'pending');
  summaries.prepare('DELETE FROM conversation_summaries WHERE conversation_id=?').run(returnedId);
  const plan=clean.preview(caller,options);
  assert.equal(plan.count,2);assert.equal(plan.candidates,1);assert.equal(plan.skipped,1);
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?)').run(returnedId);
  assert.throws(()=>clean.confirm(caller,plan.token));
  assert.deepEqual(clean.confirm(caller,plan.token,null,options),{removed:1,skipped:1});
  assert.equal(db.prepare('SELECT approval FROM tasks').get().approval,'rejected');
  for(const job of [returned,current,running,unmatched])assert.ok(existsSync(join(directory,job.id+'.json')));
  const expanded=clean.preview(caller,{...options,includeUnmatched:true});
  assert.equal(expanded.count,1);
  assert.deepEqual(clean.confirm(caller,expanded.token,null,options),{removed:1,skipped:0});
});

test('sandbox commands persist only the task scratch, confirmation independently selects its removal',async t=>{
  const {projectCommand}=await import('../backend/project-command.mjs');
  const {withWorkspace,projectCache}=await import('../plugin/mcp/project-scratch.mjs');
  const root=mkdtempSync(join(tmpdir(),'gg-scratch-')),directory=join(root,'jobs');
  mkdirSync(directory);execFileSync('git',['init','-q',root]);t.after(()=>rmSync(root,{recursive:true,force:true}));
  const clean=createHistoryCleanup(directory);
  for(const cache of [false,true]){
    const scope={root,conversationId:randomUUID()};
    const job={id:randomUUID(),project:root,role:'explorer',status:'completed',updatedAt:'today',conversationScope:createHash('sha256').update('agent-team/conversation/v1\0'+scope.conversationId).digest('hex')};
    writeFileSync(join(directory,job.id+'.json'),JSON.stringify(job));
    const run=command=>withWorkspace(job,()=>projectCommand(root,{command,files:[]}));
    const made=await run('test ! -e "$GG_SCRATCH/note" && echo evidence > "$GG_SCRATCH/note"');
    assert.equal(made.exitCode,0,JSON.stringify(made));
    assert.equal((await run('cat "$GG_SCRATCH/note"')).stdout,'evidence\n');
    const path=join(projectCache(root),job.role,job.id,'work','note');
    assert.ok(existsSync(path));
    const plan=clean.preview(scope,{includeCandidates:true});
    assert.deepEqual(clean.confirm(scope,plan.token,null,{cache}),{removed:1,skipped:0});
    assert.equal(existsSync(path),!cache);
  }
});
