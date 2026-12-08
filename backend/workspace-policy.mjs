// 宿主选择工作区，模型和面板都不能通过路径参数创建授权。
import { existsSync, lstatSync, realpathSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const within = (path, base) => path === base || path.startsWith(base + sep);
export function workspaceIssue(root, stateDir) {
  try {
    if (typeof root !== 'string' || !isAbsolute(root) || realpathSync(root) !== root) return '需要规范的本地目录，不能通过符号链接授权。';
    const temp = ['/tmp','/var/tmp'].find(p => within(root,p));
    const home = realpathSync(homedir());
    if (root === '/' || within(home,root) || root.split('/').some(part => part.startsWith('.')) ||
        (!temp && ['/etc','/usr','/bin','/lib','/lib64','/boot','/proc','/sys','/dev','/run','/root','/var','/sbin'].some(p=>within(root,p))) ||
        within(root,dirname(stateDir)) || within(dirname(stateDir),root)) return '系统、用户主目录及插件私有目录不能作为团队工作区。';
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 2) ||
        (temp && (root === temp || (stat.mode & 0o077)))) return '工作区须由当前用户拥有；共享临时目录下请使用私有文件夹。';
    if (existsSync(join(root,'HEAD')) && workspaceKind(root) === 'bare') return '裸仓库不能作为团队工作区。';
    return null;
  } catch { return '宿主工作区不存在或不可访问。'; }
}
export function workspaceKind(root) {
  const run = arg => spawnSync('/usr/bin/git',['--no-optional-locks','-c','core.fsmonitor=false','rev-parse',arg],
    {cwd:root,encoding:'utf8',timeout:2000,env:{LC_ALL:'C',PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
  const bare = run('--is-bare-repository');
  if (bare.status === 128 && /^fatal: not a git repository \(or any (?:of the parent directories|parent up to mount point)\b/m.test(bare.stderr)) return 'plain_dir';
  if (bare.status === 0) {
    if (bare.stdout.trim() === 'true') return 'bare';
    const result = run('--show-toplevel');
    if (result.status === 0) return result.stdout.trimEnd() === root ? 'git_root' : 'git_subdir';
  }
  throw Error('无法通过 Git 确认工作区类型，请检查 Git 安装和目录状态。');
}
export function readWorkspacePolicy(directory, fallback) {
  const path=join(directory,'workspace-policy');
  try {
    const stat=lstatSync(path);
    if(!stat.isFile() || stat.uid!==process.getuid() || stat.nlink!==1 || stat.mode&0o077 || stat.size>64) throw Error('Invalid workspace policy');
    const value=readFileSync(path,'utf8').trim();
    if(!['allowlist','current'].includes(value)) throw Error('Invalid workspace policy');
    return value;
  } catch(error) {if(error.code==='ENOENT')return fallback;throw error;}
}

export function workspaceCapabilities(root) {
  const kind = workspaceKind(root);
  return {kind, investigation:true, createOutputs:true, replaceExisting:kind === 'plain_dir' ? 'explicit_per_file' : false,
    execute:'workspace_offline_python3',additionalRuntimes:['node','sh'], candidateFlow:kind === 'git_root'};
}
