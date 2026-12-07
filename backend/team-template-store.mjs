import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, mkdirSync, rmdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, linkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { presetStore, canActivateBindings } from '../plugin/mcp/presets.mjs';
import { requiredRoleIds, supportsRoleProvider, nativeTiers } from '../plugin/mcp/roles.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reserved = name => typeof name === 'string' && name !== 'mixed-team' && ['default', 'mixed-team'].includes(name.toLowerCase());
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const shape = (v, keys) => plain(v) && Object.keys(v).sort().join() === [...keys].sort().join();
const nameOK = s => typeof s === 'string' && Array.from(s).length <= 48 &&
  /^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(s) && s === s.trim() && !forbidden.has(s);
const bindingOK = b => (shape(b, ['provider', 'model']) || shape(b, ['provider', 'model', 'effort']) &&
  typeof b.effort === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(b.effort)) && b.provider === 'codex' &&
  (b.model === null || typeof b.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(b.model) && !forbidden.has(b.model)) ||
  shape(b, ['provider']) && b.provider === 'disabled' ||
      shape(b, ['provider', 'tier']) && b.provider === 'antigravity' && nativeTiers.includes(b.tier);
const agentsOK = a => plain(a) && Object.keys(a).every(r => supportsRoleProvider(r, a[r]?.provider) && bindingOK(a[r]));
function privateDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || realpathSync(path) !== path) throw Error('Invalid template directory');
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid())) throw Error('Template directory must be private');
}

// Trusted local owner identity, not authentication. Templates are independent
// snapshots, never references retained by conversations or historical jobs.
// Primary editable UTF-8 file: <stateDir>/team-templates/templates.json
// Example: {"version":1,"templates":{"Review":{"base":"mixed-team",
//   "agents":{"reviewer":{"provider":"antigravity","tier":"pro"}}}}}
// Omit a local role to inherit its explicit base, otherwise the code-supplied
// installation bindings. Editing this document never reapplies a chat snapshot.
export function createTeamTemplateStore({ stateDir, ownerId, builtInBindings }) {
  privateDirectory(stateDir);
  if (typeof ownerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(ownerId)) throw Error('Invalid template owner');
  const namespace = join(stateDir, 'team-templates');
  mkdirSync(namespace, { recursive: true, mode: 0o700 });
  privateDirectory(namespace);
  const owner = digest(['agent-team/template-owner/v1', ownerId]);
  const directory = join(namespace, owner);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  privateDirectory(directory);
  // Reuse the actual store's exact role/name/provider/model validation and
  // private atomic-file replacement. Its internal default is not a template.
  const storeProject = `agent-team/template-owner/v1:${owner}`;
  const store = presetStore(storeProject, directory);
  const lock = join(directory, 'editor.lock');
  // The normal single-user application has one discoverable JSON authority.
  // Explicit alternate owners never share that document.
  const primary = ownerId === `local-user:${process.getuid?.() ?? 'default'}`;
  const editableDir = primary ? namespace : join(namespace, 'owners', ownerId);
  mkdirSync(editableDir, { recursive: true, mode: 0o700 });
  privateDirectory(editableDir);
  const target = join(editableDir, 'templates.json');
  let builtin = builtInBindings === undefined ? null : structuredClone(builtInBindings);
  const withBuiltin = entries => builtin ? [{ id: 'mixed-team', bindings: builtin }, ...entries] : entries;
  function document(entries, defaults = { all: entries.some(e => e.id === 'mixed-team') ? 'mixed-team' : null }) {
    if (!plain(defaults) || !Object.hasOwn(defaults, 'all') || Object.entries(defaults).some(([key, name]) =>
      (key !== 'all' && !/^[a-f0-9]{64}$/.test(key)) || (name !== null && !nameOK(name)))) throw Error('Invalid default template');
    // 用户直接编辑 JSON 时也可能删掉默认模板。缺失引用等同于未指定默认团队。
    const names = new Set(entries.map(e => e.id));
    // 旧工程选择一致时沿用该选择；冲突时由用户重新指定全局默认。
    const legacy = new Set(Object.entries(defaults).filter(([key]) => key !== 'all')
      .map(([, name]) => names.has(name) ? name : null));
    const selected = legacy.size === 0 ? defaults.all : legacy.size === 1 ? [...legacy][0] : null;
    return { entries, defaults: { all: names.has(selected) ? selected : null } };
  }
  function load() {
    try {
      const stat = lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536 || stat.mode & 0o077 ||
          (process.getuid && stat.uid !== process.getuid())) throw Error('Invalid template file');
      const value = JSON.parse(readFileSync(target, 'utf8'));
      if (!(shape(value, ['version', 'templates']) || (value.version === 2 && shape(value, ['version','templates','defaults']))) || ![1, 2].includes(value.version) || !plain(value.templates))
        throw Error('Invalid template file');
      const entries = Object.entries(value.templates).map(([id, definition]) => ({ id, definition }));
      if (entries.some(e => reserved(e.id))) throw Error('Protected team template');
      return document(value.version === 1 && !entries.some(e => e.id === 'mixed-team') ? withBuiltin(entries) : entries, value.defaults);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    // Read-only legacy compatibility. Migration happens only on explicit write.
    const legacy = store.panel(new Map()).presets.filter(p => p.id !== 'default').map(p => ({
      id: p.id, bindings: Object.fromEntries(p.roles.filter(r => r.id !== 'orchestrator').map(r => [r.id, r.binding])),
    }));
    return document(builtin ? withBuiltin(legacy.filter(e => e.id !== 'mixed-team')) : legacy);
  }
  function resolve(entries) {
    if (!Array.isArray(entries) || entries.length > 15 || new Set(entries.map(e => e?.id)).size !== entries.length)
      throw Error('Invalid team templates');
    for (const e of entries) {
      if (!nameOK(e?.id) || (Object.hasOwn(e, 'definition')
        ? !shape(e, ['id', 'definition']) || !shape(e.definition, ['base', 'agents']) ||
          !(e.definition.base === null || nameOK(e.definition.base)) || !agentsOK(e.definition.agents) || reserved(e.id)
        : !shape(e, ['id', 'bindings']) || !agentsOK(e.bindings) ||
          !requiredRoleIds.every(r => Object.hasOwn(e.bindings, r)))) throw Error('Invalid team definition');
    }
    // Standalone partial definitions inherit the installation's mixed-team
    // bindings. Before seeding, the documented default is Codex model:null.
    const defaults = builtin ??
      Object.fromEntries(requiredRoleIds.map(r => [r, { provider: 'codex', model: null }]));
    const complete = new Map(), visiting = new Set();
    function effective(id) {
      if (complete.has(id)) return complete.get(id);
      if (visiting.has(id)) throw Error('Cyclic team definition');
      const entry = entries.find(e => e.id === id);
      if (!entry) throw Error('Dangling base template');
      visiting.add(id);
      const bindings = entry.definition
        ? { ...(entry.definition.base === null ? defaults : effective(entry.definition.base)), ...entry.definition.agents }
        : entry.bindings;
      visiting.delete(id); complete.set(id, bindings);
      return bindings;
    }
    return entries.map(e => ({ id: e.id, bindings: structuredClone(effective(e.id)),
      ...(e.definition ? { definition: structuredClone(e.definition) } : {}) }));
  }
  function catalog({ entries, defaults }) {
    const templates = resolve(entries);
    return { templates, revision: digest([templates, defaults]), defaultTemplate: defaults.all };
  }
  const list = () => catalog(load());
  function get(name) {
    const catalog = list(), template = catalog.templates.find(t => t.id === name);
    if (!template) throw Error('Unknown team template');
    return { ...template, revision: catalog.revision };
  }
  function candidate(args, mode) {
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        !['bindings,name,revision', 'definition,name,revision'].includes(Object.keys(args).sort().join(','))) throw Error('Invalid template save');
    if (reserved(args.name)) throw Error('Protected team template');
    const data = load(), { entries, defaults } = data, current = catalog(data);
    if (args.revision !== current.revision) throw Error('Stale template revision');
    const exists = entries.some(t => t.id === args.name);
    if (['seed', 'create'].includes(mode) && exists) throw Error('Template already exists');
    if (mode === 'update' && !exists) throw Error('Unknown team template');
    const entry = Object.hasOwn(args, 'definition')
      ? { id: args.name, definition: structuredClone(args.definition) }
      : { id: args.name, bindings: structuredClone(args.bindings) };
    const next = exists ? entries.map(e => e.id === args.name ? entry : e) : [...entries, entry];
    const updated = { entries: next, defaults };
    for (const row of catalog(updated).templates) {
      if (Object.values(defaults).includes(row.id) && !canActivateBindings(row.bindings)) throw Error('Default team requires a usable Fixer and Reviewer');
    }
    return updated;
  }
  function persist({ entries, defaults }, createOnly = false) {
    const templates = Object.fromEntries(entries.map(e =>
      [e.id, e.definition ?? { base: null, agents: e.bindings }]));
    const implicit = Object.hasOwn(templates, 'mixed-team') ? 'mixed-team' : null;
    const data = { version: 2, templates };
    if (defaults.all !== implicit) data.defaults = defaults;
    const text = JSON.stringify(data, null, 2) + '\n';
    if (Buffer.byteLength(text) > 65536) throw Error('Template file too large');
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
      if (createOnly) linkSync(temp, target);
      else renameSync(temp, target);
    } finally { try { unlinkSync(temp); } catch {} }
  }
  function save(args, mode) {
    privateDirectory(stateDir); privateDirectory(namespace); privateDirectory(directory);
    mkdirSync(lock, { mode: 0o700 });
    try {
      persist(candidate(args, mode));
      return list();
    } finally { rmdirSync(lock); }
  }
  // Provision the primary document once, retaining legacy custom data. An
  // existing document (even malformed) is never repaired or overwritten here.
  if (primary) {
    try { lstatSync(target); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      try { persist(load(), true); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }
  return Object.freeze({
    list,
    installationBindings: () => structuredClone(builtin),
    get,
    preview: (args, mode) => catalog(candidate(args, mode)),
    // This is only a detached save payload. Caller supplies its own fresh scoped
    // editor revision and explicitly applies action:'save'; no library mutation.
    snapshot(name, preset = name) {
      const template = get(name);
      return { preset, bindings: template.bindings };
    },
    save,
    // Backend initialization only. No model/app tool forwards a seed action.
    seedBuiltIn({ bindings, revision }) {
      if (builtin || list().templates.some(e => e.id === 'mixed-team')) throw Error('Template already exists');
      if (revision !== list().revision || !agentsOK(bindings) || !requiredRoleIds.every(r => Object.hasOwn(bindings, r)))
        throw Error('Invalid built-in bindings');
      save({ name: 'mixed-team', bindings, revision }, 'create');
      builtin = structuredClone(bindings);
      return list();
    },
    setDefault(name, revision) {
      mkdirSync(lock, { mode: 0o700 });
      try {
        const data = load(), current = catalog(data);
        if (revision !== current.revision) throw Error('Stale template revision');
        const row = current.templates.find(t => t.id === name);
        if (name !== null && (!row || !canActivateBindings(row.bindings))) throw Error('Invalid default template');
        data.defaults.all = name;
        persist(data);
        return list();
      } finally { rmdirSync(lock); }
    },
    create: args => save(args, 'create'),
    update: args => save(args, 'update'),
    delete(args) {
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).sort().join(',') !== 'confirm,name,revision' ||
          args.confirm !== true || typeof args.name !== 'string' ||
          reserved(args.name)) throw Error('Invalid template deletion');
      privateDirectory(stateDir); privateDirectory(namespace); privateDirectory(directory);
      mkdirSync(lock, { mode: 0o700 });
      try {
        const data = load(), { entries, defaults } = data, current = catalog(data);
        if (args.revision !== current.revision) throw Error('Stale template revision');
        if (!entries.some(t => t.id === args.name)) throw Error('Unknown team template');
        const removed = entries.find(e => e.id === args.name);
        const base = removed.definition ?? { base: null, agents: removed.bindings };
        // 删除中间模板时，让直接子项继承其上一级，并保留双方已有的角色覆盖。
        const remaining = entries.filter(e => e !== removed).map(child => {
          if (child.definition?.base !== args.name) return child;
          return { id: child.id, definition: { base: base.base,
            agents: { ...base.agents, ...child.definition.agents } } };
        });
        const updated = { entries: remaining, defaults: Object.fromEntries(Object.entries(defaults)
          .map(([key, name]) => [key, name === args.name ? null : name])) };
        catalog(updated);
        persist(updated);
        return list();
      } finally {
        rmdirSync(lock);
      }
    },
  });
}

export function installedTemplateLibrary(stateDir, model) {
  return createTeamTemplateStore({ stateDir, ownerId: `local-user:${process.getuid?.() ?? 'default'}`,
    builtInBindings: { explorer: { provider: 'antigravity', tier: 'flash' },
      reviewer: { provider: 'codex', model: model ?? null }, oracle: { provider: 'antigravity', tier: 'pro' } } });
}
export function defaultTeamSnapshot(catalog) {
  const row = catalog.templates.find(t => t.id === catalog.defaultTemplate);
  if (row && !canActivateBindings(row.bindings)) throw Error('Invalid default team');
  return row ? { preset: row.id, bindings: row.bindings } : { preset: '仅主管',
    bindings: Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'disabled' }])) };
}
