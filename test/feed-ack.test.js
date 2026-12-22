'use strict';
/**
 * Consumer acknowledgement for ambiguous disconnects (Fun#359 follow-up). An ack-capable reader sends
 * `X-Feed-Ack: 1`; new publications then arrive as a pending delivery under the response's `ack` token and become
 * receipts only after POST /api/v1/feed/public/ack confirms the reader applied that response. Without the ack
 * (a dropped body, or a row hidden before the consumer ever saw it), no receipt exists and no withdrawal is ever
 * emitted for something the consumer never received. Readers without the header keep immediate receipts.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { FEED_ACK_PATH } = require('../server/feed-source');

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
        const ACK = { 'X-Feed-Ack': '1' };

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
        async function reset() {
            await db.exec('DELETE FROM fun_feed_pending_publications');
            await db.exec('DELETE FROM fun_feed_deliveries');
            await db.exec('DELETE FROM fun_feed_publications');
            await db.exec('DELETE FROM fun_quests');
            await db.exec('DELETE FROM fun_plans');
        }
        const receiptCount = async () => Number(await db.value('SELECT COUNT(*) FROM fun_feed_publications'));
        const pendingCount = async () => Number(await db.value('SELECT COUNT(*) FROM fun_feed_pending_publications'));
        const feed = (limit = 50, headers = {}) => t.get(`/api/v1/feed/public?limit=${limit}`, { headers });
        const ack = (token) => t.get(`${FEED_ACK_PATH}?ack=${encodeURIComponent(token)}`, { method: 'POST' });

        await check('legacy GET keeps immediate receipts; X-Feed-Ack GET holds them under an ack token until POST /ack', async () => {
            await reset();
            await addQuest(qid('A'), 'ack-quest', 'Ack quest', { at: '2026-12-03T00:00:00.000Z' });
            await addPlan(pid('A'), 'ack-plan', 'Ack plan', { at: '2026-12-03T00:00:00.000Z' });
            const probe = await t.get('/api/v1/feed/public?limit=50', { method: 'HEAD' });
            assert.strictEqual(probe.status, 200);
            const etag = probe.headers.get('etag');

            const legacy = await feed(50);
            assert.strictEqual(legacy.status, 200, legacy.text);
            assert.strictEqual(legacy.json().ack, undefined, 'legacy consumer gets no ack token');
            assert.strictEqual(legacy.headers.get('etag'), etag, 'ETag covers the representation, not the delivery token');
            assert.equal(await receiptCount(), 2, 'legacy GET still records publications immediately');
            assert.equal(await pendingCount(), 0);

            await reset();
            await addQuest(qid('A'), 'ack-quest', 'Ack quest', { at: '2026-12-03T00:00:00.000Z' });
            await addPlan(pid('A'), 'ack-plan', 'Ack plan', { at: '2026-12-03T00:00:00.000Z' });
            const deferred = await feed(50, ACK);
            assert.strictEqual(deferred.status, 200, deferred.text);
            const token = deferred.json().ack;
            assert.match(String(token || ''), /^[0-9a-f]{32}$/, 'ack-capable 200 carries a delivery token');
            assert.strictEqual(deferred.headers.get('etag'), etag, 'the ack token does not change the representation ETag');
            assert.equal(await receiptCount(), 0, 'nothing is a receipt before the consumer acknowledges');
            assert.equal(await pendingCount(), 2);

            const repeat = await feed(50, { ...ACK, 'If-None-Match': etag });
            assert.strictEqual(repeat.status, 304, 'conditional refresh stays 304');
            assert.equal(await pendingCount(), 2, 'bodyless 304 neither adds nor removes pending publications');

            const bad = await ack('not-a-token');
            assert.strictEqual(bad.status, 400);
            assert.strictEqual(bad.json().code, 'feed.ack.invalid');
            assert.strictEqual((await ack('')).status, 400);
            assert.equal(await receiptCount(), 0);

            const acked = await ack(token);
            assert.strictEqual(acked.status, 200, acked.text);
            assert.deepStrictEqual(acked.json(), { ok: true, acknowledged: 2 });
            assert.equal(acked.headers.get('cache-control'), 'no-store');
            assert.equal(await receiptCount(), 2, 'the acknowledged response becomes two real receipts');
            assert.equal(await pendingCount(), 0);
            const twice = await ack(token);
            assert.strictEqual(twice.status, 200);
            assert.deepStrictEqual(twice.json(), { ok: true, acknowledged: 0 }, 'repeating an acknowledgement is harmless');
            assert.equal(await receiptCount(), 2);

            await db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [qid('A')]);
            const withdrawn = await feed(50);
            assert.deepStrictEqual(withdrawn.json().withdrawn, [{ id: qid('A'), type: 'quest' }]);
            assert.deepStrictEqual(withdrawn.json().items.map((i) => i.id), [pid('A')]);
        });

        await check('an unacknowledged ambiguous delivery can never withdraw a row the consumer never received', async () => {
            await reset();
            const q = qid('B');
            await addQuest(q, 'ambiguous-quest', 'Ambiguous quest', { at: '2026-12-04T00:00:00.000Z' });
            const first = await feed(50, ACK);
            assert.strictEqual(first.status, 200, first.text);
            assert.deepStrictEqual(first.json().items.map((i) => i.id), [q]);
            assert.match(first.json().ack, /^[0-9a-f]{32}$/);
            assert.equal(await receiptCount(), 0, 'the body was written but not acknowledged');

            // The consumer lost that response: hide the row before any ack. It was never received, so never withdrawn.
            await db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [q]);
            let r = await feed(50, ACK);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items, []);
            assert.deepStrictEqual(r.json().withdrawn, [], 'no withdrawal without an acknowledged publication');
            assert.ok(!r.text.includes(q) && !r.text.includes('Ambiguous quest'));
            assert.equal(r.json().ack, undefined, 'nothing new to acknowledge on an empty response');

            // Republished and delivered again; this time the consumer acknowledges and receives a later withdrawal.
            await db.exec("UPDATE fun_quests SET visibility = 'public' WHERE id = $1", [q]);
            r = await feed(50, ACK);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [q]);
            const token = r.json().ack;
            assert.match(String(token || ''), /^[0-9a-f]{32}$/);
            assert.strictEqual((await ack(token)).status, 200);
            assert.equal(await receiptCount(), 1);
            await db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [q]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: q, type: 'quest' }]);
            // A never-issued token is not acknowledged or reported as confirmed.
            const unknown = await ack('0'.repeat(32));
            assert.strictEqual(unknown.status, 404);
            assert.strictEqual(unknown.json().ok, false);
            assert.strictEqual(unknown.json().code, 'feed.ack.unknown');
        });

        await check('ack tokens only promote the publications from their own delivered response', async () => {
            await reset();
            const a = qid('C'), b = qid('D');
            await addQuest(a, 'token-a', 'Token A', { at: '2026-12-03T00:00:00.000Z' });
            const first = await feed(50, ACK);
            const firstToken = first.json().ack;
            assert.deepStrictEqual(first.json().items.map((i) => i.id), [a]);
            await addQuest(b, 'token-b', 'Token B', { at: '2026-12-05T00:00:00.000Z' });
            const second = await feed(50, ACK);
            const secondToken = second.json().ack;
            assert.deepStrictEqual(second.json().items.map((i) => i.id), [b, a]);
            assert.notStrictEqual(secondToken, firstToken);

            const ackFirst = await ack(firstToken);
            assert.strictEqual(ackFirst.status, 200);
            assert.strictEqual(ackFirst.json().acknowledged, 1, 'first delivery only carried A as new');
            assert.deepStrictEqual((await db.many('SELECT kind, source_id FROM fun_feed_publications')).map((r) => r.source_id), [a]);

            const ackSecond = await ack(secondToken);
            assert.strictEqual(ackSecond.status, 200);
            assert.strictEqual(ackSecond.json().acknowledged, 1, 'second delivery contributes only the still-new B');
            const rows = await db.many('SELECT kind, source_id FROM fun_feed_publications ORDER BY source_id');
            assert.deepStrictEqual(rows.map((r) => r.source_id), [a, b]);
            assert.equal(await pendingCount(), 0);
        });

        await check('an ack database failure is 503 feed.unavailable, keeps the pending delivery, and retries cleanly', async () => {
            await reset();
            await addQuest(qid('E'), 'ack-retry', 'Ack retry', { at: '2026-12-05T00:00:00.000Z' });
            const r = await feed(50, ACK);
            const token = r.json().ack;
            assert.match(String(token || ''), /^[0-9a-f]{32}$/);
            const origQuery = db.query;
            let failed = false;
            db.query = async function failAck(sql, params) {
                if (!failed && typeof sql === 'string' && sql.includes('INSERT INTO fun_feed_publications')) {
                    failed = true;
                    throw new Error('fixture receipt store temporarily unavailable');
                }
                return await origQuery.call(db, sql, params);
            };
            try {
                const bad = await ack(token);
                assert.equal(failed, true);
                assert.strictEqual(bad.status, 503);
                assert.strictEqual(bad.headers.get('cache-control'), 'no-store');
                assert.strictEqual(bad.json().code, 'feed.unavailable');
                assert.equal(await receiptCount(), 0);
                assert.equal(await pendingCount(), 1, 'the failed transaction kept the pending publication for retry');
            } finally {
                db.query = origQuery;
            }
            const ok = await ack(token);
            assert.strictEqual(ok.status, 200, ok.text);
            assert.deepStrictEqual(ok.json(), { ok: true, acknowledged: 1 });
            assert.equal(await receiptCount(), 1);
            assert.equal(await pendingCount(), 0);
        });

        await check('HEAD and 304 with the ack header create no pending publication or token', async () => {
            await reset();
            await addQuest(qid('F'), 'head-ack', 'Head ack', { at: '2026-12-05T00:00:00.000Z' });
            const h = await t.get('/api/v1/feed/public?limit=50', { method: 'HEAD', headers: ACK });
            assert.strictEqual(h.status, 200);
            assert.equal(h.text, '');
            assert.equal(await pendingCount(), 0);
            assert.equal(await receiptCount(), 0);
            const g = await feed(50, ACK);
            const token = g.json().ack;
            assert.match(String(token || ''), /^[0-9a-f]{32}$/);
            assert.equal(await pendingCount(), 1);
            assert.strictEqual((await ack(token)).status, 200);
            const tag = g.headers.get('etag');
            const conditional = await feed(50, { ...ACK, 'If-None-Match': tag });
            assert.strictEqual(conditional.status, 304);
            assert.equal(await pendingCount(), 0);
            assert.equal(await receiptCount(), 1);
        });

        await check('pending deliveries are retained for a week; expired evidence is 410 and never confirmed', async () => {
            await reset();
            const q = qid('G');
            await addQuest(q, 'retention-quest', 'Retention quest', { at: '2026-12-05T00:00:00.000Z' });
            const first = await feed(50, ACK);
            const expired = first.json().ack;
            assert.match(String(expired || ''), /^[0-9a-f]{32}$/);
            await db.exec("UPDATE fun_feed_deliveries SET created_at = now() - interval '8 days' WHERE token = $1", [expired]);
            const late = await ack(expired);
            assert.strictEqual(late.status, 410, late.text);
            assert.strictEqual(late.json().ok, false);
            assert.strictEqual(late.json().code, 'feed.ack.expired');
            assert.equal(await receiptCount(), 0, 'an expired token is not promoted to a receipt');
            await db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE id = $1", [q]);
            let r = await feed(50, ACK);
            assert.deepStrictEqual(r.json().withdrawn, [], 'expired unconfirmed evidence never becomes a withdrawal');

            // Still inside the 7-day retention window: the ack confirms the publication normally.
            await reset();
            const kept = qid('H');
            await addQuest(kept, 'kept-quest', 'Kept quest', { at: '2026-12-05T00:00:00.000Z' });
            const second = await feed(50, ACK);
            const token = second.json().ack;
            await db.exec("UPDATE fun_feed_deliveries SET created_at = now() - interval '6 days' WHERE token = $1", [token]);
            const confirmed = await ack(token);
            assert.strictEqual(confirmed.status, 200, confirmed.text);
            assert.deepStrictEqual(confirmed.json(), { ok: true, acknowledged: 1 });
            assert.equal(await receiptCount(), 1);
            const noNew = await feed(50, ACK);
            assert.strictEqual(noNew.status, 200);
            assert.strictEqual(noNew.json().ack, undefined, 'confirmed publications are not issued another ack token');
            assert.strictEqual((await feed(50, { ...ACK, 'If-None-Match': noNew.headers.get('etag') })).status, 304);
            const repeated = await ack(token);
            assert.strictEqual(repeated.status, 200);
            assert.deepStrictEqual(repeated.json(), { ok: true, acknowledged: 0 }, 'only a genuinely acknowledged token is idempotent');
        });

        console.log('\nfeed acknowledgement: pending deliveries become receipts only after the consumer acknowledges');
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
