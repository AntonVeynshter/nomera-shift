const FIELDS = [
  'writerBegins', 'writeRollbacks', 'writeCommits',
  'domainStarts', 'domainRollbacks', 'domainCommits',
  'admissionCommits', 'cancellationCommits',
];

function emptyCounts() {
  return Object.fromEntries(FIELDS.map(field => [field, 0]));
}

export function phaseCounts(trace) {
  const result = {};
  for (const field of FIELDS) {
    const value = trace[field];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError('Missing or invalid writer phase count: ' + field);
    }
    result[field] = value;
  }
  return result;
}

/**
 * Observe successful native exec boundaries; never invoke or replace SQLite.
 * Call record only AFTER the original exec returns, including before a fixture
 * deliberately loses the acknowledgement of an already returned COMMIT.
 * A non-domain writer COMMIT counts as admission/coordination in these planned-
 * Store controls. This does not infer transaction purpose from arbitrary DML or
 * count implicit SQLite auto-rollback. Strict direct-client controls stay separate.
 */
export function createWriterTrace() {
  const databases = new WeakMap();
  function state(database) {
    let value = databases.get(database);
    if (!value) {
      value = { counts: emptyCounts(), writer: null };
      databases.set(database, value);
    }
    return value;
  }

  function record(database, sql) {
    if (typeof sql !== 'string') return;
    const text = sql.trim().replace(/;\s*$/, '').replace(/\s+/g, ' ');
    const value = state(database), counts = value.counts;
    if (/^BEGIN IMMEDIATE(?: TRANSACTION)?$/i.test(text)) {
      counts.writerBegins++;
      value.writer = { domain: null, rolledBack: false };
      return;
    }
    if (/^BEGIN(?: TRANSACTION)?$/i.test(text)) {
      value.writer = null;
      return;
    }
    const started = /^SAVEPOINT (shift_writer_domain_[a-z0-9_]+)$/i.exec(text);
    if (started) {
      counts.domainStarts++;
      if (value.writer) value.writer.domain = started[1].toLowerCase();
      return;
    }
    const rolledBack = /^ROLLBACK TO SAVEPOINT (shift_writer_domain_[a-z0-9_]+)$/i.exec(text);
    if (rolledBack) {
      counts.domainRollbacks++;
      if (value.writer?.domain === rolledBack[1].toLowerCase()) value.writer.rolledBack = true;
      return;
    }
    // RELEASE SAVEPOINT does not erase phase evidence before COMMIT/ROLLBACK.
    if (/^COMMIT(?: TRANSACTION)?$/i.test(text)) {
      if (value.writer) {
        counts.writeCommits++;
        if (value.writer.domain === null) counts.admissionCommits++;
        else if (value.writer.rolledBack) counts.cancellationCommits++;
        else counts.domainCommits++;
      }
      value.writer = null;
      return;
    }
    if (/^ROLLBACK(?: TRANSACTION)?$/i.test(text)) {
      if (value.writer) {
        counts.writeRollbacks++;
        if (value.writer.domain !== null) counts.domainRollbacks++;
      }
      value.writer = null;
    }
  }

  function counts(database) {
    const value = databases.get(database);
    return value ? phaseCounts(value.counts) : emptyCounts();
  }

  return { record, counts, emptyCounts };
}
