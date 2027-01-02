export const taskCss = `
#key input{min-width:0;max-width:100%}
.task-proposal,.task-late{background:color-mix(in srgb,var(--panel),#c68f23 16%);border-radius:10px;padding:14px 16px;overflow-wrap:anywhere;margin:14px 0}
.task-proposal:empty{display:none}
.task-proposal{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.task-proposal p{flex:1 1 270px;min-width:0}
.task-proposal .actions button{min-height:44px;background:var(--panel)}
.task-proposal .actions button.go,#detail .task-proposal .actions button.go{background:var(--go);color:var(--goink);border-color:var(--go)}
.task-proposal .say{width:100%;margin:0}
.taskrow .has-proposal{font-weight:500;display:block;font-size:14px;color:var(--warn);padding-top:4px}
@media(max-width:760px){.task-proposal .actions{width:100%}.task-proposal .actions .go{flex:auto;padding-inline:12px}.task-proposal .actions button:last-child{flex:none}}
.derive{background:var(--panel);color:var(--ink);height:fit-content;width:min(660px,94vw);max-height:92dvh;border-radius:16px;overscroll-behavior:contain}
.derive::backdrop{background:#0007}
.derive form{display:grid;grid-template-columns:minmax(0,1fr);padding:clamp(16px,2.4vw,24px);gap:14px;overflow-wrap:anywhere}
.derive button{color:inherit;border-color:var(--line);white-space:normal;overflow-wrap:anywhere;min-height:44px}
.derive button.go{color:var(--goink);border-color:var(--go);padding-inline:18px}
.derive .source{font-size:15px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.derive .pick-kind{display:flex}
.derive .pick-kind button:first-child{border-radius:8px 0 0 8px}
.derive .pick-kind button:last-child{border-radius:0 8px 8px 0}
.derive .pick-kind [aria-pressed=true]{color:var(--goink);border-color:var(--go);background:var(--go)}
.derive textarea{min-width:0;max-width:100%;font:inherit;color:inherit;background:transparent;border:1px solid var(--dim);border-radius:9px;padding:10px 12px;min-height:72px;resize:vertical}
.derive .check{display:flex;align-items:center;gap:10px;cursor:pointer;min-height:38px}
.derive .check input{width:22px;height:22px;accent-color:var(--ink);margin:0;flex:none}
.derive-context{display:flex;align-items:center;gap:12px;padding:12px 0;border-block:1px solid var(--line);font-size:15px}
.derive-context img{border-radius:5px;width:auto;max-width:24%;height:auto;max-height:84px;object-fit:contain;cursor:default}
.derive-context span{min-width:0}
.derive-context .picked-keep{display:inline-flex;align-items:center;vertical-align:middle;max-width:100%;color:var(--ink);font-weight:550;background:var(--page);border-radius:6px;padding-left:9px}
.derive .picked-keep button{border:0;min-width:40px;min-height:40px;padding:0 6px;font-size:23px;line-height:1;flex:none}
.derive .key{margin:0}
.derive .key input{min-width:0;max-width:100%}
.derive .actions button,.actions .task-derive{min-height:44px}
@media(max-width:760px){
  .review>.actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:stretch}
  .review>.actions button{min-height:44px;padding-inline:7px;line-height:1.25}
  .review>.actions .hint{align-self:center}
  .review>.actions .task-close{margin-left:0}
  .derive-context{flex-wrap:wrap;gap:8px}
  .derive-context img{max-width:47%;max-height:72px}
  .derive-context span{flex-basis:100%}
  .derive .pick-kind button{flex:1 1 auto;padding:7px 10px}
}
.actions .task-close{margin-left:auto}
#detail .detailbar{flex-wrap:wrap}
#detail .detailbar .dismiss{border:0;min-width:44px;min-height:44px;padding:0 6px;font-size:30px;font-weight:400;line-height:1}
#detail .detailbar .dismiss:hover{background:var(--page)}
#detail .detail-actions{display:flex;gap:8px;flex-wrap:wrap}
#detail .detail-key{margin:12px 0 0}
#detail .detail-key input{max-width:100%;min-width:0}
#detail .say{display:block;margin:10px 0}
#detail .say:empty{display:none}
#task-messages{position:fixed;inset:auto 0 16px;z-index:10;display:grid;justify-items:center;gap:8px;max-height:34dvh;overflow:auto;pointer-events:none}
#task-messages:empty{display:none}
#task-messages>div{pointer-events:auto;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-left:4px solid var(--warn);padding:10px 14px;border-radius:10px;display:flex;align-items:baseline;gap:14px;max-width:min(660px,94vw);overflow-wrap:anywhere;box-shadow:0 4px 16px #0001}
#task-messages span{white-space:pre-line}
#task-messages .dismiss{padding:0 6px;border:0;font-size:24px}
.task-pick{display:grid;grid-template-columns:44px minmax(0,1fr);align-items:stretch;border-top:1px solid var(--line)}
.task-pick>.taskrow{border:0}
.task-pick>label{display:flex;align-items:flex-start;padding-top:10px;min-height:44px}
.task-pick>label:has(input){cursor:pointer}
.task-pick:has(input:checked){background:var(--page)}
.task-pick input{width:22px;height:22px;margin:4px;accent-color:var(--ink);cursor:pointer}
#picked{display:flex;align-items:center;gap:10px;flex-wrap:wrap;position:sticky;top:6px;z-index:2;background:var(--page);padding:10px 14px;border-radius:10px;margin-bottom:12px}
#picked b{margin-right:auto}
#picked button{background:var(--panel);white-space:normal;overflow-wrap:anywhere}
#picked .go{background:var(--go);padding-inline:16px}
#history .past-actions{margin:-4px 12px 10px;padding-left:calc(17.5em + 24px);display:flex;gap:4px 12px;flex-wrap:wrap}
#history .past-actions button{background:none;border:0;min-height:30px;padding:0;color:var(--dim);font-size:15px;text-align:left;text-decoration:underline;font-weight:450;white-space:normal;overflow-wrap:anywhere}
#history .closed{color:var(--dim)}
@media(max-width:760px){
  #picked{gap:6px;padding:8px}
  #picked b{flex-basis:100%}
  #picked button{flex:1 1 105px;padding:8px}
  .task-pick{grid-template-columns:36px minmax(0,1fr)}
  #detail .detailbar{gap:5px;padding-block:6px}
  #detail .detail-actions{order:1;flex:1 1 100%;gap:6px}
  #detail .detail-actions:empty{display:none}
  #detail .detail-actions button{flex:1;padding:7px;min-height:44px;line-height:1.2}
  #history .past-actions{padding-left:0;margin-inline:5px}
  #history .past-actions button{min-height:38px}
}
`;
// Shared by the waiting cards, the task window, the selection and history.
export function taskActions(sign, send, pending, findCard, post) {
    const button = (text, css, press) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = css;
        b.textContent = text;
        b.onclick = press;
        return b;
    };
    const preparing = new Set();
    const busy = (task) => preparing.has(task) || pending.has(task);
    const open = (state) => state !== 'Done' && state !== 'Cancelled';
    const detail = document.getElementById('detail');
    const key = document.getElementById('keyfile');
    const messages = document.createElement('div');
    messages.id = 'task-messages';
    document.body.append(messages);
    const dismiss = (done) => {
        const b = button('×', 'dismiss', done);
        b.setAttribute('aria-label', tr('taskDismiss'));
        b.title = tr('taskDismiss');
        return b;
    };
    function report(text, retry) {
        const alert = document.createElement('div'), label = document.createElement('span');
        alert.setAttribute('role', 'alert');
        label.textContent = text;
        if (retry)
            retry.addEventListener('click', () => alert.remove(), { once: true });
        alert.append(label, ...(retry ? [retry] : []), dismiss(() => alert.remove()));
        messages.append(alert);
    }
    function detailKey() {
        const label = document.createElement('label'), input = document.createElement('input');
        label.className = 'key detail-key';
        label.textContent = tr('pmKeyFile');
        input.type = 'file';
        if (key.files?.length)
            input.files = key.files;
        input.onchange = () => { key.files = input.files; };
        label.append(input);
        return label;
    }
    async function prepare(t, action) {
        const { task, revision, look, token } = t;
        const signature = token ? await sign(token, action, '', [], {}) : undefined;
        return { do: action, task, revision, look, signature };
    }
    async function change(targets, source, action, selection = false) {
        const first = targets[0], ids = targets.map(t => t.task);
        if (!first || source.disabled)
            return;
        const detailMessage = detail.contains(source) && detail.querySelector('.task-message');
        const warn = (text) => {
            if (detailMessage && detailMessage.isConnected && detail.open)
                detailMessage.textContent = text;
            else
                report(text);
        };
        if (ids.some(busy)) {
            warn(tr('taskPending'));
            return;
        }
        source.disabled = true;
        ids.forEach(id => preparing.add(id));
        try {
            const items = await Promise.all(targets.map(t => prepare(t, action)));
            if (detailMessage) {
                if (!detail.open || !source.isConnected)
                    return;
                detail.close();
            }
            const body = selection ? { do: 'batch', items } : items[0];
            const heading = action === 'restore' ? tr('taskRestored') : tr('taskClosed');
            const title = selection ? count(ids.length) : first.title;
            const reply = await send(selection ? 'batch:' + crypto.randomUUID() : 'task:' + first.task, title, heading, body, ids);
            if (!reply)
                return;
            if (!reply.ok) {
                warn(reply.say || tr('saveFailed'));
                return;
            }
            if (reply.failed?.length) {
                const failed = new Set(reply.failed);
                const names = targets.filter(t => failed.has(t.task)).map(t => '• ' + t.title);
                report(tr('taskFailedList', '\n' + names.join('\n')) + '\n' + tr('taskSelectAgain'));
            }
            return reply;
        }
        catch (e) {
            warn(e.message || tr('saveFailed'));
        }
        finally {
            ids.forEach(id => preparing.delete(id));
            source.disabled = false;
        }
    }
    function single(target, action = 'close') {
        const b = button(tr(action === 'restore' ? 'taskRestore' : 'taskClose'), 'task-' + action, () => void change([target()], b, action));
        return b;
    }
    const plural = new Intl.PluralRules(tr.lang);
    function count(n) {
        const form = plural.select(n);
        return tr(form === 'one' ? 'taskCountOne' : form === 'few' ? 'taskCountFew' : 'taskCountMany', n);
    }
    const resume = new WeakMap();
    function newFrom(t, source, card, draft) {
        const d = document.createElement('dialog'), form = document.createElement('form');
        d.className = 'derive';
        d.setAttribute('aria-label', tr('taskDerive'));
        const header = document.createElement('div'), heading = document.createElement('h2'), title = document.createElement('p');
        heading.textContent = tr('taskDerive');
        title.className = 'source dim';
        title.textContent = tr('taskFrom', t.title);
        title.title = t.title;
        header.append(heading, title);
        const words = document.createElement('textarea'), error = document.createElement('output');
        words.value = draft?.words ?? source.words ?? '';
        words.rows = 2;
        words.oninput = () => { error.textContent = ''; };
        words.onkeydown = e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                form.requestSubmit();
            }
        };
        error.className = 'say';
        error.setAttribute('role', 'alert');
        const check = document.createElement('input'), label = document.createElement('label');
        check.type = 'checkbox';
        check.checked = !!(draft?.accept || draft?.close);
        label.className = 'check';
        label.append(check, tr(card ? 'taskAcceptThis' : 'taskCloseThis'));
        label.hidden = !!source.done;
        const context = document.createElement('div');
        context.className = 'derive-context dim';
        const pictures = source.shots.filter(s => !s.audio && !s.video).slice(0, 2);
        for (const s of pictures) {
            const img = document.createElement('img');
            img.src = s.src;
            img.alt = '';
            img.onerror = () => img.remove();
            context.append(img);
        }
        const kept = [...new Set(source.kept?.filter(Boolean))].join(', ');
        const text = document.createElement('span');
        const contents = source.shots.some(s => s.audio || s.video) ? 'taskWithFiles' : pictures.length ? 'taskWithPictures' : 'taskWithWords';
        text.textContent = tr(contents) + (kept ? ' ' + tr('taskWithKept', kept) : '');
        let picked = card ? undefined : draft?.review?.keep ?? source.picked;
        if (picked && source.kept?.includes(picked))
            picked = undefined;
        if (picked) {
            const tag = document.createElement('span');
            tag.className = 'picked-keep';
            const remove = button('×', '', () => { picked = undefined; tag.remove(); words.focus(); });
            remove.title = tr('taskRemoveKept');
            remove.setAttribute('aria-label', remove.title);
            tag.append(kept ? '✓ ' + picked : tr('taskWithKept', picked), remove);
            text.append(' ', tag);
        }
        context.append(text);
        const mode = document.createElement('div'), buttons = document.createElement('div'), note = document.createElement('p');
        mode.className = 'pick-kind';
        mode.setAttribute('role', 'group');
        mode.setAttribute('aria-label', tr('taskDerive'));
        buttons.className = 'actions';
        note.className = 'dim';
        note.textContent = tr('taskRuleRead');
        const task = button(tr('taskKind'), '', () => select(false)), rule = button(tr('taskRule'), '', () => select(true));
        const create = button('', 'go', () => form.requestSubmit()), cancel = button(tr('pmCancel'), '', () => d.close());
        mode.append(task, rule);
        buttons.append(create, cancel);
        let permanent = false;
        function select(isRule) {
            permanent = isRule;
            task.setAttribute('aria-pressed', String(!permanent));
            rule.setAttribute('aria-pressed', String(permanent));
            create.textContent = tr(permanent ? 'taskSaveRule' : 'taskCreate');
            context.hidden = permanent;
            note.hidden = !permanent;
            words.maxLength = permanent ? 300 : 500;
            words.setAttribute('aria-label', tr(permanent ? 'taskRule' : 'taskKind'));
            error.textContent = '';
        }
        select(draft?.kind === 'rule');
        form.append(header, mode, words, label, context, ...(t.token && !key.files?.length ? [detailKey()] : []), error, buttons, note);
        d.append(form);
        d.onclose = () => { if (!d.open)
            d.remove(); };
        const show = () => {
            document.body.append(d);
            d.showModal();
            words.focus();
        };
        const restore = (message) => {
            form.inert = false;
            error.textContent = message;
            if (!document.querySelector('dialog[open]') && (!message || document.activeElement === document.body))
                show();
            else
                report(message || tr('unsent'), button(tr('taskEditDraft'), 'small', show));
        };
        d.oncancel = e => { if (form.inert)
            e.preventDefault(); };
        form.onsubmit = async (e) => {
            e.preventDefault();
            if (form.inert || !d.open)
                return;
            const value = words.value.trim().replace(/[\r\n\t]+/g, ' ');
            if (!value || value.length > words.maxLength) {
                error.textContent = value ? tr('taskLength', words.maxLength) : tr(permanent ? 'taskNeedRule' : 'taskNeedText');
                words.focus();
                return;
            }
            if (permanent && value.length < 3) {
                error.textContent = tr('taskRuleShort');
                words.focus();
                return;
            }
            if (busy(t.task)) {
                error.textContent = tr('taskPending');
                return;
            }
            preparing.add(t.task);
            form.inert = true;
            try {
                const { review, marks, picture } = card ? await card.collect(check.checked, permanent)
                    : picked && !permanent ? { review: { keep: picked } } : {};
                const extra = {
                    kind: permanent ? 'rule' : 'task',
                    close: !card && !source.done ? check.checked : undefined, accept: card ? check.checked : undefined,
                    review, marks, picture,
                };
                const { task, revision, look, token } = t;
                const signature = token ? await sign(token, 'derive', value, [], extra) : undefined;
                const body = { do: 'derive', task, revision, look, words: value, ...extra, signature };
                if (detail.open && !card)
                    detail.close();
                d.close();
                const reply = await send(card && look ? look : 'task:' + task, value, tr(permanent ? 'taskRuleSaved' : 'taskCreated'), body, [task]);
                if (!reply?.ok)
                    restore(reply ? reply.say || tr('saveFailed') : '');
                else if (reply.say)
                    report(reply.say);
            }
            catch (e) {
                const message = e.message || tr('saveFailed');
                if (d.open)
                    error.textContent = message;
                else
                    restore(message);
            }
            finally {
                preparing.delete(t.task);
                form.inert = false;
            }
        };
        show();
    }
    function cardButton(target, card) {
        const launch = (draft) => newFrom(target(), card.source(), card, draft);
        const b = button(tr('taskDerive'), 'task-derive', () => launch());
        resume.set(b, launch);
        return b;
    }
    function detailSource(d) {
        const a = d.attempts.find(a => !a.replaced);
        return {
            shots: [a?.before ?? d.reference?.before, a?.after, ...(a?.variants?.map(v => v.shot) ?? []),
                d.origin?.before, d.origin?.after, ...(d.origin?.versions?.map(v => v.shot) ?? []), d.origin?.marked].filter((s) => !!s),
            kept: [...(d.kept ?? []), ...(d.origin?.kept ?? []), ...(a?.kept ?? [])], done: !open(d.state),
        };
    }
    function detailButton(d, selection) {
        return button(tr('taskDerive'), 'task-derive', () => newFrom(d, { ...detailSource(d), picked: selection() }));
    }
    async function recover(body) {
        const draft = body;
        if (draft.accept !== undefined && draft.look) {
            const b = findCard(draft.look);
            const show = b && resume.get(b);
            if (!show)
                throw Error(tr('pmTaskChanged'));
            show(draft);
            return;
        }
        const response = await fetch(location.pathname + '/task?task=' + encodeURIComponent(draft.task), { cache: 'no-store', headers: { 'X-Shift-Language': tr.lang } });
        if (!response.ok)
            throw Error(tr('pmOpenFailed'));
        const d = await response.json();
        if (d.task !== draft.task || draft.look !== d.look)
            throw Error(tr('pmTaskChanged'));
        newFrom(d, detailSource(d), undefined, draft);
    }
    const shown = new WeakMap();
    function proposal(box, target, suggestion) {
        if (shown.get(box) === suggestion?.id)
            return;
        box.replaceChildren();
        if (!suggestion) {
            shown.delete(box);
            return;
        }
        shown.set(box, suggestion.id);
        const note = document.createElement('p'), name = document.createElement('b'), buttons = document.createElement('div');
        name.textContent = suggestion.by;
        note.append(name, ' ' + tr('taskProposes', suggestion.reason));
        const error = document.createElement('output');
        error.className = 'say';
        const close = single(target);
        close.classList.add('go');
        const no = button(tr('no'), '', async () => {
            const { task, revision, look, token } = target();
            if (busy(task)) {
                error.textContent = tr('taskPending');
                return;
            }
            no.disabled = close.disabled = true;
            preparing.add(task);
            try {
                const proposal = suggestion.id;
                const signature = token ? await sign(token, 'dismiss', '', [], { proposal }) : undefined;
                const reply = await post({ do: 'dismiss', task, revision, look, proposal, signature });
                if (!reply.ok)
                    error.textContent = reply.say || tr('saveFailed');
                else if (shown.get(box) === proposal) {
                    shown.delete(box);
                    box.replaceChildren();
                }
            }
            catch (e) {
                error.textContent = e.message || tr('saveFailed');
            }
            finally {
                preparing.delete(task);
                no.disabled = close.disabled = false;
            }
        });
        buttons.className = 'actions';
        buttons.append(close, no);
        box.append(note, buttons, error);
    }
    return { single, open, change, count, detailKey, dismiss, report, cardButton, detailButton, recover, proposal };
}
