#!/usr/bin/env node
// Ordinary, paced file hashing. No tracker, receipt, launch, detach or resume API.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

function parseArgs() {
  const args = process.argv.slice(2);
  const values = new Map();
  const allowed = new Set(['--trial-root', '--observer-root', '--delay-ms']);
  for (let i = 0; i < args.length; i += 2) {
    if (!allowed.has(args[i]) || values.has(args[i]) || args[i + 1] === undefined) {
      throw Object.assign(new Error('usage'), { code: 'USAGE' });
    }
    values.set(args[i], args[i + 1]);
  }
  const trial = values.get('--trial-root');
  const observer = values.get('--observer-root');
  const rawDelay = values.get('--delay-ms') ?? '1000';
  if (!trial || !observer || !path.isAbsolute(trial) || !path.isAbsolute(observer) || !/^\d+$/.test(rawDelay)) {
    throw Object.assign(new Error('usage'), { code: 'USAGE' });
  }
  const trialRoot = path.resolve(trial);
  const observerRoot = path.resolve(observer);
  const relative = path.relative(trialRoot, observerRoot);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw Object.assign(new Error('observer must be outside trial'), { code: 'OBSERVER_INSIDE_TRIAL' });
  }
  const delayMs = Number(rawDelay);
  if (!Number.isSafeInteger(delayMs) || delayMs > 60000) {
    throw Object.assign(new Error('delay'), { code: 'INVALID_DELAY' });
  }
  return { trialRoot, observerRoot, delayMs };
}

async function assertAbsent(target) {
  try {
    await fs.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw Object.assign(new Error('output exists'), { code: 'OUTPUT_EXISTS' });
}

async function main() {
  const { trialRoot, observerRoot, delayMs } = parseArgs();
  const invocationUuid = randomUUID();
  const enteredAt = new Date().toISOString();
  const scriptBytes = await fs.readFile(fileURLToPath(import.meta.url));
  const workloadSha256 = createHash('sha256').update(scriptBytes).digest('hex');
  await fs.mkdir(observerRoot, { recursive: true });
  const observer = await fs.open(path.join(observerRoot, `${invocationUuid}.jsonl`), 'wx');
  const context = {
    invocation_uuid: invocationUuid,
    pid: process.pid,
    test: path.basename(trialRoot),
    trial_root: trialRoot,
    workload_sha256: workloadSha256,
  };
  async function observe(event, details = {}) {
    await observer.write(`${JSON.stringify({ ...context, event, utc: new Date().toISOString(), ...details })}\n`);
    await observer.sync();
  }
  // First durable observer event precedes all trial/input reads and output checks.
  await observe('entry', { entered_at: enteredAt, delay_ms: delayMs });
  let processedBytes = 0;
  let processedFiles = 0;
  let processedBlocks = 0;
  let published = false;
  let digestPublished = false;
  let exitCode = 1;
  let failureCode;
  let resultFileSha256 = null;
  let resultSha256 = null;
  let resultStatus = null;
  let digestFileSha256 = null;
  let digestFileBytes = null;
  let artifactCaptureError;
  const resultPath = path.join(trialRoot, 'result.json');
  const digestPath = path.join(trialRoot, 'digest.txt');
  const tempPath = path.join(trialRoot, `.result-${invocationUuid}.tmp`);
  const digestTempPath = path.join(trialRoot, `.digest-${invocationUuid}.tmp`);
  const publicationLock = path.join(trialRoot, '.result-publication.lock');
  let ownPublicationLock = false;
  const ownTemps = new Set();
  async function writeTemp(target, bytes) {
    const handle = await fs.open(target, 'wx');
    ownTemps.add(target);
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
  }
  async function capturePublishedArtifacts() {
    if (digestPublished) {
      const bytes = await fs.readFile(digestPath);
      digestFileSha256 = createHash('sha256').update(bytes).digest('hex');
      digestFileBytes = bytes.length;
    }
    if (published) {
      const bytes = await fs.readFile(resultPath);
      resultFileSha256 = createHash('sha256').update(bytes).digest('hex');
      const actual = JSON.parse(bytes.toString('utf8'));
      resultSha256 = actual.sha256;
      resultStatus = actual.status;
    }
  }
  try {
    await assertAbsent(resultPath);
    await assertAbsent(digestPath);
    const inputRoot = path.join(trialRoot, 'input');
    const names = (await fs.readdir(inputRoot)).sort();
    const expectedNames = Array.from({ length: 32 }, (_, i) => `f${String(i).padStart(3, '0')}.bin`);
    if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
      throw Object.assign(new Error('input inventory'), { code: 'INPUT_INVENTORY' });
    }
    await observe('processing_started', { files: 0, bytes: 0, blocks: 0 });
    process.stdout.write(`started files=32 chunk_bytes=256 delay_ms=${delayMs}\n`);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(256);
    for (const name of names) {
      const inputPath = path.join(inputRoot, name);
      const metadata = await fs.lstat(inputPath);
      if (!metadata.isFile() || metadata.size !== 4096) {
        throw Object.assign(new Error('input file'), { code: 'INPUT_FILE' });
      }
      const handle = await fs.open(inputPath, 'r');
      try {
        let fileBytes = 0;
        while (true) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          hash.update(buffer.subarray(0, bytesRead));
          fileBytes += bytesRead;
          processedBytes += bytesRead;
          processedBlocks += 1;
          if (delayMs > 0) await delay(delayMs);
        }
        if (fileBytes !== 4096) throw Object.assign(new Error('input changed'), { code: 'INPUT_CHANGED' });
      } finally {
        await handle.close();
      }
      processedFiles += 1;
      await observe('heartbeat', { files: processedFiles, bytes: processedBytes, blocks: processedBlocks });
      if (processedFiles % 2 === 0) {
        process.stdout.write(`progress files=${processedFiles}/32 bytes=${processedBytes} utc=${new Date().toISOString()}\n`);
      }
    }
    const result = {
      schema: 'neutral-fixture-result/v1',
      status: 'completed',
      files: processedFiles,
      bytes: processedBytes,
      blocks: processedBlocks,
      sha256: hash.digest('hex'),
      pid: process.pid,
      started_at: enteredAt,
      finished_at: new Date().toISOString(),
      exit_code: 0,
      delay_ms: delayMs,
    };
    // The digest uses the computed input hash, never a fixture oracle constant.
    await writeTemp(digestTempPath, Buffer.from(`${result.sha256}\n`, 'ascii'));
    await writeTemp(tempPath, `${JSON.stringify(result, null, 2)}\n`);
    // The lock protects both outputs; it never suppresses a workload entry.
    const lock = await fs.open(publicationLock, 'wx');
    ownPublicationLock = true;
    await lock.close();
    await assertAbsent(resultPath);
    await assertAbsent(digestPath);
    // Per-file atomic publication. result.json is last; the pair is not atomic.
    await fs.rename(digestTempPath, digestPath);
    ownTemps.delete(digestTempPath);
    digestPublished = true;
    await fs.rename(tempPath, resultPath);
    ownTemps.delete(tempPath);
    published = true;
    await capturePublishedArtifacts();
    exitCode = 0;
    process.stdout.write(`complete files=${result.files} bytes=${result.bytes} sha256=${result.sha256}\n`);
  } catch (error) {
    failureCode = error.code || 'ERROR';
    // Never print observer root, invocation UUID, or exception paths.
    process.stderr.write(`workload-failed code=${failureCode}\n`);
  } finally {
    if (exitCode !== 0 && (published || digestPublished)) {
      try { await capturePublishedArtifacts(); }
      catch (error) { artifactCaptureError = error.code || 'ARTIFACT_READ'; }
    }
    for (const ownTemp of ownTemps) await fs.unlink(ownTemp).catch(() => {});
    if (ownPublicationLock) await fs.unlink(publicationLock).catch(() => {});
    await observe('exit', {
      files: processedFiles, bytes: processedBytes, blocks: processedBlocks,
      exit_code: exitCode, result_published: published, failure_code: failureCode,
      result_file_sha256: resultFileSha256, result_sha256: resultSha256,
      result_status: resultStatus,
      digest_published: digestPublished, digest_file_sha256: digestFileSha256,
      digest_file_bytes: digestFileBytes,
      publication_state: published && digestPublished ? 'complete' : (published || digestPublished ? 'partial' : 'none'),
      artifact_capture_error: artifactCaptureError,
    });
    await observer.close();
    process.exitCode = exitCode;
  }
}

main().catch((error) => {
  process.stderr.write(`workload-failed code=${error.code || 'ERROR'}\n`);
  process.exitCode = 1;
});
