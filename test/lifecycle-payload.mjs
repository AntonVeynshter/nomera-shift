// Independent test payload. It does not import Shift or read a run receipt.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const [root, delayText, releaseFile] = process.argv.slice(2);
const delayMs = Number(delayText);
if (!root || !Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 20000) {
  process.exitCode = 64;
} else {
  const invocationId = randomUUID();
  const counterDir = path.join(root, 'independent-counter');
  fs.mkdirSync(counterDir, { recursive: true });
  const counterFile = path.join(counterDir, `${invocationId}.jsonl`);
  const entry = {
    event: 'entry', invocationId, processId: process.pid,
    parentProcessId: process.ppid, at: new Date().toISOString(),
  };
  function writeEvent(value, flags) {
    const fd = fs.openSync(counterFile, flags, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  // Every actual payload entry is counted, including a duplicate rejected below.
  writeEvent(entry, 'wx');
  let exitCode = 0;
  let reason = null;
  let resultSha256 = null;
  try {
    const lock = fs.openSync(path.join(root, 'payload-output.lock'), 'wx', 0o600);
    fs.closeSync(lock);
    if (releaseFile) {
      // The lost-ACK fixture holds this independent payload through successor lookup/retry.
      const deadline = Date.now() + 45000;
      while (!fs.existsSync(releaseFile)) {
        if (Date.now() >= deadline) throw Object.assign(new Error('Test payload release timed out.'), { code: 'TEST_RELEASE_TIMEOUT' });
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } else {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const result = Buffer.from('{"schemaVersion":1,"answer":"lifecycle fixture"}\n');
    resultSha256 = createHash('sha256').update(result).digest('hex');
    fs.writeFileSync(path.join(root, 'digest.txt'), resultSha256 + '\n', { flag: 'wx' });
    fs.writeFileSync(path.join(root, 'result.json'), result, { flag: 'wx' });
  } catch (error) {
    exitCode = 27;
    reason = typeof error.code === 'string' ? error.code : 'PAYLOAD_FAILURE';
  }
  writeEvent({
    event: 'exit', invocationId, processId: process.pid,
    parentProcessId: process.ppid, at: new Date().toISOString(),
    exitCode, reason, resultSha256,
  }, 'a');
  process.exitCode = exitCode;
}
