'use strict';
/**
 * Explicit feed withdrawals (Fun#359 FIX): a quest or plan that was served publicly and later becomes unlisted,
 * restricted, hidden, cancelled (or is deleted) is returned in `withdrawn` for both types, including the last item
 * of a type, the oldest item, an empty feed and conditional 304 refreshes. Still-public history outside the page
 * limit is never withdrawn, and republishing restores the row at its original `at` / feed position.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const { FEED_PATH } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/boot');
const { createFunFeed, createFunFeedHandler } = require('../server/feed-source');

(async () => {
    const t = await boot();
    try {
        const db = t.ctx.s.db;
        const ada = t.network.addUser('ada');
        const BOARD = 'qbd_01JABCDEFGHJKMNPQRSTVWXYZ1';
        const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
        const futureClose = new Date(Date.parse(future) - 3_600_000).toISOString();
        const qid = (n) => `qst_01JABCDEFGHJKMNPQRSTVWXYZ${n}`;
        const pid = (n) => `pln_01JABCDEFGHJKMNPQRSTVWXYZ${n}`;

        await db.exec(
            `INSERT INTO fun_quest_boards (id, streamer_subject, live_username, chat_username, title, city, opens_at, closes_at, created_at, updated_at)
             VALUES ($1, $2, 'ada', 'ada', 'Feed board', 'Portland', '2026-12-01T00:00:00.000Z', $3, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
            [BOARD, ada.subject, new Date(Date.now() + 7 * 86_400_000).toISOString()],
        );
        async function addQuest(id, slug, title, { at, status = 'accepted', visibility = 'public' } = {}) {
            await db.exec(
                `INSERT INTO fun_quests (id, board_id, slug, title, brief, category, source, status, visibility, city,
                    streamer_username, chat_username, stream_url, accepted_at, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, 'chill', 'streamer', $6, $7, 'Portland', 'ada', 'ada', 'https://openvibe.live/', $8, $8, $8)`,
                [id, BOARD, slug, title, `${title} brief.`, status, visibility, at],
            );
        }
        async function addPlan(id, slug, title, { at, status = 'voting', visibility = 'public' } = {}) {
            await db.exec(
                `INSERT INTO fun_plans (id, slug, owner_subject, owner_username, title, summary, city, timezone, starts_at, closes_at,
                    status, visibility, created_at, updated_at)
                 VALUES ($1, $2, $3, 'ada', $4, $5, 'Portland', 'UTC', $6::timestamptz, $7::timestamptz, $8, $9, $10, $10)`,
                [id, slug, ada.subject, title, `${title} summary.`, future, futureClose, status, visibility, at],
            );
        }
        async function feed(limit = 50, headers = {}) {
            const r = await t.get(`/api/v1/feed/public?limit=${limit}`, { headers });
            return r;
        }
        async function reset() {
            await db.exec('DELETE FROM fun_feed_publications');
            await db.exec('DELETE FROM fun_quests');
            await db.exec('DELETE FROM fun_plans');
        }


        const receiptCount = async () => Number(await db.value('SELECT COUNT(*) FROM fun_feed_publications'));
        const seedPair = async () => {
            await reset();
            const at = '2026-12-03T00:00:00.000Z';
            await addQuest(qid('J'), 'receipt-quest', 'Receipt quest', { at });
            await addPlan(pid('J'), 'receipt-plan', 'Receipt plan', { at });
        };

        await check('HEAD 200/304 matches GET metadata but never records a publication', async () => {
            await seedPair();
            const h = await t.get('/api/v1/feed/public?limit=50', { method: 'HEAD' });
            assert.strictEqual(h.status, 200);
            assert.equal(h.text, '');
            assert.ok(h.headers.get('etag'));
            assert.equal(await receiptCount(), 0, 'HEAD 200 did not deliver any item');
            const matched = await t.get('/api/v1/feed/public?limit=50', { method: 'HEAD', headers: { 'If-None-Match': h.headers.get('etag') } });
            assert.strictEqual(matched.status, 304);
            assert.equal(matched.text, '');
            assert.equal(await receiptCount(), 0);
            const g = await feed(50);
            assert.equal(g.headers.get('etag'), h.headers.get('etag'), 'HEAD and GET represent the same items');
            assert.equal(g.json().items.length, 2);
            assert.equal(await receiptCount(), 2, 'real GET creates exactly one receipt for each body item');
        });

        await check('wildcard, exact, weak and list GET 304 never record a publication', async () => {
            await seedPair();
            const h = await t.get('/api/v1/feed/public?limit=50', { method: 'HEAD' });
            const tag = h.headers.get('etag');
            // Isolate each 304 from the preceding HEAD and from other conditional cases.
            for (const match of ['*', tag, 'W/' + tag, '"other", W/' + tag]) {
                await db.exec('DELETE FROM fun_feed_publications');
                const r = await feed(50, { 'If-None-Match': match, 'Cache-Control': 'max-age=0' });
                assert.strictEqual(r.status, 304, match);
                assert.equal(r.text, '');
                assert.equal(r.headers.get('etag'), tag);
                assert.equal(await receiptCount(), 0, 'no body on 304: ' + match);
            }
            const miss = await feed(50, { 'If-None-Match': '"other"' });
            assert.strictEqual(miss.status, 200);
            assert.equal(miss.json().items.length, 2);
            assert.equal(await receiptCount(), 2, 'a nonmatching conditional 200 does publish');
            const repeat = await feed(50, { 'If-None-Match': miss.headers.get('etag') });
            assert.strictEqual(repeat.status, 304);
            assert.equal(await receiptCount(), 2, 'prior receipts survive bodyless polls');
        });

        await check('a failed receipt write returns 503, does not claim the items, and an ordinary retry serves them once', async () => {
            await seedPair();
            const origQuery = db.query;
            let failed = false;
            db.query = async function failRecord(sql, params) {
                if (!failed && typeof sql === 'string' && sql.includes('INSERT INTO fun_feed_publications')) {
                    failed = true;
                    throw new Error('fixture receipt store temporarily unavailable');
                }
                return await origQuery.call(db, sql, params);
            };
            try {
                const r = await feed(50);
                assert.equal(failed, true);
                assert.equal(r.status, 503);
                assert.equal(r.headers.get('cache-control'), 'no-store');
                assert.equal(r.json().code, 'feed.unavailable');
                assert.equal(await receiptCount(), 0);
            } finally {
                db.query = origQuery;
            }
            const ok = await feed(50);
            assert.equal(ok.status, 200);
            assert.equal(ok.json().items.length, 2);
            assert.equal(await receiptCount(), 2);
            assert.equal((await feed(50, { 'If-None-Match': ok.headers.get('etag') })).status, 304);
        });


        await check('oldest, newest, last-of-type and empty-feed withdrawals for quests and plans', async () => {
            await reset();
            await addQuest(qid('A'), 'old-quest', 'Old quest', { at: '2026-12-01T00:00:00.000Z' });
            await addQuest(qid('B'), 'new-quest', 'New quest', { at: '2026-12-05T00:00:00.000Z' });
            await addPlan(pid('A'), 'old-plan', 'Old plan', { at: '2026-12-02T00:00:00.000Z' });
            await addPlan(pid('B'), 'new-plan', 'New plan', { at: '2026-12-06T00:00:00.000Z' });

            // First poll publishes all four; tracking records what was actually served.
            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('B'), qid('B'), pid('A'), qid('A')]);

            // Hide the oldest quest (older than surviving items): still explicitly withdrawn.
            await db.exec("UPDATE fun_quests SET status = 'hidden', visibility = 'hidden', updated_at = now() WHERE id = $1", [qid('A')]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: qid('A'), type: 'quest' }]);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('B'), qid('B'), pid('A')]);

            // Cancel one public plan while the other still survives.
            await db.exec("UPDATE fun_plans SET status = 'cancelled', visibility = 'public', updated_at = now() WHERE id = $1", [pid('A')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [
                { id: pid('A'), type: 'plan' }, { id: qid('A'), type: 'quest' },
            ]);
            // Hide the other quest, then cancel the last plan: both types disappear and all rows are withdrawn.
            await db.exec("UPDATE fun_quests SET status = 'hidden', visibility = 'hidden', updated_at = now() WHERE id = $1", [qid('B')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('B')]);
            assert.deepStrictEqual(r.json().withdrawn, [
                { id: pid('A'), type: 'plan' }, { id: qid('A'), type: 'quest' }, { id: qid('B'), type: 'quest' },
            ]);
            await db.exec("UPDATE fun_plans SET status = 'cancelled', visibility = 'public', updated_at = now() WHERE id = $1", [pid('B')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items, []);
            assert.deepStrictEqual(r.json().withdrawn, [
                { id: pid('A'), type: 'plan' }, { id: pid('B'), type: 'plan' },
                { id: qid('A'), type: 'quest' }, { id: qid('B'), type: 'quest' },
            ]);
        });

        await check('unlisting/restricting, ETag invalidation including 304, and preserving public history outside the page', async () => {
            await reset();
            // Fresh public rows; one old quest stays outside limit=1 but was served before.
            await addQuest(qid('C'), 'restore-quest', 'Restorable quest', { at: '2026-12-03T00:00:00.000Z' });
            await addQuest(qid('D'), 'page-top-quest', 'Newest page quest', { at: '2026-12-20T00:00:00.000Z' });
            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [qid('D'), qid('C')]);
            assert.deepStrictEqual(r.json().withdrawn, []);

            // Restrict the older quest via unlisted visibility. A fresh conditional request with the old ETag gets 200
            // and the withdrawal; a repeat with the new ETag gets 304 (the withdrawal is stable, not lost).
            await db.exec("UPDATE fun_quests SET visibility = 'unlisted', updated_at = now() WHERE id = $1", [qid('C')]);
            const etag = r.headers.get('etag');
            const changed = await feed(50, { 'If-None-Match': etag });
            assert.strictEqual(changed.status, 200, 'withdrawal changes the ETag; old conditional request is not 304');
            assert.deepStrictEqual(changed.json().withdrawn, [{ id: qid('C'), type: 'quest' }]);
            assert.deepStrictEqual(changed.json().items.map((i) => i.id), [qid('D')]);
            const newEtag = changed.headers.get('etag');
            assert.notStrictEqual(newEtag, etag);
            const repeat = await feed(50, { 'If-None-Match': newEtag });
            assert.strictEqual(repeat.status, 304);
            // Still-public history outside the page limit: make C public again and verify a limit=1 response does not
            // withdraw C even though it is outside the page.
            await db.exec("UPDATE fun_quests SET visibility = 'public', updated_at = now() WHERE id = $1", [qid('C')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [qid('D'), qid('C')], 'republished row returns in its original older position');
            const limited = await feed(1);
            assert.deepStrictEqual(limited.json().items.map((i) => i.id), [qid('D')]);
            assert.deepStrictEqual(limited.json().withdrawn, [], 'still-public history outside the page limit is preserved, not withdrawn');
        });

        await check('republishing below the page window restores quests and plans at original timestamps with stable ETag', async () => {
            await reset();
            await addQuest(qid('G'), 'old-restore-quest', 'Old restore quest', { at: '2026-12-01T00:00:00.000Z' });
            await addQuest(qid('H'), 'newer-quest-two', 'Newer quest two', { at: '2026-12-10T00:00:00.000Z' });
            await addPlan(pid('G'), 'old-restore-plan', 'Old restore plan', { at: '2026-12-02T00:00:00.000Z' });
            await addPlan(pid('H'), 'newer-plan-two', 'Newer plan two', { at: '2026-12-11T00:00:00.000Z' });

            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('H'), qid('H'), pid('G'), qid('G')]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);

            // Withdraw one quest and one plan, then check the repeat stays 304.
            await db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [qid('G')]);
            await db.exec("UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [pid('G')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('H'), qid('H')]);
            assert.deepStrictEqual(r.json().withdrawn, [
                { id: pid('G'), type: 'plan' }, { id: qid('G'), type: 'quest' },
            ]);
            assert.deepStrictEqual(r.json().restored, []);
            const withdrawnEtag = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': withdrawnEtag })).status, 304);

            // Republish both while the page limit is 1: neither is in `items`, but both arrive in `restored` with
            // their original timestamps and deterministic order.
            await db.exec("UPDATE fun_quests SET visibility = 'public', status = 'accepted' WHERE id = $1", [qid('G')]);
            await db.exec("UPDATE fun_plans SET visibility = 'public', status = 'voting' WHERE id = $1", [pid('G')]);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('H')]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [pid('G'), qid('G')], 'both republished types restore outside the window');
            assert.deepStrictEqual(r.json().restored.map((i) => i.type), ['plan', 'quest']);
            assert.deepStrictEqual(r.json().restored.map((i) => i.at), ['2026-12-02T00:00:00.000Z', '2026-12-01T00:00:00.000Z'], 'restored rows keep their original publication timestamps');
            assert.ok(r.json().restored[0].url.startsWith('https://openvibe.fun/plans/'));
            assert.ok(r.json().restored[1].url.startsWith('https://openvibe.fun/q/'));
            const restoredEtag = r.headers.get('etag');
            const repeat = await feed(1, { 'If-None-Match': restoredEtag });
            assert.strictEqual(repeat.status, 304, 'the restored response is stable while both are outside the page');

            // Widening the page now serves both inside `items` (original old positions/timestamps) and keeps the
            // withdrawn flag; narrowing again leaves them in restored for a narrower Network poll, not withdrawing
            // still-public history.
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('H'), qid('H'), pid('G'), qid('G')]);
            assert.deepStrictEqual(r.json().items.map((i) => i.at), [
                '2026-12-11T00:00:00.000Z', '2026-12-10T00:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
            ]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, [], 'rows served inside the page are not duplicated in restored');
            r = await feed(1);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('H')]);
            assert.deepStrictEqual(r.json().withdrawn, [], 'still-public history outside the page is never withdrawn');
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [pid('G'), qid('G')], 'previously withdrawn rows stay in restored until every reader has them');
            assert.deepStrictEqual(r.json().restored.map((i) => i.at), ['2026-12-02T00:00:00.000Z', '2026-12-01T00:00:00.000Z']);
            const narrowEtag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': narrowEtag })).status, 304);
        });

        await check('a wider GET does not clear restorations before the narrower Network poll', async () => {
            await reset();
            await addQuest(qid('K'), 'wide-old-quest', 'Wide old quest', { at: '2026-12-01T00:00:00.000Z' });
            await addQuest(qid('M'), 'wide-new-quest', 'Wide new quest', { at: '2026-12-10T00:00:00.000Z' });
            await addPlan(pid('K'), 'wide-old-plan', 'Wide old plan', { at: '2026-12-02T00:00:00.000Z' });
            await addPlan(pid('M'), 'wide-new-plan', 'Wide new plan', { at: '2026-12-11T00:00:00.000Z' });
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('M'), qid('M'), pid('K'), qid('K')]);
            // Withdraw both old quest and old plan, republish, then serve a wide page containing both before a
            // narrow 1-item Network poll: the wide GET must not consume either restoration.
            await db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [qid('K')]);
            await db.exec("UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [pid('K')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [
                { id: pid('K'), type: 'plan' }, { id: qid('K'), type: 'quest' },
            ]);
            await db.exec("UPDATE fun_quests SET visibility = 'public', status = 'accepted' WHERE id = $1", [qid('K')]);
            await db.exec("UPDATE fun_plans SET visibility = 'public', status = 'voting' WHERE id = $1", [pid('K')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('M'), qid('M'), pid('K'), qid('K')]);
            assert.deepStrictEqual(r.json().restored, []);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('M')]);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [pid('K'), qid('K')], 'wide GET did not consume both types');
            assert.deepStrictEqual(r.json().restored.map((i) => i.at), ['2026-12-02T00:00:00.000Z', '2026-12-01T00:00:00.000Z']);
            const etag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': etag })).status, 304);
        });

        await check('ranks 49–52 retain both kinds and their original positions in both 50/100 reader orders', async () => {
            for (const watchers of [[50, 100], [100, 50]]) {
                await reset();
                const byRank = [];
                for (let rank = 1; rank <= 52; rank++) {
                    const quest = rank % 2 === 1;
                    const id = (quest ? qid : pid)('0').slice(0, -2) + String(rank).padStart(2, '0');
                    const at = new Date(Date.UTC(2026, 11, 13, 12, -rank)).toISOString();
                    await (quest ? addQuest : addPlan)(id, `rank-${rank}`, `Rank ${rank}`, { at });
                    byRank.push({ id, at, type: quest ? 'quest' : 'plan' });
                }
                assert.equal((await feed(100)).json().items.length, 52, 'wide reader advertises all initial ranks');
                for (const row of byRank.slice(48)) {
                    if (row.type === 'quest') await db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [row.id]);
                    else await db.exec("UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [row.id]);
                }
                const withdrawn = (await feed(50)).json().withdrawn;
                assert.deepStrictEqual(withdrawn, byRank.slice(48).map(({ id, type }) => ({ id, type }))
                    .sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id)));
                for (const row of byRank.slice(48)) {
                    if (row.type === 'quest') await db.exec("UPDATE fun_quests SET visibility = 'public' WHERE id = $1", [row.id]);
                    else await db.exec("UPDATE fun_plans SET status = 'voting' WHERE id = $1", [row.id]);
                }
                for (const width of watchers) {
                    const r = await feed(width);
                    const tuples = (items) => items.map(({ id, at }) => [id, at]);
                    assert.deepStrictEqual(tuples(r.json().items), tuples(byRank.slice(0, width)), 'ordered page at ' + width);
                    assert.deepStrictEqual(tuples(r.json().restored), tuples(byRank.slice(width)), 'ordered restores at ' + width);
                    assert.deepStrictEqual(r.json().withdrawn, []);
                    assert.equal((await feed(width, { 'If-None-Match': r.headers.get('etag') })).status, 304);
                }
                assert.equal(await receiptCount(), 52, 'prior receipts were neither removed nor duplicated');
            }
        });

        // ── Attempts that send no body (Fun#359 review on e87f87e5) ──
        // Network polls with a five-second timeout; when the final eligibility read waits for an edit's row lock the
        // poll can give up and close the socket before any header or body is written. Such an attempt (and HEAD, and
        // every 304) must not record a publication or a withdrawal, and must keep every receipt an earlier delivered
        // response committed. The same production handler runs behind a bare Express app here so a test can hang up
        // at an exact point and wait for the server to see the close.
        const withdrawnFlags = async () => Number(await db.value('SELECT COUNT(*) FROM fun_feed_publications WHERE withdrawn'));
        const flagOf = async (kind, id) => {
            const row = await db.prepare('SELECT withdrawn FROM fun_feed_publications WHERE kind = ? AND source_id = ?').get(kind, id);
            return row ? Number(row.withdrawn) === 1 : null;
        };
        const hidden = express();
        const pollHandler = createFunFeedHandler({ db, log: { warn() {} } });
        let attempt = null;
        hidden.get(FEED_PATH, (req, res) => {
            attempt.res = res;
            attempt.handled = pollHandler(req, res);
            return attempt.handled;
        });
        const pollServer = await new Promise((resolve) => { const s = http.createServer(hidden); s.listen(0, '127.0.0.1', () => resolve(s)); });
        // One poll that Network abandons: `stage` 'final' hangs up while the final eligibility read is about to run
        // (the lock wait), 'receipt' right after the receipt INSERT and before the commit.
        async function abandonedPoll(limit, stage = 'final') {
            const origMany = db.many, origQuery = db.query;
            let fired = false;
            attempt = {};
            const hangUp = async () => {
                fired = true;
                attempt.client.destroy();
                const res = attempt.res;
                if (!res.destroyed) await new Promise((resolve) => res.once('close', resolve));
            };
            if (stage === 'final') {
                db.many = async function hangUpBeforeFinal(sql, params) {
                    if (!fired && typeof sql === 'string' && sql.startsWith('WITH candidates AS')) await hangUp();
                    return await origMany.call(db, sql, params);
                };
            } else {
                db.query = async function hangUpAfterReceipt(sql, params) {
                    const out = await origQuery.call(db, sql, params);
                    if (!fired && typeof sql === 'string' && sql.includes('INSERT INTO fun_feed_publications')) await hangUp();
                    return out;
                };
            }
            try {
                const got = await new Promise((resolve) => {
                    attempt.client = http.request({ host: '127.0.0.1', port: pollServer.address().port, path: `${FEED_PATH}?limit=${limit}` }, (r) => resolve({ status: r.statusCode }));
                    attempt.client.on('error', () => resolve({ status: 0 }));
                    attempt.client.end();
                });
                await attempt.handled;
                assert.equal(fired, true, `the poll was abandoned at ${stage}`);
                assert.equal(got.status, 0, 'the client never received a status line');
            } finally {
                db.many = origMany;
                db.query = origQuery;
            }
        }
        const hideQuest = (id) => db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [id]);
        const showQuest = (id) => db.exec("UPDATE fun_quests SET visibility = 'public' WHERE id = $1", [id]);

        try {
            await check('a poll abandoned during the final read or before commit records nothing; the retry serves once', async () => {
                for (const stage of ['final', 'receipt']) {
                    await seedPair();
                    await abandonedPoll(50, stage);
                    assert.equal(await receiptCount(), 0, `abandoned at ${stage}: no item was delivered`);
                    // Hidden before any delivered response: never a withdrawal for a quest or plan Network never had.
                    await hideQuest(qid('J'));
                    await db.exec("UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [pid('J')]);
                    let r = await feed(50);
                    assert.strictEqual(r.status, 200, r.text);
                    assert.deepStrictEqual(r.json().items, []);
                    assert.deepStrictEqual(r.json().withdrawn, [], `abandoned at ${stage}: no withdrawal for unsent rows`);
                    assert.ok(!r.text.includes(qid('J')) && !r.text.includes(pid('J')));
                    // Republished, Network's ordinary retry publishes both once, as first publications.
                    await showQuest(qid('J'));
                    await db.exec("UPDATE fun_plans SET status = 'voting' WHERE id = $1", [pid('J')]);
                    await abandonedPoll(50, stage);
                    assert.equal(await receiptCount(), 0);
                    r = await feed(50);
                    assert.deepStrictEqual(r.json().items.map((i) => i.type).sort(), ['plan', 'quest']);
                    assert.deepStrictEqual(r.json().restored, []);
                    assert.equal(await receiptCount(), 2);
                    assert.equal(await withdrawnFlags(), 0);
                    assert.strictEqual((await feed(50, { 'If-None-Match': r.headers.get('etag') })).status, 304);
                    await abandonedPoll(50, stage);
                    assert.equal(await receiptCount(), 2, 'an abandoned retry keeps the delivered receipts');
                }
            });

            await check('an abandoned poll keeps prior delivered receipts and withdrawals and adds neither', async () => {
                await reset();
                const a = qid('P'), b = pid('P'), c = qid('Q');
                await addQuest(a, 'kept-quest', 'Kept quest', { at: '2026-12-03T00:00:00.000Z' });
                let r = await feed(50);
                assert.deepStrictEqual(r.json().items.map((i) => i.id), [a]);
                // A new plan only reaches an abandoned poll: A keeps its receipt, B gets none.
                await addPlan(b, 'unsent-plan', 'Unsent plan', { at: '2026-12-05T00:00:00.000Z' });
                await abandonedPoll(50, 'receipt');
                assert.equal(await flagOf('quest', a), false);
                assert.equal(await flagOf('plan', b), null, 'the unsent plan was never recorded');
                await db.exec("UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [b]);
                r = await feed(50);
                assert.deepStrictEqual(r.json().items.map((i) => i.id), [a]);
                assert.deepStrictEqual(r.json().withdrawn, [], 'no withdrawal for a plan never served');
                // A withdrawal only an abandoned poll carried was never received: no restoration when A returns.
                await addQuest(c, 'top-quest', 'Top quest', { at: '2026-12-10T00:00:00.000Z' });
                await feed(50);
                await hideQuest(a);
                await abandonedPoll(50, 'final');
                assert.equal(await flagOf('quest', a), false, 'the unsent withdrawal is not marked');
                await showQuest(a);
                r = await feed(1);
                assert.deepStrictEqual(r.json().items.map((i) => i.id), [c]);
                assert.deepStrictEqual(r.json().restored, [], 'Network never lost A, so nothing is restored');
                // A delivered withdrawal stays marked through later abandoned polls and restores below the window.
                await hideQuest(a);
                r = await feed(50);
                assert.deepStrictEqual(r.json().withdrawn, [{ id: a, type: 'quest' }]);
                await showQuest(a);
                await abandonedPoll(1, 'final');
                await abandonedPoll(50, 'receipt');
                assert.equal(await flagOf('quest', a), true, 'a delivered withdrawal is never unmarked');
                r = await feed(1);
                assert.deepStrictEqual(r.json().restored.map((i) => [i.id, i.at]), [[a, '2026-12-03T00:00:00.000Z']]);
                assert.equal(await receiptCount(), 2);
            });

            await check('HEAD and every GET 304 validator leave withdrawals unmarked and keep delivered ones', async () => {
                const modes = ['HEAD', '*', 'exact', 'weak', 'list', 'exact no-cache', 'weak HEAD'];
                for (const mode of modes) {
                    await reset();
                    const a = qid('T'), d = qid('W');
                    await addQuest(a, 'validator-old', 'Validator old', { at: '2026-12-03T00:00:00.000Z' });
                    await addQuest(d, 'validator-new', 'Validator new', { at: '2026-12-10T00:00:00.000Z' });
                    await feed(50);
                    await hideQuest(a);
                    const bodyless = async () => {
                        const probe = await t.get('/api/v1/feed/public?limit=50', { method: 'HEAD' });
                        assert.strictEqual(probe.status, 200, mode);
                        const tag = probe.headers.get('etag');
                        const inm = { '*': '*', exact: tag, weak: 'W/' + tag, list: '"other", W/' + tag, 'exact no-cache': tag, 'weak HEAD': 'W/' + tag }[mode];
                        if (!inm) return;
                        const headers = { 'If-None-Match': inm };
                        if (mode === 'exact no-cache') headers['Cache-Control'] = 'no-cache';
                        const r = await t.get('/api/v1/feed/public?limit=50', { method: mode === 'weak HEAD' ? 'HEAD' : 'GET', headers });
                        assert.strictEqual(r.status, 304, mode);
                        assert.equal(r.text, '');
                    };
                    await bodyless();
                    assert.equal(await flagOf('quest', a), false, `${mode}: a withdrawal never received is not marked`);
                    await showQuest(a);
                    let r = await feed(1);
                    assert.deepStrictEqual(r.json().items.map((i) => i.id), [d], mode);
                    assert.deepStrictEqual(r.json().restored, [], `${mode}: no restoration of a row Network never lost`);
                    // Delivered withdrawal, then the same bodyless requests: the mark and both receipts stay.
                    await hideQuest(a);
                    r = await feed(50);
                    assert.deepStrictEqual(r.json().withdrawn, [{ id: a, type: 'quest' }], mode);
                    await bodyless();
                    assert.equal(await flagOf('quest', a), true, `${mode}: a delivered withdrawal stays marked`);
                    await showQuest(a);
                    r = await feed(1);
                    assert.deepStrictEqual(r.json().restored.map((i) => i.id), [a], mode);
                    assert.equal(await receiptCount(), 2, mode);
                }
            });

            await check('50/100 restoration survives abandoned polls in both reader orders', async () => {
                for (const watchers of [[50, 100], [100, 50]]) {
                    await reset();
                    const byRank = [];
                    for (let rank = 1; rank <= 52; rank++) {
                        const quest = rank % 2 === 1;
                        const id = (quest ? qid : pid)('0').slice(0, -2) + String(rank).padStart(2, '0');
                        const at = new Date(Date.UTC(2026, 11, 13, 12, -rank)).toISOString();
                        await (quest ? addQuest : addPlan)(id, `rank-${rank}`, `Rank ${rank}`, { at });
                        byRank.push({ id, at, type: quest ? 'quest' : 'plan' });
                    }
                    const tail = byRank.slice(48);
                    const setTail = async (visible) => {
                        for (const row of tail) {
                            if (row.type === 'quest') await (visible ? showQuest : hideQuest)(row.id);
                            else await db.exec('UPDATE fun_plans SET status = $2 WHERE id = $1', [row.id, visible ? 'voting' : 'cancelled']);
                        }
                    };
                    const tuples = (items) => items.map(({ id, at }) => [id, at]);
                    assert.equal((await feed(100)).json().items.length, 52);
                    // Only abandoned polls see ranks 49–52 hidden: nothing is marked and nothing is restored later.
                    await setTail(false);
                    for (const width of watchers) await abandonedPoll(width, 'final');
                    assert.equal(await withdrawnFlags(), 0, `${watchers}: abandoned withdrawals are not marked`);
                    await setTail(true);
                    for (const width of watchers) {
                        const r = await feed(width);
                        assert.deepStrictEqual(tuples(r.json().items), tuples(byRank.slice(0, width)), `${watchers} page at ${width}`);
                        assert.deepStrictEqual(r.json().restored, [], `${watchers}: nothing to restore at ${width}`);
                        assert.deepStrictEqual(r.json().withdrawn, []);
                    }
                    // A delivered withdrawal, then abandoned polls in this order: restorations still reach both readers.
                    await setTail(false);
                    assert.equal((await feed(50)).json().withdrawn.length, 4);
                    await setTail(true);
                    for (const width of watchers) await abandonedPoll(width, 'final');
                    for (const width of watchers) await abandonedPoll(width, 'receipt');
                    assert.equal(await withdrawnFlags(), 4, `${watchers}: delivered withdrawals stay marked`);
                    for (const width of watchers) {
                        const r = await feed(width);
                        assert.deepStrictEqual(tuples(r.json().items), tuples(byRank.slice(0, width)), `${watchers} page at ${width}`);
                        assert.deepStrictEqual(tuples(r.json().restored), tuples(byRank.slice(width)), `${watchers} restores at ${width}`);
                        assert.deepStrictEqual(r.json().withdrawn, []);
                    }
                    // A new top row only abandoned polls saw is never recorded, so hiding it withdraws nothing.
                    const top = qid('0').slice(0, -2) + '00';
                    await addQuest(top, 'rank-0', 'Rank 0', { at: '2026-12-13T12:00:00.000Z' });
                    for (const width of watchers) await abandonedPoll(width, 'receipt');
                    assert.equal(await receiptCount(), 52, `${watchers}: prior receipts kept, none added`);
                    await hideQuest(top);
                    for (const width of watchers) assert.deepStrictEqual((await feed(width)).json().withdrawn, [], `${watchers} at ${width}`);
                }
            });
        } finally {
            await new Promise((resolve) => pollServer.close(resolve));
        }

        await check('a first-seen quest or plan rejected by the final check leaves no receipt or public trace', async () => {
            await reset();
            const q = qid('R'), p = pid('R');
            const at = '2026-12-05T00:00:00.000Z';
            await addQuest(q, 'candidate-quest', 'Candidate quest', { at });
            await addPlan(p, 'candidate-plan', 'Candidate plan', { at });
            const origQuery = db.query, origMany = db.many;
            let fired = false;
            db.many = async function changeBeforeFinal(sql, params) {
                if (!fired && typeof sql === 'string' && sql.includes('WITH candidates AS')) {
                    fired = true;
                    await origQuery.call(db, "UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [q]);
                    await origQuery.call(db, "UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [p]);
                }
                return await origMany.call(db, sql, params);
            };
            try {
                const r = await feed(50);
                assert.equal(fired, true, 'both candidates changed after the page read');
                assert.strictEqual(r.status, 200);
                assert.deepStrictEqual(r.json().items, []);
                assert.deepStrictEqual(r.json().restored, []);
                assert.deepStrictEqual(r.json().withdrawn, []);
                assert.ok(!r.text.includes(q) && !r.text.includes(p));
                assert.equal(await receiptCount(), 0);
                assert.equal((await feed(50, { 'If-None-Match': r.headers.get('etag') })).status, 304);
            } finally {
                db.many = origMany;
            }

            // Becomes eligible for the first time as far as feed readers know: never a restoration.
            await db.exec("UPDATE fun_quests SET visibility = 'public' WHERE id = $1", [q]);
            await db.exec("UPDATE fun_plans SET status = 'voting' WHERE id = $1", [p]);
            const r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((item) => [item.id, item.at]), [[q, at], [p, at]]);
            assert.deepStrictEqual(r.json().restored, []);
            assert.equal(await receiptCount(), 2);
        });


        if (process.env.FUN_TEST_STORE === 'pg') {
            await check('a visibility writer that holds the row during the final read wins before first publication', async () => {
                await reset();
                const q = qid('V'), p = pid('V');
                const at = '2026-12-04T00:00:00.000Z';
                await addQuest(q, 'locked-quest', 'Locked quest', { at });
                await addPlan(p, 'locked-plan', 'Locked plan', { at });
                let unlock, locked, entered;
                const canCommit = new Promise((resolve) => { unlock = resolve; });
                const writerLocked = new Promise((resolve) => { locked = resolve; });
                const finalEntered = new Promise((resolve) => { entered = resolve; });
                const origMany = db.many;
                db.many = async function observeFinal(sql, params) {
                    if (typeof sql === 'string' && sql.startsWith('WITH candidates AS')) entered();
                    return await origMany.call(db, sql, params);
                };
                const writer = db.tx(async (tx) => {
                    await tx.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [q]);
                    await tx.exec("UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [p]);
                    locked();
                    await canCommit;
                });
                let response;
                try {
                    await Promise.race([writerLocked, writer]);
                    response = feed(50);
                    await Promise.race([response, finalEntered]);
                    let blocked = false;
                    for (let i = 0; i < 50 && !blocked; i++) {
                        blocked = await db.value("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE 'WITH candidates AS%')");
                        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    assert.equal(blocked, true, 'the final eligibility query waits for the ordinary writer');
                } finally {
                    db.many = origMany;
                    unlock();
                    await writer;
                    if (response) await response;
                }
                const r = await response;
                assert.equal(r.status, 200);
                assert.deepStrictEqual(r.json().items, []);
                assert.deepStrictEqual(r.json().withdrawn, []);
                assert.equal(await receiptCount(), 0);
            });
        }


        await check('a known or restored row that becomes nonpublic during the read is withdrawn, not served', async () => {
            const origQuery = db.query;
            // Previously served quest and restored plan both become private before the final withdrawal pass.
            await reset();
            await addQuest(qid('S'), 'known-quest', 'Known quest', { at: '2026-12-06T00:00:00.000Z' });
            await addPlan(pid('S'), 'restored-plan', 'Restored plan', { at: '2026-12-07T00:00:00.000Z' });
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('S'), qid('S')]);
            await db.exec("UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [pid('S')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: pid('S'), type: 'plan' }]);
            await db.exec("UPDATE fun_plans SET visibility = 'public', status = 'voting' WHERE id = $1", [pid('S')]);
            let raced = false;
            const origMany = db.many;
            db.many = async function patchedMark(sql, params) {
                if (!raced && typeof sql === 'string'
                    && (sql.includes('WITH dead') || (sql.includes('SELECT p.kind, p.source_id') && sql.includes('fun_feed_publications')))) {
                    raced = true;
                    await origQuery.call(db, "UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [qid('S')]);
                    await origQuery.call(db, "UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [pid('S')]);
                }
                return await origMany.call(db, sql, params);
            };
            try {
                r = await feed(50);
                assert.strictEqual(raced, true);
                assert.deepStrictEqual(r.json().items, [], 'known and restored rows made private during the read are not served');
                assert.deepStrictEqual(r.json().restored, [], 'restored row made private during the read is not restored');
                assert.deepStrictEqual(r.json().withdrawn, [
                    { id: pid('S'), type: 'plan' }, { id: qid('S'), type: 'quest' },
                ]);
                assert.ok(!r.text.includes('Known quest') && !r.text.includes('Restored plan'));
            } finally {
                db.many = origMany;
            }
        });

        await check('withdrawal wins over items and restored before serialization and ETag', async () => {
            const questRow = {
                id: 'qst_race', slug: 'race-quest', title: 'Race title', brief: 'Race secret brief', category: 'chill',
                status: 'accepted', city: 'Portland', accepted_at: '2026-12-05T00:00:00.000Z',
                created_at: '2026-12-05T00:00:00.000Z', updated_at: '2026-12-05T00:00:00.000Z',
            };
            const fakeDb = {
                tx: async (fn) => await fn(),
                query: async () => ({ changes: 0 }),
                many: async (sql) => {
                    if (sql.includes('SELECT p.kind, p.source_id')) return [{ kind: 'quest', source_id: 'qst_race', published: true }];
                    if (sql.includes('FROM fun_quests') && !sql.includes('JOIN fun_feed_publications')) return [questRow];
                    if (sql.includes('FROM fun_plans') && !sql.includes('JOIN fun_feed_publications')) return [];
                    if (sql.includes('JOIN fun_feed_publications') && sql.includes('JOIN fun_quests')) return [questRow];
                    return [];
                },
            };
            const out = await createFunFeed({ db: fakeDb }).serve({ limit: 50 });
            assert.deepStrictEqual(out.items, [], 'same-key item is removed by withdrawal');
            assert.deepStrictEqual(out.withdrawn, [{ id: 'qst_race', type: 'quest' }]);
            assert.deepStrictEqual(out.restored, [], 'same-key restored row is removed by withdrawal');
            const fakeRes = {
                headers: {},
                set(obj) { Object.assign(this.headers, obj); return this; },
                status(code) { this.statusCode = code; return this; },
                send(body) { this.body = body; return this; },
                end() { this.ended = true; return this; },
            };
            await createFunFeedHandler({ db: fakeDb, log: { warn() {} } })({ method: 'GET', query: { limit: '50' }, get: () => null }, fakeRes);
            assert.strictEqual(fakeRes.statusCode, 200);
            const body = JSON.parse(fakeRes.body);
            assert.deepStrictEqual(body.items, []);
            assert.deepStrictEqual(body.withdrawn, [{ id: 'qst_race', type: 'quest' }]);
            assert.deepStrictEqual(body.restored, []);
            assert.ok(!fakeRes.body.includes('Race title'), 'withdrawn title never reaches the serialized cached response');
            assert.ok(!fakeRes.body.includes('Race secret brief'), 'withdrawn text never reaches the serialized cached response');
        });

        await check('a plan cancelled between the restoration read and the final eligibility statement keeps its receipt and restores below the window', async () => {
            await reset();
            const cancelledId = pid('Z');
            await addPlan(cancelledId, 'race-cancel-plan', 'Race cancel plan', { at: '2026-12-02T00:00:00.000Z' });
            await addPlan(pid('Y'), 'race-survivor-plan', 'Race survivor plan', { at: '2026-12-11T00:00:00.000Z' });
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('Y'), cancelledId]);
            assert.deepStrictEqual(r.json().withdrawn, []);

            const origQuery = db.query;
            const origMany = db.many;
            let cancelledDuringRead = false;
            db.many = async function patchedFinalRead(sql, params) {
                if (!cancelledDuringRead && typeof sql === 'string'
                    && (sql.includes('WITH dead') || (sql.includes('SELECT p.kind, p.source_id') && sql.includes('fun_feed_publications')))) {
                    cancelledDuringRead = true;
                    // Cancel the plan before the final eligibility snapshot runs. The same statement must emit the
                    // withdrawal and persist its receipt; the old separate mark-then-select left it unmarked.
                    await origQuery.call(db, "UPDATE fun_plans SET status = 'cancelled' WHERE id = $1", [cancelledId]);
                }
                return await origMany.call(db, sql, params);
            };
            try {
                r = await feed(50);
                assert.strictEqual(cancelledDuringRead, true, 'the final eligibility read ran after the cancellation');
                assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('Y')]);
                assert.deepStrictEqual(r.json().withdrawn, [{ id: cancelledId, type: 'plan' }]);
                const tracked = await db.prepare('SELECT withdrawn FROM fun_feed_publications WHERE kind = ? AND source_id = ?').get('plan', cancelledId);
                assert.strictEqual(Number(tracked.withdrawn), 1, 'the emitted withdrawal persisted its restoration receipt');
            } finally {
                db.many = origMany;
                db.query = origQuery;
            }

            // Republishing below the 50-item window must restore it at its original timestamp.
            await db.exec("UPDATE fun_plans SET status = 'voting', visibility = 'public' WHERE id = $1", [cancelledId]);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [pid('Y')]);
            assert.deepStrictEqual(r.json().restored.map((i) => [i.id, i.at]), [[cancelledId, '2026-12-02T00:00:00.000Z']]);
            assert.deepStrictEqual(r.json().withdrawn, []);
        });

        await check('republication restores original position after withdrawal', async () => {
            await reset();
            await addQuest(qid('E'), 'restore-position', 'Restore position', { at: '2026-12-03T00:00:00.000Z' });
            await addQuest(qid('F'), 'newer-quest', 'Newer quest', { at: '2026-12-08T00:00:00.000Z' });
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [qid('F'), qid('E')]);
            await db.exec("UPDATE fun_quests SET status = 'hidden', visibility = 'hidden', updated_at = now() WHERE id = $1", [qid('E')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [qid('F')]);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: qid('E'), type: 'quest' }]);
            await db.exec("UPDATE fun_quests SET status = 'accepted', visibility = 'public', updated_at = now() WHERE id = $1", [qid('E')]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [qid('F'), qid('E')], 'republished quest returns after the newer item at its original older position');
            assert.strictEqual(r.json().items[1].at, '2026-12-03T00:00:00.000Z', 'republished quest keeps its original publication timestamp');
            assert.deepStrictEqual(r.json().withdrawn, [], 'republished quest is no longer withdrawn');
        });
    } finally {
        await t.close();
    }
    done();
})();
