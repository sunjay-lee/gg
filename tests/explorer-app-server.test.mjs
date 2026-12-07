import test from 'node:test';
import assert from 'node:assert/strict';
import { explorerResponse } from '../backend/explorer-app-server.mjs';

test('Explorer sends the pinned model and effort with no tools and verifies the upstream terminal model', async t => {
  const request = { model: 'fixture', reasoning: { effort: 'medium' }, input: [],
    tools: [{ type: 'web_search' }], tool_choice: 'required', previous_response_id:'outside-this-thread' };
  const options = { request, model: 'fixture', effort: 'medium', token: 'fixture-only' };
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
