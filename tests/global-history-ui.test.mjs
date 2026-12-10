import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtempSync,mkdirSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import vm from 'node:vm';
import {createPresetControl,presetBeginTool} from '../plugin/global/preset-control.mjs';
import {presetStore} from '../plugin/mcp/presets.mjs';

const html=readFileSync(new URL('../plugin/global/ui/team-history.html',import.meta.url),'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
function setup(){
 const listeners={},documentListeners={},sent=[],elements=new Map(),timers=new Map(),parent={postMessage:(m,targetOrigin)=>sent.push({m,targetOrigin})};let now=0,nextTimer=0;
  const make=()=>({children:[],attributes:{},hidden:false,className:'',value:'',disabled:false,append(...xs){this.children.push(...xs)},replaceChildren(...xs){this.children=xs},addEventListener(k,fn){this['on'+k]=fn},setAttribute(k,v){this.attributes[k]=v},focus(){},select(){this.selected=true},querySelector(){return this.summary||(this.summary=make())},click(){this.onclick?.();if(this.parentDetails)this.parentDetails.open=!this.parentDetails.open},set textContent(v){this.text=String(v);this.children=[]},get textContent(){return (this.text||'')+this.children.map(x=>x.textContent||'').join('')}});
   for(const id of ['#cache-confirmation','#cache-clear','#cache-cancel','#cache-confirm','#cache-path','#batch-unmatched','#batch-confirm','#batch-cancel','#batch-actions','#batch-cache','#open-cache','#cache-choice','#cache-check','#settings-home','#settings-templates','#settings-accounts','#settings-history','#settings-reminders','#settings-back','#settings-account-back','#settings-history-back','#settings-wait-back','#settings-account-view','#settings-wait-view','#settings-history-view','#wait-feedback','#history-preview','#history-confirm','#history-dismiss','#history-global','#wait-save','#wait-minutes','#history-feedback','#history-settings-feedback','#conversation-open','#conversation-view','#conversation-roles','#conversation-role-editor','#conversation-save','#conversation-back','#content','#notice','#scope','.status','.roster','#preset-editor','#preset-hint','#preset-controls','#preset-review','#preset-confirm','#preset-cancel','#preset-message','#draft-controls','#draft-name','#draft-save','#draft-status','#template-catalog','#template-manager-open','#template-manager-status','#template-create-name','#template-manager-review','#template-manager-confirm','#template-manager-cancel','#template-apply','#template-save-new','#template-create-area','#template-create-submit','#template-delete-selected','#edit-config','#edit-cancel','#current-config-name','#template-status','#template-list-view','#template-list','#template-name-view','#template-name','#template-action-view','#template-action-title','#template-work-view','#template-work-title','#template-base','#template-agent-list','#template-agent-picker','#template-role-editor','#template-work-status','#template-conflict','#template-reload','#template-manager-back','#template-create-open','#template-name-continue','#template-name-cancel','#template-action-apply','#template-action-default','#template-action-edit','#template-action-delete','#template-action-back','#template-delete-confirm','#template-delete-actions','#template-delete-confirm-button','#template-delete-cancel','#template-agent-add','#template-agent-remove','#template-work-save','#template-work-save-apply','#template-work-cancel','#edit-config','#edit-cancel','#current-config-name','#pending-team-status','#pending-team-stage','#pending-team-cancel','#pending-team-review','#pending-team-confirm','#pending-team-dismiss','#account-status','#account-actions','#account-link-feedback'])elements.set(id,make());
   elements.get('#preset-editor').summary=make();
   elements.get('#preset-editor').summary.parentDetails=elements.get('#preset-editor');
  for(const id of ['#content','#preset-editor','#template-name-view','#template-action-view','#template-work-view','#template-agent-picker','#template-role-editor','#template-conflict','#template-delete-confirm','#template-delete-actions','#preset-controls','#preset-review','#preset-confirm','#preset-cancel','#preset-message'])elements.get(id).hidden=true;
  const document={querySelector:s=>elements.get(s),createElement:make,documentElement:{dataset:{}},visibilityState:'visible',addEventListener:(n,fn)=>documentListeners[n]=fn};
  vm.runInNewContext(script,{document,parent,window:{addEventListener:(n,fn)=>listeners[n]=fn},URL,setTimeout:(fn,delay)=>{const id=++nextTimer;timers.set(id,{fn,at:now+delay});return id},clearTimeout:id=>timers.delete(id),Object,Date,TextEncoder});
    elements.get('#preset-editor').open=false;
 const recv=(data,source=parent)=>listeners.message({source,data:{jsonrpc:'2.0',...data}});
 const init=sent[0].m;recv({id:init.id,result:{hostContext:{theme:'dark'}}});
 const event=(params,source=parent,method='ui/notifications/tool-result')=>recv({method,params},source);
 return {elements,parent,document,sent,posts:sent,event,recv,advance(ms){now+=ms;for(const [id,t] of [...timers])if(t.at<=now){timers.delete(id);t.fn()}},hide(){document.visibilityState='hidden';documentListeners.visibilitychange()},show(){document.visibilityState='visible';documentListeners.visibilitychange()},pagehide(){listeners.pagehide()}};
}
const sample={version:1,capturedAt:'2026-11-18T09:30:00Z',preset:'review',roles:[{id:'orchestrator',label:'Orchestrator',model:null,source:'host'},{id:'reviewer',label:'审阅者',model:'gpt-review',source:'codex'}],tasks:[{id:'thread-secret',role:'reviewer',title:'检查状态同步',status:'completed',turns:[{goal:'请检查这一轮。',answers:['已修复。\\n文件：src/state.ts:12']},{goal:'再确认测试。',answers:['测试通过。']}],truncated:false}],truncated:false};
const editorReceipt=(token='A'.repeat(43))=>({token,active:'review',revision:'f'.repeat(64),model:null,modelPolicy:'account-catalog',presets:[
 {id:'default',bindings:{explorer:{provider:'antigravity',tier:'inherit'},reviewer:{provider:'codex',model:null},oracle:{provider:'antigravity',tier:'pro'}}},
 {id:'review',bindings:{explorer:{provider:'antigravity',tier:'flash'},reviewer:{provider:'codex',model:'gpt-review'},oracle:{provider:'antigravity',tier:'pro'}}}
]});
const catalogReceipt={revision:'a'.repeat(64),templates:[
 {id:'mixed-team',bindings:{explorer:{provider:'antigravity',tier:'flash'},reviewer:{provider:'codex',model:'gpt-review'},oracle:{provider:'antigravity',tier:'pro'}}},
 {id:'default',bindings:{explorer:{provider:'antigravity',tier:'inherit'},reviewer:{provider:'codex',model:null},oracle:{provider:'antigravity',tier:'pro'}}},
 {id:'shared-review',bindings:{explorer:{provider:'antigravity',tier:'pro'},reviewer:{provider:'codex',model:'gpt-review'},oracle:{provider:'antigravity',tier:'flash'}}},
 {id:'custom-review',bindings:{explorer:{provider:'antigravity',tier:'flash'},reviewer:{provider:'codex',model:'gpt-review'},oracle:{provider:'antigravity',tier:'pro'}}}
]};
const modelsReceipt={status:'ready',source:'siwc',modelPolicy:'account-catalog',defaultModel:'siwc-model-pro',models:[{id:'siwc-model-pro',label:'SIWC Model Pro',selectable:true,hidden:false,efforts:['minimal','none','low','medium','high','xhigh','max','balanced','reasoning_v2']},{id:'siwc-model-fast',label:'SIWC Model Fast',selectable:true,hidden:false}]};
function send(s,data){s.event({_meta:{'gg/teamHistory':data}})}
function openConfig(s){s.elements.get('#edit-config').click();s.elements.get('#settings-templates').click()}
function closeConfig(s){s.elements.get('#edit-cancel').onclick?.()}
function field(root,aria){if(root.attributes?.['aria-label']===aria)return root;for(const c of root.children||[]){const found=field(c,aria);if(found)return found}return null}
function button(root,label){if(root.attributes?.['aria-label']===label&&root.onclick)return root;for(const c of root.children||[]){const found=button(c,label);if(found)return found}return null}
function buttonText(root,label){if(root.textContent===label&&root.onclick)return root;for(const c of root.children||[]){const found=buttonText(c,label);if(found)return found}return null}
function authorizeWrite(s,catalog){
 const request=s.sent.filter(x=>x.m.params?.name==='team_template_begin').at(-1).m;
 s.recv({id:request.id,result:{_meta:{'gg/templateEditor':{token:'T'.repeat(43),catalog}}}});
}
function beginEditor(s,receipt,catalogData=catalogReceipt){
 openConfig(s);
 const accountCall=s.sent.find(x=>x.m.params?.name==='team_account_status_read')?.m;
 if(accountCall)s.recv({id:accountCall.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});
 const catalogCall=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read')?.m;
 if(catalogCall)s.recv({id:catalogCall.id,result:{_meta:{'gg/modelCatalog':modelsReceipt,'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
 const read=s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name==='team_template_catalog_read').at(-1)?.m;
  if(read)s.recv({id:read.id,result:{_meta:{'gg/templateCatalog':catalogData}}});
 const call=s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name==='team_preset_begin').at(-1).m;
 assert.deepEqual(JSON.parse(JSON.stringify(call.params.arguments)),{action:'edit'});
 s.recv({id:call.id,result:{_meta:{'gg/presetEditor':receipt}}});
 return call
}
test('history is an opt-in snapshot with role list, short-title navigation and retained per-turn Q/A',()=>{
 const s=setup();assert.equal(s.posts.find(x=>x.m.method==='ui/notifications/initialized').targetOrigin,'*');send(s,sample);
   const root=s.elements.get('#content');assert.equal(root.hidden,false);assert.match(root.textContent,/Orchestrator.*原生agy.*审阅者.*Codex · gpt-review.*检查状态同步/s);assert.equal(root.children.length,2);assert.equal(root.children[0].children[0].attributes['aria-expanded'],'false');assert.equal(s.elements.get('#scope').textContent,'');assert.doesNotMatch(root.textContent,/thread-secret/);
   assert.match(html, /\.roster\{display:grid;grid-template-columns:minmax\(0,1fr\)/);
   assert.match(html, /\.roster\[hidden\]\{display:none\}/);
  assert.equal(s.elements.get('.roster').hidden,true);assert.equal((root.textContent.match(/Orchestrator/g)||[]).length,1);
 const taskButton=root.children[1].children[1].children[0];taskButton.onclick();assert.match(root.textContent,/主管/);assert.match(root.textContent,/请检查这一轮.*已修复。.*src\/state.ts:12.*主管.*测试通过/s);
 root.children[0].children[0].onclick();assert.match(root.textContent,/检查状态同步/);assert.doesNotMatch(root.textContent,/请检查这一轮/);assert.equal(root.children[1].children[0].attributes['aria-expanded'],'true');
 root.children[0].children[0].onclick();assert.match(root.textContent,/原生角色；此快照没有保留的任务/);assert.doesNotMatch(root.textContent,/任务\s*已完成/);
  assert.equal(s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name!=='team_pending_config').length,0);
});
test('running task keeps its model when the role selects another model for subsequent dispatch',()=>{
 const s=setup();
 send(s,{...sample,tasks:[{...sample.tasks[0],status:'running',requestedModel:'gpt-original'}]});
 const reviewer=s.elements.get('#content').children[1].children[0];
 assert.match(reviewer.textContent,/Codex · gpt-review/);assert.doesNotMatch(reviewer.textContent,/下次派工/);
 assert.match(reviewer.textContent,/(?:执行中|同步时进行中) · gpt-original（已请求）/);
});
test('visible live task spins without a model and stops after its terminal snapshot',()=>{
 const s=setup(),root=s.elements.get('#content');
 const live={...sample,tasks:[{...sample.tasks[0],status:'running',model:null,requestedModel:null}]};
 const active=()=>root.children[1].children[1].children[0].children[1].className.includes('activity-running');
 send(s,live);assert.equal(active(),false);
 s.event({_meta:{'gg/teamHistory':live,'gg/activityLease':'lease-A'}});assert.equal(active(),true);
 s.advance(1249);const reads=()=>s.sent.filter(x=>x.m.params?.name==='team_activity_read');assert.equal(reads().length,0);
 s.advance(1);assert.equal(reads().length,1);
 s.recv({id:reads()[0].m.id,result:{_meta:{'gg/teamHistory':sample}}});assert.equal(active(),false);
});
test('turn status distinguishes partial generation from final output and rejects unknown values',()=>{
 const s=setup(),live={...sample,tasks:[{...sample.tasks[0],turns:[{goal:'live',answers:['partial'],status:'running'},{goal:'done',answers:['final'],status:'completed'}]}]};
 send(s,live);s.elements.get('#content').children[1].children[1].children[0].onclick();
 assert.match(s.elements.get('#content').textContent,/审阅者.*partial.*审阅者.*final/s);
 send(s,{...live,tasks:[{...live.tasks[0],turns:[{goal:'bad',answers:[],status:'surprising'}]}]});
  assert.match(s.elements.get('#notice').textContent,/无法显示团队状态/);
});
test('preset editor is receipt-gated; selecting a base and one Apply selects its unchanged snapshot',()=>{
 const s=setup();send(s,sample);
  assert.equal(s.elements.get('#preset-editor').hidden,true);
  assert.equal(s.elements.get('#preset-controls').hidden,true);
  assert.match(html,/id="current-config-name"/);
  const receipt=editorReceipt();
  const chosen=receipt.presets.find(p=>p.id==='default');chosen.bindings.reviewer={provider:'codex',model:'siwc-model-fast'};
  const catalog={...catalogReceipt,templates:catalogReceipt.templates.map(t=>t.id==='default'?{...t,bindings:chosen.bindings}:t)};
  beginEditor(s,receipt,catalog);
  const editor=s.elements.get('#preset-editor'),controls=s.elements.get('#preset-controls');
  assert.equal(editor.hidden,false);assert.equal(controls.hidden,true);
  assert.equal(s.elements.get('#draft-controls').children.length,3);
  assert.doesNotMatch(editor.textContent,/A{43}/);
  const defaultRow=s.elements.get('#template-list').children.find(x=>x.textContent.includes('default'));assert.ok(defaultRow);defaultRow.onclick();
  assert.equal(s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name==='team_preset_apply').length,0);
  s.elements.get('#template-action-apply').onclick();
  const freshBegin=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
  s.recv({id:freshBegin.id,result:{_meta:{'gg/presetEditor':receipt}}});
  s.elements.get('#draft-save').onclick();
  const action=s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name==='team_preset_apply');
  assert.equal(action.length,1);
 assert.deepEqual(JSON.parse(JSON.stringify(action[0].m.params.arguments)),{token:'A'.repeat(43),action:'select',preset:'default',revision:'f'.repeat(64)});
 assert.equal(action[0].m.params._meta,undefined);
 s.recv({id:action[0].m.id,result:{_meta:{'gg/presetEditor':{...editorReceipt('B'.repeat(43)),active:'default'},'gg/templateCatalog':catalogReceipt}}});
  assert.equal(editor.hidden,true);assert.doesNotMatch(editor.textContent,/A{43}/);
 assert.doesNotMatch(editor.textContent,/B{43}/);
    assert.equal(s.elements.get('#current-config-name').textContent,'默认配置');
 assert.doesNotMatch(html,/private-token|rotated-token/);
});
test('ordinary roster receipt does not authorize edits; opening configuration begins in place and refusal preserves tasks',()=>{
 const s=setup();s.event({_meta:{'gg/teamHistory':sample,'gg/presetEditor':editorReceipt()}});
 assert.equal(s.elements.get('#preset-editor').hidden,true);
 assert.equal(s.elements.get('#preset-controls').hidden,true);
 assert.equal(s.elements.get('#content').hidden,false);
 openConfig(s);
 const row=s.elements.get('#draft-controls').children[0];field(row,'Explorer 执行方式').value='codex';field(row,'Explorer 执行方式').onchange();
 const call=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 assert.deepEqual(JSON.parse(JSON.stringify(call.params)),{name:'team_preset_begin',arguments:{action:'edit'}});
 s.recv({id:call.id,error:{message:'editor expired'}});
 assert.equal(s.elements.get('#content').hidden,false);assert.match(s.elements.get('#content').textContent,/检查状态同步/);
  assert.equal(s.elements.get('#preset-message').hidden,true);
 assert.equal(field(s.elements.get('#draft-controls').children[0],'Explorer 执行方式').value,'codex');
 assert.equal(s.elements.get('#preset-editor').hidden,false);assert.equal(s.elements.get('#preset-confirm').hidden,true);
 assert.equal(s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name==='team_preset_begin').length,1);
 assert.equal(s.sent.filter(x=>/open|tab/i.test(x.m.method||'')).length,0);
});
test('cold pane immediately exposes local unknown draft; refused repeated begin preserves edits and cannot apply',()=>{
 const s=setup();assert.equal(s.elements.get('#preset-editor').hidden,true);
 s.event({structuredContent:{view:'welcome'}});
 const models=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m;
 s.recv({id:models.id,result:{_meta:{'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
 openConfig(s);const row=s.elements.get('#draft-controls').children[0];const first=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 field(row,'Explorer 执行方式').value='codex';field(row,'Explorer 执行方式').onchange();
 s.recv({id:first.id,error:{message:'unbound'}});
 assert.equal(s.elements.get('#preset-editor').hidden,false);
 assert.equal(field(s.elements.get('#draft-controls').children[0],'Explorer 执行方式').value,'codex');
  assert.equal(s.elements.get('#draft-save').disabled,true);assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,0);
  assert.equal(s.elements.get('#preset-message').hidden,true);
  assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,0);
});
test('context switch revokes a pending begin receipt without opening stale editor',()=>{
 const s=setup();send(s,sample);openConfig(s);
 const call=s.sent.find(x=>x.m.params?.name==='team_preset_begin').m;
 s.event({conversationId:'changed'},s.parent,'ui/notifications/host-context-changed');
 s.recv({id:call.id,result:{_meta:{'gg/presetEditor':editorReceipt()}}});
 assert.equal(s.elements.get('#preset-editor').hidden,true);
 assert.equal(s.elements.get('#preset-controls').hidden,true);
  assert.equal(s.elements.get('#preset-editor').open,false);
 assert.equal(s.elements.get('.roster').hidden,true);
 assert.match(s.elements.get('#notice').textContent,/上下文已变化/);
});
test('fresh team delivery discards only the local draft with an explicit notice',()=>{
 const s=setup();send(s,sample);const before={...sample,tasks:[...sample.tasks,{...sample.tasks[0],id:'new-task',title:'新任务'}]};
 openConfig(s);const begin=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 s.elements.get('#draft-name').value='unsaved';s.elements.get('#draft-name').oninput();
 s.event({_meta:{'gg/teamHistory':before}});
 assert.equal(s.elements.get('#content').hidden,false);assert.match(s.elements.get('#content').textContent,/新任务/);
 assert.equal(s.elements.get('#draft-name').value,'');
 assert.match(s.elements.get('#preset-message').textContent,/未保存的本地草稿已清除/);
 s.recv({id:begin.id,result:{_meta:{'gg/presetEditor':editorReceipt(),'gg/templateCatalog':catalogReceipt}}});
 assert.equal(s.elements.get('#preset-controls').hidden,true);
});
test('begin failure preserves named role/model draft; unavailable binding waits, enrolled binding retries once and receipt alone authorizes edits',()=>{
 const s=setup();send(s,sample);openConfig(s);
 const begin1=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 const account=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m,catalog=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m;
 s.recv({id:account.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});
 s.recv({id:catalog.id,result:{_meta:{'gg/modelCatalog':modelsReceipt,'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
 let reviewer=s.elements.get('#draft-controls').children[1];field(reviewer,'Reviewer 执行方式').value='codex';field(reviewer,'Reviewer 执行方式').onchange();
  field(reviewer,'Reviewer ChatGPT 订阅模型').value='siwc-model-fast';field(reviewer,'Reviewer ChatGPT 订阅模型').onchange();
  const explorer=s.elements.get('#draft-controls').children[0];field(explorer,'Explorer 宿主派工档位').value='pro';field(explorer,'Explorer 宿主派工档位').onchange();
 s.elements.get('#draft-name').value='当前对话草稿';s.elements.get('#draft-name').oninput();
 s.recv({id:begin1.id,error:{message:'conversation not enrolled'}});
  assert.equal(s.elements.get('#draft-save').disabled,true);assert.equal(s.elements.get('#preset-message').hidden,true);
 const before=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').length;
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'fresh-authorized','gg/editorBinding':{status:'unavailable'}}});
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_begin').length,before);
  assert.equal(s.elements.get('#preset-message').hidden,true);
 assert.equal(s.elements.get('#draft-name').value,'当前对话草稿');
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'fresh-authorized-2','gg/editorBinding':{status:'enrolled'}}});
 const begin2=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;assert.notEqual(begin2.id,begin1.id);
 assert.deepEqual(JSON.parse(JSON.stringify(begin2.params.arguments)),{action:'edit'});
     assert.match(s.elements.get('#draft-status').textContent,/尚未获准应用/);
 assert.equal(s.elements.get('#draft-save').disabled,true);assert.equal(s.elements.get('#draft-name').value,'当前对话草稿');
 reviewer=s.elements.get('#draft-controls').children[1];assert.equal(field(reviewer,'Reviewer 执行方式').value,'codex');assert.equal(field(reviewer,'Reviewer ChatGPT 订阅模型').value,'siwc-model-fast');
  assert.equal(field(s.elements.get('#draft-controls').children[0],'Explorer 宿主派工档位').value,'pro');
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'fresh-authorized-3','gg/editorBinding':{status:'enrolled'}}});
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_begin').length,before+1,'fresh enrolled events trigger at most one automatic retry per open');
 s.recv({id:begin2.id,error:{message:'authorization still unavailable'}});
 assert.equal(s.elements.get('#preset-message').hidden,true);
 s.elements.get('#draft-save').onclick();
 const begin3=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 assert.equal(s.elements.get('#draft-save').disabled,true);
 s.recv({id:begin3.id,result:{_meta:{'gg/presetEditor':editorReceipt(),'gg/templateCatalog':catalogReceipt}}});
  assert.equal(s.elements.get('#draft-save').disabled,false,'a valid edit receipt authorizes Apply within the open editor');
 assert.equal(s.elements.get('#draft-name').value,'当前对话草稿');
 reviewer=s.elements.get('#draft-controls').children[1];assert.equal(field(reviewer,'Reviewer 执行方式').value,'codex');assert.equal(field(reviewer,'Reviewer ChatGPT 订阅模型').value,'siwc-model-fast');
  assert.equal(field(s.elements.get('#draft-controls').children[0],'Explorer 宿主派工档位').value,'pro');
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,1,'explicit apply proceeds after fresh permission');
});
test('history presence or an activity lease alone never triggers the editor retry',()=>{
 const s=setup();send(s,sample);openConfig(s);const first=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 s.recv({id:first.id,error:{message:'not yet enrolled'}});const before=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').length;
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'replay-or-live-lease'}});
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_begin').length,before);
 assert.equal(s.elements.get('#draft-save').disabled,true);
});
test('conversation change clears retained local draft and revokes a late begin receipt',()=>{
 const s=setup();send(s,sample);openConfig(s);const begin=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 const row=s.elements.get('#draft-controls').children[0];field(row,'Explorer 执行方式').value='codex';field(row,'Explorer 执行方式').onchange();
 s.elements.get('#draft-name').value='conversation A private draft';s.elements.get('#draft-name').oninput();
 s.event({conversationId:'conversation-B'},s.parent,'ui/notifications/host-context-changed');
 assert.equal(s.elements.get('#draft-name').value,'');assert.equal(field(s.elements.get('#draft-controls').children[0],'Explorer 执行方式').value,'');
 s.recv({id:begin.id,result:{_meta:{'gg/presetEditor':editorReceipt()}}});
 assert.equal(s.elements.get('#preset-controls').hidden,true);assert.equal(s.elements.get('#draft-name').value,'');
 assert.doesNotMatch(s.elements.get('#draft-controls').textContent,/conversation A private draft/);
});
test('one Apply gesture sends edited bindings without overwriting inherited template; failure keeps draft',()=>{
   const s=setup();send(s,sample);beginEditor(s,editorReceipt());
   const row=s.elements.get('#draft-controls').children[0];field(row,'Explorer 宿主派工档位').value='pro';field(row,'Explorer 宿主派工档位').onchange();
   s.elements.get('#draft-save').onclick();
   const call=s.sent.filter(x=>x.m.params?.name==='team_preset_apply').at(-1).m;
   assert.deepEqual(JSON.parse(JSON.stringify(call.params.arguments)),{token:'A'.repeat(43),action:'save',preset:'Panel configuration',revision:'f'.repeat(64),bindings:{explorer:{provider:'antigravity',tier:'pro'},reviewer:{provider:'codex',model:'gpt-review'},oracle:{provider:'antigravity',tier:'pro'}}});
   s.recv({id:call.id,error:{message:'revision conflict'}});
   assert.equal(field(s.elements.get('#draft-controls').children[0],'Explorer 宿主派工档位').value,'pro');
  assert.match(s.elements.get('#preset-message').textContent,/草稿仍保留/);
 });
test('template browsing reads the catalog without acquiring a write capability',()=>{
 const s=setup();assert.equal(s.sent.some(x=>x.m.params?.name==='team_template_begin'),false);
 openConfig(s);
 assert.equal(s.sent.some(x=>x.m.params?.name==='team_template_begin'),false);
 assert.ok(s.sent.some(x=>x.m.params?.name==='team_template_catalog_read'));
 assert.equal(s.elements.get('#preset-controls').hidden,true);
 assert.doesNotMatch(html,/id="template-apply"/);
});
test('save as new template is opt-in and never applies or activates it',()=>{
 const s=setup();send(s,sample);beginEditor(s,editorReceipt());
 s.elements.get('#template-create-open').onclick();
 s.elements.get('#template-name').value='fresh-template';
 s.elements.get('#template-name-continue').onclick();
 assert.equal(s.elements.get('#template-work-view').hidden,false);
 s.elements.get('#template-work-save').onclick();
 authorizeWrite(s,catalogReceipt);
 const call=s.sent.filter(x=>x.m.params?.name==='team_template_apply').at(-1).m;
 assert.equal(call.params.arguments.action,'create');
 assert.equal(call.params.arguments.preset,'fresh-template');
 assert.deepEqual(JSON.parse(JSON.stringify(call.params.arguments.definition)),{base:null,agents:{}});
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,0);
 const refreshed={revision:'b'.repeat(64),templates:[...catalogReceipt.templates,{id:'fresh-template',bindings:editorReceipt().presets[0].bindings,definition:{base:null,agents:{}}}]};
 s.recv({id:call.id,result:{_meta:{'gg/templateCatalog':refreshed}}});
 assert.match(s.elements.get('#template-work-status').textContent,/已保存模板“fresh-template”/);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,0);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_template_begin').length,1,'no unused permission is acquired after saving');
});
  test('configuration surface has no standalone pending card or sync timestamp; templates stay under 模板',()=>{
   assert.doesNotMatch(html,/<section class="pending-team"/);
 assert.match(html,/继承模板/);
   assert.doesNotMatch(html,/自动更新 · 上次同步|最近同步的预设|最近同步：</);
 assert.match(html,/当前配置/);
  });
  test('neutral welcome tries scoped begin first; rejected begin lets one Apply stage the default for next new chat',()=>{
   const s=setup();
    s.event({structuredContent:{view:'welcome'}});
   assert.match(s.elements.get('.roster').textContent,/Orchestrator原生agy/);
   const begin=s.sent.find(x=>x.m.params?.name==='team_preset_begin')?.m;
   assert.ok(begin);assert.deepEqual(JSON.parse(JSON.stringify(begin.params.arguments)),{action:'edit'});
   const account=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
   const models=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m;
   s.recv({id:account.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'disconnected',planAuthorized:false}}}});
   const defaultBindings=editorReceipt().presets[0].bindings;
   s.recv({id:models.id,result:{_meta:{'gg/modelCatalog':modelsReceipt,'gg/defaultPreset':{id:'default',bindings:defaultBindings}}}});
   s.recv({id:begin.id,error:{message:'no bound view'}});
    assert.equal(s.elements.get('#draft-save').disabled,true,'Apply is not exposed before Edit');
    assert.equal(s.sent.some(x=>x.m.params?.name==='team_account_connect_start'),false,'welcome does not force account login');
    assert.equal(s.sent.some(x=>x.m.params?.name==='team_template_begin'),false,'no template-manager authorization required');
    openConfig(s);
    const editBegin=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
    s.recv({id:editBegin.id,error:{message:'still unbound'}});
    s.elements.get('#draft-save').onclick();
   const stage=s.sent.filter(x=>x.m.params?.name==='team_pending_config').at(-1).m;
   assert.deepEqual(JSON.parse(JSON.stringify(stage.params.arguments)),{action:'stage',preset:'default',bindings:defaultBindings,confirm:true});
   s.recv({id:stage.id,result:{_meta:{'gg/pendingTeam':{pending:{id:'welcome_pending_12345',expiresAt:1798761600000,preset:'default',bindings:defaultBindings}}}}});
   assert.equal(s.elements.get('#preset-editor').hidden,true);
   assert.equal(s.elements.get('#preset-message').hidden,false);
   assert.match(s.elements.get('#preset-message').textContent,/已为下一个新对话准备配置“default”/);
   openConfig(s);
   assert.equal(s.elements.get('#template-list-view').hidden,false);
  });

test('welcome template actions return home only after the matching application receipt',()=>{
 for(const saveFirst of [false,true]){
  const s=setup(),node=id=>s.elements.get('#'+id);
  const last=name=>s.sent.filter(x=>x.m.params?.name===name).at(-1).m;
  const bindings={explorer:{provider:'codex',model:'siwc-model-pro'},reviewer:{provider:'antigravity',tier:'pro'},oracle:{provider:'antigravity',tier:'flash'}};
  const catalog={revision:'a'.repeat(64),templates:[{id:'Ready',bindings,definition:{base:null,agents:bindings}}]};
  s.event({structuredContent:{view:'welcome'}});
  s.recv({id:last('team_preset_begin').id,error:{message:'unbound'}});
  openConfig(s);
  s.recv({id:last('team_preset_begin').id,error:{message:'unbound'}});
  s.recv({id:last('team_template_catalog_read').id,result:{_meta:{'gg/templateCatalog':catalog}}});
  node('template-list').children[0].onclick();
  if(saveFirst){
   node('template-action-edit').onclick();
   node('template-work-save-apply').onclick();
   authorizeWrite(s,catalog);
   // 宿主可以重新排列角色及绑定字段，保存回执仍代表同一份配置。
   const reordered={oracle:bindings.oracle,reviewer:bindings.reviewer,explorer:{model:'siwc-model-pro',provider:'codex'}};
   const saved={revision:'b'.repeat(64),templates:[{id:'Ready',bindings,definition:{base:null,agents:reordered}}]};
   s.recv({id:last('team_template_apply').id,result:{_meta:{'gg/templateCatalog':saved}}});
  }else node('template-action-apply').onclick();
  const stage=last('team_pending_config');
  assert.equal(stage.params.arguments.action,'stage');
  assert.equal(node('preset-editor').hidden,false);
  assert.equal(node(saveFirst?'template-work-view':'template-action-view').hidden,false);
  s.recv({id:stage.id,result:{_meta:{'gg/pendingTeam':{pending:{id:'welcome_pending_12345',expiresAt:Date.now()+300000,preset:'Ready',bindings}}}}});
  assert.equal(node('preset-editor').hidden,true);
  assert.equal(node('preset-message').hidden,false);
  assert.match(node('preset-message').textContent,/下一个新对话.*Ready/);
  assert.match(s.elements.get('.roster').textContent,/ExplorerCodex · siwc-model-pro/);
 }
});
 test('bound replay with failed editor begin cannot fall back to global pending stage',()=>{
  const s=setup();send(s,sample);openConfig(s);
  const begin=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
  s.recv({id:begin.id,error:{message:'replay is not authorized'}});
  assert.equal(s.elements.get('#draft-save').disabled,true);
  s.elements.get('#draft-save').onclick();
  assert.equal(s.sent.some(x=>x.m.params?.name==='team_pending_config'&&x.m.params.arguments.action==='stage'),false);
 });
 test('welcome with established editor owner cannot stage globally after scoped begin failure',()=>{
   const s=setup();s.event({structuredContent:{view:'welcome'},_meta:{'gg/editorBinding':{status:'unavailable'}}});
  const begin=s.sent.find(x=>x.m.params?.name==='team_preset_begin').m;
  s.recv({id:begin.id,error:{message:'scoped editor unavailable'}});
  s.elements.get('#draft-save').onclick();
  assert.equal(s.sent.some(x=>x.m.params?.name==='team_pending_config'&&x.m.params.arguments.action==='stage'),false);
 });
 test('ambiguous or error welcome does not enable Apply or stage configuration',()=>{
  const s=setup();s.event({result:{isError:true,structuredContent:{view:'welcome'}}});
  s.elements.get('#draft-save').onclick();
  assert.equal(s.sent.some(x=>x.m.params?.name==='team_preset_begin'),false);
  assert.equal(s.sent.some(x=>x.m.params?.name==='team_pending_config'&&x.m.params.arguments.action==='stage'),false);
 });
 test('pending status rejects invalid epoch and malformed or null bindings without throwing',()=>{
  const base={id:'pending_id_1234567890',expiresAt:1798761600000,preset:'review',bindings:editorReceipt().presets[0].bindings};
  for(const pending of [{...base,expiresAt:'2027-01-01T00:00:00Z'},{...base,expiresAt:8640000000000001},{...base,bindings:null},{...base,bindings:{...base.bindings,reviewer:null}}]){
   const s=setup(),read=s.sent.find(x=>x.m.params?.name==='team_pending_config').m;
   s.recv({id:read.id,result:{_meta:{'gg/pendingTeam':{pending}}}});
   assert.match(s.elements.get('#pending-team-status').textContent,/未能确认/);
  }
 });
test('inactive editor receipt stays un-authorized and failed apply preserves the local draft',()=>{
 const s=setup();send(s,sample);openConfig(s);let begin=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;assert.deepEqual(JSON.parse(JSON.stringify(begin.params.arguments)),{action:'edit'});s.recv({id:begin.id,result:{_meta:{'gg/presetEditor':{...editorReceipt(),active:false}}}});
 assert.equal(s.elements.get('#preset-editor').hidden,false);assert.equal(s.elements.get('#preset-controls').hidden,true);
 beginEditor(s,editorReceipt());const draft=s.elements.get('#draft-controls').children[0];field(draft,'Explorer 执行方式').value='codex';field(draft,'Explorer 执行方式').onchange();s.elements.get('#draft-name').value='kept';s.elements.get('#draft-name').oninput();s.elements.get('#draft-save').onclick();
  assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,1);
  const call=s.sent.find(x=>x.m.method==='tools/call'&&x.m.params.name==='team_preset_apply').m;
 s.recv({id:call.id,error:{message:'revision conflict'}});
 assert.equal(s.elements.get('#preset-editor').hidden,false);
 assert.equal(s.elements.get('#preset-controls').hidden,true);
 assert.equal(s.elements.get('#draft-name').value,'kept');
 assert.equal(field(s.elements.get('#draft-controls').children[0],'Explorer 执行方式').value,'codex');
 assert.match(s.elements.get('#preset-message').textContent,/本地草稿仍保留/);
});
test('configuration disclosure starts collapsed and renders only live account models or disabled service-hidden entries',()=>{
 const s=setup();assert.equal(s.elements.get('#preset-editor').open,false);assert.equal(s.elements.get('#draft-controls').children.length,3);
  assert.match(s.elements.get('#draft-status').textContent,/选择模板|正在读取/);
 openConfig(s);const call=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m;const status=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;assert.deepEqual(JSON.parse(JSON.stringify(call.params.arguments)),{});
  s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});
 s.recv({id:call.id,result:{_meta:{'gg/modelCatalog':modelsReceipt,'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
  assert.match(s.elements.get('#draft-status').textContent,/默认配置：default/);
 const row=s.elements.get('#draft-controls').children[1],provider=field(row,'Reviewer 执行方式');provider.value='codex';provider.onchange();
  const models=field(row,'Reviewer ChatGPT 订阅模型');assert.deepEqual(models.children.map(o=>o.value),['siwc-model-pro','siwc-model-fast']);
 assert.equal(models.children.every(o=>o.disabled),false);assert.doesNotMatch(models.textContent,/选择|请输入|未知/);
 assert.match(row.textContent,/ChatGPT 订阅模型/);assert.doesNotMatch(row.textContent,/编辑预设/);
 provider.value='antigravity';provider.onchange();assert.match(row.textContent,/宿主派工档位/);
 assert.equal(s.sent.filter(x=>/open|tab/i.test(x.m.method||'')).length,0);
});
test('pinned policy exposes returned selectable IDs only, keeps hidden items visible but disabled, and failed reads never invent options',()=>{
 const s=setup();openConfig(s);let call=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m,status=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
 s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});
  s.recv({id:call.id,result:{_meta:{'gg/modelCatalog':{status:'ready',source:'siwc',modelPolicy:'pinned',models:[{id:'visible-model',label:'Visible',selectable:true,hidden:false},{id:'hidden-model',label:'Hidden',selectable:true,hidden:true}]},'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
 let row=s.elements.get('#draft-controls').children[0];field(row,'Explorer 执行方式').value='codex';field(row,'Explorer 执行方式').onchange();
 let models=field(row,'Explorer ChatGPT 订阅模型');assert.deepEqual(models.children.map(o=>o.value),['visible-model','hidden-model']);assert.equal(models.children[1].disabled,true);assert.match(models.children[1].textContent,/服务隐藏/);
 const t=setup();openConfig(t);call=t.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m;t.recv({id:call.id,error:{message:'not connected'}});
 row=t.elements.get('#draft-controls').children[0];field(row,'Explorer 执行方式').value='codex';field(row,'Explorer 执行方式').onchange();models=field(row,'Explorer ChatGPT 订阅模型');assert.equal(models.children.length,0);
 assert.match(t.elements.get('#draft-status').textContent,/无法读取已接入账户的模型目录/);assert.equal(t.sent.filter(x=>x.m.params?.name==='team_model_catalog_read').length,1);
});
test('SIWC plugin-account status negotiates only trusted versioned metadata; legacy Codex status is never plugin login',()=>{
  const s=setup();openConfig(s);const request=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
 assert.match(s.elements.get('#account-status').textContent,/正在安全读取 SIWC/);
  s.recv({id:request.id,result:{_meta:{'gg/accountStatus':{account:'chatgpt'},'gg/accountCommands':{login:'codex login',logout:'codex logout'}}}});
 assert.match(s.elements.get('#account-status').textContent,/旧版服务未提供|未提供 SIWC/);
 assert.doesNotMatch(s.elements.get('#account-actions').textContent,/codex|退出|连接插件账号/);
 assert.equal(s.elements.get('#account-actions').children.length,1);
 for(const [pluginAccount,pattern] of [
   [{version:1,status:'connected',planAuthorized:true},/已连接，已允许使用 ChatGPT 订阅/],
   [{version:1,status:'connected',planAuthorized:false},/已连接，但尚未允许使用 ChatGPT 订阅/],
  [{version:1,status:'disconnected',planAuthorized:false},/未连接/],
  [{version:1,status:'unknown',planAuthorized:false},/状态未知/],
  [{version:2,status:'connected',planAuthorized:true},/状态未知/],
  [{version:1,status:'connected',planAuthorized:'true'},/状态未知/],
 ]){openConfig(s);const call=s.sent.filter(x=>x.m.params?.name==='team_account_status_read').at(-1).m;s.recv({id:call.id,result:{_meta:{'gg/pluginAccount':pluginAccount}}});assert.match(s.elements.get('#account-status').textContent,pattern)}
});
test('connected SIWC logout accepts only canonical local confirmation URL and opens only on click',()=>{
 const s=setup();openConfig(s);const call=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
 const controlPage='http://127.0.0.1:52341/confirm/'+'A'.repeat(43);
 s.recv({id:call.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true,controlPage}}}});
 const root=s.elements.get('#account-actions');assert.match(root.textContent,/断开插件账号/);assert.match(root.textContent,/不会退出或更改官方 Codex/);assert.match(root.textContent,/原生 Gemini/);assert.match(root.textContent,/本机私密账号控制页/);
 assert.equal(button(root,'连接 ChatGPT'),null);
 assert.equal(s.sent.filter(x=>x.m.method==='ui/open-link').length,0);
 const action=button(root,'前往确认断开');assert.ok(action);action.onclick();
 const openRequest=s.sent.filter(x=>x.m.method==='ui/open-link').at(-1).m;assert.ok(openRequest.id!==undefined&&openRequest.id!==null&&String(openRequest.id).length>0);
 assert.deepEqual(JSON.parse(JSON.stringify(openRequest)),{jsonrpc:'2.0',id:openRequest.id,method:'ui/open-link',params:{url:controlPage}});
 assert.match(s.elements.get('#account-link-feedback').textContent,/正在请求宿主/);
 s.recv({id:openRequest.id,error:{code:-32601,message:'unsupported'}});assert.match(s.elements.get('#account-link-feedback').textContent,/宿主拒绝|支持 ui\/open-link/);assert.doesNotMatch(s.elements.get('#account-link-feedback').textContent,/127\.0\.0\.1|A{10}/);
 action.onclick();const isErrorRequest=s.sent.filter(x=>x.m.method==='ui/open-link').at(-1).m;assert.notEqual(isErrorRequest.id,openRequest.id);
 s.recv({id:isErrorRequest.id,result:{isError:true,content:[{type:'text',text:'unsupported'}]}});assert.match(s.elements.get('#account-link-feedback').textContent,/宿主拒绝/);assert.doesNotMatch(s.elements.get('#account-link-feedback').textContent,/127\.0\.0\.1|A{10}/);
 action.onclick();const retry=s.sent.filter(x=>x.m.method==='ui/open-link').at(-1).m;assert.notEqual(retry.id,isErrorRequest.id);
 s.recv({id:retry.id,result:{}});assert.match(s.elements.get('#account-link-feedback').textContent,/宿主已接受/);assert.equal(action.disabled,false);
   assert.equal(s.sent.filter(x=>x.m.method==='tools/call'&&!['team_account_status_read','team_model_catalog_read','team_preset_begin','team_pending_config','team_template_begin','team_template_apply','team_template_catalog_read','team_history_maintenance'].includes(x.m.params.name)).length,0);
 for(const unsafe of ['http://localhost:52341/confirm/'+'A'.repeat(43),'https://127.0.0.1:52341/confirm/'+'A'.repeat(43),'http://127.0.0.1:52341/#'+'A'.repeat(43),'http://127.0.0.1:52341/confirm/'+'A'.repeat(43)+'?x=1','http://user@127.0.0.1:52341/confirm/'+'A'.repeat(43),'http://127.0.0.1:4444/confirm/bad']){
  openConfig(s);const next=s.sent.filter(x=>x.m.params?.name==='team_account_status_read').at(-1).m;s.recv({id:next.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true,controlPage:unsafe}}}});assert.doesNotMatch(s.elements.get('#account-actions').textContent,/前往确认断开/);assert.match(s.elements.get('#account-actions').textContent,/控制页暂不可用/)
 }
});
test('disconnected one-click OAuth requests start only on click and opens validated official URL without claim or leakage',()=>{
 const s=setup();openConfig(s);const status=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
 s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'disconnected',planAuthorized:false}}}});
 const connect=button(s.elements.get('#account-actions'),'连接 ChatGPT');assert.ok(connect);assert.match(s.elements.get('#account-actions').textContent,/官方 ChatGPT 登录/);assert.doesNotMatch(s.elements.get('#account-actions').textContent,/127\.0\.0\.1|auth\.openai\.com/);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').length,0);
 connect.onclick();const start=s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').at(-1).m;
 assert.ok(start.id!==undefined&&start.id!==null);assert.deepEqual(JSON.parse(JSON.stringify(start.params.arguments)),{});
 assert.equal(s.sent.filter(x=>x.m.method==='ui/open-link').length,0);
 const params=new URLSearchParams({state:'state-abc123',nonce:'nonce-def456',code_challenge:'challenge-xyz789',code_challenge_method:'S256',redirect_uri:'http://127.0.0.1:54321/oauth/callback'});const authUrl='https://auth.openai.com/api/accounts/authorize?'+params;
 s.recv({id:start.id,result:{_meta:{'gg/pluginLogin':{authorizationUrl:authUrl,other:'must-ignore'}}}});
 const open=s.sent.filter(x=>x.m.method==='ui/open-link').at(-1).m;assert.ok(open.id!==undefined&&String(open.id).length>0);assert.equal(open.params.url,authUrl);
 assert.doesNotMatch(s.elements.get('#account-actions').textContent,/state-abc123|nonce-def456|challenge-xyz789|127\.0\.0\.1|auth\.openai\.com/);
 assert.match(s.elements.get('#account-link-feedback').textContent,/正在请求宿主/);
 s.recv({id:open.id,result:{}});assert.match(s.elements.get('#account-link-feedback').textContent,/完成官方登录授权后返回/);
 assert.match(s.elements.get('#account-status').textContent,/未连接/);assert.doesNotMatch(s.elements.get('#account-status').textContent,/已连接/);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').length,1);
});
test('connected without subscription grant gets connection action even without a controlPage',()=>{
 const s=setup();openConfig(s);const status=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
 s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:false}}}});
 assert.match(s.elements.get('#account-status').textContent,/尚未允许使用 ChatGPT 订阅/);
 assert.ok(button(s.elements.get('#account-actions'),'连接 ChatGPT'));
 assert.equal(button(s.elements.get('#account-actions'),'前往确认断开'),null);
 const connect=button(s.elements.get('#account-actions'),'连接 ChatGPT');connect.onclick();
 assert.deepEqual(JSON.parse(JSON.stringify(s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').at(-1).m.params.arguments)),{});
});
test('OAuth URL validation rejects non-official or malformed targets, cancellation and start/open timeouts remain unconfirmed',()=>{
 const s=setup();openConfig(s);const status=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
 s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'disconnected',planAuthorized:false}}}});
 const connect=button(s.elements.get('#account-actions'),'连接 ChatGPT');connect.onclick();let start=s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').at(-1).m;
 s.recv({id:start.id,result:{_meta:{'gg/pluginLogin':{authorizationUrl:'https://evil.example/api/accounts/authorize?secret=do-not-show'}}}});
 assert.match(s.elements.get('#account-link-feedback').textContent,/有效的官方登录地址/);assert.doesNotMatch(s.elements.get('#account-link-feedback').textContent,/evil|secret/);assert.equal(s.sent.filter(x=>x.m.method==='ui/open-link').length,0);
 connect.onclick();start=s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').at(-1).m;s.recv({id:start.id,error:{message:'user canceled'}});
 assert.match(s.elements.get('#account-link-feedback').textContent,/取消或失败/);assert.match(s.elements.get('#account-status').textContent,/未连接/);
 connect.onclick();start=s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').at(-1).m;s.advance(10000);assert.match(s.elements.get('#account-link-feedback').textContent,/超时/);assert.equal(connect.disabled,false);
 connect.onclick();start=s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').at(-1).m;const valid='https://auth.openai.com/api/accounts/authorize?state=secret&nonce=secret&code_challenge=secret&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth';
 s.recv({id:start.id,result:{_meta:{'gg/pluginLogin':{authorizationUrl:valid}}}});const open=s.sent.filter(x=>x.m.method==='ui/open-link').at(-1).m;s.advance(10000);assert.match(s.elements.get('#account-link-feedback').textContent,/登录状态未改变/);assert.doesNotMatch(s.elements.get('#account-link-feedback').textContent,/secret|auth\.openai\.com/);
 connect.onclick();const retry=s.sent.filter(x=>x.m.params?.name==='team_account_connect_start').at(-1).m;assert.notEqual(retry.id,start.id);closeConfig(s);s.recv({id:retry.id,result:{_meta:{'gg/pluginLogin':{authorizationUrl:valid}}}});assert.doesNotMatch(s.sent.slice(-1)[0].m.method||'',/ui\/open-link/);
});
test('only connected plus authorized plugin status and SIWC-sourced independent catalog expose account models',()=>{
 const s=setup();openConfig(s);let status=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m,catalog=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m;
 s.recv({id:catalog.id,result:{_meta:{'gg/modelCatalog':{...modelsReceipt,source:'codex'}}}});
 s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});
 let row=s.elements.get('#draft-controls').children[1];field(row,'Reviewer 执行方式').value='codex';field(row,'Reviewer 执行方式').onchange();assert.equal(field(row,'Reviewer ChatGPT 订阅模型').children.length,0);
  let refresh=button(s.elements.get('#account-actions'),'重新检查插件账号与模型目录');refresh.onclick();status=s.sent.filter(x=>x.m.params?.name==='team_account_status_read').at(-1).m;catalog=s.sent.filter(x=>x.m.params?.name==='team_model_catalog_read').at(-1).m;
  s.recv({id:catalog.id,result:{_meta:{'gg/modelCatalog':modelsReceipt}}});s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});
   row=s.elements.get('#draft-controls').children[1];field(row,'Reviewer 执行方式').value='codex';field(row,'Reviewer 执行方式').onchange();assert.deepEqual(field(row,'Reviewer ChatGPT 订阅模型').children.map(x=>x.value),['siwc-model-pro','siwc-model-fast']);
  refresh=button(s.elements.get('#account-actions'),'重新检查插件账号与模型目录');refresh.onclick();status=s.sent.filter(x=>x.m.params?.name==='team_account_status_read').at(-1).m;catalog=s.sent.filter(x=>x.m.params?.name==='team_model_catalog_read').at(-1).m;
  s.recv({id:catalog.id,result:{_meta:{'gg/modelCatalog':modelsReceipt}}});s.recv({id:status.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:false}}}});
  row=s.elements.get('#draft-controls').children[1];field(row,'Reviewer 执行方式').value='codex';field(row,'Reviewer 执行方式').onchange();assert.equal(field(row,'Reviewer ChatGPT 订阅模型').children.length,0);
});
test('plugin account status read errors and stale or legacy responses never become connected claims',()=>{
 const s=setup();openConfig(s);const first=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;closeConfig(s);openConfig(s);const second=s.sent.filter(x=>x.m.params?.name==='team_account_status_read').at(-1).m;
 s.recv({id:first.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});assert.match(s.elements.get('#account-status').textContent,/正在安全读取 SIWC/);
 s.recv({id:second.id,error:{message:'read failure'}});assert.match(s.elements.get('#account-status').textContent,/读取失败/);
 openConfig(s);const third=s.sent.filter(x=>x.m.params?.name==='team_account_status_read').at(-1).m;s.advance(10000);assert.match(s.elements.get('#account-status').textContent,/取消或过期/);s.recv({id:third.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});assert.match(s.elements.get('#account-status').textContent,/取消或过期/);
});
test('real preset-control open/apply receipt round-trips through UI with authoritative active, pin and A/B scope',t=>{
 assert.deepEqual(presetBeginTool._meta.ui.visibility,['app']);
 const base=realpathSync(mkdtempSync(join(tmpdir(),'team-editor-ui-')));t.after(()=>rmSync(base,{recursive:true,force:true}));
 const project=join(base,'project'),state=join(base,'state');mkdirSync(project,{mode:0o700});mkdirSync(state,{mode:0o700});
 const a=randomUUID(),b=randomUUID(),scope=createHash('sha256').update('agent-team/conversation/v1\0').update(a).digest('hex');
 const store=presetStore(project,state,scope),pin='codex-pinned';
 store.save({preset:'review',bindings:{explorer:{provider:'antigravity',tier:'flash'},reviewer:{provider:'codex',model:pin},oracle:{provider:'antigravity',tier:'pro'}}});store.set({preset:'review'});
 const control=createPresetControl({roots:[project],stateDir:state,model:pin});
 const metaA={conversationId:a},scopeA={root:project,conversationId:a};control.enroll(scopeA,metaA);
  const s=setup();s.event({_meta:{'gg/teamHistory':{...sample,preset:'default'}}});openConfig(s);
  const accountCall=s.sent.find(x=>x.m.params?.name==='team_account_status_read').m;
  s.recv({id:accountCall.id,result:{_meta:{'gg/pluginAccount':{version:1,status:'connected',planAuthorized:true}}}});
  const catalogCall=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read').m;
   s.recv({id:catalogCall.id,result:{_meta:{'gg/modelCatalog':{status:'ready',source:'siwc',modelPolicy:'pinned',models:[{id:pin,label:pin,selectable:true,hidden:false}]},'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
 const beginCall=s.sent.find(x=>x.m.method==='tools/call'&&x.m.params.name==='team_preset_begin').m;assert.deepEqual(JSON.parse(JSON.stringify(beginCall.params.arguments)),{action:'edit'});
 const openedMeta=control.begin(beginCall.params.arguments,metaA)._meta,opened=openedMeta['gg/presetEditor'];s.recv({id:beginCall.id,result:{_meta:openedMeta}});
 assert.equal(opened.active,'review');assert.match(opened.revision,/^[0-9a-f]{64}$/);assert.match(opened.token,/^[A-Za-z0-9_-]{43}$/);
  const rows=s.elements.get('#draft-controls'),presetName='Panel configuration';
 const reviewer=rows.children[1];assert.equal(field(reviewer,'Reviewer ChatGPT 订阅模型').value,pin);
 const explorer=rows.children[0];assert.equal(explorer.children[0].textContent,'Explorer · 已知绑定');field(explorer,'Explorer 宿主派工档位').value='pro';field(explorer,'Explorer 宿主派工档位').onchange();s.elements.get('#draft-save').onclick();
  const call=s.sent.find(x=>x.m.method==='tools/call'&&x.m.params.name==='team_preset_apply').m,args=JSON.parse(JSON.stringify(call.params.arguments));
  assert.deepEqual(args,{token:opened.token,action:'save',preset:presetName,revision:opened.revision,bindings:{explorer:{provider:'antigravity',tier:'pro'},reviewer:{provider:'codex',model:pin},oracle:{provider:'antigravity',tier:'pro'}}});
 const freshMeta=control.apply(args,metaA)._meta,fresh=freshMeta['gg/presetEditor'];s.recv({id:call.id,result:{_meta:freshMeta}});
  assert.equal(fresh.active,presetName);assert.equal(s.elements.get('#current-config-name').textContent,'自定义配置');
 assert.equal(s.elements.get('#scope').textContent,'');
 const metaB={conversationId:b},scopeB={root:project,conversationId:b};control.enroll(scopeB,metaB);const openedB=control.begin({action:'edit'},metaB)._meta['gg/presetEditor'];assert.equal(openedB.active,'default');
 assert.throws(()=>control.apply({...args,token:fresh.token,revision:fresh.revision},{conversationId:b}));
 control.close();
});
test('accepts collector-sized retained bundle with full limits and controls are replaced for display',()=>{
 const roles=Array.from({length:16},(_,i)=>({id:i===0?'orchestrator':`role-${i}`,label:i===0?'Orchestrator':`角色 ${i}`,model:i===1?'large-codex-model':null,source:i===0?'host':i===1?'codex':i===2?'antigravity':'codex',...(i===2?{tier:'pro'}:{})}));
 const tasks=Array.from({length:16},(_,i)=>({id:`thread-${i}`,role:roles[i].id,title:`任务 ${i}`,status:'completed',truncated:false,turns:Array.from({length:32},(_,j)=>({goal:`请求${j}`+'g'.repeat(80),answers:[`回复${j}`+'a'.repeat(110),`第二项${j}`+'b'.repeat(110)]}))}));
 tasks[0].turns[0].answers[0]='x'.repeat(8192);
 const bundle={version:1,capturedAt:'2026-11-18T09:30:00Z',preset:'worst-case',roles,tasks,truncated:true};
 assert.ok(new TextEncoder().encode(JSON.stringify(bundle)).length<196608);
 const s=setup();send(s,bundle);const output=s.elements.get('#content').textContent;
 assert.match(output,/large-codex-model/);assert.match(output,/原生 Gemini · pro/);assert.equal(s.elements.get('#content').children.length,16);
 const control={...sample,roles:[{id:'reviewer',label:'审阅\u0001者',model:null}],tasks:[{...sample.tasks[0],role:'reviewer',turns:[{goal:'request',answers:['','answer\u0002text']}]}]};
 send(s,control);assert.match(s.elements.get('#content').textContent,/审阅�者/);s.elements.get('#content').children[1].children[1].children[0].onclick();assert.match(s.elements.get('#content').textContent,/answer�text/);
 const unknown={...control,roles:[{id:'reviewer',label:'审阅者',model:'custom-model',source:'other-provider'}]};send(s,unknown);assert.match(s.elements.get('#content').textContent,/模型 · custom-model · 来源未注明/);
});
test('new input, welcome, malformed and foreign messages clear stale selected data',()=>{
 const s=setup();send(s,sample);s.elements.get('#content').children[1].children[1].children[0].onclick();assert.match(s.elements.get('#content').textContent,/已修复/);
 s.event({},s.parent,'ui/notifications/tool-input');assert.equal(s.elements.get('#content').hidden,true);assert.match(s.elements.get('#notice').textContent,/等待宿主同步团队状态/);
 send(s,sample);s.event({structuredContent:{view:'welcome',message:'do not display'}});assert.equal(s.elements.get('#content').hidden,true);assert.doesNotMatch(s.elements.get('#content').textContent,/已修复|检查状态/);
 send(s,sample);send(s,{...sample,version:2});assert.equal(s.elements.get('#content').hidden,true);assert.match(s.elements.get('#notice').textContent,/无法显示团队状态/);
 s.event({_meta:{'gg/teamHistory':sample}},{});
 assert.equal(s.elements.get('#content').hidden,true);
  assert.doesNotMatch(html,/fetch\(|setInterval|localStorage/);
 });
test('lease polling is authorized, bounded, visibility-aware, ignores stale responses and preserves same-task detail',()=>{
 const s=setup();s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-A'}});
  assert.equal(s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name!=='team_pending_config').length,0);
  s.advance(5000);const call=s.sent.find(x=>x.m.method==='tools/call'&&x.m.params.name==='team_activity_read').m;
 assert.deepEqual(JSON.parse(JSON.stringify(call.params)),{name:'team_activity_read',arguments:{lease:'lease-A'}});
 assert.equal(Object.hasOwn(call.params,'_meta'),false);
 s.hide();s.show();s.advance(5000);const call2=s.sent.filter(x=>x.m.method==='tools/call').at(-1).m;
 const data={...sample,tasks:[{...sample.tasks[0],turns:[{goal:'partial',answers:['chunk'],status:'running'}]}]};
 s.recv({id:call.id,result:{_meta:{'gg/teamHistory':data}}}); // stale request after visibility switch
 assert.doesNotMatch(s.elements.get('#content').textContent,/chunk/);
 s.recv({id:call2.id,result:{_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-A'}}}); // fresh same-lease identity check restores the detail
 const detailTask=s.elements.get('#content').children[1].children[1].children[0];detailTask.onclick();
 // lease refresh on the same task updates retained detail without losing selection
 s.event({_meta:{'gg/teamHistory':data,'gg/activityLease':'lease-A'}});
 assert.match(s.elements.get('#content').textContent,/审阅者.*chunk/s);
 assert.ok(call2);
 s.advance(5000);const call3=s.sent.filter(x=>x.m.method==='tools/call').at(-1).m;
 s.recv({id:call3.id,result:{_meta:{'gg/teamHistory':{...sample,tasks:[{...sample.tasks[0],turns:[{goal:'done',answers:['final'],status:'completed'}]}]}}}});
 assert.match(s.elements.get('#content').textContent,/审阅者.*final/s);
 s.advance(5000);const call4=s.sent.filter(x=>x.m.method==='tools/call').at(-1).m;
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-B'}});
 s.recv({id:call4.id,result:{_meta:{'gg/teamHistory':data}}});
 assert.doesNotMatch(s.elements.get('#content').textContent,/chunk/);
 s.event({_meta:{'gg/teamHistory':sample}});s.advance(10000);
  assert.equal(s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name!=='team_pending_config').length,4);
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-error'}});s.advance(5000);
 const failed=s.sent.filter(x=>x.m.method==='tools/call').at(-1).m;
 s.recv({id:failed.id,error:{code:-32000,message:'ownership ended'}});s.advance(20000);
  assert.equal(s.sent.filter(x=>x.m.method==='tools/call'&&x.m.params.name!=='team_pending_config').length,6);
 assert.equal(s.elements.get('.roster').hidden,true);
});
test('context invalidation and pagehide clear private data; restore waits safely and stalled reads stop',()=>{
 const s=setup();s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-A'}});beginEditor(s,editorReceipt());
 const root=s.elements.get('#content');root.children[1].children[1].children[0].onclick();assert.match(root.textContent,/请检查这一轮/);
 s.event({theme:'dark'},s.parent,'ui/notifications/host-context-changed');
 assert.equal(root.hidden,false);assert.equal(s.document.documentElement.dataset.theme,'dark');
   s.hide();assert.equal(root.hidden,true);assert.equal(s.elements.get('.roster').hidden,true);assert.equal(s.elements.get('#preset-editor').hidden,true);assert.equal(s.elements.get('#preset-controls').hidden,true);
 s.show();assert.equal(root.hidden,true);assert.equal(s.sent.at(-1).m.params.arguments.restore,true);
 s.advance(1);assert.equal(s.sent.filter(x=>x.m.params?.name==='team_activity_read').length,1);
 s.recv({method:'ui/notifications/host-context-changed',params:{conversationId:'changed'}});
 assert.equal(root.hidden,true);assert.equal(s.elements.get('.roster').hidden,true);s.advance(20000);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_activity_read').length,2);
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-timeout'}});s.advance(5000);
 s.advance(10000);assert.equal(root.hidden,true);assert.equal(s.elements.get('.roster').hidden,true);
 assert.match(s.elements.get('#notice').textContent,/自动同步已停止/);
 const stale=s.sent.filter(x=>x.m.params?.arguments?.lease==='lease-timeout').at(-1).m;
 s.recv({id:stale.id,result:{_meta:{'gg/teamHistory':sample}}});assert.equal(root.hidden,true);
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-pagehide'}});s.pagehide();
 assert.equal(root.hidden,true);assert.equal(s.elements.get('.roster').hidden,true);
});
test('returning to another conversation discards the previous restore and displays the confirmed snapshot',()=>{
 const s=setup(),root=s.elements.get('#content');
 s.event({_meta:{'gg/teamHistory':sample,'gg/activityLease':'lease-A'}});
 s.hide();s.show();const old=s.sent.at(-1).m.id;
 s.event({conversationId:'B'},s.parent,'ui/notifications/host-context-changed');
 const current=s.sent.at(-1).m.id;
 s.recv({id:old,result:{_meta:{'gg/teamHistory':sample}}});assert.equal(root.hidden,true);
 s.recv({id:current,result:{_meta:{'gg/teamHistory':{...sample,tasks:[{...sample.tasks[0],title:'B-only'}]}}}});
 assert.match(root.textContent,/B-only/);assert.doesNotMatch(root.textContent,/检查状态同步/);
 assert.match(s.elements.get('#notice').textContent,/上次同步/);
});
test('multiple tasks on one role keep independent partial and final turn state',()=>{
 const s=setup(),two={...sample,tasks:[
  {...sample.tasks[0],id:'thread-one',title:'部分生成',turns:[{goal:'one',answers:['chunk one'],status:'running'}]},
  {...sample.tasks[0],id:'thread-two',title:'已完成',turns:[{goal:'two',answers:['answer two'],status:'completed'}]}
 ]};
 s.event({_meta:{'gg/teamHistory':two,'gg/activityLease':'lease-two'}});
 const role=s.elements.get('#content').children[1];assert.equal(role.children[0].attributes['aria-expanded'],'true');
 const list=role.children[1];list.children[0].onclick();assert.match(s.elements.get('#content').textContent,/部分生成.*审阅者.*chunk one/);
 s.event({_meta:{'gg/teamHistory':two,'gg/activityLease':'lease-two'}});
 s.elements.get('#content').children[0].children[0].onclick();
 const roleAgain=s.elements.get('#content').children[1];assert.equal(roleAgain.children[0].attributes['aria-expanded'],'true');
 const reopened=roleAgain;
 reopened.children[1].children[1].onclick();assert.match(s.elements.get('#content').textContent,/已完成.*审阅者.*answer two/);
 const failed={...two,tasks:[{...two.tasks[0],turns:[{goal:'failed',answers:['unfinished'],status:'failed'}]}]};
 s.event({_meta:{'gg/teamHistory':failed,'gg/activityLease':'lease-two'}});
 s.elements.get('#content').children[1].children[1].children[0].onclick();
 assert.match(s.elements.get('#content').textContent,/unfinished.*失败/);
 assert.doesNotMatch(s.elements.get('#content').textContent,/最终内容/);
});

test('configuration home separates templates and conversation editing; template editor exposes one Apply control',()=>{
 assert.match(html,/<strong hidden id="current-config-name">/);
 assert.match(html,/<button id="edit-config"[^>]*>设置<\/button>/);
 assert.match(html,/<section id="preset-editor"[^>]*hidden/);
 assert.doesNotMatch(html,/id="template-apply"|应用所选模板/);
 assert.equal((html.match(/>应用(?:<|配置)/g)||[]).length,1);
 const panel=html.slice(html.indexOf('<section id="preset-panel"'),html.indexOf('<section id="preset-editor"'));
 assert.equal((panel.match(/<button\b/g)||[]).length,5);
 assert.match(panel,/id="history-confirm" hidden/);
});

test('template selection only seeds the working copy; cancel never applies or changes the bound summary',()=>{
 const s=setup();
 s.event({structuredContent:{view:'welcome'},_meta:{}});
 const catalogCall=s.sent.find(x=>x.m.params?.name==='team_model_catalog_read')?.m;
 assert.ok(catalogCall);
 s.recv({id:catalogCall.id,result:{_meta:{'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
 openConfig(s);
  const catalogRead=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
  s.recv({id:catalogRead.id,result:{_meta:{'gg/templateCatalog':catalogReceipt}}});
  const row=s.elements.get('#template-list').children.find(x=>x.textContent.includes('shared-review'));
  assert.ok(row);
  const before=s.sent.filter(x=>x.m.params?.name==='team_preset_apply'||x.m.params?.name==='team_pending_config').length;
  row.onclick();
  assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply'||x.m.params?.name==='team_pending_config').length,before);
  assert.equal(s.elements.get('#template-action-title').textContent,'shared-review');
  s.elements.get('#edit-cancel').onclick();
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply'||x.m.params?.name==='team_pending_config').length,before);
});

test('template working-copy stack edits base and advertised Codex effort, adds/removes local roles, and saves definitions without unsupported fields',()=>{
 const inherited={explorer:{provider:'codex',model:'siwc-model-pro',effort:'medium'},reviewer:{provider:'antigravity',tier:'pro'},oracle:{provider:'antigravity',tier:'flash'}};
 const fixture={revision:'c'.repeat(64),templates:[
  {id:'starter',bindings:inherited,definition:{base:null,agents:inherited}},
  {id:'child',bindings:inherited,definition:{base:'starter',agents:{explorer:{provider:'codex',model:'siwc-model-pro',effort:'medium'}}}}
 ]};
 const s=setup();send(s,sample);beginEditor(s,editorReceipt(),fixture);
 s.elements.get('#template-list').children.find(x=>x.textContent.includes('child')).onclick();
 s.elements.get('#template-action-edit').onclick();
 assert.equal(s.elements.get('#template-base').value,'starter');
 const explorer=s.elements.get('#template-agent-list').children.find(x=>x.textContent.includes('Explorer'));
 explorer.onclick();
 const effort=field(s.elements.get('#template-role-editor'),'explorer 推理力度');
 assert.ok(effort);assert.equal(effort.value,'medium');
 assert.deepEqual(effort.children.map(x=>x.value),['','minimal','none','low','medium','high','xhigh','max','balanced','reasoning_v2']);
 effort.value='xhigh';effort.onchange();buttonText(s.elements.get('#template-role-editor'),'完成').onclick();
 s.elements.get('#template-work-save').onclick();
 authorizeWrite(s,fixture);
 const save=s.sent.filter(x=>x.m.params?.name==='team_template_apply').at(-1).m;
 assert.deepEqual(JSON.parse(JSON.stringify(save.params.arguments.definition)),{base:'starter',agents:{explorer:{provider:'codex',model:'siwc-model-pro',effort:'xhigh'}}});
 assert.equal(save.params.arguments.bindings,undefined);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,0);
 const updated={revision:'d'.repeat(64),templates:fixture.templates.map(t=>t.id==='child'?{...t,definition:{base:'starter',agents:{explorer:{provider:'codex',model:'siwc-model-pro',effort:'xhigh'}}}}:t)};
 s.recv({id:save.id,result:{_meta:{'gg/templateCatalog':updated}}});
 assert.match(s.elements.get('#template-work-status').textContent,/已保存模板“child”/);
 assert.equal(s.elements.get('#template-agent-add').hidden,false);
 const addRole=s.elements.get('#template-agent-list').children.find(x=>x.textContent.includes('Reviewer'));assert.ok(addRole);addRole.onclick();
 assert.equal(s.elements.get('#template-role-editor').hidden,false);
 buttonText(s.elements.get('#template-role-editor'),'返回').onclick();
 assert.equal(s.elements.get('#template-agent-list').children.some(x=>x.textContent.includes('Reviewer · 本模板')),false);
 s.elements.get('#template-agent-remove').onclick();
 const removeRole=s.elements.get('#template-agent-picker').children.find(x=>x.textContent.includes('Explorer'));assert.ok(removeRole);removeRole.onclick();
 assert.match(s.elements.get('#template-work-status').textContent,/已从工作副本移除/);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_preset_apply').length,0);
});

test('live JSON catalog refresh preserves dirty work, flags invalid/external revisions, reloads explicitly, and stops when hidden',()=>{
 const original={revision:'e'.repeat(64),templates:[{id:'live',bindings:editorReceipt().presets[0].bindings,definition:{base:null,agents:editorReceipt().presets[0].bindings}}]};
 const s=setup();send(s,sample);beginEditor(s,editorReceipt(),original);
 s.elements.get('#template-list').children[0].onclick();s.elements.get('#template-action-edit').onclick();
 s.elements.get('#template-base').value='';s.elements.get('#template-base').onchange();
 const before=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').length;
 s.advance(5000);const read=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').length,before+1);
 const external={revision:'f'.repeat(64),templates:[{id:'live',bindings:editorReceipt().presets[0].bindings,definition:{base:null,agents:{explorer:{provider:'antigravity',tier:'pro'}}}}]};
 const row=original.templates[0];
 const reordered={...row,definition:{base:null,agents:Object.fromEntries(Object.entries(row.definition.agents).reverse())}};
 s.recv({id:read.id,result:{_meta:{'gg/templateCatalog':{revision:'1'.repeat(64),templates:[reordered]}}}});
 assert.equal(s.elements.get('#template-conflict').hidden,true);
 assert.equal(s.elements.get('#template-work-save').disabled,false);
 s.advance(5000);
 const externalRead=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 s.recv({id:externalRead.id,result:{_meta:{'gg/templateCatalog':external}}});
 assert.equal(s.elements.get('#template-work-save').disabled,true);
 assert.match(s.elements.get('#template-work-status').textContent,/本地修改保留/);
 s.elements.get('#template-reload').onclick();
 assert.equal(s.elements.get('#template-work-save').disabled,false);
 assert.equal(s.elements.get('#template-base').value,'');
 const badRead=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 s.advance(5000);
 const nextRead=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 assert.notEqual(nextRead.id,badRead.id);
 s.recv({id:nextRead.id,result:{_meta:{'gg/templateCatalog':{revision:'0'.repeat(64),templates:[{id:'bad',bindings:{explorer:{provider:'codex',model:'oops'},reviewer:null}}]}}}});
 assert.match(s.elements.get('#template-status').textContent,/无法识别/);
 const count=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').length;
 s.hide();s.advance(20000);
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').length,count);
 const stale=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1)?.m;
 if(stale)s.recv({id:stale.id,result:{_meta:{'gg/templateCatalog':external}}});
 assert.equal(s.elements.get('#preset-editor').hidden,true);
});

test('all advertised effort strings up to the DTO bound are accepted; catalog error envelope blocks dirty save and repaired reads recover',()=>{
 const catalog={revision:'1'.repeat(64),templates:[{id:'editable',bindings:editorReceipt().presets[0].bindings,definition:{base:null,agents:editorReceipt().presets[0].bindings}}]};
 const s=setup();send(s,sample);beginEditor(s,editorReceipt(),catalog);
  s.elements.get('#template-list').children[0].onclick();s.elements.get('#template-action-edit').onclick();
  s.elements.get('#template-agent-list').children[0].onclick();
 const before=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').length;
 s.advance(5000);const errorRead=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 assert.equal(s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').length,before+1);
 s.elements.get('#template-base').value='';s.elements.get('#template-base').onchange();
 s.recv({id:errorRead.id,result:{_meta:{'gg/templateCatalogError':'template_file_unavailable'}}});
 assert.equal(s.elements.get('#template-work-save').disabled,true);
 assert.match(s.elements.get('#template-work-status').textContent,/JSON 无效或无法读取/);
 assert.match(s.elements.get('#template-status').textContent,/修复模板 JSON/);
 s.advance(5000);const repairedRead=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 const repaired={revision:'2'.repeat(64),templates:catalog.templates};
 s.recv({id:repairedRead.id,result:{_meta:{'gg/templateCatalog':repaired}}});
 assert.equal(s.elements.get('#template-status').textContent,'');
 assert.equal(s.elements.get('#template-work-save').disabled,false);
 assert.match(s.elements.get('#template-work-status').textContent,/已同步/);
});

test('catalog definition absence falls back to standalone resolved agents; malformed definition never grants edit capability',()=>{
 const s=setup();openConfig(s);
 const manager=s.sent.find(x=>x.m.params?.name==='team_template_catalog_read').m;
 s.recv({id:manager.id,result:{_meta:{'gg/templateCatalog':catalogReceipt}}});
 s.elements.get('#template-list').children.find(x=>x.textContent.includes('custom-review')).onclick();
 s.elements.get('#template-action-edit').onclick();
 assert.equal(s.elements.get('#template-base').value,'');
 assert.equal(s.elements.get('#template-agent-list').children.filter(x=>x.textContent.includes('本模板')).length,3);
 closeConfig(s);openConfig(s);
 const nextManager=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 const invalid={revision:'a'.repeat(64),templates:[{id:'bad',bindings:editorReceipt().presets[0].bindings,definition:{base:null,agents:{explorer:{provider:'codex',model:'model',temperature:0.7}}}}]};
 s.recv({id:nextManager.id,result:{_meta:{'gg/templateCatalog':invalid}}});
 assert.equal(s.elements.get('#template-list').children.some(x=>x.textContent.includes('bad')),false);
  s.elements.get('#template-create-open').onclick();s.elements.get('#template-name').value='unsafe';s.elements.get('#template-name-continue').onclick();s.elements.get('#template-work-save').onclick();
  assert.match(s.elements.get('#template-status').textContent,/模板目录/);
 assert.equal(s.sent.some(x=>x.m.params?.name==='team_template_apply'),false);
});

test('unchanged catalog keeps a named new template editable until its first save',()=>{
 const s=setup();send(s,sample);beginEditor(s,editorReceipt(),catalogReceipt);
 s.elements.get('#template-create-open').onclick();
 s.elements.get('#template-name').value='fresh-one';
 s.elements.get('#template-name-continue').onclick();
 s.advance(5000);
 const read=s.sent.filter(x=>x.m.params?.name==='team_template_catalog_read').at(-1).m;
 s.recv({id:read.id,result:{_meta:{'gg/templateCatalog':catalogReceipt}}});
 assert.equal(s.elements.get('#template-work-save').disabled,false);
 s.elements.get('#template-work-save').onclick();
 authorizeWrite(s,catalogReceipt);
 assert.equal(s.sent.at(-1).m.params.arguments.action,'create');
});

test('each listed template exposes edit and delete; Back from an editor or confirmation does not mutate',()=>{
 const fixture={revision:'b'.repeat(64),templates:['mixed-team','GPT 工程核查'].map(id=>({id,bindings:editorReceipt().presets[0].bindings}))};
 const s=setup();send(s,sample);beginEditor(s,editorReceipt(),fixture);
 const get=id=>s.elements.get('#'+id);
 for(const t of fixture.templates){
   get('template-list').children.find(row=>row.textContent.includes(t.id)).onclick();
   for(const id of ['template-action-edit','template-action-delete']){
     assert.equal(get(id).hidden,false);assert.equal(get(id).disabled,false);
   }
   get('template-action-edit').onclick();
   get('template-work-cancel').onclick();
   assert.equal(get('template-action-view').hidden,false);
   get('template-action-delete').onclick();
   get('template-delete-cancel').onclick();
   assert.equal(get('template-delete-actions').hidden,true);
   get('template-action-back').onclick();
 }
 get('template-create-open').onclick();get('template-name').value='草稿';
 get('template-name-continue').onclick();get('template-work-cancel').onclick();
 assert.equal(get('template-name-view').hidden,false);assert.equal(get('template-name').value,'草稿');
 get('template-name-cancel').onclick();assert.equal(get('template-list-view').hidden,false);
 assert.equal(s.sent.some(x=>['team_template_apply','team_preset_apply'].includes(x.m.params?.name)),false);
 for(const id of ['template-work-cancel','template-name-cancel','template-delete-cancel','template-action-back','template-manager-back']){
   assert.match(html,new RegExp('id="'+id+'"[^>]*>返回</button>'));
 }
});

test('delete last template then create and save before the next manage receipt arrives',()=>{
 const s=setup();send(s,sample);
 const bindings=editorReceipt().presets[0].bindings;
 const catalog={revision:'a'.repeat(64),templates:[{id:'Last',bindings}]};
 const empty={revision:'e'.repeat(64),templates:[]};
 const node=id=>s.elements.get('#'+id),calls=name=>s.sent.filter(x=>x.m.params?.name===name).map(x=>x.m);
 beginEditor(s,editorReceipt(),catalog);
 node('template-list').children[0].onclick();node('template-action-delete').onclick();node('template-delete-confirm-button').onclick();
 authorizeWrite(s,catalog);
 const deletion=calls('team_template_apply').at(-1);
 s.recv({id:deletion.id,result:{_meta:{'gg/templateCatalog':empty}}});
 node('template-create-open').onclick();node('template-name').value='Next';node('template-name-continue').onclick();
 assert.equal(node('template-base').disabled,true);assert.equal(node('template-base').children.length,0);
 assert.equal(node('template-work-view').hidden,false);
 node('template-work-save').onclick();node('template-work-save').onclick();
 assert.match(node('template-status').textContent,/正在/);
 const manage=calls('team_template_begin').at(-1);
 s.recv({id:manage.id,result:{_meta:{'gg/templateEditor':{token:'N'.repeat(43),catalog:empty}}}});
 assert.equal(calls('team_template_apply').length,2);
 const creation=calls('team_template_apply').at(-1);
 assert.equal(creation.params.arguments.action,'create');assert.equal(creation.params.arguments.preset,'Next');
 assert.equal(creation.params.arguments.catalogRevision,empty.revision);
 assert.equal(creation.params.arguments.definition.base,null);
});

test('permission timeout retains the draft; a late receipt cannot write and one retry can save',()=>{
 const s=setup();beginEditor(s,editorReceipt());
 const node=id=>s.elements.get('#'+id),last=name=>s.sent.filter(x=>x.m.params?.name===name).at(-1)?.m;
 node('template-create-open').onclick();node('template-name').value='Kept';node('template-name-continue').onclick();
 node('template-work-save').onclick();const first=last('team_template_begin');
 s.advance(10000);
 assert.match(node('template-status').textContent,/超时/);assert.equal(node('template-work-view').inert,false);
 const reply={_meta:{'gg/templateEditor':{token:'T'.repeat(43),catalog:catalogReceipt}}};
 s.recv({id:first.id,result:reply});assert.equal(last('team_template_apply'),undefined);
 node('template-work-save').onclick();const retry=last('team_template_begin');assert.notEqual(retry.id,first.id);
 s.recv({id:retry.id,result:reply});
 assert.equal(last('team_template_apply').params.arguments.preset,'Kept');
});

test('catalog change during authorization asks for review and leaves the draft writable',()=>{
 const s=setup();beginEditor(s,editorReceipt());
 const node=id=>s.elements.get('#'+id);
 node('template-create-open').onclick();node('template-name').value='Kept';node('template-name-continue').onclick();
 node('template-work-save').onclick();
 authorizeWrite(s,{...catalogReceipt,revision:'9'.repeat(64)});
 assert.match(node('template-status').textContent,/目录已变化/);
 assert.equal(node('template-work-save').disabled,false);
 assert.equal(s.sent.some(x=>x.m.params?.name==='team_template_apply'),false);
});

test('only an explicit bound apply reports a missing conversation, without staging elsewhere',()=>{
 const s=setup();send(s,sample);beginEditor(s,editorReceipt());
 s.elements.get('#template-list').children.find(x=>x.textContent.includes('shared-review')).onclick();
 const apply=s.elements.get('#template-action-apply');apply.onclick();apply.onclick();
 const req=s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m;
 s.recv({id:req.id,error:{message:'no binding'}});
 assert.match(s.elements.get('#template-status').textContent,/当前对话.*未应用/);
 assert.equal(s.elements.get('#template-action-view').hidden,false);
 assert.equal(s.sent.some(x=>x.m.params?.arguments?.action==='stage'),false);
 apply.onclick();
 assert.notEqual(req.id,s.sent.filter(x=>x.m.params?.name==='team_preset_begin').at(-1).m.id);
});

test('applying a saved template identifies the inherited role missing its subscription model',()=>{
 const s=setup();send(s,sample);beginEditor(s,editorReceipt());
 s.elements.get('#template-list').children.find(x=>x.textContent.includes('default')).onclick();
 const before=s.sent.length;s.elements.get('#template-action-apply').onclick();
 assert.match(s.elements.get('#template-status').textContent,/尚未应用.*Reviewer.*GPT 模型/);
 assert.equal(s.sent.length,before);
});

test('optional Observer is selectable in the template editor and saves the native tier',()=>{
 const s=setup(),get=id=>s.elements.get('#'+id);
 const inherited=editorReceipt().presets[0].bindings;
 const fixture={revision:'1'.repeat(64),templates:[{id:'Slim',bindings:inherited,definition:{base:null,agents:{}}}]};
 send(s,sample);beginEditor(s,editorReceipt(),fixture);
 get('template-list').children[0].onclick();get('template-action-edit').onclick();
 get('template-agent-add').onclick();buttonText(get('template-agent-picker'),'Observer').onclick();
 const editor=get('template-role-editor'),provider=field(editor,'observer 提供方');
 assert.deepEqual(provider.children.map(o=>o.value),['disabled','antigravity']);
 assert.equal(provider.value,'disabled');
 provider.value='antigravity';provider.onchange();
 const tier=field(editor,'observer 宿主档位');tier.value='pro';tier.onchange();buttonText(editor,'完成').onclick();
 get('template-work-save').onclick();authorizeWrite(s,fixture);
 const save=s.sent.filter(x=>x.m.params?.name==='team_template_apply').at(-1).m;
 assert.deepEqual(JSON.parse(JSON.stringify(save.params.arguments.definition.agents)),{observer:{provider:'antigravity',tier:'pro'}});
});

test('in-place Fixer needs its own model and can apply without a Reviewer',()=>{
 for(const model of ['siwc-model-pro',null]){
  const reviewer={provider:'disabled'};
  const s=setup(),get=id=>s.elements.get('#'+id);
  const bindings={...editorReceipt().presets[0].bindings,reviewer,fixer:{provider:'codex',model}};
  const fixture={revision:'1'.repeat(64),templates:[{id:'Fixer template',bindings,definition:{base:null,agents:bindings}}]};
  send(s,sample);beginEditor(s,editorReceipt(),fixture);get('template-list').children[0].onclick();
  const before=s.sent.length;get('template-action-apply').onclick();
  if(model){assert.ok(s.sent.length>before);continue;}
  assert.match(get('template-status').textContent,/Fixer.*具体的 GPT 模型/);
  assert.equal(s.sent.length,before);
 }
});

test('conversation edit appears beside templates after binding, edits the active copy only and keeps prior tasks', t=>{
 const base=realpathSync(mkdtempSync(join(tmpdir(),'conversation-team-ui-')));
 t.after(()=>rmSync(base,{recursive:true,force:true}));
 const project=join(base,'project'),state=join(base,'state');
 mkdirSync(project,{mode:0o700});mkdirSync(state,{mode:0o700});
 const control=createPresetControl({roots:[project],stateDir:state,model:'pin'});
 t.after(()=>control.close());
 const meta={conversationId:randomUUID()},other={conversationId:randomUUID()};
 for(const m of [meta,other])control.enroll({root:project,conversationId:m.conversationId},m);
 const original={explorer:{provider:'antigravity',tier:'flash'},reviewer:{provider:'disabled'},oracle:{provider:'disabled'}};
 const begin=m=>control.begin({action:'edit'},m)._meta['gg/presetEditor'];
 const apply=(m,action,preset,bindings)=>{const r=begin(m);return control.apply({action,preset,bindings,token:r.token,revision:r.revision},m)};
 const s=setup(),node=id=>s.elements.get('#'+id),last=name=>s.sent.filter(x=>x.m.params?.name===name).at(-1).m;
 const answerBegin=()=>{const call=last('team_preset_begin');s.recv({id:call.id,result:control.begin(call.params.arguments,meta)})};
 s.event({structuredContent:{view:'welcome'}});answerBegin();
 assert.equal(node('conversation-open').hidden,false);
 assert.match(html,/type="button">编辑本对话配置<\/button>/);
 for(const m of [meta,other])apply(m,'save','Copied team',original);
 s.event({},s.parent,'ui/notifications/tool-input');s.event({structuredContent:{view:'welcome'}});answerBegin();
 assert.equal(node('conversation-open').hidden,false);
 send(s,sample);
 node('conversation-open').click();answerBegin();
 assert.equal(node('template-list-view').hidden,true);
 const roles=node('conversation-roles');
 button(roles,'调整本对话 Explorer').click();
 const provider=field(node('conversation-role-editor'),'explorer 提供方');
 assert.deepEqual(provider.children.map(o=>o.value),['disabled','antigravity','codex']);
 assert.equal(provider.value,'antigravity');provider.value='disabled';provider.onchange();
 buttonText(node('conversation-role-editor'),'完成').click();node('conversation-save').click();answerBegin();
 const call=last('team_preset_apply'),args=JSON.parse(JSON.stringify(call.params.arguments));
 assert.deepEqual(args.bindings,{...original,explorer:{provider:'disabled'}});
 const catalog=control.catalog();
 s.recv({id:call.id,result:control.apply(args,meta)});
 assert.deepEqual(control.catalog(),catalog);
 assert.equal(begin(other).active,'Copied team');
 assert.deepEqual(begin(other).presets.find(p=>p.id==='Copied team').bindings,original);
 assert.equal(node('preset-editor').hidden,true);assert.match(node('content').textContent,/检查状态同步/);
 assert.equal(s.sent.some(({m})=>['team_template_apply','team_template_begin','team_pending_config'].includes(m.params?.name)&&m.params.arguments.action!=='status'),false);
 s.event({},s.parent,'ui/notifications/tool-input');assert.equal(node('conversation-open').hidden,false);
});

test('unbound chat opens the same role editor directly with staged settings ahead of defaults',()=>{
 const s=setup(),node=id=>s.elements.get('#'+id),last=name=>s.sent.filter(x=>x.m.params?.name===name).at(-1).m;
 s.event({structuredContent:{view:'welcome'}});node('conversation-open').click();
 assert.equal(node('conversation-view').hidden,false);assert.equal(node('template-list-view').hidden,true);
 const original={explorer:{provider:'antigravity',tier:'pro'},reviewer:{provider:'disabled'},oracle:{provider:'antigravity',tier:'flash'}};
 s.recv({id:last('team_preset_begin').id,error:{message:'unbound'}});
 s.recv({id:last('team_model_catalog_read').id,result:{_meta:{'gg/defaultPreset':{id:'default',bindings:editorReceipt().presets[0].bindings}}}});
 s.recv({id:last('team_pending_config').id,result:{_meta:{'gg/pendingTeam':{pending:{id:'welcome_pending_12345',expiresAt:Date.now()+300000,preset:'Old',bindings:original}}}}});
 button(node('conversation-roles'),'调整本对话 Oracle').click();
 const panel=node('conversation-role-editor'),provider=field(panel,'oracle 提供方');
 provider.value='disabled';provider.onchange();buttonText(panel,'完成').click();
 node('conversation-save').click();
 const args=last('team_pending_config').params.arguments;
 assert.equal(args.action,'stage');assert.deepEqual(JSON.parse(JSON.stringify(args.bindings)),{...original,oracle:{provider:'disabled'}});
 assert.equal(s.sent.some(({m})=>m.params?.name?.startsWith('team_template')),false);
});

test('global default can be selected and cleared; a welcome pane opens with an empty library',()=>{
 const s=setup();
 const node=id=>s.elements.get('#'+id);
 const catalog={...catalogReceipt,defaultTemplate:null};
 s.event({structuredContent:{view:'welcome'},_meta:{'gg/templateCatalog':{revision:'0'.repeat(64),templates:[],defaultTemplate:null}}});
 assert.match(s.elements.get('.roster').textContent,/Orchestrator/);
 assert.doesNotMatch(s.elements.get('.roster').textContent,/Explorer/);
 beginEditor(s,editorReceipt(),catalog);
 for(const action of ['set_default','clear_default']){
   const row=node('template-list').children.find(r=>r.textContent.startsWith('custom-review'));
   row.onclick();assert.equal(node('template-action-default').hidden,false);
   node('template-action-default').onclick();
   authorizeWrite(s,catalog);
   const call=s.sent.filter(x=>x.m.params?.name==='team_template_apply').at(-1).m;
   assert.equal(call.params.arguments.action,action);
   assert.equal(call.params.arguments.preset,'custom-review');
   assert.equal(Object.hasOwn(call.params.arguments,'definition'),false);
   catalog.defaultTemplate=action==='set_default'?'custom-review':null;
   catalog.revision=(action==='set_default'?'3':'4').repeat(64);
   s.recv({id:call.id,result:{_meta:{'gg/templateCatalog':catalog}}});
   assert.equal(node('template-list-view').hidden,false);
   assert.match(node('template-list').textContent,action==='set_default'?/全局默认/:/未设置全局默认模板/);
 }
});

test('agent conversation interleaves accepted additions with progress and subsequent replies',()=>{
 const s=setup(),t={goal:'inspect',answers:['working','first result'],phases:['commentary','final_answer'],
   updates:[{after:1,text:'adjust P039'},{after:1,text:'cite source'}],status:'completed'};
 send(s,{...sample,tasks:[{...sample.tasks[0],turns:[t,{goal:'check sum',answers:['revised'],status:'completed'}]}]});
 const root=s.elements.get('#content');root.children[1].children[1].children[0].onclick();
 assert.match(root.textContent,/主管.*inspect.*审阅者.*working.*主管.*adjust P039.*主管.*cite source.*审阅者.*first result.*主管.*check sum.*审阅者.*revised/s);
 assert.doesNotMatch(root.textContent,/第 [12] 轮/);
});

test('cached legacy supervisor additions render as separate messages, explicit literal text stays intact',()=>{
 const s=setup(),goal='请核算\nSupervisor update:\n改用75';
 function detail(turn){
  send(s,{...sample,tasks:[{...sample.tasks[0],turns:[{goal,answers:['已核算'],...turn}]}]});
  const root=s.elements.get('#content');root.children[1].children[1].children[0].onclick();
  return root.children.slice(2).map(row=>row.children.map(node=>node.textContent));
 }
 assert.deepEqual(detail({}),[['主管','请核算'],['主管','改用75'],['审阅者','已核算']]);
 assert.deepEqual(detail({updates:[]}),[['主管',goal],['审阅者','已核算']]);
});

test('repeated snapshots preserve list and detail nodes while opening the latest reply', () => {
  const pane = setup();
  const root = pane.elements.get('#content');
  const show = history => pane.event({_meta:{'gg/teamHistory':history, 'gg/activityLease':'same'}});
  show(sample);
  const role = root.children[1];
  const job = role.children[1].children[0];
  const updated = {...sample, capturedAt:'2026-11-18T09:31:00Z', tasks:[
    {...sample.tasks[0], turns:[{goal:'verify', answers:['latest reply']}]}
  ]};
  show(updated);
  assert.equal(root.children[1], role);
  assert.equal(role.children[1].children[0], job);
  job.onclick();
  assert.match(root.textContent, /latest reply/);
  const head = root.children[0];
  show({...updated, capturedAt:'2026-11-18T09:32:00Z'});
  assert.equal(root.children[0], head);
  head.children[0].onclick();
  root.children[1].children[0].onclick();
  const closed = root.children[1];
  show(updated);
  assert.equal(root.children[1], closed);
  assert.equal(closed.children[0].attributes['aria-expanded'], 'false');
});

test('detail distinguishes growing, interrupted and canonical text',()=>{
 for(const state of ['running','cancelled','failed','completed']){
  const s=setup(), done=state==='completed', partial='开头🌱', full=partial+'，结尾。';
  const turn={goal:'核对',status:state,answers:done?[full]:[],...(done?{}:{preview:partial})};
  send(s,{...sample,tasks:[{...sample.tasks[0],status:state,turns:[turn]}]});
  const root=s.elements.get('#content');root.children[1].children[1].children[0].onclick();
  assert.equal(root.textContent.split(partial).length,2);
  if(done){assert.ok(root.textContent.includes(full));assert.doesNotMatch(root.textContent,/生成中|未完成/);}
  else if(state==='running')assert.match(root.textContent,/生成中.*开头🌱/);
  else {assert.match(root.textContent,/未完成.*开头🌱/);assert.ok(root.textContent.includes(state==='failed'?'失败':'已取消'));}
 }
});

test('open detail grows in place across live snapshots and switches to one final answer',()=>{
 const s=setup(), root=s.elements.get('#content');
 function update(status, answers, preview) {
  const raw={...sample,tasks:[{...sample.tasks[0],status,turns:[{goal:'复核',status,answers,preview}]}]};
  s.event({_meta:{'gg/teamHistory':raw,'gg/activityLease':'same'}});
 }
 update('running',[],undefined);
 root.children[1].children[1].children[0].onclick();
 update('running',[],'第一行');
 assert.match(root.textContent,/生成中第一行/);
 update('running',[],'第一行\n第二行');
 assert.match(root.textContent,/生成中第一行\n第二行/);
 update('completed',['第一行\n第二行。'],undefined);
 assert.equal(root.textContent.split('第一行').length,2);
 assert.match(root.textContent,/第一行\n第二行。/);
 assert.doesNotMatch(root.textContent,/生成中/);
});

test('pane previews deletion before confirm and distinguishes global unknown records',()=>{
 const s=setup(),element=id=>s.elements.get('#'+id);
 const last=()=>s.sent.filter(x=>x.m.params?.name==='team_history_maintenance').at(-1).m;
 const reply=data=>s.recv({id:last().id,result:{_meta:{'gg/historyMaintenance':data}}});
 element('history-preview').click();
 assert.equal(last().params.arguments.action,'preview');
 reply({count:2,skipped:1,token:'fixture'});assert.equal(element('history-confirm').hidden,false);
 element('history-dismiss').click();assert.equal(element('history-confirm').hidden,true);
 element('history-preview').click();reply({count:1,skipped:2,token:'fresh'});
 element('history-confirm').click();
 assert.deepEqual(JSON.parse(JSON.stringify(last().params.arguments)),{action:'confirm',token:'fresh',confirm:true});
 reply({removed:1,skipped:0});assert.match(element('history-feedback').textContent,/已清除 1/);
 s.elements.get('#edit-config').click();element('settings-reminders').click();reply({minutes:5});element('wait-minutes').value='9';element('wait-save').click();
 assert.equal(last().params.arguments.minutes,9);reply({minutes:9});
 element('history-global').click();reply({retained:2,unknown:3,confirmedDeleted:0});
 assert.match(element('history-settings-feedback').textContent,/待确认 3/);
});

test('settings opens category navigation and each category returns to settings',()=>{
 const s=setup(),get=id=>s.elements.get('#'+id);
 get('history-feedback').textContent='旧提示';get('edit-config').click();
 assert.equal(get('history-feedback').textContent,'');
 for(const [id,view,back] of [
   ['settings-templates','template-list-view','template-manager-back'],
   ['settings-accounts','settings-account-view','settings-account-back'],
   ['settings-reminders','settings-wait-view','settings-wait-back'],
   ['settings-history','settings-history-view','settings-history-back']]){
   assert.equal(get('settings-home').hidden,false);
   get(id).click();assert.equal(get(view).hidden,false);assert.equal(get('settings-home').hidden,true);
   get(back).click();assert.equal(get(view).hidden,true);
 }
 get('settings-back').click();assert.equal(get('preset-editor').hidden,true);
});

test('project cache cleanup requires confirmation and does not scan on opening settings',()=>{
 const s=setup(),el=id=>s.elements.get('#'+id);
 const calls=()=>s.sent.map(entry=>entry.m).filter(m=>m.params?.name==='team_history_maintenance');
 el('settings-history').click();el('cache-clear').click();assert.equal(el('cache-confirmation').hidden,false);
 el('cache-cancel').click();assert.ok(el('cache-confirmation').hidden);assert.equal(calls().length,0);
 el('cache-clear').click();el('cache-confirm').click();
 assert.deepEqual(JSON.parse(JSON.stringify(calls()[0].params.arguments)),{action:'clearCache',confirm:true});
 s.recv({id:calls()[0].id,result:{_meta:{'gg/historyMaintenance':{removed:2,skipped:1}}}});
 assert.match(el('cache-path').textContent,/已清理 2 .*跳过 1/);
});

test('batch preview shows candidates, cancel sends no deletion, cache consent is explicit',()=>{
 const s=setup(),el=id=>s.elements.get('#'+id);
 const calls=()=>s.sent.map(entry=>entry.m).filter(m=>m.params?.name==='team_history_maintenance');
 const last=()=>calls().at(-1),answer=data=>s.recv({id:last().id,result:{_meta:{'gg/historyMaintenance':data}}});
 el('history-global').click();answer({count:3,candidates:2,retained:1,unknown:0,skipped:0,token:'first'});
 assert.match(el('history-settings-feedback').textContent,/2 个未应用候选/);
 const n=calls().length;el('batch-cancel').click();assert.equal(calls().length,n);assert.ok(el('batch-actions').hidden);
 el('batch-unmatched').checked=true;el('batch-unmatched').onchange();el('history-global').click();
 assert.equal(last().params.arguments.unmatched,true);
 answer({count:2,candidates:0,token:'second'});assert.equal(el('batch-cache').checked,false);
 el('batch-cache').checked=true;el('batch-confirm').click();
 assert.deepEqual(JSON.parse(JSON.stringify(last().params.arguments)),{action:'globalConfirm',token:'second',cache:true,confirm:true});
 answer({removed:2,skipped:0});assert.match(el('history-settings-feedback').textContent,/已清除 2/);
 el('open-cache').click();answer({path:'/fixture/.gg_team',opened:false});assert.match(el('cache-path').textContent,/fixture/);
});

test('paged task follows changes on the same lease and discards a page returned after switching chats',()=>{
 const pane=setup(),root=pane.elements.get('#content'),id=sample.tasks[0].id;
 function show(revision,status,lease='A'){
   pane.event({_meta:{'gg/teamHistory':{...sample,tasks:[{...sample.tasks[0],paged:true,turns:[],revision,status}]},'gg/activityLease':lease}});
 }
 const read=()=>pane.sent.map(p=>p.m).filter(m=>m.params?.arguments?.job_id===id).at(-1);
 function reply(req,revision,rows){pane.recv({id:req.id,result:{_meta:{'gg/historyPage':{job:id,revision,previous:null,lost:false,rows}}}})}
 function row(key,who,text){return {key,who,text}}
 show('r1','running');root.children[1].children[1].children[0].onclick();
 const one=[row('1:0:0','supervisor','查一下'),row('1:0:1','activity','16:05:22  读取 guide.md')];
 reply(read(),'r1',[...one,row('1:1:0','preview','正在核对')]);assert.match(root.textContent,/正在核对/);
 assert.match(root.textContent,/读取 guide.md/);
 show('r2','running');const failed=read();
 pane.recv({id:failed.id,error:{code:-32000,message:'temporary error'}});
 show('r2','running');assert.equal(read().id,failed.id);
 assert.match(root.textContent,/正在核对/);
 show('r2b','failed');assert.notEqual(read().id,failed.id);reply(read(),'r2',[...one,row('1:1:0','status','失败')]);assert.match(root.textContent,/失败/);assert.doesNotMatch(root.textContent,/正在核对/);
 show('r3','running');reply(read(),'r3',[...one,row('2:0:0','supervisor','再试一次')]);assert.match(root.textContent,/再试一次/);
 show('r4','completed');reply(read(),'r4',[...one,row('2:0:0','supervisor','再试一次'),row('2:1:0','expert','已完成核对')]);assert.equal(root.textContent.split('已完成核对').length,2);
 show('r5','completed');const delayed=read();show('other','completed','B');reply(delayed,'r5',[row('3:0:0','expert','其他对话不可见')]);
 assert.doesNotMatch(root.textContent,/其他对话不可见/);
});
