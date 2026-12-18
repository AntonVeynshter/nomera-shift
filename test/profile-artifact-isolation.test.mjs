import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { createDeliveryCommand } from '../src/delivery.mjs';

const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'artifact-isolation-fixture' };
const DETAIL_ID = '22222222-2222-4222-8222-222222222222';
const DETAIL_REF = 'details:' + DETAIL_ID;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const outboxArgs = args => ['outbox', ...args, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name];

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-artifact-isolation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['unrelated-artifacts', 'OUTBOX', 'installed', 'source']) fs.mkdirSync(path.join(root, name));
  initializeProject(root, { id: 'artifact-isolation-fixture', artifactRoots: ['unrelated-artifacts'] });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  const outbox = path.join(root, 'OUTBOX');
  profile.outbox = { adapter: 'files', directory: outbox, recipient: 'owner', ownerSessionIds: [ACTOR.sessionUuid] };
  const member = Buffer.from('selected deployment bytes\n');
  for (const name of ['installed', 'source']) fs.writeFileSync(path.join(root, name, 'member.txt'), member);
  const manifest = JSON.stringify({ files: [{ path: 'member.txt', bytes: member.length, sha256: sha(member) }] }) + '\n';
  fs.writeFileSync(path.join(root, 'manifest.json'), manifest);
  profile.deployments = { bundle: { root: 'installed', sourceRoot: 'source',
    manifest: { path: 'manifest.json', sha256: sha(manifest) } } };
  fs.mkdirSync(path.join(root, '.nomera-shift', 'details'));
  const detailFile = path.join(root, '.nomera-shift', 'details', DETAIL_ID + '.json');
  const detailBytes = JSON.stringify({ text: 'Complete local detail.' }) + '\n';
  fs.writeFileSync(detailFile, detailBytes);
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile, null, 2) + '\n');
  save();
  return { root, profile, profileFile, outbox, detailFile, detailBytes, save,
    unrelated: path.join(root, 'unrelated-artifacts'),
    async call(args) {
      const result = await runCLI([...args, '--project', root], { cwd: root, env: {} });
      assert.ok(Buffer.byteLength(result.output) <= 2048, 'CLI output stays bounded');
      return { ...result, value: JSON.parse(result.output) };
    },
  };
}
function removeUnrelated(f) {
  const profileBytes = fs.readFileSync(f.profileFile);
  fs.rmdirSync(f.unrelated);
  assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes, 'only the unrelated directory was removed');
}
async function ok(f, args) {
  const result = await f.call(args);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.value.ok, true, result.output);
  return result.value;
}
async function refusal(f, args, code) {
  const result = await f.call(args);
  assert.notEqual(result.exitCode, 0, result.output);
  assert.equal(result.value.error?.code, code, result.output);
}

test('CLI outbox uses its own directory when an unrelated artifact root disappears', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const send = outboxArgs(['send', '--title', 'Local note', '--text', 'Exact local body', '--request-id', 'same-note']);
  const before = await ok(f, send);
  assert.equal(before.replayed, false);
  const list = outboxArgs(['list']);
  const show = outboxArgs(['show', before.messageId]);
  const listed = await ok(f, list), shown = await ok(f, show);
  assert.equal(listed.items.length, 1);
  removeUnrelated(f);
  const replay = await ok(f, send);
  assert.equal(replay.messageId, before.messageId);
  assert.equal(replay.replayed, true);
  assert.deepEqual(await ok(f, list), listed);
  assert.deepEqual(await ok(f, show), shown);
  const fresh = await ok(f, outboxArgs(['send', '--title', 'Second note', '--text', 'New local body', '--request-id', 'second-note']));
  assert.equal(fresh.replayed, false);
  assert.notEqual(fresh.messageId, before.messageId);
  fs.renameSync(f.outbox, f.outbox + '-saved');
  await refusal(f, list, 'LOCAL_IO_ENOENT');
});

test('CLI details reads its own file independently of unrelated artifact roots', { timeout: 10000 }, async t => {
  const f = fixture(t), args = ['details', 'show', DETAIL_REF];
  const before = await ok(f, args);
  assert.equal(before.chunk, f.detailBytes);
  assert.equal(before.totalBytes, Buffer.byteLength(f.detailBytes));
  assert.equal(before.nextOffset, null);
  removeUnrelated(f);
  assert.deepEqual(await ok(f, args), before);
  await refusal(f, ['details', 'show', 'details:not-a-uuid'], 'DETAIL_REF_INVALID');
  fs.unlinkSync(f.detailFile);
  await refusal(f, args, 'DETAIL_EXPIRED');
});

test('CLI deployment keeps its selected manifest and tree checks without unrelated artifact roots', { timeout: 10000 }, async t => {
  const f = fixture(t);
  async function views() {
    assert.deepEqual((await ok(f, ['deployment', 'list'])).items, ['bundle']);
    assert.equal((await ok(f, ['deployment', 'show', 'bundle'])).filesVerified, false);
    for (const action of ['verify', 'compare']) {
      const result = await ok(f, ['deployment', action, 'bundle']);
      assert.equal(result.filesVerified, true);
      assert.equal(result.installed.matched, 1);
      if (action === 'compare') assert.equal(result.source.matched, 1);
    }
  }
  await views();
  removeUnrelated(f);
  await views();
  await refusal(f, ['deployment', 'verify', 'unknown'], 'DEPLOYMENT_NOT_CONFIGURED');
  fs.renameSync(path.join(f.root, 'installed'), path.join(f.root, 'installed-saved'));
  await refusal(f, ['deployment', 'verify', 'bundle'], 'LOCAL_IO_ENOENT');
});

test('independent CLI selectors retain structural artifactRoots validation', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const commands = [outboxArgs(['list']), ['details', 'show', DETAIL_REF], ['deployment', 'list']];
  for (const artifactRoots of [[], [7]]) {
    f.profile.artifactRoots = artifactRoots;
    f.save();
    for (const args of commands) await refusal(f, args, 'ARTIFACT_ROOTS_INVALID');
  }
});

test('delivery default before/after reloads ignore unrelated roots but retain input and provider pins', { timeout: 10000 }, async t => {
  const f = fixture(t), moduleFile = path.join(f.root, 'provider.mjs');
  const provider = [
    'export const deliveryApiVersion = 1;',
    'export function executeDelivery(request, context) {',
    '  return { code: 0, text: JSON.stringify({ operation: request.operation, revision: request.input.revision,',
    '    projectId: context.project.projectId, actor: context.actor.sessionUuid, token: context.configuration.token }) };',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(moduleFile, provider);
  f.profile.delivery = { adapter: 'module', module: moduleFile, sha256: sha(provider),
    operations: ['source-check'], configuration: { token: 'local-fixture' } };
  f.save();
  // This matches MCP entry selection. The command itself uses its real default
  // loader and normal imports, including both current-profile reloads.
  const selected = loadProject(f.root, { capability: 'delivery', resolveArtifactRoots: false });
  const command = createDeliveryCommand();
  const input = { revision: '1'.repeat(40) }, options = { actor: ACTOR };
  const before = await command(selected, 'source-check', input, options);
  assert.equal(before.code, 0);
  assert.deepEqual(JSON.parse(before.text), { operation: 'source-check', revision: input.revision,
    projectId: f.profile.projectId, actor: ACTOR.sessionUuid, token: 'local-fixture' });
  removeUnrelated(f);
  assert.deepEqual(await command(selected, 'source-check', input, options), before);
  await assert.rejects(command(selected, 'source-check', { revision: 'invalid' }, options),
    error => error?.code === 'DELIVERY_INPUT_INVALID' && error.details?.providerCalled === false);
  fs.appendFileSync(moduleFile, '// changed after the admitted pin\n');
  await assert.rejects(command(selected, 'source-check', input, options),
    error => error?.code === 'DELIVERY_MODULE_CHANGED' && error.details?.providerCalled === false);
});
