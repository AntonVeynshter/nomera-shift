import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { admin, atomic, check, digest, execute, id, integer, label, taskKey, native, now, row, rows, } from './core.mjs';
import { runtime, control } from './controls.mjs';
import { checkpoint, prompt } from './context.mjs';
import { baseline, decisions, enabled, enqueue, plan } from './events.mjs';
import { expenses, estimate, history, ledger, runById, set, setting, tariff } from './ledger.mjs';
import { fingerprint, lookup, permission, policy, rule } from './policy.mjs';
import { probe } from './providers.mjs';
import { cleanupClaim } from './delivery.mjs';
import { recover, serve, tick } from './runner.mjs';
const operation = z.strictObject({ role: label, task: taskKey, model: id.optional(), request: id.optional() });
const byRun = z.strictObject({ id: z.uuid() });
const byRole = z.strictObject({ role: label });
function configure(db, p, c, acknowledgement) {
    // A policy change must not strand expired attempts behind an old configuration.
    recover(db, p);
    for (const m of c.providers)
        tariff(p, m, Date.now(), true);
    const initial = setting(db, 'cursor') === undefined;
    const head = initial ? baseline(p) : 0;
    let seq = 0;
    if (initial)
        for (;;) {
            const events = decisions(p, seq);
            seq = events.at(-1)?.seq ?? seq;
            if (events.length < 64)
                break;
        }
    return atomic(db, () => {
        check(!row(db, "SELECT 1 FROM worker_runs WHERE state IN ('preparing','sent','applying')"), 'RUN_ACTIVE');
        if (acknowledgement) {
            check(setting(db, 'overrun') === '1', 'NO_OVERRUN');
            check(!row(db, 'SELECT 1 FROM worker_attempts WHERE spent IS NULL'), 'UNRESOLVED_CHARGES');
            set(db, 'lastOverrunReview', JSON.stringify({ evidence: acknowledgement, at: now() }));
            set(db, 'overrun', '0');
        }
        if (setting(db, 'cursor') === undefined) {
            set(db, 'cursor', String(head));
            set(db, 'decisions', String(seq));
        }
        const hash = fingerprint(c, p);
        if (setting(db, 'approved') !== hash) {
            set(db, 'controls', '[]');
            set(db, 'approved', hash);
            execute(db, "DELETE FROM worker_state WHERE key LIKE 'disabled:%' AND value='0'");
            set(db, 'policy', hash);
        }
        set(db, 'stopped', '0');
        return {
            configured: hash,
            bindings: c.bindings.length,
            providers: c.providers.length,
            cursor: Number(setting(db, 'cursor')),
        };
    });
}
function preview(db, p, c, args) {
    const a = operation.parse(args), b = rule(c, a.role);
    const plans = plan(db, p, c, b, { ...a, trigger: 'direct', key: 'preview' });
    return {
        requests: plans.map(({ model, t, family }) => {
            const m = lookup(c, model);
            const r = {
                id: randomUUID(),
                task: t.id,
                role: b.role,
                trigger: 'direct',
                context: null,
                author: family,
                checkTask: null,
            };
            const { ctx, size, digest } = prompt(p, c, b, m, r);
            let refusal = null;
            let maxStepMicros = null;
            try {
                permission(c, b, m);
                maxStepMicros = estimate(p, b, m, ctx.pictures.length);
            }
            catch (e) {
                refusal = e.message;
            }
            return {
                model,
                provider: m.family,
                enabled: enabled(db, b),
                endpoint: m.endpoint,
                system: ctx.system,
                data: ctx.data,
                images: ctx.pictures.length,
                contextUpperEstimate: size,
                digest,
                tools: b.tools,
                publicQuery: b.sources.includes('web') ? b.query : null,
                maxStepMicros,
                searchFeeMicros: b.sources.includes('web') ? c.search?.fee : null,
                refusal,
                networkRequests: 0,
            };
        }),
    };
}
function summary(db) {
    return {
        heartbeat: setting(db, 'heartbeat') ?? null,
        serviceError: setting(db, 'serviceError') || null,
        releaseErrors: rows(db, "SELECT substr(key,7) id,value error FROM worker_state WHERE key GLOB 'claim:*' AND value<>'' LIMIT 10"),
        stopped: setting(db, 'stopped') === '1',
        overrun: setting(db, 'overrun') === '1',
        cursor: Number(setting(db, 'cursor')),
        recent: rows(db, 'SELECT id,task,role,trigger,model,step,state,error,created FROM worker_runs ORDER BY created DESC LIMIT 50'),
    };
}
function cancel(db, key) {
    return atomic(db, () => {
        const r = runById(db, key);
        check(!['done', 'applying', 'unknown', 'failed'].includes(r.state), 'TOO_LATE_TO_CANCEL');
        execute(db, `UPDATE worker_runs SET cancelled=1,state=CASE WHEN state IN ('queued','ready') THEN 'cancelled'
      ELSE state END WHERE id=?`, r.id);
        return { id: key, state: runById(db, key).state, cancellationRequested: true };
    });
}
export async function ai(p, actor, action, args) {
    admin(actor);
    native(p, (s) => s.events({ limit: 1 }));
    const configureNow = action === 'configure';
    const db = ledger(p, configureNow);
    try {
        if (action === 'stop') {
            set(db, 'stopped', '1');
            return { stopped: true };
        }
        if (action === 'status')
            return summary(db);
        if (action === 'cancel') {
            const result = cancel(db, byRun.parse(args).id);
            const r = runById(db, result.id);
            if (r.started && r.state === 'cancelled')
                cleanupClaim(db, p, r);
            return result;
        }
        if (action === 'results') {
            const { id } = byRun.parse(args);
            const r = runById(db, id);
            return {
                id,
                state: r.state,
                model: r.model,
                role: r.role,
                task: r.task,
                revision: r.revision,
                authorProvider: r.author,
                inputs: checkpoint(r).inputs,
                error: r.error,
                fix: r.fix,
                step: r.step,
                tries: r.tries,
                result: r.result ? JSON.parse(r.result) : null,
                attempts: history(db, id),
            };
        }
        if (action === 'resolve') {
            const { attempt, chargedMicros, evidence } = z
                .strictObject({ attempt: z.uuid(), chargedMicros: integer(1e12), evidence: label })
                .parse(args);
            return atomic(db, () => {
                check(execute(db, `UPDATE worker_attempts SET state='reconciled',spent=?,resolution=?
          WHERE id=? AND state='unknown'`, chargedMicros, evidence, attempt) === 1, 'UNKNOWN_ATTEMPT_REQUIRED');
                if (row(db, 'SELECT 1 FROM worker_attempts WHERE id=? AND spent>hold', attempt))
                    set(db, 'overrun', '1');
                return { attempt, reconciled: true, replayed: false };
            });
        }
        const base = policy(p, configureNow);
        if (configureNow) {
            const input = z.strictObject({ acknowledgeOverrun: label.optional() }).parse(args);
            return configure(db, p, base, input.acknowledgeOverrun);
        }
        check(setting(db, 'approved') === fingerprint(base, p), 'RECONFIGURE_REQUIRED');
        if (['bind', 'budget', 'provider'].includes(action))
            return control(db, p, base, action, args);
        const c = runtime(db, base);
        check(setting(db, 'policy') === fingerprint(c, p), 'RECONFIGURE_REQUIRED');
        if (action === 'probe') {
            const m = lookup(c, z.strictObject({ model: id }).parse(args).model);
            check(m.wire === 'local' ||
                (c.mode === 'approved' && c.bindings.some((b) => b.external && b.models.includes(m.id))), 'EXTERNAL_ACCESS_DENIED');
            return await probe(m);
        }
        if (action === 'preview')
            return preview(db, p, c, args);
        if (action === 'run') {
            const a = operation.required({ request: true }).parse(args);
            const key = 'manual:' + a.request, hash = digest([a.role, a.task, a.model]);
            return atomic(db, () => {
                const prior = setting(db, key);
                if (prior) {
                    const saved = JSON.parse(prior);
                    check(saved.hash === hash, 'REQUEST_CONFLICT');
                    return { ids: saved.ids, replayed: true };
                }
                const ids = enqueue(db, p, c, rule(c, a.role), { ...a, trigger: 'direct', key });
                set(db, key, JSON.stringify({ hash, ids }));
                return { ids, replayed: false };
            });
        }
        if (action === 'serve')
            return await serve(db, p, z.strictObject({ intervalMs: integer(60000, 250).default(3000) }).parse(args).intervalMs);
        if (action === 'tick')
            return await tick(db, p, c);
        const b = rule(c, byRole.parse(args).role);
        if (action === 'enable' || action === 'disable') {
            set(db, 'disabled:' + b.role, action === 'disable' ? '1' : '0');
            return { role: b.role, enabled: enabled(db, b) };
        }
        const model = lookup(c, b.models[0]);
        if (action === 'expenses')
            return expenses(db, c, b, model);
        check(action === 'diagnose', 'UNKNOWN_ACTION');
        let refusal = null;
        try {
            permission(c, b, model);
            tariff(p, model);
        }
        catch (e) {
            refusal = e.message;
        }
        return {
            role: b.role,
            enabled: enabled(db, b),
            trigger: b.trigger,
            model: model.id,
            tools: b.tools,
            sources: b.sources,
            credentialAvailable: !model.keyEnv || !!process.env[model.keyEnv],
            refusal,
            last: setting(db, 'last:' + b.role) ?? 'no matching event',
            observed: now(),
        };
    }
    finally {
        db.close();
    }
}
