import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detailWriter, formatBounded, readDetailPage } from '../src/format.mjs';

const ACTOR = '11111111-1111-4111-8111-111111111111';
const DETAIL = 'details:22222222-2222-4222-8222-222222222222';
const TIME = '2033-05-18T03:33:20.000Z';
const bytes = value => Buffer.byteLength(value, 'utf8');

function taskFixture(acceptance, changes = {}) {
  return {
    id: 'vt-acceptance', revision: 7, state: 'in_progress', role: 'review',
    resource: 'fixture-artifact', title: 'Review the same artifact', assignmentGeneration: 3,
    assignment: { id: 'assignment-current', generation: 3,
      holder: { sessionUuid: ACTOR, name: 'Reviewer' }, expiresAt: TIME },
    run: { runId: 'run-existing', state: 'completed',
      outcome: { exitCode: 0, signal: null, resultRef: 'artifacts/result.json' } },
    blocker: null, nextAction: 'Verify the existing result', evidence: 'verification:existing',
    lastVerified: { at: TIME }, authorAcceptance: { decision: 'approved', at: TIME },
    comments: [
      { id: 'question-read', kind: 'question', text: 'Read this evidence?', readBy: [{ sessionUuid: ACTOR }] },
      { id: 'question-open', kind: 'question', text: 'Confirm the result?', readBy: [] },
    ],
    acceptance,
    ...changes,
  };
}

function valueFor(task) {
  return {
    ok: true, requestId: 'request-fixture', eventSeq: 9,
    selection: { roleId: 'review', criticality: 'critical', scope: 'project',
      action: 'claim', reason: 'Uncovered review work' },
    task,
  };
}

function withoutAcceptance(value) {
  const result = structuredClone(value);
  delete result.task.acceptance;
  return result;
}

function assertIdentity(result, task) {
  assert.equal(result.task.id, task.id);
  assert.equal(result.task.revision, task.revision);
  assert.equal(result.task.role, task.role);
  assert.equal(result.task.generation, task.assignmentGeneration);
  assert.equal(result.task.assignment.id, task.assignment.id);
  assert.equal(result.task.assignment.generation, task.assignment.generation);
  assert.equal(result.task.assignment.holderId, ACTOR);
  assert.equal(result.task.run.id, task.run.runId);
  assert.equal(result.task.evidence, task.evidence);
}

test('complete fitting SHA and deployment acceptance preserve the baseline and default output', () => {
  const acceptances = [
    {
      criterion: { type: 'sha256', artifact: 'artifacts/result.json', expectedSha256: 'a'.repeat(64),
        description: 'Verify these exact bytes' },
      requiresAuthorAcceptance: true,
      authority: { owner: 'fixture-owner', decisionRequired: true },
    },
    {
      criterion: { type: 'deployment-manifest', deploymentId: 'fixture-release',
        manifestSha256: 'b'.repeat(64), bindingSha256: 'c'.repeat(64),
        expectedBinding: { manifestSha256: 'b'.repeat(64), targetRoot: 'release/fixture' },
        description: 'Verify the agreed target and manifest' },
      requiresAuthorAcceptance: false,
      authority: { scope: 'fixture-release', evidenceRequired: ['manifest', 'target'] },
    },
  ];
  for (const acceptance of acceptances) {
    const value = valueFor(taskFixture(acceptance));
    const original = structuredClone(value);
    const details = [];
    const writeDetail = full => { details.push(structuredClone(full)); return DETAIL; };
    const baseline = formatBounded(value, { actorId: ACTOR, writeDetail });
    const output = formatBounded(value, { actorId: ACTOR, writeDetail, includeAcceptance: true });
    const result = JSON.parse(output);
    assert.ok(bytes(output) <= 2048);
    assert.ok(output.endsWith('\n'));
    assert.equal(result.shortened, undefined);
    assert.deepEqual(result.task.acceptance, acceptance);
    assert.deepEqual(withoutAcceptance(result), JSON.parse(baseline));
    assert.deepEqual(result.selection, value.selection);
    assertIdentity(result, value.task);
    assert.equal(result.task.unresolvedQuestions.count, 2);
    assert.equal(result.task.unresolvedQuestions.readCount, 1);
    assert.deepEqual(result.task.authorAcceptance, value.task.authorAcceptance);
    assert.equal(result.task.technicalAcceptance.at, TIME);
    assert.deepEqual(details, [original, original], 'One unchanged full-detail write per call.');
    assert.equal(formatBounded(value, { actorId: ACTOR, writeDetail, includeAcceptance: false }), baseline);
    assert.equal(Object.hasOwn(JSON.parse(baseline).task, 'acceptance'), false);
    assert.deepEqual(value, original);
  }

  const absent = valueFor(taskFixture(undefined));
  delete absent.task.acceptance;
  const options = { actorId: ACTOR, writeDetail: () => DETAIL };
  assert.equal(formatBounded(absent, { ...options, includeAcceptance: true }), formatBounded(absent, options));
  const noTask = { ok: true, task: null, reason: 'No eligible task' };
  assert.equal(formatBounded(noTask, { includeAcceptance: true }), formatBounded(noTask));
});

test('acceptance admission counts escaped Unicode and the final LF at the exact byte boundary', () => {
  const acceptance = {
    criterion: { type: 'manual', description: 'Café ◆◆◆◆ 😀 "quoted" \\ line\r\nnext\tend' },
    requiresAuthorAcceptance: true,
    authority: { owner: 'fixture-owner' },
  };
  const value = valueFor(taskFixture(acceptance, {
    assignment: null, run: null, comments: [], lastVerified: null, authorAcceptance: null,
  }));
  const details = [];
  const options = { writeDetail: full => { details.push(structuredClone(full)); return DETAIL; } };
  const baseline = formatBounded(value, options);
  const withCompleteAcceptance = () => {
    const response = JSON.parse(baseline);
    response.task.acceptance = structuredClone(acceptance);
    return JSON.stringify(response) + '\n';
  };
  const padding = 2048 - bytes(withCompleteAcceptance());
  assert.ok(padding > 0, 'The fixture must have room to reach the exact boundary.');
  acceptance.criterion.description += 'x'.repeat(padding);
  const expected = withCompleteAcceptance();
  assert.equal(bytes(expected.slice(0, -1)), 2047);
  assert.equal(bytes(expected), 2048);
  const exact = formatBounded(value, { ...options, includeAcceptance: true });
  assert.equal(bytes(exact), 2048);
  assert.deepEqual(JSON.parse(exact), JSON.parse(expected));
  assert.deepEqual(JSON.parse(exact).task.acceptance, acceptance);

  acceptance.criterion.description += 'x';
  assert.equal(bytes(withCompleteAcceptance()), 2049);
  const over = formatBounded(value, { ...options, includeAcceptance: true });
  assert.equal(over, baseline, 'Acceptance must not displace or further shorten the baseline.');
  assert.equal(Object.hasOwn(JSON.parse(over).task, 'acceptance'), false);
  assert.deepEqual(details.at(-1), value, 'The full one-byte-over value still reaches the detail writer.');
  assert.equal(details.length, 3);
});

test('shortened and essential baselines keep whole acceptance optional and full details recoverable', t => {
  const small = { criterion: 'Read the exact retained result', requiresAuthorAcceptance: true };
  const shortenedValue = valueFor(taskFixture(small, { title: 'Artifact verification '.repeat(400) }));
  const fixedOptions = { actorId: ACTOR, writeDetail: () => DETAIL };
  const shortenedBaseline = JSON.parse(formatBounded(shortenedValue, fixedOptions));
  assert.equal(shortenedBaseline.shortened, true);
  assert.equal(Object.hasOwn(shortenedBaseline.task, 'title'), true, 'Reach the shortening loop, not essential view.');
  const shortened = JSON.parse(formatBounded(shortenedValue, { ...fixedOptions, includeAcceptance: true }));
  assert.deepEqual(shortened.task.acceptance, small);
  assert.deepEqual(withoutAcceptance(shortened), shortenedBaseline);
  assert.deepEqual(shortened.selection, shortenedValue.selection);

  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-acceptance-format-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = { root, privateRoot: path.join(root, '.nomera-shift') };
  const oversized = {
    criterion: { type: 'sha256', artifact: 'artifacts/result.json', expectedSha256: 'd'.repeat(64),
      description: 'Complete criterion 😀 "without abbreviation"\n'.repeat(300) },
    requiresAuthorAcceptance: true,
    authority: { owner: 'fixture-owner', retainExactly: ['criterion', 'assignment', 'evidence'] },
  };
  const task = {
    id: 'vt-12345678-1234-1234-1234-123456789abc', revision: 7, state: 'in_progress',
    role: 'Technical reviewer 🌍', title: 'Artifact verification '.repeat(400), assignmentGeneration: 2,
    assignment: { id: '22222222-2222-2222-2222-222222222222', generation: 2,
      holder: { sessionUuid: ACTOR, name: 'Worker' } },
    run: { runId: '33333333-3333-3333-3333-333333333333', state: 'completed',
      inspection: { outcome: { exitCode: 0, signal: null, resultRef: 'artifacts/result.json' } } },
    blocker: null, nextAction: 'Verify the result '.repeat(200),
    evidence: 'verification:44444444-4444-4444-4444-444444444444',
    comments: [1, 2, 3].map(index => ({
      id: '77777777-7777-4777-8777-77777777777' + index, kind: 'question', resolved: false,
      text: 'Unanswered question 🌍 '.repeat(100),
      readBy: index === 1 ? [{ sessionUuid: ACTOR }] : [],
    })),
    lastVerified: { at: '2026-12-05T21:00:00.000Z' }, authorAcceptance: null, acceptance: oversized,
  };
  const value = { ok: true, requestId: '55555555-5555-5555-5555-555555555555', task };
  const original = structuredClone(value);
  const save = detailWriter(profile);
  let writes = 0;
  const output = formatBounded(value, {
    actorId: ACTOR, maxBytes: 1024, includeAcceptance: true,
    writeDetail: full => { writes += 1; assert.deepEqual(full, original); return save(full); },
  });
  const result = JSON.parse(output);
  assert.ok(bytes(output) <= 1024);
  assert.equal(result.shortened, true);
  assert.equal(Object.hasOwn(result.task, 'title'), false, 'Reach the essential-view return.');
  assert.equal(Object.hasOwn(result.task, 'acceptance'), false);
  assertIdentity(result, task);
  assert.equal(result.task.unresolvedQuestions.count, 3);
  assert.equal(result.task.unresolvedQuestions.readCount, 1);
  assert.equal(result.task.unresolvedQuestions.omitted, 3);
  assert.equal(result.task.technicalAcceptance.at, task.lastVerified.at);
  assert.equal(result.task.authorAcceptance, null);
  assert.equal(writes, 1);
  assert.equal(output, formatBounded(value, {
    actorId: ACTOR, maxBytes: 1024, writeDetail: () => result.detail,
  }));
  assert.deepEqual(value, original);

  const directory = path.join(profile.privateRoot, 'details');
  const stored = fs.readFileSync(path.join(directory, result.detail.slice(8) + '.json'));
  assert.equal(fs.readdirSync(directory).length, 1);
  const chunks = [];
  let offset = 0;
  for (let pages = 0; ; pages += 1) {
    assert.ok(pages <= Math.ceil(stored.length / 509) + 1, 'Detail reconstruction must terminate.');
    const page = readDetailPage(profile, result.detail, { offset });
    assert.equal(page.offset, offset);
    assert.equal(page.totalBytes, stored.length);
    const chunk = Buffer.from(page.chunk, 'utf8');
    assert.deepEqual(chunk, stored.subarray(offset, offset + chunk.length));
    chunks.push(chunk);
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, offset + chunk.length);
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  const recovered = Buffer.concat(chunks);
  assert.deepEqual(recovered, stored);
  assert.deepEqual(JSON.parse(recovered.toString('utf8')), original);
});
