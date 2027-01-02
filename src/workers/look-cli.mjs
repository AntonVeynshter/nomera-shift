// Commands for the person at this computer. Plain words in, plain words out.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { createExecutionContext } from '../execution-context.mjs';
import { loadProject } from '../profile-composition.mjs';
import { reason } from './core.mjs';
import { answer } from './look.mjs';
import { alias, project as projectId } from './link-protocol.mjs';
import { hint } from './look-help.mjs';
export class Plain extends Error {
}
// How this copy was started, so that printed commands can be pasted as they are.
export const program = (() => {
    const file = process.argv[1] ?? '', name = basename(file);
    if (!/\.m?js$/.test(name))
        return name || 'nomera-shift';
    const near = relative(process.cwd(), file);
    return 'node ' + (near.length < file.length ? near : file).replace(/^.* .*$/, x => '"' + x + '"');
})();
// The nearest project above this folder. Another checkout of the same repository counts as the same project.
export function findProject(cwd, file = 'profile.json') {
    const above = (from) => {
        for (let dir = from;; dir = dirname(dir)) {
            if (existsSync(join(dir, '.nomera-shift', file)))
                return dir;
            if (dirname(dir) === dir)
                return;
        }
    };
    const here = realpathSync.native(cwd), found = above(here);
    if (found)
        return found;
    try {
        const common = execFileSync('git', ['-C', here, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        return above(realpathSync.native(dirname(common)));
    }
    catch {
        return;
    }
}
// A folder can also belong to a project on another computer. Only the way there is written here.
export const way = z.strictObject({ alias, project: projectId, shared: z.array(z.strictObject({ name: z.string().min(1).max(200),
        tools: z.array(z.string().max(1000)).max(20), commands: z.array(z.string().max(2000)).max(20) })).max(20) });
export function linked(root) {
    try {
        return way.parse(JSON.parse(readFileSync(join(root, '.nomera-shift', 'link.json'), 'utf8')));
    }
    catch {
        return;
    }
}
export function project(folder, cwd = process.cwd()) {
    const root = folder ? resolve(cwd, folder) : findProject(cwd), far = root ? undefined : findProject(cwd, 'link.json'), link = far && linked(far);
    if (link)
        throw new Plain('This folder works with the project "' + link.project + '" on another computer (' + link.alias + '). Open the page and answer there.');
    if (!root)
        throw new Plain('No Shift project here. Run "' + program + ' connect" in the project folder first.');
    return loadProject(root, { purpose: 'task', capability: 'task' });
}
export function options(args, flags, values) {
    const found = {}, rest = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a.startsWith('--')) {
            rest.push(a);
            continue;
        }
        const name = a.slice(2);
        if (flags.includes(name))
            found[name] = true;
        else if (values.includes(name) && args[i + 1] !== undefined)
            found[name] = args[++i];
        else
            throw new Plain('Unknown option ' + a);
    }
    return { found, rest, text: (name) => typeof found[name] === 'string' ? found[name] : undefined };
}
// An agent's shell has no terminal. This stops an accident, not an agent that sets out to cheat.
function terminalOnly() {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw new Plain('PERSON_ONLY. Only the person answers, on the page or in their own terminal. Run "' + program + ' open".');
}
export async function show(p, { browser = true, port } = {}) {
    const [{ openPage }, { openBrowser }] = await Promise.all([import('./look-app.mjs'), import('./look-server.mjs')]);
    const web = await openPage(p, port);
    process.once('SIGINT', web.close);
    process.once('SIGTERM', web.close);
    if (browser)
        openBrowser(web.url);
    return web;
}
async function run([command, ...args]) {
    if (command && ['send', 'answers', 'doing', 'suggest'].includes(command))
        return (await import('./look-short.mjs')).short([command, ...args]);
    if (command === 'open') {
        const o = options(args, ['no-browser'], ['project', 'port']);
        const p = project(o.text('project')), web = await show(p, { browser: !o.found['no-browser'], port: Number(o.text('port') ?? 0) || undefined });
        console.log('The page is open: ' + web.url + '\nOnly this computer can see it. Press Ctrl+C to close it.');
        await web.closed;
        const { kept } = await import('./look-app.mjs');
        for (const name of kept(p))
            console.log('You still have the ' + name + '. Agents wait until you open the page and give it back, at most 12 hours.');
        return;
    }
    if (command === 'demo')
        return (await import('./look-demo.mjs')).demo(options(args, ['no-browser'], []).found['no-browser'] !== true);
    if (command === 'accept' || command === 'return') {
        const o = options(args, [], ['project']);
        if (!o.rest[0] || (command === 'return') !== (o.rest.length === 2))
            throw new Plain('Use: ' + program + ' look accept LOOK   or: ' + program + ' look return LOOK "what should change"');
        terminalOnly();
        const r = answer(project(o.text('project')), { look: o.rest[0], choice: command, words: o.rest[1] }, 'terminal');
        console.log(command === 'accept' ? 'Accepted: ' + r.title : 'Sent back to ' + r.to + ': ' + o.rest[1]);
        return;
    }
    if (command === 'key') {
        const o = options(args, [], ['project']);
        if (o.rest.length !== 1)
            throw new Plain('Use: ' + program + ' look key FILE   (a new file outside the project)');
        terminalOnly();
        const { createKey } = await import('./look-key.mjs');
        const made = createKey(project(o.text('project')), o.rest[0], createExecutionContext());
        console.log('From now on every answer in this project needs this file: ' + made.file +
            '\nKeep a copy. Store it where agents cannot read it, otherwise the signature proves nothing.');
        return;
    }
    if (command === 'save') {
        const o = options(args, [], ['project']);
        if (o.rest.length !== 1 || !/\.html?$/i.test(o.rest[0]))
            throw new Plain('Use: ' + program + ' look save FILE.html');
        const { savePage } = await import('./look-app.mjs'), count = savePage(project(o.text('project')), resolve(o.rest[0]));
        console.log('Saved ' + count + (count === 1 ? ' submission' : ' submissions') + ' with pictures in ' + o.rest[0] +
            '\nAnyone who gets this file sees them. It cannot answer: do that on this computer.');
        return;
    }
    throw new Plain('Use: ' + program + ' open | connect | look demo | look accept LOOK | look return LOOK "words" | look save FILE.html | look key FILE');
}
export async function lookMain(args) {
    try {
        if (args[0] === 'connect')
            await (await import('./connect.mjs')).connectMain(args.slice(1));
        else if (args[0] === 'client')
            await (await import('./client.mjs')).clientMain(args.slice(1));
        else
            await run(args[0] === 'look' ? args.slice(1) : args);
    }
    catch (e) {
        const code = reason(e);
        process.stderr.write((e instanceof Plain ? e.message : hint(code) ?? 'Shift stopped: ' + code) + '\n');
        process.exitCode = 1;
    }
}
