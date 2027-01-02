// Check the container and frame boundaries before storing a local recording.
// No filenames, external decoders or subprocesses. Playback is the browser's job.
const cap = 24 * 1024 * 1024;
const tag = (b, at, size = 4) => b.toString('latin1', at, at + size);
function wave(b) {
    if (b.readUInt32LE(4) !== b.length - 8 || tag(b, 8) !== 'WAVE')
        return false;
    let align = 0, data = false;
    for (let at = 12; at < b.length;) {
        const name = tag(b, at), n = b.readUInt32LE(at + 4);
        at += 8;
        if (at + n > b.length)
            return false;
        if (name === 'fmt ') {
            if (align || n < 16)
                return false;
            let format = b.readUInt16LE(at);
            const channels = b.readUInt16LE(at + 2), rate = b.readUInt32LE(at + 4), bits = b.readUInt16LE(at + 14);
            align = b.readUInt16LE(at + 12);
            if (format === 0xfffe) {
                if (n < 40 || b.readUInt16LE(at + 16) < 22 || b.readUInt16LE(at + 18) > bits ||
                    b.toString('hex', at + 28, at + 40) !== '00001000800000aa00389b71')
                    return false;
                format = b.readUInt32LE(at + 24);
            }
            if (!rate || rate > 768000 || !channels || channels > 32 || align * 8 !== bits * channels ||
                b.readUInt32LE(at + 8) !== rate * align)
                return false;
            if (!(format === 1 && [8, 16, 24, 32].includes(bits)) && !(format === 3 && [32, 64].includes(bits)))
                return false;
        }
        if (name === 'data') {
            if (!align || !n || n % align)
                return false;
            data = true;
        }
        at += n + (n & 1);
    }
    return data;
}
const mpeg1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
function mp3(b) {
    let at = 0, end = b.length, rate = 0, frames = 0;
    if (tag(b, 0, 3) === 'ID3') {
        if (b.length < 10 || ![2, 3, 4].includes(b[3]) || b[4] === 255)
            return false;
        for (let i = 6; i < 10; i++) {
            if (b[i] > 127)
                return false;
            at = 128 * at + b[i];
        }
        at += 10;
        if (b[3] === 4 && (b[5] & 16)) {
            if (tag(b, at, 3) !== '3DI')
                return false;
            at += 10;
        }
    }
    if (end >= 128 && tag(b, end - 128, 3) === 'TAG')
        end -= 128;
    while (at < end) {
        const head = b.readUInt32BE(at), version = head >> 19 & 3, index = head >> 10 & 3;
        if (head >>> 21 !== 0x7ff || version === 1 || (head >> 17 & 3) !== 1 || index === 3 || (head & 3) === 2)
            return false;
        const v1 = version === 3, kbps = (v1 ? mpeg1 : mpeg2)[head >> 12 & 15];
        const hz = [44100, 48000, 32000][index] / (v1 ? 1 : version === 2 ? 2 : 4);
        if (!kbps || (rate && hz !== rate))
            return false;
        rate = hz;
        const size = Math.floor((v1 ? 144000 : 72000) * kbps / hz) + (head >> 9 & 1);
        if (at + size > end)
            return false;
        if (!frames) {
            const mono = (head >> 6 & 3) === 3;
            const mark = at + 4 + (head & 65536 ? 0 : 2) + (v1 ? mono ? 17 : 32 : mono ? 9 : 17);
            if (['Info', 'Xing'].includes(tag(b, mark))) {
                const flags = b.readUInt32BE(mark + 4);
                if ((flags & 2) && b.readUInt32BE(mark + (flags & 1 ? 12 : 8)) > end - at)
                    return false;
            }
        }
        at += size;
        frames++;
    }
    return frames >= 2;
}
// Ogg pages and FLAC frames use different, non-reflected CRC polynomials.
function table(bits, polynomial) {
    const values = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let v = i << (bits - 8);
        for (let j = 0; j < 8; j++)
            v = (v << 1) ^ (v & 1 << (bits - 1) ? polynomial : 0);
        values[i] = v;
    }
    return values;
}
const oggCRC = table(32, 0x04c11db7), flacCRC = table(16, 0x8005);
function ogg(b) {
    let serial = 0, sequence = 0, packets = 0, length = 0, opus = false, done = false;
    const head = Buffer.alloc(32);
    function packet() {
        if (!packets) {
            opus = tag(head, 0, 8) === 'OpusHead';
            if (opus)
                return length >= 19 && head[8] === 1 && !!head[9] &&
                    (head[18] === 0 ? head[9] <= 2 : length >= 21 + head[9]);
            return length === 30 && tag(head, 0, 7) === '\x01vorbis' && !head.readUInt32LE(7) &&
                !!head[11] && !!head.readUInt32LE(12) && !!(head[29] & 1);
        }
        if (packets === 1)
            return length >= 16 && (opus ? tag(head, 0, 8) === 'OpusTags' : tag(head, 0, 7) === '\x03vorbis');
        if (!opus && packets === 2)
            return length > 7 && tag(head, 0, 7) === '\x05vorbis';
        return length > 0 && (opus || !(head[0] & 1));
    }
    for (let at = 0; at < b.length;) {
        if (done || at + 27 > b.length || tag(b, at) !== 'OggS' || b[at + 4] !== 0)
            return false;
        const flags = b[at + 5], id = b.readUInt32LE(at + 14), count = b[at + 26];
        if (flags > 7 || !!(flags & 1) !== !!length || !!(flags & 2) !== !sequence ||
            b.readUInt32LE(at + 18) !== sequence || (sequence && id !== serial))
            return false;
        serial = id;
        sequence++;
        done = !!(flags & 4);
        let pos = at + 27 + count;
        if (pos > b.length)
            return false;
        for (let i = 0; i < count; i++) {
            const size = b[at + 27 + i];
            if (pos + size > b.length)
                return false;
            if (length < head.length)
                b.copy(head, length, pos, pos + Math.min(size, head.length - length));
            pos += size;
            length += size;
            if (size < 255) {
                if (!packet())
                    return false;
                packets++;
                length = 0;
            }
        }
        let crc = 0;
        for (let i = at; i < pos; i++) {
            const byte = i >= at + 22 && i < at + 26 ? 0 : b[i];
            crc = crc << 8 ^ oggCRC[crc >>> 24 ^ byte];
        }
        if (crc >>> 0 !== b.readUInt32LE(at + 22))
            return false;
        at = pos;
    }
    return done && !length && packets >= (opus ? 3 : 4);
}
function flac(b) {
    if (b.length < 42 || (b[4] & 127) !== 0 || b.readUIntBE(5, 3) !== 34)
        return false;
    const min = b.readUInt16BE(8), max = b.readUInt16BE(10), rate = b.readUIntBE(18, 3) >> 4;
    const channels = 1 + (b[20] >> 1 & 7), depth = 1 + (b.readUInt16BE(20) >> 4 & 31);
    const total = b.readUIntBE(21, 5) % 2 ** 36;
    if (min < 16 || min > max || !rate || depth < 4)
        return false;
    let at = 42, final = !!(b[4] & 128);
    while (!final) {
        const kind = b[at] & 127;
        if (!kind || kind === 127)
            return false;
        final = !!(b[at] & 128);
        at += 4 + b.readUIntBE(at + 1, 3);
    }
    let frames = 0, samples = 0;
    while (at < b.length) {
        const start = at;
        if ((b.readUInt16BE(at) & 0xfffe) !== 0xfff8)
            return false;
        const variable = b[at + 1] & 1, code = b[at + 2] >> 4, hz = b[at + 2] & 15, format = b[at + 3];
        const channel = format >> 4, bits = [depth, 8, 12, 0, 16, 20, 24, 32][format >> 1 & 7];
        if (!code || hz === 15 || (format & 1) || bits !== depth || channel > 10 || (channel < 8 ? channel + 1 : 2) !== channels)
            return false;
        at += 4;
        // Frame number (or the absolute first sample) uses a UTF-8 style integer.
        let number = b[at++];
        if (number >= 128) {
            let leading = 0;
            while (number & (128 >> leading))
                leading++;
            if (leading < 2 || leading > 7)
                return false;
            number &= 127 >> leading;
            for (let i = 1; i < leading; i++) {
                const part = b[at++];
                if ((part & 192) !== 128)
                    return false;
                number = number * 64 + (part & 63);
            }
        }
        if (number !== (variable ? samples : frames))
            return false;
        let size = code === 1 ? 192 : code <= 5 ? 576 << (code - 2) : 256 << (code - 8);
        if (code === 6)
            size = 1 + b[at++];
        if (code === 7) {
            size = 1 + b.readUInt16BE(at);
            at += 2;
        }
        if (size > max)
            return false;
        if (hz >= 12)
            at += hz === 12 ? 1 : 2;
        let check = 0;
        for (let i = start; i <= at; i++) {
            check ^= b[i];
            for (let j = 0; j < 8; j++)
                check = ((check << 1) ^ (check & 128 ? 7 : 0)) & 255;
        }
        if (check || at + 4 > b.length || b[at + 1] & 128)
            return false;
        // The CRC over a complete frame including its checksum is zero.
        let crc = 0, end = start;
        do {
            crc = ((crc << 8) ^ flacCRC[(crc >> 8) ^ b[end++]]) & 65535;
        } while (end < b.length && (crc || b[end] !== 255 || (b[end + 1] & 254) !== 248));
        if (crc || end < at + 4)
            return false;
        samples += size;
        frames++;
        at = end;
    }
    return frames > 0 && (!total || total === samples);
}
function boxes(b, parent, skip = 0) {
    const list = [];
    for (let i = parent.data + skip; i < parent.end;) {
        if (i + 8 > parent.end || list.length >= 65536)
            throw Error('Invalid box');
        const short = b.readUInt32BE(i), name = tag(b, i + 4);
        const size = short === 1 ? Number(b.readBigUInt64BE(i + 8)) : short || parent.end - i;
        const data = i + (short === 1 ? 16 : 8), end = i + size;
        if (end < data || end > parent.end)
            throw Error('Invalid box');
        list.push({ name, data, end });
        i = end;
    }
    return list;
}
function child(b, parent, name) {
    return boxes(b, parent).find(box => box.name === name);
}
function audioTrack(b, media, payload) {
    const minf = child(b, media, 'minf'), stbl = minf && child(b, minf, 'stbl');
    if (!stbl)
        return false;
    const parts = boxes(b, stbl);
    const desc = parts.find(p => p.name === 'stsd'), sizes = parts.find(p => p.name === 'stsz');
    const offsets = parts.find(p => p.name === 'stco' || p.name === 'co64');
    if (!desc || !sizes || !offsets || desc.data + 8 > desc.end || sizes.data + 12 > sizes.end || offsets.data + 8 > offsets.end)
        return false;
    const entries = boxes(b, desc, 8);
    if (entries.length !== b.readUInt32BE(desc.data + 4) || !entries.some(entry => ['mp4a', 'alac', 'Opus', 'fLaC', 'ac-3', 'ec-3'].includes(entry.name) &&
        entry.end - entry.data >= 28 && b.readUInt16BE(entry.data + 16) > 0))
        return false;
    const width = offsets.name === 'stco' ? 4 : 8, chunks = b.readUInt32BE(offsets.data + 4);
    if (!chunks || offsets.data + 8 + chunks * width !== offsets.end)
        return false;
    const first = width === 4 ? b.readUInt32BE(offsets.data + 8) : Number(b.readBigUInt64BE(offsets.data + 8));
    if (!payload.some(p => first >= p.data && first < p.end))
        return false;
    const uniform = b.readUInt32BE(sizes.data + 4), count = b.readUInt32BE(sizes.data + 8);
    if (count < chunks || sizes.data + 12 + (uniform ? 0 : count * 4) !== sizes.end)
        return false;
    let bytes = uniform * count;
    if (!uniform)
        for (let i = sizes.data + 12; i < sizes.end; i += 4)
            bytes += b.readUInt32BE(i);
    return bytes > 0 && bytes <= payload.reduce((sum, p) => sum + p.end - p.data, 0);
}
// Ordinary MP4 videos can also have a sound track. Keep the existing video
// reader for these and never route a damaged audio-only file to that reader.
export function mp4Type(b) {
    let audio = /^M4[ABPR] $/.test(tag(b, 8));
    try {
        const top = boxes(b, { data: 0, end: b.length, name: '' });
        const movie = top.find(p => p.name === 'moov'), data = top.filter(p => p.name === 'mdat');
        if (movie) {
            const tracks = [];
            for (const track of boxes(b, movie))
                if (track.name === 'trak') {
                    const media = child(b, track, 'mdia'), handler = media && child(b, media, 'hdlr');
                    if (!media || !handler || handler.data + 12 > handler.end)
                        continue;
                    const kind = tag(b, handler.data + 8);
                    if (kind === 'vide')
                        return 'video/mp4';
                    if (kind === 'soun') {
                        audio = true;
                        tracks.push(media);
                    }
                }
            if (b.length <= cap && top[0].data + 8 <= top[0].end && tracks.length && tracks.length <= 32 && data.length &&
                tracks.every(t => audioTrack(b, t, data)))
                return 'audio/mp4';
        }
    }
    catch { /* Invalid lengths, a truncated sample table or incomplete media. */ }
    return audio ? '' : 'video/mp4';
}
export function audioMime(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > cap)
        return;
    try {
        const kind = tag(bytes, 0);
        if (kind === 'RIFF')
            return wave(bytes) ? 'audio/wav' : undefined;
        if (kind === 'OggS')
            return ogg(bytes) ? 'audio/ogg' : undefined;
        if (kind === 'fLaC')
            return flac(bytes) ? 'audio/flac' : undefined;
        if (tag(bytes, 4) === 'ftyp')
            return mp4Type(bytes) === 'audio/mp4' ? 'audio/mp4' : undefined;
        if ((bytes[0] === 255 || kind.startsWith('ID3')) && mp3(bytes))
            return 'audio/mpeg';
    }
    catch { /* A truncated header is not a recording. */ }
}
