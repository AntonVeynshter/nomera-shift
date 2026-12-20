// The request prefix uses the existing BINARY unique index even in older stores.
// Also require the operation column. A normal comment cannot forge a delivery.
// Each linked proof is invalidated on the first subsequent rejection or reopen.
export function deliveries(db, tick) {
    const versions = new Map();
    // Order the indexed subset. Ordering by the rowid directly can select a scan
    // of the entire project journal in order to avoid a temporary sort.
    const rows = db.prepare(`SELECT json,task_id FROM events WHERE request_id >= ?
    AND request_id < ? AND operation='handoff' ORDER BY +seq`);
    let review;
    for (const raw of rows.iterate('handoff:', 'handoff;')) {
        tick();
        const event = JSON.parse(String(raw.json));
        const a = event.details.address;
        const { seq, taskId, at, actor } = event;
        const old = a.previous && versions.get(a.previous);
        if (old) {
            old.history.push(seq);
            if (a.kind === 'withdraw' || a.kind === 'replace') {
                old.state = a.kind === 'withdraw' ? 'withdrawn' : 'replaced';
                old.endedBy = seq;
            }
            else {
                const recipient = old.recipients.find((r) => r.task === taskId);
                if (recipient && a.kind === 'read')
                    recipient.read = {
                        by: actor.sessionUuid,
                        seq,
                        assignment: event.details.assignmentBefore,
                    };
                if (recipient && a.kind === 'link') {
                    review ??= db.prepare(`SELECT
            min(seq) FILTER (WHERE operation IN ('reopen','cancel') OR
              (operation='author_acceptance' AND json_extract(json,'$.details.decision')='rejected')) AS reset,
            min(seq) FILTER (WHERE operation='author_acceptance' AND
              json_extract(json,'$.details.decision')='accepted') AS accepted
            FROM events WHERE task_id=? AND seq>?`);
                    const { reset, accepted } = review.get(raw.task_id, a.proof);
                    recipient.work = {
                        by: actor.sessionUuid,
                        stage: a.stage,
                        proof: a.proof,
                        ...(reset
                            ? { invalidated: reset }
                            : accepted && a.stage === 'technical'
                                ? { acceptedByOwner: accepted }
                                : {}),
                    };
                }
            }
        }
        if (a.kind === 'publish' || a.kind === 'replace') {
            versions.set(seq, {
                seq,
                source: taskId,
                at,
                sender: actor.sessionUuid,
                edition: a,
                recipients: a.to.map((task) => ({ task })),
                state: 'current',
                history: [seq],
            });
        }
    }
    return [...versions.values()];
}
export function addresses(records) {
    const map = new Map();
    for (const d of records) {
        if (d.state !== 'current')
            continue;
        for (const task of d.edition.to) {
            const entries = map.get(task) ?? [];
            entries.push(d);
            map.set(task, entries);
        }
    }
    return map;
}
export function notice(list, task, assignment) {
    if (!list?.length)
        return undefined;
    const first = list.find((x) => x.recipients.find((r) => r.task === task)?.read?.assignment !== assignment || !assignment) ?? list[0];
    const recipient = first.recipients.find((r) => r.task === task);
    const crop = (s) => Array.from(s).slice(0, 100).join('');
    return {
        count: list.length,
        seq: first.seq,
        source: first.source,
        next: crop(first.edition.next),
        seen: !!assignment && recipient.read?.assignment === assignment,
        more: 'handoff inbox',
    };
}
export function addressedTo(ev, input, byId, actor) {
    if (ev.action !== 'handoff')
        return false;
    const a = ev.details.address;
    return a.to.some((key) => {
        const target = byId.get(key);
        return ((input.task && input.task === key) ||
            (input.role && input.role === target?.role) ||
            (input.me && actor?.sessionUuid && actor.sessionUuid === target?.assignment?.holder?.sessionUuid));
    });
}
