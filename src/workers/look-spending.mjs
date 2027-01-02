export const spendingCss = `
#usage{overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
#usage .u-head,#usage .u-tools,#usage .u-groups{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#usage .u-head{justify-content:space-between;margin-bottom:12px}
#usage .u-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:15px 22px;margin:12px 0}
#usage dt,#usage small,#usage td span{font-size:14px;color:var(--dim)}
#usage dd{margin:2px 0 0;font-weight:625;font-size:clamp(19px,1.9vw,25px);line-height:1.28}
#usage small{display:block;font-weight:400;margin-top:3px}
#usage p{max-width:90ch;margin:6px 0 0}
#usage .u-note{color:var(--warn)}
#usage .u-tools{justify-content:space-between;gap:12px}
#usage button{padding:9px 14px;min-height:44px;white-space:normal;overflow-wrap:anywhere}
#usage .u-groups{gap:6px}
#usage input{flex:1 1 200px;min-width:0;max-width:340px;min-height:44px;background:var(--panel);color:var(--ink);font:inherit;border:1px solid var(--line);border-radius:8px;padding:9px 12px}
#usage table{width:100%;border-collapse:collapse;table-layout:fixed;margin:14px 0 0}
#usage td,#usage th{vertical-align:top;text-align:right;padding:12px 5px}
#usage tr{border-top:1px solid var(--line)}
#usage th:first-child{text-align:left;width:26%;padding-left:0}
#usage td:last-child,#usage th:last-child{padding-right:0}
#usage th{font-weight:600}
#usage thead th{color:var(--dim);font-size:14px}
#usage td span{display:none}
#usage .u-more{display:block;margin:12px auto}
#usage summary{cursor:pointer;font-weight:580;padding:10px 0;margin-top:4px}
#usage details p{margin:0 0 6px}
@media(max-width:980px){
  #usage table,#usage tbody{display:block}
  #usage thead{display:none}
  #usage tbody tr{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px 12px;padding:14px 0}
  #usage tbody th:first-child{width:auto;grid-column:1/-1}
  #usage td,#usage tbody th{padding:0;text-align:left}
  #usage td span{display:block}
}
@media(max-width:600px){
  #usage tbody tr,#usage .u-summary{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  #usage input{max-width:none;flex-basis:100%}
  #usage .u-groups{width:100%}
  #usage .u-groups button{flex:1 1 27%;padding-inline:12px}
}
`;
// Embedded as function text. The page receives display names, never the keys used to link the records.
export function spending(container, data) {
    const { usage, timing } = data;
    const language = tr.lang;
    const digits = new Intl.NumberFormat(language, { maximumFractionDigits: 2 });
    const separator = digits.formatToParts(0.1).find(p => p.type === 'decimal')?.value ?? '.';
    const calendar = new Intl.DateTimeFormat(language, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
    const sort = new Intl.Collator(language, { numeric: true, sensitivity: 'base' });
    const unknown = tr('pmUnknown');
    function el(tag, text = '', cls = '') {
        const node = document.createElement(tag);
        node.textContent = text;
        if (cls)
            node.className = cls;
        return node;
    }
    // Ledger counters may be larger than a safe integer. Keep the exact decimal part of tiny prices.
    function number(value) {
        if (value === null || !/^\d+(?:\.\d+)?$/.test(value))
            return unknown;
        const [whole, fraction] = value.split('.');
        const decimals = fraction?.replace(/0+$/, '');
        return digits.format(BigInt(whole)) + (decimals ? separator + decimals : '');
    }
    function estimate(row) {
        return row?.estimated.map(price => number(price.amount) + ' ' + price.currency).join(' · ') || unknown;
    }
    function duration(ms) {
        if (ms == null)
            return unknown;
        if (ms > 0 && ms < 1000)
            return tr('pmUnderSecond');
        const seconds = Math.round(ms / 1000);
        if (seconds < 60)
            return tr('pmSeconds', digits.format(seconds));
        const mins = Math.floor(seconds / 60), hours = Math.floor(mins / 60);
        if (!hours)
            return tr('pmMinutes', digits.format(mins)) + (seconds % 60 ? ' ' + tr('pmSeconds', digits.format(seconds % 60)) : '');
        if (hours < 24)
            return tr('pmHours', digits.format(hours)) + (mins % 60 ? ' ' + tr('pmMinutes', digits.format(mins % 60)) : '');
        return tr('pmDays', digits.format(Math.floor(hours / 24))) + (hours % 24 ? ' ' + tr('pmHours', digits.format(hours % 24)) : '');
    }
    const forms = new Intl.PluralRules(language);
    function answerCount(n) {
        const value = digits.format(n), form = forms.select(n);
        return form === 'one' ? tr('pmAnswerOne', value) : form === 'few' ? tr('pmAnswerFew', value) : tr('pmAnswerMany', value);
    }
    function taskCount(n) {
        const value = digits.format(n);
        return forms.select(n) === 'one' ? tr('pmTaskOne', value) : tr('pmTaskMany', value);
    }
    function dayCount(n) {
        const value = digits.format(n), form = forms.select(n);
        return form === 'one' ? tr('pmDayOne', value) : form === 'few' ? tr('pmDayFew', value) : tr('pmDayMany', value);
    }
    function block(title, caption = '') {
        const section = el('section'), heading = el('div', '', 'u-head');
        heading.append(el('h2', title));
        if (caption)
            heading.append(el('span', caption, 'dim'));
        section.append(heading);
        return section;
    }
    function metric(list, label, value, context = '') {
        const box = el('div'), detail = el('dd', value);
        if (context)
            detail.append(el('small', context));
        box.append(el('dt', label), detail);
        list.append(box);
    }
    const total = usage.total;
    const overview = block(tr('pmUsage'), tr('pmAllWork')), measured = el('dl', '', 'u-summary');
    metric(measured, tr('pmInput'), number(total.input));
    metric(measured, tr('pmOutput'), number(total.output));
    if (total.estimated.length)
        metric(measured, tr('pmCost'), estimate(total), tr('pmKnownPrices'));
    overview.append(measured);
    if (usage.unavailable)
        overview.append(el('p', tr('pmReadFailed'), 'u-note'));
    if (total.partial && total.records)
        overview.append(el('p', tr('pmPartialTotals'), 'u-note'));
    if (!total.records && !usage.unavailable)
        overview.append(el('p', usage.configured ? tr('pmNotImported') : tr('pmNoSources')));
    overview.append(el('p', tr('pmSources'), 'dim'));
    const times = block(tr('pmReviews'));
    if (!timing.enough && (timing.accepted || timing.answers))
        times.append(el('p', tr('pmEarly'), 'dim'));
    const stats = el('dl', '', 'u-summary');
    if (timing.accepted) {
        metric(stats, tr('pmFirstTry'), tr('pmOf', digits.format(timing.firstPass), digits.format(timing.accepted)));
        metric(stats, tr('pmAvgAttempts'), timing.averageAttempts === null ? unknown : digits.format(timing.averageAttempts), tr('pmPerTask'));
    }
    if (timing.answers)
        metric(stats, tr('pmAvgWait'), duration(timing.averageWaitMs), answerCount(timing.answers));
    if (timing.leadSamples)
        metric(stats, tr('pmLead'), duration(timing.averageLeadMs), taskCount(timing.leadSamples));
    if (timing.queueMs !== null)
        metric(stats, tr('pmQueues'), duration(timing.queueMs), dayCount(timing.queueDays));
    if (stats.childElementCount)
        times.append(stats);
    else
        times.append(el('p', tr('pmNoWait'), 'dim'));
    const groups = [['task', tr('pmTask')], ['agent', tr('pmAgent')], ['model', tr('pmModel')],
        ['day', tr('pmDay')], ['week', tr('pmWeek')]];
    const byGroup = { task: tr('pmByTask'), agent: tr('pmByAgent'), model: tr('pmByModel'), day: tr('pmByDay'), week: tr('pmByWeek') };
    if (!timing.tasks.length && !timing.agents.length && groups.every(([key]) => !usage[key].length)) {
        container.replaceChildren(overview, times);
        return;
    }
    const pageSize = 40;
    const old = container.querySelector('input[type=search]');
    const current = container.querySelector('[aria-pressed=true]')?.dataset.group;
    let group = groups.find(([key]) => key === current)?.[0] ?? 'task';
    let limit = Number(container.dataset.limit) || pageSize;
    const active = document.activeElement;
    const focus = active && container.contains(active) ? active.dataset.control : undefined;
    const area = block(tr('pmBreakdown')), tools = el('div', '', 'u-tools'), choices = el('div', '', 'u-groups');
    const search = el('input'), note = el('p', '', 'dim'), result = el('div');
    search.type = 'search';
    search.value = old?.value ?? '';
    search.dataset.control = 'search';
    search.placeholder = tr('pmFilter');
    search.setAttribute('aria-label', tr('pmFilter'));
    choices.setAttribute('role', 'group');
    choices.setAttribute('aria-label', tr('pmGroup'));
    note.setAttribute('role', 'status');
    const about = el('details');
    about.open = container.querySelector('details')?.open ?? false;
    const summary = el('summary', tr('pmHow'));
    summary.dataset.control = 'about';
    about.append(summary, el('p', tr('pmHowTime')), el('p', tr('pmHowAttempts')), el('p', tr('pmHowTokens')));
    tools.append(choices, search);
    area.append(tools, note, result, about);
    const buttons = groups.map(([key, label]) => {
        const button = el('button', label);
        button.type = 'button';
        button.dataset.group = key;
        button.dataset.control = key;
        button.onclick = () => {
            if (group === key)
                return;
            group = key;
            search.value = '';
            limit = pageSize;
            list();
        };
        choices.append(button);
        return button;
    });
    let items = [], columns = [];
    let hasWork = false, byDate = false, prices = false;
    function list() {
        for (const button of buttons)
            button.setAttribute('aria-pressed', String(button.dataset.group === group));
        byDate = group === 'day' || group === 'week';
        hasWork = group === 'task' || group === 'agent';
        prices = usage[group].some(row => row.estimated.length > 0);
        const name = groups.find(([key]) => key === group)[1];
        columns = [group === 'week' ? tr('pmWeekStart') : name, tr('pmInput'), tr('pmOutput')];
        if (prices)
            columns.push(tr('pmCost'));
        if (hasWork)
            columns.push(tr('pmTime'), tr('pmStarts'), tr('pmAttempts'), tr('pmSubmissions'));
        // Names have already been disambiguated on the server. Keep work with no measured counts visible.
        const work = new Map((group === 'task' ? timing.tasks : group === 'agent' ? timing.agents : []).map(row => [row.name, row]));
        items = usage[group].map(tokens => {
            const key = tokens.key, time = key === null ? undefined : work.get(key);
            if (key !== null)
                work.delete(key);
            const label = byDate && key && /^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(Date.parse(key))
                ? calendar.format(new Date(key)) : key || unknown;
            return { label, key, tokens, ...(time && { work: time }) };
        });
        for (const [key, row] of work)
            items.push({ label: key, key, work: row });
        items.sort((a, b) => {
            if (a.key === null || b.key === null)
                return Number(a.key === null) - Number(b.key === null);
            return byDate ? b.key.localeCompare(a.key) : sort.compare(a.key, b.key);
        });
        draw();
    }
    function draw() {
        const query = search.value.trim().toLocaleLowerCase(language);
        const found = query ? items.filter(row => (row.label + ' ' + (row.key ?? '')).toLocaleLowerCase(language).includes(query)) : items;
        const end = Math.min(found.length, limit);
        container.dataset.limit = String(limit);
        result.replaceChildren();
        const info = group === 'week' ? tr('pmWeeksUTC') : byDate ? tr('pmDaysUTC') : '';
        if (!found.length) {
            note.textContent = query ? tr('pmNoneMatch') : tr('pmNoGroup');
            return;
        }
        note.textContent = [end < found.length ? tr('pmRows', digits.format(end), digits.format(found.length)) : '', info].filter(Boolean).join(' ');
        const table = el('table'), heading = table.createTHead().insertRow(), body = table.createTBody();
        table.setAttribute('aria-label', byGroup[group]);
        for (const label of columns) {
            const head = el('th', label);
            head.scope = 'col';
            heading.append(head);
        }
        for (const entry of found.slice(0, end)) {
            const { work, tokens } = entry;
            const row = body.insertRow(), label = el('th', entry.label);
            label.scope = 'row';
            if (tokens?.partial)
                label.append(el('small', tr('pmPartial')));
            row.append(label);
            const cell = (value) => {
                const name = columns[row.cells.length];
                row.insertCell().append(el('span', name), value);
            };
            cell(number(tokens?.input ?? null));
            cell(number(tokens?.output ?? null));
            if (prices)
                cell(estimate(tokens));
            if (hasWork) {
                cell(duration(work?.ms));
                for (const field of ['runs', 'attempts', 'submissions'])
                    cell(work ? digits.format(work[field]) : unknown);
            }
        }
        result.append(table);
        if (end < found.length) {
            const more = el('button', tr('pmShowMoreCount', digits.format(found.length - end)), 'u-more');
            more.type = 'button';
            more.dataset.control = 'more';
            more.onclick = () => {
                limit += pageSize;
                draw();
                const next = result.querySelector('tbody')?.rows[end];
                if (next) {
                    next.tabIndex = -1;
                    next.focus();
                }
            };
            result.append(more);
        }
    }
    search.oninput = () => { limit = pageSize; draw(); };
    list();
    container.replaceChildren(overview, times, area);
    if (focus) {
        const target = [...container.querySelectorAll('[data-control]')].find(e => e.dataset.control === focus);
        target?.focus({ preventScroll: true });
        if (target === search && old)
            search.setSelectionRange(old.selectionStart, old.selectionEnd);
    }
}
