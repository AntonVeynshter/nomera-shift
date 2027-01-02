import { VERSION } from '../version.mjs';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { alias, call, command, decode, fail, fits, line, maxInput, maxPiece, offered, project, uncertain } from './link-protocol.mjs';
export function sshArgs(name) {
    return ['-T', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
        '-o', 'PermitLocalCommand=no', '-o', 'ConnectTimeout=6', alias.parse(name), command];
}
export const ssh = (timeout = 20000) => (name, input, most = 2048) => new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArgs(name), { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const parts = [];
    let size = 0;
    const stop = () => { clearTimeout(timer); child.kill('SIGKILL'); reject(new Error('Unavailable')); };
    const timer = setTimeout(stop, input.length > maxInput || most > 2048 ? Math.max(timeout, 60000) : timeout);
    child.on('error', stop);
    child.stdin.on('error', () => { });
    child.stdout.on('data', (b) => { size += b.length; if (size > most)
        stop();
    else
        parts.push(b); });
    child.on('close', code => {
        clearTimeout(timer);
        try {
            if (code !== 0 || !size)
                throw new Error('Unavailable');
            resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
        }
        catch (e) {
            reject(e);
        }
    });
    child.stdin.end(input);
});
const invalid = () => fail('LINK_INVALID_REQUEST', 'Use link --help. Check the alias, project, action and JSON input.');
const reply = z.looseObject({ ok: z.boolean() });
export function connect(name, expected, send = ssh()) {
    alias.parse(name);
    project.parse(expected);
    return async (args) => {
        const data = call.safeParse(args);
        if (!data.success)
            return invalid();
        const { action, input } = data.data, large = action === 'picture', back = large && 'get' in input;
        const frame = line({ v: 1, project: expected, ...data.data });
        if (Buffer.byteLength(frame) > (large ? maxPiece : maxInput))
            return invalid();
        try {
            const result = reply.parse(decode(await send(name, frame, back ? maxPiece : 2048), back ? maxPiece : maxInput));
            return back || fits(result) ? result : uncertain();
        }
        catch {
            return uncertain();
        }
    };
}
const help = {
    ok: true, usage: 'link ALIAS PROJECT ACTION [--input JSON] or link ALIAS PROJECT mcp',
    note: 'With an explicit notes grant use note --input "take r1 studio export" or {line} in MCP.',
    setup: 'Ask the owner for a verified SSH alias and project ID. No local project is needed.',
    brief: 'Use {}, {me:true} or {task}. Read the task revision and generation before claiming.',
    directives: 'Use {task?} or {id}. Continue with after or with offset and snapshot for fragments.',
    delivery: 'Use inbox, relay {id,request,form,text} or respond {id,version,request,done:true}. Include relay:true for a relay.',
    claim: 'Use {task,revision,generation,request}. Save the returned fence.',
    report: 'Use {task,fence,result,evidence,next,mode,request}. Mode is renew or release.',
    arrive: 'Use {task,request} for your existing assignment.',
    look: 'With an explicit look grant: next {request}, submit {request,title or task,before,after} with picture paths here, note {request,task,text,ask}, turn {request,name,done?,back?}, suggest {request,task,reason}, list, show, answers, rules, and for shared things queue {resource}, take, renew, release.',
    owner: 'On the host: link allow NAME prints what to set up, link off NAME ends it, link host FILE answers for one key. See docs/second-computer.md.',
    retry: 'One new request ID per write. On connection loss retry identical input, including that ID.',
};
export async function linkCLI(args, send) {
    if (!args.length || (args.length === 1 && args[0] === '--help'))
        return help;
    const [name, expected, action, flag, json] = args;
    if (!name || !expected || !(args.length === 3 || (args.length === 5 && flag === '--input')))
        return invalid();
    try {
        const ask = connect(name, expected, send), short = action === 'note' && !json?.startsWith('{');
        const input = short ? { line: json } : JSON.parse(json ?? '{}');
        return action === 'submit' || action === 'send' ? await (await import('./look-far.mjs')).handIn(ask, input, { external: action === 'send' }) : await ask({ action, input });
    }
    catch {
        return invalid();
    }
}
export async function linkServer(name, expected, send) {
    const { Server } = await import('@modelcontextprotocol/server');
    const ask = connect(name, expected, send);
    const server = new Server({ name: 'shift-link', version: VERSION }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{
                name: 'shift_link', description: [help.brief, help.directives, help.delivery, help.claim, help.report, help.arrive, help.note, help.look, help.retry].join(' '),
                inputSchema: { type: 'object', additionalProperties: false, required: ['action'],
                    properties: { action: { type: 'string', enum: offered }, input: { type: 'object' } } },
            }] }));
    server.setRequestHandler('tools/call', async (request, ctx) => {
        const valid = request.params.name === 'shift_link' && Buffer.byteLength(JSON.stringify(ctx.mcpReq.id)) <= 128;
        const args = request.params.arguments;
        const result = !valid ? invalid() : args?.action === 'submit' || args?.action === 'send' ? await (await import('./look-far.mjs')).handIn(ask, args.input ?? {}, { external: args.action === 'send' })
            : await ask(args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.ok };
    });
    return server;
}
export async function linkMain(args, send) {
    if (args[0] === 'host' && args.length === 2)
        return (await import('./link-host.mjs')).host(args.slice(1));
    if ((args[0] === 'allow' || args[0] === 'off') && (args.length === 2 || args[2]?.startsWith('--')))
        return (await import('./link-setup.mjs')).setup(args);
    if (args.length === 3 && args[2] === 'mcp') {
        try {
            const { serveStdio, StdioServerTransport } = await import('@modelcontextprotocol/server/stdio');
            const server = await linkServer(args[0], args[1], send);
            const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 65536 });
            await serveStdio(() => server, { transport, onerror: () => { process.stderr.write(line(invalid())); } });
        }
        catch {
            process.stderr.write(line(invalid()));
            process.exitCode = 1;
        }
        return;
    }
    const result = await linkCLI(args, send);
    process.stdout.write(line(result));
    process.exitCode = result.ok ? 0 : 1;
}
