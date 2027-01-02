// A Windows reader can see a retained detail just before another process
// evicts it. While NTFS finishes the unlink, opening that name may report
// EPERM rather than ENOENT. Check the original path again before deciding.
// Never touch the ledger or take a writer lock for a read.
import fs from 'node:fs'
import { requireExecutionBudget } from '../execution-context.mjs'

type Identity = { path: string; dev: string; ino: string }
const pause = new Int32Array(new SharedArrayBuffer(4))
const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)

function samePath(a: Identity[], b: Identity[]) {
  return a.length === b.length && a.every((entry, i) => entry.path === b[i]?.path &&
    entry.dev === b[i]?.dev && entry.ino === b[i]?.ino)
}

export function openDetail(file: string, context: object, inspect: () => Identity[]): number {
  let first: NodeJS.ErrnoException | undefined
  let original: Identity[] | undefined
  for (let delay = 1; ; delay *= 2) {
    let changed = false
    try {
      const current = inspect()
      if (original && !samePath(original, current)) {
        changed = true
        throw first
      }
      original = current
      requireExecutionBudget(context)
      return fs.openSync(file, flags)
    } catch (failure) {
      const e = failure as NodeJS.ErrnoException
      // Only a denial on this exact leaf is ambiguous. A missing file goes
      // straight to the normal expiry handling, including on reinspection.
      if (changed || process.platform !== 'win32' || e?.code !== 'EPERM' || e.path !== file ||
        (e.syscall !== 'open' && e.syscall !== 'lstat')) throw failure
      first ??= e
      if (delay > 16) throw first
      Atomics.wait(pause, 0, 0, Math.min(delay, requireExecutionBudget(context)))
      requireExecutionBudget(context)
    }
  }
}
