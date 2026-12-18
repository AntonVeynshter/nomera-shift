// Native omission regressions use the actual held-role Store. Supplied opaque
// proofs use explicit caller-contract Store refusals, not native owner success.
// Replay-only contract fixtures overlay historical metadata, never receipt
// identities/results. Owner authentication/persistence belongs to M03 composition.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { detailWriter } from '../src/format.mjs';
import { normalizeRolePolicyOperation, runRolePolicyCaller } from '../src/role-policy-cli.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Owner transport caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Unbound caller B' };
const CHIEF = 'shift-chief-architect', NOW = 2_000_000_000_000, LEASE = 60_000;
const ABSENT = Symbol('absent owner proof');
const PROOF = {
  version: 1, signature: 'opaque historical proof; caller must not authenticate it',
  expiresAt: '2001-01-01T00:00:00.000Z', actor: B,
  payload: { z: ['quoted "value"', 'Ü'], a: { second: 2, first: 1 } },
};
const REORDERED_PROOF = {
  payload: { a: { first: 1, second: 2 }, z: ['quoted "value"', 'Ü'] },
  actor: { name: B.name, sessionUuid: B.sessionUuid },
  expiresAt: PROOF.expiresAt, signature: PROOF.signature, version: 1,
};
const changedProof = () => ({ ...PROOF, signature: PROOF.signature + ' changed' });
const owns = (value, key) => Object.hasOwn(value, key);
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const fits = value => bytes(value) <= 2048;
const proofDigest = value => createHash('sha256')
  .update(canonicalJson(value, { maxBytes: 65536 }), 'utf8').digest('hex');
const fullRole = (id, extra = {}) => ({ id, title: 'Complete ' + id, capacity: 2,
  criticality: 'high', scope: 'resource', resource: 'build-one',
  description: 'Keep the full description.', instructions: 'Keep the full instructions.', ...extra });
const policyInput = (revision, delta, proof = ABSENT, requestId = randomUUID()) => ({
  requestId, expectedPolicyRevision: revision,
  ...(delta === undefined ? {} : { delta }), ...(proof === ABSENT ? {} : { ownerProof: proof }),
});
const taskContext = task => ({ actor: A, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-transport-')));
  initializeProject(root, { id: 'owner-transport' });
  const profilePath = path.join(root, '.nomera-shift', 'profile.json');
  const configuration = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const roles = [{ id: CHIEF, title: CHIEF, capacity: 1, criticality: 'critical',
    scope: 'project', resource: null }, fullRole('work')];
  configuration.roles = roles;
  configuration.policy = { ...configuration.policy, rolePolicyAuthorityRoleIds: [CHIEF] };
  fs.writeFileSync(profilePath, JSON.stringify(configuration) + '\n');
  const profile = loadProject(root), settings = taskStoreOptions(profile);
  const handles = [], cleanup = [];
  let now = NOW;
  const native = openStore({ ...settings, initialize: true, now: () => now, leaseMs: LEASE,
    rolePolicies: Object.fromEntries(roles.map(role => [role.id, role])),
    rolePolicyAuthority: { roleIds: [CHIEF] }, authorize: () => true });
  handles.push(native);
  const created = native.createTask({ id: randomUUID(), role: CHIEF,
    title: 'Hold the real fixture authority', acceptance: 'Use the actual native assignment.' }, taskContext());
  const task = native.getTask(created.target.id);
  native.claimTask(task.id, {}, taskContext(task));
  const seedId = randomUUID(), seedInput = { upsert: roles, remove: [] };
  native.updateRolePolicy(seedInput, { actor: A, requestId: seedId, expectedPolicyRevision: null });
  const seedReceipt = native.getRequest(seedId);
  const stats = { opens: 0, updates: [], closes: 0 };
  const callerOpen = options => {
    stats.opens++;
    assert.equal(options.initialize, false);
    assert.equal(options.adapter, 'sqlite');
    assert.equal(options.projectId, profile.projectId);
    const handle = openStore({ ...options, now: () => now });
    handles.push(handle);
    return { ...handle,
      updateRolePolicy(...args) {
        stats.updates.push(structuredClone(args));
        // Pass every original argument, including proof, to the real Store.
        return handle.updateRolePolicy(...args);
      },
      close() { stats.closes++; return handle.close(); },
    };
  };
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { failures.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owner transport fixture cleanup failed.');
  });
  return { root, profile, settings, native, seedId, seedInput, seedReceipt, stats, callerOpen, cleanup,
    now: () => now, advance: amount => { now += amount; },
    events: () => native.events({ limit: 1000 }).items };
}

async function cli(f, input, encodedProof) {
  const args = ['role', 'policy-update', '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name,
    '--request-id', input.requestId, '--policy-revision', String(input.expectedPolicyRevision),
    '--delta', JSON.stringify(input.delta)];
  if (encodedProof !== undefined) args.push('--owner-proof', encodedProof);
  else if (owns(input, 'ownerProof')) args.push('--owner-proof', JSON.stringify(input.ownerProof));
  const result = await runCLI(args, { cwd: f.root, env: {}, openStore: f.callerOpen });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  return { value: JSON.parse(result.output), exitCode: result.exitCode };
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Paired owner proof fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
async function mcp(f) {
  const launchActor = { ...A };
  const server = createCallerBoundServer({ projectPath: f.root, actor: launchActor,
    env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name }, taskStore: f.callerOpen });
  Object.assign(launchActor, B);
  const [wire, serverWire] = InMemoryTransport.createLinkedPair(), frames = [];
  const reply = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'owner-proof-transport-test', version: '1' }, { capabilities: {} });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  return async input => {
    await bounded(client.callTool({ name: 'shift_roles_policy_update', arguments: input }));
    const frame = frames.findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
    return JSON.parse(frame.result.content[0].text);
  };
}
const shared = (f, input, open = f.callerOpen, action = 'policy-update', profile = f.profile) =>
  runRolePolicyCaller(profile, normalizeRolePolicyOperation(action, input), A, {
    operationContext: createExecutionContext(), openStore: open, writerFactory: detailWriter, fits,
  });

for (const channel of ['CLI', 'MCP', 'shared caller']) for (const withProof of [false, true]) {
  test(channel + (withProof ? ' forwards owner proof to a definite contract refusal'
    : ' preserves the real native request when owner proof is omitted'), async t => {
    const f = fixture(t);
    const rawDelta = { upsert: [fullRole('work', { capacity: 3, description: 'Exact "raw" Ü\nfields.' })],
      preparationClaimRoleIds: [], remove: [] };
    const input = policyInput(1, rawDelta, withProof ? PROOF : ABSENT);
    const before = f.events(), policyBefore = f.native.getRolePolicy();
    // Keep the real fixture connection/read/close lifecycle. Supplied opaque
    // proof reaches this explicit contract refusal, never a native mutation.
    const caller = withProof ? { ...f, callerOpen(options) {
      const connection = f.callerOpen(options);
      return { ...connection, updateRolePolicy(...args) {
        f.stats.updates.push(structuredClone(args));
        throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Contract proof authentication refused.');
      } };
    } } : f;
    let value;
    if (channel === 'CLI') {
      const result = await cli(caller, input);
      assert.equal(result.exitCode, withProof ? 1 : 0, JSON.stringify(result.value)); value = result.value;
    } else if (channel === 'MCP') value = await (await mcp(caller))(input);
    else value = await shared(caller, input);
    assert.equal(f.stats.opens, 1);
    assert.equal(f.stats.closes, 1);
    assert.equal(f.stats.updates.length, 1);
    const [delta, context, options] = f.stats.updates[0];
    assert.deepEqual(delta, rawDelta);
    assert.deepEqual({ ...context, actor: { ...context.actor, role: context.actor.role ?? null } },
      { actor: { ...A, role: null }, requestId: input.requestId, expectedPolicyRevision: 1,
        ...(withProof ? { ownerProof: PROOF } : {}) });
    assert.deepEqual(options, { includeOutcome: true });
    if (withProof) {
      assert.equal(value.ok, false);
      assert.equal(value.error.code, 'PROJECT_OWNER_SIGNATURE_INVALID', JSON.stringify(value));
      assert.equal(value.effect, 'absent');
      assert.notEqual(value.committed, true);
      assert.equal(f.native.getRequest(input.requestId), null);
      assert.deepEqual(f.native.getRolePolicy(), policyBefore);
      assert.deepEqual(f.events(), before);
    } else {
      assert.equal(value.ok, true, JSON.stringify(value));
      assert.equal(value.committed, true);
      const receipt = f.native.getRequest(input.requestId);
      assert.equal(value.requestId, receipt.requestId);
      assert.equal(value.projectId, receipt.result.projectId);
      assert.equal(value.eventSeq, receipt.result.eventSeq);
      assert.equal(value.policyRevision, receipt.result.revision);
      assert.equal(value.replayed, false);
      assert.equal(value.roleCount, receipt.result.result.roleCount);
      assert.equal(f.events().length, before.length + 1);
      assert.equal(f.events().at(-1).actor.sessionUuid, A.sessionUuid);
      assert.equal(owns(context, 'ownerProof'), false);
      const originalDigest = createHash('sha256').update(canonicalJSON({
        projectId: f.profile.projectId, operation: 'role_policy_update',
        actor: { ...A, role: null }, expectedPolicyRevision: 1, input: rawDelta,
      })).digest('hex');
      assert.equal(receipt.digest, originalDigest, 'Omission preserves the old canonical native request.');
    }
  });
}

test('owner proof normalization retains JSON values and the canonical UTF-8 65536-byte boundary', () => {
  const base = policyInput(1, { preparationClaimRoleIds: [] });
  const absent = normalizeRolePolicyOperation('policy-update', base);
  assert.equal(owns(absent, 'ownerProof'), false);
  const room = 65536 - Buffer.byteLength('{"x":""}', 'utf8');
  const boundary = { x: '€'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3) };
  assert.equal(Buffer.byteLength(JSON.stringify(boundary), 'utf8'), 65536);
  assert.deepEqual(normalizeRolePolicyOperation('policy-update', { ...base, ownerProof: boundary }).ownerProof, boundary);
  for (const proof of [null, [], 'text', 1, { x: boundary.x + 'a' }]) {
    assert.throws(() => normalizeRolePolicyOperation('policy-update', { ...base, ownerProof: proof }),
      error => error?.code === 'ROLE_POLICY_INPUT_INVALID');
  }
});

test('CLI rejects malformed owner-proof JSON before opening or changing the fixture Store', async t => {
  const f = fixture(t), before = f.events(), input = policyInput(1, { preparationClaimRoleIds: [] });
  for (const encoded of ['{broken', 'null', '[]']) {
    const result = await cli(f, input, encoded);
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error.code, 'ROLE_POLICY_INPUT_INVALID');
    assert.notEqual(result.value.committed, true);
  }
  assert.deepEqual(f.stats, { opens: 0, updates: [], closes: 0 });
  assert.deepEqual(f.events(), before);
});

// This is an explicit caller-contract fixture. Real native seed receipt/result
// bytes stay intact. Only the future owner's historical metadata source is
// supplied through the existing openStore hook. It is not native owner auth.
function historicalContract(f, representation, metadata, input) {
  const receipt = structuredClone(f.seedReceipt);
  const evidence = structuredClone(f.native.getRequestEvidence(f.seedId));
  const event = structuredClone(f.events().find(item => item.seq === receipt.result.eventSeq));
  const retained = { projectId: f.profile.projectId, operation: 'role_policy_update',
    actor: { ...A, role: null }, expectedPolicyRevision: null, input: structuredClone(f.seedInput) };
  if (metadata !== ABSENT) {
    event.details.projectOwner = structuredClone(metadata);
    retained.projectOwner = structuredClone(metadata);
  }
  const stats = { opens: 0, reads: 0, updates: 0, journalReads: 0, closes: 0 };
  const connection = {
    ...(representation === 'legacy' ? {} : {
      getRequestEvidence(requestId) {
        assert.equal(requestId, f.seedId);
        return structuredClone(evidence);
      },
    }),
    getRequest(requestId, options) {
      assert.equal(requestId, f.seedId);
      if (representation === 'legacy') return { ...structuredClone(receipt), request: structuredClone(retained) };
      stats.journalReads++;
      return f.native.getRequest(requestId, options);
    },
    events(options) {
      assert.deepEqual(options, { afterSeq: event.seq - 1, limit: 1 });
      return { items: [structuredClone(event)] };
    },
    getRolePolicy() { stats.reads++; assert.fail('Historical replay must not read the current catalogue.'); },
    updateRolePolicy(delta, context, options) {
      stats.updates++;
      assert.equal(representation, 'legacy', 'The immutable event already proves the original seed.');
      assert.deepEqual(delta, f.seedInput);
      assert.deepEqual(context, { actor: A, requestId: f.seedId, expectedPolicyRevision: null,
        ...(owns(input, 'ownerProof') ? { ownerProof: input.ownerProof } : {}) });
      assert.deepEqual(options, { includeOutcome: true });
      // Simulate only the legacy adapter's matched replay outcome. This is the
      // unchanged real seed result, not an invented owner acceptance receipt.
      return { result: structuredClone(receipt.result), replayed: true };
    },
    close() { stats.closes++; },
  };
  return { stats, open(options) {
    stats.opens++;
    assert.equal(options.initialize, false);
    assert.equal(options.projectId, f.profile.projectId);
    return connection;
  } };
}

for (const representation of ['event', 'legacy', 'journal']) {
  test('seed proof identity uses original ' + representation + ' metadata, without fresh proof/lease checks', async t => {
    const f = fixture(t);
    assert.equal(proofDigest(PROOF), proofDigest(REORDERED_PROOF));
    f.advance(LEASE + 1);
    if (representation === 'journal') {
      f.advance(24 * 60 * 60 * 1000 + 1);
      const cleaner = createSqliteClient({ ...f.settings, now: f.now });
      try { assert.equal(cleaner.call('cleanupReceipts', { maxBatches: 4 }).error, null); }
      finally { cleaner.close(); }
      assert.equal(f.native.getRequestEvidence(f.seedId).receipt, null);
    }
    const before = f.events();
    const cases = [
      { metadata: { proofDigest: proofDigest(PROOF), ownerPersonId: 'historical-owner' }, proof: REORDERED_PROOF, matches: true },
      { metadata: { proofDigest: proofDigest(PROOF) }, proof: changedProof(), matches: false },
      { metadata: { proofDigest: proofDigest(PROOF) }, proof: ABSENT, matches: false },
      { metadata: ABSENT, proof: PROOF, matches: false },
      { metadata: ABSENT, proof: ABSENT, matches: true },
    ];
    for (const item of cases) {
      const input = policyInput(null, undefined, item.proof, f.seedId);
      const contract = historicalContract(f, representation, item.metadata, input);
      const result = await shared(f, input, contract.open, 'policy-seed', { ...f.profile, roles: null });
      assert.ok(fits(result));
      if (item.matches && representation === 'journal') {
        assert.equal(result.error.code, 'ALREADY_COMMITTED', JSON.stringify(result));
        assert.equal(result.committed, true);
        assert.equal(result.effect, 'committed');
        assert.equal(result.replayed, false);
        assert.equal(result.eventSeq, f.seedReceipt.result.eventSeq);
      } else if (item.matches) {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.replayed, true);
        assert.equal(result.digest, f.seedReceipt.digest);
        assert.equal(result.eventSeq, f.seedReceipt.result.eventSeq);
        assert.deepEqual(result.result, f.seedReceipt.result.result);
      } else {
        assert.equal(result.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(result));
        assert.notEqual(result.committed, true);
      }
      assert.equal(contract.stats.opens, 1);
      assert.equal(contract.stats.closes, 1);
      assert.equal(contract.stats.reads, 0);
      assert.equal(contract.stats.updates, representation === 'legacy' && item.matches ? 1 : 0);
      assert.equal(contract.stats.journalReads, representation === 'journal' && item.matches ? 1 : 0);
      assert.deepEqual(f.events(), before);
      if (representation !== 'journal') assert.deepEqual(f.native.getRequest(f.seedId), f.seedReceipt);
    }
  });
}

for (const representation of ['event', 'legacy', 'journal']) {
  test('malformed historical ' + representation + ' owner metadata remains indeterminate before replay', async t => {
    const f = fixture(t);
    if (representation === 'journal') {
      f.advance(24 * 60 * 60 * 1000 + 1);
      const cleaner = createSqliteClient({ ...f.settings, now: f.now });
      try { assert.equal(cleaner.call('cleanupReceipts', { maxBatches: 4 }).error, null); }
      finally { cleaner.close(); }
      assert.equal(f.native.getRequestEvidence(f.seedId).receipt, null);
    }
    const before = f.events(), input = policyInput(null, undefined, PROOF, f.seedId);
    for (const metadata of [null, [], {}, { proofDigest: null }, { proofDigest: 7 },
      { proofDigest: 'x'.repeat(64) }, { proofDigest: 'A'.repeat(64) },
      { proofDigest: proofDigest(PROOF) + '\n' }]) {
      const contract = historicalContract(f, representation, metadata, input);
      const result = await shared(f, input, contract.open, 'policy-seed');
      assert.equal(result.error.code, 'REQUEST_REPLAY_UNAVAILABLE', JSON.stringify(result));
      assert.equal(result.effect, 'unknown');
      assert.notEqual(result.committed, true);
      assert.deepEqual(contract.stats, { opens: 1, reads: 0, updates: 0, journalReads: 0, closes: 1 });
      assert.deepEqual(f.events(), before);
      if (representation !== 'journal') assert.deepEqual(f.native.getRequest(f.seedId), f.seedReceipt);
    }
  });
}

test('exclusive owner bootstrap reaches Store with a null header and no caller catalogue lookup', async t => {
  const f = fixture(t), delta = { projectOwner: { action: 'bootstrap' } };
  const input = policyInput(null, delta, PROOF);
  const calls = { opens: 0, evidence: 0, policyReads: 0, updates: [], closes: 0 };
  const before = f.events();
  const result = await shared(f, input, options => {
    calls.opens++;
    assert.equal(options.initialize, false);
    assert.equal(options.projectId, f.profile.projectId);
    return {
      getRequestEvidence() { calls.evidence++; return { receipt: null, committed: null }; },
      getRolePolicy() { calls.policyReads++; return { header: null, roles: [] }; },
      updateRolePolicy(...args) {
        calls.updates.push(structuredClone(args));
        // An explicit contract refusal proves dispatch; no owner commit is fabricated.
        throw new StoreError('OWNER_TRANSPORT_SENTINEL', 'The contract Store refuses this bootstrap.');
      },
      close() { calls.closes++; },
    };
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'OWNER_TRANSPORT_SENTINEL', JSON.stringify(result));
  assert.notEqual(result.committed, true);
  assert.equal(calls.opens, 1);
  assert.equal(calls.closes, 1);
  assert.equal(calls.evidence, 0);
  assert.equal(calls.policyReads, 0);
  assert.deepEqual(calls.updates, [[delta, { actor: A, requestId: input.requestId,
    expectedPolicyRevision: null, ownerProof: PROOF }, { includeOutcome: true }]]);
  assert.deepEqual(f.events(), before);
});

test('owner proof does not remove the existing fresh worker seed guard', async t => {
  const f = fixture(t), input = policyInput(null, { preparationClaimRoleIds: [] }, PROOF);
  const calls = { opens: 0, evidence: 0, policyReads: 0, updates: 0, closes: 0 };
  const before = f.events();
  const result = await shared(f, input, () => {
    calls.opens++;
    return {
      getRequestEvidence(requestId) {
        calls.evidence++; assert.equal(requestId, input.requestId);
        return { receipt: null, committed: null };
      },
      getRolePolicy(options) {
        calls.policyReads++; assert.deepEqual(options, { roleIds: [] });
        return { header: null, roles: [] };
      },
      updateRolePolicy() { calls.updates++; assert.fail('Fresh worker input still needs an explicit seed.'); },
      close() { calls.closes++; },
    };
  });
  assert.equal(result.error.code, 'ROLE_POLICY_SEED_REQUIRED', JSON.stringify(result));
  assert.equal(result.effect, 'absent');
  assert.notEqual(result.committed, true);
  assert.deepEqual(calls, { opens: 1, evidence: 1, policyReads: 1, updates: 0, closes: 1 });
  assert.deepEqual(f.events(), before);
});

test('post-dispatch owner refusal classification preserves definite and indeterminate effects', async t => {
  const f = fixture(t), before = f.events(), policyBefore = f.native.getRolePolicy();
  for (const [code, details, effect] of [
    ['PROJECT_OWNER_SIGNATURE_INVALID', {}, 'absent'],
    ['PROJECT_OWNER_GRANT_REVISION_CONFLICT', {}, 'absent'],
    ['PROJECT_OWNER_UNRECOGNIZED', {}, 'unknown'],
    ['PROJECT_OWNER_SIGNATURE_INVALID', { indeterminate: true }, 'unknown'],
  ]) {
    const delta = { projectOwner: { action: 'bootstrap' } };
    const input = policyInput(null, delta, PROOF), calls = { opens: 0, updates: [], closes: 0 };
    const result = await shared(f, input, () => {
      calls.opens++;
      return {
        getRequestEvidence() { assert.fail('Owner dispatch must not read today’s request evidence.'); },
        getRolePolicy() { assert.fail('Owner dispatch must not read today’s catalogue.'); },
        updateRolePolicy(...args) {
          calls.updates.push(structuredClone(args));
          // Contract refusal only: no claim of actual owner authentication.
          throw new StoreError(code, 'The contract Store rejected owner input.', details);
        },
        close() { calls.closes++; },
      };
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code, JSON.stringify(result));
    assert.equal(result.effect, effect, JSON.stringify(result));
    assert.notEqual(result.committed, true);
    assert.deepEqual(calls, { opens: 1, updates: [[delta, { actor: A, requestId: input.requestId,
      expectedPolicyRevision: null, ownerProof: PROOF }, { includeOutcome: true }]], closes: 1 });
    assert.equal(f.native.getRequest(input.requestId), null);
    assert.deepEqual(f.native.getRolePolicy(), policyBefore);
    assert.deepEqual(f.events(), before);
  }
});

test('a known owner refusal after an actual native outcome cannot erase committed receipt facts', async t => {
  const f = fixture(t), input = policyInput(1, { upsert: [fullRole('work', { capacity: 3 })] });
  const before = f.events();
  const result = await runRolePolicyCaller(f.profile, normalizeRolePolicyOperation('policy-update', input), A, {
    operationContext: createExecutionContext(), openStore: f.callerOpen, writerFactory: detailWriter, fits,
    afterResult() {
      throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Late caller-contract failure after native commit.');
    },
  });
  const receipt = f.native.getRequest(input.requestId);
  assert.ok(receipt, 'The ordinary native mutation actually committed before the late error.');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(result.error.causeCode, 'PROJECT_OWNER_SIGNATURE_INVALID');
  assert.equal(result.committed, true);
  assert.notEqual(result.effect, 'absent');
  assert.equal(result.replayed, false);
  assert.equal(result.projectId, receipt.result.projectId);
  assert.equal(result.requestId, receipt.requestId);
  assert.equal(result.eventSeq, receipt.result.eventSeq);
  assert.equal(result.policyRevision, receipt.result.result.policyRevision);
  assert.equal(result.roleCount, receipt.result.result.roleCount);
  assert.equal(f.stats.opens, 1);
  assert.equal(f.stats.updates.length, 1);
  assert.equal(f.stats.closes, 1);
  assert.equal(f.events().length, before.length + 1);
  assert.ok(fits(result));
});
