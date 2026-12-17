'use strict';
// Many requests per test file: the per-address limits would answer 429 part-way.
process.env.FUN_RATE_LIMIT_PER_MIN = process.env.FUN_RATE_LIMIT_PER_MIN || '100000';
process.env.FUN_API_RATE_LIMIT_PER_MIN = process.env.FUN_API_RATE_LIMIT_PER_MIN || '100000';
process.env.FUN_LIMITS_MINUTE = process.env.FUN_LIMITS_MINUTE || '100000';
process.env.FUN_LIMITS_HOUR = process.env.FUN_LIMITS_HOUR || '100000';
/**
 * Boots OpenVibe.Fun on a temp database with a mock Network (test/helpers/mocks.js) and public upstreams
 * (test/helpers/upstreams.js), captures log lines, and returns a small HTTP client. Every test file gets its own.
 *
 *   const t = await boot();
 *   t.get(path, { as: user, bearer, json, form, headers, method, cookie, origin })
 *   t.signIn(user) → cookie header value (fun_at = a Network user token, as after /auth/callback)
 *   t.logs(), t.dbDump()
 */
const http = require('http');
const { startNetwork } = require('./mocks');
const { startUpstreams } = require('./upstreams');

const captured = [];
for (const m of ['log', 'info', 'warn', 'error']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => { captured.push(a.map(String).join(' ')); if (process.env.VERBOSE) orig(...a); };
}

async function boot(opts = {}) {
    const upstreams = await startUpstreams(opts.upstreams || {});
    const network = await startNetwork({ ...(opts.network || {}), onUser: (u) => upstreams.register(u) });
    const env = {
        NODE_ENV: 'test', PORT: '0', BASE_URL: 'https://openvibe.fun', TRUST_PROXY: '1',
        OV_NETWORK_URL: network.url, OV_NETWORK_INTERNAL_URL: network.url,
        OV_OAUTH_CLIENT_ID: 'fun', OV_OAUTH_CLIENT_SECRET: 'fun-secret', COOKIE_SECURE: 'false',
        FUN_DRILL: '1',
        FUN_EVENTS_URL: network.url,
        OV_LIVE_URL: upstreams.url, OV_CHAT_URL: upstreams.url, OV_TODAY_URL: upstreams.url,
        FUN_NOMINATIM_URL: upstreams.url, FUN_OVERPASS_URL: `${upstreams.url}/interpreter`,
        FUN_TICKETMASTER_URL: `${upstreams.url}/discovery/v2/events.json`,
        FUN_OSM_MIN_INTERVAL_MS: '0', FUN_TICKETMASTER_MIN_INTERVAL_MS: '0',
        ...(opts.env || {}),
    };
    for (const [k, v] of Object.entries(opts.env || {})) if (v === null) delete env[k];
    const configLib = require('../../server/config');
    const { createApp } = require('../../server/app');
    const log = { log: (...a) => captured.push(a.map(String).join(' ')), warn: (...a) => captured.push(a.map(String).join(' ')), error: (...a) => captured.push(a.map(String).join(' ')), info: (...a) => captured.push(a.map(String).join(' ')) };

    const config = configLib.load(env);
    const { createStore } = require('../../server/db');
    const testdb = await require('./db').testDb();
    const store = createStore(testdb.db, { now: opts.now });
    const built = await createApp({ config, store, log, telemetrySink: opts.telemetrySink, accountSend: opts.accountSend });
    await built.ctx.keys.ensure();
    const server = await new Promise((resolve) => { const s = http.createServer(built.app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const signIn = (user) => `fun_at=${network.userToken(user)}`;

    async function get(p, o = {}) {
        const headers = { ...(o.headers || {}) };
        if (o.as) headers.cookie = [signIn(o.as), headers.cookie].filter(Boolean).join('; ');
        if (o.cookie) headers.cookie = o.cookie;
        if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
        let body = o.body;
        if (o.json !== undefined) { body = JSON.stringify(o.json); headers['content-type'] = 'application/json'; }
        if (o.form) { body = new URLSearchParams({ ...o.form }).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
        const method = o.method || (body ? 'POST' : 'GET');
        if (o.as && method !== 'GET' && method !== 'HEAD' && !headers.origin && !headers['sec-fetch-site']) headers.origin = config.baseUrl;
        if (o.origin) headers.origin = o.origin;
        const res = await fetch(base + p, { method, headers, body, redirect: 'manual' });
        const buf = Buffer.from(await res.arrayBuffer());
        const text = buf.toString('utf8');
        return { status: res.status, headers: res.headers, text, buffer: buf, json() { return JSON.parse(text); } };
    }

    async function dbDump() {
        const db = built.ctx.s.db;
        const tables = (await db.many("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()")).map((r) => r.name);
        return (await Promise.all(tables.map(async (tname) => JSON.stringify(await db.many(`SELECT * FROM "${tname}"`))))).join('\n');
    }

    const t = {
        base, network, upstreams, config, ctx: built.ctx, get, signIn, dbDump,
        logs: () => captured.join('\n'),
        async close() {
            built.ctx.chatSync.stop();
            built.ctx.coins.stop();
            await new Promise((r) => server.close(r));
            built.ctx.keys.client.stop();
            await built.ctx.telemetry.stop().catch(() => {});
            await testdb.close();
            await network.close();
            await upstreams.close();
        },
    };
    return t;
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); process.stdout.write(`  ✓ ${name}\n`); } catch (e) { failures++; process.stdout.write(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')}\n`); }
}
function done() { process.stdout.write(failures ? `\n${failures} failed\n` : '\nall passed\n'); process.exit(failures ? 1 : 0); }

module.exports = { boot, check, done };
