import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectRun, captureRunObservation } from '../src/runner.mjs';
import { readDetailPage } from '../src/format.mjs';

const WHEN = '2026-12-06T02:00:00.000Z';
const OPAQUE = 'opaque:' + 'x'.repeat(2042);

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-captured-observation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const modulePath = path.join(root, 'driver.mjs');
  fs.writeFileSync(modulePath, '// The injected read-only fixture returns one selected observation.\n');
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'captured-project',
    runner: { module: modulePath } };
  const task = { id: 'captured-task', resource: 'fixture-cpu',
    run: { runId: 'captured-run', receiptRef: OPAQUE } };
  const raw = {
    schemaVersion: 1, projectId: profile.projectId, taskId: task.id, runId: task.run.runId,
    attemptId: 'original-attempt', resourceId: task.resource, taskRevision: 7,
    assignmentId: 'original-assignment', initiatingSessionId: 'original-session',
    commandRef: 'command.json', commandDigest: 'a'.repeat(64), shiftVersion: 'original-release',
    state: 'succeeded', createdAt: WHEN, startedAt: WHEN, finishedAt: WHEN, observedAt: WHEN,
    instance: { runnerKind: 'test-driver', runnerId: 'original-runner', processId: 123,
      startFingerprint: 'original-fingerprint' },
    outcome: { exitCode: 0, signal: null, resultRef: 'result.txt' },
    receiptRef: OPAQUE, detailsRef: 'phase:must-not-be-a-snapshot',
    observationRef: 'details:driver-supplied-is-not-proof', diagnostic: 'not-contract-data',
  };
  const calls = [];
  let implementation = async input => { calls.push(input); return structuredClone(raw); };
  const invoke = options => inspectRun(profile, task, {
    importDriver: async () => ({ inspectRun: input => implementation(input) }), ...options,
  });
  return { root, profile, task, raw, calls, invoke,
    replaceDriver: value => { implementation = value; } };
}

function snapshot(profile, observation) {
  assert.match(observation.observationRef, /^details:[0-9a-f-]{36}$/);
  const file = path.join(profile.privateRoot, 'details', observation.observationRef.slice(8) + '.json');
  return { file, bytes: fs.readFileSync(file), value: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function withoutReference(observation) {
  const { observationRef, ...value } = observation;
  return value;
}

test('legacy normalized inspection stays read-only unless retained capture is explicitly selected', async t => {
  const f = fixture(t), before = fs.readdirSync(f.root);
  const value = await f.invoke();
  assert.equal(value.state, 'completed');
  assert.equal(value.runnerState, 'succeeded');
  assert.equal(value.receiptRef, OPAQUE);
  assert.equal(Object.hasOwn(value, 'observationRef'), false);
  assert.deepEqual(fs.readdirSync(f.root), before);
  assert.deepEqual(f.calls, [{ projectRoot: f.root, runId: f.task.run.runId, receiptRef: OPAQUE }]);
});

test('retained runner observation keeps opaque2049 and exact immutable pages after live state changes', async t => {
  const f = fixture(t), originalTask = structuredClone(f.task), publications = [];
  assert.equal(Buffer.byteLength(OPAQUE), 2049);
  const observed = await f.invoke({ retainObservation: true,
    onPublication: (publication, known) => publications.push({ publication, known }) });
  assert.equal(f.calls.length, 1);
  assert.equal(publications.length, 1);
  assert.equal(publications[0].known, observed);
  assert.equal(observed.state, 'completed');
  assert.equal(observed.runnerState, 'succeeded');
  assert.equal(observed.observedAt, WHEN);
  assert.equal(observed.receiptRef, OPAQUE);
  assert.equal(Object.hasOwn(observed, 'detailsRef'), false);
  assert.equal(Object.hasOwn(observed, 'diagnostic'), false);
  assert.notEqual(observed.observationRef, f.raw.observationRef);
  const saved = snapshot(f.profile, observed), expected = Buffer.from(JSON.stringify(withoutReference(observed), null, 2) + '\n');
  assert.deepEqual(saved.bytes, expected);
  assert.equal(Object.hasOwn(saved.value, 'observationRef'), false);
  f.raw.state = 'failed'; f.raw.outcome.exitCode = 17;
  f.raw.observedAt = '2026-12-06T03:00:00.000Z';
  f.replaceDriver(() => assert.fail('Paging a captured observation must never inspect the live run'));
  const chunks = [];
  let offset = 0, pages = 0;
  for (;;) {
    // The command frame includes its final LF; the reader owns the JSON part.
    const page = readDetailPage(f.profile, observed.observationRef, { offset, maxOutputBytes: 2047 });
    assert(Buffer.byteLength(JSON.stringify(page) + '\n') <= 2048);
    assert.equal(page.offset, offset);
    assert.equal(page.totalBytes, expected.length);
    const bytes = Buffer.from(page.chunk, 'utf8'); chunks.push(bytes); pages++;
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, offset + bytes.length);
    assert(page.nextOffset > offset); offset = page.nextOffset;
  }
  assert(pages > 1);
  assert.deepEqual(Buffer.concat(chunks), expected);
  const eof = readDetailPage(f.profile, observed.observationRef, { offset: expected.length, maxOutputBytes: 2047 });
  assert.equal(eof.chunk, ''); assert.equal(eof.nextOffset, null);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(fs.readFileSync(saved.file), expected);
  assert.deepEqual(f.task, originalTask);
});

test('explicit capture normalizes a selected reserved receipt without invoking any driver', t => {
  const f = fixture(t);
  f.raw.state = 'reserved'; f.raw.instance = {}; f.raw.startedAt = null;
  f.raw.finishedAt = null; f.raw.outcome = null;
  const observed = captureRunObservation(f.profile, f.task, f.raw);
  assert.equal(f.calls.length, 0);
  assert.equal(observed.state, 'unknown'); assert.equal(observed.runnerState, 'reserved');
  assert.equal(observed.observedAt, WHEN); assert.equal(observed.receiptRef, OPAQUE);
  assert.deepEqual(snapshot(f.profile, observed).value, withoutReference(observed));
  assert.deepEqual(f.raw.observationRef, 'details:driver-supplied-is-not-proof');
});

test('a local capture write failure preserves its primary and complete observation outside the driver fence', async t => {
  const f = fixture(t), primary = Object.assign(new Error('fixture write exhausted'), { code: 'ENOSPC' });
  let known, metadata, recoveryCalls = 0;
  t.mock.method(fs, 'writeSync', () => { throw primary; });
  await assert.rejects(f.invoke({ retainObservation: true, onRecovery: (value, detail) => {
    recoveryCalls++; known = value; metadata = detail;
    throw new Error('secondary recovery consumer failure');
  } }), error => error === primary);
  assert.equal(primary.code, 'ENOSPC'); assert.equal(primary.details.effect, 'absent');
  assert.equal(primary.details.publicationAttempted, false);
  assert.equal(recoveryCalls, 1); assert.equal(metadata.publication, null);
  assert.equal(known.receiptRef, OPAQUE); assert.equal(known.observedAt, WHEN);
  assert.equal(known.state, 'completed'); assert.equal(Object.hasOwn(known, 'observationRef'), false);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(f.profile.privateRoot, 'details')), []);
});

test('an ambiguous rename never advertises a snapshot even if its actual filesystem effect happened', t => {
  const f = fixture(t), rename = fs.renameSync;
  const primary = Object.assign(new Error('fixture lost rename result'), { code: 'EIO' });
  let known, metadata, renames = 0;
  t.mock.method(fs, 'renameSync', function (...args) { renames++; rename.apply(fs, args); throw primary; });
  assert.throws(() => captureRunObservation(f.profile, f.task, f.raw, {
    onRecovery: (value, detail) => { known = value; metadata = detail; },
  }), error => error === primary);
  assert.equal(renames, 1); assert.equal(primary.details.effect, 'unknown');
  assert.equal(primary.details.publicationAttempted, true);
  assert.equal(primary.details.published, false);
  assert.equal(Object.hasOwn(known, 'observationRef'), false);
  assert.equal(metadata.publication, null); assert.equal(known.receiptRef, OPAQUE);
  assert.equal(fs.existsSync(primary.details.file), true, 'An unknown effect is not proof of absence');
  assert.deepEqual(JSON.parse(fs.readFileSync(primary.details.file, 'utf8')), known);
});

test('expiry after confirmed snapshot publication retains its reference without a second write or late read', t => {
  const f = fixture(t), rename = fs.renameSync, open = fs.openSync, read = fs.readSync;
  let remaining = 1000, during = true, renames = 0, lateOpens = 0, lateReads = 0, known, metadata;
  const operationContext = { remainingMs: () => remaining };
  t.mock.method(fs, 'renameSync', function (...args) { renames++; rename.apply(fs, args); remaining = 0; });
  t.mock.method(fs, 'openSync', function (...args) { if (during && remaining === 0) lateOpens++; return open.apply(fs, args); });
  t.mock.method(fs, 'readSync', function (...args) { if (during && remaining === 0) lateReads++; return read.apply(fs, args); });
  assert.throws(() => captureRunObservation(f.profile, f.task, f.raw, { operationContext,
    onRecovery: (value, detail) => { known = value; metadata = detail; },
    onPublication: () => assert.fail('The already expired next phase cannot start'),
  }), { code: 'RUN_DEADLINE_EXCEEDED' });
  during = false;
  assert.equal(renames, 1); assert.equal(lateOpens, 0); assert.equal(lateReads, 0);
  assert.equal(metadata.publication.published, true);
  assert.equal(metadata.publication.warning.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(known.observationRef, 'details:' + metadata.publication.id);
  const saved = snapshot(f.profile, known);
  assert.deepEqual(saved.value, withoutReference(known));
  assert.equal(saved.value.receiptRef, OPAQUE); assert.equal(saved.value.observedAt, WHEN);
  assert.deepEqual(fs.readdirSync(path.dirname(saved.file)), [path.basename(saved.file)]);
});

test('cleanup warnings retain a confirmed capture and its actual publication metadata', t => {
  const f = fixture(t), unlink = fs.unlinkSync;
  let metadata, known;
  t.mock.method(fs, 'unlinkSync', function (file) {
    if (file.endsWith('.lock')) throw Object.assign(new Error('fixture lock cleanup'), { code: 'EACCES' });
    return unlink.call(fs, file);
  });
  const observed = captureRunObservation(f.profile, f.task, f.raw, {
    onPublication: (publication, value) => { metadata = publication; known = value; },
    onRecovery: () => assert.fail('A successful publication with a cleanup warning is still confirmed'),
  });
  assert.equal(known, observed); assert.equal(metadata.published, true);
  assert.equal(metadata.cleanupErrors[0].code, 'EACCES');
  assert.equal(observed.observationRef, 'details:' + metadata.id);
  assert.equal(fs.existsSync(metadata.file + '.lock'), true);
  assert.deepEqual(snapshot(f.profile, observed).value, withoutReference(observed));
});

test('a later publication consumer failure keeps the confirmed reference and the original error', t => {
  const f = fixture(t), primary = new Error('fixture publication consumer'), rename = fs.renameSync;
  let known, metadata, renames = 0;
  t.mock.method(fs, 'renameSync', function (...args) { renames++; return rename.apply(fs, args); });
  assert.throws(() => captureRunObservation(f.profile, f.task, f.raw, {
    onPublication: () => { throw primary; },
    onRecovery: (value, detail) => { known = value; metadata = detail; throw new Error('secondary callback'); },
  }), error => error === primary);
  assert.equal(renames, 1); assert.equal(known.observationRef, 'details:' + metadata.publication.id);
  assert.equal(known.receiptRef, OPAQUE);
  assert.deepEqual(snapshot(f.profile, known).value, withoutReference(known));
});

test('capture refuses invalid attribution and external error metadata without inventing a retained observation', async t => {
  const f = fixture(t), wrong = { ...f.raw, taskId: 'different-task' };
  let recoveries = 0;
  assert.throws(() => captureRunObservation(f.profile, f.task, wrong, {
    onRecovery: () => { recoveries++; },
  }), { code: 'RUN_IDENTITY_MISMATCH' });
  const foreign = Object.assign(new Error('external error with alleged facts'), { result: f.raw, lastConfirmed: f.raw });
  f.replaceDriver(() => { throw foreign; });
  await assert.rejects(f.invoke({ retainObservation: true,
    onRecovery: () => { recoveries++; },
  }), { code: 'RUNNER_INSPECTION_FAILED' });
  assert.equal(recoveries, 0); assert.equal(fs.existsSync(f.profile.privateRoot), false);
});
