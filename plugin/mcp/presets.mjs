import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';
import { roles, roleIds, requiredRoleIds, supportsRoleProvider, nativeTiers } from './roles.mjs';

const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const nameOK = s => typeof s === 'string' && Array.from(s).length <= 48 &&
  /^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(s) && s === s.trim() && !forbidden.has(s);
const modelOK = s => s === null || typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(s) && !forbidden.has(s);
function shape(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => !forbidden.has(k));
}
function modelsOK(value) { return shape(value, ['explorer', 'reviewer']) && modelOK(value.explorer) && modelOK(value.reviewer); }
const initial = () => ({ preset: 'default', entries: [{ id: 'default', models: { explorer: null, reviewer: null } }] });
const fromModels = models => Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: models[id] ?? null }]));
function bindingsOK(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && requiredRoleIds.every(id => Object.hasOwn(value, id)) && Object.keys(value).every(id => {
    const b = value[id];
    if (!supportsRoleProvider(id, b?.provider)) return false;
    return (shape(b, ['provider', 'model']) || shape(b, ['provider', 'model', 'effort'])
      && typeof b.effort === 'string' && /^[A-Za-z0-9_-]{1,32}$/u.test(b.effort))
      && b.provider === 'codex' && modelOK(b.model) ||
      shape(b, ['provider']) && b.provider === 'disabled' ||
      shape(b, ['provider', 'tier']) && b.provider === 'antigravity' && nativeTiers.includes(b.tier);
  });
}
function draftOK(value) {
  return shape(value, ['preset', 'bindings']) && nameOK(value.preset) &&
    value.preset !== 'default' && bindingsOK(value.bindings);
}
// 模板允许分步构建；实际成为派工配置时，Fixer 必须具备明确的生成、复核模型。
export function canActivateBindings(bindings) {
  return bindings?.fixer?.provider !== 'codex' ||
    Boolean(bindings.fixer.model && bindings.reviewer?.provider === 'codex' && bindings.reviewer.model);
}
export const validTeamSnapshot = value => draftOK(value) && canActivateBindings(value.bindings);
function normalize(value) {
  return { ...value, entries: value.entries.map(e => ({ id: e.id, bindings: e.bindings ?? fromModels(e.models) })) };
}

export function presetStore(project, stateDir, conversationScope = null) {
  const dir = resolve(stateDir, 'presets');
  const projectTarget = resolve(dir, `${createHash('sha256').update(project).digest('hex')}.json`);
  // Copy-on-first-write: until overridden, follow project defaults. Afterwards
  // keep a private complete snapshot, including the selected binding.
  const target = conversationScope === null ? projectTarget
    : resolve(dir, `${createHash('sha256').update(JSON.stringify([project, conversationScope])).digest('hex')}.conversation.json`);
  function read(source = target) {
    try {
      if (statSync(source).size > 65536) throw new Error();
      const value = JSON.parse(readFileSync(source, 'utf8'));
      if (value.project !== project) throw new Error();
      if (source !== projectTarget && value.conversationScope !== conversationScope) throw new Error();
      // Legacy role toggles carry no model evidence.
      if (!Object.hasOwn(value, 'version') && ['team', 'explorer-only', 'reviewer-only'].includes(value.preset)) return normalize(initial());
      if (![2, 3].includes(value.version) || !Array.isArray(value.entries) || value.entries.length < 1 || value.entries.length > 16 ||
          !value.entries.every(e => nameOK(e.id) && (value.version === 2 ? shape(e, ['id', 'models']) && modelsOK(e.models) : shape(e, ['id', 'bindings']) && bindingsOK(e.bindings))) ||
          new Set(value.entries.map(e => e.id)).size !== value.entries.length ||
          !value.entries.some(e => e.id === 'default') || !value.entries.some(e => e.id === value.preset) ||
          (Object.hasOwn(value, 'draft') && !draftOK(value.draft)) ||
          (Object.hasOwn(value, 'pendingReceipt') && !/^[a-f0-9-]{36}$/.test(value.pendingReceipt))) throw new Error();
      return normalize(value);
    } catch (error) {
      if (error.code === 'ENOENT') return source !== projectTarget ? read(projectTarget) : normalize(initial());
      throw new Error('Preset state unavailable');
    }
  }
  function persist(value) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ ...value, project, version: 3,
        ...(conversationScope === null ? {} : { conversationScope }) }), { mode: 0o600, flag: 'wx' });
      const fd = openSync(temp, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, target);
      const directory = openSync(dir, 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
      const parent = openSync(resolve(dir, '..'), 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    } finally { try { unlinkSync(temp); } catch {} }
  }
  return {
    hasConversationState() {
      if (conversationScope === null) throw Error('Conversation scope required');
      try { statSync(target); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
    },
    // Called only under the scoped editor lock, before first dispatch.
    // Receipt and binding share one durable atomic replacement. Later edits
    // preserve the receipt, so apply-before-ACK recovery never undoes an edit.
    receivePending({ id, snapshot }) {
      if (conversationScope === null || typeof id !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(id) || !validTeamSnapshot(snapshot)) throw Error('Invalid pending handoff');
      const value = read();
      if (value.pendingReceipt === id) return { applied: false };
      if (this.hasConversationState()) throw Error('Conversation already bound');
      const entries = value.entries.filter(e => e.id !== snapshot.preset);
      if (entries.length >= 16) throw Error('At most 16 presets');
      entries.push({ id: snapshot.preset, bindings: snapshot.bindings });
      const next = { ...value, entries, preset: snapshot.preset, pendingReceipt: id };
      delete next.draft;
      persist(next);
      return { applied: true };
    },
    binding(role) { const value = read(); return { preset: value.preset, ...(value.entries.find(e => e.id === value.preset).bindings[role] ?? { provider: 'disabled' }) }; },
    set(args) {
      if (!shape(args, ['preset']) || !nameOK(args.preset)) throw new Error('Invalid preset selection');
      const value = read();
      const entry = value.entries.find(e => e.id === args.preset);
      if (!entry) throw new Error('Unknown preset');
      if (!canActivateBindings(entry.bindings)) throw Error('Fixer requires exact GPT models for Fixer and Reviewer');
      value.preset = args.preset; persist(value);
    },
    save(args) {
      const legacy = shape(args, ['preset', 'models']) && modelsOK(args.models);
      if ((!legacy && !(shape(args, ['preset', 'bindings']) && bindingsOK(args.bindings))) || !nameOK(args.preset) || args.preset === 'default') throw new Error('Invalid model preset');
      const bindings = legacy ? fromModels(args.models) : args.bindings;
      if (!canActivateBindings(bindings)) throw Error('Fixer requires exact GPT models for Fixer and Reviewer');
      const value = read();
      const entry = value.entries.find(e => e.id === args.preset);
      if (entry) entry.bindings = bindings;
      else {
        if (value.entries.length >= 16) throw new Error('At most 16 presets');
        value.entries.push({ id: args.preset, bindings });
      }
      value.preset = args.preset;
      delete value.draft;
      persist(value);
    },
    saveDraft(args) {
      if (conversationScope === null || !draftOK(args)) throw new Error('Invalid model preset');
      const value = read();
      value.draft = args;
      persist(value);
    },
    panel(jobs) {
      const value = read();
      return { preset: value.preset, ...(value.draft ? { draft: value.draft } : {}), presets: value.entries.map(e => ({ id: e.id, label: e.id, roles: [
         { id: 'orchestrator', label: 'Orchestrator', source: 'host', model: null, binding: null },
        ...roles.filter(({ id }) => Object.hasOwn(e.bindings, id)).map(({ id, label }) => ({ id, label, source: e.bindings[id].provider, binding: e.bindings[id], model: e.bindings[id].provider === 'codex' ? e.bindings[id].model : null }))
      ] })), jobs: [...jobs.values()].slice(-100).map(job => ({
        id: job.id, role: job.role, status: job.status, updatedAt: job.updatedAt,
        summary: Array.from(typeof job.goal === 'string' ? job.goal.replace(/\s+/gu, ' ').trim() : '').slice(0, 120).join(''),
         requestedModel: job.requestedModel ?? null,
         ...(job.requestedEffort === undefined ? {} : { requestedEffort: job.requestedEffort }),
        ...(typeof job.model === 'string' ? { model: job.model.slice(0, 200) } : {})
      })) };
    }
  };
}
