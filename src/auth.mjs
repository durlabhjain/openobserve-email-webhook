import { readFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest();

export function loadTokens(filename) {
    const tokens = readFileSync(filename, 'utf8').split(/\r?\n/).map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));
    if (!tokens.length || tokens.some(token => !/^[A-Za-z0-9._~+/-]{32,}=*$/.test(token))) {
        throw new Error('Token file must contain bearer tokens of at least 32 characters, one per line');
    }
    return [...new Set(tokens)].map(digest);
}

export function isAuthorized(authorization, tokenHashes) {
    const token = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization || '')?.[1];
    const candidate = digest(token || '');
    let authorized = false;
    for (const hash of tokenHashes) authorized = timingSafeEqual(candidate, hash) || authorized;
    return Boolean(token) && authorized;
}
