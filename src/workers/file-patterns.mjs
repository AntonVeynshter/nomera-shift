import path from 'node:path';
import { check } from './core.mjs';
export function displayPath(root, value, pattern = true) {
    let s = value.replaceAll('\\', '/');
    if (path.isAbsolute(s))
        s = path.relative(root, s).replaceAll('\\', '/');
    check(!s.startsWith('/') && !/^[a-z]:/i.test(s) && !s.split('/').includes('..'), 'INVALID_PATH');
    const parts = s.split('/').filter(p => p !== '.' && p !== '');
    check(parts.length && parts.length <= 96 && s.length <= 1024 && !/[\p{Cc}\ud800-\udfff]/u.test(s), 'INVALID_PATH');
    check(parts.every(p => !p.includes(':') && (!pattern || p === '**' || !p.includes('**'))), 'INVALID_PATH');
    return parts.join('/');
}
export function relativePath(root, value, pattern = true) {
    return displayPath(root, value, pattern).normalize('NFC').toLowerCase();
}
// Explore the product of two or three small glob automata. A wildcard
// can stop here or consume one symbol and stay put. Reject empty witnesses.
function intersect(words, repeat, compatible, meter) {
    const todo = [[words.map(() => 0), false]];
    const seen = new Set();
    while (todo.length) {
        const [positions, used] = todo.pop();
        const key = positions.join(',') + Number(used);
        if (seen.has(key))
            continue;
        seen.add(key);
        check(--meter.remaining >= 0, 'PATTERN_TOO_COMPLEX');
        const here = words.map((w, i) => w[positions[i]]);
        if (used && here.every(c => c === undefined))
            return true;
        here.forEach((v, i) => {
            if (v !== repeat)
                return;
            const next = positions.slice();
            next[i] = next[i] + 1;
            todo.push([next, used]);
        });
        if (here.some(c => c === undefined))
            continue;
        const actual = here.filter((v) => v !== repeat && v !== undefined);
        if (compatible(actual))
            todo.push([positions.map((n, i) => n + Number(here[i] !== repeat)), true]);
    }
    return false;
}
export function overlap(...patterns) {
    const exact = patterns.filter(s => !/[?*]/.test(s));
    if (new Set(exact).size > 1)
        return false;
    if (patterns.every(p => p === patterns[0]))
        return true;
    const meter = { remaining: 100000 };
    return intersect(patterns.map(p => p.split('/')), '**', pieces => {
        if (pieces.length <= 1)
            return true;
        if (pieces.every(p => !/[?*]/.test(p)))
            return pieces.every(p => p === pieces[0]);
        return intersect(pieces.map(p => Array.from(p)), '*', letters => new Set(letters.filter(c => c !== '?')).size <= 1, meter);
    }, meter);
}
