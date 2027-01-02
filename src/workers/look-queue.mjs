export function countdowns(now = () => performance.now()) {
    const waiting = new Map();
    function finish(key, reason) {
        const item = waiting.get(key);
        if (!item)
            return;
        waiting.delete(key);
        item.finish(reason === 'undo' && now() >= item.end ? 'send' : reason);
    }
    return {
        add(key, show, done) {
            if (waiting.has(key))
                return false;
            waiting.set(key, { end: now() + 8000, show, finish: done });
            show(8);
            return true;
        },
        finish,
        tick() {
            const t = now();
            for (const [key, item] of waiting) {
                const left = Math.ceil((item.end - t) / 1000);
                if (left <= 0)
                    finish(key, 'send');
                else
                    item.show(left);
            }
        },
        last: () => [...waiting.keys()].at(-1),
        flush(reason) { for (const key of waiting.keys())
            finish(key, reason); },
    };
}
export const outboxCss = `
#outbox{position:fixed;z-index:20;bottom:max(14px,env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);width:max-content;max-width:calc(100% - 24px);max-height:34dvh;overflow:auto;overscroll-behavior:contain;border-radius:12px;background:var(--ink);color:var(--panel);box-shadow:0 6px 26px #0003}
#outbox:empty,#recovery:empty{display:none}
#outbox>div{display:flex;align-items:center;gap:12px;padding:10px 12px 10px 18px;font-weight:600;min-width:0}
#outbox>div+div{border-top:1px solid var(--dim)}
#outbox strong{font-weight:600;min-width:0;max-width:42ch;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#outbox button{color:inherit;border:0;padding:7px;min-height:44px}
#outbox button:focus-visible{outline-offset:0}
#outbox .countdown{font-variant-numeric:tabular-nums;font-weight:500;opacity:.82}
#outbox .undo{color:var(--ink);background:var(--panel);padding-inline:16px}
#task-messages{bottom:var(--undo-gap,16px)}
#recovery section{overflow-wrap:anywhere}
#recovery p{white-space:pre-line}
#recovery button{white-space:normal;min-height:44px;margin:10px 8px 0 0}
#recovery details{margin-top:8px}
#recovery summary{cursor:pointer}
@media(max-width:600px){
  #outbox>div{padding:7px 8px 7px 12px;gap:6px;font-size:15px}
  #outbox .undo{padding-inline:12px}
}
`;
// Serialized into the page. Signed requests stay in memory, separate from recoverable human input.
export function outbox(clock, busy, send, paint, restore) {
    const tray = document.getElementById('outbox'), recovery = document.getElementById('recovery');
    const hidden = new Set(), active = new Set(), editing = new Map();
    const el = (tag, text = '', css = '') => {
        const e = document.createElement(tag);
        e.textContent = text;
        e.className = css;
        return e;
    };
    const button = (text, css, action) => {
        const b = el('button', text, css);
        b.type = 'button';
        b.onclick = action;
        return b;
    };
    // Make even the last button on a short screen reachable above the strip.
    new ResizeObserver(() => {
        const height = tray.children.length ? tray.offsetHeight + 28 + 'px' : '';
        document.documentElement.style.scrollPaddingBottom = height;
        document.body.style.paddingBottom = height;
        document.documentElement.style.setProperty('--undo-gap', height);
    }).observe(tray);
    async function draft(body, keepalive = false) {
        try {
            const response = await fetch(location.pathname + '/draft', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body), keepalive, signal: AbortSignal.timeout(10000),
            });
            if (response.ok)
                return await response.json();
        }
        catch { /* The untouched draft in this tab is still available. */ }
        return { ok: false };
    }
    const editKey = (data) => JSON.stringify([data.task, data.look, data.do === 'derive']);
    const recovered = new Set();
    async function readDrafts() {
        const list = await draft({ action: 'list' });
        if (!list.ok) {
            window.setTimeout(() => void readDrafts(), 15000);
            return;
        }
        if (list.busy)
            window.setTimeout(() => void readDrafts(), 31000);
        for (const { id, title, data } of list.items ?? []) {
            if (recovered.has(id) || [...editing.values()].includes(id))
                continue;
            recovered.add(id);
            const row = el('section'), note = el('output', '', 'say'), details = el('details');
            const words = [data.words, data.review?.keep, data.review?.variant,
                ...(data.review?.decisions ?? []).map(d => [d.point, tr(d.good ? 'good' : 'fix'), d.words].filter(Boolean).join(' · ')),
                ...(data.marks ?? []).map((s, i) => [i + 1, s.point, s.t === undefined ? '' : tr('sec', s.t), s.words].filter(Boolean).join(' · ')),
                ...(data.always ?? []).map(r => r.words)].filter(Boolean).join('\n');
            details.append(el('summary', tr('outboxWords')), el('p', words));
            const open = button(tr('outboxRestore'), '', async () => {
                if (busy.has(data.task))
                    return;
                open.disabled = drop.disabled = true;
                try {
                    await restore(data);
                    editing.set(editKey(data), id);
                    row.remove();
                }
                catch {
                    note.textContent = tr('outboxChanged');
                    open.disabled = drop.disabled = false;
                }
            });
            const drop = button(tr('outboxDiscard'), '', async () => {
                open.disabled = drop.disabled = true;
                if ((await draft({ action: 'discard', id })).ok)
                    row.remove();
                else {
                    note.textContent = tr('notSaved');
                    open.disabled = drop.disabled = false;
                }
            });
            row.append(el('h3', tr('outboxDraft', title)), el('p', tr('outboxCheck')), details, open, drop, note);
            recovery.append(row);
        }
    }
    function save(key, body, tasks, slots) {
        const { task = tasks[0], do: action, look = key.startsWith('look-') ? key : undefined, words, review, marks, always, kind, close, accept } = body;
        if (!task || (action !== 'accept' && action !== 'return' && action !== 'derive'))
            return;
        const data = { task, do: action, look, words, review, marks, kind, close, accept,
            always: always?.map(({ words, place }, i) => ({ words, place, at: slots[i] ?? i })) };
        const group = editKey(data), replaces = editing.get(group);
        if (!words && !review && !marks && !always && !replaces)
            return;
        const id = crypto.randomUUID();
        editing.set(group, id);
        const saved = { id, group, confirmed: false };
        void draft({ action: 'save', id, data, replaces }).then(reply => { saved.confirmed = reply.ok; });
        return saved;
    }
    let timer;
    function enqueue(key, title, action, body, tasks, slots) {
        if (active.has(key) || tasks.some(t => busy.has(t)))
            return Promise.resolve({ ok: false, say: tr('taskPending') });
        const prepared = structuredClone(body);
        const saved = save(key, prepared, tasks, slots);
        const hide = prepared.do !== 'derive' || prepared.close || prepared.accept;
        const verb = prepared.do === 'accept' || prepared.do === 'return' ? tr(prepared.do) : action;
        const row = el('div'), label = el('strong', key.startsWith('batch:') ? title : tr('outboxTitle', verb, title));
        label.title = label.textContent;
        const now = button('', 'countdown send-now', () => clock.finish(key, 'send'));
        now.title = tr('sendNow');
        now.setAttribute('aria-label', tr('sendNow'));
        const undo = button(tr('undo'), 'undo', () => clock.finish(key, 'undo'));
        undo.title = tr('outboxUndo', title);
        row.append(label, now, undo);
        tray.append(row);
        tray.scrollTop = tray.scrollHeight;
        active.add(key);
        for (const task of tasks) {
            busy.add(task);
            if (hide)
                hidden.add(task);
        }
        paint();
        return new Promise(resolve => {
            clock.add(key, n => {
                const value = tr('sec', n);
                if (now.textContent !== value)
                    now.textContent = value;
            }, async (reason) => {
                if (!clock.last()) {
                    window.clearInterval(timer);
                    timer = undefined;
                }
                let result;
                if (reason === 'send') {
                    undo.disabled = now.disabled = true;
                    now.textContent = tr('sending');
                    result = await send(prepared, true, saved?.id);
                }
                else if (reason === 'undo') {
                    if (saved)
                        void draft({ action: 'discard', id: saved.id }, true);
                }
                else
                    result = { ok: false, say: reason === 'moved' ? tr('cardChanged', title) : tr('outboxOffline') };
                if (saved && (reason === 'undo' || result?.ok))
                    editing.delete(saved.group);
                active.delete(key);
                for (const task of tasks) {
                    busy.delete(task);
                    hidden.delete(task);
                }
                row.remove();
                if (!result?.ok || !hide || result.failed?.length)
                    paint();
                if (result && !result.ok && saved && !saved.confirmed)
                    result.say = (result.say || tr('retryChange')) + ' ' + tr('outboxTabOnly');
                resolve(result);
            });
            timer ??= window.setInterval(() => clock.tick(), 150);
        });
    }
    window.addEventListener('pagehide', () => clock.flush('send'));
    window.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || e.defaultPrevented || e.repeat || e.isComposing || document.querySelector('dialog[open]'))
            return;
        const latest = clock.last();
        if (latest) {
            e.preventDefault();
            clock.finish(latest, 'undo');
        }
    });
    // A modal opened to inspect the next picture must not swallow the undo buttons.
    new MutationObserver(() => {
        const target = document.activeElement?.closest('dialog[open]') ?? [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;
        if (tray.parentElement !== target)
            target.append(tray);
    }).observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });
    return { enqueue, hidden, readDrafts, offline: () => clock.flush('offline'), moved: (key) => clock.finish(key, 'moved') };
}
