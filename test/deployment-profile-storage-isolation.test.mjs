import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { loadProject } from '../src/profile-composition.mjs';

const actions = ['list', 'show', 'verify', 'compare'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

function snapshot(root) {
  const rows = [];
  function walk(relative = '') {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      const ref = relative ? relative + '/' + name : name;
      const file = path.join(root, ref), stat = fs.lstatSync(file);
      if (stat.isDirectory()) { rows.push([ref, 'directory']); walk(ref); }
      else {
        assert.equal(stat.isFile(), true, ref);
        const bytes = fs.readFileSync(file);
        rows.push([ref, bytes.length, sha(bytes)]);
      }
    }
  }
  walk();
  return rows;
}

function fixture(t, parentKind) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-deployment-storage-')));
  t.after(() => { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const name of ['.nomera-shift', 'installed', 'source']) fs.mkdirSync(path.join(root, name));
  if (parentKind === 'file') fs.writeFileSync(path.join(root, '.nomera-shift', 'db'), 'retain this parent marker');
  const member = Buffer.from('pinned deployment bytes \u00e9 ◆\n');
  for (const dir of ['installed', 'source']) fs.writeFileSync(path.join(root, dir, 'member.bin'), member);
  const manifest = JSON.stringify({
    files: [{ path: 'member.bin', bytes: member.length, sha256: sha(member) }],
    release: 'deployment-storage-fixture',
  });
  fs.writeFileSync(path.join(root, 'manifest.json'), manifest);
  const profile = {
    schemaVersion: 1, projectId: 'deployment-storage-isolation', artifactRoots: ['.'],
    storage: { adapter: 'sqlite', file: 'db/tasks.sqlite', helperPath: path.join(root, 'absent-helper') },
    deployments: { game: { root: 'installed', sourceRoot: 'source',
      manifest: { path: 'manifest.json', sha256: sha(manifest), versions: { game: '/release' } } } },
  };
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profileBytes = JSON.stringify(profile);
  fs.writeFileSync(profileFile, profileBytes);
  const before = snapshot(root);
  return {
    root, profile, profileFile, profileBytes, manifest, member,
    unchanged() { assert.deepEqual(snapshot(root), before); },
  };
}

async function observeSelectedDeployment(f, invoke) {
  try {
    for (const action of actions) {
      const value = await invoke(action);
      assert.equal(value.ok, true, JSON.stringify(value));
      assert.equal(value.projectId, f.profile.projectId);
      assert.equal(value.runtimeObserved, false);
      if (action === 'list') {
        assert.deepEqual(value.items, ['game']);
        assert.equal(value.configurationOnly, true);
      } else {
        assert.equal(value.manifestSha256, sha(f.manifest));
        assert.equal(value.files, 1);
        assert.equal(value.bytes, f.member.length);
        assert.deepEqual(value.declaredVersions, { game: 'deployment-storage-fixture' });
        assert.equal(value.filesVerified, action !== 'show');
        if (action !== 'show') {
          assert.equal(value.installed.matched, 1);
          assert.equal(value.installed.matchesManifest, true);
        }
        if (action === 'compare') assert.equal(value.source.matched, 1);
      }
      f.unchanged();
    }

    // An unrelated task path must not hide a real, complete negative observation.
    const installed = path.join(f.root, 'installed', 'member.bin');
    fs.writeFileSync(installed, Buffer.from('different installed content'));
    try {
      const value = await invoke('compare');
      assert.equal(value.ok, false);
      assert.equal(value.status, 'manifest-mismatch');
      assert.equal(value.installed.mismatched, 1);
      assert.equal(value.installed.matchesManifest, false);
      assert.equal(value.installed.firstMismatch.reason, 'content-mismatch');
      assert.equal(value.source.matched, 1);
      assert.equal(value.filesVerified, true);
    } finally { fs.writeFileSync(installed, f.member); }
    f.unchanged();

    // The native manifest admission remains pinned even though task storage is unused.
    const manifestFile = path.join(f.root, 'manifest.json');
    fs.writeFileSync(manifestFile, f.manifest + ' ');
    try {
      const value = await invoke('show');
      assert.equal(value.ok, false);
      assert.equal(value.error?.code, 'DEPLOYMENT_MANIFEST_MISMATCH', JSON.stringify(value));
    } finally { fs.writeFileSync(manifestFile, f.manifest); }
  } finally { f.unchanged(); }
}

for (const parentKind of ['missing', 'file']) {
  test('CLI deployment observations ignore an unrelated ' + parentKind + ' task parent', async t => {
    const f = fixture(t, parentKind);
    let storeCalls = 0;
    await observeSelectedDeployment(f, async action => {
      const response = await runCLI(['deployment', action, ...(action === 'list' ? [] : ['game']),
        '--project', f.root], { cwd: f.root, env: {},
        openStore() { storeCalls++; assert.fail('Native deployment observations must not open the task Store.'); } });
      assert.ok(response.output.endsWith('\n'));
      assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
      const value = JSON.parse(response.output);
      assert.equal(response.exitCode, value.ok === false ? 1 : 0);
      assert.equal(storeCalls, 0);
      return value;
    });
  });

  for (const era of ['legacy', 'modern']) {
    test('MCP deployment observations ignore an unrelated ' + parentKind + ' task parent: ' + era,
      { timeout: 15000 }, async t => {
        const f = fixture(t, parentKind);
        const server = createReadOnlyServer({ projectPath: f.root, env: {} });
        const [wire, serverWire] = InMemoryTransport.createLinkedPair();
        const frames = [], send = serverWire.send.bind(serverWire);
        serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
        const client = new Client({ name: 'deployment-storage-isolation-test', version: '1' }, {
          capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
        });
        const serving = await serveStdio(() => server, { transport: serverWire });
        try {
          await client.connect(wire);
          assert.equal(client.getProtocolEra(), era);
          await observeSelectedDeployment(f, async action => {
            const start = frames.length;
            await client.callTool({ name: 'shift_deployments',
              arguments: { view: action, ...(action === 'list' ? {} : { deploymentId: 'game' }) } });
            const frame = frames.slice(start).findLast(value => value.result?.content);
            assert.ok(frame?.result?.content, JSON.stringify(frames.slice(start)));
            const result = { content: frame.result.content, ...(frame.result.isError ? { isError: true } : {}) };
            assert.ok(encodedBytes(frame) <= 2048, JSON.stringify(frame));
            assert.ok(encodedBytes(result) <= 1792);
            const value = JSON.parse(result.content[0].text);
            assert.equal(result.isError === true, value.ok === false);
            return value;
          });
        } finally {
          try { await client.close(); }
          finally { try { await serving.close(); }
            finally { try { await wire.close(); } finally { await serverWire.close(); } } }
        }
      });
  }
}

test('task, role and provider delivery admission retain physical task-path refusals', t => {
  for (const parentKind of ['missing', 'file']) {
    const f = fixture(t, parentKind);
    for (const capability of ['task', 'roles', 'delivery']) {
      assert.throws(() => loadProject(f.root, { capability, resolveArtifactRoots: false }),
        { code: parentKind === 'missing' ? 'ENOENT' : 'PATH_NOT_DIRECTORY' }, capability);
      f.unchanged();
    }
  }
});

test('deployment admission retains structural, lexical and source-only profile refusals', t => {
  const f = fixture(t, 'missing');
  try {
    for (const file of ['../outside.sqlite', '.', path.join(f.root, 'outside.sqlite'), 5, '']) {
      fs.writeFileSync(f.profileFile, JSON.stringify({ ...f.profile, storage: { adapter: 'sqlite', file } }));
      const before = snapshot(f.root);
      assert.throws(() => loadProject(f.root, { capability: 'deployment', resolveArtifactRoots: false }),
        { code: 'STORAGE_PATH_INVALID' });
      assert.deepEqual(snapshot(f.root), before);
    }
    const { storage, ...withoutStorage } = f.profile;
    fs.writeFileSync(f.profileFile, JSON.stringify(withoutStorage));
    const missingStorage = snapshot(f.root);
    assert.throws(() => loadProject(f.root, { capability: 'deployment', resolveArtifactRoots: false }),
      { code: 'STORAGE_ADAPTER_UNSUPPORTED' });
    assert.deepEqual(snapshot(f.root), missingStorage);

    fs.writeFileSync(f.profileFile, JSON.stringify({ schemaVersion: 1, kind: 'source-only',
      projectId: f.profile.projectId }));
    const sourceOnly = snapshot(f.root);
    assert.throws(() => loadProject(f.root, { capability: 'deployment', resolveArtifactRoots: false }),
      { code: 'SOURCE_ONLY_OPERATION_REFUSED' });
    assert.deepEqual(snapshot(f.root), sourceOnly);
  } finally {
    fs.writeFileSync(f.profileFile, f.profileBytes);
    f.unchanged();
  }
});
