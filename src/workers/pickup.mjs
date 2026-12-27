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
export function pickupLine(p, actor, source, output) {
    if (!p || !(source.operation || source.selection || source.task?.selectionReason))
        return output;
    try {
        const body = JSON.parse(output);
        const value = enrich(p, actor, source, body, v => Buffer.byteLength(JSON.stringify(v) + '\n') <= 1792);
        return value === body ? output : JSON.stringify(value) + '\n';
    }
    catch {
        return output;
    }
}
export function pickupWire(p, actor, response, fits) {
    if (!p || response.isError)
        return response;
    try {
        const body = JSON.parse(response.content[0].text);
        const encode = (v) => ({ ...response, content: [{ ...response.content[0], text: JSON.stringify(v) }] });
        const value = enrich(p, actor, body, body, v => fits(encode(v)));
        return value === body ? response : encode(value);
    }
    catch {
        return response;
    }
}
