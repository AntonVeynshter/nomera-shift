import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { privateSourceReason, resolveSourceDeniedPaths } from '../source-policy.mjs';
import { requireExecutionBudget } from '../execution-context.mjs';
import { check, guard } from './core.mjs';
import { z } from 'zod';
const paths = z.array(z.string().min(1));
const policy = z.object({ roots: paths.default([]), files: paths.default([]), deniedPaths: paths.default([]) });
const known = /(?:^|[/. _-])(?:secrets?|credentials?|passwords?|tokens?|private[-_]?key|api[-_]?key|auth|\.env)(?:$|[/. _-])|\.(?:pem|key|p8|gpg|asc|sqlite(?:-wal|-shm)?|db)$/iu;
const same = (left, right) => relative(left, right) === '';
function contains(root, file) {
    const part = relative(root, file);
    return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}
// Grants and exclusions are evaluated on each operation, including saved report reads.
export function visibility(p, ctx, required) {
    check(!required || p.sourceRead, 'SOURCE_READ_NOT_CONFIGURED');
    const config = policy.parse(p.sourceRead ?? {});
    const roots = config.roots.map(r => resolve(p.root, r));
    const files = config.files.map(r => resolve(p.root, r));
    const deny = [p.privateRoot, ...resolveSourceDeniedPaths(p.root, config.deniedPaths, { operationContext: ctx })];
    return (name, dir = false) => {
        if (!name || isAbsolute(name) || /[\p{Cc}:?*]/u.test(name))
            return false;
        const parts = name.replaceAll('\\', '/').split('/');
        if (parts.some(part => !part || part === '.' || part === '..' || /[ .]$/.test(part) || privateSourceReason(part)))
            return false;
        if (known.test(parts.join('/')))
            return false;
        try {
            guard(name);
        }
        catch {
            return false;
        }
        const path = resolve(p.root, ...parts);
        if (!contains(p.root, path) || deny.some(d => contains(d, path)))
            return false;
        return !p.sourceRead || roots.some(root => contains(root, path)) || (!dir && files.some(file => same(file, path)));
    };
}
export function checkedPath(p, name) {
    const path = resolve(p.root, name);
    check(contains(p.root, path) && !same(p.root, path), 'OUTSIDE_PROJECT');
    let current = p.root;
    for (const part of relative(p.root, path).split(sep)) {
        current = resolve(current, part);
        check(!lstatSync(current).isSymbolicLink(), 'LINKED_PATH');
    }
    check(same(realpathSync.native(path), path), 'LINKED_PATH');
    return path;
}
// No file content is returned or cached. Never follow a changed identity through a link.
export function fingerprint(p, name, ctx) {
    const path = checkedPath(p, name);
    const before = lstatSync(path, { bigint: true });
    check(before.isFile() && before.nlink === 1n, 'UNSUPPORTED_FILE');
    const fd = openSync(path, 'r');
    try {
        const verify = () => {
            const stat = fstatSync(fd, { bigint: true });
            check(stat.isFile() && stat.nlink === 1n && before.dev === stat.dev && before.ino === stat.ino &&
                before.size === stat.size && before.mtimeNs === stat.mtimeNs && before.ctimeNs === stat.ctimeNs, 'FILE_CHANGED');
        };
        verify();
        const hash = createHash('sha256');
        const block = Buffer.allocUnsafe(Math.min(256 * 1024, Number(before.size) + 1));
        let size = 0;
        for (;;) {
            requireExecutionBudget(ctx);
            const n = readSync(fd, block, 0, block.length, null);
            if (!n)
                break;
            size += n;
            hash.update(block.subarray(0, n));
        }
        verify();
        const end = lstatSync(checkedPath(p, name), { bigint: true });
        check(before.dev === end.dev && before.ino === end.ino && BigInt(size) === before.size, 'FILE_CHANGED');
        return { size, sha256: hash.digest('hex') };
    }
    finally {
        closeSync(fd);
    }
}
