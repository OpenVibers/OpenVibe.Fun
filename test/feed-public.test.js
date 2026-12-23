'use strict';
/**
 * GET /api/v1/feed/public — OpenVibe.Fun's public feed source (openvibe-shared/feed-source; plan 10c, feed coverage
 * v2). Only public quests (accepted/live/completed/verified) and public plans (voting/decided) are listed, newest
 * first by publication/creation time, with cleaned/bounded text and https://openvibe.fun links. Unlisted, hidden,
 * suggested, rejected and cancelled rows never appear; no personal data, votes or locations are exposed. Anonymous
 * reads are CORS *, cached 60 s with ETag/304, limits clamp to 1..100, and a database failure is 503 feed.unavailable.
 */
const assert = require('assert');
const { normaliseItem } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/boot');
const { createFunFeed, ORIGIN } = require('../server/feed-source');

(async () => {
    const t = await boot();
    try {
        await check('empty store returns site fun and no items, anonymously with CORS, cache and ETag', async () => {
            const r = await t.get('/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
            assert.match(r.headers.get('content-type') || '', /application\/json/);
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
            assert.ok(r.headers.get('etag'));
            const body = r.json();
            assert.strictEqual(body.site, 'fun');
            assert.strictEqual(body.site_name, 'Fun');
            assert.deepStrictEqual(body.items, []);
            assert.ok(Number.isFinite(Date.parse(body.generated_at)));
        });

        const ada = t.network.addUser('ada');
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');
        const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
        const futureClose = new Date(Date.parse(future) - 3_600_000).toISOString();
        const ids = {
            hostile: 'qst_01JABCDEFGHJKMNPQRSTVWXYZ1',
            unlisted: 'qst_01JABCDEFGHJKMNPQRSTVWXYZ2',
            hiddenAccepted: 'qst_01JABCDEFGHJKMNPQRSTVWXYZ3',
            rejected: 'qst_01JABCDEFGHJKMNPQRSTVWXYZ4',
            cancelledPlan: 'pln_01JABCDEFGHJKMNPQRSTVWXYZ1',
        };
        let board = null;
        let questA = null;
        let questB = null;
        let planVoting = null;
        let planDecided = null;

        await check('seed public, unlisted, hidden, suggested, rejected, cancelled and hostile rows', async () => {
            const db = t.ctx.s.db;
            const b = await t.get('/api/v1/quests/boards', { as: ada, json: { live_username: 'ada', title: 'Feed board', city: 'Portland' } });
            assert.strictEqual(b.status, 201, b.text);
            board = b.json();
            const s1 = await t.get(`/api/v1/quests/boards/${board.id}/suggest`, { as: kim, json: { title: 'Sunrise bridge walk', brief: 'Walk to the bridge and watch the sunrise.', category: 'outside', accessible: true } });
            assert.strictEqual(s1.status, 201, s1.text);
            questA = s1.json();
            const a1 = await t.get(`/api/v1/quests/${questA.slug}/accept`, { as: ada, json: {} });
            assert.strictEqual(a1.status, 200, a1.text);

            const b2 = await t.get('/api/v1/quests/boards', { as: ada, json: { live_username: 'ada', title: 'Second feed board', city: 'Portland' } });
            assert.strictEqual(b2.status, 201, b2.text);
            const board2 = b2.json();
            const s2 = await t.get(`/api/v1/quests/boards/${board2.id}/suggest`, { as: bo, json: { title: 'Paint a community mural', brief: 'Join the afternoon mural painting.', category: 'brainy' } });
            assert.strictEqual(s2.status, 201, s2.text);
            questB = s2.json();
            assert.strictEqual((await t.get(`/api/v1/quests/${questB.slug}/accept`, { as: ada, json: {} })).status, 200);
            assert.strictEqual((await t.get(`/api/v1/quests/${questB.slug}/live`, { as: ada, json: {} })).status, 200);
            assert.strictEqual((await t.get(`/api/v1/quests/${questB.slug}/complete`, { as: ada, json: {} })).status, 200);

            // Raw hostile HTML/control text in a public quest, inserted directly so the stored row is hostile.
            await db.exec(
                `INSERT INTO fun_quests (id, board_id, slug, title, brief, category, source, status, visibility, city, streamer_username, chat_username, stream_url, accepted_at, created_at)
                 VALUES ($1, $2, 'glow-chalk', $3, $4, 'silly', 'streamer', 'live', 'public', 'Seattle', 'ada', 'ada', 'https://openvibe.live/', '2026-12-15T12:00:00.000Z', '2026-12-02T00:00:00.000Z')`,
                [ids.hostile, board.id, '<b>Glow</b> \u0001 chalk <img src=x onerror=alert(1)>', 'Bring <script>alert(1)</script>chalk & meet by the river.'],
            );
            // Non-public quest rows with newer timestamps prove they are filtered out, not just past the limit.
            await db.exec(
                `INSERT INTO fun_quests (id, board_id, slug, title, brief, category, source, status, visibility, streamer_username, chat_username, stream_url, accepted_at, created_at)
                 VALUES
                 ($1, $4, 'unlisted-idea', 'Unlisted suggestion', 'Should stay out of the feed.', 'chill', 'suggestion', 'suggested', 'unlisted', 'ada', 'ada', 'https://openvibe.live/', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z'),
                 ($2, $4, 'hidden-accepted', 'Hidden accepted quest', 'Hidden from everyone but its owner.', 'chill', 'streamer', 'accepted', 'hidden', 'ada', 'ada', 'https://openvibe.live/', '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z'),
                 ($3, $4, 'rejected-idea', 'Rejected suggestion', 'Rejected suggestions stay hidden.', 'chill', 'suggestion', 'rejected', 'hidden', 'ada', 'ada', 'https://openvibe.live/', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')`,
                [ids.unlisted, ids.hiddenAccepted, ids.rejected, board.id],
            );
            await db.exec("UPDATE fun_quests SET accepted_at = '2026-12-10T10:00:00.000Z', created_at = '2026-12-01T00:00:00.000Z', updated_at = '2026-12-01T00:00:00.000Z' WHERE id = $1", [questA.id]);
            await db.exec("UPDATE fun_quests SET accepted_at = '2026-12-12T09:30:00.000Z', created_at = '2026-12-03T00:00:00.000Z', updated_at = '2026-12-03T00:00:00.000Z' WHERE id = $1", [questB.id]);

            const p1 = await t.get('/api/v1/plans', { as: kim, json: { title: 'Saturday mural walk', summary: 'Meet at the market and paint a wall.', city: 'Portland', starts_at: future, timezone: 'UTC', visibility: 'public', options: [{ title: 'Mural walk' }, { title: 'Bowling' }] } });
            assert.strictEqual(p1.status, 201, p1.text);
            planVoting = p1.json();
            const p2 = await t.get('/api/v1/plans', { as: bo, json: { title: 'Sunday picnic vote', summary: 'Pick a park and bring snacks.', city: 'Seattle', starts_at: future, timezone: 'UTC', visibility: 'public', options: [{ title: 'Riverside park' }, { title: 'Hilltop garden' }] } });
            assert.strictEqual(p2.status, 201, p2.text);
            planDecided = p2.json();
            assert.strictEqual((await t.get(`/api/v1/plans/${planDecided.slug}/vote`, { as: bo, json: { option_id: planDecided.options[0].id } })).status, 200);
            const decided = await t.get(`/api/v1/plans/${planDecided.slug}/decide`, { as: bo, json: {} });
            assert.strictEqual(decided.status, 200, decided.text);
            assert.strictEqual(decided.json().status, 'decided');

            const unlisted = await t.get('/api/v1/plans', { as: kim, json: { title: 'Link only picnic', starts_at: future, timezone: 'UTC', options: [{ title: 'Somewhere' }] } });
            assert.strictEqual(unlisted.status, 201, unlisted.text);
            assert.strictEqual(unlisted.json().visibility, 'unlisted');
            const hidden = await t.get('/api/v1/plans', { as: kim, json: { title: 'Only for me plan', starts_at: future, timezone: 'UTC', visibility: 'hidden', options: [{ title: 'Somewhere' }] } });
            assert.strictEqual(hidden.status, 201, hidden.text);
            // People-only on the share row (the column's 'hidden', as sharing.onAudienceChange writes).
            await db.exec("UPDATE shares SET audience = 'people' WHERE service = 'fun' AND kind = 'plan' AND resource_id = $1", [hidden.json().slug]);
            assert.strictEqual(Number(await db.value("SELECT COUNT(*)::int FROM shares WHERE service = 'fun' AND kind = 'plan' AND resource_id = $1 AND audience = 'people'", [hidden.json().slug])), 1);
            // A cancelled plan that is still marked public in the legacy column must stay out too.
            await db.exec(
                `INSERT INTO fun_plans (id, slug, owner_subject, owner_username, title, summary, city, timezone, starts_at, closes_at, status, visibility, created_at, updated_at)
                 VALUES ($1, 'cancelled-public-plan', $2, 'kim', 'Cancelled public plan', 'This plan was cancelled.', 'Portland', 'UTC', $3::timestamptz, $4::timestamptz, 'cancelled', 'public', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')`,
                [ids.cancelledPlan, kim.subject, future, futureClose],
            );
            // Plan recency is created_at (publication); updated_at is deliberately different on the voting plan.
            await db.exec("UPDATE fun_plans SET created_at = '2026-12-11T08:00:00.000Z', updated_at = '2026-12-18T00:00:00.000Z' WHERE id = $1", [planVoting.id]);
            await db.exec("UPDATE fun_plans SET created_at = '2026-12-14T11:00:00.000Z', updated_at = '2026-12-14T11:00:00.000Z' WHERE id = $1", [planDecided.id]);
            await db.exec("UPDATE fun_plans SET created_at = '2026-12-18T12:00:00.000Z', updated_at = '2026-12-18T12:00:00.000Z' WHERE slug = $1", [unlisted.json().slug]);
            await db.exec("UPDATE fun_plans SET created_at = '2026-12-18T13:00:00.000Z', updated_at = '2026-12-18T13:00:00.000Z' WHERE slug = $1", [hidden.json().slug]);
        });

        await check('only public quests and public plans, newest first, mapped on the openvibe.fun origin', async () => {
            const r = await t.get('/api/v1/feed/public?limit=50');
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.strictEqual(body.site, 'fun');
            assert.strictEqual(body.site_name, 'Fun');
            assert.ok(Number.isFinite(Date.parse(body.generated_at)));
            const items = body.items;
            assert.strictEqual(items.length, 5, JSON.stringify(items.map((i) => i.id)));
            assert.deepStrictEqual(items.map((i) => i.id), [ids.hostile, planDecided.id, questB.id, planVoting.id, questA.id]);
            assert.deepStrictEqual(items.map((i) => i.type), ['quest', 'plan', 'quest', 'plan', 'quest']);
            assert.deepStrictEqual(items.map((i) => i.kind), ['quest', 'event', 'quest', 'event', 'quest']);
            assert.deepStrictEqual(items.map((i) => i.at), [
                '2026-12-15T12:00:00.000Z', '2026-12-14T11:00:00.000Z', '2026-12-12T09:30:00.000Z',
                '2026-12-11T08:00:00.000Z', '2026-12-10T10:00:00.000Z',
            ]);
            assert.strictEqual(items[0].url, 'https://openvibe.fun/q/glow-chalk');
            assert.strictEqual(items[1].url, `https://openvibe.fun/plans/${planDecided.slug}`);
            assert.strictEqual(items[2].url, `https://openvibe.fun/q/${questB.slug}`);
            assert.strictEqual(items[3].url, `https://openvibe.fun/plans/${planVoting.slug}`);
            assert.strictEqual(items[4].url, `https://openvibe.fun/q/${questA.slug}`);

            for (const it of items) {
                assert.deepStrictEqual(normaliseItem(it, { origin: ORIGIN }), it, 'shared normaliseItem accepts the item unchanged');
                assert.strictEqual(new URL(it.url).origin, ORIGIN);
                assert.ok(it.title.length > 0 && it.title.length <= 120);
                assert.ok(it.text.length > 0 && it.text.length <= 500);
                assert.doesNotMatch(it.title, /[<>]|[\u0000-\u001f\u007f]/);
                assert.doesNotMatch(it.text, /[<>]|[\u0000-\u001f\u007f]/);
                for (const k of ['visibility', 'owner_subject', 'owner_username', 'created_by', 'streamer_username', 'chat_username', 'chat_author', 'stream_url', 'lat', 'lon', 'place_name', 'votes', 'checks', 'options', 'actor', 'counts', 'picture']) {
                    assert.ok(!(k in it), `${it.id} must not carry ${k}`);
                }
            }

            const hostile = items[0];
            assert.strictEqual(hostile.title, 'Glow chalk');
            assert.strictEqual(hostile.text, 'Bring chalk & meet by the river. · Seattle · silly · live');
            assert.ok(items[1].text.includes('Pick a park and bring snacks.') && items[1].text.includes('Seattle') && items[1].text.includes('decided'));
            const startsLabel = `Starts ${future.slice(0, 10)} ${future.slice(11, 16)} UTC`;
            assert.ok(items[1].text.includes(startsLabel), 'the plan text names starts_at in words people read');
            for (const it of items) assert.doesNotMatch(it.text, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, 'no raw ISO timestamp on a feed card');
            assert.ok(items[2].text.includes('Join the afternoon mural painting.') && items[2].text.includes('Portland') && items[2].text.includes('brainy') && items[2].text.includes('completed'));
            assert.ok(items[3].text.includes('Meet at the market and paint a wall.') && items[3].text.includes('Portland') && items[3].text.includes('voting'));
            assert.ok(items[3].text.includes(startsLabel));
            assert.ok(items[4].text.includes('Walk to the bridge and watch the sunrise.') && items[4].text.includes('Portland') && items[4].text.includes('outside') && items[4].text.includes('accepted'));

            // Every card's URL is a real public Fun page, not a dead link.
            for (const it of items) {
                const page = await t.get(new URL(it.url).pathname);
                assert.strictEqual(page.status, 200, `${it.url} resolves on Fun`);
            }
        });

        await check('cache headers, CORS, ETag/304, clamped limits and no sign-in required', async () => {
            const full = await t.get('/api/v1/feed/public');
            assert.strictEqual(full.status, 200);
            assert.strictEqual(full.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(full.headers.get('cache-control'), 'public, max-age=60');
            const etag = full.headers.get('etag');
            assert.ok(etag && /^"[^"]+"$/.test(etag));
            const cached = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': etag } });
            assert.strictEqual(cached.status, 304);
            assert.strictEqual(cached.text, '');
            assert.strictEqual(cached.headers.get('etag'), etag);
            assert.strictEqual(cached.headers.get('access-control-allow-origin'), '*');
            const changed = await t.get('/api/v1/feed/public?limit=2', { headers: { 'If-None-Match': etag } });
            assert.strictEqual(changed.status, 200);
            assert.deepStrictEqual(changed.json().items.map((i) => i.id), [ids.hostile, planDecided.id]);
            assert.strictEqual((await t.get('/api/v1/feed/public?limit=1')).json().items.length, 1);
            assert.strictEqual((await t.get('/api/v1/feed/public?limit=0')).json().items.length, 1, 'limit is clamped to at least 1');
            assert.strictEqual((await t.get('/api/v1/feed/public?limit=999')).json().items.length, 5);
            const bogus = await t.get('/api/v1/feed/public', { headers: { authorization: 'Bearer not-a-token', cookie: 'fun_at=garbage' } });
            assert.strictEqual(bogus.status, 200, bogus.text);
            assert.strictEqual(bogus.json().items.length, 5);
        });

        await check('a database failure is 503 feed.unavailable, not a crash', async () => {
            const db = t.ctx.s.db;
            const orig = db.many;
            db.many = async () => { throw new Error('database down'); };
            try {
                const r = await t.get('/api/v1/feed/public');
                assert.strictEqual(r.status, 503, r.text);
                assert.strictEqual(r.json().code, 'feed.unavailable');
                assert.strictEqual(r.headers.get('cache-control'), 'no-store');
                assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            } finally {
                db.many = orig;
            }
            const ok = await t.get('/api/v1/feed/public?limit=1');
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.json().items.length, 1);
        });

        await check('bad rows are skipped, text is bounded, tie order is deterministic and limits are strict', async () => {
            const calls = [];
            const questRows = [
                { id: 'qst_ok', slug: 'good-quest', title: 'Good quest', brief: 'A fine brief.', category: 'chill', status: 'accepted', city: 'Portland', accepted_at: '2026-12-10T10:00:00.000Z', created_at: '2026-12-01T00:00:00.000Z' },
                { id: 'qst_bad_slug', slug: '../evil', title: 'Bad slug', brief: 'x', category: 'chill', status: 'accepted', city: null, accepted_at: '2026-12-12T10:00:00.000Z', created_at: '2026-12-01T00:00:00.000Z' },
                { id: 'qst_bad_date', slug: 'bad-date', title: 'Bad date', brief: 'x', category: 'chill', status: 'accepted', city: null, accepted_at: 'not-a-date', created_at: 'also-bad' },
                { id: 'qst_empty_title', slug: 'empty-title', title: '<script>x</script>', brief: 'x', category: 'chill', status: 'accepted', city: null, accepted_at: '2026-12-11T10:00:00.000Z', created_at: '2026-12-01T00:00:00.000Z' },
                { id: 'qst_tie', slug: 'tie-quest', title: 'Tie quest', brief: 'Same instant as the plan.', category: 'chill', status: 'accepted', city: null, accepted_at: '2026-12-11T10:00:00.000Z', created_at: '2026-12-01T00:00:00.000Z' },
                { id: 'qst_long', slug: 'long-quest', title: 'L'.repeat(400), brief: 'B'.repeat(1000), category: 'chill', status: 'live', city: 'C'.repeat(200), accepted_at: '2026-12-09T10:00:00.000Z', created_at: '2026-12-01T00:00:00.000Z' },
            ];
            const planRows = [
                { id: 'pln_ok', slug: 'good-plan', title: 'Good plan', summary: 'A fine plan.', city: 'Portland', status: 'voting', starts_at: '2026-12-30T18:00:00.000Z', created_at: '2026-12-11T10:00:00.000Z', updated_at: '2026-12-11T10:00:00.000Z' },
                { id: 'pln_bad_slug', slug: 'Bad Slug', title: 'Bad plan', summary: 'x', city: null, status: 'voting', starts_at: '2026-12-30T18:00:00.000Z', created_at: '2026-12-13T10:00:00.000Z' },
                { id: 'pln_bad_starts', slug: 'bad-starts', title: 'Bad starts', summary: 'x', city: null, status: 'voting', starts_at: 'nope', created_at: '2026-12-12T10:00:00.000Z' },
            ];
            const db = { async many(sql, args) { calls.push({ sql, args }); return /FROM fun_quests/.test(sql) ? questRows : planRows; } };
            const feed = createFunFeed({ db, origin: ORIGIN });
            const rows = await feed.list({ limit: 10 });
            assert.deepStrictEqual(rows.map((r) => r.id), ['qst_tie', 'pln_ok', 'qst_ok', 'qst_long']);
            assert.strictEqual(calls.length, 2);
            const qCall = calls.find((c) => /FROM fun_quests/.test(c.sql));
            const pCall = calls.find((c) => /FROM fun_plans/.test(c.sql));
            assert.match(qCall.sql, /visibility = 'public'/);
            assert.match(pCall.sql, /visibility = 'public'/);
            assert.deepStrictEqual(qCall.args[0], ['accepted', 'live', 'completed', 'verified']);
            assert.deepStrictEqual(pCall.args[0], ['voting', 'decided']);
            assert.strictEqual(qCall.args[1], 10);
            assert.strictEqual(pCall.args[1], 10);
            for (const row of rows) assert.deepStrictEqual(normaliseItem(row, { origin: ORIGIN }), row);
            const long = rows.find((r) => r.id === 'qst_long');
            assert.strictEqual(long.title.length, 120);
            assert.strictEqual(long.text.length, 500);
            assert.ok(long.text.endsWith('chill · live'), 'metadata tail survives truncation');

            calls.length = 0;
            const empty = createFunFeed({ db: { async many(sql, args) { calls.push({ sql, args }); return []; } } });
            await empty.list({ limit: 1000 });
            assert.ok(calls.length === 2 && calls.every((c) => c.args[1] === 100));
            calls.length = 0;
            await empty.list({ limit: 0 });
            assert.ok(calls.length === 2 && calls.every((c) => c.args[1] === 1));
            calls.length = 0;
            await empty.list({});
            assert.ok(calls.length === 2 && calls.every((c) => c.args[1] === 50));
        });
    } finally {
        await t.close();
    }
    done();
})();
