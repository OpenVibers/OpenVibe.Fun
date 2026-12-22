'use strict';
/**
 * An answer from OpenStreetMap is checked before it is saved. Overpass answers a query that timed out or ran out of memory
 * with a 200 and a "runtime error" remark next to an empty list, and a proxy can answer 200 with something that is not a
 * list at all. Until this file, either was saved as a fresh "nothing here" for 7 days, over the last good answer, and the
 * next server was never asked. Now it counts as that server failing: the next one is asked, the last good answer is
 * served (marked stale) when none can answer, and with nothing saved the search is an error, not an empty page. A real
 * empty list is still kept.
 *
 * The same holds for a list whose records are not places (no type, id or point), for Nominatim matches without a point, and
 * for an answer saved before these checks: it is read back as a miss and asked again, never served as "nothing here" or as
 * the stale fallback. Our own index's part answer ("not kept here: …", OpenVibe.Sources) is not the whole answer: the public
 * servers are asked, and only when none can answer in full is it served, marked partial and unsaved, if it found anything.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { overpassProblem, overpassPartial, nominatimProblem, sha } = require('../server/guide/upstream');
const { toResult } = require('../server/guide/places');

const RUNTIME_ERROR = { version: 0.6, remark: 'runtime error: Query timed out in "query" at line 3 after 26 seconds.', elements: [] };
const NOT_KEPT = 'not kept here: nwr["amenity"="planetarium"](around:3000,45.5,-122.6);';
const OWN_PLACE = { type: 'node', id: 77, lat: 45.518, lon: -122.679, tags: { name: 'Our Partial Gallery', tourism: 'gallery' } };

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
            ['records that are not places (no type, id or point)', { elements: [{}, { tags: { name: 'x' } }] }],
            ['a node without a point', { elements: [{ type: 'node', id: 5, tags: { name: 'Nowhere', tourism: 'museum' } }] }],
            ['a record with a broken id, point or tags', { elements: [{ type: 'node', id: 'x', lat: 45.5, lon: -122.6 }, { type: 'way', id: 6, center: { lat: 'north' } }, { type: 'node', id: 7, lat: 45.5, lon: -122.6, tags: 'museum' }] }],
            ['ways and relations with nowhere on the map', { elements: [{ type: 'way', id: 8, tags: { name: 'A' } }, { type: 'relation', id: 9, tags: { name: 'B' } }] }],
            ['a place whose name is a number (tags that are not text)', { elements: [{ type: 'node', id: 10, lat: 45.517, lon: -122.68, tags: { name: 5, tourism: 'museum' } }] }],
            ['a place whose kind is an object (tags that are not text)', { elements: [{ type: 'node', id: 11, lat: 45.517, lon: -122.68, tags: { name: 'Odd', tourism: { museum: true } } }] }],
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

        await check('nothing saved and every server answers 200 with records that are not places: a 502, not an empty answer, and nothing saved', async () => {
            t.upstreams.state.overpassBody = { elements: [{ tags: { name: 'x' } }] };
            const r = await t.get('/api/v1/guide?q=portland&radius=6.5');
            assert.strictEqual(r.status, 502, r.text);
            assert.strictEqual(r.json().code, 'fun.guide.upstream');
            t.upstreams.state.overpassBody = null;
        });

        for (const [i, [what, body]] of [['a runtime error remark with an empty list', RUNTIME_ERROR], ['records that are not places', { elements: [{}] }], ['our own index\'s part answer', { remark: NOT_KEPT, elements: [] }], ['a place whose name is a list', { elements: [{ type: 'node', id: 12, lat: 45.517, lon: -122.68, tags: { name: ['x'], tourism: 'museum' } }] }]].entries()) {
            await check(`an answer saved before the checks (${what}) is not served as fresh: the servers are asked and their places shown`, async () => {
                const path = `/api/v1/guide?q=portland&radius=${2.25 + i}`;
                t.upstreams.state.overpassBody = null;
                const first = (await t.get(path)).json();
                assert.ok(first.results.length > 0);
                await db.exec('UPDATE fun_geo_cache SET body = $1::jsonb WHERE key = $2', [JSON.stringify(body), `overpass:v1:${sha(first.query)}`]);
                const asked = open();
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, r.text);
                const out = r.json();
                assert.deepStrictEqual(out.results.map((x) => x.name), first.results.map((x) => x.name));
                assert.deepStrictEqual([out.stale, out.cached], [false, false]);
                assert.strictEqual(open(), asked + 1, 'asked again in place of the bad saved answer');
            });
        }

        await check('an expired answer saved before the checks, and every server failing: a 502, not that answer as stale', async () => {
            const path = '/api/v1/guide?q=portland&radius=9.5';
            t.upstreams.state.overpassBody = null;
            const first = (await t.get(path)).json();
            assert.ok(first.results.length > 0);
            await db.exec("UPDATE fun_geo_cache SET body = $1::jsonb, expires_at = now() - interval '1 minute' WHERE key = $2", [JSON.stringify(RUNTIME_ERROR), `overpass:v1:${sha(first.query)}`]);
            t.upstreams.state.overpassStatus = 503;
            const r = await t.get(path);
            assert.strictEqual(r.status, 502, r.text);
            t.upstreams.state.overpassStatus = 200;
        });

        await check('our own index answers in full with a place whose tags are not text: the public server is asked and its places shown and saved', async () => {
            own.body = { version: 0.6, elements: [{ ...OWN_PLACE, tags: { name: { en: 'Odd' }, tourism: 'gallery' } }] };
            const before = own.asked;
            const asked = open();
            const r = await t.get('/api/v1/guide?q=portland&radius=3.6');
            assert.strictEqual(r.status, 200, r.text);
            const out = r.json();
            assert.ok(out.results.some((x) => x.name === 'City Museum'), JSON.stringify(out.results.map((x) => x.name)));
            assert.deepStrictEqual([out.partial, out.stale, own.asked - before, open() - asked], [false, false, 1, 1]);
            const row = await db.maybe('SELECT body FROM fun_geo_cache WHERE key = $1', [`overpass:v1:${sha(out.query)}`]);
            assert.ok(row && row.body.elements.every((el) => typeof el.tags.name === 'string'), 'the public answer is the one saved');
            own.body = null;
        });

        await check('our own index answers part of the question with places: the public server is asked and its whole answer shown and saved', async () => {
            own.body = { version: 0.6, remark: NOT_KEPT, elements: [OWN_PLACE] };
            const before = own.asked;
            const asked = open();
            const r = await t.get('/api/v1/guide?q=portland&radius=3.75');
            assert.strictEqual(r.status, 200, r.text);
            const out = r.json();
            assert.ok(out.results.some((x) => x.name === 'City Museum'), JSON.stringify(out.results.map((x) => x.name)));
            assert.ok(!out.results.some((x) => x.name === 'Our Partial Gallery'));
            assert.deepStrictEqual([out.partial, out.stale, own.asked - before, open() - asked], [false, false, 1, 1]);
            const again = (await t.get('/api/v1/guide?q=portland&radius=3.75')).json();
            assert.deepStrictEqual([again.cached, again.results.map((x) => x.name)], [true, out.results.map((x) => x.name)]);
            own.body = null;
        });

        await check('our own index answers part of the question with nothing: the public server is asked, not "nothing here"', async () => {
            own.body = { version: 0.6, remark: NOT_KEPT, elements: [] };
            const r = await t.get('/api/v1/guide?q=portland&radius=4.75');
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.json().results.some((x) => x.name === 'City Museum'));
            assert.strictEqual(r.json().partial, false);
            own.body = null;
        });

        await check('a part answer with places and no public server answering, nothing saved: served marked partial, never saved', async () => {
            own.body = { version: 0.6, remark: NOT_KEPT, elements: [OWN_PLACE] };
            t.upstreams.state.overpassStatus = 503;
            const rows = (await overpassRows()).length;
            const r = await t.get('/api/v1/guide?q=portland&radius=5.75');
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json().results.map((x) => x.name), r.json().partial, r.json().stale], [['Our Partial Gallery'], true, false]);
            assert.strictEqual((await overpassRows()).length, rows, 'the part answer is not saved');
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', 'an outage answer is never kept');
            const page = await t.get('/guide?q=portland&radius=5.75');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('id="fu-guide-partial"'), 'the page says some places may be missing');
            assert.strictEqual(page.headers.get('cache-control'), 'private, no-store', 'the page is never kept');
            for (const [what, path, headers] of [['named twin', '/guide.md?q=portland&radius=5.75', {}], ['?format=markdown', '/guide?q=portland&radius=5.75&format=markdown', {}], ['Accept: text/markdown', '/guide?q=portland&radius=5.75', { accept: 'text/markdown' }]]) {
                const twin = await t.get(path, { headers });
                assert.strictEqual(twin.status, 200, `${what}: ${twin.status}`);
                assert.strictEqual(twin.headers.get('cache-control'), 'private, no-store', what);
                assert.ok(twin.text.includes('Our Partial Gallery') && twin.text.includes('Some places may be missing'), `${what}: ${twin.text.slice(0, 300)}`);
            }
            t.upstreams.state.overpassStatus = 200;
            own.body = null;
        });

        await check('a part answer whose places the filters all take away, no public server answering: a 502 everywhere, not a kept "nothing here"', async () => {
            own.body = { version: 0.6, remark: NOT_KEPT, elements: [OWN_PLACE] };
            t.upstreams.state.overpassStatus = 503;
            const qs = 'q=portland&radius=8.75&accessible=1';
            const r = await t.get(`/api/v1/guide?${qs}`);
            assert.strictEqual(r.status, 502, r.text);
            assert.strictEqual(r.json().code, 'fun.guide.upstream');
            for (const [what, path, headers] of [['HTML', `/guide?${qs}`, {}], ['named twin', `/guide.md?${qs}`, {}], ['Accept: text/markdown', `/guide?${qs}`, { accept: 'text/markdown' }]]) {
                const page = await t.get(path, { headers });
                assert.strictEqual(page.status, 502, `${what}: ${page.status}`);
                assert.strictEqual(page.headers.get('cache-control'), 'private, no-store', what);
                assert.ok(!page.text.includes('Nothing matched those filters'), `${what}: not drawn as an empty answer`);
            }
            t.upstreams.state.overpassStatus = 200;
            own.body = null;
        });

        await check('a part answer with nothing and no public server answering, nothing saved: a 502, not "nothing here"', async () => {
            own.body = { version: 0.6, remark: NOT_KEPT, elements: [] };
            t.upstreams.state.overpassStatus = 503;
            const r = await t.get('/api/v1/guide?q=portland&radius=6.75');
            assert.strictEqual(r.status, 502, r.text);
            t.upstreams.state.overpassStatus = 200;
            own.body = null;
        });

        await check('a part answer and no public server answering, a whole answer saved: the saved one is served stale and kept', async () => {
            const path = '/api/v1/guide?q=portland&radius=7.75';
            const first = (await t.get(path)).json();
            assert.ok(first.results.length > 0);
            await db.exec("UPDATE fun_geo_cache SET expires_at = now() - interval '1 minute' WHERE key LIKE 'overpass:%'");
            const before = await overpassRows();
            own.body = { version: 0.6, remark: NOT_KEPT, elements: [OWN_PLACE] };
            t.upstreams.state.overpassStatus = 503;
            const out = (await t.get(path)).json();
            assert.deepStrictEqual([out.stale, out.partial, out.fetched_at], [true, false, first.fetched_at]);
            assert.deepStrictEqual(out.results.map((x) => x.name), first.results.map((x) => x.name));
            assert.deepStrictEqual(await overpassRows(), before, 'nothing saved was overwritten');
            t.upstreams.state.overpassStatus = 200;
            own.body = null;
        });

        await check('the checks themselves: an error is not a part answer, a part answer is not an error, matches need a point', () => {
            assert.strictEqual(overpassProblem({ remark: NOT_KEPT, elements: [] }), null);
            assert.strictEqual(overpassPartial({ remark: NOT_KEPT, elements: [] }), true);
            assert.strictEqual(overpassPartial({ elements: [] }), false);
            assert.strictEqual(overpassPartial(RUNTIME_ERROR), false);
            assert.strictEqual(overpassProblem({ elements: [] }), null);
            assert.strictEqual(overpassProblem({ elements: [{ type: 'way', id: 3, center: { lat: 45.5, lon: -122.6 } }, { type: 'relation', id: 4 }] }), null, 'a relation without a center is skipped, not broken');
            assert.ok(overpassProblem(RUNTIME_ERROR));
            assert.strictEqual(nominatimProblem([]), null);
            assert.strictEqual(nominatimProblem([{ lat: '45.5', lon: '-122.6' }]), null);
            assert.ok(nominatimProblem([{ display_name: 'Portland' }]));
            assert.ok(nominatimProblem([{ lat: '', lon: '-122.6' }]));
            assert.ok(nominatimProblem([{ lat: '45.5', lon: '-122.6', display_name: { en: 'Portland' } }]), 'a name that is not text');
            assert.ok(overpassProblem({ elements: [{ type: 'node', id: 1, lat: 45.5, lon: -122.6, tags: { name: 7 } }] }), 'a tag that is not text');
            const origin = { lat: 45.5, lon: -122.6 };
            const way = toResult({ type: 'way', id: 3, lat: 1000, lon: 1000, center: { lat: 45.51, lon: -122.61 }, tags: { name: 'W', leisure: 'park' } }, origin);
            assert.deepStrictEqual([way.lat, way.lon], [45.51, -122.61], 'a way is where its center is');
            assert.strictEqual(toResult({ type: 'node', id: 4, lat: null, lon: null }, origin), null, 'a node without a point is no place');
            assert.strictEqual(toResult({ type: 'node', id: 5, lat: 95, lon: 10 }, origin), null, 'a point off the globe is no place');
            assert.strictEqual(toResult({ type: 'node', id: 6, lat: 45.5, lon: -122.6, tags: { name: 9, tourism: 'museum' } }, origin).name, 'Museum', 'a tag that is not text is not read');
        });

        await check('Nominatim answers 200 with matches that have no point: a 502, and nothing is saved', async () => {
            t.upstreams.state.geocodeBody = [{ display_name: 'Tacoma, Washington' }];
            const r = await t.get('/api/v1/guide?q=tacoma');
            assert.strictEqual(r.status, 502, r.text);
            t.upstreams.state.geocodeBody = null;
            const saved = await db.many("SELECT key FROM fun_geo_cache WHERE key LIKE 'nominatim:%'");
            assert.strictEqual(saved.length, 1, 'only portland is saved');
        });

        await check('a Nominatim answer saved before the checks with no point is not served: Nominatim is asked again', async () => {
            await db.exec("UPDATE fun_geo_cache SET body = '[{\"display_name\": \"Portland\"}]'::jsonb WHERE key LIKE 'nominatim:%'");
            const asked = t.upstreams.requestsFor('/search').length;
            const r = await t.get('/api/v1/guide?q=portland&radius=2');
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.json().results.length > 0);
            assert.strictEqual(t.upstreams.requestsFor('/search').length, asked + 1);
        });

        await check('Nominatim answers 200 with a match whose name is not text: a 502, and nothing is saved', async () => {
            t.upstreams.state.geocodeBody = [{ lat: '44.05', lon: '-123.09', display_name: { en: 'Eugene, Oregon' } }];
            const r = await t.get('/api/v1/guide?q=eugene');
            assert.strictEqual(r.status, 502, r.text);
            t.upstreams.state.geocodeBody = null;
            const saved = await db.many("SELECT key FROM fun_geo_cache WHERE key LIKE 'nominatim:%'");
            assert.strictEqual(saved.length, 1, 'only portland is saved');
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
