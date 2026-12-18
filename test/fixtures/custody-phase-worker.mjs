// Owned qualification fixture. It creates a real closed file at a selected
// custody boundary; it does not inject a failure hook into product code.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parentPort, workerData, threadId } from 'node:worker_threads';
import { beginTicketCustody, sealTicketCustody, beginTicketRemoval } from '../../src/sqlite-g/ticket-custody.mjs';

const { directory, capsule, expected, mode } = workerData;
if (!['partial', 'unlink-intent'].includes(mode) || expected.pid !== process.pid)
  throw new Error('Invalid owned phase fixture');
const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].map(String).join(':');
await fsp.mkdir(directory, { recursive: true });
const directoryIdentity = identity(await fsp.lstat(directory, { bigint: true }));
beginTicketCustody(capsule);
const name = '1-' + process.pid;
const text = JSON.stringify({ protocol: 'shift-d-ticket/1', sequence: '1', pid: process.pid,
  generation: expected.generation, operation: expected.operation, owner: expected.owner,
  deadlineNs: String(expected.deadlineNs) }) + '\n';
const handle = await fsp.open(path.join(directory, name), 'wx', 0o600);
let fileIdentity;
try {
  fileIdentity = identity(await handle.stat({ bigint: true }));
  await handle.writeFile(mode === 'partial' ? text.slice(0, 9) : text, 'utf8');
} finally {
  await handle.close();
}
if (mode === 'unlink-intent') {
  sealTicketCustody(capsule, { name, directoryIdentity, fileIdentity, text });
  beginTicketRemoval(capsule);
  // Stop at the real published-intent boundary before any unlink invocation.
  // This fixture does not claim a native filesystem syscall is in flight.
}
parentPort.on('message', () => {}); // Keep this owned Worker alive for actual termination.
parentPort.postMessage({ type: 'ready', mode, name, pid: process.pid, threadId,
  fileHandleCloseReturned: true, unlinkInvoked: false });
