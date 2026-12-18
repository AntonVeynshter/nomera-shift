import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { loadProject } from '../src/profile-composition.mjs';
import { createReadOnlyServer, createCallerBoundServer } from '../src/mcp-server.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'command-storage-fixture' };
const SENTINEL = Buffer.from('Unrelated task storage must stay unchanged.\n');

function fixture(t, shape) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-command-storage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift'), directory = path.join(privateRoot, 'db');
  fs.mkdirSync(directory, { recursive: true });
  const input = Buffer.from('Approved command input: Ø\u{1f600}\n');
  const inputFile = path.join(root, 'plan.txt'), commandFile = path.join(root, 'command.json');
  const profileFile = path.join(privateRoot, 'profile.json'), output = path.join(root, 'receipt.json');
  fs.writeFileSync(inputFile, input);
  const command = JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: ['-e', 'throw Error("Preflight must never execute")'], cwd: '.', resourceId: 'fixture-resource',
    inputs: [{ ref: 'plan.txt', bytes: input.length, sha256: sha(input) }],
    artifacts: ['receipt.json'], resultRef: 'receipt.json' });
  fs.writeFileSync(commandFile, command);
  const config = { schemaVersion: 1, projectId: 'command-storage-isolation',
    storage: { adapter: 'sqlite', file: 'db/tasks.sqlite' }, artifactRoots: ['.'], roles: [],
    runner: { adapter: 'local', commands: { 'command.json': sha(command) } } };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(config));
  save();
  const unrelated = path.join(privateRoot, 'unrelated.sqlite');
  fs.writeFileSync(unrelated, SENTINEL);
  const pins = () => [profileFile, commandFile, inputFile].map(file => fs.readFileSync(file));
  const baselinePins = pins();
  let storeCalls = 0, spawns = 0;
  const noStore = () => { storeCalls++; assert.fail('Command checking must not read task storage.'); };
  const spawn = childProcess.spawn, spawnSync = childProcess.spawnSync;
  childProcess.spawn = childProcess.spawnSync = () => { spawns++; assert.fail('Command checking must not launch.'); };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn; childProcess.spawnSync = spawnSync; syncBuiltinESMExports();
  });
  return { root, config, save, input, inputFile, command, commandFile, profileFile, output, directory,
    noStore, pins, baselinePins,
    breakStorage() {
      fs.rmdirSync(directory);
      if (shape === 'intermediate-file') fs.writeFileSync(directory, SENTINEL);
    },
    unchanged() {
      assert.equal(storeCalls, 0); assert.equal(spawns, 0);
      assert.deepEqual(pins(), baselinePins);
      assert.deepEqual(fs.readFileSync(unrelated), SENTINEL);
      if (shape === 'intermediate-file') assert.deepEqual(fs.readFileSync(directory), SENTINEL);
      else assert.equal(fs.existsSync(directory), false);
      assert.deepEqual(fs.readdirSync(privateRoot).sort(), shape === 'intermediate-file'
        ? ['db', 'profile.json', 'unrelated.sqlite'] : ['profile.json', 'unrelated.sqlite']);
      assert.equal(fs.existsSync(output), false);
    },
  };
}

function facts(value) {
  const { startedAt, observedAt, ...rest } = value;
  assert.equal(new Date(startedAt).toISOString(), startedAt);
  assert.equal(new Date(observedAt).toISOString(), observedAt);
  return rest;
}

async function connect(t, f, mode, era) {
  const options = { projectPath: f.root, env: {}, inventoryReader: f.noStore, taskReader: f.noStore };
  const server = mode === 'caller'
    ? createCallerBoundServer({ ...options, actor: ACTOR, taskStore: f.noStore, taskLaunch: f.noStore })
    : createReadOnlyServer(options);
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (message, options) => { frames.push(structuredClone(message)); return send(message, options); };
  const client = new Client({ name: 'command-storage-fixture', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = serveStdio(() => server, { transport: serverWire });
  t.after(async () => {
    try { await client.close(); }
    finally { try { await serving.close(); } finally { await wire.close(); await serverWire.close(); } }
  });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  return async (resourceId = 'fixture-resource') => {
    const result = await client.callTool({ name: 'shift_command_check',
      arguments: { commandRef: 'command.json', resourceId } });
    const frame = frames.findLast(message => message.result?.content);
    assert.ok(frame);
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    return JSON.parse(result.content[0].text);
  };
}

async function exercise(f, call, shape) {
  const before = await call();
  assert.equal(before.ok, true, JSON.stringify(before));
  f.breakStorage();
  const after = await call();
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.deepEqual(facts(after), facts(before));
  assert.equal(after.status, 'files-verified');
  assert.equal(after.inputFiles, 1); assert.equal(after.inputBytes, f.input.length);
  assert.equal(after.commandDigest, sha(f.command));
  for (const field of ['launchAuthorized', 'reservationCreated', 'taskStateChanged', 'filesFrozen', 'nativeCompatibilityChecked'])
    assert.equal(after[field], false);
  f.unchanged();
  for (const capability of ['task', 'roles']) {
    assert.throws(() => loadProject(f.root, { capability }), {
      code: shape === 'missing-directory' ? 'ENOENT' : 'PATH_NOT_DIRECTORY',
    });
  }
  assert.equal((await call('other-resource')).error?.code, 'COMMAND_RESOURCE_MISMATCH');
  fs.appendFileSync(f.commandFile, ' ');
  assert.equal((await call()).error?.code, 'COMMAND_CHANGED');
  fs.writeFileSync(f.commandFile, f.command);
  fs.writeFileSync(f.inputFile, Buffer.alloc(f.input.length, 120));
  assert.equal((await call()).error?.code, 'COMMAND_INPUT_MISMATCH');
  fs.writeFileSync(f.inputFile, f.input);
  fs.writeFileSync(f.output, SENTINEL);
  assert.equal((await call()).error?.code, 'RESULT_PREEXISTS');
  assert.deepEqual(fs.readFileSync(f.output), SENTINEL);
  fs.unlinkSync(f.output);
  delete f.config.runner.commands['command.json']; f.save();
  assert.equal((await call()).error?.code, 'COMMAND_NOT_APPROVED');
  f.config.runner.commands['command.json'] = sha(f.command); f.save();
  f.unchanged();
}

for (const shape of ['missing-directory', 'intermediate-file']) {
  test('CLI command check ignores unrelated nested storage: ' + shape, async t => {
    const f = fixture(t, shape);
    const call = async (resourceId = 'fixture-resource') => {
      const result = await runCLI(['command', 'check', 'command.json', '--resource', resourceId,
        '--project', f.root], { cwd: f.root, env: {}, openStore: f.noStore });
      assert.ok(Buffer.byteLength(result.output) <= 2048);
      const value = JSON.parse(result.output);
      assert.equal(result.exitCode, value.ok ? 0 : 1);
      return value;
    };
    await exercise(f, call, shape);
  });
  for (const mode of ['readonly', 'caller']) for (const era of ['legacy', 'modern']) {
    test('MCP command check ignores unrelated nested storage: ' + shape + ' / ' + mode + ' / ' + era, async t => {
      const f = fixture(t, shape), call = await connect(t, f, mode, era);
      await exercise(f, call, shape);
    });
  }
}
