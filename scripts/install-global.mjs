import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { inventory, rejectSymlinks, receiptName } from './project-install-layout.mjs';
import { stageGlobal, globalName, lstatExists } from './stage-global.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { createTeamTemplateStore } from '../backend/team-template-store.mjs';

export function globalLayout(home) {
  home = resolve(home);
  rejectSymlinks(home);
  return { home, parent: join(home, '.gemini/config/plugins'), dest: join(home, '.gemini/config/plugins', globalName), privateDir: join(home, '.config', globalName) };
}
export function configFingerprint(file) {
  rejectSymlinks(file);
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 1048576) throw Error('Invalid config');
  return `${stat.mode & 0o777}:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
}
export function installGlobal({ home, projects, codexBin, appServerBin, model, codexHome, accountModels = false, pluginAccount = false, experimentalTaskPane = false, experimentalTeamHistory = false }) {
  if (typeof pluginAccount !== 'boolean' || (pluginAccount && !experimentalTeamHistory)) throw Error('Plugin account requires team history pane');
  if (typeof accountModels !== 'boolean') throw Error('accountModels must be boolean');
  if (typeof experimentalTaskPane !== 'boolean') throw Error('experimentalTaskPane must be boolean');
  if (typeof experimentalTeamHistory !== 'boolean' || (experimentalTeamHistory && experimentalTaskPane)) throw Error('Select at most one experimental pane (boolean)');
  if (!home || !Array.isArray(projects) || (!pluginAccount && !projects.length) || (!pluginAccount && (!codexBin || !model || !codexHome))) throw Error('Explicit home, projects, codexBin, model, codexHome required in legacy mode');
  if (pluginAccount && (codexBin !== undefined || codexHome !== undefined || accountModels)) throw Error('Plugin account cannot use legacy Codex options');
  if (appServerBin !== undefined) {
    if (!pluginAccount || typeof appServerBin !== 'string' || !appServerBin.startsWith('/')) throw Error('Expected absolute --app-server-bin in plugin-account mode');
    appServerBin = realpathSync(appServerBin);
    if (!statSync(appServerBin).isFile()) throw Error('Expected executable App Server binary');
    accessSync(appServerBin, constants.X_OK);
  }
  if (model !== undefined && (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model))) throw Error('Invalid model');
  const { parent, dest, privateDir } = globalLayout(home);
  rejectSymlinks(parent); rejectSymlinks(privateDir);
  if (lstatExists(dest) || lstatExists(privateDir)) throw Error('Existing package/private state; refusing overwrite');
  const roots = [...new Set(projects.map(p => {
    rejectSymlinks(p);
    const root = realpathSync(p);
    const git = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (git.status !== 0 || realpathSync(git.stdout.trim()) !== root) throw Error('Explicit Git project roots required');
    return root;
  }))];
  if (!pluginAccount) {
    codexBin = realpathSync(codexBin);
    if (!statSync(codexBin).isFile()) throw Error('Invalid codexBin');
    accessSync(codexBin, constants.X_OK);
    codexHome = realpathSync(codexHome);
    if (!statSync(codexHome).isDirectory()) throw Error('Invalid codexHome/model');
  }
  mkdirSync(parent, { recursive: true });
  mkdirSync(resolve(privateDir, '..'), { recursive: true });
  mkdirSync(privateDir, { mode: 0o700 });
  let temp;
  try {
    temp = mkdtempSync(join(parent, '.agent-team-global-stage-'));
    const stage = join(temp, 'package');
    const config = { version: 1, key: randomBytes(32).toString('hex'), ledger: join(privateDir, 'ledger'), stateDir: join(privateDir, 'jobs'), projects: roots, ...(pluginAccount && !roots.length ? {workspacePolicy:"current"} : {}),
       ...(appServerBin ? { appServerBin } : {}), ...(!pluginAccount ? { codexBin, codexHome } : {}), ...(model !== undefined ? { model } : {}),
       ...(accountModels || pluginAccount ? { modelPolicy: 'account-catalog' } : {}),
       ...(pluginAccount ? { pluginAccount: true, pluginStateDir: join(privateDir, 'siwc') } : {}),
       ...(experimentalTaskPane ? { experimentalTaskPane: true } : {}), ...(experimentalTeamHistory ? { experimentalTeamHistory: true } : {}) };
    for (const dir of [config.ledger, config.stateDir, ...(pluginAccount ? [config.pluginStateDir] : [])]) mkdirSync(dir, { mode: 0o700 });
    const bindings = {
      explorer: { provider: 'antigravity', tier: 'flash' }, reviewer: { provider: 'codex', model: model ?? null }, oracle: { provider: 'antigravity', tier: 'pro' }
    };
    for (const root of roots) presetStore(root, config.stateDir).save({ preset: 'mixed-team', bindings });
    if (experimentalTeamHistory) {
      const library = createTeamTemplateStore({ stateDir: config.stateDir,
        ownerId: `local-user:${process.getuid?.() ?? 'default'}`, builtInBindings: bindings });
      if (pluginAccount) {
        // 仅在全新安装时生成可删除的普通模板，面板重开时保留用户删空的结果。
        const disabled = { provider: 'disabled' };
        const templates = {
          '仅 Explorer': { ...bindings, reviewer: disabled, oracle: disabled },
          'Slim 完整团队': { ...bindings, oracle: bindings.reviewer, designer: bindings.reviewer,
            fixer: bindings.reviewer, observer: { provider: 'antigravity', tier: 'pro' } },
        };
        for (const [name, agents] of Object.entries(templates)) {
          library.create({ name, definition: { base: null, agents }, revision: library.list().revision });
        }
      }
    }
    writeFileSync(join(privateDir, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    stageGlobal(stage, join(privateDir, 'config.json'), dest, undefined, { experimentalTaskPane, experimentalTeamHistory, pluginAccount });
    writeFileSync(join(stage, receiptName), JSON.stringify({ version: 1, dest, privateDir, files: inventory(stage), config: configFingerprint(join(privateDir, 'config.json')) }, null, 2) + '\n');
    renameSync(stage, dest);
    return dest;
  } catch (e) { rmSync(privateDir, { recursive: true, force: true }); throw e; }
  finally { if (temp) rmSync(temp, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = { projects: [] };
    const keys = { '--home': 'home', '--app-server-bin': 'appServerBin', '--codex-bin': 'codexBin', '--model': 'model', '--codex-home': 'codexHome' };
    for (let i = 2; i < process.argv.length;) {
      const key = process.argv[i++];
      if (key === '--plugin-account') {
        if (options.pluginAccount) throw Error('Duplicate option');
        options.pluginAccount = true; continue;
      }
      if (key === '--account-models') {
        if (options.accountModels) throw Error('Duplicate option');
        options.accountModels = true; continue;
      }
      if (key === '--experimental-task-pane' || key === '--experimental-team-history') {
        const name = key === '--experimental-task-pane' ? 'experimentalTaskPane' : 'experimentalTeamHistory';
        if (options[name]) throw Error(`Duplicate option: ${key}`);
        options[name] = true;
        continue;
      }
      const value = process.argv[i++];
      if (!value) throw Error('Missing option value');
      if (key === '--project') options.projects.push(value);
      else if (keys[key] && !options[keys[key]]) options[keys[key]] = value;
      else throw Error(`Unknown/duplicate option: ${key}`);
    }
    console.log(installGlobal(options));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
