import assert from 'node:assert/strict'
import { createPrivateKey, randomUUID, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { answer } from '../../src/workers/look.mjs'
import { createKey, meta, signedText } from '../../src/workers/look-key.mjs'
import { ready } from './looks-setup.mts'

test('a key makes the signature mandatory and the record says how it was accepted', async t => {
  const { connect, profile, parent, root, see } = await ready(t)
  const fox = await connect(), sent = await fox('submit', { title: 'Lamp', after: 'p1.png' })
  assert.throws(() => createKey(profile(), join(root, 'k.pem'), createExecutionContext()), /KEEP_KEY_OUTSIDE_PROJECT/)
  const { file } = createKey(profile(), join(parent, 'k.pem'), createExecutionContext())
  assert.throws(() => createKey(profile(), join(parent, 'k2.pem'), createExecutionContext()), /KEY_ALREADY_SET/)
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'accept' }, 'page'), /SIGNATURE_REQUIRED/)
  const asked = see().waiting[0]!.token!, key = createPrivateKey(readFileSync(file))
  const by = (choice: 'accept' | 'return', words = '') =>
    sign(null, Buffer.from(signedText(asked, choice, words)), key).toString('base64url')
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'return', words: 'Other', signature: by('return', 'Mine') }, 'page'), /SIGNATURE_WRONG/)
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'accept', signature: by('return') }, 'page'), /SIGNATURE_WRONG/)
  assert.equal(answer(profile(), { look: sent.look, choice: 'accept', signature: by('accept') }, 'page').state, 'accepted')
  assert.equal((await fox('show', { look: sent.look })).answered, 'page, signed')
})

test('a registered project owner always has to sign, and an inactive one closes answers', async t => {
  const { connect, profile } = await ready(t)
  const fox = await connect(), sent = await fox('submit', { title: 'Lamp', after: 'p1.png' })
  const header = (status: string) => coordinate(profile(), true, createExecutionContext(), (db: any) => {
    const old = (meta(db, 'rolePolicyHeader') ?? {}) as object
    db.prepare("INSERT INTO meta VALUES('rolePolicyHeader',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ ...old, projectOwner: { binding: { ownerId: randomUUID(), publicKey: 'x', revision: 1, status,
        projectId: profile().projectId } } }))
  })
  header('active')
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'accept' }, 'page'), /SIGNATURE_REQUIRED/)
  header('revoked')
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'accept' }, 'page'), /OWNER_KEY_INACTIVE/)
})
