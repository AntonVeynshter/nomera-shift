import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { normalizeRequestPageCLI } from '../src/request-receipt-page.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-request-arity-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'request-arity-admission' });
  return { root, dbPath: profile.dbPath };
}

for (const { name, operands, pageFlags, message } of [
  { name: 'missing request ID', operands: [], pageFlags: [],
    message: 'Use request show REQUEST_ID.' },
  { name: 'extra request operand', operands: ['request-id', 'unexpected'], pageFlags: [],
    message: 'Use request show REQUEST_ID.' },
  { name: 'missing request ID with an explicit page', operands: [], pageFlags: ['--offset', '0'],
    message: 'Use request show REQUEST_ID with page options.' },
  { name: 'extra request operand with an explicit page', operands: ['request-id', 'unexpected'],
    pageFlags: ['--offset', '0'], message: 'Use request show REQUEST_ID with page options.' },
]) {
  test('request show rejects ' + name + ' before opening its reader', async t => {
    const { root, dbPath } = fixture(t);
    let opens = 0;
    let closes = 0;
    const response = await runCLI(['request', 'show', ...operands, ...pageFlags, '--project', root], {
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
    if (pageFlags.length > 0) {
      assert.equal(reply.kind, 'request-receipt-error');
      assert.deepEqual(reply.error, { code: 'ARGUMENT_INVALID' });
      assert.throws(() => normalizeRequestPageCLI(
        ['request', 'show', ...operands, ...pageFlags, '--project', root], {
          positional: ['request', 'show', ...operands], flags: { offset: '0', project: root },
        }), { code: 'ARGUMENT_INVALID', message });
    } else {
      assert.equal(reply.error?.message, message);
    }
    assert.equal(opens, 0, 'Malformed request show must not open a Store reader.');
    assert.equal(closes, 0);
    assert.equal(fs.existsSync(dbPath), false);
  });
}

test('valid request show forwards the exact ID to a read-only reader and closes once', async t => {
  const { root, dbPath } = fixture(t);
  const requestId = 'request-id-1';
  const calls = [];
  let options;
  const response = await runCLI(['request', 'show', requestId, '--project', root], {
    cwd: root, env: {},
    openStore(value) {
      options = value;
      calls.push('open');
      return {
        getRequest(id) { calls.push('getRequest:' + id); return null; },
        close() { calls.push('close'); },
      };
    },
  });
  const reply = JSON.parse(response.output);
  assert.equal(response.exitCode, 1);
  assert.equal(reply.error?.code, 'REQUEST_NOT_FOUND');
  assert.equal(options.readOnly, true);
  assert.equal(options.initialize, false);
  assert.deepEqual(calls, ['open', 'getRequest:' + requestId, 'close']);
  assert.equal(fs.existsSync(dbPath), false);
});

test('request show retains the existing identity refusal before arity and backend', async t => {
  const { root, dbPath } = fixture(t);
  let opens = 0;
  const response = await runCLI(['request', 'show', '--agent-id', 'not-a-uuid', '--project', root], {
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
