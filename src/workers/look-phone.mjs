// A separate, temporary upload listener. It receives a fixed form and a write
// callback. It has no project reader, owner actions or access to the board.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { opens } from './look-check.mjs';
import { verifyCapture } from './look-capture-store.mjs';
const limit = 12 * 1024 * 1024;
const lifetime = 10 * 60000, heartbeat = 75000;
const local = (ip) => isIPv4(ip) && (ip === '127.0.0.1' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
function duration(value, maximum) {
    if (value === undefined)
        return maximum;
    if (!Number.isSafeInteger(value) || value <= 0)
        throw Error('Invalid upload duration');
    return Math.min(value, maximum);
}
function header(req, name) {
    const values = req.headersDistinct[name];
    return values?.length === 1 ? values[0] : undefined;
}
async function body(req) {
    const parts = [];
    let size = 0;
    for await (const part of req.iterator({ destroyOnReturn: false })) {
        if (!Buffer.isBuffer(part) || (size += part.length) > limit)
            return;
        parts.push(part);
    }
    if (req.complete && size)
        return Buffer.concat(parts, size);
}
export async function receive(address, html, save, options = {}) {
    if (!local(address))
        throw Error('A private IPv4 address is required');
    const ttl = duration(options.ttl, lifetime), idle = duration(options.idle, heartbeat);
    const key = randomBytes(32).toString('base64url'), expected = Buffer.from('Bearer ' + key);
    const sockets = new Set();
    let host = '', open = true, busy = false, timer;
    const until = Date.now() + ttl, deadline = performance.now() + ttl;
    let unattended = performance.now() + idle;
    const left = () => Math.min(until - Date.now(), Math.min(deadline, unattended) - performance.now());
    // Close the listening socket first. Only the successful request may finish
    // sending its empty response. A slow or incomplete upload cannot keep us open.
    function stop(responding) {
        if (!open)
            return;
        open = false;
        clearTimeout(timer);
        server.close();
        for (const socket of sockets)
            if (socket !== responding)
                socket.destroy();
        if (responding) {
            const grace = setTimeout(() => responding.destroy(), 1000);
            responding.once('close', () => clearTimeout(grace));
        }
    }
    function live() {
        if (open && left() <= 0)
            stop();
        return open;
    }
    function arm() {
        clearTimeout(timer);
        if (live())
            timer = setTimeout(arm, Math.max(1, Math.ceil(left())));
    }
    // Only the owner's page calls this. Phone requests never extend either limit.
    function touch() {
        if (!live())
            return;
        unattended = performance.now() + idle;
        arm();
    }
    const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 60000 }, async (req, res) => {
        res.setHeader('Connection', 'close');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        const refuse = () => {
            if (!res.headersSent && !res.destroyed)
                res.writeHead(400).end();
        };
        try {
            if (!live() || header(req, 'host') !== host)
                return refuse();
            if (req.method === 'GET' && req.url === '/') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
                return;
            }
            if (req.method !== 'POST' || req.url !== '/send' || busy ||
                header(req, 'origin') !== 'http://' + host || req.headers['content-encoding'] !== undefined)
                return refuse();
            const supplied = Buffer.from(header(req, 'authorization') ?? '');
            if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
                return refuse();
            const mime = header(req, 'content-type'), size = header(req, 'content-length');
            if ((mime !== 'image/png' && mime !== 'image/jpeg') || (size !== undefined && Number(size) > limit))
                return refuse();
            const encoded = header(req, 'x-shift-words') ?? '', decoded = decodeURIComponent(encoded), words = decoded.trim();
            if (!words || decoded.length > 500 || /\p{Cc}/u.test(decoded) || encodeURIComponent(decoded) !== encoded)
                return refuse();
            // Only one authenticated body can be in memory. Refused input leaves the
            // key usable. Once validation succeeds, consume it before calling save.
            busy = true;
            try {
                const bytes = await body(req);
                if (!bytes || !live())
                    return refuse();
                verifyCapture(bytes, mime);
                if (!opens(bytes, mime) || !live())
                    return refuse();
                stop(req.socket);
                save(bytes, mime, words);
                res.writeHead(204).end();
            }
            finally {
                busy = false;
            }
        }
        catch {
            refuse();
        }
    });
    server.maxConnections = 12;
    server.setTimeout(15000);
    server.on('connection', socket => {
        if (!open) {
            socket.destroy();
            return;
        }
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    });
    const closed = new Promise(resolve => server.once('close', resolve));
    await new Promise((ready, fail) => {
        server.once('error', fail);
        server.listen(0, address, () => { server.off('error', fail); ready(); });
    });
    server.on('error', () => stop());
    const endpoint = server.address();
    if (!endpoint || typeof endpoint === 'string' || endpoint.address !== address) {
        stop();
        throw Error('Upload address unavailable');
    }
    host = address + ':' + endpoint.port;
    arm();
    return { url: 'http://' + host + '/#' + key, until, touch, close: () => stop(), closed };
}
