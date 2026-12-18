import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { beadsOptions } from './support/beads.mjs';

function treeSnapshot(root) {
  const entries = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries.push({ path: relative, kind: 'directory' });
        visit(absolute);
      } else {
        assert.equal(entry.isFile(), true, 'Fixture must not contain links or special files');
        entries.push({ path: relative, kind: 'file',
          sha256: createHash('sha256').update(fs.readFileSync(absolute)).digest('hex') });
      }
    }
  }
  visit(root);
  return entries;
}

test('role join preserves unavailable authority instead of implicitly initializing an empty database', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-join-authority-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = initializeProject(root, { id: 'join-authority-fixture', ...beadsOptions() });
  const profilePath = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profilePath, JSON.stringify({
    ...JSON.parse(fs.readFileSync(profilePath, 'utf8')),
    roles: [{ id: 'critical-review', criticality: 'critical', capacity: 1 }],
  }));
  const env = { NOMERA_SHIFT_SESSION_ID: randomUUID(), NOMERA_SHIFT_AGENT: 'Authority fixture worker' };
  const call = async (args) => {
    const result = await runCLI(args, { cwd: root, env });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  assert.equal(fs.existsSync(profile.dbPath), false);
  const before = treeSnapshot(root);
  const unavailable = await call(['role', 'next']);
  assert.equal(unavailable.ok, false);
  assert.notEqual(unavailable.error.code, 'INTERNAL_ERROR');
  assert.equal(fs.existsSync(profile.dbPath), false);
  assert.deepEqual(treeSnapshot(root), before, 'The reference read must leave the missing authority absent');

  const joined = await call(['role', 'join', '--request-id', 'join-missing-authority']);
  const actual = {
    exitCode: joined.exitCode,
    ok: joined.ok,
    error: joined.error ?? null,
    authorityExists: fs.existsSync(profile.dbPath),
    fixtureUnchanged: isDeepStrictEqual(treeSnapshot(root), before),
  };
  t.diagnostic(JSON.stringify({ referenceCode: unavailable.error.code,
    joinOk: joined.ok, joinCode: joined.error?.code ?? null,
    joinReason: joined.reason ?? null,
    authorityExists: actual.authorityExists, fixtureUnchanged: actual.fixtureUnchanged }));
  assert.deepEqual(actual, {
    exitCode: unavailable.exitCode,
    ok: false,
    error: unavailable.error,
    authorityExists: false,
    fixtureUnchanged: true,
  });
});
