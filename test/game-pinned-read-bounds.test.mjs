import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runGameCommand } from '../src/game.mjs';

const PROFILE_LIMIT = 65536;
const MODULE_LIMIT = 1048576;
const STAGES = ['factory', 'validate', 'describe'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function padded(bytes, limit) {
  assert.ok(bytes.length <= limit);
  return Buffer.concat([bytes, Buffer.alloc(limit - bytes.length, 0x20)]);
}

function fixture(t, { pauseAt, exactLimits = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir(), 'shift-game-pin-')));
  const key = 'shiftPinFixture_' + randomUUID().replaceAll('-', '');
  let signal, release;
  const entered = new Promise(resolve => { signal = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const state = { effects: 0, async at(stage) {
    if (stage === pauseAt) { signal(); await gate; }
  } };
  globalThis[key] = state;
  t.after(() => { release(); delete globalThis[key]; fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const moduleFile = path.join(root, 'provider.mjs');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const source = [
    'const state = globalThis[' + JSON.stringify(key) + '];',
    'export const gameProviderApiVersion = 1;',
    'export async function createGameProvider() {',
    "  await state.at('factory');",
    '  return {',
    '    parse() { return {}; },',
    "    async validate(operation, input) { await state.at('validate'); return {...input}; },",
    "    async describe() { await state.at('describe'); return [{operation:'status',description:'fixture',inputSchema:{type:'object'}}]; },",
    "    async execute() { state.effects++; return {code:0,text:'fixture',structuredContent:{effectCount:state.effects}}; }",
    '  };',
    '}',
    '',
  ].join('\n');
  const moduleBytes = exactLimits ? padded(Buffer.from(source), MODULE_LIMIT) : Buffer.from(source);
  fs.writeFileSync(moduleFile, moduleBytes, { flag: 'wx', mode: 0o600 });
  const helper = path.join(root, 'absent-helper.exe');
  const profile = {
    schemaVersion: 1, projectId: 'game-pin-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper },
    artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    game: { adapter: 'module', module: 'provider.mjs', sha256: hash(moduleBytes),
      operations: ['status'], configuration: {} },
  };
  const profileBytes = Buffer.from(JSON.stringify(profile));
  fs.writeFileSync(profileFile, exactLimits ? padded(profileBytes, PROFILE_LIMIT) : profileBytes,
    { flag: 'wx', mode: 0o600 });
  return { root, state, moduleFile, profileFile, entered, release,
    actor: { sessionUuid: randomUUID(), name: 'pin-fixture' },
    noTaskStore() {
      assert.equal(fs.existsSync(helper), false);
      assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
    } };
}

// Observe actual bytes for this one fixture path after its deliberate growth.
// A high-level read and any nested FD reads share one episode; max(), not
// addition, incorporates the returned high-level bytes without double counting.
function byteWitness(target) {
  const original = { openSync: fs.openSync, readSync: fs.readSync,
    readFileSync: fs.readFileSync, closeSync: fs.closeSync };
  const descriptors = new Map();
  let activeReadFile = null, maxBytes = 0, restored = false;
  const selected = file => typeof file === 'string' && path.resolve(file) === target;
  const record = episode => { maxBytes = Math.max(maxBytes, episode.bytes); };
  fs.openSync = function(file, ...args) {
    const fd = original.openSync.call(this, file, ...args);
    if (selected(file)) descriptors.set(fd, activeReadFile ?? { bytes: 0 });
    return fd;
  };
  fs.readSync = function(fd, ...args) {
    const count = original.readSync.call(this, fd, ...args);
    const episode = descriptors.get(fd);
    if (episode) { episode.bytes += count; record(episode); }
    return count;
  };
  fs.readFileSync = function(file, ...args) {
    const tracked = typeof file === 'number' ? descriptors.get(file) : undefined;
    if (!selected(file) && !tracked) return original.readFileSync.call(this, file, ...args);
    const previous = activeReadFile;
    const episode = tracked ?? { bytes: 0 };
    const before = episode.bytes;
    activeReadFile = episode;
    try {
      const result = original.readFileSync.call(this, file, ...args);
      const encoding = typeof args[0] === 'string' ? args[0] : args[0]?.encoding;
      const bytes = Buffer.isBuffer(result) ? result.length : Buffer.byteLength(result, encoding || 'utf8');
      episode.bytes = Math.max(episode.bytes, before + bytes);
      record(episode);
      return result;
    } finally { activeReadFile = previous; }
  };
  fs.closeSync = function(fd, ...args) {
    try { return original.closeSync.call(this, fd, ...args); }
    finally { descriptors.delete(fd); }
  };
  return {
    get maxBytes() { return maxBytes; },
    restore() {
      if (restored) return;
      restored = true;
      Object.assign(fs, original);
      descriptors.clear();
    },
  };
}

async function growthObservation(t, kind, stage) {
  const f = fixture(t, { pauseAt: stage });
  const operation = stage === 'describe' ? 'capabilities' : 'status';
  const pending = runGameCommand(f.root, operation, {}, { actor: f.actor })
    .then(value => ({ value }), error => ({ error }));
  let witness, outcome;
  try {
    const first = await Promise.race([f.entered.then(() => ({ entered: true })), pending]);
    assert.equal(first.entered, true, 'provider did not reach ' + stage + ': ' + (first.error?.code ?? 'returned'));
    const target = kind === 'profile' ? f.profileFile : f.moduleFile;
    const limit = kind === 'profile' ? PROFILE_LIMIT : MODULE_LIMIT;
    // Keep valid JSON / JavaScript while changing real bytes in the same file.
    fs.appendFileSync(target, ' '.repeat(limit + 1));
    assert.ok(fs.statSync(target).size > limit);
    witness = byteWitness(target);
    f.release();
    outcome = await pending;
  } finally {
    f.release();
    witness?.restore();
    await pending;
  }
  assert.equal(outcome.error?.code, kind === 'profile' ? 'GAME_PROFILE_CHANGED' : 'GAME_PROVIDER_CHANGED');
  assert.equal(outcome.error?.details.providerCalled, false);
  assert.equal(outcome.error?.details.retryOperation, false);
  assert.equal(f.state.effects, 0);
  f.noTaskStore();
  return { stage, bytes: witness.maxBytes };
}

test('profile growth at each provider preflight boundary remains a bounded refusal', async t => {
  const observed = [];
  for (const stage of STAGES) observed.push(await growthObservation(t, 'profile', stage));
  // Collect every gate before the byte assertion so the old reader's negative
  // baseline exercises all three boundaries rather than stopping at the first.
  for (const row of observed) assert.ok(row.bytes <= PROFILE_LIMIT + 1,
    row.stage + ' read ' + row.bytes + ' profile bytes; limit is ' + (PROFILE_LIMIT + 1));
});

test('module growth at each provider preflight boundary remains a bounded refusal', async t => {
  const observed = [];
  for (const stage of STAGES) observed.push(await growthObservation(t, 'module', stage));
  for (const row of observed) assert.ok(row.bytes <= MODULE_LIMIT + 1,
    row.stage + ' read ' + row.bytes + ' module bytes; limit is ' + (MODULE_LIMIT + 1));
});

test('exact profile and module byte limits permit one fixture execution without a task helper', async t => {
  const f = fixture(t, { exactLimits: true });
  assert.equal(fs.statSync(f.profileFile).size, PROFILE_LIMIT);
  assert.equal(fs.statSync(f.moduleFile).size, MODULE_LIMIT);
  const result = await runGameCommand(f.root, 'status', {}, { actor: f.actor });
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.result.effectCount, 1);
  assert.equal(f.state.effects, 1);
  f.noTaskStore();
});
