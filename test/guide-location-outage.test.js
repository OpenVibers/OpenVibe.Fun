'use strict';
/**
 * Where a place name is (Nominatim) is cached like the places (Overpass), and is read back past its time when Nominatim
 * cannot be reached. Until this file that fallback was invisible: an expired "Portland is here" with Nominatim down gave an
 * unlabelled 200 that caches and crawlers kept (HTML, the Markdown twins and the API), and an expired "no such place" gave
 * a 404, as if the place had been checked and did not exist. Now the first is labelled and never kept, the second is a 502
 * that is never kept, and a fresh answer of either kind is what it was (a kept 200, a 404). The places' own outage is
 * labelled on its own, and when Nominatim is back every label goes.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const LOCATION_LABEL = 'place search is not answering just now';
const PLACES_LABEL = 'these places are the last answer we saved';

(async () => {
    // No retry pause after a failure: each ask reaches Nominatim, so recovery is the next ask once it answers again.
    const t = await boot({ env: { FUN_OSM_RETRY_AFTER_MS: '0' } });
    const db = t.ctx.s.db;
    const up = t.upstreams.state;
    const expire = (prefix) => db.exec(`UPDATE fun_geo_cache SET expires_at = now() - interval '1 minute' WHERE key LIKE '${prefix}:%'`);
    const asked = () => t.upstreams.requestsFor('/search').length;
    const ways = (qs) => [
        ['HTML', `/guide?${qs}`, {}],
        ['named twin', `/guide.md?${qs}`, {}],
        ['?format=markdown', `/guide?${qs}&format=markdown`, {}],
        ['Accept: text/markdown', `/guide?${qs}`, { accept: 'text/markdown' }],
    ];
    const kept = (r) => !/no-store/.test(r.headers.get('cache-control') || '') && /max-age=\d+/.test(r.headers.get('cache-control') || '');
    const PORTLAND = 'q=portland&radius=3';
    try {
        await check('fresh match: a 200 that may be kept, no label, in all four and the API', async () => {
            const api = await t.get(`/api/v1/guide?${PORTLAND}`);
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.headers.get('cache-control'), 'public, max-age=300');
            assert.deepStrictEqual([api.json().location_stale, api.json().location.stale, api.json().stale], [false, false, false]);
            for (const [what, path, headers] of ways(PORTLAND)) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 200, what);
                assert.ok(kept(r), `${what}: ${r.headers.get('cache-control')}`);
                assert.ok(!r.text.includes(LOCATION_LABEL), what);
            }
        });

        await check('fresh match saved, Nominatim down: still the saved answer, a 200 that may be kept, no label', async () => {
            up.geocodeStatus = 503;
            const before = asked();
            const api = await t.get(`/api/v1/guide?${PORTLAND}`);
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.headers.get('cache-control'), 'public, max-age=300');
            assert.strictEqual(api.json().location_stale, false);
            for (const [what, path, headers] of ways(PORTLAND)) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 200, what);
                assert.ok(kept(r), `${what}: ${r.headers.get('cache-control')}`);
            }
            assert.strictEqual(asked(), before, 'a fresh saved answer does not ask Nominatim');
            up.geocodeStatus = 200;
        });

        await check('expired match, Nominatim down, places fresh: the places, labelled, a 200 never kept, in all four and the API', async () => {
            await expire('nominatim');
            up.geocodeStatus = 503;
            const api = await t.get(`/api/v1/guide?${PORTLAND}`);
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.headers.get('cache-control'), 'private, no-store');
            const out = api.json();
            assert.strictEqual(out.location_stale, true);
            assert.strictEqual(out.location.stale, true);
            assert.ok(out.location.geocoded_at, 'when the place was looked up is given');
            assert.strictEqual(out.stale, false, 'the places themselves are fresh');
            assert.ok(out.results.some((x) => x.name === 'City Museum'));
            for (const [what, path, headers] of ways(PORTLAND)) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 200, `${what}: ${r.status} ${r.text.slice(0, 200)}`);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
                assert.ok(r.text.includes('City Museum'), `${what}: the good places are shown`);
                assert.ok(r.text.includes(LOCATION_LABEL), `${what}: labelled`);
                assert.ok(!r.text.includes(PLACES_LABEL), `${what}: the places are not called stale`);
            }
            const head = await t.get(`/guide.md?${PORTLAND}`, { method: 'HEAD' });
            assert.strictEqual(head.status, 200);
            assert.strictEqual(head.headers.get('cache-control'), 'private, no-store');
            assert.strictEqual(head.text, '');
        });

        await check('Nominatim back: the place is looked up again, no label, a 200 that may be kept', async () => {
            up.geocodeStatus = 200;
            const before = asked();
            const api = await t.get(`/api/v1/guide?${PORTLAND}`);
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.headers.get('cache-control'), 'public, max-age=300');
            assert.deepStrictEqual([api.json().location_stale, api.json().location.stale], [false, false]);
            assert.strictEqual(asked(), before + 1, 'Nominatim was asked');
            for (const [what, path, headers] of ways(PORTLAND)) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 200, what);
                assert.ok(kept(r), `${what}: ${r.headers.get('cache-control')}`);
                assert.ok(!r.text.includes(LOCATION_LABEL), what);
            }
        });

        await check('only the places are out (Nominatim fresh): the places label alone, never kept', async () => {
            await expire('overpass');
            up.overpassStatus = 503;
            const api = await t.get(`/api/v1/guide?${PORTLAND}`);
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.headers.get('cache-control'), 'private, no-store');
            assert.deepStrictEqual([api.json().stale, api.json().location_stale], [true, false]);
            for (const [what, path, headers] of ways(PORTLAND)) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 200, what);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
                assert.ok(r.text.includes(PLACES_LABEL) && !r.text.includes(LOCATION_LABEL), `${what}: ${r.text.slice(0, 300)}`);
            }
        });

        await check('both out and both expired: both labels, never kept', async () => {
            await expire('nominatim');
            await expire('overpass');
            up.geocodeStatus = 503;
            up.overpassStatus = 503;
            const api = await t.get(`/api/v1/guide?${PORTLAND}`);
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.headers.get('cache-control'), 'private, no-store');
            assert.deepStrictEqual([api.json().stale, api.json().location_stale], [true, true]);
            for (const [what, path, headers] of ways(PORTLAND)) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 200, what);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
                assert.ok(r.text.includes(PLACES_LABEL) && r.text.includes(LOCATION_LABEL), what);
            }
            up.geocodeStatus = 200;
            up.overpassStatus = 200;
            const back = await t.get(`/api/v1/guide?${PORTLAND}`);
            assert.strictEqual(back.headers.get('cache-control'), 'public, max-age=300');
            assert.deepStrictEqual([back.json().stale, back.json().location_stale], [false, false]);
        });

        await check('fresh no-match: a 404 never kept, also with Nominatim down while it is fresh', async () => {
            for (const status of [200, 503]) {
                up.geocodeStatus = status;
                const api = await t.get('/api/v1/guide?q=nowhere');
                assert.strictEqual(api.status, 404, `${status}: ${api.text}`);
                assert.strictEqual(api.json().code, 'fun.guide.not_found');
                assert.match(api.headers.get('cache-control'), /no-store/);
                for (const [what, path, headers] of ways('q=nowhere')) {
                    const r = await t.get(path, { headers });
                    assert.strictEqual(r.status, 404, `${status} ${what}: ${r.status}`);
                    assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
                }
            }
            up.geocodeStatus = 200;
        });

        await check('expired no-match, Nominatim down: a retryable 502 never kept, in all four and the API; a 404 again once it answers', async () => {
            await expire('nominatim');
            up.geocodeStatus = 503;
            const api = await t.get('/api/v1/guide?q=nowhere');
            assert.strictEqual(api.status, 502, api.text);
            assert.strictEqual(api.json().code, 'fun.guide.upstream');
            assert.match(api.json().detail || '', /Nominatim/);
            assert.match(api.headers.get('cache-control'), /no-store/);
            for (const [what, path, headers] of ways('q=nowhere')) {
                const r = await t.get(path, { headers });
                assert.strictEqual(r.status, 502, `${what}: ${r.status} ${r.text.slice(0, 200)}`);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', what);
                assert.ok(r.text.includes('Nominatim'), `${what}: says why`);
            }
            const head = await t.get('/guide.md?q=nowhere', { method: 'HEAD' });
            assert.strictEqual(head.status, 502);
            assert.strictEqual(head.text, '');
            up.geocodeStatus = 200;
            const back = await t.get('/api/v1/guide?q=nowhere');
            assert.strictEqual(back.status, 404, back.text);
        });

        await check('coordinates never ask Nominatim: a 200 that may be kept while it is down', async () => {
            up.geocodeStatus = 503;
            const before = asked();
            const api = await t.get('/api/v1/guide?lat=45.5152&lon=-122.6784&radius=3');
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.headers.get('cache-control'), 'public, max-age=300');
            assert.deepStrictEqual([api.json().location.from, api.json().location_stale], ['coordinates', false]);
            assert.strictEqual(asked(), before);
            up.geocodeStatus = 200;
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
