import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { selectArtifactScope, hashConfinedArtifact } from '../src/artifacts.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';
import { DatabaseSync } from 'node:sqlite';
import { snapshotSqliteTree } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'f85af27e-bd8e-48ef-aa17-4dc480441c3b', name: 'Artifact scope fixture' };
const EXPECTED_SHA = 'a'.repeat(64);
const OUTSIDE_MESSAGE = 'The artifact is outside the configured roots.';
const PATH_MESSAGE = 'The artifact reference must be a local path.';

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-create-scope-')));
  const project = path.join(root, 'project');
  const allowed = path.join(project, 'allowed');
  const nested = path.join(allowed, 'deep');
  const other = path.join(project, 'other');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(other);
  const handles = [];
  t.after(() => {
    try { for (const handle of handles) handle.close(); }
    finally {
      fs.rmSync(root, { recursive: true, force: true });
      assert.equal(fs.existsSync(root), false);
    }
  });
  return { root, project, allowed, nested, other, handles };
}

function response(result, exitCode = 0) {
  assert.equal(result.exitCode, exitCode, result.output);
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return JSON.parse(result.output);
}

function createArgs(f, id, requestId, extras = [], title = 'Future artifact') {
  return ['task', 'create', '--id', id, '--title', title,
    '--acceptance', 'Preserve the agreed future bytes.',
    '--project', f.project, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
    '--request-id', requestId, ...extras];
}

function assertScopeFailure(result, ...privateValues) {
  const value = response(result, 1);
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'ARTIFACT_OUTSIDE_ROOTS');
  assert.equal(value.error.message, OUTSIDE_MESSAGE);
  assert.deepEqual(value.error.details ?? {}, {});
  for (const text of privateValues) assert.equal(result.output.includes(text), false);
  return value;
}

function trapSubprocesses() {
  const calls = [];
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const original = new Map(names.map(name => [name, childProcess[name]]));
  for (const name of names) childProcess[name] = () => {
    calls.push(name);
    throw new Error('The injected CLI fixture must not execute a subprocess.');
  };
  syncBuiltinESMExports();
  return { calls, restore() {
    for (const [name, fn] of original) childProcess[name] = fn;
    syncBuiltinESMExports();
  } };
}

test('task create artifact scope: pure selection preserves future paths and lexical boundaries without filesystem access', t => {
  const f = fixture(t);
  const broad = Object.freeze({ declared: f.allowed, real: f.allowed });
  const narrow = Object.freeze({ declared: f.nested, real: f.nested });
  const roots = Object.freeze([broad, narrow]);
  const profile = Object.freeze({ root: f.project, resolvedArtifactRoots: roots });
  const reference = 'allowed/deep/not-created/Ø-\u{1f30d}.txt';
  const target = path.resolve(f.project, reference);
  assert.equal(fs.existsSync(path.dirname(target)), false);
  const calls = [];
  const names = ['lstatSync', 'statSync', 'realpathSync', 'openSync', 'readFileSync',
    'readSync', 'existsSync', 'accessSync', 'readdirSync'];
  const original = new Map(names.map(name => [name, fs[name]]));
  const denied = name => () => {
    calls.push(name);
    throw new Error('Lexical scope selection attempted filesystem access.');
  };
  for (const name of names) fs[name] = denied(name);
  fs.realpathSync.native = denied('realpathSync.native');
  try {
    for (const value of [reference, target]) {
      const selected = selectArtifactScope(profile, value);
      assert.equal(selected.lexicalPath, target);
      assert.equal(selected.root, narrow, 'Choose the longest matching declared root.');
      assert.deepEqual(Object.keys(selected).sort(), ['lexicalPath', 'root']);
    }
    const parentReference = 'allowed/deep/../future/result.txt';
    const parentSelection = selectArtifactScope(profile, parentReference);
    assert.equal(parentSelection.lexicalPath, path.resolve(f.project, parentReference));
    assert.equal(parentSelection.root, broad);
    assert.equal(profile.resolvedArtifactRoots, roots);
    assert.equal(roots[0], broad);
    assert.equal(roots[1], narrow);
    for (const value of [
      path.join(f.other, 'future.txt'),
      'other/future.txt',
      'allowed/../other/future.txt',
      'allowed-beside/future.txt',
      '../outside/future.txt',
    ]) {
      assert.throws(() => selectArtifactScope(profile, value),
        { code: 'ARTIFACT_OUTSIDE_ROOTS', message: OUTSIDE_MESSAGE });
      assert.throws(() => hashConfinedArtifact(profile, value),
        { code: 'ARTIFACT_OUTSIDE_ROOTS', message: OUTSIDE_MESSAGE });
    }
    for (const value of ['', '\0', 'allowed/name\0.txt', null, 7]) {
      assert.throws(() => selectArtifactScope(profile, value),
        { code: 'ARTIFACT_PATH_INVALID', message: PATH_MESSAGE });
    }
  } finally {
    for (const [name, fn] of original) fs[name] = fn;
  }
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(path.dirname(target)), false);
});

test('task create artifact scope: CLI wires only SHA create validation and preserves criterion inputs', async t => {
  const f = fixture(t);
  const helperPath = path.join(f.root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic helper locator only; never execute this file.\n');
  fs.writeFileSync(helperPath, helperBytes, { flag: 'wx' });
  const profile = initializeProject(f.project, {
    id: 'create-scope-injected', artifactRoots: ['allowed', 'allowed/deep'],
    helperPath, helperSha256: createHash('sha256').update(helperBytes).digest('hex'),
  });
  const profileBytes = fs.readFileSync(profile.profileFile);
  const commits = [];
  const calls = { opens: 0, closes: 0, authorize: 0, roles: 0, inventory: 0, inspect: 0 };
  let captured;
  const options = {
    cwd: f.project, env: {},
    openStore(settings) {
      calls.opens += 1;
      captured = settings;
      assert.equal(settings.initialize, false);
      assert.equal(settings.projectId, profile.projectId);
      assert.equal(settings.adapter, 'sqlite');
      assert.equal(settings.dbPath, profile.dbPath);
      return {
        getRequest() { return null; },
        createTask(input, context, mutationOptions = {}) {
          assert.deepEqual(mutationOptions, { includeOutcome: true });
          // Exercise the real CLI callback, not a simulated durable replay.
          calls.authorize += 1;
          assert.equal(settings.authorize({
            action: 'create', task: null, input: structuredClone(input),
            actor: structuredClone(context.actor), projectId: settings.projectId,
          }), true);
          commits.push(structuredClone(input));
          const result = {
            requestId: context.requestId, eventSeq: commits.length,
            task: {
              id: input.id, projectId: profile.projectId, revision: 1, state: 'open',
              title: input.title, acceptance: structuredClone(input.acceptance), priority: 2,
              role: null, resource: null, dependencies: [], comments: [],
              assignment: null, assignmentGeneration: 0, run: null, blocker: null,
              nextAction: '', createdAt: '2033-05-18T03:33:20.000Z',
              updatedAt: '2033-05-18T03:33:20.000Z',
            },
          };
          return mutationOptions.includeOutcome ? { result, replayed: false } : result;
        },
        close() { calls.closes += 1; },
      };
    },
    readRoleContext() { calls.roles += 1; throw new Error('No role reader is needed.'); },
    readTaskInventory() { calls.inventory += 1; throw new Error('No inventory reader is needed.'); },
    inspect() { calls.inspect += 1; throw new Error('No runner is needed.'); },
  };
  const guard = trapSubprocesses();
  try {
    const outside = '../SYNTHETIC_OUTSIDE_ARTIFACT/result.txt';
    assertScopeFailure(await runCLI(createArgs(f, 'scope-injected-outside', 'scope-injected-1',
      ['--artifact', outside, '--sha256', EXPECTED_SHA]), options), outside, f.project, f.allowed);
    assert.equal(commits.length, 0);
    const artifact = 'allowed/deep/../future/Ø-\u{1f30d}.txt';
    const accepted = response(await runCLI(createArgs(f, 'scope-injected-future', 'scope-injected-2',
      ['--artifact', artifact, '--sha256', EXPECTED_SHA.toUpperCase()]), options));
    assert.equal(accepted.ok, true);
    assert.equal(accepted.task.state, 'open');
    assert.equal(accepted.task.assignment, null);
    assert.equal(commits.length, 1);
    assert.deepEqual(commits[0].acceptance.criterion, {
      type: 'sha256', artifact, expectedSha256: EXPECTED_SHA,
      description: 'Preserve the agreed future bytes.',
    });
    assert.equal(fs.existsSync(path.join(f.allowed, 'future')), false);
    const manual = response(await runCLI(createArgs(f, 'scope-injected-manual', 'scope-injected-3'), options));
    assert.equal(manual.ok, true);
    assert.deepEqual(commits[1].acceptance.criterion,
      { type: 'manual', description: 'Preserve the agreed future bytes.' });
    // These are callback-selection controls, not deployment verification/replay.
    for (const type of ['manual', 'deployment-manifest']) {
      const criterion = { type, get artifact() {
        throw new Error('A non-SHA criterion must not enter the artifact selector.');
      } };
      assert.equal(captured.authorize({
        action: 'create', input: { acceptance: { criterion } }, actor: ACTOR, task: null,
      }), true);
    }
    assert.equal(captured.authorize({
      action: 'comment', input: { acceptance: { criterion: { type: 'sha256', artifact: outside } } },
      actor: ACTOR, task: null,
    }), true, 'Other operations must not acquire create-time artifact validation.');
  } finally { guard.restore(); }
  assert.deepEqual(guard.calls, []);
  assert.deepEqual(calls, { opens: 3, closes: 3, authorize: 3, roles: 0, inventory: 0, inspect: 0 });
  assert.deepEqual(fs.readFileSync(profile.profileFile), profileBytes);
  assert.deepEqual(fs.readFileSync(helperPath), helperBytes);
  assert.equal(fs.existsSync(profile.dbPath), false, 'The injected callback fixture is not a real store.');
});

test('task create rejects explicitly empty or incomplete artifact criteria before opening authority', async t => {
  const f = fixture(t);
  const profile = initializeProject(f.project, { id: 'create-incomplete', artifactRoots: ['allowed'] });
  openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true }).close();
  const db = new DatabaseSync(profile.dbPath);
  try {
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  } finally { db.close(); }
  const before = snapshotSqliteTree(f.project);
  let opens = 0;
  const options = { cwd: f.project, env: {}, openStore(settings) { opens++; return openStore(settings); } };
  const pathFlag = ['--artifact', 'allowed/result.txt'];
  const hashFlag = ['--sha256', EXPECTED_SHA];
  for (const flags of [
    ['--artifact='], ['--sha256='], ['--artifact=', '--sha256='], ['--artifact', '', '--sha256', ''],
    pathFlag, hashFlag, [...pathFlag, '--sha256='], ['--artifact=', ...hashFlag],
    [...pathFlag, '--sha256', 'bad'], ['--deployment', 'release', '--artifact='],
  ]) {
    const value = response(await runCLI(createArgs(f, 'incomplete', 'incomplete-request', flags), options), 1);
    assert.equal(value.error.code, 'ARTIFACT_CRITERION_INVALID', JSON.stringify(flags));
    assert.equal(opens, 0);
    assert.deepEqual(snapshotSqliteTree(f.project), before);
  }
  // The rejected calls did not consume the request ID or create any tasks or events.
  const args = createArgs(f, 'incomplete', 'incomplete-request');
  const manual = response(await runCLI(args, options));
  assert.equal(manual.eventSeq, 1);
  assert.equal(manual.replayed, false);
  const replay = response(await runCLI(args, options));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, manual.eventSeq);
  const observer = openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: false });
  f.handles.push(observer);
  assert.equal(observer.getTask('incomplete').acceptance.criterion.type, 'manual');
});

test('task create artifact scope: real store refuses fresh mismatches and replays the committed criterion before current scope', async t => {
  const f = fixture(t);
  const helper = beadsOptions();
  const profile = initializeProject(f.project, {
    id: 'create-scope-real-store', artifactRoots: ['allowed'], ...helper,
  });
  openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true }).close();
  const initialProfile = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
  const authorizationCalls = [];
  const options = {
    cwd: f.project, env: {},
    openStore(settings) {
      const authorize = settings.authorize;
      const store = openStore({
        ...settings,
        authorize(argument) {
          authorizationCalls.push(argument.action);
          return authorize(argument);
        },
      });
      f.handles.push(store);
      return store;
    },
  };
  const originalArtifact = 'allowed/deep/../not-created/Ø-result.txt';
  const futureParent = path.join(f.allowed, 'not-created');
  const expectedCriterion = {
    type: 'sha256', artifact: originalArtifact, expectedSha256: EXPECTED_SHA,
    description: 'Preserve the agreed future bytes.',
  };
  const outside = 'other/absent/result.txt';
  assertScopeFailure(await runCLI(createArgs(f, 'scope-denied', 'scope-real-denied',
    ['--artifact', outside, '--sha256', EXPECTED_SHA]), options), outside, f.project, f.allowed);
  assert.deepEqual(authorizationCalls, ['create']);
  // The fixture authority already exists before the scope callback.
  const observer = openStore({
    dbPath: profile.dbPath, projectId: profile.projectId, ...helper, initialize: false,
  });
  f.handles.push(observer);
  const events = () => observer.events({ afterSeq: 0, limit: 1000 }).items;
  assert.deepEqual(events(), []);
  assert.equal(observer.getRequest('scope-real-denied'), null);
  assert.throws(() => observer.getTask('scope-denied'), { code: 'TASK_NOT_FOUND' });
  assert.equal(fs.existsSync(futureParent), false);

  const args = createArgs(f, 'scope-future', 'scope-real-committed',
    ['--artifact', originalArtifact, '--sha256', EXPECTED_SHA]);
  const created = response(await runCLI(args, options));
  assert.equal(created.ok, true);
  assert.equal(created.replayed, false);
  const task = observer.getTask('scope-future');
  const receipt = observer.getRequest('scope-real-committed');
  const originalEvents = events();
  assert.deepEqual(task.acceptance.criterion, expectedCriterion);
  assert.equal(task.state, 'open');
  assert.equal(task.assignment, null);
  assert.equal(task.assignmentGeneration, 0);
  assert.equal(task.run, null);
  assert.equal(task.revision, 1);
  assert.equal(receipt.operation, 'create');
  // The retained digest, not the current profile, binds the exact future path and criterion.
  const intent = { projectId: profile.projectId, operation: 'create', targetId: null,
    actor: { ...ACTOR, role: null }, expectedRevision: null, assignmentId: null,
    input: { id: task.id, title: 'Future artifact',
      acceptance: { criterion: expectedCriterion, requiresAuthorAcceptance: false } } };
  assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON(intent)).digest('hex'));
  assert.equal(created.digest, receipt.result.digest);
  assert.equal(created.target.id, task.id);
  assert.equal(created.revision, task.revision);
  assert.equal(originalEvents.length, 1);
  assert.equal(originalEvents[0].action, 'create');
  assert.equal(originalEvents[0].taskId, task.id);
  assert.deepEqual(authorizationCalls, ['create', 'create']);
  assert.equal(fs.existsSync(futureParent), false);

  const changedProfile = { ...initialProfile, artifactRoots: ['other'] };
  const changedBytes = Buffer.from(JSON.stringify(changedProfile, null, 2) + '\n');
  fs.writeFileSync(profile.profileFile, changedBytes);
  const replayed = response(await runCLI(args, options));
  assert.equal(replayed.ok, true);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.requestId, created.requestId);
  assert.equal(replayed.eventSeq, created.eventSeq);
  assert.equal(replayed.digest, receipt.result.digest);
  assert.deepEqual(replayed.result, receipt.result.result);
  assert.deepEqual(authorizationCalls, ['create', 'create'],
    'A real committed replay must not call the current scope hook.');
  assert.deepEqual(observer.getTask(task.id), task);
  assert.deepEqual(observer.getRequest('scope-real-committed'), receipt);
  assert.deepEqual(events(), originalEvents);

  const changedIntent = createArgs(f, 'scope-future', 'scope-real-committed',
    ['--artifact', originalArtifact, '--sha256', EXPECTED_SHA], 'Changed intent');
  const conflict = response(await runCLI(changedIntent, options), 1);
  assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
  assert.deepEqual(authorizationCalls, ['create', 'create'],
    'Intent conflict must also precede the current scope hook.');
  assert.deepEqual(observer.getTask(task.id), task);
  assert.deepEqual(observer.getRequest('scope-real-committed'), receipt);
  assert.deepEqual(events(), originalEvents);

  assertScopeFailure(await runCLI(createArgs(f, 'scope-after-policy', 'scope-real-after-policy',
    ['--artifact', originalArtifact, '--sha256', EXPECTED_SHA]), options),
  originalArtifact, f.project, f.other);
  assert.deepEqual(authorizationCalls, ['create', 'create', 'create']);
  assert.equal(observer.getRequest('scope-real-after-policy'), null);
  assert.throws(() => observer.getTask('scope-after-policy'), { code: 'TASK_NOT_FOUND' });
  assert.deepEqual(observer.getTask(task.id), task);
  assert.deepEqual(observer.getRequest('scope-real-committed'), receipt);
  assert.deepEqual(events(), originalEvents);
  assert.deepEqual(fs.readFileSync(profile.profileFile), changedBytes);
  assert.equal(fs.existsSync(futureParent), false);
});
