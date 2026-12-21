'use strict';

/**
 * OpenVibe.Fun's public feed source for the one shared feed (openvibe-shared/feed-source; plan section 10c, feed
 * coverage v2).
 *
 * GET /api/v1/feed/public serves only what anyone can already read without signing in: public quests in a public
 * status (accepted, live, completed, verified — the same rule as store.listQuests) and public group plans still
 * voting or decided (store.listPlans). Unlisted/link rows, hidden/only-me/people-only rows, suggestions, rejected
 * quests and cancelled plans never leave here; nor do votes, reports, tokens, owners or locations. The list is
 * bounded to 1..100, newest first by publication/creation time, cleaned and on https://openvibe.fun only.
 *
 * Withdrawals: Network's site-feeds removes rows outside its generic missing-window check only on an explicit
 * signal (last item of a type, the oldest item, an empty feed, 304 refreshes). Every item actually served is
 * recorded in the internal `fun_feed_publications` table (kind + row id only, never content). A later response
 * includes `withdrawn: [{ type: 'quest'|'plan', id }]` for each previously-served row that is no longer public,
 * unlisted, restricted by its share audience, hidden or cancelled. Withdrawal always wins: a row named in
 * `withdrawn` is removed from `items`/`restored` before the response is serialized or hashed into the ETag.
 *
 * Republishing: rows marked withdrawn are tracked in the internal `withdrawn` flag. When a withdrawn row becomes
 * public again and is inside the current page it returns in `items` with its original `at`; when it is below the
 * page limit it is listed in `restored: [item]` with its original `at`, so Network can restore it at its original
 * feed position without widening the page or re-listing unrelated history. Still-public history outside the page
 * limit is never withdrawn and is never needed in `restored`.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { PUBLIC_QUEST_STATUSES, SLUG_RE } = require('./store');

const ORIGIN = 'https://openvibe.fun';
const PUBLIC_PLAN_STATUSES = Object.freeze(['voting', 'decided']);
const ID_RE = /^[A-Za-z0-9._:~-]{1,160}$/;
const CONTROL = /[\u0000-\u001f\u007f]+/g;

const QUEST_SQL = `SELECT id, slug, title, brief, category, status, city, accepted_at, created_at, updated_at
    FROM fun_quests
    WHERE visibility = 'public' AND status = ANY($1::text[])
    ORDER BY COALESCE(accepted_at, created_at) DESC, id DESC
    LIMIT $2`;
const PLAN_SQL = `SELECT id, slug, title, summary, city, status, starts_at, created_at, updated_at
    FROM fun_plans
    WHERE visibility = 'public' AND status = ANY($1::text[])
    ORDER BY created_at DESC, id DESC
    LIMIT $2`;
const WITHDRAWN_SQL = `SELECT p.kind, p.source_id
    FROM fun_feed_publications p
    LEFT JOIN fun_quests q ON p.kind = 'quest' AND q.id = p.source_id
        AND q.visibility = 'public' AND q.status = ANY($1::text[])
    LEFT JOIN fun_plans pl ON p.kind = 'plan' AND pl.id = p.source_id
        AND pl.visibility = 'public' AND pl.status = ANY($2::text[])
    WHERE (p.kind = 'quest' AND q.id IS NULL) OR (p.kind = 'plan' AND pl.id IS NULL)
    ORDER BY p.kind ASC, p.source_id ASC`;
const MARK_WITHDRAWN_SQL = `UPDATE fun_feed_publications p
    SET withdrawn = true
    WHERE p.withdrawn = false
      AND (
        (p.kind = 'quest' AND NOT EXISTS (
            SELECT 1 FROM fun_quests q
            WHERE q.id = p.source_id AND q.visibility = 'public' AND q.status = ANY($1::text[])
        ))
        OR
        (p.kind = 'plan' AND NOT EXISTS (
            SELECT 1 FROM fun_plans pl
            WHERE pl.id = p.source_id AND pl.visibility = 'public' AND pl.status = ANY($2::text[])
        ))
      )`;
const RESTORED_QUEST_SQL = `SELECT q.id, q.slug, q.title, q.brief, q.category, q.status, q.city, q.accepted_at, q.created_at, q.updated_at
    FROM fun_feed_publications p
    JOIN fun_quests q ON q.id = p.source_id
    WHERE p.kind = 'quest' AND p.withdrawn = true
      AND q.visibility = 'public' AND q.status = ANY($1::text[])
    ORDER BY COALESCE(q.accepted_at, q.created_at) DESC, q.id DESC`;
const RESTORED_PLAN_SQL = `SELECT pl.id, pl.slug, pl.title, pl.summary, pl.city, pl.status, pl.starts_at, pl.created_at, pl.updated_at
    FROM fun_feed_publications p
    JOIN fun_plans pl ON pl.id = p.source_id
    WHERE p.kind = 'plan' AND p.withdrawn = true
      AND pl.visibility = 'public' AND pl.status = ANY($1::text[])
    ORDER BY pl.created_at DESC, pl.id DESC`;

/** Strip tags/scripts, control characters and extra whitespace, then bound the text. */
function stripMarkup(value) {
    return String(value == null ? '' : value)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' ');
}
function clean(value, max = 500) {
    return stripMarkup(value).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** Brief/summary plus the small public metadata tail, keeping the tail inside the shared 500-character limit. */
function joinText(lead, details, max = 500) {
    const meta = details.map((v) => clean(v, 160)).filter(Boolean).join(' · ');
    if (!meta) return clean(lead, max);
    const head = clean(lead, Math.max(0, max - meta.length - 3));
    return clean(head ? `${head} · ${meta}` : meta, max);
}

function isoAt(value) {
    const t = value instanceof Date ? value.getTime() : Date.parse(String(value == null ? '' : value));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function slugOk(row) {
    return row && typeof row.slug === 'string' && row.slug.length <= 80 && SLUG_RE.test(row.slug);
}

function clampLimit(value) {
    const asked = Number.parseInt(String(value == null ? '50' : value), 10);
    return Number.isFinite(asked) ? Math.min(100, Math.max(1, asked)) : 50;
}

function sortItems(items) {
    items.sort((a, b) => (Date.parse(b.at) - Date.parse(a.at)) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) || a.type.localeCompare(b.type));
    return items;
}

function questItem(row, base) {
    if (!slugOk(row)) return null;
    const id = String(row.id == null ? '' : row.id);
    if (!ID_RE.test(id)) return null;
    const title = clean(row.title, 120);
    if (!title) return null;
    const at = isoAt(row.accepted_at || row.created_at || row.updated_at);
    if (!at) return null;
    const text = joinText(row.brief, [row.city, row.category, row.status]);
    const item = {
        id, type: 'quest', kind: 'quest', title,
        url: `${base}/q/${encodeURIComponent(row.slug)}`, at,
    };
    if (text && text.toLowerCase() !== title.toLowerCase()) item.text = text;
    return item;
}

function planItem(row, base) {
    if (!slugOk(row)) return null;
    const id = String(row.id == null ? '' : row.id);
    if (!ID_RE.test(id)) return null;
    const title = clean(row.title, 120);
    if (!title) return null;
    const at = isoAt(row.created_at || row.updated_at);
    if (!at) return null;
    const starts = isoAt(row.starts_at);
    if (!starts) return null;
    const text = joinText(row.summary, [row.city, row.status, `Starts ${starts}`]);
    const item = {
        id, type: 'plan', kind: 'event', title,
        url: `${base}/plans/${encodeURIComponent(row.slug)}`, at,
    };
    if (text && text.toLowerCase() !== title.toLowerCase()) item.text = text;
    return item;
}

function createFunFeed({ db, origin = ORIGIN } = {}) {
    if (!db || typeof db.many !== 'function') throw new TypeError('createFunFeed: db.many is required');
    const base = String(origin || ORIGIN).replace(/\/+$/, '');

    async function list({ limit } = {}) {
        const n = clampLimit(limit);
        const [quests, plans] = await Promise.all([
            db.many(QUEST_SQL, [PUBLIC_QUEST_STATUSES, n]),
            db.many(PLAN_SQL, [PUBLIC_PLAN_STATUSES, n]),
        ]);
        const items = [];
        for (const row of Array.isArray(quests) ? quests : []) {
            const item = questItem(row, base);
            if (item) items.push(item);
        }
        for (const row of Array.isArray(plans) ? plans : []) {
            const item = planItem(row, base);
            if (item) items.push(item);
        }
        return sortItems(items).slice(0, n);
    }

    /**
     * Read the current public items, record the ones actually served in fun_feed_publications, and return the
     * explicit withdrawals for previously served rows that are no longer public plus restored rows (republished
     * previously-withdrawn rows outside the page limit). Read + tracking run in one transaction so a row cannot be
     * recorded after it became non-public without appearing in withdrawals; withdrawal wins over items/restored.
     */
    async function serve({ limit } = {}) {
        if (typeof db.tx !== 'function' || typeof db.query !== 'function') {
            throw new TypeError('createFunFeed.serve: db.tx and db.query are required');
        }
        return await db.tx(async () => {
            const page = await list({ limit });
            // Record every current candidate BEFORE the final withdrawal check: a new quest/plan that becomes
            // private during the read is then explicitly withdrawn (and filtered from items/restored), not leaked.
            if (page.length) {
                await db.query(
                    `INSERT INTO fun_feed_publications (kind, source_id)
                     SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (kind, source_id) DO NOTHING`,
                    [page.map((it) => it.type), page.map((it) => it.id)],
                );
            }
            // The withdrawn flag is never cleared by another GET: a wider reader (e.g. limit=100) must not consume
            // a restoration that Network's 50-item poll has not seen. Inside the page a restored row returns in
            // items; outside the page it keeps arriving in restored at its original timestamp for every reader.
            const [rq, rp] = await Promise.all([
                db.many(RESTORED_QUEST_SQL, [PUBLIC_QUEST_STATUSES]),
                db.many(RESTORED_PLAN_SQL, [PUBLIC_PLAN_STATUSES]),
            ]);
            // Final withdrawal pass runs after all item/restoration reads, rechecking new, previously served and
            // restored rows raced during this read; withdrawal wins over both lists before serialization/ETag.
            await db.query(MARK_WITHDRAWN_SQL, [PUBLIC_QUEST_STATUSES, PUBLIC_PLAN_STATUSES]);
            const rows = await db.many(WITHDRAWN_SQL, [PUBLIC_QUEST_STATUSES, PUBLIC_PLAN_STATUSES]);
            const withdrawn = (Array.isArray(rows) ? rows : [])
                .filter((r) => r && typeof r === 'object' && r.source_id != null)
                .map((r) => ({ id: String(r.source_id), type: String(r.kind) }))
                .filter((r) => ID_RE.test(r.id) && (r.type === 'quest' || r.type === 'plan'));
            const wkeys = new Set(withdrawn.map((r) => `${r.type}:${r.id}`));
            const items = page.filter((it) => !wkeys.has(`${it.type}:${it.id}`));
            const served = new Set(items.map((it) => `${it.type}:${it.id}`));
            const restored = [];
            for (const row of Array.isArray(rq) ? rq : []) {
                const item = questItem(row, base);
                const key = item && `${item.type}:${item.id}`;
                if (item && !served.has(key) && !wkeys.has(key)) restored.push(item);
            }
            for (const row of Array.isArray(rp) ? rp : []) {
                const item = planItem(row, base);
                const key = item && `${item.type}:${item.id}`;
                if (item && !served.has(key) && !wkeys.has(key)) restored.push(item);
            }
            return { items, withdrawn, restored: sortItems(restored) };
        });
    }

    return { list, serve };
}

function feedItems(db, { limit = 50, origin = ORIGIN } = {}) {
    return createFunFeed({ db, origin }).list({ limit });
}

/** HTTP handler for GET /api/v1/feed/public: public items + explicit withdrawals/restored, ETag/304, CORS and 503. */
function createFunFeedHandler({ db, origin = ORIGIN, site = 'fun', siteName = 'Fun', now = () => Date.now(), log = console } = {}) {
    const feed = createFunFeed({ db, origin });
    return async function funFeedHandler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        let out;
        try {
            out = await feed.serve({ limit });
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${site}: ${err && err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        const wseen = new Set();
        const withdrawn = [];
        for (const w of Array.isArray(out.withdrawn) ? out.withdrawn : []) {
            if (!w || !ID_RE.test(String(w.id || '')) || !['quest', 'plan'].includes(w.type)) continue;
            const key = `${w.type}:${w.id}`;
            if (wseen.has(key)) continue;
            wseen.add(key);
            withdrawn.push({ id: String(w.id), type: w.type });
        }
        withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
        const seen = new Set();
        const items = [];
        for (const x of Array.isArray(out.items) ? out.items : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            // Withdrawal wins over the page before serialization (and before the ETag is computed).
            if (wseen.has(key) || seen.has(key)) continue;
            seen.add(key);
            items.push(it);
            if (items.length >= limit) break;
        }
        sortItems(items);
        const restored = [];
        const rseen = new Set();
        for (const x of Array.isArray(out.restored) ? out.restored : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (wseen.has(key) || seen.has(key) || rseen.has(key)) continue;
            rseen.add(key);
            restored.push(it);
        }
        sortItems(restored);
        const body = JSON.stringify({ site, site_name: clean(siteName, 40) || site, items, withdrawn, restored });
        const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
        res.set({ 'Cache-Control': 'public, max-age=60', ETag: tag });
        const inm = String((req.get && req.get('if-none-match')) || '').replace(/^W\//, '');
        if (inm && inm === tag) return res.status(304).end();
        return res.status(200).send(`${body.slice(0, -1)},"generated_at":"${new Date(now()).toISOString()}"}`);
    };
}

module.exports = { createFunFeed, createFunFeedHandler, feedItems, ORIGIN, PUBLIC_PLAN_STATUSES, FEED_PATH };
