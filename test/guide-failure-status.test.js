'use strict';
/**
 * A guide search that fails (OpenStreetMap down and no saved answer, a place that does not exist, a bad filter) has the
 * same status and the same "never keep this" Cache-Control in all four ways it is read: the HTML page, its Markdown twin
 * by name (/guide.md), by ?format=markdown and by Accept: text/markdown. Until this file the three twins said 200 and
 * public/private max-age=300, so a cache or a crawler kept an outage as the guide's answer.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const ways = (qs) => [
        ['HTML', `/guide?${qs}`, {}],
        ['named twin', `/guide.md?${qs}`, {}],
        ['?format=markdown', `/guide?${qs}&format=markdown`, {}],
        ['Accept: text/markdown', `/guide?${qs}`, { accept: 'text/markdown' }],
    ];
    try {
        await check('OpenStreetMap down with nothing saved: a 502 with no-store in all four, and the twins say why', async () => {
            t.upstreams.state.overpassStatus = 503;
            for (const [what, path, headers] of ways('q=portland&radius=3')) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 502, `${what}: ${r.status} ${r.text.slice(0, 200)}`);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
                if (what !== 'HTML') {
                    assert.match(r.headers.get('content-type'), /^text\/markdown/, what);
                    assert.ok(r.text.includes('OpenStreetMap Overpass'), `${what}: the error is in the twin`);
                    assert.ok(r.text.includes('canonical: "https://openvibe.fun/guide?q=portland&radius=3"'), `${what}: ${r.text.slice(0, 300)}`);
                    assert.ok(/\bAccept\b/.test(r.headers.get('vary') || ''), `${what}: varies by Accept`);
                }
            }
            t.upstreams.state.overpassStatus = 200;
        });

        await check('a place that does not exist: a 404 with no-store in all four', async () => {
            t.upstreams.state.overpassStatus = 200;
            for (const [what, path, headers] of ways('q=nowhere')) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 404, `${what}: ${r.status}`);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
            }
        });

        await check('a filter that does not exist: a 422 with no-store in all four', async () => {
            t.upstreams.state.overpassStatus = 200;
            for (const [what, path, headers] of ways('q=portland&kind=nope')) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 422, `${what}: ${r.status}`);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
            }
        });

        await check('a HEAD of a failed twin has the status and no body', async () => {
            const r = await t.get('/guide.md?q=nowhere', { method: 'HEAD' });
            assert.strictEqual(r.status, 404);
            assert.strictEqual(r.text, '');
        });

        await check('an answer is still a 200 that may be kept, in all four', async () => {
            t.upstreams.state.overpassStatus = 200;
            for (const [what, path, headers] of ways('q=portland&radius=5')) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 200, `${what}: ${r.status}`);
                assert.ok(!/no-store/.test(r.headers.get('cache-control') || ''), `${what}: ${r.headers.get('cache-control')}`);
                assert.ok(r.text.includes('City Museum'), what);
            }
        });

        await check('the guide with no search is a 200 twin', async () => {
            const r = await t.get('/guide.md');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=300');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
