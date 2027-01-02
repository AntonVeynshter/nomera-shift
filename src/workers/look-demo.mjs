// Every record, drawing and recording belongs to this one disposable project.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createExecutionContext as ctx } from '../execution-context.mjs';
import { loadProject } from '../profile-composition.mjs';
import { initializeProjectState } from '../project-initialization.mjs';
import { check, reason } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { addTask, answer, card, currentAnswer, next, note, spoken, submit } from './look.mjs';
import { program, show } from './look-cli.mjs';
import { keepCapture } from './look-capture-store.mjs';
import { demoUsage } from './look-demo-usage.mjs';
import { pier } from './look-fixture.mjs';
import { person } from './look-key.mjs';
import { keepMarked } from './look-media.mjs';
import { suggest } from './look-suggest.mjs';
import { endState } from './look-notices.mjs';
import { addRule } from './look-rules.mjs';
import { sound } from './look-sound-fixture.mjs';
import { reportActivity, turn } from './look-agent.mjs';
const who = (name) => ({ sessionUuid: randomUUID(), name });
const deck = 'Light on the planks', lamp = 'Lamp color';
const place = 'West pier';
export async function prepare(parent) {
    const root = join(parent, 'pier-at-dusk');
    mkdirSync(join(root, 'shots'), { recursive: true });
    const made = await initializeProjectState(root, { id: 'Pier-at-dusk' });
    if (!made.ok)
        throw made.error;
    const p = loadProject(root, { purpose: 'task', capability: 'task' });
    const file = (name, bytes) => { writeFileSync(join(root, 'shots', name), bytes); return 'shots/' + name; };
    const draw = (name, scene) => file(name, pier(scene));
    const send = (me, input) => submit(p, me, { place, build: 'Dusk 1', ...input }, ctx(), root);
    const fox = who('Fox'), owl = who('Owl'), gull = who('Gull'), seal = who('Seal'), tern = who('Tern');
    const start = draw('start.png', {});
    // The person's screenshot becomes the reference for every attempt, even after reopening.
    const area = { x: 0.63, y: 0.23, w: 0.17, h: 0.28 };
    const picture = keepCapture(p, pier({}), 'image/png');
    const marked = keepCapture(p, pier({ marks: [area] }), 'image/png');
    const request = addTask(p, 'Light the way to the end of the pier', ctx(), { request: randomUUID(), input: { picture, marked, area } });
    const job = next(p, fox, {}, ctx());
    check(job.task === request.task, 'WRONG_TASK');
    const cold = draw('lamp.png', { lamp: 'cold' });
    const first = send(fox, { task: job.task, after: cold, points: [deck, lamp] });
    const near = draw('boat.png', { boat: true });
    const marks = [{ x: 0.265, y: 0.43, w: 0.2, h: 0.31, point: 'Size', words: 'The boat hides too much water.' }];
    const boat = send(owl, { title: 'A boat behind the pier', before: start, after: near, points: ['Red hull', 'Size'] });
    answer(p, { look: boat.look, choice: 'return', marks, marked: keepMarked(p, pier({ boat: true, marks })),
        review: { decisions: [{ point: 'Red hull', good: true }, { point: 'Size', good: false, words: 'Move it farther away.' }] } }, 'page');
    const work = next(p, owl, {}, ctx());
    const far = send(owl, { task: work.task, build: 'Dusk 2', before: near, after: draw('boat-far.png', { boat: 'far' }) });
    // A past choice is already in History. The person can still choose the weather on a different card.
    const skyline = send(tern, { title: 'A landmark on the horizon', variants: [
            { name: 'Sailboat', file: 'shots/boat-far.png' }, { name: 'Open water', file: start }
        ] });
    answer(p, { look: skyline.look, choice: 'accept', words: 'It gives the view a sense of scale.', review: { variant: 'Sailboat' } }, 'page');
    const weather = (n) => ({ variants: [
            { name: 'Thin haze', file: draw('mist-' + n + '.png', { boat: 'far', fog: true, haze: 0.18 + 0.12 * Math.sin(n) }) },
            { name: 'Sea fog', file: draw('fog-' + n + '.png', { boat: 'far', fog: true, haze: 0.7 + 0.18 * Math.sin(n) }) },
        ] });
    const fog = send(gull, { title: 'How much mist should cover the hills?', ...weather(1) });
    const steps = (n) => file('steps-' + n + '.wav', sound(n, 6));
    const loud = steps(2);
    const audio = send(seal, { title: 'Soften the footsteps on the pier', before: loud, after: steps(1) });
    const active = (me, machine, title, text) => {
        const { task } = addTask(p, title);
        check(next(p, me, {}, ctx()).task === task, 'WRONG_TASK');
        reportActivity(p, me, { task, text, machine }, ctx());
        turn(p, me, { name: 'editor', reason: text }, ctx());
    };
    active(who('Heron'), 'Studio', 'Make the gulls fly up when the player runs', 'Checking the takeoff in the editor');
    active(who('Otter'), 'Workshop', 'Test the path down to the shore', 'Ready to walk the new route');
    const ring = addTask(p, 'Put a life ring by the steps');
    suggest(p, tern, { task: ring.task, reason: 'The safety team already fitted one this morning.' }, ctx());
    addRule(p, coordinate(p, true, ctx(), db => person(db, p)), 'Keep the horizon level', undefined, ctx());
    // Change only the part still open. Locked parts keep their exact previous pixels.
    const light = { lamp: 'cold', planks: 'cold' };
    const workers = [
        { ...first, me: fox, build: 1, does: 'Adjusting the pier lights', revise(n, keep) {
                if (!keep.has(lamp)) {
                    light.lamp = 'warm';
                    light.lampPower = 0.7 + 0.18 * Math.sin(n);
                }
                if (!keep.has(deck)) {
                    light.planks = 'warm';
                    light.plankPower = 0.6 + 0.14 * Math.sin(n);
                }
                return { after: draw('lamp-' + n + '.png', light) };
            } },
        { ...far, me: owl, build: 2, does: 'Moving the boat', revise: n => ({ before: near,
                after: draw('boat-' + n + '.png', { boat: 'far', distance: 0.32 + Math.sin(n) * 0.1 }) }) },
        { ...fog, me: gull, build: 1, does: 'Changing the mist', revise: weather },
        { ...audio, me: seal, build: 1, does: 'Mixing footsteps', revise: n => ({ before: loud, after: steps(n * 2 + 1) }) },
    ];
    const profile = demoUsage(p, [{ task: first.task, actor: fox }, { task: boat.task, actor: owl }, { task: skyline.task, actor: tern }]);
    return { p: profile, root, draw, workers, first: first.look };
}
const read = (d, w) => coordinate(d.p, false, ctx(), db => endState(db, w.task) ? undefined : card(db, w.look));
// Use the very same pickup and submission paths as a client. The script can
// read an answer but has no reason to create a decision on a live card.
export async function revise(d, w, pause, tell) {
    const prior = read(d, w), said = currentAnswer(prior);
    if (!prior || !said || said.choice !== 'return')
        return;
    const work = next(d.p, w.me, {}, ctx());
    check(work.task === prior.task, 'WRONG_TASK');
    const name = w.me.name;
    note(d.p, w.me, { task: work.task, text: w.does }, ctx());
    reportActivity(d.p, w.me, { task: work.task, text: w.does, machine: 'Studio' }, ctx());
    tell(name + ' reads "' + spoken(said) + '"' + (work.rules?.length ? '\n  Rules: ' + work.rules.join(' / ') : ''));
    if (!await pause())
        return;
    const keep = new Set([...(prior.kept ?? []), ...(said.review?.decisions ?? []).filter(d => d.good).map(d => d.point)]);
    const number = w.build + 1;
    const input = { task: work.task, build: 'Dusk ' + number, ...w.revise(number, keep) };
    const again = () => submit(d.p, w.me, input, ctx(), d.root);
    let result;
    try {
        result = again();
    }
    catch (e) {
        // A standing instruction may have been added during the pause.
        if (reason(e) !== 'RULES_FIRST')
            throw e;
        const newer = next(d.p, w.me, {}, ctx());
        if (newer.rules?.length)
            tell('Rules: ' + newer.rules.join(' / '));
        result = again();
    }
    check(result.state === 'waits for the person', 'SEND_NEW_PICTURE');
    w.look = result.look;
    w.build = number;
    w.accepted = false;
    tell(name + ' sent another version. Look at the page.');
}
export async function demo(browser) {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-look-')));
    let web;
    try {
        const d = await prepare(parent);
        const page = web = await show(d.p, { browser });
        console.log('The page is open: ' + page.url + '\n\nEvery task, picture, recording, agent and usage figure here is fictional.' +
            '\n  1. On the first card choose Good for Light on the planks and Fix for Lamp color.' +
            '\n  2. Mark the lamp and write "Use a warmer light." Press Send back. You can undo it for eight seconds.' +
            '\n  3. Scroll down to the new picture. If the lamp looks right, choose Good and press Accept.' +
            '\nIn All tasks, read the suggestion about the life ring. Close it and reopen it in History, or choose No.' +
            '\nUse New from this to keep a picture and start another task. Try a standing rule or undo the change.' +
            '\nTry the other cards, switch between recordings, or look in History and Usage.' +
            '\nThe agents follow a script. They cannot interpret new requests. Press Ctrl+C to finish.\n');
        let open = true, told = false;
        const stop = new AbortController();
        void page.closed.then(() => { open = false; stop.abort(); });
        const pause = async (ms) => {
            try {
                await sleep(ms, undefined, { signal: stop.signal });
            }
            catch (e) {
                if (!stop.signal.aborted)
                    throw e;
            }
            return open;
        };
        while (open && await pause(900)) {
            const latest = coordinate(d.p, false, ctx(), db => d.workers.map(w => endState(db, w.task) ? undefined : card(db, w.look)));
            for (const [i, w] of d.workers.entries()) {
                const said = currentAnswer(latest[i]);
                if (!open || !said)
                    continue;
                if (said.choice === 'accept') {
                    if (w.accepted)
                        continue;
                    w.accepted = true;
                    console.log('You accepted the work of ' + w.me.name + '. The task is closed.');
                    if (!told)
                        console.log('To connect your own agent, in your project folder run ' + program + ' connect');
                    told = true;
                }
                else {
                    if (w.build > 8) {
                        console.log(w.me.name + ' has no more scripted attempts. The task stays open.');
                        d.workers.splice(i, 1);
                    }
                    else
                        await revise(d, w, () => pause(3500), console.log);
                    break;
                }
            }
        }
        await page.closed;
    }
    finally {
        web?.close();
        rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}
