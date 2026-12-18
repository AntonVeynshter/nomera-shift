import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-empty-id-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'empty-id' });
  const actor = { sessionUuid: randomUUID(), name: 'CLI fixture' };
  const writer = openStore({ ...taskStoreOptions(profile), initialize: true });
  try {
    writer.createTask({ id: 'record', title: 'Initial', acceptance: 'Record one comment.' },
      { actor, requestId: 'original' });
  } finally { writer.close(); }
  let opens = 0;
  async function call(args) {
    const { output, exitCode } = await runCLI([...args, '--project', root], {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name },
      openStore: options => { opens++; return openStore(options); },
    });
    assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
    return { exitCode, ...JSON.parse(output) };
  }
  function comments() {
    const store = openStore({ ...taskStoreOptions(profile), readOnly: true });
    try { return store.getTask('record').comments.map(item => item.text); }
    finally { store.close(); }
  }
  return { call, comments, opens: () => opens };
}

const comment = ['task', 'comment', 'record', '--text', 'Only once'];

test('an explicitly empty request ID cannot silently commit twice under different keys', async t => {
  const f = fixture(t);
  const responses = [];
  for (const flags of [['--request-id='], ['--request-id', ''], ['--request-id', '  ']]) {
    responses.push(await f.call([...comment, ...flags]));
  }
  assert.deepEqual(f.comments(), []);
  assert.equal(f.opens(), 0);
  for (const response of responses) {
    assert.equal(response.exitCode, 1);
    assert.equal(response.error.code, 'ARGUMENT_INVALID');
    assert.match(response.error.message, /request-id/);
    assert.ok(!response.requestId);
  }
});

test('reject the empty key on create, claim and role join before opening storage', async t => {
  const f = fixture(t);
  for (const operation of [
    ['task', 'create', '--title', 'Extra', '--acceptance', 'Do not write.'],
    ['task', 'claim', 'record'],
    ['role', 'join'],
  ]) {
    const response = await f.call([...operation, '--request-id=']);
    assert.equal(response.exitCode, 1);
    assert.equal(response.error.code, 'ARGUMENT_INVALID');
    assert.match(response.error.message, /request-id/);
  }
  assert.equal(f.opens(), 0);
});

test('omission still generates one usable key and an explicit key still replays', async t => {
  const f = fixture(t);
  const generated = await f.call(comment);
  assert.equal(generated.exitCode, 0);
  assert.ok(generated.requestId);
  const observed = await f.call(['request', 'show', generated.requestId]);
  assert.equal(observed.eventSeq, generated.eventSeq);
  const supplied = [...comment, '--request-id', 'known-key'];
  const first = await f.call(supplied);
  const replay = await f.call(supplied);
  assert.equal(first.exitCode, 0);
  assert.equal(first.requestId, 'known-key');
  assert.equal(replay.exitCode, 0);
  assert.equal(replay.eventSeq, first.eventSeq);
  assert.equal(replay.replayed, true);
  assert.deepEqual(f.comments(), ['Only once', 'Only once']);
});
