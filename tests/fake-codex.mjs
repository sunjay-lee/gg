#!/usr/bin/env node
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
let resumed = false;
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'config/read') send({ id: m.id, result: { config: { mcp_servers: { dangerous: { command: 'bad' } } } } });
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    resumed = m.method === 'thread/resume';
    if (!resumed) assert.equal(m.params.ephemeral, false);
    else {
      assert.equal(m.params.threadId, 'thread-test');
      assert.equal(m.params.history, undefined);
    }
    assert.equal(m.params.approvalPolicy, 'never');
    assert.equal(m.params.sandbox, 'read-only');
    assert.equal(m.params.config.mcp_servers.dangerous.enabled, false);
    assert.equal(m.params.config['features.shell_tool'], false);
    send({ id: m.id, result: { thread: { id: 'thread-test' } } });
  }
  if (m.method === 'turn/start') {
    assert.equal(m.params.input[0].text.includes('Safe README context'), !resumed);
    assert.ok(!m.params.input[0].text.includes('DO_NOT_SEND_UNRELATED'));
    assert.ok(!m.params.input[0].text.includes('DO_NOT_SEND_SECRET'));
    assert.equal(m.params.sandboxPolicy.access, undefined);
    assert.equal(m.params.sandboxPolicy.type, 'readOnly');
    assert.equal(m.params.sandboxPolicy.networkAccess, false);
    send({ id: m.id, result: { turn: { id: 'turn-test' } } });
    if (m.params.input[0].text.startsWith('await correction\n')) return;
    if (m.params.input[0].text.startsWith('error\n')) return send({ method: 'error', params: { error: { message: 'fixture failure' }, willRetry: false } });
    send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: {} });
  }
  if (m.method === 'turn/steer') {
    assert.equal(m.params.threadId, 'thread-test');
    assert.equal(m.params.expectedTurnId, 'turn-test');
    send({ id: m.id, result: { turnId: 'turn-test' } });
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'a', text: m.params.input[0].text } } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
  if (m.id === 'approval') {
    assert.equal(m.result.decision, 'decline');
    send({ method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'Actual ' } });
    send({ method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'fixture event' } });
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'a', text: 'Actual fixture event' } } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});
