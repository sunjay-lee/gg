import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, mkdirSync, rmdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { presetStore } from '../plugin/mcp/presets.mjs';

// Trusted host context only. This adapter neither authenticates an opener nor
// exposes a public tool. Its lock serializes cooperating editor clients only;
// other presetStore writers (including project defaults) do not take this lock.
export function createScopedPresetEditor({ project, stateDir, conversationId, model }) {
  const namespace = typeof project === 'string' &&
    project.startsWith(join(stateDir, 'preset-owners', 'namespace-')) &&
    /^[a-f0-9]{64}$/.test(project.slice(join(stateDir, 'preset-owners', 'namespace-').length));
  for (const path of namespace ? [stateDir] : [project, stateDir]) {
    if (typeof path !== 'string' || !isAbsolute(path) ||
        realpathSync(path) !== path || !lstatSync(path).isDirectory()) throw new Error('Invalid editor directory');
  }
  const state = lstatSync(stateDir);
  if ((state.mode & 0o077) || (process.getuid && state.uid !== process.getuid())) throw new Error('State directory must be private');
  if (typeof conversationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(conversationId)) throw new Error('Invalid conversation ID');
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 128 || /[\r\n\0]/.test(model))) throw new Error('Invalid model');
  const scope = createHash('sha256').update('agent-team/conversation/v1\0').update(conversationId).digest('hex');
  const store = presetStore(project, stateDir, scope);
  const key = createHash('sha256').update(JSON.stringify([project, scope])).digest('hex');
  const lock = join(stateDir, `${key}.preset-editor.lock`);
  function read() {
    // Empty job collection: no job data enters the editor's result or digest.
    const panel = store.panel(new Map());
    const config = { active: panel.preset, ...(panel.draft ? { draft: panel.draft } : {}), presets: panel.presets.map(p => ({
      id: p.id, bindings: Object.fromEntries(p.roles.filter(r => r.id !== 'orchestrator').map(r => [r.id, r.binding])),
    })) };
    return { ...config, revision: createHash('sha256').update(JSON.stringify(config)).digest('hex') };
  }
  function checkModels(bindings) {
    if (model === undefined || !bindings || typeof bindings !== 'object') return;
    for (const binding of Object.values(bindings)) {
      if (binding?.provider === 'codex' && binding.model !== null && binding.model !== model) throw new Error('Preset conflicts with configured Codex model');
    }
  }
  return Object.freeze({
    read,
    hasConversationState: () => store.hasConversationState(),
    receivePending(handoff) {
      mkdirSync(lock, { mode: 0o700 });
      try {
        checkModels(handoff?.snapshot?.bindings);
        return store.receivePending(handoff);
      } finally { rmdirSync(lock); }
    },
    apply(args) {
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          !['select', 'save', 'save_draft'].includes(args.action) ||
          Object.keys(args).sort().join(',') !== (args.action !== 'select' ? 'action,bindings,preset,revision' : 'action,preset,revision')) throw new Error('Invalid editor action');
      // Fail closed on contention or an abandoned lock; never steal a lock.
      mkdirSync(lock, { mode: 0o700 });
      try {
        const current = read();
        if (args.revision !== current.revision) throw new Error('Stale preset revision');
        if (args.action === 'select') {
          checkModels(current.presets.find(p => p.id === args.preset)?.bindings);
          store.set({ preset: args.preset });
        } else {
          checkModels(args.bindings);
          const save = args.action === 'save_draft' ? store.saveDraft : store.save;
          save({ preset: args.preset, bindings: args.bindings });
        }
        return read();
      } finally { rmdirSync(lock); }
    },
  });
}
