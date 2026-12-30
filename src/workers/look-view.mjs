// The page a person sees. Everything on it is plain words: no JSON, session ids or internal codes.
// The browser only draws what look-board.mts prepared and posts back what the person pressed.
import { compare, doubtful } from './look-check.mjs';
const css = `
:root{color-scheme:light dark;--page:#e9e9e9;--panel:#fff;--line:#d6d6d6;--ink:#191919;--dim:#5f5f5f;--go:#191919;--goink:#fff;--warn:#8a4b00;--a:#2a78d6;--r:#eb6834;--shade:#cfcfcf}
@media(prefers-color-scheme:dark){:root{--page:#1b1b1b;--panel:#262626;--line:#3b3b3b;--ink:#efefef;--dim:#a8a8a8;--go:#efefef;--goink:#191919;--warn:#f0b467;--a:#3987e5;--r:#d95926;--shade:#111}}
*{box-sizing:border-box}
body{margin:0;overflow-x:clip;background:var(--page);color:var(--ink);font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:1440px;margin:0 auto;padding:18px clamp(14px,3vw,40px) 60px}
header{display:flex;justify-content:space-between;gap:16px;align-items:baseline;flex-wrap:wrap;color:var(--dim);font-size:15px}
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
.row{display:grid;grid-template-columns:minmax(84px,150px) minmax(0,1fr) minmax(0,auto) auto;gap:4px 16px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}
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
dialog{border:0;padding:0;width:100vw;height:100vh;max-width:none;max-height:none;background:#111;color:#efefef}
dialog .stage{height:calc(100vh - 58px)}dialog img{width:100%;height:100%;object-fit:contain;display:block;cursor:pointer}dialog .layer{cursor:pointer}dialog .layer.mark{cursor:crosshair}
dialog .bar{height:58px;display:flex;align-items:center;gap:14px;padding:0 18px}dialog button{color:#efefef;border-color:#555}
dialog .bar b{font-size:19px;min-width:4.2em}dialog .bar span{flex:1;color:#b5b5b5}
.gone{background:var(--warn);color:var(--page);padding:12px 18px;border-radius:10px;margin-bottom:14px;font-weight:600}
[hidden]{display:none!important}
@media(max-width:760px){.row{grid-template-columns:minmax(0,1fr) auto}.row .what{grid-column:1/-1;white-space:normal;order:-1}.row .how{text-align:left;grid-column:1}.row .btns{grid-column:2;grid-row:2/4}.sum{grid-template-columns:1fr}button.go{flex:1}.act button{flex:1}.phrase{order:-1;flex-basis:100%}.phrase input[type=text]{flex-basis:200px}.last{flex-direction:column}}
`;
// Runs in the browser. It must stay self-contained: the function text is copied into the page.
function browser() {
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
            return 'just now';
        if (min < 60)
            return min + ' min ago';
        if (min < 36 * 60)
            return Math.round(min / 60) + ' h ago';
        return Math.round(min / 1440) + ' days ago';
    }
    const set = (e, text) => { if (e.textContent !== text)
        e.textContent = text; };
    async function post(body) {
        try {
            const r = await fetch(location.pathname + '/do', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            const reply = await r.json();
            void refresh();
            return reply;
        }
        catch {
            return { ok: false, say: 'Shift did not answer. Nothing was saved.' };
        }
    }
    // The private key never leaves the browser. Only the signature of this exact answer does.
    async function sign(token, choice, words, marks) {
        const file = $('keyfile').files?.[0];
        if (!file)
            throw Error('Choose your key file at the top first.');
        let raw = new Uint8Array(await file.arrayBuffer());
        if (raw.length !== 48) {
            const body = new TextDecoder().decode(raw).split('\n').filter(l => !l.startsWith('-')).join('').trim();
            if (!/^[A-Za-z0-9+/=\s]{64,200}$/.test(body))
                throw Error('This is not your Shift key file.');
            raw = Uint8Array.from(atob(body.replace(/\s/g, '')), c => c.charCodeAt(0));
        }
        try {
            const key = await crypto.subtle.importKey('pkcs8', raw, { name: 'Ed25519' }, false, ['sign']);
            const bytes = await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(JSON.stringify(marks.length ? [token, choice, words, marks] : [token, choice, words])));
            return btoa(String.fromCharCode(...new Uint8Array(bytes)))
                .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
        }
        catch {
            throw Error('This browser could not sign with that file. Try a current browser or another file.');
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
        e.setAttribute('aria-label', 'Mark a place. Enter adds a box, arrow keys move it, Shift and arrow keys resize it');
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
    const told = () => set($('zoomhint'), (views[at]?.marks ? views[at].marks.list.length ? views[at].marks.list.length + ' marked. Close to write what should change there. ' : 'Drag to mark a place. ' : '') +
        (views.length > 1 ? 'Click the picture to switch' : ''));
    $('zoomflip').onclick = () => view(1);
    $('zoomclose').onclick = () => zoom.close();
    zoom.onkeydown = e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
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
                const mode = (on) => { over.e.classList.toggle('off', !on); v.controls = !on; set(b, on ? 'Back to the video' : 'Mark this frame'); set(tip, on ? 'Drag to mark a place' : ''); };
                const tip = make('span', 'dim'), b = button('Mark this frame', 'small', () => { const on = over.e.classList.contains('off'); if (on)
                    v.pause(); mode(on); });
                v.addEventListener('play', () => mode(false));
                // The frame has to be copied now: later the video stands somewhere else.
                marks.seen.add(() => {
                    for (const m of marks.list)
                        if (m.t !== undefined && !marks.frames.has(m.t) && Math.abs(v.currentTime - m.t) < 0.05)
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
        b.setAttribute('aria-label', name + ', open full size');
        b.append(img);
        const box = make('div', 'stage', '', b);
        if (marks) {
            const over = sheet(img, () => show(all, name));
            over.bind(marks);
            box.append(over.e);
            cap.append(make('span', 'dim', 'Drag on the picture to mark a place'));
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
                g.fillText('at ' + t.toFixed(1) + ' s', 12, top + bar / 2);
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
        s.setAttribute('aria-label', 'Where the rule holds');
        s.append(new Option('everywhere in this project', ''));
        if (place)
            s.append(new Option('only ' + place, place));
        return s;
    }
    function phrase(label, where, number) {
        const words = field(label), text = field('Always like this'), where1 = scope(where);
        text.maxLength = 300;
        let own = false;
        text.oninput = () => { own = true; };
        const line = make('div', 'rule', '', make('span', '', 'Always:'), text, where1), toggle = button('Always', 'small', () => {
            line.hidden = !line.hidden;
            toggle.setAttribute('aria-pressed', String(!line.hidden));
            if (!line.hidden && !own)
                text.value = words.value;
        });
        toggle.title = 'Make a rule of it for all later work';
        toggle.setAttribute('aria-pressed', 'false');
        line.hidden = true;
        toggle.hidden = true;
        words.addEventListener('input', () => { if (!own)
            text.value = words.value; toggle.hidden = !words.value.trim() && line.hidden; });
        const badge = number === undefined ? [] : [make('span', 'num', String(number))];
        const box = make('div', 'phrase', '', ...badge, words, toggle);
        return { box, line, words, badge: badge[0], rule: () => line.hidden || !text.value.trim() ? undefined : { words: text.value.trim(), ...(where1.value && { place: where1.value }) } };
    }
    const cards = new Map();
    function card(w) {
        const box = make('article'), when = make('span');
        const about = [w.from, w.place, w.build && 'build ' + w.build].filter(Boolean).join(' · ') + ' · ';
        const meta = make('p', 'meta', about);
        when.dataset.at = String(w.at);
        meta.append(when);
        box.append(make('h2', '', w.title), meta);
        const marks = { list: [], old: w.lastSpots ?? [], lit: -1, frames: new Map(), seen: new Set(), add(s) { if (marks.list.length < 8)
                marks.list.push(s); changed(marks); } };
        const say = make('output', 'say'), spots = make('div', 'spots'), lines = new Map();
        const all = [...(w.before && !w.before.video ? [{ name: 'Before', src: w.before.src }] : []),
            ...(w.after && !w.after.video ? [{ name: 'After', src: w.after.src, marks }] : []), ...(w.lastShot ? [{ name: 'Your marks last time', src: w.lastShot.src }] : [])];
        const before = w.before && shot('Before', w.before, all), after = w.after && shot('After', w.after, all, marks);
        if (w.lastWords || w.lastSpots?.length) {
            const said = make('div', '', '', make('p', '', 'Try ' + w.attempt + '. Last time you said' + ': ' + (w.lastWords ? '“' + w.lastWords + '”' : '')));
            if (w.lastSpots?.length)
                said.append(make('ol', '', '', ...w.lastSpots.map((m, i) => {
                    const li = make('li', '', '', make('span', 'num', String(i + 1)), make('span', '', m.words + (m.t === undefined ? '' : ' (at ' + m.t.toFixed(1) + ' s)')));
                    const light = (n) => () => { marks.lit = n; changed(marks); };
                    li.onmouseenter = light(i);
                    li.onmouseleave = light(-1);
                    if (m.t !== undefined && after?.media instanceof HTMLVideoElement)
                        li.onclick = () => { const v = after.media; v.pause(); v.currentTime = m.t; };
                    return li;
                })));
            const last = make('div', 'last');
            if (w.lastShot) {
                const img = make('img'), b = button('', 'shot', () => show(all, 'Your marks last time'));
                img.src = w.lastShot.src;
                img.alt = 'Your marks last time';
                b.append(img);
                last.append(b);
            }
            last.append(said);
            box.append(last);
        }
        if (w.note)
            box.append(make('p', 'again', w.note));
        if (w.unseen)
            box.append(make('p', 'unseen', 'Not visible in a picture: ' + w.unseen));
        const doubts = make('p', 'hint', (w.doubts ?? []).join(' · '));
        const doubt = (more) => set(doubts, [...(doubts.textContent ? [doubts.textContent] : []), ...more].join(' · '));
        for (const s of [before, after])
            if (s)
                s.media.onerror = () => doubt([(s === before ? 'Before' : 'After') + ' does not open in this browser']);
        if (w.compare && after?.media instanceof HTMLImageElement && (!before || before.media instanceof HTMLImageElement)) {
            const pair = [before?.media ?? after.media, after.media];
            void Promise.all(pair.map(i => i.decode())).then(() => {
                const [a, b] = pair.map(i => { const c = copy(i, i.naturalWidth, i.naturalHeight, 1600); return c.getContext('2d').getImageData(0, 0, c.width, c.height); });
                doubt(doubtful(compare(a, b)).filter(x => before || x.includes('flat')));
            }).catch(() => { });
        }
        marks.seen.add(told);
        marks.seen.add(() => {
            for (const [s, l] of lines)
                if (!marks.list.includes(s)) {
                    l.box.parentElement.remove();
                    lines.delete(s);
                }
            marks.list.forEach((s, i) => {
                let l = lines.get(s);
                if (!l) {
                    lines.set(s, l = phrase('What should change here?', w.place, i + 1));
                    l.words.maxLength = 200;
                    l.words.oninput = () => { s.words = l.words.value.trim(); set(say, ''); };
                    l.words.onkeydown = e => { if (e.key === 'Enter')
                        void press('return'); };
                    const drop = button('Remove', 'small', () => { marks.list.splice(marks.list.indexOf(s), 1); changed(marks); });
                    l.box.append(drop);
                    spots.append(make('div', '', '', l.box, l.line));
                    if (!zoom.open)
                        l.words.focus();
                }
                set(l.badge, String(i + 1));
            });
            if (marks.list.length === 8)
                set(say, 'Eight marks are the most for one answer.');
        });
        const main = phrase('What should change?', w.place), words = main.words;
        const press = async (choice) => {
            const text = words.value.trim(), list = marks.list;
            if (choice === 'return') {
                const bare = list.findIndex(s => !s.words);
                if (bare >= 0) {
                    set(say, 'Say what should change at ' + (bare + 1) + ', or remove that mark.');
                    lines.get(list[bare])?.words.focus();
                    return;
                }
                if (!text && !list.length) {
                    set(say, 'Say in a few words what should change' + (w.after ? ', or drag on the picture to mark a place.' : '.'));
                    words.focus();
                    return;
                }
            }
            if (choice === 'accept' && (text || list.length)) {
                set(say, 'You ' + (list.length ? 'marked' : 'wrote') + ' what to change. Send it back, or remove ' + (list.length ? 'the marks' : 'the text') + ' to accept.');
                return;
            }
            yes.disabled = no.disabled = true;
            try {
                const signature = w.token ? await sign(w.token, choice, text, list) : undefined;
                let picture;
                if (list.length && after) {
                    const blob = await marked(after.media, marks);
                    if (blob)
                        picture = (await (await fetch(location.pathname + '/marked', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob })).json()).picture;
                }
                const always = choice === 'accept' ? [] : [main, ...lines.values()].flatMap(l => l.rule() ?? []);
                const r = await post({ do: choice, look: w.look, words: text || undefined, signature, ...(list.length && { marks: list, picture }), ...(always.length && { always }) });
                if (!r.ok)
                    throw Error(r.say);
                const line = make('article', 'done', choice === 'accept' ? 'Accepted: ' + w.title
                    : 'Sent back to ' + w.from + ': “' + [text, ...list.map((s, i) => (i + 1) + ') ' + s.words)].filter(Boolean).join(' ') + '”' + (always.length && !r.say ? ' Your rule is saved.' : ''));
                if (r.say)
                    line.append(make('p', '', r.say));
                for (const s of r.suggest ?? [])
                    line.append(offer(s, w.place, line));
                box.replaceWith(line);
                cards.delete(w.look);
                if (!r.suggest?.length)
                    setTimeout(() => line.remove(), 12000);
            }
            catch (e) {
                set(say, e.message || 'Not saved.');
                yes.disabled = no.disabled = false;
            }
        };
        // The second time somebody asks for the same thing it is probably meant for good. Only a press makes it a rule.
        function offer(s, place, line) {
            const text = field('The rule'), where = scope(place), note = make('span', '', 'You said almost the same before: “' + s.before + '”. Always like this?');
            text.value = s.words;
            text.maxLength = 300;
            const done = () => { row.remove(); if (!line.querySelector('.rule'))
                setTimeout(() => line.remove(), 4000); };
            const row = make('div', 'rule', '', note, text, where, button('Make it a rule', 'small', () => void post({ do: 'rule', words: text.value.trim(), ...(where.value && { place: where.value }) })
                .then(r => r.ok ? done() : set(note, r.say ?? 'Not saved.'))), button('No', 'small', done));
            note.style.flexBasis = '100%';
            return row;
        }
        const yes = button('Accept', 'go', () => void press('accept'));
        const no = button('Send back', '', () => void press('return'));
        words.onkeydown = e => { if (e.key === 'Enter')
            void press('return'); };
        words.addEventListener('input', () => set(say, ''));
        main.box.append(no);
        if (before || after)
            box.append(make('div', 'pair', '', ...[before, after].flatMap(s => s ? [s.f] : [])));
        box.append(doubts, spots, make('div', 'act', '', yes, main.box, main.line, say));
        return box;
    }
    const rows = new Map();
    function row(first) {
        let l = first;
        const who = make('div', 'who'), what = make('div', 'what'), how = make('div', 'how'), btns = make('div', 'btns');
        const box = make('div', 'row', '', who, what, how, btns);
        const form = make('form'), text = field('Write to whoever does this task'), say = make('output', 'say');
        form.hidden = true;
        form.append(text, button('Send', 'small', () => form.requestSubmit()), say);
        form.onsubmit = async (e) => {
            e.preventDefault();
            if (!text.value.trim())
                return;
            const r = await post({ do: 'say', task: l.task, words: text.value.trim() });
            set(say, r.ok ? '' : r.say ?? 'Not sent.');
            if (r.ok) {
                text.value = '';
                form.hidden = true;
                write.textContent = 'Sent';
                setTimeout(() => write.textContent = 'Write', 3000);
            }
        };
        const write = button('Write', 'small', () => { form.hidden = !form.hidden; if (!form.hidden)
            text.focus(); });
        const up = button('To the top', 'small', () => void post({ do: 'top', task: l.task }));
        btns.append(up, write);
        box.append(form);
        return { box, draw(next) {
                l = next;
                set(who, l.who ?? '—');
                set(what, l.title);
                what.title = l.title;
                set(how, l.says + (l.seen ? ' · heard ' + ago(l.seen) : ''));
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
    function draw(b) {
        skew = b.now - Date.now();
        document.title = (b.waiting.length ? '(' + b.waiting.length + ') ' : '') + b.project + ' · Shift';
        set($('project'), b.project);
        const rules = JSON.stringify(b.rules ?? []);
        if (rules !== rulesDrawn) {
            rulesDrawn = rules;
            $('rulesbox').hidden = !b.rules?.length;
            place($('rules'), (b.rules ?? []).map(r => make('div', 'onerule', '', make('div', '', r.text), make('div', 'dim', r.place ? 'only ' + r.place : 'everywhere'), button('Delete', 'small', () => void post({ do: 'unrule', id: r.id })))));
        }
        set($('top'), !b.waiting.length ? 'Nothing waits for you'
            : b.waiting.length === 1 ? 'One thing to look at' : b.waiting.length + ' things to look at');
        $('key').hidden = !b.signed;
        const seen = new Set(b.waiting.map(w => w.look));
        for (const [key, box] of cards)
            if (!seen.has(key)) {
                box.remove();
                cards.delete(key);
            }
        for (const w of b.waiting)
            if (!cards.has(w.look)) {
                const box = card(w);
                cards.set(w.look, box);
                $('cards').append(box);
            }
        for (const e of document.querySelectorAll('[data-at]'))
            set(e, 'sent ' + ago(Number(e.dataset.at)));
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
        set($('more'), b.work.length ? b.more ? 'and ' + b.more + ' more tasks later in the queue' : ''
            : b.waiting.length ? 'Nothing else right now' : 'No tasks yet. Write the first one below, or let an agent send you its work.');
        const shared = JSON.stringify(b.shared) + Math.floor(Date.now() / 60000);
        if (shared !== sharedDrawn) {
            sharedDrawn = shared;
            $('sharedbox').hidden = !b.shared.length;
            place($('shared'), b.shared.map(s => {
                const press = (what) => () => void post({ do: what, name: s.name })
                    .then(r => { if (!r.ok)
                    set($('sharedsay'), r.say ?? ''); });
                const how = make('div', 'how' + (s.mine === 'check' ? ' stuck' : ''), s.next ?? '');
                return make('div', 'row', '', make('div', 'who', s.name.charAt(0).toUpperCase() + s.name.slice(1)), make('div', 'what', s.says + (s.since ? ' · since ' + new Date(s.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')), how, make('div', 'btns', '', s.mine === 'held' ? button('Give back', 'small', press('free'))
                    : s.mine === 'line' ? button('Never mind', 'small', press('free'))
                        : s.mine === 'check' ? button('It is closed, take it', 'small', press('checked'))
                            : button('I need it', 'small', press('hold'))));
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
                col.append(make('span', 'tip', d.accepted + ' accepted, ' + d.returned + ' sent back'), make('small', '', String(total)));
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
    async function refresh() {
        try {
            const r = await fetch(location.pathname + '/state', { headers: tag ? { 'If-None-Match': tag } : {}, cache: 'no-store' });
            $('gone').hidden = true;
            if (r.status === 304)
                return;
            if (!r.ok)
                throw Error();
            tag = r.headers.get('etag') ?? '';
            draw(await r.json());
        }
        catch {
            $('gone').hidden = false;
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
    void refresh();
    setInterval(() => void refresh(), 2000);
}
export function page(nonce) {
    const policy = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-" +
        nonce + "'; connect-src 'self'; base-uri 'none'; form-action 'none'";
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Shift</title><link rel="icon" href="data:,"><style>${css}</style></head>
<body><div class="wrap"><header><span><b id="project"></b></span><span>Updates by itself</span></header>
<div id="gone" class="gone" role="status" hidden>Shift is closed. Run the open command again to continue. Nothing you already sent is lost.</div>
<main><h1 id="top" aria-live="polite">Opening…</h1>
<label id="key" class="key" hidden>This project asks for your signature. Your key file: <input id="keyfile" type="file"></label>
<div id="cards"></div>
<section><div class="head"><h3>In work</h3><span class="dim" id="more"></span></div><div id="work"></div>
<form id="new" class="new"><input id="newtext" type="text" maxlength="500" placeholder="New task in one sentence" aria-label="New task in one sentence"><button>Add task</button><output class="say" id="newsay"></output></form></section>
<section id="sharedbox" hidden><div class="head"><h3>Shared</h3><span class="dim">One at a time. If you take it, agents finish what they are doing and then wait for you.</span></div><div id="shared"></div><output class="say" id="sharedsay"></output></section>
<section id="rulesbox" hidden><div class="head"><h3>Your rules</h3><span class="dim">Agents read them when they take a task and before they show you the result.</span></div><div id="rules"></div></section>
<section class="sum"><div><h3>Last 7 days</h3><p id="weeksays"></p></div>
<div id="chart" hidden><div class="legend"><span>Accepted</span><span class="r">Sent back</span></div><div id="bars" class="bars"></div><div id="days" class="days"></div></div></section>
</main></div>
<dialog id="zoom" aria-label="Full size"><div class="bar"><b id="zoomname"></b><span id="zoomhint"></span><button id="zoomflip" type="button">Switch</button><button id="zoomclose" type="button">Close</button></div><div class="stage" id="zoomstage"><img id="zoompic" alt=""></div></dialog>
<script nonce="${nonce}">${compare.toString()}
${doubtful.toString()}
(${browser.toString()})()</script></body></html>`;
}
const safe = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
// One file for a phone. Pictures are inside, there is no script and nothing to press.
export function still(b) {
    const day = new Date(b.now).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
    const shot = (name, s) => '<figure><figcaption>' + name + '</figcaption>' + (s.video
        ? '<video controls loop muted playsinline src="' + safe(s.src) + '"></video>' : '<img src="' + safe(s.src) + '" alt="' + name + '">') + '</figure>';
    const card = (w) => '<article><h2>' + safe(w.title) + '</h2><p class="meta">' +
        [w.from, w.place, w.build && 'build ' + w.build].filter(x => !!x).map(x => safe(x)).join(' · ') + '</p>' +
        (w.lastWords ? '<p class="again">Try ' + w.attempt + '. Last time you said: “' + safe(w.lastWords) + '”</p>' : '') +
        (w.lastSpots?.length ? '<div class="last"><div><p>You marked last time:</p><ol>' + w.lastSpots.map((m, i) => '<li><span class="num">' + (i + 1) + '</span>' + safe(m.words) + '</li>').join('') + '</ol></div></div>' : '') +
        (w.note ? '<p class="again">' + safe(w.note) + '</p>' : '') + (w.unseen ? '<p class="unseen">Not visible in a picture: ' + safe(w.unseen) + '</p>' : '') +
        '<div class="pair">' + (w.before ? shot('Before', w.before) : '') + (w.after ? shot('After', w.after) : '') + '</div>' +
        (w.doubts?.length ? '<p class="hint">' + w.doubts.map(safe).join(' · ') + '</p>' : '') + '</article>';
    const line = (l) => '<div class="row"><div class="who">' + safe(l.who ?? '—') + '</div><div class="what">' + safe(l.title) +
        '</div><div class="how' + (l.state === 'stuck' ? ' stuck' : '') + '">' + safe(l.says) + '</div></div>';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(b.project)}</title><style>${css}figure img{display:block;width:100%;border-radius:6px}</style></head>
<body><div class="wrap"><header><span><b>${safe(b.project)}</b></span><span>Saved ${safe(day)}. Answer on your computer</span></header>
<main><h1>${b.waiting.length ? b.waiting.length === 1 ? 'One thing to look at' : b.waiting.length + ' things to look at' : 'Nothing waits for you'}</h1>
${b.waiting.map(card).join('\n')}
<section><div class="head"><h3>In work</h3></div>${b.work.map(line).join('')}</section></main></div></body></html>
`;
}
