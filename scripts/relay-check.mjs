#!/usr/bin/env node
import { mkdirSync, lstatSync, realpathSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { tmpdir } from 'node:os';
export function relayRoot() {
  const base = join(realpathSync(tmpdir()), 'agent-team-relay-' + process.getuid());
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const stat = lstatSync(base);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error('Private owner-only relay directory required');
  return base;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function checked(path, directory = false) {
  let cursor = path;
  for (;;) {
    if (lstatSync(cursor).isSymbolicLink()) throw new Error('symlinks forbidden');
    if (dirname(cursor) === cursor) break;
    cursor = dirname(cursor);
  }
  const stat = lstatSync(path);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || (!directory && stat.nlink !== 1)) {
    throw new Error('ordinary directory/file required');
  }
  return path;
}
function projectRoot(input) {
  const project = resolve(input);
  if (input !== project || !project.startsWith(`${relayRoot()}/`)) throw new Error('canonical temporary project required');
  checked(project, true);
  if (realpathSync(project) !== project) throw new Error('canonical project required');
  checked(join(project, '.git'), lstatSync(join(project, '.git')).isDirectory());
  const root = execFileSync('git', ['-C', project, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  if (root !== project) throw new Error('project must be repository root');
  return project;
}
const explorerText = token => [
  'Explorer-only relay exercise. Read only; do not edit source.',
  `RELAY_TOKEN=${token}`,
  'Rule: valid integer size is 1 through 8 inclusive; reject every other value.',
  'Buggy implementation: function validSize(n) { return Number.isInteger(n) && n > 1 && n <= 8; }',
  'Derive the defect yourself from the rule and implementation; report the input, expected result, and actual result.',
  'Relay the token, source reference explorer.txt:3-5, and the substantive finding to the Reviewer goal.',
  '',
].join('\n');
const reviewerText = [
  'Reviewer-only acceptance exercise. Read only; do not edit source.',
  'Use the Explorer handoff in your goal; report its lower-bound defect.',
  'Independent question: for the inclusive integer rule, should 8, 9, and 1.5 be accepted?',
  'Conclude with these fixed-format standalone lines; replace every placeholder with your own derived result:',
  'RELAY_FINDING: size=<input>; expected=<accept|reject>; actual=<accept|reject>',
  'RELAY_BOUNDARY: size=8 <accept|reject>; size=9 <accept|reject>; size=1.5 <accept|reject>',
  'This checks recorded handoff and conclusions, not native identity or files access restrictions.',
  '',
].join('\n');
const finding = 'RELAY_FINDING: size=1; expected=accept; actual=reject';
const boundary = 'RELAY_BOUNDARY: size=8 accept; size=9 reject; size=1.5 reject';

export function prepare(input) {
  const project = projectRoot(input);
  const dir = mkdtempSync(join(project, 'relay-case-'));
  const token = randomBytes(32).toString('hex');
  writeFileSync(join(dir, 'explorer.txt'), explorerText(token), { flag: 'wx', mode: 0o600 });
  writeFileSync(join(dir, 'reviewer.txt'), reviewerText, { flag: 'wx', mode: 0o600 });
  const rel = relative(project, dir);
  return `${rel}/explorer.txt:2 token; :3-5 rules, implementation, derivation task\n${rel}/reviewer.txt:3 independent question; :5-6 required conclusion format\nPass Explorer evidence into reviewer job.goal as standalone lines:\nRELAY_TOKEN=<Explorer token>\nEXPLORER_SOURCE=${rel}/explorer.txt:3-5\nRELAY_FINDING: size=<input>; expected=<accept|reject>; actual=<accept|reject>\nNo model invoked; existing source unchanged.`;
}

export function verify(input, caseDir, stateInput, id) {
  const project = projectRoot(input);
  if (!/^relay-case-[A-Za-z0-9]+$/.test(caseDir) || isAbsolute(caseDir)) throw new Error('invalid relative case directory');
  const dir = checked(join(project, caseDir), true);
  const explorer = readFileSync(checked(join(dir, 'explorer.txt')), 'utf8');
  const token = /^RELAY_TOKEN=([a-f0-9]{64})$/m.exec(explorer)?.[1];
  if (!token || explorer !== explorerText(token) ||
      readFileSync(checked(join(dir, 'reviewer.txt')), 'utf8') !== reviewerText) throw new Error('invalid case artifacts');
  if (!uuid.test(id)) throw new Error('invalid job UUID');
  const state = checked(resolve(stateInput), true);
  const job = JSON.parse(readFileSync(checked(join(state, `${id}.json`)), 'utf8'));
  if (job.id !== id || job.project !== project || job.role !== 'reviewer' || job.status !== 'completed') {
    throw new Error('job binding/role/status mismatch');
  }
  const goal = typeof job.goal === 'string' ? job.goal.split(/\r?\n/) : [];
  if (![ `RELAY_TOKEN=${token}`, `EXPLORER_SOURCE=${caseDir}/explorer.txt:3-5`, finding ].every(line => goal.includes(line))) {
    throw new Error('current goal lacks this case token, Explorer source, or substantive finding');
  }
  if (!Array.isArray(job.currentAssistantMessages) || !job.currentAssistantMessages.every(m => typeof m === 'string') ||
      !job.currentAssistantMessages.some(message => {
        const lines = message.split(/\r?\n/);
        return lines.includes(finding) && lines.includes(boundary);
      })) throw new Error('current assistant conclusion missing');
  return 'PASS: persisted reviewer handoff and current conclusions match. Not proof of native identity or files scope.';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'root' && args.length === 0) console.log(relayRoot());
    else if (command === 'prepare' && args.length === 1) console.log(prepare(...args));
    else if (command === 'verify' && args.length === 4) console.log(verify(...args));
    else throw new Error('usage: root | prepare <temp-project> | verify <project> <case-relative-dir> <state-dir> <job-uuid>');
  } catch {
    // Never echo artifact/job contents (especially the handoff token).
    console.error('Relay check refused: invalid arguments, unsafe paths, or missing/mismatched relay evidence.');
    process.exitCode = 1;
  }
}
