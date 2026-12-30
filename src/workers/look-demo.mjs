// The whole round on invented pictures. No engine, no keys, no agent account, nothing left behind.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createExecutionContext } from '../execution-context.mjs';
import { loadProject } from '../profile-composition.mjs';
import { initializeProjectState } from '../project-initialization.mjs';
import { coordinate } from './coordination.mjs';
import { addTask, answer, card, next, note, spoken, submit } from './look.mjs';
import { program, show } from './look-cli.mjs';
import { pier } from './look-fixture.mjs';
import { person } from './look-key.mjs';
import { keepMarked } from './look-media.mjs';
import { addRule } from './look-rules.mjs';
import { turn } from './look-agent.mjs';
const who = (name) => ({ sessionUuid: randomUUID(), name });
export async function prepare(parent) {
    const root = join(parent, 'pier-at-dusk');
    mkdirSync(join(root, 'shots'), { recursive: true });
    const made = await initializeProjectState(root, { id: 'Pier-at-dusk' });
    if (!made.ok)
        throw made.error;
    const p = loadProject(root, { purpose: 'task', capability: 'task' }), ctx = () => createExecutionContext();
    const draw = (name, scene) => { writeFileSync(join(root, 'shots', name), pier(scene)); return 'shots/' + name; };
    const fox = who('Fox'), heron = who('Heron'), owl = who('Owl');
    const start = draw('start.png', {}), cold = draw('lamp.png', { lamp: 'cold' });
    addTask(p, 'Make the footsteps on wet planks quieter', ctx());
    const steps = next(p, heron, {}, ctx());
    note(p, heron, { task: steps.task, text: 'comparing three recordings' }, ctx());
    turn(p, heron, { name: 'editor' }, ctx());
    addTask(p, 'Seagulls fly up when the player runs', ctx());
    // Yesterday's round, already answered with a mark. The boat comes back smaller, next to that mark.
    const near = draw('boat.png', { boat: true }), marks = [{ x: 0.265, y: 0.43, w: 0.2, h: 0.31, words: 'The boat is too big, I cannot see the water' }];
    const boat = submit(p, owl, { title: 'A boat behind the pier', place: 'West pier', build: 'evening 01', before: start, after: near }, ctx(), root);
    answer(p, { look: boat.look, choice: 'return', marks, marked: keepMarked(p, pier({ boat: true, marks })) }, 'page', ctx());
    const first = submit(p, fox, { title: 'Light the way to the end of the pier', place: 'West pier', build: 'evening 02', before: start, after: cold }, ctx(), root);
    const work = next(p, owl, {}, ctx());
    const far = submit(p, owl, { task: work.task, build: 'evening 02', before: start, after: draw('boat-far.png', { boat: 'far' }) }, ctx(), root);
    addRule(p, coordinate(p, true, ctx(), db => person(db, p)), 'The horizon stays level', undefined, ctx());
    const workers = [
        { me: fox, look: first.look, last: cold, build: 3, does: 'changing the lamp', scenes: [{ lamp: 'warm' }, { lamp: 'warm', boat: 'far' }, { lamp: 'warm', boat: 'far', fog: true }] },
        { me: owl, look: far.look, last: 'shots/boat-far.png', build: 3, does: 'moving the boat', scenes: [{ boat: 'far', fog: true }, { boat: 'far', lamp: 'warm' }] }
    ];
    return { p, root, draw, workers, first: first.look };
}
export async function demo(browser) {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-look-')));
    let web;
    try {
        const d = await prepare(parent);
        web = await show(d.p, { browser });
        console.log('The page is open: ' + web.url + '\n\nFox, a pretend agent, shows you a lamp on a pier.' +
            '\n  1. Drag on the picture around the lamp and write "warmer light".' +
            '\n  2. If you want it every time, press Always next to your words.' +
            '\n  3. Press Send back, then watch the page and this window.' +
            '\nOwl shows a second try. Your mark from last time is still there.' +
            '\nThe pictures are drawn by this command. Its agents always answer with the same new pictures.\nPress Ctrl+C to finish.\n');
        let open = true, told = false;
        void web.closed.then(() => { open = false; });
        while (open) {
            await Promise.race([sleep(700), web.closed]);
            for (const w of d.workers) {
                const said = open && coordinate(d.p, false, createExecutionContext(), db => card(db, w.look))?.answer;
                if (!said)
                    continue;
                const name = w.me.name;
                if (said.choice === 'accept') {
                    d.workers.splice(d.workers.indexOf(w), 1);
                    console.log('You accepted the work of ' + name + '. The task is closed.');
                    if (!told)
                        console.log('That is the whole round. Connect your own agent: in your project folder run ' + program + ' connect');
                    told = true;
                    break;
                }
                const work = next(d.p, w.me, {}, createExecutionContext());
                note(d.p, w.me, { task: work.task, text: w.does }, createExecutionContext());
                console.log(name + ' has its task again and reads: "' + spoken(said) + '"' + (work.marks ? '\n  with ' + work.marks.length + (work.marks.length === 1 ? ' place' : ' places') + ' on the picture' : '') +
                    (work.rules?.length ? '\n  Your rules: ' + work.rules.join(' / ') : ''));
                await Promise.race([sleep(6000), web.closed]);
                if (!open)
                    break;
                const again = submit(d.p, w.me, { task: work.task, build: 'evening 0' + w.build, before: w.last,
                    after: w.last = d.draw(name + '-' + randomUUID().slice(0, 4) + '.png', w.scenes[(w.build++ - 3) % w.scenes.length]) }, createExecutionContext(), d.root);
                w.look = again.look;
                console.log(name + ' sent new pictures. Look at the page.');
            }
        }
        await web.closed;
    }
    finally {
        web?.close();
        rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}
