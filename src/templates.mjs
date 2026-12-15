import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Eta } from 'eta';

function displayValue(value) {
    const json = value !== null && typeof value === 'object';
    return { json, text: json ? JSON.stringify(value, null, 4) : value === '' ? '""' : String(value) };
}

// Nonempty objects become titled sections; runs of other values share one
// untitled section so each shows as a single key and value row.
function displayRows(rows) {
    return rows.map(record => {
        const sections = [];
        for (const [name, value] of Object.entries(record)) {
            const object = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
            if (object) {
                sections.push({ name, fields: Object.entries(value).map(([key, child]) => ({ key, ...displayValue(child) })) });
            } else if (sections.at(-1)?.name === null) {
                sections.at(-1).fields.push({ key: name, ...displayValue(value) });
            } else {
                sections.push({ name: null, fields: [{ key: name, ...displayValue(value) }] });
            }
        }
        return sections;
    });
}

function summarize(meta, rows) {
    const shown = `${rows.length} ${rows.length === 1 ? 'record' : 'records'}`;
    const count = Number(String(meta.alert_count ?? '').trim());
    const total = String(meta.alert_count ?? '').trim() !== '' && Number.isInteger(count) && count >= 0 ? count : null;
    return total === null || total === rows.length ? shown : `${total} ${total === 1 ? 'match' : 'matches'}, showing ${shown}`;
}

function safeUrl(value) {
    const url = typeof value === 'string' ? value.trim() : '';
    return /^https?:\/\/\S+$/i.test(url) ? url : null;
}

export function createRenderer(directory = path.join(import.meta.dir, '..', 'templates')) {
    const textEngine = new Eta({ autoEscape: false });
    const htmlEngine = new Eta();
    const subjectSource = readFileSync(path.join(directory, 'subject.txt'), 'utf8').trim();
    if (!subjectSource) throw new Error('Subject template must not be empty');
    const subjectTemplate = textEngine.compile(subjectSource);
    const bodyTemplate = htmlEngine.compile(readFileSync(path.join(directory, 'alert.eta'), 'utf8'));
    return context => {
        const subject = textEngine.render(subjectTemplate, context).replace(/[\r\n]+/g, ' ').trim();
        if (!subject || subject.length > 998) throw new Error('Rendered subject must contain 1–998 characters');
        const summary = summarize(context.meta, context.rows);
        const alertUrl = safeUrl(context.meta.alert_url);
        const html = htmlEngine.render(bodyTemplate, { ...context, subject, summary, alertUrl, displayRows: displayRows(context.rows) });
        const text = [subject, alertUrl ? `${summary}\n${alertUrl}` : summary,
            ...context.rows.map(record => Object.entries(record).map(([key, value]) => `${key}: ${value !== null && typeof value === 'object' ? JSON.stringify(value, null, 4) : String(value)}`).join('\n')),
        ].join('\n\n');
        return { subject, html, text };
    };
}
