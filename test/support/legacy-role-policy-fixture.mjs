import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalJSON } from '../../src/store.mjs';
import { createSqliteClient } from '../../src/sqlite-client.mjs';

// Reproduce a catalogue persisted by the pre-guard writer. Fresh Store writes
// must reject this transition; the existing trusted engine fixture supplies only
// the historical state needed by public read and original-receipt tests.
export function retireLegacyRolePolicy(store, options, input, context) {
  const before = store.getRolePolicy();
  const events = store.events({ limit: 1000 }).items;
  assert.ok(before.header);
  assert.deepEqual(input.upsert ?? [], []);
  assert.deepEqual([...input.remove].sort(), before.roles.map(role => role.id).sort());
  assert.equal(context.expectedPolicyRevision, before.header.revision);
  assert.throws(() => store.updateRolePolicy(input, context), { code: 'INVALID_ROLE_POLICY' });
  assert.deepEqual(store.getRolePolicy(), before);
  assert.deepEqual(store.events({ limit: 1000 }).items, events);
  assert.equal(store.getRequest(context.requestId), null);

  const { dbPath, projectId } = options;
  const client = createSqliteClient({ dbPath, projectId });
  try {
    const view = client.call('snapshot', { projection: 'selected', roleIds: input.remove });
    assert.deepEqual(view.rolePolicy.header, before.header);
    const removed = view.rolePolicy.roles.map(role => role.id);
    assert.deepEqual([...removed].sort(), [...input.remove].sort());
    const header = { ...before.header, revision: before.header.revision + 1, roleCount: 0 };
    const actor = { ...context.actor, role: context.actor.role ?? null };
    const at = new Date(options.now ? options.now() : Date.now()).toISOString();
    const requestId = context.requestId;
    const requestCanonical = canonicalJSON({
      projectId, operation: 'role_policy_update', actor,
      expectedPolicyRevision: before.header.revision, input,
    });
    const eventSeq = view.ledger.seq + 1;
    const command = {
      expectedLedger: view.ledger, expectedPolicyRevision: before.header.revision, readGuards: [],
      policyChanges: { header, upsert: [], remove: input.remove },
      event: {
        seq: eventSeq, id: 'legacy-policy-' + requestId, projectId, taskId: null,
        subjectKind: 'role_policy', action: 'role_policy_update', at, actor,
        beforeRevision: before.header.revision, afterRevision: header.revision,
        details: { requestId, changedRoleIds: [], removedRoleIds: removed },
      },
      receipt: {
        requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
        operation: 'role_policy_update', at, requestCanonical,
        result: { projectId, header, changed: [], removed, eventSeq, requestId },
      },
    };
    client.call('commitRolePolicy', command);
    const legacy = store.getRolePolicy();
    assert.deepEqual(legacy.header, header);
    assert.deepEqual(legacy.roles, []);
    return legacy;
  } finally { client.close(); }
}
