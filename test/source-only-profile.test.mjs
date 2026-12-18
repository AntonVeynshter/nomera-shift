import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { discoverProject, initializeProject, loadProject } from '../src/profile-composition.mjs';
import { runCLI } from '../src/cli.mjs';
import { openStore, readTaskInventory, readRoleContext } from '../src/store.mjs';
import { readSourcePage } from '../src/source-read.mjs';
import { findSourcePage } from '../src/source-find.mjs';
import { listSourcePage } from '../src/source-list.mjs';
import { findSourcePathsPage } from '../src/source-paths.mjs';

const marker = 'SOURCE_ONLY_PRIVATE_INPUT_5774';
const sha = value => createHash('sha256').update(value).digest('hex');
const cliBin = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const options = { resolveArtifactRoots: false };
const refusal = 'SOURCE_ONLY_OPERATION_REFUSED';

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-source-only-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const root = path.join(outer, 'view');
  fs.mkdirSync(path.join(root, '.nomera-shift'), { recursive: true });
  const configuration = { schemaVersion: 1, kind: 'source-only', projectId: 'source-only-fixture',
    sourceRead: { roots: ['src'], files: ['DECISIONS.md'] } };
  const dbPath = path.join(root, '.nomera-shift', 'coordination.sqlite');
  const missingArtifacts = path.join(outer, 'forbidden-artifacts-' + marker);
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  const persist = () => write('.nomera-shift/profile.json', JSON.stringify(configuration, null, 2) + '\n');
  write('DECISIONS.md', '\ufeffFirst line\r\nconst token = options.token;\r\n');
  write('src/nested/example.mjs', 'ordinary source\n');
  persist();
  return { outer, root, configuration, dbPath, missingArtifacts, write, persist };
}
function ordinary(fx) {
  return { schemaVersion: 1, projectId: fx.configuration.projectId,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['.'], sourceRead: { roots: ['src'] } };
}
function tree(root) {
  const entries = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), relative = prefix + name, stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) entries.push({ path: relative, type: 'link', target: fs.readlinkSync(file) });
      else if (stat.isDirectory()) { entries.push({ path: relative, type: 'directory' }); visit(file, relative + '/'); }
      else entries.push({ path: relative, type: 'file', sha256: sha(fs.readFileSync(file)) });
    }
  }
  visit(root); return entries;
}
function privateAbsent(output, values) {
  for (const value of values) {
    for (const spelling of new Set([value, value.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth += 1) {
        assert.ok(!output.includes(encoded), 'Private path or input appeared in a refusal');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}
function code(fn, expected) {
  assert.throws(fn, error => {
    assert.equal(error.code, expected);
    privateAbsent(String(error) + JSON.stringify(error), [marker]);
    return true;
  });
}
async function withTaskIOTrap(fx, fn) {
  const forbidden = [fx.dbPath, fx.dbPath + '-wal', fx.dbPath + '-shm', fx.missingArtifacts,
    path.join(fx.root, '.nomera-shift', 'operations'), path.join(fx.root, '.nomera-shift', 'details')].map(x => x.replace(/\\/g, '/').toLowerCase());
  const originals = [];
  let forbiddenCalls = 0;
  const replace = (object, key) => {
    const original = object[key];
    originals.push([object, key, original]);
    object[key] = function (file, ...rest) {
      if (typeof file === 'string') {
        const normalized = file.replace(/\\/g, '/').toLowerCase();
        if (forbidden.some(x => normalized === x || normalized.startsWith(x + '/'))) {
          forbiddenCalls += 1;
          assert.fail('Source-only routing reached task-storage/artifact filesystem work');
        }
      }
      return original.call(this, file, ...rest);
    };
  };
  try {
    for (const name of ['lstatSync', 'statSync', 'readFileSync', 'openSync']) replace(fs, name);
    replace(fs.realpathSync, 'native');
    syncBuiltinESMExports();
    const result = await fn();
    assert.equal(forbiddenCalls, 0);
    return result;
  } finally {
    for (const [object, key, original] of originals.reverse()) object[key] = original;
    syncBuiltinESMExports();
  }
}
async function cli(fx, args, { explicit = true, cwd = fx.root } = {}) {
  const result = await runCLI([...args, ...(explicit ? ['--project', fx.root] : [])], {
    cwd, env: {},
    openStore() { assert.fail('A source-only command opened the store'); },
    inspect() { assert.fail('A source-only command reached the runner'); },
  });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  const value = JSON.parse(result.output);
  if (!value.ok) privateAbsent(result.output, [fx.root, fx.dbPath, fx.missingArtifacts, marker]);
  return { ...result, value };
}

test('source-only loader returns a closed projection without task storage or artifact resolution', async t => {
  const fx = fixture(t), before = tree(fx.outer);
  await withTaskIOTrap(fx, () => {
    for (const purpose of ['source', 'doctor']) {
      const loaded = loadProject(fx.root, { purpose });
      assert.deepEqual(Object.keys(loaded).sort(),
        ['kind', 'privateRoot', 'profileFile', 'projectId', 'root', 'schemaVersion', 'sourceRead']);
      assert.equal(loaded.kind, 'source-only');
      assert.equal(loaded.root, fx.root);
      assert.equal(loaded.profileFile, path.join(fx.root, '.nomera-shift', 'profile.json'));
      assert.deepEqual(loaded.sourceRead, fx.configuration.sourceRead);
      assert.notEqual(loaded.sourceRead, fx.configuration.sourceRead);
      for (const key of ['storage', 'dbPath', 'helperPath', 'helperSha256', 'resolvedArtifactRoots', 'runner'])
        assert.equal(Object.hasOwn(loaded, key), false);
    }
    delete fx.configuration.sourceRead; fx.persist();
    const loaded = loadProject(fx.root, { purpose: 'source' });
    assert.equal(Object.hasOwn(loaded, 'sourceRead'), false);
    code(() => readSourcePage(loaded, { path: 'DECISIONS.md' }), 'SOURCE_READ_NOT_CONFIGURED');
  });
  fx.configuration.sourceRead = { roots: ['src'], files: ['DECISIONS.md'] }; fx.persist();
  assert.deepEqual(tree(fx.outer), before);
});

test('source-only purpose and expected-kind gates precede task path and capability resolution', async t => {
  const fx = fixture(t);
  fx.configuration.storage = { adapter: 'sqlite', file: '../' + marker };
  fx.configuration.artifactRoots = [fx.missingArtifacts]; fx.persist();
  await withTaskIOTrap(fx, () => {
    for (const supplied of [{}, options, { ...options, validateCapabilityProfiles: false }])
      code(() => loadProject(fx.root, supplied), refusal);
    code(() => loadProject(fx.root, { purpose: 'source', expectedKind: 'task' }), 'PROFILE_KIND_CHANGED');
    code(() => loadProject(fx.root, { purpose: 'doctor', expectedKind: 'task', validateCapabilityProfiles: false }), 'PROFILE_KIND_CHANGED');
    delete fx.configuration.kind; fx.persist();
    code(() => loadProject(fx.root, { purpose: 'source', expectedKind: 'source-only' }), 'PROFILE_KIND_CHANGED');
    delete fx.configuration.storage; delete fx.configuration.artifactRoots; fx.persist();
    code(() => loadProject(fx.root, { purpose: 'source', ...options }), 'STORAGE_ADAPTER_UNSUPPORTED');
    for (const kind of ['task', 'other-' + marker, null]) {
      fx.configuration.kind = kind; fx.persist();
      code(() => loadProject(fx.root, { purpose: 'source', ...options }), 'PROFILE_KIND_UNSUPPORTED');
    }
    code(() => loadProject(fx.root, { purpose: 'other-' + marker }), 'PROFILE_PURPOSE_INVALID');
    code(() => loadProject(fx.root, { expectedKind: 'other-' + marker }), 'PROFILE_KIND_INVALID');
  });
});

test('source-only profile variants reject operational fields and preserve optional source diagnostics', async t => {
  const fx = fixture(t);
  for (const field of ['storage', 'artifactRoots', 'runner', 'acceptance', 'policy', 'outbox', 'deployments', 'unexpected']) {
    fx.configuration[field] = { privateValue: marker }; fx.persist();
    for (const supplied of [{ purpose: 'source' }, { purpose: 'doctor', validateCapabilityProfiles: false }])
      code(() => loadProject(fx.root, supplied), 'SOURCE_ONLY_PROFILE_INVALID');
    delete fx.configuration[field];
  }
  fx.configuration.sourceRead = { roots: [], files: [] }; fx.persist();
  code(() => loadProject(fx.root, { purpose: 'source' }), 'SOURCE_READ_PROFILE_INVALID');
  const diagnostic = loadProject(fx.root, { purpose: 'doctor', validateCapabilityProfiles: false });
  assert.equal(diagnostic.kind, 'source-only');
  assert.deepEqual(diagnostic.sourceRead, { roots: [], files: [] });
});

test('source-only discovery requires explicit selection without changing ordinary ancestor discovery', async t => {
  const fx = fixture(t);
  const nested = path.join(fx.root, 'nested-cwd'); fs.mkdirSync(nested);
  code(() => discoverProject(nested, undefined, { purpose: 'source' }), 'SOURCE_ONLY_PROJECT_REQUIRED');
  assert.equal(discoverProject(nested, fx.root, { purpose: 'source' }).kind, 'source-only');
  const implicit = await cli(fx, ['source', 'read', 'DECISIONS.md'], { explicit: false, cwd: nested });
  assert.equal(implicit.value.error.code, 'SOURCE_ONLY_PROJECT_REQUIRED');
  fs.mkdirSync(path.join(fx.outer, '.nomera-shift'));
  fs.writeFileSync(path.join(fx.outer, '.nomera-shift', 'profile.json'), JSON.stringify(ordinary(fx)));
  const ambiguous = await cli(fx, ['source', 'read', 'DECISIONS.md'], { explicit: false, cwd: nested });
  assert.equal(ambiguous.value.error.code, 'AMBIGUOUS_PROJECT');
  assert.equal(Object.hasOwn(ambiguous.value.error, 'details'), false);
  privateAbsent(ambiguous.output, [fx.outer, fx.root]);
  assert.equal((await cli(fx, ['source', 'read', 'DECISIONS.md'])).exitCode, 0);
  fs.rmSync(path.join(fx.outer, '.nomera-shift'), { recursive: true });
  fs.writeFileSync(path.join(fx.root, '.nomera-shift', 'profile.json'), JSON.stringify(ordinary(fx)));
  const automatic = discoverProject(nested, undefined, { purpose: 'source', ...options });
  assert.equal(Object.hasOwn(automatic, 'kind'), false);
  const implicitOrdinary = await cli(fx, ['source', 'read', 'src/nested/example.mjs'], { explicit: false, cwd: nested });
  const explicitOrdinary = await cli(fx, ['source', 'read', 'src/nested/example.mjs']);
  assert.equal(implicitOrdinary.exitCode, 0); assert.deepEqual(implicitOrdinary.value, explicitOrdinary.value);
});

test('source-only CLI and real bin reuse file and directory APIs without task or driver writes', async t => {
  const fx = fixture(t), before = tree(fx.outer);
  await withTaskIOTrap(fx, async () => {
    const loaded = loadProject(fx.root, { purpose: 'source' });
    const selections = [
      { args: ['source', 'read', 'DECISIONS.md'], expected: readSourcePage(loaded, { path: 'DECISIONS.md' }) },
      { args: ['source', 'find', 'DECISIONS.md', '--literal', 'token'], expected: findSourcePage(loaded, { path: 'DECISIONS.md', literal: 'token' }) },
      { args: ['source', 'list', 'src'], expected: listSourcePage(loaded, { path: 'src' }) },
      { args: ['source', 'paths', 'src', '--literal', '.mjs'], expected: findSourcePathsPage(loaded, { path: 'src', literal: '.mjs' }) },
    ];
    for (const selection of selections) {
      const result = await cli(fx, selection.args);
      assert.equal(result.exitCode, 0); assert.deepEqual(result.value, selection.expected);
    }
  });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^NODE_/i.test(key) || /^npm_config_/i.test(key)) delete env[key];
  const result = childProcess.spawnSync(process.execPath, [cliBin, 'source', 'read', 'DECISIONS.md', '--project', fx.root],
    { cwd: fx.outer, env, encoding: 'utf8', timeout: 30000, maxBuffer: 65536, killSignal: 'SIGKILL' });
  assert.equal(result.error, undefined); assert.equal(result.status, 0); assert.equal(result.signal, null); assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), readSourcePage(loadProject(fx.root, { purpose: 'source' }), { path: 'DECISIONS.md' }));
  assert.deepEqual(tree(fx.outer), before);
  fx.configuration.sourceRead = { files: ['DECISIONS.md'] }; fx.persist();
  const original = fs.opendirSync;
  fs.opendirSync = () => assert.fail('Files-only authority must not enumerate a directory');
  try {
    for (const [args, expected] of [
      [['source', 'list', '.'], 'SOURCE_LIST_OUTSIDE_ROOTS'],
      [['source', 'paths', '.', '--literal', 'DECISIONS'], 'SOURCE_PATHS_OUTSIDE_ROOTS'],
    ]) assert.equal((await cli(fx, args)).value.error.code, expected);
  } finally { fs.opendirSync = original; }
});

test('source-only CLI refuses every unsupported command family before operational work', async t => {
  const fx = fixture(t), before = tree(fx.outer);
  const taskActions = ['create', 'comment', 'next', 'show', 'claim', 'resume', 'verify', 'transfer', 'wait', 'start',
    'finish', 'question-read', 'question-resolve', 'author-accept'];
  const commands = [
    ...taskActions.map(action => ['task', action, ...(action === 'create' || action === 'next' ? [] : ['task-fixture'])]),
    ['history'], ['request', 'show', 'request-fixture'], ['details', 'show', 'details:fixture'],
    ['outbox', 'send'], ['outbox', 'list'], ['outbox', 'show', 'message-fixture'],
    ...['list', 'show', 'verify', 'compare'].map(action => ['deployment', action, ...(action === 'list' ? [] : ['game'])]),
    ['command', 'check', 'command-fixture.json'], ['game', 'capabilities'], ['usage', 'status'],
    ['role', 'list'], ['role', 'show', 'source-fixture'], ['role', 'next'], ['role', 'join'],
    ['task', 'renew', 'task-fixture', '--renewal-number', '0',
      '--progress', 'Refusal fixture', '--evidence', 'fixture:evidence'],
    ['task', 'reassign', 'task-fixture', '--to-agent-id', '11111111-2222-4333-8444-555555555555',
      '--to-agent', 'source-only-fixture', '--reason', 'Refusal fixture'],
  ];
  await withTaskIOTrap(fx, async () => {
    for (const args of commands) {
      const result = await cli(fx, args);
      assert.equal(result.exitCode, 1, args.join(' '));
      assert.equal(result.value.error.code, refusal, args.join(' '));
      if (args[0] === 'game' && Object.hasOwn(result.value, 'providerCalled'))
        assert.equal(result.value.providerCalled, false);
    }
    const init = await cli(fx, ['init', '--artifact-root', fx.missingArtifacts]);
    assert.equal(init.exitCode, 1); assert.equal(init.value.error.code, 'PROJECT_ALREADY_INITIALIZED');
  });
  assert.deepEqual(tree(fx.outer), before);
});

test('initialization preserves existing source-only and ordinary authorities before artifact lookup', async t => {
  const fx = fixture(t);
  for (const configuration of [fx.configuration, ordinary(fx)]) {
    fs.writeFileSync(path.join(fx.root, '.nomera-shift', 'profile.json'), JSON.stringify(configuration));
    const before = tree(fx.outer);
    await withTaskIOTrap(fx, () => code(() => initializeProject(fx.root, {
      artifactRoots: [fx.missingArtifacts], runnerModule: marker,
    }), 'PROJECT_ALREADY_INITIALIZED'));
    assert.deepEqual(tree(fx.outer), before);
  }
});

test('direct store and inventory reject observed source-only kind before option getters', () => {
  const fields = ['dbPath', 'projectId', 'adapter', 'now', 'leaseMs',
    'authorize', 'verifyEvidence', 'verifyInspection', 'verifyLaunch', 'rolePolicies', 'initialize'];
  for (const invoke of [openStore, value => readTaskInventory(value), value => readRoleContext(value, ['source-fixture'])]) {
    for (const variant of ['own', 'inherited', 'accessor']) {
      let otherReads = 0, kindReads = 0;
      const supplied = variant === 'inherited' ? Object.create({ kind: 'source-only' }) : {};
      if (variant === 'own') supplied.kind = 'source-only';
      if (variant === 'accessor') Object.defineProperty(supplied, 'kind', { get() { kindReads += 1; return 'source-only'; } });
      for (const field of fields) Object.defineProperty(supplied, field, { get() { otherReads += 1; throw new Error(marker); } });
      code(() => invoke(supplied), refusal);
      assert.equal(otherReads, 0); assert.equal(kindReads, variant === 'accessor' ? 1 : 0);
    }
    const sentinel = new Error('owned kind accessor sentinel');
    let laterReads = 0;
    const throwing = { get kind() { throw sentinel; }, get dbPath() { laterReads += 1; throw new Error(marker); } };
    assert.throws(() => invoke(throwing), error => error === sentinel);
    assert.equal(laterReads, 0);
    code(() => invoke({ projectId: 'ordinary-fixture', dbPath: null }), 'INVALID_INPUT');
  }
});

test('source-only files-only line seek preserves native and CLI byte continuation', async t => {
  const fx = fixture(t);
  const suffix = ('Ø\ud83d\ude00\t"' + '\\'.repeat(48) + '"\r\n').repeat(60);
  const source = Buffer.from('\ufefffirst\r\n' + suffix, 'utf8');
  fx.configuration.sourceRead = { files: ['DECISIONS.md'] };
  fx.write('DECISIONS.md', source);
  fx.write('SIBLING.md', '\ufefffirst\r\nungranted sibling\r\n');
  fx.persist();
  const before = tree(fx.outer);
  assert.deepEqual(Object.keys(fx.configuration.sourceRead), ['files']);
  assert.equal(Buffer.byteLength('\ufefffirst\r\n', 'utf8'), 10);
  await withTaskIOTrap(fx, async () => {
    const loaded = loadProject(fx.root, { purpose: 'source' });
    for (const field of ['storage', 'dbPath', 'helperPath', 'helperSha256', 'artifactRoots', 'resolvedArtifactRoots'])
      assert.equal(Object.hasOwn(loaded, field), false);
    const first = readSourcePage(loaded, { path: 'DECISIONS.md', line: 2 });
    assert.equal(first.offset, 10);
    assert.ok(first.chunk.startsWith('Ø\ud83d\ude00\t"'));
    assert.ok(first.chunk.includes('\r\n'));
    assert.ok(Number.isSafeInteger(first.nextOffset) && first.nextOffset > first.offset);
    const cliFirst = await cli(fx, ['source', 'read', 'DECISIONS.md', '--line', '2']);
    assert.equal(cliFirst.exitCode, 0);
    assert.deepEqual(cliFirst.value, first);
    const continuation = { path: 'DECISIONS.md', offset: cliFirst.value.nextOffset, snapshot: cliFirst.value.snapshot };
    const next = readSourcePage(loaded, continuation);
    const cliNext = await cli(fx, ['source', 'read', 'DECISIONS.md',
      '--offset', String(continuation.offset), '--snapshot', continuation.snapshot]);
    assert.equal(cliNext.exitCode, 0);
    assert.deepEqual(cliNext.value, next);
    assert.equal(next.offset, first.nextOffset);
    for (const page of [first, next]) {
      const chunk = Buffer.from(page.chunk, 'utf8');
      assert.equal(page.ok, true);
      assert.equal(page.kind, 'source-page');
      assert.equal(page.totalBytes, source.length);
      assert.equal(page.sha256, sha(source));
      assert.equal(page.snapshot, first.snapshot);
      assert.ok(chunk.length > 0);
      assert.deepEqual(chunk, source.subarray(page.offset, page.offset + chunk.length));
      assert.equal(page.nextOffset, page.offset + chunk.length);
      assert.ok(page.nextOffset < source.length);
      assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n', 'utf8') <= 2048);
    }
    code(() => readSourcePage(loaded, { path: 'SIBLING.md', line: 2 }), 'SOURCE_READ_OUTSIDE_ROOTS');
    const sibling = await cli(fx, ['source', 'read', 'SIBLING.md', '--line', '2']);
    assert.equal(sibling.exitCode, 1);
    assert.equal(sibling.value.error.code, 'SOURCE_READ_OUTSIDE_ROOTS');
  });
  assert.deepEqual(tree(fx.outer), before);
});
