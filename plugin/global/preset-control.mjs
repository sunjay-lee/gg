import { randomBytes } from 'node:crypto';
import { identity } from './pane-replay.mjs';
import { createScopedPresetEditor } from '../../backend/scoped-preset-editor.mjs';
import { installedTemplateLibrary, defaultTeamSnapshot } from '../../backend/team-template-store.mjs';
import { readModelCatalog } from './model-catalog.mjs';

export const presetBeginTool = {
  name: 'team_preset_begin',
  description: 'Begin preset editing after an explicit user edit click in the bound team pane. Does not change configuration.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { const: 'edit' } } },
  _meta: { ui: { visibility: ['app'] } },
};
export const templateBeginTool = {
  name: 'team_template_begin', description: 'Begin explicit shared team template management.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'],
    properties: { action: { const: 'manage' } } },
  _meta: { ui: { visibility: ['app'] } },
};
export const templateApplyTool = {
  name: 'team_template_apply', description: 'Confirm a one-shot shared template change, not a conversation edit.',
  inputSchema: { type: 'object', oneOf: ['create', 'update', 'delete', 'set_default', 'clear_default'].flatMap(action =>
    (!['create','update'].includes(action) ? [null] : ['bindings', 'definition']).map(field => ({
    type: 'object', additionalProperties: false,
    required: ['token', 'action', 'preset', 'catalogRevision', 'confirm', ...(field ? [field] : [])],
    properties: { token: { type: 'string' }, action: { const: action }, preset: { type: 'string' },
      catalogRevision: { type: 'string' }, confirm: { const: true },
      ...(field === 'bindings' ? { bindings: { type: 'object' } } : field === 'definition' ? {
        definition: { type: 'object', additionalProperties: false, required: ['base', 'agents'],
          properties: { base: { type: ['string', 'null'] }, agents: { type: 'object' } } },
      } : {}) },
  }))) },
  _meta: { ui: { visibility: ['app'] } },
};
export const presetApplyTool = {
  name: 'team_preset_apply', description: 'Apply an authorized conversation-private preset edit.',
  inputSchema: { type: 'object', oneOf: [...['select', 'save', 'save_draft', 'save_template'].map(action => ({
    type: 'object', additionalProperties: false,
    required: ['token', 'action', 'preset', action === 'save_template' ? 'catalogRevision' : 'revision',
      ...(action === 'select' ? [] : ['bindings'])],
    properties: { token: { type: 'string' }, action: { const: action }, preset: { type: 'string' },
      [action === 'save_template' ? 'catalogRevision' : 'revision']: { type: 'string' },
      ...(action === 'select' ? {} : { bindings: { type: 'object' } }) },
  })), {
    type: 'object', additionalProperties: false,
    required: ['token', 'action', 'preset', 'catalogRevision', 'confirm'],
    properties: { token: { type: 'string' }, action: { const: 'delete_template' },
      preset: { type: 'string' }, catalogRevision: { type: 'string' }, confirm: { const: true } },
  }] },
  _meta: { ui: { visibility: ['app'] } },
};
export const pendingConfigTool = {
  name: 'team_pending_config', description: 'Explicitly stage, inspect, or cancel a private one-shot team configuration for a future chat.',
  inputSchema: { type: 'object', oneOf: [
    { type: 'object', additionalProperties: false, required: ['action'],
      properties: { action: { const: 'status' } } },
    { type: 'object', additionalProperties: false, required: ['action', 'preset', 'bindings', 'confirm'],
      properties: { action: { const: 'stage' }, preset: { type: 'string' }, bindings: { type: 'object' }, confirm: { const: true } } },
    { type: 'object', additionalProperties: false, required: ['action', 'id', 'confirm'],
      properties: { action: { const: 'cancel' }, id: { type: 'string' }, confirm: { const: true } } },
  ] },
  _meta: { ui: { visibility: ['app'] } },
};
const reject = () => { throw Error('preset_control_rejected'); };
const supports = (catalog, binding, siwc) => catalog.models.some(m =>
  (siwc ? m.slug === binding.model : m.selectable && m.id === binding.model) &&
  (binding.effort === undefined || Array.isArray(m.efforts) && m.efforts.includes(binding.effort)));
// Memory-only capabilities. Metadata is convenience binding, not protection
// against a malicious same-uid MCP client forging host metadata.
export function createPresetControl({ roots, rootAllowed, stateDir, model, modelPolicy = 'pinned', codexBin, codexHome, siwcController, resolveOwner, pendingEnrollment, pendingStore, now = Date.now, ttlMs = 120000 }) {
  if (!['pinned', 'account-catalog'].includes(modelPolicy)) reject();
  const editorFor = binding => createScopedPresetEditor({ project: binding.root, stateDir, conversationId: binding.conversationId,
    ...(modelPolicy === 'pinned' && !binding.configOnly ? { model } : {}) });
  const library = installedTemplateLibrary(stateDir, model);
  const entries = new Map(), enrolled = new Map(), templateEntries = new Map();
  function projectFor(meta) {
    if (!rootAllowed && roots.length === 1) return roots[0];
    const owner = identity(meta)?.owner;
    const project = owner && (enrolled.get(owner)?.root ?? resolveOwner?.(owner)?.project);
    return (rootAllowed?.(project) ?? roots.includes(project)) ? project : undefined;
  }
  let closed = false;
  const fingerprint = meta => {
    const id = identity(meta);
    if (!id) reject();
    return { ...id, raw: meta[id.key] };
  };
  const prune = () => { for (const [token, e] of entries) if (now() >= e.expires) entries.delete(token); };
  function result(editor, id, snapshot = editor.read(), binding) {
    prune();
    if (entries.size >= 32) reject();
    const token = randomBytes(32).toString('base64url');
    entries.set(token, { editor, ...id, binding, expires: now() + ttlMs });
    // 共享模板损坏时仍可编辑已应用的对话副本。
    let catalogMeta;
    let initialTeam;
    try {
      const project = (rootAllowed?.(binding?.root) ?? roots.includes(binding?.root)) ? binding.root : projectFor();
      const catalog = library.list();
      catalogMeta = { 'gg/templateCatalog': catalog };
      if (project && !editor.hasConversationState()) {
        const enrollment = pendingEnrollment?.(binding?.conversationId);
        if (enrollment?.project === project) initialTeam = pendingStore?.prospective(binding.conversationId, enrollment) ?? defaultTeamSnapshot(catalog);
      }
    }
    catch { catalogMeta = { 'gg/templateCatalogError': 'template_file_unavailable' }; }
    return { content: [{ type: 'text', text: 'Conversation preset editor is available in the auxiliary pane.' }],
      _meta: { 'gg/presetEditor': { token, ...snapshot, ...(initialTeam ? { initialTeam } : {}), conversationConfigured: editor.hasConversationState(), model: model ?? null, modelPolicy }, ...catalogMeta } };
  }
  return Object.freeze({
    async pendingConfig(args) {
      if (closed || !pendingStore || !args || typeof args !== 'object' || Array.isArray(args)) reject();
      if (args.action === 'stage') {
        if (Object.keys(args).sort().join() !== 'action,bindings,confirm,preset' || args.confirm !== true ||
            !args.bindings || typeof args.bindings !== 'object' || Array.isArray(args.bindings)) reject();
        const requested = Object.values(args.bindings).filter(b => b?.provider === 'codex');
        if (requested.length) {
          if (requested.some(b => typeof b.model !== 'string' || !b.model)) reject();
          if (siwcController) {
            const catalog = await siwcController.catalog();
            if (catalog.status !== 'ready' || requested.some(b => !supports(catalog, b, true))) reject();
          } else if (modelPolicy !== 'pinned' || requested.some(b => b.model !== model || b.effort !== undefined)) reject();
        }
        if (closed) reject();
        pendingStore.stage({ preset: args.preset, bindings: args.bindings });
      } else if (args.action === 'status') {
        if (Object.keys(args).join() !== 'action') reject();
      } else if (args.action === 'cancel') {
        if (Object.keys(args).sort().join() !== 'action,confirm,id' || args.confirm !== true ||
            typeof args.id !== 'string' || !/^[0-9a-f-]{36}$/u.test(args.id)) reject();
        if (!pendingStore.cancel(args.id)) throw Error('Pending configuration changed or expired');
      } else reject();
      const pending = pendingStore.pending();
      return { content: [], _meta: { 'gg/pendingTeam': {
        pending: pending ? { id: pending.id, expiresAt: pending.expiresAt,
          preset: pending.snapshot.preset, bindings: pending.snapshot.bindings } : null,
      } } };
    },
    templateBegin(args, meta) {
      if (closed || !args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).join() !== 'action' || args.action !== 'manage') reject();
      for (const [token, entry] of templateEntries) if (now() >= entry.expires) templateEntries.delete(token);
      if (templateEntries.size >= 32) reject();
      const token = randomBytes(32).toString('base64url');
      const project = projectFor(meta);
      templateEntries.set(token, { expires: now() + ttlMs, project });
      return { content: [], _meta: { 'gg/templateEditor': { token, catalog: library.list() } } };
    },
    async templateApply(args, meta) {
      if (closed || !args || typeof args !== 'object' || Array.isArray(args)) reject();
      const { expires, project } = templateEntries.get(args.token) ?? {};
      templateEntries.delete(args.token);
      if (expires === undefined || now() >= expires) reject();
      if (args.action === 'set_default' || args.action === 'clear_default') {
        if (project !== projectFor(meta) || args.confirm !== true ||
            Object.keys(args).sort().join() !== 'action,catalogRevision,confirm,preset,token') reject();
        const current = library.list();
        if (!current.templates.some(t => t.id === args.preset) ||
            (args.action === 'clear_default' && current.defaultTemplate !== args.preset)) reject();
        const catalog = library.setDefault(args.action === 'set_default' ? args.preset : null, args.catalogRevision);
        return { content: [], _meta: { 'gg/templateCatalog': catalog } };
      }
      const deleting = args.action === 'delete';
      const field = Object.hasOwn(args, 'definition') ? 'definition' : 'bindings';
      if (!['create', 'update', 'delete'].includes(args.action) || args.confirm !== true ||
          Object.keys(args).sort().join() !== (deleting
            ? 'action,catalogRevision,confirm,preset,token'
            : ['action', field, 'catalogRevision', 'confirm', 'preset', 'token'].sort().join())) reject();
      const payload = { name: args.preset, revision: args.catalogRevision, [field]: args[field] };
      if (!deleting) {
        const before = library.list();
        const preview = library.preview(payload, args.action);
        // Validate the selected template and all dependents whose resolution
        // changes, never just the newly supplied local overrides.
        const affected = preview.templates.filter(t => t.id === args.preset ||
          JSON.stringify(t.bindings) !== JSON.stringify(before.templates.find(b => b.id === t.id)?.bindings));
        const requested = affected.flatMap(t => Object.values(t.bindings))
          .filter(b => b?.provider === 'codex' && (b.model !== null || b.effort !== undefined));
        if (requested.length) {
          // No parent/project root exists in this capability. Never launch a
          // legacy discovery process; independent SIWC is the only live catalog.
          if (siwcController) {
            const catalog = await siwcController.catalog();
            if (catalog.status !== 'ready' || requested.some(b => !supports(catalog, b, true))) reject();
          } else if (modelPolicy !== 'pinned' || requested.some(b => b.model !== model || b.effort !== undefined)) reject();
        }
      }
      if (closed || now() >= expires) reject();
      if (deleting) library.delete({ name: args.preset, revision: args.catalogRevision, confirm: true });
      else library[args.action](payload);
      return { content: [], _meta: { 'gg/templateCatalog': library.list() } };
    },
    installationBindings: library.installationBindings,
    defaultPreset() {
      try {
        const team = defaultTeamSnapshot(library.list());
        return { id: team.preset, bindings: team.bindings };
      } catch {
        // 模板读取问题由目录回执报告，账号的模型目录仍可独立打开。
        return null;
      }
    },
    catalog() { if (closed) reject(); return library.list(); },
    // Invoke only after a successful fresh signed history dispatch. Never enroll
    // from a manual launch, durable replay, or observer lease.
    enroll(scope, meta) {
      if (closed || !(rootAllowed?.(scope.root) ?? roots.includes(scope.root))) reject();
      const id = fingerprint(meta);
      if (id.owner !== scope.conversationId.toLowerCase()) reject();
      const previous = enrolled.get(id.owner);
      if (previous && (previous.key !== id.key || previous.raw !== id.raw || previous.root !== scope.root)) reject();
      if (!previous && enrolled.size >= 256) reject();
      enrolled.set(id.owner, { ...id, root: scope.root, conversationId: scope.conversationId, expires: now() + ttlMs });
    },
    begin(args, meta) {
      if (closed || !args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(k => !['action', 'toolSummary'].includes(k)) || args.action !== 'edit') reject();
      if ('toolSummary' in args && (typeof args.toolSummary !== 'string' || !args.toolSummary.trim() ||
          args.toolSummary.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(args.toolSummary))) reject();
      const id = fingerprint(meta);
      let binding = enrolled.get(id.owner);
      if (binding && now() < binding.expires) {
        if (binding.key !== id.key || binding.raw !== id.raw) reject();
      } else {
        const resolved = resolveOwner?.(id.owner);
        if (!resolved || resolved.configOnly !== true || resolved.conversationId !== id.owner ||
            typeof resolved.project !== 'string' || !resolved.project.startsWith('/') || (rootAllowed && !rootAllowed(resolved.project))) reject();
        binding = { root: resolved.project, conversationId: resolved.conversationId, configOnly: true };
      }
      return result(editorFor(binding), id, undefined, binding);
    },
    apply(args, meta) {
      prune();
      if (closed || !args || typeof args !== 'object' || Array.isArray(args)) reject();
      const id = fingerprint(meta), entry = entries.get(args.token);
      if (!entry || entry.key !== id.key || entry.owner !== id.owner || entry.raw !== id.raw) reject();
      // Every authenticated attempt consumes the capability, including failures.
      entries.delete(args.token);
      if (Object.hasOwn(args, 'toolSummary') && (typeof args.toolSummary !== 'string' ||
          !args.toolSummary.trim() || args.toolSummary.length > 80 ||
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(args.toolSummary))) reject();
      const { token, toolSummary, ...edit } = args;
      if (edit.action === 'delete_template') {
        if (Object.keys(edit).sort().join(',') !== 'action,catalogRevision,confirm,preset' ||
            edit.confirm !== true) reject();
        library.delete({ name: edit.preset, revision: edit.catalogRevision, confirm: true });
        return result(entry.editor, id, undefined, entry.binding);
      }
      const commit = () => {
        if (edit.action === 'save_template') {
        if (Object.keys(edit).sort().join(',') !== 'action,bindings,catalogRevision,preset') reject();
        library.save({ name: edit.preset, bindings: edit.bindings, revision: edit.catalogRevision });
         return result(entry.editor, id, undefined, entry.binding);
        }
        const snapshot = entry.editor.apply(edit);
        return result(entry.editor, id, snapshot, entry.binding);
      };
      if (!siwcController && modelPolicy !== 'account-catalog' && !entry.binding?.configOnly) {
        if (Object.values(edit.bindings ?? {}).some(b => b?.effort !== undefined)) reject();
        return commit();
      }
      // One fresh discovery per whole action, never one subprocess per role.
      return (async () => {
        const binding = entry.binding;
        if (!binding || (!binding.configOnly && now() >= binding.expires)) reject();
        const bindings = edit.action === 'select'
          ? entry.editor.read().presets.find(p => p.id === edit.preset)?.bindings : edit.bindings;
        if (!bindings || typeof bindings !== 'object') reject();
        const requested = Object.values(bindings).filter(b => b?.provider === 'codex')
          .map(b => ({ ...b, model: siwcController ? b.model : b.model ?? model }));
        if (requested.length) {
          if (binding.configOnly && !siwcController) throw Error('Independent SIWC required for config-only model edits');
          const catalog = siwcController ? await siwcController.catalog()
            : await readModelCatalog({ codexBin, codexHome, root: binding.root });
          if (catalog.status !== 'ready' || requested.some(b => !supports(catalog, b, !!siwcController))) reject();
        }
        if (closed || now() >= entry.expires) reject();
        return commit();
      })();
    },
    close() { closed = true; entries.clear(); enrolled.clear(); templateEntries.clear(); },
  });
}
