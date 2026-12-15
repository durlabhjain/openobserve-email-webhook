import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { loadTokens } from '../src/auth.mjs';
import { createRenderer } from '../src/templates.mjs';
import { createHandler } from '../src/server.mjs';
import { normalizePayload } from '../src/payload.mjs';

const directory = mkdtempSync(path.join(tmpdir(), 'mailer-test-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const token = 'a'.repeat(48);
const secondToken = 'b'.repeat(48);
const tokenFile = path.join(directory, 'tokens.txt');
writeFileSync(tokenFile, `# active tokens\n${token}\n${secondToken}\n`);
const tokenHashes = loadTokens(tokenFile);
const settings = {
    server: { host: '127.0.0.1', port: 5000, idleTimeout: 60 },
    smtp: {
        host: 'smtp.example.com', port: 587, encryption: 'starttls', pool: true,
        maxConnections: 5, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    },
    email: { from: 'alerts@example.com', to: 'team@example.com' },
    webhook: { tokensFile: 'tokens.txt' },
};
settings.webhook.tokensFile = tokenFile;
const configFile = path.join(directory, 'config.json');
function readConfig(settings) {
    writeFileSync(configFile, JSON.stringify(settings));
    return loadConfig(configFile);
}
const config = readConfig(settings);
const payload = () => ({ subject_meta: { alert_name: 'Errors & <warnings>', org_name: 'test', stream_name: 'logs' }, rows: [{ message: '<script>alert(1)</script>', nested: { a: 1 } }] });
const render = createRenderer();
function setup(sendMail = async () => {}) {
    const messages = [];
    const handler = createHandler({ config, tokenHashes, render, logger: { error() {} }, transporter: {
        async sendMail(message) { messages.push(message); return sendMail(message); },
    } });
    return { handler, messages };
}
function request(body = payload(), authToken = token, options = {}) {
    return new Request('http://localhost/alert-webhook', { method: 'POST', headers: {
        authorization: `Bearer ${authToken}`, 'content-type': 'application/json', ...options.headers,
    }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

test('JSON configuration fails early and maps TLS settings without disabling verification', () => {
    for (const section of Object.keys(settings)) expect(() => readConfig({ ...settings, [section]: null })).toThrow();
    for (const port of ['587', 0, 65536, -1]) expect(() => readConfig({ ...settings, smtp: { ...settings.smtp, port } })).toThrow();
    for (const overrides of [{ encryption: 'typo' }, { auth: { user: 'only-user' } }, { pool: 'true' }, { maxConnections: 0 }]) {
        expect(() => readConfig({ ...settings, smtp: { ...settings.smtp, ...overrides } })).toThrow();
    }
    expect(() => readConfig({ ...settings, email: { ...settings.email, to: 'a@example.com,b@example.com' } })).toThrow();
    expect(config.smtp.requireTLS).toBe(true);
    expect(config.smtp.tls).toBeUndefined();
    expect(readConfig({ ...settings, smtp: { ...settings.smtp, encryption: 'ssltls' } }).smtp.secure).toBe(true);
    expect(readConfig({ ...settings, smtp: { ...settings.smtp, encryption: 'none' } }).smtp.ignoreTLS).toBe(true);
    const authenticated = readConfig({ ...settings, smtp: { ...settings.smtp, auth: { user: 'user', pass: ' password ' } } });
    expect(authenticated.smtp.auth.pass).toBe(' password ');
    expect(readConfig({ ...settings, webhook: { tokensFile: 'tokens.txt' } }).tokensFile).toBe(tokenFile);
    writeFileSync(configFile, '{bad json');
    expect(() => loadConfig(configFile)).toThrow();
    expect(() => loadConfig(path.join(directory, 'missing.json'))).toThrow();
});

test('empty and weak token files fail startup', () => {
    const file = path.join(directory, 'invalid-tokens.txt');
    for (const content of ['', '# comments only', 'weak']) {
        writeFileSync(file, content);
        expect(() => loadTokens(file)).toThrow();
    }
});

test('subject stays plain text, body escapes once, and layout is unnecessary', () => {
    const data = payload();
    data.rows[0].context = data.subject_meta.alert_name;
    const result = render(normalizePayload(data));
    expect(result.subject).toBe('🔥 CRITICAL: Errors & <warnings> - [test] stream: logs');
    expect(result.html).toContain('Errors &amp; &lt;warnings&gt;');
    expect(result.html).not.toContain('&amp;amp;');
    expect(result.html).toContain('&lt;script&gt;');
    expect(result.text).toContain('nested: {\n    "a": 1\n}');
});

test('summary shows alert count and a safe OpenObserve link', () => {
    const withMeta = meta => render(normalizePayload({ ...payload(), subject_meta: { ...payload().subject_meta, ...meta } }));
    const full = withMeta({ alert_count: '25', alert_url: 'https://o2.example.com/web/alerts?id=1&org=test' });
    expect(full.html).toContain('25 matches, showing 1 record');
    expect(full.html).toContain('href="https://o2.example.com/web/alerts?id=1&amp;org=test"');
    expect(full.text).toContain('25 matches, showing 1 record\nhttps://o2.example.com/web/alerts?id=1&org=test');
    expect(withMeta({ alert_count: '1' }).html).toContain('>1 record<');
    for (const meta of [{}, { alert_count: '{alert_count}', alert_url: '{alert_url}' }, { alert_count: '', alert_url: 'javascript:alert(1)' }]) {
        const result = withMeta(meta);
        expect(result.html).toContain('1 record');
        expect(result.html).not.toContain('matches');
        expect(result.html).not.toContain('<a ');
    }
});

test('normalization preserves all rows, fields and values, handles primitives, and retains __proto__', () => {
    const data = payload();
    data.rows = [JSON.parse('{"__proto__":"retained"}'), null, ['a', 'b'], { long: 'x'.repeat(5000) }, 42, Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`field${i}`, i]))];
    const context = normalizePayload(data);
    expect(context.rows.length).toBe(6);
    expect(Object.hasOwn(context.rows[0], '__proto__')).toBe(true);
    expect(context.rows[1].log_message).toBeNull();
    expect(context.rows[2].log_message).toEqual(['a', 'b']);
    expect(context.rows[3].long).toBe('x'.repeat(5000));
    expect(Object.keys(context.rows[5])).toHaveLength(150);
    expect(render(context).html).toContain('6 records');
});

test('authorization precedes parsing and all configured tokens work', async () => {
    const { handler, messages } = setup();
    expect((await handler(request('bad json', 'wrong'))).status).toBe(401);
    expect((await handler(request(payload(), ''))).status).toBe(401);
    for (const value of [token, secondToken]) expect((await handler(request(payload(), value))).status).toBe(200);
    expect(messages).toHaveLength(2);
});

test('rejects invalid JSON, schema, metadata, and content type without sending', async () => {
    const { handler, messages } = setup();
    for (const value of ['bad json', 'null', '{}', '[]', { ...payload(), rows: 'bad' },
        { ...payload(), subject_meta: { ...payload().subject_meta, alert_name: 'bad\nheader' } }]) {
        expect((await handler(request(value))).status).toBe(400);
    }
    expect((await handler(request(payload(), token, { headers: { 'content-type': 'text/plain' } }))).status).toBe(415);
    expect(messages).toHaveLength(0);
});

test('accepts payloads larger than 256 KiB without truncation', async () => {
    const { handler, messages } = setup();
    const data = payload();
    const value = 'x'.repeat(300 * 1024);
    data.rows = [{ message: value }];
    expect((await handler(request(data))).status).toBe(200);
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toContain(value);
});

test('routes correctly and does not leak SMTP errors', async () => {
    const { handler } = setup(async () => { throw new Error('sensitive server detail'); });
    expect((await handler(new Request('http://localhost/missing'))).status).toBe(404);
    const method = await handler(new Request('http://localhost/alert-webhook'));
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('POST');
    const response = await handler(request());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('sensitive');
});

test('accepts more than ten concurrent requests and waits for delivery', async () => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const { handler, messages } = setup(() => pending);
    let completed = 0;
    const requests = Array.from({ length: 20 }, () => handler(request()).then(response => { completed++; return response; }));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(messages).toHaveLength(20);
    expect(completed).toBe(0);
    release();
    const responses = await Promise.all(requests);
    expect(responses.every(response => response.status === 200)).toBe(true);
});

test('local config overrides nested leaves while preserving siblings and falsy values', () => {
    const folder = mkdtempSync(path.join(directory, 'overrides-'));
    const baseFile = path.join(folder, 'config.json');
    const localFile = path.join(folder, 'config.local.json');
    writeFileSync(baseFile, JSON.stringify({ ...settings, smtp: { ...settings.smtp, auth: { user: 'base-user', pass: 'base-password' } } }));
    writeFileSync(localFile, JSON.stringify({
        server: { idleTimeout: 0 },
        smtp: { host: 'local.example.com', pool: false, auth: { pass: ' local-password ' } },
        email: { to: 'local@example.com' },
        webhook: { tokensFile: 'local-tokens.txt' },
    }));
    const merged = loadConfig(baseFile);
    expect(merged.smtp.host).toBe('local.example.com');
    expect(merged.smtp.port).toBe(settings.smtp.port);
    expect(merged.smtp.pool).toBe(false);
    expect(merged.smtp.auth).toEqual({ user: 'base-user', pass: ' local-password ' });
    expect(merged.server.idleTimeout).toBe(0);
    expect(merged.email.from).toBe(settings.email.from);
    expect(merged.email.to).toBe('local@example.com');
    expect(merged.tokensFile).toBe(path.join(folder, 'local-tokens.txt'));
});

test('validates after merging so local config can supply required values', () => {
    const folder = mkdtempSync(path.join(directory, 'partial-'));
    const baseFile = path.join(folder, 'config.json');
    const localFile = path.join(folder, 'config.local.json');
    writeFileSync(baseFile, '{}');
    writeFileSync(localFile, JSON.stringify(settings));
    expect(loadConfig(baseFile).email.to).toBe(settings.email.to);
    rmSync(baseFile);
    expect(() => loadConfig(baseFile)).toThrow('Cannot read configuration file');
});

test('invalid local files fail instead of falling back to base configuration', () => {
    const folder = mkdtempSync(path.join(directory, 'invalid-local-'));
    const baseFile = path.join(folder, 'config.json');
    const localFile = path.join(folder, 'config.local.json');
    writeFileSync(baseFile, JSON.stringify(settings));
    for (const content of ['{bad json', 'null', '[]', '{"smtp":null}', '{"smtp":[]}',
        '{"smtp":{"port":"587"}}', '{"smtp":{"host":""}}', '{"smtp":{"typo":true}}',
        '{"smtp":{"auth":{"user":"user","pass":" "}}}']) {
        writeFileSync(localFile, content);
        expect(() => loadConfig(baseFile)).toThrow();
    }
    rmSync(localFile);
    // A directory exists at the local path: it must not be treated as an absent file.
    const nested = mkdtempSync(path.join(folder, 'directory-'));
    const nestedBase = path.join(nested, 'config.json');
    writeFileSync(nestedBase, JSON.stringify(settings));
    mkdirSync(path.join(nested, 'config.local.json'));
    expect(() => loadConfig(nestedBase)).toThrow();
});

test('reports multiple invalid fields without echoing secrets without prototype pollution', () => {
    const folder = mkdtempSync(path.join(directory, 'errors-'));
    const baseFile = path.join(folder, 'config.json');
    const localFile = path.join(folder, 'config.local.json');
    writeFileSync(baseFile, JSON.stringify(settings));
    writeFileSync(localFile, JSON.stringify({ smtp: { port: -1, auth: { user: '', pass: { secret: 'do-not-print' } } } }));
    let message;
    try { loadConfig(baseFile); } catch (error) { message = error.message; }
    expect(message).toContain('smtp.port');
    expect(message).toContain('smtp.auth.user');
    expect(message).toContain('smtp.auth.pass');
    expect(message).not.toContain('do-not-print');
    writeFileSync(localFile, '{"__proto__":{"polluted":true}}');
    expect(loadConfig(baseFile).smtp.host).toBe(settings.smtp.host);
    expect({}.polluted).toBeUndefined();
});


test('logs SMTP rejection details while keeping the HTTP response generic', async () => {
    const rejection = Object.assign(new Error('Recipients rejected'), {
        code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550, response: '550 Relay access denied',
    });
    const logs = [];
    const handler = createHandler({ config, tokenHashes, render,
        logger: { error: (...args) => logs.push(args) },
        transporter: { sendMail: async () => { throw rejection; } },
    });
    const response = await handler(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ status: 'error', message: 'Alert delivery failed' });
    expect(logs[0][1]).toEqual({ name: 'Error', code: 'EENVELOPE', message: 'Recipients rejected',
        command: 'RCPT TO', responseCode: 550, response: '550 Relay access denied' });
});

test('uses the webhook recipient while preserving the configured sender', async () => {
    const { handler, messages } = setup();
    expect((await handler(request({ ...payload(), to: ' oncall@example.com ' }))).status).toBe(200);
    expect(messages[0].to).toBe('oncall@example.com');
    expect(messages[0].from).toBe(config.email.from);
});

test('falls back to the configured recipient when the alert has no address', async () => {
    const { handler, messages } = setup();
    for (const to of [undefined, null, '', '   ', '{to}', ' {to} ']) {
        expect((await handler(request({ ...payload(), to }))).status).toBe(200);
    }
    expect(messages).toHaveLength(6);
    expect(messages.every(message => message.to === config.email.to)).toBe(true);
});

test('rejects invalid recipient overrides without sending email', async () => {
    const { handler, messages } = setup();
    for (const to of ['not-an-email', 'a@example.com,b@example.com', 'a@example.com\r\nBcc: b@example.com',
        ['a@example.com'], { address: 'a@example.com' }, 42, false]) {
        expect((await handler(request({ ...payload(), to }))).status).toBe(400);
    }
    expect(messages).toHaveLength(0);
});


test('expands JSON strings only at the top level, preserving nested strings and original payload', () => {
    const nested = { firstName: 'A', lastName: 'B', encoded: '{"x":1}' };
    const data = { ...payload(), rows: [{
        user: `  ${JSON.stringify(nested)}  `,
        list: '[{"name":"A"},2,null]', emptyObject: '{}', emptyArray: '[]',
        object: { encoded: '{"x":1}' },
    }] };
    const before = JSON.stringify(data);
    const row = normalizePayload(data, { expandJsonStrings: true }).rows[0];
    expect(row.user).toEqual(nested);
    expect(row.list).toEqual([{ name: 'A' }, 2, null]);
    expect(row.emptyObject).toEqual({});
    expect(row.emptyArray).toEqual([]);
    expect(row.object).toEqual(data.rows[0].object);
    expect(JSON.stringify(data)).toBe(before);
});

test('leaves malformed JSON, plain text, and JSON primitives unchanged', () => {
    for (const value of ['  {broken}  ', '[1,]', '{"x":1', 'prefix {"x":1}', 'null', '42', 'true', '"hello"', '']) {
        const data = { ...payload(), rows: [{ value }] };
        expect(normalizePayload(data, { expandJsonStrings: true }).rows[0].value).toBe(value);
    }
    const data = { ...payload(), rows: [{ value: '  {"x":1}  ' }] };
    expect(normalizePayload(data).rows[0].value).toBe(data.rows[0].value);
    expect(normalizePayload(data, { expandJsonStrings: false }).rows[0].value).toBe(data.rows[0].value);
});

test('validates expandJsonStrings and honors local overrides', () => {
    expect(readConfig(settings).expandJsonStrings).toBe(false);
    expect(readConfig({ ...settings, expandJsonStrings: true }).expandJsonStrings).toBe(true);
    for (const value of ['true', 1, null]) expect(() => readConfig({ ...settings, expandJsonStrings: value })).toThrow();
    const folder = mkdtempSync(path.join(directory, 'expand-'));
    const baseFile = path.join(folder, 'config.json');
    writeFileSync(baseFile, JSON.stringify({ ...settings, expandJsonStrings: true }));
    writeFileSync(path.join(folder, 'config.local.json'), '{"expandJsonStrings":false}');
    expect(loadConfig(baseFile).expandJsonStrings).toBe(false);
});

test('handler renders expanded JSON in text and escaped HTML when configured', async () => {
    const messages = [];
    const handler = createHandler({ config: { ...config, expandJsonStrings: true }, tokenHashes, render,
        transporter: { sendMail: async message => { messages.push(message); } },
    });
    const data = { ...payload(), rows: [{ user: '{"name":"<script>&"}' }] };
    expect((await handler(request(data))).status).toBe(200);
    expect(messages[0].text).toContain('user: {\n    "name": "<script>&"\n}');
    expect(messages[0].html).toContain('&lt;script&gt;&amp;');
    expect(messages[0].html).toContain('scope="row"');
    expect(messages[0].html).not.toContain('<script>');
});

test('native and encoded objects render identical sections and nested JSON blocks', () => {
    const row = {
        environment: { application: 'sample-application', environment: 'dev', machine: 'my-machine' },
        request: { port: 3034, remote_addr: '1.1.1.1', body: { users: ['A', 'B'], active: true } },
        log: { severity: 'warn', message: 'my message\ncontinued' },
        details: { query: 'abcd', parameters: [1, false, null], empty: '', zero: 0 },
    };
    const encoded = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, JSON.stringify(value)]));
    const nativeHtml = render(normalizePayload({ ...payload(), rows: [row] })).html;
    const encodedHtml = render(normalizePayload({ ...payload(), rows: [encoded] }, { expandJsonStrings: true })).html;
    expect(encodedHtml).toBe(nativeHtml);
    expect(nativeHtml).toContain('>environment</h3>');
    expect(nativeHtml).toContain('>request</h3>');
    expect(nativeHtml).toContain('>3034</span>');
    expect(nativeHtml).toContain('my message\ncontinued');
    expect(nativeHtml).toContain('&quot;users&quot;: [\n        &quot;A&quot;');
    expect(nativeHtml).toContain('>0</span>');
    expect(nativeHtml).toContain('>&quot;&quot;</span>');
});

test('section rendering preserves empty containers, scalar values, and escapes every level', () => {
    const row = { '<header>': { '<key>': '<script>bad</script>', nested: { html: '<img>' }, flag: false, absent: null }, array: [], object: {}, scalar: 0 };
    const html = render(normalizePayload({ ...payload(), rows: [row] })).html;
    for (const value of ['&lt;header&gt;', '&lt;key&gt;', '&lt;script&gt;', '&lt;img&gt;', '>false</span>', '>null</span>', '>[]</pre>', '>{}</pre>']) {
        expect(html).toContain(value);
    }
    expect(html).not.toContain('<script>');
    expect(render(normalizePayload({ ...payload(), rows: [{}] })).html).toContain('No fields in this record.');
    expect(render(normalizePayload({ ...payload(), rows: [] })).html).toContain('No diagnostic records included.');
});

test('unflattens shared prefixes up to the configured level and folds a bare prefix field into its group', () => {
    const row = {
        _timestamp: 1, trace_id: 'x', message: 'm',
        request_method: 'GET', request_path: '/a', request_headers_host: 'h', request_headers_agent: 'u',
        user: 'kept', user_name: 'A', user_email: 'a@example.com',
        tail_: 1, tail_x: 2,
    };
    const data = { ...payload(), rows: [row] };
    const before = JSON.stringify(data);
    expect(normalizePayload(data).rows[0]).toEqual(row);
    expect(normalizePayload(data, { unflatten: { levels: 0, separator: '_' } }).rows[0]).toEqual(row);
    const one = normalizePayload(data, { unflatten: { levels: 1, separator: '_' } }).rows[0];
    expect(one.request).toEqual({ method: 'GET', path: '/a', headers_host: 'h', headers_agent: 'u' });
    expect(one._timestamp).toBe(1);
    expect(one.trace_id).toBe('x');
    expect(one.user).toEqual({ user: 'kept', name: 'A', email: 'a@example.com' });
    expect(normalizePayload({ ...payload(), rows: [{ severity: 'ERROR', severity_number: 17 }] },
        { unflatten: { levels: 1, separator: '_' } }).rows[0]).toEqual({ severity: { severity: 'ERROR', number: 17 } });
    expect(one.tail_).toBe(1);
    expect(one.tail_x).toBe(2);
    const two = normalizePayload(data, { unflatten: { levels: 2, separator: '_' } }).rows[0];
    expect(two.request).toEqual({ headers: { agent: 'u', host: 'h' }, method: 'GET', path: '/a' });
    expect(normalizePayload({ ...payload(), rows: [{ 'a.b': 1, 'a.c': 2, a_d: 3 }] },
        { unflatten: { levels: 1, separator: '.' } }).rows[0]).toEqual({ a: { b: 1, c: 2 }, a_d: 3 });
    expect(JSON.stringify(data)).toBe(before);
});

test('unflattened groups render as sections and expanded JSON can be nested inside them', () => {
    const data = { ...payload(), rows: [{ request_method: 'GET', request_body: '{"users":["A"]}' }] };
    const row = normalizePayload(data, { expandJsonStrings: true, unflatten: { levels: 1, separator: '_' } }).rows[0];
    expect(row).toEqual({ request: { body: { users: ['A'] }, method: 'GET' } });
    expect(render({ ...normalizePayload(data), rows: [row] }).html).toContain('>request</h3>');
});

test('top-level scalars render inline as key and value rows, not as titled sections', () => {
    const html = render(normalizePayload({ ...payload(), rows: [{ body: 'SQL query failed', dialect: 'mssql', err: { code: 'E' } }] })).html;
    expect(html).not.toContain('>body</h3>');
    expect(html).toMatch(/>body<\/th>\s*<td[^>]*>\s*<span[^>]*>SQL query failed</);
    expect(html.match(/<table/g).length).toBe(2);
    expect(html).toContain('>err</h3>');
});

test('groups collect matching fields in member order and suppressed fields are dropped', () => {
    const row = {
        body: 'b', role: 'Admin', username: 'u', severity: 'ERROR', severity_number: 17, host: 'h',
        service_name: 'svc', service_instance_id: 'i', process_pid: 1, process: 'p', processor: 'kept',
        dropped_error_count: 0, request_method: 'GET', request_path: '/',
    };
    const result = normalizePayload({ ...payload(), rows: [row] }, {
        unflatten: { levels: 1, separator: '_' },
        groups: { user: ['username', 'role'], log: ['severity'], source: ['host', 'service'], empty: ['missing'] },
        suppress: ['process', 'dropped_error_count'],
    }).rows[0];
    expect(Object.keys(result)).toEqual(['user', 'log', 'source', 'body', 'processor', 'request']);
    expect(Object.keys(result.user)).toEqual(['username', 'role']);
    expect(result.log).toEqual({ severity: 'ERROR', severity_number: 17 });
    expect(result.source).toEqual({ host: 'h', service_instance_id: 'i', service_name: 'svc' });
    expect(result.request).toEqual({ method: 'GET', path: '/' });
    expect(readConfig(settings)).toMatchObject({ groups: {}, suppress: [] });
    for (const overrides of [{ groups: { a: [] } }, { groups: { a: 'b' } }, { suppress: [''] }, { suppress: 'process' }]) {
        expect(() => readConfig({ ...settings, ...overrides })).toThrow();
    }
});

test('validates unflatten configuration and applies defaults', () => {
    expect(readConfig(settings).unflatten).toEqual({ levels: 0, separator: '_' });
    expect(readConfig({ ...settings, unflatten: { levels: 2 } }).unflatten).toEqual({ levels: 2, separator: '_' });
    expect(readConfig({ ...settings, unflatten: { levels: 1, separator: '.' } }).unflatten).toEqual({ levels: 1, separator: '.' });
    for (const unflatten of [null, true, { levels: -1 }, { levels: 11 }, { levels: '1' }, { separator: '' }, { extra: 1 }]) {
        expect(() => readConfig({ ...settings, unflatten })).toThrow();
    }
});

test('unflatten keeps colliding prefixes flat at each depth', () => {
    const row = { host: 'original', host_host: 'child', host_id: 42 };
    const options = { unflatten: { levels: 1, separator: '_' } };
    expect(normalizePayload({ rows: [row] }, options).rows[0]).toEqual(row);
    const nested = { 'req::host': 'original', 'req::host::host': 'child' };
    expect(normalizePayload({ rows: [nested] }, { unflatten: { levels: 2, separator: '::' } }).rows[0])
        .toEqual({ req: { host: 'original', 'host::host': 'child' } });
});

test('local groups replace inherited order and can be cleared or omitted', () => {
    const folder = mkdtempSync(path.join(directory, 'groups-'));
    const base = path.join(folder, 'config.json');
    const local = path.join(folder, 'config.local.json');
    const groups = { user: ['role'], custom: ['role'] };
    writeFileSync(base, JSON.stringify({ ...settings, groups }));
    writeFileSync(local, '{}');
    expect(Object.keys(loadConfig(base).groups)).toEqual(['user', 'custom']);
    writeFileSync(local, JSON.stringify({ groups: { custom: ['role'], user: ['role'] } }));
    expect(normalizePayload({ rows: [{ role: 'admin' }] }, loadConfig(base)).rows[0])
        .toEqual({ custom: { role: 'admin' } });
    writeFileSync(local, '{"groups":{}}');
    expect(loadConfig(base).groups).toEqual({});
});

test('grouping preserves first match and alphabetical order within each member', () => {
    const groups = { source: ['service', 'host'], other: ['service', 'region'] };
    const row = { host: 'h', service_z: 1, region: 'r', service_a: 2, source: 's', body: 'b' };
    const result = normalizePayload({ rows: [row] }, { groups }).rows[0];
    expect(Object.keys(result.source)).toEqual(['source', 'service_a', 'service_z', 'host']);
    expect(result.other).toEqual({ region: 'r' });
    expect(result.body).toBe('b');
});
