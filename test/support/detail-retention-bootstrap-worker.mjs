import fs from 'node:fs';
import path from 'node:path';
import { detailWriter } from '../../src/format.mjs';
import { createExecutionContext } from '../../src/execution-context.mjs';

const [mode, root, signals] = process.argv.slice(2);
const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'bootstrap-race' };
const pause = (ready, proceed) => {
  fs.writeFileSync(path.join(signals, ready), String(process.pid));
  const end = Date.now() + 15000, wait = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(path.join(signals, proceed))) {
    if (Date.now() >= end) throw new Error('Bootstrap fixture barrier expired');
    Atomics.wait(wait, 0, 0, 2);
  }
};
if (mode === 'observer') {
  const lstat = fs.lstatSync;
  let observed = false;
  fs.lstatSync = function(file, options) {
    try { return lstat.call(this, file, options); }
    catch (error) {
      if (!observed && options === undefined && error.code === 'ENOENT'
        && path.resolve(String(file)) === path.join(profile.privateRoot, 'details-retention.sqlite')) {
        observed = true;
        pause('observed', 'continue-observer');
      }
      throw error;
    }
  };
} else {
  const rename = fs.renameSync;
  fs.renameSync = function(from, to) {
    if (path.dirname(to) === path.join(profile.privateRoot, 'details') && to.endsWith('.json'))
      pause('temporary-written', 'continue-publisher');
    return rename.call(this, from, to);
  };
}
try {
  const operationContext = createExecutionContext({ deadlineMs: mode === 'observer' ? 5000 : 20000 });
  const ref = detailWriter(profile, { operationContext })({ text: 'x'.repeat(mode === 'observer' ? 3500 : 2000) });
  process.stdout.write(JSON.stringify({ ok: true, ref }) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error.code, message: error.message }) + '\n');
}
