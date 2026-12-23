'use strict';
// The public pages the agent layer serves as Markdown twins (openvibe-shared/agent-layer), rendered through the
// same views and layout as the HTML routes and always signed out: a board's streamer forms, a quest's vote/report
// actions and a plan's options are never in a twin, and a non-public quest or plan has no twin at all.
const seo = require('openvibe-shared/seo');
const views = require('./views');
const ideas = require('./quests/ideas');
const { raw } = require('./render/html');
const { renderPage } = require('./render/layout');
const { homeJsonLd, DESCRIPTION } = require('./http/discovery');
const { duringOutage } = require('./guide/places');

/**
 * A page that must never be kept: a failure, or an answer given during an outage (the guide's last saved places, or our
 * own copy's part). The HTML route sends it with its status and `private, no-store`, so its twin must too. The shared
 * layer's render() can only say "a page" (always a cacheable 200) or "none", so the renderer throws this with the
 * rendered page and app.js answers it (sendTwinProblem) the way the HTML route answers.
 */
class TwinProblem extends Error {
    constructor(status, page) { super(`twin answered ${status}`); this.status = status; this.page = page; }
}

function createAgentPages(ctx) {
    const { config, store, upstreams, guide } = ctx;
    const base = () => String(config.baseUrl).replace(/\/+$/, '');
    const page = (path, o) => ({ html: renderPage({ viewer: { kind: 'anonymous' }, config, path, agentLayer: true, ...o }), title: o.title });

    async function liveOf(subject) {
        if (!subject) return null;
        try { return await upstreams.liveChannel(subject); } catch { return null; }
    }

    async function home() {
        const [counts, featured, planOut] = await Promise.all([store.counts(), store.featuredQuests(6), store.listPlans({ limit: 4 })]);
        return page('/', {
            index: true, title: null,
            description: DESCRIPTION,
            jsonLd: homeJsonLd(config),
            body: raw(views.home({ counts, featured, plans: planOut.plans, events: Boolean(config.ticketmaster && config.ticketmaster.enabled), coins: Boolean(config.coins && config.coins.mode === 'on') })),
        });
    }

    async function guidePage(query) {
        const values = {
            q: typeof query.get('q') === 'string' ? query.get('q') : '',
            kind: typeof query.get('kind') === 'string' && query.get('kind') ? query.get('kind') : 'all',
            radius: typeof query.get('radius') === 'string' ? query.get('radius') : '',
            accessible: query.get('accessible') === '1', rainy: query.get('rainy') === '1',
            kids: query.get('kids') === '1', cheap: query.get('cheap') === '1',
        };
        let result = null; let problem = null; let status = 200;
        if (values.q.trim()) {
            try {
                result = await guide.search({
                    q: values.q, kind: values.kind, radiusKm: values.radius ? Number(values.radius) : null,
                    accessible: values.accessible, rainy: values.rainy, kids: values.kids, cheap: values.cheap,
                });
            } catch (err) {
                problem = (err && err.message) || 'The guide could not answer just now.';
                status = (err && err.status) || 502;
            }
        }
        const out = page('/guide', {
            index: true, title: 'The local guide',
            description: config.ticketmaster && config.ticketmaster.enabled ? 'What\'s fun near me? Places from OpenStreetMap and events from Ticketmaster, with a map, times and links.' : 'What\'s fun near me? Places from OpenStreetMap, with a map and a link for every one.',
            jsonLd: [seo.jsonLd.webPage({ name: 'The local guide', url: `${base()}/guide`, description: config.ticketmaster && config.ticketmaster.enabled ? 'Places from OpenStreetMap and local events from Ticketmaster.' : 'Places from OpenStreetMap, with a map link for each.', siteUrl: base() })],
            body: raw(views.guide({ values, result, error: problem, events: Boolean(config.ticketmaster && config.ticketmaster.enabled) })),
        });
        // As /guide in HTML (server/http/pages.js): a search that failed is that error's status and never kept, and an
        // answer given during an outage (stale places or place name, or partial) is a 200 that is never kept either.
        if (status !== 200 || duringOutage(result)) {
            const search = query.toString();
            throw new TwinProblem(status, { ...out, canonical: `${base()}/guide${search ? `?${search}` : ''}` });
        }
        return out;
    }

    async function renderPublicPage(rawPath, { query } = {}) {
        const p = String(rawPath || '/').replace(/\/+$/, '') || '/';
        const q = query instanceof URLSearchParams ? query : new URLSearchParams();
        if (p === '/') return home();
        if (p === '/guide') return guidePage(q);
        if (p === '/quests') {
            const out = await store.listQuests({ limit: 30 });
            return page(p, {
                index: true, title: 'IRL quests on Live',
                description: 'Viewers suggest, chat votes, the streamer accepts and a moderator or the chat verifies. Safe, accessible challenges for the real world.',
                jsonLd: [seo.jsonLd.webPage({ name: 'IRL quests on Live', url: `${base()}/quests`, description: 'Safe IRL challenges for streamers and their chat.', siteUrl: base() })],
                body: raw(views.quests({ quests: out.quests, ideas: ideas.IDEAS })),
            });
        }
        if (p === '/plans') {
            const out = await store.listPlans({ limit: 30 });
            return page(p, {
                index: true, title: 'Group plans',
                description: 'Two or three options, one link, one vote each. The group picks the plan and the winner can go to Today.',
                jsonLd: [seo.jsonLd.webPage({ name: 'Group plans', url: `${base()}/plans`, description: 'Decide a plan together and send the winner to Today.', siteUrl: base() })],
                body: raw(views.plans({ plans: out.plans })),
            });
        }
        if (p === '/developers') {
            return page(p, {
                index: true, title: 'The OpenVibe.Fun API',
                description: 'The JSON API, the Search documents, the public sources and the safety rules.',
                jsonLd: [seo.jsonLd.webPage({ name: 'The OpenVibe.Fun API', url: `${base()}/developers`, description: 'The JSON API, the Search documents and the public sources.', siteUrl: base() })],
                body: raw(views.developers()),
            });
        }
        const boardMatch = p.match(/^\/quests\/boards\/([^/]+)$/);
        if (boardMatch) {
            let id;
            try { id = decodeURIComponent(boardMatch[1]); } catch { return null; }
            const out = await store.boardPage(id);
            if (!out) return null;
            const live = await liveOf(out.board.streamer_subject);
            return page(p, {
                index: false, title: out.board.title,
                body: raw(views.board({ board: out.board, quests: out.quests, live, signedIn: false, mine: false, staff: false, flash: null })),
            });
        }
        const questMatch = p.match(/^\/q\/([^/]+)$/);
        if (questMatch) {
            let slug;
            try { slug = decodeURIComponent(questMatch[1]); } catch { return null; }
            const out = await store.questForPage(slug, { subject: null, staff: false });
            if (!out || out.quest.visibility !== 'public') return null;
            const live = await liveOf(out.board?.streamer_subject);
            return page(p, {
                index: true, title: out.quest.title, description: out.quest.brief.slice(0, 160),
                jsonLd: [seo.jsonLd.webPage({ name: out.quest.title, url: `${base()}/q/${out.quest.slug}`, description: out.quest.brief.slice(0, 160), siteUrl: base() })],
                body: raw(views.quest({ q: out.quest, board: out.board, live, signedIn: false, voted: false, mine: false, staff: false, flash: null, problem: null, verifyVotes: config.quests.verifyVotes })),
            });
        }
        const planMatch = p.match(/^\/plans\/([^/]+)$/);
        if (planMatch) {
            let slug;
            try { slug = decodeURIComponent(planMatch[1]); } catch { return null; }
            const out = await store.planForPage(slug, { subject: null, staff: false });
            if (!out || out.plan.visibility !== 'public') return null;
            return page(p, {
                index: true, title: out.plan.title, description: (out.plan.summary || 'A group plan on OpenVibe.Fun').slice(0, 160),
                jsonLd: [seo.jsonLd.webPage({ name: out.plan.title, url: `${base()}/plans/${out.plan.slug}`, description: (out.plan.summary || 'A group plan on OpenVibe.Fun').slice(0, 160), siteUrl: base() })],
                body: raw(views.plan({ p: out.plan, options: out.options, winner: out.winner, today: out.today, signedIn: false, mine: false, staff: false, flash: null, problem: null, myOptionId: out.plan.my_option_id || null, totalVotes: out.plan.total_votes })),
            });
        }
        return null;
    }

    return { renderPublicPage };
}

/**
 * Express error handler for the agent router: a TwinProblem is sent as Markdown with the page's own status (a 200 for an
 * outage answer) and the HTML route's no-store policy, by name (/guide.md), by ?format=markdown and by Accept alike.
 * Anything else goes on.
 */
function sendTwinProblem(err, req, res, next) {
    if (!(err instanceof TwinProblem)) return next(err);
    const agentLayer = require('openvibe-shared/agent-layer');
    const cache = require('openvibe-shared/cache-policy');
    const { html, title, canonical } = err.page;
    res.status(err.status);
    res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    res.set('Vary', 'Cookie, Accept');
    res.set('Content-Type', 'text/markdown; charset=utf-8');
    res.set('Link', `<${canonical.replace(/[<>"\r\n]/g, encodeURIComponent)}>; rel="canonical"`);
    return res.end(req.method === 'HEAD' ? undefined : agentLayer.markdownTwin({ html, title, canonical }));
}

module.exports = { createAgentPages, sendTwinProblem, TwinProblem };
