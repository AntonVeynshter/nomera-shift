export const listenCss = `
.listen{margin:12px 0;overflow-wrap:anywhere;min-width:0}
.listen .sources,.listen .track{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.listen .sources{margin-bottom:10px}
.listen .sources span,.listen .track span{color:var(--dim);font-size:15px}
.listen button,.audio-stamp{white-space:normal;overflow-wrap:anywhere;max-width:100%;min-height:44px;padding:8px 14px}
#detail .listen button[aria-pressed=true]{color:var(--panel)}
.listen audio{display:block;flex:1 1 270px;min-width:0;max-width:100%;height:44px}
.listen .track output{font-variant-numeric:tabular-nums}
.listen .listen-error{color:var(--warn);display:block;margin-top:8px}
.listen .listen-error:empty{display:none}
.spots .phrase .audio-stamp{font-size:14px;padding:6px 10px;min-height:40px}
@media(max-width:600px){
  .listen .sources button,.listen .track button{flex:1 1 auto}
  .listen .sources span{flex-basis:100%}
  .listen audio{flex-basis:100%}
  .spots .phrase:has(.audio-stamp) input{flex-basis:100%;order:1}
}
`;
// Shared by the waiting card and its earlier submissions. Listening is separate from choosing.
export function listen(sources, preferred, onMark) {
    const box = document.createElement('div'), controls = document.createElement('div'), track = document.createElement('div');
    const audio = document.createElement('audio'), error = document.createElement('output'), label = document.createElement('span');
    box.className = 'listen';
    controls.className = 'sources';
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', tr('pmSwitch'));
    track.className = 'track';
    error.className = 'listen-error';
    let active = sources.find(s => s.name === preferred) ?? sources[0];
    let pending;
    const buttons = sources.map(source => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = source.label ?? source.name;
        button.onclick = () => {
            if (source !== active || audio.error)
                load(source, pending?.time ?? audio.currentTime, pending?.playing ?? (!audio.paused && !audio.ended));
        };
        return button;
    });
    function identify() {
        for (const [i, button] of buttons.entries())
            button.setAttribute('aria-pressed', String(sources[i] === active));
        audio.setAttribute('aria-label', active.label ?? active.name);
    }
    function load(source, time, playing) {
        audio.pause();
        error.textContent = '';
        active = source;
        identify();
        pending = { time, playing };
        audio.src = source.shot.src;
        audio.load();
        // A user gesture can resume playback on mobile. Do not defer play to a later event.
        if (time)
            audio.currentTime = time;
        if (playing) {
            void audio.play().catch((reason) => {
                if (reason instanceof DOMException && reason.name === 'AbortError')
                    return;
                if (active === source && audio.paused && !audio.error)
                    error.textContent = tr('pmPlay');
            });
        }
    }
    audio.onloadedmetadata = () => {
        if (!pending)
            return;
        const { time } = pending;
        pending = undefined;
        audio.currentTime = Number.isFinite(audio.duration) ? Math.min(time, audio.duration) : time;
    };
    audio.onerror = () => {
        pending = undefined;
        error.textContent = tr('pmAudioError');
    };
    audio.onplay = () => { error.textContent = ''; };
    audio.controls = true;
    audio.preload = onMark ? 'metadata' : 'none';
    audio.src = active.shot.src;
    identify();
    if (sources.length > 1) {
        label.textContent = tr('pmListen');
        controls.append(label, ...buttons);
    }
    else
        controls.append(active.label ?? active.name);
    track.append(audio);
    if (onMark) {
        const mark = document.createElement('button');
        mark.type = 'button';
        mark.className = 'note-time';
        mark.textContent = tr('pmNoteTime');
        mark.onclick = () => {
            if (audio.error)
                return;
            const time = pending?.time ?? audio.currentTime;
            audio.pause();
            if (pending)
                pending.playing = false;
            onMark(Math.round(time * 1000) / 1000, active.name);
        };
        track.append(mark);
    }
    box.append(controls, track, error);
    // Only built-in tracks have translated labels. The stored marker stays the same across languages.
    const sourceFor = (words) => sources.filter(s => words.startsWith('[' + s.name + '] '))
        .sort((a, b) => b.name.length - a.name.length)[0];
    function display(words) {
        const source = sourceFor(words);
        return source?.label ? '[' + source.label + '] ' + words.slice(source.name.length + 3) : words;
    }
    function jump(time, words) {
        const source = sourceFor(words) ?? active;
        if (source !== active || !audio.readyState)
            load(source, time, false);
        else {
            audio.pause();
            audio.currentTime = time;
        }
        audio.focus();
    }
    return { box, jump, display, label: (name) => sources.find(s => s.name === name)?.label ?? name };
}
