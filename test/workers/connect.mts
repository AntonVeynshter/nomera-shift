import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { hook, sharedThing, tool, worker } from '../../src/workers/client.mjs'
import { editor } from '../../src/workers/connect.mjs'
import { addTask, answer, next, say, submit } from '../../src/workers/look.mjs'
import { project } from '../../src/workers/look-cli.mjs'
import { png } from '../../src/workers/look-fixture.mjs'

const bin = join(import.meta.dirname, '../../bin/nomera-shift.mjs')
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', timeout: 60000 })
function files(root: string) {
  const all: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), part = relative(root, path).replaceAll('\\', '/')
      if (part === '.nomera-shift' || part.startsWith('.git/') && part !== '.git/info' && !part.startsWith('.git/info/')) continue
      if (statSync(path).isDirectory()) walk(path)
      else all[part] = readFileSync(path, 'utf8')
    }
  }
  walk(root)
  return all
}
function folder(t: TestContext) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'connect check '))), root = join(parent, 'my game')
  mkdirSync(root)
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const git = (...a: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: 'pipe' })
  return { parent, root, git }
}

test('connect shows first, applies only with consent, repeats without changes and returns every byte', t => {
  const { root, git } = folder(t)
  git('init', '-q')
  writeFileSync(join(root, 'CLAUDE.md'), '# My rules\r\nKeep it small.')
  mkdirSync(join(root, '.claude'))
  writeFileSync(join(root, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Bash(ls)"]},"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}}')
  writeFileSync(join(root, '.mcp.json'), '{ "mcpServers": { "other": { "command": "x" } } }')
  git('add', '.mcp.json', 'CLAUDE.md'); git('commit', '-qm', 'one')
  const before = files(root)
  const look = run(root, 'connect', '--claude', '--codex')
  assert.equal(look.status, 0, look.stderr)
  assert.match(look.stdout, /Nothing was changed/)
  assert.match(look.stdout, /new {5}\.codex/)
  assert.deepEqual(files(root), before)
  assert.equal(existsSync(join(root, '.nomera-shift')), false)

  const done = run(root, 'connect', '--claude', '--codex', '--yes')
  assert.equal(done.status, 0, done.stderr + done.stdout)
  assert.match(done.stdout, /Connected: Claude Code and Codex\. A test call worked/)
  const after = files(root), settings = JSON.parse(after['.claude/settings.local.json']!), mcp = JSON.parse(after['.mcp.json']!)
  assert.deepEqual(Object.keys(mcp.mcpServers), ['other', 'shift'])
  assert.equal(settings.hooks.Stop.length, 2)
  assert.deepEqual(settings.permissions.allow, ['Bash(ls)', 'mcp__shift__shift_look'])
  assert.match(after['CLAUDE.md']!, /^# My rules\r\nKeep it small\.\n\n<!-- shift:start -->/)
  // Files the team already shares stay visible to Git, the new local ones do not.
  assert.equal(git('status', '--porcelain').includes('.codex'), false)
  assert.match(git('status', '--porcelain'), / M \.mcp\.json/)
  assert.match(run(root, 'connect', '--claude', '--codex', '--yes').stdout, /already connected/)
  assert.deepEqual(files(root), after)

  assert.match(run(root, 'connect', '--undo').stdout, /Nothing was changed/)
  assert.deepEqual(files(root), after)
  assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
  assert.deepEqual(files(root), before)
  assert.equal(existsSync(join(root, '.codex')), false)
})

test('undo keeps what was edited after connecting', t => {
  const { root } = folder(t)
  assert.equal(run(root, 'connect', '--claude', '--codex', '--yes').status, 0)
  const settings = join(root, '.claude', 'settings.local.json'), v = JSON.parse(readFileSync(settings, 'utf8'))
  writeFileSync(settings, JSON.stringify({ ...v, model: 'mine' }))
  writeFileSync(join(root, 'AGENTS.md'), readFileSync(join(root, 'AGENTS.md'), 'utf8') + '\nMy own line\n')
  writeFileSync(join(root, '.codex', 'config.toml'), 'model = "mine"\n' + readFileSync(join(root, '.codex', 'config.toml'), 'utf8'))
  assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { model: 'mine' })
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8').trim(), 'My own line')
  assert.equal(readFileSync(join(root, '.codex', 'config.toml'), 'utf8').trim(), 'model = "mine"')
  assert.equal(existsSync(join(root, '.mcp.json')), false)
})

// Everything a user may add between two calls of connect. It has to survive --undo, whoever made the file.
test('connecting again and then undoing keeps every line the user wrote in between', t => {
  const made: Record<string, string> = { '.mcp.json': '{"mcpServers":{"first":{"command":"x"}}}', '.claude/settings.local.json': '{"permissions":{"allow":["Bash(ls)"]}}',
    '.codex/config.toml': 'model = "one"\n', 'CLAUDE.md': '# My game\n\nOriginal line.\n', 'AGENTS.md': '# Agents\n' }
  for (const existed of [false, true]) for (const second of ['same', 'moved', 'shared'] as const) {
    const { root, git } = folder(t), at = (f: string) => join(root, f), what = existed + ' ' + second
    git('init', '-q')
    for (const [f, text] of Object.entries(existed ? made : {})) { mkdirSync(join(at(f), '..'), { recursive: true }); writeFileSync(at(f), text) }
    const start = files(root)
    assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
    if (second !== 'shared') assert.equal(run(root, 'connect', '--claude', '--codex', '--yes').status, 0)
    const all = files(root)
    assert.match(run(root, 'connect', ...(second === 'shared' ? ['--claude'] : ['--claude', '--codex']), '--yes').stdout, /already connected/, what)
    assert.deepEqual(files(root), all, 'nothing to change, nothing touched: ' + what)

    const change = (f: string, edit: (v: any) => void) => { const v = JSON.parse(readFileSync(at(f), 'utf8')); edit(v); writeFileSync(at(f), JSON.stringify(v)) }
    change('.claude/settings.local.json', v => { v.permissions.allow.push('Bash(npm test:*)'); v.hooks.Stop.push({ hooks: [{ type: 'command', command: 'say done' }] }); v.hooks.Notification = [{ hooks: [{ type: 'command', command: 'say hi' }] }]; v.model = 'mine' })
    change('.mcp.json', v => { v.mcpServers.mine = { command: 'y' } })
    change('.nomera-shift/profile.json', v => { v.ownSetting = { kept: true } })
    writeFileSync(at('CLAUDE.md'), readFileSync(at('CLAUDE.md'), 'utf8') + '\n# Three weeks of my own notes\n')
    writeFileSync(at('.git/info/exclude'), readFileSync(at('.git/info/exclude'), 'utf8') + '/my-secrets/\n')
    if (second !== 'shared') {
      writeFileSync(at('.codex/config.toml'), readFileSync(at('.codex/config.toml'), 'utf8') + '\n[mcp_servers.mine]\ncommand = "z"\n')
      writeFileSync(at('AGENTS.md'), 'My first line\n' + readFileSync(at('AGENTS.md'), 'utf8'))
    }
    // Shift moved to another folder, or a later version words its rules differently: every own part is written anew.
    if (second === 'moved') for (const [f, text] of Object.entries(files(root))) if (!f.startsWith('.git/'))
      writeFileSync(at(f), text.replaceAll('bin/nomera-shift.mjs', 'old/bin/nomera-shift.mjs').replaceAll('bin\\\\nomera-shift.mjs', 'old\\\\bin\\\\nomera-shift.mjs').replace('Then take other work.', 'Then rest.'))
    const again = run(root, 'connect', '--claude', '--codex', ...(second === 'shared' ? ['--shared', 'editor=MyEngine'] : []), '--yes')
    assert.equal(again.status, 0, again.stderr)
    if (second === 'shared') assert.equal(run(root, 'connect', '--claude', '--codex', '--shared', 'stand=Bench', '--yes').status, 0)
    assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)

    const settings = JSON.parse(readFileSync(at('.claude/settings.local.json'), 'utf8'))
    assert.deepEqual(settings.permissions.allow, [...(existed ? ['Bash(ls)'] : []), 'Bash(npm test:*)'], what)
    assert.deepEqual([Object.keys(settings.hooks).sort(), settings.hooks.Stop.length, settings.model], [['Notification', 'Stop'], 1, 'mine'], what)
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(at('.mcp.json'), 'utf8')).mcpServers), [...(existed ? ['first'] : []), 'mine'], what)
    assert.deepEqual(JSON.parse(readFileSync(at('.nomera-shift/profile.json'), 'utf8')).ownSetting, { kept: true }, what)
    const md = readFileSync(at('CLAUDE.md'), 'utf8')
    assert.ok(md.includes('Three weeks of my own notes') && !md.includes('shift:start') && md.includes('Original line') === existed, what + md)
    assert.match(readFileSync(at('.git/info/exclude'), 'utf8'), /\/my-secrets\//)
    assert.doesNotMatch(readFileSync(at('.git/info/exclude'), 'utf8'), /shift:start/)
    if (second !== 'shared') {
      const toml = readFileSync(at('.codex/config.toml'), 'utf8')
      assert.ok(toml.includes('mcp_servers.mine') && !toml.includes('mcp_servers.shift') && toml.includes('model = "one"') === existed, what + toml)
      assert.match(readFileSync(at('AGENTS.md'), 'utf8'), /^My first line/)
    } else if (!existed) assert.equal(existsSync(at('AGENTS.md')), false)
    if (existed && second === 'shared') assert.equal(readFileSync(at('AGENTS.md'), 'utf8'), start['AGENTS.md'])
  }
})

test('connecting twice without own changes returns every byte too', t => {
  const { root, git } = folder(t)
  git('init', '-q')
  writeFileSync(join(root, 'CLAUDE.md'), '# My rules\r\nKeep it small.')
  writeFileSync(join(root, '.mcp.json'), '{ "mcpServers": { "other": { "command": "x" } } }')
  const before = files(root)
  assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
  assert.equal(run(root, 'connect', '--claude', '--codex', '--yes').status, 0)
  assert.equal(run(root, 'connect', '--claude', '--codex', '--shared', 'editor=MyEngine', '--yes').status, 0)
  assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
  assert.deepEqual(files(root), before)
})

// Both programs keep hooks in entries { matcher, hooks: [...] }. A hook of the user may stand in the entry of Shift.
const own = (command: string) => ({ type: 'command', command })
test('an own hook in the entry of Shift stays, whatever connect or --undo does', t => {
  const places = [['.claude/settings.local.json', '--claude'], ['.codex/hooks.json', '--codex']] as const
  for (const [file, client] of places) for (const existed of [false, true]) for (const way of ['undo', 'again', 'moved'] as const) {
    const { root } = folder(t), at = join(root, file), what = [file, existed, way].join(' ')
    const read = () => JSON.parse(readFileSync(at, 'utf8')) as any, connect = () => assert.equal(run(root, 'connect', client, '--yes').status, 0, what)
    if (existed) { mkdirSync(join(at, '..')); writeFileSync(at, JSON.stringify({ hooks: { Stop: [{ hooks: [own('say old')] }] } })) }
    connect()
    const v = read(), shift = (event: string) => v.hooks[event].find((e: any) => JSON.stringify(e).includes(' client') || JSON.stringify(e).includes('"client"'))
    for (const event of ['Stop', 'PreToolUse', 'SessionStart']) { shift(event).hooks.push(own('after ' + event)); shift(event).hooks.unshift(own('before ' + event)) }
    writeFileSync(at, JSON.stringify(v))
    const mixed = readFileSync(at, 'utf8')
    if (way === 'again') {
      assert.match(run(root, 'connect', client, '--yes').stdout, /already connected/)
      assert.equal(readFileSync(at, 'utf8'), mixed, what)
    }
    if (way === 'moved') {
      writeFileSync(at, mixed.replaceAll('nomera-shift.mjs', 'older.mjs'))
      connect()
      assert.deepEqual(read(), v, 'only the path of the Shift hook changed: ' + what)
    }
    assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
    const left = read().hooks, commands = (event: string) => left[event].flatMap((e: any) => e.hooks.map((h: any) => h.command))
    assert.deepEqual(Object.keys(left).sort(), ['PreToolUse', 'SessionStart', 'Stop'], what)
    assert.deepEqual(commands('Stop'), [...(existed ? ['say old'] : []), 'before Stop', 'after Stop'], what)
    assert.deepEqual(commands('SessionStart'), ['before SessionStart', 'after SessionStart'], what)
    // The matcher the user chose for the own hooks stays too.
    assert.deepEqual([left.PreToolUse.length, left.PreToolUse[0].matcher, commands('PreToolUse')], [1, shift('PreToolUse').matcher, ['before PreToolUse', 'after PreToolUse']], what)
  }
})

test('a matcher changed for own hooks stays theirs, and Shift gets an entry of its own', t => {
  const { root } = folder(t), at = join(root, '.claude', 'settings.local.json'), read = () => JSON.parse(readFileSync(at, 'utf8')).hooks.PreToolUse
  assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
  const v = JSON.parse(readFileSync(at, 'utf8')), all = v.hooks.PreToolUse[0].matcher
  Object.assign(v.hooks.PreToolUse[0], { matcher: 'Bash', hooks: [own('check'), ...v.hooks.PreToolUse[0].hooks, own('my client hook wrapper')] })
  writeFileSync(at, JSON.stringify(v))
  assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
  assert.deepEqual(read().map((e: any) => [e.matcher, e.hooks.length]), [['Bash', 2], [all, 1]])
  assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
  assert.deepEqual(read(), [{ matcher: 'Bash', hooks: [own('check'), own('my client hook wrapper')] }])
})

test('what the user took out or deleted stays out, and a settings file never ends empty', t => {
  for (const gone of ['entry', 'file'] as const) {
    const { root } = folder(t), at = join(root, '.mcp.json')
    writeFileSync(at, '{"mcpServers":{"mine":{"command":"x"}}}')
    writeFileSync(join(root, 'CLAUDE.md'), '# Mine\n')
    assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
    if (gone === 'file') { rmSync(at); rmSync(join(root, 'CLAUDE.md')) }
    else writeFileSync(at, JSON.stringify({ mcpServers: { shift: { command: 'old', args: ['old', 'client', 'mcp', 'claude'] } } }))
    assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
    assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
    assert.equal(existsSync(at), gone === 'entry')
    if (gone === 'entry') assert.deepEqual(JSON.parse(readFileSync(at, 'utf8')), {})
    assert.equal(existsSync(join(root, 'CLAUDE.md')), gone === 'entry')
  }
})

test('an own server that took the name of Shift stays, and own fields of the entry survive connect', t => {
  const { root } = folder(t), at = join(root, '.mcp.json'), read = () => JSON.parse(readFileSync(at, 'utf8')).mcpServers
  assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
  const v = read()
  writeFileSync(at, JSON.stringify({ mcpServers: { shift: { ...v.shift, args: v.shift.args.map((a: string) => a.replace('nomera-shift.mjs', 'older.mjs')), env: { MINE: '1' } } } }))
  assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
  assert.deepEqual(read(), { shift: { ...v.shift, env: { MINE: '1' } } })
  for (const args of [undefined, ['serve'], ['main.py', 'client', 'mcp'], ['main.py', 'client', 'mcp', '--stdio'], ['main.py', 'client', 'mcp', 'claude', '--port', '1', '2']]) {
    writeFileSync(at, JSON.stringify({ mcpServers: { shift: { command: 'mine', args } } }))
    assert.match(run(root, 'connect', '--claude', '--yes').stderr, /already set/, String(args))
  }
  const mine = { command: 'python3', args: ['main.py', 'client', 'mcp', '--stdio'], env: { EXAMPLE: 'keep' } }
  for (const servers of [{ shift: mine }, { shift: mine, other: { command: 'x' } }]) {
    rmSync(at)
    rmSync(join(root, '.nomera-shift'), { recursive: true })
    assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
    writeFileSync(at, JSON.stringify({ mcpServers: servers }))
    assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
    assert.deepEqual(read(), servers)
  }
})

test('own shared things in the profile survive connect, connect again and --undo', t => {
  const { root } = folder(t), at = join(root, '.nomera-shift', 'profile.json'), thing = (name: string, word = name) => ({ name, tools: [], commands: ['^' + word] })
  const read = () => JSON.parse(readFileSync(at, 'utf8')), names = () => (read().look?.shared ?? []).map((x: any) => x.name)
  assert.equal(run(root, 'init', '--project', root, '--id', 'own').status, 0)
  writeFileSync(at, JSON.stringify({ ...read(), look: { shared: [thing('bench'), thing('stand', 'mine')] } }))
  assert.equal(run(root, 'connect', '--claude', '--shared', 'stand=Bench', '--yes').status, 0)
  assert.deepEqual(names(), ['bench', 'stand'])
  const v = read()
  v.look.shared.push(thing('kiln'))
  writeFileSync(at, JSON.stringify(v))
  assert.equal(run(root, 'connect', '--claude', '--shared', 'press=Press', '--yes').status, 0)
  assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
  assert.deepEqual(read().look.shared.map((x: any) => [x.name, x.commands[0]]).sort(), [['bench', '^bench'], ['kiln', '^kiln'], ['stand', '^mine']])
})

test('an unreadable settings file or a foreign server of the same name stops everything', t => {
  const { root } = folder(t)
  writeFileSync(join(root, '.mcp.json'), '{ // comment\n}')
  const bad = run(root, 'connect', '--claude', '--yes')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /not plain JSON/)
  rmSync(join(root, '.mcp.json'))
  mkdirSync(join(root, '.codex'))
  writeFileSync(join(root, '.codex', 'config.toml'), '[mcp_servers.shift]\ncommand = "x"\n')
  assert.match(run(root, 'connect', '--codex', '--yes').stderr, /already set/)
  writeFileSync(join(root, '.mcp.json'), '{"mcpServers":{"shift":{"command":"mine"}}}')
  assert.match(run(root, 'connect', '--claude', '--yes').stderr, /already set/)
  assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), '{"mcpServers":{"shift":{"command":"mine"}}}')
  assert.equal(existsSync(join(root, '.nomera-shift')), false)
})

test('all worktrees of a repository get the same project', t => {
  const { root, parent, git } = folder(t)
  writeFileSync(join(root, 'a.txt'), 'a')
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one'); git('worktree', 'add', '-q', join(parent, 'two'), '-b', 'two')
  assert.equal(run(join(parent, 'two'), 'connect', '--claude', '--yes').status, 0)
  assert.equal(existsSync(join(root, '.nomera-shift', 'profile.json')), true)
  assert.equal(existsSync(join(parent, 'two', '.nomera-shift')), false)
  for (const dir of [root, join(parent, 'two')])
    assert.equal(JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')).mcpServers.shift.args.at(-1), root)
  assert.equal(git('-C', join(parent, 'two'), 'status', '--porcelain').trim(), '?? CLAUDE.md')
  assert.equal(project(undefined, join(parent, 'two')).root, root)
  assert.equal(run(root, 'connect', '--undo', '--yes').status, 0)
  assert.equal(existsSync(join(parent, 'two', '.mcp.json')), false)
})

test('only starting an editor counts as using it', () => {
  const p = { look: { shared: [editor] } } as never
  const uses = ['UnrealEditor Game.uproject', '"C:\\Program Files\\Epic Games\\UE_5.6\\Engine\\Binaries\\Win64\\UnrealEditor-Cmd.exe" Game.uproject -run=Cook',
    '& "C:\\Program Files\\Unity\\Hub\\Editor\\6000.1\\Editor\\Unity.exe" -batchmode', '/Applications/Unity/Hub/Editor/6000.1/Unity.app/Contents/MacOS/Unity -quit',
    'cd game && godot --headless --export-release', 'godot4 .', 'nohup /opt/blender/blender -b scene.blend &', 'DISPLAY=:1 blender', './Engine/Build/BatchFiles/RunUAT.sh BuildCookRun', 'open -a Unity',
    'Start-Process UnrealEditor -ArgumentList Game.uproject', 'Start-Process -FilePath "C:\\Program Files\\Epic Games\\UE_5.6\\Engine\\Binaries\\Win64\\UnrealEditor.exe"', 'cmd /c "godot ."', 'cmd.exe /c start "" godot', 'bash -c "godot --headless"',
    'timeout 600 godot --headless', 'timeout 10m blender -b x.blend', 'powershell -NoProfile -Command "& \'C:\\Unity\\Unity.exe\' -quit"',
    'Start-Process -WindowStyle Hidden -FilePath "C:\\UE\\UnrealEditor.exe"', '$p = Start-Process -FilePath "C:\\UE\\UnrealEditor.exe" -PassThru', 'timeout --signal=KILL 60 godot', '/bin/bash -c "godot"', 'bash -lc "cd game && godot"',
    'nice -n 10 godot', 'gtimeout 60 godot', '/usr/bin/timeout 60 /opt/godot/godot', 'C:\\Windows\\System32\\cmd.exe /c godot', 'start /wait godot', 'Start-Process -Verb RunAs godot']
  const not = ['grep -rn godot docs', 'ls Unity/Assets', 'cat unity.log', 'git commit -m "Update the Unity scene"', 'echo blender', 'npm run build', 'rg UnrealEditor', 'cd /games/godot/demo', 'python tools/unity_report.py', 'timeout 5 ls godot', 'bash -c "ls godot"', 'cmd /c dir Unity', 'Start-Process notepad unity.log', 'sh build.sh godot', 'bash unity_report.sh', 'sh godot-notes.sh', 'bash -x unity_report.sh', '-- Unity scene', 'Start-Process -WorkingDirectory C:\\Unity notepad', 'nice ls godot']
  for (const command of uses) assert.ok(sharedThing(p, 'Bash', { command }), command)
  for (const command of not) assert.ok(!sharedThing(p, 'Bash', { command }), command)
  // A long command must not hold up the client.
  for (const part of ['\n', '-WindowStyle ', '-c ', 'bash -c ', '$a = ', '--a=b ', '-Verb start ', '-WindowStyle 60 ', '-WorkingDirectory open ', '-Verb "" ', '/a ', 'cmd /c ', '/sh ', 'a/']) {
    const from = performance.now()
    sharedThing(p, 'Bash', { command: 'bash ' + part.repeat(20000) })
    assert.ok(performance.now() - from < 2000, JSON.stringify(part) + ' ' + (performance.now() - from))
  }
  assert.ok(sharedThing(p, 'mcp__unreal-editor__spawn', {}))
  assert.ok(!sharedThing(p, 'mcp__shift__shift_look', { action: 'next' }))
})

const said = (r: any) => r?.hookSpecificOutput?.additionalContext ?? r?.reason ?? ''
test('hooks show the task at the start, stop a second agent before the editor starts and free it at the end of the turn', t => {
  const { root } = folder(t)
  assert.equal(run(root, 'connect', '--claude', '--codex', '--yes').status, 0)
  const p = project(root), ctx = createExecutionContext, a = '6b330e7d-a0c8-43eb-9fe7-618903de207c', b = 'thread-7'
  const claude = (e: object) => hook('claude', p, { session_id: a, ...e }) as any, codex = (e: object) => hook('codex', p, { session_id: b, ...e }) as any
  const fox = worker('claude', a)
  assert.equal(fox.sessionUuid, a)
  assert.match(worker('codex', b).name, /^Codex [A-Z][a-z]+$/)
  const { task } = addTask(p, 'Warmer lamp')
  assert.match(said(claude({ hook_event_name: 'SessionStart' })), /Waiting for an agent: “Warmer lamp”/)
  next(p, fox, {}, ctx())
  assert.match(said(claude({ hook_event_name: 'SessionStart' })), /in the middle of “Warmer lamp”/)

  const start = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'godot --headless' } }
  assert.equal(claude(start), undefined)
  assert.equal(claude(start), undefined)
  const no = codex(start).hookSpecificOutput
  assert.equal(no.permissionDecision, 'deny')
  assert.match(no.permissionDecisionReason, /editor is busy: Claude [A-Z]\w+ since .+ You are next in line\. Do other work/)
  assert.equal(codex({ ...start, tool_input: { command: 'ls' } }), undefined)

  say(p, task, 'Keep the shadow')
  assert.match(said(claude({ hook_event_name: 'UserPromptSubmit' })), /“Keep the shadow”/)
  assert.equal(claude({ hook_event_name: 'UserPromptSubmit' }), undefined)
  assert.equal(claude({ hook_event_name: 'Stop' }), undefined)
  assert.equal(codex(start), undefined)

  writeFileSync(join(root, 'a.png'), png(1, 1, Buffer.from([1, 2, 3])))
  const sent = submit(p, fox, { task, after: 'a.png' }, ctx(), root) as { look: string }
  answer(p, { look: sent.look, choice: 'return', words: 'Too yellow' }, 'page')
  const stop = claude({ hook_event_name: 'Stop' })
  assert.equal(stop.decision, 'block')
  assert.match(stop.reason, /sent back “Warmer lamp”: “Too yellow”/)
  assert.equal(claude({ hook_event_name: 'Stop' }), undefined)
  assert.equal(codex({ hook_event_name: 'SessionEnd' }), undefined)
  assert.equal(claude(start), undefined)
})

test('Codex hooks add the session to the Shift tool only, and the tool speaks as that session', async t => {
  const { root } = folder(t)
  assert.equal(run(root, 'connect', '--codex', '--yes').status, 0)
  const p = project(root)
  const given = hook('codex', p, { session_id: 'thread-7', hook_event_name: 'PreToolUse', tool_name: 'mcp__shift__shift_look', tool_input: { action: 'next' } }) as any
  assert.deepEqual(given.hookSpecificOutput.updatedInput, { action: 'next', session: 'thread-7' })
  assert.equal(hook('codex', p, { session_id: 'thread-7', hook_event_name: 'PreToolUse', tool_name: 'mcp__other__x', tool_input: {} }), undefined)
  addTask(p, 'Quieter steps')
  const { Client } = await import('@modelcontextprotocol/client')
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
  const client = new Client({ name: 'check', version: '1' }, { capabilities: {} })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'client', 'mcp', 'codex', '--project', root], cwd: root, stderr: 'ignore' }))
  // Windows keeps the folder while the server runs. Close it before the folder is removed.
  try {
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(x => x.name), [tool.name])
    assert.equal(JSON.stringify(tools).includes('accept"'), false)
    const call = async (args: object) => JSON.parse(((await client.callTool({ name: 'shift_look', arguments: args as never })).content as { text: string }[])[0]!.text)
    const mine = await call({ ...given.hookSpecificOutput.updatedInput, task: null, text: '', ask: false })
    assert.equal(mine.title, 'Quieter steps')
    const { coordinate } = await import('../../src/workers/coordination.mjs')
    const { board } = await import('../../src/workers/look-board.mjs')
    assert.equal(coordinate(p, false, createExecutionContext(), (db: any, now: number) => board(p, db, now, '')).work[0]!.who, worker('codex', 'thread-7').name)
    assert.equal((await call({ action: 'accept', look: 'x' })).error.code, 'PERSON_ONLY')
  } finally { await client.close() }
})

test('a hook never breaks the client: no project, no input, wrong folder', t => {
  const { root, parent } = folder(t)
  const call = (input: string, cwd = parent) => spawnSync(process.execPath, [bin, 'client', 'hook', 'claude', '--project', root], { cwd, input, encoding: 'utf8' })
  assert.deepEqual([call('{}').status, call('{}').stdout], [0, ''])
  assert.equal(run(root, 'connect', '--claude', '--yes').status, 0)
  for (const input of ['', 'x', '{}', '{"hook_event_name":"Other","session_id":"1"}']) {
    const r = call(input)
    assert.deepEqual([r.status, r.stdout], [0, ''], input)
  }
})

test('the written hook starts in the shell of the client, also from a folder with spaces and an apostrophe', t => {
  const { parent } = folder(t), root = join(parent, "dog's game")
  mkdirSync(root)
  assert.equal(run(root, 'connect', '--claude', '--codex', '--yes').status, 0)
  const added = run(root, 'task', 'create', '--title', 'Warmer lamp', '--acceptance', 'Looks warm', '--id', 'lamp', '--request-id', 'c1',
    '--project', root, '--agent-id', '11111111-1111-4111-8111-111111111111', '--agent', 'Setup')
  assert.equal(added.status, 0, added.stderr + added.stdout)
  const windows = process.platform === 'win32'
  for (const path of ['.codex/hooks.json', '.claude/settings.local.json']) {
    const h = JSON.parse(readFileSync(join(root, path), 'utf8')).hooks.SessionStart[0].hooks[0]
    const [file, args] = h.args ? [h.command, h.args] : windows ? ['powershell', ['-NoProfile', '-Command', h.command]] : ['/bin/sh', ['-c', h.command]]
    const r = spawnSync(file, args, { cwd: root, input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1' }), encoding: 'utf8' })
    assert.equal(r.status, 0, path + r.stderr)
    assert.match(said(JSON.parse(r.stdout)), /“Warmer lamp”/, path)
  }
})
