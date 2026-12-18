import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getDeploymentBinding, showDeployment, verifyDeployment } from '../src/deployment.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const readers = {
  binding: getDeploymentBinding,
  show: showDeployment,
  verify: verifyDeployment,
  compare: (profile, id) => verifyDeployment(profile, id, { compareSource: true }),
};

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-deployment-utf8-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const payload = Buffer.from('Hello, world!');
  for (const dir of ['installed', 'source']) {
    fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, dir, 'data.txt'), payload);
  }
  const rows = [{ path: 'data.txt', bytes: payload.length, sha256: sha(payload) }];
  const profile = { projectId: 'deployment-utf8-fixture', root, deployments: {
    sample: { root: 'installed', sourceRoot: 'source', manifest: {
      path: 'manifest.json', sha256: '', versions: { release: '/release' },
    } },
  } };
  const write = bytes => {
    fs.writeFileSync(path.join(root, 'manifest.json'), bytes);
    profile.deployments.sample.manifest.sha256 = sha(bytes);
  };
  return { profile, rows, write };
}

for (const [name, read] of Object.entries(readers)) {
  test(`deployment ${name} rejects malformed UTF-8 in the pinned manifest`, t => {
    const f = fixture(t);
    const invalid = [[0xc3, 0x28], [0xc0, 0xaf], [0x80], [0xe2, 0x82], [0xed, 0xa0, 0x80]];
    for (const bytes of invalid) {
      f.write(Buffer.concat([
        Buffer.from(`{"files":${JSON.stringify(f.rows)},"release":"`),
        Buffer.from(bytes), Buffer.from('"}'),
      ]));
      assert.throws(() => read(f.profile, 'sample'),
        error => error?.code === 'DEPLOYMENT_MANIFEST_INVALID',
        `invalid UTF-8: ${Buffer.from(bytes).toString('hex')}`);
    }
  });
}

for (const bom of [false, true]) {
  test(`deployment preserves valid Unicode and literal replacement characters, BOM=${bom}`, t => {
    const f = fixture(t);
    const release = 'Release \uFFFD';
    f.write(Buffer.concat([
      bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0),
      Buffer.from(JSON.stringify({ files: f.rows, release })),
    ]));
    assert.equal(getDeploymentBinding(f.profile, 'sample').manifestSha256,
      f.profile.deployments.sample.manifest.sha256);
    assert.equal(showDeployment(f.profile, 'sample').declaredVersions.release, release);
    assert.equal(verifyDeployment(f.profile, 'sample').ok, true);
    assert.equal(verifyDeployment(f.profile, 'sample', { compareSource: true }).ok, true);
  });
}

test('deployment still accepts only one optional leading UTF-8 BOM', t => {
  const f = fixture(t);
  f.write(Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
    Buffer.from(JSON.stringify({ files: f.rows })),
  ]));
  assert.throws(() => showDeployment(f.profile, 'sample'),
    error => error?.code === 'DEPLOYMENT_MANIFEST_INVALID');
});
