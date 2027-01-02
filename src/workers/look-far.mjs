// The other end of the link: the tool and the hooks on a computer that has no project of its own.
// Everything the person and the agents rely on is stored on the host. Here is only what makes repeating safe.
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sharedThing, signedCall, unsure } from './client.mjs';
import { check, digest, id, reason, sha, Told } from './core.mjs';
import { markedName, piece } from './link-protocol.mjs';
import { hint, refusal } from './look-help.mjs';
import { editedPaths, happened, latestEdits, visibleEdits } from './look-honest.mjs';
import { kind, limit, load, locate, mediaType } from './look-media.mjs';
import { parseSubmission } from './look.mjs';
import { connect, ssh } from './project-link.mjs';
const code = (r) => r.error?.code;
const lost = (r) => !r.ok && (code(r) === 'LINK_UNAVAILABLE' || code(r) === 'STILL_RUNNING');
// The same frame again. The host knows its request, so this cannot do anything twice.
async function patient(ask, args, tries = 3) {
    let r = await ask(args);
    for (let i = 1; i < tries && lost(r); i++) {
        await sleep(i * 700);
        r = await ask(args);
    }
    return r;
}
// Sends one media file in pieces and goes on where the last try ended, also in a later call.
async function carry(ask, root, cwd, name, external = false) {
    const { bytes, made } = load(locate(root, name, cwd, external));
    kind(bytes);
    const sha256 = sha(bytes), base = { sha256, bytes: bytes.length };
    let r = await patient(ask, { action: 'picture', input: base }), size = piece, failed = 0, again = false, slow = false;
    for (;;) {
        if (r.ok && r.done)
            return { sha256, made };
        if (r.ok) {
            const from = Number(r.have), start = Date.now();
            check(Number.isSafeInteger(from) && from >= 0 && from < bytes.length, 'LINK_UNAVAILABLE');
            r = await ask({ action: 'picture', input: { ...base, offset: from, data: bytes.subarray(from, from + size).toString('base64') } });
            slow = Date.now() - start > 3000;
            if (r.ok) {
                failed = 0;
                if (!slow)
                    size = Math.min(piece, size * 2);
                continue;
            }
        }
        if (code(r) === 'PICTURE_DAMAGED' && !again) {
            again = true;
            r = { ok: true, have: 0 };
            continue;
        }
        if (!lost(r))
            throw new Told(code(r) ?? 'LINK_UNAVAILABLE', String(r.error.say ?? 'The file was not received.'));
        // A slow line gets smaller pieces, a short break does not. Where to go on is asked, not guessed.
        if (++failed > 5)
            throw new Told('LINK_UNAVAILABLE', 'The other computer stopped answering while a file was on its way. Call submit again: it goes on from there and nothing is sent twice.');
        if (slow)
            size = Math.max(32768, size >> 1);
        slow = false;
        await sleep(failed * 500);
        r = await ask({ action: 'picture', input: base });
    }
}
// Validate the entire list before opening any file. Paths stay here, only hashes and ages travel.
export async function handIn(ask, raw, { root = process.cwd(), client, edits = [], cwd = root, external } = {}) {
    try {
        const { request = randomUUID(), ...body } = raw;
        id.parse(request);
        const input = { ...(external && !body.task && { new: true }), ...body };
        const { before, after, variants } = parseSubmission(input);
        const send = (file) => carry(ask, root, cwd, file, external);
        const first = before && await send(before), last = after && await send(after);
        const choices = [];
        for (const { name, file } of variants ?? [])
            choices.push({ name, media: await send(file) });
        const now = Date.now(), ago = (at) => Math.max(0, Math.round(now - at));
        const stamp = ({ sha256, made }) => ({ sha256, saved: ago(made.saved), touched: ago(made.touched) });
        if (first)
            input.before = stamp(first);
        if (last)
            input.after = stamp(last);
        if (variants)
            input.variants = choices.map(({ name, media }) => ({ name, media: stamp(media) }));
        const work = happened(root, edits).map(e => ({ name: Array.from(basename(e.path)).slice(0, 100).join('') || 'file', ago: ago(e.at), times: (e.times ?? [e.at]).map(ago) }));
        return await patient(ask, { action: 'submit', input: { request, ...input, ...(work.length && { edits: work }) }, ...(client && { client }) });
    }
    catch (e) {
        return refusal(reason(e), e instanceof Told ? e.say : undefined);
    }
}
const place = (root) => join(root, '.nomera-shift', 'link');
const stateFile = (root, c) => join(place(root), sha(c.kind + c.session).slice(0, 24) + '.json');
function recall(root, c) {
    const empty = { heard: 0, edits: [], open: [] };
    try {
        return { ...empty, ...JSON.parse(readFileSync(stateFile(root, c), 'utf8')) };
    }
    catch {
        return empty;
    }
}
function keep(root, c, s) {
    const file = stateFile(root, c), next = file + '.' + process.pid;
    mkdirSync(place(root), { recursive: true, mode: 0o700 });
    if (!existsSync(file))
        for (const f of readdirSync(place(root)))
            try {
                if (Date.now() - statSync(join(place(root), f)).mtimeMs > 8 * 86400000)
                    rmSync(join(place(root), f));
            }
            catch { /* Another session cleans up too. */ }
    writeFileSync(next, JSON.stringify(s), { mode: 0o600 });
    // On Windows another hook may be reading right now. Losing this note costs one check, not the work.
    try {
        renameSync(next, file);
    }
    catch {
        rmSync(next, { force: true });
    }
}
// The person's marks are drawn on a copy over there. The agent gets a file it can open here.
async function fetchMarked(ask, root, name, client) {
    // The name becomes a path here, so it has to be exactly one of ours, and the content a picture.
    if (!markedName.test(name))
        return;
    const file = join(place(root), name);
    if (existsSync(file))
        return file;
    const parts = [];
    let size = 0, digestOf = '', total = 1;
    while (size < total) {
        const r = await patient(ask, { action: 'picture', input: { get: name, offset: size }, client });
        if (!r.ok || typeof r.data !== 'string')
            return;
        const b = Buffer.from(r.data, 'base64');
        total = Number(r.bytes);
        digestOf = String(r.sha256);
        if (!b.length || !(total <= limit))
            return;
        parts.push(b);
        size += b.length;
    }
    const whole = Buffer.concat(parts);
    if (sha(whole) !== digestOf || !mediaType(whole).startsWith('image/'))
        return;
    mkdirSync(place(root), { recursive: true, mode: 0o700 });
    writeFileSync(file, whole, { mode: 0o600 });
    return file;
}
const reads = new Set(['list', 'show', 'rules', 'answers']);
export function farRun(client, root, link, send) {
    const ask = connect(link.alias, link.project, send), open = new Map();
    return async (session, action, input, page) => {
        const c = { kind: client, session };
        if (typeof action !== 'string' || !['next', 'submit', 'send', 'doing', 'suggest', 'note', 'turn', ...reads].includes(action))
            return refusal('PERSON_ONLY');
        let r;
        if (reads.has(action))
            r = await patient(ask, { action, input: { ...input, ...page }, client: c });
        else {
            // After a lost reply the agent simply calls again. The same call then keeps its request.
            const key = digest([session, action, input]), request = open.get(key) ?? randomUUID();
            open.set(key, request);
            r = action === 'submit' || action === 'send' ? await handIn(ask, { ...input, request }, { external: action === 'send', root, client: c, edits: recall(root, c).edits, cwd: process.cwd() })
                : await patient(ask, { action, input: { ...(action === 'doing' && { machine: hostname() }), ...input, request }, client: c });
            if (!lost(r))
                open.delete(key);
        }
        if (lost(r))
            return refusal('LINK_UNAVAILABLE', r.error.say);
        const e = r.error;
        if (e?.code && !e.say)
            return refusal(e.code);
        for (const field of ['picture', 'marked', 'before', 'originalBefore', 'originalAfter', 'originalMarked'])
            if (typeof r[field] === 'string') {
                const file = await fetchMarked(ask, root, r[field], c);
                if (file)
                    r[field] = file;
                else {
                    delete r[field];
                    r.morePicture = 'A picture did not arrive. Repeat this request to get a fresh copy.';
                }
            }
        if (r.fromTask && Array.isArray(r.versions))
            for (const version of r.versions) {
                if (typeof version?.file !== 'string')
                    continue;
                version.file = await fetchMarked(ask, root, version.file, c);
            }
        return r;
    };
}
const words = (reply) => {
    const r = reply;
    return r?.reason ?? r?.hookSpecificOutput?.additionalContext ?? '';
};
export async function farHook(client, root, link, e, send = ssh(11000)) {
    if (!e.session_id)
        return;
    const c = { kind: client, session: e.session_id }, event = e.hook_event_name ?? '', here = { look: { shared: link.shared } };
    const ask = connect(link.alias, link.project, send), state = recall(root, c), now = Date.now();
    const call = (request, input) => ask({ action: 'event', input: { ...input, request }, client: c });
    if (event === 'PreToolUse') {
        const signed = signedCall(client, e);
        if (signed)
            return signed;
        const edited = visibleEdits(root, editedPaths(e.tool_name, e.tool_input), e.cwd);
        if (edited.length) {
            state.edits = latestEdits(edited, state.edits, now);
            keep(root, c, state);
        }
        const thing = sharedThing(here, e.tool_name, e.tool_input)?.name;
        // An ordinary command does not wait for the network, except once a minute to say that this agent is still at work.
        if (!thing && now - state.heard < 60000)
            return;
        const r = await call(randomUUID(), { event, tool: (e.tool_name ?? '').slice(0, 100) || 'a tool', ...(thing && { thing }) });
        keep(root, c, { ...recall(root, c), heard: now });
        if (r.ok)
            return r.say;
        return thing ? unsure(client, code(r) === 'LINK_UNAVAILABLE' ? 'The other computer does not answer, so Shift cannot check whether the ' + thing + ' is free.'
            : 'Shift could not check whether the ' + thing + ' is free. ' + (hint(code(r) ?? '') ?? code(r))) : undefined;
    }
    if (!['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'].includes(event))
        return;
    // Words of the person are told once. When a reply was lost, the same request brings it back at the next moment.
    const input = { event, ...(e.stop_hook_active && { again: true }), ...(e.reason && { reason: e.reason.slice(0, 100) }) };
    const open = [...state.open, { request: randomUUID(), input: input }];
    if (open.length > 5)
        open.splice(1, open.length - 5);
    keep(root, c, { ...state, open });
    // A host that kept us waiting in vain a moment ago does not hold up every message. The next moment brings what was missed.
    if (event !== 'SessionStart' && now - (state.away ?? 0) < 60000)
        return;
    const heard = [];
    let last;
    while (open.length) {
        last = await call(open[0].request, open[0].input);
        if (lost(last))
            break;
        open.shift();
        if (last.ok)
            heard.push(words(last.say));
    }
    keep(root, c, { ...recall(root, c), open, heard: now, away: open.length && Date.now() - now > 3000 ? Date.now() : 0 });
    const text = heard.filter(Boolean).join('\n');
    if (!text)
        return event === 'SessionStart' && open.length ? { hookSpecificOutput: { hookEventName: event, additionalContext: 'Shift cannot reach the project on the other computer now. Before you use something shared, such as ' + (link.shared.map(t => t.name).join(', ') || 'an editor') +
                    ', ask the person. Try shift_look with action next later.' } } : undefined;
    if (event === 'SessionEnd')
        return;
    return event === 'Stop' ? e.stop_hook_active ? undefined : { decision: 'block', reason: text } : { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}
