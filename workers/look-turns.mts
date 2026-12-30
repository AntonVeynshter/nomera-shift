// Turns for things only one worker can use at a time, such as a game editor.
// Same queue as `resource take`. Client hooks and the page call it, so nobody has to remember tickets.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { check, type Actor, type Profile } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { editions, heads, stopped } from './directive-view.mjs'
import { advance, allQueues, expired, extend, front, iso, leave, loadQueue, mine, occupy, openTo, returning, save, waited, type Entry, type Queue } from './queue-state.mjs'
import { longest } from './resource.mjs'

export type Thing = { name: string; tools: string[]; commands: string[] }
type Settings = Profile & {
  resourceQueue?: { names?: string[]; leaseMs?: number; offerMs?: number; maxMs?: number }
  look?: { shared?: Thing[] }
}
export const things = (p: Profile): Thing[] => (p as Settings).look?.shared ?? []
export const names = (p: Profile) => [...new Set([...things(p).map(t => t.name), ...((p as Settings).resourceQueue?.names ?? [])])]
const lease = (p: Profile) => (p as Settings).resourceQueue?.leaseMs ?? 3600000
const offer = (p: Profile) => (p as Settings).resourceQueue?.offerMs ?? 60000
const most = (p: Profile) => longest({ leaseMs: lease(p), maxMs: (p as Settings).resourceQueue?.maxMs })
const day = 86400000

export type Turn = { ok: true; fresh?: boolean; until?: number; latest?: number; waiting?: number } |
  { ok: false; holder: Actor; since: string; ahead: number; gone?: boolean; person?: boolean; stopped?: boolean; over?: boolean; renewed?: number; until?: number; latest?: number }

function grant(db: DatabaseSync, q: Queue, entry: Entry, now: number, ms: number, max: number, person: boolean) {
  if (q.line.includes(entry) && !person) waited(db, entry, now)
  occupy(q, entry, now, ms, max)
  q.owner!.since = iso(now)
  if (person) delete q.owner!.limit
}

// Ask to use a thing now. A refusal keeps a place in the line.
export function use(p: Profile, actor: Actor, name: string, reason: string, ctx: object,
  { person = false, checked = false, back }: { person?: boolean; checked?: boolean; back?: number } = {}): Turn {
  return coordinate(p, true, ctx, (db, time, tick): Turn => {
    const q = loadQueue(db, name, time, offer(p)), now = Math.max(time, q.seen)
    if (!person && stopped(editions(heads(db, tick), now), actor, { id: '', resource: name }))
      return { ok: false, holder: { sessionUuid: '', name: 'the project owner' }, since: iso(now), ahead: 0, stopped: true }
    advance(q, now)
    q.seen = now
    const entry = () => q.line.find(e => mine(e, actor)) ??
      { ticket: randomUUID(), actor, reason, since: iso(now), ...(person && { person: true }) }
    const finish = (turn: Turn) => { save(db, q); return turn }
    const yours = (fresh?: true): Turn => finish({ ok: true, ...(fresh && { fresh }), until: q.owner!.until ?? undefined, latest: q.owner!.limit,
      waiting: q.line.filter(e => !e.away).length })
    if (mine(q.owner, actor)) {
      const held = q.owner!
      if (held.task) return yours()
      if (person) { held.until = now + day / 2; return yours() }
      const over = expired(q, now), before = held.until
      if (!over && extend(q, now, lease(p), most(p))) {
        // The first command of a turn is often repeated at once. Only a real extension is worth telling.
        if (before !== null && held.until! - before >= lease(p) / 4) held.renewed = (held.renewed ?? 0) + 1
        return yours()
      }
      if (!over && held.until! > now) return yours()
      // The time is up. Nobody waits: that is simply the next turn. Otherwise the others come first.
      if (q.line.some(e => !e.away)) return finish({ ok: false, holder: held.actor, since: held.since, ahead: 0, over: true })
      const { from, limit, renewed, until, ...entry } = held
      grant(db, q, { ...entry, ticket: randomUUID() }, now, lease(p), most(p), false)
      return yours()
    }
    const waiting = q.line.find(e => mine(e, actor))
    // Asking again means being here again.
    if (waiting) returning(waiting)
    if (checked && expired(q, now) && (person || !front(q) || mine(front(q), actor))) { q.owner = null; if (person) q.offer = null }
    if (openTo(q, actor)) {
      grant(db, q, entry(), now, person ? day / 2 : lease(p), person ? day / 2 : most(p), person)
      return yours(true)
    }
    if (!q.line.some(e => mine(e, actor))) {
      check(q.line.length < 1024, 'QUEUE_FULL')
      // A person goes first, right after whoever was already offered the turn.
      if (person) q.line.splice(q.offer ? q.line.indexOf(front(q)!) + 1 : 0, 0, entry())
      else q.line.push(entry())
      advance(q, now)
    }
    if (back !== undefined) {
      const entry = q.line.find(e => mine(e, actor))!
      if (front(q) === entry && q.offer !== null) q.offer = null
      returning(entry, now, now + back)
      advance(q, now)
    }
    const first: Entry = q.owner ?? front(q) ?? q.line[0]!
    return finish({ ok: false, holder: first.actor, since: first.since, person: !!first.person, renewed: q.owner?.renewed, until: q.owner?.until ?? undefined, latest: q.owner?.limit,
      ahead: Math.max(1, q.line.findIndex(e => mine(e, actor)) + (q.owner ? 1 : 0)), ...(expired(q, now) && { gone: true }) })
  })
}

// Give things back. A native task keeps the resource it owns. With `stay` places in line are kept,
// so an agent that comes once an hour does not start at the end each time. `announced` keeps only
// those that said when they return.
export function giveBack(p: Profile, actor: Actor, ctx: object, name?: string, stay: boolean | 'announced' = false) {
  const leaves = (e: Entry) => mine(e, actor) && !(stay === 'announced' ? e.back || e.due : stay)
  const held = coordinate(p, false, ctx, db => allQueues(db).filter(q => (!name || q.name === name) &&
    (mine(q.owner, actor) || q.line.some(leaves))).map(q => q.name))
  if (!held.length) return 0
  return coordinate(p, true, ctx, (db, time) => {
    let count = 0
    for (const id of held) {
      const q = loadQueue(db, id, time, offer(p)), now = Math.max(time, q.seen)
      advance(q, now)
      if (mine(q.owner, actor) && !q.owner!.task) { q.owner = null; count++ }
      const place = q.line.find(leaves)
      if (place) leave(q, place, now)
      // An offer counts from this moment, not from the last write before it.
      q.seen = now
      advance(q, now)
      q.seen = now
      save(db, q)
    }
    return count
  })
}
