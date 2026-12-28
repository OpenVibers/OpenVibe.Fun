'use strict';

/**
 * The only outbound hosts the local guide reads: Nominatim (a place name → coordinates), our own places index
 * (OpenVibe.Sources; a public Overpass server only when it cannot answer) for what is within a small radius, and, only when TICKETMASTER_API_KEY is configured, Ticketmaster's Discovery API.
 * Each is a community or free service with published usage rules, and this module is what keeps us inside them:
 *
 *   identify  every request carries FUN_OSM_USER_AGENT (an OpenVibe.Fun contact URL), never a browser's
 *   pace      one request a second per host by default; calls to a host queue behind each other
 *   cache     every answer is kept in fun_geo_cache for 7 days (OSM) or 15 minutes (Ticketmaster); a place is
 *             geocoded once, an area queried once, not once per visitor
 *   stale     if a host is down, the last answer is served from the cache rather than losing the page; an answer
 *             expired longer than FUN_GEO_STALE_TTL_MS (OSM) or FUN_TICKETMASTER_STALE_TTL_MS is deleted
 *   bound     Overpass is one `around:` radius and one set of tags, never a bulk download
 *
 * Only a URL built from configured bases is fetched; nothing a caller sends becomes a URL. No Ticketmaster key is
 * ever put in a cache key, a log line or an error message.
 */
const crypto = require('crypto');

class GuideError extends Error {
    constructor(code, detail, { status = 502 } = {}) { super(detail); this.code = code; this.status = status; }
}

/** Serialises calls to one host and keeps at least `minIntervalMs` between the moments they start. */
function createPacer({ minIntervalMs, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    let chain = Promise.resolve();
    let last = -Infinity;
    return {
        run(fn) {
            const p = chain.then(async () => {
                const wait = last + minIntervalMs - now();
                if (wait > 0) await sleep(wait);
                last = now();
                return fn();
            });
            chain = p.then(() => undefined, () => undefined);
            return p;
        },
    };
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

const OSM_TYPES = new Set(['node', 'way', 'relation']);
const isLat = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 90;
const isLon = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 180;
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** Where an Overpass element is on the map ({ lat, lon } of a node, a way's or relation's center), or null. */
const placeOf = (el) => (el.type === 'node' ? el : isObject(el.center) ? el.center : null);

/**
 * Why one Overpass element is not a place record, or null. A node has its own lat/lon; a way or relation printed with
 * `out center` has a center, and may only lack one when Overpass could not work it out (it is then skipped, not broken).
 * OpenStreetMap tags are text: a tag whose value is a number, a list or an object (a name, a kind, the hours) is a broken
 * record, never a place drawn as "[object Object]" or one that stops the page being drawn.
 */
function elementProblem(el) {
    if (!isObject(el)) return 'not a record';
    if (!OSM_TYPES.has(el.type)) return 'no OpenStreetMap type';
    if (!Number.isSafeInteger(el.id) || el.id <= 0) return 'no OpenStreetMap id';
    if (el.tags !== undefined && !isObject(el.tags)) return 'tags that are not tags';
    if (el.tags !== undefined && Object.values(el.tags).some((v) => typeof v !== 'string')) return 'tags that are not text';
    if (el.type === 'node' || el.center !== undefined) {
        const at = placeOf(el);
        if (!at || !isLat(at.lat) || !isLon(at.lon)) return 'no place on the map';
    }
    return null;
}

/**
 * Why an Overpass answer cannot be used, or null when it can. Overpass answers a query that timed out or ran out of memory
 * with a 200 and a "runtime error" remark, often next to an empty or partial list; a proxy or a wrong path can answer 200
 * with something that is not an element list at all, or a list of records that are not places. None may be saved over the
 * last good answer, read back from the cache as one, or stop the next server from being asked. A list with no elements
 * and no error remark is a real "nothing here" and is kept.
 */
function overpassProblem(body) {
    if (!isObject(body) || !Array.isArray(body.elements)) return 'something that is not a list of places';
    if (body.elements.some(elementProblem)) return 'a list of places with broken entries';
    if (body.elements.length && !body.elements.some((el) => placeOf(el))) return 'places with nowhere on the map';
    if (typeof body.remark === 'string' && /\berror\b/i.test(body.remark)) return 'an error in place of places';
    return null;
}

/**
 * Is this a part answer? Our own places index (OpenVibe.Sources) answers the statements it keeps and lists the others in a
 * "not kept here: …" remark, so its list is only some of what was asked: never the whole answer while another server can
 * give one, and never saved.
 */
const overpassPartial = (body) => isObject(body) && typeof body.remark === 'string' && /^\s*not kept here\b/i.test(body.remark);

/** Why a saved Overpass answer cannot be served (fresh or stale): what overpassProblem refuses, or a part answer an older build saved. */
const overpassStoredProblem = (body) => overpassProblem(body) || (overpassPartial(body) ? 'only part of an answer' : null);

/**
 * Why a Nominatim search answer cannot be used, or null: always a list, empty when nothing matched, each match with its
 * point, and its name (display_name, shown as the page's heading and used for the events search) text when it has one.
 */
function nominatimProblem(body) {
    if (!Array.isArray(body)) return 'something that is not a list of places';
    const point = (v) => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number' ? Number(v) : NaN;
    if (body.some((row) => !isObject(row) || !isLat(point(row.lat)) || !isLon(point(row.lon)))) return 'a list of places with broken entries';
    if (body.some((row) => row.display_name != null && typeof row.display_name !== 'string')) return 'a list of places with broken names';
    return null;
}
const keyOf = (q) => String(q || '').trim().toLowerCase().replace(/\s+/g, ' ');

function createUpstreams({ config, s, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console }) {
    const osm = config.osm;
    const tm = config.ticketmaster;
    const db = s.db;
    const failed = new Map();
    const pacers = new Map();
    const pacerFor = (rawUrl, minIntervalMs) => {
        const host = new URL(rawUrl).host;
        if (!pacers.has(host)) pacers.set(host, createPacer({ minIntervalMs, now }));
        return pacers.get(host);
    };

    /** A saved answer, or null. `problem(body)` refuses one that cannot be used (saved before it was checked): it is a miss, never a stale fallback. */
    async function cacheGet(key, { stale = false, problem = null } = {}) {
        const row = await db.maybe('SELECT body, fetched_at, expires_at FROM fun_geo_cache WHERE key = $1', [key]);
        if (!row) return null;
        if (problem && problem(row.body)) return null;
        const expired = new Date(row.expires_at).getTime() <= now();
        if (expired && !stale) return null;
        return { body: row.body, fetched_at: new Date(row.fetched_at).toISOString(), expires_at: new Date(row.expires_at).toISOString(), stale: expired };
    }

    async function cachePut(key, body, ttlMs) {
        const fetchedAt = new Date(now()).toISOString();
        const expiresAt = new Date(now() + ttlMs).toISOString();
        await db.exec(
            `INSERT INTO fun_geo_cache (key, body, fetched_at, expires_at) VALUES ($1, $2::jsonb, $3::timestamptz, $4::timestamptz)
             ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at`,
            [key, JSON.stringify(body), fetchedAt, expiresAt],
        );
        await prune();
        return { fetched_at: fetchedAt, expires_at: expiresAt };
    }

    /**
     * Drop the answers nothing will serve again: expired longer ago than their source's stale window (OSM 30 days,
     * Ticketmaster a day by default). Ticketmaster searches are keyed by the hour, so each place leaves a row an hour.
     * An answer still inside its stale window stays: it is the outage fallback. Cleanup never fails the answer.
     */
    async function prune() {
        try {
            await db.exec(
                `DELETE FROM fun_geo_cache WHERE (expires_at < $1::timestamptz AND key NOT LIKE 'ticketmaster:%')
                    OR (expires_at < $2::timestamptz AND key LIKE 'ticketmaster:%')`,
                [new Date(now() - osm.staleTtlMs).toISOString(), new Date(now() - tm.staleTtlMs).toISOString()],
            );
        } catch (err) {
            log.warn && log.warn(`[guide] cache cleanup failed: ${(err && err.message) || err}`);
        }
    }

    /** GET/POST one configured URL → its JSON. `problem(body)` names why a 200 answer cannot be used; it then fails like an error status. */
    async function fetchJson(url, init = {}, { timeoutMs = osm.timeoutMs, minIntervalMs = osm.minIntervalMs, what = 'OpenStreetMap', problem = null } = {}) {
        let res;
        const paced = (fn) => (minIntervalMs ? pacerFor(url.toString(), minIntervalMs).run(fn) : fn());
        try {
            res = await paced(() => fetchImpl(url.toString(), {
                ...init,
                headers: {
                    'User-Agent': osm.userAgent,
                    Accept: 'application/json',
                    ...(init.headers || {}),
                },
                signal: AbortSignal.timeout(timeoutMs),
            }));
        } catch (err) {
            throw new GuideError('fun.guide.upstream', `${what} could not be reached (${err && err.name === 'TimeoutError' ? 'timed out' : 'network error'})`);
        }
        if (!res.ok) throw new GuideError('fun.guide.upstream', `${what} answered ${res.status}`);
        let body;
        try {
            body = await res.json();
        } catch {
            throw new GuideError('fun.guide.upstream', `${what} answered something that is not JSON`);
        }
        const why = problem ? problem(body) : null;
        if (why) throw new GuideError('fun.guide.upstream', `${what} answered ${why}`);
        return body;
    }

    /**
     * The saved answer for `key`, else `fn()` saved for `ttlMs`. When `fn` fails, the last saved answer is served stale; when
     * there is none and the failure carries `partial` (some of the answer, from a server that keeps only part), that is served
     * once marked partial and never saved. `problem` is checked on every saved answer read back.
     */
    async function cached(key, fn, { ttlMs, failedWithinMs = 0, force = false, what = 'OpenStreetMap', problem = null } = {}) {
        const hit = force ? null : await cacheGet(key, { problem });
        if (hit) return { ...hit, cached: true };
        const last = failed.get(key);
        if (failedWithinMs && !force && last && now() - last.at < failedWithinMs) {
            const old = await cacheGet(key, { stale: true, problem });
            if (old) return { ...old, cached: true, stale: true };
            if (last.partial) return { ...last.partial, cached: true };
            throw new GuideError('fun.guide.upstream', `${what} was busy a moment ago. Try again in a few minutes.`);
        }
        let body;
        try {
            body = await fn();
            failed.delete(key);
        } catch (err) {
            const at = new Date(now()).toISOString();
            const partial = err && err.partial ? { body: err.partial, cached: false, stale: false, partial: true, fetched_at: at, expires_at: at } : null;
            if (failedWithinMs) {
                if (failed.size > 1000) failed.clear();
                failed.set(key, { at: now(), partial });
            }
            const old = await cacheGet(key, { stale: true, problem });
            if (old) return { ...old, cached: true, stale: true };
            if (partial) return partial;
            throw err;
        }
        const written = await cachePut(key, body, ttlMs);
        return { body, cached: false, stale: false, fetched_at: written.fetched_at, expires_at: written.expires_at };
    }

    /** A place name → at most five matches (Nominatim search), cached for the OSM TTL. */
    function geocode(q, { limit = 1 } = {}) {
        const query = String(q || '').trim().slice(0, 200);
        if (!query) return Promise.reject(new GuideError('fun.guide.invalid', 'q: a place to search for', { status: 422 }));
        const url = new URL(osm.nominatimUrl);
        url.pathname = `${url.pathname.replace(/\/+$/, '')}/search`;
        const params = new URLSearchParams({ q: query, format: 'jsonv2', limit: String(Math.min(Math.max(limit, 1), 5)), addressdetails: '1' });
        if (osm.email) params.set('email', osm.email);
        url.search = params.toString();
        const key = `nominatim:v1:${sha(`${keyOf(query)}:${limit}`)}`;
        return cached(key, () => fetchJson(url, {}, { what: 'OpenStreetMap Nominatim', problem: nominatimProblem }), { ttlMs: osm.cacheTtlMs, failedWithinMs: osm.retryAfterMs, what: 'OpenStreetMap Nominatim', problem: nominatimProblem });
    }

    /**
     * One bounded Overpass query → its elements, cached by the exact query. Our own index first, then the public servers in
     * order; an answer that is an error or not a list of elements counts as that server failing (overpassProblem), and so does
     * a part answer from our index (overpassPartial), so the next one is asked. When none can answer in full, the last good
     * answer is served stale rather than overwritten; with nothing saved, a part answer that found places is served marked
     * partial (unsaved), and one that found nothing is an error, not a "nothing here".
     */
    function overpass(query) {
        const body = `data=${encodeURIComponent(String(query))}`;
        const key = `overpass:v1:${sha(query)}`;
        const post = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body };
        const servers = [...(osm.placesUrl ? [[osm.placesUrl, { what: 'our places index', minIntervalMs: 0, timeoutMs: 5000, problem: overpassProblem }]] : []), ...osm.overpassUrls.map((u) => [u, { what: 'OpenStreetMap Overpass', problem: overpassProblem }])];
        return cached(key, async () => {
            let failure = new GuideError('fun.guide.upstream', 'No OpenStreetMap server is configured');
            let partial = null;
            for (const [url, opts] of servers) {
                let answer;
                try { answer = await fetchJson(new URL(url), post, opts); }
                catch (err) { failure = err; log.warn && log.warn(`[guide] ${new URL(url).host}: ${err.message}`); continue; }
                if (!overpassPartial(answer)) return answer;
                if (!partial || answer.elements.length > partial.elements.length) partial = answer;
                failure = new GuideError('fun.guide.upstream', `${opts.what} keeps only part of what was asked`);
                log.warn && log.warn(`[guide] ${new URL(url).host}: ${failure.message}`);
            }
            if (partial && partial.elements.length) failure.partial = partial;
            throw failure;
        }, { ttlMs: osm.cacheTtlMs, failedWithinMs: osm.retryAfterMs, what: 'OpenStreetMap Overpass', problem: overpassStoredProblem });
    }

    /** Ticketmaster Discovery, only when a key is configured. The key is a query parameter at the edge and is never cached. */
    function ticketmaster(params) {
        if (!tm.enabled || !tm.key) return Promise.reject(new GuideError('fun.guide.disabled', 'Ticketmaster is not configured', { status: 503 }));
        const url = new URL(tm.url);
        const query = new URLSearchParams();
        for (const [k, v] of Object.entries(params || {})) if (v != null && v !== '') query.set(k, String(v));
        query.set('apikey', tm.key);
        url.search = query.toString();
        const cacheParams = { ...params };
        const key = `ticketmaster:v1:${sha(JSON.stringify(cacheParams))}`;
        return cached(key, () => fetchJson(url, {}, {
            timeoutMs: tm.timeoutMs, minIntervalMs: tm.minIntervalMs, what: 'Ticketmaster',
        }), { ttlMs: tm.ttlMs, failedWithinMs: 60_000, what: 'Ticketmaster' });
    }

    /** When an OSM answer expires (an ISO time), or null. Used by the page's "cached" note. */
    async function cachedUntil(query) {
        const hit = await cacheGet(`overpass:v1:${sha(query)}`, { problem: overpassStoredProblem });
        return hit ? hit.expires_at : null;
    }

    return { geocode, overpass, ticketmaster, cacheGet, cachePut, cachedUntil, fetchJson, GuideError };
}

module.exports = { createUpstreams, createPacer, GuideError, sha, keyOf, overpassProblem, overpassPartial, nominatimProblem };
