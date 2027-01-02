import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { addTask, answer, card, say } from '../../src/workers/look.mjs'
import { person } from '../../src/workers/look-key.mjs'
import { active } from '../../src/workers/look-now.mjs'
import { dot, ready, type Any } from './looks-setup.mts'

// Each call starts a separate process. No session ID is inherited from the fixture.
async function commands(t: TestContext) {
  const f = await ready(t)
  const run = async (...args: string[]) => {
    const { output, code, error } = await new Promise<{ output: string; code: number | string; error: string }>(done =>
      execFile(process.execPath, [resolve('bin/nomera-shift.mjs'), 'look', ...args], {
        cwd: f.root, encoding: 'utf8', windowsHide: true, timeout: 60000,
      }, (e, output, error) => done({ output, code: e ? e.code ?? -1 : 0, error })))
    assert.ok(output && Buffer.byteLength(output) <= 2048, error || output)
    assert.equal(output.trimEnd().split('\n').length, 1)
    const result = JSON.parse(output) as Any
    assert.equal(code, result.ok ? 0 : 1, error || output)
    if (!result.ok) assert.match(result.error.say, /\w+/)
    return result
  }
  const get = (look: string) => coordinate(f.profile(), false, createExecutionContext(),
    (db: Parameters<typeof card>[0]) => card(db, look)!)
  const now = () => coordinate(f.profile(), false, createExecutionContext(), active)
  return { ...f, run, get, now }
}

test('send takes outside pictures, repeats points and shares the same answers as the tool', async t => {
  const { run, profile, parent, root, connect, get, see } = await commands(t)
  const after = join(parent, 'after the change.png')
  writeFileSync(after, dot(57))
  const send = ['send', 'The pier', '--after', after, '--before', 'p0.png', '--place', 'Harbour',
    '--build', 'Dusk', '--point', 'Light', '--point', 'Colour', '--agent', 'Wren', '--project', root]
  const first = await run(...send)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal((await run(...send)).replayed, true)
  assert.deepEqual(see().waiting[0]!.points, ['Light', 'Colour'])
  const by = get(first.look).by
  assert.equal(by.name, 'Wren')
  assert.match(by.sessionUuid, /^[a-f0-9-]{36}$/)
  answer(profile(), { look: first.look, choice: 'return', review: { decisions: [
    { point: 'Light', good: true }, { point: 'Colour', good: false, words: 'Use amber' },
  ] } }, 'page')
  say(profile(), first.task, 'Leave the railing alone')
  const mine = await run('answers', '--agent', 'Wren')
  assert.equal(mine.items.length, 1)
  assert.equal(mine.items[0].look, first.look)
  assert.match(JSON.stringify(mine), /Use amber/)
  assert.match(JSON.stringify(mine), /Leave the railing alone/)
  const tool = await connect(by)
  assert.deepEqual(await tool('answers'), mine)
  const other = await run('answers', '--agent', 'Robin')
  assert.deepEqual(other.items, [])
  assert.doesNotMatch(JSON.stringify(other), /Use amber|Leave the railing alone/)
  writeFileSync(join(root, 'p2.png'), dot(80))
  const again = await run('send', 'Warmer', '--task', first.task, '--after', 'p2.png', '--agent', 'Wren')
  assert.equal(again.task, first.task)
  assert.equal(again.attempt, 2)
  assert.deepEqual(get(again.look).by, by)
})

test('two first calls share one identity, and an explicit ID does not replace it', async t => {
  const { run, get, fox } = await commands(t)
  const send = (name: string, ...args: string[]) => run('send', name, '--unseen', 'Time the loading screen', '--agent', 'Swift', ...args)
  const [a, b] = await Promise.all([send('Faster loading'), send('Faster saving')])
  assert.ok(a.ok && b.ok, JSON.stringify([a, b]))
  assert.notEqual(a.task, b.task)
  assert.deepEqual(get(a.look).by, get(b.look).by)
  const explicit = await send('Faster restore', '--agent-id', fox.sessionUuid)
  assert.equal(get(explicit.look).by.sessionUuid, fox.sessionUuid)
  assert.notEqual(get(a.look).by.sessionUuid, fox.sessionUuid)
  assert.deepEqual(get((await send('Faster startup')).look).by, get(a.look).by)
})

test('doing reaches the overview with the right machine and cannot take a task', async t => {
  const { run, fox, profile, connect, now } = await commands(t)
  assert.equal((await run('doing', 'Measuring load times', '--agent', 'Robin')).ok, true)
  const free = now().find((row: { who: string }) => row.who === 'Robin')
  assert.equal(free?.doing, 'Measuring load times')
  assert.equal(free?.machine, hostname())
  const { task } = addTask(profile(), 'Check shadows')
  const tool = await connect()
  assert.equal((await tool('next')).task, task)
  const wrong = await run('doing', 'Ignore this update', '--agent', 'Robin', '--task', task)
  assert.equal(wrong.error.code, 'TASK_HELD_BY_ANOTHER')
  const written = await run('doing', 'Checking shadows', '--task', task, '--machine', 'Studio',
    '--agent', fox.name, '--agent-id', fox.sessionUuid)
  assert.equal(written.ok, true, JSON.stringify(written))
  const activeTask = now().find((row: { task?: string }) => row.task === task)
  assert.equal(activeTask?.machine, 'Studio')
  assert.equal(activeTask?.doing, 'Checking shadows')
})

test('a long answers reply can be continued without JSON input and refuses a stale page', async t => {
  const { run, connect, profile, fox } = await commands(t)
  const tool = await connect()
  const send = async (n: number) => {
    const { look } = await tool('send', { title: 'Loading ' + n, new: true, unseen: 'Measure the delay' })
    answer(profile(), { look, choice: 'return', words: 'Second pass ' + n + ' ' + 'x'.repeat(450) }, 'page')
  }
  for (let i = 0; i < 5; i++) await send(i)
  const read = (...page: string[]) => run('answers', '--agent', fox.name, '--agent-id', fox.sessionUuid, ...page)
  const first = await read()
  assert.equal(first.encoding, 'json-fragment')
  const next = (fragment: Any) => read('--offset', String(fragment.nextOffset), '--snapshot', fragment.snapshot)
  let page = first, text = first.text
  while (page.nextOffset !== null) {
    const part = await next(page)
    assert.ok(part.ok && part.offset === page.nextOffset && part.offset > page.offset, JSON.stringify(part))
    text += part.text
    page = part
  }
  assert.equal(JSON.parse(text).items.length, 5)
  await send(5)
  assert.equal((await next(first)).error.code, 'STALE_PAGE')
})

test('short commands explain bad input and cannot assume the human role', async t => {
  const { run, profile, see, owner } = await commands(t)
  const by = coordinate(profile(), true, createExecutionContext(), (db: Parameters<typeof person>[0]) => person(db, profile()))
  for (const args of [
    ['answers'], ['answers', '--agent', 'Person'], ['answers', '--agent', 'Fox', '--agent-id', 'not-an-id'],
    ['answers', '--agent', 'Fox', '--agent-id', by.sessionUuid], ['doing', 'Working', '--agent', 'Fox', '--agent-id', owner.sessionUuid],
    ['send', 'Boat', '--agent', 'Fox', '--after'], ['send', 'Boat', '--agent', 'Fox', '--after', 'p1.png', '--point', ' '],
    ['send', 'Boat', '--agent', 'Fox', '--after', 'p1.png', '--point', 'Lamp', '--point', 'lamp'],
    ['send', 'Boat', '--after', 'p1.png', '--agent', 'Fox', '--accept', 'yes'],
    ['doing', '   ', '--agent', 'Fox'], ['doing', 'Checking', '--agent', 'Fox', '--machine', '--task', 'x'],
    ['answers', '--agent', 'Fox', '--agent', 'Owl'], ['answers', '--agent', 'Fox', '--offset', '1'],
  ]) assert.equal((await run(...args)).ok, false, args.join(' '))
  assert.equal(see().waiting.length, 0)
})
