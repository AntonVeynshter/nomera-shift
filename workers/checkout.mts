import type { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { requireExecutionBudget } from '../execution-context.mjs'
import { check, sha, type Profile } from './core.mjs'
import { checkedPath, visibility } from './evidence-path.mjs'
import { localGit } from './branch-compare.mjs'
import { readClaim, type Seat } from './file-state.mjs'

type Binding = { path: string; assignment: string; generation: number; explicit: boolean; local?: true }
const bindingKey = (task: string) => 'shift.checkout.' + sha(task)
// A finished or released task retains its last generation even without a holder.
export function binding(db: DatabaseSync, task: {
  id: string; assignmentGeneration: number; assignment?: { id: string } | null
}) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(bindingKey(task.id))
  const item = row && JSON.parse(String(row.value)) as Binding
  const current = item && item.generation === task.assignmentGeneration &&
    (!task.assignment || item.assignment === task.assignment.id) ? item : undefined
  // Older hosts could infer a checkout from a linked note. Only an explicit choice or
  // an inference made with local provenance may authorize a new observation or lookup.
  const unconfirmed = !!current && current.explicit !== true && current.local !== true
  return { saved: unconfirmed ? undefined : current, unconfirmed }
}

export function sameCheckout(p: Profile, a: string, b: string) {
  return relative(resolve(p.root, a), resolve(p.root, b)) === ''
}

export function bind(db: DatabaseSync, task: Seat, path: string, explicit: boolean) {
  check(task.assignment, 'UNASSIGNED')
  const value: Binding = { path, assignment: task.assignment.id, generation: task.assignmentGeneration, explicit, local: true }
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(bindingKey(task.id), JSON.stringify(value))
}

export function selection(db: DatabaseSync, task: Seat) {
  const files = readClaim(db, task.id) ?? readClaim(db, task.id, true)
  const paths = files && files.assignment === task.assignment?.id && files.generation === task.assignmentGeneration
    ? files.localPaths ?? [] : []
  return { ...binding(db, task), paths }
}

const localName = (root: string, path: string) => relative(root, path).split(sep).join('/')
const inside = (name: string) => !isAbsolute(name) && name !== '..' && !name.startsWith('../')

export function permitted(p: Profile, ctx: object, path: string) {
  const name = path.replaceAll('\\', '/')
  check(name === '.' || (inside(name) && !name.split('/').some(s => !s || s === '..' || s === '.') &&
    !/[:*?\p{Cc}]/u.test(name)), 'INVALID_WORKTREE')
  if (name !== '.') check(visibility(p, ctx, false)(name, true), 'WORKTREE_DENIED')
  return name
}

// A linked checkout may share its administrative directory with a permitted repository.
// Do not let a .git file point outside the project or through a junction.
function gitDirectory(p: Profile, ctx: object, root: string) {
  const marker = join(root, '.git')
  check(existsSync(marker), 'WORKTREE_REQUIRED')
  const stat = lstatSync(marker)
  check(!stat.isSymbolicLink(), 'LINKED_PATH')
  const pointer = (file: string) => {
    const s = lstatSync(file)
    check(s.isFile() && !s.isSymbolicLink() && s.size <= 4096 && s.nlink === 1, 'INVALID_WORKTREE')
    return readFileSync(file, 'utf8').trimEnd()
  }
  const admin = (dir: string) => {
    const path = localName(p.root, dir)
    const parts = path.split('/')
    const index = parts.indexOf('.git')
    check(inside(path) && index >= 0, 'WORKTREE_DENIED')
    permitted(p, ctx, parts.slice(0, index).join('/') || '.')
    return checkedPath(p, path)
  }
  let git = marker
  if (!stat.isDirectory()) {
    const dir = /^gitdir: ([^\r\n]+)$/.exec(pointer(marker))?.[1]
    check(dir, 'INVALID_WORKTREE')
    git = admin(resolve(root, dir))
  }
  if (existsSync(join(git, 'commondir'))) admin(resolve(git, pointer(join(git, 'commondir'))))
}

export function checkout(p: Profile, ctx: object, path: string) {
  const name = permitted(p, ctx, path)
  const root = name === '.' ? p.root : checkedPath(p, name)
  gitDirectory(p, ctx, root)
  const git = localGit(root, ctx)
  return { root, name, git }
}

export function projectPath(name: string, file: string) {
  return name === '.' ? file : name + '/' + file
}

// Only walk parents of a declared path or the caller's own directory. Never enumerate repositories.
export function choose(p: Profile, ctx: object, choice?: ReturnType<typeof selection>) {
  if (choice?.saved?.explicit) return choice.saved.path
  const from = (file: string) => {
    if (!inside(file)) return
    const parts = file.split('/')
    const visible = visibility(p, ctx, false)
    for (let i = parts.length; i > 0; --i) {
      requireExecutionBudget(ctx)
      const name = parts.slice(0, i).join('/')
      if (!name || !visible(name, true) || !existsSync(join(p.root, name))) continue
      const dir = checkedPath(p, name)
      if (existsSync(join(dir, '.git'))) return name
    }
  }
  const candidates = new Set<string>()
  for (const path of choice?.paths ?? []) {
    const folder = path.split('/').slice(0, -1).join('/')
    const found = from(folder)
    if (found) candidates.add(found)
  }
  check(candidates.size <= 1, 'WORKTREE_AMBIGUOUS')
  const [claimed] = candidates
  check(!choice?.unconfirmed || claimed, 'WORKTREE_REQUIRED')
  const name = claimed ?? choice?.saved?.path ?? from(localName(p.root, process.cwd()))
  if (name) return name
  check(existsSync(join(p.root, '.git')), 'WORKTREE_REQUIRED')
  return '.'
}
