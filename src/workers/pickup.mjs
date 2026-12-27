// Keep optional dependencies lazy for projects without memory.
import { createRequire } from 'node:module';
const load = createRequire(import.meta.url);
function enrich(p, actor, source, body, fits) {
    if (!actor || !body.ok || body.replayed || source.replayed)
        return body;
    const selection = source.selection ?? source.task?.selectionReason;
    const id = ['claim', 'renew', 'takeover', 'role-join', 'edit'].includes(source.operation ?? '')
        ? source.target?.id : selection?.action === 'continue' ? source.task?.id ?? source.selection?.taskId : undefined;
    if (!id || !p)
        return body;
    const memory = enabled(p) && source.operation !== 'edit';
    if (!memory && !['renew', 'edit'].includes(source.operation ?? '') && selection?.action !== 'continue')
        return body;
    const { native } = load('./core.mjs');
    const { taskNotice, compact } = load('./directive-view.mjs');
    const { t, notice, repeat } = native(p, store => {
        const t = store.getTask(id);
        const orders = store.directives();
        let repeat;
        try {
            const { repeatAdvice } = load('./stalls.mjs');
            repeat = repeatAdvice(p, store, actor, t, orders);
        }
        catch { /* An optional observation cannot invalidate a committed response. */ }
        return { t, notice: taskNotice(orders, actor, t), repeat };
    });
    if (t.assignment?.holder?.sessionUuid !== actor.sessionUuid)
        return body;
    let result = body;
    if (notice?.status === 'active' && !('directives' in body)) {
        const full = { ...body, directives: notice };
        const short = { ...body, directives: compact(notice) };
        if (!fits(short) && !fits(full))
            return body;
        result = fits(full) ? full : short;
    }
    if (repeat && fits({ ...result, repeat }))
        result = { ...result, repeat };
    if (!memory)
        return result;
    try {
        const { candidates, deliver } = load('./hint-delivery.mjs');
        return deliver(p, actor, id, candidates(p, t), result, fits);
    }
    catch {
        return result;
    }
}
const enabled = (p) => p?.knowledge?.enabled === true;
function delivery(p, actor, value, fits) {
    if (!actor || !p)
        return value;
    try {
        const { ordinary } = load('./directive-receipts.mjs');
        return ordinary(p, actor, value, fits);
    }
    catch {
        return value;
    }
}
export function pickupLine(p, actor, source, output, reading = false) {
    if (!p || !reading && !(source.operation || source.selection || source.task?.selectionReason))
        return output;
    try {
        const body = JSON.parse(output);
        const fits = (v) => Buffer.byteLength(JSON.stringify(v) + '\n') <= 1792;
        const base = enrich(p, actor, source, body, fits);
        const value = reading || 'directives' in base ? delivery(p, actor, base, fits) : base;
        return value === body ? output : JSON.stringify(value) + '\n';
    }
    catch {
        return output;
    }
}
export function pickupWire(p, actor, response, fits, reading = false) {
    if (!p || response.isError)
        return response;
    try {
        const body = JSON.parse(response.content[0].text);
        const encode = (v) => ({ ...response, content: [{ ...response.content[0], text: JSON.stringify(v) }] });
        const accepts = (v) => fits(encode(v));
        const base = reading ? body : enrich(p, actor, body, body, accepts);
        const value = reading || ('directives' in base && body.operation) ? delivery(p, actor, base, accepts) : base;
        return value === body ? response : encode(value);
    }
    catch {
        return response;
    }
}
const observers = new WeakMap();
export function observeNext(query, ...args) {
    observers.get(query)?.(...args);
}
export function nextPickup(p, actor) {
    let messages = false;
    let held;
    let repeat;
    const collect = (store, choice, orders, read) => {
        const task = choice.selection?.action === 'continue' ? choice.task : null;
        const signals = read(task ?? undefined);
        messages = orders.length > 0 || signals.relay;
        if (!task || task.assignment?.holder.sessionUuid !== actor.sessionUuid)
            return;
        held = task;
        try {
            const { repeatAdvice } = load('./stalls.mjs');
            repeat = repeatAdvice(p, store, actor, task, orders, signals.counts);
        }
        catch { /* Optional evidence cannot invalidate the selected task. */ }
    };
    return {
        select(query, read) {
            observers.set(query, collect);
            try {
                return read();
            }
            finally {
                observers.delete(query);
            }
        },
        present(response, fits) {
            if (response.isError || (!messages && !held))
                return response;
            try {
                const body = JSON.parse(response.content[0].text);
                const encode = (v) => ({ ...response, content: [{ ...response.content[0], text: JSON.stringify(v) }] });
                const accepts = (v) => fits(encode(v));
                let result = body;
                if (held && body.task?.id === held.id && body.selection?.action === 'continue') {
                    if (repeat && accepts({ ...body, repeat }))
                        result = { ...body, repeat };
                    if (enabled(p)) {
                        try {
                            const { candidates, deliver } = load('./hint-delivery.mjs');
                            result = deliver(p, actor, held.id, candidates(p, held), result, accepts);
                        }
                        catch { /* Keep selection, restrictions and delivery on a hint failure. */ }
                    }
                }
                if (messages)
                    result = delivery(p, actor, result, accepts);
                return result === body ? response : encode(result);
            }
            catch {
                return response;
            }
        },
    };
}
