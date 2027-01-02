import { z } from 'zod';
import { check } from './core.mjs';
import { keep } from './look-media.mjs';
export const variantName = z.string().trim().min(1).max(40).regex(/^[^\p{Cc}]+$/u);
export const options = z.array(z.strictObject({ name: variantName, file: z.string().min(1).max(1024) }))
    .min(2).max(4).refine(items => new Set(items.map(i => i.name.normalize('NFC').toLowerCase())).size === items.length);
export const audio = (m) => !!m?.mime.startsWith('audio/');
export function alternatives(p, ctx, inputs, sent, cwd, external) {
    if (!inputs)
        return;
    if (sent)
        check(sent.length === inputs.length, 'CHECK_VARIANTS');
    const seen = new Set();
    const rows = inputs.map(({ name, file }, i) => {
        if (sent)
            check(sent[i]?.name === name, 'CHECK_VARIANTS');
        const { digest, mime, bytes, made } = sent ? sent[i].media : keep(p, file, ctx, cwd, external);
        check(!seen.has(digest), 'SAME_VARIANT');
        seen.add(digest);
        return { name, media: { digest, mime, bytes }, made };
    });
    check(rows.every(row => audio(row.media) === audio(rows[0].media)), 'MIXED_MEDIA');
    return rows;
}
