import { createInterface } from 'node:readline';
const send = m => console.log(JSON.stringify(m));
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'config/read') send({ id: m.id, result: { config: {} } });
  if (m.method === 'thread/start') send({ id: m.id, result: { thread: { id: 'synthetic-thread' } } });
  if (m.method === 'turn/start') {
    send({ id: m.id, result: {} });
    setTimeout(() => send({ method: 'turn/completed', params: { turn: { status: 'completed' } } }), 500);
  }
});
