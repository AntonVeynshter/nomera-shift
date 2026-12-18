import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProject } from '../src/profile-composition.mjs';
import { loadProject as loadFoundation } from '../src/profile.mjs';
import { readSourcePage } from '../src/source-read.mjs';

function fixture(t) {
  const parent = process.env.KEDR_FIXTURE_ROOT ?? os.tmpdir();
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(parent), 'shift-nested-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift');
  const dbDirectory = path.join(privateRoot, 'db');
  fs.mkdirSync(dbDirectory, { recursive: true });
  fs.mkdirSync(path.join(root, 'src'));
  const sourceFile = path.join(root, 'src', 'example.txt');
  const text = 'an authorized source read is independent of task storage\n';
  fs.writeFileSync(sourceFile, text);
  const profileFile = path.join(privateRoot, 'profile.json');
  const profile = { schemaVersion: 1, projectId: 'nested-storage-isolation',
    storage: { adapter: 'sqlite', file: 'db/tasks.sqlite' },
    artifactRoots: ['.'], sourceRead: { roots: ['src'] } };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  const read = () => readSourcePage(loadProject(root, { purpose: 'source' }),
    { path: 'src/example.txt' });
  return { root, privateRoot, dbDirectory, sourceFile, text, profileFile, profile, save, read };
}

function assertInputsUnchanged(f, before) {
  assert.equal(fs.readFileSync(f.profileFile, 'utf8'), before);
  assert.equal(fs.readFileSync(f.sourceFile, 'utf8'), f.text);
}

test('healthy nested storage configuration allows source reads without creating a database', t => {
  const f = fixture(t), before = fs.readFileSync(f.profileFile, 'utf8');
  assert.equal(f.read().chunk, f.text);
  assert.equal(loadProject(f.root, { purpose: 'doctor' }).projectId, f.profile.projectId);
  for (const capability of ['task', 'roles'])
    assert.equal(loadFoundation(f.root, { capability }).dbPath, path.join(f.dbDirectory, 'tasks.sqlite'));
  assert.deepEqual(fs.readdirSync(f.dbDirectory), []);
  assertInputsUnchanged(f, before);
});

test('a missing unrelated database directory does not disable an authorized source read or doctor', t => {
  const f = fixture(t), before = fs.readFileSync(f.profileFile, 'utf8');
  assert.equal(f.read().chunk, f.text);
  fs.rmdirSync(f.dbDirectory);
  for (const capability of ['task', 'roles'])
    assert.throws(() => loadFoundation(f.root, { capability }), { code: 'ENOENT' });
  assert.equal(f.read().chunk, f.text);
  assert.equal(loadProject(f.root, { purpose: 'doctor' }).projectId, f.profile.projectId);
  assert.equal(fs.existsSync(f.dbDirectory), false);
  assertInputsUnchanged(f, before);
});

test('an unrelated non-directory storage component does not disable source reads or doctor', t => {
  const f = fixture(t), before = fs.readFileSync(f.profileFile, 'utf8');
  assert.equal(f.read().chunk, f.text);
  fs.rmdirSync(f.dbDirectory);
  const marker = 'existing unrelated storage-path file\n';
  fs.writeFileSync(f.dbDirectory, marker);
  for (const capability of ['task', 'roles'])
    assert.throws(() => loadFoundation(f.root, { capability }), { code: 'PATH_NOT_DIRECTORY' });
  assert.equal(f.read().chunk, f.text);
  assert.equal(loadProject(f.root, { purpose: 'doctor' }).projectId, f.profile.projectId);
  assert.equal(fs.readFileSync(f.dbDirectory, 'utf8'), marker);
  assertInputsUnchanged(f, before);
});

test('non-storage capabilities retain structural storage and lexical containment refusals', t => {
  const f = fixture(t);
  for (const file of ['../outside.sqlite', '.', path.resolve(f.root, 'outside.sqlite'), 5]) {
    f.profile.storage = { adapter: 'sqlite', file }; f.save();
    for (const purpose of ['source', 'doctor'])
      assert.throws(() => loadProject(f.root, { purpose }), { code: 'STORAGE_PATH_INVALID' });
  }
  delete f.profile.storage; f.save();
  for (const purpose of ['source', 'doctor'])
    assert.throws(() => loadProject(f.root, { purpose }), { code: 'STORAGE_ADAPTER_UNSUPPORTED' });
  assert.equal(fs.readFileSync(f.sourceFile, 'utf8'), f.text);
  assert.deepEqual(fs.readdirSync(f.dbDirectory), []);
});
