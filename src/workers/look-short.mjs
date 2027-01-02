// Short agent commands share the same actions, validation and reply budget as the tool.
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { createExecutionContext } from '../execution-context.mjs';
import { bytes, digest, guard, label, reason, Told } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { invoke } from './gateway.mjs';
import { Plain, project } from './look-cli.mjs';
import { hint, refusal } from './look-help.mjs';
import { meta, put, signer } from './look-key.mjs';
import { options as variants } from './look-variants.mjs';
import { points } from './look-points.mjs';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fits = (value) => bytes(value) < 2048;
const usage = {
    send: 'look send "Title" --agent NAME (--after FILE or --unseen "How to check" or --variant LABEL FILE --variant LABEL FILE) [--before FILE] [--point LABEL] [--task ID] [--note TEXT] [--place PLACE] [--build BUILD]',
    suggest: 'look suggest TASK "Reason" --agent NAME',
    doing: 'look doing "What I am doing" --agent NAME [--machine NAME] [--task ID]',
    answers: 'look answers --agent NAME [--place PLACE] [--offset N --snapshot HASH]',
};
const options = {
    send: ['before', 'after', 'task', 'note', 'place', 'build', 'point', 'unseen', 'variant'],
    suggest: [],
    doing: ['task', 'machine'],
    answers: ['offset', 'snapshot', 'place'],
};
function invalid(say) { throw new Told('ARGUMENT_INVALID', say); }
// An explicit session is for this call only. A name without an ID is a local
// convenience for trusted callers, just like a CLI session ID, not a login.
function identity(p, name, explicit) {
    const key = 'shift.look.cli.' + digest(name);
    const ctx = createExecutionContext();
    function identify(db, id) {
        const human = meta(db, 'shift.look.human');
        const authors = p.acceptance?.authorSessionIds;
        const reserved = [human?.id, signer(db, p)?.ownerId, process.env.SHIFT_WORKER_ADMIN, ...(authors ?? [])];
        if (typeof id !== 'string' || !uuid.test(id) || reserved.some(x => x?.toLowerCase() === id))
            invalid('Use your own agent UUID or omit --agent-id to use the saved agent name.');
        return { name, sessionUuid: id };
    }
    const known = coordinate(p, false, ctx, db => {
        const id = explicit ?? meta(db, key);
        return id === undefined ? undefined : identify(db, id);
    });
    // Another command can be the first to register this name while we wait to write.
    return known ?? coordinate(p, true, ctx, db => {
        const saved = meta(db, key);
        const actor = identify(db, saved ?? randomUUID());
        if (saved === undefined)
            put(db, key, actor.sessionUuid);
        return actor;
    });
}
async function run([action, ...args]) {
    if (action !== 'send' && action !== 'doing' && action !== 'answers' && action !== 'suggest')
        invalid('Use look send, look doing, look suggest or look answers with --agent NAME.');
    if (args.length === 1 && args[0] === '--help')
        return { ok: true, usage: usage[action] + ' [--project DIR] [--agent-id UUID]' };
    const allowed = ['agent', 'agent-id', 'project', ...options[action]];
    const values = new Map(), labels = [], text = [];
    const alternatives = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith('--')) {
            text.push(arg);
            continue;
        }
        const key = arg.slice(2);
        if (!allowed.includes(key))
            invalid('Unknown option. Use ' + usage[action]);
        const value = args[++i];
        if (!value?.trim() || value.startsWith('--'))
            invalid('Give a value after --' + key + '.');
        if (key === 'point')
            labels.push(value);
        else if (key === 'variant') {
            const file = args[++i];
            if (!file || file.startsWith('--'))
                invalid('Follow each --variant label with a file name.');
            alternatives.push({ name: value, file });
        }
        else {
            if (values.has(key))
                invalid('Give --' + key + ' only once.');
            values.set(key, value);
        }
    }
    const name = values.get('agent')?.trim().normalize('NFC');
    if (!name || !label.safeParse(name).success || name.normalize('NFKC').toLowerCase() === 'person')
        invalid('Give your own name with --agent NAME. Keep it the same each time.');
    const id = values.get('agent-id')?.toLowerCase();
    if (id && !uuid.test(id))
        invalid('Give your own UUID after --agent-id or leave it out.');
    const count = action === 'answers' ? 0 : action === 'suggest' ? 2 : 1;
    if (text.length !== count || text.some(v => !v.trim()))
        invalid('Use ' + usage[action]);
    const input = {}, page = {};
    if (action === 'answers') {
        if (values.has('place'))
            input.place = values.get('place');
        const offset = values.get('offset'), snapshot = values.get('snapshot');
        if (offset !== undefined || snapshot !== undefined) {
            if (!offset || !/^\d+$/.test(offset) || Number(offset) > 1e8 || !snapshot || !/^[a-f0-9]{64}$/.test(snapshot))
                invalid('Continue with --offset and --snapshot together, using the nextOffset and snapshot from the last reply.');
            page.offset = Number(offset);
            page.snapshot = snapshot;
        }
    }
    else if (action === 'suggest') {
        input.task = text[0];
        input.reason = text[1];
    }
    else {
        for (const key of options[action])
            if (values.has(key))
                input[key] = values.get(key);
        if (action === 'send') {
            if (!label.safeParse(text[0]).success)
                invalid('Give the title in one line of at most 200 characters.');
            input.title = text[0];
            if (!input.task)
                input.new = true;
            if (alternatives.length) {
                if (!variants.safeParse(alternatives).success || input.before || input.after || input.unseen || labels.length)
                    invalid('Use --variant LABEL FILE two to four times with different labels of up to 40 characters. Leave out --before, --after, --unseen and --point.');
                input.variants = alternatives;
            }
            else if (!input.after && !input.unseen)
                invalid('Use --after FILE or --unseen "How to check this change".');
            if (labels.length) {
                if (!points.safeParse(labels).success)
                    invalid('Give at most six different labels with --point, each up to 200 characters.');
                input.points = labels;
            }
        }
        else {
            input.text = text[0];
            input.machine ??= hostname();
        }
    }
    for (const [field, value] of Object.entries(input)) {
        if (typeof value !== 'string')
            continue;
        const limit = ['text', 'note', 'unseen', 'reason'].includes(field) ? 500 : ['before', 'after'].includes(field) ? 1024 : 200;
        if (value.length > limit || /\p{Cc}/u.test(value))
            invalid('Keep ' + (field === 'text' ? 'the progress report' : '--' + field) + ' to one line of at most ' + limit + ' characters.');
    }
    guard({ name, input });
    const p = project(values.get('project'));
    return await invoke(p, identity(p, name, id), 'look', { action, input: JSON.stringify(input), ...page }, fits, false);
}
export async function short(args) {
    let reply;
    try {
        reply = await run(args);
    }
    catch (e) {
        reply = refusal(reason(e), e instanceof Told ? e.say : e instanceof Plain ? 'Run the command in the project folder or give its location with --project DIR.' : undefined);
    }
    if (!reply.ok) {
        const code = reply.error?.code ?? 'OPERATION_FAILED';
        const say = code === 'STALE_PAGE' || code === 'OFFSET_OUTSIDE_RESULT' ? 'Answers changed. Read them again without --offset and --snapshot.'
            : code === 'PICTURE_NOT_FOUND' ? 'Check the file name. If the file is outside the project, give its full path.'
                : reply.error?.say ?? hint(code) ?? 'Check the project folder and command options. Use --help for an example.';
        reply = refusal(code, say);
        if (!fits(reply))
            reply = refusal(code, Array.from(say).slice(0, 300).join('') + '...');
        process.exitCode = 1;
    }
    else if (!fits(reply)) {
        reply = { ok: true, task: reply.task, look: reply.look, state: reply.state };
    }
    process.stdout.write(JSON.stringify(reply) + '\n');
}
