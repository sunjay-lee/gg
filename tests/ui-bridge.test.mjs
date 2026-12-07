import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('../plugin/ui/team.html',import.meta.url),'utf8');
const source=html.match(/<script>([\s\S]*?)<\/script>/)[1];
function stub(){
 const listeners={},sent=[],elements=new Map(),timers=new Map();let tid=0;
 const make=()=>({children:[],className:'',value:'',disabled:false,hidden:false,attributes:{},open:false,
  append(...xs){this.children.push(...xs)},replaceChildren(...xs){this.children=xs},
  addEventListener(k,fn){this['on'+k]=fn},setAttribute(k,v){this.attributes[k]=v},focus(){},
  set textContent(v){this.text=String(v);this.children=[]},get textContent(){return (this.text||'')+this.children.map(x=>x.textContent||'').join('')}});
 const ids=['preset','notice','roles','preset-form','preset-editor','custom-name','binding-rows','save-preset','app-header','overview','task-view','task-title','task-info','task-goal','diagnostic-body','turns','back'];
 for(const id of ids){const el=make();if(id==='task-view')el.hidden=true;elements.set('#'+id,el)}
 const document={visibilityState:'visible',querySelector:s=>elements.get(s),createElement:make,documentElement:{dataset:{}},addEventListener:(k,fn)=>listeners['doc:'+k]=fn};
 const parent={postMessage:m=>sent.push(m)},context={document,console,setTimeout:fn=>{const id=++tid;timers.set(id,fn);return id},clearTimeout:id=>timers.delete(id),window:{addEventListener:(k,fn)=>listeners['win:'+k]=fn},parent};
 vm.runInNewContext(source,context);
 const receive=(data)=>listeners['win:message']({source:parent,data:{jsonrpc:'2.0',...data}});
 const reply=(req,result,error)=>receive(error?{id:req.id,error:{message:error}}:{id:req.id,result});
 const calls=()=>sent.filter(m=>m.method==='tools/call');
 const respond=(call,structuredContent,error)=>reply(call,{structuredContent},error);
 return {sent,elements,listeners,parent,receive,reply,calls,respond,document,timers,runTimer(){const e=timers.entries().next().value;if(e){timers.delete(e[0]);e[1]()}}};
}
const tick=()=>new Promise(r=>setImmediate(r));
const A='123e4567-e89b-42d3-a456-426614174000',B='123e4567-e89b-42d3-a456-426614174001',C='123e4567-e89b-42d3-a456-426614174002';
const roles=[
 {id:'orchestrator',label:'Orchestrator',source:'host',model:null},
 {id:'explorer',label:'Explorer',source:'codex',model:'Model-Configured'},
 {id:'reviewer',label:'Reviewer',source:'codex',model:null},
 {id:'oracle',label:'Oracle',source:'codex',binding:{provider:'antigravity',tier:'pro'}},
];
const task=(id,role,status,title,extra={})=>({id,role,status,title,updatedAt:'now',...extra});
const panel=(jobs=[],preset='default')=>({preset,presets:[{id:'default',label:'Default',roles},{id:'named',label:'Named',roles:roles.map(r=>({...r}))}],jobs});
async function init(s,data=panel()){const request=s.sent.find(m=>m.method==='ui/initialize');assert.ok(request);assert.equal(s.calls().length,0);s.reply(request,{});await tick();let call=s.calls().at(-1);assert.equal(call.params.name,'team_panel');assert.equal(JSON.stringify(call.params.arguments),'{}');s.respond(call,data);await tick()}
function pickRole(s,id){const label=roles.find(r=>r.id===id)?.label;return s.elements.get('#roles').children.find(box=>JSON.stringify(box).includes(label))}
function openRole(s,id){let box=pickRole(s,id);if(box.children[0].attributes['aria-expanded']!=='true'){box.children[0].onclick();box=pickRole(s,id)}return box}
function toolEvent(s,name,structuredContent){s.receive({method:'ui/notifications/tool-result',params:{name,structuredContent}})}

test('compact default shows preset and actual configured roles; old unsafe task text gets safe short title',async()=>{
 assert.match(html,/main\{width:100%/);assert.doesNotMatch(html,/380px|margin:0 auto/);
 const unsafe='token=SECRET '+('long instruction '.repeat(100));
 const s=stub();await init(s,panel([task(A,'explorer','running',undefined,{goal:unsafe,summary:unsafe})]));
 assert.equal(s.elements.get('#task-view').hidden,true);assert.equal(s.elements.get('#overview').hidden,false);
 assert.match(html,/\.role-main\{display:flex/);assert.match(html,/border-left:1px solid #383838/);assert.match(html,/@media\(prefers-reduced-motion:reduce\)/);assert.doesNotMatch(html,/monitor|监看|live-panels/i);
 const serialized=JSON.stringify(s.elements.get('#roles').children);assert.ok(serialized.includes('主对话 · 原生 Gemini'));assert.ok(serialized.includes('Model-Configured'));assert.ok(serialized.includes('原生 Gemini · pro 档'));
 const explorer=openRole(s,'explorer');const row=explorer.children[1].children[0];
 assert.ok(JSON.stringify(row.children).includes(`Explorer · ${A.slice(0,8)}`));
 assert.equal(row.children[0].title,`打开任务：Explorer · ${A.slice(0,8)}；状态：进行中`);
 assert.equal(pickRole(s,'orchestrator').children[0].attributes['aria-expanded'],'false');
 assert.ok(!JSON.stringify(s.elements.get('#roles').children).includes('SECRET'));
 assert.equal(s.calls().filter(c=>c.params.name==='team_status').length,0);
});

test('selecting a task opens read-only full-width dialogue; internal goal/dispatch logs are not repeated as replies',async()=>{
 const s=stub();await init(s,panel([task(A,'explorer','running','Review the patch')]));
 const role=openRole(s,'explorer');role.children[1].children[0].children[0].onclick();await tick();
 assert.equal(s.elements.get('#overview').hidden,true);assert.equal(s.elements.get('#task-view').hidden,false);
  assert.equal(s.calls().filter(c=>c.params.name==='team_panel').length,1);
  let status=s.calls().filter(c=>c.params.name==='team_status').at(-1);assert.equal(status.params.arguments.job_id,A);
 const completed={id:A,role:'explorer',title:'Review the patch',goal:'Review task details',status:'completed',model:'Model-Actual',messages:['--- Turn goal: Review task details ---','dispatch_source=host_auto; selected_role=explorer','P0: internal setup','Codex turn accepted','Finding one']};
  s.respond(status,completed);await tick();
  const statusCalls=s.calls().filter(c=>c.params.name==='team_status').length;
  toolEvent(s,'team_status',{id:A,role:'explorer',status:'completed',messages:['notification echo']});
  assert.equal(s.calls().filter(c=>c.params.name==='team_status').length,statusCalls);
 assert.ok(s.elements.get('#task-title').textContent.includes('Review the patch'));
 assert.ok(s.elements.get('#task-info').textContent.includes('Model-Actual'));
 assert.equal(s.elements.get('#task-goal').textContent,'Review task details');
 assert.ok(JSON.stringify(s.elements.get('#turns').children).includes('Finding one'));
 const transcript=JSON.stringify(s.elements.get('#turns').children);assert.ok(!transcript.includes('dispatch_source'));assert.ok(!transcript.includes('P0: internal setup'));assert.ok(!transcript.includes('Turn goal:'));
   assert.doesNotMatch(html,/team_run|team_continue|dispatch-form|reply-form|openHandoff|monitor-button|monitor-view|live-panels/);
  assert.ok(s.calls().every(c=>['team_panel','team_set_preset','team_save_preset','team_status'].includes(c.params.name)));
 s.elements.get('#back').onclick();assert.equal(s.elements.get('#task-view').hidden,true);assert.equal(pickRole(s,'explorer').children[0].attributes['aria-expanded'],'true');
  openRole(s,'explorer').children[1].children[0].children[0].onclick();await tick();
  const reopened=s.calls().filter(c=>c.params.name==='team_status').at(-1);assert.equal(reopened.params.arguments.job_id,A);
   assert.ok(['正在读取任务对话…','Agent 回复Finding one'].includes(s.elements.get('#turns').textContent));
   s.respond(reopened,{...completed,messages:['Reopened fresh output']});await tick();
   assert.match(JSON.stringify(s.elements.get('#turns').children),/Reopened fresh output/);
  assert.equal(s.elements.get('#task-goal').textContent,'Review task details');
});

test('flat team_open selected job goes directly to details without nested job or team_list',async()=>{
 const s=stub();await init(s,panel());
 toolEvent(s,'team_open',{id:A,job_id:A,selected_job_id:A,role:'reviewer',status:'running',title:'Investigate issue',goal:'A task prompt',messages:['already available']});
 assert.equal(s.elements.get('#task-view').hidden,false);assert.ok(s.elements.get('#task-title').textContent.includes('Investigate issue'));
 assert.ok(JSON.stringify(s.elements.get('#turns').children).includes('already available'));
 assert.equal(s.calls().some(c=>c.params.name==='team_list'),false);
 const call=s.calls().filter(c=>c.params.name==='team_panel').at(-1);assert.ok(call);
});

test('single-task detail refreshes only selected job and returns without unrelated status reads',async()=>{
 const s=stub();await init(s,panel([task(A,'explorer','running','A'),task(B,'reviewer','running','B'),task(C,'oracle','running','C')]));
 assert.equal(s.calls().filter(c=>c.params.name==='team_status').length,0);
 openRole(s,'explorer').children[1].children[0].children[0].onclick();await tick();
 let status=s.calls().filter(c=>c.params.name==='team_status').at(-1);assert.equal(status.params.arguments.job_id,A);
 s.respond(status,{id:A,role:'explorer',title:'A',status:'running',messages:['A live']});await tick();
 const panelCount=s.calls().filter(c=>c.params.name==='team_panel').length;
 s.elements.get('#back').onclick();assert.equal(s.elements.get('#overview').hidden,false);
 assert.equal(s.calls().filter(c=>c.params.name==='team_status').length,1);
 openRole(s,'reviewer').children[1].children[0].children[0].onclick();await tick();
 status=s.calls().filter(c=>c.params.name==='team_status').at(-1);assert.equal(status.params.arguments.job_id,B);
 assert.equal(s.calls().filter(c=>c.params.name==='team_panel').length,panelCount+1);
 s.respond(status,{id:B,role:'reviewer',title:'B',status:'completed',messages:['B final']});await tick();
 assert.match(s.elements.get('#turns').textContent,/B final/);
 assert.doesNotMatch(html,/monitor|监看|live-panels|live-card/i);
});

test('running activity marks are fixed-width and disappear when status becomes terminal',async()=>{
 const s=stub();await init(s,panel([task(A,'explorer','running','Live task')]));
 let role=openRole(s,'explorer');
 assert.equal(role.children[0].children[0].children.filter(x=>x.className==='activity-mark').length,1);
 const title=role.children[1].children[0].children[0];
 assert.equal(title.children.filter(x=>x.className==='activity-mark').length,1);
 title.onclick();await tick();
 let call=s.calls().filter(c=>c.params.name==='team_status').at(-1);
 s.respond(call,{id:A,role:'explorer',title:'Live task',status:'running',messages:['Working']});await tick();
 assert.equal(s.elements.get('#task-info').children.filter(x=>x.className==='activity-mark').length,1);
 s.runTimer();await tick();
 const panelCall=s.calls().filter(c=>c.params.name==='team_panel').at(-1);
 s.respond(panelCall,panel([task(A,'explorer','completed','Live task')]));await tick();
 const finalCall=s.calls().filter(c=>c.params.name==='team_status').at(-1);
 s.respond(finalCall,{id:A,role:'explorer',title:'Live task',status:'completed',messages:['Finished']});await tick();
 role=openRole(s,'explorer');
 assert.equal(role.children[0].children[0].children.filter(x=>x.className==='activity-mark').length,0);
 const completedTitle=role.children[1].children[0].children[0];
 assert.equal(completedTitle.children.filter(x=>x.className==='activity-mark').length,0);
 assert.equal(s.elements.get('#task-info').children.filter(x=>x.className==='activity-mark').length,0);
 assert.match(html,/flex:0 0 12px/);
});

test('preset custom binding save and preset switching retain their existing contracts',async()=>{
 const s=stub();await init(s,panel());
 const bindingRows=s.elements.get('#binding-rows').children,reviewer=bindingRows.find(x=>x.children[0]?.textContent==='Reviewer');
 reviewer.children[1].children[0].value='antigravity';reviewer.children[1].children[0].onchange();reviewer.children[1].children[2].value='flash';
 s.elements.get('#custom-name').value='Native review';s.elements.get('#preset-form').onsubmit({preventDefault(){}});await tick();
 let call=s.calls().filter(c=>c.params.name==='team_save_preset').at(-1);
 assert.equal(call.params.arguments.bindings.reviewer.provider,'antigravity');assert.equal(call.params.arguments.bindings.reviewer.tier,'flash');
 const saved=panel([],'saved');saved.presets.push({id:'saved',label:'Native review',roles:roles.map(r=>({...r,binding:r.id==='reviewer'?{provider:'antigravity',tier:'flash'}:r.binding}))});
 s.respond(call,saved);await tick();assert.equal(s.elements.get('#preset').value,'saved');
 s.elements.get('#preset').value='named';s.elements.get('#preset').onchange();await tick();
 call=s.calls().filter(c=>c.params.name==='team_set_preset').at(-1);assert.deepEqual(JSON.parse(JSON.stringify(call.params.arguments)),{preset:'named'});
});

test('late task status cannot replace a newer selected task; visibility pauses and resume refreshes',async()=>{
 const s=stub();await init(s,panel([task(A,'explorer','running','A'),task(B,'reviewer','running','B')]));
 let explorer=openRole(s,'explorer');explorer.children[1].children[0].children[0].onclick();await tick();
 let pc=s.calls().filter(c=>c.params.name==='team_panel').at(-1);s.respond(pc,panel([task(A,'explorer','running','A'),task(B,'reviewer','running','B')]));await tick();
 const stale=s.calls().filter(c=>c.params.name==='team_status').at(-1);assert.equal(stale.params.arguments.job_id,A);
  let reviewer=openRole(s,'reviewer');reviewer.children[1].children.find(row=>row.children[0]?.children[0]?.textContent.includes('B')).children[0].onclick();await tick();
 s.respond(stale,{id:A,role:'explorer',title:'A',status:'running',messages:['stale A output']});await tick();
 assert.ok(!JSON.stringify(s.elements.get('#turns').children).includes('stale A output'));
 s.document.visibilityState='hidden';s.listeners['doc:visibilitychange']();const count=s.calls().filter(c=>c.params.name==='team_panel').length;
 s.document.visibilityState='visible';s.listeners['doc:visibilitychange']();await tick();
 assert.equal(s.calls().filter(c=>c.params.name==='team_panel').length,count+1);
});
