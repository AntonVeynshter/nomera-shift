// A capture is prepared before the ordinary task is created. Only the matching
// native creation event makes it visible, including after an interrupted request.
import { lstatSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { z } from 'zod';
import { check, digest, guard } from './core.mjs';
import { coordinate } from './coordination.mjs';
import { meta, person, put } from './look-key.mjs';
import { keepMarked, mediaType, read, where } from './look-media.mjs';
const prefix = 'shift.look.capture.';
const limit = 12 * 1024 * 1024;
const media = z.strictObject({
    digest: z.string().regex(/^[0-9a-f]{64}$/), mime: z.enum(['image/png', 'image/jpeg']),
    bytes: z.number().int().positive().max(limit), file: z.string(),
}).refine(m => m.file === 'marked-' + m.digest.slice(0, 16) + (m.mime === 'image/png' ? '.png' : '.jpg'));
const share = z.number().min(0).max(1);
const area = z.strictObject({ x: share, y: share, w: share.positive(), h: share.positive() })
    .refine(a => a.x + a.w <= 1 + Number.EPSILON && a.y + a.h <= 1 + Number.EPSILON);
const schema = z.strictObject({ picture: media, marked: media.optional(), area: area.optional(), photo: z.boolean().optional() });
const title = z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u);
function dimensions(width, height) {
    check(width && height, 'PICTURE_BROKEN');
    check(width <= 16384 && height <= 16384 && width * height <= 24000000, 'PICTURE_TOO_LARGE');
}
// Bound dimensions before the shared picture reader inflates the scan lines.
// Validate each chunk, including the checksum and the exact end of the image.
function png(b) {
    dimensions(b.readUInt32BE(16), b.readUInt32BE(20));
    const depth = b[24], color = b[25];
    if (![0, 2, 3, 4, 6].includes(color) || ![1, 2, 4, 8, 16].includes(depth) ||
        (depth < 8 && color !== 0 && color !== 3) || (color === 3 && depth === 16) || b[26] || b[27] || b[28] > 1)
        return false;
    let data = false, palette = false, ended = false;
    for (let i = 8; i + 12 <= b.length;) {
        const n = b.readUInt32BE(i), end = i + n + 12, kind = b.toString('latin1', i + 4, i + 8);
        if (end > b.length || crc32(b.subarray(i + 4, end - 4)) !== b.readUInt32BE(end - 4))
            return false;
        if (kind === 'IHDR') {
            if (i !== 8 || n !== 13)
                return false;
        }
        else if (kind === 'PLTE') {
            if (data || palette || !n || n % 3 || n > 768 || color === 0 || color === 4)
                return false;
            palette = true;
        }
        else if (kind === 'IDAT') {
            if (ended || (color === 3 && !palette))
                return false;
            data = true;
        }
        else if (kind === 'IEND')
            return data && !n && end === b.length;
        else {
            if (!/^[a-z][A-Za-z]{3}$/.test(kind) || kind === 'acTL')
                return false;
            if (data)
                ended = true;
        }
        i = end;
    }
    return false;
}
// Walk JPEG segments, stuffed bytes and restart markers, including progressive scans.
// Node does not provide a JPEG decoder. The browser decodes the actual pixels.
function jpeg(b) {
    let components = 0, tables = false, codes = false, scan = false, payload = false;
    for (let i = 2; i < b.length;) {
        if (b[i++] !== 255) {
            if (!scan)
                return false;
            payload = true;
            continue;
        }
        while (b[i] === 255)
            i++;
        const code = b[i++];
        if (code === 0 || (code >= 0xd0 && code <= 0xd7)) {
            if (!scan)
                return false;
            if (!code)
                payload = true;
            continue;
        }
        if (scan && !payload)
            return false;
        if (code === 0xd9)
            return scan && payload && i === b.length;
        if (code === 0xd8 || i + 2 > b.length)
            return false;
        const n = b.readUInt16BE(i);
        if (n < 2 || i + n > b.length)
            return false;
        if (code === 0xdb) {
            if (n < 67)
                return false;
            tables = true;
        }
        else if (code === 0xc4) {
            if (n < 20)
                return false;
            codes = true;
        }
        else if (code === 0xc0 || code === 0xc1 || code === 0xc2) {
            if (components || n < 11 || b[i + 2] !== 8)
                return false;
            components = b[i + 7];
            if (!components || components > 4 || n !== 8 + 3 * components)
                return false;
            dimensions(b.readUInt16BE(i + 5), b.readUInt16BE(i + 3));
        }
        else if (code === 0xda) {
            const channels = b[i + 2];
            if (!tables || !codes || !channels || channels > components || n !== 6 + 2 * channels)
                return false;
            payload = false;
        }
        else if (code !== 0xfe && code !== 0xdd && !(code >= 0xe0 && code <= 0xef))
            return false;
        scan = code === 0xda;
        i += n;
    }
    return false;
}
function verify(bytes, mime) {
    check(Buffer.isBuffer(bytes) && bytes.length, 'NOT_A_PICTURE');
    check(bytes.length <= limit, 'PICTURE_TOO_LARGE');
    check((mime === 'image/png' || mime === 'image/jpeg') && mediaType(bytes) === mime, 'NOT_A_PICTURE');
    check(mime === 'image/png' ? png(bytes) : jpeg(bytes), 'PICTURE_BROKEN');
}
export function keepCapture(p, bytes, mime) {
    verify(bytes, mime);
    return keepMarked(p, bytes);
}
export function prepareCapture(p, ctx, request, words, input) {
    const uuid = z.uuid().parse(request).toLowerCase(), text = title.parse(words), capture = schema.parse(input);
    guard({ text, capture });
    for (const item of [capture.picture, capture.marked])
        if (item) {
            const info = lstatSync(where(p, item));
            check(info.isFile() && info.size === item.bytes, 'PICTURE_CHANGED');
            verify(read(p, item), item.mime);
        }
    const task = 'ask-' + digest(['shift-capture-v1', p.projectId, uuid]).slice(0, 32);
    const key = prefix + task, fingerprint = digest([uuid, text, capture]);
    return coordinate(p, true, ctx, db => {
        const old = meta(db, key), by = person(db, p).sessionUuid;
        if (old)
            check(old.fingerprint === fingerprint && old.by === by, 'REQUEST_CONFLICT');
        else {
            check(!db.prepare('SELECT 1 FROM tasks WHERE id=?').get(task), 'REQUEST_CONFLICT');
            put(db, key, { by, fingerprint, capture });
        }
        return task;
    });
}
// A source label alone cannot prove that the person created this task.
const visible = "SELECT m.value,e.actor_id FROM meta m JOIN tasks t ON t.id=substr(m.key,?) " +
    "JOIN events e ON e.task_id=t.id AND e.operation='create' AND e.request_id='create-'||t.id WHERE ";
function unpack(row) {
    if (!row)
        return;
    const saved = JSON.parse(String(row.value));
    if (saved.by === String(row.actor_id).toLowerCase())
        return saved.capture;
}
export function captureFor(db, task) {
    if (!/^ask-[0-9a-f]{32}$/.test(task))
        return;
    return unpack(db.prepare(visible + 'm.key=?').get(prefix.length + 1, prefix + task));
}
export function allCaptures(db) {
    const files = new Map();
    const rows = db.prepare(visible + 'm.key>=? AND m.key<?').all(prefix.length + 1, prefix, prefix.slice(0, -1) + '/');
    for (const row of rows) {
        const capture = unpack(row);
        if (capture)
            for (const item of [capture.picture, capture.marked])
                if (item)
                    files.set(item.digest, item);
    }
    return [...files.values()];
}
export { verify as verifyCapture };
