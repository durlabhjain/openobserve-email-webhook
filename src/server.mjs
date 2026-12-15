import nodemailer from 'nodemailer';
import { loadConfig } from './config.mjs';
import { loadTokens, isAuthorized } from './auth.mjs';
import { createRenderer } from './templates.mjs';
import { REQUIRED_META_FIELDS, validatePayload, normalizePayload, resolveRecipient } from './payload.mjs';

export function createHandler({ config, tokenHashes, render, transporter, logger = console }) {
    const errorResponse = (status, message) => Response.json({ status: 'error', message }, { status });
    return async request => {
        if (new URL(request.url).pathname !== '/alert-webhook') return errorResponse(404, 'Not found');
        if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
        if (!isAuthorized(request.headers.get('authorization'), tokenHashes)) return errorResponse(401, 'Unauthorized');
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
            return errorResponse(415, 'Content-Type must be application/json');
        }
        try {
            let payload;
            try { payload = await request.json(); }
            catch { return errorResponse(400, 'Invalid JSON'); }
            console.log(payload);
            const validationError = validatePayload(payload);
            if (validationError) return errorResponse(400, validationError);
            const message = render(normalizePayload(payload, { expandJsonStrings: config.expandJsonStrings, unflatten: config.unflatten, groups: config.groups, suppress: config.suppress }));
            await transporter.sendMail({ ...config.email, ...message, to: resolveRecipient(payload, config.email.to) });
            return Response.json({ status: 'success', message: 'Accepted by SMTP server' });
        } catch (error) {
            logger.error('Alert delivery failed', {
                name: error.name,
                code: error.code,
                message: error.message,
                command: error.command,
                responseCode: error.responseCode,
                response: error.response,
            });
            return errorResponse(500, 'Alert delivery failed');
        }
    };
}

export function startServer() {
    const config = loadConfig();
    const tokenHashes = loadTokens(config.tokensFile);
    const render = createRenderer();
    render({ meta: Object.fromEntries(REQUIRED_META_FIELDS.map(key => [key, 'startup-check'])), rows: [] });
    const transporter = nodemailer.createTransport(config.smtp);
    const server = Bun.serve({
        ...config.server,
        fetch: createHandler({ config, tokenHashes, render, transporter }),
    });
    console.log(`Alert webhook listening on ${server.url}`);
    let stopping = false;
    const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        await server.stop();
        transporter.close();
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}
