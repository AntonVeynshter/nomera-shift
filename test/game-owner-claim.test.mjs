import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { runGameCommand } from '../src/game.mjs';
import { runCLI } from '../src/cli.mjs';

const UID = 'abcd1234-1234-4123-8123-123456789abc';
const OTHER = '22222222-2222-4222-8222-222222222222';
const OWNER_NAME = 'Own declared name';
const actor = { sessionUuid: UID, name: 'API attribution only' };
const request = { agentId: UID.toUpperCase(), agentName: OWNER_NAME };
const normalized = { agentId: UID, agentName: OWNER_NAME };
const digest = value => createHash('sha256').update(value).digest('hex');
const prelude = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const log = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'calls.jsonl');",
  "const trace = value => fs.appendFileSync(log, JSON.stringify(value) + '\\n');",
].join('\n');

// Only the advertised argument/data boundary is modeled; no Mac acquisition,
// process census, owner cards, coordination locks or native code is included.
function argumentsSource(modern) {
  const definitions = [{
    command: 'game-status', description: 'Fixture status', properties: {}, required: [], writes: false,
  }];
  if (modern) definitions.push({
    command: 'game-owner-claim', description: 'Fixture explicit owner claim',
    properties: {
      agentId: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' },
      agentName: { type: 'string', minLength: 1, maxLength: 96, pattern: '^[^\\x00-\\x1f\\x7f]+$' },
    },
    required: ['agentId', 'agentName'], writes: true,
  });
  return [
    'export const GAME_TOOLS = ' + JSON.stringify(definitions) + ';',
    "const invalid = () => { throw Object.assign(new Error('PRIVATE_ARGUMENT_ERROR'), {code:'GAME_ARGUMENTS_INVALID'}); };",
    'export function validateGameArgs(command, args) {',
    '  const definition = GAME_TOOLS.find(item => item.command === command);',
    "  if (!definition || !args || typeof args !== 'object' || Array.isArray(args)) invalid();",
    '  if (Object.keys(args).some(key => !Object.hasOwn(definition.properties, key))) invalid();',
    '  if (definition.required.some(key => !Object.hasOwn(args, key))) invalid();',
    '  for (const [key, value] of Object.entries(args)) {',
    '    const field = definition.properties[key];',
    "    if (typeof value !== 'string' || field.minLength !== undefined && value.length < field.minLength ||",
    '        field.maxLength !== undefined && value.length > field.maxLength ||',
    '        field.pattern && !new RegExp(field.pattern).test(value)) invalid();',
    '  }',
    '  return {...args, ...(args.agentId ? {agentId:args.agentId.toLowerCase()} : {})};',
    '}',
    'export function parseGameArgs(command, argv) {',
    '  if (!Array.isArray(argv) || argv.length % 2 !== 0) invalid();',
    "  const flags = {'--agent-id':'agentId', '--agent-name':'agentName'};",
    '  const args = {};',
    '  for (let index = 0; index < argv.length; index += 2) {',
    '    const key = flags[argv[index]];',
    "    if (!key || Object.hasOwn(args, key) || typeof argv[index+1] !== 'string') invalid();",
    '    args[key] = argv[index+1];',
    '  }',
    '  return validateGameArgs(command, args);',
    '}',
  ].join('\n');
}

function fixture(t, { modern = true, enabled = true, status = 'claimed', errorCode } = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-owner-claim-')));
  t.after(() => {
    try { assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(packageRoot);
  const receipt = {
    kind: 'game-owner-claim', status, machineState: 'free', name: OWNER_NAME, agentId: UID, generation: 10,
    ...(status === 'claimed' ? {
      previousGeneration: 9, utc: '2026-12-06T20:30:00.000Z',
      records: ['a', 'b', 'c', 'd'].map(value => value.repeat(64)),
    } : {}),
  };
  const rawText = JSON.stringify(receipt) + '\n';
  const sources = {
    'game-session.mjs': prelude + '\n' + [
      'export async function executeGame(command, args, {config}) {',
      "  trace({event:'execute', command, args});",
      "  if (config.errorCode) throw Object.assign(new Error('PRIVATE_OWNER_SOURCE_ERROR'), {code:config.errorCode});",
      '  return {text:config.rawText, code:0, structuredContent:config.receipt};',
      '}',
    ].join('\n'),
    'game-session-args.mjs': argumentsSource(modern),
    'machine-config.mjs': prelude + '\n' + [
      'export function loadMachine(file) {',
      "  trace({event:'load-config'});",
      "  return JSON.parse(fs.readFileSync(file, 'utf8'));",
      '}',
    ].join('\n'),
  };
  for (const [name, source] of Object.entries(sources)) fs.writeFileSync(path.join(packageRoot, name), source);
  const configFile = path.join(root, 'fixture-machine.json');
  fs.writeFileSync(configFile, JSON.stringify({ receipt, rawText, errorCode }));
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'game-owner-claim-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: {
      adapter: 'toolbox', operations: enabled ? ['owner-claim'] : [],
      toolbox: { root: packageRoot, configFile,
        sha256: Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, digest(source)])) },
    },
  }));
  const events = event => {
    const file = path.join(root, 'calls.jsonl');
    const rows = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    return rows.filter(row => row.event === event);
  };
  return { root, receipt, rawText, events };
}

function cliArgs(root, withName = true) {
  return ['--project', root, '--agent-id', UID.toUpperCase(), '--agent', 'CLI attribution only',
    'game', 'owner-claim', ...(withName ? ['--agent-name', OWNER_NAME] : [])];
}
function beforeExecute(code) {
  return error => {
    assert.equal(error.code, code);
    assert.equal(error.details.providerCalled, false);
    assert.equal(error.details.retryOperation, false);
    return true;
  };
}
function cliValue(result) {
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return JSON.parse(result.output);
}
const expectedCall = { event: 'execute', command: 'game-owner-claim', args: normalized };

test('owner claim: explicit new capability routes API and CLI identity once and preserves receipts', async t => {
  for (const status of ['claimed', 'already-current']) {
    const f = fixture(t, { status });
    const api = await runGameCommand(f.root, 'owner-claim', request, { actor });
    assert.equal(api.exitCode, 0);
    assert.deepEqual(api.content, []);
    assert.deepEqual(api.value.result, f.receipt);
    assert.equal(api.value.text, f.rawText);
    assert.deepEqual(f.events('execute'), [expectedCall]);

    const cli = await runCLI(cliArgs(f.root), { env: {} });
    assert.equal(cli.exitCode, 0, cli.output);
    const value = cliValue(cli);
    assert.deepEqual(value.result, f.receipt);
    assert.equal(value.text, f.rawText);
    assert.deepEqual(f.events('execute'), [expectedCall, expectedCall]);

    const capabilities = await runGameCommand(f.root, 'capabilities');
    const definition = capabilities.value.definitions.find(item => item.operation === 'owner-claim');
    assert.equal(definition.command, 'game-owner-claim');
    assert.equal(definition.writes, true);
    assert.deepEqual(definition.inputSchema.required, ['agentId', 'agentName']);
    assert.deepEqual(capabilities.value.enabledOperations, ['owner-claim']);
    assert.equal(f.events('execute').length, 2);
    assert.equal(f.events('load-config').length, 2);
  }
});

test('owner claim: an old catalogue refuses before config loading or execution', async t => {
  const f = fixture(t, { modern: false });
  await assert.rejects(runGameCommand(f.root, 'owner-claim', request, { actor }),
    beforeExecute('GAME_TOOLBOX_OPERATION_UNSUPPORTED'));
  const cli = await runCLI(cliArgs(f.root), { env: {} });
  assert.equal(cli.exitCode, 1);
  const value = cliValue(cli);
  assert.equal(value.error.code, 'GAME_TOOLBOX_OPERATION_UNSUPPORTED');
  assert.equal(value.providerCalled, false);
  assert.equal(value.retryOperation, false);
  const capabilities = await runGameCommand(f.root, 'capabilities');
  assert.equal(capabilities.value.definitions.some(item => item.operation === 'owner-claim'), false);
  assert.deepEqual(f.events('load-config'), []);
  assert.deepEqual(f.events('execute'), []);
});

test('owner claim: disabled policy, foreign UUID and invalid names never execute or borrow actor.name', async t => {
  const disabled = fixture(t, { enabled: false });
  await assert.rejects(runGameCommand(disabled.root, 'owner-claim', request, { actor }),
    beforeExecute('GAME_OPERATION_NOT_ALLOWED'));
  assert.deepEqual(disabled.events('execute'), []);
  assert.deepEqual(disabled.events('load-config'), []);

  const f = fixture(t);
  await assert.rejects(runGameCommand(f.root, 'owner-claim', { ...request, agentId: OTHER }, { actor }),
    beforeExecute('GAME_ACTOR_MISMATCH'));
  const invalid = [
    { agentId: UID }, { ...request, agentName: '' }, { ...request, agentName: 'x'.repeat(97) },
    { ...request, agentName: 'two\nlines' }, { ...request, expectedGeneration: 9 },
    { ...request, agent_session_uid: UID },
  ];
  for (const args of invalid) await assert.rejects(runGameCommand(f.root, 'owner-claim', args, { actor }),
    beforeExecute('GAME_ARGUMENTS_INVALID'));
  const cli = await runCLI(cliArgs(f.root, false), { env: {} });
  assert.equal(cli.exitCode, 1);
  const value = cliValue(cli);
  assert.equal(value.error.code, 'GAME_ARGUMENTS_INVALID');
  assert.equal(value.providerCalled, false);
  assert.equal(value.retryOperation, false);
  assert.deepEqual(f.events('load-config'), []);
  assert.deepEqual(f.events('execute'), []);
});

test('owner claim: a typed failure after execute remains unknown and is never retried', async t => {
  for (const route of ['api', 'cli']) {
    const f = fixture(t, { errorCode: 'MAC_OWNER_CHANGED' });
    if (route === 'api') {
      await assert.rejects(runGameCommand(f.root, 'owner-claim', request, { actor }), error => {
        assert.equal(error.code, 'MAC_OWNER_CHANGED');
        assert.equal(error.details.providerCalled, true);
        assert.equal(error.details.operationOutcome, 'unknown');
        assert.equal(error.details.retryOperation, false);
        assert.doesNotMatch(error.message, /PRIVATE_OWNER_SOURCE_ERROR/);
        return true;
      });
    } else {
      const cli = await runCLI(cliArgs(f.root), { env: {} });
      assert.equal(cli.exitCode, 1);
      const value = cliValue(cli);
      assert.equal(value.error.code, 'MAC_OWNER_CHANGED');
      assert.equal(value.providerCalled, true);
      assert.equal(value.operationOutcome, 'unknown');
      assert.equal(value.retryOperation, false);
      assert.doesNotMatch(cli.output, /PRIVATE_OWNER_SOURCE_ERROR/);
    }
    assert.deepEqual(f.events('execute'), [expectedCall]);
    assert.equal(f.events('load-config').length, 1);
  }
});
