// Focused POSIX filesystem qualification. No production paths or SDK runtime.
// All fixtures are new, canonical temporary trees and are removed in finally.
// Qualification is per observed filesystem: raw-byte names and case-sensitive
// names require their respective filesystem capabilities. Explicit skips are
// gaps, not successful qualification of those capabilities.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSourcePage } from '../src/source-read.mjs';
import { listSourcePage } from '../src/source-list.mjs';
import { findSourcePage } from '../src/source-find.mjs';
import { loadProject } from '../src/profile-composition.mjs';

const posixOnly = {
  skip: process.platform === 'win32' ? 'POSIX filesystem qualification requires a POSIX host.' : false,
};
const loadOptions = { resolveArtifactRoots: false };
const utf8Sort = values => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const permissionCodes = new Set(['EACCES', 'EPERM']);

function withFixture(run) {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-posix-'));
  let outer = created;
  try {
    // Canonicalize an ordinary host temp alias before exercising deliberate links.
    outer = fs.realpathSync.native(created);
    const root = path.join(outer, 'project');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const profile = {
      schemaVersion: 1, projectId: 'source-posix-fixture', root,
      privateRoot: path.join(root, '.nomera-shift'),
      storage: {
        adapter: 'sqlite', file: 'coordination.sqlite',
        helperPath: path.join(outer, 'deliberately-absent-helper'),
        helperSha256: '0'.repeat(64),
      },
      artifactRoots: ['deliberately-absent-artifacts'],
      acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      policy: { allowWaitRelease: false },
      sourceRead: { roots: ['src'] },
    };
    const write = (relative, bytes) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
      return file;
    };
    const persist = () => {
      const { root: _root, privateRoot: _privateRoot, ...configuration } = profile;
      return write('.nomera-shift/profile.json', JSON.stringify(configuration, null, 2) + '\n');
    };
    persist();
    return run({ outer, root, profile, write, persist });
  } finally {
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function expectCode(operation, code, forbidden = []) {
  assert.throws(operation, error => {
    assert.equal(error.code, code);
    const exposed = String(error) + JSON.stringify(error);
    for (const value of forbidden) assert.ok(!exposed.includes(value));
    return true;
  });
}

function assertReadableAndFindable(profile, reference, body, literal) {
  const bytes = Buffer.from(body, 'utf8');
  const page = readSourcePage(profile, { path: reference });
  assert.equal(page.chunk, body);
  assert.equal(page.totalBytes, bytes.length);
  assert.equal(page.nextOffset, null);
  const found = findSourcePage(profile, { path: reference, literal });
  const start = bytes.indexOf(Buffer.from(literal, 'utf8'));
  assert.ok(start >= 0);
  assert.deepEqual(found.matches, [{ start, end: start + Buffer.byteLength(literal) }]);
  assert.equal(found.nextOffset, null);
  assert.equal(found.sourceSnapshot, page.snapshot);
  const bridge = readSourcePage(profile, {
    path: reference, offset: start, snapshot: found.sourceSnapshot,
  });
  assert.equal(bridge.chunk, bytes.subarray(start).toString('utf8'));
}

test('POSIX real file links are refused by read/find and excluded by listing', posixOnly, () => {
  withFixture(f => {
    const body = 'export const value = "inside-fixture";\n';
    const inside = f.write('src/inside.mjs', body);
    const outside = path.join(f.outer, 'outside.mjs');
    fs.writeFileSync(outside, 'export const value = "outside-fixture";\n');
    const links = [
      { reference: 'src/inside-link.mjs', target: inside },
      { reference: 'src/outside-link.mjs', target: outside },
    ];
    for (const { reference, target } of links) {
      const link = path.join(f.root, reference);
      fs.symlinkSync(target, link, 'file');
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      expectCode(() => readSourcePage(f.profile, { path: reference }),
        'SOURCE_READ_SYMLINK_REFUSED', [link, target]);
      expectCode(() => findSourcePage(f.profile, { path: reference, literal: 'fixture' }),
        'SOURCE_READ_SYMLINK_REFUSED', [link, target]);
    }
    const listed = listSourcePage(f.profile, { path: 'src' });
    assert.deepEqual(listed.entries, [{ name: 'inside.mjs', type: 'file' }]);
    assert.equal(listed.totalEntries, 1);
    assert.equal(listed.excludedCount, 2);
    assert.equal(listed.nextOffset, null);
    assertReadableAndFindable(f.profile, 'src/inside.mjs', body, 'inside-fixture');
  });
});

test('POSIX project aliases canonicalize while configured source-root ancestor links are refused', posixOnly, () => {
  withFixture(f => {
    const body = 'export const value = "canonical-fixture";\n';
    f.write('src/plain.mjs', body);
    const projectAlias = path.join(f.outer, 'project-alias');
    fs.symlinkSync(f.root, projectAlias, 'dir');
    const loaded = loadProject(projectAlias, loadOptions);
    assert.equal(loaded.root, f.root);
    assert.equal(loaded.privateRoot, path.join(f.root, '.nomera-shift'));
    assertReadableAndFindable(loaded, 'src/plain.mjs', body, 'canonical-fixture');
    assert.deepEqual(listSourcePage(loaded, { path: 'src' }).entries,
      [{ name: 'plain.mjs', type: 'file' }]);
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);

    const realParent = path.join(f.outer, 'real-source-parent');
    const realRoot = path.join(realParent, 'nested');
    fs.mkdirSync(realRoot, { recursive: true });
    fs.writeFileSync(path.join(realRoot, 'plain.mjs'), body);
    const parentAlias = path.join(f.outer, 'source-parent-alias');
    fs.symlinkSync(realParent, parentAlias, 'dir');
    const selectedRoot = path.join(parentAlias, 'nested');
    const selectedFile = path.join(selectedRoot, 'plain.mjs');
    // The configured root itself is a directory; the link is above that root.
    assert.equal(fs.lstatSync(selectedRoot).isDirectory(), true);
    assert.equal(fs.lstatSync(selectedRoot).isSymbolicLink(), false);
    const linkedProfile = { ...f.profile, sourceRead: { roots: [selectedRoot] } };
    expectCode(() => readSourcePage(linkedProfile, { path: selectedFile }),
      'SOURCE_READ_SYMLINK_REFUSED', [selectedRoot, selectedFile]);
    expectCode(() => findSourcePage(linkedProfile, { path: selectedFile, literal: 'fixture' }),
      'SOURCE_READ_SYMLINK_REFUSED', [selectedRoot, selectedFile]);
    expectCode(() => listSourcePage(linkedProfile, { path: selectedRoot }),
      'SOURCE_LIST_SYMLINK_REFUSED', [selectedRoot]);
  });
});

test('POSIX real invalid UTF-8 names stay distinct from a genuine replacement-character name', posixOnly, t => {
  withFixture(f => {
    const source = path.join(f.root, 'src');
    const validName = '\ufffd.mjs';
    const body = 'export const value = "replacement-name-fixture";\n';
    f.write(path.join('src', validName), body);
    const invalidName = Buffer.from([0xff, 0x2e, 0x6d, 0x6a, 0x73]);
    const invalidPath = Buffer.concat([Buffer.from(source + path.sep), invalidName]);
    let createdInvalid = false;
    try {
      try {
        fs.writeFileSync(invalidPath, 'owned invalid-byte-name fixture\n', { flag: 'wx' });
        createdInvalid = true;
      } catch (error) {
        if (new Set(['EILSEQ', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EEXIST']).has(error.code)) {
          t.skip('This filesystem does not preserve the distinct invalid-byte filename required by this case.');
          return;
        }
        throw error;
      }
      const actualNames = fs.readdirSync(source, { encoding: 'buffer' });
      assert.ok(actualNames.some(name => name.equals(invalidName)));
      assert.ok(actualNames.some(name => name.equals(Buffer.from(validName))));
      assert.equal(actualNames.length, 2);
      const listed = listSourcePage(f.profile, { path: 'src' });
      assert.deepEqual(listed.entries, [{ name: validName, type: 'file' }]);
      assert.equal(listed.totalEntries, 1);
      assert.equal(listed.excludedCount, 1);
      assert.equal(listed.nextOffset, null);
      assertReadableAndFindable(f.profile, path.join('src', validName), body, 'replacement-name-fixture');
    } finally {
      // Preserve exact raw filename bytes during cleanup as well as creation.
      if (createdInvalid) fs.rmSync(invalidPath, { force: true });
    }
  });
});

test('POSIX case-sensitive paths preserve colon/backslash names and exclusion sibling boundaries', posixOnly, t => {
  withFixture(f => {
    // Probe the actual volume; process.platform alone does not establish case behavior.
    const upperProbe = path.join(f.outer, 'CaseProbe');
    const lowerProbe = path.join(f.outer, 'caseprobe');
    fs.writeFileSync(upperProbe, 'upper', { flag: 'wx' });
    try { fs.writeFileSync(lowerProbe, 'lower', { flag: 'wx' }); }
    catch (error) {
      if (error.code === 'EEXIST') {
        t.skip('This case requires a case-sensitive filesystem; this volume aliases the probe names.');
        return;
      }
      throw error;
    }
    assert.equal(fs.readFileSync(upperProbe, 'utf8'), 'upper');
    assert.equal(fs.readFileSync(lowerProbe, 'utf8'), 'lower');

    const names = ['unit:colon.mjs', 'unit\\backslash.mjs', 'Case.mjs', 'case.mjs'];
    for (const [index, name] of names.entries()) {
      const literal = 'selected-fixture-' + index;
      const body = 'export const value = "' + literal + '";\n';
      const reference = path.join('src', name);
      f.write(reference, body);
      assertReadableAndFindable(f.profile, reference, body, literal);
    }
    const siblingBody = 'export const value = "permitted-sibling-fixture";\n';
    f.write('src/private/hidden.mjs', 'export const value = "denied-fixture";\n');
    f.write('src/private-other/public.mjs', siblingBody);
    f.profile.sourceRead.deniedPaths = ['src/private'];
    f.persist();
    const listed = listSourcePage(f.profile, { path: 'src' });
    const expectedNames = utf8Sort([...names, 'private-other']);
    assert.deepEqual(listed.entries.map(entry => entry.name), expectedNames);
    assert.deepEqual(listed.entries.map(entry => entry.type),
      expectedNames.map(name => name === 'private-other' ? 'directory' : 'file'));
    assert.equal(listed.totalEntries, expectedNames.length);
    assert.equal(listed.excludedCount, 1);
    expectCode(() => readSourcePage(f.profile, { path: 'src/private/hidden.mjs' }),
      'SOURCE_READ_PATH_DENIED', [path.join(f.root, 'src/private/hidden.mjs')]);
    expectCode(() => findSourcePage(f.profile, { path: 'src/private/hidden.mjs', literal: 'fixture' }),
      'SOURCE_READ_PATH_DENIED', [path.join(f.root, 'src/private/hidden.mjs')]);
    expectCode(() => listSourcePage(f.profile, { path: 'src/private' }),
      'SOURCE_LIST_PATH_DENIED', [path.join(f.root, 'src/private')]);
    assert.deepEqual(listSourcePage(f.profile, { path: 'src/private-other' }).entries,
      [{ name: 'public.mjs', type: 'file' }]);
    assertReadableAndFindable(f.profile, 'src/private-other/public.mjs', siblingBody, 'permitted-sibling-fixture');
  });
});

test('POSIX non-root unreadable child produces safe IO refusals without changing other paths', posixOnly, t => {
  if (typeof process.geteuid !== 'function' || process.geteuid() === 0) {
    t.skip('Real unreadable-child qualification requires a non-root effective user.');
    return;
  }
  withFixture(f => {
    const child = f.write('src/child.mjs', 'export const value = "permission-fixture";\n');
    const source = path.join(f.root, 'src');
    const previousMode = fs.statSync(source).mode & 0o7777;
    let modeChanged = false;
    try {
      try { fs.chmodSync(source, 0o400); modeChanged = true; }
      catch (error) {
        if (new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL']).has(error.code)) {
          t.skip('This filesystem cannot establish the owned directory permission fixture.');
          return;
        }
        throw error;
      }
      let names;
      try { names = fs.readdirSync(source); }
      catch (error) {
        if (permissionCodes.has(error.code)) {
          t.skip('This filesystem cannot enumerate the owned directory without child search permission.');
          return;
        }
        throw error;
      }
      assert.ok(names.includes('child.mjs'));
      let metadataDenied = false;
      try { fs.lstatSync(child); }
      catch (error) {
        if (permissionCodes.has(error.code)) metadataDenied = true;
        else throw error;
      }
      if (!metadataDenied) {
        t.skip('This account still accesses child metadata after chmod; permission denial is not qualified.');
        return;
      }
      expectCode(() => listSourcePage(f.profile, { path: 'src' }),
        'SOURCE_LIST_IO_ERROR', [child]);
      expectCode(() => readSourcePage(f.profile, { path: 'src/child.mjs' }),
        'SOURCE_READ_IO_ERROR', [child]);
      expectCode(() => findSourcePage(f.profile, { path: 'src/child.mjs', literal: 'fixture' }),
        'SOURCE_READ_IO_ERROR', [child]);
    } finally {
      if (modeChanged) fs.chmodSync(source, previousMode);
    }
  });
});
