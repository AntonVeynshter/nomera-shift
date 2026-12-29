const week = 7 * 86400000;
// Ranking only. Never turn uncertain ownership into permission or hide an unfinished operation.
export function inactive(task, now) {
    if (task.run && !['completed', 'failed'].includes(task.run.state ?? ''))
        return false;
    const stamp = task.assignment ? task.assignment.expiresAt : task.updatedAt ?? task.createdAt;
    const time = stamp && Date.parse(stamp);
    return typeof time === 'number' && Number.isFinite(time) && now - time >= week;
}
export function recentFirst(now, a, b) {
    if (now === undefined)
        return 0;
    return Number(inactive(a, now)) - Number(inactive(b, now));
}
