// Offline correlation only. No intent/configuration APIs are imported.
import { createHmac, randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const own = (v, k) => v && typeof v === 'object' ?
  Object.getOwnPropertyDescriptor(v, k)?.value : undefined;
const validID = v => typeof v === 'string' && uuid.test(v);

export function acceptanceObserver({ expectedProject, metadataField, verifyFirstTurn,
  clock = () => performance.now(), maxAgeMs = 60_000 }) {
  if (typeof expectedProject !== 'string' || !isAbsolute(expectedProject) ||
      realpathSync(expectedProject) !== expectedProject || !statSync(expectedProject).isDirectory() ||
      typeof metadataField !== 'string' || !metadataField.length || metadataField.length > 128 ||
      typeof verifyFirstTurn !== 'function' || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw Error('invalid offline observer setup');
  }
  // Fresh key per observer/process. Never exported, persisted, or caller-selected.
  const key = randomBytes(32), lanes = new Map();
  const tag = value => validID(value) ?
    createHmac('sha256', key).update('uuid\0').update(value).digest('hex').slice(0, 24) : null;
  return async function observe(event) {
    const kind = own(event, 'kind'), lane = own(event, 'lane');
    if (!['manual-open', 'explicit-click', 'verified-first-turn'].includes(kind) ||
        typeof lane !== 'string' || lane.length < 1 || lane.length > 64) throw Error('invalid observation');
    // lane is a harness-only correlation slot, never identity evidence or output.
    if (!lanes.has(lane) && lanes.size >= 16) lanes.delete(lanes.keys().next().value);
    const now = clock();
    if (kind !== 'verified-first-turn') {
      const value = tag(own(own(event, '_meta'), metadataField));
      lanes.set(lane, { kind, tag: value, time: now });
      return { kind, tags: { manual: value, firstTurn: null }, expectedProject: false };
    }
    const previous = lanes.get(lane);
    lanes.delete(lane); // Single comparison only; no stale baseline reuse.
    let result;
    try { result = await verifyFirstTurn(own(event, 'evidence')); } catch { result = null; }
    const verified = own(result, 'firstActualTurn') === true && validID(own(result, 'uuid'));
    const fresh = previous?.kind === 'explicit-click' &&
      now >= previous.time && now - previous.time <= maxAgeMs;
    return {
      kind,
      tags: { manual: fresh ? previous.tag : null, firstTurn: verified ? tag(own(result, 'uuid')) : null },
      expectedProject: verified && own(result, 'canonicalProject') === expectedProject,
    };
  };
}

// Fixture replay only, deliberately not an authentication adapter.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5 || process.argv[2] !== '--offline-replay') throw Error();
    const observe = acceptanceObserver({
      expectedProject: process.argv[3], metadataField: process.argv[4],
      verifyFirstTurn: async evidence => evidence,
    });
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    let count = 0;
    for await (const line of lines) {
      if (++count > 256 || Buffer.byteLength(line) > 16_384) throw Error();
      process.stdout.write(`${JSON.stringify(await observe(JSON.parse(line)))}\n`);
    }
  } catch { process.exitCode = 1; } // Never echo inputs, paths, or errors.
}
