import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { startLocalService } from '../../backend/local-service.mjs';

const [project, stateDir, calls] = process.argv.slice(2);
const service = await startLocalService({
  project, stateDir,
  onDiagnostic: event => process.send({ diagnostic: event }),
  executor: async ({ candidate, signal, task }) => {
    await appendFile(calls, 'execution\n');
    if (task.goal === 'fail') throw new Error('secret/internal/path');
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 350);
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    if (!signal.aborted) await writeFile(path.join(candidate.path, 'file.txt'), 'background\n');
  },
});
process.send({ socketPath: service.socketPath });
process.on('message', async message => {
  if (message === 'close') {
    try { await service.close(); process.exit(0); }
    catch (error) { console.error(error); process.exit(1); }
  }
});
