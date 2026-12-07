import { constants } from 'node:fs';
import { open, lstat, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertLiveCandidate } from './candidate.mjs';

export const MAX_FIXTURE_BYTES = 64 * 1024;

function exactObject(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length ||
      keys.some(key => !Object.hasOwn(value, key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
    throw new Error('Invalid fixture schema');
  }
}

function fixture(value) {
  exactObject(value, ['value']);
  if (typeof value.value !== 'string' || Buffer.byteLength(value.value) > 4096) {
    throw new Error('Invalid fixture value');
  }
}

function regular(stat) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error('Fixture must be a regular single-link file');
  }
  if (stat.size > MAX_FIXTURE_BYTES) throw new Error('Fixture too large');
}

function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/**
 * Synthetic local fixtures ONLY. The caller must exclusively own a live
 * candidate.mjs capability and its workspace; this is NOT a sandbox and cannot
 * defend against concurrent hostile filesystem writers. No model-selected
 * paths, operations, commands or executable content are accepted.
 *
 * Schema: { expected: { value: string }, replacement: { value: string } }.
 * Only the root expected.json is replaced; all other keys are rejected.
 */
export async function applyFixtureEdit(candidate, request) {
  exactObject(request, ['expected', 'replacement']);
  fixture(request.expected);
  fixture(request.replacement);
  // Capture validated primitive data before the first asynchronous boundary.
  const expected = request.expected.value;
  const replacement = `${JSON.stringify({ value: request.replacement.value }, null, 2)}\n`;
  await assertLiveCandidate(candidate); // Authenticate without scanning workspace content.
  const root = await lstat(candidate.path);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Invalid candidate root');
  const target = path.join(candidate.path, 'expected.json');
  const before = await lstat(target);
  regular(before);
  const source = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  let original;
  try {
    const opened = await source.stat();
    regular(opened);
    if (!same(before, opened)) throw new Error('Stale fixture identity');
    const bytes = Buffer.alloc(MAX_FIXTURE_BYTES + 1);
    const { bytesRead } = await source.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_FIXTURE_BYTES) throw new Error('Fixture too large');
    original = bytes.subarray(0, bytesRead);
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(original));
    fixture(parsed);
    if (parsed.value !== expected) throw new Error('Stale fixture precondition');
    if (!same(before, await source.stat())) throw new Error('Stale fixture identity');
  } finally {
    await source.close();
  }
  const temporary = path.join(candidate.path, `.fixture-edit-${randomUUID()}.tmp`);
  let created = false;
  try {
    const destination = await open(temporary, 'wx', before.mode & 0o777);
    created = true;
    try {
      await destination.writeFile(replacement);
      await destination.sync();
    } finally {
      await destination.close();
    }
    const current = await lstat(target);
    regular(current);
    if (!same(before, current)) throw new Error('Stale fixture identity');
    await rename(temporary, target);
    created = false;
    return Object.freeze({ file: 'expected.json', bytes: Buffer.byteLength(replacement) });
  } finally {
    if (created) await unlink(temporary);
  }
}
