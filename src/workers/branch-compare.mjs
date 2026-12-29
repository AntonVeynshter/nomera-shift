import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { requireExecutionBudget } from '../execution-context.mjs';
import { check } from './core.mjs';
import { relativePath } from './file-patterns.mjs';
export function branchName(name) {
    const clean = name.replaceAll('\\', '/').replace(/^refs\/heads\//, '');
    check(clean && !clean.startsWith('-') && !clean.startsWith('refs/') && clean !== '@' &&
        !/[\s~^:?*\[]/u.test(clean) && !clean.includes('..') && !clean.includes('@{') &&
        clean.split('/').every(p => p && !p.startsWith('.') && !p.endsWith('.') && !p.endsWith('.lock')), 'INVALID_BRANCH');
    return clean;
}
export function localGit(root, context) {
    check(existsSync(join(root, '.git')), 'GIT_PROJECT_REQUIRED');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    env.GIT_NO_LAZY_FETCH = '1';
    env.GIT_TERMINAL_PROMPT = '0';
    const git = (args, code = 'GIT_COMPARE_FAILED') => {
        const out = spawnSync('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], {
            cwd: root, env, windowsHide: true, timeout: Math.max(1, Math.floor(requireExecutionBudget(context))),
            maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
        });
        requireExecutionBudget(context);
        check(!out.error && out.status === 0, out.error?.message.includes('ENOBUFS') ? 'GIT_OUTPUT_LIMIT' : code);
        const result = out.stdout.toString('utf8');
        check(Buffer.from(result).equals(out.stdout), 'GIT_PATH_ENCODING');
        return result;
    };
    const top = git(['rev-parse', '--show-toplevel']).trimEnd();
    check(realpathSync.native(top) === realpathSync.native(root), 'GIT_PROJECT_REQUIRED');
    return git;
}
export function compare(root, left, right, context) {
    const git = localGit(root, context);
    const resolve = (branch) => git(['rev-parse', '--verify', '--end-of-options',
        'refs/heads/' + branch + '^{commit}'], 'BRANCH_NOT_FOUND').trim();
    const a = resolve(left), b = resolve(right);
    const base = git(['merge-base', '--all', a, b], 'NO_COMMON_BASE').trim();
    check(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base), 'AMBIGUOUS_BASE');
    function edits(head) {
        const fields = git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative',
            '--ignore-submodules=none', '--find-renames', '--name-status', '-z', base, head, '--']).split('\0');
        const result = new Map();
        check(fields.pop() === '', 'GIT_DIFF_INVALID');
        for (let i = 0; i < fields.length;) {
            const status = fields[i++], path = fields[i++];
            const moved = /^[RC]/.test(status);
            const next = moved ? fields[i++] : path;
            check(status && next && path && !/[?*]/.test(path + next), 'GIT_PATH_UNSUPPORTED');
            const edit = { status, path: next, ...(moved && { from: path }) };
            for (const key of new Set([relativePath(root, path, false), relativePath(root, next, false)])) {
                const list = result.get(key) ?? [];
                list.push(edit);
                result.set(key, list);
            }
        }
        return result;
    }
    return { base, left: { branch: left, commit: a, edits: edits(a) }, right: { branch: right, commit: b, edits: edits(b) } };
}
