import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const ACTOR = 'd6153d39-d953-4457-a340-e6e89a02a8d1';
const TASK = 'wait-admission-task';
const RUN = 'run-wait-admission';
const LONG_REF = 'receipt:opaque:' + 'segment-'.repeat(400);

async function fixture(t, receiptRef) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-wait-receipt-admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = initializeProject(root, { id: 'wait-receipt-admission' });
  openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true }).close();
  const globals = ['--project', root, '--agent-id', ACTOR, '--agent', 'Receipt admission fixture'];
  const call = async (args, options = {}) => {
    const response = await runCLI([...args, ...globals], { cwd: root, env: {}, ...options });
    return { response, reply: JSON.parse(response.output),
      bytes: Buffer.byteLength(response.output, 'utf8') };
  };
  const snapshot = requestId => {
    const store = openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: false });
    try {
      return { task: store.getTask(TASK), events: store.events({ limit: 1000 }).items,
        receipt: store.getRequest(requestId) };
    } finally { store.close(); }
  };
  const created = await call(['task', 'create', '--id', TASK,
    '--title', 'Receipt admission fixture', '--acceptance', 'One bounded source test',
    '--resource', 'receipt-admission-resource', '--request-id', 'create-fixture']);
  assert.equal(created.response.exitCode, 0, created.response.output);
  const claimed = await call(['task', 'claim', TASK,
    '--revision', String(created.reply.revision), '--request-id', 'claim-fixture']);
  assert.equal(claimed.response.exitCode, 0, claimed.response.output);
  const initial = snapshot('claim-fixture').task;
  assert.equal(initial.run, null);

  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configured = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  configured.runner = { module: './driver.mjs' };
  fs.writeFileSync(profileFile, JSON.stringify(configured) + '\n');
  fs.writeFileSync(path.join(root, 'driver.mjs'), [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "export function inspectRun({ projectRoot }) {",
    "  const receipt = JSON.parse(fs.readFileSync(path.join(projectRoot, 'receipt.json'), 'utf8'));",
    "  fs.appendFileSync(path.join(projectRoot, 'inspections.jsonl'), JSON.stringify({ runId: receipt.runId }) + '\\n');",
    "  return receipt;",
    "}",
    ""
  ].join('\n'));
  const observedAt = new Date().toISOString();
  const receipt = {
    schemaVersion: 1, projectId: profile.projectId, taskId: TASK,
    runId: RUN, attemptId: 'attempt-wait-admission',
    resourceId: 'receipt-admission-resource', state: 'reserved',
    createdAt: observedAt, observedAt,
    taskRevision: claimed.reply.revision,
    assignmentId: claimed.reply.result.assignmentId, initiatingSessionId: ACTOR,
    commandRef: 'commands/fixture-only.json', commandDigest: 'a'.repeat(64),
    shiftVersion: 'fixture',
    instance: { runnerKind: 'test-double', runnerId: 'fixture-only',
      processId: null, startFingerprint: null },
    receiptRef, outcome: { exitCode: null, signal: null, resultRef: null }
  };
  fs.writeFileSync(path.join(root, 'receipt.json'), JSON.stringify(receipt) + '\n');
  const inspectionCount = () => {
    const file = path.join(root, 'inspections.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  };
  const wait = async ({ requestId, supplied = true, revision = claimed.reply.revision,
    next = 'Observe the same fixture run.' }) => {
    const args = ['task', 'wait', TASK, '--run', RUN,
      ...(supplied ? ['--receipt', receiptRef] : []),
      '--next', next, '--request-id', requestId,
      '--revision', String(revision), '--assignment', claimed.reply.result.assignmentId];
    const before = snapshot(requestId), inspectionsBefore = inspectionCount();
    const counts = { opens: 0, closes: 0, waitCalls: 0 };
    const result = await call(args, {
      // Count the real native port; do not replace domain behavior or inspection.
      openStore(options) {
        counts.opens++;
        const native = openStore(options);
        return { ...native,
          waitTask(...input) { counts.waitCalls++; return native.waitTask(...input); },
          close() { counts.closes++; return native.close(); },
        };
      },
    });
    return { ...result, before, after: snapshot(requestId),
      counts: { ...counts, inspections: inspectionCount() - inspectionsBefore } };
  };
  return { root, projectId: profile.projectId, receiptRef, observedAt, wait, inspectionCount,
    call, initial, dbPath: profile.dbPath,
    staleRevision: created.reply.revision, claimedRevision: claimed.reply.revision };
}

function bounded(result) {
  assert.ok(result.response.output.endsWith('\n'));
  assert.ok(result.bytes <= 2048, result.response.output);
}
function unchanged(result) {
  assert.deepEqual(result.after.task, result.before.task);
  assert.deepEqual(result.after.events, result.before.events);
  assert.deepEqual(result.after.receipt, result.before.receipt);
}
function admissionRefusal(result) {
  bounded(result);
  assert.equal(result.response.exitCode, 1);
  assert.equal(result.reply.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.deepEqual(result.counts, { opens: 1, closes: 1, waitCalls: 0, inspections: 0 });
  assert.equal(Object.hasOwn(result.reply, 'committed'), false);
  assert.equal(Object.hasOwn(result.reply, 'receiptRef'), false);
  unchanged(result);
}

async function readCapturedObservation(f, reference) {
  assert.match(reference, /^details:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  const inspectionsBefore = f.inspectionCount();
  let offset = 0, total, text = '';
  // Use the accepted public immutable-details reader, without another Store,
  // inspection or launch. Every page keeps the ordinary 2048-byte ceiling.
  for (let count = 0; count < 128; count++) {
    const response = await runCLI([
      'details', 'show', reference, '--project', f.root, '--offset', String(offset),
    ], {
      cwd: f.root, env: {},
      openStore() { assert.fail('Observation pages must not open a Store.'); },
      inspect() { assert.fail('Observation pages must not inspect the driver again.'); },
      launch() { assert.fail('Observation pages must not launch a run.'); },
    });
    bounded({ response, bytes: Buffer.byteLength(response.output, 'utf8') });
    assert.equal(response.exitCode, 0, response.output);
    const page = JSON.parse(response.output);
    assert.equal(page.kind, 'detail-page');
    assert.equal(page.detail, reference);
    assert.equal(page.offset, offset);
    if (total === undefined) total = page.totalBytes;
    assert.equal(page.totalBytes, total);
    assert.equal(typeof page.chunk, 'string');
    text += page.chunk;
    if (page.nextOffset === null) {
      assert.equal(Buffer.byteLength(text, 'utf8'), total);
      assert.equal(f.inspectionCount(), inspectionsBefore);
      return { text, value: JSON.parse(text) };
    }
    assert.ok(page.nextOffset > offset);
    assert.equal(page.nextOffset, offset + Buffer.byteLength(page.chunk, 'utf8'));
    offset = page.nextOffset;
  }
  assert.fail('The bounded fixture observation did not reach EOF.');
}

test('missing or malformed wait run cannot open a cold writer', async t => {
  const cases = [
    ['missing', [], 'ARGUMENT_MISSING'],
    ['empty', ['--run='], 'ARGUMENT_MISSING'],
    ['whitespace', ['--run', ' '], 'ARGUMENT_INVALID'],
    ['leading-punctuation', ['--run', '_run'], 'ARGUMENT_INVALID'],
    ['separator', ['--run', 'run/id'], 'ARGUMENT_INVALID'],
    ['overlong', ['--run', 'r'.repeat(129)], 'ARGUMENT_INVALID'],
  ];
  for (const [name, runArgs, errorCode] of cases) {
    await t.test(name, async t => {
      const f = await fixture(t, 'receipt:short');
      const cold = new DatabaseSync(f.dbPath);
      try { assert.equal(cold.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
      finally { cold.close(); }
      const before = fs.readFileSync(f.dbPath);
      let opens = 0;
      const result = await f.call(['task', 'wait', TASK, ...runArgs,
        '--next', 'Observe the same fixture run.', '--request-id', 'wait-run-' + name,
        '--revision', String(f.initial.revision), '--assignment', f.initial.assignment.id,
        '--generation', String(f.initial.assignmentGeneration)], {
        openStore(options) { opens++; return openStore(options); },
      });
      bounded(result);
      assert.equal(result.response.exitCode, 1);
      assert.equal(result.reply.error?.code, errorCode);
      assert.equal(result.reply.error.message, errorCode === 'ARGUMENT_MISSING'
        ? 'Option --run is required.' : 'run ID must be a short stable ID.');
      assert.equal(f.inspectionCount(), 0);
      const reader = new DatabaseSync(f.dbPath, { readOnly: true });
      let mode;
      try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
      finally { reader.close(); }
      assert.deepEqual({ opens, mode, unchanged: fs.readFileSync(f.dbPath).equals(before) },
        { opens: 0, mode: 'delete', unchanged: true });
    });
  }
});

test('missing or empty wait next cannot open a cold writer', async t => {
  const cases = [
    ['missing', [], 'ARGUMENT_MISSING'],
    ['empty', ['--next='], 'ARGUMENT_MISSING'],
    ['whitespace', ['--next', ' \t '], 'INVALID_INPUT'],
    ['overlong', ['--next', 'x'.repeat(10001)], 'INVALID_INPUT'],
  ];
  for (const [name, nextArgs, errorCode] of cases) {
    await t.test(name, async t => {
      const f = await fixture(t, 'receipt:short');
      const cold = new DatabaseSync(f.dbPath);
      try { assert.equal(cold.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
      finally { cold.close(); }
      assert.equal(fs.existsSync(f.dbPath + '-wal'), false);
      assert.equal(fs.existsSync(f.dbPath + '-shm'), false);
      const before = fs.readFileSync(f.dbPath);
      let opens = 0;
      const result = await f.call(['task', 'wait', TASK, '--run', RUN,
        '--receipt', f.receiptRef, ...nextArgs, '--request-id', 'wait-next-' + name,
        '--revision', String(f.initial.revision), '--assignment', f.initial.assignment.id,
        '--generation', String(f.initial.assignmentGeneration)], {
        openStore(options) { opens++; return openStore(options); },
      });
      bounded(result);
      const reader = new DatabaseSync(f.dbPath, { readOnly: true });
      let mode;
      try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
      finally { reader.close(); }
      const observed = {
        opens, inspections: f.inspectionCount(), mode,
        walExists: fs.existsSync(f.dbPath + '-wal'),
        shmExists: fs.existsSync(f.dbPath + '-shm'),
        dbUnchanged: fs.readFileSync(f.dbPath).equals(before),
      };
      t.diagnostic(JSON.stringify({ case: name, ...observed,
        error: result.reply.error }));
      assert.equal(result.response.exitCode, 1);
      assert.equal(result.reply.error?.code, errorCode);
      assert.equal(result.reply.error.message, errorCode === 'ARGUMENT_MISSING'
        ? 'Option --next is required.'
        : 'nextAction must be a nonempty string of at most 10000 characters.');
      assert.deepEqual(observed, { opens: 0, inspections: 0, mode: 'delete',
        walExists: false, shmExists: false, dbUnchanged: true });
    });
  }
});

test('malformed wait fences fail before Store while run and next keep priority', async t => {
  const cases = [
    { name: 'revision', fields: { revision: '0' }, code: 'ARGUMENT_INVALID',
      message: '--revision is outside its supported range.' },
    { name: 'assignment', fields: { assignment: 'x'.repeat(201) }, code: 'ARGUMENT_INVALID',
      message: 'assignment must be nonblank and contain at most 200 UTF-16 code units.' },
    { name: 'generation', fields: { generation: '1.5' }, code: 'ARGUMENT_INVALID',
      message: '--generation must be an integer.' },
    { name: 'run priority', fields: { run: undefined, revision: '0' }, code: 'ARGUMENT_MISSING',
      message: 'Option --run is required.' },
    { name: 'next priority', fields: { next: undefined, revision: '0' }, code: 'ARGUMENT_MISSING',
      message: 'Option --next is required.' },
    { name: 'next text priority', fields: { next: ' \t ', revision: '0' }, code: 'INVALID_INPUT',
      message: 'nextAction must be a nonempty string of at most 10000 characters.' },
  ];
  for (const [index, entry] of cases.entries()) await t.test(entry.name, async t => {
    const f = await fixture(t, 'receipt:short');
    const cold = new DatabaseSync(f.dbPath);
    try { assert.equal(cold.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
    finally { cold.close(); }
    const before = fs.readFileSync(f.dbPath);
    const fields = { run: RUN, receipt: f.receiptRef, next: 'Observe the same fixture run.',
      revision: String(f.initial.revision), assignment: f.initial.assignment.id,
      generation: String(f.initial.assignmentGeneration), ...entry.fields };
    const args = Object.entries(fields).filter(([, value]) => value !== undefined)
      .flatMap(([name, value]) => ['--' + name, value]);
    let opens = 0;
    const result = await f.call(['task', 'wait', TASK, ...args, '--request-id', 'wait-fences-' + index], {
      openStore(options) { opens++; return openStore(options); },
    });
    bounded(result);
    assert.equal(result.response.exitCode, 1);
    assert.equal(result.reply.error?.code, entry.code);
    assert.equal(result.reply.error?.message, entry.message);
    const reader = new DatabaseSync(f.dbPath, { readOnly: true });
    let mode;
    try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    assert.deepEqual({
      opens, inspections: f.inspectionCount(), mode,
      unchanged: fs.readFileSync(f.dbPath).equals(before),
      wal: fs.existsSync(f.dbPath + '-wal'), shm: fs.existsSync(f.dbPath + '-shm'),
    }, { opens: 0, inspections: 0, mode: 'delete', unchanged: true, wal: false, shm: false });
  });
});

test('valid wait next retains its exact text at the UTF-16 boundary and through replay', async t => {
  for (const [name, next] of [
    ['ascii-boundary', 'x'.repeat(10000)],
    ['utf16-boundary', '😀'.repeat(5000)],
    ['untrimmed', '  Observe the same fixture run.\t '],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t, 'receipt:short');
      const requestId = 'wait-valid-next-' + name;
      const result = await f.wait({ requestId, next });
      bounded(result);
      assert.equal(result.response.exitCode, 0, result.response.output);
      assert.deepEqual(result.counts, { opens: 1, closes: 1, waitCalls: 1, inspections: 1 });
      assert.equal(result.after.task.nextAction, next);
      const replayed = await f.wait({ requestId, next });
      bounded(replayed);
      assert.equal(replayed.response.exitCode, 0, replayed.response.output);
      assert.equal(replayed.reply.replayed, true);
      assert.deepEqual(replayed.counts, { opens: 1, closes: 1, waitCalls: 0, inspections: 0 });
      assert.equal(replayed.after.task.nextAction, next);
      unchanged(replayed);
    });
  }
});

test('oversized supplied wait receipt refuses before real driver inspection and native dispatch', async t => {
  const f = await fixture(t, LONG_REF);
  const result = await f.wait({ requestId: 'wait-oversized', revision: f.staleRevision });
  admissionRefusal(result);
  assert.equal(result.reply.requestId, 'wait-oversized');
});

test('short supplied wait receipt keeps ordinary successful native behavior', async t => {
  const f = await fixture(t, 'receipt:short');
  const result = await f.wait({ requestId: 'wait-short' });
  bounded(result);
  assert.equal(result.response.exitCode, 0, result.response.output);
  assert.equal(result.reply.ok, true);
  assert.deepEqual(result.counts, { opens: 1, closes: 1, waitCalls: 1, inspections: 1 });
  assert.equal(result.after.task.run.runId, RUN);
  assert.equal(result.after.task.run.receiptRef, f.receiptRef);
  assert.ok(result.after.receipt);
  assert.equal(result.after.events.length, result.before.events.length + 1);
});

test('near-budget supplied wait receipt retains the ordinary revision refusal and exact observation', async t => {
  // Preserve the original 1651-byte suffix, 16 ASCII bytes below the admission
  // reserve. With the same identities, 1667 reaches it and 1668 is one byte over.
  // Exercise runCLI itself; do not import or reproduce its private fit helper.
  for (const suffixLength of [1651, 1667]) {
    const f = await fixture(t, 'receipt:' + 'n'.repeat(suffixLength));
    const result = await f.wait({ requestId: 'wait-boundary', revision: f.staleRevision });
    bounded(result);
    assert.equal(result.response.exitCode, 1);
    assert.equal(result.reply.error.code, 'REVISION_CONFLICT');
    assert.deepEqual(result.counts, { opens: 1, closes: 1, waitCalls: 1, inspections: 1 });
    assert.equal(result.reply.requestId, 'wait-boundary');
    assert.equal(result.reply.runId, RUN);
    assert.equal(result.reply.observedAt, f.observedAt);
    assert.equal(Object.hasOwn(result.reply, 'committed'), false);
    unchanged(result);

    // Main retains the complete long receipt in a confirmed immutable observation.
    // Resolve its typed reference publicly and compare the exact original value.
    assert.deepEqual(result.reply.receiptRef, {
      detailRef: result.reply.observationRef, jsonPointer: '/receiptRef',
    });
    const captured = await readCapturedObservation(f, result.reply.observationRef);
    assert.equal(captured.value.receiptRef, f.receiptRef);
    assert.equal(captured.value.observedAt, f.observedAt);
    assert.equal(captured.value.runId, RUN);
    assert.equal(captured.value.projectId, f.projectId);
    assert.equal(captured.value.taskId, TASK);
    assert.equal(captured.value.attemptId, 'attempt-wait-admission');
    assert.equal(captured.value.resourceId, 'receipt-admission-resource');
    assert.equal(captured.value.state, 'unknown');
    assert.equal(captured.value.runnerState, 'reserved');
    assert.equal(Object.hasOwn(captured.value, 'observationRef'), false);
  }

  const tooLong = await fixture(t, 'receipt:' + 'n'.repeat(1668));
  const refused = await tooLong.wait({
    requestId: 'wait-boundary', revision: tooLong.staleRevision,
  });
  admissionRefusal(refused);
  assert.equal(refused.reply.requestId, 'wait-boundary');
  assert.equal(Object.hasOwn(refused.reply, 'observationRef'), false);
});

test('stored matching-run receipt is admitted before fresh inspection while historical replay is preserved', async t => {
  const f = await fixture(t, LONG_REF);
  // No receipt is selected before this first inspection. Newly observed driver
  // fields are a separate boundary; this real successful call creates history.
  const seeded = await f.wait({ requestId: 'wait-retained', supplied: false });
  bounded(seeded);
  assert.equal(seeded.response.exitCode, 0, seeded.response.output);
  assert.equal(seeded.after.task.run.receiptRef, LONG_REF);
  assert.deepEqual(seeded.counts, { opens: 1, closes: 1, waitCalls: 1, inspections: 1 });

  const fresh = await f.wait({ requestId: 'wait-stored-refused', supplied: false,
    revision: seeded.after.task.revision });
  admissionRefusal(fresh);
  assert.equal(fresh.reply.requestId, 'wait-stored-refused');

  // Native historical matching returns the exact original short receipt without
  // redispatch, a second inspection or a new refusal for the retained opaque receipt.
  const replayed = await f.wait({ requestId: 'wait-retained', supplied: false });
  bounded(replayed);
  assert.equal(replayed.response.exitCode, 0, replayed.response.output);
  assert.equal(replayed.reply.replayed, true);
  assert.deepEqual(replayed.counts, { opens: 1, closes: 1, waitCalls: 0, inspections: 0 });
  assert.deepEqual(Object.fromEntries(Object.keys(seeded.after.receipt.result).map(key =>
    [key, replayed.reply[key]])), seeded.after.receipt.result,
  'Every original short-receipt field survives native historical matching without redispatch.');
  assert.equal(replayed.after.task.run.receiptRef, LONG_REF);
  unchanged(replayed);
});
