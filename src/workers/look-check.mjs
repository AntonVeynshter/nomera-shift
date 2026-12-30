// What Shift can prove about a picture before a person spends time on it. Whatever it cannot prove
// becomes one line on the card: a wrong refusal costs more than a picture that slips through.
import { inflateSync } from 'node:zlib';
import { sha } from './core.mjs';
// The browser runs this very function for formats Node cannot decode, so it must stay self-contained.
// It compares averages of small tiles: grain cancels out inside a tile, a changed sign or lamp does not.
export function compare(before, after) {
    const tiles = (p, size) => {
        const cols = Math.ceil(p.width / size), rows = Math.ceil(p.height / size), sum = new Float64Array(cols * rows * 3), n = new Float64Array(cols * rows);
        for (let y = 0; y < p.height; y++)
            for (let x = 0, i = y * p.width * 4; x < p.width; x++, i += 4) {
                const at = Math.floor(y / size) * cols + Math.floor(x / size), a = p.data[i + 3] / 255;
                n[at]++;
                for (let c = 0; c < 3; c++)
                    sum[at * 3 + c] += p.data[i + c] * a;
            }
        for (let i = 0; i < sum.length; i++)
            sum[i] /= n[Math.floor(i / 3)];
        return { cols, rows, sum };
    };
    const middle = (list) => list.sort((x, y) => x - y)[list.length >> 1] ?? 0;
    const size = Math.max(4, Math.round(Math.max(after.width, after.height) / 200)), b = tiles(after, size);
    const span = [0, 1, 2].map(c => { let low = 255, high = 0; for (let i = c; i < b.sum.length; i += 3) {
        low = Math.min(low, b.sum[i]);
        high = Math.max(high, b.sum[i]);
    } return high - low; });
    const flat = Math.max(...span) < 2;
    if (before.width !== after.width || before.height !== after.height)
        return { flat, sizes: true, same: false };
    const a = tiles(before, size), { cols, rows } = b, count = cols * rows;
    // Neighbouring tiles share a change of light but not their grain. That tells the two apart.
    const jumps = [], diff = (i, c) => b.sum[i * 3 + c] - a.sum[i * 3 + c];
    let shift = 0;
    for (let i = 0; i < count; i++) {
        if ((i + 1) % cols)
            jumps.push(Math.abs(diff(i, 1) - diff(i + 1, 1)));
        shift += (diff(i, 0) + diff(i, 1) + diff(i, 2)) / 3 / count;
    }
    const limit = Math.min(24, Math.max(4, 5 * middle(jumps)));
    const by = (i) => Math.max(Math.abs(diff(i, 0)), Math.abs(diff(i, 1)), Math.abs(diff(i, 2)));
    let changed = 0, left = cols, right = -1, up = rows, down = -1;
    for (let y = 0; y < rows; y++)
        for (let x = 0; x < cols; x++) {
            const d = by(y * cols + x);
            if (d <= limit)
                continue;
            let near = d > limit * 3;
            for (let v = Math.max(0, y - 1); v <= Math.min(rows - 1, y + 1) && !near; v++)
                for (let u = Math.max(0, x - 1); u <= Math.min(cols - 1, x + 1) && !near; u++)
                    near = (u !== x || v !== y) && by(v * cols + u) > limit;
            if (!near)
                continue;
            changed++;
            left = Math.min(left, x);
            right = Math.max(right, x);
            up = Math.min(up, y);
            down = Math.max(down, y);
        }
    if (!changed)
        return { flat, sizes: false, same: Math.abs(shift) < 1.5 };
    const small = changed / count < 0.01 && (right - left + 1) * (down - up + 1) / count < 0.06;
    const third = (from, to, all) => Math.min(2, Math.floor((from + to + 1) / 2 / all * 3));
    const v = ['top', '', 'bottom'][third(up, down, rows)], h = ['left', '', 'right'][third(left, right, cols)];
    return { flat, sizes: false, same: false, ...(small && { part: v || h ? 'at the ' + [v, h].filter(Boolean).join(' ') : 'in the middle' }) };
}
export function doubtful(c) {
    return [c.flat ? 'The picture after is one flat colour' : '', c.sizes ? 'The two pictures have different sizes' : '',
        c.same ? 'Before and after look almost the same' : '', c.part ? 'Only a small part changed, ' + c.part : ''].filter(Boolean);
}
function chunks(b) {
    const p = { width: b.readUInt32BE(16), height: b.readUInt32BE(20), depth: b[24], kind: b[25], woven: b[28] === 1, data: [] };
    for (let at = 8; at + 12 <= b.length;) {
        const size = b.readUInt32BE(at), type = b.toString('latin1', at + 4, at + 8), body = b.subarray(at + 8, at + 8 + size);
        if (at + 12 + size > b.length)
            return;
        if (type === 'IDAT')
            p.data.push(body);
        if (type === 'PLTE')
            p.palette = body;
        if (type === 'tRNS')
            p.clear = body;
        if (type === 'IEND')
            return p.data.length && p.width && p.height ? p : undefined;
        at += 12 + size;
    }
}
const most = 120e6;
// Undefined means "cannot be read here", which is no fault of the picture. Broken data throws.
export function pixels(b) {
    const p = chunks(b);
    if (!p)
        throw Error('Cut off');
    const parts = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[p.kind];
    if (!parts || ![1, 2, 4, 8, 16].includes(p.depth))
        throw Error('Unknown kind');
    const row = Math.ceil(p.width * parts * p.depth / 8), step = Math.max(1, parts * p.depth >> 3);
    if (p.width * p.height > most)
        return;
    const raw = inflateSync(Buffer.concat(p.data), { maxOutputLength: (row + 8) * p.height * 2 + 65536 });
    if (p.woven)
        return;
    if (raw.length < (row + 1) * p.height)
        throw Error('Cut off');
    const data = new Uint8Array(p.width * p.height * 4), scale = 255 / ((1 << Math.min(8, p.depth)) - 1);
    let line = Buffer.alloc(row), above = Buffer.alloc(row);
    for (let y = 0; y < p.height; y++) {
        const from = y * (row + 1), filter = raw[from];
        raw.copy(line, 0, from + 1, from + 1 + row);
        if (filter > 4)
            throw Error('Unknown filter');
        if (filter)
            for (let i = 0; i < row; i++) {
                const l = i >= step ? line[i - step] : 0, u = above[i], c = i >= step ? above[i - step] : 0;
                let add = filter === 1 ? l : filter === 2 ? u : (l + u) >> 1;
                if (filter === 4) {
                    const g = l + u - c, x = Math.abs(g - l), z = Math.abs(g - u), w = Math.abs(g - c);
                    add = x <= z && x <= w ? l : z <= w ? u : c;
                }
                line[i] = line[i] + add;
            }
        const read = (n) => p.depth === 8 ? line[n] : p.depth === 16 ? line[n * 2]
            : line[n * p.depth >> 3] >> (8 - p.depth - n * p.depth % 8) & (1 << p.depth) - 1;
        for (let x = 0, to = y * p.width * 4; x < p.width; x++, to += 4) {
            const n = x * parts;
            if (p.kind === 3) {
                const at = read(n);
                for (let c = 0; c < 3; c++)
                    data[to + c] = p.palette?.[at * 3 + c] ?? 0;
                data[to + 3] = p.clear?.[at] ?? 255;
            }
            else {
                const grey = parts < 3;
                for (let c = 0; c < 3; c++)
                    data[to + c] = read(grey ? n : n + c) * scale;
                data[to + 3] = parts === 2 ? read(n + 1) : parts === 4 ? read(n + 3) : 255;
            }
        }
        [line, above] = [above, line];
    }
    return { width: p.width, height: p.height, data };
}
// Only certain damage counts: the end of the file is missing, or its own table of contents does not add up.
export function opens(b, mime) {
    try {
        if (mime === 'image/png') {
            pixels(b);
            return true;
        }
        if (mime === 'image/jpeg') {
            let at = 2;
            while (at + 4 <= b.length && b[at] === 255 && b[at + 1] !== 0xda)
                at += b[at + 1] === 255 ? 1 : 2 + b.readUInt16BE(at + 2);
            return b[at] === 255 && b[at + 1] === 0xda && b.lastIndexOf(Buffer.from([255, 0xd9])) > at;
        }
        if (mime === 'image/webp')
            return b.readUInt32LE(4) + 8 <= b.length;
        if (mime === 'video/mp4') {
            let index = false;
            for (let at = 0; at + 8 <= b.length;) {
                const short = b.readUInt32BE(at), size = short === 1 ? Number(b.readBigUInt64BE(at + 8)) : short || b.length - at;
                if (size < 8 || at + size > b.length)
                    return false;
                index ||= b.toString('latin1', at + 4, at + 8) === 'moov';
                at += size;
            }
            return index;
        }
        if (mime === 'video/webm')
            return b.includes(Buffer.from('1f43b675', 'hex'));
        return b.length > 32;
    }
    catch {
        return false;
    }
}
// The picture itself without the time, camera or program that some tools write next to it.
export function essence(b, mime) {
    try {
        if (mime === 'image/png') {
            const p = pixels(b);
            if (p)
                return p.width + 'x' + sha(Buffer.from(p.data.buffer));
        }
        if (mime === 'image/jpeg') {
            const kept = [];
            let at = 2;
            while (b[at + 1] !== 0xda) {
                const size = 2 + b.readUInt16BE(at + 2), kind = b[at + 1];
                if (![0xe1, 0xed, 0xfe].includes(kind))
                    kept.push(b.subarray(at, at + size));
                at += size;
            }
            return sha(Buffer.concat([...kept, b.subarray(at)]));
        }
    }
    catch { /* The bytes decide. */ }
    return sha(b);
}
