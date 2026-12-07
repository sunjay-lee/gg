import {workspaceIssue} from './workspace-policy.mjs';
import { createHmac, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmdirSync, renameSync, unlinkSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const idOK = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id);
function privateDir(path) {
  const s = lstatSync(path);
  if (!isAbsolute(path) || realpathSync(path) !== path || !s.isDirectory() ||
      (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid())) throw Error('Invalid private directory');
}
// Host-only enrollment, NOT authentication: SessionStart stdin has no signature.
// Never expose remember, conversation IDs, or project selection as UI arguments.
export function createPresetOwnerRegistry({ stateDir, key, projects, currentWorkspace = false }) {
  privateDir(stateDir);
  if (typeof key === 'string' && /^[a-f0-9]{64}$/i.test(key)) key = Buffer.from(key, 'hex');
  if (!Buffer.isBuffer(key) || key.length !== 32 || !Array.isArray(projects) ||
      projects.length > 64 || projects.some(p => typeof p !== 'string' || !isAbsolute(p))) throw Error('Invalid registry config');
  const roots = [...projects];
  const allowed = root => currentWorkspace ? !workspaceIssue(root,stateDir) : roots.includes(root);
  const dir = join(stateDir, 'preset-owners');
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  privateDir(dir);
  const mac = text => createHmac('sha256', key).update('preset-owner/v1\0').update(stateDir).update('\0').update(text).digest('hex');
  const owner = id => mac(`id\0${id}`);
  const file = id => join(dir, `${owner(id)}.json`);
  function persist(id, value) {
    const body = JSON.stringify(value), temp = join(dir, `${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify({ body, tag: mac(body) }), { mode: 0o600, flag: 'wx' });
      const fd = openSync(temp, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, file(id));
      const directory = openSync(dir, 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
      const parent = openSync(stateDir, 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    } finally { try { unlinkSync(temp); } catch {} }
  }
  function load(id) {
    try {
      const path = file(id), s = lstatSync(path);
      if (!s.isFile() || s.isSymbolicLink() || s.size > 8192 || (s.mode & 0o077) ||
          (process.getuid && s.uid !== process.getuid())) throw Error();
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (Object.keys(record).sort().join() !== 'body,tag' || typeof record.body !== 'string' ||
          record.tag !== mac(record.body)) throw Error();
      const body = JSON.parse(record.body);
      if (!['issue,owner,project', 'owner,project', 'newSession,owner,pendingClosed,project',
        'newSession,owner,pendingClosed,pendingGeneration,project'].includes(Object.keys(body).sort().join()) ||
          ('newSession' in body && (typeof body.newSession !== 'boolean' || typeof body.pendingClosed !== 'boolean')) ||
          ('pendingGeneration' in body && body.pendingGeneration !== null &&
            (typeof body.pendingGeneration !== 'string' || !/^[a-f0-9-]{36}$/.test(body.pendingGeneration))) ||
          body.owner !== owner(id) ||
          !(body.project === null || allowed(body.project) ||
            body.project === join(dir, `namespace-${owner(id)}`))) throw Error();
      return body;
    } catch (e) { if (e.code === 'ENOENT') return null; throw Error('Owner unavailable'); }
  }
  return Object.freeze({
    remember({ conversationId, workspacePaths, newSession = false, pendingGeneration = null }) {
      if (!idOK(conversationId) || (workspacePaths !== undefined &&
          (!Array.isArray(workspacePaths) || workspacePaths.length > 64 ||
            workspacePaths.some(p => typeof p !== 'string' || !isAbsolute(p) || p.length > 4096 || /[\x00-\x1f]/.test(p)))) ||
          typeof newSession !== 'boolean' ||
          (pendingGeneration !== null && (typeof pendingGeneration !== 'string' ||
            !/^[a-f0-9-]{36}$/.test(pendingGeneration)))) throw Error('Invalid enrollment');
      const issue = currentWorkspace && (workspacePaths?.length === 1 ? workspaceIssue(workspacePaths[0],stateDir)
        : workspacePaths?.length ? '团队一次只能使用一个工作区。' : '宿主尚未提供工作区。');
      const project = workspacePaths?.length === 1 && allowed(workspacePaths[0])
        ? workspacePaths[0] : currentWorkspace ? null : join(dir, `namespace-${owner(conversationId)}`);
      const lock = join(dir, 'write.lock');
      mkdirSync(lock, { mode: 0o700 });
      try {
        const existing = load(conversationId);
        if (existing?.project === project) return;
        if (existing) {
          // Permanent tombstone: conflicting provenance never silently rebinds.
          persist(conversationId, { owner: owner(conversationId), project: null, issue:'该对话收到冲突的工作区身份，请新建对话。' });
          throw Error('Conflicting enrollment');
        }
        if (readdirSync(dir).length >= 4097) throw Error('Registry full');
        if (issue) { persist(conversationId,{owner:owner(conversationId),project:null,issue}); return; }
        persist(conversationId, { owner: owner(conversationId), project, newSession,
          pendingGeneration, pendingClosed: false });
      } finally { rmdirSync(lock); }
    },
    // SessionStart proves new, not main. Its captured generation is config-only
    // eligibility and supplies no independent dispatch rights.
    pendingEnrollment(conversationId) {
      if (!idOK(conversationId)) return null;
      const record = load(conversationId);
      return record?.project && record.newSession && !record.pendingClosed
        ? { project: record.project, enrollmentId: record.owner,
          pendingGeneration: record.pendingGeneration ?? null } : null;
    },
    pendingIdentity(conversationId) {
      if (!idOK(conversationId)) return null;
      return load(conversationId)?.owner ?? null;
    },
    closePending(conversationId) {
      if (!idOK(conversationId)) throw Error('Invalid enrollment');
      const lock = join(dir, 'write.lock');
      mkdirSync(lock, { mode: 0o700 });
      try {
        const record = load(conversationId);
        if (!record?.project) throw Error('Owner unavailable');
        if (!record.pendingClosed)
          persist(conversationId, { ...record, newSession: !!record.newSession, pendingClosed: true });
      } finally { rmdirSync(lock); }
    },
    isPendingClosed(conversationId) {
      if (!idOK(conversationId)) return false;
      return load(conversationId)?.pendingClosed === true;
    },
    issue(conversationId) {
      if (!idOK(conversationId)) return '宿主尚未提供唯一对话身份。';
      try {
        const record=load(conversationId);
        if (record?.project && allowed(record.project)) return null;
        return record?.issue ?? '尚无当前工作区的对话登记，请在目标文件夹新建对话。';
      } catch { return '对话登记已失效，请在目标文件夹新建对话。'; }
    },
    resolve(conversationId) {
      if (!idOK(conversationId)) return null;
      try {
        const record = load(conversationId);
        return record?.project ? { project: record.project, conversationId, configOnly: true } : null;
      } catch { return null; }
    },
  });
}
