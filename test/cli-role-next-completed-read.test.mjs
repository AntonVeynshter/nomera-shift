import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, readRoleContext } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Completed role reader' };
const OWNER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fixture task creator' };
const ROLE = { id: 'completed-role-read', criticality: 'critical', capacity: 1 };
const TASK = 'completed-role-task';
const DEADLINE = 30000;

function observeClose(dbPath, index, expire, trace) {
  const proto = DatabaseSync.prototype;
  const exec = proto.exec, close = proto.close, location = proto.location;
  assert.equal(typeof location, 'function');
  const states = new WeakMap();
  const selected = db => path.normalize(Reflect.apply(location, db, ['main'])) === path.normalize(dbPath);
  proto.exec = function(sql, ...args) {
    const own = selected(this);
    const result = Reflect.apply(exec, this, [sql, ...args]);
    const operation = String(sql).trim().replace(/;$/, '').toUpperCase();
    if (own && ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(operation)) {
      const row = states.get(this) ?? [];
      row.push(operation);
      states.set(this, row);
      trace.push({ index, event: operation });
    }
    return result;
  };
  proto.close = function(...args) {
    const own = selected(this), transaction = states.get(this);
    const result = Reflect.apply(close, this, args);
    if (own) {
      const completed = JSON.stringify(transaction) === JSON.stringify(['BEGIN', 'COMMIT']);
      trace.push({ index, event: 'CLOSE_RETURNED', completed });
      if (index === 1 && completed) expire();
    }
    return result;
  };
  return () => { proto.exec = exec; proto.close = close; };
}

for (const scenario of [
  { name: 'owned empty expired', selected: false, explicit: false, expires: true },
  { name: 'owned recommendation live', selected: true, explicit: false, expires: false },
  { name: 'owned recommendation expired', selected: true, explicit: false, expires: true },
  { name: 'explicit recommendation expired', selected: true, explicit: true, expires: true },
  { name: 'owned escaped identifiers expired', selected: true, explicit: false, expires: true, escaped: true },
]) {
  test('CLI preserves completed second role observation: ' + scenario.name,
    { timeout: 15000, concurrency: false }, async t => {
      const role = { ...ROLE, id: scenario.escaped ? '\u0001'.repeat(199) + 'R' : ROLE.id };
      const taskId = scenario.escaped ? '\u0001'.repeat(199) + 'T' : TASK;
      const base = process.env.KEDR_ROLE_COMPLETION_ROOT ?? os.tmpdir();
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'kedr-cli-completed-role-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const profile = initializeProject(root, { id: 'cli-completed-role' });
      const profileFile = path.join(root, '.nomera-shift', 'profile.json');
      fs.writeFileSync(profileFile, JSON.stringify({
        ...JSON.parse(fs.readFileSync(profileFile, 'utf8')), roles: [role],
      }));
      const settings = { ...taskStoreOptions(profile), roles: [role] };
      openStore({ ...settings, initialize: true }).close();
      let baseline = snapshotSqliteAuthority(profile.dbPath, profile.projectId);
      let elapsed = 0, expired = false, originalContext, secondClose = false;
      const reads = [], sleeps = [], trace = [], postDeadlineIO = [];
      const caller = { remainingMs() { assert.equal(this, caller); return Math.max(0, DEADLINE - elapsed); } };
      const restorers = [];
      function guard(object, key, label) {
        const prior = object[key];
        const mocked = t.mock.method(object, key, function(...args) {
          if (expired) {
            postDeadlineIO.push(label);
            throw new Error('Unexpected I/O after completed observation: ' + label);
          }
          return Reflect.apply(prior, this, args);
        });
        restorers.push(() => mocked.mock.restore());
      }
      const monotonic = t.mock.method(performance, 'now', () => elapsed);
      for (const key of ['existsSync', 'accessSync', 'lstatSync', 'statSync', 'openSync', 'readSync',
        'readFileSync', 'readdirSync', 'writeSync', 'writeFileSync', 'mkdirSync', 'renameSync', 'unlinkSync']) {
        guard(fs, key, 'fs.' + key);
      }
      guard(fs.realpathSync, 'native', 'fs.realpathSync.native');
      guard(DatabaseSync.prototype, 'prepare', 'SQLite.prepare');
      guard(DatabaseSync.prototype, 'exec', 'SQLite.exec');
      syncBuiltinESMExports();
      let result;
      try {
        result = await runCLI(['role', 'next', '--project', root, '--role', role.id,
          '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--wait-ms', String(DEADLINE)], {
          cwd: root, env: {},
          ...(scenario.explicit ? { operationContext: caller } : {}),
          openStore() { assert.fail('Read-only recommendation must not open a mutable Store'); },
          async readRoleContext(options, ids, filters) {
            const index = reads.length;
            assert.ok(index < 2, 'No third observation after the completed boundary');
            assert.equal(options.dbPath, profile.dbPath);
            if (index === 0) originalContext = options.operationContext;
            assert.equal(options.operationContext, originalContext, 'Keep the one original context');
            if (scenario.explicit) assert.equal(originalContext, caller);
            const entry = { index, enteredAt: elapsed, remaining: originalContext.remainingMs(), returned: false };
            assert.ok(entry.remaining > 0);
            reads.push(entry);
            const observed = await withSqliteReadOnlySQL(() => {
              const restore = observeClose(profile.dbPath, index, () => {
                assert.equal(secondClose, false);
                secondClose = true;
                if (scenario.expires) { elapsed = DEADLINE; expired = true; }
              }, trace);
              try { return readRoleContext(options, ids, filters); }
              finally { restore(); }
            });
            entry.returned = true;
            entry.observedAt = observed.observedAt;
            entry.tasks = observed.tasks.map(task => ({ id: task.id, revision: task.revision }));
            return observed;
          },
          roleWait: {
            now: () => elapsed,
            async sleep(ms) {
              sleeps.push(ms);
              assert.equal(sleeps.length, 1, 'Only one polling pause is needed');
              elapsed += ms;
              if (scenario.selected) {
                // A deliberate fixture owner action between the two real reads.
                const writer = openStore(settings);
                try {
                  writer.createTask({ id: taskId, role: role.id, title: 'Actual completed recommendation',
                    nextAction: 'Read the observed task.', acceptance: 'Keep its actual observation facts.' },
                  { actor: OWNER, requestId: randomUUID() });
                } finally { writer.close(); }
                baseline = snapshotSqliteAuthority(profile.dbPath, profile.projectId);
              }
            },
          },
        });
      } finally {
        for (const restore of restorers.reverse()) restore();
        syncBuiltinESMExports();
        monotonic.mock.restore();
      }
      assert.deepEqual(snapshotSqliteAuthority(profile.dbPath, profile.projectId), baseline,
        'The CLI and completed-result handling must not mutate task authority');
      assert.equal(reads.length, 2);
      assert.deepEqual(reads[0].tasks, []);
      assert.equal(reads[0].returned, true);
      assert.equal(reads[1].returned, true);
      assert.equal(secondClose, true);
      assert.equal(expired, scenario.expires);
      assert.deepEqual(trace.filter(row => row.index === 1).map(row => row.event),
        ['BEGIN', 'COMMIT', 'CLOSE_RETURNED']);
      assert.deepEqual(postDeadlineIO, []);
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
      const value = JSON.parse(result.output);
      t.diagnostic(JSON.stringify({ scenario, reads, sleeps, trace, postDeadlineIO,
        exitCode: result.exitCode, value, authorityUnchanged: true }));
      if (!scenario.selected) {
        assert.equal(result.exitCode, 0);
        assert.equal(value.task, null);
        assert.equal(value.observedAt, reads[1].observedAt);
      } else {
        assert.deepEqual(reads[1].tasks, [{ id: taskId, revision: 1 }]);
        if (scenario.expires) {
          assert.equal(result.exitCode, 1, 'Publication failure stays visible');
          assert.equal(value.error?.code, 'RUN_DEADLINE_EXCEEDED');
          assert.equal(value.detail, undefined, 'No fabricated detail reference');
          assert.equal(value.requestRecorded, false);
          assert.equal(value.shortened, true);
          assert.equal(value.detailUnavailable, true);
        } else {
          assert.equal(result.exitCode, 0);
          assert.equal(value.ok, true);
          assert.match(value.detail, /^details:/);
        }
        assert.equal(value.task?.id ?? value.taskId, taskId,
          'A later presentation failure must not erase the completed selected task');
        assert.equal(value.task?.revision ?? value.revision, reads[1].tasks[0].revision);
        assert.equal(value.task.selectionReason.action, 'claim');
        if (scenario.escaped) {
          assert.equal(Object.hasOwn(value.task, 'role'), false, 'Omit a whole optional identity, never shorten it');
          assert.match(value.next, /Role omitted/);
        } else assert.equal(value.task.role, role.id);
        assert.equal(value.asOf ?? value.observedAt, reads[1].observedAt,
          'Keep the actual completed observation timestamp');
      }
    });
}
