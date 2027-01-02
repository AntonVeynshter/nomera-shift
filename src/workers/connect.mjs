// One command connects Claude Code and Codex to this project. It shows every change first and can take all of it back.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { initializeProjectState } from '../project-initialization.mjs';
import { findProject, options, Plain, program, way } from './look-cli.mjs';
import { hint } from './look-help.mjs';
import { checkouts } from './look-media.mjs';
const start = 'shift:start', end = 'shift:end';
const bin = fileURLToPath(new URL('../../bin/nomera-shift.mjs', import.meta.url));
// Matches only where a command starts: at the beginning, after ; & | ( or after a wrapper such as nohup.
// A shell counts only with a command (-c). With a script, nobody knows what it starts.
const begins = String.raw `(?:^|[;&|(\n])[^\S\n]*(?:\$\w+\s*=\s*)?(?:(?:nohup|nice|time|exec|command|sudo|xvfb-run|start|open|env|&|-(?:WindowStyle|WorkingDirectory|Verb)\s+(?:"[^"]*"|'[^']*'|[^\s"'-]\S*)|--?(?!(?:WindowStyle|WorkingDirectory|Verb)\s)\w[\w-]*(?:=\S*)?|""|\w+=\S*|\d+[smh]?|(?:[^\s"';&|]*[\\/])?(?:g?timeout|cmd(?:\.exe)?|(?:ba|z)?sh(?:\.exe)?(?=\s+(?:-\w+\s+)*-\w*c\s))|/[a-z]+|(?:pwsh|powershell)(?:\.exe)?|Start-Process|saps)\s+["']?)*(?:"(?:[^"]*[\\/])?|'(?:[^']*[\\/])?|(?:[^\s"';&|]|\\ )*[\\/])?`;
export const editor = {
    name: 'editor', tools: ['^mcp__[^_]*(?:unreal|unity|godot|blender)'],
    commands: [begins + String.raw `(?:UnrealEditor|UE4Editor|RunUAT|Unity|Godot|Blender)(?:[-_.\w]*)?(?=$|[\s"';&|)])`],
};
const rules = `Shift connects you with the person who follows this project on a page. Use the \`shift_look\` tool.

- Start with action \`next\`. It gives you your task, or work the person sent back with their words.
- When a change can be seen, save a picture before and after it inside the project and call action \`submit\`. Then take other work.
- Take both pictures from the same place, after the scene and its shaders have finished loading, and the second one after your last change.
- If nobody can see the change, such as a sound or speed, submit with \`unseen\` and say how to notice it.
- Follow the person's standing rules. \`next\` shows them, action \`rules\` lists them all. You cannot change them.
- Only the person accepts. Never say that something is accepted because you checked it yourself.
- For a question to the person use action \`note\` with \`ask\`.
- If you are told that the editor is busy, do other work. Do not start it another way.
- If you leave while you wait for it and this same session goes on later, call action \`turn\` with \`back\`, the minutes until then. It is kept for you. If your next run is a new session, do not use \`back\`.`;
function block(text, open, close, inside) {
    const from = text.indexOf(open), to = text.indexOf(close, from);
    if (from >= 0 && to >= 0) {
        const rest = text.slice(to + close.length).replace(/^\r?\n/, '');
        const kept = text.slice(0, from);
        return inside === null ? (kept.replace(/\n\n$/, '\n') + rest) : kept + open + '\n' + inside + '\n' + close + '\n' + rest;
    }
    if (inside === null)
        return text;
    return (text && !text.endsWith('\n') ? text + '\n' : text) + (text ? '\n' : '') + open + '\n' + inside + '\n' + close + '\n';
}
const markdown = (text, inside) => block(text, '<!-- ' + start + ' -->', '<!-- ' + end + ' -->', inside);
const hashed = (text, inside) => block(text, '# ' + start, '# ' + end, inside);
function json(path, text) {
    if (!text?.trim())
        return {};
    try {
        const v = JSON.parse(text.replace(/^\uFEFF/, ''));
        if (v && typeof v === 'object' && !Array.isArray(v))
            return v;
    }
    catch { /* Explained below. */ }
    throw new Plain('This file is not plain JSON, so it was left alone: ' + path + '\nNothing was changed. Correct it, then run connect again.');
}
const print = (v) => JSON.stringify(v, null, 2) + '\n';
// Exactly what connect writes, from any place the program was in. Another server may also take the words "client mcp".
const ownServer = (server) => Array.isArray(server?.args) && server.args.slice(1, 4).join(' ') === 'client mcp claude' &&
    (server.args.length === 4 || (server.args.length === 6 && server.args[4] === '--project'));
const ours = (hook) => / client hook (?:claude|codex) --project /.test([hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].join(' '));
// One entry may hold hooks of the user beside the one of Shift. Every hook is judged by itself, all others keep their
// order and their matcher. The new hook takes the place of the old one. Without a new one only Shift's hook goes.
function arrange(list, own) {
    let put = own;
    const all = list.flatMap((e) => {
        if (!Array.isArray(e?.hooks) || !e.hooks.some(ours))
            return [e];
        const now = put, others = e.hooks.filter(h => !ours(h));
        put = undefined;
        if (!others.length)
            return now ? [now] : [];
        if (!now)
            return [{ ...e, hooks: others }];
        if ((now.matcher ?? '') !== (e.matcher ?? ''))
            return [{ ...e, hooks: others }, now];
        const at = e.hooks.findIndex(ours);
        return [{ ...e, hooks: [...others.slice(0, at), ...now.hooks, ...others.slice(at)] }];
    });
    return put ? [...all, put] : all;
}
function withoutHooks(settings) {
    for (const event of Object.keys(settings.hooks ?? {})) {
        if (!Array.isArray(settings.hooks[event]))
            continue;
        settings.hooks[event] = arrange(settings.hooks[event]);
        if (!settings.hooks[event].length)
            delete settings.hooks[event];
    }
    if (settings.hooks && !Object.keys(settings.hooks).length)
        delete settings.hooks;
}
function hooks(client, root, settings) {
    const args = [bin, 'client', 'hook', client, '--project', root];
    // On Windows Codex runs hooks in PowerShell, where a quoted program needs "&". Claude Code there may have no
    // Unix shell, so it starts the program directly.
    const windows = process.platform === 'win32', word = (v) => "'" + v.replaceAll("'", windows ? "''" : "'\\''") + "'";
    const line = (windows ? '& ' : '') + [word(process.execPath), word(bin), 'client hook', client, '--project', word(root)].join(' ');
    const run = client === 'claude' && windows ? { type: 'command', command: process.execPath, args } : { type: 'command', command: line };
    const events = [['SessionStart'], ['UserPromptSubmit'],
        ['PreToolUse', client === 'claude' ? 'Bash|PowerShell|Edit|Write|NotebookEdit|mcp__.*' : 'Bash|apply_patch|mcp__.*'], ['Stop'], ['SessionEnd', undefined, client === 'codex' ? 3 : 5]];
    const wanted = new Map(events.map(([event, matcher, timeout = 15]) => [event, { ...(matcher && { matcher }), hooks: [{ ...run, timeout }] }]));
    // Shift's own hooks are replaced where they stand. Connecting again must not move anything of the user.
    settings.hooks ??= {};
    for (const event of new Set([...Object.keys(settings.hooks), ...wanted.keys()])) {
        const list = settings.hooks[event] ?? [];
        if (!Array.isArray(list))
            throw new Plain('The hooks for ' + event + ' in the settings of ' + client + ' are not a list. Nothing was changed.');
        settings.hooks[event] = arrange(list, wanted.get(event));
        if (!settings.hooks[event].length)
            delete settings.hooks[event];
    }
}
const load = (path) => { try {
    return readFileSync(path, 'utf8');
}
catch (e) {
    if (e.code === 'ENOENT')
        return null;
    throw e;
} };
function git(root, ...args) {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return r.status === 0 ? r.stdout.trim() : undefined;
}
export function installed(home = homedir()) {
    const found = ['claude', 'codex'].filter(name => existsSync(join(home, '.' + name)) ||
        (process.env.PATH ?? '').split(delimiter).some(d => ['', '.exe', '.cmd'].some(e => d && existsSync(join(d, name + e)))));
    return found.length ? found : ['claude', 'codex'];
}
// Every file as it is and as it would be. Nothing is written here.
export function plan(folder, clients, shared, link) {
    const here = realpathSync.native(folder), known = findProject(here), far = known ? undefined : findProject(here, 'link.json');
    if (link && known)
        throw new Plain('This folder has its own Shift project in ' + known + '. A linked folder must not have one.');
    if (far && !link)
        throw new Plain('This folder is linked to a project on another computer. Run connect --undo first to give it a project of its own.');
    const trees = checkouts(here), root = known ?? far ?? trees[0] ?? here;
    const changes = [];
    const edit = (path, make) => {
        const before = load(path), after = make(before);
        // The same settings in another spelling are no reason to touch a file.
        const alike = before !== null && path.endsWith('.json') && JSON.stringify(json(path, before)) === JSON.stringify(json(path, after));
        if (before !== after && !alike)
            changes.push({ path, before, after });
    };
    const places = trees.length ? trees : [root];
    if (!places.includes(root))
        places.push(root);
    for (const dir of places) {
        if (clients.includes('claude')) {
            edit(join(dir, '.mcp.json'), t => {
                const c = json(join(dir, '.mcp.json'), t), old = c.mcpServers?.shift;
                if (old && !ownServer(old))
                    throw new Plain('Another "shift" server is already set in ' + join(dir, '.mcp.json') + '. Nothing was changed.');
                c.mcpServers = { ...c.mcpServers, shift: { ...old, command: process.execPath, args: [bin, 'client', 'mcp', 'claude', '--project', root] } };
                return print(c);
            });
            edit(join(dir, '.claude', 'settings.local.json'), t => {
                const c = json(join(dir, '.claude', 'settings.local.json'), t);
                hooks('claude', root, c);
                c.enabledMcpjsonServers = [...new Set([...(c.enabledMcpjsonServers ?? []), 'shift'])];
                c.permissions = { ...c.permissions, allow: [...new Set([...(c.permissions?.allow ?? []), 'mcp__shift__shift_look'])] };
                return print(c);
            });
            // A CLAUDE.md that already includes AGENTS.md needs the rules only once.
            const both = clients.includes('codex') && /^@(?:\.\/)?AGENTS\.md\s*$/m.test(load(join(dir, 'CLAUDE.md')) ?? '');
            if (!both)
                edit(join(dir, 'CLAUDE.md'), t => markdown(t ?? '', rules));
        }
        if (clients.includes('codex')) {
            const toml = join(dir, '.codex', 'config.toml');
            edit(toml, t => {
                const rest = hashed(t ?? '', null);
                if (/^\s*\[mcp_servers\.(?:shift|"shift")\]/m.test(rest))
                    throw new Plain('Another "shift" server is already set in ' + toml + '. Nothing was changed.');
                return hashed(t ?? '', '[mcp_servers.shift]\ncommand = ' + JSON.stringify(process.execPath) + '\nargs = ' +
                    JSON.stringify([bin, 'client', 'mcp', 'codex', '--project', root]));
            });
            edit(join(dir, '.codex', 'hooks.json'), t => {
                const c = json(join(dir, '.codex', 'hooks.json'), t);
                hooks('codex', root, c);
                return print(c);
            });
            edit(join(dir, 'AGENTS.md'), t => markdown(t ?? '', rules));
        }
    }
    // Paths of this computer and Shift's own records do not belong in a commit.
    const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (common) {
        const local = ['.mcp.json', '.claude/settings.local.json', '.codex/config.toml', '.codex/hooks.json']
            .filter(f => changes.some(c => c.path === join(root, f)) || load(join(common, 'info', 'exclude'))?.includes('\n/' + f))
            .filter(f => git(root, 'ls-files', '--error-unmatch', f) === undefined);
        edit(join(common, 'info', 'exclude'), t => hashed(t ?? '', ['/.nomera-shift/', ...local.map(f => '/' + f)].join('\n')));
    }
    const profile = join(root, '.nomera-shift', 'profile.json');
    if (link)
        edit(join(root, '.nomera-shift', 'link.json'), () => print(link));
    if (known)
        edit(profile, t => {
            const c = json(profile, t), old = (c.look?.shared ?? []), wanted = shared ?? (old.length ? undefined : editor);
            if (!wanted)
                return t;
            c.look = { ...c.look, shared: [...old.filter(x => x.name !== wanted.name), wanted] };
            return print(c);
        });
    return { root, fresh: !known && !link, clients, changes, ...(link && { link }) };
}
const record = (root) => join(root, '.nomera-shift', 'connect.json');
function write(path, text) {
    if (text === null) {
        rmSync(path, { force: true });
        return;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
}
export async function apply(p, shared = editor) {
    if (p.fresh) {
        const id = basename(p.root).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 90);
        const made = await initializeProjectState(p.root, id ? { id } : {});
        if (!made.ok)
            throw made.error;
        const path = join(p.root, '.nomera-shift', 'profile.json');
        writeFileSync(path, print({ ...json(path, load(path)), look: { shared: [shared] } }));
    }
    // What `--undo` returns to: the first state of a file. If the user has edited it since the last time,
    // that is the state with these edits and without Shift's own parts.
    const old = load(record(p.root)), known = new Map((old ? JSON.parse(old) : []).map(c => [c.path, c]));
    for (const c of p.changes) {
        const last = known.get(c.path);
        // A file the user has deleted since does not come back.
        known.set(c.path, { path: c.path, after: c.after, before: !last || c.before === null ? c.before
                : c.before !== last.after ? without(c.path, c.before, last.before, last.after) : last.before });
    }
    write(record(p.root), JSON.stringify([...known.values()], null, 1) + '\n');
    for (const c of p.changes)
        write(c.path, c.after);
}
// The shared things of the profile without those that connect wrote. A thing it replaced comes back.
function ownThings(path, now, before, put) {
    const list = (t) => (json(path, t).look?.shared ?? []), text = (x) => JSON.stringify(x);
    const had = list(before), set = list(put), kept = new Set(had.map(text)), added = new Set(set.map(text).filter(x => !kept.has(x)));
    const rest = now.filter(x => !added.has(text(x)));
    return [...rest, ...had.filter(x => !set.some(s => text(s) === text(x)) && !rest.some(r => r.name === x.name))];
}
// A file without Shift's own parts. Nothing left in a file that Shift made means no file.
// `put` is what connect wrote last. Two files are only compared without it.
function without(path, now, before, put) {
    let after;
    if (path.endsWith('.md'))
        after = markdown(now, null);
    else if (path.endsWith('.toml') || basename(path) === 'exclude')
        after = hashed(now, null);
    // This file is Shift's own from the first byte.
    else if (basename(path) === 'link.json')
        after = '';
    else {
        const v = json(path, now), was = JSON.stringify(v), had = json(path, before);
        withoutHooks(v);
        if (ownServer(v.mcpServers?.shift)) {
            delete v.mcpServers.shift;
            if (!Object.keys(v.mcpServers).length)
                delete v.mcpServers;
        }
        const drop = (list, item) => list?.filter(x => x !== item);
        if (v.enabledMcpjsonServers && !had.enabledMcpjsonServers?.includes('shift')) {
            v.enabledMcpjsonServers = drop(v.enabledMcpjsonServers, 'shift');
            if (!v.enabledMcpjsonServers.length)
                delete v.enabledMcpjsonServers;
        }
        if (v.permissions?.allow && !had.permissions?.allow?.includes('mcp__shift__shift_look')) {
            v.permissions.allow = drop(v.permissions.allow, 'mcp__shift__shift_look');
            if (!v.permissions.allow.length)
                delete v.permissions.allow;
            if (!Object.keys(v.permissions).length)
                delete v.permissions;
        }
        if (basename(path) === 'profile.json' && v.look) {
            const shared = put === undefined ? [] : ownThings(path, v.look.shared ?? [], before, put);
            if (put === undefined)
                delete v.look;
            else if (shared.length)
                v.look.shared = shared;
            else {
                delete v.look.shared;
                if (!Object.keys(v.look).length)
                    delete v.look;
            }
        }
        // An empty file is not JSON. One that stood here before keeps being a file.
        after = !Object.keys(v).length ? before?.trim() ? '{}\n' : '' : JSON.stringify(v) === was ? now : print(v);
    }
    return !after.trim() && before === null ? null : after;
}
// The first state may be written back only if nothing else has come into the file since.
function onlyOurs(path, now, before) {
    const rest = without(path, now, null), old = before === null ? null : without(path, before, null);
    if (rest === null || old === null)
        return rest === old;
    return path.endsWith('.json') ? JSON.stringify(json(path, rest)) === JSON.stringify(json(path, old)) : rest.trim() === old.trim();
}
// Untouched files return byte for byte. In files edited since, only Shift's own parts go.
export function undoing(root) {
    const saved = load(record(root));
    if (!saved)
        throw new Plain('Nothing to undo: connect was not used in this project.');
    return JSON.parse(saved).flatMap(c => {
        const now = load(c.path);
        if (now === null)
            return [];
        if (now === c.after && onlyOurs(c.path, now, c.before))
            return [{ path: c.path, before: now, after: c.before }];
        const after = without(c.path, now, c.before, c.after);
        return after === now ? [] : [{ path: c.path, before: now, after }];
    });
}
const reasons = [
    [/\.mcp\.json$/, 'adds the shift_look tool'],
    [/\.claude[\\/]settings\.local\.json$/, 'allows that tool and runs Shift at five moments: start, your message, before a tool, end of an answer, end of the session'],
    [/\.codex[\\/]config\.toml$/, 'adds the shift_look tool'],
    [/\.codex[\\/]hooks\.json$/, 'runs Shift at five moments: start, your message, before a tool, end of an answer, end of the session'],
    [/\.md$/, 'a few lines of rules between two marks'],
    [/exclude$/, 'keeps these local files out of commits'],
    [/profile\.json$/, 'what counts as starting the editor'],
    [/link\.json$/, 'which project on which computer. No key and no password'],
];
function describe(root, c, details) {
    const name = relative(root, c.path) || c.path;
    const had = new Set((c.before ?? '').split('\n')), has = new Set((c.after ?? '').split('\n'));
    const gone = (c.before ?? '').split('\n').filter(l => l.trim() && !has.has(l)), added = (c.after ?? '').split('\n').filter(l => l.trim() && !had.has(l));
    const head = (c.after === null ? 'delete' : c.before === null ? 'new' : 'change').padEnd(8) + name;
    if (!details)
        return head.padEnd(40) + '  ' + (c.after === null ? '' : reasons.find(r => r[0].test(c.path))?.[1] ?? '') +
            (c.after !== null && c.before !== null ? ' (+' + added.length + (gone.length ? ' -' + gone.length : '') + ' lines)' : '');
    return [head, ...gone.map(l => '    - ' + l), ...added.map(l => '    + ' + l)].join('\n');
}
async function agreed(yes, question) {
    if (yes)
        return true;
    if (!process.stdin.isTTY) {
        console.log('\nNothing was changed. Add --yes to apply exactly this.');
        return false;
    }
    const ask = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return /^y(es)?$/i.test((await ask.question('\n' + question + ' [y/N] ')).trim());
    }
    finally {
        ask.close();
    }
}
// Start both parts once the way a client does. A wrong path shows up now, not in the first session.
function works(root, client) {
    const call = (what, input) => execFileSync(process.execPath, [bin, 'client', what, client, '--project', root], { input, encoding: 'utf8', timeout: 20000, cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const session = '00000000-0000-4000-8000-000000000000';
    const note = call('hook', JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd: root }));
    const hello = call('mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '1' } } }) + '\n');
    return note === '' && hello.includes('"name":"shift"');
}
// Asks the other computer first. A link that does not work changes no file here.
async function reach(text, own) {
    const at = text.indexOf(':'), [name, id] = [text.slice(0, at), text.slice(at + 1)];
    const { alias, project } = await import('./link-protocol.mjs');
    if (at < 1 || !alias.safeParse(name).success || !project.safeParse(id).success)
        throw new Plain('Use --link ALIAS:PROJECT, with the name from your SSH settings and the project ID from the other computer.');
    const about = await (await import('./project-link.mjs')).connect(name, id)({ action: 'about' });
    const code = about.error?.code ?? '';
    if (!about.ok)
        throw new Plain('The link does not work yet: ' + (hint(code) ?? code) + '\nNothing was changed. Check that "ssh ' + name + '" is set up with its own key and that the other computer has the same version of Shift.');
    if (about.access !== 'work')
        throw new Plain('This link may only read. The owner has to allow "work" on the other computer. Nothing was changed.');
    const shared = own ? [own] : about.shared;
    if (about.unlisted)
        console.log('The shared things of the project are too long to send. Name yours with --shared "name=program": ' + about.unlisted.join(', '));
    const link = way.safeParse({ alias: name, project: id, shared });
    if (!link.success)
        throw new Plain('The other computer describes its shared things in a way this copy does not know. Nothing was changed. Both need the same version of Shift.');
    return link.data;
}
export async function connectMain(args) {
    const o = options(args, ['yes', 'undo', 'claude', 'codex', 'details'], ['project', 'shared', 'link']), details = o.found.details === true;
    const folder = resolve(o.text('project') ?? o.rest[0] ?? '.');
    if (o.found.undo) {
        const root = findProject(folder) ?? findProject(folder, 'link.json');
        if (!root)
            throw new Plain('No Shift project here.');
        const changes = undoing(root);
        console.log('Shift will take back its changes in ' + root + '\n');
        for (const c of changes)
            console.log(describe(root, c, details));
        if (!await agreed(!!o.found.yes, 'Take these back?'))
            return;
        for (const c of changes)
            write(c.path, c.after);
        for (const dir of new Set(changes.map(c => dirname(c.path))))
            if (/[\\/]\.(?:claude|codex)$/.test(dir))
                try {
                    rmdirSync(dir);
                }
                catch { /* Not empty. */ }
        rmSync(record(root));
        if (!existsSync(join(root, '.nomera-shift', 'profile.json'))) {
            rmSync(join(root, '.nomera-shift', 'link'), { recursive: true, force: true });
            try {
                rmdirSync(join(root, '.nomera-shift'));
            }
            catch { /* Something else is in it. */ }
            console.log('\nDone. The project on the other computer is unchanged.');
            return;
        }
        console.log('\nDone. Your tasks and pictures are still in ' + join(root, '.nomera-shift') + '. Delete that folder yourself if you no longer need them.');
        return;
    }
    const clients = ['claude', 'codex'].filter(c => o.found[c]), chosen = clients.length ? clients : installed();
    let shared;
    const custom = o.text('shared');
    if (custom) {
        const [, name, words] = /^([\w .-]+)=(.+)$/.exec(custom) ?? [];
        if (!name || !words)
            throw new Plain('Use --shared "name=program", for example --shared "editor=MyEngine"');
        shared = { name, tools: ['^mcp__[^_]*(?:' + words.replace(/[^\w|]/g, '.') + ')'], commands: [begins + '(?:' + words + String.raw `)(?:[-_.\w]*)?(?=$|[\s"';&|)])`] };
        try {
            new RegExp(shared.commands[0]);
        }
        catch {
            throw new Plain('The program name is not a valid pattern: ' + words);
        }
    }
    const target = o.text('link'), link = target ? await reach(target, shared) : undefined;
    const p = plan(folder, chosen, shared, link), names = p.clients.map(c => c === 'claude' ? 'Claude Code' : 'Codex').join(' and ');
    if (!p.changes.length && !p.fresh) {
        console.log(names + ' already connected in ' + p.root);
        return;
    }
    if (p.fresh)
        console.log('In ' + p.root + '\n' + 'new     .nomera-shift'.padEnd(40) + '  tasks, answers and pictures of this project, only on this computer');
    else
        console.log('In ' + p.root + (link ? '\nWorks with the project "' + link.project + '" on another computer (' + link.alias + ')' : ''));
    for (const c of p.changes)
        console.log(describe(p.root, c, details));
    if (!details && p.changes.length)
        console.log('Add --details to see the exact lines.');
    if (!await agreed(!!o.found.yes, 'Apply these changes?'))
        return;
    await apply(p, shared);
    const failed = p.clients.filter(c => { try {
        return !works(p.root, c);
    }
    catch {
        return true;
    } });
    if (failed.length)
        throw new Plain('The files are written, but Shift did not answer a test call for ' + failed.join(' and ') + '. Run connect --undo to go back.');
    console.log('\nConnected: ' + names + '. A test call worked.' +
        (p.clients.includes('claude') ? '\n  Claude Code: start a new session in this folder and trust it if asked.' : '') +
        (p.clients.includes('codex') ? '\n  Codex: start a new session in this folder, trust it, then type /hooks once and allow the Shift hooks. Until then Codex ignores them.' : '') +
        (p.link ? '\nThe page stays on the other computer: open it there.' : '\nOpen your page:  ' + program + ' open') + '\nTake it back:    ' + program + ' connect --undo');
}
