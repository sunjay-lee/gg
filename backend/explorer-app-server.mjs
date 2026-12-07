// 每个活动回合单独启动中继。订阅凭据只进入受信任插件对官方端点的请求。
// Codex 进程只持有本回合的随机中继票据，其挂载树不包含工程或用户目录。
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

export async function explorerResponse({ token, request, model, effort, signal, navigation = false }) {
  if (request.model !== model || (effort !== undefined && request.reasoning?.effort !== effort)
      || !Array.isArray(request.input)) throw Error('Explorer selection mismatch');
  const payload = { model, input: request.input, instructions: request.instructions,
    reasoning: request.reasoning, include: navigation ? [...new Set([...(request.include ?? []), 'reasoning.encrypted_content'])] : request.include, tools: navigation ? projectTools : [], store: false, stream: true };
  const result = await fetch('https://api.openai.com/v1/responses', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(payload), signal, redirect: 'error' });
  if (!result.ok) throw Error('Explorer inference unavailable');
  const data = await readBounded(result.body, 4_194_304);
  let complete = false;
  let output;
  const permitted = item => ['message','reasoning'].includes(item.type) || (navigation &&
    item.type === 'function_call' && projectTools.some(t=>t.name===item.name));
  // 完整校验后才交付给执行器，避免流式工具事件先于最终校验生效。
  for (const line of data.toString('utf8').split('\n')) {
    if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue;
    const event = JSON.parse(line.slice(5));
    if (event.item && !permitted(event.item)) throw Error('Unexpected Explorer output');
    if (event.type === 'response.completed') {
      complete = event.response?.status === 'completed' && event.response.model === model
        && event.response.output.every(permitted);
      output = event.response.output;
    }
  }
  if (!complete) throw Error('Explorer model or completion unconfirmed');
  return navigation ? {data,output} : data;
}

export function explorerMounts(directory) {
  return ['--die-with-parent','--unshare-all','--share-net','--new-session',
    '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--dev','/dev','--proc','/proc','--tmpfs','/tmp','--tmpfs','/work','--remount-ro','/work','--chdir','/work',
    '--bind',directory,'/thread'];
}

export async function launchExplorer({ controller, registration, model, effort, directory, root, onLookup }) {
  if (!registration || !model) throw Error('Authorized account and explicit Explorer model required');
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
          const round = await controller.explorerResponse(registration, {
            request:{...request,input}, model, effort, signal, navigation:true,
          });
          const calls = round.output.filter(item=>item.type==='function_call');
          if (!calls.length) { data=round.data; break; }
          input.push(...round.output);
          for (const call of calls) {
            signal.throwIfAborted();
            const result = await inspectProject(root,call,signal);
            if (!signal.aborted) onLookup?.(call.name,result);
            input.push({type:'function_call_output',call_id:call.call_id,output:JSON.stringify(result)});
          }
        }
        signal.throwIfAborted();
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(data);
      } finally { clearInterval(heartbeat); }
    } catch {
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
