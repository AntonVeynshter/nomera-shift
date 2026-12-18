import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createToolboxGameProvider } from '../src/game-toolbox.mjs';

const AGENT = 'ABCD1234-1234-4123-8123-123456789ABC';
const ENTRIES = ['game-session.mjs', 'game-session-args.mjs', 'machine-config.mjs'];
const digest = value => createHash('sha256').update(value).digest('hex');
const prelude = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const root = path.dirname(fileURLToPath(import.meta.url));",
  "const trace = value => fs.appendFileSync(path.join(root, 'trace.jsonl'), JSON.stringify(value) + '\\n');",
].join('\n');

const runtimeSource = prelude + '\n' + [
  "trace({event:'import', module:'runtime'});",
  'export async function executeGame(command, args, {config}) {',
  "  trace({event:'execute', command, args, config});",
  '  if (config.throwUnknown) {',
  "    const error = new Error('The previous dispatch has an unknown outcome.');",
  "    error.code = 'MUTATION_COMPLETION_UNKNOWN';",
  "    error.phase = 'dispatch';",
  '    error.dispatchResultReceived = false;',
  "    error.originalCode = 'GAME_COMMAND_TIMEOUT';",
  '    error.retryOperation = false;',
  "    error.details = {receipt: 'retained-request-17', nested: {preserved: true}};",
  '    throw error;',
  '  }',
  '  return {',
  "    text: config.rawText ?? 'unmodified backend text',",
  '    code: 0,',
  '    structuredContent: {command, args, config, payload: config.payload ?? null},',
  '    content: config.content ?? [],',
  '  };',
  '}',
].join('\n');

const argumentsSource = prelude + '\n' + [
  "trace({event:'import', module:'arguments'});",
  'export const GAME_TOOLS = [',
  "  {command:'game-input', description:'Fixture input', properties:{agentId:{type:'string'}, action:{type:'string'}, durationMs:{type:'integer'}}, required:['agentId','action'], writes:true},",
  "  {command:'game-status', description:'Fixture status', properties:{view:{type:'string'}}, required:[], writes:false},",
  '];',
  "const invalid = () => { throw Object.assign(new Error('Only documented fixture arguments are accepted.'), {code:'GAME_ARGUMENTS_INVALID'}); };",
  'export function validateGameArgs(command, args) {',
  "  trace({event:'validate', command, args});",
  "  const allowed = command === 'game-input' ? ['agentId','action','durationMs'] : command === 'game-status' ? ['view'] : null;",
  "  if (!allowed || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !allowed.includes(key))) invalid();",
  "  if (command === 'game-status') {",
  "    if (args.view !== undefined && typeof args.view !== 'string') invalid();",
  '    return {...args};',
  '  }',
  "  if (typeof args.agentId !== 'string' || typeof args.action !== 'string') invalid();",
  '  const durationMs = args.durationMs ?? 250;',
  '  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 2000) invalid();',
  '  return {...args, agentId:args.agentId.toLowerCase(), durationMs};',
  '}',
  'export function parseGameArgs(command, argv) {',
  "  trace({event:'parse', command, argv});",
  '  if (!Array.isArray(argv) || argv.length % 2 !== 0) invalid();',
  "  const names = {'--agent-id':'agentId', '--action':'action', '--duration-ms':'durationMs', '--view':'view'};",
  '  const args = {};',
  '  for (let index = 0; index < argv.length; index += 2) {',
  '    const key = names[argv[index]];',
  "    if (!key || Object.hasOwn(args, key) || typeof argv[index+1] !== 'string') invalid();",
  "    args[key] = key === 'durationMs' ? Number(argv[index+1]) : argv[index+1];",
  '  }',
  '  return validateGameArgs(command, args);',
  '}',
].join('\n');

const configurationSource = prelude + '\n' + [
  "trace({event:'import', module:'configuration'});",
  'export async function loadMachine(file) {',
  "  trace({event:'load', file});",
  "  return JSON.parse(fs.readFileSync(file, 'utf8'));",
  '}',
].join('\n');

function fixture(t, configuration = {owner: 'initial-owner'}) {
  const temporary = fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir(), 'shift-game-toolbox-'));
  // macOS may expose its temporary directory through /var. Use the same
  // canonical path the adapter requires, without relaxing its link policy.
  const root = fs.realpathSync.native(temporary);
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(packageRoot);
  const sources = {
    'game-session.mjs': runtimeSource,
    'game-session-args.mjs': argumentsSource,
    'machine-config.mjs': configurationSource,
  };
  for (const [name, source] of Object.entries(sources)) {
    fs.writeFileSync(path.join(packageRoot, name), source, 'utf8');
  }
  const configFile = path.join(root, 'machine.json');
  fs.writeFileSync(configFile, JSON.stringify(configuration), 'utf8');
  const profile = {
    projectId: 'fixture-game-project',
    game: {
      adapter: 'toolbox',
      operations: ['input', 'status'],
      toolbox: {
        root: packageRoot,
        configFile,
        sha256: Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, digest(source)])),
      },
    },
  };
  return {
    root, packageRoot, configFile, profile,
    events() {
      const file = path.join(packageRoot, 'trace.jsonl');
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    replaceConfig(value) {
      const staged = path.join(root, 'machine-next.json');
      fs.writeFileSync(staged, JSON.stringify(value), {encoding:'utf8', flag:'wx'});
      fs.renameSync(staged, configFile);
    },
  };
}

function directoryLink(t, target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip('This host does not permit the directory-link fixture: ' + error.code);
      return false;
    }
    throw error;
  }
}

test('Toolbox parser and direct execution both apply upstream normalization before dispatch', async t => {
  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  assert.deepEqual(f.events().map(event => event.event), ['import', 'import', 'import']);
  const parsed = provider.parse('input', ['--agent-id', AGENT, '--action', 'move']);
  assert.deepEqual(parsed, {agentId:AGENT.toLowerCase(), action:'move', durationMs:250});
  const result = await provider.execute('input', parsed);
  assert.equal(result.structuredContent.command, 'game-input');
  assert.deepEqual(result.structuredContent.args, parsed);

  // Raw API execution does not rely on a preceding parse/validate call.
  const direct = await provider.execute('input', {agentId:AGENT, action:'move'});
  assert.deepEqual(direct.structuredContent.args, parsed);
  assert.deepEqual(f.events().filter(event => event.event !== 'import').map(event => event.event), [
    'parse', 'validate', 'validate', 'load', 'execute', 'validate', 'load', 'execute',
  ]);
});

test('each of the three direct Toolbox entries requires an explicit approval pin', async t => {
  for (const entry of ENTRIES) {
    const f = fixture(t);
    delete f.profile.game.toolbox.sha256[entry];
    await assert.rejects(createToolboxGameProvider(f.profile), {code:'GAME_TOOLBOX_PROFILE_INVALID'});
    assert.deepEqual(f.events(), [], entry + ' must be rejected before importing any entry');
  }
});

test('pin mismatches import nothing and changed installed code prevents later dispatch', async t => {
  for (const entry of ENTRIES) {
    const f = fixture(t);
    f.profile.game.toolbox.sha256[entry] = '0'.repeat(64);
    await assert.rejects(createToolboxGameProvider(f.profile), {code:'GAME_TOOLBOX_SHA256_MISMATCH'});
    assert.deepEqual(f.events(), [], entry + ' must be checked before the first import');
  }
  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  fs.appendFileSync(path.join(f.packageRoot, 'game-session.mjs'), '\n// changed after provider creation\n');
  await assert.rejects(provider.execute('status', {}), {code:'GAME_TOOLBOX_SHA256_MISMATCH'});
  assert.deepEqual(f.events().filter(event => ['load','execute'].includes(event.event)), []);
});

test('backend unknown-outcome errors keep their original code, diagnostics and receipt', async t => {
  const f = fixture(t, {throwUnknown:true});
  const provider = await createToolboxGameProvider(f.profile);
  await assert.rejects(provider.execute('input', {agentId:AGENT, action:'move'}), error => {
    assert.equal(error.constructor, Error);
    assert.equal(error.message, 'The previous dispatch has an unknown outcome.');
    assert.equal(error.code, 'MUTATION_COMPLETION_UNKNOWN');
    assert.equal(error.phase, 'dispatch');
    assert.equal(error.dispatchResultReceived, false);
    assert.equal(error.originalCode, 'GAME_COMMAND_TIMEOUT');
    assert.equal(error.retryOperation, false);
    assert.deepEqual(error.details, {receipt:'retained-request-17', nested:{preserved:true}});
    return true;
  });
  assert.equal(f.events().filter(event => event.event === 'execute').length, 1);
});

test('each execution reloads an atomically replaced config and preserves its owner and directories', async t => {
  const f = fixture(t);
  const firstConfig = {
    owner: 'first-owner',
    gameSession: {sessionDir:path.join(f.root, 'existing-sessions'), evidenceDir:path.join(f.root, 'existing-evidence')},
    controlActivityRoot: path.join(f.root, 'existing-gate'),
  };
  f.replaceConfig(firstConfig);
  const provider = await createToolboxGameProvider(f.profile);
  assert.equal(f.events().some(event => event.event === 'load'), false);
  const first = await provider.execute('status', {});
  assert.deepEqual(first.structuredContent.config, firstConfig);
  const secondConfig = {
    owner: 'successor-owner',
    gameSession: {sessionDir:path.join(f.root, 'new-sessions'), evidenceDir:path.join(f.root, 'new-evidence')},
    controlActivityRoot: path.join(f.root, 'new-gate'),
  };
  f.replaceConfig(secondConfig);
  const second = await provider.execute('status', {});
  assert.deepEqual(second.structuredContent.config, secondConfig);
  assert.deepEqual(f.events().filter(event => event.event === 'load').map(event => event.file),
    [f.configFile, f.configFile]);
  for (const configuration of [firstConfig, secondConfig]) {
    for (const directory of [...Object.values(configuration.gameSession), configuration.controlActivityRoot]) {
      assert.equal(fs.existsSync(directory), false, 'The bridge must not create parallel runtime directories');
    }
  }
});

test('backend text, structured data and image content reach the outer formatter unchanged', async t => {
  const configuration = {
    rawText: 'raw backend result: '.repeat(180),
    payload: {schema:'fixture.observation.v1', state:null, stateUnavailable:true, digest:'a'.repeat(64)},
    content: [
      {type:'text', text:'separate backend explanation'},
      {type:'image', mimeType:'image/png', data:'iVBORw0KGgo='},
    ],
  };
  const f = fixture(t, configuration);
  const provider = await createToolboxGameProvider(f.profile);
  const result = await provider.execute('status', {view:'processes'});
  assert.equal(result.code, 0);
  assert.equal(result.text, configuration.rawText);
  assert.ok(Buffer.byteLength(result.text) > 2048);
  assert.deepEqual(result.structuredContent.payload, configuration.payload);
  assert.deepEqual(result.structuredContent.config, configuration);
  assert.deepEqual(result.content, configuration.content);
});

test('package roots and entry ancestor directories refuse symlinks or Windows junctions', async t => {
  const rootFixture = fixture(t);
  const alias = path.join(rootFixture.root, 'package-alias');
  if (!directoryLink(t, rootFixture.packageRoot, alias)) return;
  rootFixture.profile.game.toolbox.root = alias;
  await assert.rejects(createToolboxGameProvider(rootFixture.profile), {code:'SYMLINK_PATH_REFUSED'});
  assert.deepEqual(rootFixture.events(), []);

  const entryFixture = fixture(t);
  const linked = path.join(entryFixture.packageRoot, 'linked-entry');
  const entryTarget = path.join(entryFixture.root, 'entry-target');
  fs.mkdirSync(entryTarget);
  fs.writeFileSync(path.join(entryTarget, 'game-session.mjs'), runtimeSource, 'utf8');
  if (!directoryLink(t, entryTarget, linked)) return;
  entryFixture.profile.game.toolbox.module = 'linked-entry/game-session.mjs';
  entryFixture.profile.game.toolbox.sha256['linked-entry/game-session.mjs'] =
    entryFixture.profile.game.toolbox.sha256['game-session.mjs'];
  await assert.rejects(createToolboxGameProvider(entryFixture.profile), {code:'SYMLINK_PATH_REFUSED'});
  assert.deepEqual(entryFixture.events(), []);
});

test('caller configuration, module, actor and environment overrides fail before config load or dispatch', async t => {
  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  for (const [key, value] of Object.entries({
    config: {owner:'intruder'},
    configFile: f.configFile,
    module: 'other.mjs',
    actor: 'different-agent',
    env: {FAKE:'1'},
    root: f.root,
  })) {
    await assert.rejects(provider.execute('input', {agentId:AGENT, action:'move', [key]:value}),
      {code:'GAME_ARGUMENTS_INVALID'});
  }
  assert.throws(() => provider.parse('input', [
    '--agent-id', AGENT, '--action', 'move', '--config', f.configFile,
  ]), {code:'GAME_ARGUMENTS_INVALID'});
  assert.deepEqual(f.events().filter(event => ['load','execute'].includes(event.event)), []);
});
