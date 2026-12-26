'use strict';
/**
 * Views on everything (the owner, 12-25: "add the views feature to everything else, like pastes and posts"). Every card
 * of a public quest or plan (home, /quests, /plans, a streamer's /live, a board) names the item OpenVibe.Media counts,
 * fun:quest:<id> / fun:plan:<id> as its Search document does, and has the place the shared eye and number go; its own
 * page says it was opened on <main> and shows the number in its top line. An unlisted, private, hidden or cancelled one
 * carries neither, for anyone, its owner and staff included.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const cards = (html, cls) => [...String(html).matchAll(new RegExp(`<li class="${cls}[^"]*"[^>]*>[\\s\\S]*?</li>`, 'g'))].map((m) => m[0]);
const cardOf = (html, cls, attr, slug) => cards(html, cls).find((c) => c.includes(`${attr}="${slug}"`));
const mainOf = (html) => (/<main id="main"[^>]*>/.exec(html) || [''])[0];
const kickerOf = (html) => (/<p class="fu-kicker">[\s\S]*?<\/p>/.exec(html) || [''])[0];

function counted(card, ref, where) {
    assert.ok(card, `${where}: the card is there`);
    assert.ok(card.startsWith('<li') && new RegExp(`^<li [^>]*data-ov-view="${ref}"`).test(card), `${where}: the card names ${ref}`);
    assert.ok(/<span class="fu-views" data-ov-view-count><\/span>/.test(card), `${where}: the card has its count place`);
}
function notCounted(html, where) {
    assert.ok(!/data-ov-view/.test(html), `${where}: no ref, no count place, no open`);
}

(async () => {
    const t = await boot();
    const ada = t.network.addUser('ada');
    const kim = t.network.addUser('kim');
    const mod = t.network.addUser('mod', { role: 'global_mod' });
    try {
        const future = new Date(Date.now() + 172_800_000).toISOString();
        const board = (await t.get('/api/v1/quests/boards', { as: ada, json: { live_username: 'ada', title: 'Views board' } })).json();
        const pub = (await t.get(`/api/v1/quests/boards/${board.id}/suggest`, { as: kim, json: { title: 'Find the best bench with a view', brief: 'Walk ten minutes and sit.', category: 'chill' } })).json();
        const left = (await t.get(`/api/v1/quests/boards/${board.id}/suggest`, { as: kim, json: { title: 'Count the red doors', brief: 'On one street.', category: 'silly' } })).json();
        assert.strictEqual((await t.get(`/api/v1/quests/${pub.slug}/accept`, { as: ada, json: {} })).status, 200);
        // A second board's open suggestion: unlisted, still a card on its board.
        const board2 = (await t.get('/api/v1/quests/boards', { as: ada, json: { live_username: 'ada', title: 'Open board' } })).json();
        const sugg = (await t.get(`/api/v1/quests/boards/${board2.id}/suggest`, { as: kim, json: { title: 'Find a quiet stair', brief: 'Sit there.', category: 'chill' } })).json();
        const plan = (await t.get('/api/v1/plans', { as: kim, json: { title: 'Friday with the group', city: 'Portland', starts_at: future, timezone: 'UTC', visibility: 'public', options: [{ title: 'Mural walk' }, { title: 'Bowling' }] } })).json();
        const link = (await t.get('/api/v1/plans', { as: kim, json: { title: 'Link-only picnic', starts_at: future, timezone: 'UTC', visibility: 'unlisted', options: [{ title: 'Park' }] } })).json();
        const mine = (await t.get('/api/v1/plans', { as: kim, json: { title: 'Only me plan', starts_at: future, timezone: 'UTC', visibility: 'hidden', options: [{ title: 'Home' }] } })).json();
        const q = `fun:quest:${pub.id}`;
        const p = `fun:plan:${plan.id}`;
        assert.ok(/^qst_/.test(pub.id) && plan.id, 'the ids are the ones Search documents carry');

        await check('a public quest: its card on the home, /quests, the streamer\'s /live and its board, and its page', async () => {
            counted(cardOf((await t.get('/')).text, 'fu-quest-card', 'data-quest', pub.slug), q, 'home');
            counted(cardOf((await t.get('/quests')).text, 'fu-quest-card', 'data-quest', pub.slug), q, '/quests');
            counted(cardOf((await t.get('/live', { as: ada })).text, 'fu-quest-card', 'data-quest', pub.slug), q, '/live');
            counted(cardOf((await t.get(`/quests/boards/${board.id}`, { as: kim })).text, 'fu-quest-card', 'data-quest', pub.slug), q, 'its board');
            const page = (await t.get(`/q/${pub.slug}`)).text;
            assert.ok(mainOf(page).includes(` data-ov-view-open="${q}"`), `the page is opened as ${q}: ${mainOf(page)}`);
            assert.ok(kickerOf(page).includes(`<span class="fu-views" data-ov-view-count="${q}"></span>`), 'its number stands in the top line');
            assert.strictEqual(page.split('data-ov-view-open=').length - 1, 1, 'opened once');
        });

        await check('a public plan: its card on the home and /plans, and its page', async () => {
            counted(cardOf((await t.get('/')).text, 'fu-plan-card', 'data-plan', plan.slug), p, 'home');
            counted(cardOf((await t.get('/plans')).text, 'fu-plan-card', 'data-plan', plan.slug), p, '/plans');
            const page = (await t.get(`/plans/${plan.slug}`)).text;
            assert.ok(mainOf(page).includes(` data-ov-view-open="${p}"`), `the page is opened as ${p}`);
            assert.ok(kickerOf(page).includes(`<span class="fu-views" data-ov-view-count="${p}"></span>`), 'its number stands in the top line');
        });

        await check('an unlisted suggestion, a not chosen one, a link-only plan and an only-me plan say nothing, to their owner and staff too', async () => {
            const b2 = (await t.get(`/quests/boards/${board2.id}`, { as: ada })).text;
            const sCard = cardOf(b2, 'fu-quest-card', 'data-quest', sugg.slug);
            assert.ok(sCard, 'the suggestion has its card');
            notCounted(sCard, 'an unlisted suggestion on its board');
            notCounted(cardOf((await t.get(`/quests/boards/${board.id}`, { as: ada })).text, 'fu-quest-card', 'data-quest', left.slug), 'a suggestion not chosen');
            for (const as of [null, ada, mod]) {
                const o = as ? { as } : {};
                notCounted((await t.get(`/q/${sugg.slug}`, o)).text, `an unlisted quest page (${as ? as.username : 'guest'})`);
            }
            for (const as of [null, kim, mod]) {
                const o = as ? { as } : {};
                notCounted((await t.get(`/plans/${link.slug}`, o)).text, `a link-only plan page (${as ? as.username : 'guest'})`);
            }
            for (const as of [kim, mod]) notCounted((await t.get(`/plans/${mine.slug}`, { as })).text, `an only-me plan page (${as.username})`);
            assert.ok(!(await t.get('/plans')).text.includes(link.slug), 'a link-only plan is not listed');
        });

        await check('hidden by staff or removed by its owner: no longer counted on any card or page', async () => {
            assert.strictEqual((await t.get(`/api/v1/quests/${pub.slug}/hide`, { as: mod, method: 'POST' })).status, 200);
            const gone = await t.get(`/plans/${plan.slug}/hide`, { as: kim, form: { go: '1' } });
            assert.ok([302, 303].includes(gone.status), gone.text.slice(0, 200));
            for (const path of ['/', '/quests', '/plans']) {
                const html = (await t.get(path)).text;
                assert.ok(!html.includes(q) && !html.includes(p), `${path}: neither ref`);
            }
            notCounted((await t.get(`/q/${pub.slug}`, { as: mod })).text, 'a hidden quest page for staff');
            notCounted((await t.get(`/quests/boards/${board.id}`, { as: ada })).text, 'its board for the streamer');
            notCounted((await t.get(`/plans/${plan.slug}`, { as: kim })).text, 'a removed plan page for its owner');
        });
    } finally {
        await t.close();
    }
    done();
})();
