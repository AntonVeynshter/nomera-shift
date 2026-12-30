// A disposable project with small pictures and two agents.
import { utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { reload } from '../../src/workers/core.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { board } from '../../src/workers/look-board.mjs'
import { png } from '../../src/workers/look-fixture.mjs'
import { actor, fixture } from './fixture.mts'

export type Any = Record<string, any>
export const dot = (shade: number) => png(2, 2, Buffer.alloc(12, shade))
export async function ready(t: TestContext) {
  const f = await fixture(t), fox = { ...actor(), name: 'Fox' }, owl = { ...actor(), name: 'Owl' }
  for (let i = 0; i < 6; i++) writeFileSync(join(f.root, 'p' + i + '.png'), dot(i * 40))
  // p0 to p5 stand for pictures taken right before the call, however slow this computer is.
  const taken = (action: string, data: Any) => {
    if (action === 'submit' && /^p\d\.png$/.test(data.after ?? '')) utimesSync(join(f.root, data.after), new Date(), new Date())
  }
  const connect = async (as = fox) => {
    const call = await f.mcp(as)
    return (action: string, data: object = {}, page: object = {}): Promise<Any> => { taken(action, data); return call('shift_look', { action, input: JSON.stringify(data), ...page }) }
  }
  const call: typeof f.call = (group, action, data, as) => { taken(action, data ?? {}); return f.call(group, action, data, as) }
  // reload only needs the selected root.
  const profile = () => reload({ root: f.root } as never)
  const see = (you?: object) => coordinate(profile(), false, createExecutionContext(), (db: any, now: number) => board(profile(), db, now, '/r', you as any))
  return { ...f, call, fox, owl, connect, profile, see }
}
