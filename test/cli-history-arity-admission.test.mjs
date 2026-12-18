import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-history-arity-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'history-arity-admission' });
  return { root, dbPath: profile.dbPath };
}

test('history rejects an extra positional before opening its reader', async t => {
  const { root, dbPath } = fixture(t);
  let opens = 0;
  let closes = 0;
  const response = await runCLI(['history', 'unexpected', '--project', root], {
    cwd: root, env: {},
    openStore() {
      opens += 1;
      return { close() { closes += 1; } };
    },
  });
  const reply = JSON.parse(response.output);
  t.diagnostic(JSON.stringify({ opens, closes, error: reply.error?.code,
    databaseExists: fs.existsSync(dbPath) }));
  assert.equal(response.exitCode, 1);
  assert.equal(reply.error?.code, 'ARGUMENT_INVALID');
  assert.equal(reply.error?.message, 'history does not accept positional arguments.');
  assert.equal(opens, 0, 'Malformed history must not open a Store reader.');
  assert.equal(closes, 0);
  assert.equal(fs.existsSync(dbPath), false);
});

test('history without an ID forwards event filters to a read-only reader and closes once', async t => {
  const { root, dbPath } = fixture(t);
  const calls = [];
  let options;
  let filters;
  const page = { items: [], nextSeq: 7, hasMore: false };
  const response = await runCLI(['history', '--task', 'history-task', '--after-seq', '7',
    '--limit', '3', '--project', root], {
    cwd: root, env: {},
    openStore(value) {
      options = value;
      calls.push('open');
      return {
        events(input) { filters = input; calls.push('events'); return page; },
        close() { calls.push('close'); },
      };
    },
  });
  const reply = JSON.parse(response.output);
  assert.equal(response.exitCode, 0);
  assert.equal(reply.ok, true);
  assert.equal(reply.kind, 'history');
  assert.equal(reply.count, 0);
  assert.deepEqual(reply.items, page.items);
  assert.equal(reply.nextSeq, page.nextSeq);
  assert.equal(reply.hasMore, page.hasMore);
  assert.deepEqual(filters, { taskId: 'history-task', afterSeq: 7, limit: 3 });
  assert.equal(options.readOnly, true);
  assert.equal(options.initialize, false);
  assert.deepEqual(calls, ['open', 'events', 'close']);
  assert.equal(fs.existsSync(dbPath), false);
});

test('history retains the existing identity refusal before arity and backend', async t => {
  const { root, dbPath } = fixture(t);
  let opens = 0;
  const response = await runCLI(['history', 'unexpected', '--agent-id', 'not-a-uuid', '--project', root], {
    cwd: root, env: {},
    openStore() { opens += 1; throw new Error('Identity refusal must precede Store opening.'); },
  });
  const reply = JSON.parse(response.output);
  assert.equal(response.exitCode, 1);
  assert.equal(reply.error?.code, 'AGENT_ID_REQUIRED');
  assert.equal(reply.error?.message, 'Provide your session UUID with --agent-id or NOMERA_SHIFT_SESSION_ID.');
  assert.equal(opens, 0);
  assert.equal(fs.existsSync(dbPath), false);
});

test('history retains its refusal of an unsupported explicit page flag before backend', async t => {
  const { root, dbPath } = fixture(t);
  let opens = 0;
  const response = await runCLI(['history', '--offset', '0', '--project', root], {
    cwd: root, env: {},
    openStore() { opens += 1; throw new Error('Unsupported option refusal must precede Store opening.'); },
  });
  const reply = JSON.parse(response.output);
  assert.equal(response.exitCode, 1);
  assert.equal(reply.error?.code, 'OPTION_UNKNOWN');
  assert.equal(reply.error?.message, 'Option --offset is not valid for this command.');
  assert.equal(opens, 0);
  assert.equal(fs.existsSync(dbPath), false);
});
