export function holders(db, tick) {
    const people = [];
    const statement = db.prepare(`SELECT id, json_extract(json,'$.role') AS role,
    json_extract(json,'$.resource') AS resource, json_extract(json,'$.assignment.holder') AS holder
    FROM tasks WHERE json_type(json,'$.assignment.holder')='object' ORDER BY id`);
    for (const row of statement.iterate()) {
        tick();
        const { sessionUuid, name } = JSON.parse(String(row.holder));
        if (typeof sessionUuid === 'string')
            people.push({ sessionUuid: sessionUuid.toLowerCase(), name,
                task: String(row.id), role: row.role, resource: row.resource });
    }
    return people;
}
export function addresses(scope, session, work) {
    switch (scope.kind) {
        case 'project': return true;
        case 'place': return false;
        case 'agent': return scope.id === session;
        case 'group': return scope.agents.includes(session);
        default: return work.some(row => row.sessionUuid === session && row[scope.kind] === scope.id);
    }
}
export function capture(db, key, scope, tick) {
    const held = holders(db, tick);
    const people = new Map();
    for (const row of held) {
        tick();
        const { sessionUuid, name } = row;
        if (addresses(scope, sessionUuid, [row]))
            people.set(sessionUuid, { sessionUuid, name });
    }
    if (people.size)
        db.prepare('INSERT INTO meta(key,value) VALUES (?,?)')
            .run('shift.audience.' + key, JSON.stringify([...people.values()]));
}
