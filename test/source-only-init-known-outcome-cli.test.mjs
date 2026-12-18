import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';

const SAFE_MESSAGE = 'The operation failed unexpectedly; no raw stack or external driver error was printed.';
const identity = stat => Object.fromEntries(
  ['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-init-cli-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, namespace: path.join(root, '.nomera-shift'), file: path.join(root, '.nomera-shift', 'profile.json') };
}
async function initialize(f, id) {
  let storeCalls = 0;
  const result = await runCLI(['init', '--source-only', '--project', f.root, '--id', id], {
    cwd: f.root, env: {},
    openStore() { storeCalls++; throw new Error('Source-only init unexpectedly opened task storage'); },
  });
  assert.equal(storeCalls, 0);
  return result;
}
function safeFailure(result, f, failure) {
  assert.equal(result.exitCode, 1, result.output);
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  const value = JSON.parse(result.output);
  assert.equal(value.ok, false);
  assert.deepEqual(value.error, { code: 'INTERNAL_ERROR', message: SAFE_MESSAGE });
  for (const text of [failure.message, f.root, JSON.stringify(f.root).slice(1, -1)]) {
    assert.equal(result.output.includes(text), false, 'private failure/path data must not be printed');
  }
  return value;
}

test('CLI source-only init retains known publication after an ordinary post-rename read failure',
  { concurrency: false, timeout: 10000 }, async t => {
    const f = fixture(t), id = 'cli-known-publication';
    const failure = Object.assign(new Error('PRIVATE_CLI_INIT_POST_RENAME_FAILURE'), { code: 'EIO' });
    const originalStack = failure.stack;
    const open = fs.openSync, rename = fs.renameSync;
    let published, renames = 0, rejectedReads = 0, result;
    try {
      fs.renameSync = function (from, to, ...rest) {
        const returned = rename.call(this, from, to, ...rest);
        if (typeof to === 'string' && path.resolve(to) === f.file) {
          renames++;
          // The real rename has completed. Set published only after this own
          // snapshot, so the snapshot itself cannot trigger the read fault.
          published = { bytes: fs.readFileSync(f.file), identity: identity(fs.lstatSync(f.file, { bigint: true })) };
        }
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
      result = await initialize(f, id);
    } finally {
      fs.openSync = open; fs.renameSync = rename; syncBuiltinESMExports();
    }
    assert.equal(renames, 1);
    assert.equal(rejectedReads, 1, 'only the post-publication final-file read was refused');
    const expected = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'source-only', projectId: id }, null, 2) + '\n');
    assert.deepEqual(published.bytes, expected);
    assert.deepEqual(fs.readFileSync(f.file), published.bytes);
    assert.deepEqual(identity(fs.lstatSync(f.file, { bigint: true })), published.identity);
    assert.deepEqual(fs.readdirSync(f.namespace), ['profile.json']);
    assert.equal(Object.getPrototypeOf(failure), Error.prototype);
    assert.equal(failure.message, 'PRIVATE_CLI_INIT_POST_RENAME_FAILURE');
    assert.equal(failure.stack, originalStack);
    assert.equal(failure.code, 'EIO');
    assert.equal(failure.details.effect, 'committed');
    assert.equal(failure.details.published, true);
    assert.equal(failure.result.profileFile, f.file);
    assert.equal(failure.result.projectId, id);
    assert.equal(failure.result.kind, 'source-only');
    assert.equal(failure.result.publication.published, true);
    assert.equal(failure.result.publication.file, f.file);
    assert.equal(failure.result.publication.bytes, expected.length);
    assert.equal(failure.result.publication.warning, undefined);
    const value = safeFailure(result, f, failure);
    assert.deepEqual(value.initialization, { profile: 'published', storage: 'not-started' });
  });

test('CLI source-only init does not invent a publication marker for a pre-publication open failure',
  { concurrency: false, timeout: 10000 }, async t => {
    const f = fixture(t);
    const failure = Object.assign(new Error('PRIVATE_CLI_INIT_PRE_PUBLICATION_FAILURE'), { code: 'EIO' });
    const originalStack = failure.stack;
    const open = fs.openSync, rename = fs.renameSync;
    let rejectedOpens = 0, renames = 0, result;
    try {
      fs.openSync = function (file, flags, ...rest) {
        if (typeof file === 'string' && path.dirname(file) === f.namespace &&
            path.basename(file).startsWith('.profile.json.') && file.endsWith('.tmp') && flags === 'wx') {
          rejectedOpens++;
          throw failure;
        }
        return open.call(this, file, flags, ...rest);
      };
      fs.renameSync = function (from, to, ...rest) {
        if (typeof to === 'string' && path.resolve(to) === f.file) renames++;
        return rename.call(this, from, to, ...rest);
      };
      syncBuiltinESMExports();
      result = await initialize(f, 'cli-no-publication');
    } finally {
      fs.openSync = open; fs.renameSync = rename; syncBuiltinESMExports();
    }
    assert.equal(rejectedOpens, 1);
    assert.equal(renames, 0);
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(fs.readdirSync(f.namespace), []);
    assert.equal(Object.getPrototypeOf(failure), Error.prototype);
    assert.equal(failure.message, 'PRIVATE_CLI_INIT_PRE_PUBLICATION_FAILURE');
    assert.equal(failure.stack, originalStack);
    assert.equal(failure.code, 'EIO');
    assert.equal(failure.result, undefined);
    assert.equal(failure.details.published, false);
    assert.equal(failure.details.effect, 'absent');
    assert.equal(failure.details.publicationAttempted, false);
    const value = safeFailure(result, f, failure);
    assert.equal(Object.hasOwn(value, 'initialization'), false);
    assert.equal(Object.hasOwn(value, 'committed'), false);
  });
