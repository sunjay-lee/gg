import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export const receiptName = '.agent-team-install-receipt.json';
export function rejectSymlinks(path) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw Error(`Refusing symlink: ${current}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
export function layout(workspace) {
  rejectSymlinks(workspace);
  const root = realpathSync(workspace);
  const git = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (git.status !== 0 || realpathSync(git.stdout.trim()) !== root) throw Error('Choose an explicit Git workspace root');
  const name = `agent-team-${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;
  const parent = join(root, '.agents', 'plugins');
  rejectSymlinks(parent);
  const serverKey = `t-${createHash('sha256').update(root).digest('hex').slice(0, 10)}`;
  return { root, name, serverKey, parent, dest: join(parent, name) };
}
export function inventory(root, prefix = '') {
  const result = {};
  for (const name of readdirSync(join(root, prefix)).sort()) {
    const relative = prefix ? `${prefix}/${name}` : name;
    const file = join(root, relative);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) throw Error(`Refusing symlink: ${file}`);
    if (stat.isDirectory()) {
      result[relative + '/'] = `directory:${stat.mode & 0o777}`;
      Object.assign(result, inventory(root, relative));
    } else if (stat.isFile()) {
      if (relative !== receiptName) result[relative] = `${stat.mode & 0o777}:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
    } else throw Error(`Unsupported file: ${file}`);
  }
  return result;
}
