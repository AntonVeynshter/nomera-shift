import type { DatabaseSync } from 'node:sqlite'
import type { Entry } from './directives.mjs'

type Scope = Entry['scope']
export type Person = { sessionUuid: string; name?: string; closed?: boolean }
export type Holder = Person & { task: string; role: string | null; resource: string | null }
export function holders(db: DatabaseSync, tick: () => void) {
  const people: Holder[] = []
  const statement = db.prepare(`SELECT id, json_extract(json,'$.role') AS role,
    json_extract(json,'$.resource') AS resource, json_extract(json,'$.assignment.holder') AS holder
    FROM tasks WHERE json_type(json,'$.assignment.holder')='object' ORDER BY id`)
  for (const row of statement.iterate()) {
    tick()
    const { sessionUuid, name } = JSON.parse(String(row.holder)) as Person
    if (typeof sessionUuid === 'string') people.push({ sessionUuid: sessionUuid.toLowerCase(), name,
      task: String(row.id), role: row.role as string | null, resource: row.resource as string | null })
  }
  return people
}
export function addresses(scope: Scope, session: string, work: Holder[]) {
  switch (scope.kind) {
    case 'project': return true
    case 'place': return false
    case 'agent': return scope.id === session
    case 'group': return scope.agents.includes(session)
    default: return work.some(row => row.sessionUuid === session && row[scope.kind] === scope.id)
  }
}
export function capture(db: DatabaseSync, key: string, scope: Scope, tick: () => void) {
  const held = holders(db, tick)
  const people = new Map<string, Person>()
  for (const row of held) {
    tick()
    const { sessionUuid, name } = row
    if (addresses(scope, sessionUuid, [row])) people.set(sessionUuid, { sessionUuid, name })
  }
  if (people.size) db.prepare('INSERT INTO meta(key,value) VALUES (?,?)')
    .run('shift.audience.' + key, JSON.stringify([...people.values()]))
}
