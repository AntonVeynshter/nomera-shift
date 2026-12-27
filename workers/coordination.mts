import type { DatabaseSync } from 'node:sqlite'
import { createSqliteClient } from '../sqlite-client.mjs'
import { taskStoreOptions } from '../profile-composition.mjs'
import { canonicalJson } from '../canonical-json.mjs'
import { check, sha, type Actor, type Profile } from './core.mjs'
import { z } from 'zod'

export const stringKey = z.string().min(1).max(200).refine(
  v => v.trim() === v && !/[\ud800-\udfff]/u.test(v) && !/\p{Cc}/u.test(v))
export type Work<T> = (db: DatabaseSync, now: number, tick: () => void, until: (at: number) => void) => T
export function coordinate<T>(p: Profile, write: boolean, context: object, work: Work<T>): T {
  const client = createSqliteClient({ ...taskStoreOptions(p), readOnly: !write })
  let done = false
  try {
    const result = client.call('coordination', { write, work }, { operationContext: context })
    done = true
    return result
  } finally {
    try { client.close() } catch (e) {
      // A cleanup error must not turn a committed request into an apparent refusal.
      if (done && !write) throw e
    }
  }
}

type Saved = { at: number; digest: string; result: object }
function intentDigest(actor:Actor,op:string,input:object) {
  return sha(canonicalJson({ actor: actor.sessionUuid.toLowerCase(), op, input }))
}
export function recalled(db: DatabaseSync, at: number, actor: Actor, op: string,
  input: { request: string }) {
  const key = 'shift.intent.' + input.request
  const match = db.prepare('SELECT value FROM meta WHERE key=?').get(key)
  if (match) {
    const saved = JSON.parse(String(match.value)) as Saved
    check(saved.digest === intentDigest(actor,op,input), 'REQUEST_CONFLICT')
    if (at >= saved.at + 86400000) return { request: input.request, replayed: true, state: 'ALREADY_COMMITTED' }
    return { ...saved.result, replayed: true }
  }
}
export function once(db: DatabaseSync, at: number, actor: Actor, op: string,
  input: { request: string }, run: () => object) {
  const prior = recalled(db,at,actor,op,input)
  if (prior) return prior
  const key = 'shift.intent.' + input.request
  const digest = intentDigest(actor,op,input)
  const result = { ...run(), request: input.request, replayed: false }
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run(key, JSON.stringify({ at, digest, op,
    actor: actor.sessionUuid, input, result }))
  return result
}
