// QR Model 2, version 4, level L. One byte segment in a single block.
// Keep this function self-contained for the local page. The caller supplies
// four white modules on each side and paints true cells black.
export function qr(text) {
    if (typeof text !== 'string' || !/^[\x20-\x7e]{1,78}$/.test(text))
        throw new RangeError('INVALID_QR_TEXT');
    // Mode 0100, eight length bits, then each byte straddles two codewords.
    const data = [0x40 | text.length >> 4];
    let high = text.length << 4 & 0xf0;
    for (let i = 0; i < text.length; i++) {
        const byte = text.charCodeAt(i);
        data.push(high | byte >> 4);
        high = byte << 4 & 0xf0;
    }
    data.push(high); // four zero bits terminate the segment
    for (let i = 0; data.length < 80; i++)
        data.push(i % 2 ? 0x11 : 0xec);
    // Multiply in GF(256), then form the polynomial with roots 1, 2, ...,
    // alpha^19. The remainder of data(x) * x^20 supplies the parity bytes.
    function multiply(a, b) {
        let product = 0;
        for (; b; b >>= 1) {
            if (b & 1)
                product ^= a;
            a <<= 1;
            if (a & 256)
                a ^= 0x11d;
        }
        return product;
    }
    const generator = [1];
    for (let root = 1; generator.length <= 20; root = multiply(root, 2)) {
        generator.push(0);
        for (let i = generator.length - 1; i > 0; i--)
            generator[i] ^= multiply(generator[i - 1], root);
    }
    const work = data.concat(Array(20).fill(0));
    for (let i = 0; i < data.length; i++) {
        const factor = work[i];
        for (let j = 0; j < generator.length; j++)
            work[i + j] ^= multiply(generator[j], factor);
    }
    const stream = data.concat(work.slice(80));
    const side = 33;
    const square = () => Array.from({ length: side }, () => Array(side).fill(false));
    const reserved = square(), cells = square();
    const fix = (x, y, value) => {
        reserved[y][x] = true;
        cells[y][x] = value;
    };
    for (const [cx, cy] of [[3, 3], [29, 3], [3, 29], [26, 26]]) {
        const alignment = cx === 26, radius = alignment ? 2 : 4;
        for (let y = Math.max(0, cy - radius); y <= Math.min(32, cy + radius); y++)
            for (let x = Math.max(0, cx - radius); x <= Math.min(32, cx + radius); x++) {
                const d = Math.max(Math.abs(x - cx), Math.abs(y - cy));
                fix(x, y, alignment ? d !== 1 : d <= 1 || d === 3);
            }
    }
    for (let i = 8; i <= 24; i++) {
        fix(6, i, i % 2 === 0);
        fix(i, 6, i % 2 === 0);
    }
    fix(8, 25, true);
    // Format bits appear twice, protected by the degree-ten BCH polynomial.
    function format(mask) {
        const prefix = (8 | mask) << 10; // level L is 01
        let remainder = prefix;
        for (let k = 14; k >= 10; k--)
            if (remainder & 1 << k)
                remainder ^= 0x537 << (k - 10);
        const bits = (prefix | remainder) ^ 0x5412;
        for (let i = 0; i < 15; i++) {
            const dark = !!(bits & 1 << i);
            if (i < 8)
                fix(8, i < 6 ? i : i + 1, dark);
            else
                fix(i === 8 ? 7 : 14 - i, 8, dark);
            if (i < 8)
                fix(32 - i, 8, dark);
            else
                fix(8, 18 + i, dark);
        }
    }
    format(0);
    // Two columns at a time, starting at bottom right. The seven cells
    // following the last parity byte contain masked zero bits.
    const payload = [];
    for (let right = 32, step = -1; right > 0; right -= 2, step = -step) {
        if (right === 6)
            right--;
        for (let y = step < 0 ? 32 : 0; y >= 0 && y < side; y += step)
            for (let x = right; x >= right - 1; x--)
                if (!reserved[y][x]) {
                    const i = payload.length, byte = stream[i >> 3] ?? 0;
                    payload.push({ x, y, dark: !!(byte & 128 >> (i % 8)) });
                }
    }
    // Penalize long runs and finder-like ratios. Quiet margins count as
    // light space beside a finder, but never as part of a long run.
    function line(row) {
        const runs = [0];
        for (const dark of row) {
            if (dark === (runs.length % 2 === 0))
                runs[runs.length - 1]++;
            else
                runs.push(1);
        }
        let score = runs.reduce((sum, n) => sum + (n >= 5 ? n - 2 : 0), 0);
        if (runs.length % 2 === 0)
            runs.push(0);
        runs[0] += side;
        runs[runs.length - 1] += side;
        for (let i = 1; i + 5 < runs.length; i += 2) {
            const unit = runs[i];
            if (runs[i + 1] !== unit || runs[i + 2] !== unit * 3 || runs[i + 3] !== unit || runs[i + 4] !== unit)
                continue;
            const left = runs[i - 1], right = runs[i + 5];
            if (left >= unit * 4 && right >= unit)
                score += 40;
            if (right >= unit * 4 && left >= unit)
                score += 40;
        }
        return score;
    }
    function penalty() {
        let score = 0, dark = 0;
        for (let y = 0; y < side; y++) {
            const row = cells[y];
            score += line(row) + line(cells.map(r => r[y]));
            for (let x = 0; x < side; x++) {
                const value = row[x];
                if (value)
                    dark++;
                if (x && y && row[x - 1] === value && cells[y - 1][x] === value && cells[y - 1][x - 1] === value)
                    score += 3;
            }
        }
        return score + 10 * Math.floor(Math.abs(20 * dark / (side * side) - 10));
    }
    const masks = [
        (x, y) => (x + y) % 2 === 0,
        (_, y) => y % 2 === 0,
        x => x % 3 === 0,
        (x, y) => (x + y) % 3 === 0,
        (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
        (x, y) => x * y % 2 + x * y % 3 === 0,
        (x, y) => (x * y % 2 + x * y % 3) % 2 === 0,
        (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0,
    ];
    let best = Infinity, result = [];
    masks.forEach((invert, index) => {
        format(index);
        for (const { x, y, dark } of payload)
            cells[y][x] = dark !== invert(x, y);
        const score = penalty();
        if (score < best) {
            best = score;
            result = cells.map(row => row.slice());
        }
    });
    return result;
}
