// Only the local owner page holds this controller. The receiver never gets a
// project, an owner URL, a read action, a decision action or the agent gateway.
import { language } from './look-language.mjs';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { z } from 'zod';
import { receive } from './look-phone.mjs';
import { phonePage } from './look-phone-view.mjs';
import { qr } from './look-qr.mjs';
const command = z.union([
    z.strictObject({ action: z.literal('start') }),
    z.strictObject({ action: z.enum(['touch', 'stop']), id: z.uuid() }),
]);
// Prefer a physical Wi-Fi or Ethernet interface. Never bind a wildcard,
// multicast, public, tunnel or bridge address. No network discovery traffic.
function home() {
    const choices = Object.entries(networkInterfaces()).flatMap(([name, list]) => {
        if (/^(lo\d*|veth|tap|tun|utun|docker|bridge|vbox|vmnet)|hyper-v|virtual|vpn|tailscale|wireguard/i.test(name))
            return [];
        return (list ?? []).filter(a => a.family === 'IPv4' && !a.internal &&
            /^(?:192\.168|10\.\d+|172\.(?:1[6-9]|2\d|3[01]))\./.test(a.address))
            .map(a => ({ address: a.address, score: (/wi-?fi|wlan|^wl|^en0$/i.test(name) ? 4 : 0) +
                (a.address.startsWith('192.168.') ? 2 : 0) + (/ethernet|^en/i.test(name) ? 1 : 0) }));
    });
    return choices.sort((a, b) => b.score - a.score)[0]?.address;
}
export function intake(save, test) {
    let active, previous;
    let opening, stopped = false;
    function finish(current) {
        if (active !== current)
            return;
        previous = { id: current.id, received: current.received };
        active = undefined;
    }
    async function close() {
        stopped = true;
        const port = active?.port ?? await opening?.catch(() => undefined);
        port?.close();
        await port?.closed;
    }
    async function control(raw, tr = language()) {
        const result = command.safeParse(raw);
        if (!result.success || stopped)
            return { ok: false };
        const a = result.data;
        if (a.action !== 'start') {
            if (!active?.port || active.id !== a.id)
                return { ok: true, active: false, received: previous?.id === a.id && previous.received };
            const current = active, port = active.port;
            if (a.action === 'stop' || current.received || Date.now() >= port.until) {
                port.close();
                await port.closed;
                finish(current);
                return { ok: true, active: false, received: current.received };
            }
            port.touch();
            return { ok: true, active: true, received: false };
        }
        if (active)
            return { ok: false, say: tr('phoneAlready') };
        const current = { id: randomUUID(), received: false };
        active = current;
        try {
            const address = test || process.env.NOMERA_SHIFT_TEST_ROOT ? '127.0.0.1' : home();
            if (!address) {
                finish(current);
                return { ok: false, say: tr('homeMissing') };
            }
            opening = receive(address, phonePage(), (bytes, mime, words) => {
                if (stopped || current !== active)
                    throw Error();
                save(bytes, mime, words);
                current.received = true;
            });
            const port = current.port = await opening;
            void port.closed.then(() => finish(current));
            if (stopped) {
                port.close();
                return { ok: false };
            }
            return { ok: true, id: current.id, url: port.url, until: port.until, modules: qr(port.url) };
        }
        catch {
            current.port?.close();
            finish(current);
            return { ok: false, say: tr('phoneFailed') };
        }
        finally {
            opening = undefined;
        }
    }
    return { control, close };
}
