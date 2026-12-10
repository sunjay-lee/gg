import { tmpdir } from 'node:os';
import { issueConversationToolDispatch, consumeConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanArgs, envelope, receipt, tools, toolNames, paneTools, withTaskSnapshot } from '../plugin/global/runtime.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { stageGlobal } from '../scripts/stage-global.mjs';
test('global arguments use exact bounded typed allowlists', () => {
  const a = { title: 'Review', goal: 'Read code', role: 'reviewer', files: ['Readme.md'], toolSummary: 'Review code' };
  assert.equal(cleanArgs('team_run', a).toolSummary, undefined);
  for (const role of ['designer','fixer','observer']) assert.equal(cleanArgs('team_run',{ ...a, role }).role,role);
  for (const patch of [{ files: [1] }, { files: ['../secret'] }, { role: 'unknown-specialist' }, { title: '' }, { auto_route: 'true' }, { stamp: 'unsigned' }, { goal: [] }])
    assert.throws(() => cleanArgs('team_run', { ...a, ...patch }));
  assert.throws(() => cleanArgs('panel', {}));
  assert.deepEqual(tools.map(t => toolNames[t.name]), ['mcp_agent-team-global_team_team_run','mcp_agent-team-global_team_team_status','mcp_agent-team-global_team_team_continue']);
});
test('global dispatch signs the exact review target and projects it into Fixer and Reviewer receipts', t => {
  const root=realpathSync(mkdtempSync('/tmp/gg-review-target-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={key:randomBytes(32),roots:[root],ledger:root,toolNames};
  const candidate={fixer_job_id:'12e4567a-1234-4321-8765-030102030405',commit:'a'.repeat(40)};
  const args=cleanArgs('team_run',{role:'reviewer',goal:'Inspect',title:'Review',candidate});
  const ctx={workspacePaths:[root],conversationId:'review-test',toolName:toolNames.team_run,args};
  const stamp=issueConversationToolDispatch(config,ctx);
  assert.throws(()=>consumeConversationToolDispatch(config,{...ctx,args:{...args,stamp,candidate:{...candidate,commit:'b'.repeat(40)}}}));
  assert.deepEqual(consumeConversationToolDispatch(config,{...ctx,args:{...args,stamp}}).args.candidate,candidate);
  for(const change of [{files:[]},{role:'fixer'},{candidate:{...candidate,commit:'short'}}])
    assert.throws(()=>cleanArgs('team_run',{...args,...change}));
  const project=j=>receipt({structuredContent:j},'team_status').structuredContent;
  assert.deepEqual(project({role:'fixer',status:'completed',id:candidate.fixer_job_id,candidate}).candidate,candidate);
  assert.deepEqual(project({role:'reviewer',reviewTarget:candidate}).reviewTarget,candidate);
});
test('Fixer follow-up signs read-only hints separately from the write scope', t => {
  const root=realpathSync(mkdtempSync('/tmp/gg-fixer-hints-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={key:randomBytes(32),roots:[root],ledger:root,toolNames};
  const args=cleanArgs('team_continue',{role:'fixer',job_id:'12e4567a-1234-4321-8765-030102030405',
    goal:'Verify the sample',verify_files:['sample.sql']});
  assert.equal(args.files,undefined);
  for(const change of [{role:'reviewer'},{verify_files:['../sample.sql']},{verify_files:['sample.sql','sample.sql']}])
    assert.throws(()=>cleanArgs('team_continue',{...args,...change}));
  const ctx={workspacePaths:[root],conversationId:'fixture',toolName:toolNames.team_continue,args};
  const stamp=issueConversationToolDispatch(config,ctx);
  assert.throws(()=>consumeConversationToolDispatch(config,{...ctx,args:{...args,stamp,verify_files:['other.sql']}}));
  assert.deepEqual(consumeConversationToolDispatch(config,{...ctx,args:{...args,stamp}}).args,args);
  const retry=cleanArgs('team_continue',{role:'fixer',job_id:args.job_id,retry_review:'a'.repeat(40)});
  assert.throws(()=>cleanArgs('team_continue',{...retry,goal:'Change the result'}));
  const ticket=issueConversationToolDispatch(config,{...ctx,args:retry});
  assert.throws(()=>consumeConversationToolDispatch(config,{...ctx,args:{...retry,retry_review:'b'.repeat(40),stamp:ticket}}));
  assert.deepEqual(consumeConversationToolDispatch(config,{...ctx,args:{...retry,stamp:ticket}}).args,retry);
  const denied={dispatch:'scope_expansion_denied',started:false,role:'fixer',instructions:'Retry the original job.'};
  assert.deepEqual(receipt({structuredContent:denied},'team_continue').structuredContent,denied);
});
test('deployed CLI waits for run/continue/status, bounds waits, isolates ownership and shuts down', { timeout: 45000 }, async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'global-runtime-')));
  const root = join(base, 'project'), state = join(base, 'private'), home = join(base, 'home');
  for (const p of [root, state, home]) mkdirSync(p, { mode: 0o700 });
  for (const p of ['ledger','jobs']) mkdirSync(join(state, p), { mode: 0o700 });
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'README.md'), 'Safe README context');
  const bin = join(base, 'codex');
  const mock = join(base, 'mock.mjs');
  writeFileSync(mock, `import {createInterface} from 'node:readline';
const send = m => console.log(JSON.stringify(m));
let turns=0;
createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line);
 if(m.method==='initialize') send({id:m.id,result:{}});
 if(m.method==='config/read') send({id:m.id,result:{config:{}}});
 if(m.method==='thread/start'||m.method==='thread/resume') send({id:m.id,result:{thread:{id:'fixture-thread'},model:'fixture'}});
 if(m.method==='turn/start') {
  if(++turns!==1) throw Error('Repeated semantic action');
  send({id:m.id,result:{turn:{id:'fixture-turn'}}});
  if(m.params.input[0].text.startsWith('slow')) return;
  setTimeout(()=>{
   send({method:'item/completed',params:{item:{type:'agentMessage',id:'answer',text:m.params.input[0].text.startsWith('Continue')?'Continued fixture event':'Actual fixture event'}}});
   send({method:'turn/completed',params:{turn:{status:'completed'}}});
  },350);
 }
});`);
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${mock}'\n`, { mode: 0o700 });
  const config = join(state, 'config.json');
  const configData = { version: 1, key: randomBytes(32).toString('hex'), ledger: join(state,'ledger'),
    stateDir: join(state,'jobs'), projects: [root], codexBin: bin, codexHome: home, model: 'fixture', experimentalTaskPane: true };
  writeFileSync(config, JSON.stringify(configData), { mode: 0o600 });
  const pkg = join(base, 'package');
  stageGlobal(pkg, config, pkg, undefined, { experimentalTaskPane: true });
  const cli = join(pkg, 'plugin/global/cli.mjs');
  const hook = (name, args, conversationId = 'owner') => new Promise((resolveHook, reject) => {
    const child = spawn(process.execPath, [cli, 'hook', '--config', config]);
    let out = ''; child.stdout.on('data', c => out += c);
    child.on('error', reject);
    child.on('exit', () => { try { resolveHook(JSON.parse(out)); } catch (e) { reject(e); } });
    child.stdin.end(JSON.stringify({ hookEventName: 'PreToolUse', workspacePaths: [root], conversationId,
      toolCall: { name: toolNames[name], args } }));
  });
  let child, next = 0, pending;
  function start() {
    pending = new Map();
    child = spawn(process.execPath, [cli, 'mcp', '--config', config]);
    createInterface({ input: child.stdout }).on('line', line => {
      const m = JSON.parse(line); pending.get(m.id)?.(m); pending.delete(m.id);
    });
  }
  const call = (method, params) => new Promise(resolveCall => {
    const id = ++next; pending.set(id, resolveCall);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const stop = () => new Promise(resolveStop => { child.once('exit', resolveStop); child.stdin.end(); });
  async function signed(name, args, owner = 'owner') {
    const h = await hook(name, { ...args, toolSummary: 'Host summary' }, owner);
    assert.equal(h.decision, 'allow');
    return { name, arguments: { ...args, ...h.overwrite }, _meta: { conversationId: 'not-authority' } };
  }
  try {
    start();
    const listed = await call('tools/list', {});
    const resourceList = await call('resources/list', {});
    const resource = await call('resources/read', { uri: resourceList.result.resources[0].uri });
    assert.ok(resource.result.contents[0].text.includes('<'));
    assert.ok((await call('resources/read', { uri: 'file:///etc/passwd' })).error);
    const unsigned = await call('tools/call', { name: 'team_status', arguments: { job_id: '00000000-0000-0000-0000-000000000000' } });
    assert.ok(unsigned.error);
    assert.equal(unsigned.result, undefined);
    const manual = await call('tools/call', { name: 'team_status', arguments: {} });
    assert.equal(manual.result.structuredContent.view, 'welcome');
    for (const argumentsValue of [{ toolSummary: 1 }, { toolSummary: '' }, { stamp: '' }, { job_id: '' }, { extra: true }]) {
      const invalid = await call('tools/call', { name: 'team_status', arguments: argumentsValue });
      assert.ok(invalid.error);
      assert.equal(invalid.result, undefined);
    }
    assert.equal((await hook('team_status', {})).decision, 'deny');
    for (const t of listed.result.tools) {
      assert.match(toolNames[t.name], /^mcp_agent-team-global_team_team_(run|status|continue)$/);
      assert.equal(t.inputSchema.properties.toolSummary, undefined);
    }
    const args = { title: 'Fixture', role: 'explorer', goal: 'Read README.md:1\nPublic relay ABC_123', files: ['README.md'], auto_route: true };
    const request = await signed('team_run', args);
    const mismatch = structuredClone(request); mismatch.arguments.goal += ' changed';
    assert.ok((await call('tools/call', mismatch)).error);
    const run = await call('tools/call', request);
    assert.ok(run.result, JSON.stringify(run));
    const id = run.result.structuredContent.id;
    assert.ok(id);
    assert.equal(run.result.structuredContent.status, 'completed');
    assert.deepEqual(run.result.structuredContent.currentAssistantMessages, ['Actual fixture event']);
    assert.equal(run.result._meta, undefined);
    assert.ok(run.result.content[0].text.includes('Actual fixture event'));
    assert.ok((await call('tools/call', request)).error);
    async function completed() {
      for (let i = 0; i < 30; i++) {
        const r = await call('tools/call', await signed('team_status', { job_id: id }));
        assert.ok(r.result, JSON.stringify(r));
        if (r.result.structuredContent.status === 'completed') return r.result.structuredContent;
        await new Promise(r => setTimeout(r, 50));
      }
      assert.fail('job did not complete');
    }
    assert.deepEqual((await completed()).currentAssistantMessages, ['Actual fixture event']);
    const authorizedPane = await call('tools/call', await signed('team_status', { job_id: id }));
    assert.equal(authorizedPane.result._meta['gg/taskSnapshot'].id, id);
    assert.equal(authorizedPane.result._meta['gg/taskSnapshot'].goal, args.goal);
    assert.deepEqual(authorizedPane.result.structuredContent.currentAssistantMessages, ['Actual fixture event']);
    assert.deepEqual((await call('tools/call', { name: 'team_status', arguments: {} })).result, manual.result);
    await stop();
    delete configData.experimentalTaskPane;
    writeFileSync(config, JSON.stringify(configData), { mode: 0o600 });
    start();
    const defaultTools = (await call('tools/list', {})).result.tools;
    assert.ok(defaultTools.every(t => t._meta === undefined));
    const initialized = await call('initialize', {});
    assert.equal(initialized.result.capabilities.resources, undefined);
    assert.equal((await call('resources/list', {})).error.code, -32601);
    assert.equal((await call('resources/read', { uri: resourceList.result.resources[0].uri })).error.code, -32601);
    assert.ok((await call('tools/call', { name: 'team_status', arguments: {} })).error);
    assert.equal((await completed()).id, id);
    const defaultStatus = await call('tools/call', await signed('team_status', { job_id: id }));
    assert.equal(defaultStatus.result._meta, undefined);
    assert.deepEqual(defaultStatus.result.structuredContent.currentAssistantMessages, ['Actual fixture event']);
    assert.ok((await call('tools/call', await signed('team_status', { job_id: id }, 'foreign'))).error);
    const continued = await call('tools/call', await signed('team_continue', { job_id: id, role: 'explorer', goal: 'Continue\nRead README.md:1', files: ['README.md'] }));
    assert.equal(continued.result?.structuredContent.id, id, JSON.stringify(continued));
    assert.equal(continued.result.structuredContent.status, 'completed');
    assert.deepEqual(continued.result.structuredContent.currentAssistantMessages, ['Continued fixture event']);
    assert.equal(continued.result._meta, undefined);
    assert.ok(continued.result.content[0].text.includes('Continued fixture event'));
    // Native handoff is immediate and does not enter the wait/read path.
    presetStore(root, join(state,'jobs')).save({ preset: 'native', bindings: {
      explorer: { provider: 'codex', model: 'fixture' }, reviewer: { provider: 'codex', model: 'fixture' },
      oracle: { provider: 'antigravity', tier: 'inherit' } } });
    let before = Date.now();
    const native = await call('tools/call', await signed('team_run', { ...args, role: 'oracle' }));
    assert.equal(native.result.structuredContent.dispatch, 'host_required');
    assert.equal(native.result._meta, undefined);
    assert.ok(Date.now() - before < 2000);
    before = Date.now();
    const slow = await call('tools/call', await signed('team_run', { ...args, goal: 'slow' }));
    assert.equal(slow.result.structuredContent.status, 'running');
    assert.equal(slow.result.structuredContent.waitTimedOut, true);
    assert.equal(slow.result._meta, undefined);
    assert.match(slow.result.structuredContent.nextAction, /not automatically pushed/);
    assert.ok(Date.now() - before >= 14500);
    const slowId = slow.result.structuredContent.id;
    before = Date.now();
    const waiting = await call('tools/call', await signed('team_status', { job_id: slowId }));
    assert.equal(waiting.result.structuredContent.waitTimedOut, true);
    assert.ok(Date.now() - before >= 14500);
    assert.ok((await call('tools/call', await signed('team_status', { job_id: slowId }, 'foreign'))).error);
    // EOF interrupts an active bounded wait and closes the owned process tree.
    const active = call('tools/call', await signed('team_status', { job_id: slowId }));
    await new Promise(r => setTimeout(r, 100));
    before = Date.now();
    await stop();
    await active;
    assert.ok(Date.now() - before < 2000);
  } finally {
    if (child && child.exitCode === null) await stop();
    rmSync(base, { recursive: true, force: true });
  }
});
test('envelopes are bounded routing hints with exact fields', () => {
  const encode = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  assert.equal(envelope(encode({ root: '/project', conversationId: 'c', token: 'signed' })).token, 'signed');
  assert.throws(() => envelope(encode({ root: '/project', conversationId: 'c', token: 'signed', extra: 1 })));
});
test('receipts omit private data and expose signed status output only', () => {
  const reply = { structuredContent: { id: 'job', status: 'failed', title: 'Review', threadId: 'private', project: '/private/root',
    currentAssistantMessages: ['Failure at /private/root relay token=PUBLIC src/file.mjs:12'], messages: ['secret history', 'Codex failed at /private/root password=credential'] } };
  const status = receipt(reply, 'team_status').structuredContent;
  assert.equal(status.threadId, undefined);
  assert.equal(status.project, undefined);
  assert.match(status.error, /failed/);
  assert.deepEqual(status.currentAssistantMessages, ['Failure at [path] relay token=PUBLIC src/file.mjs:12']);
  assert.equal(status.error, 'Codex failed at [path] password=[redacted]');
  const mediaTask = 'x'.repeat(16000) + '\nWorkspace files:\n/test/card.png';
  assert.equal(receipt({ structuredContent: { dispatch: 'host_required', task: mediaTask } }, 'team_run').structuredContent.task, mediaTask);
  const native = receipt({ structuredContent: { dispatch: 'host_required', task: 'Read src/file.mjs:12\nrelay token=PUBLIC', role: 'oracle' } }, 'team_run');
  assert.equal(native.structuredContent.task, 'Read src/file.mjs:12\nrelay token=PUBLIC');
  assert.deepEqual(receipt(reply, 'team_run').structuredContent.currentAssistantMessages, status.currentAssistantMessages);
});
test('subscription failures distinguish retained adapter reasons from legacy unknowns', () => {
  const job = {status:'failed', executor:'siwc', messages:['SIWC inference unavailable or unsuccessful; no fallback']};
  const result = extra => receipt({ structuredContent:{ ...job,...extra } },'team_status').structuredContent.error;
  assert.match(result({}), /旧任务未记录具体原因/);
  assert.match(result({failureCode:'access_unavailable'}), /ChatGPT.*access_unavailable/);
  assert.doesNotMatch(result({failureCode:'unsafe raw /path'}), /unsafe|Codex/);
});
test('pane is opt-in status-only, static metadata and bounded authorized snapshot', () => {
  assert.ok(paneTools(false).every(t => t._meta === undefined));
  assert.ok(paneTools(true).filter(t => t.name !== 'team_status').every(t => t._meta === undefined));
  assert.deepEqual(paneTools(true).find(t => t.name === 'team_status')._meta.ui.visibility, ['model']);
  const result = receipt({ structuredContent: { id: 'job', status: 'completed', currentAssistantMessages: Array(100).fill('\u0000'.repeat(8000)) } }, 'team_status');
  const pane = withTaskSnapshot(result);
  assert.ok(Buffer.byteLength(JSON.stringify(pane)) < 262144);
  assert.ok(Buffer.byteLength(JSON.stringify(pane._meta)) < 8192);
  assert.ok(pane._meta['gg/taskSnapshot'].capturedAt);
});
test('long UTF-8 and escaped replies retain latest visible prefix with truncation marker', () => {
  for (const text of ['中文结果😀'.repeat(1500), '"\\\n\u0000中文'.repeat(1500)]) {
    const baseline = receipt({ structuredContent: { id: 'job', status: 'completed',
      currentAssistantMessages: ['old response', `LATEST: ${text}`] } }, 'team_status');
    const result = withTaskSnapshot(baseline);
    const snapshot = result._meta['gg/taskSnapshot'];
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.currentAssistantMessages.length, 1);
    assert.ok(snapshot.currentAssistantMessages[0].startsWith('LATEST: '));
    assert.match(snapshot.currentAssistantMessages[0], /truncated/);
    assert.ok(snapshot.currentAssistantMessages[0].length > 100);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 8000);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 262144);
    assert.deepEqual(result._meta['gg/taskSnapshot'], snapshot);
    assert.deepEqual(result.content, baseline.content);
    assert.deepEqual(result.structuredContent, baseline.structuredContent);
    assert.equal(baseline.structuredContent.currentAssistantMessages.length, 2);
  }
});
test('snapshot bounds failed ancillary fields without assistant messages', () => {
  for (const error of ['错误'.repeat(1000), '\u0000'.repeat(2000), '😀'.repeat(2000)]) {
    const baseline = { content: [{ type: 'text', text: error }], structuredContent: {
      id: '00000000-0000-0000-0000-000000000000', status: 'failed', title: '失败任务',
      role: 'reviewer', error,
    } };
    const result = withTaskSnapshot(baseline, '😀'.repeat(1000));
    const snapshot = result._meta['gg/taskSnapshot'];
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 8000);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 262144);
    assert.match(snapshot.error, /truncated/);
    assert.match(snapshot.goal, /truncated/);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.goalTruncated, true);
    assert.ok(snapshot.error.startsWith(Array.from(error)[0]));
    assert.ok(snapshot.goal.startsWith('😀'));
    assert.equal(snapshot.currentAssistantMessages, undefined);
    assert.deepEqual(result.content, baseline.content);
    assert.deepEqual(result.structuredContent, baseline.structuredContent);
  }
});
test('receipt appends voice-isolation boundary only when specialist messages are present and gg-team embeds natural voice rules', () => {
  const withMessages = receipt({ structuredContent: { id: 'job', status: 'completed',
    currentAssistantMessages: ['Specialist raw note'] } }, 'team_status');
  assert.equal(withMessages.content.length, 2);
  assert.deepEqual(JSON.parse(withMessages.content[0].text), withMessages.structuredContent);
  assert.match(withMessages.content[1].text, /not a draft reply/);
  assert.ok(Buffer.byteLength(JSON.stringify(withTaskSnapshot(withMessages)._meta['gg/taskSnapshot'])) <= 8000);

  for (const sc of [
    { dispatch: 'host_required', task: 'Inspect UI', role: 'designer', agent: 'gg-designer-inherit', tool: 'invoke_subagent' },
    { id: 'job', status: 'running', waitTimedOut: true },
    { id: 'job', status: 'failed', executor: 'siwc', failureCode: 'timeout' },
  ]) {
    assert.equal(receipt({ structuredContent: sc }, 'team_status').content.length, 1);
  }

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gg-voice-stage-')));
  try {
    const config = join(base, 'config.json');
    const pkg = join(base, 'pkg');
    const repo = join(base, 'repo');
    const ledger = join(base, 'ledger');
    const jobs = join(base, 'jobs');
    const pluginState = join(base, 'siwc');
    for (const p of [repo, ledger, jobs, pluginState]) mkdirSync(p, { mode: 0o700 });
    execFileSync('git', ['init', '-q', repo]);
    writeFileSync(config, JSON.stringify({
      version: 1, key: 'a'.repeat(64), ledger, stateDir: jobs, projects: [repo],
      modelPolicy: 'account-catalog', experimentalTeamHistory: true, pluginAccount: true, pluginStateDir: pluginState,
    }), { mode: 0o600 });
    stageGlobal(pkg, config, pkg, undefined, { experimentalTeamHistory: true, pluginAccount: true });
    const orchestrator = execFileSync('cat', [join(pkg, 'agents/gg-team.md')], { encoding: 'utf8' });
    assert.match(orchestrator, /Delegate a complete outcome/);
    assert.match(orchestrator, /Reuse specialist evidence/);
    assert.match(orchestrator, /Communication & Voice Isolation/);
    assert.match(orchestrator, /never as a draft reply/);
    const skill = execFileSync('cat', [join(pkg, 'skills/agent-team/SKILL.md')], { encoding: 'utf8' });
    assert.match(skill, /Fixer or implementation Designer follow-up[^\n]*same job remains eligible for team_continue/);
    assert.match(skill, /Only Fixer accepts optional verify_files/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

for (const role of ['fixer', 'designer']) {
  test(`${role} timeout receipt recommends a valid same-job continuation`, () => {
    const id = '12e4567a-1234-4321-8765-030102030405';
    const commit = 'a'.repeat(40);
    const job = { id, role, status: 'failed', executor: 'siwc', failureCode: 'timeout',
      candidate: { commit }, ...(role === 'designer' ? { implementation: true } : {}) };
    const out = receipt({ structuredContent: job }, 'team_continue').structuredContent;
    assert.deepEqual(out.retainedCandidate, { fixer_job_id: id, commit });
    assert.match(out.validationHint, /team_continue on this same job/);
    assert.match(out.validationHint, /Omit files/);

    const args = { job_id: id, role, goal: 'Verify the retained candidate' };
    assert.deepEqual(cleanArgs('team_continue', args), args);
    const withHints = { ...args, verify_files: ['sample.sql'] };
    if (role === 'fixer') {
      assert.match(out.validationHint, /verify_files is optional/);
      assert.deepEqual(cleanArgs('team_continue', withHints), withHints);
    } else {
      assert.doesNotMatch(out.validationHint, /verify_files/);
      assert.throws(() => cleanArgs('team_continue', withHints));
    }
  });
}
test('formal review, user approval and advisory inspection remain distinct',()=>{
  const id='12345678-1234-4123-8123-123456789012',commit='a'.repeat(40);
  const project=j=>receipt({structuredContent:{id,status:'completed',...j}},'team_status').structuredContent;
  const candidate={engineering:true,commit,verification:{commit,status:'completed'},review:{commit,complete:true,verdict:'unavailable'}};
  const r=project({role:'fixer',candidate});
  assert.equal(r.applyReady,false);assert.equal(r.reviewRecovery.arguments.retry_review,commit);
  for(const role of ['fixer','designer']){
    const {tool,arguments:args}=project({role,candidate}).reviewRecovery;
    assert.deepEqual(cleanArgs(tool,args),{job_id:id,role,retry_review:commit});
  }
  candidate.review.verdict='accept';
  assert.equal(project({role:'designer',candidate}).applyReady,true);
  assert.equal(project({role:'designer',candidate}).requiresUserApproval,true);
  candidate.review.commit='b'.repeat(40);
  assert.equal(project({role:'fixer',candidate}).applyReady,false);
  const a=project({role:'reviewer',reviewTarget:{fixer_job_id:id,commit}});
  assert.ok(a.advisoryOnly);assert.equal(a.updatesFormalReview,false);
});
test('engineering wake keeps the summary while status retains longer command evidence',()=>{
  const original={command:'test',stdout:'a'.repeat(3000),summary:'confirmed'};
  const reply={structuredContent:{engineering:true,status:'completed',currentAssistantMessages:[JSON.stringify(original)]}};
  const read=name=>JSON.parse(receipt(reply,name).structuredContent.currentAssistantMessages[0]);
  assert.deepEqual(read('team_status'),original);
  const brief=read('team_explorer_wait');
  assert.ok(brief.stdout.length<512);assert.equal(brief.summary,'confirmed');assert.equal(brief.detail,'team_status');
});
test('draft and release are signed per turn and cannot be interchanged',t=>{
  const root=realpathSync(mkdtempSync('/tmp/gg-draft-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={key:randomBytes(32),roots:[root],ledger:root,toolNames};
  const id='12e4567a-1234-4321-8765-030102030405';
  for(const name of ['team_run','team_continue']){
    const initial=name==='team_run';
    const args=cleanArgs(name,{role:'designer',goal:'Check',delivery:'draft',...(initial?{title:'Draft',implementation:true}:{job_id:id})});
    const ctx={workspacePaths:[root],conversationId:'draft-test',toolName:toolNames[name],args};
    const stamp=issueConversationToolDispatch(config,ctx);
    assert.throws(()=>consumeConversationToolDispatch(config,{...ctx,args:{...args,delivery:'direct',stamp}}));
    assert.equal(consumeConversationToolDispatch(config,{...ctx,args:{...args,stamp}}).args.delivery,'draft');
    assert.throws(()=>cleanArgs(name,{...args,role:'explorer'}));
    if(!initial)assert.throws(()=>cleanArgs(name,{...args,amend:true}));
  }
  const r=receipt({structuredContent:{id,role:'fixer',status:'completed',engineering:true,delivery:'direct',holdDraft:true,draftRetained:true,resolutionRequired:true}},'team_explorer_wait').structuredContent;
  assert.equal(r.delivery,'draft');assert.equal(r.draftRetained,true);assert.match(r.validationHint,/delivery=direct/);
});
test('a passed draft check does not imply writeback or Git integration',()=>{
  const project=data=>receipt({structuredContent:{role:'fixer',engineering:true,status:'completed',...data}},'team_explorer_wait').structuredContent;
  const source={view:'draft',version:1,changedCount:1};
  const draft=project({delivery:'direct',resolutionRequired:true,draftRetained:true,holdDraft:true,
    deliveryEvidence:{state:'draft',verified:true,source,paths:['x']}});
  assert.equal(draft.verificationStatus,'passed');assert.equal(draft.deliveryState,'draft');
  assert.equal(draft.writebackChecked,undefined);assert.equal(draft.checkedSource.view,'draft');
  const final=project({delivery:'direct',deliveryEvidence:{state:'written',verified:true,source,paths:['x'],writebackChecked:true}});
  assert.equal(final.deliveryState,'written');assert.equal(final.writebackChecked,true);
  assert.equal(final.checkedSource.view,'draft');
});

test('a failed investigation reports partial evidence with original job identity, and archived checks keep their turn',()=>{
 const id='00000000-0000-4000-8000-000000000001';
 assert.deepEqual(cleanArgs('team_status',{job_id:id,evidence_id:id}),{job_id:id,evidence_id:id});
 assert.throws(()=>cleanArgs('team_status',{job_id:id,evidence_id:'../another-job'}));
 const j={id,role:'explorer',executor:'explorer-app',threadId:'local',persistentThread:true,status:'failed',
   retainedDialogue:{turns:[{sequence:2,preview:'partial only'}]},verificationReceipts:[],
   archivedCheck:{turn:1,tool:'verify_python',evidenceId:id,status:'completed',exitCode:0,inputs:[],stdout:'25'}};
 const out=receipt({structuredContent:j},'team_status').structuredContent;
 assert.equal(out.turn,2);assert.equal(out.verification[0].turn,1);
 assert.equal(out.recovery.job_id,id);assert.equal(out.recovery.partial,'partial only');
 assert.equal(out.status,'failed');assert.equal(out.currentAssistantMessages,undefined);
});

test('plain status needs only the job id and earlier checks never carry a later delivery verdict',()=>{
  const id='12e4567a-1234-4321-8765-030102030405';
  const spec=tools.find(t=>t.name==='team_status').inputSchema;
  assert.deepEqual(spec.required,['job_id']);
  assert.deepEqual(cleanArgs('team_status',{job_id:id}),{job_id:id});
  const check={tool:'run_build_or_test',turn:2,update:1,evidenceId:id,inputs:[],command:'make test',stdout:'ok',status:'completed',exitCode:0};
  const job={id,status:'completed',role:'fixer',executor:'siwc',engineering:true,delivery:'direct',inPlace:true,
    retainedDialogue:{turns:[{sequence:2,goalCuts:[[3,0]]}]},deliveryEvidence:{state:'in_place',verified:true,check:id,paths:['x']},
    currentAssistantMessages:[JSON.stringify({summary:'current result',deliveryState:'in_place',evidence:id,command:check.command})],
    verificationReceipts:[{...check,update:0,stdout:'stale'},check]};
  const wake=receipt({structuredContent:job},'team_explorer_wait').structuredContent;
  assert.deepEqual(wake.currentAssistantMessages,['current result']);
  assert.deepEqual(wake.verification.map(c=>c.stdout),['ok']);
  const prior=receipt({structuredContent:{...job,archivedCheck:{...check,turn:1,stdout:'older'}}},'team_status').structuredContent;
  assert.equal(prior.verification[0].stdout,'older');
  for(const key of ['currentAssistantMessages','verificationStatus','changedPaths','evidenceId','deliveryState'])assert.equal(prior[key],undefined);
});
