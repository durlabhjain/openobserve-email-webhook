import { readFileSync } from 'node:fs';
import path from 'node:path';
import Joi from 'joi';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const configText = Joi.string().trim().prefs({ convert: true });
const configInteger = Joi.number().integer().min(0).max(Number.MAX_SAFE_INTEGER);
const configSchema = Joi.object({
    expandJsonStrings: Joi.boolean().optional().default(false),
    unflatten: Joi.object({
        levels: configInteger.max(10).optional().default(0),
        separator: Joi.string().min(1).max(10).optional().default('_'),
    }).optional().default(),
    groups: Joi.object().pattern(Joi.string().min(1), Joi.array().items(Joi.string().min(1)).min(1)).optional().default({}),
    suppress: Joi.array().items(Joi.string().min(1)).optional().default([]),
    server: Joi.object({
        host: configText,
        port: configInteger.min(1).max(65535),
        idleTimeout: configInteger.max(255),
    }),
    smtp: Joi.object({
        host: configText,
        port: configInteger.min(1).max(65535),
        encryption: configText.lowercase().valid('ssltls', 'starttls', 'none'),
        auth: Joi.object({ user: configText, pass: Joi.string().pattern(/\S/) }).optional(),
        pool: Joi.boolean(),
        maxConnections: configInteger.min(1),
        connectionTimeout: configInteger,
        greetingTimeout: configInteger,
        socketTimeout: configInteger,
    }),
    email: Joi.object({
        from: configText.email({ tlds: { allow: false } }),
        to: configText.email({ tlds: { allow: false } }),
    }),
    webhook: Joi.object({ tokensFile: configText }),
}).prefs({ presence: 'required', convert: false, abortEarly: false, allowUnknown: false });

function readConfigFile(filename, optional = false) {
    let contents;
    try { contents = readFileSync(filename, 'utf8'); }
    catch (error) {
        if (optional && error.code === 'ENOENT') return {};
        throw new Error(`Cannot read configuration file: ${filename} (${error.code})`);
    }
    let value;
    try { value = JSON.parse(contents); }
    catch { throw new Error(`Invalid JSON in configuration file: ${filename}`); }
    if (!isObject(value)) throw new Error(`Configuration file must contain a JSON object: ${filename}`);
    return value;
}

function mergeConfig(base, overrides) {
    return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(overrides)])].map(key => {
        if (!Object.hasOwn(overrides, key)) return [key, base[key]];
        const value = overrides[key];
        // Group order determines precedence, so a local definition replaces the whole map.
        if (key === 'groups') return [key, value];
        return [key, Object.hasOwn(base, key) && isObject(base[key]) && isObject(value)
            ? mergeConfig(base[key], value) : value];
    }));
}

export function loadConfig(filename = path.join(import.meta.dir, '..', 'config.json')) {
    const directory = path.dirname(path.resolve(filename));
    const source = mergeConfig(readConfigFile(filename), readConfigFile(path.join(directory, 'config.local.json'), true));
    const { value, error } = configSchema.validate(source);
    if (error) {
        const issues = error.details.map(detail => `${detail.path.join('.')} (${detail.type})`);
        throw new Error(`Invalid configuration: ${issues.join('; ')}`);
    }
    const { server, smtp: { encryption, ...smtp }, email, webhook } = value;
    return {
        server: { hostname: server.host, port: server.port, idleTimeout: server.idleTimeout },
        email,
        expandJsonStrings: value.expandJsonStrings,
        unflatten: value.unflatten,
        groups: value.groups,
        suppress: value.suppress,
        tokensFile: path.resolve(directory, webhook.tokensFile),
        smtp: {
            ...smtp,
            secure: encryption === 'ssltls',
            requireTLS: encryption === 'starttls',
            ignoreTLS: encryption === 'none',
            disableFileAccess: true,
            disableUrlAccess: true,
        },
    };
}
