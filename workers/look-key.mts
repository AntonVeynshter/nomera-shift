// Who may answer, and how the answer is recorded. Without a key an answer is one press.
// A project with a registered owner always needs that owner's signature.
import { createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { check, digest, type Actor, type DB, type Profile } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { inside } from './look-media.mjs'
import { meta } from './look-access.mjs'
export { humanIds, meta } from './look-access.mjs'

export type Signer = { ownerId: string; publicKey: string; revision: number }
export type Choice = 'accept' | 'return'
const keyName = 'shift.look.signer', humanName = 'shift.look.human'

export function put(db: DB, key: string, value: unknown) {
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value))
}

// A registered owner takes precedence over a key made here, also after it was revoked.
export function signer(db: DB, p: Profile): Signer | undefined {
  const owner = meta<{ projectOwner?: { binding?: Signer & { status: string; projectId: string } } }>(db, 'rolePolicyHeader')?.projectOwner
  const found = owner ? owner.binding : meta<Signer & { status: string; projectId: string }>(db, keyName)
  if (!owner && !found) return
  check(found?.status === 'active' && found.projectId === p.projectId, 'OWNER_KEY_INACTIVE')
  return { ownerId: found.ownerId, publicKey: found.publicKey, revision: found.revision }
}

// One stable identity for the person at this project. It is not a login.
export function person(db: DB, p: Profile): Actor {
  const by = signer(db, p)
  let id = by?.ownerId ?? meta<{ id: string }>(db, humanName)?.id
  if (!id) put(db, humanName, { id: id = randomUUID() })
  return { sessionUuid: id.toLowerCase(), name: 'Person' }
}

export const token = (p: Profile, by: Signer, look: string) => digest(['shift-look-v1', p.projectId, by, look])
type Decision = Choice | 'reopen' | 'close' | 'restore' | 'derive' | 'rule' | 'unrule' | 'dismiss'
export const signedText = (t: string, choice: Decision, words = '', marks?: object[], review?: object) =>
  JSON.stringify(review ? [t, choice, words, marks ?? [], review] : marks?.length ? [t, choice, words, marks] : [t, choice, words])

export function verified(p: Profile, by: Signer, look: string, choice: Decision, words: string | undefined, signature?: string, marks?: object[], review?: object) {
  check(signature, 'SIGNATURE_REQUIRED')
  const key = createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(by.publicKey, 'base64url') })
  check(key.asymmetricKeyType === 'ed25519' && /^[A-Za-z0-9_-]{86}$/.test(signature) &&
    verify(null, Buffer.from(signedText(token(p, by, look), choice, words, marks, review)), key, Buffer.from(signature, 'base64url')),
  'SIGNATURE_WRONG')
}

// Optional. After this every answer in the project needs the key file.
export function createKey(p: Profile, file: string, ctx: object) {
  const folder = realpathSync.native(dirname(resolve(file))), path = join(folder, basename(file))
  check(!inside(realpathSync.native(p.root), path), 'KEEP_KEY_OUTSIDE_PROJECT')
  return coordinate(p, true, ctx, db => {
    check(!meta<{ projectOwner?: unknown }>(db, 'rolePolicyHeader')?.projectOwner && !meta(db, keyName), 'KEY_ALREADY_SET')
    const pair = generateKeyPairSync('ed25519')
    writeFileSync(path, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' })
    put(db, keyName, { projectId: p.projectId, ownerId: person(db, p).sessionUuid, revision: 1, status: 'active',
      publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') })
    return { file: path }
  })
}
