import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { encodeSqlString } from '../../src/sqlite-utf8-strings.mjs';

export const ADMISSION_KEY = 'writerAdmission.v1';
const META_SELECT = 'SELECT value FROM meta WHERE key=?';
const META_PUT = 'INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value';
const RECEIPT_SELECT = 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?';
// A later observer must still see queue statements cached by the SAME Store.
let statementObserver = null;

function identitySQL({ method, sql, key }) {
  return (method === 'exec' && (sql === 'COMMIT' || sql === 'ROLLBACK' || /^PRAGMA busy_timeout = \d+$/.test(sql))) ||
    (method === 'get' && sql === 'PRAGMA auto_vacuum') ||
    (method === 'get' && sql === "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta'") ||
    (method === 'get' && sql === META_SELECT && ['schemaVersion', 'stringCodecVersion', 'projectId'].includes(key));
}

// Match the actual maintenance marker AND every executed SQL call. A metadata
// read alone cannot hide a domain writer. Native writer totals remain intact.
export function assertPlannedSqliteTrace(trace) {
  assert.deepEqual(trace.observationErrors, []);
  assert.equal(trace.writerBegins, trace.writers.length);
  let maintenanceWriters = 0, admissionWriters = 0;
  for (const writer of trace.writers) {
    const maintenance = writer.calls.some(call => call.completed && call.method === 'get' &&
      call.sql === META_SELECT && call.key === 'receiptMaintenance');
    if (!maintenance) {
      admissionWriters++;
      assert.equal(writer.queueSeen, true, 'Every other writer must actually access the admission queue.');
      assert.ok(['registration', 'domain', 'cancellation', 'coordination', 'rollback'].includes(writer.phase),
        'An unclassified native writer must not disappear from the oracle.');
      if (writer.domainStarts === 0) {
        for (const call of writer.calls) {
          assert.equal(call.completed, true);
          assert.ok(identitySQL(call) || (call.sql === META_SELECT && call.method === 'get' && call.key === ADMISSION_KEY) ||
            (call.method === 'run' && call.key === ADMISSION_KEY &&
              [META_PUT, 'DELETE FROM meta WHERE key=?'].includes(call.sql)),
          'Coordination cannot conceal domain DML: ' + call.method + ' ' + call.sql);
        }
      }
      assert.ok(['COMMIT', 'ROLLBACK'].includes(writer.end), 'The actual writer must be closed.');
      continue;
    }
    maintenanceWriters++;
    assert.equal(writer.end, 'COMMIT', 'Excluded maintenance must actually commit.');
    assert.equal(writer.domainStarts, 0);
    assert.equal(writer.queueSeen, false);
    const phases = new Set();
    for (const call of writer.calls) {
      assert.equal(call.completed, true, 'No failed SQL can be hidden as successful maintenance.');
      const { method, sql, key } = call;
      if (identitySQL(call) && sql !== 'ROLLBACK') continue;
      if (method === 'get' && sql === META_SELECT && key === 'receiptMaintenance') continue;
      if (method === 'get' && sql === 'PRAGMA auto_vacuum') continue;
      if (method === 'run' && sql === META_PUT && key === 'receiptMaintenance') { phases.add('claim'); continue; }
      if (method === 'run' && sql === 'UPDATE meta SET value=? WHERE key=?' && key === 'receiptMaintenance') {
        phases.add('release'); continue;
      }
      if (method === 'run' && sql === 'DELETE FROM receipts WHERE request_id IN (' +
          'SELECT request_id FROM receipts WHERE expires_ms<=? ORDER BY expires_ms,request_id LIMIT ?)') {
        assert.equal(call.limit, 32, 'Keep the production deletion batch bound.');
        phases.add('delete'); continue;
      }
      if (method === 'get' && sql === 'SELECT 1 AS found FROM receipts WHERE expires_ms<=? LIMIT 1') continue;
      if (method === 'get' && sql === 'PRAGMA freelist_count') { phases.add('reclaim'); continue; }
      if (method === 'exec' && /^PRAGMA incremental_vacuum\(\d+\)$/.test(sql)) {
        assert.ok(Number(sql.match(/\d+/)[0]) <= 16, 'Keep the production reclamation batch bound.');
        phases.add('reclaim'); continue;
      }
      assert.fail('Unexpected SQL in claimed maintenance: ' + method + ' ' + sql);
    }
    assert.ok(phases.size <= 1, 'Maintenance ownership, deletion and reclamation remain separate writers.');
  }
  assert.equal(admissionWriters + maintenanceWriters, trace.writerBegins);
  return { admissionWriters, maintenanceWriters, nativeWriterBegins: trace.writerBegins };
}

export function observePlannedSqlite({
  requestId, onChildWrite, onRegistered, onWriterAcquired, onBusy,
  onFullRollback, onQueueRead, loseDomainAcknowledgement = false,
  loseRegistrationAcknowledgement = false,
} = {}) {
  assert.equal(statementObserver, null, 'Owned observers must not overlap.');
  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const transactions = new WeakMap();
  const encodedRequestId = encodeSqlString(requestId);
  let active = true, registered = false, ownNonce = null, lost = false;
  const trace = {
    writerBeginAttempts: 0, writerBegins: 0, writerBeginsAfterLoss: 0,
    registrationCommits: 0, cancellationCommits: 0, domainCommits: 0,
    childWrites: 0, fullRollbacks: 0, rollbackTos: 0,
    recoveryLookups: 0, domainStarts: 0, lostAcknowledgement: false,
    lostAcknowledgementPhase: null, phases: [], writers: [], observationErrors: [],
  };
  const parsedQueue = row => ({ text: row?.value ?? null, value: row ? JSON.parse(row.value) : null });
  function callRecord(writer, method, sql, parameters = []) {
    if (!writer) return null;
    const key = sql === 'UPDATE meta SET value=? WHERE key=?' ? parameters[1] : parameters[0];
    const record = { method, sql, completed: false,
      ...((sql === META_SELECT || sql === META_PUT || sql === 'UPDATE meta SET value=? WHERE key=?' ||
        sql === 'DELETE FROM meta WHERE key=?') ? { key } : {}),
      ...(sql.startsWith('DELETE FROM receipts WHERE request_id IN (') ? { limit: parameters[1] } : {}) };
    writer.calls.push(record);
    return record;
  }
  function forwarded(work, record) {
    try { const result = work(); if (record) record.completed = true; return result; }
    catch (cause) { if (record) record.error = { code: cause?.code ?? null, errcode: cause?.errcode ?? null }; throw cause; }
  }
  function committedPhase(writer, snapshot) {
    if (!writer.queueSeen || !snapshot) return 'non-admission';
    const before = writer.queueBefore.value?.tickets ?? [], after = snapshot.queue.value?.tickets ?? [];
    const added = after.filter(ticket => !before.some(previous => previous.id === ticket.id));
    const removedOwn = ownNonce !== null && before.some(ticket => ticket.id === ownNonce) &&
      !after.some(ticket => ticket.id === ownNonce);
    if (!registered && writer.domainStarts === 0 && !snapshot.hasReceipt && writer.queueWrites > 0 &&
        added.length === 1 && after.at(-1)?.id === added[0].id && added[0].pid === process.pid) {
      ownNonce = added[0].id;
      return 'registration';
    }
    if (registered && removedOwn && writer.queueWrites > 0) {
      if (writer.domainStarts > 0 && writer.receiptWrites === 1 && snapshot.hasReceipt) return 'domain';
      if (!snapshot.hasReceipt && (writer.domainStarts === 0 || writer.rollbackTos > 0)) return 'cancellation';
    }
    return writer.domainStarts === 0 ? 'coordination' : 'unclassified';
  }

  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (!active) return Reflect.apply(originalExec, this, [sql, ...args]);
    const command = sql.trim(), writer = transactions.get(this);
    if (command === 'BEGIN IMMEDIATE') {
      trace.writerBeginAttempts++;
      if (lost) trace.writerBeginsAfterLoss++;
      let result;
      try { result = Reflect.apply(originalExec, this, [sql, ...args]); }
      catch (cause) {
        if (cause?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(Number(cause.errcode) & 255)) {
          onBusy?.({ registrationConfirmed: registered });
        }
        throw cause;
      }
      const next = { id: ++trace.writerBegins, calls: [], queueSeen: false, queueBefore: null,
        queueWrites: 0, receiptWrites: 0, domainStarts: 0, rollbackTos: 0, phase: null, end: null };
      transactions.set(this, next);
      trace.writers.push(next);
      return result;
    }
    let snapshot = null;
    if (command === 'COMMIT' && writer?.queueSeen) {
      // Native observations of this held writer, using the schema5 key codec.
      // Observer failures are retained and asserted outside production cleanup.
      try {
        snapshot = { queue: parsedQueue(originalPrepare.call(this, META_SELECT).get(ADMISSION_KEY)),
          hasReceipt: Boolean(originalPrepare.call(this,
            'SELECT request_id FROM receipts WHERE request_id=?').get(encodedRequestId)) };
      } catch (cause) {
        trace.observationErrors.push({ writer: writer.id, code: cause?.code ?? null, message: cause?.message ?? String(cause) });
      }
    }
    const result = forwarded(() => Reflect.apply(originalExec, this, [sql, ...args]),
      callRecord(writer, 'exec', command));
    if (command.startsWith('SAVEPOINT shift_writer_domain_')) {
      trace.domainStarts++; if (writer) writer.domainStarts++;
    }
    if (/^ROLLBACK\s+TO\b/i.test(command) && writer) { trace.rollbackTos++; writer.rollbackTos++; }
    if (command === 'COMMIT' || command === 'ROLLBACK') {
      transactions.delete(this);
      if (writer) {
        writer.end = command;
        writer.phase = command === 'COMMIT' ? committedPhase(writer, snapshot) : 'rollback';
        trace.phases.push({ phase: writer.phase, writer: writer.id, queue: snapshot?.queue.value ?? null });
        if (command === 'ROLLBACK') {
          trace.fullRollbacks++;
          if (writer.queueSeen) onFullRollback?.();
        } else {
          const phase = writer.phase;
          if (['registration', 'domain', 'cancellation'].includes(phase)) trace[phase + 'Commits']++;
          if (phase === 'registration') {
            registered = true;
            onRegistered?.({ queue: snapshot.queue, ownNonce, writer: writer.id });
          }
          const loseThisReply = (phase === 'domain' && loseDomainAcknowledgement)
            || (phase === 'registration' && loseRegistrationAcknowledgement);
          if (loseThisReply && !lost) {
            lost = true;
            trace.lostAcknowledgement = true;
            trace.lostAcknowledgementPhase = phase;
            throw Object.assign(new Error('Controlled lost acknowledgement after a real ' + phase + ' COMMIT.'), {
              code: 'FIXTURE_ACK_LOST',
            });
          }
        }
      }
    }
    return result;
  };

  function observeStatement(db, command, childInsert, target, property, member, parameters) {
    const writer = transactions.get(db);
    const result = forwarded(() => Reflect.apply(member, target, parameters),
      callRecord(writer, String(property), command, parameters));
    if (property === 'get' && command === META_SELECT && parameters[0] === ADMISSION_KEY) {
      const observed = parsedQueue(result);
      if (writer && !writer.queueSeen) {
        writer.queueSeen = true; writer.queueBefore = observed;
        // This callback follows the first real queue read under a real
        // writer. A constructor maintenance BEGIN cannot trigger it.
        onWriterAcquired?.({ phase: 'admission-queue-read', registrationConfirmed: registered,
          queue: observed, writerBegins: trace.writerBegins });
      }
      if (registered) onQueueRead?.({ queue: observed.value });
    }
    if (writer && property === 'run') {
      if ((command === META_PUT || command === 'DELETE FROM meta WHERE key=?') &&
          parameters[0] === ADMISSION_KEY) writer.queueWrites++;
      if (command === 'INSERT INTO receipts(request_id,digest,expires_ms,json) VALUES (?,?,?,?)' &&
          parameters[0] === encodedRequestId) writer.receiptWrites++;
    }
    if (property === 'run' && childInsert) {
      trace.childWrites++;
      onChildWrite?.({ database: db, childWrites: trace.childWrites });
    }
    if (property === 'get' && command === RECEIPT_SELECT && lost) {
      trace.recoveryLookups++;
      if (parameters[0] !== encodedRequestId) throw new Error('Recovery queried another request ID.');
    }
    return result;
  }
  statementObserver = observeStatement;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const db = this, command = sql.trim();
    const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
    const childInsert = /\bINSERT\s+INTO\s+task_comments\b/i.test(sql);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (typeof member !== 'function') return member;
        return (...parameters) => statementObserver
          ? statementObserver(db, command, childInsert, target, property, member, parameters)
          : Reflect.apply(member, target, parameters);
      },
    });
  };

  return {
    trace,
    restore() {
      active = false;
      if (statementObserver === observeStatement) statementObserver = null;
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.prepare = originalPrepare;
    },
  };
}
