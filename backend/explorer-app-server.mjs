// 每个活动回合单独启动中继。订阅凭据只进入受信任插件对官方端点的请求。
// Codex 进程只持有本回合的随机中继票据，其挂载树不包含工程或用户目录。
import { withWorkspace } from '../plugin/mcp/project-scratch.mjs';
import { inferenceFetch } from './inference-transport.mjs';
import { withActivity, reportActivity } from '../plugin/mcp/task-activity.mjs';
import { projectTools, inspectProject } from './explorer-project.mjs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';

async function readBounded(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw Error('Explorer transport limit exceeded');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function explorerResponse({ token, request, model, effort, signal, navigation = false, tools = projectTools, onPreview, discardPreview, fetchImpl = inferenceFetch }) {
  if (request.model !== model || (effort !== undefined && request.reasoning?.effort !== effort)
      || !Array.isArray(request.input)) throw Error('Explorer selection mismatch');
  const payload = { model, input: request.input, instructions: request.instructions,
    reasoning: request.reasoning, include: navigation ? [...new Set([...(request.include ?? []), 'reasoning.encrypted_content'])] : request.include, tools: navigation ? tools : [], store: false, stream: true };
  const result = await fetchImpl('https://api.openai.com/v1/responses', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(payload), signal, redirect: 'error' });
  if (!result.ok) {await result.body?.cancel();throw Error('Explorer inference unavailable');}
  const chunks = [];
  let size = 0, pending = '', complete = false, output;
  const decoder = new TextDecoder('utf-8', {fatal:true});
  const publicMessages = new Set();
  const permitted = item => ['message','reasoning'].includes(item.type) || (navigation &&
    item.type === 'function_call' && tools.some(t=>t.name===item.name));
  let batch = '', lastPreview = 0;
  function flushPreview() {
    if (batch && !signal?.aborted) onPreview(batch);
    batch = '';
    lastPreview = Date.now();
  }
  function consume(line) {
    if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') return;
    const event = JSON.parse(line.slice(5));
    if (event.item && !permitted(event.item)) throw Error('Unexpected Explorer output');
    if (event.type === 'response.output_item.added' && event.item?.type === 'message' &&
        event.item.role === 'assistant' && typeof event.item.id === 'string') publicMessages.add(event.item.id);
    if (typeof event.delta === 'string' && event.delta && event.type?.endsWith('.delta')) reportActivity('模型正在返回内容');
    if (onPreview && event.type === 'response.output_text.delta' && publicMessages.has(event.item_id) && typeof event.delta === 'string') {
      batch += event.delta;
      if (Date.now() - lastPreview >= 200) flushPreview();
    }
    if (event.type === 'response.completed') {
      if(event.response?.model!==model){batch='';discardPreview?.();throw Error('Explorer model unconfirmed');}
      complete = event.response?.status === 'completed' && event.response.model === model
        && event.response.output.every(permitted);
      output = event.response.output;
    }
  }
  // 侧栏只预览公开消息。执行器仍须等到模型身份及整轮工具清单校验通过。
  for await (const chunk of result.body) {
    signal?.throwIfAborted();
    size += chunk.length;
    if (size > 4_194_304) throw Error('Explorer transport limit exceeded');
    chunks.push(chunk);
    const lines = (pending + decoder.decode(chunk,{stream:true})).split('\n');
    pending = lines.pop();
    for (const line of lines) consume(line);
  }
  consume(pending + decoder.decode());
  flushPreview();
  const data = Buffer.concat(chunks);
  if (!complete) throw Error('Explorer model or completion unconfirmed');
  return navigation ? {data,output} : data;
}

export function explorerMounts(directory) {
  return ['--die-with-parent','--unshare-all','--share-net','--new-session',
    '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--dev','/dev','--proc','/proc','--tmpfs','/tmp','--tmpfs','/work','--remount-ro','/work','--chdir','/work',
    '--bind',directory,'/thread'];
}

export async function launchExplorer({ job, controller, registration, model, effort, directory, root, tools = projectTools, lookup, onLookup, onPreview, onProgress, discardPreview }) {
  if (!registration || !model) throw Error('Authorized account and explicit Explorer model required');
  // 申请只产生回执。真正的读取由绑定原对话、任务和轮次的宿主授权调用完成。
  if(job?.id && process.env.GG_CURRENT_WORKSPACE==='1'){
    tools=[...tools,{type:'function',name:'request_access',
      description:'Request one external resource when needed and then stop for supervisor approval. read: absolute data file, https_get: public HTTPS text URL without query, usb_inventory: /sys/bus/usb/devices. This does not grant access.',
      parameters:{type:'object',properties:{operation:{enum:['read','https_get','usb_inventory'],type:'string'},path:{type:'string'},reason:{type:'string'}},required:['operation','path','reason'],additionalProperties:false}}];
  }
  const key = randomUUID();
  const stop = new AbortController();
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer ' + key) {
        res.writeHead(403).end(); return;
      }
      const request = JSON.parse(await readBounded(req, 1_048_576));
      const aborted = new AbortController();
      res.on('close', () => aborted.abort());
      const signal = AbortSignal.any([aborted.signal, stop.signal]);
      // 只发送 SSE 注释维持连接，已校验的模型内容仍一次性交付。
      const heartbeat = setInterval(() => {
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': waiting\n\n');
      }, 15_000);
      try {
        const input = [...request.input];
        let data;
        while (!signal.aborted) {
          let firstPreview = true;
          const round = await withActivity(onProgress, () => controller.explorerResponse(registration, {
            request:{...request,input}, model, effort, signal, navigation:true, tools, discardPreview, onPreview: onPreview && (delta => {
              if (!signal.aborted) onPreview(delta, firstPreview);
              firstPreview = false;
            }),
          }));
          const calls = round.output.filter(item=>item.type==='function_call');
          if (!calls.length) { data=round.data; break; }
          // 保留原始任务和完整的最近工具轮次，旧结果仍可按需重读。
          if (lookup && input.length>request.input.length && Buffer.byteLength(JSON.stringify(input))>320000) {
            input.splice(request.input.length);
            input.push({role:'user',content:'Older tool results omitted. Inspect the current files and changes to resume.'});
          }
          input.push(...round.output);
          for (const call of calls) {
            signal.throwIfAborted();
            let result;
            if(call.name==='request_access'){
              try{
                const {operation,path,reason}=JSON.parse(call.arguments);
                if(!['read','https_get','usb_inventory'].includes(operation))throw Error();
                const {externalArgs}=await import('./external-work.mjs');
                externalArgs({job_id:job.id,turn:1,operation,path,reason});
                job.accessRequest={operation,path,reason};
                result={pending:true,action:'End this turn and wait for the supervisor to return evidence.'};
              }catch{result={error:'Unsupported target or missing purpose. Explain the missing resource to the supervisor.'};}
            }else result = await withActivity(onProgress, () => withWorkspace(job,()=>lookup ? lookup(call,signal) : inspectProject(root,call,signal)));
            if (!lookup && ['read_file','list_directory','search_text'].includes(call.name) && !result.error)
              result = {...result,source:{view:'worktree'}};
            onProgress?.('工具已返回结果');
            if (!signal.aborted) onLookup?.(call.name,result);
            input.push({type:'function_call_output',call_id:call.call_id,output:JSON.stringify(result)});
          }
        }
        signal.throwIfAborted();
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(data);
      } finally { clearInterval(heartbeat); }
    } catch(error) {
      if(['ETIMEDOUT','ECONNRESET','EPIPE','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code??error.code))
        child.transportFailure=true;
      if (res.headersSent) res.end('data: {"type":"error","message":"Explorer inference failed"}\n\n');
      else res.writeHead(400).end();
    }
  });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  const config = ['model_provider="gg_plan"', 'model_providers.gg_plan.name="GG account"',
    'model_providers.gg_plan.base_url="http://127.0.0.1:' + server.address().port + '/v1"',
    'model_providers.gg_plan.env_key="GG_TURN_KEY"', 'model_providers.gg_plan.wire_api="responses"',
    'model_providers.gg_plan.requires_openai_auth=false','model_providers.gg_plan.supports_websockets=false',
    'shell_environment_policy.inherit="none"', 'features.shell_tool=false', 'features.unified_exec=false',
    'features.code_mode=false', 'features.apps=false','web_search="disabled"'];
  const child = spawn('/usr/bin/bwrap', [...explorerMounts(directory),
    ...(process.env.GG_APP_SERVER_BIN ? ['--ro-bind',process.env.GG_APP_SERVER_BIN,'/gg-codex'] : []),
    process.env.GG_APP_SERVER_BIN ? '/gg-codex' : '/usr/lib/chatgpt/resources/codex','app-server',
    ...config.flatMap(value => ['-c',value])], { cwd: directory,
    env: { HOME: '/thread', CODEX_HOME: '/thread', PATH: '/usr/bin:/bin', GG_TURN_KEY: key }, stdio: ['pipe','pipe','pipe'] });
  const close = () => { stop.abort(); server.closeAllConnections(); server.close(); };
  child.once('close', close);
  return child;
}
