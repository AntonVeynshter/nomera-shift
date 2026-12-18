import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import {
  loadProject,
  discoverProject,
  initializeProject,
  taskStoreOptions,
  trustedProjectOwnerSetup,
} from '../src/profile.mjs';
import {
  loadProject as loadComposedProject,
  trustedProjectOwnerSetup as composedTrustedProjectOwnerSetup,
} from '../src/profile-composition.mjs';

// Author tests for the public setup boundary. This file does not open a Store,
// verify a bootstrap signature, enroll an owner, or perform a native operation.
const OWNER = 'a1b2c3d4-1111-4111-8111-111111111111';
const REGISTRAR = 'b2c3d4e5-2222-4222-8222-222222222222';
const OTHER_OWNER = 'c3d4e5f6-3333-4333-8333-333333333333';
const OTHER_REGISTRAR = 'd4e5f6a7-4444-4444-8444-444444444444';
const PROJECT = 'trusted-setup-project-a';
const OMIT = Symbol('omitted setup');
const LOAD_OPTIONS = Object.freeze({ capability: 'deployment' });
const keyBytes = () => generateKeyPairSync('ed25519').publicKey
  .export({ format: 'der', type: 'spki' });
const KEY_DER = keyBytes();
const KEY = KEY_DER.toString('base64url');
const OTHER_KEY = keyBytes().toString('base64url');
const CONFIG = Object.freeze({ ownerId: OWNER, publicKey: KEY, registrarActorId: REGISTRAR });

function expectedSetup(projectId = PROJECT, config = CONFIG) {
  return { projectId, ownerId: config.ownerId, publicKey: config.publicKey,
    registrarActorId: config.registrarActorId };
}

function emptyProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeProfile(root, config) {
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot, { recursive: true });
  fs.writeFileSync(path.join(privateRoot, 'profile.json'),
    JSON.stringify(config, null, 2) + '\n', 'utf8');
}

function taskConfig({ projectId = PROJECT, setup = CONFIG, extra = {} } = {}) {
  return {
    schemaVersion: 1,
    projectId,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['.'],
    ...extra,
    ...(setup === OMIT ? {} : { projectOwnerBootstrap: setup }),
  };
}

function taskProject(t, options = {}) {
  const root = emptyProject(t);
  writeProfile(root, taskConfig(options));
  return root;
}

function filesAndBytes(root) {
  const entries = [];
  function visit(directory, prefix) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix + entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        entries.push({ path: relative + '/', directory: true });
        visit(full, relative + '/');
      } else {
        assert.ok(entry.isFile(), 'the owned fixture must contain only regular files');
        entries.push({ path: relative, bytes: fs.readFileSync(full).toString('hex') });
      }
    }
  }
  visit(root, '');
  return entries;
}

function assertUnchanged(root, before) {
  assert.deepEqual(filesAndBytes(root), before);
  assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
}

function throwsCode(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error?.code, code);
    return true;
  });
}

test('a genuine selected task profile yields its four-field trusted setup', t => {
  const root = taskProject(t);
  const before = filesAndBytes(root);
  const profile = loadProject(root, LOAD_OPTIONS);
  const setup = trustedProjectOwnerSetup(profile);
  assert.deepEqual(setup, expectedSetup());
  assert.equal(Object.isFrozen(setup), true);
  assertUnchanged(root, before);
});

test('the public facade forwards the same contract without task storage', t => {
  const root = taskProject(t);
  const before = filesAndBytes(root);
  const profile = loadComposedProject(root, LOAD_OPTIONS);
  assert.deepEqual(composedTrustedProjectOwnerSetup(profile), expectedSetup());
  assert.deepEqual(trustedProjectOwnerSetup(profile), expectedSetup());
  throwsCode(() => composedTrustedProjectOwnerSetup(profile, { verified: true }),
    'PROJECT_OWNER_SETUP_INPUT_INVALID');
  assertUnchanged(root, before);
});

test('an old profile without explicit bootstrap setup keeps ordinary load behavior', t => {
  const root = taskProject(t, { setup: OMIT, extra: {
    ownerId: OWNER, publicKey: KEY, registrarActorId: REGISTRAR, verified: true,
  } });
  const before = filesAndBytes(root);
  const foundationProfile = loadProject(root, LOAD_OPTIONS);
  const facadeProfile = loadComposedProject(root, LOAD_OPTIONS);
  assert.equal(trustedProjectOwnerSetup(foundationProfile), null);
  assert.equal(composedTrustedProjectOwnerSetup(facadeProfile), null);
  assertUnchanged(root, before);
});

test('plain objects, copied snapshots and prototype wrappers cannot assert trusted setup', t => {
  const profile = loadProject(taskProject(t), LOAD_OPTIONS);
  const copies = [
    {},
    { projectId: PROJECT, projectOwnerBootstrap: { ...CONFIG }, verified: true },
    { ...profile },
    JSON.parse(JSON.stringify(profile)),
    Object.create(profile),
  ];
  for (const copy of copies) {
    throwsCode(() => trustedProjectOwnerSetup(copy), 'PROJECT_OWNER_SETUP_PROFILE_REQUIRED');
  }
  for (const value of [undefined, null, false, 0, PROJECT]) {
    throwsCode(() => trustedProjectOwnerSetup(value), 'PROJECT_OWNER_SETUP_PROFILE_REQUIRED');
  }
});

test('a genuine source-only profile is not a trusted task profile', t => {
  const root = emptyProject(t);
  writeProfile(root, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT });
  const before = filesAndBytes(root);
  const profile = loadProject(root, { purpose: 'source', resolveArtifactRoots: false });
  throwsCode(() => trustedProjectOwnerSetup(profile), 'PROJECT_OWNER_SETUP_PROFILE_REQUIRED');
  assertUnchanged(root, before);
});

test('extra accessor operands cannot supply or replace authority', t => {
  const profile = loadProject(taskProject(t), LOAD_OPTIONS);
  for (const operand of [
    undefined,
    {},
    { verified: true },
    { projectId: 'request-project', ownerId: OTHER_OWNER, publicKey: OTHER_KEY,
      registrarActorId: OTHER_REGISTRAR },
    { actor: { sessionUuid: OTHER_REGISTRAR }, projectOwnerBootstrap: { ...CONFIG } },
  ]) {
    throwsCode(() => trustedProjectOwnerSetup(profile, operand),
      'PROJECT_OWNER_SETUP_INPUT_INVALID');
  }
  assert.deepEqual(trustedProjectOwnerSetup(profile), expectedSetup());
});

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const noncanonicalKey = KEY.slice(0, -1) +
  alphabet[alphabet.indexOf(KEY.at(-1)) + 1];
const wrongAlgorithm = Buffer.concat([
  Buffer.from('302a300506032b656e032100', 'hex'), KEY_DER.subarray(12),
]).toString('base64url');
const malformedSetups = [
  ['null configuration', null],
  ['array configuration', []],
  ['string configuration', 'configured'],
  ['missing owner', { publicKey: KEY, registrarActorId: REGISTRAR }],
  ['missing key', { ownerId: OWNER, registrarActorId: REGISTRAR }],
  ['missing registrar with no actor default', { ownerId: OWNER, publicKey: KEY }],
  ['non-string owner', { ...CONFIG, ownerId: 7 }],
  ['uppercase owner', { ...CONFIG, ownerId: OWNER.toUpperCase() }],
  ['non-UUID owner', { ...CONFIG, ownerId: 'owner' }],
  ['non-string registrar', { ...CONFIG, registrarActorId: 7 }],
  ['uppercase registrar', { ...CONFIG, registrarActorId: REGISTRAR.toUpperCase() }],
  ['empty registrar', { ...CONFIG, registrarActorId: '' }],
  ['non-UUID registrar', { ...CONFIG, registrarActorId: 'current-actor' }],
  ['object key', { ...CONFIG, publicKey: { key: KEY } }],
  ['empty key', { ...CONFIG, publicKey: '' }],
  ['padded key', { ...CONFIG, publicKey: KEY + '=' }],
  ['whitespace key', { ...CONFIG, publicKey: ' ' + KEY }],
  ['noncanonical pad bits', { ...CONFIG, publicKey: noncanonicalKey }],
  ['raw key without SPKI', { ...CONFIG, publicKey: KEY_DER.subarray(12).toString('base64url') }],
  ['wrong SPKI algorithm', { ...CONFIG, publicKey: wrongAlgorithm }],
  ['truncated SPKI', { ...CONFIG, publicKey: KEY_DER.subarray(0, 43).toString('base64url') }],
  ['extra DER byte', { ...CONFIG,
    publicKey: Buffer.concat([KEY_DER, Buffer.from([0])]).toString('base64url') }],
  ['configured project override', { ...CONFIG, projectId: 'different-project' }],
  ['verified flag', { ...CONFIG, verified: true }],
  ['proof as configuration', { ...CONFIG, ownerProof: { verified: true } }],
  ['actor fallback field', { ...CONFIG, actorId: REGISTRAR }],
];

test('malformed explicit setup is deferred until the explicit accessor', async t => {
  for (const [label, setup] of malformedSetups) {
    await t.test(label, t => {
      const root = taskProject(t, { setup });
      const before = filesAndBytes(root);
      let profile;
      assert.doesNotThrow(() => { profile = loadProject(root, LOAD_OPTIONS); });
      throwsCode(() => trustedProjectOwnerSetup(profile), 'PROJECT_OWNER_SETUP_INVALID');
      assertUnchanged(root, before);
    });
  }
});

test('project binding comes from the selected loaded profile', t => {
  const first = loadProject(taskProject(t), LOAD_OPTIONS);
  const second = loadProject(taskProject(t, { projectId: 'trusted-setup-project-b' }), LOAD_OPTIONS);
  assert.deepEqual(trustedProjectOwnerSetup(first), expectedSetup(PROJECT));
  assert.deepEqual(trustedProjectOwnerSetup(second), expectedSetup('trusted-setup-project-b'));
});

test('registrar binding comes from explicit setup, not the owner or an actor default', t => {
  const configured = { ...CONFIG, registrarActorId: OTHER_REGISTRAR };
  const profile = loadProject(taskProject(t, { setup: configured }), LOAD_OPTIONS);
  assert.deepEqual(trustedProjectOwnerSetup(profile), expectedSetup(PROJECT, configured));
  assert.notEqual(trustedProjectOwnerSetup(profile).registrarActorId, OWNER);
  const missing = loadProject(taskProject(t, {
    setup: { ownerId: OWNER, publicKey: KEY },
    extra: { actor: { sessionUuid: REGISTRAR }, registrarActorId: REGISTRAR },
  }), LOAD_OPTIONS);
  throwsCode(() => trustedProjectOwnerSetup(missing), 'PROJECT_OWNER_SETUP_INVALID');
});

test('returned setup is immutable and a later disk edit cannot rewrite the loaded snapshot', t => {
  const root = taskProject(t);
  const profile = loadProject(root, LOAD_OPTIONS);
  const setup = trustedProjectOwnerSetup(profile);
  for (const [key, value] of Object.entries({
    projectId: 'different-project', ownerId: OTHER_OWNER,
    publicKey: OTHER_KEY, registrarActorId: OTHER_REGISTRAR,
  })) {
    assert.throws(() => { setup[key] = value; }, TypeError);
  }
  const replacement = {
    ownerId: OTHER_OWNER, publicKey: OTHER_KEY, registrarActorId: OTHER_REGISTRAR,
  };
  writeProfile(root, taskConfig({ projectId: 'replacement-project', setup: replacement }));
  const afterOperatorEdit = filesAndBytes(root);
  assert.deepEqual(trustedProjectOwnerSetup(profile), expectedSetup());
  assert.deepEqual(trustedProjectOwnerSetup(loadProject(root, LOAD_OPTIONS)),
    expectedSetup('replacement-project', replacement));
  assertUnchanged(root, afterOperatorEdit);
});

test('a preparation service cannot replace the disk-selected setup or project binding', t => {
  const root = taskProject(t);
  const before = filesAndBytes(root);
  const profile = loadProject(root, LOAD_OPTIONS, undefined, {
    prepareProfile(loaded) {
      // Exercise the public preparation hook, including in-place mutation.
      loaded.projectOwnerBootstrap.ownerId = OTHER_OWNER;
      loaded.projectOwnerBootstrap.publicKey = OTHER_KEY;
      loaded.projectOwnerBootstrap.registrarActorId = OTHER_REGISTRAR;
      return { ...loaded, projectId: 'prepared-project', verified: true };
    },
  });
  assert.deepEqual(trustedProjectOwnerSetup(profile), expectedSetup());
  assertUnchanged(root, before);
});

test('a preparation service cannot turn absent setup into authority', t => {
  const root = taskProject(t, { setup: OMIT });
  const before = filesAndBytes(root);
  const profile = loadProject(root, LOAD_OPTIONS, undefined, {
    prepareProfile: loaded => ({ ...loaded, projectOwnerBootstrap: { ...CONFIG } }),
  });
  assert.equal(trustedProjectOwnerSetup(profile), null);
  assertUnchanged(root, before);
});

test('a preparation service cannot repair malformed selected setup into authority', t => {
  const root = taskProject(t, { setup: { ownerId: OWNER, publicKey: KEY } });
  const before = filesAndBytes(root);
  const profile = loadProject(root, LOAD_OPTIONS, undefined, {
    prepareProfile: loaded => ({ ...loaded, projectOwnerBootstrap: { ...CONFIG } }),
  });
  throwsCode(() => trustedProjectOwnerSetup(profile), 'PROJECT_OWNER_SETUP_INVALID');
  assertUnchanged(root, before);
});

test('a preparation service cannot turn a source-only selection into task authority', t => {
  const root = emptyProject(t);
  writeProfile(root, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT });
  const before = filesAndBytes(root);
  const profile = loadProject(root, { purpose: 'source', resolveArtifactRoots: false }, undefined, {
    prepareProfile: loaded => ({ ...loaded, kind: undefined,
      projectOwnerBootstrap: { ...CONFIG }, storage: { adapter: 'sqlite' } }),
  });
  throwsCode(() => trustedProjectOwnerSetup(profile), 'PROJECT_OWNER_SETUP_PROFILE_REQUIRED');
  assertUnchanged(root, before);
});

test('discovery with explicit selection performs no enrollment or storage writes', t => {
  const root = taskProject(t);
  const nested = path.join(root, 'work', 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const before = filesAndBytes(root);
  const profile = discoverProject(nested, root, LOAD_OPTIONS);
  assert.deepEqual(trustedProjectOwnerSetup(profile), expectedSetup());
  assertUnchanged(root, before);
});

test('ordinary initialization creates only its profile and grants no owner authority', t => {
  const root = emptyProject(t);
  const profile = initializeProject(root, { id: PROJECT });
  assert.equal(trustedProjectOwnerSetup(profile), null);
  const initialized = filesAndBytes(root);
  assert.deepEqual(initialized.map(entry => entry.path), ['.nomera-shift/', '.nomera-shift/profile.json']);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(
    path.join(root, '.nomera-shift', 'profile.json'), 'utf8')), 'projectOwnerBootstrap'), false);
  assert.equal(trustedProjectOwnerSetup(loadProject(root, LOAD_OPTIONS)), null);
  assertUnchanged(root, initialized);
});


test('deep malformed optional setup does not break ordinary load or Store options', t => {
  const root = taskProject(t, { setup: OMIT });
  const base = JSON.stringify(taskConfig({ setup: OMIT }));
  const nested = '['.repeat(12000) + '0' + ']'.repeat(12000);
  const raw = base.slice(0, -1) + ',"projectOwnerBootstrap":{"ownerId":' +
    JSON.stringify(OWNER) + ',"registrarActorId":' + JSON.stringify(REGISTRAR) +
    ',"publicKey":' + nested + '}}';
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), raw, 'utf8');
  const before = filesAndBytes(root);
  const profile = loadProject(root, LOAD_OPTIONS);
  assert.equal(Object.hasOwn(taskStoreOptions(profile), 'projectOwnerBootstrap'), false);
  throwsCode(() => trustedProjectOwnerSetup(profile), 'PROJECT_OWNER_SETUP_INVALID');
  assertUnchanged(root, before);
});
