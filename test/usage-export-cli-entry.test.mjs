import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const ACTOR = '166ec0a8-c083-4694-9a0a-1b114ac431de';

for (const selection of ['existing', 'missing']) {
  test('runCLI usage export rejects an expired caller: ' + selection + ' project', async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-export-cli-entry-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
    const privateRoot = path.join(root, '.nomera-shift'), data = path.join(root, 'data');
    const profileFile = path.join(privateRoot, 'profile.json'), source = path.join(data, 'sdk.json');
    const missing = path.join(root, 'missing-project');
    fs.mkdirSync(privateRoot); fs.mkdirSync(data);
    const profileBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1, projectId: 'usage-export-cli-entry',
      storage: { adapter: 'sqlite', file: 'tasks.sqlite' }, artifactRoots: ['.'],
      policy: { allowWaitRelease: false },
      acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
        { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'fixture-account',
          context: { agentId: 'agent-one', taskId: 'task-one', role: 'developer' } },
      ] },
    }));
    const sourceBytes = Buffer.from(JSON.stringify({
      id: 'resp-one', model: 'test-model', created_at: 1796551200,
      usage: { input_tokens: '9007199254740993', output_tokens: '20' },
    }));
    fs.writeFileSync(profileFile, profileBytes); fs.writeFileSync(source, sourceBytes);
    assert.equal(fs.existsSync(missing), false);
    let elapsed = 0;
    const operationContext = createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed });
    elapsed = 1000;
    assert.equal(operationContext.remainingMs(), 0);

    const result = await runCLI([
      'usage', 'export', '--format', 'json', '--project', selection === 'existing' ? root : missing,
    ], { cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR }, operationContext });
    const value = JSON.parse(result.output);
    // Expired admission must precede both publication from this valid profile
    // and discovery of a missing explicitly selected project.
    const observed = {
      exitCode: result.exitCode, ok: value.ok, code: value.error?.code,
      usageDirectoryCreated: fs.existsSync(path.join(privateRoot, 'usage')),
      exportDirectoryCreated: fs.existsSync(path.join(privateRoot, 'usage', 'exports')),
      taskAuthorityFiles: ['tasks.sqlite', 'tasks.sqlite-journal', 'tasks.sqlite-wal', 'tasks.sqlite-shm']
        .filter(name => fs.existsSync(path.join(privateRoot, name))),
      missingProjectCreated: fs.existsSync(missing),
    };
    assert.deepEqual(fs.readFileSync(profileFile), profileBytes);
    assert.deepEqual(fs.readFileSync(source), sourceBytes);
    assert.deepEqual(observed, {
      exitCode: 1, ok: false, code: 'RUN_DEADLINE_EXCEEDED',
      usageDirectoryCreated: false, exportDirectoryCreated: false,
      taskAuthorityFiles: [], missingProjectCreated: false,
    }, 'runCLI must retain the original context before usage discovery or export: ' + result.output);
    assert.deepEqual(fs.readdirSync(root).sort(), ['.nomera-shift', 'data']);
    assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json']);
    assert.deepEqual(fs.readdirSync(data), ['sdk.json']);
  });
}
