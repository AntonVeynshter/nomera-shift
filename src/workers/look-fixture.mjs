// Original drawings for the demonstration. Every version uses the same camera and geometry.
import { crc32, deflateSync } from 'node:zlib';
function chunk(type, data) {
    const word = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([word(data.length), body, word(crc32(body))]);
}
export function png(width, height, pixels) {
    if (width * height * 3 !== pixels.length)
        throw Error('RGB pixels required');
    const rows = Buffer.alloc(height * (1 + width * 3));
    for (let y = 0; y < height; y++)
        pixels.copy(rows, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
    const head = Buffer.alloc(13);
    head.writeUInt32BE(width);
    head.writeUInt32BE(height, 4);
    head.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head),
        chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
// A pier at dusk. 0..1 coordinates keep the drawing independent of its size.
export function pier(scene, width = 960, height = 540) {
    const { lamp, boat, fog, marks = [] } = scene;
    const pixels = Buffer.alloc(width * height * 3);
    const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * Math.min(1, Math.max(0, t)));
    const light = lamp === 'warm' ? [255, 190, 112] : [196, 224, 255];
    const plankLight = scene.planks === undefined ? light : scene.planks === 'warm' ? [255, 190, 112] : [196, 224, 255];
    const deck = (y) => 0.045 + (y - 0.66) * 0.62;
    for (let py = 0; py < height; py++)
        for (let px = 0; px < width; px++) {
            const x = px / width * 16 / 9, y = py / height;
            let c = mix([44, 52, 92], [214, 142, 118], (y / 0.6) ** 1.7);
            const sun = Math.hypot(x - 0.42, y - 0.5);
            c = mix(c, [255, 206, 150], 0.75 - sun * 2.3);
            if (sun < 0.062)
                c = [255, 226, 178];
            for (const [i, tint] of [[84, 74, 112], [62, 58, 96], [42, 44, 78]].entries())
                if (y > 0.47 + i * 0.037 + 0.028 * Math.sin(x * 5.1 + i * 2) + 0.017 * Math.sin(x * 11 + i))
                    c = tint;
            if (y > 0.585) {
                const wave = Math.sin(y * 190 + Math.sin(x * 9) * 1.7) * 0.5 + 0.5;
                c = mix([58, 66, 102], [34, 40, 70], (y - 0.585) / 0.4);
                c = mix(c, [240, 176, 134], (0.075 + (y - 0.585) * 0.1 - Math.abs(x - 0.42 + Math.sin(y * 150) * 0.012)) * 9 * wave);
            }
            if (boat) {
                // The far boat is the same drawing, smaller and closer to the horizon.
                const far = boat === 'far', scale = scene.distance ?? 0.45;
                const bx0 = far ? 0.62 + (x - 0.72) / scale : x, by0 = far ? 0.655 + (y - 0.622) / scale : y;
                const bx = (bx0 - 0.62) / 0.13, by = (by0 - 0.655) / 0.05;
                if (by > 0 && by < 1 && Math.abs(bx) < 1 - by * 0.34)
                    c = by < 0.24 ? [196, 80, 62] : [116, 48, 46];
                if (Math.abs(bx0 - 0.62) < 0.004 && by0 > 0.45 && by0 < 0.655)
                    c = [66, 50, 58];
                if (by0 > 0.462 && by0 < 0.632 && bx0 > 0.628 && bx0 < 0.628 + (by0 - 0.462) * 0.56)
                    c = [226, 208, 190];
            }
            const half = deck(y), off = x - 1.21 + (y - 0.66) * 0.38;
            if (y > 0.66 && Math.abs(off) < half) {
                const plank = (Math.log(y - 0.628) * 7.5) % 1;
                c = Math.abs(plank) < 0.13 ? [40, 32, 44] : [92, 72, 76];
                if (Math.abs(off) > half * 0.94)
                    c = [58, 46, 56];
            }
            for (const depth of [0.69, 0.78, 0.93])
                for (const side of [-1, 1]) {
                    const post = 1.21 - (depth - 0.66) * 0.38 + side * deck(depth), size = 0.006 + (depth - 0.66) * 0.035;
                    if (Math.abs(x - post) < size && y > depth - size * 11 && y < depth + size * 3)
                        c = [36, 30, 44];
                }
            const lx = x - 1.268, near = Math.hypot(lx, (y - 0.375) * 1.05);
            if (Math.abs(lx) < 0.0055 && y > 0.4 && y < 0.7)
                c = [28, 26, 40];
            if (y > 0.335 && y < 0.36 && Math.abs(lx) < (y - 0.327) * 1.15)
                c = [28, 26, 40];
            if (y >= 0.36 && y < 0.405 && Math.abs(lx) < 0.027 - (y - 0.36) * 0.2)
                c = lamp ? [255, 244, 214] : [70, 74, 98];
            if (lamp) {
                const warm = lamp === 'warm' ? 1.25 : 1;
                const spread = (scene.planks ?? lamp) === 'warm' ? 1.25 : 1;
                const glow = (scene.lampPower ?? 0.5) * Math.max(0, 1 - near / (0.21 * warm)) ** 2;
                const pool = y > 0.66 && Math.abs(off) < half
                    ? (scene.plankPower ?? 0.62) * Math.max(0, 1 - Math.hypot((x - 1.24) / 1.7, y - 0.72) / (0.17 * spread)) : 0;
                c = c.map((v, i) => v + light[i] * glow + plankLight[i] * pool);
            }
            if (fog)
                c = mix(c, [176, 168, 180], (scene.haze ?? 0.62) * Math.exp(-(((y - 0.6) / 0.11) ** 2)) * (0.72 + 0.28 * Math.sin(x * 6 + y * 14)));
            for (const m of marks) {
                const edge = Math.max(Math.abs(px / width - m.x - m.w / 2) * width - m.w * width / 2, Math.abs(py / height - m.y - m.h / 2) * height - m.h * height / 2);
                if (Math.abs(edge) < 5)
                    c = Math.abs(edge) < 2.5 ? [255, 255, 255] : [17, 17, 17];
            }
            const grain = ((px * 73 + py * 151 + px * py) % 7) - 3;
            const at = (py * width + px) * 3;
            for (let i = 0; i < 3; i++)
                pixels[at + i] = Math.min(255, Math.max(0, Math.round(c[i] + grain * 0.8)));
        }
    return png(width, height, pixels);
}
