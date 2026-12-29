import { createRequire } from 'node:module'
import type { Profile } from './core.mjs'
const load = createRequire(import.meta.url)
type Fits = (result: object) => boolean
type Page = { items?: { id?: string }[]; scope?: string }
function attach(p: Profile, page: Page, fits: Fits) {
  if (!(p.knowledge as { enabled?: boolean })?.enabled || !page.items?.length) return page
  try {
    const { database, options } = load('./knowledge.mjs') as typeof import('./knowledge.mjs')
    if (!options(p).briefTokens) return page
    const db = database(p)
    try {
      const { available } = load('./projection.mjs') as typeof import('./projection.mjs')
      if (!available(db)) return page
      const ref = { see: 'knowledge hints', input: 'task = item id' }
      const result = { ...page, knowledgeRef: ref }
      if (fits(result)) return result
      const compact = { ...page, knowledgeRef: 'knowledge hints' }
      if (fits(compact)) return compact
    } finally {
      db.close()
    }
  } catch {
    /* Never let an optional index suppress the native continuation. */
  }
  return page
}
type Args = [profile: Profile, input: object, actor: object, context: object, fits: Fits]
export function readBrief(...args: Args) {
  const { baseBrief } = load('../brief.mjs') as { baseBrief: (...args: Args) => Page }
  const [profile,input,actor,ctx,fits] = args
  // The formatter budgets the full holder view first, then detail pointers and optional hints.
  // Reserve the warning before that choice so it cannot displace the stop or next action.
  const caller = (actor as {sessionUuid?:string} | undefined)?.sessionUuid?.toLowerCase()
  const accepts = (value: object) => {
    const row = value as {scope?:string; assignment?:string; holder?:{sessionUuid?:string}}
    return caller && row.scope==='task' && row.assignment==='live' && row.holder?.sessionUuid?.toLowerCase()===caller
      ? fits({...value,worktreeStatus:'SNAPSHOT_SUPERSEDED'}) : fits(value)
  }
  const page = baseBrief(profile,input,actor,ctx,accepts)
  return attach(profile,page,accepts)
}
type InspectArgs = [kind: string, ...Args, project: unknown]
export function inspect(...args: InspectArgs) {
  const { baseInspection } = load('../inspection.mjs') as { baseInspection: (...args: InspectArgs) => Page }
  return attach(args[1], baseInspection(...args), args[5])
}
