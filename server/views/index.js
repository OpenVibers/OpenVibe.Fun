'use strict';

/**
 * The Fun room's pages (plan 2026-10-28 §5.10). Server-rendered and whole without JavaScript: every action is a
 * plain form or link. public/css/fun.css and public/js/fun.js are one-comment placeholders the main session
 * designs; the guide, the quest flow, the vote and the plan all work without them.
 *
 *   home({ counts, featured, plans })          the room, featured quests, plans and a guide teaser
 *   guide({ values, result, error })           the local guide form and its OSM/Ticketmaster answer
 *   quests({ quests, ideas })                  public IRL quests and the safe idea deck
 *   board({ board, quests, live, ... })        one streamer's suggestion board (share link)
 *   quest({ q, board, live, ... })             one quest, its votes/checks and the streamer's actions
 *   live({ boards, quests })                   the streamer's dashboard
 *   plans({ plans })                           public group plans
 *   plan({ p, options, winner, ... })          one plan, its options and votes
 *   planNew({ values })                        start a group plan
 *   developers(), signIn(), notFound(), overlay()
 * Each returns HTML for the page body; server/http/pages.js sends it through the layout. Ids and classes are stable
 * and start with `fu-`.
 */
const { esc } = require('../render/html');
const sc = require('openvibe-shared/showcase');
const { remindLink } = require('./remind');
const { PUBLIC_QUEST_STATUSES } = require('../store');

const STATUS_LABEL = { suggested: 'Suggested', accepted: 'Accepted', live: 'Live now', completed: 'Completed', verified: 'Verified', rejected: 'Not chosen', hidden: 'Hidden', voting: 'Voting', decided: 'Decided', cancelled: 'Cancelled' };
const CATEGORY_LABEL = { near_me: 'Near me', outside: 'Outside', brainy: 'Brainy', silly: 'Silly', chill: 'Chill' };
const KIND_LABEL = { all: 'Anything', outside: 'Outside', inside: 'Inside (rainy day)', arts: 'Arts', food: 'Food & drink' };

const statusBadge = (s) => `<span class="fu-status fu-status-${esc(s)}">${esc(STATUS_LABEL[s] || s)}</span>`;
const categoryLabel = (c) => esc(CATEGORY_LABEL[c] || c || 'Near me');
const day = (iso) => (iso ? esc(String(iso).slice(0, 10)) : '—');
const when = (iso) => (iso ? esc(String(iso).replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC')) : '—');
const fetched = (iso) => (iso ? `<time datetime="${esc(iso)}">${when(iso)}</time>` : 'at an unknown time');
const pct = (n, total) => (total ? Math.round((Number(n) / Number(total)) * 100) : 0);
const safeHttp = (v) => (typeof v === 'string' && /^https?:\/\//i.test(v) ? v : null);

/**
 * Views (the owner, 12-25: "add the views feature to everything else"): the one name OpenVibe.Media counts a quest or
 * a plan by, the owner/type/id of its Search document (server/search.js), so another site showing it names the same
 * item. '' for anything not public: an unlisted, private, hidden, rejected or cancelled one is counted for nobody and
 * shows no number. The shared kit (ov-views.js, loaded by the navbar) does the counting and draws the eye and number.
 */
function viewRef(kind, item) {
    if (!item || item.visibility !== 'public' || !item.id) return '';
    if (kind === 'quest') return PUBLIC_QUEST_STATUSES.includes(item.status) ? `fun:quest:${item.id}` : '';
    if (kind === 'plan') return item.status === 'voting' || item.status === 'decided' ? `fun:plan:${item.id}` : '';
    return '';
}
/** A card's ref; its impression counts once it is on screen for a second. */
const viewAttr = (ref) => (ref ? ` data-ov-view="${esc(ref)}"` : '');
/** The place the eye and the number go: inside a card it is the card's; with `own` it names the item itself (a page). */
const viewCount = (ref, own = false) => (ref ? `<span class="fu-views" data-ov-view-count${own ? `="${esc(ref)}"` : ''}></span>` : '');

function empty(text, href = '/guide', label = 'Open the guide') {
    return `<div class="fu-empty"><p>${esc(text)}</p><a class="fu-btn fu-btn-quiet" href="${esc(href)}">${esc(label)}</a></div>`;
}

function questCard(q) {
    const ref = viewRef('quest', q);
    return `<li class="fu-quest-card" data-quest="${esc(q.slug)}"${viewAttr(ref)}>
<a class="fu-quest-link" href="/q/${esc(q.slug)}">
<span class="fu-quest-title">${esc(q.title)}</span>
<span class="fu-quest-meta">${statusBadge(q.status)} · ${categoryLabel(q.category)}${q.accessible ? ' · <span class="fu-accessible">Accessible</span>' : ''}</span>
<span class="fu-quest-facts">${q.votes == null ? '' : `<strong class="fu-votes">${Number(q.votes)}</strong> ${Number(q.votes) === 1 ? 'vote' : 'votes'} · `}${q.streamer_username ? `@${esc(q.streamer_username)} on Live` : ''}${q.city ? ` · ${esc(q.city)}` : ''}${viewCount(ref)}</span>
</a></li>`;
}

function planCard(p, { now = Date.now(), base = '' } = {}) {
    // "Remind me" for the moment the plan starts (plan L48 R3): a quiet link in the card's own line, only when the
    // start is still ahead.
    const remind = remindLink(p, { now, url: base ? `${base}/plans/${encodeURIComponent(p.slug)}` : '' });
    const ref = viewRef('plan', p);
    return `<li class="fu-plan-card" data-plan="${esc(p.slug)}"${viewAttr(ref)}>
<a class="fu-plan-link" href="/plans/${esc(p.slug)}">
<span class="fu-plan-title">${esc(p.title)}</span>
</a>
<span class="fu-plan-meta">${statusBadge(p.status)} · ${when(p.starts_at)}${p.city ? ` · ${esc(p.city)}` : ''}${viewCount(ref)}${remind ? ` · ${remind}` : ''}</span>
</li>`;
}

/** The home's picture: a small city block with idea pins and a quest card flipping up. */
/** The board scene: the first real public quest and its real votes and streamer, or an honest empty board. */
function homeBoard(q) {
    if (!q) return `<div class="fu-demo-board"><span class="fu-status fu-status-suggested">No public quest yet</span><b>Open a board on Live</b><small>Chat suggests the first one and the streamer accepts it.</small><a href="/live">Open a board</a></div>`;
    const meta = [q.votes == null ? '' : `${Number(q.votes)} ${Number(q.votes) === 1 ? 'vote' : 'votes'}`, q.streamer_username ? `@${esc(q.streamer_username)} on Live` : ''].filter(Boolean).join(' · ');
    return `<div class="fu-demo-board"><span class="fu-status fu-status-${esc(q.status)}">${esc(STATUS_LABEL[q.status] || q.status)}</span><b>${esc(q.title)}</b>${meta ? `<small>${esc(meta)}</small>` : ''}<a href="/q/${esc(q.slug)}">Open the quest</a></div>`;
}

/** The plan scene: the first real public plan and its real time and place, or the way to start the first one. */
function homePlan(p) {
    if (!p) return `<div class="fu-demo-plan"><span class="fu-status fu-status-voting">No plan yet</span><b>Start one for your group</b><small>Send the link and the vote picks the plan.</small><a href="/plans/new">Start a plan</a></div>`;
    return `<div class="fu-demo-plan"><span class="fu-pin fu-pin-static">${esc(p.city || 'a place')}</span><span class="fu-arrow" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span><span class="fu-status fu-status-${esc(p.status)}">${esc(STATUS_LABEL[p.status] || p.status)}</span><b>${esc(p.title)}</b><small>${esc(when(p.starts_at))}</small><a href="/plans/${esc(p.slug)}">Open the plan</a></div>`;
}

function cityMotif(quest = null) {
    return `<div class="fu-map-motif" aria-hidden="true">
<svg class="fu-map-lines" viewBox="0 0 420 280" preserveAspectRatio="none"><path d="M0 70 L420 96"/><path d="M0 180 L420 150"/><path d="M70 0 L110 280"/><path d="M250 0 L225 280"/><path d="M340 0 L370 280"/></svg>
<span class="fu-pin fu-pin-1">a bar</span><span class="fu-pin fu-pin-2">a mural</span><span class="fu-pin fu-pin-3">a bench</span><span class="fu-pin fu-pin-4">a gig</span>
<span class="fu-flip-card"><small>IRL quest</small><b>${esc(quest && quest.title ? quest.title : 'An IRL quest')}</b><span>chat is voting</span></span>
</div>`;
}

function home({ counts = {}, featured = [], plans = [], now = Date.now(), base = '', events = false, coins = false } = {}) {
    // Real things first (owner, 10-31: empty sections made the rooms look unfinished). The local guide always has
    // something; quests and plans lead once there are some, and until then share one short "be the first" row below.
    const guide = `<section class="fu-section" id="fu-guide-teaser" aria-labelledby="fu-guide-teaser-h">
<div class="fu-head-row"><h2 id="fu-guide-teaser-h">What's fun near me?</h2><a class="fu-more" href="/guide">The local guide</a></div>
<p class="fu-lede">A city, a rainy afternoon or a cheap date: places from OpenStreetMap${events ? ', local events from Ticketmaster' : ''} and a map link for every answer. No model call, no paid provider.</p>
</section>`;
    const questsSec = featured.length ? `<section class="fu-section" id="fu-featured" aria-labelledby="fu-featured-h">
<div class="fu-head-row"><h2 id="fu-featured-h">IRL quests on Live</h2><a class="fu-more" href="/quests">All quests</a></div>
<ol class="fu-quests">${featured.slice(0, 6).map(questCard).join('')}</ol>
</section>` : '';
    const plansSec = plans.length ? `<section class="fu-section" id="fu-plans" aria-labelledby="fu-plans-h">
<div class="fu-head-row"><h2 id="fu-plans-h">Plans, decided together</h2><a class="fu-more" href="/plans">All plans</a></div>
<ol class="fu-plans">${plans.slice(0, 4).map((p) => planCard(p, { now, base })).join('')}</ol>
</section>` : '';
    const first = [
        !featured.length ? `<li><b>IRL quests on Live</b><span>A streamer opens a board and chat suggests the first one.</span><a href="/live">Open a board</a></li>` : '',
        !plans.length ? `<li><b>Plans, decided together</b><span>Start one and send the link to the group; the vote picks.</span><a href="/plans/new">Start a plan</a></li>` : '',
    ].filter(Boolean).join('');
    const beFirst = first ? `<section class="fu-section fu-first" aria-labelledby="fu-first-h"><h2 id="fu-first-h">Be the first</h2><ul class="fu-first-list">${first}</ul></section>` : '';
    const live = `${questsSec}${plansSec}${guide}${beFirst}`;
    const room = sc.room({
        room: 'fun',
        hero: {
            title: 'Something to do, alone, together, or live',
            lede: 'IRL quests for streamers and their chat, a local guide from OpenStreetMap, and group plans the vote decides. Each one has a map, a time and a link.',
            start: { href: '/guide', label: 'Find something near me' },
            chips: [{ label: 'IRL quests', href: '/quests' }, { label: 'Group plans', href: '/plans' }, { label: 'For streamers', href: '/live' }],
            proof: Number(counts.quests) || Number(counts.plans) ? [
                ...(Number(counts.quests) ? [{ value: Number(counts.quests), label: Number(counts.quests) === 1 ? 'public quest' : 'public quests' }] : []),
                ...(Number(counts.plans) ? [{ value: Number(counts.plans), label: Number(counts.plans) === 1 ? 'plan' : 'plans' }] : []),
            ] : [],
            motif: cityMotif(featured[0]),
        },
        scenes: [
            { title: 'Chat suggests, you accept', text: 'A streamer opens a board for one session. Viewers suggest safe IRL challenges, chat votes with !quest vote, and the streamer accepts the one to do on stream.',
                html: homeBoard(featured[0]),
                action: { href: '/live', label: 'Open a board' } },
            { title: 'A place becomes a plan', text: 'The guide shows what is open, what is free and what is step-free. One press turns a place into a group plan; the group votes and the winner goes to Today.',
                html: homePlan(plans[0]),
                action: { href: '/guide', label: 'Ask the guide' } },
            { title: coins ? 'Verified, then paid' : 'Verified, then awarded', text: `After the stream the quest is completed, verified by a moderator or enough chat checks, and the badge is awarded${coins ? ' with OpenCoins: loyalty points, never money' : ''}.`,
                html: `<div class="fu-demo-verified"><span class="fu-status fu-status-verified">Verified</span><span class="fu-badge">IRL quest badge</span></div>`,
                action: { href: '/quests', label: 'See the quests' } },
        ],
        faq: { items: [
            ['Is this a social network?', 'No. Fun never posts to Chat or Live. It reads their public pages, and the only write to another service is a plan added to your own Today with your own Network token.'],
            ['Where does the guide get its places?', 'OpenStreetMap. The place you type is looked up once through its Nominatim service; what is around it comes from our own copy of the map, made new every month. Every answer credits OpenStreetMap (ODbL). The guide is deterministic: no model call and no paid provider.'],
            ['Can a quest be dangerous?', 'No. Every suggestion is checked against a small dangerous/illegal/trespassing/harassment filter before it is stored, the streamer sets the limits, and any public quest can be reported to staff.'],
            ['What do you get for completing one?', coins ? 'A free local badge, always, and OpenCoins: loyalty points, never money, with a daily cap per person.' : 'A free local badge. Nothing here is money.'],
        ] },
    });
    const at = room.indexOf('<section class="sc-room-scenes"');
    return `<div class="fu-wrap fu-home" id="fu-home">${at < 0 ? room : room.slice(0, at) + live + room.slice(at)}</div>`;
}

/** A small, tile-free map: the answer's pins on a grid, linked to the real map. No third-party tile requests. */
function miniMap(places, label = 'Map of the results') {
    const pts = (places || []).filter((p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon))).slice(0, 12);
    if (!pts.length) return '';
    const lats = pts.map((p) => Number(p.lat)); const lons = pts.map((p) => Number(p.lon));
    const minLat = Math.min(...lats); const maxLat = Math.max(...lats); const minLon = Math.min(...lons); const maxLon = Math.max(...lons);
    const x = (lon) => 20 + ((lon - minLon) / (maxLon - minLon || 1)) * 360;
    const y = (lat) => 20 + ((maxLat - lat) / (maxLat - minLat || 1)) * 140;
    return `<figure class="fu-map" id="fu-map"><svg viewBox="0 0 400 180" role="img" aria-label="${esc(label)}">
<rect x="0" y="0" width="400" height="180" rx="16" class="fu-map-bg"/>
<path d="M0 60 H400 M0 128 H400 M96 0 V180 M232 0 V180 M318 0 V180" class="fu-map-grid"/>
${pts.map((p, i) => `<g class="fu-map-pin"><circle cx="${x(Number(p.lon)).toFixed(1)}" cy="${y(Number(p.lat)).toFixed(1)}" r="7"/><text x="${x(Number(p.lon)).toFixed(1)}" y="${(y(Number(p.lat)) - 12).toFixed(1)}" text-anchor="middle">${i + 1}</text></g>`).join('')}
</svg><figcaption>${pts.length} ${pts.length === 1 ? 'pin' : 'pins'}, nearest first. <a href="https://www.openstreetmap.org/copyright" rel="noopener">© OpenStreetMap contributors</a> · <a href="${esc(pts[0].map_url || `https://www.openstreetmap.org/?mlat=${pts[0].lat}&mlon=${pts[0].lon}`)}" rel="noopener">Open the map</a></figcaption></figure>`;
}

function placeCard(p, i) {
    return `<li class="fu-place" data-place="${esc(p.id)}">
<div class="fu-place-body"><h3>${i + 1}. ${esc(p.name)}</h3>
<p class="fu-place-type">${esc(p.type_label || p.type)}${p.wheelchair === true ? ' · <span class="fu-accessible">Step-free</span>' : p.wheelchair === false ? ' · not step-free' : ''}${p.fee === false ? ' · free' : p.fee === true ? ' · has a fee' : ''}</p>
${p.address ? `<p class="fu-place-addr">${esc(p.address)}</p>` : ''}
<p class="fu-place-facts">${esc(String(p.distance_km))} km away${p.opening_hours ? ` · <span class="fu-hours">${esc(p.opening_hours)}</span>` : ''}</p>
<div class="fu-place-links">${p.website ? `<a href="${esc(safeHttp(p.website))}" rel="nofollow noopener">Website</a> · ` : ''}<a href="${esc(p.osm_url)}" rel="nofollow noopener">OpenStreetMap</a> · <a href="/plans/new?title=${encodeURIComponent(p.name)}&city=${encodeURIComponent(p.address || '')}&place=${encodeURIComponent(p.name)}&lat=${encodeURIComponent(p.lat)}&lon=${encodeURIComponent(p.lon)}">Make it a plan</a></div></div></li>`;
}

function eventCard(e) {
    return `<li class="fu-event" data-event="${esc(e.id)}">
<div class="fu-event-body"><h3>${esc(e.name)}</h3>
<p class="fu-event-meta">${when(e.starts_at)}${e.venue ? ` · ${esc(e.venue)}` : ''}${e.city ? ` · ${esc(e.city)}` : ''}</p>
${e.segment || e.genre ? `<p class="fu-event-type">${esc([e.segment, e.genre].filter(Boolean).join(' · '))}</p>` : ''}
<div class="fu-event-links">${e.url ? `<a href="${esc(safeHttp(e.url))}" rel="nofollow noopener">Tickets and details</a> · ` : ''}${e.map_url ? `<a href="${esc(e.map_url)}" rel="nofollow noopener">Map</a>` : ''}</div></div></li>`;
}

function guide({ values = {}, result = null, error = null, events = false } = {}) {
    const v = { q: '', kind: 'all', radius: '', accessible: false, rainy: false, kids: false, cheap: false, ...values };
    return `<div class="fu-wrap fu-guide-page" id="fu-guide">
<header class="fu-page-h"><p class="fu-kicker">The local guide</p><h1>What's fun near me?</h1>
<p class="fu-lede">A town, a rainy afternoon, a cheap date or a playground. The guide searches nearby OpenStreetMap places${events ? ' and Ticketmaster events' : ''}, with a map link for every answer.</p></header>
<form id="fu-guide-form" class="fu-form fu-card" method="get" action="/guide">
<label class="fu-field"><span>Where?</span><input name="q" type="text" maxlength="200" value="${esc(v.q)}" placeholder="Portland, Oregon" required></label>
<label class="fu-field"><span>What kind?</span><select name="kind">${Object.entries(KIND_LABEL).map(([k, l]) => `<option value="${esc(k)}"${v.kind === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
<label class="fu-field"><span>How far? (km)</span><input name="radius" type="number" min="1" max="50" step="1" value="${esc(v.radius)}" placeholder="5"></label>
<div class="fu-checks" role="group" aria-labelledby="fu-narrow"><span class="fu-checks-label" id="fu-narrow">Narrow it down</span><label><input type="checkbox" name="accessible" value="1"${v.accessible ? ' checked' : ''}> Step-free only</label><label><input type="checkbox" name="rainy" value="1"${v.rainy ? ' checked' : ''}> Rainy day (inside)</label><label><input type="checkbox" name="kids" value="1"${v.kids ? ' checked' : ''}> With kids</label><label><input type="checkbox" name="cheap" value="1"${v.cheap ? ' checked' : ''}> Free only</label></div>
<div class="fu-actions"><button class="fu-btn" type="submit">Find something</button></div>
<p class="fu-fine">Places © OpenStreetMap contributors, ODbL. Cached for seven days; one request a second to each OSM host.</p>
</form>
${error ? `<p class="fu-note is-bad" role="alert">${esc(error)}</p>` : ''}
${result ? `<section class="fu-section" id="fu-guide-results" aria-labelledby="fu-guide-results-h">
<div class="fu-head-row"><h2 id="fu-guide-results-h">${esc(result.location.display_name || result.location.name || 'Near you')}</h2><span class="fu-count">${result.results.length} ${result.results.length === 1 ? 'place' : 'places'}</span></div>
${result.location_stale ? `<p class="fu-note" role="status" id="fu-guide-location-stale">OpenStreetMap's place search is not answering just now, so where “${esc(result.location.name || '')}” is comes from the last answer we saved, from ${fetched(result.location.geocoded_at)}.</p>` : ''}
${result.stale ? `<p class="fu-note" role="status" id="fu-guide-stale">OpenStreetMap is not answering just now, so these places are the last answer we saved, from ${fetched(result.fetched_at)}. Some may have changed.</p>` : ''}
${result.partial ? `<p class="fu-note" role="status" id="fu-guide-partial">OpenStreetMap is not answering just now, so these places come from OpenVibe's own copy, which does not keep every kind you asked for. Some places may be missing.</p>` : ''}
${miniMap(result.results)}
${result.results.length ? `<ol class="fu-places" id="fu-guide-places">${result.results.map(placeCard).join('')}</ol>` : empty('Nothing matched those filters in this radius. Try a wider radius or another kind.', '/guide', 'Change the filters')}
${result.events_configured ? `<section class="fu-events-sec" id="fu-guide-events" aria-labelledby="fu-guide-events-h"><h2 id="fu-guide-events-h">Events</h2>
${result.events.length ? `<ol class="fu-events">${result.events.map(eventCard).join('')}</ol>` : '<p class="fu-muted">No events in this radius in the next 30 days.</p>'}
${result.events_error ? `<p class="fu-fine">Event source unavailable just now: ${esc(result.events_error)}</p>` : ''}
</section>` : ''}
<p class="fu-fine" id="fu-guide-source">Places within ${esc(String(Number(result.radius_km) || ''))} km from OpenStreetMap, fetched ${fetched(result.fetched_at)}. © OpenStreetMap contributors · ODbL 1.0. ${result.events_configured ? 'Event data from Ticketmaster Discovery.' : ''}</p>
</section>` : ''}
</div>`;
}

function quests({ quests = [], ideas: ideaList = [] } = {}) {
    return `<div class="fu-wrap" id="fu-quests">
<header class="fu-page-h"><p class="fu-kicker">IRL quests on Live</p><h1>Challenges for the real world</h1>
<p class="fu-lede">Viewers suggest a safe challenge, chat votes with <code>!quest vote &lt;slug&gt;</code>, and the streamer accepts one on stream. Completion is checked by chat or a moderator, then the badge is paid. No challenge may be dangerous, illegal, trespassing or harassment.</p>
<div class="fu-actions"><a class="fu-btn" href="/live">Open a board on Live</a><a class="fu-btn fu-btn-quiet" href="/guide">Find a place first</a></div></header>
${quests.length ? `<ol class="fu-quests" id="fu-public-quests">${quests.map(questCard).join('')}</ol>` : empty('No IRL quest is public yet. The first one starts when a streamer opens a board.', '/live', 'Open a board')}
<section class="fu-section" id="fu-ideas" aria-labelledby="fu-ideas-h"><div class="fu-head-row"><h2 id="fu-ideas-h">The safe idea deck</h2><span class="fu-count">curated, not model output</span></div>
<ol class="fu-ideas">${ideaList.map((i) => `<li class="fu-idea"><b>${esc(i.title)}</b><span>${esc(i.brief)}</span><small>${categoryLabel(i.category)}${i.accessible ? ' · accessible' : ''}</small></li>`).join('')}</ol></section>
<section class="fu-section" id="fu-quest-safety" aria-labelledby="fu-quest-safety-h"><h2 id="fu-quest-safety-h">The rules</h2>
<ul class="fu-list"><li>No dangerous, illegal, trespassing or harassment challenges. The filter refuses them before they are stored.</li><li>The streamer sets the board's limits, including accessible-only when that is the promise.</li><li>A completed quest needs a chat quorum or a Network moderator before it is verified.</li><li>Anyone can report a public quest; staff can hide it.</li></ul></section>
</div>`;
}

function questNew({ values = {}, problem = null } = {}) {
    const v = values;
    return `<div class="fu-wrap fu-narrow" id="fu-quest-new">
<header class="fu-page-h"><p class="fu-kicker">For streamers</p><h1>Open a quest board</h1>
<p class="fu-lede">One board for one session. Your signed-in Network username must match the Live channel; Fun checks the public Live channel before it writes anything.</p></header>
${problem ? `<p class="fu-note is-bad" role="alert">${esc(problem)}</p>` : ''}
<form id="fu-board-form" class="fu-form fu-card" method="post" action="/quests/boards">
<p class="fu-fine">This board uses the Live channel linked to your OpenVibe account.</p>
<label class="fu-field"><span>Board title</span><input name="title" type="text" maxlength="120" value="${esc(v.title || '')}" required placeholder="Saturday IRL quests"></label>
<label class="fu-field"><span>City (optional)</span><input name="city" type="text" maxlength="120" value="${esc(v.city || '')}" placeholder="Portland, Oregon"></label>
<label class="fu-field"><span>Closes (optional, four hours from now if empty)</span><input name="closes_at" type="datetime-local" value="${esc(v.closes_at || '')}"></label>
<input type="hidden" name="timezone" value="${esc(v.timezone || 'UTC')}" data-auto>
<label class="fu-field"><span>Most suggestions</span><input name="max_suggestions" type="number" min="1" max="100" value="${esc(v.max_suggestions || 30)}"></label>
<label class="fu-check"><input type="checkbox" name="accessible_only" value="1"${v.accessible_only ? ' checked' : ''}> Only accessible activities</label>

<div class="fu-actions"><button class="fu-btn" type="submit">Open the board</button></div>
<script>(function(){try{var z=Intl.DateTimeFormat().resolvedOptions().timeZone;document.querySelectorAll('input[name=timezone][data-auto]').forEach(function(i){if(z&&(!i.value||i.value==='UTC'))i.value=z;});}catch(e){}})();</script>
<p class="fu-fine">The board itself is unlisted; only the quest you accept becomes public.</p>
</form></div>`;
}

function board({ board: b, quests: list = [], live = null, signedIn = false, mine = false, staff = false, flash = null, problem = null } = {}) {
    // A board can outlive its handle. The saved name alone never proves who owns a Live response.
    const owner = b.streamer_subject && live?.found && live.subject === b.streamer_subject ? live : null;
    const byline = owner?.display_name?.trim() || owner?.username;
    const watchUrl = b.streamer_subject ? `https://openvibe.live/u/${encodeURIComponent(b.streamer_subject)}` : 'https://openvibe.live/';
    return `<div class="fu-wrap" id="fu-board" data-board="${esc(b.id)}">
<header class="fu-page-h"><p class="fu-kicker">Quest board ${mine || staff ? '· yours' : ''}</p><h1>${esc(b.title)}</h1>
<p class="fu-lede">${byline ? `${esc(byline)} on OpenVibe.Live` : 'OpenVibe.Live'}${b.city ? ` · ${esc(b.city)}` : ''} · ${b.accessible_only ? 'accessible activities only · ' : ''}closes ${when(b.closes_at)}. ${owner?.live ? '<strong>Live now.</strong>' : ''}</p>
<div class="fu-actions"><a class="fu-btn" href="${esc(watchUrl)}" rel="noopener">Watch${owner?.username ? ` @${esc(byline)}` : ' on Live'}</a>${mine || staff ? `<a class="fu-btn fu-btn-quiet" href="/live">Your boards</a>` : ''}</div></header>
${flash ? `<p class="fu-note" role="status">${esc(flash)}</p>` : ''}
${problem ? `<p class="fu-note is-bad" role="alert">${esc(problem)}</p>` : ''}
${b.status === 'open' && signedIn ? `<section class="fu-section" id="fu-suggest" aria-labelledby="fu-suggest-h"><h2 id="fu-suggest-h">Suggest a challenge</h2>
<form id="fu-suggest-form" class="fu-form fu-card" method="post" action="/quests/boards/${esc(b.id)}/suggest">
<label class="fu-field"><span>The challenge</span><input name="title" type="text" maxlength="120" required placeholder="A walk to the market"></label>
<label class="fu-field"><span>How it works (optional)</span><textarea name="brief" rows="2" maxlength="600"></textarea></label>
<label class="fu-field"><span>Kind</span><select name="category">${Object.entries(CATEGORY_LABEL).map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('')}</select></label>
<label class="fu-field"><span>A place (optional)</span><input name="place_name" type="text" maxlength="200"></label>
<label class="fu-check"><input type="checkbox" name="accessible" value="1"> This is accessible</label>
<div class="fu-actions"><button class="fu-btn" type="submit">Suggest it</button></div>
<p class="fu-fine">Checked against the safety filter before it is stored. No dangerous, illegal, trespassing or harassment challenges.</p>
</form></section>` : ''}
${mine || staff ? `<section class="fu-section" id="fu-deal"><form method="post" action="/quests/boards/${esc(b.id)}/idea" class="fu-inline"><button class="fu-btn fu-btn-quiet" type="submit">Deal a safe idea</button><span class="fu-fine">from the curated deck; no AI call</span></form></section>` : ''}
<section class="fu-section" id="fu-board-quests" aria-labelledby="fu-board-quests-h"><div class="fu-head-row"><h2 id="fu-board-quests-h">Suggestions</h2><span class="fu-count">${list.length} of ${b.max_suggestions}</span></div>
${list.length ? `<ol class="fu-quests">${list.map((q) => `<li class="fu-quest-card${q.status === 'accepted' ? ' is-accepted' : ''}" data-quest="${esc(q.slug)}"${viewAttr(viewRef('quest', q))}>
<div class="fu-quest-body"><a class="fu-quest-title" href="/q/${esc(q.slug)}">${esc(q.title)}</a>
<span class="fu-quest-meta">${statusBadge(q.status)} · ${categoryLabel(q.category)} · <strong>${Number(q.votes) || 0}</strong> ${Number(q.votes) === 1 ? 'vote' : 'votes'}${q.accessible ? ' · accessible' : ''}${viewCount(viewRef('quest', q))}</span>
${q.status === 'accepted' ? '<p class="fu-fine">This is the quest. It is public and on the Search feed.</p>' : ''}</div>
${signedIn && q.status === 'suggested' ? `<form method="post" action="/quests/${esc(q.slug)}/vote" class="fu-inline"><button class="fu-btn fu-btn-small" type="submit">Vote</button></form>` : ''}
${(mine || staff) && q.status === 'suggested' ? `<form method="post" action="/quests/${esc(q.slug)}/accept" class="fu-inline"><button class="fu-btn fu-btn-small fu-btn-quiet" type="submit">Accept this one</button></form>` : ''}
</li>`).join('')}</ol>` : empty('No suggestion yet. Share the board link and let chat start.', '#fu-suggest', 'Suggest one')}
</section>
<p class="fu-fine">Share this board: <code>${esc(b.id)}</code>. Chat commands: <code>!quest vote &lt;slug&gt;</code> and <code>!quest suggest &lt;text&gt;</code>. Fun reads public chat history; it never posts.</p>
</div>`;
}

function quest({ q, board: b, live = null, signedIn = false, voted = false, mine = false, staff = false, flash = null, problem = null, verifyVotes = 3 } = {}) {
    const owner = mine || staff;
    // Only a reply for the board's own subject may rename the byline, and a blank name never does: the saved handle stays.
    const displayName = b?.streamer_subject && live?.found && live.subject === b.streamer_subject ? live.display_name?.trim() : null;
    return `<div class="fu-wrap" id="fu-quest" data-quest="${esc(q.slug)}">
<article class="fu-quest-detail">
<header class="fu-page-h"><p class="fu-kicker">${categoryLabel(q.category)} · ${statusBadge(q.status)}${mine ? ' · your quest' : ''}${viewCount(viewRef('quest', q), true)}</p><h1>${esc(q.title)}</h1>
${mine ? `<p><button type="button" class="fu-btn fu-btn-quiet" data-ov-share-sheet data-kind="quest" data-id="${esc(q.slug)}" data-title="${esc(q.title)}">Share</button></p>` : ''}
<p class="fu-lede">${esc(q.brief)}</p>
<dl class="fu-facts"><div><dt>Votes</dt><dd><strong id="fu-quest-votes">${Number(q.votes) || 0}</strong></dd></div><div><dt>Verification checks</dt><dd id="fu-quest-checks">${Number(q.checks) || 0}</dd></div><div><dt>On Live</dt><dd>${q.streamer_username && q.stream_url ? `<a href="${esc(q.stream_url)}" rel="noopener">@${esc(displayName || q.streamer_username)}</a>${live && live.live ? ' · live now' : ''}` : '—'}</dd></div><div><dt>Badge</dt><dd>${q.reward_badge ? esc(q.reward_badge) : 'paid on verification'}</dd></div></dl>
${q.place_name ? `<p class="fu-muted">Place: ${esc(q.place_name)}${q.city ? `, ${esc(q.city)}` : ''}${q.accessible ? ' · accessible' : ''}</p>` : ''}</header>
${flash ? `<p class="fu-note" role="status">${esc(flash)}</p>` : ''}
${problem ? `<p class="fu-note is-bad" role="alert">${esc(problem)}</p>` : ''}
<section class="fu-section" id="fu-quest-actions" aria-labelledby="fu-quest-actions-h"><h2 id="fu-quest-actions-h">Take part</h2>
${q.status === 'verified' ? `<p class="fu-note" role="status">Verified.${q.reward_badge ? ' The badge is awarded.' : ''}</p>` : ''}
${signedIn && q.status !== 'verified' ? `<form method="post" action="/q/${esc(q.slug)}/vote" class="fu-inline"><button class="fu-btn" type="submit"${voted ? ' disabled' : ''}>${voted ? 'You voted' : 'Vote for this quest'}</button></form>` : ''}
${!signedIn ? `<p class="fu-muted"><a href="/auth/login?next=${encodeURIComponent(`/q/${q.slug}`)}">Sign in</a> to vote.</p>` : ''}
${owner ? `<div class="fu-actions">
${q.status === 'suggested' && b && b.status === 'open' ? `<form method="post" action="/q/${esc(q.slug)}/accept" class="fu-inline"><button class="fu-btn" type="submit">Accept on stream</button></form>` : ''}
${q.status === 'accepted' ? `<form method="post" action="/q/${esc(q.slug)}/live" class="fu-inline"><button class="fu-btn" type="submit">Mark it live</button></form>` : ''}
${q.status === 'live' ? `<form method="post" action="/q/${esc(q.slug)}/complete" class="fu-inline"><button class="fu-btn" type="submit">Mark it completed</button></form>` : ''}
${q.status === 'completed' ? `<form method="post" action="/q/${esc(q.slug)}/verify" class="fu-inline"><input type="hidden" name="via" value="chat"><button class="fu-btn" type="submit">Verify with the chat quorum</button></form>${staff ? `<form method="post" action="/q/${esc(q.slug)}/verify" class="fu-inline"><input type="hidden" name="via" value="moderator"><button class="fu-btn fu-btn-quiet" type="submit">Verify as moderator</button></form>` : ''}` : ''}
</div>` : ''}
<p class="fu-fine">Chat: <code>!quest vote ${esc(q.slug)}</code> to vote, <code>!quest verify ${esc(q.slug)}</code> after completion. A verification needs ${esc(String(verifyVotes || 3))} distinct chat checks or a moderator.</p>
</section>
<section class="fu-section" id="fu-quest-report" aria-labelledby="fu-quest-report-h"><h2 id="fu-quest-report-h">Report a problem</h2>
${signedIn ? `<details class="fu-report"><summary>Report this quest</summary><form id="fu-report-form" class="fu-form" method="post" action="/q/${esc(q.slug)}/report">
<label class="fu-field"><span>Why?</span><select name="kind"><option value="safety">Unsafe</option><option value="spam">Spam</option><option value="other">Other</option></select></label>
<label class="fu-field"><span>What is wrong?</span><input name="reason" type="text" maxlength="2000" required></label>
<label class="fu-field"><span>Note (optional)</span><textarea name="note" rows="2" maxlength="4000"></textarea></label>
<button class="fu-btn fu-btn-quiet" type="submit">Send the report</button></form></details>` : `<p class="fu-muted"><a href="/auth/login?next=${encodeURIComponent(`/q/${q.slug}`)}">Sign in</a> to report.</p>`}
</section>
<footer class="fu-quest-foot"><a class="fu-btn fu-btn-quiet" href="/overlay/q/${esc(q.slug)}">Quest overlay for OBS</a><a class="fu-btn fu-btn-quiet" href="/quests">All quests</a>${staff ? `<form method="post" action="/q/${esc(q.slug)}/hide" class="fu-inline"><button class="fu-btn fu-btn-quiet" type="submit">Hide (staff)</button></form>` : ''}</footer>
</article></div>`;
}

function livePage({ boards = [], quests = [], signedIn = false, flash = null, problem = null } = {}) {
    return `<div class="fu-wrap" id="fu-live">
<header class="fu-page-h"><p class="fu-kicker">For streamers</p><h1>Put a quest on Live</h1>
<p class="fu-lede">Open one board for a session, let chat suggest and vote, accept the one you will do, then mark it live, completed and verified. Your Live channel is checked against the public channel before a board is written. Open the overlay as a browser source in OBS.</p>
<div class="fu-actions"><a class="fu-btn" href="/quests/new">Open a quest board</a><a class="fu-btn fu-btn-quiet" href="/quests">See public quests</a></div></header>
${flash ? `<p class="fu-note" role="status">${esc(flash)}</p>` : ''}
${problem ? `<p class="fu-note is-bad" role="alert">${esc(problem)}</p>` : ''}
${!signedIn ? `<p class="fu-note">You can read this page without an account. <a href="/auth/login?next=%2Flive">Sign in</a> to open a board.</p>` : ''}
<section class="fu-section" id="fu-my-boards" aria-labelledby="fu-my-boards-h"><h2 id="fu-my-boards-h">Your boards</h2>
${boards.length ? `<ol class="fu-quests">${boards.map((b) => `<li class="fu-quest-card"><a class="fu-quest-link" href="/quests/boards/${esc(b.id)}"><span class="fu-quest-title">${esc(b.title)}</span><span class="fu-quest-meta">${statusBadge(b.status)} · @${esc(b.live_username)} · closes ${when(b.closes_at)}</span></a></li>`).join('')}</ol>` : empty(signedIn ? 'No board yet. Start one for your next IRL stream.' : 'Sign in to see your boards.', '/quests/new', 'Open a board')}
</section>
<section class="fu-section" id="fu-my-quests" aria-labelledby="fu-my-quests-h"><h2 id="fu-my-quests-h">Your latest quests</h2>
${quests.length ? `<ol class="fu-quests">${quests.map(questCard).join('')}</ol>` : '<p class="fu-muted">A quest appears here after you accept a suggestion or deal one from the safe deck.</p>'}
</section>
<section class="fu-section" id="fu-streamer-safety" aria-labelledby="fu-streamer-safety-h"><h2 id="fu-streamer-safety-h">Your limits</h2>
<p class="fu-fine">An accessible-only board refuses any suggestion not marked accessible. The safety filter is on every suggestion and chat command, before it is stored. You can hide a public quest only with staff; you can always close the board and stop taking suggestions.</p></section>
</div>`;
}

function planNew({ values = {}, problem = null } = {}) {
    const v = values;
    const opts = Array.from({ length: 3 }, (_, i) => v[`option${i + 1}_title`] || '');
    return `<div class="fu-wrap fu-narrow" id="fu-plan-new">
<header class="fu-page-h"><p class="fu-kicker">A group plan</p><h1>Pick a plan together</h1>
<p class="fu-lede">Add two or three things to do, send the link to the group, and let the votes choose. The winner can go to your own Today in one press; Fun never writes to anyone else's calendar.</p></header>
${problem ? `<p class="fu-note is-bad" role="alert">${esc(problem)}</p>` : ''}
<form id="fu-plan-form" class="fu-form fu-card" method="post" action="/plans">
${v.place ? `<p class="fu-note">Planning a visit to ${esc(v.place)}${v.place_url ? ` · <a href="${esc(v.place_url)}" rel="noopener">See the place</a>` : ''}</p><input type="hidden" name="place" value="${esc(v.place)}"><input type="hidden" name="place_url" value="${esc(v.place_url || '')}"><input type="hidden" name="lat" value="${esc(v.lat || '')}"><input type="hidden" name="lon" value="${esc(v.lon || '')}">` : ''}
<div class="fu-cols fu-cols-2"><label class="fu-field"><span>Plan title</span><input name="title" type="text" maxlength="120" value="${esc(v.title || '')}" required placeholder="Friday with the group"></label>
<label class="fu-field"><span>City</span><input name="city" type="text" maxlength="120" value="${esc(v.city || '')}" placeholder="Portland, Oregon"></label></div>
<label class="fu-field"><span>Why / notes (optional)</span><textarea name="summary" rows="2" maxlength="1200">${esc(v.summary || '')}</textarea></label>
<div class="fu-cols fu-cols-3"><label class="fu-field"><span>When</span><input name="starts_at" type="datetime-local" value="${esc(v.starts_at || '')}" required></label>
<label class="fu-field"><span>Voting closes (optional)</span><input name="closes_at" type="datetime-local" value="${esc(v.closes_at || '')}"></label>
<label class="fu-field"><span>Time zone</span><input name="timezone" type="text" maxlength="80" value="${esc(v.timezone || 'UTC')}" placeholder="America/Los_Angeles" data-auto></label></div>
<div class="fu-cols fu-cols-2"><label class="fu-field"><span>Who can see it?</span><select name="visibility"><option value="unlisted"${v.visibility === 'unlisted' ? ' selected' : ''}>Anyone with the link</option><option value="public"${v.visibility === 'public' ? ' selected' : ''}>Public</option><option value="hidden"${v.visibility === 'hidden' ? ' selected' : ''}>Only me</option></select></label>
<label class="fu-check"><input name="use_channel_chat" type="checkbox" value="1"${v.use_channel_chat === '1' ? ' checked' : ''}> Also take votes in your linked Live chat</label></div>
<fieldset class="fu-options"><legend>Options</legend>
${opts.map((o, i) => `<div class="fu-cols fu-cols-opt"><label class="fu-field"><span>Option ${i + 1}${i === 0 ? '' : ' (optional)'}</span><input name="option${i + 1}_title" type="text" maxlength="120" value="${esc(o)}" placeholder="${i === 0 ? 'The mural walk' : ''}"></label><label class="fu-field"><span>Option ${i + 1} date and time (optional)</span><input name="option${i + 1}_starts_at" type="datetime-local" value="${esc(v[`option${i + 1}_starts_at`] || '')}"></label></div>`).join('')}
</fieldset>
<div class="fu-actions"><button class="fu-btn" type="submit">Start the plan</button></div>
<p class="fu-fine">The group can vote on dates as well as activities. The selected option's date becomes the plan date. Times are in the time zone above, filled in from your device; voting closes an hour before the start unless you pick a time.</p>
</form><script>(function(){try{var z=Intl.DateTimeFormat().resolvedOptions().timeZone;document.querySelectorAll('input[name=timezone][data-auto]').forEach(function(i){if(z&&(!i.value||i.value==='UTC'))i.value=z;});}catch(e){}})();</script></div>`;
}

function plans({ plans: list = [], now = Date.now(), base = '' } = {}) {
    return `<div class="fu-wrap" id="fu-plans">
<header class="fu-page-h"><p class="fu-kicker">Group plans</p><h1>Decide it together</h1>
<p class="fu-lede">Two or three options, one link, one vote each. The winner is chosen by the group and can go to Today. A plan with votes from public chat shows the matching command.</p>
<div class="fu-actions"><a class="fu-btn" href="/plans/new">Start a plan</a><a class="fu-btn fu-btn-quiet" href="/guide">Find a place</a></div></header>
${list.length ? `<ol class="fu-plans" id="fu-public-plans">${list.map((p) => planCard(p, { now, base })).join('')}</ol>` : empty('No public plan yet. Start one and share the link with the group.', '/plans/new', 'Start a plan')}
</div>`;
}

function plan({ p, options = [], winner = null, today = 'not_public', signedIn = false, mine = false, staff = false, flash = null, problem = null, myOptionId = null, totalVotes = 0, now = Date.now(), base = '' } = {}) {
    const owner = mine || staff;
    // "Remind me" for the moment the plan starts (plan L48 R3), beside the page's own actions; only when the start
    // is still ahead.
    const remind = remindLink(p, { now, url: base ? `${base}/plans/${encodeURIComponent(p.slug)}` : '', action: true });
    return `<div class="fu-wrap" id="fu-plan" data-plan="${esc(p.slug)}">
<article class="fu-plan-detail">
<header class="fu-page-h"><p class="fu-kicker">${statusBadge(p.status)} · ${p.visibility === 'public' ? 'public' : p.visibility === 'unlisted' ? 'share link' : 'private'}${viewCount(viewRef('plan', p), true)}</p><h1>${esc(p.title)}</h1>
${mine ? `<p><button type="button" class="fu-btn fu-btn-quiet" data-ov-share-sheet data-kind="plan" data-id="${esc(p.slug)}" data-title="${esc(p.title)}">Share</button></p>` : ''}
<p class="fu-lede">${p.summary ? esc(p.summary) : `A group plan${p.city ? ` in ${esc(p.city)}` : ''}.`}</p>
<dl class="fu-facts"><div><dt>Starts</dt><dd>${when(p.starts_at)}</dd></div><div><dt>Timezone</dt><dd>${esc(p.timezone)}</dd></div><div><dt>Votes</dt><dd id="fu-plan-total">${Number(totalVotes) || 0}</dd></div><div><dt>Voting closes</dt><dd>${when(p.closes_at)}</dd></div></dl></header>
${flash ? `<p class="fu-note" role="status">${esc(flash)}</p>` : ''}
${problem ? `<p class="fu-note is-bad" role="alert">${esc(problem)}</p>` : ''}
<section class="fu-section" id="fu-plan-options" aria-labelledby="fu-plan-options-h"><div class="fu-head-row"><h2 id="fu-plan-options-h">The options</h2><span class="fu-count">${options.length} ${options.length === 1 ? 'option' : 'options'}</span></div>
${options.length ? `<ol class="fu-options-list">${options.map((o) => `<li class="fu-option${o.id === (winner && winner.id) ? ' is-winner' : ''}${o.id === myOptionId ? ' is-mine' : ''}" data-option="${esc(o.id)}">
<div class="fu-option-body"><h3>${Number(o.position)}. ${esc(o.title)}${o.id === (winner && winner.id) ? ' <span class="fu-winner">chosen</span>' : ''}</h3>
${o.details ? `<p>${esc(o.details)}</p>` : ''}${o.starts_at ? `<p>${when(o.starts_at)}</p>` : ''}
<p class="fu-option-meta">${esc(String(o.votes || 0))} ${Number(o.votes) === 1 ? 'vote' : 'votes'} · ${pct(o.votes, totalVotes)}%${o.accessible ? ' · <span class="fu-accessible">Accessible</span>' : ''}${o.price_note ? ` · ${esc(o.price_note)}` : ''}${o.place_name ? ` · ${esc(o.place_name)}` : ''}</p>
<div class="fu-vote-bar" role="img" aria-label="${esc(String(o.votes || 0))} votes"><span style="width:${pct(o.votes, totalVotes)}%"></span></div></div>
${signedIn && p.status === 'voting' ? `<form method="post" action="/plans/${esc(p.slug)}/vote" class="fu-inline"><input type="hidden" name="option_id" value="${esc(o.id)}"><button class="fu-btn fu-btn-small" type="submit"${o.id === myOptionId ? ' disabled' : ''}>${o.id === myOptionId ? 'Your vote' : 'Vote'}</button></form>` : ''}
</li>`).join('')}</ol>` : empty('No option yet. The owner can add one.', `/plans/${esc(p.slug)}`, 'Back')}
${!signedIn ? `<p class="fu-muted"><a href="/auth/login?next=${encodeURIComponent(`/plans/${p.slug}`)}">Sign in</a> to vote.</p>` : ''}
${p.chat_username && p.status === 'voting' ? `<p class="fu-fine">Chat: <code>!plan vote ${esc(p.slug)} &lt;number&gt;</code>. Fun reads public chat history; it never posts.</p>` : ''}
</section>
<section class="fu-section" id="fu-plan-actions" aria-labelledby="fu-plan-actions-h"><h2 id="fu-plan-actions-h">Decide and go</h2>
${owner && p.status === 'voting' ? `<form method="post" action="/plans/${esc(p.slug)}/decide" class="fu-inline"><button class="fu-btn" type="submit">Decide the winner</button></form>` : ''}
${p.status === 'decided' && today === 'public' && signedIn ? `<form method="post" action="/plans/${esc(p.slug)}/today" class="fu-inline"><button class="fu-btn" type="submit" aria-describedby="fu-plan-today-note">Add the winner to my Today</button></form>` : ''}
${p.status === 'decided' && today === 'public' && !signedIn ? `<p class="fu-muted"><a href="/auth/login?next=${encodeURIComponent(`/plans/${p.slug}`)}">Sign in</a> to add the winner to your Today.</p>` : ''}
${p.status === 'decided' && today === 'public' ? '<p class="fu-fine" id="fu-plan-today-note">Today publishes it: a public event on your OpenVibe.Today calendar with the plan\'s title, the winner, the time and a link to this page, for anyone to see.</p>' : ''}
${p.status === 'decided' && today === 'unknown' ? '<p class="fu-fine" id="fu-plan-today-note">Who can see this plan could not be checked just now, so OpenVibe.Today is not offered. Reload the page in a moment.</p>' : ''}
${p.status === 'decided' && today === 'not_public' ? `<p class="fu-fine" id="fu-plan-today-note">This plan is not public, so it does not go on OpenVibe.Today, where events are seen by others.${remind ? ' Remind me sets a reminder only you get.' : ''}</p>` : ''}
${owner ? `<form method="post" action="/plans/${esc(p.slug)}/options" class="fu-form fu-card fu-add-option"><h3>Add an option</h3><label class="fu-field"><span>Title</span><input name="title" type="text" maxlength="120" required></label><label class="fu-field"><span>Place (optional)</span><input name="place_name" type="text" maxlength="200"></label><label class="fu-check"><input type="checkbox" name="accessible" value="1"> Accessible</label><button class="fu-btn fu-btn-quiet" type="submit">Add it</button></form>` : ''}
${owner && p.status === 'voting' ? `<p class="fu-fine">Add options before you decide. The vote is one per person or public chat username.</p>` : ''}
</section>
<section class="fu-section" id="fu-plan-report" aria-labelledby="fu-plan-report-h"><h2 id="fu-plan-report-h">Report</h2>
${signedIn ? `<details class="fu-report"><summary>Report this plan</summary><form id="fu-plan-report-form" class="fu-form" method="post" action="/plans/${esc(p.slug)}/report">
<label class="fu-field"><span>Why?</span><select name="kind"><option value="safety">Unsafe</option><option value="spam">Spam</option><option value="other">Other</option></select></label>
<label class="fu-field"><span>What is wrong?</span><input name="reason" type="text" maxlength="2000" required></label>
<button class="fu-btn fu-btn-quiet" type="submit">Send the report</button></form></details>` : `<p class="fu-muted"><a href="/auth/login?next=${encodeURIComponent(`/plans/${p.slug}`)}">Sign in</a> to report.</p>`}
${mine || staff ? `<form method="post" action="/plans/${esc(p.slug)}/hide" class="fu-inline"><button class="fu-btn fu-btn-quiet" type="submit">${mine ? 'Remove this plan' : 'Hide (staff)'}</button></form>` : ''}
</section>
<footer class="fu-plan-foot"><a class="fu-btn fu-btn-quiet" href="/plans">All plans</a>${remind}<span class="fu-fine">Share link: ${esc(p.slug)}</span></footer>
</article></div>`;
}

function developers() {
    const ep = (m, p, d) => `<div><dt><code>${esc(m)} ${esc(p)}</code></dt><dd>${d}</dd></div>`;
    return `<div class="fu-wrap" id="fu-developers">
<header class="fu-page-h"><p class="fu-kicker">Developers</p><h1>The Fun API</h1>
<p class="fu-lede">JSON under <code>/api/v1</code>, with <code>application/problem+json</code> errors. A person is the <code>fun_at</code> session cookie or a Network user token as a Bearer. No route needs a service token; the one outbound write uses the person's own token.</p></header>
<section><h2>Local guide</h2><dl class="fu-eps">
${ep('GET', '/api/v1/guide?q=&kind=&accessible=&rainy=&kids=&cheap=&radius=', 'OSM places with attribution and a map link; Ticketmaster events when this server has them on (events_configured says so).')}
</dl></section>
<section><h2>IRL quests</h2><dl class="fu-eps">
${ep('GET', '/api/v1/quests?limit=&cursor=&status=&city=', 'Public IRL quests, newest first.')}
${ep('GET', '/api/v1/quests/:slug', 'One quest with its vote and chat-check counts.')}
${ep('GET', '/api/v1/quests/boards/:id', 'One board and its suggestions (the share link).')}
${ep('POST', '/api/v1/quests/boards', 'A streamer opens a board; the Live channel and Network username must match.')}
${ep('POST', '/api/v1/quests/boards/:id/suggest', '<code>{ title, brief?, category?, accessible? }</code>, safety-filtered.')}
${ep('POST', '/api/v1/quests/:slug/vote', 'One vote per person (or one per public chat username via the read-only chat job).')}
${ep('POST', '/api/v1/quests/:slug/accept|live|complete|verify', 'The streamer, or staff for verify; <code>{ via: "chat"|"moderator" }</code>.')}
${ep('POST', '/api/v1/quests/:slug/hide', 'Staff hides a public quest and tombstones its Search document.')}
</dl></section>
<section><h2>Group plans</h2><dl class="fu-eps">
${ep('GET', '/api/v1/plans?limit=&cursor=&city=', 'Public plans, newest first.')}
${ep('GET', '/api/v1/plans/:slug', 'One plan with options, vote counts and the winner.')}
${ep('POST', '/api/v1/plans', '<code>{ title, starts_at, timezone, options[] }</code>; the owner decides.')}
${ep('POST', '/api/v1/plans/:slug/options|vote|decide', 'Add an option, cast one vote, choose the winner (tie is refused).')}
${ep('POST', '/api/v1/plans/:slug/today', 'Publishes the winner of a public plan as a public event on the caller\'s own OpenVibe.Today, with their token and an idempotency key. A plan that is not public is refused (409 <code>fun.plan_not_public</code>).')}
${ep('POST', '/api/v1/plans/:slug/hide', 'Staff.')}
</dl></section>
<section id="fu-search"><h2>Search</h2><p class="fu-fine">Each public quest is one <code>search.index-document@1</code> (owner <code>fun</code>, type <code>quest</code>, <code>/q/&lt;slug&gt;</code>); each public plan is type <code>plan</code> (<code>/plans/&lt;slug&gt;</code>). They are queued in <code>fun_outbox</code> and delivered to OpenVibe.Search within a minute; hiding or cancelling queues a tombstone.</p></section>
</div>`;
}

function signIn({ title, text, next }) {
    return `<div class="fu-wrap fu-page-pad fu-narrow"><div class="fu-empty"><h1>${esc(title)}</h1><p>${esc(text)}</p><a class="fu-btn" href="/auth/login?next=${encodeURIComponent(next)}">Sign in with OpenVibe</a></div></div>`;
}

function notFound() {
    return `<div class="fu-wrap fu-page-pad fu-narrow"><div class="fu-empty" id="fu-not-found"><p class="fu-kicker">404</p><h1>Nothing fun here</h1><p>This quest or plan may be hidden, its board may be closed, or the address was never one of ours.</p><a class="fu-btn" href="/">Back to Fun</a></div></div>`;
}

/** A minimal, no-JS OBS overlay: a meta refresh is the only moving part. */
function overlay({ q, votes = 0, live = null } = {}) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15"><meta name="robots" content="noindex,nofollow"><title>Quest overlay</title>
<link rel="stylesheet" href="/css/fun.css"></head><body class="fu-overlay-body">
<main class="fu-overlay" id="fu-overlay" data-quest="${esc(q.slug)}">
<p class="fu-overlay-kicker">IRL quest${live && live.live ? ' · live now' : ''}</p>
<h1 class="fu-overlay-title">${esc(q.title)}</h1>
<p class="fu-overlay-meta">${statusBadge(q.status)} · <strong>${Number(votes) || 0}</strong> ${Number(votes) === 1 ? 'vote' : 'votes'}</p>
${q.place_name ? `<p class="fu-overlay-place">${esc(q.place_name)}</p>` : ''}
<p class="fu-overlay-fine">Chat: <code>!quest vote ${esc(q.slug)}</code> · openvibe.fun/q/${esc(q.slug)}</p>
</main></body></html>`;
}

module.exports = {
    home, guide, quests, questNew, board, quest, livePage, plans, plan, planNew, developers, signIn, notFound, overlay,
    questCard, planCard, viewRef, miniMap, placeCard, eventCard, statusBadge, categoryLabel, cityMotif,
    STATUS_LABEL, CATEGORY_LABEL, KIND_LABEL,
};
