import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { inspectRun as inspectOperation } from '../src/lifecycle.mjs';
import { loadReservation } from '../src/lifecycle-internal.mjs';

const BIN = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const OWNER = { sessionUuid: '83ea734c-a248-4dde-bd68-15a04d28bdb8', name: 'Imported launch holder', role: null };
const FOREIGN = { sessionUuid: 'a4ea5752-142c-43c1-817c-e5f60e963f6b', name: 'Other launch holder', role: null };
const RESOURCE = 'imported-launch-cpu';
const ARTIFACT = Buffer.from('One imported-holder launch.\n');
const hash = value => createHash('sha256').update(value).digest('hex');

async function waitFor(probe, description, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await probe();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  const details = typeof description === 'function' ? description() : description;
  assert.fail('Timed out waiting for ' + details + '.');
}

function counter(root) {
  const directory = path.join(root, 'independent-counter');
  if (!fs.existsSync(directory)) return { entries: [], exits: [] };
  const events = fs.readdirSync(directory).filter(name => name.endsWith('.jsonl')).flatMap(name => {
    const value = fs.readFileSync(path.join(directory, name), 'utf8');
    return value.slice(0, value.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(JSON.parse);
  });
  return { entries: events.filter(event => event.event === 'entry'), exits: events.filter(event => event.event === 'exit') };
}

function fixture(t, uppercase) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-imported-holder-launch-')));
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  const f = { root, projectRoot, passed: false };
  t.after(async () => {
    if (fs.existsSync(path.join(projectRoot, '.nomera-shift', 'operations'))) {
      fs.writeFileSync(path.join(projectRoot, 'release.txt'), 'Release own fixture.\n');
      try {
        await waitFor(() => {
          const observed = counter(projectRoot);
          return observed.entries.length > 0 && observed.entries.every(entry =>
            observed.exits.some(exit => exit.invocationId === entry.invocationId));
        }, 'this fixture payload to exit', 15000);
        const runId = f.readTask().run?.runId;
        assert.ok(runId, 'The launched fixture must retain its actual Store run.');
        await waitFor(async () => {
          const observed = await inspectOperation({ projectRoot, runId });
          return ['succeeded', 'failed'].includes(observed.state) ? observed : false;
        }, 'this fixture terminal receipt', 15000);
      } catch (error) {
        t.diagnostic(error.message);
        f.passed = false;
      }
    }
    if (f.passed) {
      fs.rmSync(root, { recursive: true, force: true });
      assert.equal(fs.existsSync(root), false);
    } else t.diagnostic('Failure evidence retained: ' + root);
  });

  const profile = initializeProject(projectRoot, { id: 'imported-holder-launch-fixture' });
  // Independent witnesses record real entries even if a duplicate would fail
  // its artifact write. The payload never imports Shift or reads its receipts.
  const payload = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { randomUUID } from 'node:crypto';",
    "const root = process.argv[2], invocationId = randomUUID();",
    "const directory = path.join(root, 'independent-counter');",
    "fs.mkdirSync(directory, { recursive: true });",
    "const file = path.join(directory, invocationId + '.jsonl');",
    "const record = (event, flags) => {",
    "  const fd = fs.openSync(file, flags, 0o600);",
    "  try { fs.writeFileSync(fd, JSON.stringify({ event, invocationId, pid: process.pid, parentPid: process.ppid }) + '\\n'); fs.fsyncSync(fd); }",
    "  finally { fs.closeSync(fd); }",
    "};",
    "record('entry', 'wx');",
    "try {",
    "  const deadline = Date.now() + 60000;",
    "  while (!fs.existsSync(path.join(root, 'release.txt')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));",
    "  if (!fs.existsSync(path.join(root, 'release.txt'))) throw Error('Fixture release timed out.');",
    "  fs.writeFileSync(path.join(root, 'artifact.txt'), 'One imported-holder launch.\\n', { flag: 'wx' });",
    "} catch { process.exitCode = 28; }",
    "finally { record('exit', 'a'); }",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(projectRoot, 'payload.mjs'), payload);
  const commandBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, executable: process.execPath, args: ['payload.mjs', projectRoot], cwd: '.',
    resourceId: RESOURCE,
    inputs: [{ ref: 'payload.mjs', sha256: hash(payload), bytes: Buffer.byteLength(payload) }],
    artifacts: ['artifact.txt'], resultRef: 'artifact.txt',
  }) + '\n');
  fs.writeFileSync(path.join(projectRoot, 'command.json'), commandBytes);
  const declared = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
  declared.runner = { adapter: 'local', commands: { 'command.json': hash(commandBytes) } };
  fs.writeFileSync(profile.profileFile, JSON.stringify(declared) + '\n');
  const profileBytes = fs.readFileSync(profile.profileFile);
  const options = { dbPath: profile.dbPath, projectId: profile.projectId };
  const source = createSqliteClient({ ...options, dbPath: path.join(root, 'seed.sqlite') });
  const target = createSqliteClient(options);
  let task;
  try {
    source.call('init');
    const snapshot = source.call('snapshot');
    const now = Date.now(), at = new Date(now).toISOString();
    task = {
      id: 'imported-launch-holder', projectId: profile.projectId, revision: 1,
      title: 'Launch once as the same imported holder', state: 'in_progress', priority: 2,
      role: null, resource: RESOURCE, dependencies: [],
      acceptance: { criterion: { type: 'sha256', artifact: 'artifact.txt', expectedSha256: hash(ARTIFACT) },
        requiresAuthorAcceptance: false },
      source: 'fixture://imported-holder-launch/original', assignmentGeneration: 1,
      assignment: {
        id: 'imported-launch-assignment', generation: 1, renewalNumber: 0,
        holder: { ...OWNER, sessionUuid: uppercase ? OWNER.sessionUuid.toUpperCase() : OWNER.sessionUuid },
        claimedAt: new Date(now - 5000).toISOString(),
        // Ordinary child CLI admission uses the real Store and launch clocks.
        expiresAt: new Date(now + 600000).toISOString(),
      },
      comments: [{ id: 'retained-comment', kind: 'note', text: 'Retained imported history.', actor: OWNER }],
      run: null,
      runHistory: [{ runId: 'historical-imported-run', state: 'completed', receiptRef: 'fixture://old-run' }],
      blocker: null, nextAction: 'Launch the approved command once.',
      lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
      createdAt: at, updatedAt: at,
    };
    const requestId = randomUUID(), eventSeq = snapshot.ledger.seq + 1;
    const request = {
      projectId: profile.projectId, operation: 'create', targetId: null, actor: OWNER,
      expectedRevision: null, assignmentId: null,
      input: { id: task.id, patch: {
        state: task.state, resource: task.resource, assignmentGeneration: 1,
        assignment: structuredClone(task.assignment),
      } },
    };
    const requestCanonical = canonicalJSON(request), result = { task, eventSeq, requestId };
    // Existing trusted native planner fixtures commit task/resource/event/receipt
    // together, then use the supported export/import boundary without a rewrite.
    const committed = source.call('commit', {
      expectedLedger: structuredClone(snapshot.ledger),
      target: { id: task.id, expectedNativeRevision: null, task },
      readGuards: [],
      resourceChanges: [{
        resourceId: RESOURCE, expectedNativeRevision: null,
        record: { resourceId: RESOURCE, taskId: task.id, assignmentId: task.assignment.id,
          expiresAt: task.assignment.expiresAt, runId: null, runState: null },
      }],
      event: {
        seq: eventSeq, id: randomUUID(), projectId: profile.projectId, taskId: task.id,
        action: 'create', at, actor: OWNER, beforeRevision: 0, afterRevision: 1,
        details: { requestId, stateBefore: null, stateAfter: task.state,
          assignmentBefore: null, assignmentAfter: task.assignment.id },
      },
      receipt: { requestId, digest: hash(requestCanonical), operation: 'create', at, requestCanonical, result },
    });
    assert.equal(committed.replayed, false);
    assert.deepEqual(committed.result, {
      requestId, digest: hash(requestCanonical), operation: 'create', actorId: OWNER.sessionUuid,
      projectId: profile.projectId, target: { kind: 'task', id: task.id },
      at, expiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
      revision: task.revision, eventSeq, result: { state: task.state },
    });
    const data = source.call('export');
    target.call('init');
    assert.deepEqual(target.call('import', { data }), { projectId: profile.projectId, imported: true });
    assert.deepEqual(target.call('export'), data);
    assert.deepEqual(target.call('getTask', { taskId: task.id }).task, task);
  } finally {
    source.close();
    target.close();
  }
  const read = operation => {
    const client = createSqliteClient({ ...options, readOnly: true });
    try { return operation(client); } finally { client.close(); }
  };
  Object.assign(f, {
    profile, profileBytes, task,
    exported: () => read(client => client.call('export')),
    readTask: () => read(client => client.call('getTask', { taskId: task.id }).task),
    receipt: requestId => read(client => client.call('getRequest', { requestId }).receipt),
  });
  return f;
}

function cli(f, requestId, attemptId, flags = [], actor = OWNER) {
  assert.ok(Date.parse(f.task.assignment.expiresAt) > Date.now(),
    'The imported assignment must still be live at the ordinary CLI clock.');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, '--project', f.projectRoot,
      '--agent-id', actor.sessionUuid, '--agent', actor.name,
      'task', 'start', f.task.id, '--command', 'command.json',
      '--attempt', attemptId, '--request-id', requestId, ...flags], {
      cwd: f.projectRoot, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), timedOut = false;
    child.stdout.on('data', chunk => { stdout = Buffer.concat([stdout, chunk]); });
    child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, chunk]); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 45000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      try {
        assert.equal(timedOut, false, 'Own CLI test process timed out.');
        assert.equal(signal, null);
        assert.equal(stderr.length, 0, stderr.toString('utf8'));
        assert.ok(stdout.length <= 2048, 'Actual CLI stdout must be bounded UTF-8.');
        resolve({ code, pid: child.pid, reply: JSON.parse(stdout.toString('utf8')) });
      } catch (error) { reject(error); }
    });
  });
}

for (const uppercase of [false, true]) {
  test('ordinary CLI start retains an imported ' + (uppercase ? 'uppercase' : 'lowercase') + ' holder',
    { timeout: 150000 }, async t => {
      const f = fixture(t, uppercase), original = f.task;
      assert.equal(original.assignment.holder.sessionUuid,
        uppercase ? OWNER.sessionUuid.toUpperCase() : OWNER.sessionUuid);
      const fences = generation => ['--revision', String(original.revision),
        '--assignment', original.assignment.id, '--generation', String(generation)];
      const refuse = async (flags, actor) => {
        const before = f.exported(), requestId = randomUUID();
        const refused = await cli(f, requestId, randomUUID(), flags, actor);
        assert.equal(refused.code, 1);
        assert.equal(refused.reply.ok, false);
        assert.equal(refused.reply.error.code, 'STALE_ASSIGNMENT');
        assert.deepEqual(f.exported(), before, 'Refusal preserves all task/resource/event/receipt authority.');
        assert.equal(f.receipt(requestId), null);
        assert.equal(fs.existsSync(path.join(f.projectRoot, '.nomera-shift', 'operations')), false,
          'The holder and generation refusals precede reservation.');
        assert.deepEqual(counter(f.projectRoot), { entries: [], exits: [] });
        assert.equal(fs.existsSync(path.join(f.projectRoot, 'artifact.txt')), false);
        assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
      };
      await refuse(fences(original.assignmentGeneration), FOREIGN);
      await refuse(fences(original.assignmentGeneration + 1), OWNER);

      const before = f.exported(), requestId = randomUUID(), attemptId = randomUUID();
      const started = await cli(f, requestId, attemptId);
      assert.equal(started.code, 0, JSON.stringify(started.reply));
      assert.equal(started.reply.ok, true);
      assert.equal(started.reply.requestId, requestId);
      assert.equal(started.reply.observationOnly, false);
      const current = f.readTask(), runId = current.run.runId;
      assert.equal(started.reply.runId, runId);
      assert.equal(current.run.attemptId, attemptId);
      assert.equal(current.run.resourceId, RESOURCE);
      assert.equal(current.run.assignmentId, original.assignment.id);
      assert.equal(current.run.initiatingSessionId, OWNER.sessionUuid);
      assert.equal(current.run.launchGrant.authorized, true);
      assert.equal(current.run.launchGrant.reservationAttached, true);
      assert.ok(current.revision > original.revision);
      assert.equal(current.assignmentGeneration, original.assignmentGeneration);
      assert.deepEqual(current.assignment, original.assignment, 'Admission preserves the exact imported holder bytes.');
      for (const field of ['acceptance', 'comments', 'runHistory', 'source', 'createdAt']) {
        assert.deepEqual(current[field], original[field], 'Launch retains imported ' + field + '.');
      }
      const committed = f.receipt(requestId), after = f.exported();
      const launchEvent = after.events.find(event => event.details?.requestId === requestId);
      assert.ok(launchEvent, 'The original launch has its durable event.');
      const receiptRef = '.nomera-shift/operations/' + runId + '/reservation.json';
      const { reservation } = loadReservation(f.projectRoot, runId, receiptRef);
      // Bind the original CLI intent, including its prelaunch fences and the
      // complete immutable reservation. The current grant is not that input.
      const launchRequest = {
        projectId: f.profile.projectId, operation: 'launch', targetId: original.id, actor: OWNER,
        expectedRevision: original.revision, assignmentId: original.assignment.id,
        assignmentGeneration: original.assignmentGeneration, input: { reservation },
      };
      const digest = hash(canonicalJSON(launchRequest));
      const commandDigest = JSON.parse(f.profileBytes.toString('utf8')).runner.commands['command.json'];
      const expiresAt = new Date(Date.parse(launchEvent.at) + 24 * 60 * 60 * 1000).toISOString();
      assert.deepEqual(committed, {
        requestId, digest, operation: 'launch', at: launchEvent.at, expiresAt,
        result: {
          requestId, digest, operation: 'launch', actorId: OWNER.sessionUuid,
          projectId: f.profile.projectId, target: { kind: 'task', id: original.id },
          at: launchEvent.at, expiresAt, revision: original.revision + 1,
          eventSeq: before.ledger.seq + 1,
          result: { state: 'waiting', runId, grantId: launchEvent.details.grantId,
            commandDigest, attemptId, assignmentId: original.assignment.id },
        },
      });
      assert.equal(launchEvent.action, 'launch');
      assert.equal(launchEvent.seq, before.ledger.seq + 1);
      assert.deepEqual(launchEvent.actor, OWNER);
      assert.equal(launchEvent.beforeRevision, original.revision);
      assert.equal(launchEvent.afterRevision, current.revision);
      assert.equal(launchEvent.details.stateBefore, original.state);
      assert.equal(launchEvent.details.stateAfter, 'waiting');
      assert.equal(launchEvent.details.assignmentBefore, original.assignment.id);
      assert.equal(launchEvent.details.assignmentAfter, original.assignment.id);
      assert.equal(launchEvent.details.runId, runId);
      assert.equal(launchEvent.details.commandDigest, commandDigest);
      assert.deepEqual(current.run.launchGrant, {
        authorized: true, reservationAttached: true, grantId: launchEvent.details.grantId,
        projectId: f.profile.projectId, taskId: original.id, runId, attemptId, resourceId: RESOURCE,
        taskRevision: original.revision, assignmentId: original.assignment.id,
        initiatingSessionId: OWNER.sessionUuid, commandRef: 'command.json', commandDigest,
        shiftVersion: reservation.shiftVersion, receiptRef,
      });
      assert.deepEqual(after.events.slice(0, before.events.length), before.events);
      assert.equal(after.events.filter(event => event.action === 'launch').length, 1);
      assert.equal(after.receipts.filter(receipt => receipt.requestId === requestId).length, 1);
      for (const receipt of before.receipts) {
        assert.deepEqual(after.receipts.find(row => row.requestId === receipt.requestId), receipt);
      }
      await waitFor(() => counter(f.projectRoot).entries.length === 1, 'the independent payload entry');
      let runningProbeCount = 0, lastRunningObservation = null;
      const running = await waitFor(async () => {
        const probeStartedAt = Date.now();
        const observed = await inspectOperation({ projectRoot: f.projectRoot, runId });
        lastRunningObservation = { probe: ++runningProbeCount, state: observed.state,
          reason: observed.reason ?? null, durationMs: Date.now() - probeStartedAt };
        return observed.state === 'running' ? observed : false;
      }, () => 'the original running operation; last probe ' + JSON.stringify(lastRunningObservation));

      const replay = await cli(f, requestId, attemptId);
      assert.equal(replay.code, 0, JSON.stringify(replay.reply));
      assert.equal(replay.reply.ok, true);
      assert.equal(replay.reply.observationOnly, true);
      assert.equal(replay.reply.runId, runId);
      assert.notEqual(replay.pid, started.pid, 'Replay is a new actual CLI process.');
      assert.deepEqual(f.exported(), after, 'Exact start replay only observes the original operation.');
      assert.deepEqual(f.receipt(requestId), committed);
      assert.equal(counter(f.projectRoot).entries.length, 1);
      assert.equal(counter(f.projectRoot).exits.length, 0);

      fs.writeFileSync(path.join(f.projectRoot, 'release.txt'), 'Release own fixture.\n');
      const terminal = await waitFor(async () => {
        const observed = await inspectOperation({ projectRoot: f.projectRoot, runId });
        return ['succeeded', 'failed'].includes(observed.state) ? observed : false;
      }, 'the original operation result');
      assert.equal(terminal.state, 'succeeded');
      assert.equal(terminal.outcome.exitCode, 0);
      assert.equal(terminal.attemptId, attemptId);
      assert.equal(terminal.initiatingSessionId, OWNER.sessionUuid);
      assert.deepEqual(terminal.instance, running.instance);
      assert.deepEqual(fs.readFileSync(path.join(f.projectRoot, 'artifact.txt')), ARTIFACT);
      const observed = counter(f.projectRoot);
      assert.equal(observed.entries.length, 1);
      assert.equal(observed.exits.length, 1);
      assert.equal(observed.exits[0].invocationId, observed.entries[0].invocationId);
      assert.deepEqual(f.exported(), after, 'Lifecycle completion itself does not mutate Store history.');
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
      f.passed = true;
    });
}
