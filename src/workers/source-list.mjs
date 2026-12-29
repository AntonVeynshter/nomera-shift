import { z } from 'zod';
import { readValidatedSourceFile } from '../source-read.mjs';
import { check, guard } from './core.mjs';
import { displayPath, relativePath } from './file-patterns.mjs';
const field = z.string().trim().max(2048).default('');
const checksum = z.string().regex(/^[0-9a-f]{64}$/i).transform(s => s.toLowerCase());
const schema = z.object({
    path: field, paths: z.array(z.string().min(1)).max(8192).default([]),
    title: field, author: field, url: field, license: field, sale: field,
    sha256: z.union([checksum, z.literal('')]).default(''),
    hashes: z.record(z.string(), checksum).default({}),
});
const aliases = {
    file: 'path', filename: 'path', pattern: 'path', files: 'paths', artist: 'author', creator: 'author',
    creatorname: 'author', link: 'url', source: 'url', sourceurl: 'url', licence: 'license',
    commercial: 'sale', commercialuse: 'sale', name: 'title', hash: 'sha256',
};
function column(key) {
    const k = key.toLowerCase().replace(/[-_ ]/g, '');
    return Object.hasOwn(aliases, k) ? aliases[k] : k;
}
// Quoted fields can include the delimiter, doubled quotes and embedded newlines.
function separated(text, sep) {
    const rows = [];
    let row = [], value = '', quoted = false, closed = false;
    for (let i = 0; i <= text.length; i++) {
        const ch = text[i] ?? '\n';
        if (quoted) {
            if (ch === '"' && text[i + 1] === '"') {
                value += '"';
                i++;
            }
            else if (ch === '"') {
                closed = true;
                quoted = false;
            }
            else
                value += ch;
        }
        else if (ch === sep || ch === '\n' || ch === '\r') {
            row.push(value.trim());
            value = '';
            closed = false;
            if (ch !== sep) {
                if (row.some(Boolean))
                    rows.push(row);
                row = [];
            }
        }
        else if (ch === '"' && !value && !closed)
            quoted = true;
        else {
            check(!closed || /\s/u.test(ch), 'INVALID_SOURCE_TABLE');
            value += ch;
        }
    }
    check(!quoted, 'INVALID_SOURCE_TABLE');
    return rows;
}
function markdownRows(source) {
    const lines = source.split(/\r?\n/).map(s => s.trim());
    const cells = (s) => s.replace(/^\||\|$/g, '').split('|').map(v => v.trim());
    const isHeader = (s) => s.includes('|') &&
        cells(s).map(column).some(name => name === 'path' || name === 'paths');
    const tables = [];
    let index = 0;
    while (index < lines.length) {
        while (index < lines.length && !isHeader(lines[index]))
            index++;
        if (index >= lines.length)
            break;
        const headerLine = lines[index];
        const header = cells(headerLine);
        index++;
        const table = [header];
        const divider = index < lines.length ? cells(lines[index]) : undefined;
        if (divider && divider.every(s => /^:?-+:?$/.test(s))) {
            check(divider.length === header.length, 'INVALID_SOURCE_TABLE');
            index++;
        }
        else
            check(headerLine.startsWith('|'), 'SOURCE_HEADER_REQUIRED');
        while (index < lines.length) {
            const line = lines[index];
            if (!line) {
                index++;
                break;
            }
            if (isHeader(line))
                break;
            if (!line.includes('|'))
                check(false, 'INVALID_SOURCE_TABLE');
            const row = cells(line);
            // A final empty value can look like an optional closing bar.
            if (!line.startsWith('|') && line.endsWith('|') && row.length === header.length - 1)
                row.push('');
            table.push(row);
            index++;
        }
        tables.push(table);
    }
    return tables;
}
function records(text, file) {
    const source = text.replace(/^\uFEFF/, '').trim();
    if (/^[\[{]/.test(source)) {
        const json = JSON.parse(source);
        return Array.isArray(json) ? json : z.object({ sources: z.array(z.unknown()) }).parse(json).sources;
    }
    const markdown = /\.md$/i.test(file);
    if (markdown) {
        const tables = markdownRows(source);
        check(tables.length > 0, 'SOURCE_HEADER_REQUIRED');
        return tables.flatMap(rows => {
            const header = rows.shift()?.map(column);
            check(header && new Set(header).size === header.length && (header.includes('path') || header.includes('paths')), 'SOURCE_HEADER_REQUIRED');
            return rows.map(row => {
                check(row.length === header.length, 'INVALID_SOURCE_TABLE');
                return Object.fromEntries(header.map((h, i) => [h, row[i]]));
            });
        });
    }
    const rows = separated(source, source.split(/\r?\n/, 1)[0].includes('\t') ? '\t' : ',');
    const header = rows.shift()?.map(column);
    check(header && new Set(header).size === header.length && (header.includes('path') || header.includes('paths')), 'SOURCE_HEADER_REQUIRED');
    return rows.map(row => {
        check(row.length === header.length, 'INVALID_SOURCE_TABLE');
        return Object.fromEntries(header.map((h, i) => [h, row[i]]));
    });
}
export function sources(p, file) {
    const { bytes } = readValidatedSourceFile(p, { path: file });
    const data = records(new TextDecoder('utf-8', { fatal: true }).decode(bytes), file);
    check(data.length <= 10000, 'SPLIT_SOURCE_LIST');
    return data.map(item => {
        const row = z.record(z.string(), z.unknown()).parse(item);
        const pairs = Object.entries(row).map(([k, v]) => [column(k), v]);
        check(new Set(pairs.map(([k]) => k)).size === pairs.length, 'DUPLICATE_COLUMN');
        const fields = Object.fromEntries(pairs);
        if (typeof fields.paths === 'string')
            fields.paths = [fields.paths];
        const entry = schema.parse(fields);
        guard(entry);
        const labels = [entry.path, ...entry.paths].filter(Boolean).map(s => displayPath(p.root, s));
        const paths = labels.map(s => relativePath(p.root, s));
        check(paths.length && (!entry.sha256 || paths.length === 1 && !/[?*]/.test(paths[0])), 'SOURCE_PATH_REQUIRED');
        const hashes = new Map(Object.entries(entry.hashes).map(([name, value]) => [relativePath(p.root, name, false), value]));
        return { ...entry, paths, labels, hashes };
    });
}
// Recognize the same activities in answers, direct bans and predicates.
// Keep line breaks until after checking standalone NO answers.
const activity = String.raw `(?:commercial[\s-]+(?:uses?|distributions?|(?:re[ -]?)?sales?)|(?:re[ -]?)?sales?)`;
const subject = new RegExp('\\b' + activity + '\\b', 'gi');
const direct = new RegExp('\\b(?:no[\\s-]*|not\\s+for\\s+|neither\\s+)' + activity + '\\b', 'gi');
const limitNoun = /\b(?:restrictions?|constraints?|limit(?:ation)?s?|fees?|costs?|charges?|royalt(?:y|ies)|caps?)\b/i;
const scope = /\b(?:without|unless|until|if|when|where|except|for|in|on|across|under|by|at|with|while|outside|worldwide|of|from|to|pending|whatsoever|today|ever|anywhere|regardless|beyond|after|before|during|within|throughout)\b/i;
const prerequisite = /\b(?:permissions?|approvals?|consent|authori[sz]ations?|licen[cs]es?|clearance|registration|credit|attribution|fees?|royalt(?:y|ies)|payment|notice|notification|agreements?|contracts?|forms?|waivers?|signatures?|documents?|paperwork|proof|applications?|permits?|filings?|purchases?|subscriptions?|accounts?|requests?|releases?|certificates?)$/;
const answer = new RegExp("\\b" + activity + "\\s*[:=-]\\s*[\"'“”‘’]?no[\"'“”‘’]?(?=$|\\s|-\\s|[.,;!:()/\\[\\]|])", "gi");
const transitive = new RegExp("\\b(?:does\\s+not\\s+(?:allow|permit|authorize)|(?<!does not )(?:forbids?|prohibits?|disallows?|denies?))\\s+" + activity + "\\b", "i");
const noGrant = new RegExp("\\bno\\s+(?:permission|right|rights|license|licence)\\s+(?:is|are)\\s+granted\\s+for\\s+" + activity + "\\b", "i");
const gerund = /\b(?:selling|reselling|re-selling)(?:\s+(?:this\s+asset|the\s+file|the\s+artwork|the\s+original\s+model))?\s+(?:is|are)\s+(?:not\s+allowed|prohibited|not\s+permitted|forbidden|disallowed)\b/i;
const modalBan = /\b(?:may|must|shall|can|will)\s+(?:not|never)(?:\s+(?:ever|directly|commercially|freely))*\s+(?:sell|resell|re-sell|use|distribute)\b/i;
const passiveBan = /\b(?:may|must|shall|can|will)\s+(?:not|never)\s+be(?:\s+(?:ever|directly|commercially|freely))*\s+(?:sold|resold|re-sold|used|distributed)\b/i;
const cannotBan = /\bcannot\s+(?:\s*be\s+)?(?:\s*(?:ever|directly|commercially)\s+)?(?:sell|resell|re-sell|use|distribute|sold|resold|re-sold|used|distributed)\b/i;
const reverse = new RegExp("\\b(?:not (?:licensed|allowed|permitted|authori[sz]ed)|(?<!not )(?:prohibited|forbidden|banned|disallowed)) for " + activity + "\\b", "i");
function waived(tail) {
    const clause = tail.split(/[\r\n;,.!:|()[\]]/, 1)[0].trim();
    if (clause.startsWith('-'))
        return false;
    const coordinated = /^(?:and|or|plus|but)\b/.test(clause);
    const normalized = clause.replace(/^(?:and|or|plus|but)\b\s*/, '');
    const headOf = (s) => s.split(scope, 1)[0].split(/\b(?:and|or|plus|but)\b/, 1)[0].trim();
    const noun = headOf(normalized);
    if (coordinated)
        return limitNoun.test(noun) && !/\b(?:granted|denied|prohibited|forbidden)\b/.test(noun);
    if (limitNoun.test(noun) && !/\b(?:granted|denied|prohibited|forbidden)\b/.test(noun))
        return true;
    const required = /\b(?:required|needed|necessary|mandatory)\b/.exec(normalized);
    if (!required)
        return false;
    const phrase = normalized.slice(0, required.index).trim().replace(/ (?:is|are|will be|shall be)$/, '');
    const head = headOf(phrase);
    if (!phrase || !head || /\b(?:no|not|never|but|granted|allowed|denied|prohibited)\b/.test(phrase))
        return false;
    return prerequisite.test(head) || (head === phrase && /^[a-z]+(?:[ -][a-z]+)*$/.test(head));
}
const predicate = /^(?:(?:is|are|was|were|shall be|must be|will be|may be) )?(?:(?:strictly|expressly|explicitly|absolutely|hereby) )?(?:prohibited|forbidden|banned|denied|disallowed|(?:not |(?:shall|must|may|can|will) not be |cannot be )(?:allowed|permitted|authori[sz]ed|licensed|granted))\b/;
function commercialRefusal(license) {
    const text = license.normalize('NFKC').toLowerCase().replace(/[‐‑‒–—−]/gu, '-').replace(/[^\S\r\n]+/gu, ' ');
    const terms = text.replace(/\s+/gu, ' ');
    if (/\b(?:nc|non[- ]?commercial|personal use only)\b/.test(terms))
        return true;
    if (transitive.test(terms) || noGrant.test(terms) || gerund.test(terms) || modalBan.test(terms) || passiveBan.test(terms) || cannotBan.test(terms))
        return true;
    for (const match of text.matchAll(direct)) {
        const tail = text.slice(match.index + match[0].length);
        if (!waived(tail))
            return true;
    }
    for (const match of terms.matchAll(subject)) {
        const tail = terms.slice(match.index + match[0].length).trimStart().replace(/^[:=-] */, '');
        if (predicate.test(tail))
            return true;
    }
    // An answer may be qualified by a scope. A compound such as no-cost is not NO.
    for (const match of text.matchAll(answer)) {
        if (!waived(text.slice(match.index + match[0].length)))
            return true;
    }
    return reverse.test(terms) ||
        /\b(?:(?:may|must|shall|do|can|will) not|cannot|never|don['’]t|mustn['’]t|can['’]t) (?:(?:re[ -]?)?sell|be (?:re[ -]?)?sold)\b/.test(terms);
}
export function issues(source) {
    const problems = [];
    const missing = (s) => /^(?:|unknown|n\/a|tbd|none|[-?]+|not stated)$/i.test(s);
    if (missing(source.author))
        problems.push('author not stated');
    if (missing(source.url))
        problems.push('link not stated');
    else {
        let valid = false;
        try {
            const url = new URL(source.url);
            valid = ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
        }
        catch { /* Invalid evidence needs an owner decision. */ }
        if (!valid)
            problems.push('invalid link');
    }
    if (missing(source.license))
        problems.push('license not stated');
    // Normalize only for matching. Preserve the supplied wording in the attribution.
    const saleText = source.sale.normalize('NFKC').toLowerCase().replace(/[-_]+/gu, ' ').replace(/\s+/gu, ' ').trim();
    const saleDenied = /^(?:no|false|prohibited|forbidden|noncommercial|non commercial|denied|disallowed|banned|not allowed|not permitted)$/.test(saleText);
    const salePositive = /^(?:yes|true|allowed|permitted)$/.test(saleText);
    const denied = saleDenied || commercialRefusal(source.license);
    if (denied)
        problems.push('noncommercial restriction stated');
    else if (!salePositive || missing(source.license) ||
        /\b(?:unclear|unknown|unverified|pending)\b/i.test(source.license))
        problems.push('sale unclear');
    return problems;
}
