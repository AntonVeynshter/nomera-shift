// Decode and rotate on this device. Redrawing drops the file name and photo metadata.
// This function is also embedded on its own in the phone page.
export async function normalizePhoto(file) {
    const maxBytes = 12 * 1024 * 1024;
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const png = head[0] === 137 && head[1] === 80 && head[2] === 78 && head[3] === 71;
    const jpeg = head[0] === 255 && head[1] === 216 && head[2] === 255;
    const heic = !png && !jpeg && (/^image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name ?? '') ||
        /^ftyp(?:hei[cfmsx]|hev[cs]|mif1|msf1)/.test(String.fromCharCode(...head.slice(4))));
    // This helper can also run outside the page, where no translator has been installed.
    function problem(key, english) {
        return Object.assign(Error(typeof tr === 'function' ? tr(key) : english), { photoError: key });
    }
    if (!png && !jpeg && !heic)
        throw problem('phType', 'Choose a PNG or JPEG picture.');
    const fail = heic ? problem('phHeic', 'This browser cannot open this HEIC photo. Export it as JPEG or PNG and try again.')
        : problem('phRead', 'This picture could not be opened. Try a different PNG or JPEG.');
    async function decode() {
        try {
            return await createImageBitmap(file, { imageOrientation: 'from-image' });
        }
        catch {
            // Some browsers support phone photos only through their normal image viewer.
            const reader = new FileReader();
            const src = await new Promise((resolve, reject) => {
                reader.onload = () => resolve(String(reader.result));
                reader.onerror = reader.onabort = () => reject(fail);
                reader.readAsDataURL(file.slice(0, file.size, png ? 'image/png' : jpeg ? 'image/jpeg' : 'image/heic'));
            });
            const img = new Image();
            img.src = src;
            await img.decode();
            return img;
        }
    }
    const image = await decode().catch(() => { throw fail; });
    const canvas = document.createElement('canvas');
    try {
        const w = image.width, h = image.height;
        if (!w || !h)
            throw fail;
        let scale = Math.min(1, 4096 / Math.max(w, h), Math.sqrt(12_000_000 / (w * h)));
        for (;;) {
            canvas.width = Math.max(1, Math.round(w * scale));
            canvas.height = Math.max(1, Math.round(h * scale));
            const context = canvas.getContext('2d');
            if (!context)
                throw fail;
            context.imageSmoothingQuality = 'high';
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            const clean = await new Promise(resolve => canvas.toBlob(resolve, png ? 'image/png' : 'image/jpeg', 0.94));
            if (clean && clean.size && clean.size <= maxBytes)
                return { canvas, clean, resized: scale < 1 };
            if (!clean || !clean.size || Math.max(canvas.width, canvas.height) < 64)
                throw fail;
            scale *= Math.min(0.9, Math.sqrt(maxBytes / clean.size) * 0.94);
        }
    }
    finally {
        if ('close' in image)
            image.close();
        else
            image.removeAttribute('src');
    }
}
export const captureCss = `
#capture{margin-top:16px;overflow-wrap:anywhere;scroll-margin-block:14px}
#capture button{white-space:normal;overflow-wrap:anywhere;min-height:44px}
#capture .cap-pick,#capture .cap-tools,#capture .cap-title,#capture .cap-note{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#capture .cap-pick{border:1px dashed var(--line);border-radius:10px;padding:12px;gap:10px}
#capture .cap-pick .dim{font-size:15px;flex:1 1 270px}
#capture.dragging .cap-pick{border-color:var(--a);background:var(--page)}
#phonebutton:empty{display:none}
#capture .cap-title{margin:14px 0 8px}
#capture .cap-title strong{flex:1 1 140px}
#capture .cap-tools{margin:8px 0}
#capture .cap-tools button,#capture .cap-title button{font-size:15px;padding:8px 12px}
#capture .cap-tools .dim{font-size:14px;flex:1 1 300px}
#capture .cap-stage{display:block;position:relative;margin:0 auto;border:0;border-radius:4px;padding:0;min-height:0;max-width:100%;touch-action:none;cursor:crosshair;background:var(--shade);user-select:none;line-height:0}
#capture .cap-stage canvas{display:block;width:100%;height:auto}
#capture .cap-stage:disabled{opacity:1;cursor:default}
#capture .cap-outline{display:block;position:absolute;pointer-events:none;border:3px solid white;box-shadow:0 0 0 2px #111,inset 0 0 0 1px #111}
#capture .cap-note{margin-top:12px}
#capture .cap-note input{flex:1 1 270px;min-width:0}
#capture output{display:block;margin-top:8px}
#capture output:empty{display:none}
#capture .cap-warning{color:var(--warn)}
@media(max-width:600px){
  #capture .cap-pick button,#capture .cap-tools button{flex:1 1 25%;padding-inline:7px}
  #capture .cap-title strong{flex-basis:100%}
  #capture .cap-title button{flex:1}
}
`;
// A single decoded picture at a time, even when the person adds a whole folder of screenshots.
export function capture(host, refresh, prepare = normalizePhoto) {
    const el = (tag, name = '', text = '') => {
        const node = document.createElement(tag);
        node.className = name;
        node.textContent = text;
        return node;
    };
    function button(label, action) {
        const node = el('button', '', label);
        node.type = 'button';
        node.onclick = action;
        return node;
    }
    const input = el('input'), bar = el('div', 'cap-pick'), phone = el('span');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/heic,image/heif,.heic,.heif';
    input.multiple = true;
    input.hidden = true;
    phone.id = 'phonebutton';
    const choose = button(tr('phChoose'), () => input.click());
    bar.append(input, choose, phone, el('span', 'dim', tr('phDrop')));
    const capacity = el('output', 'cap-warning'), progress = el('output', 'dim'), message = el('output', 'cap-warning');
    message.setAttribute('role', 'alert');
    const panel = el('div'), title = el('div', 'cap-title'), position = el('strong');
    const skip = button(tr('phSkip'), () => advance(false));
    const remove = button(tr('phClear'), () => confirmClear(true));
    const cancel = button(tr('phCancel'), () => confirmClear(false));
    const clearAll = button(tr('phDiscard'), () => {
        skipped += queue.length;
        queue.length = 0;
        void show();
    });
    title.append(position, skip, remove, clearAll, cancel);
    const editor = el('div'), tools = el('div', 'cap-tools'), stage = el('button', 'cap-stage'), outline = el('span', 'cap-outline');
    const oval = button(tr('phCircle'), () => shape(true)), box = button(tr('phRect'), () => shape(false));
    const erase = button(tr('phErase'), () => { mark(); stage.focus(); });
    const help = el('span', 'dim', tr('phMarkHelp'));
    help.id = 'cap-help';
    tools.append(oval, box, erase, help);
    stage.type = 'button';
    stage.setAttribute('aria-describedby', help.id);
    const form = el('form', 'cap-note'), words = el('input'), add = el('button', 'go');
    words.type = 'text';
    words.maxLength = 500;
    words.placeholder = tr('phChange');
    words.setAttribute('aria-label', words.placeholder);
    add.type = 'submit';
    form.append(words, add);
    editor.append(tools, stage, form);
    panel.append(title, editor);
    panel.hidden = true;
    host.append(bar, capacity, progress, panel, message);
    const queue = [];
    let sent = 0, skipped = 0, busy = false, confirming = false;
    let photo, area, circle = true;
    let pending;
    let drag;
    function state() {
        const locked = busy || !!pending || confirming;
        choose.disabled = queue.length >= 100;
        panel.hidden = !queue.length;
        editor.hidden = !photo;
        position.textContent = tr('phPosition', String(sent + skipped + 1), String(sent + skipped + queue.length));
        skip.hidden = confirming;
        remove.hidden = confirming || queue.length < 2;
        skip.disabled = remove.disabled = busy;
        cancel.hidden = clearAll.hidden = !confirming;
        stage.disabled = oval.disabled = box.disabled = locked;
        erase.disabled = locked || !area;
        words.readOnly = locked;
        add.disabled = busy || confirming;
        add.textContent = busy ? tr('phSaving') : pending ? tr('phRetry') : queue.length > 1 ? tr('phNext') : tr('phAdd');
    }
    function confirmClear(value) {
        confirming = value;
        state();
        if (value)
            cancel.focus();
        else
            (photo ? words : skip).focus();
    }
    function advance(saved) {
        if (!queue.length || busy)
            return;
        if (saved)
            sent++;
        else
            skipped++;
        queue.shift();
        void show();
    }
    async function show() {
        if (photo)
            photo.canvas.width = photo.canvas.height = 0;
        photo = pending = drag = area = undefined;
        confirming = false;
        words.value = '';
        stage.replaceChildren();
        message.textContent = '';
        const result = [
            sent && (sent === 1 ? tr('phAddedOne') : tr('phAddedMany', String(sent))),
            skipped && (skipped === 1 ? tr('phSkippedOne') : tr('phSkippedMany', String(skipped)))
        ].filter(Boolean).join(' ');
        const file = queue[0];
        busy = !!file;
        state();
        if (!file) {
            progress.textContent = result;
            choose.focus();
            return;
        }
        progress.textContent = tr('phLoading');
        try {
            photo = await prepare(file);
            stage.replaceChildren(photo.canvas, outline);
            stage.style.width = 'min(100%, ' + (48 * photo.canvas.width / photo.canvas.height) + 'dvh)';
            shape(circle);
            progress.textContent = [result, photo.resized ? tr('phReduced') : ''].filter(Boolean).join(' ');
        }
        catch (error) {
            photo = undefined;
            progress.textContent = result;
            message.textContent = error instanceof Error && 'photoError' in error ? error.message : tr('phRead');
        }
        busy = false;
        state();
        const focus = photo ? words : skip;
        focus.focus({ preventScroll: true });
        panel.scrollIntoView({ block: 'center' });
    }
    function enqueue(files) {
        if (!files?.length)
            return;
        const empty = queue.length === 0, accepted = Math.min(100 - queue.length, files.length);
        if (empty)
            sent = skipped = 0;
        for (let i = 0; i < accepted; i++)
            queue.push(files[i]);
        const left = files.length - accepted;
        capacity.textContent = left ? tr('phOver', String(left)) : '';
        if (empty)
            void show();
        else
            state();
    }
    input.onchange = () => { enqueue(input.files); input.value = ''; };
    document.addEventListener('paste', e => {
        const target = e.target;
        if (e.defaultPrevented || document.querySelector('dialog[open]') ||
            target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, [role=textbox]')) &&
                (target.id !== 'newtext' || !!e.clipboardData?.getData('text/plain')))
            return;
        const files = e.clipboardData?.files;
        if (!files?.length)
            return;
        e.preventDefault();
        enqueue(files);
    });
    document.addEventListener('dragover', e => {
        if (!e.dataTransfer?.types.includes('Files'))
            return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        host.classList.add('dragging');
    });
    document.addEventListener('dragleave', e => { if (!e.relatedTarget)
        host.classList.remove('dragging'); });
    document.addEventListener('drop', e => {
        host.classList.remove('dragging');
        if (!e.dataTransfer?.files.length)
            return;
        e.preventDefault();
        if (!document.querySelector('dialog[open]'))
            enqueue(e.dataTransfer.files);
    });
    const clamp = (n, max = 1) => Math.max(0, Math.min(n, max));
    function rect(x, y, w, h) {
        const round = (n) => Math.round(n * 10000) / 10000;
        w = Math.max(0.01, clamp(round(w)));
        h = Math.max(0.01, clamp(round(h)));
        return { x: clamp(round(x), 1 - w), y: clamp(round(y), 1 - h), w, h };
    }
    function centered(x = 0.5, y = 0.5) {
        const side = Math.min(90, stage.clientWidth / 3, stage.clientHeight / 3);
        const w = side / Math.max(1, stage.clientWidth), h = side / Math.max(1, stage.clientHeight);
        return rect(x - w / 2, y - h / 2, w, h);
    }
    function shape(ovalShape) {
        circle = ovalShape;
        oval.setAttribute('aria-pressed', String(circle));
        box.setAttribute('aria-pressed', String(!circle));
        outline.style.borderRadius = circle ? '50%' : '0';
        mark(area);
    }
    function mark(a) {
        area = a;
        erase.disabled = !a;
        outline.hidden = !a;
        const pct = (n) => Math.round(n * 10000) / 100 + '%';
        if (a)
            Object.assign(outline.style, { left: pct(a.x), top: pct(a.y), width: pct(a.w), height: pct(a.h) });
        stage.setAttribute('aria-label', a ? tr('phArea', pct(a.x), pct(a.y), pct(a.w), pct(a.h))
            : tr('phMark'));
    }
    function locationOnPicture(e) {
        const r = stage.getBoundingClientRect();
        return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
    }
    stage.onpointerdown = e => {
        if (stage.disabled || !e.isPrimary || e.button !== 0 || drag)
            return;
        stage.setPointerCapture(e.pointerId);
        drag = { id: e.pointerId, ...locationOnPicture(e), ...(area && { previous: area }) };
    };
    stage.onpointermove = stage.onpointerup = e => {
        if (!drag || drag.id !== e.pointerId)
            return;
        const { x, y } = locationOnPicture(e), dx = Math.abs(x - drag.x), dy = Math.abs(y - drag.y);
        mark(dx * stage.clientWidth < 5 && dy * stage.clientHeight < 5 ? centered(x, y)
            : rect(Math.min(drag.x, x), Math.min(drag.y, y), dx, dy));
        if (e.type === 'pointerup') {
            drag = undefined;
            if (e.pointerType === 'mouse')
                words.focus({ preventScroll: true });
        }
    };
    stage.onpointercancel = stage.onlostpointercapture = e => {
        if (drag?.id === e.pointerId) {
            mark(drag.previous);
            drag = undefined;
        }
    };
    stage.onclick = e => {
        if (e.detail !== 0)
            return;
        if (!area)
            mark(centered());
        else
            words.focus();
    };
    stage.onkeydown = e => {
        if (drag)
            return;
        if (e.key === 'Delete' || e.key === 'Escape' || e.key === 'Backspace') {
            e.preventDefault();
            mark();
            return;
        }
        const dx = e.key === 'ArrowLeft' ? -0.02 : e.key === 'ArrowRight' ? 0.02 : 0;
        const dy = e.key === 'ArrowUp' ? -0.02 : e.key === 'ArrowDown' ? 0.02 : 0;
        if (!dx && !dy)
            return;
        e.preventDefault();
        const { x, y, w, h } = area ?? centered();
        mark(e.shiftKey ? rect(x, y, w + dx, h + dy) : rect(x + dx, y + dy, w, h));
    };
    async function markedCopy(original, a) {
        const canvas = el('canvas'), w = canvas.width = original.width, h = canvas.height = original.height;
        try {
            const c = canvas.getContext('2d');
            c.fillStyle = '#fff';
            c.fillRect(0, 0, w, h);
            c.drawImage(original, 0, 0);
            c.beginPath();
            if (circle)
                c.ellipse(w * (a.x + a.w / 2), h * (a.y + a.h / 2), w * a.w / 2, h * a.h / 2, 0, 0, 2 * Math.PI);
            else
                c.rect(w * a.x, h * a.y, w * a.w, h * a.h);
            const stroke = Math.max(2, Math.min(w, h) / 220);
            c.lineWidth = stroke * 2;
            c.strokeStyle = '#111';
            c.stroke();
            c.lineWidth = stroke;
            c.strokeStyle = '#fff';
            c.stroke();
            for (const quality of [0.92, 0.78, 0.62]) {
                const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
                if (blob?.size && blob.type === 'image/jpeg' && blob.size <= 12 * 1024 * 1024)
                    return blob;
            }
            throw Error();
        }
        finally {
            canvas.width = canvas.height = 0;
        }
    }
    async function upload(body) {
        const res = await fetch(location.pathname + '/capture', {
            method: 'POST', headers: { 'X-Shift-Language': tr.lang, 'Content-Type': body.type }, body, signal: AbortSignal.timeout(30000)
        });
        if (!res.ok)
            throw Error();
        const reply = await res.json();
        if (!reply.picture)
            throw Error();
        return reply.picture;
    }
    form.onsubmit = async (e) => {
        e.preventDefault();
        if (!photo || busy || confirming || drag)
            return;
        const text = words.value.trim();
        if (!text) {
            message.textContent = tr('phDescribe');
            words.focus();
            return;
        }
        busy = true;
        message.textContent = '';
        state();
        let saved = false;
        try {
            if (!pending) {
                const picture = await upload(photo.clean);
                const marked = area ? await upload(await markedCopy(photo.canvas, area)) : undefined;
                pending = { do: 'capture', picture, words: text, request: crypto.randomUUID(), ...(area && marked && { area, marked }) };
            }
            // A lost reply may follow a committed task. Retry exactly that request before allowing edits.
            const res = await fetch(location.pathname + '/do', {
                method: 'POST', headers: { 'X-Shift-Language': tr.lang, 'Content-Type': 'application/json' }, body: JSON.stringify(pending), signal: AbortSignal.timeout(30000)
            });
            if (!res.ok)
                throw Error();
            const reply = await res.json();
            if (reply.ok === false) {
                pending = undefined;
                message.textContent = reply.say || tr('phAddFailed');
            }
            else if (reply.ok === true)
                saved = true;
            else
                throw Error();
        }
        catch {
            message.textContent = pending ? tr('phPending')
                : tr('phFailed');
        }
        busy = false;
        if (saved) {
            advance(true);
            refresh();
            return;
        }
        state();
        if (pending)
            add.focus();
        else
            words.focus();
    };
}
