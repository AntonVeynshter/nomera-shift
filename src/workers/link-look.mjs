// The host's side of a shared page: what an agent on another computer may do here.
// Accepting, returning and rules have no operation, so there is nothing to refuse later.
import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { react, worker } from './client.mjs';
import { check, digest, guard, integer, label, reason, sha, Told } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { invoke } from './gateway.mjs';
import { fits, markedName, piece } from './link-protocol.mjs';
import { turn } from './look-agent.mjs';
import { refusal } from './look-help.mjs';
import { meta, put } from './look-key.mjs';
import { folder, limit, read, store } from './look-media.mjs';
import { cards, clip, next, note, submit } from './look.mjs';
import { things } from './look-turns.mjs';
// Every session on the other computer is a worker of its own, derived from the grant. It cannot name one that exists here.
export function under(grant, client) {
    const me = worker(client.kind, 'link:' + grant.sessionUuid.toLowerCase() + ':' + client.session);
    return { ...me, name: me.name + ' (' + grant.name + ')' };
}
const hex = z.string().regex(/^[a-f0-9]{64}$/), day = 86400000;
const part = z.union([
    z.strictObject({ sha256: hex, bytes: integer(limit, 1), offset: integer(limit).default(0), data: z.string().max(Math.ceil(piece / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/).optional() }),
    z.strictObject({ get: z.string().regex(markedName), offset: integer(limit).default(0) }),
]);
const arriving = (p, grant, id) => join(folder(p, true), 'incoming', sha(grant.sessionUuid.toLowerCase()).slice(0, 16) + '-' + id);
// Pieces go to their own position in one file, so a repeated piece changes nothing. The digest decides at the end.
function picture(p, grant, work, raw, ctx) {
    const a = part.parse(raw);
    if ('get' in a) {
        const item = coordinate(p, false, ctx, db => cards(db).map(c => c.answer?.marked).find(m => m?.file === a.get));
        check(item, 'PICTURE_NOT_FOUND');
        const whole = read(p, item);
        return { ok: true, sha256: item.digest, bytes: whole.length, offset: a.offset, data: whole.subarray(a.offset, a.offset + piece).toString('base64') };
    }
    check(work, 'LINK_READ_ONLY');
    if (existsSync(join(folder(p, true), a.sha256)))
        return { ok: true, have: a.bytes, done: true };
    const file = arriving(p, grant, a.sha256), dir = join(file, '..');
    const size = () => existsSync(file) ? statSync(file).size : 0;
    let have = size();
    if (a.data !== undefined && a.offset <= have) {
        const b = Buffer.from(a.data, 'base64');
        check(b.length && a.offset + b.length <= a.bytes, 'INVALID_INPUT');
        if (!have) {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            // One grant cannot fill the disk: a few files at a time, and forgotten ones go after a day.
            const own = readdirSync(dir).filter(f => f.startsWith(file.slice(dir.length + 1, dir.length + 17))).map(f => ({ f: join(dir, f), at: statSync(join(dir, f)).mtimeMs })).sort((x, y) => y.at - x.at);
            own.forEach((o, i) => { if (i >= 7 || Date.now() - o.at > day)
                rmSync(o.f, { force: true }); });
        }
        const handle = openSync(file, constants.O_RDWR | constants.O_CREAT, 0o600);
        try {
            for (let done = 0; done < b.length;)
                done += writeSync(handle, b, done, b.length - done, a.offset + done);
        }
        finally {
            closeSync(handle);
        }
        have = size();
    }
    if (have < a.bytes)
        return { ok: true, have };
    if (have !== a.bytes || sha(readFileSync(file)) !== a.sha256) {
        rmSync(file, { force: true });
        check(false, 'PICTURE_DAMAGED');
    }
    return { ok: true, have, done: true };
}
// The other clock may be wrong. Only ages travel, so times are always those of this computer.
const age = integer(1e13);
const sent = z.strictObject({ sha256: hex, saved: age, touched: age });
const arrival = z.looseObject({ before: sent.optional(), after: sent.optional(), edits: z.array(z.strictObject({ name: label, ago: age, times: z.array(age).max(12).optional() })).max(20).default([]) });
function handed(p, grant, me, raw, ctx) {
    const { before, after, edits, ...rest } = arrival.parse(raw), at = Date.now();
    const take = (s) => {
        if (!s)
            return;
        const file = [join(folder(p, true), s.sha256), arriving(p, grant, s.sha256)].find(f => existsSync(f));
        check(file, 'PICTURE_NOT_SENT');
        const whole = readFileSync(file), made = { saved: at - s.saved, touched: at - s.touched };
        check(sha(whole) === s.sha256, 'PICTURE_NOT_SENT');
        return { ...store(p, whole), made };
    };
    const pictures = { before: take(before), after: take(after) };
    const reply = submit(p, me, { ...rest, ...(before && { before: 'sent' }), ...(after && { after: 'sent' }) }, ctx, undefined, { ...pictures, edits: edits.map(e => ({ path: e.name, at: at - e.ago, times: e.times?.map(t => at - t) })).sort((x, y) => y.at - x.at), room: 1000 });
    for (const s of [before, after])
        if (s)
            rmSync(arriving(p, grant, s.sha256), { force: true });
    return reply;
}
function once(p, me, request, print, ctx, run) {
    const prefix = 'shift.link.done.', key = prefix + sha(me.sessionUuid + ' ' + request);
    const old = coordinate(p, true, ctx, (db, now) => {
        const kept = meta(db, key);
        if (kept) {
            check(kept.print === print, 'REQUEST_CONFLICT');
            if (kept.reply)
                return kept.reply;
            // Rules are shown once too. If that reply was lost, it comes again instead of letting the work pass unread.
            if (kept.refused && now - kept.at < 60000)
                throw new Told(kept.refused.code, kept.refused.say);
            if (!kept.refused)
                check(now - kept.at > 30000, 'STILL_RUNNING');
        }
        else
            db.prepare("DELETE FROM meta WHERE key>=? AND key<? AND json_extract(value,'$.at')<?").run(prefix, 'shift.link.done/', now - day);
        put(db, key, { at: now, print });
    });
    if (old)
        return { ...old, replayed: true };
    let reply;
    try {
        reply = run();
    }
    catch (e) {
        const once = e instanceof Told && e.message === 'RULES_FIRST' ? { code: e.message, say: e.say } : undefined;
        coordinate(p, true, ctx, (db, now) => { if (once)
            put(db, key, { at: now, print, refused: once });
        else
            db.prepare('DELETE FROM meta WHERE key=?').run(key); });
        throw e;
    }
    coordinate(p, true, ctx, (db, now) => put(db, key, { at: now, print, reply }));
    return reply;
}
// Text for a hook may hold many signs that need escaping twice. It is cut, never refused, because it is told only once.
function short(say) {
    const at = say.hookSpecificOutput ?? say, field = ['additionalContext', 'permissionDecisionReason', 'reason', 'systemMessage'].find(k => typeof at[k] === 'string');
    for (let size = 1200; field && !fits({ ok: true, say, replayed: true }); size = Math.floor(size * 0.85))
        at[field] = clip(at[field], size) + ' (Shortened. Call show or next to read all.)';
    return say;
}
// Shorter pieces first. What the person said is shortened only when nothing else is left.
function squeeze(reply) {
    for (const key of ['accept', 'plan', 'personAlsoReads', 'rules', 'marks']) {
        if (fits({ ...reply, ok: true, replayed: true }))
            break;
        if (reply[key] === undefined)
            continue;
        delete reply[key];
        if (key === 'marks') {
            delete reply.marksAt;
            delete reply.moreMarks;
        }
        reply.more = 'Something was left out here. ' + (key === 'rules' ? 'Call rules.' : key === 'marks' ? 'Call show with the look.' : 'See the brief of the task.');
    }
    for (let size = 600; size > 40 && !fits({ ...reply, ok: true, replayed: true }); size = Math.floor(size * 0.8)) {
        for (const key of ['personSaid', 'title', 'words'])
            if (typeof reply[key] === 'string')
                reply[key] = clip(reply[key], size);
        if (Array.isArray(reply.person))
            reply.person = reply.person.map(m => ({ ...m, words: clip(m.words, size) }));
        reply.more = 'Shortened here. Call show, or read the brief of the task.';
    }
    return reply;
}
const moment = z.strictObject({ event: z.enum(['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Stop', 'PreToolUse']),
    again: z.boolean().optional(), reason: label.optional(), tool: label.optional(), thing: label.optional() });
const request = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/);
const room = 1300;
export async function lookCall(p, grant, work, { action, input, client }, ctx) {
    const me = client ? under(grant, client) : grant;
    try {
        if (action === 'picture')
            return picture(p, grant, work, input, ctx);
        guard(input);
        if (action === 'about') {
            const shared = things(p), all = { ok: true, project: p.projectId, name: grant.name, access: work ? 'work' : 'read', shared };
            return fits(all) ? all : { ...all, shared: [], unlisted: shared.map(t => t.name).slice(0, 10) };
        }
        const { offset, snapshot, ...body } = input;
        if (action === 'list' || action === 'show' || action === 'rules')
            return await invoke(p, me, 'look', { action, input: JSON.stringify(body), offset, snapshot }, fits, true, ctx, 'link');
        if (action === 'queue')
            return await invoke(p, me, 'resource', { action: 'list', input: JSON.stringify(body), offset, snapshot }, fits, true, ctx, 'link');
        check(work, 'LINK_READ_ONLY');
        if (action === 'take' || action === 'renew' || action === 'release')
            return await invoke(p, me, 'resource', { action, input: JSON.stringify(input) }, fits, true, ctx, 'link');
        const { request: id, ...data } = input, key = request.parse(id);
        const at = action === 'event' && client ? moment.parse(data) : undefined, answerNow = () => {
            const said = react(client.kind, p, me, at, ctx, 1000);
            return said ? { say: short(said) } : {};
        };
        // Asking for a thing twice changes nothing, and it happens at every command. No record is needed.
        if (at?.event === 'PreToolUse')
            return { ok: true, ...answerNow() };
        const { before, after, edits, ...rest } = data;
        const print = digest(action === 'submit' ? [action, rest, before?.sha256, after?.sha256] : [action, data]);
        const reply = once(p, me, key, print, ctx, () => {
            if (action === 'next')
                return next(p, me, data, ctx, room);
            if (action === 'submit')
                return handed(p, grant, me, data, ctx);
            if (action === 'note') {
                const own = sha(me.sessionUuid + ' ' + key).slice(0, 32);
                try {
                    return note(p, me, data, ctx, own, room);
                }
                catch (e) {
                    // The first try was saved before its reply was lost.
                    if (!/REQUEST_ID_CONFLICT|REQUEST_REPLAY/.test(reason(e)))
                        throw e;
                    return { task: data.task, saved: 'already' };
                }
            }
            if (action === 'turn')
                return turn(p, me, data, ctx);
            check(at, 'INVALID_INPUT');
            return answerNow();
        });
        return { ...squeeze({ ...reply }), ok: true };
    }
    catch (e) {
        const out = refusal(reason(e), e instanceof Told ? e.say : undefined);
        return fits(out) ? out : { ok: false, error: { code: reason(e) } };
    }
}
