'use strict';

/**
 * Fun's server-rendered pages. They work without JavaScript: forms are plain POSTs and every link is a real link.
 * Public pages are served `public, max-age=60` with Vary: Cookie; a page drawn for a signed-in person is
 * `private, no-store`. The overlay is the one page that is not the Frame: an OBS browser source, noindex, refreshed
 * by a meta tag so it works with JavaScript off.
 *
 *   /                     the room, featured quests, plans and the guide teaser
 *   /guide                the local guide form and its OSM/Ticketmaster answer
 *   /quests               public IRL quests and the safe idea deck
 *   /quests/new           open a board (a streamer; the Live channel is checked)
 *   /quests/boards/:id    one board, its suggestions and the vote/accept forms
 *   /q/:slug              one quest, its votes/checks, the streamer actions and the report form
 *   /live                 a streamer's boards and quests
 *   /plans, /plans/new    group plans and the form
 *   /plans/:slug          one plan: options, votes, decide and add-to-Today
 *   /developers, 404, /overlay/q/:slug
 */
const express = require('express');
const seo = require('openvibe-shared/seo');
const { asyncRouter } = require('./router');
const { createDiscoveryRoutes, homeJsonLd, DESCRIPTION } = require('./discovery');
const { sameOrigin } = require('./principal');
const { raw } = require('../render/html');
const { send } = require('../render/layout');
const { isStaff } = require('../identity/staff');
const { planEvent } = require('../today');
const { duringOutage } = require('../guide/places');
const ideas = require('../quests/ideas');
const views = require('../views');

const PUBLIC_CACHE = 'public, max-age=60';

// The one Share sheet (openvibe-shared ov-share.js): its stylesheet and script, and the gate that draws itself from
// markup. A page with a Share button needs the shared navbar, which loads the sheet on the first press.
const SHARE_HEAD = `<link rel="stylesheet" href="${require('openvibe-shared/serve').url('ov-share.css')}"><script src="${require('openvibe-shared/serve').url('ov-share.js')}" defer></script>`;

/** The account a person not on a Specific-people item's list sees: the audience, never its title. */
function shareGateHtml(kind, slug, { signedInAs = '', signInUrl = '/auth/login' } = {}) {
    const what = kind === 'plan' ? 'plan' : 'quest';
    return `<div class="fu-wrap fu-page-pad fu-narrow"><div class="fu-empty"><h1>This ${what} is shared with specific people</h1><p class="fu-muted">Sign in with the OpenVibe account it was shared with, or ask its owner for access.</p>
<div data-ov-share-gate data-kind="${kind}" data-id="${slug}" data-signed-in-as="${signedInAs}" data-sign-in-url="${signInUrl}">This is shared with specific people. Sign in with the OpenVibe account it was shared with, or ask its owner for access.</div></div></div>`;
}

function createPageRoutes(ctx) {
    const { config, s, store, upstreams, guide, coins } = ctx;
    const r = asyncRouter();
    r.use(express.urlencoded({ extended: false, limit: '64kb' }));
    const base = () => String(config.baseUrl).replace(/\/+$/, '');
    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, ...o });
    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const staffViewer = (req) => isStaff(req.viewer);
    const signInPrompt = (what, next) => `<div class="notice">${what} <a href="/auth/login?next=${encodeURIComponent(next)}">Sign in with OpenVibe</a>.</div>`;
    const notFromHere = (req, res) => page(req, res, {
        title: 'Not from this site',
        body: raw('<div class="fu-wrap fu-page-pad fu-narrow"><div class="fu-empty"><h1>That came from somewhere else</h1><p class="fu-muted">Use the form on <a href="/">OpenVibe.Fun</a>.</p></div></div>'),
    }, 403);
    const guard = (req, res, next) => {
        if (!signedIn(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl.split('?')[0])}`);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        return next();
    };
    const formValues = (body, fields) => Object.fromEntries(fields.map((f) => [f, body && body[f] != null ? String(body[f]) : '']));

    async function liveOf(subject) {
        if (!subject) return null;
        try { return await upstreams.liveChannel(subject); } catch { return null; }
    }

    // ── Home ─────────────────────────────────────────────────
    r.get('/', async (req, res) => {
        const [counts, featured, planOut] = await Promise.all([store.counts(), store.featuredQuests(6), store.listPlans({ limit: 4 })]);
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, agentLayer: true,
            title: null,
            description: DESCRIPTION,
            jsonLd: homeJsonLd(config),
            body: raw(views.home({ counts, featured, plans: planOut.plans, now: s.now(), base: base(), events: Boolean(config.ticketmaster && config.ticketmaster.enabled), coins: Boolean(config.coins && config.coins.mode === 'on') })),
        });
    });

    // ── The local guide ─────────────────────────────────────
    r.get('/guide', async (req, res) => {
        const values = {
            q: typeof req.query.q === 'string' ? req.query.q : '',
            kind: typeof req.query.kind === 'string' && req.query.kind ? req.query.kind : 'all',
            radius: typeof req.query.radius === 'string' ? req.query.radius : '',
            accessible: req.query.accessible === '1', rainy: req.query.rainy === '1',
            kids: req.query.kids === '1', cheap: req.query.cheap === '1',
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
        return page(req, res, {
            // A failed search, and an answer given during an outage (stale places or place name, or partial), is never kept (null: private, no-store).
            index: true, cache: result && !duringOutage(result) ? PUBLIC_CACHE : null, agentLayer: true,
            title: 'The local guide',
            description: config.ticketmaster && config.ticketmaster.enabled ? 'What\'s fun near me? Places from OpenStreetMap and events from Ticketmaster, with a map, times and links.' : 'What\'s fun near me? Places from OpenStreetMap, with a map and a link for every one.',
            jsonLd: [seo.jsonLd.webPage({ name: 'The local guide', url: `${base()}/guide`, description: config.ticketmaster && config.ticketmaster.enabled ? 'Places from OpenStreetMap and local events from Ticketmaster.' : 'Places from OpenStreetMap, with a map link for each.', siteUrl: base() })],
            body: raw(views.guide({ values, result, error: problem, events: Boolean(config.ticketmaster && config.ticketmaster.enabled) })),
        }, status);
    });

    // ── IRL quests ──────────────────────────────────────────
    r.get('/quests', async (req, res) => {
        const out = await store.listQuests({ limit: 30 });
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, agentLayer: true,
            title: 'IRL quests on Live',
            description: 'Viewers suggest, chat votes, the streamer accepts and a moderator or the chat verifies. Safe, accessible challenges for the real world.',
            jsonLd: [seo.jsonLd.webPage({ name: 'IRL quests on Live', url: `${base()}/quests`, description: 'Safe IRL challenges for streamers and their chat.', siteUrl: base() })],
            body: raw(views.quests({ quests: out.quests, ideas: ideas.IDEAS })),
        });
    });
    r.get('/quests/ideas', (req, res) => res.redirect(303, '/quests#fu-ideas'));

    r.get('/quests/new', (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Open a quest board', body: raw(views.signIn({ title: 'Open a quest board', text: 'A board belongs to the streamer whose Live channel it is.', next: '/quests/new' })) }, 401);
        return page(req, res, {
            index: false, title: 'Open a quest board',
            body: raw(views.questNew({ values: { live_username: req.viewer.username || '' } })),
        });
    });

    r.post('/quests/boards', guard, async (req, res) => {
        const b = req.body || {};
        let channel;
        try { channel = await upstreams.liveChannel(req.viewer.subject, { fresh: true }); } catch (err) {
            return page(req, res, { title: 'Open a quest board', body: raw(views.questNew({ values: formValues(b, ['title', 'city', 'closes_at', 'max_suggestions']), problem: err.message })) }, err.status || 502);
        }
        if (!channel.found) return page(req, res, { title: 'Open a quest board', body: raw(views.questNew({ values: formValues(b, ['title', 'city', 'closes_at', 'max_suggestions']), problem: 'Your account does not have a linked public Live channel.' })) }, 404);
        if (b.chat_username && String(b.chat_username).toLowerCase() !== channel.username.toLowerCase()) return page(req, res, { title: 'Open a quest board', body: raw(views.questNew({ values: formValues(b, ['title', 'city', 'closes_at', 'max_suggestions']), problem: 'The board can only read your own channel chat.' })) }, 409);
        const out = await store.createBoard({
            streamerSubject: req.viewer.subject, title: b.title, liveUsername: channel.username, chatUsername: channel.username, chatSubject: channel.subject,
            city: b.city, accessibleOnly: b.accessible_only === '1', maxSuggestions: b.max_suggestions, closesAt: b.closes_at, timezone: b.timezone,
        });
        if (!out.ok) return page(req, res, { title: 'Open a quest board', body: raw(views.questNew({ values: formValues(b, ['live_username', 'title', 'city', 'closes_at', 'max_suggestions', 'chat_username']), problem: out.message })) }, out.status || 400);
        return res.redirect(303, `/quests/boards/${encodeURIComponent(out.board.id)}`);
    });

    r.get('/quests/boards/:id', async (req, res) => {
        const out = await store.boardPage(String(req.params.id || ''), { subject: signedIn(req) ? req.viewer.subject : null, staff: staffViewer(req) });
        if (!out) return notFound(req, res);
        const mine = Boolean(signedIn(req) && out.board.streamer_subject === req.viewer.subject);
        const live = await liveOf(out.board.streamer_subject);
        return page(req, res, {
            index: false, agentLayer: true, title: out.board.title,
            body: raw(views.board({ board: out.board, quests: out.quests, live, signedIn: Boolean(signedIn(req)), mine, staff: staffViewer(req), flash: req.query.saved === '1' ? 'Saved.' : null })),
        });
    });

    r.post('/quests/boards/:id/suggest', guard, async (req, res) => {
        const b = req.body || {};
        const out = await store.createSuggestion({
            boardId: String(req.params.id || ''), subject: req.viewer.subject,
            title: b.title, brief: b.brief, category: b.category, placeName: b.place_name,
            accessible: b.accessible === '1', source: 'suggestion',
        });
        if (!out.ok) return boardProblem(req, res, { title: 'Suggest a challenge', problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/quests/boards/${encodeURIComponent(out.quest.board_id)}?saved=1`);
    });

    // The board again, with the reason a suggestion or a dealt idea was not added.
    async function boardProblem(req, res, { title, problem, status }) {
        const pageOut = await store.boardPage(String(req.params.id || ''), { subject: req.viewer.subject, staff: staffViewer(req) });
        if (!pageOut) return notFound(req, res);
        return page(req, res, {
            index: false, title,
            body: raw(views.board({ board: pageOut.board, quests: pageOut.quests, live: await liveOf(pageOut.board.streamer_subject), signedIn: true, mine: pageOut.board.streamer_subject === req.viewer.subject, staff: staffViewer(req), problem })),
        }, status);
    }

    r.post('/quests/boards/:id/idea', guard, async (req, res) => {
        const id = String(req.params.id || '');
        const rawBoard = await store.boardById(id);
        if (!rawBoard) return notFound(req, res);
        if (!staffViewer(req) && rawBoard.streamer_subject !== req.viewer.subject) return notFromHere(req, res);
        const outPage = await store.boardPage(id, { subject: req.viewer.subject, staff: staffViewer(req) });
        const remaining = ideas.forBoard({ accessibleOnly: Boolean(rawBoard.accessible_only), excludeTitles: (outPage ? outPage.quests : []).map((q) => q.title) });
        if (!remaining.length) return boardProblem(req, res, { title: 'Deal a safe idea', problem: 'There is no unused safe idea left for this board.', status: 409 });
        const idea = remaining[0];
        const out = await store.createSuggestion({ boardId: id, subject: req.viewer.subject, title: idea.title, brief: idea.brief, category: idea.category, accessible: Boolean(idea.accessible), source: 'idea' });
        if (!out.ok) return boardProblem(req, res, { title: 'Deal a safe idea', problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/quests/boards/${encodeURIComponent(id)}?saved=1`);
    });

    async function renderQuest(req, res, { problem = null, status = 200, flash = null } = {}) {
        const slug = String(req.params.slug || '');
        const out = await store.questForPage(slug, { subject: signedIn(req) ? req.viewer.subject : null, staff: staffViewer(req) });
        if (!out) {
            const audience = ctx.sharing ? await ctx.sharing.audienceOf('quest', slug).catch(() => null) : null;
            if (audience === 'people') {
                return page(req, res, {
                    title: 'A quest shared with specific people', head: SHARE_HEAD,
                    body: raw(shareGateHtml('quest', slug, { signedInAs: signedIn(req) ? (req.viewer.user && req.viewer.user.username) || '' : '', signInUrl: `/auth/login?next=${encodeURIComponent(req.originalUrl)}` })),
                }, 404);
            }
            return notFound(req, res);
        }
        const live = await liveOf(out.board?.streamer_subject);
        return page(req, res, {
            index: out.quest.visibility === 'public', agentLayer: out.quest.visibility === 'public', cache: out.quest.visibility === 'public' ? PUBLIC_CACHE : null, head: SHARE_HEAD,
            title: out.quest.title, viewOpen: views.viewRef('quest', out.quest),
            description: out.quest.brief.slice(0, 160),
            jsonLd: out.quest.visibility === 'public' ? [seo.jsonLd.webPage({ name: out.quest.title, url: `${base()}/q/${out.quest.slug}`, description: out.quest.brief.slice(0, 160), siteUrl: base() })] : [],
            body: raw(views.quest({ q: out.quest, board: out.board, live, signedIn: Boolean(signedIn(req)), voted: out.quest.voted, mine: out.quest.mine, staff: staffViewer(req), flash, problem, verifyVotes: config.quests.verifyVotes })),
        }, status);
    }
    r.get('/q/:slug', (req, res) => renderQuest(req, res, { flash: req.query.reported === '1' ? 'Thank you. Staff will look at the report.' : req.query.verified === '1' ? 'Verified; the badge is paid.' : null }));

    r.post('/q/:slug/vote', guard, async (req, res) => {
        const out = await store.castQuestVote({ slug: String(req.params.slug || ''), subject: req.viewer.subject, via: 'web' });
        if (!out.ok) return renderQuest(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/q/${encodeURIComponent(out.slug)}?voted=1`);
    });

    for (const [suffix, action] of [['accept', 'accept'], ['live', 'live'], ['complete', 'complete']]) {
        r.post(`/q/:slug/${suffix}`, guard, async (req, res) => {
            const slug = String(req.params.slug || '');
            const out = action === 'accept'
                ? await store.acceptQuest({ slug, subject: req.viewer.subject, staff: staffViewer(req) })
                : await store.setQuestStatus({ slug, subject: req.viewer.subject, staff: staffViewer(req), to: action });
            if (!out.ok) return renderQuest(req, res, { problem: out.message, status: out.status || 400 });
            return res.redirect(303, `/q/${encodeURIComponent(slug)}?saved=1`);
        });
    }

    r.post('/q/:slug/verify', guard, async (req, res) => {
        const slug = String(req.params.slug || '');
        const via = req.body && req.body.via === 'moderator' ? 'moderator' : 'chat';
        const out = await store.verifyQuest({ slug, subject: req.viewer.subject, staff: staffViewer(req), via });
        if (!out.ok) return renderQuest(req, res, { problem: out.message, status: out.status || 400 });
        if (out.reward) await coins.settle(out.reward, out.quest);
        return res.redirect(303, `/q/${encodeURIComponent(slug)}?verified=1`);
    });

    r.post('/q/:slug/hide', guard, async (req, res) => {
        if (!staffViewer(req)) return notFromHere(req, res);
        const out = await store.hideQuest({ slug: String(req.params.slug || ''), staff: true });
        if (!out.ok) return renderQuest(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, '/quests');
    });

    r.post('/q/:slug/report', guard, async (req, res) => {
        const found = await store.questForReader(String(req.params.slug || ''), { subject: req.viewer.subject, staff: staffViewer(req) });
        if (!found) return notFound(req, res);
        const { quest } = found;
        const b = req.body || {};
        const out = await store.createReport({ targetKind: 'quest', targetId: quest.id, subject: req.viewer.subject, kind: b.kind || 'safety', reason: b.reason, note: b.note });
        if (!out.ok) return renderQuest(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/q/${encodeURIComponent(quest.slug)}?reported=1`);
    });

    // ── Streamer dashboard ──────────────────────────────────
    r.get('/live', async (req, res) => {
        const subject = signedIn(req) ? req.viewer.subject : null;
        const boards = subject ? await store.boardForSubject(subject) : [];
        const quests = subject ? await store.questsForSubject(subject) : [];
        return page(req, res, {
            index: false, title: 'For streamers',
            body: raw(views.livePage({ boards, quests, signedIn: Boolean(subject) })),
        });
    });

    // ── Group plans ─────────────────────────────────────────
    r.get('/plans', async (req, res) => {
        const out = await store.listPlans({ limit: 30 });
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, agentLayer: true,
            title: 'Group plans',
            description: 'Two or three options, one link, one vote each. The group picks the plan and the winner can go to Today.',
            jsonLd: [seo.jsonLd.webPage({ name: 'Group plans', url: `${base()}/plans`, description: 'Decide a plan together and send the winner to Today.', siteUrl: base() })],
            body: raw(views.plans({ plans: out.plans, now: s.now(), base: base() })),
        });
    });

    r.get('/plans/new', (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Start a plan', body: raw(views.signIn({ title: 'Start a group plan', text: 'A plan belongs to your OpenVibe account; the group can vote with the link.', next: req.originalUrl })) }, 401);
        const place = typeof req.query.place === 'string' ? req.query.place.slice(0, 120) : '';
        const city = typeof req.query.city === 'string' ? req.query.city.slice(0, 120) : '';
        const placeUrl = typeof req.query.url === 'string' && /^https:\/\/openvibe\.tours\/place\/[a-z0-9-]+-plc_[0-9A-HJKMNP-TV-Z]{26}$/.test(req.query.url) ? req.query.url : '';
        return page(req, res, { index: false, title: 'Start a group plan', body: raw(views.planNew({ values: {
            timezone: 'UTC', place, city, place_url: placeUrl,
            title: place ? `Go to ${place} together` : '', option1_title: place ? `Visit ${place}` : '',
            lat: typeof req.query.lat === 'string' ? req.query.lat : '', lon: typeof req.query.lon === 'string' ? req.query.lon : '',
        } })) });
    });

    r.post('/plans', guard, async (req, res) => {
        const b = req.body || {};
        const options = [1, 2, 3].map((i) => ({ title: String(b[`option${i}_title`] || '').trim(), starts_at: b[`option${i}_starts_at`] || null,
            place_name: b.place || null, lat: b.lat || null, lon: b.lon || null })).filter((o) => o.title);
        let chat = null;
        if (b.use_channel_chat === '1' || b.chat_username) {
            try { chat = await upstreams.liveChannel(req.viewer.subject, { fresh: true }); } catch {}
            if (!chat?.found || (b.chat_username && String(b.chat_username).toLowerCase() !== chat.username.toLowerCase())) {
                return page(req, res, { title: 'Start a group plan', body: raw(views.planNew({ values: b, problem: 'Use your own linked Live channel for chat votes, or turn off chat voting.' })) }, 409);
            }
        }
        const out = await store.createPlan({
            ownerSubject: req.viewer.subject, ownerUsername: req.viewer.username,
            title: b.title, summary: b.summary, city: b.city, lat: b.lat, lon: b.lon, timezone: b.timezone, startsAt: b.starts_at, closesAt: b.closes_at,
            visibility: b.visibility, chatUsername: chat?.username, chatSubject: chat?.subject, options,
        });
        if (!out.ok) {
            const values = { ...formValues(b, ['title', 'summary', 'city', 'starts_at', 'closes_at', 'timezone', 'visibility', 'chat_username', 'place', 'place_url', 'lat', 'lon']) };
            for (const i of [1, 2, 3]) { values[`option${i}_title`] = b[`option${i}_title`] || ''; values[`option${i}_starts_at`] = b[`option${i}_starts_at`] || ''; }
            return page(req, res, { title: 'Start a group plan', body: raw(views.planNew({ values, problem: out.message })) }, out.status || 400);
        }
        return res.redirect(303, `/plans/${encodeURIComponent(out.plan.slug)}`);
    });

    async function renderPlan(req, res, { problem = null, status = 200, flash = null } = {}) {
        const slug = String(req.params.slug || '');
        const out = await store.planForPage(slug, { subject: signedIn(req) ? req.viewer.subject : null, staff: staffViewer(req) });
        if (!out) {
            const audience = ctx.sharing ? await ctx.sharing.audienceOf('plan', slug).catch(() => null) : null;
            if (audience === 'people') {
                return page(req, res, {
                    title: 'A plan shared with specific people', head: SHARE_HEAD,
                    body: raw(shareGateHtml('plan', slug, { signedInAs: signedIn(req) ? (req.viewer.user && req.viewer.user.username) || '' : '', signInUrl: `/auth/login?next=${encodeURIComponent(req.originalUrl)}` })),
                }, 404);
            }
            return notFound(req, res);
        }
        return page(req, res, {
            index: out.plan.visibility === 'public', agentLayer: out.plan.visibility === 'public', cache: out.plan.visibility === 'public' ? PUBLIC_CACHE : null, head: SHARE_HEAD,
            title: out.plan.title, viewOpen: views.viewRef('plan', out.plan),
            description: (out.plan.summary || 'A group plan on OpenVibe.Fun').slice(0, 160),
            jsonLd: out.plan.visibility === 'public' ? [seo.jsonLd.webPage({ name: out.plan.title, url: `${base()}/plans/${out.plan.slug}`, description: (out.plan.summary || 'A group plan on OpenVibe.Fun').slice(0, 160), siteUrl: base() })] : [],
            body: raw(views.plan({ p: out.plan, options: out.options, winner: out.winner, today: out.today, signedIn: Boolean(signedIn(req)), mine: out.isOwner, staff: staffViewer(req), flash, problem, myOptionId: out.plan.my_option_id, totalVotes: out.plan.total_votes, now: s.now(), base: base() })),
        }, status);
    }
    r.get('/plans/:slug', (req, res) => renderPlan(req, res, { flash: req.query.reported === '1' ? 'Thank you. Staff will look at the report.' : req.query.decided === '1' ? 'The winner is chosen.' : null }));

    r.post('/plans/:slug/options', guard, async (req, res) => {
        const b = req.body || {};
        const out = await store.addPlanOption({
            slug: String(req.params.slug || ''), subject: req.viewer.subject, staff: staffViewer(req),
            title: b.title, placeName: b.place_name, accessible: b.accessible === '1',
        });
        if (!out.ok) return renderPlan(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/plans/${encodeURIComponent(String(req.params.slug || ''))}`);
    });

    r.post('/plans/:slug/vote', guard, async (req, res) => {
        const b = req.body || {};
        const out = await store.castPlanVote({ slug: String(req.params.slug || ''), subject: req.viewer.subject, optionId: b.option_id || null, position: b.position || null, via: 'web' });
        if (!out.ok) return renderPlan(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/plans/${encodeURIComponent(String(req.params.slug || ''))}?voted=1`);
    });

    r.post('/plans/:slug/decide', guard, async (req, res) => {
        const out = await store.decidePlan({ slug: String(req.params.slug || ''), subject: req.viewer.subject, staff: staffViewer(req) });
        if (!out.ok) return renderPlan(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/plans/${encodeURIComponent(String(req.params.slug || ''))}?decided=1`);
    });

    r.post('/plans/:slug/today', guard, async (req, res) => {
        const out = await store.planForToday(String(req.params.slug || ''), { subject: req.viewer.subject, staff: staffViewer(req) });
        if (!out) return notFound(req, res);
        if (out.error === 'not_decided') return renderPlan(req, res, { problem: 'Decide the plan before adding it to Today.', status: 409 });
        if (out.error === 'audience_unknown') return renderPlan(req, res, { problem: 'Who can see this plan could not be checked just now, so nothing was sent to OpenVibe.Today. Try again in a moment.', status: 503 });
        if (out.error === 'not_public') return renderPlan(req, res, { problem: 'Only a public plan can go on OpenVibe.Today: a Today event is seen by others. Use Remind me for a reminder only you get.', status: 409 });
        if (!out.winner) return renderPlan(req, res, { problem: 'This plan has no chosen option.', status: 409 });
        if (new Date(out.plan.starts_at).getTime() < Date.now() + 5 * 60_000) return renderPlan(req, res, { problem: 'The plan starts too soon to add it to Today.', status: 409 });
        if (!req.viewer.token) return renderPlan(req, res, { problem: 'Sign in again to add the plan to Today.', status: 401 });
        try {
            const created = await upstreams.todayCreate({ token: req.viewer.token, body: planEvent(config, out.plan, out.winner, { audience: out.audience }), idempotencyKey: `fun-plan-${out.plan.id}` });
            return res.redirect(303, created.url);
        } catch (err) {
            return renderPlan(req, res, { problem: err.message || 'OpenVibe.Today did not answer.', status: err.status || 502 });
        }
    });

    r.post('/plans/:slug/hide', guard, async (req, res) => {
        const out = await store.hidePlan({ slug: String(req.params.slug || ''), staff: staffViewer(req), subject: req.viewer.subject });
        if (out.status === 403) return notFromHere(req, res);
        if (!out.ok) return renderPlan(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, '/plans');
    });

    r.post('/plans/:slug/report', guard, async (req, res) => {
        const plan = await store.planForReader(String(req.params.slug || ''), { subject: req.viewer.subject, staff: staffViewer(req) });
        if (!plan) return notFound(req, res);
        const b = req.body || {};
        const out = await store.createReport({ targetKind: 'plan', targetId: plan.id, subject: req.viewer.subject, kind: b.kind || 'safety', reason: b.reason, note: b.note });
        if (!out.ok) return renderPlan(req, res, { problem: out.message, status: out.status || 400 });
        return res.redirect(303, `/plans/${encodeURIComponent(plan.slug)}?reported=1`);
    });

    // ── OBS overlay, no Frame, no script, meta refresh only ──
    r.get('/overlay/q/:slug', async (req, res) => {
        const out = await store.questForPage(String(req.params.slug || ''), {});
        if (!out || out.quest.visibility !== 'public') { res.status(404).type('text/plain').send('No such public quest.'); return; }
        res.set('Cache-Control', 'no-store');
        res.set('X-Robots-Tag', 'noindex, nofollow');
        const live = await liveOf(out.board?.streamer_subject);
        return res.type('html').send(views.overlay({ q: out.quest, votes: out.quest.votes, live }));
    });

    // ── Developers, discovery, 404 ──────────────────────────
    r.get('/developers', (req, res) => page(req, res, {
        index: true, cache: PUBLIC_CACHE, agentLayer: true,
        title: 'The OpenVibe.Fun API',
        description: 'The JSON API, the Search documents, the public sources and the safety rules.',
        jsonLd: [seo.jsonLd.webPage({ name: 'The OpenVibe.Fun API', url: `${base()}/developers`, description: 'The JSON API, the Search documents and the public sources.', siteUrl: base() })],
        body: raw(views.developers()),
    }));

    r.use(createDiscoveryRoutes(ctx));

    function notFound(req, res) {
        return page(req, res, { title: 'Not found', body: raw(views.notFound()) }, 404);
    }

    return r;
}

module.exports = { createPageRoutes };
