// M12 selected-profile value bridge into the actual pure owner-policy planner.
// No Store, database writer, enrollment, or permanent-replay behavior is exercised.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { canonicalJson } from '../src/canonical-json.mjs';
import {
  loadProject, taskStoreOptions, trustedProjectOwnerSetup,
} from '../src/profile.mjs';
import {
  taskStoreOptions as composedTaskStoreOptions,
} from '../src/profile-composition.mjs';
import {
  PROJECT_OWNER_SIGNATURE_DOMAIN, PROJECT_OWNER_SIGNATURE_VERSION,
} from '../src/project-owner.mjs';
import {
  captureProjectOwnerPolicyRequest, planProjectOwnerPolicyUpdate,
} from '../src/project-owner-policy.mjs';

const NOW = 1_800_000_000_000;
const publicKeyText = key => key.export({ type: 'spki', format: 'der' }).toString('base64url');

function fixture(t, configure = value => value) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-setup-policy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'), { mode: 0o700 });
  const keys = generateKeyPairSync('ed25519');
  const projectId = 'owner-policy-' + randomUUID();
  const ownerId = randomUUID();
  const registrarActorId = randomUUID();
  const publicKey = publicKeyText(keys.publicKey);
  const config = configure({
    schemaVersion: 1,
    projectId,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['.'],
    projectOwnerBootstrap: { ownerId, publicKey, registrarActorId },
  });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  return {
    root, profileFile, config, projectId, ownerId, publicKey, registrarActorId,
    privateKey: keys.privateKey,
    actor: { sessionUuid: registrarActorId, name: 'M12 setup policy test registrar', role: null },
    requestId: 'owner-bootstrap-' + randomUUID(),
  };
}

function signedProof(f, changes = {}, privateKey = f.privateKey) {
  const payload = {
    domain: PROJECT_OWNER_SIGNATURE_DOMAIN,
    version: PROJECT_OWNER_SIGNATURE_VERSION,
    kind: 'bootstrap',
    notBeforeMs: NOW - 1000,
    expiresAtMs: NOW + 60_000,
    projectId: f.projectId,
    ownerId: f.ownerId,
    registrarActorId: f.registrarActorId,
    requestId: f.requestId,
    expectedPolicyRevision: null,
    publicKey: f.publicKey,
    ...changes,
  };
  const bytes = Buffer.from(canonicalJson(payload, { maxBytes: 64 * 1024 }), 'utf8');
  return { payload, signature: sign(null, bytes, privateKey).toString('base64url') };
}

function capture(f, proof = signedProof(f), {
  actor = f.actor, projectId = f.projectId,
  input = { projectOwner: { action: 'bootstrap' } },
} = {}) {
  return captureProjectOwnerPolicyRequest({
    projectId, actor, input, requestId: f.requestId,
    expectedPolicyRevision: null, proof,
  });
}

function plan(profile, captured, optionsFactory = taskStoreOptions) {
  const options = optionsFactory(profile);
  return planProjectOwnerPolicyUpdate({
    capture: captured,
    header: null,
    trustedBootstrap: options.projectOwnerBootstrap,
    nowMs: NOW,
  });
}

function expectedSetup(f) {
  return {
    projectId: f.projectId, ownerId: f.ownerId,
    publicKey: f.publicKey, registrarActorId: f.registrarActorId,
  };
}

test('M12 planner bridge: real selected setup binds the matching signed bootstrap', t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.profileFile);
  const profile = loadProject(f.root);
  const options = composedTaskStoreOptions(profile);
  assert.deepEqual(options.projectOwnerBootstrap, expectedSetup(f));
  assert.equal(Object.isFrozen(options.projectOwnerBootstrap), true);

  const result = plan(profile, capture(f), composedTaskStoreOptions);
  assert.deepEqual(result.header.projectOwner.binding, {
    projectId: f.projectId, ownerId: f.ownerId, publicKey: f.publicKey,
    revision: 1, status: 'active',
  });
  assert.equal(result.header.revision, 1);
  assert.equal(result.audit.ownerId, f.ownerId);
  assert.equal(result.audit.executorId, f.registrarActorId);
  assert.equal(result.audit.authorityKind, 'project_owner_bootstrap');
  assert.equal(result.audit.ownerOperation, 'bootstrap');
  assert.equal(result.validUntilMs, NOW + 60_000);
  assert.deepEqual(result.upsert, []);
  assert.deepEqual(result.remove, []);
  assert.deepEqual(fs.readFileSync(f.profileFile), before);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
});

const refusalCases = [
  {
    name: 'a self-signed proof cannot replace the configured public key',
    code: 'PROJECT_OWNER_SIGNATURE_INVALID',
    change(f) {
      const other = generateKeyPairSync('ed25519');
      return { proof: signedProof(f, { publicKey: publicKeyText(other.publicKey) }, other.privateKey) };
    },
  },
  {
    name: 'a signed proof for another project is refused',
    code: 'PROJECT_OWNER_PROOF_MISMATCH',
    change: f => ({ proof: signedProof(f, { projectId: 'other-' + randomUUID() }) }),
  },
  {
    name: 'a signed proof for another owner is refused',
    code: 'PROJECT_OWNER_PROOF_MISMATCH',
    change: f => ({ proof: signedProof(f, { ownerId: randomUUID() }) }),
  },
  {
    name: 'another actual registrar cannot use the configured setup',
    code: 'NOT_AUTHORIZED',
    change(f) {
      const registrarActorId = randomUUID();
      return {
        actor: { ...f.actor, sessionUuid: registrarActorId },
        proof: signedProof(f, { registrarActorId }),
      };
    },
  },
];
for (const scenario of refusalCases) {
  test('M12 planner bridge: ' + scenario.name, t => {
    const f = fixture(t);
    const profile = loadProject(f.root);
    const changed = scenario.change(f);
    const captured = capture(f, changed.proof, { actor: changed.actor ?? f.actor });
    assert.throws(() => plan(profile, captured), { code: scenario.code });
  });
}

test('M12 planner bridge: a proof altered after capture cannot replace the original request', t => {
  const f = fixture(t);
  const profile = loadProject(f.root);
  const captured = capture(f);
  const altered = {
    ...captured,
    bootstrapProof: {
      ...captured.bootstrapProof,
      payload: {
        ...captured.bootstrapProof.payload,
        expiresAtMs: captured.bootstrapProof.payload.expiresAtMs + 1000,
      },
    },
  };
  assert.throws(() => plan(profile, altered), { code: 'PROJECT_OWNER_PROOF_MISMATCH' });
});

test('M12 planner bridge: verified flags and operand-supplied setup are not authorization', t => {
  const f = fixture(t);
  const proof = signedProof(f);
  const untrustedInputs = [
    { projectOwner: { action: 'bootstrap', verified: true } },
    { projectOwner: { action: 'bootstrap' }, projectOwnerBootstrap: expectedSetup(f) },
  ];
  for (const input of untrustedInputs) {
    assert.throws(() => capture(f, proof, { input }), { code: 'PROJECT_OWNER_INPUT_INVALID' });
  }
});

for (const mode of ['absent', 'malformed']) {
  test('M12 planner bridge: ' + mode + ' disk setup grants no fresh bootstrap authority', t => {
    const f = fixture(t, config => {
      if (mode === 'absent') delete config.projectOwnerBootstrap;
      else config.projectOwnerBootstrap = { ...config.projectOwnerBootstrap, verified: true };
      return config;
    });
    const profile = loadProject(f.root);
    const options = taskStoreOptions(profile);
    assert.equal(Object.hasOwn(options, 'projectOwnerBootstrap'), false);
    assert.deepEqual(Object.keys(options).sort(),
      ['adapter', 'dbPath', 'kind', 'operationContext', 'projectId'].sort());
    if (mode === 'absent') assert.equal(trustedProjectOwnerSetup(profile), null);
    else assert.throws(() => trustedProjectOwnerSetup(profile), { code: 'PROJECT_OWNER_SETUP_INVALID' });
    assert.throws(() => plan(profile, capture(f)),
      { code: 'PROJECT_OWNER_BOOTSTRAP_NOT_CONFIGURED' });
  });
}

test('M12 Store options: prepared projection cannot replace disk binding or original operation context', t => {
  const f = fixture(t);
  const other = generateKeyPairSync('ed25519');
  let originalContext;
  const profile = loadProject(f.root, {}, undefined, {
    prepareProfile(loaded, { operationContext }) {
      originalContext = operationContext;
      // Mutate the nested public projection before returning a new selected object.
      loaded.projectOwnerBootstrap.ownerId = randomUUID();
      loaded.projectOwnerBootstrap.publicKey = publicKeyText(other.publicKey);
      loaded.projectOwnerBootstrap.registrarActorId = randomUUID();
      return { ...loaded, operationContext: { untrustedProjection: true } };
    },
  });
  const options = taskStoreOptions(profile);
  assert.equal(options.operationContext, originalContext);
  assert.notEqual(options.operationContext, profile.operationContext);
  assert.deepEqual(options.projectOwnerBootstrap, expectedSetup(f));
  assert.deepEqual(composedTaskStoreOptions(profile).projectOwnerBootstrap, expectedSetup(f));
  assert.notEqual(profile.projectOwnerBootstrap.publicKey, f.publicKey);
  assert.equal(plan(profile, capture(f)).header.projectOwner.binding.publicKey, f.publicKey);
});

test('M12 Store options: reusing one snapshot for a different loaded project leaves the first binding intact', t => {
  const first = fixture(t);
  const second = fixture(t);
  const firstProfile = loadProject(first.root);
  const originalOptions = taskStoreOptions(firstProfile);
  assert.throws(() => loadProject(second.root, {}, undefined, {
    prepareProfile: () => firstProfile,
  }), { code: 'PROFILE_SNAPSHOT_REUSED' });
  const after = taskStoreOptions(firstProfile);
  assert.equal(after.operationContext, originalOptions.operationContext);
  assert.deepEqual(after.projectOwnerBootstrap, expectedSetup(first));
  assert.notDeepEqual(after.projectOwnerBootstrap, expectedSetup(second));
  assert.equal(plan(firstProfile, capture(first)).header.projectOwner.binding.ownerId, first.ownerId);
});
