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
 */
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
        const asked = Number.parseInt(String(limit == null ? '50' : limit), 10);
        const n = Number.isFinite(asked) ? Math.min(100, Math.max(1, asked)) : 50;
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
        items.sort((a, b) => (Date.parse(b.at) - Date.parse(a.at)) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        return items.slice(0, n);
    }

    return { list };
}

function feedItems(db, { limit = 50, origin = ORIGIN } = {}) {
    return createFunFeed({ db, origin }).list({ limit });
}

module.exports = { createFunFeed, feedItems, ORIGIN, PUBLIC_PLAN_STATUSES };
