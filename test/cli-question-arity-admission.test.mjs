import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

for (const action of ['question-read', 'question-resolve']) {
  for (const [arity, operands] of [
    ['missing', ['question-arity-task']],
    ['extra', ['question-arity-task', 'question-arity-question', 'unexpected']],
  ]) {
    test(action + ' rejects ' + arity + ' operands before reaching Store', async t => {
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-question-arity-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
      const profile = initializeProject(root, { id: 'question-arity-admission' });
      const requestId = randomUUID();
      let opens = 0;
      const response = await runCLI([
        'task', action, ...operands,
        '--project', root, '--agent-id', randomUUID(), '--agent', 'Question arity caller',
        '--request-id', requestId,
        ...(action === 'question-resolve' ? ['--text', 'The recorded criterion resolves the question.'] : []),
      ], {
        cwd: root, env: {},
        openStore() {
          opens++;
          throw new Error('Question arity must be refused before Store opening.');
        },
      });
      const reply = JSON.parse(response.output);
      const databaseExists = fs.existsSync(profile.dbPath);
      t.diagnostic(JSON.stringify({ action, arity, opens, databaseExists, error: reply.error?.code }));
      assert.equal(opens, 0, 'Malformed operands must never reach Store: ' + response.output);
      assert.equal(databaseExists, false, 'The isolated refusal must not create task storage.');
      assert.equal(response.exitCode, 1, response.output);
      assert.equal(reply.error?.code, 'ARGUMENT_INVALID', response.output);
      assert.equal(reply.error?.message, 'The command requires the task ID and question ID.', response.output);
      assert.equal(reply.requestId, requestId);
    });
  }
}
