#!/usr/bin/env node
import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const within = (parent, child) => {
  const r = relative(parent, child);
  return r !== '' && r !== '..' && !r.startsWith('../') && !isAbsolute(r);
};

// Staging only: no host launch, installation, account/config reads, or hooks.
export function stage(root, { htmlPath = join(here, '../first-message-context/app.html'), htmlSource } = {}) {
  root = realpathSync(root);
  if (!within(realpathSync(tmpdir()), root) || readdirSync(root).length) {
    throw new Error('Use an explicit, empty temporary directory below the system temp directory.');
  }
  const html = htmlSource ?? readFileSync(htmlPath, 'utf8');
  if (typeof html !== 'string' || !/<!doctype html/i.test(html)) throw new Error('Expected probe HTML.');
  chmodSync(root, 0o700);
  const name = `gg-ctx-${randomUUID()}`;
  const plugin = join(root, name);
  const home = join(root, 'fake-home');
  mkdirSync(plugin, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  const write = (file, text) => writeFileSync(join(plugin, file), text, { mode: 0o600, flag: 'wx' });
  const json = (file, value) => write(file, JSON.stringify(value, null, 2) + '\n');
  const uri = `ui://${name}/first-message-context`;
  json('plugin.json', { name, version: '0.1.0', displayName: 'First-message synthetic probe', description: 'Test-only manual aux pane; no model operations or workspace access.' });
  json('mcp_config.json', { mcpServers: { probe: {
    command: process.execPath, args: [join(plugin, 'server.mjs')],
  } } });
  write('app.html', html);
  write('server.mjs', `import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const uri = ${JSON.stringify(uri)};
const html = readFileSync(new URL('./app.html', import.meta.url), 'utf8');
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...value}) + '\\n');
for await (const line of createInterface({input:process.stdin})) {
  let m;
  try { m = JSON.parse(line); } catch { continue; }
  if (!m || m.id === undefined) continue;
  let result;
  if (m.method === 'initialize') result = {protocolVersion:m.params?.protocolVersion, capabilities:{tools:{},resources:{}}, serverInfo:{name:${JSON.stringify(name)},version:'0.1.0'}};
  else if (m.method === 'ping') result = {};
  else if (m.method === 'tools/list') result = {tools:[{
    name:'open_probe', description:'Manually open the synthetic first-message probe with {}. No private information.',
    inputSchema:{type:'object',properties:{},additionalProperties:false},
    annotations:{readOnlyHint:true},
    _meta:{ui:{resourceUri:uri,visibility:['app']},'com.google.antigravity/ui':{entrypoints:[{type:'aux_pane',title:'Synthetic first-message probe'}]}}
  }]};
  else if (m.method === 'tools/call' && m.params?.name === 'open_probe'
    && m.params.arguments && typeof m.params.arguments === 'object'
    && !Array.isArray(m.params.arguments) && Object.keys(m.params.arguments).length === 0)
    result = {content:[{type:'text',text:'Synthetic probe opened. No private information.'}]};
  else if (m.method === 'resources/list') result = {resources:[{uri,name:'Synthetic first-message probe',mimeType:'text/html;profile=mcp-app'}]};
  else if (m.method === 'resources/read' && m.params?.uri === uri)
    result = {contents:[{uri,mimeType:'text/html;profile=mcp-app',text:html,_meta:{ui:{csp:{connectDomains:[],resourceDomains:[]}}}}]};
  else { send({id:m.id,error:{code:-32601,message:'Unsupported request'}}); continue; }
  send({id:m.id,result});
}
`);
  const validationCommand = `HOME=${quote(home)} XDG_CONFIG_HOME=${quote(join(home, '.config'))} XDG_CACHE_HOME=${quote(join(home, '.cache'))} XDG_DATA_HOME=${quote(join(home, '.local/share'))} ${quote('/absolute/path/to/agy')} plugin validate ${quote(plugin)} --strict`;
  write('README.md', `# Offline staged probe

Test-only, unique auxiliary MCP plugin. Nothing is installed or launched by staging.
The copied HTML is the configured first-message-context resource, not a replacement UI.
Manual open_probe accepts exactly {} and is app-only, not model-visible or eager.
No selection, business operations, model calls, workspace lookup, account/config access,
or runtime persistence. Resource reads return only the packaged HTML.

No PreInvocation hook is installed: a documented lastUserInput schema and reliable
attribution to a tagged synthetic trial have not been established. Do not substitute
prompt scraping, transcript reads, raw prompt/ID/path logging, or inferred attribution.
This stage cannot establish first-message attachment or conversation isolation.
Any future observation must be separately reviewed, restricted to documented
PreInvocation lastUserInput and the tagged synthetic trial, with no raw persistence.
Host identity comparison requires separate scoped acceptance; never copy trusted auth.

Offline strict validation (replace only the agy executable placeholder):

\`\`\`sh
${validationCommand}
\`\`\`

Strict validation proves packaging only, not host dispatch or context attachment.
No real-home installation or live deployment is authorized by this utility.
`);
  return { plugin, home, name, uri, validationCommand, hook: 'omitted: documented schema and reliable trial attribution unavailable' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || process.argv.length > 4) {
    console.error('Usage: node verification/first-message-host/stage.mjs <empty-temp-directory> [probe-html-path]');
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(stage(process.argv[2], { htmlPath: process.argv[3] }), null, 2));
  }
}
