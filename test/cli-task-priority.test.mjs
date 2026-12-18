import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-priority-'));
  const profile = initializeProject(root, { id: 'priority-fixture' });
  const store = openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const actor = { sessionUuid: randomUUID(), name: 'Priority worker' };
  const content = 'Priority artifact\n';
  fs.writeFileSync(path.join(root, 'artifact.txt'), content);
  const createArgs = ['task', 'create', '--id', 'priority-case', '--title', 'Priority case',
    '--acceptance', 'The artifact matches', '--artifact', 'artifact.txt',
    '--sha256', createHash('sha256').update(content).digest('hex')];
  const call = async (args) => {
    const result = await runCLI([...args, '--project', root], {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name },
    });
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { store, call, createArgs };
}

for (const [label, priorityArgs] of [
  ['empty equals form', ['--priority=']],
  ['empty separate value', ['--priority', '']],
  ['below the minimum', ['--priority', '-1']],
  ['above the maximum', ['--priority', '5']],
  ['fractional value', ['--priority', '1.5']],
  ['nonnumeric value', ['--priority', 'x']],
]) {
  test('task create rejects invalid priority without effects: ' + label, async (t) => {
    const f = fixture(t);
    const requestId = randomUUID();
    const eventsBefore = f.store.events();
    const requestBefore = f.store.getRequest(requestId);
    const result = await f.call([...f.createArgs, '--request-id', requestId, ...priorityArgs]);
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(result.error?.code, 'ARGUMENT_INVALID', JSON.stringify(result));
    assert.deepEqual(f.store.events(), eventsBefore, 'invalid priority must not record a task or event');
    assert.deepEqual(f.store.getRequest(requestId), requestBefore, 'invalid priority must not record a request');
  });
}

for (const [label, priorityArgs, expectedPriority] of [
  ['omitted flag keeps the default', [], 2],
  ['explicit minimum', ['--priority', '0'], 0],
  ['explicit maximum', ['--priority', '4'], 4],
]) {
  test('task create preserves priority: ' + label, async (t) => {
    const f = fixture(t);
    const requestId = randomUUID();
    const result = await f.call([...f.createArgs, '--request-id', requestId, ...priorityArgs]);
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(f.store.getTask('priority-case').priority, expectedPriority);
    assert.notEqual(f.store.getRequest(requestId), null, 'successful create must retain its request receipt');
  });
}
