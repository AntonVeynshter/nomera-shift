import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { initializeProjectState } from '../src/project-initialization.mjs';
import { runCLI } from '../src/cli.mjs';
import { ShiftError } from '../src/errors.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-profile-publication-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, '.nomera-shift', 'profile.json') };
}

async function afterRenameReadFailure(f, failure, invoke) {
  const open = fs.openSync, rename = fs.renameSync;
  let published = false, renames = 0, rejectedReads = 0;
  try {
    fs.renameSync = function (from, to, ...rest) {
      const returned = rename.call(this, from, to, ...rest);
      if (typeof to === 'string' && path.resolve(to) === f.file) { published = true; renames++; }
      return returned;
    };
    fs.openSync = function (file, flags, ...rest) {
      if (published && typeof file === 'string' && path.resolve(file) === f.file && flags === 'r') {
        rejectedReads++;
        throw failure;
      }
      return open.call(this, file, flags, ...rest);
    };
    syncBuiltinESMExports();
    const outcome = await invoke();
    return { outcome, renames, rejectedReads };
  } finally {
    fs.openSync = open; fs.renameSync = rename; syncBuiltinESMExports();
  }
}

const unwritable = {
  frozen: error => Object.freeze(error),
  nonextensible: error => Object.preventExtensions(error),
  result: error => Object.defineProperty(error, 'result', { value: 'earlier result', writable: false }),
  details: error => Object.defineProperty(error, 'details', { value: { phase: 'read' }, writable: false }),
};

for (const sourceOnly of [true, false]) {
  for (const [kind, prepare] of Object.entries(unwritable)) {
    test((sourceOnly ? 'source-only' : 'ordinary') + ' init retains publication with ' + kind + ' error',
      { concurrency: false, timeout: 10000 }, async t => {
        const f = fixture(t), id = 'known-profile-' + kind;
        const failure = prepare(Object.assign(new Error('PRIVATE_POST_PUBLICATION_READ'), { code: 'EIO' }));
        const stack = failure.stack;
        let storeCalls = 0;
        const { outcome, renames, rejectedReads } = await afterRenameReadFailure(f, failure, () =>
          initializeProjectState(f.root, { id }, { sourceOnly,
            openStore() { storeCalls++; throw new Error('Storage must not start after failed profile loading'); } }));
        assert.equal(outcome.ok, false);
        assert.deepEqual(outcome.initialization, { profile: 'published', storage: 'not-started' });
        assert.equal(outcome.error.cause, failure);
        assert.equal(outcome.error.code, 'EIO');
        assert.equal(failure.message, 'PRIVATE_POST_PUBLICATION_READ');
        assert.equal(failure.stack, stack);
        assert.equal(outcome.error.result.profileFile, f.file);
        assert.equal(outcome.error.result.projectId, id);
        assert.equal(outcome.error.result.publication.published, true);
        assert.equal(outcome.error.result.publication.file, f.file);
        assert.equal(outcome.error.details.effect, 'committed');
        assert.equal(outcome.error.details.published, true);
        assert.equal(renames, 1);
        assert.equal(rejectedReads, 1);
        assert.equal(storeCalls, 0);
        const profile = JSON.parse(fs.readFileSync(f.file, 'utf8'));
        assert.equal(profile.projectId, id);
        assert.equal(profile.kind, sourceOnly ? 'source-only' : undefined);
        assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['profile.json']);
      });
  }
}

test('CLI reports known publication without printing the frozen post-rename I/O error',
  { concurrency: false, timeout: 10000 }, async t => {
    const f = fixture(t);
    const failure = Object.freeze(Object.assign(new Error('PRIVATE_PATH: ' + f.root), { code: 'EIO' }));
    const { outcome, renames, rejectedReads } = await afterRenameReadFailure(f, failure, () =>
      runCLI(['init', '--source-only', '--project', f.root, '--id', 'known-cli-profile'], {
        cwd: f.root, env: {}, openStore() { assert.fail('source-only init must not open storage'); },
      }));
    assert.equal(outcome.exitCode, 1);
    const value = JSON.parse(outcome.output);
    assert.deepEqual(value.initialization, { profile: 'published', storage: 'not-started' });
    assert.equal(value.error.code, 'INTERNAL_ERROR');
    assert.equal(outcome.output.includes('PRIVATE_PATH'), false);
    assert.equal(outcome.output.includes(f.root), false);
    assert.ok(Buffer.byteLength(outcome.output) <= 2048);
    assert.equal(renames, 1);
    assert.equal(rejectedReads, 1);
    assert.equal(fs.existsSync(f.file), true);
  });

test('a frozen domain error keeps its code and details alongside known publication',
  { concurrency: false, timeout: 10000 }, async t => {
    const f = fixture(t);
    const failure = Object.freeze(new ShiftError('RUN_CONTEXT_INVALID', 'The context clock failed.', { phase: 'read' }));
    const { outcome, renames, rejectedReads } = await afterRenameReadFailure(f, failure, () =>
      initializeProjectState(f.root, { id: 'known-domain-profile' }, { sourceOnly: true,
        openStore() { assert.fail('source-only init must not open storage'); } }));
    assert.equal(outcome.ok, false);
    assert.deepEqual(outcome.initialization, { profile: 'published', storage: 'not-started' });
    assert.ok(outcome.error instanceof ShiftError);
    assert.equal(outcome.error.cause, failure);
    assert.equal(outcome.error.code, failure.code);
    assert.equal(outcome.error.message, failure.message);
    assert.equal(outcome.error.details.phase, 'read');
    assert.equal(outcome.error.details.effect, 'committed');
    assert.equal(outcome.error.details.published, true);
    assert.equal(outcome.error.result.publication.published, true);
    assert.equal(renames, 1);
    assert.equal(rejectedReads, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['profile.json']);
  });
