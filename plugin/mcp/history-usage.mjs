import { constants, openSync, closeSync, fstatSync, readSync, realpathSync, opendirSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const uuidFile = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
const defaults = { maxEntries: 1024, maxRecordBytes: 1024 * 1024, maxReadBytes: 8 * 1024 * 1024 };
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Internal only. Identity must come from the verified launcher, never tool input.
// Linux /proc pins traversal to the opened directory even if its name is replaced.
// Totals include only verified matching job records, not locks/tmp/foreign records.
// bytes is stat.size (logical file length), NOT allocated blocks or retained text.
export function historyUsage({ stateDir, root, conversationScope, limits = {} }) {
  if (!isAbsolute(root) || !isAbsolute(stateDir) ||
      !(conversationScope === null || /^[0-9a-f]{64}$/.test(conversationScope))) {
    throw new Error('Verified history identity required');
  }
  const budget = { ...defaults, ...limits };
  for (const key of Object.keys(budget)) {
    if (!(key in defaults) || !Number.isSafeInteger(budget[key]) ||
        budget[key] < 1 || budget[key] > defaults[key]) throw new Error('Invalid history budget');
  }
  const result = {
    completeness: 'complete', bytesMeaning: 'stat.size; logical file bytes, not allocated blocks',
    records: 0, bytes: 0,
    statuses: { active: { records: 0, bytes: 0 }, terminal: { records: 0, bytes: 0 }, unknown: { records: 0, bytes: 0 } },
  };
  let directory, iterator;
  let entries = 0, readBytes = 0;
  const partial = () => { result.completeness = 'partial'; };
  try {
    if (realpathSync(root) !== root || realpathSync(stateDir) !== stateDir) throw new Error();
    directory = openSync(stateDir, flags | constants.O_DIRECTORY);
    if (!fstatSync(directory).isDirectory()) throw new Error();
    iterator = opendirSync(`/proc/self/fd/${directory}`, { bufferSize: 1 });
    while (entries < budget.maxEntries) {
      const entry = iterator.readSync();
      if (!entry) break;
      entries++;
      if (!uuidFile.test(entry.name)) continue;
      let fd;
      try {
        fd = openSync(`/proc/self/fd/${directory}/${entry.name}`, flags);
        const before = fstatSync(fd);
        if (!before.isFile() || before.nlink !== 1) { partial(); continue; }
        if (before.size > budget.maxRecordBytes || before.size + 1 > budget.maxReadBytes - readBytes) {
          partial(); continue;
        }
        // One extra byte detects growth without ever reading an unbounded record.
        const buffer = Buffer.alloc(before.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const n = readSync(fd, buffer, length, buffer.length - length, null);
          readBytes += n;
          if (!n) break;
          length += n;
        }
        const after = fstatSync(fd);
        if (length !== before.size || after.size !== before.size || after.nlink !== 1 ||
            after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
          partial(); continue;
        }
        const job = JSON.parse(buffer.subarray(0, length).toString('utf8'));
        if (!job || typeof job !== 'object' || Array.isArray(job)) { partial(); continue; }
        const owned = conversationScope === null ? !Object.hasOwn(job, 'conversationScope')
          : job.conversationScope === conversationScope;
        if (!owned || job.project !== root) continue;
        if (job.id !== entry.name.slice(0, -5)) { partial(); continue; }
        const category = job.status === 'running' ? 'active'
          : ['completed', 'failed', 'cancelled'].includes(job.status) ? 'terminal' : 'unknown';
        result.records++;
        result.bytes += before.size;
        result.statuses[category].records++;
        result.statuses[category].bytes += before.size;
      } catch { partial(); }
      finally { if (fd !== undefined) closeSync(fd); }
    }
    // Conservative: do not consume an additional unrelated entry to prove EOF.
    if (entries === budget.maxEntries) partial();
  } catch {
    result.completeness = result.records ? 'partial' : 'unknown';
  } finally {
    if (iterator) iterator.closeSync();
    if (directory !== undefined) closeSync(directory);
  }
  return result;
}
