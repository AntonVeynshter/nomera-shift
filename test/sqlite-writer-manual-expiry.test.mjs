import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createWriterTrace, phaseCounts } from './support/sqlite-writer-trace.mjs';

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

// Intended destination: test/sqlite-writer-manual-expiry.test.mjs.
// Controlled expiry follows a real selected-target read in the initial read
// plan or cached writer plan. The UTC lease clock and original budget stay distinct.
test('SQLite manual finish review events preserve original deadlines in initial and retained views', t => {
  const refusals = [];
  for (const expiryPhase of ['initial-read', 'cached-writer']) {
    const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-manual-writer-expiry-'));
    const handles = [];
    let restore = () => {};
    t.after(() => {
      restore();
      const failures = [];
      for (const handle of handles.toReversed()) {
        try { handle.close(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, 'Fixture storage cleanup failed.');
      rmSync(directory, { recursive: true, force: true });
    });

    const holder = { sessionUuid: randomUUID(), name: 'Manual finish holder', role: null };
    const reviewer = { sessionUuid: randomUUID(), name: 'Independent fixture reviewer', role: null };
    const context = (actor, requestId, task) => ({
      actor, requestId,
      ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
        assignmentGeneration: task.assignmentGeneration } : {}),
    });
    const fixedUtc = 2000000000000;
    const transactions = new WeakMap();
    let primaryDatabase = null;
    let remaining = 2000, budgetSamples = 0, expiryTransitions = 0;
    let initialTargetReads = 0, replanTargetReads = 0, writerLedgerReads = 0, initialTargetNative = null;
    let selectedRequestChecked = false;
    let finishAuthorizations = 0, reviewAuthorizations = 0, verifications = 0;
    const trace = [];
    const now = () => {
      const phase = primaryDatabase ? transactions.get(primaryDatabase) : null;
      const atSelectedTarget = expiryPhase === 'initial-read'
        ? phase === 'read' && initialTargetReads === 1
        : phase === 'write' && replanTargetReads === 1;
      // The receipt TTL also samples UTC. Only expire on the operation clock
      // after the original request has been checked inside this target view.
      if (atSelectedTarget && selectedRequestChecked && expiryTransitions === 0) {
        // Expire after the selected target has actually returned. For the writer
        // case, the stale-ledger rejection and its classification already ran.
        if (expiryPhase === 'cached-writer') assert.ok(writerLedgerReads >= 2);
        expiryTransitions++;
        remaining = 0;
        trace.push(expiryPhase === 'initial-read'
          ? 'expire-at-initial-utc-observation' : 'expire-at-replan-utc-observation');
      }
      return fixedUtc;
    };
    const settings = {
      dbPath: join(directory, 'coordination.sqlite'),
      projectId: 'manual-writer-expiry',
      now,
      leaseMs: 60000,
    };
    const evidence = Buffer.from('checked', 'utf8');
    const evidencePath = join(directory, 'evidence.txt');
    writeFileSync(evidencePath, evidence, { flag: 'wx' });
    const artifact = {
      ref: 'fixture:manual-expiry-evidence', realPath: evidencePath,
      sha256: createHash('sha256').update(evidence).digest('hex'), bytes: evidence.length,
    };
    let inspections = 0;
    const peer = openStore({
      ...settings, initialize: true,
      authorize: ({ action, actor }) => {
        if (action === 'technical_review') return actor.sessionUuid === reviewer.sessionUuid;
        if (action === 'finish') return actor.sessionUuid === holder.sessionUuid;
        return undefined;
      },
      inspectReviewEvidence: () => { inspections++; return { ...artifact }; },
    });
    handles.push(peer);
    const created = committedTask(peer, peer.createTask({
      id: 'manual-expiry-task', title: 'Keep the accepted review after deadline refusal',
      resource: 'manual-review-resource',
      acceptance: { criterion: { type: 'manual', description: 'Read the actual fixture evidence.' } },
    }, context(holder, 'manual-setup-create')));
    const claimed = committedTask(peer, peer.claimTask(created.id, {}, context(holder, 'manual-setup-claim', created)));
    const reviewRequestId = 'manual-setup-review';
    const reviewResult = peer.reviewTask(claimed.id, {
      decision: 'accepted', rationale: 'Read the fixture evidence; criterion established.',
      artifactRef: artifact.ref,
    }, context(reviewer, reviewRequestId, claimed));
    const reviewed = committedTask(peer, reviewResult);
    const reviewRecord = reviewed.currentTechnicalReview;
    const beforeReviewReceipt = peer.getRequest(reviewRequestId);
    const beforeEvents = peer.events({}).items;
    assert.equal(inspections, 1);
    assert.equal(beforeEvents.length, 3);
    assert.equal(reviewRecord.decision, 'accepted');
    assert.equal(reviewRecord.ref, 'review:' + reviewRequestId);
    assert.deepEqual(reviewed.assignment, claimed.assignment);

    const requestId = 'manual-finish-original';
    const peerRequestId = 'manual-finish-unrelated-peer';
    const sqlRequestId = encodeSqlString(requestId);
    const sqlReviewId = encodeSqlString(reviewRequestId);
    const sqlTaskId = encodeSqlString(reviewed.id);
    const input = { verification: { ref: reviewRecord.ref } };
    const ctx = context(holder, requestId, reviewed);
    const originalIntent = structuredClone({ input, context: ctx });
    const operationContext = {
      remainingMs() {
        assert.equal(this, operationContext, 'Every observation uses the original context object.');
        budgetSamples++;
        return remaining;
      },
    };
    let peerResult, peerTask;
    let writer;

    const originalExec = DatabaseSync.prototype.exec;
    const originalPrepare = DatabaseSync.prototype.prepare;
    const writerTrace = createWriterTrace();
    let writerBegins = 0, writerCommits = 0, writerRollbacks = 0, readRollbacks = 0, reviewEventReads = 0;
    const requestLookups = [];
    let failure;
    restore = () => {
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.prepare = originalPrepare;
    };
    try {
      // Observe cached statements from their first preparation during openStore.
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = originalPrepare.call(this, sql);
        const database = this;
        if (sql === 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return {
          get(id) {
            const row = statement.get(id);
            if (id === sqlRequestId && primaryDatabase === null) {
              assert.equal(row, undefined, 'The original finish receipt observation is a real miss.');
              primaryDatabase = database;
            }
            if (database === primaryDatabase) {
              assert.equal(id, sqlRequestId, 'Review proof must not depend on a retained receipt.');
              requestLookups.push(id);
              if (expiryPhase === 'initial-read' ? initialTargetReads === 1 : replanTargetReads === 1) {
                selectedRequestChecked = true;
              }
            }
            return row;
          },
        };
        if (sql === 'SELECT seq,task_id,request_id,subject_kind,digest,operation,actor_id,at,json FROM events WHERE request_id=?') return {
          get(id) {
            const row = statement.get(id);
            if (database === primaryDatabase && id === sqlReviewId) {
              reviewEventReads++;
              assert.equal(transactions.get(database), 'read');
              assert.equal(row?.operation, 'technical_review');
              assert.equal(row.seq, reviewResult.eventSeq, 'The original permanent review is the proof.');
            }
            return row;
          },
        };
        if (sql === 'SELECT value FROM meta WHERE key=?') return {
          get(key) {
            const row = statement.get(key);
            if (database === primaryDatabase && transactions.get(database) === 'write' && key === 'ledger') {
              writerLedgerReads++;
              assert.equal(JSON.parse(row.value).seq, beforeEvents.length + 1);
            }
            return row;
          },
        };
        const normalized = sql.replace(/\s+/g, ' ').trim();
        if (/^SELECT id,native_revision,json,comments_count,run_history_count FROM tasks WHERE id IN \([?,]+\)$/.test(normalized)) return {
          all(...ids) {
            const rows = statement.all(...ids);
            if (database === primaryDatabase && ids.includes(sqlTaskId)) {
              const row = rows.find(value => value.id === sqlTaskId);
              assert.ok(row);
              assert.equal(JSON.parse(row.json).id, reviewed.id);
              if (transactions.get(database) === 'write') {
                assert.equal(row.native_revision, initialTargetNative);
                replanTargetReads++;
                assert.equal(replanTargetReads, 1);
                trace.push('replan-complete-target-returned');
              } else if (initialTargetNative === null) {
                initialTargetNative = row.native_revision;
                initialTargetReads++;
                trace.push('initial-complete-target-returned');
              }
            }
            return rows;
          },
        };
        return statement;
      };

      writer = openStore({
        ...settings, operationContext,
        authorize(observation) {
          assert.notEqual(transactions.get(primaryDatabase), 'write',
            'External authorization must not be called again inside the retained writer.');
          if (observation.action === 'finish') {
            finishAuthorizations++;
            assert.equal(finishAuthorizations, 1);
            assert.equal(observation.actor.sessionUuid, holder.sessionUuid);
            assert.deepEqual(observation.input, input);
            if (expiryPhase === 'cached-writer') {
              // This unassigned peer preserves the held task and its review but advances
              // the real named-resource record, requiring a genuine guarded replan.
              peerResult = peer.createTask({
                id: 'manual-unrelated-peer', title: 'Advance the ledger without changing the reviewed task',
                acceptance: 'Preserve this independent committed effect.', resource: reviewed.resource,
              }, context(holder, peerRequestId));
              peerTask = committedTask(peer, peerResult);
            }
            return true;
          }
          assert.equal(observation.action, 'technical_review');
          reviewAuthorizations++;
          assert.equal(reviewAuthorizations, 1);
          assert.equal(observation.actor.sessionUuid, reviewer.sessionUuid);
          assert.equal(observation.input.consumeReviewRef, reviewRecord.ref);
          return true;
        },
        verifyEvidence(observation) {
          assert.notEqual(transactions.get(primaryDatabase), 'write',
            'External evidence verification must not be repeated inside the writer.');
          verifications++;
          assert.equal(verifications, 1);
          assert.deepEqual(observation.reviewRecord, reviewRecord);
          assert.equal(observation.actor.sessionUuid, holder.sessionUuid);
          return true;
        },
      });
      handles.push(writer);

      // Keep connection setup outside the operation transaction trace.
      DatabaseSync.prototype.exec = function (sql) {
        const prior = transactions.get(this);
        const result = originalExec.call(this, sql);
        writerTrace.record(this, sql);
        if (this === primaryDatabase && sql.startsWith('SAVEPOINT shift_writer_domain_')) trace.push('domain-start');
        if (this === primaryDatabase && sql.startsWith('ROLLBACK TO SAVEPOINT shift_writer_domain_')) trace.push('domain-rollback');
        if (sql === 'BEGIN' || sql === 'BEGIN IMMEDIATE') {
          transactions.set(this, sql === 'BEGIN IMMEDIATE' ? 'write' : 'read');
          if (this === primaryDatabase && sql === 'BEGIN IMMEDIATE') {
            writerBegins++;
            trace.push('writer-begin');
          }
        } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          transactions.delete(this);
          if (this === primaryDatabase && prior === 'write') {
            if (sql === 'COMMIT') {
              writerCommits++;
              const phases = writerTrace.counts(this);
              trace.push(phases.cancellationCommits > 0 ? 'writer-cancellation-commit'
                : phases.domainCommits > 0 ? 'writer-domain-commit' : 'writer-admission-commit');
            } else { writerRollbacks++; trace.push('writer-rollback'); }
          } else if (this === primaryDatabase && prior === 'read' && sql === 'ROLLBACK') {
            readRollbacks++;
            trace.push('read-rollback');
          }
        }
        return result;
      };
      try { writer.finishTask(reviewed.id, input, ctx); } catch (error) { failure = error; }
      const cached = expiryPhase === 'cached-writer';
      assert.equal(expiryTransitions, 1, 'The original context expires after the real selected-target read.');
      assert.equal(initialTargetReads, 1);
      assert.equal(replanTargetReads, cached ? 1 : 0);
      assert.equal(remaining, 0);
      assert.ok(budgetSamples > 1);
      assert.equal(writerBegins, cached ? 2 : 0);
      assert.equal(writerCommits, cached ? 2 : 0);
      assert.equal(writerRollbacks, 0, 'Initial expiry starts no writer; domain expiry cancels under its retained writer.');
      assert.deepEqual(phaseCounts(writerTrace.counts(primaryDatabase)), cached ? {
        writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
        domainStarts: 1, domainRollbacks: 1, domainCommits: 0,
        admissionCommits: 1, cancellationCommits: 1,
      } : writerTrace.emptyCounts(),
      'Original-budget expiry has no domain commit; registration and same-writer cancellation remain visible.');
      assert.equal(readRollbacks, cached ? 0 : 1, 'The failed initial read transaction has actually rolled back.');
      assert.equal(transactions.has(primaryDatabase), false);
      assert.equal(reviewEventReads, cached ? 1 : 0,
        'Expiry prevents the review event read inside the affected transaction.');
      assert.ok(requestLookups.filter(id => id === sqlRequestId).length >= (cached ? 3 : 2));
      assert.deepEqual(trace, cached ? [
        'initial-complete-target-returned', 'writer-begin', 'writer-admission-commit',
        'writer-begin', 'domain-start', 'replan-complete-target-returned',
        'expire-at-replan-utc-observation', 'domain-rollback', 'writer-cancellation-commit',
      ] : [
        'initial-complete-target-returned', 'expire-at-initial-utc-observation', 'read-rollback',
      ]);
      assert.deepEqual({ input, context: ctx }, originalIntent);
    } finally { restore(); }

    const cached = expiryPhase === 'cached-writer';
    assert.equal(finishAuthorizations, 1);
    assert.equal(reviewAuthorizations, cached ? 1 : 0);
    assert.equal(verifications, cached ? 1 : 0);
    assert.equal(inspections, 1);
    assert.deepEqual(peer.getTask(reviewed.id), reviewed);
    assert.deepEqual(peer.getRequest(reviewRequestId), beforeReviewReceipt);
    if (cached) {
      assert.deepEqual(peer.getTask('manual-unrelated-peer'), peerTask);
      assert.deepEqual(peer.getRequest(peerRequestId).result, peerResult);
    } else {
      assert.equal(peerResult, undefined);
      assert.equal(peer.getRequest(peerRequestId), null);
    }
    assert.equal(peer.getRequest(requestId), null);
    const afterEvents = peer.events({}).items;
    assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents);
    assert.equal(afterEvents.length, beforeEvents.length + (cached ? 1 : 0));
    if (cached) assert.equal(afterEvents.at(-1).details.requestId, peerRequestId);
    assert.equal(afterEvents.some(event => event.action === 'technical_acceptance'), false);

    // Scope restoration permits the existing one-shot exhausted-budget receipt
    // observation after actual cleanup, without authorizing a fresh mutation.
    assert.deepEqual(writer.getRequest(reviewRequestId), beforeReviewReceipt);
    assert.equal(writer.getRequest(requestId), null);
    assert.throws(() => writer.finishTask(reviewed.id, input, ctx),
      error => error?.code === 'RUN_DEADLINE_EXCEEDED');
    assert.equal(finishAuthorizations, 1);
    assert.equal(reviewAuthorizations, cached ? 1 : 0);
    assert.equal(verifications, cached ? 1 : 0);
    const probe = new DatabaseSync(settings.dbPath);
    try {
      probe.exec('PRAGMA busy_timeout = 0');
      probe.exec('BEGIN IMMEDIATE');
      for (const [table, expected] of [
        ['tasks', cached ? 2 : 1], ['resources', 1],
        ['events', cached ? 4 : 3], ['receipts', cached ? 4 : 3],
      ]) {
        assert.equal(probe.prepare('SELECT count(*) AS count FROM ' + table).get().count, expected);
      }
      probe.exec('ROLLBACK');
    } finally { probe.close(); }

    t.diagnostic(JSON.stringify({ expiryPhase, refusal: failure?.code, writerBegins, writerCommits,
      writerRollbacks, readRollbacks, replanTargetReads, reviewEventReads, finishAuthorizations,
      reviewAuthorizations, verifications, expiryTransitions }));
    // Keep both transitions and every effect/cleanup control observable on RED.
    refusals.push({ expiryPhase, code: failure?.code });
  }
  assert.deepEqual(refusals, [
    { expiryPhase: 'initial-read', code: 'RUN_DEADLINE_EXCEEDED' },
    { expiryPhase: 'cached-writer', code: 'RUN_DEADLINE_EXCEEDED' },
  ], 'Review event reads inside either active transaction retain ordinary deadline semantics.');
});
