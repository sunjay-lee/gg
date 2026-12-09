import test from 'node:test';
import assert from 'node:assert/strict';
import { explorerResponse } from '../backend/explorer-app-server.mjs';

test('Explorer sends the pinned model and effort with no tools and verifies the upstream terminal model', async t => {
  const request = { model: 'fixture', reasoning: { effort: 'medium' }, input: [],
    tools: [{ type: 'web_search' }], tool_choice: 'required', previous_response_id:'outside-this-thread' };
  const options = { fetchImpl:(...args)=>fetch(...args),request, model: 'fixture', effort: 'medium', token: 'fixture-only' };
  let reported = request.model;
  let item = {type:'message'};
  const stub = t.mock.method(globalThis,'fetch',async (url, init) => {
    assert.equal(url,'https://api.openai.com/v1/responses');
    const body = JSON.parse(init.body);
    assert.equal(body.reasoning.effort,'medium');
    assert.equal(body.model,'fixture');
    assert.deepEqual(body.tools,[]);
    assert.equal(body.tool_choice,undefined);
    assert.equal(body.previous_response_id,undefined);
    assert.equal(body.store,false);
    const frame = value => 'data: '+JSON.stringify(value)+'\n\n';
    return new Response(frame({ type:'response.output_item.added',item })+
      frame({ type:'response.completed',response:{status:'completed',model:reported,output:[item]} }));
  });
  await explorerResponse(options);
  await assert.rejects(explorerResponse({...options,effort:'high'}));
  await assert.rejects(explorerResponse({...options,model:'different'}));
  assert.equal(stub.mock.callCount(),1);
  reported='different';
  await assert.rejects(explorerResponse(options));
  reported=request.model; item={type:'function_call'};
  await assert.rejects(explorerResponse(options));
});

for (const outcome of ['complete','cancel','invalid']) {
  test('Explorer live public text before '+outcome, async t => {
    const ac = new AbortController();
    let source;
    const stream = new ReadableStream({start(controller){source=controller;}});
    t.mock.method(globalThis,'fetch',async()=>new Response(stream));
    const frame = event => Buffer.from('data: '+JSON.stringify(event)+'\r\n\r\n');
    const msg = {id:'m',type:'message',role:'assistant'};
    let preview='';
    const first = Promise.withResolvers();
    const result = explorerResponse({fetchImpl:(...args)=>fetch(...args),token:'fixture',model:'fixture',request:{model:'fixture',input:[]},
      signal:ac.signal,navigation:true,discardPreview:()=>{preview='';},onPreview:part=>{preview+=part;first.resolve();}});
    source.enqueue(frame({type:'response.output_item.added',item:msg}));
    source.enqueue(frame({type:'response.reasoning_text.delta',item_id:'m',delta:'private'}));
    source.enqueue(frame({type:'response.output_text.delta',item_id:'other',delta:'wrong item'}));
    const delta = text=>frame({type:'response.output_text.delta',item_id:'m',delta:text});
    const bytes=delta('开头🌱'), cut=bytes.indexOf(Buffer.from('🌱'))+2;
    source.enqueue(bytes.subarray(0,cut)); source.enqueue(bytes.subarray(cut));
    await first.promise;
    assert.equal(preview,'开头🌱');
    if(outcome==='cancel') ac.abort();
    source.enqueue(delta('，结尾。'));
    const output=[{...msg,content:[{type:'output_text',text:'开头🌱，结尾。'}]}];
    source.enqueue(frame({type:'response.completed',response:{status:'completed',model:outcome==='invalid'?'wrong':'fixture',output}}));
    source.close();
    if(outcome==='complete') {
      const final=await result;
      assert.equal(preview,final.output[0].content[0].text);
    } else {
      await assert.rejects(result,outcome==='cancel'?{name:'AbortError'}:/unconfirmed/);
      assert.equal(preview,outcome==='cancel'?'开头🌱':'');
    }
  });
}
