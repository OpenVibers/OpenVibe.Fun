'use strict';
/**
 * An answer from OpenStreetMap is checked before it is saved. Overpass answers a query that timed out or ran out of memory
 * with a 200 and a "runtime error" remark next to an empty list, and a proxy can answer 200 with something that is not a
 * list at all. Until this file, either was saved as a fresh "nothing here" for 7 days, over the last good answer, and the
 * next server was never asked. Now it counts as that server failing: the next one is asked, the last good answer is
 * served (marked stale) when none can answer, and with nothing saved the search is an error, not an empty page. A real
 * empty list is still kept.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { overpassProblem } = require('../server/guide/upstream');

const RUNTIME_ERROR = { version: 0.6, remark: 'runtime error: Query timed out in "query" at line 3 after 26 seconds.', elements: [] };

(async () => {
    // Our own places index comes first (OV_PLACES_URL); it answers `own.body` with a 200, or a 404 when that is null.
    const own = { asked: 0, body: null };
    const srv = http.createServer((req, res) => {
        own.asked++;
        req.resume().on('end', () => {
            res.writeHead(own.body == null ? 404 : 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(own.body == null ? { code: 'sources.places.elsewhere' } : own.body));
        });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const t = await boot({ env: { OV_PLACES_URL: `http://127.0.0.1:${srv.address().port}/internal/places/interpreter` } });
    const open = () => t.upstreams.requestsFor('/interpreter').length;
    const db = t.ctx.s.db;
    const overpassRows = () => db.many("SELECT key, body, fetched_at, expires_at FROM fun_geo_cache WHERE key LIKE 'overpass:%' ORDER BY key");
    try {
        await check('the first server answers a runtime error with a 200: the next server is asked and its places are shown', async () => {
            own.body = RUNTIME_ERROR;
            const r = await t.get('/api/v1/guide?q=portland&radius=2');
            assert.strictEqual(r.status, 200, r.text);
            const out = r.json();
            assert.ok(out.results.some((x) => x.name === 'City Museum'), JSON.stringify(out.results.map((x) => x.name)));
            assert.strictEqual(out.stale, false);
            assert.deepStrictEqual([own.asked, open()], [1, 1]);
        });

        await check('the first server answers 200 with something that is not a list of places: the next server is asked', async () => {
            t.upstreams.state.overpassBody = null;
            own.body = { version: 0.6, osm3s: {} };
            const r = await t.get('/api/v1/guide?q=portland&radius=4');
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.json().results.some((x) => x.name === 'City Museum'));
            assert.deepStrictEqual([own.asked, open()], [2, 2]);
            own.body = null;
        });

        const bad = [
            ['a runtime error remark with an empty list', RUNTIME_ERROR],
            ['no list of elements', { version: 0.6 }],
            ['a list with broken entries', { elements: [null, 'x'] }],
            ['a bare string', '<html>busy</html>'],
        ];
        for (const [i, [what, body]] of bad.entries()) {
            await check(`every server answers 200 with ${what}: the saved places are kept and served as stale`, async () => {
                const path = `/api/v1/guide?q=portland&radius=${11 + i}`;
                t.upstreams.state.overpassBody = null;
                const first = (await t.get(path)).json();
                assert.ok(first.results.length > 0);
                await db.exec("UPDATE fun_geo_cache SET expires_at = now() - interval '1 minute' WHERE key LIKE 'overpass:%'");
                const before = await overpassRows();
                t.upstreams.state.overpassBody = body;
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, r.text);
                const out = r.json();
                assert.strictEqual(out.stale, true, 'the answer is the saved one, marked stale');
                assert.strictEqual(out.fetched_at, first.fetched_at);
                assert.deepStrictEqual(out.results.map((x) => x.name), first.results.map((x) => x.name));
                assert.deepStrictEqual(await overpassRows(), before, 'nothing saved was overwritten');
                t.upstreams.state.overpassBody = null;
            });
        }

        await check('nothing saved and every server answers a runtime error with a 200: the search is a 502, not an empty answer', async () => {
            t.upstreams.state.overpassBody = RUNTIME_ERROR;
            const r = await t.get('/api/v1/guide?q=portland&radius=6');
            assert.strictEqual(r.status, 502, r.text);
            assert.strictEqual(r.json().code, 'fun.guide.upstream');
            const page = await t.get('/guide?q=portland&radius=6');
            assert.strictEqual(page.status, 502);
            assert.ok(!page.text.includes('id="fu-guide-results"'), 'no empty result list is drawn');
            t.upstreams.state.overpassBody = null;
        });

        await check('a real empty answer is kept: shown as nothing here, saved and not asked again', async () => {
            t.upstreams.state.overpassBody = null;
            const saved = t.upstreams.state.elements;
            t.upstreams.state.elements = [];
            const r = await t.get('/api/v1/guide?q=portland&radius=8');
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json().results.length, r.json().stale, r.json().cached], [0, false, false]);
            const asked = open();
            const again = (await t.get('/api/v1/guide?q=portland&radius=8')).json();
            assert.deepStrictEqual([again.results.length, again.stale, again.cached], [0, false, true]);
            assert.strictEqual(open(), asked, 'the saved empty answer is used');
            t.upstreams.state.elements = saved;
        });

        await check('our own index\'s "not kept here" remark is not an error', () => {
            assert.strictEqual(overpassProblem({ remark: 'not kept here: nwr["amenity"="planetarium"](around:3000,45.5,-122.6);', elements: [] }), null);
            assert.strictEqual(overpassProblem({ elements: [] }), null);
            assert.ok(overpassProblem(RUNTIME_ERROR));
        });

        await check('Nominatim answers 200 with something that is not a list: a 502, and nothing is saved over a later answer', async () => {
            t.upstreams.state.overpassBody = null;
            t.upstreams.state.geocodeBody = { error: 'Unable to geocode' };
            const r = await t.get('/api/v1/guide?q=seattle');
            assert.strictEqual(r.status, 502, r.text);
            t.upstreams.state.geocodeBody = null;
            // The failure is remembered for a moment (FUN_OSM_RETRY_AFTER_MS) so the search is not repeated at once; nothing was saved.
            const saved = await db.many("SELECT key FROM fun_geo_cache WHERE key LIKE 'nominatim:%'");
            assert.strictEqual(saved.length, 1, 'only portland is saved');
        });
    } finally {
        await t.close();
        srv.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
