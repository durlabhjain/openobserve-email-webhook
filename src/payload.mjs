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
// A prefix is nested only when two or more fields share it, so a lone snake_case
// name like trace_id stays as it is. A field named exactly the prefix joins the
// group under its own name: severity and severity_number become
// severity: { severity, number }.
function unflattenEntries(entries, levels, separator) {
    if (levels < 1) return entries;
    const split = key => {
        const index = key.indexOf(separator);
        return index < 1 || index + separator.length >= key.length ? null : [key.slice(0, index), key.slice(index + separator.length)];
    };
    const groups = new Map();
    for (const [key] of entries) {
        const prefix = split(key)?.[0];
        if (prefix) groups.set(prefix, (groups.get(prefix) ?? 0) + 1);
    }
    const keys = new Set(entries.map(([key]) => key));
    for (const [prefix, count] of groups) {
        if (!keys.has(prefix)) continue;
        // Both host and host_host would become the child key "host".
        if (keys.has(prefix + separator + prefix)) groups.delete(prefix);
        else groups.set(prefix, count + 1);
    }
    const nested = new Map();
    const result = [];
    for (const [key, value] of entries) {
        const [prefix, rest] = groups.has(key) ? [key, key] : split(key) ?? [null];
        if (prefix === null || (groups.get(prefix) ?? 0) < 2) {
            result.push([key, value]);
            continue;
        }
        if (!nested.has(prefix)) {
            const members = [];
            nested.set(prefix, members);
            result.push([prefix, members]);
        }
        nested.get(prefix).push([rest, value]);
    }
    return result.map(([key, value]) => nested.get(key) === value
        ? [key, Object.fromEntries(unflattenEntries(value, levels - 1, separator))]
        : [key, value]);
}

// A name matches a field with that exact name or one that continues with the
// separator, so "process" matches process_pid as well as process.
const matches = (key, name, separator) => key === name || key.startsWith(name + separator);

// Suppressed fields are dropped. Each group then collects the fields matching
// its name or members, in member order, into one section shown first; the
// remaining fields are unflattened as usual.
export function normalizePayload(payload, {
    expandJsonStrings = false, unflatten = { levels: 0, separator: '_' }, groups = {}, suppress = [],
} = {}) {
    const { levels, separator } = unflatten;
    const groupNames = Object.entries(groups).map(([name, members]) => [name, ...members]);
    return {
        meta: payload.subject_meta,
        rows: payload.rows.map(record => {
            const normalized = isObject(record) ? record : { log_message: record };
            let entries = Object.entries(normalized).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
                .filter(([key]) => !suppress.some(name => matches(key, name, separator)))
                .map(([key, value]) => [key, expandValue(value, expandJsonStrings)]);
            const grouped = [];
            for (const names of groupNames) {
                if (!entries.length) break;
                const buckets = names.map(() => []);
                const remaining = [];
                for (const entry of entries) {
                    const rank = names.findIndex(member => matches(entry[0], member, separator));
                    if (rank === -1) remaining.push(entry);
                    else buckets[rank].push(entry);
                }
                if (remaining.length === entries.length) continue;
                grouped.push([names[0], Object.fromEntries(buckets.flat())]);
                entries = remaining;
            }
            return Object.fromEntries([...grouped, ...unflattenEntries(entries, levels, separator)]);
        }),
    };
}
