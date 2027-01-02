import { createExecutionContext } from '../execution-context.mjs'
import { coordinate } from './coordination.mjs'
import type { Profile } from './core.mjs'
import type { Spending } from './look-spending.mjs'
import { timing, type TimingRow } from './look-timing.mjs'
import { usageRows, type UsageRow } from './look-usage.mjs'

// Join by identity on the server. Two different tasks can have the same title,
// and the person who imported a record need not be the one who did the work.
function join(rows: TimingRow[], measured: UsageRow[]) {
  const labels = new Map<string, string>(), shown = new Set<string>()
  const counters = new Map<string, number>()
  const visible = rows.map(({ id, ...row }) => {
    const base = row.name
    let n = counters.get(base) ?? 1
    let label = base
    while (shown.has(label)) label = base + ' (' + ++n + ')'
    counters.set(base, n)
    shown.add(label)
    if (id) labels.set(id, label)
    return { ...row, name: label }
  })
  // Unattributed records stay separate. Never guess a label from the record.
  const groups = measured.map(row => ({ ...row, key: row.key ? labels.get(row.key) ?? null : null }))
  return { visible, groups }
}

export function report(p: Profile): Spending {
  const observations = coordinate(p, false, createExecutionContext(), (db, now) => timing(db, now))
  // No file discovery or import here. The other ledgers are read separately,
  // outside the project transaction and only when this tab is requested.
  const usage = usageRows(p)
  const tasks = join(observations.tasks, usage.task)
  const agents = join(observations.agents, usage.agent)
  return {
    timing: { ...observations, tasks: tasks.visible, agents: agents.visible },
    usage: { ...usage, task: tasks.groups, agent: agents.groups },
  }
}
