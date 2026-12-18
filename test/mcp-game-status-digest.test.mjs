import test from 'node:test';
import assert from 'node:assert/strict';
import { createGameMcpAdapter, GAME_MCP_OPERATIONS } from '../src/mcp-game-adapter.mjs';

// Pure adapter fixtures: no filesystem, SDK, provider, child process or task store.
const ACTOR = Object.freeze({
  sessionUuid: 'a1234567-b89c-4def-8123-a4567890bcde',
  name: 'Status digest fixture',
});
const PROFILE = Object.freeze({
  root: 'inert-status-project',
  privateRoot: 'inert-status-project-private',
  projectId: 'status-digest-fixture',
});
const DIGEST = '0123456789abcdef'.repeat(4);

function harness() {
  const calls = [];
  const effects = { detailFactories: 0, detailReads: 0, errorClassifications: 0 };
  const adapter = createGameMcpAdapter({
    actor: ACTOR,
    serverInfo: { name: 'status-digest-fixture', version: '1.0.0' },
    async runGameCommand(profile, operation, input, options) {
      calls.push({ profile, operation, input, options });
      return { value: { ok: true, kind: 'inert-status-result', input }, exitCode: 0 };
    },
    detailWriter() {
      effects.detailFactories++;
      throw new Error('Unexpected detail write');
    },
    readDetailPage() {
      effects.detailReads++;
      throw new Error('Unexpected detail read');
    },
    isGameError() {
      effects.errorClassifications++;
      return false;
    },
  });
  return { adapter, calls, effects };
}

function valueOf(result) {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}

function noOtherEffects(fixture) {
  assert.deepEqual(fixture.effects, {
    detailFactories: 0, detailReads: 0, errorClassifications: 0,
  });
}

test('status snapshot digest reaches the inert Game API unchanged at zero and later offsets', async () => {
  const fixture = harness();
  for (const sha256 of [DIGEST, DIGEST.toUpperCase()]) {
    for (const offset of [0, 8]) {
      const input = Object.freeze({ view: 'sessions', offset, limit: 8, sha256 });
      const request = Object.freeze({ operation: 'status', input });
      const result = await fixture.adapter.execute(PROFILE, request, fixture.calls.length + 1);
      assert.equal(result.isError, undefined);
      assert.deepEqual(valueOf(result), { ok: true, kind: 'inert-status-result', input });
      const call = fixture.calls.at(-1);
      assert.equal(call.operation, 'status');
      assert.deepEqual(call.input, input);
      assert.notStrictEqual(call.input, input);
      assert.equal(call.input.sha256, sha256);
      assert.equal(call.input.offset, offset);
      assert.deepEqual(call.profile, PROFILE);
      assert.notStrictEqual(call.profile, PROFILE);
      assert.equal(Object.isFrozen(call.profile), true);
      assert.deepEqual(call.options, { actor: ACTOR });
      assert.notStrictEqual(call.options.actor, ACTOR);
      assert.equal(Object.isFrozen(call.options.actor), true);
      assert.equal(request.input, input);
    }
  }
  assert.equal(fixture.calls.length, 4);
  noOtherEffects(fixture);
});

test('only an own scalar 64-hex status digest crosses the authority boundary', async () => {
  const fixture = harness();
  let requestId = 10;
  let refusals = 0;
  async function refused(request, code = 'MCP_GAME_INPUT_INVALID', profile = PROFILE) {
    const result = await fixture.adapter.execute(profile, request, requestId++);
    assert.equal(result.isError, true);
    const value = valueOf(result);
    assert.equal(value.ok, false);
    assert.equal(value.error.code, code);
    assert.equal(value.error.details.providerCalled, false);
    assert.equal(value.error.details.retryOperation, false);
    assert.equal(fixture.calls.length, 0);
    refusals++;
  }
  const malformed = [
    '', DIGEST.slice(1), DIGEST + '0', 'g'.repeat(64),
    ' ' + DIGEST, DIGEST + ' ', DIGEST + '\n', DIGEST + '\r\n',
    null, 64, true, {}, [], [DIGEST], new String(DIGEST),
  ];
  for (const sha256 of malformed) {
    await refused({ operation: 'status', input: { view: 'sessions', offset: 8, sha256 } });
  }

  // Reads other than status and every mutation retain the generic SHA ban.
  const otherOperations = GAME_MCP_OPERATIONS.filter(operation => operation !== 'status');
  assert.equal(otherOperations.length, 17);
  for (const operation of otherOperations) {
    await refused({ operation, input: { sha256: DIGEST } });
  }

  const authorityKeys = [
    'actor', 'project', 'projectPath', 'projectRoot', 'root', 'module', 'modulePath',
    'config', 'configuration', 'env', 'environment', 'provider', 'policy',
    'operationContext', 'signal',
  ];
  for (const key of authorityKeys) {
    await refused({ operation: 'status', input: { sha256: DIGEST, [key]: true } });
  }

  let getterCalls = 0;
  const accessorInput = { view: 'sessions', offset: 8 };
  Object.defineProperty(accessorInput, 'sha256', {
    enumerable: true,
    get() { getterCalls++; return DIGEST; },
  });
  await refused({ operation: 'status', input: accessorInput });
  assert.equal(getterCalls, 0);
  const hiddenInput = { view: 'sessions', offset: 8 };
  Object.defineProperty(hiddenInput, 'sha256', { value: DIGEST });
  await refused({ operation: 'status', input: hiddenInput });
  await refused({
    operation: 'status',
    input: Object.assign(Object.create({ sha256: DIGEST }), { view: 'sessions', offset: 8 }),
  });

  // The exception must not skip the remaining request, project or actor fences.
  await refused({ operation: 'status', input: { sha256: DIGEST }, config: {} });
  await refused({ operation: 'status', input: { sha256: DIGEST } },
    'MCP_GAME_INPUT_INVALID', { ...PROFILE, kind: 'source-only' });
  await refused({
    operation: 'status',
    input: { sha256: DIGEST, agentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
  }, 'MCP_GAME_ACTOR_MISMATCH');

  assert.equal(refusals, 53);
  assert.equal(fixture.calls.length, 0);
  noOtherEffects(fixture);
});
