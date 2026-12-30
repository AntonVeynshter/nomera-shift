// Joins the page with one project. All of it runs inside the person's own foreground command.
import { statSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import { createExecutionContext } from '../execution-context.mjs'
import { check, reason, reload, type Actor, type DB, type Profile } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { addTask, answer, card, cards, raise, say, type Card } from './look.mjs'
import { board } from './look-board.mjs'
import { hint } from './look-help.mjs'
import { meta, person } from './look-key.mjs'
import { keepMarked, read, type Media } from './look-media.mjs'
import { addRule, alike, dropRule, matching, rules } from './look-rules.mjs'
import { serve } from './look-server.mjs'
import { giveBack, use } from './look-turns.mjs'
import { allQueues, mine } from './queue-state.mjs'
import { still, type Board, type Shot } from './look-view.mjs'

const text = z.string().max(500), name = z.string().min(1).max(200)
const ruling = { words: z.string().max(300), place: name.optional() }
const press = z.discriminatedUnion('do', [
  z.strictObject({ do: z.enum(['accept', 'return']), look: name, words: text.optional(), signature: z.string().max(200).optional(),
    marks: z.array(z.strictObject({ x: z.number(), y: z.number(), w: z.number(), h: z.number(), t: z.number().optional(), words: z.string().max(200) })).max(8).optional(),
    picture: z.string().regex(/^[a-f0-9]{64}$/).optional(), always: z.array(z.strictObject(ruling)).max(9).optional() }),
  z.strictObject({ do: z.literal('rule'), ...ruling }),
  z.strictObject({ do: z.literal('unrule'), id: name }),
  z.strictObject({ do: z.literal('task'), words: text }),
  z.strictObject({ do: z.literal('top'), task: name }),
  z.strictObject({ do: z.literal('say'), task: name, words: text }),
  z.strictObject({ do: z.enum(['hold', 'free', 'checked']), name }),
])

// Remarks from this answer that were already made before and are no rule yet.
function repeated(p: Profile, look: string, ctx: object) {
  return coordinate(p, false, ctx, (db, now, tick) => {
    const mine = card(db, look)!, told = (c: Card) => [c.answer!.words, ...(c.answer!.marks ?? []).map(m => m.words)].filter(x => !!x) as string[]
    const old = cards(db).filter(c => c.look !== look && c.answer?.choice === 'return').sort((a, b) => b.answer!.at - a.answer!.at).slice(0, 500).flatMap(told)
    const known = matching(rules(db, now, tick), mine.place)
    return told(mine).filter(w => !known.some(r => alike(r.text, w))).flatMap(words => {
      const before = old.find(o => alike(o, words))
      return before ? [{ words, before }] : []
    }).slice(0, 2)
  })
}
const shown = (c: Card) => [c.before, c.after, c.answer?.marked].filter(m => !!m) as Media[]

const listed = (db: DB, now: number, tick: () => void) => rules(db, now, tick).map(({ id, text, place }) => ({ id, text, ...(place && { place }) }))

export async function openPage(root: Profile, port?: number) {
  let route = '', cached: { stamp: string; at: number; board: Board } | undefined
  const drawn = new Map<string, Media>()
  const you = (ctx: object): Actor => coordinate(root, true, ctx, db => person(db, root))
  const stamp = (p: Profile) => ['', '-wal'].map(end => {
    try { const s = statSync(p.dbPath + end); return s.size + ':' + s.mtimeMs } catch { return '' }
  }).join('|')
  // While the page is open the person keeps their place: they never have to confirm a turn.
  function keepTurn(p: Profile, ctx: object) {
    const id = coordinate(p, false, ctx, db => meta<{ id: string }>(db, 'shift.look.human')?.id)
    if (!id) return
    const me = { sessionUuid: id, name: 'Person' }
    const due = coordinate(p, false, ctx, (db, now) => allQueues(db).filter(q => (mine(q.owner, me) && q.owner!.until !== null &&
      q.owner!.until - now < 6 * 3600000) || (!q.owner && mine(q.line[0], me)) || (q.line.some(e => mine(e, me)) && !q.owner)).map(q => q.name))
    for (const thing of due) use(p, me, thing, 'The person uses it', ctx, { person: true })
  }
  const source = {
    state() {
      const p = reload(root), now = Date.now()
      let mark = stamp(p)
      // Reading a large project again only makes sense after something was written.
      if (cached && cached.stamp === mark && now - cached.at < 20000) return { ...cached.board, now }
      const ctx = createExecutionContext()
      keepTurn(p, ctx)
      const fresh = coordinate(p, false, ctx, (db, at, tick) => {
        const id = meta<{ id: string }>(db, 'shift.look.human')?.id
        return { ...board(p, db, at, route, id ? { sessionUuid: id, name: 'Person' } : undefined), rules: listed(db, at, tick) }
      })
      mark = stamp(p)
      cached = { stamp: mark, at: now, board: fresh }
      return fresh
    },
    shot(digest: string) {
      const p = reload(root)
      const item = coordinate(p, false, createExecutionContext(), db => cards(db).flatMap(shown).find(m => m.digest === digest))
      return item && { mime: item.mime, bytes: read(p, item) }
    },
    marked(bytes: Buffer) {
      const kept = keepMarked(reload(root), bytes)
      drawn.set(kept.digest, kept)
      return kept.digest
    },
    act(body: unknown) {
      const p = reload(root), ctx = createExecutionContext()
      try {
        const a = press.parse(body)
        cached = undefined
        if (a.do === 'accept' || a.do === 'return') {
          answer(p, { look: a.look, choice: a.do, words: a.words, signature: a.signature, marks: a.marks, marked: a.picture ? drawn.get(a.picture) : undefined }, 'page', ctx)
          if (a.do === 'accept') return { ok: true }
          // The answer is safe by now. A rule that could not be saved must not look like a lost answer.
          try { for (const r of a.always ?? []) addRule(p, you(ctx), r.words, r.place, ctx) } catch (e) {
            return { ok: true, say: 'It was sent back, but the rule was not saved. ' + (hint(reason(e)) ?? '') }
          }
          const suggest = repeated(p, a.look, ctx)
          return { ok: true, ...(suggest.length && { suggest }) }
        }
        else if (a.do === 'rule') addRule(p, you(ctx), a.words, a.place, ctx)
        else if (a.do === 'unrule') dropRule(p, you(ctx), a.id, ctx)
        else if (a.do === 'task') addTask(p, a.words, ctx)
        else if (a.do === 'top') raise(p, a.task, ctx)
        else if (a.do === 'say') say(p, a.task, a.words, ctx)
        else if ('name' in a) {
          if (a.do === 'free') giveBack(p, you(ctx), ctx, a.name)
          else use(p, you(ctx), a.name, 'The person uses it', ctx, { person: true, checked: a.do === 'checked' })
        }
        return { ok: true }
      } catch (e) {
        const code = reason(e)
        return { ok: false, say: hint(code) ?? 'Shift could not save this. Reload the page and look at the current state.' }
      }
    },
  }
  const web = await serve(source, port)
  route = new URL(web.url).pathname
  return web
}

// What the person still keeps for themselves when the page closes.
export function kept(p: Profile) {
  return coordinate(p, false, createExecutionContext(), db => {
    const id = meta<{ id: string }>(db, 'shift.look.human')?.id
    return id ? allQueues(db).filter(q => mine(q.owner, { sessionUuid: id, name: '' })).map(q => q.name) : []
  })
}
// A copy to look at elsewhere. It never replaces a file and cannot answer.
export function savePage(p: Profile, file: string, ctx: object = createExecutionContext()) {
  const { b, media } = coordinate(p, false, ctx, (db, now) => ({ b: board(p, db, now, ''),
    media: new Map(cards(db).flatMap(shown).map(m => [m.digest, m] as const)) }))
  const inside = (s: Shot): Shot => {
    const m = media.get(s.src.slice(-64))!
    return { video: s.video, src: 'data:' + m.mime + ';base64,' + read(p, m).toString('base64') }
  }
  const waiting = b.waiting.map(w => ({ ...w, lastShot: undefined, ...(w.after && { after: inside(w.after) }), ...(w.before && { before: inside(w.before) }) }))
  check(waiting.reduce((n, w) => n + (w.after?.src.length ?? 0) + (w.before?.src.length ?? 0), 0) <= 64 * 1024 * 1024, 'COPY_TOO_LARGE')
  writeFileSync(file, still({ ...b, waiting }), { flag: 'wx', mode: 0o600 })
  return waiting.length
}
