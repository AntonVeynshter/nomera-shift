import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeUsageRole } from '../src/usage-role.mjs';
import { adaptUsageRecords } from '../src/usage-adapters.mjs';
import { validateUsageProfile, importUsage, readUsage } from '../src/usage-ledger.mjs';
import { summarizeUsage, validateUsageFilters } from '../src/usage-report.mjs';
import { runCLI } from '../src/cli.mjs';

const ROLE = 'Café-Statistics';
const OTHER_ROLE = 'Screenwriter';
const actor = '166ec0a8-c083-4694-9a0a-1b114ac431de';
const sha = value => createHash('sha256').update(value).digest('hex');
const receipt = id => ({ id, model: 'fixture-model', created_at: 1796551200,
  usage: { input_tokens: 100, output_tokens: 20,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 } },
  output: [{ text: 'SYNTHETIC_RAW_TEXT_DO_NOT_RETAIN' }] });
function fixture(t, roles = [ROLE, OTHER_ROLE]) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-role-')));
  fs.mkdirSync(path.join(root, '.nomera-shift')); fs.mkdirSync(path.join(root, 'data'));
  const config = { schemaVersion: 1, projectId: 'usage-role-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['absent-artifacts'], policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: roles.map((role, i) => ({
      id: 'source-' + i, adapter: 'openai-api', path: 'data/source-' + i + '.json', scopeId: 'fixture-account',
      context: { role, agentId: 'agent-fixture', taskId: 'task-' + i, phase: 'development' },
    })) } };
  const save = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(config));
  save();
  for (const [i] of roles.entries()) fs.writeFileSync(path.join(root, 'data', 'source-' + i + '.json'), JSON.stringify(receipt('resp-' + i)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = { ...config, root, privateRoot: path.join(root, '.nomera-shift') };
  let helperCalls = 0;
  const cli = async args => {
    const result = await runCLI(['usage', ...args, '--project', root], {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: actor },
      openStore: () => { helperCalls++; throw new Error('Usage role operations must not open the task helper.'); },
    });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    assert.ok(!result.output.includes('SYNTHETIC_RAW_TEXT_DO_NOT_RETAIN'));
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { root, config, profile, save, cli, helperCalls: () => helperCalls };
}

test('usage roles preserve the exact native Unicode domain and JS length boundary', () => {
  for (const role of [ROLE, OTHER_ROLE, 'Dev/QA', 'é', 'e\u0301', 'QA lead', 'qa\nreview',
    '\u0000unknown', '=role', 'a'.repeat(200), '😀'.repeat(100)]) {
    assert.equal(normalizeUsageRole(role), role);
    assert.doesNotThrow(() => validateUsageFilters({ role }));
  }
  assert.notEqual(normalizeUsageRole('é'), normalizeUsageRole('e\u0301'));
  for (const role of [undefined, null, '', ' ', ' qa', 'qa ', '\tqa', 'qa\n', '\u00a0qa',
    'a'.repeat(201), '😀'.repeat(101), 1, {}, ['qa']]) assert.equal(normalizeUsageRole(role), null);
  for (const role of ['', ' qa', 'a'.repeat(201), null])
    assert.throws(() => validateUsageFilters({ role }), error => error.code === 'USAGE_ROLE_INVALID');
  assert.throws(() => validateUsageFilters({ agentId: 'bad\nid' }), error => error.code === 'USAGE_FILTER_INVALID');
});

test('direct adapters retain a valid supplied role and diagnose invalid roles instead of silently dropping them', () => {
  const source = { adapter: 'openai-api', projectId: 'fixture-project', scopeId: 'fixture-account' };
  const result = adaptUsageRecords([receipt('direct-role')], { ...source, context: { role: ROLE, agentId: 'Agent-Ø' } });
  assert.equal(result.events[0].role, ROLE);
  assert.equal(result.events[0].agentId, null, 'non-role IDs keep their ASCII domain');
  assert.ok(!result.coverage.reasons.includes('ROLE_INVALID'));
  for (const role of ['', ' bad', 'x'.repeat(201)]) {
    const bad = adaptUsageRecords([receipt('invalid-role')], { ...source, context: { role } });
    assert.equal(bad.events[0].role, null);
    assert.ok(bad.coverage.reasons.includes('ROLE_INVALID'));
  }
  const absent = adaptUsageRecords([receipt('missing-role')], source);
  assert.equal(absent.events[0].role, null);
  assert.ok(!absent.coverage.reasons.includes('ROLE_INVALID'));
});

test('profile import, persisted reads and exact role filters preserve Unicode without changing other identity rules', t => {
  const f = fixture(t);
  assert.equal(validateUsageProfile(f.profile, { required: true }).sources[0].context.role, ROLE);
  assert.equal(importUsage(f.profile, { sourceId: 'source-0' }).inserted, 1);
  assert.equal(importUsage(f.profile, { sourceId: 'source-1' }).inserted, 1);
  assert.equal(importUsage(f.profile, { sourceId: 'source-0' }).status, 'unchanged');
  const role = readUsage(f.profile, { role: ROLE });
  assert.equal(role.records.length, 1);
  assert.equal(role.records[0].role, ROLE);
  assert.equal(role.records[0].metrics.inputTokens.value, '100');
  assert.equal(readUsage(f.profile, { role: OTHER_ROLE }).records[0].taskId, 'task-1');
  assert.equal(readUsage(f.profile, { role: ROLE.toLowerCase() }).records.length, 0);
  assert.throws(() => readUsage(f.profile, { role: ' role' }), error => error.code === 'USAGE_ROLE_INVALID');
  assert.throws(() => readUsage(f.profile, { agentId: 'Agent-Ø' }), error => error.code === 'USAGE_EVENT_INVALID');
  const summary = summarizeUsage(readUsage(f.profile), { filters: { role: ROLE }, groupBy: 'role' });
  assert.equal(summary.groups[0].key, ROLE);
  assert.equal(summary.totals.inputTokens.measured, '100');
  assert.ok(!JSON.stringify(summary).includes('SYNTHETIC_RAW_TEXT_DO_NOT_RETAIN'));
});

test('invalid configured or injected event roles fail before persistence with a dedicated bounded diagnostic', t => {
  const f = fixture(t, [' invalid']);
  assert.throws(() => validateUsageProfile(f.profile), error => error.code === 'USAGE_ROLE_INVALID');
  assert.throws(() => importUsage(f.profile), error => error.code === 'USAGE_ROLE_INVALID');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'usage')), false);
  f.config.usage.sources[0].context.role = ROLE;
  const adapted = adaptUsageRecords([receipt('injected')], {
    adapter: 'openai-api', projectId: f.profile.projectId, scopeId: 'fixture-account', context: { role: ROLE },
  });
  adapted.events[0].role = ' invalid';
  const parse = text => ({ ...adapted, consumedBytes: Buffer.byteLength(text) });
  assert.throws(() => importUsage(f.profile, { sourceId: 'source-0' }, { parse }), error => error.code === 'USAGE_ROLE_INVALID');
  assert.equal(readUsage(f.profile).records.length, 0);
});

test('native control-containing role IDs stay distinct from unknown attribution when grouped', t => {
  const f = fixture(t, ['\u0000unknown', null, 'qa\nreview']);
  for (const source of f.config.usage.sources) importUsage(f.profile, { sourceId: source.id });
  const result = summarizeUsage(readUsage(f.profile), { groupBy: 'role' });
  assert.equal(result.groups.length, 3);
  assert.ok(result.groups.some(group => group.key === null && group.records === 1));
  assert.ok(result.groups.some(group => group.key === '\u0000unknown' && group.records === 1));
  const filtered = summarizeUsage(readUsage(f.profile, { role: 'qa\nreview' }), { filters: { role: 'qa\nreview' }, groupBy: 'role' });
  assert.equal(filtered.groups[0].key, 'qa\nreview');
  assert.equal(filtered.records, 1);
});

test('CLI role filters and JSON/CSV export preserve Unicode attribution end to end without a helper', async t => {
  const f = fixture(t);
  assert.equal((await f.cli(['import', '--source', 'source-0'])).inserted, 1);
  assert.equal((await f.cli(['import', '--source', 'source-1'])).inserted, 1);
  const summary = await f.cli(['summary', '--role', ROLE, '--group-by', 'role']);
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.records, 1);
  assert.equal(summary.metrics.inputTokens.measured, '100');
  for (const format of ['json', 'csv']) {
    const exported = await f.cli(['export', '--role', ROLE, '--group-by', 'role', '--format', format]);
    assert.equal(exported.exitCode, 0);
    const file = path.resolve(f.root, exported.export), text = fs.readFileSync(file, 'utf8');
    assert.equal(sha(text), exported.sha256);
    assert.equal(Buffer.byteLength(text), exported.bytes);
    assert.ok(text.includes(ROLE));
    assert.ok(!text.includes(OTHER_ROLE));
    if (format === 'json') assert.equal(JSON.parse(text).groups[0].key, ROLE);
    else assert.ok(text.includes('"' + ROLE + '"'));
  }
  const denied = await f.cli(['summary', '--role', ' role']);
  assert.equal(denied.error.code, 'USAGE_ROLE_INVALID');
  assert.equal(f.helperCalls(), 0);
});

async function deadline(promise, milliseconds = 10000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Local MCP role fixture timed out')), milliseconds);
  })]); } finally { clearTimeout(timer); }
}

test('local MCP role query preserves Unicode, remains read-only and returns a bounded invalid-role diagnostic', { timeout: 20000 }, async t => {
  const f = fixture(t);
  for (const source of f.config.usage.sources) importUsage(f.profile, { sourceId: source.id });
  const database = path.join(f.root, '.nomera-shift', 'usage', 'ledger.sqlite'), before = sha(fs.readFileSync(database));
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const env = { NOMERA_SHIFT_BEADS_HELPER: f.config.storage.helperPath, TEMP: f.root, TMP: f.root };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) if (process.env[key] !== undefined) env[key] = process.env[key];
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url)), '--project', f.root],
    cwd: f.root, env, stderr: 'pipe' });
  const client = new Client({ name: 'usage-role-fixture', version: '1' },
    { capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } } });
  try {
    await deadline(client.connect(transport));
    const query = await deadline(client.callTool({ name: 'shift_usage_summary', arguments: { filters: { role: ROLE }, groupBy: 'role' } }));
    assert.ok(Buffer.byteLength(JSON.stringify(query)) <= 2048);
    const result = JSON.parse(query.content[0].text);
    assert.equal(result.ok, true);
    assert.equal(result.records, 1);
    assert.equal(result.metrics.inputTokens.measured, '100');
    const invalid = await deadline(client.callTool({ name: 'shift_usage_summary', arguments: { filters: { role: ' role' } } }));
    assert.equal(JSON.parse(invalid.content[0].text).error.code, 'USAGE_ROLE_INVALID');
    assert.ok(Buffer.byteLength(JSON.stringify(invalid)) <= 2048);
  } finally { await deadline(client.close()); }
  assert.equal(sha(fs.readFileSync(database)), before);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
});
