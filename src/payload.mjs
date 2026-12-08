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

export function normalizePayload(payload, { expandJsonStrings = false } = {}) {
    return {
        meta: payload.subject_meta,
        rows: payload.rows.map(record => {
            const normalized = isObject(record) ? record : { log_message: record };
            const entries = Object.entries(normalized).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
            return Object.fromEntries(entries.map(([key, value]) => [key,
                expandValue(value, expandJsonStrings)]));
        }),
    };
}
