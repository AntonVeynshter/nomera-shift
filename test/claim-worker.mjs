import { openStore } from '../src/store.mjs';

const [dbPath, projectId, taskId, contextJSON, helperJSON] = process.argv.slice(2);
const store = openStore({ dbPath, projectId, ...JSON.parse(helperJSON) });
process.send({ stage: 'ready', pid: process.pid });
process.once('message', () => {
  let response;
  try {
    response = { stage: 'result', ok: true, result: store.claimTask(taskId, {}, JSON.parse(contextJSON)), pid: process.pid };
  } catch (error) {
    response = { stage: 'result', ok: false, code: error.code, message: error.message, pid: process.pid };
  }
  store.close();
  process.send(response, () => process.disconnect());
});
