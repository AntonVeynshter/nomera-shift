// Test-only faults of one real own-ticket unlink in the notification Worker.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isMainThread, workerData } from 'node:worker_threads';

const directory = process.env.NOMERA_SHIFT_LATE_SETTLEMENT_QUEUE;
const gate = process.env.NOMERA_SHIFT_LATE_SETTLEMENT_GATE;
if (!isMainThread && gate && directory && workerData?.config?.queueDirectory === directory) {
  const unlink = fsp.unlink;
  const persistent = process.env.NOMERA_SHIFT_LATE_SETTLEMENT_FAULT === 'eperm';
  let delayed = false, target = null, attempts = 0, pending = 0, maxPending = 0;
  fsp.unlink = async function (file) {
    if (!delayed && path.dirname(String(file)) === directory
        && /^[0-9]+-[0-9]+$/.test(path.basename(String(file)))
        && fs.existsSync(gate + '.arm') && (target === null || target === String(file))) {
      if (target === null) {
        target = String(file);
        fs.writeFileSync(gate + '.started', JSON.stringify({
          file: target, pid: process.pid, beganNs: process.hrtime.bigint().toString(),
        }));
      }
      attempts++; pending++; maxPending = Math.max(maxPending, pending);
      try {
        if (persistent && !fs.existsSync(gate + '.allow')) {
          fs.appendFileSync(gate + '.eperm', JSON.stringify({
            atNs: process.hrtime.bigint().toString(), attempt: attempts,
          }) + '\n');
          throw Object.assign(new Error('Injected persistent own-ticket EPERM'), { code: 'EPERM' });
        }
        if (!persistent) {
          delayed = true;
          const stop = Date.now() + 5000;
          while (!fs.existsSync(gate + '.allow')) {
            if (Date.now() >= stop) throw new Error('Owned unlink gate was not released');
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        const result = await unlink.call(this, file);
        delayed = true;
        fs.writeFileSync(gate + '.completed', JSON.stringify({
          file: target, attempts, maxPending, completedNs: process.hrtime.bigint().toString(),
        }));
        return result;
      } finally { pending--; }
    }
    return unlink.call(this, file);
  };
}
