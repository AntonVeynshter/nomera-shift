// One foreground page on this computer only. Closing the command closes the page.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { language } from './look-language.mjs';
import { page } from './look-view.mjs';
const limit = 64 * 1024, pictureLimit = 12 * 1024 * 1024;
async function body(req, limit) {
    const parts = [];
    let size = 0;
    for await (const part of req) {
        size += part.length;
        if (size > limit)
            throw Error('Too large');
        parts.push(part);
    }
    return Buffer.concat(parts);
}
export async function serve(source, port = 0) {
    // The random address keeps other pages and other local users from guessing it.
    const route = '/' + randomBytes(18).toString('base64url');
    let host = '';
    const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000 }, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('X-Frame-Options', 'DENY');
        const send = (code, type, value) => res.writeHead(code, { 'Content-Type': type }).end(value);
        try {
            const url = req.url ?? '';
            if (req.headers.host !== host || (url !== route && !url.startsWith(route + '/'))) {
                send(404, 'text/plain', 'Not found');
                return;
            }
            const rest = url.slice(route.length);
            const tr = language(req.headers['x-shift-language']);
            if (req.method === 'GET' && !rest)
                return void send(200, 'text/html; charset=utf-8', page(randomBytes(16).toString('base64')));
            if (req.method === 'GET' && rest === '/state') {
                const board = source.state(tr);
                // The clock moves on every read. Leave it out of the change check.
                const tag = '"' + createHash('sha256').update(JSON.stringify({ ...board, now: 0 })).digest('base64url') + '"';
                res.setHeader('ETag', tag);
                if (req.headers['if-none-match'] === tag)
                    return void res.writeHead(304).end();
                return void send(200, 'application/json', JSON.stringify(board));
            }
            if (req.method === 'GET' && rest === '/usage' && source.usage)
                return void send(200, 'application/json', JSON.stringify(source.usage()));
            if (req.method === 'GET' && rest === '/overview' && source.overview)
                return void send(200, 'application/json', JSON.stringify(source.overview(tr)));
            if (req.method === 'GET' && rest.startsWith('/task?task=') && source.detail) {
                const key = new URLSearchParams(rest.slice(6)).get('task');
                const found = key && key.length <= 200 && source.detail(key, tr);
                if (!found)
                    return void send(404, 'text/plain', 'Task not found');
                return void send(200, 'application/json', JSON.stringify(found));
            }
            const shot = req.method === 'GET' && /^\/shot\/([a-f0-9]{64})$/.exec(rest);
            if (shot) {
                const found = source.shot(shot[1]);
                if (!found)
                    return void send(404, 'text/plain', 'Not found');
                res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
                const total = found.bytes.length, range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
                if (!range) {
                    res.setHeader('Accept-Ranges', 'bytes');
                    return void send(200, found.mime, found.bytes);
                }
                // Browsers ask for parts of a video before they show it.
                const from = Number(range[1]), to = Math.min(total - 1, range[2] ? Number(range[2]) : total - 1);
                if (from > to)
                    return void send(416, 'text/plain', '');
                res.setHeader('Content-Range', 'bytes ' + from + '-' + to + '/' + total);
                return void send(206, found.mime, found.bytes.subarray(from, to + 1));
            }
            if (req.method === 'POST' && rest === '/phone' && source.phone && req.headers.origin === 'http://' + host &&
                /^(application\/json|text\/plain)(; *charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
                const request = JSON.parse((await body(req, 1024)).toString('utf8'));
                // Only a stop beacon may use plain text. Opening requires a local JSON request.
                if (request?.action !== 'stop' && req.headers['content-type'] !== 'application/json')
                    return void send(404, 'text/plain', 'Not found');
                return void send(200, 'application/json', JSON.stringify(await source.phone(request, tr)));
            }
            if (req.method === 'POST' && rest === '/draft' && source.draft && req.headers.origin === 'http://' + host &&
                req.headers['content-type'] === 'application/json') {
                try {
                    const data = JSON.parse((await body(req, 65536)).toString('utf8'));
                    return void send(200, 'application/json', JSON.stringify(source.draft(data)));
                }
                catch {
                    return void send(400, 'application/json', JSON.stringify({ ok: false }));
                }
            }
            if (req.method === 'POST' && rest === '/do' && req.headers.origin === 'http://' + host &&
                req.headers['content-type'] === 'application/json') {
                const bytes = await body(req, limit);
                const input = JSON.parse(bytes.toString('utf8'));
                // Only a group of individually signed decisions needs the larger envelope.
                if (bytes.length > 16384 && input?.do !== 'batch')
                    throw Error('Too large');
                const reply = source.act(input, tr), id = req.headers['x-shift-draft'];
                if (reply.ok && !reply.say && typeof id === 'string') {
                    try {
                        source.draft?.({ action: 'discard', id }, input);
                    }
                    catch { /* The answer was already committed. */ }
                }
                return void send(200, 'application/json', JSON.stringify(reply));
            }
            if (req.method === 'POST' && rest === '/capture' && source.capture && req.headers.origin === 'http://' + host &&
                (req.headers['content-type'] === 'image/png' || req.headers['content-type'] === 'image/jpeg')) {
                try {
                    const picture = source.capture(await body(req, pictureLimit), req.headers['content-type']);
                    return void send(200, 'application/json', JSON.stringify({ picture }));
                }
                catch {
                    return void send(400, 'application/json', JSON.stringify({ ok: false, say: tr('badMedia') }));
                }
            }
            // The copy with the person's marks, drawn by the page itself. It counts only together with the answer that names it.
            if (req.method === 'POST' && rest === '/marked' && source.marked && req.headers.origin === 'http://' + host && req.headers['content-type'] === 'image/jpeg')
                return void send(200, 'application/json', JSON.stringify({ picture: source.marked(await body(req, pictureLimit)) }));
            send(404, 'text/plain', 'Not found');
        }
        catch {
            if (!res.headersSent)
                send(500, 'text/plain', 'Shift could not read the project. Try again.');
            else
                res.end();
        }
    });
    server.maxConnections = 32;
    await new Promise((ok, fail) => {
        server.once('error', fail);
        server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string')
        throw Error('No local address');
    host = '127.0.0.1:' + address.port;
    const closed = new Promise(ok => server.once('close', ok));
    const close = () => { server.close(); server.closeAllConnections(); };
    return { url: 'http://' + host + route, close, closed };
}
// Starts the default browser and never waits for it. A missing browser only means a manual click.
export function openBrowser(url) {
    const [command, ...args] = process.platform === 'darwin' ? ['open', url]
        : process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
    try {
        const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
        child.on('error', () => { });
        child.unref();
    }
    catch { /* The printed address still works. */ }
}
