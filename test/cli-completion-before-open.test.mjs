import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const tooLong = 'x'.repeat(10001);
for (const [action, options, bad] of [
  ['finish', { evidence: 'review:present' }, [
    ['evidence', undefined], ['evidence', ' '], ['evidence', tooLong],
  ]],
  ['review', { decision: 'accepted', artifact: 'report.txt', reason: 'Read the report' }, [
    ['decision', undefined], ['decision', 'maybe'], ['artifact', ' '],
    ['artifact', tooLong], ['reason', undefined], ['reason', '\t'], ['reason', tooLong],
  ]],
  ['bind-resource', { resource: 'fixture:valid' }, [
    ['resource', undefined], ['resource', 'bad id'], ['resource', 'a'.repeat(129)],
  ]],
]) test('CLI ' + action + ' rejects invalid input without opening cold SQLite', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-completion-cli-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'cli-completion' });
  const actor = { sessionUuid: randomUUID(), name: 'Owner' };
  const store = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  let held;
  try {
    const created = store.createTask({ title: 'Preserve the assignment', acceptance: 'Read the report.' },
      { actor, requestId: randomUUID() });
    const task = store.getTask(created.target.id);
    const claimed = store.claimTask(task.id, {}, { actor, requestId: randomUUID(), expectedRevision: task.revision,
      assignmentId: null, assignmentGeneration: task.assignmentGeneration });
    held = store.getTask(claimed.target.id);
  } finally { store.close(); }
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  const before = fs.readFileSync(profile.dbPath);
  let opens = 0;
  const errors = [];
  for (const [field, value] of [...bad, ['revision', '0'], ['assignment', 'x'.repeat(201)],
    ['generation', '1.5'], ['id', ' '], ['extra', 'unexpected']]) {
    const flags = { project: root, 'agent-id': actor.sessionUuid, agent: actor.name,
      'request-id': randomUUID(), revision: String(held.revision), assignment: held.assignment.id,
      generation: String(held.assignmentGeneration), ...options };
    const args = ['task', action, field === 'id' ? value : held.id];
    if (field === 'extra') args.push(value);
    else if (field !== 'id') flags[field] = value;
    for (const [key, operand] of Object.entries(flags)) if (operand !== undefined) args.push('--' + key, operand);
    const response = await runCLI(args, { cwd: root, env: {}, openStore(settings) {
      opens++;
      return openStore(settings);
    } });
    assert.equal(response.exitCode, 1, field);
    assert.ok(Buffer.byteLength(response.output) <= 2048);
    errors.push(JSON.parse(response.output).error?.code);
  }
  const reader = new DatabaseSync(profile.dbPath, { readOnly: true });
  let mode;
  try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { reader.close(); }
  assert.deepEqual({ opens, mode, unchanged: fs.readFileSync(profile.dbPath).equals(before) },
    { opens: 0, mode: 'delete', unchanged: true });
  for (const code of errors) assert.ok(['ARGUMENT_MISSING', 'ARGUMENT_INVALID', 'INVALID_INPUT'].includes(code), code);
});
