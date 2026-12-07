'use strict';
/**
 * The local guide asks our own places index first (OpenVibe.Sources, OV_PLACES_URL), and a public Overpass server only when it cannot answer. Until
 * 2026-12-07 the guide asked overpass-api.de alone, whose policy excludes websites: searches were a 502, and production had not one of its answers in the cache.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { load } = require('../server/config');

(async () => {
    const own = { asked: 0, status: 200, elements: [{ type: 'node', id: 9, lat: 45.52, lon: -122.67, tags: { tourism: 'museum', name: 'Our Own Museum' } }] };
    const srv = http.createServer((req, res) => {
        own.asked++;
        req.resume().on('end', () => { res.writeHead(own.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(own.status === 200 ? { elements: own.elements } : { code: 'sources.places.elsewhere' })); });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const t = await boot({ env: { OV_PLACES_URL: `http://127.0.0.1:${srv.address().port}/internal/places/interpreter` } });
    const open = () => t.upstreams.requestsFor('/interpreter').length;
    try {
        await check('our own index answers, and no public server is asked', async () => {
            const r = await t.get('/api/v1/guide?q=portland');
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().results.map((x) => x.name), ['Our Own Museum']);
            assert.deepStrictEqual([own.asked, open()], [1, 0]);
        });
        await check('it cannot answer: the public server does, in the same search', async () => {
            own.status = 404;
            const r = await t.get('/api/v1/guide?q=portland&kind=arts');
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([own.asked, open()], [2, 1]);
        });
        await check('production asks ours by default, and never overpass-api.de', () => {
            const osm = load({ NODE_ENV: 'production', DATABASE_URL: 'postgres://x/y', BASE_URL: 'https://openvibe.fun' }).osm;
            assert.strictEqual(osm.placesUrl, 'http://127.0.0.1:4720/internal/places/interpreter');
            assert.deepStrictEqual(osm.overpassUrls, ['https://overpass.private.coffee/api/interpreter']);
        });
    } finally {
        await t.close();
        srv.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
