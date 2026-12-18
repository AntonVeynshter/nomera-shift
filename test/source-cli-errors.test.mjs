import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { readSourcePage } from '../src/source-read.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const ancestorMarker = 'PRIVATE_ANCESTOR_A_8421';
const nestedMarker = 'PRIVATE_NESTED_B_8421';
const bodyMarker = 'PRIVATE_SOURCE_BODY_MUST_NOT_ESCAPE_8421';

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-privacy-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const makeProject = (relative, projectId, body = 'export const example = true;\n') => {
    const root = path.join(outer, relative);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, '.nomera-shift'), { recursive: true });
    const configuration = {
      schemaVersion: 1, projectId,
      storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'missing-helper.exe'), helperSha256: '0'.repeat(64) },
      artifactRoots: ['absent-artifacts'],
      acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      policy: { allowWaitRelease: false }, sourceRead: { roots: ['src'] },
    };
    const persist = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(configuration, null, 2) + '\n');
    fs.writeFileSync(path.join(root, 'src', 'example.mjs'), body);
    persist();
    return {
      root, configuration, persist, body,
      runtimeProfile: () => ({ ...configuration, root, privateRoot: path.join(root, '.nomera-shift') }),
    };
  };
  return { outer, makeProject };
}

function tree(root) {
  const entries = [];
  const visit = (directory, prefix = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix ? prefix + '/' + name : name;
      if (fs.lstatSync(file).isDirectory()) {
        entries.push({ path: relative, type: 'directory' });
        visit(file, relative);
      } else entries.push({ path: relative, type: 'file', sha256: hash(fs.readFileSync(file)) });
    }
  };
  visit(root);
  return entries;
}

function assertNoEcho(value, forbidden) {
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).toLowerCase();
  for (const item of forbidden) {
    for (const spelling of new Set([item, item.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth++) {
        assert.ok(!text.includes(encoded.toLowerCase()), 'A synthetic private path or source value escaped');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}

async function invoke(argv, cwd) {
  let storeCalls = 0;
  const result = await runCLI(argv, {
    cwd, env: {},
    openStore() { storeCalls++; assert.fail('Source error handling must not open the task store'); },
  });
  assert.equal(storeCalls, 0);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

test('ambiguous source read hides candidate paths while explicit selections remain usable', async t => {
  const f = fixture(t);
  const ancestor = f.makeProject(ancestorMarker, 'cli-private-a', 'export const selected = "ancestor";\n');
  const nested = f.makeProject(path.join(ancestorMarker, nestedMarker), 'cli-private-b', 'export const selected = "nested";\n');
  const before = tree(f.outer);
  const ambiguous = await invoke(['source', 'read', 'src/example.mjs'], nested.root);
  assert.equal(ambiguous.exitCode, 1);
  assert.equal(ambiguous.value.ok, false);
  assert.equal(ambiguous.value.error.code, 'AMBIGUOUS_PROJECT');
  assert.equal(ambiguous.value.error.message, 'More than one ancestor project profile exists. Select --project PATH explicitly.');
  assert.ok(!Object.hasOwn(ambiguous.value.error, 'details'));
  assertNoEcho(ambiguous.output, [
    f.outer, ancestor.root, nested.root,
    fs.realpathSync.native(ancestor.root), fs.realpathSync.native(nested.root),
    ancestorMarker, nestedMarker, ancestor.body, nested.body,
  ]);
  assertNoEcho(ambiguous.value, [ancestorMarker, nestedMarker]);
  for (const project of [ancestor, nested]) {
    const explicit = await invoke(['source', 'read', 'src/example.mjs', '--project', project.root], nested.root);
    assert.equal(explicit.exitCode, 0, explicit.output);
    assert.equal(explicit.value.projectId, project.configuration.projectId);
    assert.equal(explicit.value.chunk, project.body);
  }
  assert.deepEqual(tree(f.outer), before);
});

test('one ancestor project still discovers automatically and equals explicit source reading', async t => {
  const f = fixture(t);
  const project = f.makeProject(ancestorMarker, 'cli-single-project', '\ufeffexport const token = { value: true };\r\n');
  const cwd = path.join(project.root, 'src', 'deep', 'directory');
  fs.mkdirSync(cwd, { recursive: true });
  const before = tree(f.outer);
  const automatic = await invoke(['source', 'read', 'src/example.mjs'], cwd);
  const explicit = await invoke(['source', 'read', 'src/example.mjs', '--project', project.root], cwd);
  assert.equal(automatic.exitCode, 0, automatic.output);
  assert.equal(explicit.exitCode, 0, explicit.output);
  assert.equal(automatic.output, explicit.output);
  assert.equal(automatic.value.chunk, project.body);
  assert.deepEqual(tree(f.outer), before);
});

test('an absent explicit private-marker project retains the fixed LOCAL_IO_ENOENT response', async t => {
  const f = fixture(t);
  const project = f.makeProject(ancestorMarker, 'cli-existing-project');
  const missingMarker = 'PRIVATE_MISSING_PROJECT_MUST_NOT_ESCAPE_8421';
  const missing = path.join(f.outer, missingMarker);
  assert.ok(!fs.existsSync(missing));
  const before = tree(f.outer);
  const result = await invoke(['source', 'read', 'src/example.mjs', '--project', missing], project.root);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.code, 'LOCAL_IO_ENOENT');
  assert.equal(result.value.error.message, 'A required local path could not be accessed. Check the selected project, configured roots and file permissions.');
  assert.ok(!Object.hasOwn(result.value.error, 'details'));
  assertNoEcho(result.output, [missingMarker, missing, f.outer, project.root]);
  assert.deepEqual(tree(f.outer), before);
});

test('configured source exclusion keeps its safe reason detail without file contents', async t => {
  const f = fixture(t);
  const project = f.makeProject(ancestorMarker, 'cli-excluded-project', bodyMarker + '\n');
  project.configuration.sourceRead.deniedPaths = ['src/example.mjs'];
  project.persist();
  const before = tree(f.outer);
  const result = await invoke(['source', 'read', 'src/example.mjs', '--project', project.root], project.root);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.code, 'SOURCE_READ_PATH_DENIED');
  assert.deepEqual(result.value.error.details, { reason: 'configured-deny' });
  assertNoEcho(result.output, [bodyMarker, project.root, ancestorMarker]);
  assert.deepEqual(tree(f.outer), before);
});

test('finite credential protection keeps the existing safe rule detail without the value', async t => {
  const f = fixture(t);
  const syntheticCredential = 'ghp_' + 'A'.repeat(36);
  const project = f.makeProject(ancestorMarker, 'cli-credential-project', bodyMarker + '\n' + syntheticCredential + '\n');
  const before = tree(f.outer);
  let expectedDetails;
  assert.throws(() => readSourcePage(project.runtimeProfile(), { path: 'src/example.mjs' }), error => {
    assert.equal(error.code, 'SOURCE_READ_CREDENTIAL_CONTENT');
    assert.equal(typeof error.details.rule, 'string');
    expectedDetails = error.details;
    return true;
  });
  const result = await invoke(['source', 'read', 'src/example.mjs', '--project', project.root], project.root);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.code, 'SOURCE_READ_CREDENTIAL_CONTENT');
  assert.deepEqual(result.value.error.details, expectedDetails);
  assert.deepEqual(Object.keys(result.value.error.details), ['rule']);
  assertNoEcho(result.output, [syntheticCredential, bodyMarker, project.root, ancestorMarker]);
  assert.deepEqual(tree(f.outer), before);
});
