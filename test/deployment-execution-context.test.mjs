import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createDeploymentCriterion } from '../src/verification.mjs';
import { openStore } from '../src/store.mjs';
import { runCLI } from '../src/cli.mjs';

test('deployment task verification stops real file reads when its original caller budget expires', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-deployment-context-')));
  let store;
  t.after(() => {
    t.mock.restoreAll();
    store?.close();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  initializeProject(root, { id: 'deployment-context', artifactRoots: ['.'] });
  const installed = path.join(root, 'installed');
  fs.mkdirSync(installed);
  const blockBytes = 1024 * 1024;
  const members = [
    { name: 'first.bin', content: Buffer.alloc(blockBytes * 2 + 17, 0x61) },
    { name: 'second.bin', content: Buffer.from('The next manifest member must not be read after expiry.\n') },
  ];
  const sha = value => createHash('sha256').update(value).digest('hex');
  for (const member of members) fs.writeFileSync(path.join(installed, member.name), member.content);
  const manifest = JSON.stringify({ files: members.map(member => ({
    path: member.name, bytes: member.content.length, sha256: sha(member.content),
  })) });
  fs.writeFileSync(path.join(root, 'manifest.json'), manifest);
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(profileFile));
  config.deployments = { game: { root: 'installed', manifest: { path: 'manifest.json', sha256: sha(manifest) } } };
  fs.writeFileSync(profileFile, JSON.stringify(config));
  const profile = loadProject(root);
  const settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite', 'Exercise the current native SQLite authority.');
  store = openStore({ ...settings, initialize: true, authorize: () => true });
  assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const actor = { sessionUuid: randomUUID(), name: 'Deployment context holder' };
  const context = task => ({ actor, requestId: randomUUID(), ...(task ? {
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}) });
  const criterion = createDeploymentCriterion(profile, 'game', 'Verify both agreed installed members.');
  const created = store.createTask({ title: 'Check installed deployment', acceptance: { criterion } }, context());
  let task = store.getTask(created.target.id);
  store.claimTask(task.id, {}, context(task));
  task = store.getTask(task.id);
  const beforeTask = store.getTask(task.id);
  const beforeHistory = store.events({ limit: 1000 }).items;
  const requestId = randomUUID();
  let remaining = 30000;
  const operationContext = Object.freeze({ remainingMs: () => remaining });
  const paths = new Map(members.map(member => [path.join(installed, member.name), member.name]));
  const openFiles = new Map();
  const observed = Object.fromEntries(members.map(member => [member.name,
    { opens: 0, reads: 0, bytes: 0, closes: 0, closedDescriptor: false }]));
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const descriptor = open.call(this, file, ...args);
    const member = paths.get(String(file));
    if (member) {
      openFiles.set(descriptor, member);
      observed[member].opens += 1;
    }
    return descriptor;
  });
  t.mock.method(fs, 'readSync', function (...args) {
    const count = read.apply(this, args);
    const member = openFiles.get(args[0]);
    if (member) {
      observed[member].reads += 1;
      observed[member].bytes += count;
      // The real read completes first. Only subsequent work must stop.
      if (member === 'first.bin' && count > 0) remaining = 0;
    }
    return count;
  });
  t.mock.method(fs, 'closeSync', function (descriptor) {
    const member = openFiles.get(descriptor);
    const result = close.call(this, descriptor);
    if (member) {
      openFiles.delete(descriptor);
      observed[member].closes += 1;
      try { fs.fstatSync(descriptor); }
      catch (error) { observed[member].closedDescriptor = error.code === 'EBADF'; }
    }
    return result;
  });
  const response = await runCLI(['task', 'verify', task.id, '--project', root,
    '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', requestId,
    '--revision', String(task.revision), '--assignment', task.assignment.id],
  { cwd: root, env: {}, operationContext });
  const result = JSON.parse(response.output);
  t.diagnostic(JSON.stringify({ observed, stillOpen: openFiles.size, error: result.error?.code }));
  assert.equal(response.exitCode, 1, response.output);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(Object.hasOwn(result, 'verificationRef'), false);
  const proofs = path.join(root, '.nomera-shift', 'verifications');
  assert.deepEqual(fs.existsSync(proofs) ? fs.readdirSync(proofs) : [], []);
  assert.deepEqual(store.getTask(task.id), beforeTask);
  assert.deepEqual(store.events({ limit: 1000 }).items, beforeHistory);
  assert.equal(store.getRequest(requestId), null);
  assert.equal(openFiles.size, 0);
  assert.deepEqual(observed, {
    'first.bin': { opens: 1, reads: 1, bytes: blockBytes, closes: 1, closedDescriptor: true },
    'second.bin': { opens: 0, reads: 0, bytes: 0, closes: 0, closedDescriptor: false },
  });
});
