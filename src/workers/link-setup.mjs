// For the owner of the project, on the computer that has it: one file per other computer says what it may do.
// Nothing is started, opened or installed here. The printed line does nothing until the owner adds it to SSH.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { options, Plain, program, project } from './look-cli.mjs';
import { hint } from './look-help.mjs';
import { reason } from './core.mjs';
import { inside } from './look-media.mjs';
const host = fileURLToPath(new URL('./link-host.mjs', import.meta.url)), windows = process.platform === 'win32';
const name = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;
// The key file keeps a backslash as it is, except in front of a quote. The shell of the account then sees ordinary quotes.
const word = (path) => {
    if (/["$`%!\r\n]/.test(path))
        throw new Plain('This path cannot be written into a key line: ' + path);
    return /[^\w./\\:@+-]/.test(path) ? '\\"' + path + '\\"' : path;
};
export const keyLine = (grant, launcher) => 'restrict,command="' + (launcher ? word(launcher) + ' link host ' + word(grant) : [process.execPath, host, grant].map(word).join(' ')) + '"';
export function setup(args) {
    try {
        const o = options(args.slice(1), [], ['project', 'folder', 'program']), who = o.rest[0] ?? '';
        if (o.rest.length !== 1 || !name.test(who))
            throw new Plain('Use: ' + program + ' link ' + args[0] + ' NAME   (letters, digits, - and _)');
        const folder = o.text('folder') ?? join(homedir(), '.shift-links'), file = join(folder, who + '.json');
        if (args[0] === 'off') {
            if (!existsSync(file))
                throw new Plain('No such link: ' + file);
            const grant = JSON.parse(readFileSync(file, 'utf8'));
            writeFileSync(file + '.new', JSON.stringify({ ...grant, enabled: false }, null, 2) + '\n', { mode: 0o600 });
            renameSync(file + '.new', file);
            console.log('Off: ' + who + '. The next call from there is refused, a call already running may finish.\nTo remove it for good, delete its line from the SSH key file and ' + file + '.');
            return;
        }
        const launcher = o.text('program');
        if (launcher && !(isAbsolute(launcher) && existsSync(launcher)))
            throw new Plain('--program needs the full path of an installed launcher.');
        const p = project(o.text('project')), root = realpathSync.native(p.root);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const path = join(realpathSync.native(folder), who + '.json');
        if (inside(root, path))
            throw new Plain('Keep this file outside the project, where agents do not work.');
        if (existsSync(path))
            throw new Plain('There is already a link with this name: ' + path + '\nTurn it off with "' + program + ' link off ' + who + '" or choose another name.');
        writeFileSync(path, JSON.stringify({ enabled: true, project: p.projectId, root, sessionUuid: randomUUID(), name: who, access: 'work', look: true }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        console.log('Written: ' + path + '\nIt does nothing yet. Put this in one line into the SSH key file, followed by the public key of the other computer:\n\n' +
            keyLine(path, launcher) + ' PUBLIC_KEY\n\nWith this line the key can only call Shift for the project "' + p.projectId + '". No shell, no files, no other command.' +
            (launcher ? '' : '\nIt names this exact copy of Shift. After an update write it anew, or use --program with a launcher that stays.') +
            (windows ? '\nFor an administrator account the key file is C:\\ProgramData\\ssh\\administrators_authorized_keys.' : '') +
            '\nThen, on the other computer in its copy of the project:\n  ' + 'connect --link ALIAS:' + p.projectId +
            '\nTurn it off: ' + program + ' link off ' + who + (o.text('folder') ? ' --folder ' + folder : ''));
    }
    catch (e) {
        process.stderr.write((e instanceof Plain ? e.message : hint(reason(e)) ?? 'Shift stopped: ' + reason(e)) + '\n');
        process.exitCode = 1;
    }
}
