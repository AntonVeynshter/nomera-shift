import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createToolboxGameProvider } from '../src/game-toolbox.mjs';
import { runGameCommand } from '../src/game.mjs';
import { runCLI } from '../src/cli.mjs';

const requireFixture = createRequire(import.meta.url);
const digest = value => createHash('sha256').update(value).digest('hex');
const coreEntries = ['game-session.mjs', 'game-session-args.mjs', 'machine-config.mjs'];
const esmPrelude = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const log = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'calls.jsonl');",
  "const trace = value => fs.appendFileSync(log, JSON.stringify(value) + '\\n');",
].join('\n');
const runtimeSource = esmPrelude + '\n' + [
  'export function executeGame(command, args) {',
  "  trace({event:'native-execute', command, args});",
  "  throw Object.assign(new Error('Native fixture execution is forbidden for comparison.'), {code:'UNEXPECTED_NATIVE_EXECUTION'});",
  '}',
].join('\n');
const argumentsSource = [
  "export const GAME_TOOLS=[{command:'game-status',description:'fixture status',properties:{},required:[],writes:false}];",
  "export function parseGameArgs(command) { if(command!=='game-status') throw new Error('Compare must not use the game parser.'); return {}; }",
  "export function validateGameArgs(command, args) { if(command!=='game-status') throw new Error('Compare must not use the game validator.'); return args; }",
].join('\n');
const configurationSource = esmPrelude + '\n' + [
  'export function loadMachine(file) {',
  "  trace({event:'load-config', file});",
  "  return JSON.parse(fs.readFileSync(file, 'utf8'));",
  '}',
].join('\n');
function comparisonSource(version = 'first') {
  return [
    "const fs=require('node:fs'),path=require('node:path');",
    "const trace=value=>fs.appendFileSync(path.join(__dirname,'..','calls.jsonl'),JSON.stringify(value)+'\\n');",
    'const version=' + JSON.stringify(version) + ';',
    "trace({event:'compare-import',version});",
    'exports.execute=function(left,right,config){',
    "  trace({event:'compare-execute',version,left,right,config});",
    '  if(config.error){',
    "    const error=new Error(config.error.message ?? 'PRIVATE_COMPARE_ERROR');",
    "    if(Object.hasOwn(config.error,'code')) error.code=config.error.code;",
    '    throw error;',
    '  }',
    '  return config.result;',
    '};',
    'exports.render=function(result){',
    "  trace({event:'compare-render',version,result});",
    '  return result.renderText;',
    '};',
  ].join('\n');
}

function fixture(t, options = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-run-compare-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const configFile = path.join(root, 'machine.json');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const result = {
    kind: 'stored-run-comparison', conditions: 'NOT_COMPARABLE', accepted: false,
    leftRun: { id: 'left-17', build: null }, rightRun: { id: 'right-18', build: null },
    metrics: { fpsDelta: null, memoryDelta: 0 },
    renderText: 'original comparison text\r\nconditions unknown; native acceptance unverified\n',
  };
  let configuration = { revision: 'first-config', runCompare: { approvedScope: 'fixture-only' },
    result, ...(options.config ?? {}) };
  const profile = {
    schemaVersion: 1, projectId: 'game-run-compare-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: {},
    game: { adapter: 'toolbox', operations: ['compare'], toolbox: { root: '', configFile, sha256: {} } },
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  function installPackage(name, version = 'first', compareBody = comparisonSource(version)) {
    const packageRoot = path.join(root, name);
    fs.mkdirSync(packageRoot);
    const sources = {
      'game-session.mjs': runtimeSource,
      'game-session-args.mjs': argumentsSource,
      'machine-config.mjs': configurationSource,
      ...(options.includeCompare === false ? {} : { 'run-compare.cjs': compareBody }),
    };
    for (const [file, body] of Object.entries(sources)) fs.writeFileSync(path.join(packageRoot, file), body);
    profile.game.toolbox.root = packageRoot;
    profile.game.toolbox.sha256 = Object.fromEntries(Object.entries(sources).map(([file, body]) => [file, digest(body)]));
    if (options.includeCompare !== false) profile.game.toolbox.compareModule = 'run-compare.cjs';
    save();
    return packageRoot;
  }
  installPackage('package-first', 'first', options.compareSource ?? comparisonSource());
  fs.writeFileSync(configFile, JSON.stringify(configuration));
  const events = () => {
    const file = path.join(root, 'calls.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  const calls = event => events().filter(value => value.event === event);
  const replaceConfig = value => {
    const staged = path.join(root, 'machine-next.json');
    fs.writeFileSync(staged, JSON.stringify(value), { flag: 'wx' });
    fs.renameSync(staged, configFile);
    configuration = structuredClone(value);
  };
  const noNativeOrTasks = () => {
    assert.equal(calls('native-execute').length, 0);
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
  };
  const left = path.join(root, 'saved', 'left run.json');
  const right = path.join(root, 'saved', 'right run.json');
  return {
    root, configFile, profileFile, profile, result, left, right, save, events, calls,
    get config() { return structuredClone(configuration); },
    get compareFile() { return path.join(profile.game.toolbox.root, 'run-compare.cjs'); },
    replaceConfig, installPackage, noNativeOrTasks,
    cli(extra = []) {
      return runCLI(['game', 'compare', '--project', root, '--left', left, '--right', 'last', ...extra], { env: {} });
    },
  };
}
function boundedJSON(result) {
  assert.ok(Buffer.byteLength(result.output) <= 2048, 'CLI output must fit the UTF-8 byte limit');
  return JSON.parse(result.output);
}

test('comparison delegates exact operands and current configuration, preserves the source result and requires no actor', async t => {
  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  assert.equal(f.calls('load-config').length, 0, 'provider construction does not load machine state');
  const initialConfig = f.config;
  const first = await provider.execute('compare', { left: f.left, right: 'last' });
  assert.equal(first.code, 0);
  assert.equal(first.text, f.result.renderText);
  assert.deepEqual(first.structuredContent, f.result);
  const updated = { revision: 'second-config', runCompare: { approvedScope: 'different-fixture-scope' },
    result: { ...f.result, renderText: 'second original render\n', extra: { retained: true } } };
  f.replaceConfig(updated);
  const second = await provider.execute('compare', provider.parse('compare', ['--right', f.right, '--left', 'last']));
  assert.deepEqual(second.structuredContent, updated.result);
  assert.equal(second.text, updated.result.renderText);
  const api = await runGameCommand(f.root, 'compare', { left: f.left, right: f.right });
  assert.equal(api.exitCode, 0);
  assert.equal(api.value.comparisonOnly, true);
  assert.equal(api.value.ok, true, 'code zero reports a completed comparison');
  assert.equal(api.value.result.accepted, false, 'the source acceptance qualifier remains unchanged');
  assert.deepEqual(api.value.result, updated.result);
  const calls = f.calls('compare-execute');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(call => [call.left, call.right]), [[f.left, 'last'], ['last', f.right], [f.left, f.right]]);
  assert.deepEqual(calls.map(call => call.config), [initialConfig, updated, updated]);
  assert.equal(f.calls('load-config').length, 3);
  assert.equal(f.calls('compare-render').length, 3);
  assert.equal(fs.existsSync(f.left), false, 'the bridge does not pre-open the supplied run path');
  f.noNativeOrTasks();
});

test('the optional comparison module requires its own approved pin and contract, while all three original entries remain required', async t => {
  const absent = fixture(t, { includeCompare: false });
  await assert.rejects(runGameCommand(absent.root, 'compare', { left: 'last', right: 'last' }),
    { code: 'GAME_TOOLBOX_OPERATION_UNSUPPORTED' });
  assert.equal(absent.calls('compare-execute').length, 0);
  absent.noNativeOrTasks();
  const cases = [
    { code: 'GAME_TOOLBOX_PROFILE_INVALID', alter: f => { delete f.profile.game.toolbox.sha256['run-compare.cjs']; } },
    { code: 'GAME_TOOLBOX_SHA256_MISMATCH', alter: f => { f.profile.game.toolbox.sha256['run-compare.cjs'] = '0'.repeat(64); } },
    ...coreEntries.map(entry => ({ code: 'GAME_TOOLBOX_PROFILE_INVALID',
      alter: f => { delete f.profile.game.toolbox.sha256[entry]; } })),
    ...['../run-compare.cjs', 'run-compare.js'].map(module => ({ code: 'GAME_TOOLBOX_PROFILE_INVALID',
      alter: f => { f.profile.game.toolbox.compareModule = module; } })),
  ];
  for (const item of cases) {
    const f = fixture(t);
    item.alter(f); f.save();
    await assert.rejects(createToolboxGameProvider(f.profile), { code: item.code });
    assert.equal(f.calls('compare-execute').length, 0);
    f.noNativeOrTasks();
  }
  for (const compareSource of [
    'exports.execute=()=>({});',
    "exports.render=()=>'';",
  ]) {
    const f = fixture(t, { compareSource });
    await assert.rejects(createToolboxGameProvider(f.profile), { code: 'GAME_TOOLBOX_CONTRACT_INVALID' });
    assert.equal(f.calls('compare-execute').length, 0);
    f.noNativeOrTasks();
  }
});

test('an explicit plain runCompare scope is required on every call before comparison executes', async t => {
  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  await provider.execute('compare', { left: 'last', right: f.right });
  for (const runCompare of [undefined, null, [], 'fixture-only']) {
    f.replaceConfig({ result: f.result, ...(runCompare === undefined ? {} : { runCompare }) });
    await assert.rejects(provider.execute('compare', { left: f.left, right: 'last' }),
      { code: 'RUN_COMPARE_NOT_CONFIGURED' });
  }
  assert.equal(f.calls('compare-execute').length, 1, 'revoked or malformed scope does not reuse an old configuration');
  assert.equal(f.calls('load-config').length, 5);
  f.noNativeOrTasks();
});

test('input, overrides, aliases and duplicate CLI options are refused without comparison or native dispatch', async t => {
  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  const invalid = [
    {}, { left: 'last' }, { left: 'last', right: 'last', config: {} },
    { left: 'last', right: 'last', agentId: '11111111-1111-4111-8111-111111111111' },
    { left: 'last', right: 'last', root: f.root },
    ...['', ' ', 'relative.json', '@project/run.json', 'LAST', 'file:///tmp/run.json',
      f.root + path.sep + '..' + path.sep + 'outside.json', f.left + '\n', f.left + '\0',
      '//server/share/run.json', f.root + path.sep + 'a'.repeat(2049), f.root + path.sep + '€'.repeat(1400)]
      .map(left => ({ left, right: 'last' })),
    { left: 'last', right: 7 },
    ...(process.platform === 'win32' ? [{ left: '\\drive-relative\\run.json', right: 'last' }] : []),
  ];
  for (const args of invalid) {
    assert.throws(() => provider.validate('compare', args), { code: 'GAME_ARGUMENTS_INVALID' });
    await assert.rejects(provider.execute('compare', args), { code: 'GAME_ARGUMENTS_INVALID' });
  }
  for (const argv of [
    ['--left', 'last', '--left', f.right],
    ['--left', 'last'], ['--left', 'last', '--right', f.right, '--config-file', f.configFile],
    ['--left', 'last', '--right', '@work/result.json'],
  ]) assert.throws(() => provider.parse('compare', argv), { code: 'GAME_ARGUMENTS_INVALID' });
  for (const extra of [['--left', 'last'], ['--right', f.right]]) {
    const cli = await f.cli(extra);
    assert.equal(cli.exitCode, 1);
    assert.equal(boundedJSON(cli).error.code, 'ARGUMENT_INVALID', 'the outer CLI rejects repeated options');
  }
  for (const extra of [['--config', f.configFile], ['--module', 'run-compare.cjs'], ['--root', f.root]]) {
    const cli = await f.cli(extra);
    assert.equal(cli.exitCode, 1);
    assert.equal(boundedJSON(cli).error.code, 'GAME_ARGUMENTS_INVALID');
  }
  const alias = await runCLI(['game', 'compare', '--project', f.root, '--left', '@work/run.json', '--right', 'last'], { env: {} });
  assert.equal(alias.exitCode, 1);
  assert.equal(boundedJSON(alias).error.code, 'GAME_ARGUMENTS_INVALID');
  assert.equal(f.calls('compare-execute').length, 0);
  assert.equal(f.calls('load-config').length, 0);
  f.noNativeOrTasks();
});

test('only explicit safe error codes survive; bare error text is private and no comparison is retried', async t => {
  for (const [error, expected] of [
    [{ code: 'PATH_DENIED', message: 'PRIVATE_COMPARE_ERROR' }, 'PATH_DENIED'],
    [{ message: 'PATH_DENIED' }, 'GAME_PROVIDER_FAILED'],
    [{ message: 'PRIVATE_UPPERCASE_SCOPE_SECRET' }, 'GAME_PROVIDER_FAILED'],
    [{ code: 'PRIVATE\nINVALID', message: 'PRIVATE_COMPARE_ERROR' }, 'GAME_PROVIDER_FAILED'],
  ]) {
    const f = fixture(t, { config: { error } });
    const cli = await f.cli();
    assert.equal(cli.exitCode, 1);
    const value = boundedJSON(cli);
    assert.equal(value.error.code, expected);
    assert.equal(value.providerCalled, true);
    assert.equal(value.retryOperation, false);
    assert.equal(value.operationOutcome, 'unavailable');
    assert.equal(cli.output.includes('PRIVATE'), false);
    if (!Object.hasOwn(error, 'code')) assert.equal(cli.output.includes(error.message), false);
    assert.equal(f.calls('compare-execute').length, 1);
    assert.equal(f.calls('compare-render').length, 0);
    f.noNativeOrTasks();
  }
});

test('CJS cache provenance refuses a new hash at the same path or an unknown preload, and permits a new immutable package path', async t => {
  const f = fixture(t);
  await runGameCommand(f.root, 'compare', { left: 'last', right: f.right });
  const replacement = comparisonSource('second');
  fs.writeFileSync(f.compareFile, replacement);
  f.profile.game.toolbox.sha256['run-compare.cjs'] = digest(replacement); f.save();
  await assert.rejects(runGameCommand(f.root, 'compare', { left: 'last', right: f.right }),
    { code: 'GAME_TOOLBOX_VERSION_CHANGED' });
  assert.deepEqual(f.calls('compare-execute').map(call => call.version), ['first']);
  assert.deepEqual(f.calls('compare-import').map(call => call.version), ['first']);
  f.installPackage('package-second', 'second');
  const next = await runGameCommand(f.root, 'compare', { left: f.left, right: 'last' });
  assert.deepEqual(next.value.result, f.result);
  assert.deepEqual(f.calls('compare-execute').map(call => call.version), ['first', 'second']);
  assert.deepEqual(f.calls('compare-import').map(call => call.version), ['first', 'second']);
  f.noNativeOrTasks();

  const preloaded = fixture(t);
  requireFixture(preloaded.compareFile);
  await assert.rejects(runGameCommand(preloaded.root, 'compare', { left: 'last', right: 'last' }),
    { code: 'GAME_TOOLBOX_VERSION_CHANGED' });
  assert.equal(preloaded.calls('compare-execute').length, 0);
  preloaded.noNativeOrTasks();
});

test('help and comparison capabilities work without an actor, task helper, configuration load or native call', async t => {
  const help = await runCLI(['game', 'help'], { cwd: os.tmpdir(), env: {} });
  assert.equal(help.exitCode, 0, help.output);
  const helpValue = boundedJSON(help);
  assert.ok(helpValue.operations.includes('compare'));
  assert.match(help.output, /compare/);

  const f = fixture(t);
  const capability = await runGameCommand(f.root, 'capabilities', { operation: 'compare' });
  assert.equal(capability.exitCode, 0);
  assert.deepEqual(capability.value.enabledOperations, ['compare']);
  const definition = capability.value.definitions;
  assert.equal(definition.operation, 'compare');
  assert.equal(definition.command, 'run-compare');
  assert.equal(definition.writes, false);
  assert.deepEqual(definition.inputSchema.required, ['left', 'right']);
  assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(), ['left', 'right']);
  assert.equal(definition.inputSchema.additionalProperties, false);
  const cli = await runCLI(['game', 'capabilities', '--operation', 'compare', '--project', f.root], { env: {} });
  assert.equal(cli.exitCode, 0, cli.output);
  assert.equal(boundedJSON(cli).definitions.writes, false);
  assert.equal(f.calls('load-config').length, 0);
  assert.equal(f.calls('compare-execute').length, 0);
  f.noNativeOrTasks();
});

test('CLI retains comparison-only qualifiers and complete source text through bounded detail pages without Beads', async t => {
  const f = fixture(t);
  const short = await f.cli();
  assert.equal(short.exitCode, 0, short.output);
  const shortValue = boundedJSON(short);
  assert.equal(shortValue.comparisonOnly, true);
  assert.equal(shortValue.text, f.result.renderText);
  assert.deepEqual(shortValue.result, f.result);
  const longResult = { ...f.result,
    renderText: 'Ø'.repeat(5000) + '\nSOURCE CONDITIONS UNKNOWN; NATIVE ACCEPTANCE UNVERIFIED\n',
    payload: 'Ð'.repeat(4000) };
  f.replaceConfig({ ...f.config, result: longResult });
  const cli = await f.cli();
  assert.equal(cli.exitCode, 0, cli.output);
  const summary = boundedJSON(cli);
  assert.equal(summary.comparisonOnly, true);
  assert.equal(summary.shortened, true);
  assert.equal(summary.conditions, longResult.conditions);
  assert.match(summary.detail, /^details:[a-f0-9-]{36}$/);
  assert.deepEqual(summary.text, { detailRef: summary.detail, jsonPointer: '/text' });
  const chunks = [];
  let offset = 0;
  let pages = 0;
  while (offset !== null) {
    assert.ok(++pages <= 100, 'detail continuation must make bounded progress');
    const page = await runCLI(['game', 'details', summary.detail, '--project', f.root, '--offset', String(offset)], { env: {} });
    assert.equal(page.exitCode, 0, page.output);
    const value = boundedJSON(page);
    assert.equal(value.offset, offset);
    chunks.push(value.chunk);
    assert.ok(value.nextOffset === null || value.nextOffset > offset);
    offset = value.nextOffset;
  }
  const restored = JSON.parse(chunks.join(''));
  assert.equal(restored.comparisonOnly, true);
  assert.equal(restored.text, longResult.renderText);
  assert.deepEqual(restored.result, longResult);
  assert.equal(f.calls('compare-execute').length, 2, 'detail reads do not compare again');
  assert.equal(f.calls('compare-render').length, 2);
  f.noNativeOrTasks();
});


test('comparison overflow retains its qualifier and complete conditions and text references after one dispatch', async t => {
  const f = fixture(t);
  const conditions = 'UNVERIFIED '.repeat(150); // 1650 ASCII bytes.
  const renderText = 'SOURCE RESULTS REMAIN UNVERIFIED. '.repeat(200);
  const result = { ...f.result, conditions, renderText };
  // These conditions filled the old brief before it reserved the long text's
  // pointer. Adding that pointer overflowed and dropped comparisonOnly entirely.
  f.replaceConfig({ ...f.config, result });

  const cli = await f.cli();
  assert.equal(cli.exitCode, 0, cli.output);
  const summary = boundedJSON(cli);
  assert.equal(summary.shortened, true);
  assert.equal(summary.comparisonOnly, true);
  assert.match(summary.detail, /^details:[a-f0-9-]{36}$/);
  for (const [key, fullValue, jsonPointer] of [
    ['conditions', conditions, '/result/conditions'],
    ['text', renderText, '/text'],
  ]) {
    if (typeof summary[key] === 'string') assert.equal(summary[key], fullValue, 'inline values must be complete');
    else assert.deepEqual(summary[key], { detailRef: summary.detail, jsonPointer });
  }

  const file = path.join(f.root, '.nomera-shift', 'details', summary.detail.slice('details:'.length) + '.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.comparisonOnly, true);
  assert.equal(saved.text, renderText);
  assert.deepEqual(saved.result, result);
  assert.equal(f.calls('compare-execute').length, 1);
  assert.equal(f.calls('compare-render').length, 1);
  assert.equal(f.calls('load-config').length, 1);
  f.noNativeOrTasks();
});
