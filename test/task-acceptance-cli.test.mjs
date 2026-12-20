import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

const ACTOR = { sessionUuid: '84f842cb-2671-4dcb-aec2-4c48da5ba672', name: 'Acceptance reader fixture' };
const OBSERVED_AT = '2033-05-18T03:33:20.000Z';

test('only CLI task next, task show and role next inline fitting acceptance', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-acceptance-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helperPath = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; this fixture never executes a helper.\n');
  fs.writeFileSync(helperPath, helperBytes);
  initializeProject(root, {
    id: 'acceptance-cli-fixture', helperPath,
    helperSha256: createHash('sha256').update(helperBytes).digest('hex'),
  });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.roles = [{ id: 'reviewer', capacity: 1 }];
  fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');
  const originalProfile = fs.readFileSync(profileFile);

  const task = {
    id: 'acceptance-read-fixture', projectId: profile.projectId, revision: 3,
    title: 'Read the agreed condition', role: 'reviewer', resource: null,
    state: 'open', priority: 2, assignment: null, assignmentGeneration: 0,
    blocker: null, run: null, dependencies: [], nextAction: 'Inspect the existing artifact',
    comments: [{ id: 'question-1', kind: 'question', resolved: false,
      text: 'Is the path confirmed 🌍?', readBy: [{ sessionUuid: ACTOR.sessionUuid }] }],
    createdAt: OBSERVED_AT, updatedAt: OBSERVED_AT,
    acceptance: {
      criterion: { type: 'sha256', artifact: 'artifacts/proof.json',
        expectedSha256: 'a'.repeat(64), description: 'Exact agreed bytes; preserve "quotes" and \\ paths.\n' },
      requiresAuthorAcceptance: true,
      review: { reference: 'requirements:original', optional: null },
    },
  };
  const originalTask = structuredClone(task);
  const calls = { opens: 0, closes: 0, next: 0, show: 0, role: 0, request: 0 };
  const options = {
    cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR.sessionUuid, NOMERA_SHIFT_AGENT: ACTOR.name },
    openStore: options => {
      calls.opens += 1;
      assert.equal(options.projectId, profile.projectId);
      assert.equal(options.adapter, 'sqlite');
      assert.equal(options.dbPath, path.join(fs.realpathSync.native(root), '.nomera-shift', 'coordination.sqlite'));
      return {
        nextTask(filters) {
          calls.next += 1;
          assert.equal(filters.actor.sessionUuid, ACTOR.sessionUuid);
          assert.equal(filters.personal, true);
          return { task: structuredClone(task), selection: { action: 'claim', basis: 'queue' } };
        },
        readSnapshot(read) { return read(); },
        handoffs() { return []; },
        getTask(id) {
          calls.show += 1;
          assert.equal(id, task.id);
          return structuredClone(task);
        },
        getRequest(id) {
          calls.request += 1;
          assert.equal(id, 'original-request');
          return { at: OBSERVED_AT,
            result: { requestId: id, eventSeq: 17, task: structuredClone(task) } };
        },
        close() { calls.closes += 1; },
      };
    },
    readRoleContext: (_options, roleIds, filters) => {
      calls.role += 1;
      assert.deepEqual(roleIds, ['reviewer']);
      assert.equal(filters.actor.sessionUuid, ACTOR.sessionUuid);
      return { tasks: [structuredClone(task)],
        candidates: [{ roleId: 'reviewer', task: structuredClone(task) }], observedAt: OBSERVED_AT };
    },
  };
  const commands = [
    { args: ['task', 'next'], inline: true },
    { args: ['task', 'show', task.id], inline: true },
    { args: ['role', 'next'], inline: true },
    { args: ['request', 'show', 'original-request'], inline: false },
  ];
  for (const { args, inline } of commands) {
    const result = await runCLI([...args, '--project', root], options);
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(result.output.endsWith('\n'));
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    const card = JSON.parse(result.output);
    assert.equal(card.ok, true);
    assert.equal(card.task.id, task.id);
    assert.equal(card.task.revision, task.revision);
    assert.equal(card.task.generation, task.assignmentGeneration);
    assert.equal(card.task.assignment, null);
    assert.equal(card.task.state, 'open');
    assert.equal(card.task.technicalAcceptance, null);
    assert.equal(card.task.authorAcceptance, null);
    assert.equal(card.task.unresolvedQuestions.count, 1);
    assert.equal(card.task.unresolvedQuestions.readCount, 1);
    assert.equal(card.task.unresolvedQuestions.items[0].text, task.comments[0].text);
    if (inline) assert.deepEqual(card.task.acceptance, task.acceptance);
    else {
      assert.equal(Object.hasOwn(card.task, 'acceptance'), false);
      assert.equal(card.kind, 'committed-request');
      assert.equal(card.requestId, 'original-request');
      assert.equal(card.eventSeq, 17);
    }
    if (args[0] === 'task' && args[1] === 'next') assert.equal(card.selection.action, 'claim');
    if (args[0] === 'role') {
      assert.equal(card.task.selectionReason.action, 'claim');
      assert.equal(card.task.selectionReason.roleId, task.role);
      assert.equal(card.asOf, OBSERVED_AT);
    }
    assert.match(card.detail, /^details:[0-9a-f-]{36}$/);
    const detail = JSON.parse(fs.readFileSync(
      path.join(root, '.nomera-shift', 'details', card.detail.slice(8) + '.json'), 'utf8'));
    assert.deepEqual(detail.task.acceptance, originalTask.acceptance);
    assert.deepEqual(detail.task.comments, originalTask.comments);
  }
  assert.deepEqual(calls, { opens: 3, closes: 3, next: 1, show: 1, role: 1, request: 1 });
  assert.deepEqual(task, originalTask);
  assert.deepEqual(fs.readFileSync(profileFile), originalProfile);
  assert.deepEqual(fs.readFileSync(helperPath), helperBytes);
  assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false,
    'Injected readers must not create a task database.');
});
