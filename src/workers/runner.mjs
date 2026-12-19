import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { atomic, bytes, check, execute, native, reason, reload, row, rows, } from './core.mjs';
import { runtime } from './controls.mjs';
import { checkpoint, prompt } from './context.mjs';
import { claim, cleanupClaim, deliver, finishReleased } from './delivery.mjs';
import { collect, enabled, verifyAuthor } from './events.mjs';
import { index } from './indexer.mjs';
import { estimate, reserve, runById, set, setting, settle } from './ledger.mjs';
import { fingerprint, lookup, permission, policy, publicData, rule, } from './policy.mjs';
import { prepare, RateLimit, validate, web } from './providers.mjs';
const running = "('preparing','sent','applying')";
// Older ledgers have no claim markers. Inspect current holders once on upgrade.
function indexClaims(db, p) {
    if (setting(db, 'claimsIndexed'))
        return;
    if (row(db, 'SELECT 1 FROM worker_runs WHERE started IS NOT NULL LIMIT 1')) {
        for (const t of native(p, (s) => s.getRoleContext([]).tasks)) {
            const id = t.assignment?.holder.sessionUuid;
            if (id && row(db, 'SELECT 1 FROM worker_runs WHERE id=? AND task=?', id, t.id))
                set(db, 'claim:' + id, '');
        }
        for (const r of rows(db, "SELECT * FROM worker_runs WHERE state='ready'"))
            finishReleased(db, p, r);
    }
    set(db, 'claimsIndexed', '1');
}
export function recover(db, p, at = Date.now()) {
    const recovered = atomic(db, () => {
        indexClaims(db, p);
        const stale = rows(db, 'SELECT * FROM worker_runs WHERE state IN ' + running + ' AND until<=?', at);
        for (const r of stale) {
            if (r.state === 'applying' && finishReleased(db, p, r))
                continue;
            const state = r.state === 'sent' ? 'unknown' : r.cancelled ? 'cancelled' : r.result ? 'ready' : 'queued';
            const error = state === 'unknown' ? 'DELIVERY_UNCERTAIN' : 'RECOVERED';
            execute(db, 'UPDATE worker_runs SET state=?,writer=NULL,error=? WHERE id=?', state, error, r.id);
            execute(db, "UPDATE worker_attempts SET state='unknown' WHERE run=? AND state='sent'", r.id);
        }
        return new Set(stale.map((r) => r.id));
    });
    // Only outstanding claims need checking. Never resubmit or settle an attempt here.
    const pending = rows(db, `SELECT r.* FROM worker_state s CROSS JOIN worker_runs r ON r.id=substr(s.key,7)
     WHERE s.key GLOB 'claim:*' AND r.state IN ('failed','cancelled','unknown','done')`);
    for (const r of pending)
        if (cleanupClaim(db, p, r))
            recovered.add(r.id);
    return recovered.size;
}
function retire(db, c, p) {
    return atomic(db, () => {
        const signature = fingerprint(c, p);
        check(signature === setting(db, 'policy'), 'RECONFIGURE_REQUIRED');
        return rows(db, `UPDATE worker_runs SET state='failed',writer=NULL,
      error=CASE WHEN policy<>? THEN 'POLICY_CHANGED' ELSE 'DURATION_LIMIT' END
      WHERE state IN ('queued','ready') AND (policy<>? OR (state='queued' AND started IS NOT NULL AND until<=?)) RETURNING *`, signature, signature, Date.now());
    });
}
function pick(db, c, p) {
    return atomic(db, () => {
        if (setting(db, 'stopped') === '1' || setting(db, 'overrun') === '1')
            return;
        const signature = fingerprint(c, p);
        if (signature !== setting(db, 'policy'))
            return;
        const active = rows(db, 'SELECT * FROM worker_runs WHERE state IN ' + running);
        if (active.length >= c.parallel)
            return;
        const roles = c.bindings
            .filter((b) => enabled(db, b) && active.filter((x) => x.role === b.role).length < b.parallel)
            .map((b) => b.role);
        const models = c.providers
            .filter((m) => active.filter((x) => x.model === m.id).length < m.parallel)
            .map((m) => m.id);
        if (!roles.length || !models.length)
            return;
        const now = Date.now();
        const r = row(db, `SELECT * FROM worker_runs WHERE state IN ('queued','ready') AND available<=?
      AND policy=? AND role IN (SELECT value FROM json_each(?)) AND model IN (SELECT value FROM json_each(?))
      AND (state='ready' OR started IS NULL OR until>?) ORDER BY created,rowid LIMIT 1`, now, signature, JSON.stringify(roles), JSON.stringify(models), now);
        if (!r)
            return;
        const b = rule(c, r.role);
        const state = r.result ? 'applying' : 'preparing', writer = randomUUID();
        const start = r.started ?? now, until = r.result ? now + 30000 : start + b.seconds * 1000;
        execute(db, 'UPDATE worker_runs SET state=?,writer=?,until=?,started=? WHERE id=?', state, writer, until, start, r.id);
        // Commit the cleanup obligation before the separate native claim can succeed.
        if (b.execution === 'claim')
            set(db, 'claim:' + r.id, '');
        return runById(db, r.id);
    });
}
function reject(db, r, b, err, c, p) {
    atomic(db, () => {
        const cur = runById(db, r.id);
        if (cur.writer !== r.writer || !['sent', 'preparing', 'applying'].includes(cur.state))
            return;
        const sent = cur.state === 'sent';
        const kind = sent
            ? row(db, "SELECT kind FROM worker_attempts WHERE run=? AND state='sent'", r.id)?.kind
            : undefined;
        const rejected = sent && err instanceof RateLimit;
        const unknown = sent && !rejected;
        if (sent)
            execute(db, `UPDATE worker_attempts SET state=?,spent=? WHERE run=? AND state='sent'`, unknown ? 'unknown' : 'rejected', unknown ? null : 0, r.id);
        const message = reason(err);
        if (rejected && cur.tries < b.retries && !cur.cancelled) {
            const modelRetry = row(db, "SELECT count(*) n FROM worker_attempts WHERE run=? AND kind='model' AND state='rejected'", cur.id).n;
            const model = kind === 'search' ? cur.model : (b.fallbacks[modelRetry - 1] ?? cur.model);
            const available = Date.now() + Math.max(err.after, b.delayMs * 2 ** cur.tries);
            let funded = true;
            try {
                if (model !== cur.model && estimate(p, b, lookup(c, cur.model), 0) === 0)
                    funded = estimate(p, b, lookup(c, model), 0) === 0 && lookup(c, model).imageFee === 0;
            }
            catch {
                funded = false;
            }
            if (available < cur.until && funded && (!b.cross || lookup(c, model).family !== cur.author)) {
                execute(db, `UPDATE worker_runs SET state='queued',tries=tries+1,available=?,model=?,error=? WHERE id=?`, available, model, message, r.id);
                return;
            }
        }
        const terminal = unknown ? 'unknown' : cur.cancelled ? 'cancelled' : 'failed';
        execute(db, `UPDATE worker_runs SET state=?,error=?,until=0 WHERE id=?`, terminal, unknown ? 'DELIVERY_UNCERTAIN' : message, r.id);
    });
}
function keep(db, r) {
    const cur = runById(db, r.id);
    check(cur.writer === r.writer && !cur.cancelled && cur.until > Date.now() && setting(db, 'stopped') !== '1', 'RUN_NOT_ACTIVE');
}
async function requestStep(db, p, c, b, m, r, signal) {
    keep(db, r);
    permission(c, b, m);
    check(!b.cross || (r.author && r.author !== m.family), 'NO_INDEPENDENT_MODEL');
    const { ctx, task: current, inputs } = prompt(p, c, b, m, r);
    if (b.cross)
        verifyAuthor(db, p, c, r, current);
    const ck = checkpoint(r);
    ck.inputs = inputs;
    if (b.execution === 'claim')
        check(current.assignment?.holder.sessionUuid === r.id && Date.parse(current.assignment.expiresAt) > r.until, 'LEASE_TOO_SHORT');
    if (r.step || r.context)
        check(current.revision === r.revision, 'STALE_TASK');
    const wantsSearch = b.sources.includes('web') && b.query && b.external && c.search && !ck.links;
    const last = r.step + 1 >= b.steps;
    check(r.step < b.steps, 'STEP_LIMIT');
    const next = () => execute(db, "UPDATE worker_runs SET state='preparing',revision=?,context=? WHERE id=?", current.revision, JSON.stringify(ck), r.id);
    const amount = estimate(p, b, m, ctx.pictures.length);
    if (wantsSearch && c.search) {
        const fetchLinks = web(c, b);
        const fee = c.search.fee;
        const a = reserve(db, p, c, b, m, r, 'search', fee);
        ck.links = await fetchLinks(signal);
        settle(db, p, a, r, m, null, 0, next);
        return;
    }
    const send = prepare({ m, b, ctx, last }), images = ctx.pictures.length;
    const a = reserve(db, p, c, b, m, r, 'model', amount);
    const data = await send(signal);
    let result = null, error = null;
    try {
        const reply = validate(data, b, ctx, last);
        publicData(c, reply);
        if (reply.tool) {
            const tool = reply.tool;
            check(m.features.includes('tools') &&
                !ck.requests?.some((x) => x.name === tool.name && x.query === tool.query), 'TOOL_LOOP');
            if (tool.name === 'read')
                check(b.files.some((x) => x.path === tool.query && x.kind !== 'images'), 'TOOL_REFUSED');
            ck.requests = [...(ck.requests ?? []), tool];
        }
        else {
            check(reply.result && bytes(reply.result) <= 32768, 'RESPONSE_LIMIT');
            result = JSON.stringify(reply.result);
        }
    }
    catch (e) {
        error = reason(e);
    }
    settle(db, p, a, r, m, data.usage, images, () => {
        next();
        execute(db, 'UPDATE worker_runs SET state=?,result=?,step=step+1,error=? WHERE id=?', error ? 'failed' : result ? 'applying' : 'preparing', result, error, r.id);
    });
}
async function processRun(db, original, c, first) {
    const b = rule(c, first.role);
    const controller = new AbortController();
    const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(Math.max(1, first.until - Date.now())),
    ]);
    const interval = setInterval(() => {
        try {
            keep(db, first);
            if (!enabled(db, b))
                controller.abort();
        }
        catch {
            controller.abort();
        }
    }, 100);
    try {
        if (b.execution === 'claim' && !first.result)
            atomic(db, () => {
                keep(db, first);
                claim(reload(original), first);
            });
        for (;;) {
            const r = runById(db, first.id);
            if (r.writer !== first.writer || !['applying', 'preparing'].includes(r.state))
                break;
            keep(db, r);
            const p = reload(original);
            check(fingerprint(runtime(db, policy(p)), p) === r.policy && enabled(db, b), 'POLICY_CHANGED');
            if (r.state === 'applying') {
                deliver(db, p, c, b, r);
                break;
            }
            await requestStep(db, p, c, b, lookup(c, r.model), r, signal);
        }
    }
    catch (e) {
        reject(db, first, b, e, c, original);
    }
    finally {
        clearInterval(interval);
        const final = runById(db, first.id);
        if (b.execution === 'claim' && final.writer === first.writer && final.state !== 'queued')
            cleanupClaim(db, reload(original), final);
    }
    const { id, state, error } = runById(db, first.id);
    return { id, state, error };
}
export async function tick(db, p, c) {
    check(setting(db, 'policy') === fingerprint(c, p) && setting(db, 'approved') === fingerprint(policy(p), p), 'RECONFIGURE_REQUIRED');
    const recovered = recover(db, p);
    const knowledge = p.knowledge;
    if (knowledge?.enabled && knowledge.autoIndex)
        index(p);
    const queued = collect(db, p, c);
    for (const r of retire(db, c, p))
        if (r.started)
            cleanupClaim(db, p, r);
    const batch = [];
    for (let i = 0; i < c.parallel; i++) {
        const run = pick(db, c, p);
        if (!run)
            break;
        batch.push(run);
    }
    const results = await Promise.all(batch.map((r) => processRun(db, p, c, r)));
    return { queued, recovered, results };
}
export async function serve(db, p, ms) {
    const interrupt = () => set(db, 'stopped', '1');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    set(db, 'stopped', '0');
    set(db, 'serviceError', '');
    let cycles = 0;
    try {
        while (setting(db, 'stopped') !== '1') {
            set(db, 'heartbeat', new Date().toISOString());
            const fresh = reload(p);
            const active = runtime(db, policy(fresh));
            const summary = await tick(db, fresh, active);
            cycles++;
            if (!summary.results.length)
                await delay(ms);
        }
        return { stopped: true, cycles };
    }
    catch (e) {
        set(db, 'serviceError', reason(e));
        set(db, 'stopped', '1');
        throw e;
    }
    finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
    }
}
