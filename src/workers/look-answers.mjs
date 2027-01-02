// Read the person's replies without consuming notices, marking rules delivered or
// claiming work. An answer belongs to its submission, not the task's next holder.
import { z } from 'zod';
import { holderUuid } from '../roles.mjs';
import { check, label } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { markedName } from './link-protocol.mjs';
import { brief, cards, range } from './look.mjs';
import { humanIds, meta } from './look-key.mjs';
import { closedFor } from './look-notices.mjs';
import { where } from './look-media.mjs';
import { matching, rules } from './look-rules.mjs';
const options = z.strictObject({ place: label.optional() });
function add(notes, key, message) {
    const group = notes.get(key) ?? [];
    group.push(message);
    notes.set(key, group);
}
function words(notes) {
    return notes?.length ? { person: notes.map(m => m.words) } : {};
}
function picture(p, marked, far) {
    if (!marked?.file || !markedName.test(marked.file))
        return;
    // A missing picture folder must not hide the person's words or coordinates.
    try {
        return far ? marked.file : where(p, marked);
    }
    catch {
        return;
    }
}
export function answers(p, actor, raw, ctx, far = false) {
    const { place } = options.parse(raw), id = holderUuid(actor);
    check(id, 'INVALID_INPUT');
    return coordinate(p, false, ctx, (db, now, tick) => {
        const all = cards(db).filter(c => !c.replaced).sort((a, b) => (b.answer?.at ?? b.at) - (a.answer?.at ?? a.at));
        const closed = closedFor(db, actor).map(x => x.notice);
        const cancelled = new Set(db.prepare("SELECT task_id FROM task_meta WHERE state='cancelled'").all().map(row => String(row.task_id)));
        const mine = all.filter(c => c.answer && holderUuid(c.by) === id && !cancelled.has(c.task));
        const byLook = new Map(mine.map(c => [c.look, c]));
        const foreign = new Set(), held = new Set();
        for (const c of all)
            if (holderUuid(c.by) !== id) {
                foreign.add(c.task);
                // A linked request quotes the original reply verbatim.
                if (c.answer?.followUp)
                    foreign.add(c.answer.followUp);
            }
        // A new task can carry private words without creating a dependency.
        const authors = new Map(all.map(c => [c.look, holderUuid(c.by)]));
        const prefix = 'shift.look.parent.';
        for (const [key, look] of range(db, prefix))
            if (authors.get(look) !== id)
                foreign.add(key.slice(prefix.length));
        // A task can be open again after release. The current assignment alone
        // cannot establish who was addressed by messages from older clients.
        const moves = "SELECT task_id,operation,actor_id FROM events WHERE operation IN ('claim','takeover','transfer','reassign')";
        for (const e of db.prepare(moves).iterate()) {
            if (e.operation === 'transfer' || e.operation === 'reassign' || String(e.actor_id).toLowerCase() !== id)
                foreign.add(String(e.task_id));
            else
                held.add(String(e.task_id));
        }
        const replies = new Map(), requests = new Map();
        const messages = range(db, 'shift.look.say.').map(r => r[1]).sort((a, b) => b.at - a.at);
        for (const m of messages) {
            const target = m.to?.toLowerCase();
            if (target ? target !== id : foreign.has(m.task) || (m.readBy && m.readBy.toLowerCase() !== id))
                continue;
            const card = m.look ? byLook.get(m.look) : mine.find(c => c.task === m.task && c.answer.at <= m.at);
            if (card && card.task === m.task)
                add(replies, card.look, m);
            else if (!m.look)
                add(requests, m.task, m);
        }
        const items = mine.map(c => {
            const notes = replies.get(c.look), file = !c.reopened && picture(p, c.answer.marked, far);
            const item = brief(foreign.has(c.task) ? { ...c, kept: undefined } : c);
            return { at: Math.max(c.reopened?.at ?? c.answer.at, notes?.[0]?.at ?? 0), item: { ...item, ...words(notes), ...(file && { picture: file }) } };
        }).sort((a, b) => b.at - a.at).map(r => r.item);
        const owners = humanIds(db);
        const open = "SELECT m.task_id,m.title,m.created_ms,e.actor_id,json_extract(t.json,'$.source') AS source," +
            "json_extract(m.metadata_json,'$.assignment.holder.sessionUuid') AS holder," +
            "json_extract(m.metadata_json,'$.assignmentGeneration') AS generation FROM task_meta m " +
            "JOIN tasks t ON t.id=m.task_id JOIN events e ON e.task_id=m.task_id AND e.operation='create' " +
            "WHERE m.state IN ('open','waiting','blocked','in_progress') ORDER BY m.created_ms DESC, m.task_id";
        const wishes = db.prepare(open).all().flatMap(r => {
            const task = String(r.task_id), notes = requests.get(task);
            if (foreign.has(task) || (r.holder !== null && String(r.holder).toLowerCase() !== id))
                return [];
            if (r.generation !== 0 && !held.has(task))
                return [];
            // A free-form source label supplied by an agent does not identify the person.
            const requested = meta(db, 'shift.look.requested.' + task) || (r.source === 'person' && owners.has(String(r.actor_id).toLowerCase()));
            if (!requested && !(held.has(task) && notes))
                return [];
            return [{ at: notes?.[0]?.at ?? Number(r.created_ms), wish: { task, title: String(r.title), ...words(notes) } }];
        }).sort((a, b) => b.at - a.at).map(r => r.wish);
        const current = rules(db, now, tick);
        const notices = (place ? matching(current, place) : current).sort((a, b) => b.at - a.at)
            .map(r => r.place ? r.place + ': ' + r.text : r.text);
        return { ...(closed.length && { closed }), items, wishes, rules: notices };
    });
}
