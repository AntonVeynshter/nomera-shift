import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { readDetailPage } from '../../../src/format.mjs';
import { cleanupDetails, DETAIL_LIFETIME_MS, MAX_DETAIL_BYTES } from '../../../src/detail-retention.mjs';

// With a large backlog the first detail
// write timed out and every CLI write (a new process) inventoried the whole
// directory. Acceptance: >=100k expired files, an ordinary operation with the
// default 30 s budget succeeds, later writes in new processes list nothing,
// and bounded cleanup converges. The backlog here stays under the 256 MiB
// limit: removing a larger one is physical unlink work (measured about 3k
// files/s on Windows) and belongs to migration before writers resume.
const PAYLOADS = Number(process.env.NOMERA_SHIFT_DETAIL_BACKLOG_PAYLOADS ?? 100_000);
const LEGACY = Number(process.env.NOMERA_SHIFT_DETAIL_BACKLOG_LEGACY ?? 20_000);

function treeBytes(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(file).reduce((sum, name) => sum + treeBytes(path.join(file, name)), 0);
}

function writeInNewProcess(root, value) {
  const moduleUrl = new URL('../../../src/format.mjs', import.meta.url).href;
  const program = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { performance } from 'node:perf_hooks';
    const [url, root, json] = process.argv.slice(1);
    const counts = { readdir: 0, opendir: 0 };
    const readdir = fs.readdirSync, opendir = fs.opendirSync;
    fs.readdirSync = (...args) => { counts.readdir++; return readdir(...args); };
    fs.opendirSync = (...args) => { counts.opendir++; return opendir(...args); };
    const { detailWriter } = await import(url);
    const started = performance.now();
    const ref = detailWriter({ root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'backlog' })(JSON.parse(json));
    console.log(JSON.stringify({ ref, elapsedMs: performance.now() - started, ...counts }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', program, moduleUrl, root, JSON.stringify(value)],
    { encoding: 'utf8', timeout: 120000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split('\n').at(-1));
}

test('M13 detail retention: 100k expired files, ordinary writes and bounded cleanup', { timeout: 1800000 }, t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-detail-backlog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift'), directory = path.join(privateRoot, 'details');
  const legacy = path.join(privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(legacy, { recursive: true });
  const profile = { root, privateRoot, projectId: 'backlog' };
  const expiredAt = new Date(Date.now() - DETAIL_LIFETIME_MS - 120_000), body = Buffer.alloc(2048, 120);
  let started = performance.now();
  for (let n = 0; n < PAYLOADS; n++) {
    const file = path.join(directory, randomUUID() + '.json');
    fs.writeFileSync(file, body);
    fs.utimesSync(file, expiredAt, expiredAt);
  }
  for (let n = 0; n < LEGACY; n++) {
    const file = path.join(legacy, 'detail-' + n.toString(16).padStart(64, '0') + '.json');
    fs.writeFileSync(file, JSON.stringify({ detailId: randomUUID() }));
    fs.utimesSync(file, expiredAt, expiredAt);
  }
  const setupMs = performance.now() - started, backlogBytes = treeBytes(privateRoot);
  assert.ok(backlogBytes < MAX_DETAIL_BYTES);

  // First ordinary operation: no ledger yet, one inventory, default budget.
  const first = writeInNewProcess(root, { first: true });
  assert.ok(first.elapsedMs < 30000);
  // Ordinary writes after it: each a new process, no directory listing.
  const later = [];
  for (let n = 0; n < 5; n++) later.push(writeInNewProcess(root, { later: n }));
  for (const item of later) assert.equal(item.readdir + item.opendir, 0);
  assert.deepEqual(JSON.parse(readDetailPage(profile, later.at(-1).ref).chunk), { later: 4 });

  // M01 maintenance batch: 128 per call.
  const calls = [];
  for (let n = 0; n < 20; n++) {
    started = performance.now();
    const result = cleanupDetails(profile, { batchSize: 128 });
    calls.push(performance.now() - started);
    assert.equal(result.removed, 128);
    assert.equal(result.hasMore, true);
  }
  // Drain the rest with the largest permitted batch.
  started = performance.now();
  let drainCalls = 0, result;
  do { result = cleanupDetails(profile, { batchSize: 1024 }); drainCalls++; }
  while (result.hasMore && result.removed > 0 && drainCalls < 1000);
  const drainMs = performance.now() - started;
  assert.equal(result.hasMore, false);
  assert.equal(fs.readdirSync(directory).length, 6, 'Only the six fresh details remain.');
  assert.deepEqual(fs.readdirSync(legacy), []);
  assert.equal(result.remainingBytes, treeBytes(privateRoot));
  for (const item of [first, ...later]) assert.equal(readDetailPage(profile, item.ref).offset, 0);
  calls.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ platform: process.platform, payloads: PAYLOADS, legacy: LEGACY,
    setupMs: Math.round(setupMs), backlogBytes, firstWriteMs: Math.round(first.elapsedMs),
    laterWriteMs: later.map(item => Math.round(item.elapsedMs)),
    cleanup128MedianMs: Math.round(calls[10]), cleanup128MaxMs: Math.round(calls.at(-1)),
    drainCalls, drainMs: Math.round(drainMs) }));
});
