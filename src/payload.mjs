import Joi from 'joi';

export const REQUIRED_META_FIELDS = ['alert_name', 'org_name', 'stream_name'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const recipientSchema = Joi.string().trim().email({ tlds: { allow: false } }).allow('', null, '{to}');

export function resolveRecipient(payload, fallback) {
    const to = payload.to?.trim();
    return to && to !== '{to}' ? to : fallback;
}

export function validatePayload(payload) {
    if (!isObject(payload) || !isObject(payload.subject_meta) || !Array.isArray(payload.rows)) {
        return 'Expected an object with subject_meta object and rows array';
    }
    if (recipientSchema.validate(payload.to).error) return 'to must be a single valid email address';
    for (const key of REQUIRED_META_FIELDS) {
        const value = payload.subject_meta[key];
        if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\r\n\x00-\x1f\x7f]/.test(value)) {
            return `subject_meta.${key} must be a nonempty string of at most 200 characters without control characters`;
        }
    }
    return null;
}

function expandValue(value, expandJsonStrings) {
    if (expandJsonStrings && typeof value === 'string') {
        const candidate = value.trim();
        if ((candidate.startsWith('{') && candidate.endsWith('}')) ||
            (candidate.startsWith('[') && candidate.endsWith(']'))) {
            try { return JSON.parse(candidate); }
            catch { return value; }
        }
    }
    return value;
}

// Reverses OpenObserve's ingest flattening for display: fields sharing a prefix,
// such as request_method and request_path, become request: { method, path }.
// A prefix is nested only when two or more fields share it and no field is named
// exactly the prefix, so a lone snake_case name like trace_id stays as it is.
function unflattenEntries(entries, levels, separator) {
    if (levels < 1) return entries;
    const groups = new Map();
    for (const [key] of entries) {
        const index = key.indexOf(separator);
        if (index < 1 || index + separator.length >= key.length) continue;
        const prefix = key.slice(0, index);
        groups.set(prefix, (groups.get(prefix) ?? 0) + 1);
    }
    const names = new Set(entries.map(([key]) => key));
    const nested = new Map();
    const result = [];
    for (const [key, value] of entries) {
        const index = key.indexOf(separator);
        const prefix = index < 1 || index + separator.length >= key.length ? null : key.slice(0, index);
        if (prefix === null || groups.get(prefix) < 2 || names.has(prefix)) {
            result.push([key, value]);
            continue;
        }
        if (!nested.has(prefix)) {
            const members = [];
            nested.set(prefix, members);
            result.push([prefix, members]);
        }
        nested.get(prefix).push([key.slice(index + separator.length), value]);
    }
    return result.map(([key, value]) => nested.get(key) === value
        ? [key, Object.fromEntries(unflattenEntries(value, levels - 1, separator))]
        : [key, value]);
}

export function normalizePayload(payload, { expandJsonStrings = false, unflatten = { levels: 0, separator: '_' } } = {}) {
    return {
        meta: payload.subject_meta,
        rows: payload.rows.map(record => {
            const normalized = isObject(record) ? record : { log_message: record };
            const entries = Object.entries(normalized).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
                .map(([key, value]) => [key, expandValue(value, expandJsonStrings)]);
            return Object.fromEntries(unflattenEntries(entries, unflatten.levels, unflatten.separator));
        }),
    };
}
