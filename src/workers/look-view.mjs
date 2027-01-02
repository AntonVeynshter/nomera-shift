import { countdowns, outbox, outboxCss } from './look-queue.mjs';
import { languageScript } from './look-language.mjs';
import { taskActions, taskCss } from './look-task-actions.mjs';
import { listen, listenCss } from './look-listen.mjs';
import { phone, phoneCss } from './look-phone-view.mjs';
import { capture, normalizePhoto, captureCss } from './look-capture.mjs';
import { spending, spendingCss } from './look-spending.mjs';
import { panels, panelsCss } from './look-panels.mjs';
import { historyView, historyCss } from './look-history.mjs';
import { compare, doubtful } from './look-check.mjs';
const css = `
:root{color-scheme:light dark;--page:#e9e9e9;--panel:#fff;--line:#d6d6d6;--ink:#191919;--dim:#5f5f5f;--go:#191919;--goink:#fff;--warn:#8a4b00;--a:#2a78d6;--r:#eb6834;--shade:#cfcfcf}
@media(prefers-color-scheme:dark){:root{--page:#1b1b1b;--panel:#262626;--line:#3b3b3b;--ink:#efefef;--dim:#a8a8a8;--go:#efefef;--goink:#191919;--warn:#f0b467;--a:#3987e5;--r:#d95926;--shade:#111}}
*{box-sizing:border-box}
body{margin:0;overflow-x:clip;background:var(--page);color:var(--ink);font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:1440px;margin:0 auto;padding:18px clamp(14px,3vw,40px) 60px}
header{display:flex;justify-content:space-between;gap:16px;align-items:baseline;flex-wrap:wrap;color:var(--dim);font-size:15px}
#language{font:inherit;min-height:44px;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:5px 10px}
header>span{min-width:0;max-width:100%;overflow-wrap:anywhere}
header b{color:var(--ink);font-weight:650}
h1{font-size:clamp(26px,3.4vw,40px);line-height:1.15;letter-spacing:-.02em;font-weight:680;margin:20px 0 18px}
h2{font-size:clamp(19px,1.9vw,25px);line-height:1.25;letter-spacing:-.01em;font-weight:640;margin:0;overflow-wrap:anywhere}
h3{font-size:17px;font-weight:650;margin:0}
p{margin:0}.dim{color:var(--dim)}
article,section{background:var(--panel);border-radius:12px;padding:clamp(14px,1.8vw,24px);margin:0 0 16px}
.meta{color:var(--dim);margin:4px 0 14px;overflow-wrap:anywhere}
.again{margin:-6px 0 14px;overflow-wrap:anywhere}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:12px}
figure{margin:0;min-width:0}figcaption{font-weight:600;font-size:15px;margin:0 0 6px}
.shot{display:block;width:100%;padding:0;border:0;background:var(--shade);border-radius:6px;cursor:zoom-in;overflow:hidden}
.shot img,figure video{display:block;width:100%;max-height:66vh;object-fit:contain;background:var(--shade);border-radius:6px}
figcaption{display:flex;gap:12px;align-items:baseline}figcaption .dim{font-weight:400;font-size:14px;flex:1;text-align:right}figcaption button{margin-left:auto}
.pair:has(figcaption button) figcaption{min-height:33px;align-items:center}
.stage{position:relative}
.layer{position:absolute;cursor:crosshair;touch-action:none;user-select:none}
.layer.off{pointer-events:none}
.spot{position:absolute;border:3px solid #fff;outline:2px solid #111;border-radius:7px;box-shadow:inset 0 0 0 1px #111}
.spot b{position:absolute;left:-13px;top:-13px;min-width:24px;height:24px;padding:0 6px;border-radius:12px;background:#fff;color:#111;font-size:14px;line-height:22px;text-align:center;border:1px solid #111;font-weight:700}
.spot.old{border:2px dashed #fff;outline:1px dashed #111;outline-offset:0;box-shadow:none;pointer-events:none;opacity:.8}
.spot.old.lit{background:rgba(255,255,255,.22);opacity:1;border-style:solid}
.spots{display:grid;gap:8px;margin-top:12px}.spots:empty{display:none}
.phrase{display:flex;gap:10px;align-items:center;flex-wrap:wrap;flex:1 1 420px;min-width:0}
.num{flex:none;min-width:26px;height:26px;line-height:26px;border-radius:13px;background:var(--ink);color:var(--panel);text-align:center;font-weight:700;font-size:14px}
.rule{display:flex;gap:10px;align-items:center;flex-wrap:wrap;flex-basis:100%;padding:10px 12px;background:var(--page);border-radius:8px}
.rule input[type=text],.rule select{background:var(--panel)}.spots .rule{margin-top:6px}
select{font:inherit;color:inherit;border:1px solid var(--line);border-radius:8px;padding:9px 10px;max-width:100%}
button[aria-pressed=true]{background:var(--ink);color:var(--panel);border-color:var(--ink)}
.last{display:flex;gap:14px;margin:0 0 14px;align-items:flex-start}
.last .shot{width:168px;flex:none}.last ol{margin:4px 0 0;padding:0;list-style:none;display:grid;gap:5px}
.last li{display:flex;gap:9px;align-items:baseline;overflow-wrap:anywhere}.last li .num{min-width:21px;height:21px;line-height:21px;font-size:13px;background:none;color:var(--ink);border:1px dashed var(--dim)}
.hint{color:var(--dim);font-size:15px;margin-top:10px}.hint:empty{display:none}
.unseen{border-left:4px solid var(--ink);padding:2px 0 2px 14px;margin:0 0 14px;max-width:75ch;overflow-wrap:anywhere}
.onerule{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,auto) auto;gap:4px 16px;align-items:center;padding:9px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
.onerule:first-child{border-top:0}.onerule .dim{font-size:15px}
.done .rule{margin-top:10px;color:var(--ink);background:var(--panel)}.done .rule input[type=text],.done .rule select{background:transparent}
.act{display:flex;gap:10px;margin-top:16px;flex-wrap:wrap}
input[type=text]{font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:8px;padding:10px 13px;min-width:0;flex:1 1 260px}
input::placeholder{color:var(--dim);opacity:1}
button{font:inherit;font-weight:600;color:var(--ink);background:transparent;border:1px solid var(--line);border-radius:8px;padding:10px 18px;cursor:pointer;white-space:nowrap}
button:hover{border-color:var(--dim)}button:disabled{opacity:.5;cursor:default}
button.go{background:var(--go);color:var(--goink);border-color:var(--go);padding-inline:30px}
button.small{padding:5px 11px;font-size:14px;font-weight:550}
:focus-visible{outline:3px solid var(--a);outline-offset:2px}
.say{flex-basis:100%;color:var(--warn);font-weight:550}.say:empty{display:none}
.done{color:var(--dim);background:transparent;border:1px solid var(--line);padding:12px 18px;overflow-wrap:anywhere}
.key{margin:0 0 16px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.row{display:grid;grid-template-columns:minmax(84px,150px) minmax(0,1fr) fit-content(40%) auto;gap:4px 16px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}
.row:first-of-type{border-top:0}
.row .what{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .who{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .how{color:var(--dim);text-align:right;overflow-wrap:anywhere;font-size:15px}
.row .how.stuck{color:var(--warn);font-weight:600}
.row .btns{display:flex;gap:7px;justify-content:flex-end}
.row form{grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap;padding:4px 0 6px}
.head{display:flex;align-items:baseline;gap:14px;margin-bottom:8px;flex-wrap:wrap}
.new{display:flex;gap:10px;margin:14px 0 0;flex-wrap:wrap}
.sum{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,420px);gap:20px 40px;align-items:start}
.sum p{max-width:58ch;margin-top:6px}
.bars{display:grid;grid-template-columns:repeat(7,1fr);gap:8px;align-items:end;height:104px;border-bottom:1px solid var(--line)}
.bars div.d{display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;position:relative}
.bars i{display:block;width:22px;background:var(--a)}.bars i.r{background:var(--r);margin-bottom:2px}
.bars i:first-of-type{border-radius:4px 4px 0 0}
.bars small{color:var(--dim);font-size:13px;margin-bottom:3px}
.d:nth-child(n+5) .tip{right:0}.tip{position:absolute;bottom:100%;background:var(--ink);color:var(--panel);font-size:13px;border-radius:6px;padding:4px 9px;white-space:nowrap;opacity:0;pointer-events:none;z-index:2}
.d:hover .tip,.d:focus-visible .tip{opacity:1}
.days{display:grid;grid-template-columns:repeat(7,1fr);gap:8px;text-align:center;color:var(--dim);font-size:13px;margin-top:5px}
.legend{display:flex;gap:16px;font-size:14px;color:var(--dim);margin-bottom:10px}
.legend span:before{content:'';display:inline-block;width:11px;height:11px;border-radius:3px;background:var(--a);margin-right:6px}.legend span.r:before{background:var(--r)}
dialog{border:0;padding:0;width:100%;height:100vh;max-width:none;max-height:none;background:#111;color:#efefef}
dialog .stage{height:calc(100vh - 58px)}dialog img{width:100%;height:100%;object-fit:contain;display:block;cursor:pointer}dialog .layer{cursor:pointer}dialog .layer.mark{cursor:crosshair}
dialog .bar{height:58px;display:flex;align-items:center;gap:14px;padding:0 18px}dialog button{color:#efefef;border-color:#555}
dialog .bar b{font-size:19px;min-width:4.2em}dialog .bar span{flex:1;color:#b5b5b5}
.gone{background:var(--warn);color:var(--page);padding:12px 18px;border-radius:10px;margin-bottom:14px;font-weight:600}
[hidden]{display:none!important}
@media(max-width:760px){.row{grid-template-columns:minmax(0,1fr) auto}.row .what{grid-column:1/-1;white-space:normal;order:-1}.row .how{text-align:left;grid-column:1}.row .btns{grid-column:2;grid-row:2/4}.sum{grid-template-columns:1fr}button.go{flex:1}.act button{flex:1}.phrase{order:-1;flex-basis:100%}.phrase input[type=text]{flex-basis:200px}.last{flex-direction:column}}
.last>div,.last li span:last-child{min-width:0;overflow-wrap:anywhere}
.kept{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:0 0 14px;overflow-wrap:anywhere}
.kept span{border-radius:8px;background:var(--page);padding:4px 10px}
.versions{min-width:0;margin:12px 0;padding:0;border:0}
.versions legend{padding:0 0 8px;font-weight:600}
.versions .pair{grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr))}
.versions .variant{display:flex;align-items:center;gap:8px;cursor:pointer;min-height:44px;font-weight:600;min-width:0;overflow-wrap:anywhere;border:1px solid var(--line);border-radius:8px;padding:8px 12px}
.versions .variant:has(input:checked){border-color:var(--ink);background:var(--page)}
.versions .variant input{width:18px;height:18px;margin:0;flex:none;accent-color:var(--ink)}
.versions figcaption .variant{flex:1}
.versions .picks{display:flex;gap:8px;flex-wrap:wrap}
.versions .picks .variant{flex:1 1 150px}
#zoom .bar b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:45%;flex:0 1 auto}
#zoom .bar span{min-width:0;overflow:hidden}
@media(max-width:600px){
  #zoom .bar{gap:7px;padding:0 8px}
  #zoom .bar b{max-width:none;flex:1;min-width:0}
  #zoom .bar button{padding-inline:10px}
  #zoomhint{display:none}
}
#changed:not(:empty){display:block;margin-bottom:12px;overflow-wrap:anywhere}
.review{display:grid;gap:10px;margin-top:16px}
.points{display:grid;gap:8px}
.point{border-bottom:1px solid var(--line);display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1.3fr);gap:10px 16px;align-items:center;padding:0 0 8px}
.point b{font-weight:600;overflow-wrap:anywhere}
.choices,.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.choices button{padding:9px 16px;min-height:44px}
.choices button[aria-pressed=true]:before{content:'✓ ';font-weight:bold}
.review .notes{display:flex;gap:10px;flex-wrap:wrap;min-width:0}
.review .notes>input[type=text],.review .notes>.phrase{flex:1 1 300px;order:0}
.review .say,.review .hint{overflow-wrap:anywhere;margin:0}
.actions button{white-space:normal;overflow-wrap:anywhere}
.spots select{min-width:0}
.spots .phrase>select{flex:0 1 240px;text-overflow:ellipsis}
@media(max-width:760px){
  .point{grid-template-columns:minmax(0,1fr) auto;gap:8px}
  .point input{grid-column:1/-1}
  .choices{gap:5px}.choices button{padding-inline:10px}
  .actions button{flex:1;padding-inline:12px}
  .spots .phrase>select{flex:1 1 calc(100% - 40px)}
  .spots .phrase input[type=text]{flex:1 1 165px}
  .review .notes>.phrase{flex-basis:100%}
  .review .notes input[type=text]{flex-basis:210px}
  .review .notes button{flex:none}
}
`;
// Runs in the browser. It must stay self-contained: the function text is copied into the page.
function browser(createOutbox, startClocks, createActions, historyPage, mount, budget, attach, normalize, receive, player) {
    const pendingTasks = new Set();
    const actions = createActions(sign, sendAnswer, pendingTasks, look => {
        const index = displayed?.waiting.findIndex(w => w.look === look) ?? -1;
        if (displayed && index >= limit) {
            limit = index + 1;
            draw(displayed);
        }
        return cards.get(look)?.querySelector('.task-derive') ?? undefined;
    }, post);
    const history = historyPage(player, async ({ look, token }, words, file) => {
        const signature = token ? await sign(token, 'reopen', words, [], undefined, file) : undefined;
        return post({ do: 'reopen', look, words, signature }, true);
    }, actions);
    const updatePanels = mount(history, budget, actions);
    const pause = (root, except) => {
        for (const audio of root.querySelectorAll('audio'))
            if (audio !== except)
                audio.pause();
    };
    document.addEventListener('play', e => {
        if (e.target instanceof HTMLAudioElement)
            pause(document, e.target);
    }, true);
    document.getElementById('navigation').addEventListener('click', () => {
        if (document.getElementById('cards').closest('[hidden]'))
            pause(document);
    });
    const $ = (id) => document.getElementById(id);
    function make(tag, css = '', text = '', ...kids) {
        const e = document.createElement(tag);
        if (css)
            e.className = css;
        if (text)
            e.textContent = text;
        e.append(...kids);
        return e;
    }
    const button = (text, css, press) => {
        const b = make('button', css, text);
        b.type = 'button';
        b.onclick = press;
        return b;
    };
    const field = (label) => {
        const i = make('input');
        i.type = 'text';
        i.maxLength = 500;
        i.placeholder = label;
        i.setAttribute('aria-label', label);
        return i;
    };
    let skew = 0;
    function ago(at) {
        const min = Math.round((Date.now() + skew - at) / 60000);
        if (min < 1)
            return tr('justNow');
        if (min < 60)
            return tr('minutesAgo', min);
        if (min < 36 * 60)
            return tr('hoursAgo', Math.round(min / 60));
        return tr('daysAgo', Math.round(min / 1440));
    }
    const set = (e, text) => { if (e.textContent !== text)
        e.textContent = text; };
    async function post(body, keepalive = false, draft) {
        try {
            const r = await fetch(location.pathname + '/do', {
                method: 'POST', keepalive, ...(keepalive && { signal: AbortSignal.timeout(20000) }),
                headers: { 'Content-Type': 'application/json', 'X-Shift-Language': tr.lang, ...(draft && { 'X-Shift-Draft': draft }) }, body: JSON.stringify(body)
            });
            const reply = await r.json();
            if (keepalive)
                tag = '';
            void refresh();
            return reply;
        }
        catch {
            return { ok: false, say: tr('retryChange') };
        }
    }
    const recover = new Map();
    const delivery = createOutbox(startClocks(), pendingTasks, post, () => {
        if (displayed)
            draw(displayed);
    }, async (data) => {
        // A phrase copied from an old answer belongs in the new request. Only
        // requests from a waiting card have an accept checkbox to restore.
        if (data.look && (data.do !== 'derive' || data.accept !== undefined)) {
            const index = displayed?.waiting.findIndex(w => w.look === data.look && w.task === data.task) ?? -1;
            if (!displayed || index < 0)
                throw Error();
            limit = Math.max(limit, index + 1);
            document.querySelector('[data-tab="waiting"]').click();
            draw(displayed);
            const apply = recover.get(data.look);
            if (!apply)
                throw Error();
            apply(data);
        }
        if (data.do === 'derive')
            await actions.recover(data);
    });
    function sendAnswer(key, title, action, body, tasks = [], slots = []) {
        const current = displayed?.waiting.find(w => tasks.includes(w.task));
        const result = delivery.enqueue(key, title, action, body, tasks, slots);
        if (current && delivery.hidden.has(current.task) && !$('cards').closest('[hidden]') && !document.querySelector('dialog[open]')) {
            const start = cards.get(current.look);
            const next = start?.nextElementSibling;
            const heading = (next?.matches('article:not([hidden])') && next.querySelector('h2')) ||
                $('cards').querySelector('article:not([hidden]) h2') || $('top');
            heading.tabIndex = -1;
            heading.focus({ preventScroll: true });
            if (heading.getBoundingClientRect().top < 0)
                heading.scrollIntoView({ block: 'start' });
        }
        return result;
    }
    // The private key never leaves the browser. Only the signature of this exact answer does.
    async function sign(token, choice, words, marks, review, file = $('keyfile').files?.[0]) {
        if (!file)
            throw Error(tr('chooseKey'));
        const raw = await file.arrayBuffer().then(buffer => {
            if (buffer.byteLength === 48)
                return new Uint8Array(buffer);
            const body = new TextDecoder().decode(buffer).split('\n').filter(l => !l.startsWith('-')).join('').trim();
            if (!/^[A-Za-z0-9+/=\s]{64,200}$/.test(body))
                throw Error();
            return Uint8Array.from(atob(body.replace(/\s/g, '')), c => c.charCodeAt(0));
        }).catch(() => { throw Error(tr('wrongKey')); });
        try {
            const key = await crypto.subtle.importKey('pkcs8', raw, { name: 'Ed25519' }, false, ['sign']);
            const bytes = await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(JSON.stringify(review ? [token, choice, words, marks, review] : marks.length ? [token, choice, words, marks] : [token, choice, words])));
            return btoa(String.fromCharCode(...new Uint8Array(bytes)))
                .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
        }
        catch {
            throw Error(tr('cantSign'));
        }
    }
    async function signedRule(action, words = '', place, id) {
        const token = displayed?.ruleToken;
        return token ? sign(token, action, words, [], { place, id }) : undefined;
    }
    async function ruleChange(action, words, place, id) {
        try {
            if (action === 'rule' && (!words || words.length < 3))
                return { ok: false, say: tr('taskRuleShort') };
            const signature = await signedRule(action, words, place, id);
            return await post({ do: action, words, place, id, signature });
        }
        catch (e) {
            return { ok: false, say: e.message || tr('saveFailed') };
        }
    }
    const changed = (m) => { for (const f of m.seen)
        f(); };
    const round = (n) => Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
    // A transparent sheet exactly over the visible picture. A drag draws a box, a click stays a click.
    function sheet(media, click) {
        const e = make('div', 'layer'), video = media instanceof HTMLVideoElement ? media : undefined;
        let model, from, ghost, shown = [];
        const fit = () => {
            const w = video ? video.videoWidth : media.naturalWidth, h = video ? video.videoHeight : media.naturalHeight;
            if (!w || !h || !media.clientWidth)
                return;
            const s = Math.min(media.clientWidth / w, media.clientHeight / h);
            e.style.width = w * s + 'px';
            e.style.height = h * s + 'px';
            e.style.left = media.offsetLeft + (media.clientWidth - w * s) / 2 + 'px';
            e.style.top = media.offsetTop + (media.clientHeight - h * s) / 2 + 'px';
        };
        const put = (box, s) => {
            for (const [k, v] of [['left', s.x], ['top', s.y], ['width', s.w], ['height', s.h]])
                box.style[k] = v * 100 + '%';
        };
        const now = (s) => !video || s.t === undefined || Math.abs(video.currentTime - s.t) < 0.05;
        const draw = () => {
            for (const x of shown)
                x.remove();
            if (!model)
                return;
            const box = (s, i, css) => { const d = make('div', css, '', make('b', '', String(i + 1))); put(d, s); d.hidden = !now(s); return d; };
            shown = [...model.old.map((s, i) => box(s, i, 'spot old' + (model.lit === i ? ' lit' : ''))), ...model.list.map((s, i) => box(s, i, 'spot'))];
            e.append(...shown);
        };
        const spot = (x, y) => {
            const a = from, l = round(Math.min(a.x, x)), t = round(Math.min(a.y, y));
            return { x: l, y: t, w: round(Math.max(a.x, x) - l), h: round(Math.max(a.y, y) - t), words: '', ...(video && { t: Math.round(video.currentTime * 1000) / 1000 }) };
        };
        const at = (ev) => { const r = e.getBoundingClientRect(); return [round((ev.clientX - r.left) / r.width), round((ev.clientY - r.top) / r.height)]; };
        e.onpointerdown = ev => {
            if (ev.button)
                return;
            ev.preventDefault();
            const [x, y] = at(ev);
            from = { x, y };
            e.setPointerCapture(ev.pointerId);
        };
        e.onpointermove = ev => {
            if (!from || !model)
                return;
            if (!ghost)
                e.append(ghost = make('div', 'spot'));
            put(ghost, spot(...at(ev)));
        };
        e.onpointerup = ev => {
            if (!from)
                return;
            const s = spot(...at(ev)), r = e.getBoundingClientRect(), small = Math.max(s.w * r.width, s.h * r.height) < 7;
            from = undefined;
            ghost?.remove();
            ghost = undefined;
            if (small || !model)
                click();
            else
                model.add({ ...s, w: Math.max(s.w, 0.01), h: Math.max(s.h, 0.01) });
        };
        // The same without a mouse: Enter puts a box in the middle, arrows move the last one, with Shift they resize it.
        e.tabIndex = 0;
        e.setAttribute('role', 'application');
        e.setAttribute('aria-label', tr('markHelp'));
        e.onkeydown = ev => {
            if (!model || e.classList.contains('off'))
                return;
            const s = model.list.at(-1), step = { ArrowLeft: [-0.02, 0], ArrowRight: [0.02, 0], ArrowUp: [0, -0.02], ArrowDown: [0, 0.02] }[ev.key];
            if (ev.key === 'Enter') {
                from = { x: 0.4, y: 0.4 };
                const made = spot(0.6, 0.6);
                from = undefined;
                model.add(made);
            }
            else if (step && s) {
                if (ev.shiftKey) {
                    s.w = round(Math.min(1 - s.x, Math.max(0.02, s.w + step[0])));
                    s.h = round(Math.min(1 - s.y, Math.max(0.02, s.h + step[1])));
                }
                else {
                    s.x = round(Math.min(1 - s.w, s.x + step[0]));
                    s.y = round(Math.min(1 - s.h, s.y + step[1]));
                }
                changed(model);
            }
            else
                return;
            ev.preventDefault();
            ev.stopPropagation();
        };
        e.onpointercancel = () => { from = undefined; ghost?.remove(); ghost = undefined; };
        new ResizeObserver(fit).observe(media);
        media.addEventListener(video ? 'loadedmetadata' : 'load', () => { fit(); draw(); });
        for (const name of ['timeupdate', 'seeked', 'play', 'pause'])
            video?.addEventListener(name, draw);
        return { e, fit, bind(m) { model?.seen.delete(draw); model = m; m?.seen.add(draw); e.classList.toggle('mark', !!m); draw(); } };
    }
    const zoom = $('zoom'), pic = $('zoompic'), over = sheet(pic, () => view(1));
    $('zoomstage').append(over.e);
    let views = [], at = 0;
    function view(step) {
        at = (at + step + views.length) % views.length;
        const v = views[at];
        pic.src = v.src;
        pic.alt = v.name;
        set($('zoomname'), v.name);
        over.bind(v.marks);
        told();
    }
    const told = () => set($('zoomhint'), (views[at]?.marks ? views[at].marks.list.length ? tr('marksDone', views[at].marks.list.length) + ' ' : tr('dragHere') + ' ' : '') +
        (views.length > 1 ? tr('switchPicture') : ''));
    $('zoomflip').onclick = () => view(1);
    $('zoomclose').onclick = () => zoom.close();
    zoom.onkeydown = e => { if (e.key === 'ArrowLeft')
        view(-1); if (e.key === 'ArrowRight')
        view(1); };
    const show = (all, name) => {
        views = all;
        at = Math.max(0, all.findIndex(x => x.name === name));
        $('zoomflip').hidden = all.length < 2;
        zoom.showModal();
        view(0);
    };
    function shot(name, s, all, marks) {
        const cap = make('figcaption', '', '', make('span', '', name)), f = make('figure', '', '', cap);
        if (s.video) {
            const v = make('video');
            v.src = s.src;
            v.controls = v.loop = v.muted = true;
            v.playsInline = true;
            const box = make('div', 'stage', '', v);
            if (marks) {
                const over = sheet(v, () => { });
                over.bind(marks);
                over.e.classList.add('off');
                const mode = (on) => { over.e.classList.toggle('off', !on); v.controls = !on; set(b, on ? tr('backVideo') : tr('markFrame')); set(tip, on ? tr('drag') : ''); };
                const tip = make('span', 'dim'), b = button(tr('markFrame'), 'small', () => { const on = over.e.classList.contains('off'); if (on)
                    v.pause(); mode(on); });
                v.addEventListener('play', () => mode(false));
                // The frame has to be copied now: later the video stands somewhere else.
                marks.seen.add(() => {
                    for (const m of marks.list)
                        if (m.t !== undefined && !marks.frames.has(m.t) && v.readyState >= 2 && Math.abs(v.currentTime - m.t) < 0.05)
                            marks.frames.set(m.t, copy(v, v.videoWidth, v.videoHeight, 1600));
                });
                cap.append(tip, b);
                box.append(over.e);
            }
            f.append(box);
            return { f, media: v };
        }
        const img = make('img');
        img.src = s.src;
        img.alt = name;
        const b = button('', 'shot', () => show(all, name));
        b.setAttribute('aria-label', tr('openLarge', name));
        b.append(img);
        const box = make('div', 'stage', '', b);
        if (marks) {
            const over = sheet(img, () => show(all, name));
            over.bind(marks);
            box.append(over.e);
            cap.append(make('span', 'dim', tr('dragPicture')));
        }
        f.append(box);
        return { f, media: img };
    }
    function copy(source, w, h, most) {
        const c = make('canvas'), s = Math.min(1, most / Math.max(w, h));
        c.width = Math.max(1, Math.round(w * s));
        c.height = Math.max(1, Math.round(h * s));
        c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
        return c;
    }
    // A new picture with the boxes drawn in. The agent opens this one, the submitted file stays as it is.
    async function marked(media, m) {
        // A restarted tab has the saved rectangles and times, but no original frame canvases.
        if (media instanceof HTMLVideoElement) {
            const missing = new Set(m.list.flatMap(s => s.t !== undefined && !m.frames.has(s.t) ? [s.t] : []));
            if (missing.size) {
                const v = make('video');
                v.muted = true;
                const ready = (event) => new Promise((ok, fail) => {
                    const done = () => {
                        window.clearTimeout(timer);
                        v.removeEventListener(event, loaded);
                        v.removeEventListener('error', failed);
                    };
                    const loaded = () => { done(); ok(); };
                    const failed = () => { done(); fail(Error(tr('outboxVideo'))); };
                    const timer = window.setTimeout(failed, 10000);
                    v.addEventListener(event, loaded);
                    v.addEventListener('error', failed);
                });
                try {
                    const loaded = ready('loadeddata');
                    v.src = media.src;
                    v.load();
                    await loaded;
                    for (const t of missing) {
                        if (t !== v.currentTime) {
                            const seek = ready('seeked');
                            v.currentTime = t;
                            await seek;
                        }
                        m.frames.set(t, copy(v, v.videoWidth, v.videoHeight, 1600));
                    }
                }
                finally {
                    v.removeAttribute('src');
                    v.load();
                }
            }
        }
        const groups = media instanceof HTMLVideoElement ? [...new Set(m.list.map(s => s.t))].flatMap(t => { const f = m.frames.get(t); return f ? [{ t, f }] : []; })
            : [{ t: undefined, f: copy(media, media.naturalWidth, media.naturalHeight, 1920) }];
        if (!groups.length)
            return;
        const all = make('canvas'), g = all.getContext('2d'), bar = groups.length > 1 || groups[0].t !== undefined ? 40 : 0;
        all.width = Math.max(...groups.map(x => x.f.width));
        all.height = groups.reduce((n, x) => n + x.f.height + bar, 0);
        g.fillStyle = '#111';
        g.fillRect(0, 0, all.width, all.height);
        let top = 0;
        const size = Math.max(16, Math.round(all.width / 60));
        for (const { t, f } of groups) {
            if (bar) {
                g.fillStyle = '#fff';
                g.font = '600 22px sans-serif';
                g.textAlign = 'left';
                g.textBaseline = 'middle';
                g.fillText(tr('timeAt', t.toFixed(1)), 12, top + bar / 2);
                top += bar;
            }
            g.drawImage(f, 0, top);
            m.list.forEach((s, i) => {
                if (s.t !== t)
                    return;
                const x = s.x * f.width, y = top + s.y * f.height, w = s.w * f.width, h = s.h * f.height;
                for (const [color, line] of [['#111', 7], ['#fff', 3]]) {
                    g.strokeStyle = color;
                    g.lineWidth = line;
                    g.strokeRect(x, y, w, h);
                }
                const cx = Math.min(f.width - size, Math.max(size, x)), cy = Math.min(top + f.height - size, Math.max(top + size, y));
                g.beginPath();
                g.arc(cx, cy, size, 0, 7);
                g.fillStyle = '#fff';
                g.fill();
                g.lineWidth = 2;
                g.strokeStyle = '#111';
                g.stroke();
                g.fillStyle = '#111';
                g.font = '700 ' + Math.round(size * 1.2) + 'px sans-serif';
                g.textAlign = 'center';
                g.textBaseline = 'middle';
                g.fillText(String(i + 1), cx, cy + 1);
            });
            top += f.height;
        }
        return new Promise(ok => all.toBlob(ok, 'image/jpeg', 0.9));
    }
    // A sentence that may become a standing rule. Nothing is saved before the person sends it.
    function scope(place) {
        const s = make('select');
        s.setAttribute('aria-label', tr('scope'));
        s.append(new Option(tr('projectWide'), ''));
        if (place)
            s.append(new Option(tr('onlyHere', place), place));
        return s;
    }
    function phrase(label, where, number) {
        const words = field(label), text = field(tr('forever')), where1 = scope(where);
        text.maxLength = 300;
        let own = false;
        text.oninput = () => { own = true; };
        const line = make('div', 'rule', '', make('span', '', tr('alwaysPrefix')), text, where1), toggle = button(tr('always'), 'small', () => {
            line.hidden = !line.hidden;
            toggle.setAttribute('aria-pressed', String(!line.hidden));
            if (!line.hidden && !own)
                text.value = words.value;
        });
        toggle.title = tr('newRule');
        toggle.setAttribute('aria-pressed', 'false');
        line.hidden = true;
        toggle.hidden = true;
        words.addEventListener('input', () => { if (!own)
            text.value = words.value; toggle.hidden = !words.value.trim() && line.hidden; });
        const badge = number === undefined ? [] : [make('span', 'num', String(number))];
        const box = make('div', 'phrase', '', ...badge, words, toggle);
        const restoreRule = (value, place) => {
            own = true;
            text.value = value;
            where1.value = place ?? '';
            toggle.hidden = line.hidden = false;
            toggle.setAttribute('aria-pressed', 'true');
        };
        return { box, line, words, ruleWords: text, restoreRule, badge: badge[0], rule: () => line.hidden || !text.value.trim() ? undefined : { words: text.value.trim(), ...(where1.value && { place: where1.value }) } };
    }
    // A decision stays local until the person sends the whole card. No point starts approved.
    function pointRow(point, update) {
        const words = field(tr('optional'));
        words.maxLength = 200;
        words.setAttribute('aria-label', tr('pointNote', point));
        let good;
        const choose = (value) => {
            good = good === value ? undefined : value;
            yes.setAttribute('aria-pressed', String(good === true));
            no.setAttribute('aria-pressed', String(good === false));
            update();
        };
        const yes = button(tr('good'), '', () => choose(true)), no = button(tr('fix'), '', () => choose(false));
        for (const b of [yes, no])
            b.setAttribute('aria-pressed', 'false');
        const choices = make('div', 'choices', '', yes, no);
        choices.setAttribute('role', 'group');
        choices.setAttribute('aria-label', point);
        const row = make('div', 'point', '', make('b', '', point), choices, words);
        return { row, point, yes, no, words, decision: () => {
                const note = words.value.trim();
                return good === undefined ? undefined : { point, good, ...(note && { words: note }) };
            } };
    }
    const cards = new Map();
    // Translate only generated warnings. A user title or label with identical
    // spelling never goes through this function.
    function warning(line) {
        if (tr.lang === 'en')
            return line;
        const keys = new Map([
            ['No build named', 'noBuild'], ['The picture after is one flat colour', 'flat'],
            ['The picture file is older than the work', 'olderPicture'],
            ['The same picture as last time. The agent answers in the note', 'sameImage'],
            ['The two pictures have different sizes', 'sizes'], ['Before and after look almost the same', 'little'],
        ]);
        const word = keys.get(line);
        if (word)
            return tr(word);
        const suffix = ' was changed after the picture';
        if (line.endsWith(suffix))
            return tr('wasChanged', line.slice(0, -suffix.length));
        if (line.startsWith('Only a small part changed, ')) {
            const area = ['top', 'bottom', 'middle', 'left', 'right'].filter(pos => line.includes(pos)).map(pos => tr(pos));
            return [tr('part'), ...area].join(' · ');
        }
        return line;
    }
    function card(w) {
        const box = make('article'), when = make('span');
        const about = [w.from, w.place, w.build && tr('build', w.build)].filter(Boolean).join(' · ') + ' · ';
        const meta = make('p', 'meta', about);
        when.dataset.at = String(w.at);
        meta.append(when);
        box.append(make('h2', '', w.title), meta);
        if (w.late) {
            const time = new Intl.DateTimeFormat(tr.lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(w.late.at);
            box.append(make('p', 'task-late', tr('taskLate', time)));
        }
        box.append(make('div', 'task-proposal'));
        const marks = { list: [], old: w.lastSpots ?? [], lit: -1, frames: new Map(), seen: new Set(), add(s) { if (marks.list.length < 8)
                marks.list.push(s); changed(marks); } };
        const say = make('output', 'say'), spots = make('div', 'spots'), lines = new Map();
        const variants = w.variants ?? [], options = [];
        const sources = [...(w.before?.audio ? [{ name: 'Before', label: tr('before'), shot: w.before }] : []),
            ...(w.after?.audio ? [{ name: 'After', label: tr('after'), shot: w.after }] : []), ...variants.filter(v => v.shot.audio)];
        const labels = new Map();
        const sound = sources.length ? player(sources, undefined, (t, name) => {
            if (marks.list.length >= 8) {
                set(say, tr('maxMarks'));
                return;
            }
            const m = { x: 0, y: 0, w: 0, h: 0, t, words: '' };
            if (sources.length > 1)
                labels.set(m, name);
            marks.add(m);
        }) : undefined;
        const all = [...(w.before && !w.before.video && !w.before.audio ? [{ name: tr('before'), src: w.before.src }] : []),
            ...(w.after && !w.after.video && !w.after.audio ? [{ name: tr('after'), src: w.after.src, marks }] : []),
            ...variants.filter(v => !v.shot.audio && !v.shot.video).map(v => ({ name: v.name, src: v.shot.src })),
            ...(w.lastShot ? [{ name: tr('previousMarks'), src: w.lastShot.src }] : [])];
        const before = w.before && !w.before.audio ? shot(tr('before'), w.before, all) : undefined;
        const after = w.after && !w.after.audio ? shot(tr('after'), w.after, all, marks) : undefined;
        if (w.lastWords || w.lastSpots?.length) {
            const said = make('div', '', '', make('p', '', tr('lastAnswer', w.attempt) + (w.lastWords ? '“' + w.lastWords + '”' : '')));
            if (w.lastSpots?.length)
                said.append(make('ol', '', '', ...w.lastSpots.map((m, i) => {
                    const li = make('li', '', '', make('span', 'num', String(i + 1)));
                    if (m.t !== undefined && sound)
                        li.append(button(tr('sec', m.t.toFixed(2)), 'small', () => sound.jump(m.t, m.words)));
                    li.append(make('span', '', (m.point ? m.point + ' — ' : '') + (sound?.display(m.words) ?? m.words) + (m.t === undefined || sound ? '' : ' (' + tr('timeAt', m.t.toFixed(1)) + ')')));
                    const light = (n) => () => { marks.lit = n; changed(marks); };
                    li.onmouseenter = light(i);
                    li.onmouseleave = light(-1);
                    if (m.t !== undefined && after?.media instanceof HTMLVideoElement)
                        li.onclick = () => { const v = after.media; v.pause(); v.currentTime = m.t; };
                    return li;
                })));
            const last = make('div', 'last');
            if (w.lastShot) {
                const img = make('img'), b = button('', 'shot', () => show(all, tr('previousMarks')));
                img.src = w.lastShot.src;
                img.alt = tr('previousMarks');
                b.append(img);
                last.append(b);
            }
            last.append(said);
            box.append(last);
        }
        if (w.note)
            box.append(make('p', 'again', w.note));
        if (w.unseen)
            box.append(make('p', 'unseen', tr('notVisible', w.unseen)));
        const doubts = make('p', 'hint', (w.doubts ?? []).map(warning).join(' · '));
        const doubt = (more) => set(doubts, [...(doubts.textContent ? [doubts.textContent] : []), ...more].join(' · '));
        for (const s of [before, after])
            if (s)
                s.media.onerror = () => doubt([tr('wontOpen', s === before ? tr('before') : tr('after'))]);
        if (w.compare && after?.media instanceof HTMLImageElement && (!before || before.media instanceof HTMLImageElement)) {
            const pair = [before?.media ?? after.media, after.media];
            void Promise.all(pair.map(i => i.decode())).then(() => {
                const [a, b] = pair.map(i => { const c = copy(i, i.naturalWidth, i.naturalHeight, 1600); return c.getContext('2d').getImageData(0, 0, c.width, c.height); });
                doubt(doubtful(compare(a, b)).filter(x => before || x.includes('flat')).map(warning));
            }).catch(() => { });
        }
        marks.seen.add(told);
        marks.seen.add(() => {
            for (const [s, l] of lines)
                if (!marks.list.includes(s)) {
                    l.box.parentElement.remove();
                    lines.delete(s);
                    labels.delete(s);
                }
            marks.list.forEach((s, i) => {
                let l = lines.get(s);
                if (!l) {
                    const label = sound ? tr('timeNote') : w.points?.length ? tr('markNote') : tr('changeHere');
                    lines.set(s, l = phrase(label, w.place, i + 1));
                    if (w.points?.length) {
                        const select = make('select');
                        select.setAttribute('aria-label', tr('whichPoint'));
                        select.append(new Option(tr('general'), ''), ...w.points.map(point => new Option(point, point)));
                        select.onchange = () => {
                            if (select.value)
                                s.point = select.value;
                            else
                                delete s.point;
                            set(say, '');
                        };
                        l.words.before(select);
                    }
                    const source = labels.get(s), prefix = source ? '[' + source + '] ' : '';
                    if (sound && s.t !== undefined) {
                        const stamp = (source ? sound.label(source) + ' · ' : '') + tr('sec', s.t.toFixed(2));
                        l.words.before(button(stamp, 'audio-stamp', () => sound.jump(s.t, prefix)));
                    }
                    l.words.maxLength = 200 - prefix.length;
                    l.words.oninput = () => {
                        const note = l.words.value.trim();
                        s.words = note ? prefix + note : '';
                        set(say, '');
                    };
                    l.words.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) {
                        if (w.points?.length || sound)
                            yes.focus();
                        else
                            void press('return');
                    } };
                    const drop = button(tr('remove'), 'small', () => { marks.list.splice(marks.list.indexOf(s), 1); changed(marks); });
                    l.box.append(drop);
                    spots.append(make('div', '', '', l.box, l.line));
                    if (!zoom.open)
                        l.words.focus();
                }
                set(l.badge, String(i + 1));
            });
            if (marks.list.length === 8)
                set(say, tr('maxMarks'));
        });
        const main = phrase(variants.length ? tr('variantNote') : w.points?.length || sound ? tr('generalNote') : tr('change'), w.place);
        const words = main.words, keep = w.points?.length || variants.length ? undefined : field(tr('keep'));
        const selected = () => options.find(option => option.checked)?.value;
        const summary = make('span', 'hint');
        summary.setAttribute('aria-live', 'polite');
        const points = (w.points ?? []).map(point => pointRow(point, update));
        const decide = () => points.flatMap(p => p.decision() ?? []);
        function update() {
            set(say, '');
            if (variants.length)
                set(yes, selected() ? tr('choose', selected()) : tr('acceptSelected'));
            const choices = decide(), left = points.length - choices.length;
            if (points.length) {
                const accepted = choices.filter(d => d.good).length;
                set(summary, left ? tr(left === 1 ? 'oneLeft' : 'someLeft', left)
                    : tr('pointCount', accepted, choices.length - accepted));
                set(yes, left ? tr('sendDecisions') : accepted === choices.length ? tr('accept') : tr('return'));
            }
        }
        const warn = (message, focus) => { set(say, message); focus.focus(); };
        let busy = false;
        const currentMarks = () => marks.list.map(({ x, y, w, h, t, words, point }) => ({ x, y, w, h, ...(t !== undefined && { t }), words, ...(point && { point }) }));
        async function upload(list) {
            if (!list.length || !after || sound)
                return;
            const blob = await marked(after.media, { ...marks, list });
            if (blob) {
                try {
                    const response = await fetch(location.pathname + '/marked', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
                    const { picture } = await response.json();
                    if (picture)
                        return picture;
                }
                catch { /* The same marks remain editable on the card. */ }
            }
            throw Error(tr('markFailed'));
        }
        const press = async (action) => {
            if (busy || !box.isConnected)
                return;
            if (pendingTasks.has(w.task)) {
                set(say, tr('taskPending'));
                return;
            }
            const text = words.value.trim(), preserve = keep?.value.trim();
            const decisions = decide();
            const missing = points.find(p => !p.decision());
            if (missing)
                return warn(tr('pointMissing', missing.point), missing.yes);
            const sendBack = decisions.length ? decisions.some(d => !d.good) : action === 'return';
            const choice = sendBack ? 'return' : 'accept';
            const variant = !sendBack && variants.length ? selected() : undefined;
            if (variants.length && !sendBack && !variant)
                return warn(tr('chooseVersion'), options[0]);
            const review = variant ? { variant } : decisions.length || preserve ? {
                ...(decisions.length && { decisions }), ...(preserve && { keep: preserve })
            } : undefined;
            const bare = marks.list.findIndex(s => !s.words);
            if (bare >= 0)
                return warn(tr('missingMark', bare + 1), lines.get(marks.list[bare]).words);
            // Keep the text, rectangles and marked copy in sync while signing and uploading.
            const list = currentMarks();
            if (!points.length) {
                if (choice === 'return' && !text && !list.length)
                    return warn(tr(sound ? 'saySound' : w.after ? 'sayImage' : 'sayText'), words);
                if (choice === 'accept' && !variant && !sound && (text || list.length))
                    return warn(tr('wroteChange'), words);
            }
            const phrases = [main, ...lines.values()], always = phrases.flatMap(l => l.rule() ?? []);
            if (choice === 'accept' && always.length)
                return warn(tr('turnOffAlways'), words);
            for (const phrase of phrases) {
                const rule = phrase.rule();
                if (rule && rule.words.length < 3)
                    return warn(tr('taskRuleShort'), phrase.ruleWords);
                if (rule && rule.words.length > 300)
                    return warn(tr('taskLength', 300), phrase.ruleWords);
            }
            const origin = action === 'return' && !points.length ? no : yes;
            const changedElsewhere = () => set($('changed'), tr('cardChanged', w.title));
            const preparing = (e) => { e.preventDefault(); e.returnValue = true; };
            busy = true;
            box.inert = true;
            set(say, tr('preparing'));
            window.addEventListener('beforeunload', preparing);
            try {
                // Keep the draft and marks when the person sets up a key in another window.
                const token = displayed?.waiting.find(item => item.look === w.look)?.token;
                const signature = token ? await sign(token, choice, text, list, review) : undefined;
                const picture = await upload(list);
                const rules = await Promise.all(always.map(async (r) => ({ ...r, signature: await signedRule('rule', r.words, r.place) })));
                window.removeEventListener('beforeunload', preparing);
                if (!box.isConnected)
                    return changedElsewhere();
                const actionName = sendBack ? tr('returnTo', w.from)
                    : variant ? tr('choose', variant) : tr('acceptWork');
                set(say, '');
                const r = await sendAnswer(w.look, w.title, actionName, {
                    do: choice, look: w.look, words: text || undefined, signature, ...(list.length && { marks: list, picture }),
                    ...(review && { review }), ...(rules.length && { always: rules })
                }, [w.task], [main, ...lines.values()].flatMap((f, i) => f.rule() ? [i] : []));
                if (!r) {
                    if (!box.isConnected)
                        return changedElsewhere();
                    box.inert = false;
                    busy = false;
                    set(say, tr('unsent'));
                    origin.focus();
                    return;
                }
                if (!r.ok) {
                    busy = false;
                    box.inert = false;
                    set(say, r.say ?? tr('retryChange'));
                    const short = [...w.title].slice(0, 52).join('');
                    actions.report(tr('outboxTitle', r.say ?? tr('retryChange'), short.length < w.title.length ? short + '…' : short));
                    return;
                }
                const fixes = decisions.filter(d => !d.good).map(d => d.point + (d.words ? ' — ' + d.words : ''));
                const line = make('article', 'done', choice === 'accept' ? tr('acceptedTitle', w.title) + (variant ? ' · ' + variant : '')
                    : tr('returned', w.from, [text, ...fixes, ...list.map((s, i) => (i + 1) + ') ' + s.words)].filter(Boolean).join(' ')) + (always.length && !r.say ? tr('ruleSaved') : ''));
                line.setAttribute('role', 'status');
                const good = decisions.filter(d => d.good).map(d => d.point);
                if (choice === 'return' && (good.length || preserve))
                    line.append(make('p', '', tr('keepList', preserve || good.join(', '))));
                if (r.say)
                    line.append(make('p', '', r.say));
                for (const s of r.suggest ?? [])
                    line.append(offer(s, w.place, line));
                pause(box);
                box.remove();
                $('cards').append(line);
                cards.delete(w.look);
                recover.delete(w.look);
                if (!r.suggest?.length)
                    setTimeout(() => line.remove(), 12000);
            }
            catch (e) {
                box.inert = false;
                busy = false;
                if (!box.isConnected)
                    return changedElsewhere();
                warn(e.message || tr('cantConfirm'), origin);
            }
            finally {
                window.removeEventListener('beforeunload', preparing);
            }
        };
        // The second time somebody asks for the same thing it is probably meant for good. Only a press makes it a rule.
        function offer(s, place, line) {
            const text = field(tr('rule')), where = scope(place), note = make('span', '', tr('similar', s.before));
            text.value = s.words;
            text.maxLength = 300;
            const done = () => { row.remove(); if (!line.querySelector('.rule'))
                setTimeout(() => line.remove(), 4000); };
            const row = make('div', 'rule', '', note, text, where, button(tr('makeRule'), 'small', () => void ruleChange('rule', text.value.trim(), where.value || undefined)
                .then(r => r.ok ? done() : set(note, r.say ?? tr('notSaved')))), button(tr('no'), 'small', done));
            note.style.flexBasis = '100%';
            return row;
        }
        const yes = button(tr('accept'), 'go', () => void press('accept'));
        const no = button(variants.length ? tr('returnAll') : tr('return'), '', () => void press('return'));
        const notes = make('div', 'notes', '', ...(keep ? [keep] : []), main.box, main.line);
        const taskTarget = () => {
            const current = displayed?.waiting.find(item => item.look === w.look) ?? w;
            return { task: w.task, title: w.title, revision: current.revision, look: w.look, token: current.taskToken };
        };
        const later = actions.cardButton(taskTarget, {
            source: () => ({
                words: words.value.trim(),
                shots: [w.before, w.after, ...variants.map(v => v.shot)].filter((s) => !!s),
                kept: [...(w.kept ?? []), keep?.value.trim() || '', ...decide().filter(d => d.good).map(d => d.point)],
            }),
            async collect(accept, rule) {
                if (!box.isConnected || busy)
                    throw Error(tr('pmTaskChanged'));
                const variant = selected();
                if (accept && variants.length && !variant)
                    throw Error(tr('chooseVersion'));
                if (accept && decide().some(d => !d.good))
                    throw Error(tr('needsFix'));
                if (accept && [main, ...lines.values()].some(l => l.rule()))
                    throw Error(tr('turnOffAlways'));
                const decisions = points.flatMap(p => {
                    const chosen = p.decision();
                    if (chosen)
                        return [chosen];
                    const note = p.words.value.trim();
                    return accept ? [{ point: p.point, good: true, ...(note && { words: note }) }] : [];
                });
                const preserve = keep?.value.trim();
                const review = variant ? { variant } : decisions.length || preserve ? {
                    ...(decisions.length && { decisions }), ...(preserve && { keep: preserve })
                } : undefined;
                const list = currentMarks(), bare = list.findIndex(m => !m.words);
                if (bare >= 0 && !rule)
                    throw Error(tr('missingMark', bare + 1));
                const picture = rule ? undefined : await upload(list);
                return { review, ...(list.length && !rule && { marks: list, picture }) };
            }
        });
        const buttons = make('div', 'actions', '', yes, ...(points.length ? [summary] : [no]), actions.single(taskTarget), later);
        words.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) {
            if (points.length || variants.length || sound)
                yes.focus();
            else
                void press('return');
        } };
        words.addEventListener('input', () => set(say, ''));
        keep?.addEventListener('input', () => set(say, ''));
        keep?.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing)
            words.focus(); });
        if (w.kept?.length)
            box.append(make('div', 'kept', '', make('b', '', tr('kept')), ...w.kept.map(t => make('span', '', '✓ ' + t))));
        if (before || after)
            box.append(make('div', 'pair', '', ...[before, after].flatMap(s => s ? [s.f] : [])));
        if (sound)
            box.append(sound.box);
        if (variants.length) {
            const field = make('fieldset', 'versions'), items = make('div', sound ? 'picks' : 'pair');
            field.append(make('legend', '', tr('pickOne')), items);
            for (const v of variants) {
                const radio = make('input');
                radio.type = 'radio';
                radio.name = 'version-' + w.look;
                radio.value = v.name;
                radio.onchange = update;
                options.push(radio);
                const label = make('label', 'variant', '', radio, make('span', '', v.name));
                if (v.shot.audio)
                    items.append(label);
                else {
                    const preview = shot(v.name, v.shot, all);
                    preview.f.querySelector('figcaption').replaceChildren(label);
                    preview.media.onerror = () => doubt([tr('wontOpen', v.name)]);
                    items.append(preview.f);
                }
            }
            box.append(field);
        }
        const review = make('div', 'review');
        if (points.length)
            review.append(make('div', 'points', '', ...points.map(p => p.row)));
        review.append(notes, buttons, say);
        box.append(doubts, spots, review);
        recover.set(w.look, data => {
            // Only a deliberate press on Restore can fill fields. Never overwrite another edit or send it.
            if (busy || words.value || keep?.value || selected() || marks.list.length ||
                points.some(p => p.decision() || p.words.value))
                throw Error();
            const review = data.review;
            if (review?.variant && !options.some(o => o.value === review.variant))
                throw Error();
            if (review?.decisions?.some(d => !points.some(p => p.point === d.point)))
                throw Error();
            if (data.do !== 'derive') {
                words.value = data.words ?? '';
                words.dispatchEvent(new Event('input'));
            }
            if (keep)
                keep.value = review?.keep ?? '';
            for (const option of options)
                option.checked = option.value === review?.variant;
            for (const d of review?.decisions ?? []) {
                const point = points.find(p => p.point === d.point);
                point.words.value = d.words ?? '';
                (d.good ? point.yes : point.no).click();
            }
            for (const mark of data.marks ?? []) {
                const spot = { ...mark };
                const source = sound && sources.find(s => spot.words.startsWith('[' + s.name + '] '));
                if (source)
                    labels.set(spot, source.name);
                marks.add(spot);
                const line = lines.get(spot);
                line.words.value = source ? spot.words.slice(source.name.length + 3) : spot.words;
                line.words.dispatchEvent(new Event('input'));
                const point = line.box.querySelector('select');
                if (point)
                    point.value = spot.point ?? '';
            }
            for (const r of data.always ?? [])
                [main, ...lines.values()][r.at]?.restoreRule(r.words, r.place);
            update();
            set(say, tr('unsent'));
            words.focus();
        });
        update();
        return box;
    }
    const rows = new Map();
    function row(first) {
        let l = first;
        const who = make('div', 'who'), what = button('', 'what tasklink', () => void history.open(l.task)), how = make('div', 'how'), btns = make('div', 'btns');
        const box = make('div', 'row', '', who, what, how, btns);
        const form = make('form'), text = field(tr('writeTo')), say = make('output', 'say');
        form.hidden = true;
        form.append(text, button(tr('send'), 'small', () => form.requestSubmit()), say);
        form.onsubmit = async (e) => {
            e.preventDefault();
            if (!text.value.trim())
                return;
            const r = await post({ do: 'say', task: l.task, words: text.value.trim() });
            set(say, r.ok ? '' : r.say ?? tr('notSent'));
            if (r.ok) {
                text.value = '';
                form.hidden = true;
                write.textContent = tr('sent');
                setTimeout(() => write.textContent = tr('write'), 3000);
            }
        };
        const write = button(tr('write'), 'small', () => { form.hidden = !form.hidden; if (!form.hidden)
            text.focus(); });
        const up = button(tr('toTop'), 'small', () => void post({ do: 'top', task: l.task }));
        btns.append(up, write);
        box.append(form);
        return { box, draw(next) {
                l = next;
                set(who, l.who ?? '—');
                set(what, l.title);
                what.title = l.title;
                set(how, l.says + (l.seen ? tr('heard', ago(l.seen)) : ''));
                how.className = 'how' + (l.state === 'stuck' ? ' stuck' : '');
                up.hidden = l.state !== 'next' || !!l.top;
            } };
    }
    function place(parent, wanted) {
        wanted.forEach((e, i) => { if (parent.children[i] !== e)
            parent.insertBefore(e, parent.children[i] ?? null); });
        while (parent.children.length > wanted.length)
            parent.lastElementChild.remove();
    }
    let sharedDrawn = '', weekDrawn = '', rulesDrawn = '[]';
    let limit = 8, displayed, requestedDrafts = false;
    $('morecards').onclick = () => {
        limit += 8;
        if (displayed)
            draw(displayed);
    };
    function draw(b) {
        displayed = b;
        if (!requestedDrafts) {
            requestedDrafts = true;
            void delivery.readDrafts();
        }
        const visible = b.waiting.filter(w => !delivery.hidden.has(w.task));
        updatePanels(visible.length);
        $('morecards').hidden = limit >= visible.length;
        set($('morecards'), tr('showCount', Math.max(0, visible.length - limit)));
        skew = b.now - Date.now();
        document.title = (visible.length ? '(' + visible.length + ') ' : '') + b.project + ' · Shift';
        set($('project'), b.project);
        const rules = JSON.stringify(b.rules ?? []);
        if (rules !== rulesDrawn) {
            rulesDrawn = rules;
            $('rulesbox').hidden = !b.rules?.length;
            place($('rules'), (b.rules ?? []).map(r => make('div', 'onerule', '', make('div', '', r.text), make('div', 'dim', r.place ? tr('onlyHere', r.place) : tr('everywhere')), button(tr('delete'), 'small', () => void ruleChange('unrule', undefined, undefined, r.id)
                .then(reply => { if (!reply.ok)
                actions.report(reply.say || tr('saveFailed')); })))));
        }
        set($('top'), !visible.length ? tr('noneWaiting')
            : visible.length === 1 ? tr('oneWaiting') : tr('manyWaiting', visible.length));
        $('key').hidden = !b.signed;
        const seen = new Set(b.waiting.map(w => w.look));
        for (const [key, box] of cards)
            if (!seen.has(key)) {
                pause(box);
                box.remove();
                cards.delete(key);
                recover.delete(key);
                delivery.moved(key);
            }
        for (const w of visible.slice(0, limit))
            if (!cards.has(w.look)) {
                const box = card(w);
                cards.set(w.look, box);
                $('cards').append(box);
            }
        for (const w of b.waiting) {
            const box = cards.get(w.look);
            if (!box)
                continue;
            box.hidden = delivery.hidden.has(w.task);
            const pending = pendingTasks.has(w.task);
            if (pending) {
                pause(box);
                for (const video of box.querySelectorAll('video'))
                    video.pause();
            }
            if (pending || box.hasAttribute('data-pending'))
                box.inert = pending;
            box.toggleAttribute('data-pending', pending);
        }
        for (const w of b.waiting) {
            const note = cards.get(w.look)?.querySelector('.task-proposal');
            if (note)
                actions.proposal(note, () => {
                    const fresh = displayed?.waiting.find(c => c.look === w.look) ?? w;
                    return { task: w.task, revision: fresh.revision, look: w.look, title: w.title, token: fresh.taskToken };
                }, w.proposal);
        }
        for (const e of document.querySelectorAll('[data-at]'))
            set(e, tr('submitted', ago(Number(e.dataset.at))));
        const ids = new Set(b.work.map(l => l.task));
        for (const key of rows.keys())
            if (!ids.has(key))
                rows.delete(key);
        place($('work'), b.work.map(l => {
            let r = rows.get(l.task);
            if (!r)
                rows.set(l.task, r = row(l));
            r.draw(l);
            return r.box;
        }));
        set($('more'), b.work.length ? b.more ? tr('queuedMore', b.more) : ''
            : visible.length ? tr('nothingElse') : tr('empty'));
        const shared = JSON.stringify(b.shared) + Math.floor(Date.now() / 60000);
        if (shared !== sharedDrawn) {
            sharedDrawn = shared;
            $('sharedbox').hidden = !b.shared.length;
            place($('shared'), b.shared.map(s => {
                const press = (what) => () => void post({ do: what, name: s.name })
                    .then(r => { if (!r.ok)
                    set($('sharedsay'), r.say ?? ''); });
                const how = make('div', 'how' + (s.mine === 'check' ? ' stuck' : ''), s.next ?? '');
                return make('div', 'row', '', make('div', 'who', s.name.charAt(0).toUpperCase() + s.name.slice(1)), make('div', 'what', s.says + (s.since ? tr('since', new Date(s.since).toLocaleTimeString(tr.lang, { hour: '2-digit', minute: '2-digit' })) : '')), how, make('div', 'btns', '', s.mine === 'held' ? button(tr('giveBack'), 'small', press('free'))
                    : s.mine === 'line' ? button(tr('leaveLine'), 'small', press('free'))
                        : s.mine === 'check' ? button(tr('closed'), 'small', press('checked'))
                            : button(tr('take'), 'small', press('hold'))));
            }));
        }
        const week = JSON.stringify(b.week);
        if (week !== weekDrawn) {
            weekDrawn = week;
            set($('weeksays'), b.week.says);
            $('chart').hidden = !b.week.enough;
            const most = Math.max(1, ...b.week.days.map(d => d.accepted + d.returned));
            $('bars').replaceChildren(...b.week.days.map(d => {
                const total = d.accepted + d.returned, col = make('div', 'd'), size = (n) => n / most * 78 + 'px';
                if (!total)
                    return col;
                col.tabIndex = 0;
                col.append(make('span', 'tip', tr('bar', d.accepted, d.returned)), make('small', '', String(total)));
                for (const [n, css] of [[d.returned, 'r'], [d.accepted, '']])
                    if (n) {
                        const i = make('i', css);
                        i.style.height = size(n);
                        col.append(i);
                    }
                return col;
            }));
            $('days').replaceChildren(...b.week.days.map(d => make('span', '', d.day)));
        }
    }
    let tag = '';
    let lost = 0;
    async function refresh() {
        try {
            const r = await fetch(location.pathname + '/state', { headers: { 'X-Shift-Language': tr.lang, ...(tag && { 'If-None-Match': tag }) }, cache: 'no-store' });
            $('gone').hidden = true;
            lost = 0;
            if (r.status === 304)
                return;
            if (!r.ok)
                throw Error();
            tag = r.headers.get('etag') ?? '';
            draw(await r.json());
        }
        catch {
            // One lost request, such as a change of the network, is no reason to take back prepared answers.
            $('gone').hidden = false;
            if (++lost > 1)
                delivery.offline();
        }
    }
    $('new').onsubmit = async (e) => {
        e.preventDefault();
        const text = $('newtext');
        if (!text.value.trim())
            return;
        const r = await post({ do: 'task', words: text.value.trim() });
        if (r.ok)
            text.value = '';
        set($('newsay'), r.ok ? '' : r.say ?? '');
    };
    const reload = () => { tag = ''; void refresh(); };
    attach($('capture'), reload, normalize);
    receive($('phonebutton'), reload);
    $('jumpnew').onclick = () => {
        $('newbox').scrollIntoView({ block: 'center' });
        $('newtext').focus({ preventScroll: true });
    };
    void refresh();
    setInterval(() => void refresh(), 2000);
}
export function page(nonce) {
    const policy = "default-src 'none'; img-src 'self' data: blob:; media-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-" +
        nonce + "'; connect-src 'self'; base-uri 'none'; form-action 'none'";
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Shift</title><link rel="icon" href="data:,"><style>${css}${panelsCss}${historyCss}${taskCss}${spendingCss}${captureCss}${phoneCss}${listenCss}${outboxCss}</style></head>
<body><div class="wrap"><header><span><b id="project"></b></span><select id="language" aria-label="Language" data-i18n-label="languageName"><option value="en" lang="en" data-i18n="languageEn">English</option><option value="ru" lang="ru" data-i18n="languageRu">Russian</option><option value="de" lang="de" data-i18n="languageDe">German</option></select><button class="small" id="jumpnew" data-i18n="newTask">New task</button><span data-i18n="auto">Updates by itself</span></header>
<div id="gone" class="gone" role="status" hidden data-i18n="offline">Shift is closed. Run the open command again to continue. Nothing you already sent is lost.</div>
<main>
<div id="recovery"></div>
<nav id="navigation" aria-label="Project" data-i18n-label="project">
<button data-tab="waiting" aria-pressed="true" data-i18n="waiting">Waiting for you <span id="waitcount"></span></button>
<button data-tab="now" aria-pressed="false" data-i18n="now">Now <span id="nowcount"></span></button>
<button data-tab="all" aria-pressed="false" data-i18n="all">All tasks <span id="allcount"></span></button>
<button data-tab="history" aria-pressed="false" data-i18n="history">History</button>
<button data-tab="usage" aria-pressed="false" data-i18n="usage">Usage</button>
</nav>
<output id="overviewerror" hidden data-i18n="loadFailed">Could not load the project. Trying again shortly.</output>
<label id="key" class="key" hidden data-i18n="key">This project asks for your signature. Your key file: <input id="keyfile" type="file"></label>
<div data-panel="waiting"><h1 id="top" aria-live="polite" data-i18n="loading">Opening…</h1>
<output id="changed" class="say" role="status"></output><div id="cards"></div><button id="morecards" hidden data-i18n="more">Show more</button></div>
<div data-panel="now" hidden><section><h2 data-i18n="now">Now</h2><div id="agents"></div></section>
<section><div class="head"><h3 data-i18n="work">Work and messages</h3><span class="dim" id="more"></span></div><div id="work"></div></section>
<section id="sharedbox" hidden><div class="head"><h3 data-i18n="shared">Shared</h3><span class="dim" data-i18n="sharedHint">One at a time. If you take it, agents finish what they are doing and then wait for you.</span></div><div id="shared"></div><output class="say" id="sharedsay"></output></section></div>
<section data-panel="all" hidden>
<h2 data-i18n="all">All tasks</h2>
<div class="filter"><input type="search" id="search" aria-label="Search tasks or agents" data-i18n-label="search" placeholder="Search tasks or agents" data-i18n-placeholder="search">
<select id="status" aria-label="Task status" data-i18n-label="status"></select></div>
<div id="totals" class="totals"></div><div id="results"></div>
<details id="oldtasks" hidden><summary id="oldercount"></summary><div id="older"></div></details>
<p id="noresult" class="empty" hidden data-i18n="noResult">No matching tasks.</p></section>
<section data-panel="history" hidden><h2 data-i18n="history">History</h2><div id="history"></div></section>
<div data-panel="usage" hidden><div id="usage" aria-busy="true"></div><section class="sum"><div><h3 data-i18n="week">Last 7 days</h3><p id="weeksays"></p></div>
<div id="chart" hidden><div class="legend"><span data-i18n="accepted">Accepted</span><span class="r" data-i18n="returnedLegend">Sent back</span></div><div id="bars" class="bars"></div><div id="days" class="days"></div></div></section>
</div>
<section id="newbox"><form id="new" class="new"><input id="newtext" type="text" maxlength="500" placeholder="New task in one sentence" data-i18n-placeholder="request" aria-label="New task in one sentence" data-i18n-label="request"><button data-i18n="add">Add task</button><output class="say" id="newsay"></output></form><div id="capture"></div></section>
<section id="rulesbox" hidden><div class="head"><h3 data-i18n="yourRules">Your rules</h3><span class="dim" data-i18n="rulesWhen">Agents read them when they take a task and before they show you the result.</span></div><div id="rules"></div></section>
</main></div>
<div id="outbox" aria-live="polite" aria-relevant="additions"></div>
<dialog id="detail" aria-label="Task details" data-i18n-label="details"></dialog>
<dialog id="zoom" aria-label="Full size" data-i18n-label="fullSize"><div class="bar"><b id="zoomname"></b><span id="zoomhint"></span><button id="zoomflip" type="button" data-i18n="swap">Switch</button><button id="zoomclose" type="button" data-i18n="close">Close</button></div><div class="stage" id="zoomstage"><img id="zoompic" alt=""></div></dialog>
<script nonce="${nonce}">${languageScript()}
${compare.toString()}
${doubtful.toString()}
const player = (${listen.toString()})
;(${browser.toString()})((${outbox.toString()}), (${countdowns.toString()}), (${taskActions.toString()}), (${historyView.toString()}), (${panels.toString()}), (${spending.toString()}), (${capture.toString()}), (${normalizePhoto.toString()}), (${phone.toString()}), player)</script></body></html>`;
}
const safe = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
// One file for a phone. Pictures are inside, there is no script and nothing to press.
export function still(b) {
    const day = new Date(b.now).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
    const shot = (name, s) => '<figure><figcaption>' + safe(name) + '</figcaption>' + (s.audio
        ? '<audio controls preload="none" src="' + safe(s.src) + '"></audio>' : s.video
        ? '<video controls loop muted playsinline src="' + safe(s.src) + '"></video>' : '<img src="' + safe(s.src) + '" alt="' + safe(name) + '">') + '</figure>';
    const card = (w) => '<article><h2>' + safe(w.title) + '</h2><p class="meta">' +
        [w.from, w.place, w.build && 'build ' + w.build].filter(x => !!x).map(x => safe(x)).join(' · ') + '</p>' +
        (w.late ? '<p class="task-late">You closed this task at ' + safe(new Date(w.late.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })) + '. The work arrived later.</p>' : '') +
        (w.lastWords ? '<p class="again">Try ' + w.attempt + '. Last time you said: “' + safe(w.lastWords) + '”</p>' : '') +
        (w.lastSpots?.length ? '<div class="last"><div><p>You marked last time:</p><ol>' + w.lastSpots.map((m, i) => '<li><span class="num">' + (i + 1) + '</span>' + safe((m.point ? m.point + ' — ' : '') + m.words + (m.t === undefined ? '' : ' (' + m.t.toFixed(2) + ' s)')) + '</li>').join('') + '</ol></div></div>' : '') +
        (w.note ? '<p class="again">' + safe(w.note) + '</p>' : '') + (w.unseen ? '<p class="unseen">Not visible in a picture: ' + safe(w.unseen) + '</p>' : '') +
        (w.kept?.length ? '<div class="kept"><b>Accepted earlier</b>' + w.kept.map(t => '<span>✓ ' + safe(t) + '</span>').join('') + '</div>' : '') +
        (w.points?.length ? '<p class="meta">For review: ' + w.points.map(safe).join(' · ') + '</p>' : '') +
        '<div class="pair">' + (w.before ? shot('Before', w.before) : '') + (w.after ? shot('After', w.after) : '') +
        (w.variants ?? []).map(v => shot(v.name, v.shot)).join('') + '</div>' +
        (w.doubts?.length ? '<p class="hint">' + w.doubts.map(safe).join(' · ') + '</p>' : '') + '</article>';
    const line = (l) => '<div class="row"><div class="who">' + safe(l.who ?? '—') + '</div><div class="what">' + safe(l.title) +
        '</div><div class="how' + (l.state === 'stuck' ? ' stuck' : '') + '">' + safe(l.says) + '</div></div>';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(b.project)}</title><style>${css}figure audio{width:100%;max-width:100%}figcaption{overflow-wrap:anywhere}figure img{display:block;width:100%;border-radius:6px}</style></head>
<body><div class="wrap"><header><span><b>${safe(b.project)}</b></span><span>Saved ${safe(day)}. Answer on your computer</span></header>
<main><h1>${b.waiting.length ? b.waiting.length === 1 ? 'One thing to look at' : b.waiting.length + ' things to look at' : 'Nothing waits for you'}</h1>
${b.waiting.map(card).join('\n')}
<section><div class="head"><h3>In work</h3></div>${b.work.map(line).join('')}</section></main></div></body></html>
`;
}
