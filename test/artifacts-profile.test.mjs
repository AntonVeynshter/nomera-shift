import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { discoverProject, initializeProject, loadProject } from '../src/profile-composition.mjs';
import { hashConfinedArtifact, validateRecordedVerification, verifyTaskArtifact } from '../src/artifacts.mjs';
import { beadsOptions } from './support/beads.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-verify-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  fs.mkdirSync(root);
  const profile = initializeProject(root, { id: 'test-project', ...beadsOptions() });
  const actor = { sessionUuid: randomUUID(), name: 'Verifier' };
  const contents = 'A known artifact\nHello, world 🌍\n';
  fs.writeFileSync(path.join(root, 'artifact.txt'), contents);
  const task = {
    id: 'vt-' + randomUUID(), projectId: profile.projectId, revision: 3,
    acceptance: { criterion: { type: 'sha256', artifact: 'artifact.txt', expectedSha256: hash(contents) } },
    assignment: { id: randomUUID(), generation: 1, holder: actor },
  };
  return { outer, root, profile, actor, task, contents };
}

test('verification hashes actual bytes and finish checks the saved proof again', (t) => {
  const f = fixture(t);
  const record = verifyTaskArtifact(f.profile, f.task, f.actor);
  assert.equal(record.artifact.sha256, hash(f.contents));
  assert.equal(record.artifact.bytes, Buffer.byteLength(f.contents));
  assert.equal(validateRecordedVerification(f.profile, { task: f.task, actor: f.actor, verification: { ref: record.ref } }), true);
  fs.writeFileSync(path.join(f.root, 'artifact.txt'), 'a changed result');
  assert.throws(() => validateRecordedVerification(f.profile, { task: f.task, actor: f.actor, verification: { ref: record.ref, passed: true } }), { code: 'ARTIFACT_HASH_MISMATCH' });
});

test('claimed success without a recorded proof never passes', (t) => {
  const f = fixture(t);
  assert.throws(() => validateRecordedVerification(f.profile, { task: f.task, actor: f.actor, verification: { passed: true } }), { code: 'VERIFICATION_REF_REQUIRED' });
  f.task.acceptance.criterion = { type: 'manual', description: 'Looks correct' };
  assert.throws(() => verifyTaskArtifact(f.profile, f.task, f.actor), { code: 'UNSUPPORTED_CRITERION' });
});

test('proofs bind the criterion, revision and assignment generation', (t) => {
  const f = fixture(t);
  const record = verifyTaskArtifact(f.profile, f.task, f.actor);
  const validate = (task) => validateRecordedVerification(f.profile, { task, actor: f.actor, verification: { ref: record.ref } });
  assert.throws(() => validate({ ...f.task, revision: 4 }), { code: 'VERIFICATION_STALE' });
  assert.throws(() => validate({ ...f.task, assignment: { ...f.task.assignment, id: randomUUID(), generation: 2 } }), { code: 'VERIFICATION_STALE' });
  assert.throws(() => validate({ ...f.task, acceptance: { criterion: { ...f.task.acceptance.criterion, expectedSha256: '0'.repeat(64) } } }), { code: 'VERIFICATION_STALE' });
});

test('artifact traversal and directory link escapes are rejected', (t) => {
  const f = fixture(t);
  const outside = path.join(f.outer, 'outside.txt');
  fs.writeFileSync(outside, f.contents);
  assert.throws(() => hashConfinedArtifact(f.profile, '../outside.txt'), { code: 'ARTIFACT_OUTSIDE_ROOTS' });
  fs.symlinkSync(f.outer, path.join(f.root, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => hashConfinedArtifact(f.profile, 'escape-dir/outside.txt'), { code: 'SYMLINK_PATH_REFUSED' });
  assert.throws(() => hashConfinedArtifact(f.profile, '.'), { code: 'ARTIFACT_NOT_FILE' });
});

test('artifact file symlink escapes are rejected where the OS permits creating the fixture', (t) => {
  const f = fixture(t);
  const outside = path.join(f.outer, 'outside.txt');
  fs.writeFileSync(outside, f.contents);
  try { fs.symlinkSync(outside, path.join(f.root, 'escape.txt'), 'file'); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      t.skip('Windows denied file-symlink creation; this assertion was not exercised.');
      return;
    }
    throw error;
  }
  assert.throws(() => hashConfinedArtifact(f.profile, 'escape.txt'), { code: 'SYMLINK_PATH_REFUSED' });
});

test('nested ancestor profiles require explicit project selection', (t) => {
  const f = fixture(t);
  const nested = path.join(f.root, 'nested');
  fs.mkdirSync(nested);
  initializeProject(nested, { id: 'nested-project', ...beadsOptions() });
  assert.throws(() => discoverProject(nested), { code: 'AMBIGUOUS_PROJECT' });
  assert.equal(discoverProject(nested, nested).projectId, 'nested-project');
  assert.equal(discoverProject(nested, f.root).projectId, 'test-project');
});

test('a project profile directory link is refused', (t) => {
  const f = fixture(t);
  const privateRoot = path.join(f.root, '.nomera-shift');
  const movedRoot = path.join(f.outer, 'outside-profile');
  fs.renameSync(privateRoot, movedRoot);
  fs.symlinkSync(movedRoot, privateRoot, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => loadProject(f.root), { code: 'SYMLINK_PATH_REFUSED' });
});

test('SQLite storage path and ancestor links are refused', (t) => {
  const f = fixture(t);
  const db = path.join(f.root, '.nomera-shift', 'coordination.sqlite');
  const outside = path.join(f.outer, 'outside-beads');
  fs.mkdirSync(outside);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, db, linkType);
  assert.throws(() => loadProject(f.root), { code: 'SYMLINK_PATH_REFUSED' });
  fs.unlinkSync(db);
  const parentLink = path.join(f.root, '.nomera-shift', 'linked-parent');
  fs.symlinkSync(outside, parentLink, linkType);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.storage.file = 'linked-parent/coordination.sqlite';
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  assert.throws(() => loadProject(f.root), { code: 'SYMLINK_PATH_REFUSED' });
});


test('an older SQLite profile cannot silently select a new empty authority', t => {
  const f = fixture(t);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const legacyFile = path.join(f.root, '.nomera-shift', 'earlier.sqlite');
  const original = Buffer.from('retained earlier authority');
  fs.writeFileSync(legacyFile, original);
  const declared = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  declared.storage = { adapter: 'sqlite', directory: 'earlier.sqlite' };
  fs.writeFileSync(profileFile, JSON.stringify(declared));
  assert.throws(() => loadProject(f.root), { code: 'STORAGE_PATH_INVALID' });
  assert.deepEqual(fs.readFileSync(legacyFile), original);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
});
