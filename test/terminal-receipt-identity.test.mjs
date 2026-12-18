import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { authorizeTaskOperation } from '../src/task-operations.mjs';
import { inspectTaskReviewEvidence, validateTaskVerification } from '../src/verification.mjs';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

for (const [decision, explicit] of [['accepted', true], ['rejected', true], ['accepted', false]]) {
  test('terminal events bind original request conditions: ' + decision + ', explicit assignment=' + explicit, t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-decision-replay-')));
    let store;
    t.after(() => {
      try { store?.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    });
    initializeProject(root, { id: 'decision-replay' });
    const person = name => ({ name, sessionUuid: randomUUID() });
    const holder = person('Worker'), reviewer = person('Reviewer'), author = person('Owner');
    const f = path.join(root, '.nomera-shift', 'profile.json');
    const config = JSON.parse(fs.readFileSync(f, 'utf8'));
    config.acceptance.manualReviewerSessionIds = [reviewer.sessionUuid];
    config.acceptance.authorSessionIds = [author.sessionUuid];
    fs.writeFileSync(f, JSON.stringify(config));
    fs.writeFileSync(path.join(root, 'review.txt'), 'The item is blue.\n');
    const id = 'item', profile = loadProject(root);
    store = openStore({ ...taskStoreOptions(profile), initialize: true,
      authorize: request => authorizeTaskOperation(profile, request),
      inspectReviewEvidence: request => inspectTaskReviewEvidence(profile, request),
      verifyEvidence: request => validateTaskVerification(profile, request),
    });
    const created = store.createTask({ id, title: 'Verify the item', acceptance: {
      criterion: { type: 'manual', description: 'The item is blue.' }, requiresAuthorAcceptance: true,
    } }, { actor: holder, requestId: randomUUID() });
    store.claimTask(id, {}, { actor: holder, requestId: randomUUID(), expectedRevision: created.revision,
      assignmentId: null, assignmentGeneration: 0 });
    const held = store.getTask(id);
    const fences = { assignmentId: held.assignment.id, assignmentGeneration: held.assignmentGeneration };
    const review = store.reviewTask(id, { decision: 'accepted', rationale: 'Checked the item colour.',
      artifactRef: 'review.txt' }, { actor: reviewer, requestId: randomUUID(), expectedRevision: held.revision, ...fences });
    const verification = { verification: { ref: 'review:' + review.requestId } };
    const finish = store.finishTask(id, verification, {
      actor: holder, requestId: randomUUID(), expectedRevision: review.revision, ...fences,
    });
    const feedback = { decision, evidence: 'fixture:validated' };
    const acceptance = store.recordAuthorAcceptance(id, feedback, {
      actor: author, requestId: randomUUID(), expectedRevision: finish.revision, ...(explicit ? fences : {}),
    });

    const history = () => store.events({ taskId: id, limit: 10 }).items;
    const events = history();
    const [finished, decided] = events.slice(-2);
    const final = store.getTask(id);
    assert.equal(final.state, decision === 'accepted' ? 'completed' : 'open');
    if (decision === 'rejected') {
      assert.equal(final.assignment, null);
      assert.equal(final.assignmentGeneration, held.assignmentGeneration + 1);
    }
    assert.equal(finished.action, 'technical_acceptance');
    assert.equal(decided.action, 'author_acceptance');
    assert.deepEqual([finished.details.assignmentGenerationBefore, decided.details.assignmentGenerationBefore,
      decided.details.requestAssignmentId], [held.assignmentGeneration, explicit ? held.assignmentGeneration : null,
      explicit ? held.assignment.id : null]);

    // Retry solely from immutable history. The assignment after rejection no longer exists.
    const completed = store.finishTask(id, verification, { actor: holder, requestId: finished.details.requestId,
      expectedRevision: finished.beforeRevision, assignmentId: finished.details.assignmentBefore,
      assignmentGeneration: finished.details.assignmentGenerationBefore }, { includeOutcome: true });
    assert.equal(completed.replayed, true);
    assert.deepEqual(completed.result, finish);
    const context = { actor: author, requestId: decided.details.requestId, expectedRevision: decided.beforeRevision,
      assignmentId: decided.details.requestAssignmentId, ...(decided.details.assignmentGenerationBefore === null
        ? {} : { assignmentGeneration: decided.details.assignmentGenerationBefore }) };
    const repeated = store.recordAuthorAcceptance(id, feedback, context, { includeOutcome: true });
    assert.equal(repeated.replayed, true);
    assert.deepEqual(repeated.result, acceptance);
    assert.throws(() => store.recordAuthorAcceptance(id, { ...feedback, evidence: 'other' }, context),
      { code: 'REQUEST_ID_CONFLICT' });
    assert.deepEqual(store.getTask(id), final);
    assert.deepEqual(history(), events);
  });
}
