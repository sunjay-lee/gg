import {workspaceCapabilities, workspaceIssue} from '../../backend/workspace-policy.mjs';
import { probeEvent } from './lifecycle-probe.mjs';
import { tools as dispatchTools, explorerCancelTool, explorerWaitTool, templateCatalogReadTool, templateCatalogMeta } from './runtime.mjs';
import { readConfig, cleanArgs, envelope, receipt, paneTools, taskPaneUri, withTaskSnapshot, isManualPaneLaunch, manualPaneWelcome, cleanHistoryArgs, historyTool, historyUri, historyReceipt, siwcModelCatalogDto, pluginConnectTool, createPluginConnect } from './runtime.mjs';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createPaneReplay, identity } from './pane-replay.mjs';
import { createLiveRead, activityTool } from './live-read.mjs';
import { createDurablePane } from './durable-pane.mjs';
import { createPresetControl, presetBeginTool, presetApplyTool, templateBeginTool, templateApplyTool, pendingConfigTool } from './preset-control.mjs';
import { readModelCatalog, modelCatalogTool } from './model-catalog.mjs';
import { readAccountStatus, accountStatusTool, externalLoginInstructions, accountCommands } from './account-status.mjs';
const maintenanceTool = {
  name:'team_history_maintenance',description:'Manage history and inactivity reminders in the team pane.',
  inputSchema:{type:'object',required:['action'],additionalProperties:false,properties:{
    action:{enum:['preview','confirm','global','globalConfirm','clearCache','openCache','settings','save']},token:{type:'string'},minutes:{type:'integer'},unmatched:{type:'boolean'},cache:{type:'boolean'},confirm:{type:'boolean'}}},
  _meta:{ui:{visibility:['app']}}
};
const limit = 65536;
async function* lines(input) {
  let buffer = '';
  input.setEncoding('utf8');
  for await (const chunk of input) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > limit) throw Error();
      yield line;
    }
    if (Buffer.byteLength(buffer) > limit) throw Error();
  }
  if (buffer) yield buffer;
}
const send = v => process.stdout.write(JSON.stringify(v) + '\n');
try {
  const [mode, flag, path, ...extra] = process.argv.slice(2);
  if (!['hook','mcp'].includes(mode) || flag !== '--config' || extra.length) throw Error();
  const c = readConfig(path);
  const toolNames = c.dispatchConfig.toolNames;
  const resourceUri = c.experimentalTeamHistory ? historyUri : taskPaneUri;
  const resourcesEnabled = c.experimentalTaskPane || c.experimentalTeamHistory;
  const binding = await import('../../backend/conversation-tool-dispatch.mjs');
  const external=c.currentWorkspace ? await import('../../backend/external-work.mjs') : null;
  if (mode === 'hook') {
    let input = '';
    for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > 4 * 1024 * 1024) throw Error(); }
    let out = { decision: 'deny', reason: 'global_request_rejected' };
    try {
      const i = JSON.parse(input);
      const call = i.toolCall;
      // 桌面按需入口将工具参数放在 Arguments 中；只为本服务器已登记的工具签发回执。
      const wrapped = call?.name === 'call_mcp_tool' && call.args?.ServerName === 'agent-team-global_team';
      const name = wrapped ? Object.keys(toolNames).find(n => n === call.args.ToolName)
        : Object.keys(toolNames).find(n => toolNames[n] === call?.name);
      if(name && i.hookEventName==='PreToolUse')probeEvent(c.stateDir,'pre-tool',{conversation:i.conversationId,metadata:i});
      const inputArgs = wrapped ? call.args.Arguments : call?.args;
      if (i.hookEventName !== 'PreToolUse' || !name) out = { decision: 'allow' };
      else {
        let args;
        try {
          args = name === 'team_external' ? external.externalArgs(inputArgs) : name === 'team_history' ? cleanHistoryArgs(inputArgs, false, true) : cleanArgs(name, inputArgs);
        } catch (error) {
          const spec = [...dispatchTools, historyTool, explorerWaitTool, explorerCancelTool, ...(external ? [external.externalTool] : [])].find(tool => tool.name === name);
          const fields = spec?.inputSchema.required || [];
          out.reason = 'Invalid arguments for ' + name + '. ' + (fields.length ? 'Required fields: ' + fields.join(', ') + '. ' : '') +
            (name === 'team_external' ? error.message + ' ' : '') + 'Read the host tool schema, correct the arguments and retry.';
          throw error;
        }
        if (c.currentWorkspace && i.workspacePaths?.length !== 1) {
          out.reason = i.workspacePaths?.length > 1 ? '团队一次只能使用一个工作区。' : '宿主尚未提供当前工作区。';
          throw Error();
        }
        if (name === 'team_external') {
          try {
            args.proof=await external.prepareExternal({stateDir:c.stateDir,root:i.workspacePaths[0],conversationId:i.conversationId},args);
          } catch(error) {out.reason=error.code ? '外部数据文件或任务不可用，请检查路径和任务状态。' : error.message;throw error;}
        }
        const token = binding.issueConversationToolDispatch(c.dispatchConfig, { workspacePaths: i.workspacePaths, conversationId: i.conversationId, toolName: toolNames[name], args });
        const stamp = Buffer.from(JSON.stringify({ root: i.workspacePaths[0], conversationId: i.conversationId, token })).toString('base64url');
        if (stamp.length > 32768) throw Error();
        out = { decision: 'allow', overwrite: wrapped ? { Arguments: { ...inputArgs, stamp } } : { stamp } };
        if (name==='team_external') {
          const fields={stamp,proof:args.proof};
          const action={read:'读取',create:'新建',replace:'覆盖'}[args.operation];
          const resource={https_get:'联网读取公开文本 ',usb_inventory:'只读查看 USB 清单与串口映射 '}[args.operation];
          out={decision:'force_ask',reason:(resource?resource:action+'工作区外文件 ')+args.path+'。用途：'+args.reason,
            ...(resource?{}:{permissionOverrides:[(args.operation==='read'?'read_file':'write_file')+'('+args.path+')']}),
            overwrite:wrapped ? {Arguments:{...inputArgs,...fields}} : fields};
        }
      }
    } catch (error) { if (error.workspaceIssue) out.reason = error.message; }
    send(out);
  } else {
    const siwc = c.pluginAccount ? (await import('../../backend/siwc-session-controller.mjs'))
      .createSiwcSessionController({ pluginStateDir: c.pluginStateDir, agentName: 'Agent Team' }) : null;
    const pluginConnect = siwc ? createPluginConnect({ controller: siwc }) : null;
    let controlPage, pagePending;
    const pluginAccountMeta = async () => {
      if (!siwc) return {};
      let status;
      try { status = siwc.status(); } catch {}
      if (!controlPage?.isAvailable()) {
        pagePending ||= (async () => {
          await controlPage?.close();
          const { startSiwcControlPage } = await import('../../backend/siwc-control-page.mjs');
          controlPage = await startSiwcControlPage({ controller: {
            status: () => {
              const s = siwc.status().status;
              return s === 'connected' ? 'connected' : s === 'signed_out' ? 'signedOut'
                : s === 'pending' ? 'pending' : 'unknown';
            },
            connect: async () => {
              const pending = await siwc.connectStart({ consent: true });
              if (pending.completion) void pending.completion.catch(() => {});
              if (pending.status !== 'pending' || typeof pending.authorizationUrl !== 'string') throw Error();
              return { authorizationUrl: pending.authorizationUrl };
            },
            disconnect: () => siwc.disconnect(),
          } });
        })().finally(() => { pagePending = null; });
        try { await pagePending; } catch {}
      }
      return { 'gg/pluginAccount': {
        version: 1, status: status?.status === 'connected' ? 'connected'
          : status?.status === 'signed_out' ? 'disconnected' : 'unknown',
        planAuthorized: status?.status === 'connected' && status.sharing === true,
        ...(controlPage?.isAvailable() ? { controlPage: controlPage.controlPageUrl } : {}),
      } };
    };
    const { createConversationRunRouter, TeamCapacityError, defaultConversationLimit, defaultPendingLimit } = await import('../../backend/conversation-run-router.mjs');
    const router = createConversationRunRouter({ dispatchConfig: c.dispatchConfig, stateDir: c.stateDir,
      ...(siwc ? {} : { codexBin: c.codexBin, allowedCodexBins: [c.codexBin], codexHome: c.codexHome }),
      model: c.model, modelPolicy: c.modelPolicy,
      ...(siwc ? { siwcStateDir: c.pluginStateDir, appServerBin: c.appServerBin } : {}), waitMs: 15_000 });
    const scopeOptions = c.currentWorkspace ? {rootAllowed: root => !workspaceIssue(root,c.stateDir)} : {};
    const replay = c.experimentalTeamHistory ? createPaneReplay({ ...scopeOptions, roots: c.projects }) : undefined;
    const live = c.experimentalTeamHistory ? createLiveRead({ ...scopeOptions, roots: c.projects }) : undefined;
    const durable = c.experimentalTeamHistory ? createDurablePane({ ...scopeOptions, directory: c.stateDir, roots: c.projects, key: c.dispatchConfig.key }) : undefined;
    // Expiry must not depend on somebody reopening the original conversation.
    // This cleans only the signed projection, never the underlying job records.
    durable?.sweep();
    const sweepTimer = durable && setInterval(() => durable.sweep(), 60 * 60 * 1000).unref();

    let ownerRegistry, cleanup;
    if (c.experimentalTeamHistory && (c.currentWorkspace || c.projects.length > 1)) {
      ownerRegistry = (await import('../../backend/preset-owner-registry.mjs')).createPresetOwnerRegistry({
        stateDir: c.stateDir, key: c.dispatchConfig.key, currentWorkspace:c.currentWorkspace, projects: c.projects });
    }
    let pendingStore, pendingExpiry;
    if (c.experimentalTeamHistory) {
      try {
        const { createPendingTeamConfig } = await import('../../backend/pending-team-config.mjs');
        pendingStore = createPendingTeamConfig({ stateDir: c.stateDir, verifyEnrollment: () => null });
        pendingStore.pending();
        pendingExpiry = setInterval(() => { try { pendingStore.pending(); } catch {} }, 30000).unref();
      } catch {
        // Isolated legacy source fixtures may omit this optional module.
        // Missing/invalid databases never fall back to another directory.
        try { pendingStore?.close(); } catch {}
        pendingStore = undefined;
      }
    }
    const presets = c.experimentalTeamHistory ? createPresetControl({ ...scopeOptions, roots: c.projects, stateDir: c.stateDir, model: c.model,
      modelPolicy: c.modelPolicy, codexBin: c.codexBin, codexHome: c.codexHome, siwcController: siwc,
      resolveOwner: conversationId => ownerRegistry?.resolve(conversationId),
      pendingEnrollment: conversationId => ownerRegistry?.pendingEnrollment(conversationId), pendingStore }) : undefined;
    let closing;
    const close = () => { clearInterval(sweepTimer); clearInterval(pendingExpiry); pluginConnect?.close(); presets?.close(); replay?.clear(); live?.close(); durable?.close(); return closing ||= Promise.resolve().then(async () => {
      await Promise.allSettled([pagePending]);
      await Promise.allSettled([
        Promise.resolve().then(() => controlPage?.close()),
        Promise.resolve().then(() => siwc?.close()),
        Promise.resolve().then(() => router.close()),
        Promise.resolve().then(() => pendingStore?.close()),
      ]);
    }); };
    process.stdin.once('end', () => { probeEvent(c.stateDir,'stdin-end',{}); void close(); });
    for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => { probeEvent(c.stateDir,sig,{}); void close().finally(() => process.exit(0)); });
    const pending = new Set();
    const requestLimit = defaultConversationLimit * defaultPendingLimit;
    let shortRequests = 0;
    const backgroundWaits = new Map(); // 当前宿主连接的请求 ID，与专家任务 ID 无关。
    const handle = async line => {
        let m, waitController, id = null;
        let ownsShortSlot = false;
        try {
          try { m = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
          if (!m || Array.isArray(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string' ||
              Object.keys(m).some(k => !['jsonrpc','id','method','params'].includes(k)) ||
              ('id' in m && !(typeof m.id === 'string' && m.id.length <= 128 || Number.isSafeInteger(m.id)))) throw Error();
          if (!('id' in m)) {
            if (m.method === 'notifications/cancelled') {
              const request = m.params?.requestId;
              probeEvent(c.stateDir, 'cancel-notification', { request });
              backgroundWaits.get(request)?.abort();
            }
            return;
          }
          id = m.id;
            let result, delivered, historyRead, snapshot, cacheTicket, editorBinding;
          if (closing) throw Error();
          const tool = m.method === 'tools/call' ? m.params?.name : undefined;
          // 等待可能一直挂起。短请求独立计额，满额时显式取消仍有一个入口。
          const waiting = tool === 'team_explorer_wait';
          const shortLimit = requestLimit + (tool === 'team_explorer_cancel' ? 1 : 0);
          if (waiting ? backgroundWaits.size >= requestLimit : shortRequests >= shortLimit) {
            const message = waiting ? '团队服务的后台等待已满，请稍后重试。' : '团队服务的并行请求已满，请稍后重试。';
            send({ jsonrpc:'2.0', id, error:{code:-32000, message} });
            return;
          }
          if (!waiting) {
            shortRequests++;
            ownsShortSlot = true;
          }
          if (m.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {}, ...(resourcesEnabled ? { resources: {} } : {}) }, serverInfo: { name: 'agent-team-global', version: '1.0.0' } };
          else if (m.method === 'ping') result = {};
           else if (m.method === 'tools/list') result = { tools: [...paneTools(c.experimentalTaskPane), ...(external ? [external.externalTool] : []), ...(c.experimentalTeamHistory ? [historyTool, maintenanceTool, activityTool, presetBeginTool, presetApplyTool, modelCatalogTool, accountStatusTool, templateBeginTool, templateApplyTool, pendingConfigTool, templateCatalogReadTool] : []), ...(pluginConnect ? [explorerWaitTool, explorerCancelTool, pluginConnectTool] : [])] };
          else if (m.method === 'resources/list' && resourcesEnabled) result = { resources: [{ uri: resourceUri, name: c.experimentalTeamHistory ? 'Team history' : 'Task snapshot', mimeType: 'text/html;profile=mcp-app' }] };
          else if (m.method === 'resources/read' && resourcesEnabled) {
            if (m.params?.uri !== resourceUri) throw Error();
            const text = readFileSync(new URL(c.experimentalTeamHistory ? './ui/team-history.html' : './ui/task-snapshot.html', import.meta.url), 'utf8');
            // Packaged static UI only. Keep the separate inbound RPC limit unchanged.
            if (Buffer.byteLength(text) > (c.experimentalTeamHistory ? 144 * 1024 : 65536)) throw Error();
            result = { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text }] };
          }
          else if (m.method === 'tools/call') {
            if (!m.params || Object.keys(m.params).some(k => !['name','arguments','_meta'].includes(k))) throw Error();
             const name = m.params.name;
             if (presets && name === maintenanceTool.name) {
               const {createHistoryCleanup} = await import('./history-cleanup.mjs');
               const {waitMinutes,setWaitMinutes} = await import('../mcp/task-activity.mjs');
               const args=m.params.arguments, meta=m.params._meta;
               const keys=Object.keys(args || {}).filter(k=>k!=='toolSummary').sort().join(',');
               let data;
               if (args.action==='settings' && keys==='action') data={minutes:waitMinutes(c.stateDir)};
               else if (args.action==='save' && keys==='action,minutes') {
                 setWaitMinutes(c.stateDir,args.minutes); data={minutes:args.minutes};
               } else {
                 const owner=identity(meta)?.owner;
                 const enrolled=owner && ownerRegistry?.resolve(owner);
                 const root=owner && (!c.currentWorkspace || enrolled) && durable.historyRoot(meta,enrolled?.project);
                 if (!root && !(owner && ['global','globalConfirm'].includes(args.action))) {
                   send({jsonrpc:'2.0',id,result:{content:[],_meta:{'gg/historyMaintenance':{issue:'unbound'}}}});return;
                 }
                 const scope={root:['global','globalConfirm'].includes(args.action)?null:root,conversationId:owner};
                 cleanup ??= createHistoryCleanup(c.stateDir);
                 const {homedir}=await import('node:os');
                 const desktop=join(homedir(),'.gemini/antigravity/conversations');
                 if(args.action==='clearCache' && keys==='action,confirm' && args.confirm===true){
                   const {clearProjectCache}=await import('../../backend/engineering-cache.mjs');
                   data=clearProjectCache(c.stateDir,root);
                 }else if(args.action==='openCache' && keys==='action'){
                   const {projectCache}=await import('../mcp/project-scratch.mjs');
                   const path=projectCache(root);
                   const {execFile}=await import('node:child_process');
                   data=await new Promise(resolve=>execFile('/usr/bin/xdg-open',[path],{timeout:5000},error=>resolve({path,opened:!error})));
                 }else if ((args.action==='preview'||args.action==='global') && (keys==='action'||args.action==='global' && keys==='action,unmatched' && typeof args.unmatched==='boolean')){
                   data=cleanup.preview(scope,{includeCandidates:true,...(args.action==='global'?{desktop,includeUnmatched:args.unmatched===true}:{})});
                 }else if (['confirm','globalConfirm'].includes(args.action) && ['action,confirm,token','action,cache,confirm,token'].includes(keys) && args.confirm===true && (args.cache===undefined || typeof args.cache==='boolean')) {
                   const global=args.action==='globalConfirm';
                   const remove=onRemoved=>cleanup.confirm(scope,args.token,onRemoved,{cache:args.cache===true,...(global?{desktop}:{})});
                   data=global?durable.clearBatch(remove):durable.clearHistory(meta,scope.root,remove);
                   if (!data) throw Error('请重新读取本对话并预览');
                   replay.forget(scope.conversationId);
                 } else throw Error('Invalid history action');
               }
               send({jsonrpc:'2.0',id,result:{content:[],_meta:{'gg/historyMaintenance':data}}});return;
             }
             if (presets && name === templateCatalogReadTool.name) {
               cleanHistoryArgs(m.params.arguments);
               send({ jsonrpc: '2.0', id, result: { content: [], _meta: templateCatalogMeta(presets, m.params?._meta) } }); return;
             }
             if (presets && name === 'team_pending_config') {
               result = await presets.pendingConfig(m.params.arguments);
               send({ jsonrpc: '2.0', id, result }); return;
             }
             if (presets && name === 'team_template_begin') {
               result = presets.templateBegin(m.params.arguments, m.params._meta);
               send({ jsonrpc: '2.0', id, result }); return;
             }
             if (presets && name === 'team_template_apply') {
               result = await presets.templateApply(m.params.arguments, m.params._meta);
               send({ jsonrpc: '2.0', id, result }); return;
             }
             if (pluginConnect && name === 'team_account_connect_start') {
               result = await pluginConnect.start(m.params.arguments);
               send({ jsonrpc: '2.0', id, result }); return;
             }
             if (presets && name === 'team_account_status_read') {
               cleanHistoryArgs(m.params.arguments);
               if (siwc) {
                 result = { content: [{ type: 'text', text: 'Plugin account controls are available in the configuration pane.' }],
                   _meta: await pluginAccountMeta() };
                 send({ jsonrpc: '2.0', id, result }); return;
               }
              const account = await readAccountStatus({ codexBin: c.codexBin, codexHome: c.codexHome, root: c.projects[0] });
              result = { content: [{ type: 'text', text: externalLoginInstructions }],
                _meta: { 'gg/accountStatus': account, 'gg/accountCommands': accountCommands(c) } };
              send({ jsonrpc: '2.0', id, result }); return;
            }
            if (presets && name === 'team_model_catalog_read') {
              if (!m.params.arguments || typeof m.params.arguments !== 'object' || Array.isArray(m.params.arguments) ||
                  Object.keys(m.params.arguments).some(k => k !== 'toolSummary')) throw Error();
              cleanHistoryArgs(m.params.arguments);
               const catalog = siwc ? await siwc.catalog() : await readModelCatalog({ codexBin: c.codexBin, codexHome: c.codexHome, root: c.projects[0],
                ...(c.modelPolicy === 'account-catalog' ? {} : { model: c.model }) });
              result = { content: [{ type: 'text', text: 'Model availability is shown in the configuration pane.' }],
                 _meta: { 'gg/modelCatalog': siwc ? siwcModelCatalogDto(catalog, c)
                   : { ...catalog, modelPolicy: c.modelPolicy ?? 'pinned', defaultModel: c.model },
                   'gg/defaultPreset': presets.defaultPreset(m.params._meta), 'gg/installationBindings': presets.installationBindings() } };
              send({ jsonrpc: '2.0', id, result }); return;
            }
            if (presets && name === 'team_preset_apply') {
              result = await presets.apply(m.params.arguments, m.params._meta);
              send({ jsonrpc: '2.0', id, result }); return;
            }
             if (presets && name === 'team_preset_begin') {
               // Read-only lazy integration: older staged source fixtures need
               // not contain the optional SessionStart registry module.
               try {
                 ownerRegistry ||= (await import('../../backend/preset-owner-registry.mjs'))
                   .createPresetOwnerRegistry({ stateDir: c.stateDir, key: c.dispatchConfig.key, currentWorkspace:c.currentWorkspace, projects: c.projects });
               } catch {}
               result = presets.begin(m.params.arguments, m.params._meta);
              send({ jsonrpc: '2.0', id, result }); return;
            }
            if(live && name==='team_activity_read' && Object.hasOwn(m.params.arguments||{},'job_id')){
              const args=m.params.arguments,meta=m.params._meta;
              if(Object.keys(args).some(k=>!['job_id','before'].includes(k)))throw Error();
              const listed=durable.replay(meta)?._meta?.['gg/teamHistory']?.tasks.some(task=>task.id===args.job_id);
              const root=listed && durable.historyRoot(meta);
              if(!root)throw Error();
              const {scopedHistoryJob}=await import('./history-cleanup.mjs');
              const {historyPage}=await import('./history-page.mjs');
              const job=scopedHistoryJob(c.stateDir,args.job_id,root,identity(meta).owner);
              send({jsonrpc:'2.0',id,result:{content:[],_meta:{'gg/historyPage':historyPage(job,args.before)}}});return;
            }
            const restore = live && name === 'team_activity_read' && m.params.arguments?.restore === true && Object.keys(m.params.arguments).length===1;
            if (live && name === 'team_activity_read' && !restore) {
              const ticket = durable?.begin();
              result = await live.poll(m.params.arguments, m.params._meta);
              send({ jsonrpc: '2.0', id, result });
              const scope = live.scope(m.params.arguments.lease);
              if (scope) {
                durable?.delivered(scope, m.params._meta, result, ticket);
                replay?.delivered(scope, m.params._meta, result);
              }
              return;
            }
            if (restore || (c.experimentalTaskPane && name === 'team_status' || c.experimentalTeamHistory && name === 'team_history') && isManualPaneLaunch(m.params.arguments)) {
              let manualResult = (restore || name === 'team_history' ? durable?.replay(m.params._meta) : undefined) ?? manualPaneWelcome();
              if (!restore && name === 'team_history') manualResult = { ...manualResult, _meta: {
                ...manualResult._meta, ...templateCatalogMeta(presets, m.params?._meta),
              } };
              if ((restore || name === 'team_history') && manualResult._meta?.['gg/teamHistory']) {
                const history=manualResult._meta['gg/teamHistory'];
                // 旧快照可能只含最早几轮；沿用已验证的任务名单，从原记录读取详情。
                if(history.tasks.some(task=>!task.paged))manualResult={...manualResult,_meta:{...manualResult._meta,'gg/teamHistory':{
                  ...history,tasks:history.tasks.map(task=>task.paged?task:{...task,turns:[],paged:true,revision:history.capturedAt})
                }}};
                const lease = live?.existing(m.params._meta, {restore:true});
                if (lease) manualResult = { ...manualResult, _meta: { ...manualResult._meta, 'gg/activityLease': lease } };
              }
              if (c.currentWorkspace) {
                const owner=identity(m.params._meta)?.owner;
                const issue=ownerRegistry.issue(owner);
                manualResult._meta={...manualResult._meta, ...(issue ? {'gg/workspaceIssue':issue}
                  : {'gg/workspaceCapabilities':workspaceCapabilities(ownerRegistry.resolve(owner).project)})};
              }
              send({ jsonrpc: '2.0', id, result: manualResult });
              return;
            }
            if (!Object.hasOwn(toolNames, name)) throw Error();
            if (name==='team_external') {
              const args=external.externalArgs(m.params.arguments,true), scope=envelope(args.stamp);
              binding.consumeConversationToolDispatch(c.dispatchConfig,{workspacePaths:[scope.root],conversationId:scope.conversationId,
                toolName:toolNames[name],args:{...args,stamp:scope.token}});
              try {
                const data=await external.performExternal({...scope,stateDir:c.stateDir},args);
                send({jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data}});
              } catch(error) {send({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:error.code?'文件访问未完成，请检查目标状态。':error.message}]}});}
              return;
            }
            const args = name === 'team_history' ? cleanHistoryArgs(m.params.arguments, true, true) : cleanArgs(name, m.params.arguments, true), e = envelope(args.stamp);
            if (name === 'team_explorer_wait') {
              if (backgroundWaits.has(id)) throw Error();
              waitController = new AbortController();
              backgroundWaits.set(id, waitController);
              probeEvent(c.stateDir,'wait-received',{request:id,conversation:e.conversationId,job:args.job_id,turn:args.turn,metadata:m.params._meta});
            }
            if (name === 'team_history') cacheTicket = durable?.begin();
            const reply = await router.dispatch({ workspacePaths: [e.root], conversationId: e.conversationId,
              toolName: toolNames[name], args: { ...args, stamp: e.token } },
              live && name === 'team_history' ? { onHistoryReader: read => { historyRead = read; } } : { signal: waitController?.signal });
            if (waitController?.signal.aborted) return;
            result = name === 'team_history' ? historyReceipt(reply) : receipt(reply, name);
            if(['team_run','team_continue','team_explorer_wait','team_explorer_cancel'].includes(name)){
              const job=result.structuredContent;
              probeEvent(c.stateDir,name+'-result',{request:id,conversation:e.conversationId,job:job?.id,turn:job?.turn,state:job?.status});
            }
            if (name === 'team_history') {
              // Missing/ambiguous metadata must not turn a valid history read
              // into an error or accidentally grant editing authority.
               editorBinding = { status: 'unavailable' };
               try {
                 if (presets) {
                   presets.enroll(e, m.params._meta);
                   editorBinding = { status: 'enrolled' };
                 }
               } catch {}
            }
            if (name === 'team_history' && replay) {
              delivered = e;
              snapshot = result;
              const lease = live.issue(e, m.params._meta, historyRead);
              if (lease) {
                result = { ...result, _meta: { ...result._meta, 'gg/activityLease': lease } };
              }
            }
            const j = reply.structuredContent;
            if (c.experimentalTaskPane && name === 'team_status' && j?.dispatch !== 'host_required' && typeof j?.id === 'string' &&
                /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(j.id))
              result = withTaskSnapshot(result, j.goal);
            // Attach only to the published receipt, after history-only cache
            // snapshots were captured. Never persist the shared catalog.
            if (name === 'team_history') result = { ...result, _meta: {
               ...result._meta, ...templateCatalogMeta(presets, m.params?._meta),
               'gg/editorBinding': editorBinding,
            } };
          } else { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }); return; }
           send({ jsonrpc: '2.0', id, result });
           if (delivered) {
             replay.delivered(delivered, m.params._meta, snapshot);
             durable?.delivered(delivered, m.params._meta, snapshot, cacheTicket);
           }
        } catch (error) {
          if (waitController?.signal.aborted) return;
          if (error instanceof TeamCapacityError) {
            send({ jsonrpc:'2.0', id, result:{isError:true,content:[{type:'text',text:error.message}],
              structuredContent:{dispatch:error.dispatch,started:false,instructions:error.message}} });
            return;
          }
          if (m?.params?.name === 'team_explorer_wait') probeEvent(c.stateDir,'wait-rejected',{request:id});
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Request rejected; verify arguments and fresh host authorization' } });
        } finally {
          if (ownsShortSlot) shortRequests--;
          if (waitController) {
            backgroundWaits.delete(id);
            if (waitController.signal.aborted) probeEvent(c.stateDir, 'wait-detached', {request:id});
          }
        }
    };
    try {
      for await (const line of lines(process.stdin)) {
        // Experimental history needs polls to proceed while run/continue waits.
        // No unbounded request queue; non-history configurations remain serial.
        if (!live) await handle(line);
        else {
          const task = handle(line);
          pending.add(task);
          void task.finally(() => pending.delete(task));
        }
      }
    } finally { await close(); await Promise.allSettled(pending); }
  }
} catch {
  if (process.argv[2] === 'hook') send({ decision: 'deny', reason: 'global_request_rejected' });
  process.exitCode = 1;
}
