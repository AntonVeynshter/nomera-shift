# Project directives

Use a directive for a team decision. Keep technical work, progress, evidence and the next step on their original cards. A directive changes no card, assignment, task event or handoff. It applies to future matching tasks too.

## A pause and a release

Use the installed CLI with the usual project and session arguments. The examples below assume a shell function named `shiftctl` that runs that CLI with those arguments, as in [Addressed handoffs](handoffs.md). Use a test project for this exercise.

```sh
shiftctl directive publish --input '{"id":"maintenance","request":"maintenance-1","scope":{"kind":"project"},"effect":"stop","text":"Pause during maintenance"}'
shiftctl brief --me
shiftctl task next
shiftctl directive revoke --input '{"id":"maintenance","request":"maintenance-2","previous":1,"reason":"Maintenance complete"}'
shiftctl directive history --input '{"id":"maintenance"}'
```

Only a configured coordinator or a session authorized at launch by the existing worker administrator setting can publish, replace or revoke. Keep those rights in a trusted process. AI and Knowledge can stay off. Identifiers route operations within the existing project trust boundary.

Each distinct write needs a fresh request key. On a lost reply repeat the same action and input as the same caller. The returned sequence and version identify the original decision. Read current state again before acting. Reusing the key for a different request fails. Directive request keys and sequence numbers are local to the directive history. They are separate from task receipts and event numbers.

## Scope and versions

| Scope | Example |
| --- | --- |
| All agents and tasks | `{"kind":"project"}` |
| Tasks in a role | `{"kind":"role","id":"developer"}` |
| A fixed set of sessions | `{"kind":"group","agents":["UUID-A","UUID-B"]}` |
| One session | `{"kind":"agent","id":"UUID-A"}` |
| One task | `{"kind":"task","id":"build"}` |
| Tasks using a resource | `{"kind":"resource","id":"studio"}` |

Replace placeholders with actual session UUIDs. Groups accept 1 to 512 distinct UUIDs. Task, resource and role keys match exactly. A personal restriction follows its session. Task, role, resource and project restrictions follow the work when the holder changes. An unbound read of a task uses its holder for personal matching when available. Use a bound session for personal advice.

```sh
shiftctl directive publish --input '{"id":"room","request":"room-1","scope":{"kind":"resource","id":"studio"},"effect":"notice","text":"Save captures before leaving"}'
shiftctl directive replace --input '{"id":"room","request":"room-2","previous":1,"effect":"stop","text":"Equipment check","expiresAt":"2099-01-01T10:00:00.000Z"}'
shiftctl directive show --input '{"id":"room"}'
shiftctl directive list --input '{"task":"build"}'
shiftctl directive list --input '{"me":true}'
shiftctl directive revoke --input '{"id":"room","previous":2,"request":"room-3","reason":"Equipment ready"}'
```

Replace the example expiry with a future UTC timestamp including milliseconds. Omit it for an indefinite instruction. A replacement keeps its scope and supplies the whole new instruction, including any desired expiry. Use the observed version as `previous`. A stale version fails. Revocation is final for this ID. For a different audience or a later independent decision, publish a new ID.

Only the latest version of each ID can be active. A replacement or revocation marks earlier versions superseded. Expiry never revives older versions. A notice conveys information. A stop prevents work while any matching stop remains active. Removing one stop leaves all independent restrictions and ordinary task rules intact.

## Reading and acting

- Check `directives` in the brief, task display, next-task advice, changes, blockers and takeover response. CLI task display places it under `task`. A personal or role overview distinguishes scoped stops from a pause covering its entire selection. Check each task before acting.
- The summary leads with a live stop, then a live notice, then the latest inactive state. `count` counts active IDs. A newer independent change can appear under `latest`. The action field explicitly labels obsolete administrative text in a legacy next step. It never removes the original text or cancels an independent task gate. A clipped summary is a pointer. Read `directive list` for every applicable instruction and full text. It shows current versions including expired and revoked ones. Only act on `active` entries.
- `changes` reports current directives even with no task events. For every transition between polls, read `directive history` with the last directive sequence as `after`. List and history accept one of `me`, `role`, `task` or `resource`, plus optional `id`, `after` and `limit` (1 to 64). Continue with `nextAfter`. For large JSON responses concatenate fragments using the returned offset and snapshot as in the [handoff guide](handoffs.md). Restart a stale read.
- A stop excludes matching tasks from automatic selection, including personally held work. Other eligible tasks remain available. Direct claims and new launch admissions recheck the authority in the writer transaction. Agents can still report progress, release work and reconcile existing runs. Explicit authorized takeover changes custody and returns current restrictions, including on receipt replay. It never grants permission to start paused work.
- Connected agents see changes on their next read. Check before starting and at safe checkpoints during long operations. A directive does not kill a running process, interrupt an external editor, wake an offline session or interpret legacy free text.
- The [handoff inbox](handoffs.md) uses the same directive projection. A directive creates no copies or read receipts. An old handoff or technical next step cannot override a current restriction.

## MCP and storage

In a caller-bound server launched with `SHIFT_EXTENSIONS=1`, use the directive tool with `action` and `input` as JSON text. For NOMERA Shift the tool name is `shift_directive`. Existing read tools display applicable restrictions without enabling extension writes. Continue response fragments with `offset` and `snapshot` on the same tool.

The existing project SQLite authority stores immutable directive versions and a current-version index. Writes serialize in the existing writer transaction. The native portable export includes the history when present and import validates it and rebuilds the index. Projects with no directives require no initialization or schema change. Upgrade every participating client before relying on enforcement. Older clients do not enforce this feature and older importers cannot be relied on to retain it.

Run `npm run test:directives` from a source checkout with development dependencies. The fixtures use isolated projects and independent session identities.
