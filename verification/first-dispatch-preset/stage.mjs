import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { installGlobal } from '../../scripts/install-global.mjs';

const anchors = [
  "const c = readConfig(path);",
  "result = presets.begin(m.params.arguments, m.params._meta);",
  "let manualResult = (restore || name === 'team_history' ? durable?.replay(m.params._meta) : undefined) ?? manualPaneWelcome();",
  "result = name === 'team_history' ? historyReceipt(reply) : receipt(reply, name);",
];
function safeTree(path) {
  const s = lstatSync(path);
  if (s.isSymbolicLink() || !(s.isFile() || s.isDirectory())) throw Error('Unsafe source tree');
  if (s.isDirectory()) for (const name of readdirSync(path)) safeTree(join(path, name));
}
export function stage(installed, { project, metadataField = 'conversationId' } = {}) {
  installed = resolve(installed);
  for (const name of ['plugin', 'backend']) safeTree(join(installed, name));
  let cli = readFileSync(join(installed, 'plugin/global/cli.mjs'), 'utf8');
  // Validate every source anchor before creating a stage or editing any copy.
  for (const anchor of anchors) if (cli.split(anchor).length !== 2) throw Error('Changed instrumentation anchor');
  const dispatch = 'const reply = await router.dispatch({ workspacePaths: [e.root], conversationId: e.conversationId,';
  if (cli.split(dispatch).length !== 2 || cli.indexOf(dispatch) > cli.indexOf(anchors[3]) ||
      !cli.includes("live && name === 'team_history' ? { onHistoryReader: read => { historyRead = read; } } : { signal: waitController?.signal });"))
    throw Error('Changed verified dispatch anchor');
  if (typeof project !== 'string' || !isAbsolute(project) || realpathSync(project) !== project ||
      !lstatSync(project).isDirectory() ||
      execFileSync('git', ['-C', project, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim() !== project)
    throw Error('Explicit canonical synthetic Git root required');
  if (typeof metadataField !== 'string' || !metadataField.length || metadataField.length > 128) throw Error('Exact metadata field required');
  const root = mkdtempSync(join(tmpdir(), 'first-dispatch-stage-'));
  const home = join(root, 'home'), codexHome = join(root, 'codex');
  for (const p of [home, codexHome]) mkdirSync(p, { mode: 0o700 });
  const bin = join(root, 'no-model');
  writeFileSync(bin, '#!/bin/sh\nexit 97\n', { mode: 0o700 });
  const dest = installGlobal({ home, projects: [project], codexHome, codexBin: bin,
    model: 'offline-only', experimentalTeamHistory: true });
  for (const name of ['plugin', 'backend']) cpSync(join(installed, name), join(dest, name), { recursive: true });
  const evidence = join(root, 'evidence.jsonl');
  writeFileSync(evidence, '', { mode: 0o600, flag: 'wx' });
  cpSync(new URL('./acceptance.mjs', import.meta.url), join(dest, 'plugin/global/acceptance.mjs'));
  const prefix = `import { acceptanceObserver } from './acceptance.mjs';
import { openSync, writeFileSync as acceptanceWrite, closeSync } from 'node:fs';
`;
  const setup = `
   const acceptanceSeen = new Set();
   const acceptanceObserve = acceptanceObserver({
     expectedProject: ${JSON.stringify(project)}, metadataField: ${JSON.stringify(metadataField)},
     verifyFirstTurn: async value => value
   });
   let acceptanceRows = [];
   const acceptanceRecord = async (kind, meta, scope) => {
     try {
       if (scope && (acceptanceSeen.has(scope.conversationId) || acceptanceSeen.size >= 256)) return;
       if (scope) acceptanceSeen.add(scope.conversationId);
       const row = await acceptanceObserve({ kind, lane: 'single-pane', _meta: meta,
         evidence: scope ? { uuid: scope.conversationId, canonicalProject: scope.root, firstActualTurn: true } : undefined });
       acceptanceRows.push(row); acceptanceRows = acceptanceRows.slice(-256);
       const fd = openSync(${JSON.stringify(evidence)}, 'w');
       try { acceptanceWrite(fd, acceptanceRows.map(r => JSON.stringify(r)).join('\\n') + '\\n'); }
       finally { closeSync(fd); }
     } catch {} // Diagnostic failure never changes the original authorization/receipt.
   };
`;
  cli = prefix + cli;
  cli = cli.replace(anchors[0], anchors[0] + setup);
  cli = cli.replace(anchors[1], "await acceptanceRecord('explicit-click', m.params._meta);\n               " + anchors[1]);
  cli = cli.replace(anchors[2], "if (name === 'team_history') await acceptanceRecord('manual-open', m.params._meta);\n               " + anchors[2]);
  cli = cli.replace(anchors[3], anchors[3] + `
             if (!reply?.isError) await acceptanceRecord('verified-first-turn', undefined, e);`);
  writeFileSync(join(dest, 'plugin/global/cli.mjs'), cli);
  return { root, home, dest, evidence };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [installed, flag, project, field, ...extra] = process.argv.slice(2);
  if (!installed || flag !== '--project' || !project || extra.length) throw Error('Usage: stage.mjs PACKAGE --project CANONICAL_SYNTHETIC_ROOT [EXACT_META_FIELD]');
  console.log(JSON.stringify(stage(installed, { project, metadataField: field }), null, 2));
}
