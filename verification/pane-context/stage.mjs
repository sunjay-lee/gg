import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installGlobal } from '../../scripts/install-global.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2) throw Error('Instrumentation source check failed');
  return source.replace(anchor, replacement);
}
function checkTree(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) throw Error('Unsafe package tree');
  if (stat.isDirectory()) for (const name of readdirSync(path)) checkTree(join(path, name));
}
export function stage(installed, { project } = {}) {
  // No caller-selected destination; never open real private configuration.
  installed = resolve(installed);
  for (const name of ['plugin', 'backend']) checkTree(join(installed, name));
  if (project !== undefined) {
    if (typeof project !== 'string' || !isAbsolute(project) || realpathSync(project) !== project ||
        !lstatSync(project).isDirectory() ||
        execFileSync('git', ['-C', project, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim() !== project)
      throw Error('Explicit canonical existing Git root required');
  }
  const root = mkdtempSync(join(tmpdir(), 'pane-context-'));
  const home = join(root, 'home'), codexHome = join(root, 'codex');
  for (const path of [home, codexHome]) mkdirSync(path, { mode: 0o700 });
  if (project === undefined) {
    project = join(root, 'project');
    execFileSync('git', ['init', '-q', project]);
  }
  const bin = join(root, 'no-model');
  writeFileSync(bin, '#!/bin/sh\nexit 97\n', { mode: 0o700 });
  const dest = installGlobal({ home, projects: [project], codexBin: bin, codexHome, model: 'offline-only', experimentalTeamHistory: true });
  // Keep fresh installer-generated hooks/config (including SessionStart), not live paths/secrets.
  for (const name of ['plugin', 'backend']) cpSync(join(installed, name), join(dest, name), { recursive: true });
  const dir = join(dest, 'plugin/global'), salt = randomBytes(32).toString('hex');
  const shared = readFileSync(join(here, 'diagnostics.mjs'), 'utf8');
  const runtime = readFileSync(join(dir, 'runtime.mjs'), 'utf8');
  for (const anchor of [
    'export function historyReceipt(reply) {',
    "if (reply?.isError || !object(bundle) || Buffer.byteLength(JSON.stringify(bundle)) > 262144) fail();",
    "_meta: { 'gg/teamHistory': bundle }",
  ]) if (runtime.split(anchor).length !== 2) throw Error('History receipt source check failed');
  writeFileSync(join(dir, 'pane-context.mjs'), shared);
  let cli = readFileSync(join(dir, 'cli.mjs'), 'utf8');
  const dispatchAnchor = 'const reply = await router.dispatch({ workspacePaths: [e.root], conversationId: e.conversationId,';
  if (cli.split(dispatchAnchor).length !== 2 ||
      cli.indexOf(dispatchAnchor) > cli.indexOf("result = name === 'team_history' ? historyReceipt(reply) : receipt(reply, name);"))
    throw Error('Trusted dispatch source check failed');
  cli = `import { createHash } from 'node:crypto';\nimport { makeObserver } from './pane-context.mjs';\nconst paneObserve = makeObserver(${JSON.stringify(salt)}, s => createHash('sha256').update(s).digest('hex'));\n` + cli;
  // This diagnostic control intentionally never replays retained contents.
  cli = replaceOnce(cli, "let manualResult = (restore || name === 'team_history' ? durable?.replay(m.params._meta) : undefined) ?? manualPaneWelcome();", "let manualResult = { ...manualPaneWelcome(), _meta: { 'gg/paneContext': { request: await paneObserve(m.params._meta), manual: true } } };");
  cli = replaceOnce(cli, "result = name === 'team_history' ? historyReceipt(reply) : receipt(reply, name);",
    "result = name === 'team_history' ? historyReceipt(reply) : receipt(reply, name);\n             if (name === 'team_history') result._meta['gg/paneContext'] = { request: await paneObserve(m.params._meta), baseline: await paneObserve({ conversationId: e.conversationId }) };");
  let html = readFileSync(join(dir, 'ui/team-history.html'), 'utf8');
  const observer = shared.replaceAll('export ', '');
  const script = `${observer}
const paneObserve=makeObserver(${JSON.stringify(salt)},async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),x=>x.toString(16).padStart(2,'0')).join(''));
const paneLog=document.createElement('pre');paneLog.setAttribute('aria-label','Local pane diagnostics');document.querySelector('main').append(paneLog);
let paneEvents=[],paneQueue=Promise.resolve();
window.addEventListener('message',event=>{
 if(event.source!==parent||event.data?.jsonrpc!=='2.0')return;
 const m=event.data;let kind,value;
 if(m.id===1&&m.result){kind='initialize';value=m.result.hostContext}
 else if(m.method==='ui/notifications/host-context-changed'){kind='context';value=m.params}
 else if(m.method==='ui/notifications/tool-input'){kind='input';value=m.params?._meta}
 else if(m.method==='ui/notifications/tool-result'){kind='result';value=m.params?._meta||m.params?.result?._meta}
 else return;
 paneQueue=paneQueue.then(async()=>{
 const rows=await paneObserve(value);
 // Backend extension is revalidated before display; never echo arbitrary fields.
 const d=kind==='result'?value?.['gg/paneContext']:undefined;const extra={};
 for(const field of ['request','baseline'])if(Array.isArray(d?.[field]))extra[field]=d[field].slice(0,24).filter(r=>r&&/^(?:(?:extension|conversationId|sessionId|paneId|viewId|workspaceId|threadId|_meta|hostContext)\\.){0,5}(?:conversationId|sessionId|paneId|viewId|workspaceId|threadId|_meta|hostContext)$/.test(r.name)&&(!r.tag||/^[a-f0-9]{24}$/.test(r.tag))).map(r=>({name:r.name,...(r.tag?{tag:r.tag}:{})}));
 paneEvents.push({kind,rows,...extra});paneEvents=paneEvents.slice(-16);paneLog.textContent=JSON.stringify(paneEvents,null,2);
 }).catch(()=>{paneLog.textContent='Diagnostics unavailable'});
});
`;
  html = replaceOnce(html, '<script>', '<script>\n' + script);
  writeFileSync(join(dir, 'cli.mjs'), cli);
  writeFileSync(join(dir, 'ui/team-history.html'), html);
  return { root, home, dest };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [installed, flag, project, ...extra] = process.argv.slice(2);
  if (!installed || extra.length || (flag !== undefined && (flag !== '--project' || !project)))
    throw Error('Usage: stage.mjs INSTALLED [--project ABS]');
  console.log(JSON.stringify(stage(installed, { project }), null, 2));
}
