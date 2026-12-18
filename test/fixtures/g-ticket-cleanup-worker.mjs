// Inject faults only into this fixture Worker's own queue; production has no fault hook.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { workerData } from 'node:worker_threads';

const fault = new Int32Array(workerData.fault);
const unlink = fsp.unlink;
fsp.unlink = async (file, ...args) => {
  if (typeof file !== 'string' || path.dirname(file) !== workerData.config.queueDirectory
      || !/^[1-9][0-9]*-[1-9][0-9]*$/.test(path.basename(file))) return unlink(file, ...args);
  Atomics.add(fault, 1, 1);
  const pending = Atomics.add(fault, 2, 1) + 1;
  Atomics.store(fault, 3, Math.max(pending, Atomics.load(fault, 3)));
  try {
    if (Atomics.load(fault, 0) === 1)
      throw Object.assign(new Error('Injected persistent own-ticket EPERM'), { code: 'EPERM' });
    if (Atomics.load(fault, 0) === 3)
      throw Object.assign(new Error('Injected non-retryable own-ticket EIO'), { code: 'EIO' });
    while (Atomics.load(fault, 0) === 2) {
      const waiting = Atomics.waitAsync(fault, 0, 2);
      if (waiting.async) await waiting.value;
    }
    const result = await unlink(file, ...args);
    Atomics.add(fault, 4, 1);
    return result;
  } finally { Atomics.sub(fault, 2, 1); }
};
await import('../../src/sqlite-g/worker.mjs');
