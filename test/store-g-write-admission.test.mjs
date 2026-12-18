import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as actualSqlite from '../src/sqlite-client.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { createAdmission } from '../src/sqlite-g/admission.mjs';
import { withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';

// Capture the real client; pass its options and behavior through unchanged.
const clients = [];
const clientMock = mock.module('../src/sqlite-client.mjs', {
  namedExports: {
    ...actualSqlite,
    createSqliteClient(options) {
      const client = actualSqlite.createSqliteClient(options);
      clients.push({ client, options });
      return client;
    },
  },
});
after(() => clientMock.restore());
const { loadProject, taskStoreOptions } = await import('../src/profile-composition.mjs');
const { openStore, readTaskSnapshot } = await import('../src/store.mjs');
const entry = fileURLToPath(new URL('../src/sqlite-g/dispatcher-entry.mjs', import.meta.url));
const budget = (deadlineMs = 5000) => createExecutionContext({ deadlineMs });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(predicate, milliseconds, description) {
  const end = Date.now() + milliseconds;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error(description);
    await pause(10);
  }
}
function ownedDispatcher(config) {
  const child = spawn(process.execPath, [entry, config.endpoint, config.scope], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const record = { child, pid: child.pid, messages: [], stderr: '', exit: null, error: null };
  let pending = '';
  child.stdout.on('data', chunk => {
    pending += String(chunk);
    for (;;) {
      const end = pending.indexOf('\n');
      if (end < 0) break;
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      try { record.messages.push(JSON.parse(line)); }
      catch { /* The ready observation is checked below. */ }
    }
  });
  child.stderr.on('data', chunk => { record.stderr += String(chunk); });
  child.on('error', error => { record.error = error; });
  child.once('close', (code, signal) => { record.exit = { code, signal }; });
  return record;
}
async function stopOwned(record) {
  if (!record || record.exit !== null) return;
  record.child.kill('SIGTERM');
  try { await until(() => record.exit !== null, 3000, 'Owned dispatcher did not close'); }
  catch {
    record.child.kill('SIGKILL');
    await until(() => record.exit !== null, 3000, 'Owned dispatcher close remains unconfirmed');
  }
}

test('selected profile reaches real G and SQLite, rolls back to omission, and keeps snapshots transport-free',
  { timeout: 30000 }, async t => {
  const base = process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT || fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'shift-g-profile-store-'));
  const privateRoot = path.join(root, '.nomera-shift');
  const profileFile = path.join(privateRoot, 'profile.json');
  const dbPath = path.join(privateRoot, 'coordination.sqlite');
  const closedClients = new Set();
  let dispatcher = null, blocker = null, blockedTurn = null;

  function channel(name) {
    const id = randomUUID(), directory = path.join(root, name);
    return withProtocolNamespace({
      endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\shift-g-profile-' + id : path.join(directory, 'g.sock'),
      scope: 'owned-profile-store:' + id,
      queueDirectory: path.join(directory, 'tickets'),
      markerPath: path.join(directory, 'launcher.json'), launch: false,
    });
  }
  function releaseBlocker() {
    if (!blockedTurn) return;
    const result = blockedTurn.release({ writerReleased: true, effect: 'not-committed' });
    assert.equal(result.writerReleased, true);
    assert.equal(result.localSettled, true);
    blockedTurn = null;
  }
  async function closeClient(client, close) {
    if (closedClients.has(client)) return;
    if (close) close();
    else client.close({ operationContext: budget() });
    const state = client.writeAdmissionStatus();
    assert.equal(state.held, null);
    if (state.transport?.workerStarted) {
      await until(() => client.writeAdmissionStatus().transport.workerExitObserved,
        3000, 'Owned SQLite client Worker exit was not observed');
    }
    closedClients.add(client);
  }
  t.after(async () => {
    const failures = [];
    try { releaseBlocker(); } catch (error) { failures.push(String(error)); }
    for (const { client } of clients) {
      try { await closeClient(client); } catch (error) { failures.push(String(error)); }
    }
    if (blocker) {
      try {
        assert.equal(blocker.close().closed, true);
        if (blocker.inspect().workerStarted)
          await until(() => blocker.inspect().workerExitObserved, 3000, 'Owned blocker Worker exit was not observed');
      } catch (error) { failures.push(String(error)); }
    }
    try { await stopOwned(dispatcher); } catch (error) { failures.push(String(error)); }
    if (failures.length === 0) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    else t.diagnostic('Retained owned fixture: ' + root);
    assert.deepEqual(failures, []);
    assert.equal(fs.existsSync(root), false);
  });

  fs.mkdirSync(privateRoot);
  fs.mkdirSync(path.join(root, 'writer'));
  const profile = {
    schemaVersion: 1, projectId: 'combined-g-profile-store',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['.'],
  };
  function saveAdmission(writeAdmission) {
    if (writeAdmission === undefined) delete profile.storage.writeAdmission;
    else profile.storage.writeAdmission = writeAdmission;
    fs.writeFileSync(profileFile, JSON.stringify(profile));
  }
  function selectedOptions(deadlineMs = 10000) {
    return taskStoreOptions(loadProject(root, { capability: 'task', operationContext: budget(deadlineMs) }));
  }

  const config = channel('writer');
  saveAdmission({ strategy: 'g', transport: config });
  dispatcher = ownedDispatcher(config);
  await until(() => dispatcher.messages.some(value => value?.event === 'ready') ||
    dispatcher.exit !== null || dispatcher.error !== null, 5000, 'Owned dispatcher did not bind: ' + dispatcher.stderr);
  const ready = dispatcher.messages.find(value => value?.event === 'ready');
  assert.ok(ready, 'Owned dispatcher failed: ' + String(dispatcher.error) + dispatcher.stderr);
  assert.equal(ready.endpoint, config.endpoint);
  assert.equal(ready.scope, config.scope);
  assert.equal(ready.pid, dispatcher.pid);

  // An independent G holder blocks the selected profile/Store path before
  // SQLite creation. Ignoring the selector would fail this assertion.
  blocker = createAdmission(config);
  blockedTurn = blocker.acquire(budget());
  assert.equal(blockedTurn.route, 'G');
  const beforeBlockedOpen = clients.length;
  try {
    assert.throws(() => openStore({ ...selectedOptions(250), initialize: true }), { code: 'RUN_DEADLINE_EXCEEDED' });
    assert.equal(fs.existsSync(dbPath), false);
    assert.equal(clients.length, beforeBlockedOpen + 1);
    assert.equal(clients.at(-1).client.writeAdmissionStatus().transport.closed, true,
      'The failed Store constructor closes its own real client.');
  } finally { releaseBlocker(); }
  await closeClient(clients.at(-1).client);

  const gStore = openStore({ ...selectedOptions(), initialize: true });
  const gClient = clients.at(-1).client;
  const actor = { sessionUuid: randomUUID(), name: 'Combined G profile fixture' };
  const input = {
    id: 'same-task', title: 'Preserve the task across admission selection.',
    acceptance: 'Replay the same request and retain later assignment.',
  };
  const createContext = { actor, requestId: randomUUID(), expectedRevision: null };
  const created = gStore.createTask(input, createContext, { includeOutcome: true });
  assert.equal(created.replayed, false);
  const committed = gClient.writeAdmissionStatus();
  assert.equal(committed.strategy, 'g');
  assert.equal(committed.held, null);
  assert.equal(committed.unsettled, null);
  assert.equal(committed.last.evidence.kind, 'commit-returned');
  assert.equal(committed.last.settlement.route, 'G');
  assert.equal(committed.last.settlement.effect, 'committed');
  assert.equal(committed.last.settlement.writerReleased, true);
  assert.equal(committed.last.settlement.localSettled, true);
  const originalTask = gStore.getTask(input.id);
  const originalRequest = gStore.getRequest(createContext.requestId);
  await closeClient(gClient, () => gStore.close());
  await stopOwned(dispatcher);

  // Switch only after the previous writer and close have completed.
  saveAdmission(undefined);
  const currentOptions = selectedOptions();
  assert.equal(Object.hasOwn(currentOptions, 'writeAdmission'), false);
  const currentStore = openStore(currentOptions), currentClient = clients.at(-1).client;
  assert.equal(currentClient.writeAdmissionStatus().strategy, 'current');
  assert.equal(currentClient.writeAdmissionStatus().transport, null);
  const beforeReplay = currentStore.events({ limit: 100 }).items;
  assert.equal(beforeReplay.length, 1);
  const replay = currentStore.createTask(input, createContext, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, created.result);
  assert.deepEqual(currentStore.getTask(input.id), originalTask);
  assert.deepEqual(currentStore.getRequest(createContext.requestId), originalRequest);
  assert.deepEqual(currentStore.events({ limit: 100 }).items, beforeReplay);
  currentStore.claimTask(input.id, {}, {
    actor, requestId: randomUUID(), expectedRevision: originalTask.revision,
    assignmentId: originalTask.assignment?.id ?? null,
    assignmentGeneration: originalTask.assignmentGeneration,
  });
  const assigned = currentStore.getTask(input.id);
  assert.equal(assigned.state, 'in_progress');
  assert.equal(assigned.revision, originalTask.revision + 1);
  assert.notEqual(assigned.assignment, null);
  assert.deepEqual(currentStore.getRequest(createContext.requestId), originalRequest);
  await closeClient(currentClient, () => currentStore.close());

  // A separate unused channel exposes accidental work by a true read-only snapshot.
  const readonlyConfig = channel('unused-readonly');
  saveAdmission({ strategy: 'g', transport: readonlyConfig });
  assert.deepEqual(readTaskSnapshot(selectedOptions(), input.id), assigned);
  const readonlyClient = clients.at(-1).client, readonly = readonlyClient.writeAdmissionStatus();
  assert.equal(readonly.strategy, 'g');
  assert.equal(readonly.readOnly, true);
  assert.equal(readonly.held, null);
  assert.deepEqual(Object.keys(readonly.last), ['transportClose']);
  assert.equal(readonly.last.transportClose.closed, true);
  assert.equal(readonly.last.transportClose.workerStarted, false);
  assert.equal(readonly.transport.workerStarted, false);
  assert.equal(fs.existsSync(path.join(root, 'unused-readonly')), false);
  assert.equal(fs.existsSync(readonlyConfig.queueDirectory), false);
  assert.equal(fs.existsSync(readonlyConfig.markerPath), false);
  await closeClient(readonlyClient);
});
