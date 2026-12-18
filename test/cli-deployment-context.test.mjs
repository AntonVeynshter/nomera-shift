import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';

const actions = ['list', 'show', 'verify', 'compare'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-deployment-context-')));
  t.after(() => { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const name of ['.nomera-shift', 'installed', 'source']) fs.mkdirSync(path.join(root, name));
  const members = [
    ['first.bin', Buffer.alloc(2 * 1024 * 1024 + 17, 0x61)],
    ['second.bin', Buffer.from('The next member must not be read after expiry.\n')],
  ];
  const files = {};
  for (const tree of ['installed', 'source']) for (const [name, bytes] of members) {
    const reference = tree + '/' + name;
    fs.writeFileSync(path.join(root, reference), bytes);
    files[reference] = sha(bytes);
  }
  const manifest = JSON.stringify({ files: members.map(([name, bytes]) =>
    ({ path: name, bytes: bytes.length, sha256: sha(bytes) })), release: 'context-fixture' });
  fs.writeFileSync(path.join(root, 'manifest.json'), manifest);
  files['manifest.json'] = sha(manifest);
  const profile = JSON.stringify({
    schemaVersion: 1, projectId: 'cli-deployment-context',
    artifactRoots: ['.'],
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper') },
    deployments: { game: { root: 'installed', sourceRoot: 'source',
      manifest: { path: 'manifest.json', sha256: sha(manifest), versions: { game: '/release' } } } },
  });
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), profile);
  files['.nomera-shift/profile.json'] = sha(profile);
  let remaining = 30000;
  const operationContext = Object.freeze({ remainingMs: () => remaining });
  return {
    root, operationContext, expire() { remaining = 0; },
    async invoke(action, options = {}) {
      const { project = root } = options;
      const context = Object.hasOwn(options, 'context') ? options.context : operationContext;
      const response = await runCLI(['deployment', action, ...(action === 'list' ? [] : ['game']),
        '--project', project], { cwd: root, env: {}, operationContext: context,
        openStore() { assert.fail('Deployment observations must not open a task Store.'); } });
      return { ...response, value: JSON.parse(response.output) };
    },
    unchanged() {
      for (const [file, digest] of Object.entries(files))
        assert.equal(sha(fs.readFileSync(path.join(root, file))), digest, file);
      assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')), ['profile.json']);
      assert.deepEqual(fs.readdirSync(root).sort(), ['.nomera-shift', 'installed', 'manifest.json', 'source']);
    },
  };
}

for (const action of actions) {
  test('CLI deployment ' + action + ' keeps ordinary observation output with an explicit context', async t => {
    const f = fixture(t);
    const ordinary = await f.invoke(action, { context: undefined });
    const bound = await f.invoke(action);
    assert.equal(ordinary.exitCode, 0, ordinary.output);
    assert.equal(bound.exitCode, 0, bound.output);
    const stable = value => {
      const { startedAt, observedAt, ...rest } = value;
      return rest;
    };
    assert.deepEqual(stable(bound.value), stable(ordinary.value));
    assert.equal(bound.value.runtimeObserved, false);
    if (action === 'list') {
      assert.deepEqual(bound.value.items, ['game']);
      assert.equal(bound.value.configurationOnly, true);
    } else {
      assert.equal(bound.value.files, 2);
      assert.equal(bound.value.filesVerified, action !== 'show');
      if (action !== 'show') assert.equal(bound.value.installed.matched, 2);
      if (action === 'compare') assert.equal(bound.value.source.matched, 2);
    }
    f.unchanged();
  });

  for (const missing of [false, true]) {
    test('expired CLI deployment ' + action + ' stops before ' + (missing ? 'missing' : 'existing') + ' project I/O', async t => {
      const f = fixture(t);
      let io = 0;
      const open = fs.openSync, realpath = fs.realpathSync.native;
      t.mock.method(fs, 'openSync', function (...args) { io++; return open.apply(this, args); });
      t.mock.method(fs.realpathSync, 'native', function (...args) { io++; return realpath.apply(this, args); });
      f.expire();
      let result;
      try { result = await f.invoke(action, { project: missing ? path.join(f.root, 'missing-project') : f.root }); }
      finally { t.mock.restoreAll(); }
      t.diagnostic(JSON.stringify({ action, missing, io, error: result.value.error?.code }));
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(result.value.error?.code, 'RUN_DEADLINE_EXCEEDED', result.output);
      assert.equal(io, 0);
      f.unchanged();
    });
  }
}

function expireAfterRealRead(t, f, target) {
  const selected = new Map(['manifest.json', 'installed/first.bin', 'installed/second.bin',
    'source/first.bin', 'source/second.bin'].map(name => [path.join(f.root, name), name]));
  const observed = Object.fromEntries([...selected.values()].map(name =>
    [name, { opens: 0, reads: 0, bytes: 0, closes: 0, closedDescriptor: false }]));
  const active = new Map();
  let expired = false, readsAfterExpiry = 0;
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const descriptor = open.call(this, file, ...args);
    const name = selected.get(String(file));
    if (name) { active.set(descriptor, name); observed[name].opens++; }
    return descriptor;
  });
  t.mock.method(fs, 'readSync', function (...args) {
    const alreadyExpired = expired;
    const count = read.apply(this, args);
    const name = active.get(args[0]);
    if (alreadyExpired) readsAfterExpiry++;
    if (name) {
      observed[name].reads++;
      observed[name].bytes += count;
      if (!expired && name === target && count > 0) { expired = true; f.expire(); }
    }
    return count;
  });
  t.mock.method(fs, 'closeSync', function (descriptor) {
    const name = active.get(descriptor);
    const result = close.call(this, descriptor);
    if (name) {
      active.delete(descriptor);
      observed[name].closes++;
      try { fs.fstatSync(descriptor); }
      catch (error) { observed[name].closedDescriptor = error.code === 'EBADF'; }
    }
    return result;
  });
  return {
    observed,
    assertStopped() {
      assert.equal(expired, true, 'A real selected read must reach the expiry point.');
      assert.equal(readsAfterExpiry, 0);
      assert.equal(active.size, 0);
      assert.equal(observed[target].opens, 1);
      assert.equal(observed[target].reads, 1);
      assert.ok(observed[target].bytes > 0);
      assert.equal(observed[target].closes, 1);
      assert.equal(observed[target].closedDescriptor, true);
    },
  };
}

for (const action of ['show', 'verify', 'compare']) {
  test('CLI deployment ' + action + ' retains expiry during the actual manifest read', async t => {
    const f = fixture(t);
    const watch = expireAfterRealRead(t, f, 'manifest.json');
    let result;
    try { result = await f.invoke(action); }
    finally { t.mock.restoreAll(); }
    t.diagnostic(JSON.stringify({ action, error: result.value.error?.code, observed: watch.observed }));
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.value.error?.code, 'RUN_DEADLINE_EXCEEDED', result.output);
    watch.assertStopped();
    for (const tree of ['installed', 'source']) for (const name of ['first.bin', 'second.bin'])
      assert.equal(watch.observed[tree + '/' + name].opens, 0);
    f.unchanged();
  });
}

for (const action of ['verify', 'compare']) {
  test('CLI deployment ' + action + ' stops the next real member read after expiry', async t => {
    const f = fixture(t);
    const watch = expireAfterRealRead(t, f, 'installed/first.bin');
    let result;
    try { result = await f.invoke(action); }
    finally { t.mock.restoreAll(); }
    t.diagnostic(JSON.stringify({ action, error: result.value.error?.code, observed: watch.observed }));
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.value.error?.code, 'RUN_DEADLINE_EXCEEDED', result.output);
    watch.assertStopped();
    assert.equal(watch.observed['installed/first.bin'].bytes, 1024 * 1024);
    for (const name of ['installed/second.bin', 'source/first.bin', 'source/second.bin'])
      assert.equal(watch.observed[name].opens, 0);
    f.unchanged();
  });
}
