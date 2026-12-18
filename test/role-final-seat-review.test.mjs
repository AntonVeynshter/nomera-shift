import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openStore } from '../src/store.mjs';

const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? {
    expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}),
});

function contender(settings, task, actor) {
  const ctx = context(actor, task);
  const child = fork(fileURLToPath(new URL('./claim-worker.mjs', import.meta.url)), [
    settings.dbPath, settings.projectId, task.id, JSON.stringify(ctx),
    JSON.stringify({ adapter: 'sqlite', initialize: false, rolePolicies: settings.rolePolicies }),
  ], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let response, stderr = '', resultCount = 0, readyCount = 0, receivedAt = null;
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.stdout.resume();
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-8192); });
  child.on('message', message => {
    if (message.stage === 'ready') { readyCount++; readyResolve(message); }
    if (message.stage === 'result') { resultCount++; response = message; receivedAt = performance.now(); }
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', error => { readyReject(error); reject(error); });
    child.once('close', (exitCode, signal) => {
      if (exitCode !== 0 || signal || !response) {
        const error = new Error(`contender ${child.pid} exited ${exitCode}/${signal}: ${stderr}`);
        readyReject(error); reject(error);
      } else resolve({ ...response, exitCode, signal, stderr, resultCount, readyCount, receivedAt });
    });
  });
  // A startup failure can occur before the parent finishes the ready barrier.
  done.catch(() => {});
  ready.catch(() => {});
  return { child, ready, done, ctx, task, actor, hasResult: () => resultCount !== 0 };
}

test('thirty independent processes contend for one role seat across thirty different tasks',
  { timeout: 60000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'shift-role-final-seat-'));
    const settings = {
      dbPath: join(dir, 'authority.sqlite'), projectId: 'role-final-seat-review',
      initialize: true, rolePolicies: { 'final-seat': { capacity: 1 } },
    };
    const store = openStore(settings);
    const children = [];
    t.after(async () => {
      for (const entry of children) {
        if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill();
      }
      await Promise.allSettled(children.map(entry => entry.done));
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const author = person('Fixture author');
    const creations = Array.from({ length: 30 }, (_, index) => store.createTask({
      title: `Independent role contender ${index}`,
      acceptance: 'Retain at most one live productive holder for the shared role.',
      role: 'final-seat',
    }, context(author)));
    const tasks = creations.map(receipt => {
      assert.equal(receipt.target.kind, 'task');
      const task = store.getTask(receipt.target.id);
      assert.equal(task.revision, receipt.revision);
      return task;
    });
    const actors = tasks.map((_, index) => person(`Contender ${index}`));
    assert.equal(new Set(tasks.map(task => task.id)).size, 30);
    assert.equal(new Set(actors.map(actor => actor.sessionUuid)).size, 30);
    for (const task of tasks) {
      assert.equal(task.state, 'open');
      assert.equal(task.assignment, null);
      assert.equal(task.assignmentGeneration, 0);
      assert.equal(task.resource, null);
      assert.deepEqual(task.dependencies, []);
    }
    const beforeEvents = store.events({ limit: 1000 }).items;

    for (let index = 0; index < tasks.length; index++) {
      children.push(contender(settings, tasks[index], actors[index]));
    }
    const ready = await Promise.all(children.map(entry => entry.ready));
    assert.equal(new Set(ready.map(item => item.pid)).size, 30);
    assert.ok(ready.every(item => item.pid !== process.pid));
    assert.ok(children.every(entry => !entry.hasResult()), 'all clients wait for the common go barrier');
    assert.equal(new Set(children.map(entry => entry.ctx.requestId)).size, 30);
    const releasedUtc = new Date().toISOString();
    const releasedAt = performance.now();
    for (const entry of children) entry.child.send('go');
    const outcomes = await Promise.all(children.map(entry => entry.done));
    t.diagnostic(JSON.stringify({
      clients: outcomes.length, distinctTasks: tasks.length,
      releasedUtc,
      outcomes: outcomes.map((item, index) => ({
        pid: item.pid, taskId: tasks[index].id, requestId: children[index].ctx.requestId,
        ok: item.ok, code: item.code ?? null, exitCode: item.exitCode, signal: item.signal,
        receivedAfterReleaseMs: item.receivedAt - releasedAt, stderr: item.stderr,
      })),
    }));

    assert.equal(outcomes.filter(item => item.ok).length, 1);
    assert.equal(outcomes.filter(item => !item.ok && item.code === 'ROLE_BUSY').length, 29);
    assert.ok(outcomes.every(item => item.resultCount === 1 && item.readyCount === 1));
    assert.ok(outcomes.every((item, index) => item.pid === ready[index].pid));
    const winnerIndex = outcomes.findIndex(item => item.ok);
    const current = tasks.map(task => store.getTask(task.id));
    const winner = current[winnerIndex];
    assert.equal(current.filter(task => task.assignment !== null).length, 1);
    assert.equal(winner.revision, 2);
    assert.equal(winner.assignmentGeneration, 1);
    assert.equal(winner.assignment.holder.sessionUuid, actors[winnerIndex].sessionUuid);
    assert.ok(Date.parse(winner.assignment.expiresAt) > Date.now(), 'winning lease remains live');
    const won = outcomes[winnerIndex].result;
    assert.equal(Object.hasOwn(won, 'task'), false);
    assert.equal(won.target.id, winner.id);
    assert.equal(won.revision, winner.revision);
    assert.equal(won.result.assignmentId, winner.assignment.id);
    assert.equal(won.result.assignmentGeneration, winner.assignmentGeneration);
    assert.equal(won.result.expiresAt, winner.assignment.expiresAt);
    assert.equal(won.result.renewalNumber, winner.assignment.renewalNumber);
    assert.equal(won.result.state, winner.state);

    for (let index = 0; index < current.length; index++) {
      const receipt = store.getRequest(children[index].ctx.requestId);
      if (index === winnerIndex) assert.deepEqual(receipt.result, outcomes[index].result);
      else {
        assert.deepEqual(current[index], tasks[index], 'losing task remains byte-equivalent data');
        assert.equal(receipt, null, 'a refusal has no success receipt');
      }
    }
    const afterEvents = store.events({ limit: 1000 }).items;
    assert.equal(afterEvents.length, beforeEvents.length + 1);
    assert.equal(afterEvents.filter(event => event.action === 'claim').length, 1);
    assert.equal(afterEvents.at(-1).seq, won.eventSeq);
    assert.equal(afterEvents.at(-1).taskId, winner.id);
    const replay = store.claimTask(winner.id, {}, children[winnerIndex].ctx);
    assert.deepEqual(replay, outcomes[winnerIndex].result);
    assert.equal(store.getTask(winner.id).assignment.expiresAt, winner.assignment.expiresAt);
    assert.deepEqual(store.events({ limit: 1000 }).items, afterEvents);
    assert.equal(store.nextTask({ role: 'final-seat', actor: person('Later contender') }), null);
  });
