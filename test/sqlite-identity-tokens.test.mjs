import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../src/canonical-json.mjs';
import { canonicalSqliteIdentity, SQL_STRING_CODEC_VERSION } from '../src/sqlite-strings.mjs';
import { canonicalSqliteIdentity as currentIdentity } from '../src/sqlite-utf8-strings.mjs';
import { assertSqliteInventorySnapshot, sqliteInventoryIdentity } from '../src/sqlite-inventory.mjs';

const LIMIT = 1024 * 1024;
const AUTHORITY_PATH = 'C:\\identity-token-fixture\\coordination.sqlite';
const priorDigest = (domain, value) => createHash('sha256')
  .update(domain).update('\0').update(canonicalJson(value)).digest('hex');

function expectedInventoryIdentity(authority, filter = {}, legacy = false) {
  const authorityId = priorDigest('shift.task-authority.v1', {
    projectId: authority.projectId, authorityPath: authority.authorityPath,
  });
  return {
    authorityId,
    snapshotId: priorDigest('shift.sqlite-task-inventory.v1', {
      authorityId, projectId: authority.projectId, ledger: authority.ledger, filter,
      ...(legacy ? {
        order: 'utf16-code-units.v1', projection: '1', storageSchema: '4', stringCodecVersion: SQL_STRING_CODEC_VERSION,
      } : {
        order: 'unicode-code-points.v1', projection: '3', storageSchema: '5', stringCodecVersion: 'utf8.v1',
      }),
    }),
  };
}

test('SQLite identity canonical text and tokens preserve valid-Unicode canonical bytes', () => {
  const numericKeys = JSON.parse('{"2":"two","10":"ten","01":"leading","__proto__":{"z":1,"a":2}}');
  const nullPrototype = Object.assign(Object.create(null), { z: '\u00e9', a: '\ud83d\ude80' });
  const values = [
    null, true, false, -0, 1.25, 1e-20, Number.MAX_VALUE, '',
    'Quotes " slash \\ controls \0\b\t\n\f\r and Unicode \u00e9 Ｈ \ud83d\ude80',
    numericKeys, nullPrototype, { z: [null, -0, numericKeys], a: { b: false } },
  ];
  for (const value of values) {
    assert.equal(canonicalSqliteIdentity(value), canonicalJson(value));
    assert.equal(currentIdentity(value), canonicalJson(value));
  }
  assert.equal(canonicalSqliteIdentity({ 2: 'two', 10: 'ten' }), '{"10":"ten","2":"two"}',
    'Integer-looking keys are emitted in canonical order, without object re-enumeration.');
  const authority = {
    projectId: 'project-\u00e9-\ud83d\ude80', authorityPath: AUTHORITY_PATH,
    ledger: { nativeRevision: '-19', seq: 42, extra: numericKeys },
  };
  const filter = { role: 'role-Ｈ', state: 'open' };
  assert.deepEqual(sqliteInventoryIdentity(authority, filter), expectedInventoryIdentity(authority, filter));
});

test('schema 5 preserves the authority but rejects the previous UTF-16 inventory cursor', () => {
  const authority = {
    projectId: 'project-Ｈ', authorityPath: AUTHORITY_PATH,
    ledger: { nativeRevision: '7', seq: 42 },
  };
  const filter = { role: 'role-\ud800\udc00', state: 'open' };
  const prior = expectedInventoryIdentity(authority, filter, true);
  const current = sqliteInventoryIdentity(authority, filter);
  assert.equal(current.authorityId, prior.authorityId);
  assert.notEqual(current.snapshotId, prior.snapshotId);
  assert.throws(() => assertSqliteInventorySnapshot(authority, { filter, snapshotId: prior.snapshotId }),
    { code: 'INVENTORY_SNAPSHOT_CHANGED' });
  assert.deepEqual(assertSqliteInventorySnapshot(authority, { filter, snapshotId: current.snapshotId }), current);
});

test('SQLite identity retains deep and wide historical ledger extensions in its token', () => {
  let deep = { value: 'original' };
  for (let depth = 0; depth < 16; depth++) deep = { child: deep };
  const ledger = {
    seq: 7, nativeRevision: '9007199254740993999',
    extension: { deep, rows: Array.from({ length: 192 }, (_, index) => ({ index, value: '\u00e9-' + index })) },
  };
  const authority = { projectId: 'ledger-extensions', authorityPath: AUTHORITY_PATH, ledger };
  assert.equal(canonicalSqliteIdentity(ledger), canonicalJson(ledger));
  const before = sqliteInventoryIdentity(authority);
  assert.deepEqual(before, expectedInventoryIdentity(authority));
  ledger.extension.rows[191].value = 'changed preserved extension';
  const after = sqliteInventoryIdentity(authority);
  assert.equal(after.authorityId, before.authorityId);
  assert.notEqual(after.snapshotId, before.snapshotId, 'Ledger extensions cannot silently disappear from snapshot identity.');
  assert.deepEqual(after, expectedInventoryIdentity(authority));
});

test('legacy escapes stay distinct; UTF-8 inventory tokens admit only valid Unicode', () => {
  const variants = ['\ud800', '\ud801', '\udc00', '\ufffd', '\\ud800', 'ud800', '\ud800\udc00'];
  const encodings = new Set(), authorityIds = new Set(), snapshotIds = new Set(), queryIds = new Set();
  const ledger = { seq: 1, nativeRevision: '-19' };
  const fixed = { projectId: 'fixed-project', authorityPath: AUTHORITY_PATH, ledger };
  const fixedAuthority = sqliteInventoryIdentity(fixed).authorityId;
  for (const value of variants) {
    const record = { projectId: 'project-' + value, taskId: 'task-' + value };
    const text = canonicalSqliteIdentity(record);
    assert.deepEqual(JSON.parse(text), record);
    encodings.add(text);
    const authority = { projectId: record.projectId, authorityPath: AUTHORITY_PATH, ledger };
    if (!value.isWellFormed()) {
      assert.throws(() => canonicalJson(record), { code: 'CANONICAL_JSON_INVALID' }, 'M12 admission is unchanged.');
      for (const [input, filter, field] of [
        [authority, {}, 'inventory.authority'],
        [{ ...fixed, authorityPath: AUTHORITY_PATH + value }, {}, 'inventory.authority'],
        [{ ...fixed, ledger: { ...ledger, extra: value } }, {}, 'inventory.snapshot'],
        [fixed, { role: 'role-' + value }, 'inventory.snapshot'],
      ]) {
        assert.throws(() => sqliteInventoryIdentity(input, filter), error =>
          error.code === 'CANONICAL_JSON_INVALID' && error.details?.field === field);
      }
      continue;
    }
    const token = sqliteInventoryIdentity(authority);
    assert.deepEqual(sqliteInventoryIdentity(authority), token);
    authorityIds.add(token.authorityId);
    snapshotIds.add(token.snapshotId);
    const query = sqliteInventoryIdentity(fixed, { role: 'role-' + value });
    assert.equal(query.authorityId, fixedAuthority);
    queryIds.add(query.snapshotId);
  }
  assert.equal(encodings.size, variants.length);
  const accepted = variants.filter(value => value.isWellFormed()).length;
  assert.equal(authorityIds.size, accepted);
  assert.equal(snapshotIds.size, accepted);
  assert.equal(queryIds.size, accepted);
  assert.equal(canonicalSqliteIdentity({ value: '\ud800' }), '{"value":"\\ud800"}');
  assert.notEqual(canonicalSqliteIdentity({ value: '\ud800' }), canonicalSqliteIdentity({ value: '\\ud800' }));
});

test('SQLite identity retains the one MiB cumulative UTF-8 output limit', () => {
  const exactAscii = 'x'.repeat(LIMIT - 2);
  assert.equal(Buffer.byteLength(canonicalSqliteIdentity(exactAscii), 'utf8'), LIMIT);
  assert.equal(canonicalSqliteIdentity(exactAscii), canonicalJson(exactAscii));
  assert.equal(currentIdentity(exactAscii), canonicalJson(exactAscii));
  for (const encode of [canonicalSqliteIdentity, currentIdentity, canonicalJson]) {
    assert.throws(() => encode(exactAscii + 'x'), { code: 'CANONICAL_JSON_INVALID' });
    assert.throws(() => encode({ a: 'x'.repeat(LIMIT / 2), b: 'x'.repeat(LIMIT / 2) }),
      { code: 'CANONICAL_JSON_INVALID' }, 'The budget covers the whole document, not each separate string.');
  }
  const loneUnits = '\ud800'.repeat(Math.floor((LIMIT - 2) / 6)) + 'x'.repeat((LIMIT - 2) % 6);
  assert.equal(Buffer.byteLength(canonicalSqliteIdentity(loneUnits), 'utf8'), LIMIT,
    'Each escaped isolated unit consumes six output bytes.');
  assert.throws(() => canonicalSqliteIdentity(loneUnits + 'x'), { code: 'CANONICAL_JSON_INVALID' });
});

test('SQLite identity keeps cycle and invalid-number refusal while permitting shared JSON values', () => {
  const objectCycle = {}; objectCycle.self = objectCycle;
  const arrayCycle = []; arrayCycle.push(arrayCycle);
  for (const encode of [canonicalSqliteIdentity, currentIdentity, canonicalJson]) {
    for (const value of [objectCycle, arrayCycle, NaN, Infinity, -Infinity, { value: undefined }]) {
      assert.throws(() => encode(value), { code: 'CANONICAL_JSON_INVALID' });
    }
    assert.throws(() => encode(new Array(1)), { code: 'CANONICAL_JSON_INVALID' });
  }
  const shared = { value: 'Ｈ', number: 1 };
  const graph = { first: shared, second: [shared] };
  assert.equal(currentIdentity(graph), canonicalJson(graph));
  assert.equal(canonicalSqliteIdentity(graph), canonicalJson(graph),
    'Repeated JSON references are not cycles and keep their complete canonical representation.');
});
