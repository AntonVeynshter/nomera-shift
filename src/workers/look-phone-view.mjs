import { randomBytes } from 'node:crypto';
import { normalizePhoto } from './look-capture.mjs';
import { languageScript } from './look-language.mjs';
// The phone receives only this static form. Read the one-use key before rendering anything.
function sender(prepare) {
    let key = location.hash.slice(1);
    try {
        history.replaceState(null, '', location.pathname);
    }
    catch {
        key = '';
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(key))
        key = '';
    document.addEventListener('DOMContentLoaded', () => {
        const get = (id) => document.getElementById(id);
        const form = get('send-photo'), photo = get('photo'), camera = get('camera');
        const choose = get('choose'), take = get('take'), send = get('send');
        const preview = get('preview'), status = get('status'), note = get('note');
        let clean, busy = false;
        function state() {
            choose.disabled = take.disabled = busy;
            note.readOnly = busy;
            send.disabled = busy || !clean || !note.value.trim();
        }
        function clear() {
            clean = undefined;
            const canvas = preview.querySelector('canvas');
            if (canvas)
                canvas.width = canvas.height = 0;
            preview.replaceChildren();
        }
        function say(key) {
            status.dataset.i18n = key;
            status.textContent = tr(key);
        }
        function finish(heading, text) {
            key = note.value = photo.value = camera.value = '';
            clear();
            form.hidden = true;
            get('info').hidden = true;
            get('heading').dataset.i18n = heading;
            get('heading').textContent = tr(heading);
            say(text);
            status.focus();
        }
        if (!key) {
            finish('phCodeNeeded', 'phRescan');
            return;
        }
        async function select(input) {
            const file = input.files?.[0];
            if (!file || busy || !key)
                return;
            input.value = '';
            busy = true;
            clear();
            state();
            say('phPhotoLoading');
            try {
                const image = await prepare(file);
                clean = image.clean;
                image.canvas.setAttribute('role', 'img');
                image.canvas.dataset.i18nLabel = 'phPreview';
                image.canvas.setAttribute('aria-label', tr('phPreview'));
                preview.append(image.canvas);
                say(image.resized ? 'phPhotoReduced' : 'phCheck');
            }
            catch (error) {
                const code = error instanceof Error && 'photoError' in error ? error.photoError : undefined;
                say(code === 'phType' || code === 'phHeic' ? code : 'phRead');
            }
            busy = false;
            state();
        }
        choose.onclick = () => photo.click();
        take.onclick = () => camera.click();
        photo.onchange = () => void select(photo);
        camera.onchange = () => void select(camera);
        note.oninput = state;
        form.onsubmit = async (e) => {
            e.preventDefault();
            const words = note.value.trim().replace(/\s+/g, ' ');
            if (!clean || busy || !key || !words || words.length > 500)
                return;
            busy = true;
            state();
            say('phSending');
            try {
                const reply = await fetch('/send', {
                    method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
                    headers: { Authorization: 'Bearer ' + key, 'X-Shift-Words': encodeURIComponent(words), 'Content-Type': clean.type },
                    body: clean, signal: AbortSignal.timeout(30000)
                });
                if (reply.status === 204)
                    return finish('phSent', 'phConfirmed');
                if ([401, 403, 404, 409, 410].includes(reply.status))
                    return finish('phClosed', 'phClosedHelp');
                say('phRejected');
            }
            catch {
                say('phNoReply');
            }
            busy = false;
            state();
        };
        state();
    }, { once: true });
}
export function phonePage() {
    const nonce = randomBytes(18).toString('base64');
    const policy = "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce +
        "'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'";
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<script nonce="${nonce}">(${sender.toString()})((${normalizePhoto.toString()}))</script>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title data-i18n="phTitle">Send a photo</title><link rel="icon" href="data:,">
<style nonce="${nonce}">
:root{color-scheme:light dark;--page:#e9e9e9;--panel:#fff;--line:#c9c9c9;--ink:#191919;--dim:#595959;--focus:#2a78d6}
@media(prefers-color-scheme:dark){:root{--page:#1b1b1b;--panel:#262626;--line:#555;--ink:#efefef;--dim:#b8b8b8;--focus:#5194ed}}
*{box-sizing:border-box}
body{margin:0;padding:clamp(12px,4vw,32px);font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--page);color:var(--ink)}
main{max-width:510px;margin:auto;background:var(--panel);border-radius:14px;padding:clamp(16px,5vw,26px);overflow-wrap:anywhere}
h1{font-size:26px;font-weight:650;letter-spacing:-.02em;line-height:1.2;margin:0 0 12px}
p{margin:8px 0}
#info,details{color:var(--dim);font-size:15px}
.picks{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:18px 0 12px}
button,textarea{width:100%;font:inherit;background:transparent;color:inherit;border:1px solid var(--line);border-radius:9px;padding:11px 8px;min-height:48px}
button,label,summary{font-weight:600}
#language{display:block;width:auto;max-width:100%;margin:0 0 14px auto;min-height:44px;background:var(--panel);color:inherit;border:1px solid var(--line);border-radius:8px;font:inherit;padding:5px 10px}
button,summary{cursor:pointer}
#send{background:var(--ink);border-color:var(--ink);color:var(--panel)}
button:disabled{opacity:.5;cursor:default}
textarea{display:block;resize:vertical;margin:6px 0 12px;padding:10px 12px}
canvas{display:block;max-width:100%;max-height:34dvh;width:auto;height:auto;border-radius:6px;margin:0 auto 12px}
#status{display:block;margin:10px 0}
#status:empty{display:none}
summary{padding:10px 0}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
</style></head>
<body><main>
<select id="language" aria-label="Language" data-i18n-label="languageName">
<option value="en" data-i18n="languageEn">English</option>
<option value="ru" data-i18n="languageRu">Russian</option>
<option value="de" data-i18n="languageDe">Deutsch</option>
</select>
<h1 id="heading" data-i18n="phTitle">Send a photo</h1>
<p id="info" data-i18n="phInfo">One photo and one note. Use trusted home Wi-Fi. This connection is unencrypted.</p>
<output id="status" tabindex="-1"></output>
<form id="send-photo" autocomplete="off">
<input type="file" id="photo" accept="image/png,image/jpeg,image/heic,image/heif,.heic,.heif" hidden>
<input type="file" id="camera" accept="image/*" capture="environment" hidden>
<div class="picks"><button type="button" id="take" data-i18n="phTake">Take photo</button><button type="button" id="choose" data-i18n="phPickOne">Choose photo</button></div>
<div id="preview"></div>
<label for="note" data-i18n="phNote">What should change?</label>
<textarea id="note" rows="2" maxlength="500" required></textarea>
<button type="submit" id="send" disabled data-i18n="phSend">Send photo</button>
<details><summary data-i18n="phWhich">Which pictures can I use?</summary>
<p data-i18n="phFormat">Choose JPEG or PNG. This page rotates photos automatically and reduces large pictures before sending. If your browser cannot open HEIC, export the photo as JPEG first.</p>
<p data-i18n="phExpiry">The code expires after ten minutes or one successful send. Keep this page open until you see confirmation.</p></details>
</form></main>
<script nonce="${nonce}">${languageScript(true)}</script>
</body></html>`;
}
export const phoneCss = `
#phonebutton{display:inline-flex}
#phonein{border-radius:16px;background:var(--panel);color:var(--ink);width:min(450px,94vw);height:fit-content;max-height:94dvh;overflow:auto;padding:clamp(16px,4vw,25px);overflow-wrap:anywhere;overscroll-behavior:contain}
#phonein::backdrop{background:rgba(0,0,0,.54)}
#phonein p{margin:10px 0}
#phonein button{color:inherit;border-color:var(--line);min-height:44px;white-space:normal;overflow-wrap:anywhere}
#phonein button:hover{border-color:var(--dim)}
#phonein button.go{background:var(--go);color:var(--goink);border-color:var(--go)}
#phonein .phone-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:16px}
#phonein .phone-actions button{flex:1 1 auto;padding:10px 14px}
#phonein .phone-warning{color:var(--warn)}
#phone-code{display:block;max-width:100%;height:auto;margin:14px auto 8px;image-rendering:pixelated;background:#fff}
#phonein [role=timer]{font-weight:620;font-variant-numeric:tabular-nums;text-align:center}
#phonein summary{font-weight:580;cursor:pointer;padding:9px 0}
#phone-address{width:100%;margin-bottom:8px}
#phonein output{display:block;margin:10px 0}
#phonein output:empty{display:none}
@media(max-width:600px){#phonebutton{flex:1 1 32%;min-width:0}#phonebutton button{width:100%}}
`;
// A warning precedes every start. Merely loading the review page opens no receiving address.
export function phone(host, refresh) {
    const route = location.pathname + '/phone';
    const el = (tag, id = '', text = '') => {
        const node = document.createElement(tag);
        if (id)
            node.id = id;
        node.textContent = text;
        return node;
    };
    function button(id, label) {
        const b = el('button', id, label);
        b.type = 'button';
        return b;
    }
    const trigger = button('phone-open', tr('phReceive'));
    host.append(trigger);
    const dialog = el('dialog', 'phonein'), title = el('h2', 'phone-title', tr('phReceive'));
    dialog.setAttribute('aria-labelledby', title.id);
    const warning = el('p', '', tr('phWarning'));
    warning.className = 'phone-warning';
    const help = el('p', '', tr('phHelp'));
    const session = el('div'), label = el('p', '', tr('phScan'));
    const code = el('canvas', 'phone-code'), clock = el('p');
    clock.setAttribute('role', 'timer');
    code.setAttribute('role', 'img');
    code.setAttribute('aria-label', tr('phScanOne'));
    const manual = el('details'), address = el('input', 'phone-address'), copy = button('phone-copy', tr('phCopy'));
    address.type = 'text';
    address.readOnly = true;
    address.autocomplete = 'off';
    address.spellcheck = false;
    address.setAttribute('aria-label', tr('phPrivate'));
    manual.append(el('summary', '', tr('phReveal')), address, copy);
    session.append(label, code, clock, manual);
    const actions = el('div'), message = el('output'), start = button('phone-start', tr('phStart')), stop = button('phone-stop', tr('phCancel'));
    start.className = 'go';
    actions.className = 'phone-actions';
    actions.append(start, stop);
    dialog.append(title, warning, help, session, message, actions);
    document.body.append(dialog);
    let link, timer, version = 0, unconfirmed = false;
    async function post(action, id) {
        try {
            const result = await fetch(route, {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shift-Language': tr.lang }, body: JSON.stringify({ action, id }),
                signal: AbortSignal.timeout(7000), redirect: 'error', cache: 'no-store'
            });
            if (result.ok)
                return await result.json();
        }
        catch { /* Leave the status unconfirmed. */ }
        return { ok: false };
    }
    function forget() {
        version++;
        link = undefined;
        unconfirmed = false;
        window.clearInterval(timer);
        manual.open = false;
        address.value = '';
        code.width = code.height = 0;
        session.hidden = true;
        help.hidden = warning.hidden = false;
        start.disabled = start.hidden = stop.disabled = false;
        stop.textContent = tr('phClose');
    }
    function draw(rows) {
        const n = rows.length, size = Math.max(1, Math.floor(288 / (n + 8)));
        code.width = code.height = size * (n + 8);
        const context = code.getContext('2d');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, code.width, code.height);
        context.fillStyle = '#000';
        rows.forEach((row, y) => row.forEach((black, x) => {
            if (black)
                context.fillRect((x + 4) * size, (y + 4) * size, size, size);
        }));
    }
    function ended(text) {
        forget();
        message.textContent = text;
        stop.focus();
        refresh();
    }
    function watch(current) {
        let next = Date.now() + 8000, touching = false;
        async function tick() {
            if (link !== current)
                return;
            const now = Date.now(), seconds = Math.max(0, Math.ceil((current.until - now) / 1000));
            clock.textContent = tr('phTime', Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'));
            if (touching || (seconds && now < next))
                return;
            touching = true;
            next = now + 8000;
            const result = await post('touch', current.id);
            touching = false;
            if (link !== current || stop.disabled)
                return;
            if (result.ok && result.received)
                ended(tr('phReceived'));
            else if (!seconds || (result.ok && !result.active))
                ended(tr('phEnded'));
            else if (!result.ok)
                message.textContent = result.say || tr('phWaiting');
            else
                message.textContent = '';
        }
        timer = window.setInterval(() => void tick(), 1000);
        void tick();
    }
    trigger.onclick = () => {
        if (dialog.open)
            return;
        forget();
        stop.textContent = tr('phCancel');
        message.textContent = '';
        dialog.showModal();
    };
    start.onclick = async () => {
        if (link || start.disabled)
            return;
        const turn = ++version;
        start.disabled = true;
        message.textContent = tr('phOpening');
        const result = await post('start');
        if (turn !== version || !dialog.open) {
            if (result.ok)
                void post('stop', result.id);
            return;
        }
        if (!result.ok) {
            message.textContent = result.say || tr('phOpenFailed');
            start.disabled = false;
            return;
        }
        link = { id: result.id, url: result.url, until: result.until };
        start.hidden = warning.hidden = help.hidden = true;
        stop.textContent = tr('phStop');
        session.hidden = false;
        message.textContent = '';
        draw(result.modules);
        watch(link);
        stop.focus();
    };
    manual.ontoggle = () => { address.value = manual.open && link ? link.url : ''; };
    address.onfocus = () => address.select();
    copy.onclick = async () => {
        const current = link;
        if (!current)
            return;
        try {
            await navigator.clipboard.writeText(current.url);
            if (link === current)
                message.textContent = tr('phCopied');
        }
        catch {
            if (link !== current)
                return;
            address.focus();
            address.select();
            message.textContent = tr('phManualCopy');
        }
    };
    stop.onclick = async () => {
        if (stop.disabled)
            return;
        const current = link;
        if (current && unconfirmed)
            closeInBackground(current.id);
        else if (current) {
            stop.disabled = true;
            window.clearInterval(timer);
            session.hidden = true;
            message.textContent = tr('phClosing');
            const result = await post('stop', current.id);
            if (link !== current)
                return;
            if (!result.ok) {
                message.textContent = tr('phUnconfirmed');
                unconfirmed = true;
                stop.disabled = false;
                stop.textContent = tr('phClose');
                stop.focus();
                return;
            }
        }
        forget();
        dialog.close();
        if (current)
            refresh();
    };
    dialog.oncancel = e => { e.preventDefault(); stop.click(); };
    function closeInBackground(id) {
        const body = new Blob([JSON.stringify({ action: 'stop', id })], { type: 'application/json' });
        if (!navigator.sendBeacon?.(route, body))
            void fetch(route, { method: 'POST', body, keepalive: true }).catch(() => undefined);
    }
    window.addEventListener('pagehide', () => {
        const id = link?.id;
        forget();
        if (dialog.open)
            dialog.close();
        if (id)
            closeInBackground(id);
    });
}
