import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { listOutbox, sendOutbox, showOutbox } from '../src/outbox.mjs';

const sender = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'fixture-sender' };
const input = { title: 'Fixture title', text: 'fixture note\n' };
function fixture(t, requestId) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-file-type-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'OUTBOX');
  fs.mkdirSync(directory);
  const profile = { root, projectId: 'outbox-file-type-fixture',
    outbox: { adapter: 'files', directory, recipient: 'owner', ownerSessionIds: [] } };
  const sent = sendOutbox(profile, input, { actor: sender, requestId });
  assert.equal(sent.ok, true);
  return { root, profile, sent, candidate: path.join(directory, sent.messageId + '.json') };
}

test('OUTBOX regular files retain show, list and same-request replay', t => {
  const requestId = 'regular-control';
  const f = fixture(t, requestId);
  assert.equal(showOutbox(f.profile, f.sent.messageId, {}, { actor: sender }).ok, true);
  assert.equal(listOutbox(f.profile, {}, { actor: sender }).items[0].messageId, f.sent.messageId);
  const replay = sendOutbox(f.profile, input, { actor: sender, requestId });
  assert.equal(replay.replayed, true);
  assert.equal(replay.messageId, f.sent.messageId);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('POSIX OUTBOX show, list and replay reject FIFOs without waiting for a writer',
  { skip: process.platform === 'win32' }, async t => {
    const moduleUrl = new URL('../src/outbox.mjs', import.meta.url).href;
    for (const action of ['show', 'list', 'replay']) for (const race of [false, true]) {
      await t.test(action + (race ? ' with substitution at open' : ' with existing FIFO'), t => {
        const requestId = 'fifo-' + action + '-' + race;
        const f = fixture(t, requestId);
        const fifo = path.join(f.root, 'fifo');
        const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 3000, shell: false });
        assert.equal(made.status, 0, made.stderr || made.error?.message);
        if (!race) { fs.renameSync(f.candidate, f.candidate + '.before'); fs.renameSync(fifo, f.candidate); }
        const args = { profile: f.profile, actor: sender, requestId, messageId: f.sent.messageId,
          candidate: f.candidate, fifo, race, action, input };
        const script = [
          "import fs from 'node:fs';",
          'const { showOutbox, listOutbox, sendOutbox } = await import(' + JSON.stringify(moduleUrl) + ');',
          'const x = JSON.parse(process.argv[1]); const original = fs.openSync; let descriptor, changed = false;',
          'fs.openSync = function(file, ...args) {',
          '  if (file !== x.candidate) return original.call(fs, file, ...args);',
          "  if (x.race && !changed) { changed = true; fs.renameSync(file, file + '.before'); fs.renameSync(x.fifo, file); }",
          '  descriptor = original.call(fs, file, ...args); return descriptor;',
          '};',
          'try {',
          "  if (x.action === 'show') showOutbox(x.profile, x.messageId, {}, { actor: x.actor });",
          "  else if (x.action === 'list') listOutbox(x.profile, {}, { actor: x.actor });",
          '  else sendOutbox(x.profile, x.input, { actor: x.actor, requestId: x.requestId });',
          '  process.exitCode = 3;',
          '} catch (error) {',
          '  let descriptorClosed = false;',
          "  try { fs.fstatSync(descriptor); } catch (closed) { descriptorClosed = closed.code === 'EBADF'; }",
          '  process.stdout.write(JSON.stringify({ code: error.code, details: error.details, descriptorClosed, changed }));',
          '}',
        ].join('\n');
        const checked = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(args)],
          { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', shell: false });
        assert.equal(checked.error, undefined, 'OUTBOX must not wait for a FIFO writer');
        assert.equal(checked.status, 0, checked.stderr);
        const result = JSON.parse(checked.stdout);
        assert.equal(result.code, action === 'replay' ? 'OUTBOX_PUBLICATION_UNKNOWN' : 'OUTBOX_MESSAGE_INVALID');
        assert.equal(result.descriptorClosed, true, 'the rejected FIFO descriptor must be closed');
        assert.equal(result.changed, race);
        if (action === 'replay') {
          assert.equal(result.details.causeCode, 'OUTBOX_MESSAGE_INVALID');
          assert.equal(result.details.requestId, requestId);
          assert.equal(result.details.messageId, f.sent.messageId);
        }
        assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
      });
    }
  });
