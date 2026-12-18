import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { detailWriter, readDetailPage } from '../../../src/format.mjs';
import { cleanupDetails, MAX_DETAIL_BYTES } from '../../../src/detail-retention.mjs';

function treeBytes(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(file).reduce((sum, name) => sum + treeBytes(path.join(file, name)), 0);
}

test('M13 retains 10000 distinct complete temporary responses within the project quota',
  { timeout: 900000 }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-details-measurement-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const privateRoot = path.join(root, '.nomera-shift'), profile = { root, privateRoot, projectId: 'detail-measurement' };
    const writer = detailWriter(profile), references = [], latencies = [];
    const beforeBytes = treeBytes(privateRoot), started = performance.now();
    for (let sequence = 0; sequence < 10000; sequence++) {
      const before = performance.now();
      references.push(writer({ sequence, text: 'complete detail ' + sequence }));
      latencies.push(performance.now() - before);
      if ((sequence + 1) % 1000 === 0)
        console.log(JSON.stringify({ published: sequence + 1, elapsedMs: performance.now() - started }));
    }
    const publishElapsedMs = performance.now() - started;
    assert.equal(new Set(references).size, 10000);
    const directory = path.join(privateRoot, 'details'), names = fs.readdirSync(directory);
    const payloadBytes = treeBytes(directory), retainedBytes = treeBytes(privateRoot);
    const metadataBytes = retainedBytes - payloadBytes;
    assert.equal(names.length, 10000);
    assert.ok(retainedBytes <= MAX_DETAIL_BYTES);
    const readbackStarted = performance.now();
    for (let sequence = 0; sequence < references.length; sequence++)
      assert.equal(JSON.parse(readDetailPage(profile, references[sequence]).chunk).sequence, sequence);
    const readbackElapsedMs = performance.now() - readbackStarted;
    const cleanupStarted = performance.now(), cleanup = cleanupDetails(profile);
    const cleanupElapsedMs = performance.now() - cleanupStarted, afterCleanupBytes = treeBytes(privateRoot);
    assert.equal(cleanup.removed, 0);
    assert.equal(cleanup.hasMore, false);
    assert.ok(afterCleanupBytes <= MAX_DETAIL_BYTES);
    latencies.sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ responses: references.length, beforeBytes, payloadBytes,
      metadataBytes, retainedBytes, afterCleanupBytes, publishElapsedMs, readbackElapsedMs,
      cleanupElapsedMs, removed: cleanup.removed, elapsedMs: performance.now() - started,
      writerP50Ms: latencies[4999], writerP95Ms: latencies[9499], writerMaxMs: latencies.at(-1) }));
  });
