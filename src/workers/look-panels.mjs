export const panelsCss = `
[hidden]{display:none!important}
#navigation{display:flex;flex-wrap:wrap;gap:4px;padding:5px;border-radius:14px;background:var(--panel);margin:12px 0 20px}
#navigation button{border:0;background:transparent;color:var(--dim);font-weight:550;padding:9px clamp(8px,1.8vw,22px);border-radius:10px;display:inline-flex;align-items:center;justify-content:center;gap:9px}
#navigation button:hover{color:var(--ink);background:var(--page)}
#navigation button[aria-pressed=true]{background:var(--go);color:var(--goink)}
#navigation span{font-size:.84em;font-weight:650;font-variant-numeric:tabular-nums}
#navigation span:empty{display:none}
#overviewerror{color:var(--warn)}
.filter,.totals{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:15px 0}
.filter #search{flex:1 1 270px;min-width:0;font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:9px;padding:10px 13px;min-height:44px}
.filter select{max-width:100%;flex:0 1 auto;font:inherit;border:1px solid var(--line);border-radius:10px;padding:10px 12px;color:var(--ink);background:var(--panel)}
.totals button{min-height:32px;font-size:14px;padding:5px 10px}
.totals button[aria-pressed=true]{background:var(--go);color:var(--goink)}
.taskrow,.agentline{width:100%;display:grid;grid-template-columns:9em 1fr minmax(110px,18%) 9em;gap:8px 18px;font:inherit;align-items:baseline;color:var(--ink);padding:14px 4px;white-space:normal;overflow-wrap:anywhere;line-height:1.4;border:0;border-top:1px solid var(--line);border-radius:0;text-align:left;background:transparent}
.taskrow>* , .agentline>*{min-width:0}
.taskrow:hover,button.agentline:hover{background:var(--page)}
.taskrow time,.agentline time{font-size:14px;color:var(--dim);font-variant-numeric:tabular-nums}
.taskrow .state{font-size:14px;font-weight:600;display:inline-block}
 .taskrow .state::before{content:'';display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--dim);margin-right:8px}
.taskrow .waiting::before{background:var(--r)}
.taskrow .progress::before{background:var(--a)}
.taskrow .blocked::before{background:var(--warn)}
.taskrow .complete::before{background:#419376}
.agentline{grid-template-columns: minmax(98px,16%) 1fr minmax(138px,19%) minmax(120px,20%)}
.agentline .dim,.agentline time{display:block}
.agentline .stuck{color:var(--warn)}
#oldtasks summary{font-weight:580;cursor:pointer;padding:18px 0}
#oldtasks{border-top:1px solid var(--line)}
#morecards{display:block;margin:20px auto}
.what.tasklink{background:none;border:0;font:inherit;padding:0;min-height:0;border-radius:0;text-align:left;overflow-wrap:anywhere;white-space:normal}
.what.tasklink:hover{text-decoration:underline}
section .empty{color:var(--dim);margin:.7em 0}
@media(max-width:820px){
  .taskrow,.agentline{grid-template-columns:1fr 1fr;gap:6px 12px}
  .filter select{width:100%}
  .totals{display:none}
  .taskrow strong,.agentline .activity{grid-area:1/1/2/-1}
  .taskrow time{grid-column:1/-1}
  .agentline .needs{grid-column:1/-1}
  #navigation button{flex:1 1 auto;padding:9px;font-size:14px}
  #navigation button:nth-last-child(-n+2){flex-basis:40%}
}
`;
// Self-contained browser component, using text nodes for every project value.
export function panels(history, budget, actions) {
    const get = (id) => document.getElementById(id);
    const el = (tag, text = '', css = '') => {
        const node = document.createElement(tag);
        node.textContent = text;
        node.className = css;
        return node;
    };
    const digits = new Intl.NumberFormat(tr.lang);
    const time = (ms) => new Date(ms).toLocaleString(tr.lang, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const tabs = [...document.querySelectorAll('[data-tab]')];
    const search = get('search'), filter = get('status');
    const states = new Map([
        ['Waiting for you', tr('pmWaiting')], ['In progress', tr('pmInProgress')], ['Stuck', tr('pmStuck')],
        ['Not started', tr('pmNotStarted')], ['Done', tr('pmDone')], ['Closed', tr('taskClosedFilter')], ['Cancelled', tr('pmCancelled')],
    ]);
    const badges = ['waiting', 'progress', 'blocked', '', 'complete', '', ''];
    const status = (t) => t.closed ? 'Closed' : t.state;
    const keys = [...states.keys()];
    const options = ['', ...keys];
    const label = (state) => state ? states.get(state) ?? tr('pmUnknown') : tr('pmAll');
    for (const state of options)
        filter.add(new Option(label(state), state));
    let current = 'waiting', data, dirty = true, loading = false;
    let amount = 50, older = 50, latest = 0;
    // Keep the exact task versions the person saw, even when the list refreshes.
    const selected = new Map();
    const picked = el('div'), count = el('b'), send = el('button', '', 'go'), clear = el('button', tr('taskClear'));
    picked.id = 'picked';
    picked.hidden = true;
    count.setAttribute('role', 'status');
    picked.append(count, send, clear);
    get('totals').after(picked);
    function selection() {
        picked.hidden = !selected.size;
        count.textContent = tr('taskSelected', selected.size) + (selected.size === 50 ? ' · ' + tr('taskLimit') : '');
        send.textContent = actions.count(selected.size);
        for (const input of document.querySelectorAll('.task-pick input')) {
            input.checked = selected.has(input.value);
            input.disabled = !input.checked && selected.size === 50;
        }
    }
    clear.onclick = () => {
        selected.clear();
        selection();
        get('results').querySelector('input')?.focus();
    };
    send.onclick = async () => {
        const targets = [...selected.values()];
        const reply = await actions.change(targets, send, 'close', true);
        if (!reply?.ok)
            return;
        // Changed tasks need a new selection, made against the latest version.
        for (const t of targets)
            if (selected.get(t.task) === t)
                selected.delete(t.task);
        selection();
    };
    function page(rows, target, old) {
        const limit = old ? older : amount, buttons = rows.slice(0, limit).map(t => {
            const row = el('button', '', 'taskrow');
            row.append(el('span', t.closed ? tr('taskClosedByYou') : label(t.state), 'state ' + badges[keys.indexOf(status(t))]), el('strong', t.title), el('span', t.who ?? '—', 'dim'), el('time', time(t.at)));
            if (t.proposal && actions.open(t.state))
                row.querySelector('strong').append(el('span', tr('taskSuggested'), 'has-proposal'));
            row.onclick = () => void history.open(t.task);
            const group = el('div', '', 'task-pick'), labelBox = el('label');
            if (actions.open(t.state)) {
                const input = el('input');
                input.type = 'checkbox';
                input.value = t.task;
                input.setAttribute('aria-label', tr('taskSelect', t.title));
                input.onchange = () => {
                    if (input.checked && selected.size < 50)
                        selected.set(t.task, t);
                    else
                        selected.delete(t.task);
                    selection();
                };
                labelBox.append(input);
            }
            group.append(labelBox, row);
            return group;
        });
        if (rows.length > limit) {
            const more = el('button', tr('pmShowMoreCount', digits.format(rows.length - limit)), 'small');
            more.onclick = () => {
                if (old)
                    older += 50;
                else
                    amount += 50;
                page(rows, target, old);
                target.querySelectorAll('button')[limit]?.focus();
            };
            buttons.push(more);
        }
        const focused = document.activeElement;
        const index = focused && target.contains(focused) ? [...target.querySelectorAll('input,button')].indexOf(focused) : -1;
        target.replaceChildren(...buttons);
        selection();
        if (index >= 0)
            target.querySelectorAll('input,button')[index]?.focus({ preventScroll: true });
    }
    function list() {
        if (!data)
            return;
        const available = new Set(data.tasks.filter(t => actions.open(t.state)).map(t => t.task));
        for (const id of selected.keys())
            if (!available.has(id))
                selected.delete(id);
        const q = search.value.toLocaleLowerCase(tr.lang).trim();
        const rows = q ? data.tasks.filter(t => (t.title + ' ' + (t.who ?? '')).toLocaleLowerCase(tr.lang).includes(q)) : data.tasks;
        const counts = options.map((state, i) => {
            const count = state ? rows.filter(t => status(t) === state).length : rows.length;
            const b = el('button', label(state) + ' ' + digits.format(count));
            b.hidden = !count && state === 'Cancelled' && filter.value !== state;
            b.setAttribute('aria-pressed', String(filter.value === state));
            b.onclick = () => { filter.value = state; reset(); get('totals').querySelectorAll('button')[i]?.focus(); };
            return b;
        });
        get('totals').replaceChildren(...counts);
        for (const [i, option] of [...filter.options].entries()) {
            option.textContent = counts[i].textContent;
            option.hidden = counts[i].hidden;
        }
        const result = rows.filter(t => !filter.value || filter.value === status(t));
        const ago = Date.now() - 7 * 86400000;
        const old = result.filter(t => t.at < ago), box = get('oldtasks');
        page(result.filter(t => t.at >= ago), get('results'), false);
        get('noresult').hidden = result.length > 0;
        box.hidden = !old.length;
        get('oldercount').textContent = tr('pmOlder', digits.format(old.length));
        const expand = () => { if (box.open)
            page(old, get('older'), true); };
        box.ontoggle = expand;
        if (q)
            box.open = true;
        expand();
    }
    function reset() { amount = older = 50; get('oldtasks').open = false; list(); }
    search.oninput = reset;
    filter.onchange = reset;
    function render() {
        if (!data)
            return;
        get('allcount').textContent = digits.format(data.tasks.length);
        get('nowcount').textContent = digits.format(data.agents.length);
        if (current === 'history')
            history.draw(data.history);
        if (current === 'all')
            list();
        if (current !== 'now')
            return;
        const rows = data.agents.map(a => {
            const line = a.task ? el('button') : el('div');
            line.className = 'agentline';
            const name = el('div');
            name.append(el('b', a.who), el('span', a.machine || tr('pmNoComputer'), 'dim'));
            const task = el('div', '', 'activity');
            task.append(el('strong', a.title || tr('pmNoTask')), el('span', a.doing ?? '', 'dim'));
            const times = el('div');
            if (a.since)
                times.append(el('time', tr('pmSince', time(a.since))));
            times.append(el('time', a.seen ? tr('pmLastSeen', time(a.seen)) : tr('pmNoContact')));
            const needs = el('div', a.waiting ? tr('pmWaitingFor', a.waiting) + ' ' : '', 'needs');
            if (a.stuck)
                needs.append(el('span', a.stuck, 'stuck'));
            line.append(name, task, times, needs);
            if (a.task)
                line.onclick = () => void history.open(a.task);
            return line;
        });
        get('agents').replaceChildren(...(rows.length ? rows : [el('p', tr('pmNoActive'), 'empty')]));
    }
    let latestReport = 0, reporting = false, previous = '';
    async function showReport() {
        if (reporting || Date.now() - latestReport < 20000)
            return;
        const box = get('usage');
        reporting = true;
        try {
            const response = await fetch(location.pathname + '/usage', { cache: 'no-store' });
            if (!response.ok)
                throw Error();
            const raw = await response.text();
            if (raw !== previous)
                budget(box, JSON.parse(raw));
            previous = raw;
            get('overviewerror').hidden = true;
            latestReport = Date.now();
        }
        catch {
            get('overviewerror').hidden = false;
        }
        finally {
            box.removeAttribute('aria-busy');
            reporting = false;
        }
    }
    async function load() {
        if (current === 'usage')
            return showReport();
        if (!['now', 'all', 'history'].includes(current) || loading || !dirty && Date.now() - latest < 30000)
            return;
        loading = true;
        dirty = false;
        try {
            const response = await fetch(location.pathname + '/overview', { cache: 'no-store', headers: { 'X-Shift-Language': tr.lang } });
            if (!response.ok)
                throw Error();
            const fresh = await response.json();
            const changed = !data || JSON.stringify(data) !== JSON.stringify(fresh);
            data = fresh;
            get('overviewerror').hidden = true;
            latest = Date.now();
            if (changed)
                render();
        }
        catch {
            dirty = true;
            get('overviewerror').hidden = false;
        }
        finally {
            loading = false;
        }
    }
    function select(name) {
        if (current !== name && name === 'usage')
            latestReport = 0;
        current = name;
        for (const tab of tabs)
            tab.setAttribute('aria-pressed', String(tab.dataset.tab === name));
        for (const node of document.querySelectorAll('[data-panel]'))
            node.hidden = node.dataset.panel !== name;
        render();
        void load();
    }
    for (const [i, tab] of tabs.entries()) {
        tab.onclick = () => select(tab.dataset.tab);
        tab.onkeydown = e => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key))
                return;
            e.preventDefault();
            const index = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
            tabs[index].focus();
            tabs[index].click();
        };
    }
    setInterval(() => void load(), 5000);
    return (waiting) => { get('waitcount').textContent = digits.format(waiting); dirty = true; latestReport = 0; void load(); };
}
