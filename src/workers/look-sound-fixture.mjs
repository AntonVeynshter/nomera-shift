// An original short double brush of dry grains. Filtered deterministic noise
// and two separate attacks give the before and after examples distinct textures.
export function sound(seed = 1, pairs = 1) {
    const rate = 24000, stride = Math.round(rate * 0.84), samples = stride * pairs, pcm = Buffer.alloc(44 + samples * 2);
    pcm.write('RIFF', 0);
    pcm.writeUInt32LE(pcm.length - 8, 4);
    pcm.write('WAVEfmt ', 8);
    pcm.writeUInt32LE(16, 16);
    pcm.writeUInt16LE(1, 20);
    pcm.writeUInt16LE(1, 22);
    pcm.writeUInt32LE(rate, 24);
    pcm.writeUInt32LE(rate * 2, 28);
    pcm.writeUInt16LE(2, 32);
    pcm.writeUInt16LE(16, 34);
    pcm.write('data', 36);
    pcm.writeUInt32LE(samples * 2, 40);
    let state = seed | 0, grain = 0, low = 0;
    const soft = !!(seed & 1);
    for (let i = 0; i < samples; i++) {
        state = Math.imul(1664525, state) + 1013904223 | 0;
        const t = (i % stride) / rate, second = t > (soft ? 0.29 : 0.21), age = second ? t - (soft ? 0.29 : 0.21) : t;
        const envelope = Math.min(1, age * (soft ? 95 : 500)) * Math.exp(-age * (second ? 12 : 25));
        grain += (state / 2147483648 - grain) * (soft ? 0.21 : 0.65);
        low += (grain - low) * 0.065;
        const brush = (grain - low) * envelope * (second ? 0.76 : 1) * (pairs === 1 ? 1 : (soft ? 0.56 : 0.94) - 0.08 * Math.sin(Math.floor(i / stride) * 2));
        pcm.writeInt16LE(Math.round(Math.min(1, Math.max(-1, brush)) * 26000), 44 + i * 2);
    }
    return pcm;
}
