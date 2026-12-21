'use strict';
/**
 * Explicit feed withdrawals (Fun#359 FIX): a quest or plan that was served publicly and later becomes unlisted,
 * restricted, hidden, cancelled (or is deleted) is returned in `withdrawn` for both types, including the last item
 * of a type, the oldest item, an empty feed and conditional 304 refreshes. Still-public history outside the page
 * limit is never withdrawn, and republishing restores the row at its original `at` / feed position.
 */
const assert = require('assert');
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

        await check('a candidate, known or restored row that becomes private during the read is withdrawn, not served', async () => {
            await reset();
            const raceId = qid('R');
            await addQuest(raceId, 'race-quest', 'Race secret quest', { at: '2026-12-05T00:00:00.000Z' });
            const origQuery = db.query;
            let fired = false;
            db.query = async function patchedInsert(sql, params) {
                if (!fired && typeof sql === 'string' && sql.includes('INSERT INTO fun_feed_publications')) {
                    fired = true;
                    await origQuery.call(db, "UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [raceId]);
                }
                return await origQuery.call(db, sql, params);
            };
            try {
                let r = await feed(50);
                assert.strictEqual(fired, true, 'the read hook ran on candidate recording');
                assert.deepStrictEqual(r.json().items, [], 'first-read candidate made private during the read is not served');
                assert.deepStrictEqual(r.json().withdrawn, [{ id: raceId, type: 'quest' }]);
                assert.ok(!r.text.includes('Race secret quest'));
                const tracked = await db.prepare('SELECT withdrawn FROM fun_feed_publications WHERE kind = ? AND source_id = ?').get('quest', raceId);
                assert.strictEqual(Number(tracked.withdrawn), 1);
            } finally {
                db.query = origQuery;
            }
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
                    if (sql.includes('SELECT p.kind, p.source_id')) return [{ kind: 'quest', source_id: 'qst_race' }];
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
            await createFunFeedHandler({ db: fakeDb, log: { warn() {} } })({ query: { limit: '50' }, get: () => null }, fakeRes);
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
