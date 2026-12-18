import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { initializeProject, initializeSourceProject, loadProject } from '../src/profile-composition.mjs';
import { runCLI } from '../src/cli.mjs';
import { ShiftError } from '../src/errors.mjs';
import { VERSION } from '../src/version.mjs';

const INPUT_MESSAGE = 'Source-only initialization needs an explicit directory and only an optional id.';
const EXISTS_MESSAGE = 'A .nomera-shift entry already exists; source-only initialization will not reuse it.';
const CHANGED_MESSAGE = 'The new source-only profile changed during initialization; preserve its .nomera-shift entry for reconciliation.';
const marker = 'SOURCE_ONLY_INIT_PRIVATE_5774';
const profileModule = new URL('../src/profile-composition.mjs', import.meta.url).href;
const sha = value => createHash('sha256').update(value).digest('hex');
const normalize = value => path.resolve(value).replace(/\\/g, '/').toLowerCase();

function fixture(t) {
  const selected = process.env.TMPDIR || process.env.TEMP || os.tmpdir();
  assert.ok(selected && path.isAbsolute(selected), 'The runner must supply an owned absolute TMPDIR or TEMP');
  const parent = fs.realpathSync.native(selected);
  const outer = fs.mkdtempSync(path.join(parent, 'source-only-init-'));
  const children = [];
  t.after(async () => {
    for (const child of children) child.stop();
    const records = await Promise.all(children.map(child => child.closed));
    assert.ok(records.every(record => record.close && !record.closureUncertain),
      'Preserve fixture if an owned child did not close');
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    assert.equal(fs.existsSync(outer), false);
  });
  const project = name => {
    const root = path.join(outer, name);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'public.txt'), 'ordinary public fixture\n', { flag: 'wx' });
    return root;
  };
  return { outer, project, children };
}

function tree(root) {
  const rows = [];
  function visit(directory, prefix) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), relative = prefix + name, stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) rows.push({ path: relative, type: 'link', target: fs.readlinkSync(file) });
      else if (stat.isDirectory()) { rows.push({ path: relative, type: 'directory' }); visit(file, relative + '/'); }
      else rows.push({ path: relative, type: 'file', sha256: sha(fs.readFileSync(file)) });
    }
  }
  visit(root, '');
  return rows;
}

function patchSet() {
  const originals = [];
  return {
    set(object, key, value) { originals.push([object, key, object[key]]); object[key] = value; },
    restore() {
      for (const [object, key, original] of originals.reverse()) object[key] = original;
      syncBuiltinESMExports();
    },
  };
}

async function noTaskIO(fx, action) {
  const patches = patchSet();
  let forbidden = 0;
  const guard = file => {
    if (typeof file !== 'string') return;
    const value = normalize(file);
    if (value.startsWith(normalize(fx.outer) + '/') &&
        /\/\.nomera-shift\/(?:coordination\.sqlite(?:-wal|-shm|-journal)?|details|operations)(?:\/|$)/.test(value)) {
      forbidden += 1;
      assert.fail('Source-only initialization reached task-storage/artifact work');
    }
  };
  try {
    for (const name of ['lstatSync', 'statSync', 'existsSync', 'readFileSync', 'openSync',
      'mkdirSync', 'writeFileSync', 'readdirSync']) {
      const original = fs[name];
      patches.set(fs, name, function (file, ...rest) { guard(file); return original.call(this, file, ...rest); });
    }
    const native = fs.realpathSync.native;
    patches.set(fs.realpathSync, 'native', function (file, ...rest) { guard(file); return native.call(this, file, ...rest); });
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
      patches.set(childProcess, name, () => { forbidden += 1; assert.fail('A source-only operation launched a process'); });
    }
    syncBuiltinESMExports();
    const result = await action();
    assert.equal(forbidden, 0);
    return result;
  } finally {
    patches.restore();
  }
}

async function withoutWrites(action) {
  const patches = patchSet();
  let writes = 0;
  try {
    for (const name of ['mkdirSync', 'writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'rmSync']) {
      patches.set(fs, name, () => { writes += 1; assert.fail('Invalid input attempted a filesystem write'); });
    }
    const open = fs.openSync;
    patches.set(fs, 'openSync', function (file, flags, ...rest) {
      const writable = typeof flags === 'number'
        ? Boolean(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT))
        : /[wa+]/.test(flags);
      if (writable) { writes += 1; assert.fail('Invalid input attempted a writable open'); }
      return open.call(this, file, flags, ...rest);
    });
    syncBuiltinESMExports();
    const result = await action();
    assert.equal(writes, 0);
    return result;
  } finally { patches.restore(); }
}

async function namespaceUnread(namespace, target, action) {
  const patches = patchSet(), roots = [namespace, ...(target ? [target] : [])].map(normalize);
  let reads = 0;
  const blocked = (file, allowEntry = false) => {
    if (typeof file !== 'string') return;
    const value = normalize(file);
    if (roots.some(root => value.startsWith(root + '/') || (!allowEntry && value === root))) {
      reads += 1;
      assert.fail('An existing namespace or its linked target was inspected');
    }
  };
  try {
    for (const name of ['readFileSync', 'readdirSync', 'openSync', 'statSync']) {
      const original = fs[name];
      patches.set(fs, name, function (file, ...rest) { blocked(file); return original.call(this, file, ...rest); });
    }
    const lstat = fs.lstatSync, native = fs.realpathSync.native;
    patches.set(fs, 'lstatSync', function (file, ...rest) { blocked(file, true); return lstat.call(this, file, ...rest); });
    patches.set(fs.realpathSync, 'native', function (file, ...rest) { blocked(file); return native.call(this, file, ...rest); });
    syncBuiltinESMExports();
    const result = await action();
    assert.equal(reads, 0);
    return result;
  } finally { patches.restore(); }
}

function nativeError(action, code, message) {
  assert.throws(action, error => {
    assert.ok(error instanceof ShiftError);
    assert.equal(error.code, code);
    if (message !== undefined) assert.equal(error.message, message);
    return true;
  });
}

async function cli(fx, args, cwd = fx.outer) {
  const calls = { store: 0, roles: 0, inventory: 0, runner: 0 };
  const trap = key => () => { calls[key] += 1; assert.fail('Unexpected ' + key + ' dependency'); };
  const result = await runCLI(args, { cwd, env: {},
    openStore: trap('store'), readRoleContext: trap('roles'),
    readTaskInventory: trap('inventory'), inspect: trap('runner') });
  assert.deepEqual(calls, { store: 0, roles: 0, inventory: 0, runner: 0 });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  assert.ok(result.output.endsWith('\n'));
  const value = JSON.parse(result.output);
  for (const privateValue of [fx.outer, marker]) {
    for (const spelling of [privateValue, privateValue.replace(/\\/g, '/')]) {
      assert.ok(!result.output.includes(spelling));
      assert.ok(!result.output.includes(JSON.stringify(spelling).slice(1, -1)));
    }
  }
  return { ...result, value };
}

function skeleton(projectId) { return { schemaVersion: 1, kind: 'source-only', projectId }; }

function assertCreated(root, loaded, id) {
  assert.deepEqual(Object.keys(loaded).sort(), ['kind', 'privateRoot', 'profileFile', 'projectId', 'root', 'schemaVersion']);
  assert.equal(loaded.kind, 'source-only');
  assert.equal(loaded.projectId, id);
  assert.equal(loaded.root, fs.realpathSync.native(root));
  assert.equal(loaded.privateRoot, path.join(loaded.root, '.nomera-shift'));
  assert.equal(loaded.profileFile, path.join(loaded.privateRoot, 'profile.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(loaded.profileFile, 'utf8')), skeleton(id));
  assert.deepEqual(fs.readdirSync(loaded.privateRoot), ['profile.json']);
  assert.equal(Object.hasOwn(loaded, 'sourceRead'), false);
}

function spawnContender(fx, root, id) {
  const worker = [
    'import { initializeSourceProject } from ' + JSON.stringify(profileModule) + ';',
    'let started = false;',
    'process.on("message", message => {',
    '  if (message !== "start" || started) return; started = true;',
    '  let result;',
    '  try { const profile = initializeSourceProject(' + JSON.stringify(root) + ', { id: ' + JSON.stringify(id) + ' });',
    '    result = { ok: true, projectId: profile.projectId, kind: profile.kind };',
    '  } catch (error) { result = { ok: false, name: error.name, code: error.code }; }',
    '  process.send({ type: "result", result }, () => process.disconnect());',
    '});',
    'process.send({ type: "ready" });',
  ].join('\n');
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:NODE_|npm_config_|NOMERA_SHIFT_BEADS_HELPER)/i.test(key)));
  env.NODE_DISABLE_COMPILE_CACHE = '1';
  const child = childProcess.spawn(process.execPath, ['--input-type=module', '--eval', worker],
    { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const record = { id, ready: false, results: [], exit: null, close: null, error: null,
    deadline: false, overflow: false, closureUncertain: false, stdout: '', stderr: '' };
  let resolveReady, resolveClosed, finished = false, grace, timer;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const finish = () => {
    if (finished) return;
    finished = true; clearTimeout(timer); clearTimeout(grace);
    resolveReady(record.ready); resolveClosed(record);
  };
  const stop = () => {
    if (record.close || finished) return;
    if (!record.exit && child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch (error) { record.terminationError = { code: error.code, message: error.message }; }
    }
    if (!grace) grace = setTimeout(() => { record.closureUncertain = true; finish(); }, 3000);
  };
  const controller = { ready, closed, record, stop, start() { child.send('start'); } };
  fx.children.push(controller);
  child.on('message', message => {
    if (message?.type === 'ready') { record.ready = true; resolveReady(true); }
    if (message?.type === 'result') record.results.push(message.result);
  });
  for (const key of ['stdout', 'stderr']) child[key].setEncoding('utf8').on('data', chunk => {
    record[key] += chunk;
    if (Buffer.byteLength(record[key]) > 65536) { record.overflow = true; stop(); }
  });
  child.on('error', error => { record.error = { code: error.code, message: error.message }; });
  child.on('exit', (code, signal) => { record.exit = { code, signal }; clearTimeout(timer);
    if (!grace) grace = setTimeout(() => { record.closureUncertain = true; finish(); }, 3000);
  });
  child.on('close', (code, signal) => { record.close = { code, signal }; finish(); });
  timer = setTimeout(() => { record.deadline = true; stop(); }, 15000);
  return controller;
}

test('source-only initialization creates only an unconfigured profile without task dependencies', async t => {
  const fx = fixture(t);
  await noTaskIO(fx, async () => {
    for (const [name, options, explicitId] of [
      ['explicit', { id: 'source-fixture' }, 'source-fixture'],
      ['default', undefined, null], ['undefined-id', { id: undefined }, null],
      ['null-prototype', Object.assign(Object.create(null), { id: 'null-prototype' }), 'null-prototype'],
    ]) {
      const root = fx.project(name);
      const loaded = options === undefined ? initializeSourceProject(root) : initializeSourceProject(root, options);
      if (explicitId === null) assert.match(loaded.projectId, /^project-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assertCreated(root, loaded, explicitId ?? loaded.projectId);
    }
    const root = fx.project('cli');
    const created = await cli(fx, ['init', '--source-only', '--project', 'cli', '--id', 'cli-source']);
    assert.equal(created.exitCode, 0);
    assert.deepEqual(created.value, { ok: true, kind: 'source-only', projectId: 'cli-source',
      profile: '.nomera-shift/profile.json', sourceConfigured: false, version: VERSION });
    const loaded = loadProject(root, { purpose: 'source', expectedKind: 'source-only',
      resolveArtifactRoots: false });
    assertCreated(root, loaded, 'cli-source');
    const before = tree(root);
    const doctor = await cli(fx, ['doctor', '--project', root]);
    assert.equal(doctor.exitCode, 0);
    assert.equal(doctor.value.profileKind, 'source-only');
    assert.deepEqual(doctor.value.task, { state: 'disabled', code: 'SOURCE_ONLY_PROFILE',
      storeOpened: false, operationTested: false });
    assert.deepEqual(doctor.value.sourceRead, { configured: false, state: 'not-configured' });
    const source = await cli(fx, ['source', 'read', 'public.txt', '--project', root]);
    assert.equal(source.exitCode, 1);
    assert.equal(source.value.error.code, 'SOURCE_READ_NOT_CONFIGURED');
    assert.deepEqual(tree(root), before);
  });
});

test('source-only initialization rejects invalid inputs and closed-mode flags before writes', async t => {
  const fx = fixture(t), root = fx.project('input'), before = tree(fx.outer);
  // v0.2.0 validates ordinary input shape; hostile accessor/prototype/symbol
  // screening is deliberately outside the cooperating-caller contract.
  const badOptions = [null, [], 'options', 7, () => {}, { sourceRead: {} }, { roots: ['.'] }];
  await noTaskIO(fx, () => withoutWrites(async () => {
    for (const input of [undefined, null, 7, {}, '', 'bad\0path', new String(root)])
      nativeError(() => initializeSourceProject(input), 'SOURCE_ONLY_INIT_INPUT_INVALID', INPUT_MESSAGE);
    for (const options of badOptions)
      nativeError(() => initializeSourceProject(root, options), 'SOURCE_ONLY_INIT_INPUT_INVALID', INPUT_MESSAGE);
    for (const id of ['', 'with space', marker + '/path', 'x'.repeat(97), null, 7, new String('boxed')])
      nativeError(() => initializeSourceProject(root, { id }), 'INVALID_PROJECT_ID');
    nativeError(() => initializeSourceProject(path.join(root, 'public.txt')), 'PROJECT_NOT_DIRECTORY');
    assert.throws(() => initializeSourceProject(path.join(root, 'missing')), error => error.code === 'ENOENT');
    const missing = await cli(fx, ['init', '--source-only']);
    assert.equal(missing.exitCode, 1); assert.equal(missing.value.error.code, 'ARGUMENT_MISSING');
    const empty = await cli(fx, ['init', '--source-only', '--project', '']);
    assert.equal(empty.exitCode, 1); assert.equal(empty.value.error.code, 'ARGUMENT_MISSING');
    const booleanValue = await cli(fx, ['init', '--source-only=true', '--project', root]);
    assert.equal(booleanValue.exitCode, 1); assert.equal(booleanValue.value.error.code, 'ARGUMENT_INVALID');
    const invalidId = await cli(fx, ['init', '--source-only', '--project', root, '--id', marker + '/bad']);
    assert.equal(invalidId.exitCode, 1); assert.equal(invalidId.value.error.code, 'INVALID_PROJECT_ID');
    for (const [flag, value] of [
      ['artifact-root', '.'], ['runner', marker], ['beads-helper', path.join(fx.outer, 'retired-helper')], ['beads-helper-sha256', '0'.repeat(64)],
      ['agent-id', '11111111-2222-4333-8444-555555555555'], ['agent', marker], ['request-id', 'unused'],
      ['revision', '1'], ['assignment', 'unused'], ['source-root', '.'], ['source-files', 'public.txt'], ['template', marker],
    ]) {
      const result = await cli(fx, ['init', '--source-only', '--project', root, '--' + flag, value]);
      assert.equal(result.exitCode, 1, flag); assert.equal(result.value.error.code, 'OPTION_UNKNOWN', flag);
    }
    for (const args of [['doctor'], ['source', 'read', 'public.txt']]) {
      const result = await cli(fx, [...args, '--source-only', '--project', root]);
      assert.equal(result.exitCode, 1); assert.equal(result.value.error.code, 'OPTION_UNKNOWN');
    }
    const positional = await cli(fx, ['init', 'unexpected', '--source-only', '--project', root]);
    assert.equal(positional.exitCode, 1); assert.equal(positional.value.error.code, 'ARGUMENT_INVALID');
  }));
  assert.deepEqual(tree(fx.outer), before);
});

test('source-only initialization refuses existing namespaces without reading or changing them', async t => {
  const fx = fixture(t);
  for (const variant of ['empty', 'orphan', 'ordinary', 'source-only', 'malformed', 'file', 'link']) {
    const root = fx.project(variant), namespace = path.join(root, '.nomera-shift');
    let target;
    if (variant === 'file') fs.writeFileSync(namespace, marker);
    else if (variant === 'link') {
      target = path.join(fx.outer, 'linked-namespace-target'); fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'profile.json'), marker);
      fs.symlinkSync(target, namespace, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(fs.lstatSync(namespace).isSymbolicLink(), true);
    } else {
      fs.mkdirSync(namespace);
      if (variant === 'orphan') {
        for (const suffix of ['', '-wal', '-shm'])
          fs.writeFileSync(path.join(namespace, 'coordination.sqlite' + suffix), marker);
      }
      if (variant === 'ordinary') fs.writeFileSync(path.join(namespace, 'profile.json'),
        JSON.stringify({ schemaVersion: 1, projectId: 'ordinary', storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['.'] }));
      if (variant === 'source-only') fs.writeFileSync(path.join(namespace, 'profile.json'), JSON.stringify(skeleton('existing-source')));
      if (variant === 'malformed') fs.writeFileSync(path.join(namespace, 'profile.json'), '{' + marker);
    }
    const before = tree(fx.outer);
    await namespaceUnread(namespace, target, async () => {
      nativeError(() => initializeSourceProject(root), 'PROJECT_ALREADY_INITIALIZED', EXISTS_MESSAGE);
      const result = await cli(fx, ['init', '--source-only', '--project', root]);
      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.value.error, { code: 'PROJECT_ALREADY_INITIALIZED', message: EXISTS_MESSAGE });
    });
    if (variant === 'ordinary') {
      await noTaskIO(fx, async () => {
        nativeError(() => initializeProject(root, { artifactRoots: [path.join(root, 'missing-artifact')] }),
          'PROJECT_ALREADY_INITIALIZED', 'A profile already exists; initialization will not replace it.');
        const ordinary = await cli(fx, ['init', '--project', root, '--artifact-root', path.join(root, 'missing-artifact')]);
        assert.equal(ordinary.exitCode, 1);
        assert.equal(ordinary.value.error.code, 'PROJECT_ALREADY_INITIALIZED');
      });
    }
    assert.deepEqual(tree(fx.outer), before, variant);
  }
});

test('two actual source-only initializer processes contend for one fresh namespace', async t => {
  const fx = fixture(t), root = fx.project('contention');
  const children = [spawnContender(fx, root, 'contender-a'), spawnContender(fx, root, 'contender-b')];
  assert.deepEqual(await Promise.all(children.map(child => child.ready)), [true, true]);
  for (const child of children) child.start();
  const records = await Promise.all(children.map(child => child.closed));
  for (const record of records) {
    assert.equal(record.error, null);
    assert.equal(record.deadline, false); assert.equal(record.overflow, false);
    assert.equal(record.closureUncertain, false);
    assert.deepEqual(record.exit, { code: 0, signal: null });
    assert.deepEqual(record.close, { code: 0, signal: null });
    assert.equal(record.stdout, ''); assert.equal(record.stderr, '');
    assert.equal(record.results.length, 1);
  }
  const results = records.map(record => record.results[0]);
  const winners = results.filter(result => result.ok), losers = results.filter(result => !result.ok);
  assert.equal(winners.length, 1); assert.equal(losers.length, 1);
  assert.deepEqual(losers[0], { ok: false, name: 'ShiftError', code: 'PROJECT_ALREADY_INITIALIZED' });
  assert.equal(winners[0].kind, 'source-only');
  const profile = JSON.parse(fs.readFileSync(path.join(root, '.nomera-shift', 'profile.json'), 'utf8'));
  assert.deepEqual(profile, skeleton(winners[0].projectId));
  assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')), ['profile.json']);
  t.diagnostic('SOURCE_ONLY_INIT_CONTENTION ' + JSON.stringify({ processes: 2, ready: 2, invocations: 2,
    successes: 1, existingNamespaceRefusals: 1, exitZero: 2, closeZero: 2, retries: 0 }));
});

test('source-only publication failures close descriptors without exposing a partial final profile', async t => {
  const fx = fixture(t);
  for (const stage of ['write', 'fsync', 'close', 'write-and-close', 'final-validation']) {
    const root = fx.project(stage), profileFile = path.join(root, '.nomera-shift', 'profile.json');
    const patches = patchSet(), failure = Object.assign(new Error('Owned ' + stage + ' fixture failure'), { code: 'EIO' });
    const closeFailure = Object.assign(new Error('Owned close fixture failure'), { code: 'EIO' });
    const open = fs.openSync, write = fs.writeSync, sync = fs.fsyncSync, close = fs.closeSync;
    const rename = fs.renameSync, writeFile = fs.writeFileSync;
    let writeFd, closed = false, closeCount = 0, injected = 0, observed;
    const changed = Buffer.from(JSON.stringify(skeleton('changed-after-publication')) + '\n');
    try {
      patches.set(fs, 'openSync', function (file, flags, ...rest) {
        const fd = open.call(this, file, flags, ...rest);
        if (typeof file === 'string' && path.dirname(file) === path.dirname(profileFile) &&
            path.basename(file).startsWith('.profile.json.') && file.endsWith('.tmp') && flags === 'wx') writeFd = fd;
        return fd;
      });
      patches.set(fs, 'writeSync', function (fd, ...rest) {
        if ((stage === 'write' || stage === 'write-and-close') && fd === writeFd) {
          injected += 1;
          const partial = Buffer.from('{"schemaVersion":');
          write.call(this, fd, partial, 0, partial.length);
          throw failure;
        }
        return write.call(this, fd, ...rest);
      });
      patches.set(fs, 'fsyncSync', function (fd) {
        if (stage === 'fsync' && fd === writeFd) { injected += 1; throw failure; }
        return sync.call(this, fd);
      });
      patches.set(fs, 'closeSync', function (fd) {
        const result = close.call(this, fd);
        if (fd === writeFd && !closed) {
          closed = true; closeCount += 1;
          if (stage === 'close' || stage === 'write-and-close') {
            if (stage === 'close') injected += 1;
            throw closeFailure;
          }
        }
        return result;
      });
      patches.set(fs, 'renameSync', function (from, to) {
        const result = rename.call(this, from, to);
        if (stage === 'final-validation' && to === profileFile) {
          injected += 1; writeFile(profileFile, changed);
        }
        return result;
      });
      syncBuiltinESMExports();
      try { initializeSourceProject(root, { id: 'original-' + stage }); } catch (error) { observed = error; }
    } finally { patches.restore(); }
    assert.equal(injected, 1, stage);
    assert.equal(closed, true, stage); assert.equal(closeCount, 1, stage);
    assert.equal(typeof writeFd, 'number');
    assert.throws(() => fs.fstatSync(writeFd), error => error.code === 'EBADF');
    if (stage === 'final-validation') {
      assert.ok(observed instanceof ShiftError);
      assert.equal(observed.code, 'SOURCE_ONLY_INIT_CHANGED'); assert.equal(observed.message, CHANGED_MESSAGE);
      assert.equal(observed.details.published, true);
      assert.equal(observed.details.effect, 'committed');
      assert.deepEqual(fs.readFileSync(profileFile), changed);
    } else {
      assert.equal(observed, stage === 'close' ? closeFailure : failure);
      assert.equal(fs.existsSync(profileFile), false, 'A failed temporary write must not publish a partial profile');
      assert.deepEqual(fs.readdirSync(path.dirname(profileFile)), []);
      if (stage === 'write-and-close') assert.equal(observed.cleanupErrors[0].phase, 'close');
    }
    const beforeRetry = tree(root);
    await namespaceUnread(path.join(root, '.nomera-shift'), null, () =>
      nativeError(() => initializeSourceProject(root, { id: 'retry' }), 'PROJECT_ALREADY_INITIALIZED', EXISTS_MESSAGE));
    assert.deepEqual(tree(root), beforeRetry);
  }
});

test('source-only initialization remains discoverable in bounded help without losing existing routes', async t => {
  const fx = fixture(t), before = tree(fx.outer);
  await withoutWrites(async () => {
    for (const args of [['--help'], ['init', '--source-only', '--help']]) {
      const result = await cli(fx, args);
      assert.equal(result.exitCode, 0); assert.equal(result.value.ok, true);
      const init = result.value.usage.find(line => line.startsWith('nomera-shift init '));
      assert.ok(init?.includes('--id ID') && init.includes('--source-only'));
      for (const global of ['--project PATH', '--agent-id UUID', '--agent NAME',
        '--request-id ID', '--revision N', '--assignment ID']) {
        assert.ok(result.value.globals.includes(global), global);
      }
      const prefixes = ['doctor', 'init ', 'source read ', 'source list ',
        'task create ', 'task comment ', 'task list ', 'task next ', 'task transfer ', 'task renew ', 'role list ',
        'task start ', 'task resume ', 'task review ', 'task question-read ',
        'request show ', 'history ', 'details show ', 'outbox send ', 'deployment list ', 'command check ',
        'game ', 'usage ', 'agents '];
      for (const prefix of prefixes) assert.ok(result.value.usage.some(line => line.startsWith('nomera-shift ' + prefix)), prefix);
      for (const [prefix, alternatives] of [
        ['nomera-shift source list ', ['find PATH --literal TEXT', 'paths DIR --literal TEXT']],
        ['nomera-shift task next ', ['show ID', 'claim ID']],
        ['nomera-shift task transfer ', ['reassign ID']],
        ['nomera-shift task renew ', ['bind-resource ID --resource ID']],
        ['nomera-shift role list ', ['show ROLE', 'next [--role ROLE] [--wait-ms N]', 'join']],
        ['nomera-shift task start ', ['wait ID --run RUN_ID']],
        ['nomera-shift task resume ', ['verify ID', 'finish ID --evidence REF']],
        ['nomera-shift task question-read ', ['question-resolve ID QUESTION_ID --text TEXT']],
        ['nomera-shift outbox send ', ['list [--after MESSAGE_ID]', 'show MESSAGE_ID']],
        ['nomera-shift deployment list ', ['show ID', 'verify ID', 'compare ID']],
      ]) {
        const row = result.value.usage.find(line => line.startsWith(prefix));
        assert.ok(row, prefix);
        for (const alternative of alternatives) assert.ok(row.includes('| ' + alternative), alternative);
      }
      assert.ok(result.value.usage.every(line => !line.includes('…') && !line.includes('[clipped]')));
      assert.equal(Object.hasOwn(result.value, 'detail'), false);
      assert.equal(Object.hasOwn(result.value, 'detailRef'), false);
    }
  });
  assert.deepEqual(tree(fx.outer), before);
});
