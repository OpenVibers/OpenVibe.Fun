'use strict';
/**
 * Searched titles (M6-1): the home/fallback title names what people search for (things to do near me,
 * IRL quests) instead of the bare slogan; the fallback description and llms summary lead with those
 * words; llms-full home title matches the served home title; Start here links carry searched notes.
 * Per-board titles (user quest boards) are unchanged.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const express = require('express');
const { boot } = require('./helpers/boot');
const { renderPage } = require('../server/render/layout');
const { createDiscoveryRoutes, publicPages, DESCRIPTION } = require('../server/http/discovery');
const { createPageRoutes } = require('../server/http/pages');
const { createAgentPages } = require('../server/agent-pages');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.fun' };
const page = (o) => String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));

function recipesFor(llms) {
    const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms);
    assert.ok(block, 'llms.txt has a fenced Command line shell block');
    const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
    assert.strictEqual(commands.length, 3, 'three curl recipes');
    assert.deepStrictEqual(commands, [
        `curl -fsS "https://openvibe.fun/api/v1/quests?limit=5" | jq '.count'`,
        `curl -fsS "https://openvibe.fun/api/v1/plans?limit=5" | jq '.count'`,
        `curl -fsS -H "Accept: text/markdown" "https://openvibe.fun/guide" | head -20`,
    ], 'all three complete printed recipes match exactly');
    return commands;
}

function get(server, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

(async () => {
    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); }
        catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
    };

    await check('the home fallback title and description carry the searched things-to-do words', () => {
        const html = page({});
        assert.strictEqual(titleOf(html), 'OpenVibe.Fun: Things To Do Near Me & IRL Quests');
        assert.ok(titleOf(html).length <= 60, `home title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
        const desc = metaOf(html, 'description');
        assert.ok(desc.startsWith('Things to do near you: the local guide from OpenStreetMap'), desc);
        assert.ok(desc.length <= 160, `fallback description too long (${desc.length})`);
    });

    await check('a short title still carries the site suffix', () => {
        const html = page({ title: 'The local guide', path: '/guide' });
        assert.strictEqual(titleOf(html), 'The local guide · OpenVibe.Fun');
    });

    await check('llms-full home title matches the served title and Start here notes are searched', async () => {
        const home = publicPages().find((p) => p.path === '/');
        assert.strictEqual(home.title, 'OpenVibe.Fun: Things To Do Near Me & IRL Quests');
        assert.strictEqual(DESCRIPTION, 'Things to do near you: the local guide from OpenStreetMap, IRL quests on Live voted by chat, and group plans — alone, together or live.', 'one shared home description');

        const app = express();
        app.use(createDiscoveryRoutes({ config, store: {} }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const llms = await get(server, '/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.body.includes('> OpenVibe.Fun answers "what\'s fun near me"'), 'served summary leads with the searched question');
            assert.ok(llms.body.includes('- [The local guide](https://openvibe.fun/guide.md): places and events near you, from OpenStreetMap'), 'Start here guide note is searched');
            assert.ok(llms.body.includes('- [IRL quests](https://openvibe.fun/quests.md): safe real-world challenges chat suggests and votes on'), 'Start here quests note is searched');
            assert.ok(llms.body.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(llms.body.includes(`curl -fsS "https://openvibe.fun/api/v1/quests?limit=5" | jq '.count'`));
            assert.ok(llms.body.includes(`curl -fsS "https://openvibe.fun/api/v1/plans?limit=5" | jq '.count'`));
            assert.ok(llms.body.includes(`curl -fsS -H "Accept: text/markdown" "https://openvibe.fun/guide" | head -20`));
            assert.ok(llms.body.indexOf('## Command line') < llms.body.indexOf('## Optional'), 'command line comes before Optional');
        } finally { server.close(); }
    });

    await check('the served home route and the agent renderer serve the shared description, not the old one', async () => {
        const store = {
            counts: async () => ({ quests: 0, plans: 0, boards: 0 }),
            featuredQuests: async () => [],
            listPlans: async () => ({ plans: [] }),
        };
        const routeCtx = {
            config: { ...config, ticketmaster: { enabled: false }, coins: { mode: 'off' } },
            s: { now: () => new Date() },
            store,
            upstreams: { liveChannel: async () => null },
            guide: {},
            coins: {},
        };
        const app = express();
        app.use((req, res, next) => { req.viewer = null; next(); });
        app.use(createPageRoutes(routeCtx));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const home = await get(server, '/');
            assert.strictEqual(home.status, 200, 'served home answers');
            for (const html of [home.body]) {
                assert.strictEqual(metaOf(html, 'description'), DESCRIPTION, 'served meta description is the shared copy');
                assert.strictEqual(metaOf(html, 'og:description'), DESCRIPTION, 'served og:description is the shared copy');
                assert.strictEqual(metaOf(html, 'twitter:description'), DESCRIPTION, 'served twitter:description is the shared copy');
                // The visible hero heading keeps its words; the stale text must be gone from the head.
                const head = html.split('</head>')[0];
                assert.ok(!head.includes('Something to do, alone, together, or live: IRL quests'), 'old home description is gone from the served head');
                assert.ok(html.includes(DESCRIPTION) || html.includes(DESCRIPTION.replace(/—/g, '\\u2014')), 'served JSON-LD carries the shared copy');
            }
        } finally { server.close(); }

        const agent = createAgentPages(routeCtx);
        const rendered = await agent.renderPublicPage('/');
        assert.strictEqual(metaOf(rendered.html, 'description'), DESCRIPTION, 'agent renderer meta description is the shared copy');
        assert.strictEqual(metaOf(rendered.html, 'og:description'), DESCRIPTION, 'agent og:description is the shared copy');
        assert.strictEqual(metaOf(rendered.html, 'twitter:description'), DESCRIPTION, 'agent twitter:description is the shared copy');
        assert.ok(!rendered.html.split('</head>')[0].includes('Something to do, alone, together, or live: IRL quests'), 'old description is gone from the agent twin head');
    });

    await check('the served llms.txt recipes work cold and warm against the booted server with Node HTTP', async () => {
        const t = await boot();
        try {
            const llms = await t.get('/llms.txt');
            assert.strictEqual(llms.status, 200);
            recipesFor(llms.text);
            const questsRes = await t.get('/api/v1/quests?limit=5');
            assert.strictEqual(questsRes.status, 200, 'quests recipe endpoint answers');
            const quests = JSON.parse(questsRes.text);
            assert.ok(Number.isInteger(quests.count), 'quests recipe jq .count is a numeric count');
            const plansRes = await t.get('/api/v1/plans?limit=5');
            assert.strictEqual(plansRes.status, 200, 'plans recipe endpoint answers');
            assert.match(plansRes.headers.get('content-type') || '', /application\/json/);
            const plans = JSON.parse(plansRes.text);
            assert.ok(Number.isInteger(plans.count), 'plans recipe jq .count is a numeric count');
            const warmQuestsRes = await t.get('/api/v1/quests?limit=5');
            assert.strictEqual(warmQuestsRes.status, 200, 'warm quests fetch succeeds');
            assert.match(warmQuestsRes.headers.get('content-type') || '', /application\/json/);
            assert.strictEqual(JSON.parse(warmQuestsRes.text).count, quests.count, 'warm quests fetch matches cold');
            const warmPlansRes = await t.get('/api/v1/plans?limit=5');
            assert.strictEqual(warmPlansRes.status, 200, 'warm plans fetch succeeds');
            assert.match(warmPlansRes.headers.get('content-type') || '', /application\/json/);
            assert.strictEqual(JSON.parse(warmPlansRes.text).count, plans.count, 'warm plans fetch matches cold');

            // Warm the shared /guide page cache with HTML first, then fetch Accept: text/markdown twice; the HTML
            // page remains HTML afterward. Every repeat response must be an HTTP success.
            const html = await t.get('/guide', { headers: { Accept: 'text/html' } });
            assert.strictEqual(html.status, 200);
            assert.match(html.headers.get('content-type') || '', /^text\/html/);
            const coldGuideRes = await t.get('/guide', { headers: { Accept: 'text/markdown' } });
            assert.strictEqual(coldGuideRes.status, 200);
            assert.match(coldGuideRes.headers.get('content-type') || '', /^text\/markdown/);
            const coldGuide = coldGuideRes.text;
            assert.match(coldGuide, /^---\n[\s\S]*title:/, 'Markdown recipe returns the Markdown twin, not HTML');
            assert.ok(coldGuide.split('\n').slice(0, 20).join('\n').trim().length > 0, 'Markdown recipe has content in the first 20 lines');
            assert.ok(!/<\/?(?:html|head|body)\b/i.test(coldGuide), 'Markdown recipe returns no HTML');
            const warmGuideRes = await t.get('/guide', { headers: { Accept: 'text/markdown' } });
            assert.strictEqual(warmGuideRes.status, 200, 'warm Markdown recipe fetch succeeds');
            assert.match(warmGuideRes.headers.get('content-type') || '', /^text\/markdown/);
            assert.strictEqual(warmGuideRes.text, coldGuide, 'warm Markdown recipe matches cold');
            const htmlAgain = await t.get('/guide', { headers: { Accept: 'text/html' } });
            assert.strictEqual(htmlAgain.status, 200, 'repeat HTML fetch succeeds');
            assert.match(htmlAgain.headers.get('content-type') || '', /^text\/html/);
        } finally { await t.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
