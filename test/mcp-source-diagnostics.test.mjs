import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceRefusalDetails } from '../src/source-policy.mjs';
import { readSourcePage } from '../src/source-read.mjs';
import { findSourcePage } from '../src/source-find.mjs';
import { listSourcePage } from '../src/source-list.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const mcpBin = path.join(repo, 'bin', 'nomera-shift-mcp.mjs');
const marker = 'PRIVATE_SOURCE_DIAGNOSTIC_MUST_NOT_ESCAPE_8421';
const digest = value => createHash('sha256').update(value).digest('hex');
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');

// Deliberately independent contract expectations; do not import the implementation's enum arrays.
const permittedPairs = [
  ['SOURCE_READ_PATH_DENIED', 'reason', 'private-metadata'],
  ['SOURCE_READ_PATH_DENIED', 'reason', 'credential-filename'],
  ['SOURCE_READ_PATH_DENIED', 'reason', 'configured-deny'],
  ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'pem-private-key'],
  ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'github-token'],
  ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'openai-token'],
  ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'anthropic-token'],
  ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'slack-token'],
  ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'aws-access-key-id'],
];

function noEcho(value, forbidden) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const item of forbidden) {
    for (const spelling of new Set([item, item.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth++) {
        assert.ok(!text.includes(encoded), 'Private fixture data was echoed');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}

test('the nine finite code and tag pairs produce fresh one-field diagnostic objects', () => {
  for (const [code, field, tag] of permittedPairs) {
    const input = Object.freeze({ [field]: tag, rawPath: marker, rawValue: { secret: marker } });
    const first = sourceRefusalDetails(code, input);
    const second = sourceRefusalDetails(code, input);
    assert.deepEqual(first, { [field]: tag });
    assert.deepEqual(second, { [field]: tag });
    assert.deepEqual(Object.keys(first), [field]);
    assert.equal(Object.getPrototypeOf(first), Object.prototype);
    assert.notEqual(first, input);
    assert.notEqual(first, second);
    first[field] = 'caller-changed-copy';
    assert.equal(second[field], tag);
    assert.equal(input[field], tag);
    noEcho(second, [marker]);
  }
});

test('wrong, missing, mispaired and non-string source metadata is omitted without coercion', () => {
  let conversions = 0;
  const poisonValue = { toString() { conversions++; throw new Error(marker); } };
  for (const [code, field, tag] of [
    ['SOURCE_READ_PATH_DENIED', 'reason', 'configured-deny'],
    ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'github-token'],
  ]) {
    for (const value of [undefined, null, false, 0, 1, [], {}, poisonValue, new String(tag), Symbol(marker),
      marker, tag.toUpperCase(), tag + ' ', ' ' + tag]) {
      assert.equal(sourceRefusalDetails(code, { [field]: value }), undefined);
    }
    for (const details of [undefined, null, false, 0, 2n, marker, Symbol(marker), {}, []]) {
      assert.equal(sourceRefusalDetails(code, details), undefined);
    }
    const array = [];
    array[field] = tag;
    const callable = () => {};
    callable[field] = tag;
    assert.equal(sourceRefusalDetails(code, array), undefined);
    assert.equal(sourceRefusalDetails(code, callable), undefined);
  }
  for (const [code, details] of [
    ['SOURCE_READ_PATH_DENIED', { rule: 'github-token' }],
    ['SOURCE_READ_CREDENTIAL_CONTENT', { reason: 'configured-deny' }],
    ['SOURCE_READ_PATH_DENIED', { reason: 'pem-private-key' }],
    ['SOURCE_READ_CREDENTIAL_CONTENT', { rule: 'private-metadata' }],
    ['SOURCE_LIST_PATH_DENIED', { reason: 'configured-deny' }],
    ['SOURCE_READ_NOT_FOUND', { reason: 'private-metadata', rule: 'github-token' }],
  ]) assert.equal(sourceRefusalDetails(code, details), undefined);
  assert.equal(conversions, 0);
});

test('only own data descriptors count and unrelated getters or prototypes are not observed', () => {
  let getterCalls = 0;
  for (const [code, field, tag] of [
    ['SOURCE_READ_PATH_DENIED', 'reason', 'private-metadata'],
    ['SOURCE_READ_CREDENTIAL_CONTENT', 'rule', 'pem-private-key'],
  ]) {
    assert.equal(sourceRefusalDetails(code, Object.create({ [field]: tag })), undefined);
    const inherited = Object.create(Object.defineProperty({}, field, {
      get() { getterCalls++; throw new Error(marker); },
    }));
    assert.equal(sourceRefusalDetails(code, inherited), undefined);
    const accessor = Object.defineProperty({}, field, {
      get() { getterCalls++; return tag; }, enumerable: true,
    });
    assert.equal(sourceRefusalDetails(code, accessor), undefined);
    const setterOnly = Object.defineProperty({}, field, { set(_value) { getterCalls++; } });
    assert.equal(sourceRefusalDetails(code, setterOnly), undefined);
    const own = Object.create(inherited);
    Object.defineProperty(own, field, { value: tag, enumerable: false });
    Object.defineProperty(own, 'raw', { get() { getterCalls++; throw new Error(marker); }, enumerable: true });
    assert.deepEqual(sourceRefusalDetails(code, own), { [field]: tag });
    const nullPrototype = Object.create(null);
    nullPrototype[field] = tag;
    assert.deepEqual(sourceRefusalDetails(code, nullPrototype), { [field]: tag });
  }
  assert.equal(getterCalls, 0);
});

test('unknown codes inspect nothing and proxy or descriptor faults are safely omitted', () => {
  let inspected = 0;
  const faulting = new Proxy({}, {
    get() { inspected++; throw new Error(marker); },
    ownKeys() { inspected++; throw new Error(marker); },
    getOwnPropertyDescriptor() { inspected++; throw new Error(marker); },
  });
  const nonStringCode = { toString() { throw new Error(marker); } };
  for (const code of [undefined, null, 0, Symbol(marker), nonStringCode, new String('SOURCE_READ_PATH_DENIED'),
    'SOURCE_READ_PATH_DENIED ', 'source_read_path_denied', 'SOURCE_LIST_PATH_DENIED', 'MCP_INTERNAL_ERROR']) {
    assert.equal(sourceRefusalDetails(code, faulting), undefined);
  }
  assert.equal(inspected, 0);
  assert.equal(sourceRefusalDetails('SOURCE_READ_PATH_DENIED', faulting), undefined);
  assert.equal(inspected, 1);
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(sourceRefusalDetails('SOURCE_READ_CREDENTIAL_CONTENT', revoked.proxy), undefined);
  let unrelatedReads = 0;
  const safeDescriptorOnly = new Proxy({ reason: 'configured-deny', raw: marker }, {
    get() { unrelatedReads++; throw new Error(marker); },
    ownKeys() { unrelatedReads++; throw new Error(marker); },
  });
  assert.deepEqual(sourceRefusalDetails('SOURCE_READ_PATH_DENIED', safeDescriptorOnly), { reason: 'configured-deny' });
  assert.equal(unrelatedReads, 0);
});

function fixture(t) {
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'shift-source-diagnostics-')));
  const root = path.join(outer, 'project');
  const cleanups = [];
  t.after(async () => {
    try { for (const close of cleanups.reverse()) await close(); }
    finally { fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
  });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = {
    schemaVersion: 1, projectId: 'source-diagnostics-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    sourceRead: { roots: ['src'], deniedPaths: ['src/hidden.mjs'] }, artifactRoots: ['absent-artifacts'],
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'missing-helper.exe'), helperSha256: '0'.repeat(64) },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  };
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  const { root: _root, privateRoot: _privateRoot, ...configuration } = profile;
  write('.nomera-shift/profile.json', JSON.stringify(configuration, null, 2) + '\n');
  return { outer, root, profile, write, cleanups };
}

function tree(root) {
  const result = [];
  const walk = (directory, prefix = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix ? prefix + '/' + name : name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) { result.push(relative + '/'); walk(file, relative); }
      else result.push(relative + ':' + digest(fs.readFileSync(file)));
    }
  };
  walk(root);
  return result;
}

function cleanEnv(f) {
  const env = { TEMP: f.outer, TMP: f.outer, TMPDIR: f.outer, NOMERA_SHIFT_BEADS_HELPER: f.profile.storage.helperPath };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

test('the real source-policy helper imports and works with SDK resolution absent', t => {
  const f = fixture(t);
  const copy = path.join(f.outer, 'source-only');
  fs.mkdirSync(copy);
  const copied = {};
  for (const name of ['source-policy.mjs', 'execution-context.mjs', 'errors.mjs']) {
    const source = path.join(repo, 'src', name);
    fs.copyFileSync(source, path.join(copy, name));
    copied[name] = digest(fs.readFileSync(source));
  }
  const probe = path.join(copy, 'probe.mjs');
  fs.writeFileSync(probe, [
    "import assert from 'node:assert/strict';",
    "import { sourceRefusalDetails } from './source-policy.mjs';",
    'let absentCode;',
    "try { import.meta.resolve('@modelcontextprotocol/server'); } catch (error) { absentCode = error.code; }",
    "assert.equal(absentCode, 'ERR_MODULE_NOT_FOUND');",
    "const details = sourceRefusalDetails('SOURCE_READ_PATH_DENIED', { reason: 'configured-deny', raw: 'must-not-copy' });",
    "assert.deepEqual(details, { reason: 'configured-deny' });",
    "process.stdout.write(JSON.stringify({ok:true,node:process.version,sdkResolution:absentCode,details})+'\\n');",
  ].join('\n') + '\n');
  const before = tree(f.outer);
  const result = childProcess.spawnSync(process.execPath, [probe], {
    cwd: copy, env: cleanEnv(f), encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const observed = JSON.parse(result.stdout);
  assert.deepEqual(observed, {
    ok: true, node: process.version, sdkResolution: 'ERR_MODULE_NOT_FOUND', details: { reason: 'configured-deny' },
  });
  assert.deepEqual(tree(f.outer), before);
  t.diagnostic('SOURCE_DIAGNOSTICS_NO_SDK ' + JSON.stringify({ ...observed, copiedSourceSha256: copied }));
});

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('SDK diagnostics fixture operation timed out')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(t, f, era) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const guard = path.join(f.outer, 'helper-guard.mjs');
  const guardLog = path.join(f.outer, 'forbidden-helper.jsonl');
  fs.writeFileSync(guard, [
    "import fs from 'node:fs'; import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const output = ' + JSON.stringify(guardLog) + ';',
    "for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])",
    "  cp[name] = function() { fs.appendFileSync(output,name+'\\n'); throw new Error('Forbidden helper attempt'); };",
    'syncBuiltinESMExports();',
  ].join('\n') + '\n');
  const incoming = [], errors = [], observations = [];
  let stderr = '';
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', pathToFileURL(guard).href, mcpBin, '--project', f.root],
    cwd: f.outer, env: cleanEnv(f), stderr: 'pipe',
  });
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        incoming.push(structuredClone(message)); return value?.(message, ...rest);
      };
      else if (property === 'onerror') target.onerror = error => { errors.push(error); return value?.(error); };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'shift-source-diagnostics-fixture', version: '1.0.0' }, options);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await deadline(client.close()); } };
  f.cleanups.push(close);
  const pending = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try { await deadline(pending); }
  catch (error) {
    t.diagnostic('SOURCE_DIAGNOSTICS_CONNECT_FAILURE ' + JSON.stringify({ era, code: error.code ?? null, stderr }));
    throw error;
  }
  assert.equal(client.getProtocolEra(), era);
  const call = async (name, args) => {
    const start = incoming.length;
    const normalized = await deadline(client.callTool({ name, arguments: args }));
    const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
    assert.ok(frame, 'No actual SDK result was observed');
    const result = frame.result;
    assert.equal(result.content.length, 1);
    assert.deepEqual(Object.keys(result.content[0]).sort(), ['text', 'type']);
    assert.equal(result.content[0].type, 'text');
    assert.ok(!Object.hasOwn(result, 'structuredContent'));
    const neutral = { content: result.content };
    if (Object.hasOwn(result, 'isError')) neutral.isError = result.isError;
    assert.ok(jsonBytes(neutral) <= 1792);
    assert.ok(jsonBytes(result) <= 2048);
    assert.deepEqual(normalized.content, result.content);
    observations.push({ neutral: jsonBytes(neutral), result: jsonBytes(result) });
    return { payload: JSON.parse(result.content[0].text), result, frame };
  };
  const report = () => {
    assert.equal(stderr, '');
    assert.equal(errors.length, 0);
    assert.ok(!fs.existsSync(guardLog), 'A source diagnostics call attempted a helper process');
    const initialized = incoming.find(message => typeof message.result?.protocolVersion === 'string');
    t.diagnostic('SOURCE_DIAGNOSTICS_WIRE ' + JSON.stringify({
      era: client.getProtocolEra(), legacyProtocolVersion: initialized?.result.protocolVersion ?? null,
      pinnedModernVersion: era === 'modern' ? '2026-07-28' : null,
      verifiedResults: observations.length,
      maximumNeutralResultBytes: Math.max(...observations.map(item => item.neutral)),
      maximumActualResultBytes: Math.max(...observations.map(item => item.result)),
      maximumDecodedIncomingFrameBytes: Math.max(...incoming.map(jsonBytes)),
      frameMeasurement: 'Official transport onmessage before Client normalization, JSON.stringify plus newline; envelopes and IDs separate',
    }));
  };
  return { call, report, close };
}

function assertFiniteError(response, code, details, forbidden) {
  assert.equal(response.result.isError, true);
  assert.deepEqual(Object.keys(response.payload).sort(), ['error', 'ok']);
  assert.equal(response.payload.ok, false);
  assert.deepEqual(Object.keys(response.payload.error).sort(),
    details === undefined ? ['code', 'message'] : ['code', 'details', 'message']);
  assert.equal(response.payload.error.code, code);
  assert.equal(typeof response.payload.error.message, 'string');
  if (details !== undefined) assert.deepEqual(response.payload.error.details, details);
  noEcho(response.frame, forbidden);
}

function expectNative(action, code, details) {
  assert.throws(action, error => {
    assert.equal(error.code, code);
    if (details !== undefined) assert.deepEqual(error.details, details);
    return true;
  });
}

for (const era of ['legacy', 'modern']) {
  test(era + ' real MCP read and find preserve only finite native source tags while list errors stay unchanged',
    { timeout: 60000 }, async t => {
      const f = fixture(t);
      f.write('src/credentials.json', marker);
      f.write('src/hidden.mjs', marker);
      const ordinary = 'const token = { password: false }; // ordinary source\n';
      f.write('src/ordinary.mjs', ordinary);
      const cases = [
        { relative: '.nomera-shift/profile.json', code: 'SOURCE_READ_PATH_DENIED', details: { reason: 'private-metadata' } },
        { relative: 'src/credentials.json', code: 'SOURCE_READ_PATH_DENIED', details: { reason: 'credential-filename' } },
        { relative: 'src/hidden.mjs', code: 'SOURCE_READ_PATH_DENIED', details: { reason: 'configured-deny' } },
      ];
      // All provider values are synthetic shape fixtures, never real credentials.
      const credentialCases = [
        ['pem-private-key', '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(64) + '\n-----END PRIVATE KEY-----'],
        ['github-token', 'ghp_' + 'A'.repeat(36)],
        ['openai-token', 'sk-proj-' + 'A'.repeat(32)],
        ['anthropic-token', 'sk-ant-api03-' + 'A'.repeat(32)],
        ['slack-token', 'xoxb-' + 'A'.repeat(24)],
        ['aws-access-key-id', 'AKIA' + 'A'.repeat(16)],
      ];
      for (const [rule, value] of credentialCases) {
        const relative = 'src/' + rule + '.mjs';
        f.write(relative, marker + ' ordinary first line\n' + ' '.repeat(2048) + value + '\n');
        cases.push({ relative, code: 'SOURCE_READ_CREDENTIAL_CONTENT', details: { rule } });
      }
      const outside = path.join(f.outer, marker + '.mjs');
      fs.writeFileSync(outside, marker);
      const before = tree(f.root);
      const session = await connect(t, f, era);
      const allowed = await session.call('shift_source_read', { path: 'src/ordinary.mjs' });
      assert.equal(allowed.payload.ok, true);
      assert.equal(allowed.payload.chunk, ordinary);
      for (const item of cases) {
        expectNative(() => readSourcePage(f.profile, { path: item.relative }), item.code, item.details);
        expectNative(() => findSourcePage(f.profile, { path: item.relative, literal: 'ordinary' }), item.code, item.details);
        for (const [name, args] of [
          ['shift_source_read', { path: item.relative }],
          ['shift_source_find', { path: item.relative, literal: 'ordinary' }],
        ]) {
          const response = await session.call(name, args);
          assertFiniteError(response, item.code, item.details,
            [marker, f.outer, f.root, item.relative, ...credentialCases.map(([, value]) => value)]);
        }
      }
      expectNative(() => listSourcePage(f.profile, { path: '.nomera-shift' }), 'SOURCE_LIST_PATH_DENIED');
      assertFiniteError(await session.call('shift_source_list', { path: '.nomera-shift' }),
        'SOURCE_LIST_PATH_DENIED', undefined, [marker, f.root, '.nomera-shift']);
      assertFiniteError(await session.call('shift_source_read', { path: outside }),
        'SOURCE_READ_OUTSIDE_ROOTS', undefined, [marker, f.root, outside]);
      assertFiniteError(await session.call('shift_source_read', {
        path: 'src/ordinary.mjs', details: { reason: marker, rawPath: f.root },
      }), 'MCP_INPUT_INVALID', undefined, [marker, f.root]);
      // The current composed server also projects RoleError. Invalid role
      // metadata must keep its fixed error pair and must never reach a helper.
      const profileFile = path.join(f.profile.privateRoot, 'profile.json');
      const profileBytes = fs.readFileSync(profileFile);
      try {
        const configuration = JSON.parse(profileBytes.toString('utf8'));
        configuration.roles = { [marker]: marker };
        fs.writeFileSync(profileFile, JSON.stringify(configuration, null, 2) + '\n');
        const roleError = await session.call('shift_roles_list', {});
        assertFiniteError(roleError, 'INVALID_ROLE_REGISTRY', undefined, [marker, f.outer, f.root]);
        assert.equal(roleError.payload.error.message, 'The project role catalogue is invalid.');
      } finally {
        fs.writeFileSync(profileFile, profileBytes);
      }
      session.report();
      await session.close();
      assert.deepEqual(tree(f.root), before);
      assert.deepEqual(fs.readdirSync(f.profile.privateRoot), ['profile.json']);
      assert.ok(!fs.existsSync(path.join(f.root, 'absent-artifacts')));
    });
}
