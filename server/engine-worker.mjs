import { parentPort, workerData } from 'node:worker_threads';
import { createEngine } from './index.mjs';

const engine = createEngine({ ...workerData, publishAudit: message => parentPort.postMessage(message) });
parentPort.on('message', async ({id, type, data}) => {
  try {
    if (type === 'event') return engine.event(...data);
    if (type === 'close') await engine.close();
    const value = type === 'command' ? await engine.command(data)
      : type === 'state' ? engine.state() : undefined;
    parentPort.postMessage({id, value});
  } catch (error) {
    parentPort.postMessage({id, error:error.message});
  }
});
