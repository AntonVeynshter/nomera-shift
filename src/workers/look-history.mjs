export const historyCss = `
#history,#detail{overflow-wrap:anywhere}
#history details{border-top:1px solid var(--line)}
#history details:first-child{border:0}
#history summary{padding:14px 0;cursor:pointer;font-size:17px;font-weight:650}
#history summary span{font-size:14px;font-weight:400;color:var(--dim);margin-left:10px}
#history .past{display:grid;grid-template-columns:4em 13.5em minmax(0,1fr);align-items:baseline;gap:4px 12px;text-align:left;width:100%;margin-bottom:4px;border-color:transparent;padding:10px 12px;white-space:normal;font-weight:400;overflow-wrap:anywhere}
#history .past:hover,#history .past:focus-visible{background:var(--page);border-color:var(--line)}
#history .past time{font-variant-numeric:tabular-nums;color:var(--dim);font-size:14px}
#history .past b,#detail b{font-weight:620}
#history .past .excerpt{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
#history .past .dim{display:block;font-size:15px;margin-top:3px}
#history .moreDay{margin-bottom:12px}
#history .returned,#detail .returned{color:var(--warn)}
#detail{background:var(--panel);color:var(--ink);border-radius:16px;width:min(94vw,1060px);height:fit-content;max-height:92dvh;overflow:auto;overscroll-behavior:contain}
#detail::backdrop{background:rgba(0,0,0,.5)}
#detail button{color:var(--ink);border-color:var(--line);white-space:normal;overflow-wrap:anywhere;max-width:100%}
#detail button:hover{border-color:var(--dim)}
#detail .detailbar{position:sticky;z-index:3;top:0;display:flex;align-items:center;gap:10px;background:var(--panel);padding:10px 24px;border-bottom:1px solid var(--line)}
#detail .detailbar strong{flex:1}
#detail .details{padding:20px 24px 24px}
#detail h3{margin:22px 0 8px}
#detail dl{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:4px 14px;margin:12px 0}
#detail dt{color:var(--dim)}
#detail dd{margin:0}
#detail p{white-space:pre-wrap}
#detail .attempt,#detail .pastNote{border-top:1px solid var(--line);padding:14px 0;scroll-margin-top:80px}
#detail .attempt p,#detail .pastNote p{margin-top:5px}
#detail .attempt .meta{margin:2px 0 0}
#detail .attempt .kept{margin:10px 0 0}
#detail .attempt .answer{background:var(--page);border-radius:8px;padding:12px 14px;margin-top:12px}
#detail .reopen{margin-top:12px}
#detail .reopen-edit{display:grid;grid-template-columns:minmax(0,1fr);gap:10px}
#detail .reopen .key{margin:0}
#detail .reopen .key input{min-width:0;max-width:100%}
#detail .reopen button.go{color:var(--goink);border-color:var(--go)}
#detail .attempt .reopened{padding:10px 0 0}
#detail .reply-text{display:block;width:100%;margin-top:5px;border:0;border-radius:4px;padding:2px 0;background:none;color:inherit;font:inherit;line-height:1.45;resize:none;cursor:text;min-height:1.65em;max-height:24em;overflow-wrap:anywhere;field-sizing:content}
#detail .reply-text:focus{outline:2px solid var(--dim);outline-offset:3px}
#detail .reply-hint{display:block;font-size:14px;margin-top:8px}
#detail .attempt ol{padding-left:22px;margin:6px 0 0}
#detail .attempt li+li{margin-top:6px}
#detail .materials{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:16px 12px;margin:12px 0}
#detail .materials button{padding:0}
#detail .materials img,#detail .materials video{display:block;width:100%;height:auto;max-height:44dvh;object-fit:contain}
#detail .materials audio{max-width:100%}
#detail .origin{padding-block:14px 0}
#detail .origin p,#detail .approved{margin:8px 0}
#detail .related{display:flex;flex-wrap:wrap;gap:8px}
.historyPicture{overflow:hidden;padding:0}
.historyPicture>div{display:flex;align-items:center;gap:8px;padding:10px 14px}
.historyPicture b{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.historyPicture figure{height:calc(100dvh - 68px);overflow:auto;overscroll-behavior:contain}
.historyPicture img.actual{width:auto;height:auto;max-width:none;max-height:none;object-fit:initial;cursor:zoom-out;margin:auto}
@media(max-width:700px){
  #history .past{grid-template-columns:auto minmax(0,1fr);padding:9px 5px}
  #history .past .excerpt{grid-column:1/-1}
  #detail{width:100%;max-height:100dvh;border-radius:10px}
  #detail .detailbar,#detail .details{padding-inline:14px}
  #detail dl{grid-template-columns:minmax(0,1fr)}
  #detail dt{font-size:14px;margin-top:4px}
  .historyPicture button{padding-inline:10px}
}
`;
export function historyView(player, reopen, actions) {
    const root = document.getElementById('history'), dialog = document.getElementById('detail');
    const el = (tag, text = '', css = '') => {
        const node = document.createElement(tag);
        if (css)
            node.className = css;
        if (text)
            node.textContent = text;
        return node;
    };
    const button = (text, press, css = '') => {
        const b = el('button', text, css);
        b.type = 'button';
        b.onclick = press;
        return b;
    };
    const locale = tr.lang, digits = new Intl.NumberFormat(locale);
    const states = new Map([
        ['Waiting for you', tr('pmWaiting')], ['In progress', tr('pmInProgress')], ['Stuck', tr('pmStuck')],
        ['Not started', tr('pmNotStarted')], ['Done', tr('pmDone')], ['Cancelled', tr('pmCancelled')],
    ]);
    const day = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' });
    const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const at = (ms) => Number.isFinite(ms) ? day.format(ms) + ' · ' + clock.format(ms) : '';
    const together = (...list) => list.filter(Boolean).join(' · ');
    const names = {
        derived: tr('madeFromTask'), source: tr('taskUsed'),
        accepted: tr('pmAccepted'), returned: tr('pmReturned'), finished: tr('pmFinished'), reopened: tr('pmReopened'), undone: tr('pmUndone'),
        closed: tr('taskClosedByYou'), cancelled: tr('taskCancelled'), restored: tr('taskRestored')
    };
    function linked({ role, title }) {
        return role ? tr(role === 'from' ? 'taskOriginLink' : 'taskNewLink', title) : title;
    }
    const chosen = (choice) => choice ? tr('pmSelected', choice) : undefined;
    const image = el('dialog', '', 'historyPicture');
    image.setAttribute('aria-label', tr('pmFullPicture'));
    document.body.append(image);
    image.onclose = () => image.replaceChildren();
    function enlarge(src, label) {
        const bar = el('div'), frame = el('figure'), pic = el('img');
        pic.src = src;
        pic.alt = label;
        frame.tabIndex = 0;
        const resize = () => {
            const actual = pic.classList.toggle('actual');
            size.textContent = actual ? tr('pmFit') : tr('pmActualSize');
            frame.scrollTo(0, 0);
        };
        const size = button(tr('pmActualSize'), resize);
        pic.onclick = resize;
        pic.onerror = () => frame.replaceChildren(el('p', tr('pmNoPicture')));
        bar.append(el('b', label), size, button(tr('pmClose'), () => image.close()));
        frame.append(pic);
        image.replaceChildren(bar, frame);
        image.showModal();
    }
    function materials() {
        const files = el('div', '', 'materials');
        let player;
        const add = (label, s, main = false) => {
            if (!s)
                return;
            const figure = el('figure'), title = el('figcaption', label);
            figure.append(title);
            const failed = () => figure.replaceChildren(title, el('p', tr('pmNoFile'), 'dim'));
            if (s.video || s.audio) {
                const media = s.audio ? el('audio') : el('video');
                media.controls = true;
                media.preload = 'none';
                media.onerror = failed;
                media.src = s.src;
                figure.append(media);
                if (main || !player)
                    player = media;
            }
            else {
                const small = el('img'), zoom = button('', () => enlarge(s.src, label), 'shot');
                zoom.setAttribute('aria-label', tr('pmOpenFull', label));
                small.loading = 'lazy';
                small.alt = label;
                small.onerror = failed;
                small.src = s.src;
                zoom.append(small);
                figure.append(zoom);
            }
            files.append(figure);
        };
        return { files, add, main: () => player };
    }
    function reopenForm(target, reload) {
        const form = el('form', '', 'reopen'), edit = el('div', '', 'reopen-edit');
        const words = el('input'), file = el('input'), reply = el('output', '', 'say');
        const send = el('button', tr('pmReopen'), 'go');
        const again = button(tr('pmLatest'), reload);
        const start = button(tr('pmReopen'), () => {
            start.hidden = true;
            edit.hidden = false;
            words.focus();
        }, 'reopen-start');
        const cancel = button(tr('pmCancel'), () => {
            start.hidden = false;
            edit.hidden = true;
            start.focus();
        });
        send.type = 'submit';
        words.type = 'text';
        words.maxLength = 500;
        words.placeholder = tr('pmWhatChange');
        words.setAttribute('aria-label', words.placeholder);
        words.oninput = () => { reply.textContent = ''; };
        edit.append(el('b', tr('pmAnswerStays')), words);
        if (target.token) {
            file.type = 'file';
            const original = document.getElementById('keyfile');
            if (original.files?.length)
                file.files = original.files;
            const label = el('label', tr('pmKeyFile') + ' ', 'key');
            label.append(file);
            edit.append(label);
        }
        const actions = el('div', '', 'actions');
        actions.append(send, cancel, again);
        edit.append(actions, reply);
        edit.hidden = again.hidden = true;
        form.append(start, edit);
        form.onsubmit = async (e) => {
            e.preventDefault();
            if (send.disabled || edit.hidden)
                return;
            const text = words.value.trim();
            if (!text) {
                reply.textContent = tr('pmWriteChange');
                words.focus();
                return;
            }
            if (target.token && !file.files?.length) {
                reply.textContent = tr('pmChooseKey');
                file.focus();
                return;
            }
            send.disabled = cancel.disabled = words.disabled = file.disabled = true;
            again.hidden = true;
            reply.textContent = tr('pmSending');
            try {
                const r = await reopen(target, text, file.files?.[0]);
                if (r.ok) {
                    if (form.isConnected && dialog.open)
                        reload();
                    return;
                }
                reply.textContent = r.say || tr('pmTaskChanged');
                again.hidden = false;
            }
            catch (error) {
                reply.textContent = error.message || tr('pmChangeUnclear');
            }
            finally {
                send.disabled = cancel.disabled = words.disabled = file.disabled = false;
            }
        };
        return form;
    }
    function attempt(a, reload, pick) {
        // Use a read-only field for keyboard selection. The browser keeps its range
        // when the person moves focus back to the button at the top of the task.
        function ownWords(target, value) {
            const field = el('textarea', value, 'reply-text');
            field.readOnly = true;
            field.rows = 3;
            field.setAttribute('aria-label', tr('pmAnswer'));
            field.setAttribute('aria-description', tr('taskPickPhrase'));
            field.addEventListener('select', () => pick(field));
            field.addEventListener('pointerdown', () => pick(field));
            // Some browsers scroll a read-only field on Shift+Arrow. Move its actual
            // selection, preserving the anchor and keeping combined letters together.
            field.onkeydown = e => {
                if (e.altKey || e.metaKey || e.isComposing || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key))
                    return;
                if (typeof Intl.Segmenter !== 'function')
                    return;
                e.preventDefault();
                const lo = field.selectionStart, hi = field.selectionEnd, backwards = field.selectionDirection === 'backward';
                const anchor = backwards ? hi : lo, edge = backwards ? lo : hi, right = e.key === 'ArrowRight';
                let next;
                if (e.key === 'Home')
                    next = 0;
                else if (e.key === 'End')
                    next = value.length;
                else if (!e.shiftKey && lo !== hi)
                    next = right ? hi : lo;
                else {
                    const parts = new Intl.Segmenter(tr.lang, { granularity: e.ctrlKey ? 'word' : 'grapheme' });
                    const stops = [...parts.segment(value)].filter(s => !e.ctrlKey || s.isWordLike).map(s => s.index);
                    next = right ? stops.find(i => i > edge) ?? value.length : stops.findLast(i => i < edge) ?? 0;
                }
                const start = e.shiftKey ? anchor : next;
                field.setSelectionRange(Math.min(start, next), Math.max(start, next), next < start ? 'backward' : 'forward');
                pick(field);
            };
            const hint = el('span', tr('taskPickPhrase'), 'reply-hint dim');
            target.append(field, hint);
        }
        const box = el('div', '', 'attempt');
        const result = a.replaced ? tr('pmReplaced') : a.outcome && Object.hasOwn(names, a.outcome)
            ? names[a.outcome] : a.outcome === 'accept' || a.outcome === 'Accepted' ? names.accepted
            : a.outcome === 'return' || a.outcome === 'rejected' || a.outcome === 'Sent back' ? names.returned
                : a.outcome === 'awaiting_author' ? tr('pmWaiting') : a.outcome ? states.get(a.outcome) ?? tr('pmUnknown') : undefined;
        box.append(el('b', together(tr('pmTry', digits.format(a.attempt)), a.by, result)), el('p', together(at(a.at), a.place, a.build), 'meta'));
        if (a.note)
            box.append(el('p', a.note));
        if (a.kept?.length) {
            const keep = el('div', '', 'kept');
            keep.append(el('b', tr('pmEarlier')), ...a.kept.map(t => el('span', '✓ ' + t)));
            box.append(keep);
        }
        if (a.points?.length)
            box.append(el('p', a.points.join(' · ')));
        const { files, add, main } = materials();
        const sources = [...(a.before?.audio ? [{ name: 'Before', label: tr('pmBefore'), shot: a.before }] : []),
            ...(a.after?.audio ? [{ name: 'After', label: tr('pmAfter'), shot: a.after }] : []), ...(a.variants ?? []).filter(v => v.shot.audio)];
        const sound = sources.length ? player(sources, a.choice) : undefined;
        if (sound)
            box.append(sound.box);
        if (!a.before?.audio)
            add(tr('pmBefore'), a.before);
        if (!a.after?.audio)
            add(tr('pmAfter'), a.after, true);
        for (const v of a.variants ?? [])
            if (!v.shot.audio)
                add((a.choice === v.name ? '✓ ' : '') + v.name, v.shot, a.choice === v.name);
        add(tr('pmMarks'), a.marked);
        if (files.childElementCount)
            box.append(files);
        if (a.words || a.marks?.length || a.choice) {
            const answer = el('div', '', 'answer');
            answer.append(el('b', chosen(a.choice) || tr('pmAnswer')));
            if (a.reply && a.words?.endsWith(a.reply)) {
                const summary = a.words.slice(0, -a.reply.length).trim();
                if (summary)
                    answer.append(el('p', summary));
                ownWords(answer, a.reply);
            }
            else if (a.words)
                answer.append(el('p', a.words));
            if (a.marks?.length) {
                const list = el('ol');
                for (const mark of a.marks) {
                    const li = el('li'), t = mark.t, media = main();
                    if (t !== undefined) {
                        const precision = sound ? 2 : 1;
                        const stamp = tr('pmSeconds', t.toLocaleString(locale, {
                            minimumFractionDigits: precision, maximumFractionDigits: precision, useGrouping: false,
                        }));
                        li.append(sound ? button(stamp, () => sound.jump(t, mark.words), 'audio-stamp') : media ? button(stamp, () => {
                            media.pause();
                            media.currentTime = t;
                            media.focus();
                        }, 'small') : el('span', stamp, 'dim'), ' ');
                    }
                    li.append(together(mark.point, sound?.display(mark.words) ?? mark.words));
                    list.append(li);
                }
                answer.append(list);
            }
            box.append(answer);
        }
        if (a.reopened) {
            const again = el('div', '', 'reopened');
            again.append(el('b', together(tr('pmReopened'), at(a.reopened.at))));
            ownWords(again, a.reopened.words);
            box.append(again);
        }
        else if (a.reopen)
            box.append(reopenForm(a.reopen, reload));
        return box;
    }
    const body = el('div', '', 'details'), bar = el('div', '', 'detailbar');
    const close = actions.dismiss(() => dialog.close());
    bar.append(el('strong', tr('pmDetails')), close);
    dialog.setAttribute('aria-label', tr('pmDetails'));
    dialog.replaceChildren(bar, body);
    let request;
    const pause = () => { for (const audio of body.querySelectorAll('audio'))
        audio.pause(); };
    dialog.onclose = () => {
        if (dialog.open)
            return;
        request?.abort();
        pause();
        body.replaceChildren();
        body.removeAttribute('aria-busy');
    };
    async function show(task, trail, look) {
        request?.abort();
        const active = request = new AbortController();
        const previous = trail.at(-1);
        bar.replaceChildren(...(previous ? [button(tr('pmBack'), () => void show(previous, trail.slice(0, -1)))] : []), el('strong', tr('pmDetails')), close);
        body.setAttribute('aria-busy', 'true');
        pause();
        body.replaceChildren(el('p', tr('pmOpening'), 'dim'));
        if (!dialog.open)
            dialog.showModal();
        close.focus();
        dialog.scrollTop = 0;
        try {
            const response = await fetch(location.pathname + '/task?task=' + encodeURIComponent(task), { signal: active.signal, cache: 'no-store', headers: { 'X-Shift-Language': tr.lang } });
            if (!response.ok)
                throw Error();
            const d = await response.json();
            if (active.signal.aborted || !dialog.open)
                return;
            if (d.task !== task)
                throw Error();
            const facts = el('dl');
            const fact = (label, value) => { if (value)
                facts.append(el('dt', label), el('dd', value)); };
            fact(tr('pmRequestedBy'), d.requested || tr('pmUnknown'));
            fact(tr('pmWorkedBy'), d.people.join(', ') || tr('pmNobody'));
            fact(tr('pmRequested'), at(d.created));
            fact(tr('pmChangeTime'), at(d.at));
            const controls = el('div', '', 'detail-actions'), message = el('output', '', 'task-message say');
            if (actions.open(d.state))
                controls.append(actions.single(() => d));
            else if (d.closed)
                controls.append(actions.single(() => d, 'restore'));
            let picked;
            controls.append(actions.detailButton(d, () => {
                if (!picked)
                    return;
                const part = picked.value.slice(picked.selectionStart, picked.selectionEnd).trim();
                return part || undefined;
            }));
            bar.insertBefore(controls, close);
            body.replaceChildren(el('h2', d.title), el('p', d.closed ? tr('taskClosedByYou') : states.get(d.state) ?? tr('pmUnknown')));
            if (d.token)
                body.append(actions.detailKey());
            const suggestion = el('div', '', 'task-proposal');
            if (actions.open(d.state))
                actions.proposal(suggestion, () => d, d.proposal);
            body.append(message, suggestion, facts);
            if (d.origin) {
                const source = el('div', '', 'origin'), { files, add } = materials();
                source.append(el('b', tr('taskFrom', d.origin.title)));
                for (const words of d.origin.words)
                    source.append(el('p', words));
                add(tr('pmBefore'), d.origin.before);
                add(tr('pmAfter'), d.origin.after);
                for (const v of d.origin.versions ?? [])
                    add(v.name, v.shot);
                add(tr('pmMarks'), d.origin.marked);
                if (files.childElementCount)
                    source.append(files);
                facts.before(source);
            }
            const approved = [...new Set([...(d.kept ?? []), ...(d.origin?.kept ?? [])])];
            if (approved.length) {
                const kept = el('div', '', 'kept approved');
                kept.append(el('b', tr('pmEarlier')), ...approved.map(t => el('span', '✓ ' + t)));
                facts.before(kept);
            }
            if (d.description && d.description !== d.title)
                body.append(el('p', d.description));
            if (d.reference) {
                const { files, add } = materials();
                add(tr('pmOriginalPicture'), d.reference.before);
                add(tr('pmMarks'), d.reference.marked);
                body.append(el('h3', tr('pmRequest')), files);
            }
            if (d.related.length) {
                const links = el('div', '', 'related');
                for (const related of d.related)
                    links.append(button(linked(related), () => void show(related.task, [...trail, task])));
                body.append(el('h3', tr('pmRelated')), links);
            }
            let selected;
            if (d.attempts.length) {
                body.append(el('h3', tr('pmSubmissions')));
                for (const a of d.attempts.slice().sort((x, y) => y.at - x.at)) {
                    const row = attempt(a, () => void show(task, trail, a.look), field => { picked = field; });
                    body.append(row);
                    if (look && look === a.look)
                        selected = row;
                }
            }
            if (d.history.length || d.notes.length) {
                body.append(el('h3', tr('pmHistoryNotes')));
                for (const item of [...d.history, ...d.notes].sort((a, b) => b.at - a.at)) {
                    const note = el('div', '', 'pastNote');
                    if ('outcome' in item)
                        note.append(el('b', together(names[item.outcome], chosen(item.choice)), item.outcome));
                    note.append(el('div', together(at(item.at), item.who), 'dim'));
                    if (item.words)
                        note.append(el('p', item.words));
                    body.append(note);
                }
            }
            if (selected && d.attempts.length > 1)
                selected.scrollIntoView({ block: 'start' });
        }
        catch {
            if (!active.signal.aborted)
                body.replaceChildren(el('p', tr('pmOpenFailed')), button(tr('pmRetry'), () => void show(task, trail, look)));
        }
        finally {
            if (!active.signal.aborted)
                body.removeAttribute('aria-busy');
        }
    }
    async function open(task) { await show(task, []); }
    const midnight = (t) => new Date(t).setHours(0, 0, 0, 0);
    const days = new Map();
    function draw(history) {
        const today = midnight(Date.now()), week = new Date(today), yesterday = new Date(today);
        week.setDate(week.getDate() - 6);
        yesterday.setDate(yesterday.getDate() - 1);
        const groups = new Map();
        for (const item of history.slice().sort((a, b) => b.at - a.at)) {
            if (!Number.isFinite(item.at))
                continue;
            const date = midnight(item.at);
            if (!groups.has(date))
                groups.set(date, []);
            groups.get(date).push(item);
        }
        for (const [date, current] of days)
            if (!groups.has(date)) {
                current.box.remove();
                days.delete(date);
            }
        if (!groups.size) {
            root.replaceChildren(el('p', tr('pmNoHistory'), 'dim'));
            return;
        }
        if (!days.size)
            root.replaceChildren();
        let position = 0;
        for (const [date, items] of groups) {
            const stamp = JSON.stringify([today, items]);
            const old = days.get(date);
            if (!old || old.stamp !== stamp) {
                const box = el('details');
                box.open = old?.box.open ?? date >= week.getTime();
                const label = date === today ? tr('pmToday') : date === yesterday.getTime() ? tr('pmYesterday') : day.format(date);
                const summary = el('summary', label);
                summary.append(el('span', digits.format(items.length)));
                box.append(summary);
                const group = { box, stamp, count: 0 };
                const more = button(tr('pmShowMore'), () => append(40), 'moreDay');
                function append(limit) {
                    const start = group.count;
                    const next = items.slice(start, start + limit);
                    more.remove();
                    for (const item of next) {
                        const row = button('', () => void show(item.task, [], item.look), 'past');
                        const text = el('span', item.title, 'excerpt');
                        const info = together(item.who, chosen(item.choice), item.words);
                        if (info)
                            text.append(el('span', info, 'dim'));
                        row.append(el('time', clock.format(item.at)), el('b', names[item.outcome], item.outcome), text);
                        box.append(row);
                        if (item.restore || item.related?.length) {
                            const links = el('div', '', 'past-actions');
                            for (const related of item.related ?? [])
                                links.append(button(linked(related), () => void show(related.task, [item.task])));
                            if (item.restore)
                                links.append(actions.single(() => ({ task: item.task, title: item.title, ...item.restore }), 'restore'));
                            box.append(links);
                        }
                    }
                    group.count += next.length;
                    if (group.count < items.length)
                        box.append(more);
                    if (start)
                        box.querySelectorAll('.past')[start]?.focus();
                }
                const firstBatch = Math.max(40, old?.count ?? 0);
                const fill = () => { if (box.open && !group.count)
                    append(firstBatch); };
                box.ontoggle = fill;
                fill();
                old?.box.replaceWith(box);
                days.set(date, group);
            }
            const node = days.get(date).box;
            if (root.children[position] !== node)
                root.insertBefore(node, root.children[position] ?? null);
            position++;
        }
    }
    return { open, draw };
}
