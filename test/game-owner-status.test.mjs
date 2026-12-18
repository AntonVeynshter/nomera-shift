import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createToolboxGameProvider } from '../src/game-toolbox.mjs';
import { runGameCommand } from '../src/game.mjs';
import { runCLI } from '../src/cli.mjs';

const UID = 'abcd1234-1234-4123-8123-123456789abc';
const actor = { sessionUuid: UID, name: 'Observer attribution only' };
const hash = value => createHash('sha256').update(value).digest('hex');
const prelude = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const log = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'calls.jsonl');",
  "const trace = value => fs.appendFileSync(log, JSON.stringify(value) + '\\n');",
].join('\n');

const runtimeSource = prelude + '\n' + [
  'export function executeGame(command, args) {',
  "  trace({event:'native-execute', command, args});",
  "  throw Object.assign(new Error('Native fixture execution is forbidden.'), {code:'UNEXPECTED_NATIVE_EXECUTION'});",
  '}',
].join('\n');
const configSource = prelude + '\n' + [
  'export function loadMachine(file) {',
  "  trace({event:'load-config', file, argumentCount:arguments.length});",
  "  return JSON.parse(fs.readFileSync(file, 'utf8'));",
  '}',
].join('\n');
const activitySource = prelude + '\n' + [
  'const renderings = new WeakMap();',
  'export async function inspectMachineActivity(config, options) {',
  "  trace({event:'inspect', argumentCount:arguments.length, config, options});",
  "  if(config.inspectError) throw Object.assign(new Error('PRIVATE_INSPECTION_ERROR'), {code:config.inspectError});",
  '  renderings.set(config.result, {text:config.text, error:config.renderError});',
  '  return config.result;',
  '}',
  'export function activityText(result) {',
  "  trace({event:'render', argumentCount:arguments.length, result});",
  '  const rendering = renderings.get(result);',
  "  if(!rendering) throw new Error('The renderer did not receive the original inspection.');",
  "  if(rendering.error) throw Object.assign(new Error('PRIVATE_RENDER_ERROR'), {code:rendering.error});",
  '  return rendering.text;',
  '}',
].join('\n');

function argsSource(conflicting = false) {
  const definitions = [{ command: 'game-status', description: 'Fixture status',
    properties: {}, required: [], writes: false }];
  if (conflicting) definitions.push({ command: 'game-owner-status', description: 'Conflicting upstream route',
    properties: {}, required: [], writes: false });
  return prelude + '\n' + [
    'export const GAME_TOOLS = ' + JSON.stringify(definitions) + ';',
    'export function parseGameArgs(command) {',
    "  trace({event:'native-parse', command});",
    "  throw new Error('Owner status must not use the game argument parser.');",
    '}',
    'export function validateGameArgs(command, args) {',
    "  trace({event:'native-validate', command, args});",
    "  throw new Error('Owner status must not use the game argument validator.');",
    '}',
  ].join('\n');
}

// Four synthetic source entries only. No Toolbox source, process inventory,
// native session, owner file, history or machine configuration is imported.
function fixture(t, options = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-owner-status-')));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(packageRoot);
  const configFile = path.join(root, 'fixture-machine.json');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  let config = {
    projectRoot: root, marker: 'first configuration',
    result: { state: 'unknown', reason: 'process_birth_unavailable', ownerId: null, pid: 73 },
    text: 'machine_state=unknown owner=unattributed basis=process_birth_unavailable pid=73\n',
    ...(options.config || {}),
  };
  const sources = {
    'game-session.mjs': runtimeSource,
    'game-session-args.mjs': argsSource(options.conflicting),
    'machine-config.mjs': configSource,
    'machine-activity.mjs': options.activitySource ?? activitySource,
  };
  for (const [file, body] of Object.entries(sources)) fs.writeFileSync(path.join(packageRoot, file), body);
  const profile = {
    schemaVersion: 1, projectId: 'owner-status-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { adapter: 'toolbox', operations: options.enabled === false ? [] : ['owner-status'],
      toolbox: { root: packageRoot, configFile,
        ...(options.configured === false ? {} : { activityModule: 'machine-activity.mjs' }),
        sha256: Object.fromEntries(Object.entries(sources).map(([file, body]) => [file, hash(body)])) } },
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  fs.writeFileSync(configFile, JSON.stringify(config));
  const events = () => {
    const file = path.join(root, 'calls.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  const calls = event => events().filter(row => row.event === event);
  const noNativeOrTasks = () => {
    for (const event of ['native-execute', 'native-parse', 'native-validate']) assert.equal(calls(event).length, 0, event);
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
    assert.equal(fs.existsSync(path.join(root, 'absent-helper.exe')), false);
  };
  t.after(() => {
    try { noNativeOrTasks(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return {
    root, profile, configFile, calls, events, save, noNativeOrTasks,
    get config() { return structuredClone(config); },
    replaceConfig(next) {
      const file = path.join(root, 'fixture-machine-next.json');
      fs.writeFileSync(file, JSON.stringify(next), { flag: 'wx' });
      fs.renameSync(file, configFile);
      config = structuredClone(next);
    },
    cli(extra = []) { return runCLI(['game', 'owner-status', '--project', root, ...extra], { env: {} }); },
  };
}
function bounded(result) {
  assert.ok(Buffer.byteLength(result.output) <= 2048, 'whole CLI reply must fit 2048 UTF-8 bytes');
  return JSON.parse(result.output);
}
function rejectedBeforeDispatch(code) {
  return error => {
    assert.equal(error.code, code);
    assert.equal(error.details.providerCalled, false);
    assert.equal(error.details.retryOperation, false);
    return true;
  };
}
function noCollection(f) {
  assert.equal(f.calls('load-config').length, 0);
  assert.equal(f.calls('inspect').length, 0);
  assert.equal(f.calls('render').length, 0);
  f.noNativeOrTasks();
}
function assertInspection(f, count, configurations) {
  assert.equal(f.calls('load-config').length, count);
  assert.deepEqual(f.calls('load-config').map(row => [row.file, row.argumentCount]),
    Array.from({ length: count }, () => [f.configFile, 1]));
  const calls = f.calls('inspect');
  assert.equal(calls.length, count);
  assert.deepEqual(calls.map(row => row.config), configurations);
  for (const row of calls) {
    assert.equal(row.argumentCount, 2);
    assert.deepEqual(row.options, { readOnly: true }, 'actor and platform are not forwarded');
  }
  f.noNativeOrTasks();
}

test('owner status: API and CLI call the existing read-only inspection once and preserve opaque observations', async t => {
  const cases = [
    { state: 'unknown', reason: 'process_birth_unavailable', ownerId: null, pid: 73,
      futureEvidence: { available: false, value: null } },
    { state: 'free', reason: 'no_live_game_or_build', ownerId: null },
    { state: 'abandoned', reason: 'launch_and_control_windows_expired', ownerId: null,
      pids: [91], processes: [{ pid: 91, birth: 'Native:Opaque/Birth#A' }], journal: 'unavailable' },
  ];
  for (const result of cases) {
    const text = 'original activity text: ' + result.state + '\n';
    const f = fixture(t, { config: { result, text } });
    const api = await runGameCommand(f.root, 'owner-status', {}, result.state === 'unknown' ? { actor } : {});
    assert.equal(api.exitCode, 0);
    assert.equal(api.value.ok, true);
    assert.equal(api.value.operation, 'owner-status');
    assert.equal(api.value.text, text);
    assert.deepEqual(api.value.result, result);
    assert.deepEqual(api.content, []);
    assertInspection(f, 1, [f.config]);

    const cli = await f.cli(['--agent-id', UID.toUpperCase(), '--agent', actor.name]);
    assert.equal(cli.exitCode, 0, cli.output);
    const value = bounded(cli);
    assert.equal(value.text, text);
    assert.deepEqual(value.result, result);
    assertInspection(f, 2, [f.config, f.config]);
    assert.deepEqual(f.calls('render').map(row => [row.argumentCount, row.result]), [[1, result], [1, result]]);

    const catalogue = await runGameCommand(f.root, 'capabilities', { operation: 'owner-status' });
    const definition = catalogue.value.definitions;
    assert.equal(definition.command, 'run-owner');
    assert.equal(definition.writes, false);
    assert.deepEqual(definition.inputSchema, { type: 'object', properties: {}, required: [], additionalProperties: false });
    assert.deepEqual(catalogue.value.enabledOperations, ['owner-status']);
    assertInspection(f, 2, [f.config, f.config]);
  }
});

test('owner status: missing authority, package contract and nonempty arguments refuse before configuration or collection', async t => {
  const refusals = [
    { options: { configured: false }, code: 'GAME_TOOLBOX_OPERATION_UNSUPPORTED' },
    { options: { enabled: false }, code: 'GAME_OPERATION_NOT_ALLOWED' },
    { alter: f => { delete f.profile.game.toolbox.sha256['machine-activity.mjs']; }, code: 'GAME_TOOLBOX_PROFILE_INVALID' },
    { alter: f => { f.profile.game.toolbox.sha256['machine-activity.mjs'] = '0'.repeat(64); }, code: 'GAME_TOOLBOX_SHA256_MISMATCH' },
    { options: { activitySource: 'export async function inspectMachineActivity(){ return {}; }\n' },
      code: 'GAME_TOOLBOX_CONTRACT_INVALID' },
    { options: { activitySource: "export function activityText(){ return ''; }\n" },
      code: 'GAME_TOOLBOX_CONTRACT_INVALID' },
    { options: { conflicting: true }, code: 'GAME_TOOLBOX_CONTRACT_INVALID' },
  ];
  for (const item of refusals) {
    const f = fixture(t, item.options);
    if (item.alter) { item.alter(f); f.save(); }
    await assert.rejects(runGameCommand(f.root, 'owner-status'), rejectedBeforeDispatch(item.code));
    noCollection(f);
  }

  const f = fixture(t);
  for (const input of [{ readOnly: false }, { pid: 91 }, { agentId: UID }]) {
    await assert.rejects(runGameCommand(f.root, 'owner-status', input), rejectedBeforeDispatch('GAME_ARGUMENTS_INVALID'));
  }
  for (const extra of [['--read-only', 'false'], ['--owner', 'someone'], ['--config', f.configFile], ['unexpected']]) {
    const cli = await f.cli(extra);
    assert.equal(cli.exitCode, 1);
    const value = bounded(cli);
    assert.equal(value.error.code, 'GAME_ARGUMENTS_INVALID');
    assert.equal(value.providerCalled, false);
    assert.equal(value.retryOperation, false);
  }
  noCollection(f);
});

test('owner status: current configuration reloads and typed inspection/render failures are not retried', async t => {
  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  noCollection(f);
  const firstConfig = f.config;
  const first = await provider.execute('owner-status', {});
  assert.equal(first.code, 0);
  assert.deepEqual(first.structuredContent, firstConfig.result);
  const next = { ...f.config, marker: 'second configuration',
    result: { state: 'busy', reason: 'live_build', ownerId: UID.toUpperCase(), pid: 901, unknownMetric: null },
    text: 'original second text; source owner case retained\n' };
  f.replaceConfig(next);
  const second = await provider.execute('owner-status', {});
  assert.equal(second.text, next.text);
  assert.deepEqual(second.structuredContent, next.result);
  assertInspection(f, 2, [firstConfig, next]);
  assert.equal(f.calls('render').length, 2);

  for (const stage of ['inspect', 'render']) for (const route of ['api', 'cli']) {
    const code = stage === 'inspect' ? 'CONTROL_ACTIVITY_COVERAGE_INCOMPLETE' : 'ACTIVITY_RENDER_UNAVAILABLE';
    const broken = fixture(t, { config: { [stage + 'Error']: code } });
    if (route === 'api') {
      await assert.rejects(runGameCommand(broken.root, 'owner-status', {}, { actor }), error => {
        assert.equal(error.code, code);
        assert.equal(error.details.providerCalled, true);
        assert.equal(error.details.operationOutcome, 'unavailable');
        assert.equal(error.details.retryOperation, false);
        assert.doesNotMatch(error.message, /PRIVATE_/);
        return true;
      });
    } else {
      const cli = await broken.cli();
      assert.equal(cli.exitCode, 1);
      const value = bounded(cli);
      assert.equal(value.error.code, code);
      assert.equal(value.providerCalled, true);
      assert.equal(value.operationOutcome, 'unavailable');
      assert.equal(value.retryOperation, false);
      assert.doesNotMatch(cli.output, /PRIVATE_/);
    }
    assertInspection(broken, 1, [broken.config]);
    assert.equal(broken.calls('render').length, stage === 'inspect' ? 0 : 1);
  }

  for (const item of [
    { config: { result: [] }, renders: 0 },
    { config: { text: { invalid: 'not text' } }, renders: 1 },
  ]) {
    const invalid = fixture(t, { config: item.config });
    await assert.rejects(runGameCommand(invalid.root, 'owner-status'), error => {
      assert.equal(error.code, 'GAME_TOOLBOX_RESPONSE_INVALID');
      assert.equal(error.details.providerCalled, true);
      assert.equal(error.details.retryOperation, false);
      return true;
    });
    assertInspection(invalid, 1, [invalid.config]);
    assert.equal(invalid.calls('render').length, item.renders);
  }
});

test('owner status: large diagnostics retain whole short text and recover through bounded details without helpers', async t => {
  const result = {
    state: 'unknown', reason: 'source29_launcher_identity_unverified', ownerId: null,
    source29IdentityCheck: 'fixture-identity-unverified',
    source29IdentityDiagnostics: { failureCount: 19, futureOpaqueDiagnostic: 'Ø🧭'.repeat(650) },
    source29LauncherEvidence: { failedRowCountCapped: 19, failedRowsTruncated: false,
      rowSummaries: Array.from({ length: 4 }, () => ({ commandState: 'unparseable', pidPresent: true, ppidPresent: true })),
      rowSummariesTruncated: true },
  };
  // Deliberately opaque synthetic extra diagnostics exercise result retention;
  // this fixture does not establish a new Source29 schema or native observation.
  const text = 'machine_state=unknown owner=unattributed basis=source29_launcher_identity_unverified\n' +
    'Fixture only; source identity remains unverified.\n';
  const f = fixture(t, { config: { result, text } });
  const cli = await f.cli();
  assert.equal(cli.exitCode, 0, cli.output);
  const brief = bounded(cli);
  assert.equal(brief.shortened, true);
  assert.equal(brief.text, text, 'the complete bounded source summary stays inline');
  assert.match(brief.detail, /^details:[a-f0-9-]{36}$/);
  assertInspection(f, 1, [f.config]);
  assert.equal(f.calls('render').length, 1);

  const chunks = [];
  let offset = 0, pages = 0;
  while (offset !== null) {
    assert.ok(++pages <= 40, 'details must make bounded progress');
    const page = await runCLI(['game', 'details', brief.detail, '--project', f.root, '--offset', String(offset)], { env: {} });
    assert.equal(page.exitCode, 0, page.output);
    const value = bounded(page);
    assert.equal(value.offset, offset);
    chunks.push(value.chunk);
    assert.ok(value.nextOffset === null || value.nextOffset > offset);
    offset = value.nextOffset;
  }
  const full = JSON.parse(chunks.join(''));
  assert.equal(full.operation, 'owner-status');
  assert.equal(full.text, text);
  assert.deepEqual(full.result, result);
  const help = await runCLI(['game', 'help'], { cwd: f.root, env: {} });
  assert.equal(help.exitCode, 0, help.output);
  assert.ok(bounded(help).operations.includes('owner-status'));
  assertInspection(f, 1, [f.config]);
  assert.equal(f.calls('render').length, 1);
});
