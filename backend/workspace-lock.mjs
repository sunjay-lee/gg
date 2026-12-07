// 在目录 inode 上加锁。同级任务共享祖先锁，父子目录的写操作互斥。
import { constants, openSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

export async function withWorkspaceLock(root, action) {
  const chain = [root], locks = [];
  while (dirname(chain[0]) !== chain[0]) chain.unshift(dirname(chain[0]));
  try {
    for (const path of chain) {
      const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
      locks.push(fd);
      const lock = spawnSync('/usr/bin/flock', ['--nonblock', path === root ? '--exclusive' : '--shared', '3'],
        {stdio:['ignore','ignore','ignore',fd]});
      if (lock.status !== 0) throw Error('workspace_busy');
    }
    return await action();
  } finally { for (const fd of locks.reverse()) closeSync(fd); }
}
