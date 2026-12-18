import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { detailWriter, formatBounded, readDetailPage, shortenUtf8, summarizeTask } from '../src/format.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { inspectRun } from '../src/runner.mjs';
import { beadsOptions } from './support/beads.mjs';

function profileFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-format-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return initializeProject(root, { id: 'fixture-project', ...beadsOptions() });
}

test('bounded Unicode output keeps complete IDs, actual byte limit and unresolved read questions', (t) => {
  const profile = profileFixture(t);
  const actorId = randomUUID();
  const task = {
    id: 'vt-' + randomUUID(), revision: 42, state: 'waiting', role: 'Worker',
    title: 'Verification 🌍'.repeat(3000), assignmentGeneration: 7,
    assignment: { id: randomUUID(), generation: 7, holder: { sessionUuid: actorId, name: 'Long '.repeat(200) } },
    run: { runId: randomUUID(), state: 'unknown', inspection: { outcome: { exitCode: null, signal: null, resultRef: 'result.txt' } } },
    blocker: 'Confirm the outcome '.repeat(200), nextAction: 'Verify the original run '.repeat(200), evidence: 'verification:' + randomUUID(),
    comments: Array.from({ length: 10 }, (_, index) => ({ id: randomUUID(), kind: 'question', resolved: false, text: 'Question '.repeat(300), readBy: index < 5 ? [{ sessionUuid: actorId }] : [] })),
    lastVerified: null, authorAcceptance: null,
  };
  const requestId = randomUUID();
  const result = formatBounded({ ok: true, requestId, task }, { actorId, writeDetail: detailWriter(profile) });
  assert.ok(Buffer.byteLength(result, 'utf8') <= 2048);
  const parsed = JSON.parse(result);
  assert.equal(parsed.task.id, task.id);
  assert.equal(parsed.task.revision, 42);
  assert.equal(parsed.task.role, task.role);
  assert.equal(parsed.task.generation, 7);
  assert.equal(parsed.task.assignment.id, task.assignment.id);
  assert.equal(parsed.task.assignment.holderId, actorId);
  assert.equal(parsed.task.run.id, task.run.runId);
  assert.equal(parsed.task.evidence, task.evidence);
  assert.equal(parsed.task.unresolvedQuestions.count, 10);
  assert.equal(parsed.task.unresolvedQuestions.readCount, 5);
  assert.equal(parsed.task.unresolvedQuestions.coverage, 'complete');
  assert.equal(parsed.requestId, requestId);
  assert.equal(parsed.shortened, true);
  const detailFile = path.join(profile.privateRoot, 'details', parsed.detail.slice(8) + '.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(detailFile, 'utf8')).task, task);
});

test('detail pages reconstruct the exact JSON with valid UTF-8 boundaries', (t) => {
  const profile = profileFixture(t);
  const value = { text: 'unicode example ø 🌍 '.repeat(90), id: randomUUID() };
  const ref = detailWriter(profile)(value);
  let offset = 0;
  let full = '';
  for (;;) {
    const page = readDetailPage(profile, ref, { offset });
    assert.ok(Buffer.byteLength(formatBounded(page), 'utf8') <= 2048);
    full += page.chunk;
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.deepEqual(JSON.parse(full), value);
  assert.equal(shortenUtf8('🌍🌍🌍', 7), '🌍…');
});

test('UTF-8 shortening preserves code points and lone surrogates at byte boundaries', () => {
  const cases = [
    ['abcdef', 0, ''], ['abcdef', 2, ''], ['abcdef', 3, '…'],
    ['abcdef', 4, 'a…'], ['abc', 3, 'abc'], ['', 0, ''],
    ['\u00e9\u00e9\u00e9', 4, '…'], ['\u00e9\u00e9\u00e9', 5, '\u00e9…'],
    ['◆◆◆', 5, '…'], ['◆◆◆', 6, '◆…'],
    ['\u{1f30d}\u{1f30d}\u{1f30d}', 6, '…'],
    ['\u{1f30d}\u{1f30d}\u{1f30d}', 7, '\u{1f30d}…'],
    ['a\u00e9◆\u{1f30d}z', 8, 'a\u00e9…'],
    ['a\u00e9◆\u{1f30d}z', 9, 'a\u00e9◆…'],
    ['ab\u{1f30d}cdef', 8, 'ab…'], ['ab\u{1f30d}cdef', 9, 'ab\u{1f30d}…'],
    ['\ud800', 3, '\ud800'], ['\udc00', 3, '\udc00'],
    ['\ud800xyzw', 6, '\ud800…'], ['\udc00xyzw', 6, '\udc00…'],
    ['a\ud800bcde', 7, 'a\ud800…'], ['\ud800\ud800xy', 6, '\ud800…'],
    ['\udc00\ud800xy', 6, '\udc00…'], ['\ud800\udc00xyzw', 7, '\ud800\udc00…'],
    ['\u07ff\u0800xxxx', 8, '\u07ff\u0800…'],
    ['a\u0301\u0301xyz', 6, 'a\u0301…'],
  ];
  for (const [input, budget, expected] of cases) {
    const actual = shortenUtf8(input, budget);
    assert.equal(actual, expected, JSON.stringify({ input, budget }));
    assert.ok(Buffer.byteLength(actual, 'utf8') <= budget);
  }
  assert.equal(shortenUtf8(null, 3), null);
  assert.equal(shortenUtf8(42, 3), 42);
});

function receipt(profile, task) {
  return { schemaVersion: 1, projectId: profile.projectId, taskId: task.id, runId: task.run.runId,
    attemptId: randomUUID(), resourceId: 'test-resource', state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), observedAt: new Date().toISOString(),
    taskRevision: 7, assignmentId: 'assignment-original', initiatingSessionId: 'session-original',
    commandRef: 'commands/approved.json', commandDigest: 'a'.repeat(64),
    instance: { runnerKind: 'test-double', runnerId: 'synthetic-only', processId: 123, startFingerprint: 'synthetic-instance' },
    outcome: { exitCode: null, signal: null, resultRef: 'result.txt', artifacts: [] }, receiptRef: 'receipt:synthetic', shiftVersion: 'fixture' };
}

test('missing runner never falls back to launching a command', async (t) => {
  const profile = profileFixture(t);
  await assert.rejects(inspectRun(profile, { id: 'vt-test', run: { runId: 'run-test' } }), { code: 'RUNNER_NOT_CONFIGURED' });
});

test('driver boundary rejects mismatched IDs and maps unknown states without restart', async (t) => {
  const loadedProfile = profileFixture(t);
  const modulePath = path.join(loadedProfile.root, 'synthetic-driver.mjs');
  fs.writeFileSync(modulePath, '// Test-double module path, injected loader supplies its API.\n');
  const profile = { ...loadedProfile, runner: { module: modulePath } };
  const task = { id: 'vt-test', run: { runId: 'run-test' } };
  const initial = receipt(profile, task);
  const inspect = (response) => inspectRun(profile, task, { importDriver: async () => ({ inspectRun: async () => response }) });
  await assert.rejects(inspect({ ...initial, runId: 'another-run' }), { code: 'RUN_IDENTITY_MISMATCH' });
  await assert.rejects(inspect({ ...initial, taskId: 'another-task' }), { code: 'RUN_IDENTITY_MISMATCH' });
  await assert.rejects(inspect({ ...initial, instance: { processId: 123 } }), { code: 'RUNNER_RESPONSE_INVALID' });
  await assert.rejects(inspect({ ...initial, state: 'succeeded', outcome: { exitCode: 9 } }), { code: 'RUNNER_RESPONSE_INVALID' });
  task.run.instance = initial.instance;
  await assert.rejects(inspect({ ...initial, instance: { ...initial.instance, startFingerprint: 'different-instance' } }), { code: 'RUN_IDENTITY_MISMATCH' });
  const normalized = await inspect({ ...initial, secretDiagnostic: 'do-not-copy', instance: { ...initial.instance, env: 'do-not-copy' } });
  assert.equal(normalized.secretDiagnostic, undefined);
  assert.equal(normalized.instance.env, undefined);
  const unknown = await inspect({ ...initial, state: 'starting' });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.runnerState, 'starting');
  assert.match(unknown.blocker, /do not start/);
});

// Reference/role regression cases: shortening must not produce partial links.
function referenceTask(overrides = {}) {
  return {
    id: 'vt-12345678-1234-1234-1234-123456789abc', revision: 7, state: 'in_progress',
    role: 'Technical reviewer 🌍', title: 'Artifact verification '.repeat(400), assignmentGeneration: 2,
    assignment: { id: '22222222-2222-2222-2222-222222222222', generation: 2,
      holder: { sessionUuid: '11111111-1111-1111-1111-111111111111', name: 'Worker' } },
    run: { runId: '33333333-3333-3333-3333-333333333333', state: 'completed',
      inspection: { outcome: { exitCode: 0, signal: null, resultRef: 'artifacts/result.json' } } },
    blocker: null, nextAction: 'Verify the result '.repeat(200),
    evidence: 'verification:44444444-4444-4444-4444-444444444444',
    comments: [], lastVerified: { at: '2026-12-05T21:00:00.000Z' }, authorAcceptance: null,
    ...overrides,
  };
}

function resolveFullPointer(profile, reference) {
  assert.equal(typeof reference, 'object');
  assert.deepEqual(Object.keys(reference).sort(), ['detailRef', 'jsonPointer']);
  assert.match(reference.detailRef, /^details:[0-9a-f-]{36}$/);
  const file = path.join(profile.privateRoot, 'details', reference.detailRef.slice(8) + '.json');
  let value = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const token of reference.jsonPointer.slice(1).split('/')) value = value[token.replace(/~1/g, '/').replace(/~0/g, '~')];
  return value;
}

test('essential output keeps the full Unicode role, IDs and short references', (t) => {
  const profile = profileFixture(t);
  const task = referenceTask({ comments: Array.from({ length: 3 }, () => ({ id: randomUUID(), kind: 'question', resolved: false,
    text: 'Unanswered question 🌍 '.repeat(100), readBy: [] })) });
  const output = formatBounded({ ok: true, requestId: '55555555-5555-5555-5555-555555555555', task },
    { maxBytes: 1024, writeDetail: detailWriter(profile) });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 1024);
  const result = JSON.parse(output);
  assert.equal(Object.hasOwn(result.task, 'title'), false, 'Fixture must reach the essential fallback.');
  assert.equal(result.task.role, task.role);
  assert.equal(result.task.id, task.id);
  assert.equal(result.task.assignment.id, task.assignment.id);
  assert.equal(result.task.assignment.holderId, task.assignment.holder.sessionUuid);
  assert.equal(result.task.run.id, task.run.runId);
  assert.equal(result.task.evidence, task.evidence);
  assert.equal(result.task.run.outcome.resultRef, task.run.inspection.outcome.resultRef);
  assert.equal(result.task.unresolvedQuestions.count, 3);
  assert.equal(result.task.unresolvedQuestions.coverage, 'complete');
});


for (const maxBytes of [2048, 1024]) {
  test('unavailable question coverage survives ' + (maxBytes === 2048 ? 'shortening' : 'essential output'), t => {
    const profile = profileFixture(t);
    const task = referenceTask({ comments: null, evidence: 'evidence/' + 'e'.repeat(110) });
    const original = structuredClone(task);
    const output = formatBounded({ ok: true, requestId: '55555555-5555-5555-5555-555555555555', task },
      { maxBytes, actorId: task.assignment.holder.sessionUuid, writeDetail: detailWriter(profile) });
    assert.ok(Buffer.byteLength(output, 'utf8') <= maxBytes);
    const result = JSON.parse(output);
    assert.equal(result.shortened, true);
    assert.equal(Object.hasOwn(result.task, 'title'), maxBytes === 2048,
      'The fixture must exercise the selected shortening or essential fallback.');
    assert.equal(result.task.id, task.id);
    assert.deepEqual(result.task.unresolvedQuestions,
      { count: null, readCount: null, items: null, omitted: null, coverage: 'unknown' });
    const detailFile = path.join(profile.privateRoot, 'details', result.detail.slice(8) + '.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(detailFile, 'utf8')).task, original);
    assert.deepEqual(task, original, 'Formatting must not normalize the original unavailable field.');
  });
}


for (const [name, comments] of [
  ['missing readBy', [{ id: 'legacy', kind: 'question', text: 'Reader history absent', resolved: false }]],
  ['null readBy', [{ id: 'legacy', kind: 'question', text: 'Reader history unavailable', resolved: false, readBy: null }]],
  ['missing reader identity', [{ id: 'legacy', kind: 'question', text: 'Reader identity absent', resolved: false, readBy: [{}] }]],
  ['null reader identity', [{ id: 'legacy', kind: 'question', text: 'Reader identity unavailable', resolved: false, readBy: [{ sessionUuid: null }] }]],
  ['malformed reader identity', [{ id: 'legacy', kind: 'question', text: 'Opaque reader identity', resolved: false, readBy: [{ sessionUuid: 'legacy-reader' }] }]],
  ['mixed known and opaque readers', [{ id: 'legacy', kind: 'question', text: 'Incomplete reader history', resolved: false,
    readBy: [{ sessionUuid: '83ea734c-a248-4dde-bd68-15a04d28bdb8' }, { retained: 'unknown reader' }] }]],
  ['mixed known and missing readBy', [
    { id: 'known', kind: 'question', text: 'Known unread', resolved: false, readBy: [] },
    { id: 'legacy', kind: 'question', text: 'Reader history absent', resolved: false },
  ]],
  ['mixed known and null readBy', [
    { id: 'known', kind: 'question', text: 'Known unread', resolved: false, readBy: [] },
    { id: 'legacy', kind: 'question', text: 'Reader history unavailable', resolved: false, readBy: null },
  ]],
  ['missing kind', [{ id: 'legacy', text: 'No retained discriminator' }]],
  ['unsupported kind', [{ id: 'legacy', kind: 'legacy-question', text: 'Opaque kind' }]],
  ['mixed known and opaque kinds', [
    { id: 'known', kind: 'question', text: 'Known question', resolved: false, readBy: [] },
    { id: 'legacy', text: 'Unknown kind' },
  ]],
]) {
  for (const maxBytes of [2048, 1024]) {
    test('retained ' + name + ' stays unknown at ' + maxBytes + ' bytes', t => {
      const profile = profileFixture(t);
      const task = referenceTask({ comments, evidence: 'evidence/' + 'e'.repeat(110) });
      const original = structuredClone(task);
      const output = formatBounded({ ok: true, requestId: '55555555-5555-5555-5555-555555555555', task },
        { maxBytes, actorId: task.assignment.holder.sessionUuid, writeDetail: detailWriter(profile) });
      assert.ok(Buffer.byteLength(output, 'utf8') <= maxBytes);
      const result = JSON.parse(output);
      assert.equal(result.shortened, true);
      assert.equal(Object.hasOwn(result.task, 'title'), maxBytes === 2048);
      assert.deepEqual(result.task.unresolvedQuestions,
        { count: null, readCount: null, items: null, omitted: null, coverage: 'unknown' });
      const detailFile = path.join(profile.privateRoot, 'details', result.detail.slice(8) + '.json');
      assert.deepEqual(JSON.parse(fs.readFileSync(detailFile, 'utf8')).task, original);
      assert.deepEqual(task, original, 'Projection must preserve opaque imported objects.');
    });
  }
}

test('long references use explicit full-detail pointers and preserve the role within UTF-8 budget', (t) => {
  const profile = profileFixture(t);
  const evidence = 'evidence/' + 'reference-🌍/'.repeat(140) + 'proof.json';
  const resultRef = 'artifacts/' + 'path-ø-🌍/'.repeat(140) + 'result.json';
  const task = referenceTask({ evidence });
  task.run.inspection.outcome.resultRef = resultRef;
  const output = formatBounded({ ok: true, task }, { writeDetail: detailWriter(profile) });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
  const result = JSON.parse(output);
  assert.equal(result.task.role, task.role);
  assert.equal(resolveFullPointer(profile, result.task.evidence), evidence);
  assert.equal(result.task.evidence.jsonPointer, '/task/evidence');
  assert.equal(resolveFullPointer(profile, result.task.run.outcome.resultRef), resultRef);
  assert.equal(result.task.run.outcome.resultRef.jsonPointer, '/task/run/inspection/outcome/resultRef');
  if (result.task.technicalAcceptance?.evidence) assert.equal(resolveFullPointer(profile, result.task.technicalAcceptance.evidence), evidence);
  assert.equal(result.task.evidence.detailRef, result.detail);
  assert.equal(result.task.run.outcome.resultRef.detailRef, result.detail);
  assert.equal(result.shortened, true);
});

test('full result reference pointer selects the direct run outcome when there is no inspection outcome', (t) => {
  const profile = profileFixture(t);
  const resultRef = 'results/' + 'data-ø/'.repeat(300) + 'result.json';
  const task = referenceTask();
  task.run.outcome = { exitCode: 0, signal: null, resultRef };
  delete task.run.inspection;
  const output = formatBounded({ ok: true, task }, { writeDetail: detailWriter(profile) });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
  const result = JSON.parse(output);
  assert.equal(result.task.role, task.role);
  assert.equal(result.task.evidence, task.evidence);
  assert.equal(result.task.run.outcome.resultRef.jsonPointer, '/task/run/outcome/resultRef');
  assert.equal(resolveFullPointer(profile, result.task.run.outcome.resultRef), resultRef);
});

test('last confirmed result, exact times and selection reason survive bounded UTF-8 output before finish', (t) => {
  const profile = profileFixture(t);
  const evidence = 'receipts/' + 'confirmation-🌍/'.repeat(150) + 'receipt.json';
  const task = referenceTask({ resource: 'exclusive-test-resource', selectionReason: 'priority_then_created; dependencies_completed; exclusive_resource_available',
    lastVerified: null, evidence: null,
    comments: Array.from({ length: 10 }, () => ({ id: randomUUID(), kind: 'question', resolved: false, text: 'Outstanding question '.repeat(100), readBy: [] })),
    lastConfirmed: { action: 'operation_completed', factualAt: '2026-01-02T03:04:05.000Z', observedAt: '2026-01-02T03:05:06.000Z',
      recordedAt: '2026-01-02T03:06:07.000Z', evidence, runId: '33333333-3333-3333-3333-333333333333',
      by: { sessionUuid: '11111111-1111-1111-1111-111111111111', name: 'Observer' } } });
  const output = formatBounded({ ok: true, task }, { writeDetail: detailWriter(profile) });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
  const result = JSON.parse(output);
  assert.equal(result.task.role, task.role);
  assert.equal(result.task.resource, task.resource);
  assert.equal(result.task.selectionReason, task.selectionReason);
  for (const field of ['action', 'factualAt', 'observedAt', 'recordedAt', 'runId']) assert.equal(result.task.lastConfirmed[field], task.lastConfirmed[field]);
  assert.equal(result.task.lastConfirmed.byId, task.lastConfirmed.by.sessionUuid);
  assert.equal(result.task.lastConfirmed.evidence.jsonPointer, '/task/lastConfirmed/evidence');
  assert.equal(resolveFullPointer(profile, result.task.lastConfirmed.evidence), evidence);
  assert.equal(result.task.technicalAcceptance, null);
  assert.equal(result.task.evidence, null);
  assert.equal(result.task.unresolvedQuestions.count, 10);
});

test('initial resource identity must match the task before any run is linked', async (t) => {
  const loadedProfile = profileFixture(t);
  const modulePath = path.join(loadedProfile.root, 'resource-driver.mjs');
  fs.writeFileSync(modulePath, '// Injected synthetic inspection only.\n');
  const profile = { ...loadedProfile, runner: { module: modulePath } };
  const task = { id: 'vt-resource', resource: 'required-resource', run: null };
  const observed = receipt(profile, { ...task, run: { runId: 'run-resource' } });
  const inspect = () => inspectRun(profile, task, { runId: observed.runId, importDriver: async () => ({ inspectRun: async () => observed }) });
  await assert.rejects(inspect(), { code: 'RUN_IDENTITY_MISMATCH' });
  observed.resourceId = task.resource;
  assert.equal((await inspect()).resourceId, task.resource);
});

test('committed renewal number and expiry survive task summaries and essential output', t => {
  const profile = profileFixture(t);
  const assignment = { id: 'renewal-assignment', generation: 4,
    holder: { sessionUuid: '11111111-1111-1111-1111-111111111111', name: 'Existing owner' } };
  for (const [renewalNumber, expiresAt] of [
    [0, '2026-12-12T06:00:00.000+02:00'],
    [Number.MAX_SAFE_INTEGER, '2026-12-12T04:00:00.000Z'],
    [7, null],
  ]) {
    const task = referenceTask({ id: 'vt-renewal', role: 'Worker', assignmentGeneration: 8,
      assignment: { ...assignment, renewalNumber, expiresAt, preparation: true },
      run: null, evidence: null, lastVerified: null,
      comments: Array.from({ length: 3 }, (_, index) => ({
        id: 'question-' + index + '-' + 'q'.repeat(180), kind: 'question', resolved: false,
        text: 'Retained question '.repeat(100), readBy: [],
      })) });
    const original = structuredClone(task);
    const summary = summarizeTask(task, assignment.holder.sessionUuid);
    assert.equal(summary.assignment.renewalNumber, renewalNumber);
    assert.equal(summary.assignment.expiresAt, expiresAt);
    assert.equal(summary.assignment.preparation, true);
    assert.equal(summary.generation, 8);
    assert.equal(summary.assignment.generation, 4);
    for (const maxBytes of [2048, 1024]) {
      const output = formatBounded({ ok: true, task }, { maxBytes, writeDetail: detailWriter(profile) });
      assert.ok(Buffer.byteLength(output, 'utf8') <= maxBytes);
      const result = JSON.parse(output);
      assert.equal(result.shortened, true);
      assert.equal(Object.hasOwn(result.task, 'title'), maxBytes === 2048,
        'The fixture must exercise shortening and the essential fallback.');
      assert.equal(result.task.id, task.id);
      assert.equal(result.task.generation, 8);
      assert.equal(result.task.assignment.id, assignment.id);
      assert.equal(result.task.assignment.generation, 4);
      assert.equal(result.task.assignment.holderId, assignment.holder.sessionUuid);
      assert.equal(result.task.assignment.renewalNumber, renewalNumber);
      assert.equal(result.task.assignment.expiresAt, expiresAt);
      assert.equal(result.task.assignment.preparation, true);
      assert.equal(result.task.unresolvedQuestions.count, 3);
      const detailFile = path.join(profile.privateRoot, 'details', result.detail.slice(8) + '.json');
      assert.deepEqual(JSON.parse(fs.readFileSync(detailFile, 'utf8')).task, original);
      assert.deepEqual(task, original, 'Projection must not initialize or update the stored assignment.');
    }
  }
  const legacy = summarizeTask(referenceTask({ assignment }));
  assert.equal(Object.hasOwn(legacy.assignment, 'renewalNumber'), false);
  assert.equal(Object.hasOwn(legacy.assignment, 'expiresAt'), false);
  assert.equal(summarizeTask(referenceTask({ assignment: null })).assignment, null);
});
