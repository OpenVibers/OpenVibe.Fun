'use strict';
/**
 * The guide page, read without JavaScript, says where its places came from, when they were fetched and how far it
 * looked; when OpenStreetMap is down and the last saved answer is shown, the page says so instead of passing old
 * places off as fresh.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        await check('a fresh answer names its source, its fetch time and its radius, with no outage note', async () => {
            const api = (await t.get('/api/v1/guide?q=portland&radius=3')).json();
            assert.strictEqual(api.stale, false);
            const r = await t.get('/guide?q=portland&radius=3');
            assert.strictEqual(r.status, 200, r.text);
            const source = r.text.match(/<p class="fu-fine" id="fu-guide-source">([\s\S]*?)<\/p>/);
            assert.ok(source, 'the source line is on the page');
            assert.match(source[1], /Places within 3 km from OpenStreetMap, fetched <time datetime="[^"]+">\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC<\/time>/);
            assert.ok(source[1].includes('© OpenStreetMap contributors'));
            assert.ok(!r.text.includes('id="fu-guide-stale"'), 'no outage note while OpenStreetMap answers');
        });

        await check('when OpenStreetMap is down, the saved places are shown and labelled as the last answer', async () => {
            const first = (await t.get('/api/v1/guide?q=portland&radius=3')).json();
            await t.ctx.s.db.exec("UPDATE fun_geo_cache SET expires_at = now() - interval '1 minute'");
            t.upstreams.state.overpassStatus = 503;
            const r = await t.get('/guide?q=portland&radius=3');
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.text.includes('City Museum'), 'the saved places are still shown');
            const note = r.text.match(/<p class="fu-note" role="status" id="fu-guide-stale">([\s\S]*?)<\/p>/);
            assert.ok(note, 'the outage note is on the page');
            assert.ok(note[1].startsWith('OpenStreetMap is not answering just now'));
            assert.ok(note[1].includes(`<time datetime="${first.fetched_at}">`), 'the note dates the saved answer');
            assert.ok(r.text.includes(`fetched <time datetime="${first.fetched_at}">`), 'the source line keeps the saved fetch time');
        });
    } finally {
        await t.close();
    }
    done();
})();
