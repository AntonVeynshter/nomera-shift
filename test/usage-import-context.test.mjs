import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createExecutionContext } from '../src/execution-context.mjs';
import { discoverProject } from '../src/profile-composition.mjs';
import { runUsageCLI } from '../src/usage-cli.mjs';
import { readUsage } from '../src/usage-ledger.mjs';

const ACTOR = '166ec0a8-c083-4694-9a0a-1b114ac431de';
const hash = value => createHash('sha256').update(value).digest('hex');

test('existing usage CLI import stops after actual source close exhausts the original context', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-import-budget-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const privateRoot = path.join(root, '.nomera-shift'), source = path.join(root, 'data', 'sdk.json');
  const profileFile = path.join(privateRoot, 'profile.json');
  const usageDirectory = path.join(privateRoot, 'usage'), ledger = path.join(usageDirectory, 'ledger.sqlite');
  fs.mkdirSync(privateRoot); fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'usage-import-budget',
    storage: { adapter: 'sqlite', file: 'tasks.sqlite' }, artifactRoots: ['.'],
    policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'fixture-account',
        context: { agentId: 'agent-one', taskId: 'task-one', sessionId: 'session-one',
          role: 'developer', phase: 'development', machineId: 'fixture-machine' } },
    ] },
  }));
  const sourceBytes = Buffer.from(JSON.stringify({
    id: 'resp-one', model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: '9007199254740993', output_tokens: '20' },
  }));
  fs.writeFileSync(source, sourceBytes);
  const profileHash = hash(fs.readFileSync(profileFile));
  const profile = discoverProject(root, root, {
    capability: 'usage', resolveArtifactRoots: false, validateCapabilityProfiles: false,
  });
  assert.equal(fs.existsSync(usageDirectory), false, 'The fixture has never imported or initialized a usage ledger.');

  let elapsed = 0, sourceOpens = 0, sourceCloses = 0, sourceReadBytes = 0;
  const operationContext = createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed });
  const originals = { openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync };
  const descriptors = new Map();
  let result;
  try {
    fs.openSync = function (...args) {
      const fd = Reflect.apply(originals.openSync, fs, args);
      descriptors.set(fd, args[0]);
      if (args[0] === source) sourceOpens++;
      return fd;
    };
    fs.readSync = function (...args) {
      const count = Reflect.apply(originals.readSync, fs, args);
      if (descriptors.get(args[0]) === source) sourceReadBytes += count;
      return count;
    };
    fs.closeSync = function (...args) {
      const file = descriptors.get(args[0]);
      const value = Reflect.apply(originals.closeSync, fs, args);
      descriptors.delete(args[0]);
      if (file === source) {
        // sourceSnapshot has already read, checked identity and computed the
        // original-byte snapshot. Only after its real cleanup close succeeds
        // does this original CLI budget expire. No ledger exists at this point.
        sourceCloses++;
        elapsed = 1000;
      }
      return value;
    };
    // Existing public API only: no new native context option or parser hook.
    result = await runUsageCLI({
      flags: { project: root, source: 'sdk' }, positional: ['usage', 'import'],
    }, { cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR }, operationContext });
  } finally {
    fs.openSync = originals.openSync;
    fs.readSync = originals.readSync;
    fs.closeSync = originals.closeSync;
    // A failed implementation cannot leak a fixture descriptor into later tests.
    for (const fd of descriptors.keys()) try { originals.closeSync(fd); } catch { /* Preserve the tested result. */ }
  }

  assert.equal(sourceOpens, 1);
  assert.equal(sourceCloses, 1, 'Expiration followed the actual configured-source close.');
  assert.equal(sourceReadBytes, sourceBytes.length, 'The complete real source was consumed before expiration.');
  assert.equal(operationContext.remainingMs(), 0);
  assert.deepEqual(fs.readFileSync(source), sourceBytes);
  assert.equal(hash(fs.readFileSync(profileFile)), profileHash);

  // Observe the actual durable result after restoring instrumentation. On the
  // old CLI this exposes the newly created SQLite ledger and its real counter,
  // rather than merely failing because a proposed new option is unsupported.
  const view = readUsage(profile);
  const observed = {
    usageDirectoryCreated: fs.existsSync(usageDirectory),
    ledgerCreated: fs.existsSync(ledger),
    initialized: view.initialized,
    records: view.totalRecords,
    inputTokens: view.records.map(record => record.metrics.inputTokens.value),
  };
  assert.deepEqual(observed, {
    usageDirectoryCreated: false, ledgerCreated: false, initialized: false, records: 0, inputTokens: [],
  }, 'Existing CLI continued to create or commit usage after the real source-close deadline boundary. CLI result: ' + result.output);
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(JSON.parse(result.output).error.code, 'RUN_DEADLINE_EXCEEDED');
  for (const suffix of ['', '-journal', '-wal', '-shm'])
    assert.equal(fs.existsSync(path.join(privateRoot, 'tasks.sqlite') + suffix), false);
  assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json']);
});
