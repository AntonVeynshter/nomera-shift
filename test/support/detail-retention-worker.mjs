import fs from 'node:fs';
import path from 'node:path';
import { detailWriter, readDetailPage } from '../../src/format.mjs';
import { cleanupDetails } from '../../src/detail-retention.mjs';
const [mode, root] = process.argv.slice(2);
const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'retention-concurrent' };
process.send({ ready: true });
process.once('message', () => {
  let published = 0, read = 0, expired = 0, cleaned = 0;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    for (let i = 0; i < 40; i++) {
      if (mode.startsWith('writer')) {
        detailWriter(profile)({ mode, i, text: 'Ħ'.repeat(350) });
        published++;
      } else if (mode === 'cleanup') {
        cleaned += cleanupDetails(profile, { batchSize: 2 }).removed;
      } else {
        const names = fs.readdirSync(path.join(profile.privateRoot, 'details'));
        for (const name of names.filter(name => /^[0-9a-f-]{36}\.json$/.test(name))) {
          try { readDetailPage(profile, 'details:' + name.slice(0, -5)); read++; }
          catch (error) { if (error.code !== 'DETAIL_EXPIRED') throw error; expired++; }
        }
      }
      Atomics.wait(wait, 0, 0, 2);
    }
    process.send({ published, read, expired, cleaned });
  } catch (error) {
    process.send({ error: { code: error.code, message: error.message, stack: error.stack } });
    process.exitCode = 1;
  } finally { process.disconnect(); }
});
