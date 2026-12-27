'use strict';
/**
 * Three bounds that keep the room working over time:
 *  - the chat reader skips a plan a day after its voting closed, so an open quest board's chat is still read when
 *    twenty or more older channels have plans nobody decided;
 *  - a quest staff hid stays off its board (page, Markdown twin and API) and its own page for everyone but staff and
 *    the board's streamer, even when the streamer later widens its audience; a suggestion that was not chosen stays listed;
 *  - the guide cache drops answers past their stale window and keeps the ones the outage fallback still serves.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createUpstreams } = require('../server/guide/upstream');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** A subject that sorts before any subject the mock Network hands out (an older account). */
const olderSubject = (i) => `usr_${'0'.repeat(24)}${CROCKFORD[Math.floor(i / 32)]}${CROCKFORD[i % 32]}`;

(async () => {
    const t = await boot();
    try {
        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const kim = t.network.addUser('kim');
        const mod = t.network.addUser('mod', { role: 'global_mod' });
        const db = t.ctx.s.db;
        const future = new Date(Date.now() + 172_800_000).toISOString();

        await check('a plan a day past its voting close no longer holds one of the 20 chat channels read', async () => {
            for (let i = 1; i <= 21; i++) {
                const subject = olderSubject(i);
                const out = await t.ctx.store.createPlan({ ownerSubject: subject, title: `Old plan ${i}`, startsAt: future, visibility: 'public', chatUsername: `old${i}`, chatSubject: subject, options: [{ title: 'A' }, { title: 'B' }] });
                assert.strictEqual(out.ok, true, out.message);
            }
            // Voting closed two days ago and nobody pressed decide: the plans are still 'voting'.
            await db.exec("UPDATE fun_plans SET closes_at = now() - interval '2 days' WHERE title LIKE 'Old plan %'");
            // One closed an hour ago: inside the day it is still read, as a board is.
            await db.exec("UPDATE fun_plans SET closes_at = now() - interval '1 hour' WHERE title = 'Old plan 21'");
            const b = await t.get('/api/v1/quests/boards', { as: ada, json: { live_username: 'ada', title: 'Newer board' } });
            assert.strictEqual(b.status, 201, b.text);
            const out = await t.ctx.chatSync.runOnce();
            assert.strictEqual(out.channels, 2, JSON.stringify(out));
            assert.strictEqual(out.suggestions, 1, 'the open board took its chat suggestion');
            assert.ok(await db.maybe("SELECT 1 AS x FROM fun_quests WHERE board_id = $1 AND source = 'chat'", [b.json().id]));
        });

        await check('a quest staff hid is left off its board and its page, also after its streamer widens it again', async () => {
            const b = await t.get('/api/v1/quests/boards', { as: bo, json: { live_username: 'bo', title: 'Bo board' } });
            assert.strictEqual(b.status, 201, b.text);
            const board = b.json();
            const suggest = async (title) => {
                const r = await t.get(`/api/v1/quests/boards/${board.id}/suggest`, { as: kim, json: { title, brief: 'Walk ten minutes.' } });
                assert.strictEqual(r.status, 201, r.text);
                return r.json();
            };
            const chosen = await suggest('Find the tallest tree in the park');
            const passed = await suggest('Count the red doors on one street');
            const hidden = await suggest('Find the loudest fountain downtown');
            const late = await suggest('Find the oldest bench by the river');
            // One is hidden while it is still a suggestion, one after it was passed over for the chosen quest.
            assert.strictEqual((await t.get(`/api/v1/quests/${hidden.slug}/hide`, { as: mod, method: 'POST' })).status, 200);
            assert.strictEqual((await t.get(`/api/v1/quests/${chosen.slug}/accept`, { as: bo, json: {} })).status, 200);
            assert.strictEqual((await t.get(`/api/v1/quests/${late.slug}/hide`, { as: mod, method: 'POST' })).status, 200);
            // The streamer opens both to anyone with the link again through the Share sheet.
            for (const q of [hidden, late]) {
                const path = `/api/v1/quest/${encodeURIComponent(q.slug)}/share`;
                const headers = { 'x-requested-with': 'ov-share' };
                const first = await t.get(path, { as: bo, headers });
                assert.strictEqual(first.status, 200, first.text);
                const put = await t.get(path, { as: bo, method: 'PUT', json: { audience: 'link' }, headers: { ...headers, 'if-match': first.headers.get('etag') } });
                assert.strictEqual(put.status, 200, put.text);
                assert.strictEqual(await db.value('SELECT visibility FROM fun_quests WHERE slug = $1', [q.slug]), 'unlisted');
            }

            const slugsFor = async (as) => (await t.get(`/api/v1/quests/boards/${board.id}`, as ? { as } : {})).json().quests.map((q) => q.slug);
            for (const who of [null, kim]) {
                const slugs = await slugsFor(who);
                assert.ok(!slugs.includes(hidden.slug), 'the quest hidden as a suggestion is not in the board API');
                assert.ok(!slugs.includes(late.slug), 'the quest hidden after it was passed over is not in the board API');
                assert.ok(slugs.includes(chosen.slug), 'the chosen quest is listed');
            }
            const own = await slugsFor(bo);
            assert.deepStrictEqual(own, [chosen.slug, passed.slug, hidden.slug, late.slug], 'its streamer still sees every quest, the not chosen one too');
            assert.strictEqual((await slugsFor(mod)).length, 4, 'staff still see every quest');

            const page = await t.get(`/quests/boards/${board.id}`);
            assert.strictEqual(page.status, 200, page.text);
            assert.ok(page.text.includes('Find the tallest tree'), 'the board page lists the chosen quest');
            assert.ok(!page.text.includes('Find the loudest fountain'), 'the board page leaves out the hidden quest');
            const twin = await t.get(`/quests/boards/${board.id}.md`);
            assert.strictEqual(twin.status, 200, twin.text);
            assert.ok(twin.text.includes('Find the tallest tree'));
            assert.ok(!twin.text.includes('Find the loudest fountain'), 'the Markdown twin leaves out the hidden quest');

            for (const q of [hidden, late]) {
                assert.ok(!page.text.includes(q.title) && !twin.text.includes(q.title));
                assert.strictEqual((await t.get(`/q/${q.slug}`)).status, 404);
                assert.strictEqual((await t.get(`/q/${q.slug}`, { as: kim })).status, 404);
                assert.strictEqual((await t.get(`/api/v1/quests/${q.slug}`)).status, 404);
            }
            assert.strictEqual((await t.get(`/q/${hidden.slug}`, { as: bo })).status, 200, 'its streamer can still open it');
        });

        await check('the guide cache drops answers past their stale window and keeps the outage fallback', async () => {
            let clock = Date.parse('2026-12-01T12:00:00Z');
            let down = false;
            const fetchImpl = async () => (down
                ? new Response('down', { status: 503 })
                : new Response(JSON.stringify({ _embedded: { events: [] } }), { status: 200, headers: { 'content-type': 'application/json' } }));
            const config = { ...t.config, ticketmaster: { ...t.config.ticketmaster, enabled: true, key: 'test-key', minIntervalMs: 0 } };
            const up = createUpstreams({ config, s: t.ctx.s, fetchImpl, now: () => clock, log: { warn() {} } });
            const day = 24 * 60 * 60_000;
            const seed = (key, expiredMsAgo) => db.exec(
                "INSERT INTO fun_geo_cache (key, body, fetched_at, expires_at) VALUES ($1, '{\"elements\":[]}'::jsonb, $2::timestamptz, $3::timestamptz)",
                [key, new Date(clock - expiredMsAgo - day).toISOString(), new Date(clock - expiredMsAgo).toISOString()]);
            await db.exec('DELETE FROM fun_geo_cache');
            await seed('overpass:v1:old', config.osm.staleTtlMs + day);
            await seed('overpass:v1:recent', config.osm.staleTtlMs - day);
            await seed('ticketmaster:v1:old', config.ticketmaster.staleTtlMs + 60_000);

            const hour = (h) => ({ latlong: '45.5,-122.6', startDateTime: `2026-12-01T${h}:00:00Z` });
            await up.ticketmaster(hour(12));
            clock += 60 * 60_000;
            await up.ticketmaster(hour(13));
            const keys = (await db.many('SELECT key FROM fun_geo_cache ORDER BY key')).map((r) => r.key);
            assert.ok(!keys.includes('overpass:v1:old'), 'an OSM answer past its stale window is gone');
            assert.ok(!keys.includes('ticketmaster:v1:old'), 'a Ticketmaster answer past its stale window is gone');
            assert.ok(keys.includes('overpass:v1:recent'), 'an OSM answer inside its stale window stays');
            assert.strictEqual(keys.filter((k) => k.startsWith('ticketmaster:')).length, 2, 'both hours are kept inside the window');

            down = true;
            const fallback = await up.ticketmaster(hour(12));
            assert.strictEqual(fallback.stale, true, 'the expired answer of the hour before is still served when Ticketmaster is down');

            down = false;
            clock += config.ticketmaster.staleTtlMs + 60 * 60_000;
            await up.ticketmaster(hour(14));
            const after = (await db.many("SELECT key FROM fun_geo_cache WHERE key LIKE 'ticketmaster:%'")).map((r) => r.key);
            assert.strictEqual(after.length, 1, 'only the newest Ticketmaster answer is left');
        });
    } finally {
        await t.close();
    }
    done();
})();
