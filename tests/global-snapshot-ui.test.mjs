import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('../plugin/global/ui/task-snapshot.html',import.meta.url),'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
function setup(){
 const listeners={},sent=[],els=new Map(),parent={postMessage:(m,targetOrigin)=>sent.push({m,targetOrigin})};
 const el=()=>({children:[],dataset:{},append(...x){this.children.push(...x)},replaceChildren(...x){this.children=x},set textContent(v){this.text=String(v);this.children=[]},get textContent(){return (this.text||'')+this.children.map(x=>x.textContent).join('')}});
 for(const s of ['#content'])els.set(s,el());
 els.get('#content').append(Object.assign(el(),{text:'等待宿主提供已授权任务快照。'}));
 const document={querySelector:s=>els.get(s),createElement:el,documentElement:{dataset:{}}};
 vm.runInNewContext(script,{document,parent,window:{addEventListener:(n,f)=>listeners[n]=f}});
 const recv=(data,source=parent)=>listeners.message({source,data:{jsonrpc:'2.0',...data}});
 const init=sent[0].m;recv({id:init.id,result:{hostContext:{theme:'dark'}}});
 const event=(params,source=parent,method='ui/notifications/tool-result')=>recv({method,params},source);
 return {event,els,parent,document,sent:sent.map(x=>x.m),posts:sent};
}
test('handshake, safe snapshot rendering and replacement without carry-forward',()=>{
 const s=setup();assert.equal(s.posts.find(x=>x.m.method==='ui/notifications/initialized').targetOrigin,'*');s.event({structuredContent:{id:'private-thread',status:'completed',title:'总结',role:'审阅者',model:'codex-x',currentAssistantMessages:['结果']}});
 assert.match(s.els.get('#content').textContent,/总结.*审阅者.*codex-x.*结果/s);
 assert.doesNotMatch(s.els.get('#content').textContent,/private-thread|completed/);
 s.event({structuredContent:{status:'running',title:'新任务',currentAssistantMessages:[]}});
 assert.match(s.els.get('#content').textContent,/新任务/);assert.doesNotMatch(s.els.get('#content').textContent,/总结|结果/);
 s.event({structuredContent:null});assert.match(s.els.get('#content').textContent,/没有可显示/);
});
test('renders bounded multiline Chinese assistant reply and file reference; input clears prior result',()=>{
 const s=setup(),reply='已完成检查。\n\n- 修复了状态同步\n- 补充回归测试\n\n文件：`src/reviewer.ts:42`';
 s.event({structuredContent:{status:'completed',title:'审查结果',capturedAt:'2026-11-18T09:30:00Z',currentAssistantMessages:[reply]}});
 assert.ok(s.els.get('#content').textContent.includes(reply));
 assert.match(s.els.get('#content').textContent,/2026-11-18T09:30:00Z/);
 s.event({},s.parent,'ui/notifications/tool-input');
 assert.match(s.els.get('#content').textContent,/等待宿主/);
 assert.doesNotMatch(s.els.get('#content').textContent,/src\/reviewer|审查结果/);
});
test('renders verified bounded multiline goal as labeled text and marks truncation',()=>{
 const s=setup(),goal='请检查这些更改：\n- 状态同步\n文件：src/reviewer.ts:42 <img src=x>';
 s.event({_meta:{'gg/taskSnapshot':{status:'running',goal,goalTruncated:true,currentAssistantMessages:[]}}});
 assert.ok(s.els.get('#content').textContent.includes(goal));
 assert.match(s.els.get('#content').textContent,/本轮请求 · 内容已截断/);
 assert.equal(s.els.get('#content').children[0].children.some(child=>child.tagName==='img'),false);
 s.event({structuredContent:{status:'completed',goal:'unverified',currentAssistantMessages:['答复']}});
 assert.doesNotMatch(s.els.get('#content').textContent,/unverified/);
 s.event({_meta:{'gg/taskSnapshot':{status:'completed',goal:'😀'.repeat(1001),currentAssistantMessages:['答复']}}});
 assert.doesNotMatch(s.els.get('#content').textContent,/😀/);
});
test('welcome is static, clears prior result, then accepts the next signed snapshot without tool calls',()=>{
 const s=setup(),welcome={view:'welcome',message:'must never echo'};
 s.event({structuredContent:welcome});
 const copy='面板已打开，尚未收到本对话的任务结果。请在原主对话中请求展示该任务结果。';
 assert.equal(s.els.get('#content').textContent,copy);
 assert.doesNotMatch(s.els.get('#content').textContent,/must never echo/);
 s.event({structuredContent:{id:'private',status:'completed',title:'结果',currentAssistantMessages:['可见答复']}});
 assert.match(s.els.get('#content').textContent,/可见答复/);
 s.event({structuredContent:welcome});
 assert.equal(s.els.get('#content').textContent,copy);
 assert.equal(s.sent.filter(m=>m.method==='tools/call').length,0);
});
test('ignores foreign source and accepts only official tool-result; metadata takes precedence',()=>{
 const s=setup();s.event({structuredContent:{title:'foreign'}},{});
 assert.match(s.els.get('#content').textContent,/等待宿主/);
 s.event({_meta:{'gg/taskSnapshot':{status:'failed',title:'Meta title',currentAssistantMessages:['Oops']}},structuredContent:{title:'wrong'}});
 assert.match(s.els.get('#content').textContent,/Meta title.*Oops/s);assert.doesNotMatch(s.els.get('#content').textContent,/wrong/);
 assert.doesNotMatch(html,/tools\/call|fetch\(|localStorage|setInterval|setTimeout/);
});
