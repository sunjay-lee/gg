import test from 'node:test';
import assert from 'node:assert/strict';
import {historyPage} from '../plugin/global/history-page.mjs';
const turn=(sequence,text)=>({sequence,status:'completed',goal:{type:'goal',text:'goal '+sequence},assistantReply:{type:'assistant_reply',items:[{text}]}});
test('page all retained fragments and turns, including a single oversized UTF-8 answer',()=>{
 const answer=('abcdefgh🌱 结果\n').repeat(1300);
 const job={id:'test',updatedAt:'current',retainedDialogue:{version:1,turns:Array.from({length:18},(_,i)=>turn(i+1,i===5?answer:'reply '+(i+1)))}};
 let before,all=[],pages=0;
 do{
   const page=historyPage(job,before);
   assert.ok(Buffer.byteLength(JSON.stringify(page))<=16384);
   if(!pages)assert.equal(page.rows.at(-1).text,'reply 18');
   assert.equal(page.lost,false);
   assert.ok(page.rows.every(r=>!r.text.includes('�')));
   all=page.rows.concat(all);pages++;
   before=page.previous?page.rows[0].key:undefined;
 }while(before);
 assert.ok(pages>1);
 assert.equal(new Set(all.map(r=>r.key)).size,all.length);
 assert.deepEqual(all.filter(r=>r.who==='supervisor').map(r=>r.text),job.retainedDialogue.turns.map(t=>t.goal.text));
 assert.equal(all.filter(r=>r.key.startsWith('6:1:')).map(r=>r.text).join(''),answer);
 job.retainedDialogue.omittedTurns=1;assert.ok(historyPage(job).lost);
 assert.throws(()=>historyPage(job,'3:999:999'));
});
test('steering stays between replies; a final answer replaces the streaming preview',()=>{
 const t=turn(1,'progress');t.status='running';t.preview='live';
 t.goal.text+='\nSupervisor update:\nextra';t.goalCuts=[[6,1]];
 const job={retainedDialogue:{version:1,turns:[t]}};
 assert.deepEqual(historyPage(job).rows.map(r=>r.text),['goal 1','progress','extra','live']);
 t.assistantReply.items.push({text:'final'});t.status='completed';
 assert.deepEqual(historyPage(job).rows.map(r=>r.text),['goal 1','progress','extra','final']);
 t.status='failed';delete t.preview;assert.equal(historyPage(job).rows.at(-1).text,'失败');
});

test('tool activity and public notes retain order across steering and a failed preview',async()=>{
 const {observeTask,recordTool,taskEvent}=await import('../plugin/mcp/task-activity.mjs');
 const t=turn(1,'');t.assistantReply.items=[];t.status='running';
 const job={status:'running',retainedDialogue:{version:1,turns:[t]}};
 observeTask(job,()=>{});
 const read={name:'read_file',arguments:JSON.stringify({path:'docs/guide.md'})};
 recordTool(job,read,{});recordTool(job,read,{});
 taskEvent(job,{kind:'note',text:'旧版为 29'});
 t.goal.text+='\nSupervisor update:\n查当前版本';t.goalCuts=[[6,0]];
 recordTool(job,{name:'project_command',arguments:'{"command":"secret=abc"}'},{exitCode:0});
 t.preview='初步结果';t.status=job.status='failed';
 taskEvent(job,{kind:'note',text:'late'});
 const page=historyPage(job);
 assert.deepEqual(page.rows.map(r=>r.who),['supervisor','activity','expert','supervisor','activity','partial','status']);
 assert.match(page.rows[1].text,/docs\/guide.md × 2/);
 assert.doesNotMatch(JSON.stringify(page),/secret|late/);
});
