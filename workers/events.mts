import { randomUUID } from 'node:crypto'
import {
  atomic,
  check,
  digest,
  execute,
  native,
  reason,
  row,
  rows,
  task,
  type DB,
  type NativeEvent,
  type Profile,
  type Task,
} from './core.mjs'
import { prior } from './context.mjs'
import { database, get, usable } from './knowledge.mjs'
import { set, setting, type Run } from './ledger.mjs'
import { fingerprint, lookup, type Binding, type Policy } from './policy.mjs'

type Signal = {
  trigger: string
  task: string
  key: string
  role?: string
  model?: string
  checkTask?: string
}
export function enabled(db: DB, b: Binding) {
  return (setting(db, 'disabled:' + b.role) ?? (b.enabled ? '0' : '1')) === '0'
}
function author(db: DB, c: Policy, t: Task) {
  const match = c.authors.filter((x) => x.task === t.id && x.revision === t.revision)
  if (match.length > 1) return null
  if (match.length === 1) return match[0]!.family
  const holder = t.assignment?.holder.sessionUuid
  if (!holder) return null
  const identities = rows<{ family: string }>(
    db,
    `SELECT DISTINCT json_extract(json,'$.provider') family FROM records
    WHERE json_extract(json,'$.taskId')=? AND json_extract(json,'$.agentId')=?
    AND json_extract(json,'$.status')='final' AND id NOT IN (SELECT event_id FROM conflicts)`,
    t.id,
    holder,
  )
  return identities.length === 1 ? identities[0]!.family : null
}
// A queued review can outlive the revision on which author selection was based.
export function verifyAuthor(db: DB, p: Profile, c: Policy, r: Run, current: Task) {
  const source = r.checkTask ? task(p, r.checkTask) : current
  if (r.checkTask) {
    check(source.state === 'completed' && source.source === 'worker-review:' + r.task, 'STALE_CORRECTION')
    check(author(db, c, source) === r.author, 'STALE_AUTHOR')
    return
  }
  // An actor may have claimed this task or posted another advisory since selection.
  // Never carry the old attribution across changes to the underlying work.
  if (source.revision !== r.revision) {
    const audit = native(p, (s) => s.events({ taskId: source.id, beforeSeq: null, limit: 64 })).items.filter(
      (e) => e.afterRevision > r.revision,
    )
    check(
      audit.length === source.revision - r.revision &&
        audit.every(
          (e) =>
            (e.action === 'claim' && e.actor.sessionUuid === r.id) ||
            (e.action === 'comment' && row(db, 'SELECT 1 FROM worker_runs WHERE id=?', e.actor.sessionUuid)),
        ),
      'STALE_AUTHOR',
    )
    return
  }
  if (source.assignment?.holder.sessionUuid !== r.id)
    check(author(db, c, source) === r.author, 'STALE_AUTHOR')
}
export function plan(db: DB, p: Profile, c: Policy, b: Binding, s: Signal) {
  check(s.key === 'preview' || enabled(db, b), 'ROLE_DISABLED')
  const t = task(p, s.task)
  check(!b.taskRoles.length || b.taskRoles.includes(t.role ?? ''), 'TASK_SCOPE_REFUSED')
  check(!t.source?.startsWith('worker-review:') && t.state !== 'cancelled', 'DERIVED_OR_CANCELLED')
  check(
    b.execution !== 'claim' || (t.role === b.role && !t.assignment && t.state === 'open'),
    'TASK_UNAVAILABLE',
  )
  const source = s.checkTask ? task(p, s.checkTask) : t
  const family = b.artifact === 'review' ? author(db, c, source) : null
  check(!b.cross || family, 'AUTHOR_UNKNOWN')
  const selected = s.model
  const reroute =
    s.trigger === 'recheck' &&
    b.cross &&
    selected &&
    (!b.models.includes(selected) || lookup(c, selected).family === family)
  const models = selected && !reroute ? [selected] : b.models
  const choices = models.filter((x) => b.models.includes(x) && (!b.cross || lookup(c, x).family !== family))
  check(choices.length, 'NO_INDEPENDENT_MODEL')
  if (reroute) choices.splice(1)
  if (b.whenMissing && s.trigger !== 'direct') {
    const hits = prior(
      p,
      t.title,
      b.files.map((f) => f.path),
    )
    const subjects = (title: string) =>
      new Set(
        (
          title
            .normalize('NFKC')
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu) ?? []
        ).filter(
          (w) =>
            w.length > 1 &&
            ![
              'investigate',
              'missing',
              'fix',
              'check',
              'issue',
              'task',
              'test',
              'failure',
              'error',
              'with',
              'the',
              'for',
              'and',
              'verify',
              'review',
              'research',
              'debug',
              'update',
              'analyze',
              'resolve',
            ].includes(w),
        ),
      )
    const terms = subjects(t.title)
    const relevant = (title: string) => {
      const other = subjects(title)
      const shared = [...terms].filter((w) => other.has(w))
      return (
        terms.size > 0 &&
        (shared.length === terms.size || (shared.length >= 2 && shared.length * 2 >= terms.size))
      )
    }
    check(
      !hits.some(
        (x) =>
          ['owner', 'confirmed'].includes(x.confidence) &&
          !x.conflicts.length &&
          relevant(x.title) &&
          ['solution', 'decision'].includes(x.category),
      ),
      'SOLUTION_AVAILABLE',
    )
  }
  return choices.map((model) => {
    const identity = digest([s.key, b.role, model])
    return { identity, model, family, t }
  })
}
export function enqueue(db: DB, p: Profile, c: Policy, b: Binding, s: Signal) {
  const created: string[] = []
  for (const { identity, model, t, family } of plan(db, p, c, b, s)) {
    execute(
      db,
      `INSERT OR IGNORE INTO worker_runs(id,task,role,model,trigger,identity,policy,state,created,revision,checkTask,author)
      VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?)`,
      randomUUID(),
      s.task,
      b.role,
      model,
      s.trigger,
      identity,
      fingerprint(c, p),
      Date.now(),
      t.revision,
      s.checkTask ?? null,
      family,
    )
    created.push(row<Run>(db, 'SELECT id FROM worker_runs WHERE identity=?', identity)!.id)
  }
  return created
}
function signals(db: DB, p: Profile, e: NativeEvent) {
  const list: Signal[] = []
  if (!e.taskId || row(db, 'SELECT 1 FROM worker_runs WHERE id=?', e.actor?.sessionUuid ?? '')) return list
  const add = (trigger: string) => list.push({ key: e.id + ':' + trigger, task: e.taskId, trigger })
  const d = e.details
  if (e.action === 'create') add('created')
  if (e.action === 'comment' && d.kind === 'question') {
    const question = task(p, e.taskId).comments.find((x) => 'id' in x && x.id === d.commentId)
    if (question && !question.resolution) add('question')
  }
  if (e.action === 'question_resolve') add('answer')
  if (
    (e.action === 'release' ||
      (d.assignmentBefore && !d.assignmentAfter) ||
      (d.stateAfter === 'completed' && d.stateBefore !== 'completed')) &&
    task(p, e.taskId).resource
  )
    add('released')
  if (e.action === 'transfer' || e.action === 'technical_acceptance') add('review')
  if (e.action === 'comment' && d.kind === 'note') {
    const t = task(p, e.taskId)
    if (t.comments.some((x) => 'id' in x && x.id === d.commentId && /^#review\b/i.test(x.text))) add('review')
  }
  if (
    (d.stateAfter === 'blocked' && d.stateBefore !== 'blocked') ||
    (Array.isArray(d.changedFields) && d.changedFields.includes('blocker'))
  ) {
    const t = task(p, e.taskId)
    if (t.blocker) {
      add('blocked')
      const signature = digest(t.blocker)
      const n = row<{ count: number }>(
        db,
        `INSERT INTO worker_errors VALUES(?,1)
        ON CONFLICT(signature) DO UPDATE SET count=count+1 RETURNING count`,
        signature,
      )!.count
      if (n === 2) add('repeated-error')
    }
  }
  if (d.stateAfter === 'completed' && d.stateBefore !== 'completed') {
    const parents = rows<Run>(db, 'SELECT * FROM worker_runs WHERE fix=?', e.taskId)
    if (parents.length)
      for (const r of parents)
        list.push({
          task: r.task,
          trigger: 'recheck',
          key: e.id,
          role: r.role,
          model: r.model,
          checkTask: e.taskId,
        })
    else add('completed')
  }
  return list
}
export function baseline(p: Profile) {
  return native(p, (s) => {
    let n = 0
    for (;;) {
      const page = s.events({ afterSeq: n, limit: 1000 })
      if (!page.hasMore) return page.nextSeq
      n = page.nextSeq
    }
  })
}
export function decisions(p: Profile, after: number) {
  if (!(p.knowledge as { enabled?: boolean })?.enabled) return []
  const k = database(p)
  try {
    if (!row(k, "SELECT 1 FROM sqlite_schema WHERE name='knowledge_signals'")) return []
    return rows<{ seq: number; id: string; revision: number }>(
      k,
      'SELECT * FROM knowledge_signals WHERE seq>? ORDER BY seq LIMIT 64',
      after,
    ).map((x) => {
      const d = get(k, x.id)
      return { ...x, valid: !!d && x.revision === d.revision && usable(k, p, d), task: d?.tasks[0] }
    })
  } finally {
    k.close()
  }
}
export function collect(db: DB, p: Profile, c: Policy) {
  const from = Number(setting(db, 'cursor')),
    ks = Number(setting(db, 'decisions'))
  const batch = native(p, (s) => s.events({ afterSeq: from, limit: 64 }))
  const changed = decisions(p, ks)
  if (!batch.items.length && !changed.length) return 0
  return atomic(db, () => {
    if (from !== Number(setting(db, 'cursor')) || ks !== Number(setting(db, 'decisions'))) return 0
    let count = 0
    function send(b: Binding, s: Signal) {
      if (!enabled(db, b) || !b.trigger.includes(s.trigger as Binding['trigger'][number])) return
      try {
        check(s.task, 'DECISION_TASK_REQUIRED')
        count += enqueue(db, p, c, b, s).length
        set(db, 'last:' + b.role, s.trigger + ':queued')
      } catch (e) {
        set(db, 'last:' + b.role, s.trigger + ':' + reason(e))
      }
    }
    for (const ev of batch.items) {
      for (const s of signals(db, p, ev)) {
        if (s.role) {
          const binding = c.bindings.find((b) => b.role === s.role)
          if (binding) send(binding, s)
        } else for (const b of c.bindings) send(b, s)
      }
    }
    for (const d of changed)
      if (d.valid)
        for (const b of c.bindings)
          send(b, { trigger: 'decision', task: d.task ?? b.anchor ?? '', key: 'decision:' + d.seq })
    set(db, 'cursor', String(batch.nextSeq))
    set(db, 'decisions', String(changed.at(-1)?.seq ?? ks))
    return count
  })
}
