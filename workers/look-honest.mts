// The checks of one submission against its task: is there anything new to see, and is the picture newer than the work?
import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { check, Told, type Actor, type DB, type Profile } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { cards, type Card } from './look.mjs'
import { compare, doubtful, essence, pixels } from './look-check.mjs'
import { meta, put } from './look-key.mjs'
import { checkouts, inside, read, type Made, type Media } from './look-media.mjs'

// The first and the latest moments at which a session edited one file.
export type Edit = { path: string; at: number; times?: number[] }
const editKey = 'shift.look.edits.', slack = 2000, day = 86400000
const same = (a?: string, b?: string) => !!a && a.toLowerCase() === b?.toLowerCase()

// Notes, logs, tests, dot files and everything in a dot folder change nothing on a screenshot.
const quiet = /(?:^|[\\/])\.[^\\/]+$|\.(?:mdx?|txt|rst|adoc|log|csv|tsv|png|jpe?g|webp|gif|mp4|webm|mov)$|(?:^|[\\/])(?:\.[^\\/]+|tests?|__tests__|specs?|docs?)[\\/]|[._-](?:test|spec)\.\w+$/i
export function editedPaths(tool = '', input: Record<string, unknown> = {}) {
  const named = [input.file_path, input.notebook_path].filter(x => typeof x === 'string') as string[]
  const patch = /apply_patch/.test(tool) ? [input.command, input.input, input.patch].find(x => typeof x === 'string') as string | undefined : undefined
  if (patch) named.push(...[...patch.matchAll(/^\*\*\* (?:Add|Update|Move to|Delete)(?: File)?: (.+)$/gm)].map(m => m[1]!.trim()))
  return named
}
// The files of an edit that a picture could show.
export function visibleEdits(root: string, paths: string[], cwd = root) {
  const near = (path: string) => { const base = [cwd, root].find(dir => inside(dir, path)); return base ? relative(base, path) : path }
  return paths.map(x => isAbsolute(x) ? x : resolve(cwd, x)).filter(x => !quiet.test(near(x)))
}
export const latestEdits = (full: string[], old: Edit[], now: number): Edit[] => [...full.map(path => {
  const times = [...(old.find(e => e.path === path)?.times ?? []), now]
  return { path, at: now, times: times.length > 12 ? [times[0]!, ...times.slice(-11)] : times }
}), ...old.filter(e => !full.includes(e.path))].slice(0, 20)
// Called right before an edit. Whether it really happened shows the file itself, later.
export function editing(p: Profile, actor: Actor, paths: string[], cwd: string | undefined, ctx: object) {
  const key = editKey + actor.sessionUuid.toLowerCase(), full = visibleEdits(p.root, paths, cwd)
  if (!full.length) return
  coordinate(p, true, ctx, (db, now) => {
    const old = meta<Edit[]>(db, key)
    if (!old) for (const row of db.prepare("SELECT key,value FROM meta WHERE key>='shift.look.edits.' AND key<'shift.look.edits/'").all())
      if (((JSON.parse(String(row.value)) as Edit[])[0]?.at ?? 0) < now - 8 * day) db.prepare('DELETE FROM meta WHERE key=?').run(String(row.key))
    put(db, key, latestEdits(full, old ?? [], now))
  })
}
// Edits of this session that really changed a file of this project, newest first.
export function happened(folder: string, all: Edit[]) {
  const root = realpathSync.native(folder)
  let trees: string[] | undefined
  return all.filter(e => {
    try {
      const path = realpathSync.native(e.path)
      return statSync(path).mtimeMs >= e.at - slack && (inside(root, path) || (trees ??= checkouts(root)).some(dir => inside(dir, path)))
    } catch { return false }
  }).sort((a, b) => b.at - a.at)
}

// The first moment of the present round: the person's answer, or when this session took the task.
// An assignment that ran out and was taken again by the same session does not start it anew.
function began(db: DB, actor: Actor, task: string, last?: Card): { at: number; what: string } | undefined {
  if (last?.answer) return { at: last.reopened?.at ?? last.answer.at, what: 'the person answered' }
  let at: number | undefined
  for (const e of db.prepare("SELECT operation,actor_id AS actor,at FROM events WHERE task_id=? AND operation IN ('claim','takeover','transfer','reassign','reopen','author_acceptance') ORDER BY seq DESC LIMIT 200").all(task)) {
    if (!['claim', 'takeover'].includes(String(e.operation)) || !same(String(e.actor), actor.sessionUuid)) break
    at = Date.parse(String(e.at))
  }
  return at ? { at, what: 'you took this task' } : undefined
}

const clock = (at: number) => new Date(at).toLocaleTimeString('en-GB')
type Sent = { task: string; photo?: boolean; last?: Card; before?: Media; after?: Media; made?: Made; unseen?: string; build?: string; note?: string; edits?: Edit[] }
export function inspect(p: Profile, actor: Actor, ctx: object, s: Sent): { doubts?: string[]; compare?: true; again?: true } {
  const doubts: string[] = [], { before, after, made } = s
  let again: true | undefined
  if (after && !s.unseen) {
    const bytes = read(p, after), first = before && read(p, before), print = essence(bytes, after.mime)
    check(!first || (before.digest !== after.digest && essence(first, before.mime) !== print), 'SAME_PICTURE')
    const returned = s.last?.reopened || s.last?.answer?.choice === 'return' ? s.last : undefined
    const previous = returned?.variants?.map(v => v.media) ?? (returned?.after ? [returned.after] : [])
    if (previous.some(old => old.digest === after.digest || essence(read(p, old), old.mime) === print)) {
      // The person may only have asked something. Then the answer is in the note, and the same picture is right, once.
      check(s.note && s.note !== s.last!.note && !s.last!.again, 'PICTURE_WAS_SENT_BACK')
      again = true
      doubts.push('The same picture as last time. The agent answers in the note')
    }
    const { start, done, shown } = coordinate(p, false, ctx, db => ({ start: began(db, actor, s.task, s.last),
      // Work done on another computer is checked there. Its edits come along with the pictures.
      done: s.edits ?? happened(p.root, meta<Edit[]>(db, editKey + actor.sessionUuid.toLowerCase()) ?? []),
      // What was shown before this picture was made is another round.
      shown: Math.max(0, ...cards(db).filter(c => same(c.by.sessionUuid, actor.sessionUuid) && c.at <= made!.saved).map(c => c.at)) }))
    // A copied or renamed file may carry an older time than its place here. That proves nothing, so it only goes on the card.
    const older = (at: number) => made!.saved < at - slack ? made!.touched < at - slack ? 'surely' : 'maybe' : ''
    // Some agents start to work before they take the task. Then the older picture may well show this work.
    // On Windows a fresh file's mtime can lag the edit hook's wall clock by
    // one system tick. This applies to files arriving from a linked computer
    // too. Only the earlier edit gets this allowance. The later edit must
    // still follow both timestamps by more than the full two-second margin.
    const seen = (e: Edit) => (e.times ?? [e.at]).some(at => at > shown && at <= made!.saved + 16)
    const early = done.some(seen)
    // Only a later change of the same file proves an unfinished picture. Any other file may be a small thing beside
    // work in the engine, which is not seen here, or belong to other work. So it is a remark on the card.
    const later = done.filter(e => older(e.at)), changed = later.some(e => older(e.at) === 'surely')
    const edit = later.find(e => older(e.at) === 'surely' && seen(e))
    // Work in the engine or a shell is not seen. A picture from right before the task was taken may show it, and one
    // that was made after the last submission may be the better one the person has not seen yet.
    const stale = !!start && !again && older(start.at) === 'surely' && !early &&
      (changed || (s.last?.answer ? made!.touched < s.last.at - slack : made!.saved < start.at - 5 * 60000))
    if (stale && start) throw new Told('PICTURE_TOO_OLD', 'The picture after was saved at ' + clock(made!.saved) + ', before ' + start.what + ' at ' +
      clock(start.at) + '. Take a new one that shows the finished work. If nobody can see the change, submit with unseen.')
    if (edit && !again) throw new Told('PICTURE_BEFORE_LAST_CHANGE', 'The picture after was saved at ' + clock(made!.saved) + ', but you changed ' + basename(edit.path) +
      ' at ' + clock(edit.at) + '. Take a new one of the present state.')
    if (!again && start && older(start.at)) doubts.push('The picture file is older than the work')
    else if (!again && later[0]) doubts.push(basename(later[0].path) + ' was changed after the picture')
  }
  if (!s.build) doubts.push('No build named')
  const told = { doubts, ...(again && { again }) }
  // Screen photographs have a different viewpoint, lens and lighting. Keep
  // the file and freshness checks, but skip both pixel comparison paths.
  if (s.photo || !after?.mime.startsWith('image/')) return told
  if (after.mime !== 'image/png' || (before && before.mime !== 'image/png')) return { ...told, compare: true }
  const b = pixels(read(p, after)), a = before && pixels(read(p, before))
  if (!b || (before && !a)) return { ...told, compare: true }
  doubts.push(...doubtful(compare(a ?? b, b)).filter(x => a || !/^(?:Before and after|Only)/.test(x)))
  return told
}
