// "Always like this": a person's remark that every later task has to respect. A rule is an ordinary
// project directive with the effect "notice", so there is one journal, one history and one export.
// Only the person's page writes these ids. Agents read them.
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { taskStoreOptions } from '../profile-composition.mjs'
import { openStore } from '../store.mjs'
import { bytes, check, guard, type Actor, type DB, type Profile, type Store } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { editions, heads } from './directive-view.mjs'
import { delivered, remember } from './directive-receipts.mjs'
import { rulePrefix } from './directives.mjs'

export type Rule = { id: string; version: number; text: string; place?: string; at: number }
const most = 40
const plain = (s: string) => s.normalize('NFKC').toLowerCase().replaceAll('\u0451', '\u0435').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
export const samePlace = (a: string, b?: string) => !!b && plain(a) === plain(b)

export function rules(db: DB, now: number, tick: () => void): Rule[] {
  return editions(heads(db, tick), now).filter(e => e.status === 'active' && e.id.startsWith(rulePrefix))
    .map(e => ({ id: e.id, version: e.version, text: e.text, at: Date.parse(e.at), ...(e.scope.kind === 'place' && { place: e.scope.id }) }))
}
export const matching = (all: Rule[], place?: string) => all.filter(r => !r.place || samePlace(r.place, place))

// As many rules as fit, the ones this session has not read yet first. What was handed over is remembered.
export function hand(p: Profile, actor: Actor, ctx: object, place: string | undefined, room: number, fresh = false) {
  const found = coordinate(p, false, ctx, (db, now, tick) => {
    const all = matching(rules(db, now, tick), place), news = all.filter(r => !delivered(db, actor, r))
    return { news, all: fresh ? news : [...news, ...all.filter(r => !news.includes(r))] }
  })
  const given: Rule[] = []
  for (const r of found.all) {
    if (bytes([...given, r].map(told)) > room) break
    given.push(r)
  }
  const first = given.filter(r => found.news.includes(r))
  if (first.length) coordinate(p, true, ctx, (db, now) => remember(db, now, actor, first))
  return { rules: given.map(told), more: found.all.length - given.length }
}
const told = (r: Rule) => r.place ? r.place + ': ' + r.text : r.text

const text = z.string().trim().min(3).max(300).regex(/^[^\p{Cc}]+$/u), where = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u)
function record(p: Profile, by: Actor, data: object) {
  const s = openStore({ ...taskStoreOptions(p), initialize: false, rolePolicies: Object.fromEntries((p.roles ?? []).map(r => [r.id, r])),
    authorize: (a: { action: string; actor?: Actor }) => a.action === 'directive' && a.actor?.sessionUuid === by.sessionUuid }) as Store
  try { return s.recordDirective(data, by) } finally { s.close() }
}
export function checkRuleSpace(p: Profile, words: string, place: string | undefined, ctx: object) {
  const rule = text.parse(words), here = place === undefined ? undefined : where.parse(place)
  guard({ rule, here })
  const all = coordinate(p, false, ctx, (db, now, tick) => rules(db, now, tick))
  const known = all.find(r => plain(r.text) === plain(rule) && (here ? samePlace(here, r.place) : !r.place))
  if (!known) check(all.length < most, 'TOO_MANY_RULES')
  return { known, rule, here }
}
export function addRule(p: Profile, by: Actor, words: string, place: string | undefined, ctx: object) {
  const { known, rule, here } = checkRuleSpace(p, words, place, ctx)
  if (known) return { id: known.id }
  const id = rulePrefix + randomUUID().slice(0, 8)
  record(p, by, { action: 'publish', id, request: id, effect: 'notice', text: rule, scope: here ? { kind: 'place', id: here } : { kind: 'project' } })
  return { id }
}
export function dropRule(p: Profile, by: Actor, id: string, ctx: object) {
  const rule = coordinate(p, false, ctx, (db, now, tick) => rules(db, now, tick).find(r => r.id === id))
  if (rule) record(p, by, { action: 'revoke', id, request: id + '-end', previous: rule.version, reason: 'The person deleted this rule' })
}

// Words that carry no wish of their own, in English and German. "Less", "more" and "not" do, so they are not here.
// For other languages there is no list: very short words in other scripts are left out, the rest has to agree more.
const filler = new Set(('a an the is are was be been it its this that these those there here to of in on at by for from and or but with as make made do does please ' +
  'just so too very still again quite little bit should must need needs have has i you we can could would like look looks see ' +
  'der die das den dem des ein eine einen einem ist sind war es zu zum zur im in am an auf und oder aber mit von für bitte mach machen noch immer wieder sehr etwas soll sollte muss ich du wir').split(' ').map(plain))
const ideas = (s: string) => [...new Set(plain(s).split(' ').filter(w => w && !filler.has(w) && (w.length > 3 || /^[\x20-\u024f]+$/.test(w))))]
// The same word in another form: warm and warmer, but not water and watch.
function akin(a: string, b: string) {
  let n = 0
  while (n < a.length && a[n] === b[n]) n++
  return a === b || (n >= 4 || (n === 3 && n === Math.min(a.length, b.length))) && n >= Math.max(a.length, b.length) * 0.6
}
export function alike(a: string, b: string) {
  const x = ideas(a), y = ideas(b)
  if (!x.length || !y.length) return plain(a) === plain(b)
  const shared = x.filter(w => y.some(v => akin(w, v))).length
  return shared * 2 / (x.length + y.length) >= 0.6
}
