import { createExecutionContext } from '../execution-context.mjs';
import { coordinate } from './coordination.mjs';
import { timing } from './look-timing.mjs';
import { usageRows } from './look-usage.mjs';
// Join by identity on the server. Two different tasks can have the same title,
// and the person who imported a record need not be the one who did the work.
function join(rows, measured) {
    const labels = new Map(), shown = new Set();
    const counters = new Map();
    const visible = rows.map(({ id, ...row }) => {
        const base = row.name;
        let n = counters.get(base) ?? 1;
        let label = base;
        while (shown.has(label))
            label = base + ' (' + ++n + ')';
        counters.set(base, n);
        shown.add(label);
        if (id)
            labels.set(id, label);
        return { ...row, name: label };
    });
    // Unattributed records stay separate. Never guess a label from the record.
    const groups = measured.map(row => ({ ...row, key: row.key ? labels.get(row.key) ?? null : null }));
    return { visible, groups };
}
export function report(p) {
    const observations = coordinate(p, false, createExecutionContext(), (db, now) => timing(db, now));
    // No file discovery or import here. The other ledgers are read separately,
    // outside the project transaction and only when this tab is requested.
    const usage = usageRows(p);
    const tasks = join(observations.tasks, usage.task);
    const agents = join(observations.agents, usage.agent);
    return {
        timing: { ...observations, tasks: tasks.visible, agents: agents.visible },
        usage: { ...usage, task: tasks.groups, agent: agents.groups },
    };
}
