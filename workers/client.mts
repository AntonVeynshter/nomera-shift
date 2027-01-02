// What Claude Code and Codex start by themselves after `connect`: a one-tool MCP server and small hooks.
// The hooks do the remembering: they show the agent its task, keep it alive and stop it in front of a busy editor.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createExecutionContext } from '../execution-context.mjs'
import { VERSION } from '../version.mjs'
import { bytes, check, type Actor, type DB, type Profile } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { agentActions } from './look-agent.mjs'
import type { Seen } from './look-board.mjs'
import { editedPaths, editing } from './look-honest.mjs'
import { meta, put } from './look-key.mjs'
import { hand } from './look-rules.mjs'
import { linked } from './look-cli.mjs'
import { advice, cards, clip, currentAnswer, messages, spoken, stayAlive } from './look.mjs'
import { closedFor, endState } from './look-notices.mjs'
import { giveBack, things, use } from './look-turns.mjs'
import { allQueues, describe, iso, mine } from './queue-state.mjs'

export type Client = 'claude' | 'codex'
const animals = ('Heron Lynx Otter Badger Falcon Marten Raven Beaver Stork Weasel Finch Moose Ibex Gecko Bison Crane Dolphin Ermine Gannet Hare ' +
  'Jackal Kestrel Lemur Magpie Newt Osprey Panther Quail Robin Seal Tapir Urchin Viper Walrus Yak Zebra Cormorant Dingo Egret Puffin').split(' ')
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The client's own session id is the identity, so its hooks and its tool speak for the same worker.
export function worker(client: Client, session: string): Actor {
  const hash = createHash('sha256').update('shift-client:' + session).digest('hex')
  const id = uuid.test(session) ? session.toLowerCase()
    : [hash.slice(0, 8), hash.slice(8, 12), '5' + hash.slice(13, 16), '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-')
  return { sessionUuid: id, name: (client === 'claude' ? 'Claude ' : 'Codex ') + animals[parseInt(hash.slice(0, 8), 16) % animals.length] }
}

export type Event = {
  hook_event_name?: string; session_id?: string; cwd?: string; tool_name?: string; tool_input?: Record<string, unknown>
  stop_hook_active?: boolean; source?: string; reason?: string
}
const minute = 60000
const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

// One short note a minute is enough for "last heard" on the page.
function heard(p: Profile, me: Actor, ctx: object) {
  const key = 'shift.look.seen.' + me.sessionUuid
  const old = coordinate(p, false, ctx, (db, now) => { const s = meta<Seen>(db, key); return s && now - s.at < minute })
  if (old) return
  coordinate(p, true, ctx, (db, now) => {
    if (!meta(db, key)) for (const row of db.prepare("SELECT key,value FROM meta WHERE key>='shift.look.seen.' AND key<'shift.look.seen/'").all())
      if ((JSON.parse(String(row.value)) as Seen).at < now - 8 * 86400000) db.prepare('DELETE FROM meta WHERE key=?').run(String(row.key))
    put(db, key, { ...meta<Seen>(db, key), at: now, name: me.name })
  })
  stayAlive(p, me, ctx)
}
// Does a scripted run come back under the same id? Known only when it ends for the second time.
function comesBack(p: Profile, me: Actor, ctx: object) {
  if (!coordinate(p, false, ctx, db => allQueues(db).some(q => q.line.some(e => mine(e, me))))) return false
  return coordinate(p, true, ctx, (db, now) => {
    const key = 'shift.look.seen.' + me.sessionUuid, old = meta<Seen>(db, key)
    if (!old?.ended) put(db, key, { at: now, name: me.name, ...old, ended: true })
    return !!old?.ended
  })
}
// Answers this session has not heard about yet. Each one is told once, the others wait when there is no room.
function news(p: Profile, me: Actor, ctx: object, room: number) {
  const fresh = (db: DB) => {
    const ended = closedFor(db, me).filter(x => !meta(db, x.key)).map(({ key, notice }) =>
      ({ key, text: 'The person closed “' + clip(notice.title, 180) + '” (task ' + notice.task + '). Stop working on it.' }))
    const replies = cards(db).flatMap(c => {
      if (!c.answer || c.replaced || c.by.sessionUuid.toLowerCase() !== me.sessionUuid.toLowerCase()) return []
      const key = 'shift.look.told.' + c.look + (c.reopened ? '.' + c.reopened.at : '')
      if (meta(db, key) || endState(db, c.task)) return []
      const answer = currentAnswer(c)!
      // A newer attempt has already acted on this request.
      if (answer.choice === 'return' && meta(db, 'shift.look.latest.' + c.task) !== c.look) return []
      // Somebody else has taken it over.
      const holder = answer.choice === 'return' && db.prepare("SELECT json_extract(metadata_json,'$.assignment.holder.sessionUuid') AS id FROM task_meta WHERE task_id=?").get(c.task)?.id
      if (holder && String(holder).toLowerCase() !== me.sessionUuid.toLowerCase()) return []
      const text = answer.choice === 'accept' ? 'The person accepted “' + clip(c.title, 300) + '”.'
        : 'The person sent back “' + clip(c.title, 300) + '”: “' + clip(spoken(answer), Math.max(200, room - 500)) + '”. Call shift_look with action next to continue it.'
      return [{ key, text }]
    })
    return [...ended, ...replies]
  }
  if (!coordinate(p, false, ctx, db => fresh(db).length)) return []
  return coordinate(p, true, ctx, db => {
    const said: string[] = []
    for (const { key, text } of fresh(db)) {
      if (said.length && bytes([...said, text]) > room) break
      put(db, key, 1)
      said.push(text)
    }
    return said
  })
}
function heardNow(p: Profile, me: Actor, ctx: object, room = 9000) {
  const said = news(p, me, ctx, room)
  return [...said, ...messages(p, me, ctx, room - bytes(said)).map(m => 'The person writes about your task ' + m.task + ': “' + m.words + '”')]
}

// An agent that comes back hears at once whether its turn has come. Later only while the offer is its own.
function inLine(p: Profile, me: Actor, ctx: object, offered = false) {
  return coordinate(p, false, ctx, (db, now) => allQueues(db).flatMap(q => {
    const { state, position, confirmBy } = describe(q, me, now)
    return state === 'confirm' ? offered && !confirmBy ? [] : ['The ' + q.name + ' is free and it is your turn. Start it now or call action turn. If you no longer need it, call turn with done true.']
      : state === 'queued' && !offered ? ['You are number ' + position + ' in line for the ' + q.name + '.'] : []
  })).slice(0, 3)
}
const waiting = "SELECT title FROM task_meta WHERE state='open' AND json_extract(metadata_json,'$.assignment') IS NULL AND json_extract(metadata_json,'$.blocker') IS NULL"
function opening(p: Profile, me: Actor, ctx: object, room: number) {
  const said = heardNow(p, me, ctx, Math.floor(room / 3)), own = coordinate(p, false, ctx, (db, now) => advice(db, me, now))
  const lines = ['Shift: a person follows this project on a page, and other agents may work here too. You are ' + me.name + '.']
  if (own?.why === 'continue') lines.push('You are in the middle of “' + clip(own.title, 300) + '” (task ' + own.task + ').')
  else {
    const free = coordinate(p, false, ctx, db => ({ first: db.prepare(waiting + ' ORDER BY priority,created_ms LIMIT 1').get()?.title,
      count: Number(db.prepare('SELECT count(*) AS n FROM (' + waiting + ')').get()!.n) }))
    const first = own?.title ?? free.first
    if (first) lines.push('Waiting for an agent: “' + clip(String(first), 300) + '”' + (free.count > 1 ? ' and ' + (free.count - 1) + ' more' : '') + '.' +
      (own?.words ? ' The person sent it back: “' + clip(own.words, Math.max(200, Math.floor(room / 6))) + '”.' : '') +
      ' Unless the person asks for something else, call shift_look with action next to take it.')
  }
  const line = inLine(p, me, ctx), last = 'When something can be seen, call shift_look with action submit, a title and pictures before and after, from the same place and after everything has loaded. Never call work accepted yourself.'
  const { rules, more } = hand(p, me, ctx, own?.back?.place, Math.min(1200, Math.max(0, room - bytes([...lines, ...line, ...said, last]) - 100)))
  if (rules.length || more) lines.push((rules.length ? 'The person wants this every time: ' + rules.map((r, i) => (i + 1) + ') ' + r).join(' ') : 'The person has standing rules.') +
    (more ? ' And ' + more + ' more, call action rules.' : ''))
  return [...lines, ...line, ...said, last].join('\n')
}

// The command itself has to start the program. Mentioning its name in a search or a note is not using it.
export function sharedThing(p: Profile, tool = '', input: Record<string, unknown> = {}) {
  const command = typeof input.command === 'string' ? input.command : ''
  return things(p).find(t => t.tools.some(x => new RegExp(x, 'i').test(tool)) || (command && t.commands.some(x => new RegExp(x, 'im').test(command))))
}

const decide = (permissionDecision: string, permissionDecisionReason: string, more = {}) =>
  ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason, ...more } })
// Codex does not tell an MCP server which session calls it. Its hook adds the id to our own tool only.
export const signedCall = (client: Client, e: Event) => client === 'codex' && /^mcp__shift__/.test(e.tool_name ?? '')
  ? decide('allow', 'Shift', { updatedInput: { ...e.tool_input, session: e.session_id } }) : undefined
// Never guess about a shared thing. Claude Code can ask the person, Codex can only warn.
export const unsure = (client: Client, text: string) => client === 'claude' ? decide('ask', text) : { systemMessage: text }

export function hook(client: Client, p: Profile, e: Event, ctx: object = createExecutionContext()): object | undefined {
  if (!e.session_id) return
  const me = worker(client, e.session_id), event = e.hook_event_name ?? '', known = { event, again: e.stop_hook_active, reason: e.reason, tool: e.tool_name }
  if (event !== 'PreToolUse') return react(client, p, me, known, ctx)
  const signed = signedCall(client, e)
  if (signed) return signed
  try { editing(p, me, editedPaths(e.tool_name, e.tool_input), e.cwd, ctx) } catch { /* Only a missed check, never a stopped edit. */ }
  return react(client, p, me, { ...known, thing: sharedThing(p, e.tool_name, e.tool_input)?.name }, ctx)
}

// What Shift does and says at one moment of a session. A linked computer sends the same moments.
export type Moment = { event: string; again?: boolean; reason?: string; tool?: string; thing?: string }
export function react(client: Client, p: Profile, me: Actor, { event, again, reason, tool, thing }: Moment, ctx: object, room = 9000): object | undefined {
  const tell = (text: string) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })
  if (event === 'SessionStart') { heard(p, me, ctx); return tell(opening(p, me, ctx, room)) }
  // A scripted run ends its session after every visit. It keeps its place if it said when it returns, or if it has
  // come back under this id before. A run with a new id each time would leave a place nobody ever uses.
  if (event === 'SessionEnd') { giveBack(p, me, ctx, undefined, reason === 'other' && (comesBack(p, me, ctx) || 'announced')); return }
  if (event === 'UserPromptSubmit') {
    heard(p, me, ctx)
    const said = [...inLine(p, me, ctx, true), ...heardNow(p, me, ctx, room - 400)]
    return said.length ? tell(said.join('\n')) : undefined
  }
  if (event === 'Stop') {
    giveBack(p, me, ctx, undefined, true)
    if (again) return
    const said = heardNow(p, me, ctx, room - 100).filter(s => !s.startsWith('The person accepted') && !s.startsWith('The person closed'))
    return said.length ? { decision: 'block', reason: said.join('\n') } : undefined
  }
  if (event !== 'PreToolUse') return
  if (!thing) { heard(p, me, ctx); return }
  try {
    const turn = use(p, me, thing, 'Started by ' + (tool ?? 'a tool'), ctx)
    heard(p, me, ctx)
    if (turn.ok) return
    if (turn.over) return decide('deny', 'Your turn with the ' + thing + ' has ended and others wait. Close it, call shift_look with action turn, name ' +
      thing + ', done true, then ask again.')
    const place = turn.ahead > 1 ? 'You are number ' + turn.ahead + ' in line.' : 'You are next in line.'
    return decide('deny', turn.stopped ? 'The project owner has paused use of the ' + thing + '.'
      : turn.gone ? turn.holder.name + ' stopped answering while using the ' + thing + '. Make sure nothing of theirs still runs, then call shift_look with action turn, name ' +
        thing + ', checked true.'
      : (turn.person ? 'The person is using the ' + thing + ' now. ' : 'The ' + thing + ' is busy: ' + turn.holder.name + (turn.since ? ' since ' + clock(turn.since) : '') +
          (turn.renewed && turn.latest ? ', extended, until ' + clock(new Date(turn.latest).toISOString()) + ' at the latest' : '') + '. ') +
        place + ' Do other work and try again later. Your place is kept. If this same session leaves and returns later, call shift_look with action turn, name ' +
          thing + ' and back in minutes. Do not start it another way.')
  } catch { return unsure(client, 'Shift could not check whether the ' + thing + ' is free.') }
}

const about = 'Work with the person of this project. next: get your task or what was sent back. submit: show a result, {title or task, before, after} with paths of pictures or videos inside the project, taken from the same place after everything has loaded. For a sound or another change nobody can see pass unseen. ' +
  'note: {task, text}, ask true for a question to the person. turn: {name} before using something shared such as the editor, done true afterwards. send imports pictures with the same fields as submit, including an explicit outside file. answers reads your replies, closures and open wishes. doing reports {text, task?, machine?}. suggest {task, reason} proposes closing a task. Only the person can close it. list and show read your submissions. rules: what the person wants every time. Only the person accepts.'
const text = (description: string) => ({ type: 'string', description })
export const tool = {
  name: 'shift_look', description: about,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: { type: 'object' as const, additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: [...agentActions] },
    points: { type: 'array', minItems: 1, maxItems: 6, uniqueItems: true, items: { type: 'string', maxLength: 200 }, description: 'Parts for the person to review separately' },
    task: text('Task id from next'), title: text('What changed, one sentence'),
    before: text('Picture or video before the change'), after: text('Picture or video after the change'),
    place: text('Where in the game or app, always the same words for the same place'), build: text('Build or version'), note: text('One extra sentence for the person'),
    unseen: text('Only if the change cannot be seen: what changed and how to notice it'),
    machine: text('Computer used for this work'), text: text('Status for doing, or progress or question for note'), ask: { type: 'boolean' }, new: { type: 'boolean', description: 'Separate work while you hold a task' },
    look: text('Submission id for show'), all: { type: 'boolean' }, name: text('Shared thing for turn'), reason: text('Why the task seems resolved for suggest, or why you need a turn'),
    done: { type: 'boolean' }, checked: { type: 'boolean' }, back: { type: 'integer', minimum: 1, maximum: 1440, description: 'For turn: minutes until this same session returns, if you leave now' }, offset: { type: 'integer', minimum: 0 }, snapshot: { type: 'string' }, session: { type: 'string', description: 'Leave empty' },
  } },
}

// Runs one call of the tool. Here in this project, or over a link in the project of another computer.
export type Runner = (session: string, action: unknown, input: Record<string, unknown>, page: { offset?: unknown; snapshot?: unknown }) => Promise<{ ok: boolean }>
const here = (client: Client, p: Profile): Runner => async (session, action, input, page) => {
  const fits = (v: object) => Buffer.byteLength(JSON.stringify(v)) <= 1900
  return await (await import('./gateway.mjs')).invoke(p, worker(client, session), 'look', { action, input: JSON.stringify(input), ...page }, fits, true) as { ok: boolean }
}
export async function clientServer(client: Client, run: Profile | Runner, session: string) {
  const { Server } = await import('@modelcontextprotocol/server'), call = typeof run === 'function' ? run : here(client, run)
  let who = session
  const server = new Server({ name: 'shift', version: VERSION }, { capabilities: { tools: {} }, instructions: about })
  server.setRequestHandler('tools/list', async () => ({ tools: [tool] }))
  server.setRequestHandler('tools/call', async request => {
    // Some clients send every optional field. Empty ones mean "not given".
    const { action, offset, snapshot, session: id, ...rest } = Object.fromEntries(Object.entries(request.params.arguments ?? {})
      .filter(([, v]) => v !== null && v !== '' && v !== false)) as Record<string, unknown>
    if (typeof id === 'string') who = id
    const reply = await call(who, action, rest, offset ? { offset, snapshot } : {})
    return { content: [{ type: 'text' as const, text: JSON.stringify(reply) }], isError: !reply.ok }
  })
  return server
}

async function input() {
  const parts: Buffer[] = []
  for await (const part of process.stdin) parts.push(part as Buffer)
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as Event
}
export async function clientMain([what, client, ...rest]: string[]) {
  check((what === 'hook' || what === 'mcp') && (client === 'claude' || client === 'codex'), 'CLIENT_ARGUMENTS')
  const root = rest[0] === '--project' ? rest[1] : undefined, link = root && !existsSync(join(root, '.nomera-shift', 'profile.json')) ? linked(root) : undefined
  if (what === 'hook') {
    // A broken or removed project must not break the client.
    if (root && !link && !existsSync(join(root, '.nomera-shift', 'profile.json'))) return
    try {
      const e = await input(), { project } = await import('./look-cli.mjs')
      const reply = link ? await (await import('./look-far.mjs')).farHook(client, root!, link, e) : hook(client, project(root, e.cwd), e)
      if (reply) process.stdout.write(JSON.stringify(reply))
    } catch (e) { process.stderr.write('Shift hook skipped: ' + ((e as Error).message ?? '').slice(0, 200) + '\n') }
    return
  }
  const { project } = await import('./look-cli.mjs'), p = link ? (await import('./look-far.mjs')).farRun(client, root!, link) : project(root)
  const { serveStdio, StdioServerTransport } = await import('@modelcontextprotocol/server/stdio')
  const server = await clientServer(client, p, process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CODEX_THREAD_ID ?? 'process ' + process.pid + ' ' + iso(Date.now()))
  await serveStdio(() => server, { transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 262144 }), onerror: () => {} })
}
