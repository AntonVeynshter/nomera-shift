import { VERSION } from '../version.mjs';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { alias, call, command, decode, fail, fits, line, maxInput, operation, project, uncertain } from './link-protocol.mjs';
export function sshArgs(name) {
    return ['-T', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
        '-o', 'PermitLocalCommand=no', '-o', 'ConnectTimeout=6', alias.parse(name), command];
}
const exchange = async (name, input) => {
    const r = spawnSync('ssh', sshArgs(name), {
        input, shell: false, windowsHide: true, timeout: 20000, killSignal: 'SIGKILL',
        maxBuffer: 4096, stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (r.error || r.status !== 0 || !r.stdout || r.stdout.length > 2048)
        throw new Error('Unavailable');
    return new TextDecoder('utf-8', { fatal: true }).decode(r.stdout);
};
const invalid = () => fail('LINK_INVALID_REQUEST', 'Use link --help. Check the alias, project, action and JSON input.');
const reply = z.looseObject({ ok: z.boolean() });
export function connect(name, expected, send = exchange) {
    alias.parse(name);
    project.parse(expected);
    return async (args) => {
        const data = call.safeParse(args);
        if (!data.success)
            return invalid();
        const frame = line({ v: 1, project: expected, ...data.data });
        if (Buffer.byteLength(frame) > maxInput)
            return invalid();
        try {
            const result = reply.parse(decode(await send(name, frame)));
            return fits(result) ? result : uncertain();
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
    retry: 'One new request ID per write. On connection loss retry identical input, including that ID.',
};
export async function linkCLI(args, send) {
    if (!args.length || (args.length === 1 && args[0] === '--help'))
        return help;
    const [name, expected, action, flag, json] = args;
    if (!name || !expected || !(args.length === 3 || (args.length === 5 && flag === '--input')))
        return invalid();
    try {
        return await connect(name, expected, send)({ action, input: action === 'note' ? { line: json } : JSON.parse(json ?? '{}') });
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
                name: 'shift_link', description: [help.brief, help.directives, help.delivery, help.claim, help.report, help.arrive, help.note, help.retry].join(' '),
                inputSchema: { type: 'object', additionalProperties: false, required: ['action'],
                    properties: { action: { type: 'string', enum: operation.options }, input: { type: 'object' } } },
            }] }));
    server.setRequestHandler('tools/call', async (request, ctx) => {
        const valid = request.params.name === 'shift_link' && Buffer.byteLength(JSON.stringify(ctx.mcpReq.id)) <= 128;
        const result = valid ? await ask(request.params.arguments) : invalid();
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.ok };
    });
    return server;
}
export async function linkMain(args, send) {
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
