import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ShiftError } from '../src/errors.mjs';
import {
  SQL_STRING_CODEC_KEY, SQL_STRING_CODEC_VERSION,
  encodeSqlString, decodeSqlString, compareSqlStrings, canonicalSqliteIdentity,
} from '../src/sqlite-utf8-strings.mjs';

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA encoding').get().encoding, 'UTF-8');
  db.exec('CREATE TABLE strings (key TEXT NOT NULL PRIMARY KEY COLLATE BINARY, value TEXT)');
  return db;
}

function refusal(code, field) {
  return error => {
    assert.ok(error instanceof ShiftError);
    assert.equal(error.code, code);
    assert.equal(error.details.field, field);
    assert.ok(error.message.startsWith(field + ': '));
    return true;
  };
}

test('UTF-8 marker identifies a new destination and NULL remains SQL NULL', t => {
  const db = database(t);
  t.diagnostic(JSON.stringify({
    node: process.version, sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
    database: ':memory:', encoding: 'UTF-8',
  }));
  assert.equal(SQL_STRING_CODEC_KEY, 'stringCodecVersion');
  assert.equal(SQL_STRING_CODEC_VERSION, 'utf8.v1');
  assert.equal(encodeSqlString(null), null);
  assert.equal(decodeSqlString(null), null);
  db.prepare('INSERT INTO strings VALUES (?,?)').run(encodeSqlString('nullable'), encodeSqlString(null));
  const row = db.prepare('SELECT value, typeof(value) AS kind FROM strings').get();
  assert.equal(row.kind, 'null');
  assert.equal(decodeSqlString(row.value), null);
});

test('real SQLite round trips exact text and stores unexpanded UTF-8 bytes', t => {
  const db = database(t);
  const values = ['', '\0', 'left\0right', 'a', 'u0061', 'uD800',
    'Café rooms', '❄', '\u00e9', 'e\u0301',
    '\u00c5', '\u212b', '\ufeff', '\ufffd', '\uffff', '\u{10000}',
    '\u{1f469}\u200d\u{1f4bb}', '\u{10ffff}', 'literal%_\\tail', '\r\n\t'];
  const put = db.prepare('INSERT INTO strings VALUES (?,?)');
  for (const [index, value] of values.entries()) {
    const key = 'key-' + index + ':' + value;
    put.run(encodeSqlString(key, { field: 'task.id' }),
      encodeSqlString(value, { field: 'task.title' }));
  }
  const get = db.prepare('SELECT key,value,hex(CAST(key AS BLOB)) AS key_bytes,hex(CAST(value AS BLOB)) AS value_bytes FROM strings WHERE key=?');
  for (const [index, value] of values.entries()) {
    const key = 'key-' + index + ':' + value;
    const row = get.get(encodeSqlString(key));
    assert.equal(decodeSqlString(row.key), key);
    assert.equal(decodeSqlString(row.value), value);
    assert.equal(row.key_bytes, Buffer.from(key, 'utf8').toString('hex').toUpperCase());
    assert.equal(row.value_bytes, Buffer.from(value, 'utf8').toString('hex').toUpperCase());
  }
});

test('SQLite BINARY order and comparator use code points across the BMP boundary', t => {
  const db = database(t);
  // This golden order differs from JavaScript UTF-16 sort for supplementary characters.
  const expected = ['', '\0', 'A', 'a', 'e\u0301', 'u0061', '\u00e9',
    '\ud7ff', '\ue000', '\uffff', '\u{10000}', '\u{1f600}', '\u{10ffff}'];
  const input = [...expected].reverse();
  const put = db.prepare('INSERT INTO strings VALUES (?,NULL)');
  for (const key of input) put.run(encodeSqlString(key));
  const actual = db.prepare('SELECT key FROM strings ORDER BY key COLLATE BINARY')
    .all().map(row => decodeSqlString(row.key));
  assert.deepEqual(actual, expected);
  assert.deepEqual([...input].sort(compareSqlStrings), expected);
  assert.notDeepEqual([...input].sort(), expected);
  assert.equal(compareSqlStrings('same', 'same'), 0);
  assert.equal(compareSqlStrings('x', 'x\0'), -1);
  assert.equal(compareSqlStrings('x\0tail', 'x\0'), 1);
  assert.equal(compareSqlStrings('\ue000', '\u{10000}'), -1);
  assert.equal(compareSqlStrings('\u{10000}', '\ue000'), 1);
});

test('indexed equality preserves case, normalization variants and codec-looking literals', t => {
  const db = database(t);
  const keys = ['a', 'A', 'u0061', '\u00e9', 'e\u0301', '\u00c5', '\u212b'];
  const put = db.prepare('INSERT INTO strings VALUES (?,?)');
  keys.forEach((key, index) => put.run(encodeSqlString(key), 'value-' + index));
  const get = db.prepare('SELECT value FROM strings WHERE key=? COLLATE BINARY');
  keys.forEach((key, index) => assert.equal(get.get(encodeSqlString(key)).value, 'value-' + index));
  assert.equal(get.get(encodeSqlString('U0061')), undefined);
  assert.equal(decodeSqlString('u0061'), 'u0061', 'No legacy codec auto-detection.');
  assert.equal(decodeSqlString('uD800'), 'uD800', 'Literal text is not a surrogate.');
  assert.equal(encodeSqlString('e\u0301'), 'e\u0301', 'No hidden NFC normalization.');
});

test('literal SQLite search keeps percent, underscore and case semantics explicit', t => {
  const db = database(t);
  const put = db.prepare('INSERT INTO strings VALUES (?,NULL)');
  for (const key of ['alpha%_omega', 'alphaXXomega', 'ALPHA%_omega', '❄%_']) put.run(encodeSqlString(key));
  // Plain UTF-8 text is not a LIKE pattern. Callers choose literal search explicitly.
  const search = db.prepare('SELECT key FROM strings WHERE instr(key,?)>0 ORDER BY key COLLATE BINARY');
  assert.deepEqual(search.all(encodeSqlString('%_')).map(row => row.key),
    ['ALPHA%_omega', 'alpha%_omega', '❄%_']);
  assert.deepEqual(search.all(encodeSqlString('alpha%_')).map(row => row.key), ['alpha%_omega']);
});

test('unpaired surrogates fail by field before the native SQLite binding has any effect', t => {
  const db = database(t), put = db.prepare('INSERT INTO strings VALUES (?,?)');
  const invalid = ['\ud800', '\udc00', 'prefix\ud800', '\ud800x', '\ud800\ud800', '\udc00\ud800', 'a\udfffb'];
  for (const value of invalid) {
    assert.throws(() => put.run(encodeSqlString(value, { field: 'task.id' }), 'title'),
      refusal('INVALID_INPUT', 'task.id'));
    assert.throws(() => put.run('task', encodeSqlString(value, { field: 'task.title' })),
      refusal('INVALID_INPUT', 'task.title'));
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM strings').get().n, 0);
  put.run(encodeSqlString('\ud800\udc00'), 'valid pair');
  assert.equal(db.prepare('SELECT key FROM strings').get().key, '\u{10000}');
});

test('decode rejects malformed stored strings with its field and native-state code', () => {
  for (const value of ['\ud800', 'prefix\udfff']) {
    assert.throws(() => decodeSqlString(value, { field: 'events.request_id' }),
      refusal('NATIVE_STATE_CONFLICT', 'events.request_id'));
  }
  assert.equal(decodeSqlString('\ufffd', { field: 'task.title' }), '\ufffd',
    'A literal replacement character is valid text and must not be rejected or guessed.');
});

test('text operations do not coerce non-string values', () => {
  for (const value of [undefined, 1, true, {}, [], Buffer.from('text')]) {
    assert.throws(() => encodeSqlString(value, { field: 'task.id' }), refusal('INVALID_INPUT', 'task.id'));
    assert.throws(() => decodeSqlString(value, { field: 'stored.id' }), refusal('NATIVE_STATE_CONFLICT', 'stored.id'));
  }
  assert.throws(() => compareSqlStrings(null, 'a', { field: 'sort' }), refusal('INVALID_INPUT', 'sort.left'));
});

test('comparator validates both sides even when malformed strings would compare equal', () => {
  assert.throws(() => compareSqlStrings('\ud800', '\ud800', { field: 'id' }),
    refusal('INVALID_INPUT', 'id.left'));
  assert.throws(() => compareSqlStrings('a', '\udfff', { field: 'id' }),
    refusal('INVALID_INPUT', 'id.right'));
});

test('custom decoder error hook keeps the supplied field and exact thrown value', () => {
  const sentinel = Symbol('caller refusal');
  let captured;
  assert.throws(() => decodeSqlString('\ud800', {
    field: 'migration.task.id',
    error(code, message, details) {
      captured = { code, message, details };
      throw sentinel;
    },
  }), error => error === sentinel);
  assert.equal(captured.code, 'NATIVE_STATE_CONFLICT');
  assert.equal(captured.details.field, 'migration.task.id');
  assert.ok(captured.message.startsWith('migration.task.id: '));
});

test('canonical identity retains the existing JSON spelling and UTF-16 key order', () => {
  const value = { '\ue000': 4, '\u{1f600}': 3, '\u00e9': 2, 'e\u0301': 1, a: 0, Z: -0 };
  const golden = '{"Z":0,"a":0,"e\u0301":1,"\u00e9":2,"\u{1f600}":3,"\ue000":4}';
  assert.equal(canonicalSqliteIdentity(value), golden);
  assert.equal(canonicalSqliteIdentity({ '2': null, '10': ['❄', true] }),
    '{"10":["❄",true],"2":null}');
  assert.deepEqual(Object.keys(value), ['\ue000', '\u{1f600}', '\u00e9', 'e\u0301', 'a', 'Z']);
});

test('canonical identity rejects malformed Unicode by caller field and retains the byte bound', () => {
  for (const value of ['\ud800', { title: '\udfff' }, { ['\ud800']: 'title' }]) {
    assert.throws(() => canonicalSqliteIdentity(value, { field: 'task.metadata' }),
      refusal('CANONICAL_JSON_INVALID', 'task.metadata'));
  }
  const cap = 1024 * 1024;
  assert.equal(Buffer.byteLength(canonicalSqliteIdentity('x'.repeat(cap - 2)), 'utf8'), cap);
  assert.throws(() => canonicalSqliteIdentity('x'.repeat(cap - 1), { field: 'query.identity' }),
    refusal('CANONICAL_JSON_INVALID', 'query.identity'));
});
