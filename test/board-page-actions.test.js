'use strict';

// The quest board's own buttons, through the real page routes: "Deal a safe idea" tells the streamer why no idea was
// added, and the Vote and "Accept this one" forms reach routes that record the vote and the acceptance.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { IDEAS } = require('../server/quests/ideas');

(async () => {
    let clock = Date.now();
    const t = await boot({ now: () => clock });
    try {
        const ada = t.network.addUser('ada');
        const kim = t.network.addUser('kim');

        async function newBoard(fields = {}) {
            const res = await t.get('/api/v1/quests/boards', { as: ada, json: { title: 'Saturday quests', ...fields } });
            assert.equal(res.status, 201, res.text);
            return res.json();
        }
        const suggestions = async (id) => (await t.get('/api/v1/quests/boards/' + id, { as: ada })).json().quests;
        const deal = (id) => t.get(`/quests/boards/${id}/idea`, { as: ada, form: {}, method: 'POST' });

        function refused(res, message) {
            assert.equal(res.status, 409, res.text);
            assert.ok(res.text.includes('id="fu-board"'), 'the board is shown again');
            assert.match(res.text, new RegExp(`<p class="fu-note is-bad" role="alert">${message}</p>`));
            assert.doesNotMatch(res.text, /Saved\./);
        }

        await check('a dealt idea on an open board is saved', async () => {
            const b = await newBoard();
            const res = await deal(b.id);
            assert.equal(res.status, 303);
            assert.equal(res.headers.get('location'), `/quests/boards/${b.id}?saved=1`);
            assert.equal((await suggestions(b.id)).length, 1);
        });

        await check('a full board says it takes no more suggestions', async () => {
            const b = await newBoard({ max_suggestions: 1 });
            assert.equal((await deal(b.id)).status, 303);
            refused(await deal(b.id), 'This board has all the suggestions it takes\\.');
            assert.equal((await suggestions(b.id)).length, 1);
        });

        await check('a board with an accepted quest says it is closed', async () => {
            const b = await newBoard();
            assert.equal((await deal(b.id)).status, 303);
            const [q] = await suggestions(b.id);
            assert.equal((await t.get(`/api/v1/quests/${q.slug}/accept`, { as: ada, json: {} })).status, 200);
            refused(await deal(b.id), 'This board is closed\\.');
            assert.equal((await suggestions(b.id)).length, 1);
        });

        await check('a board past its closing time says it has closed', async () => {
            const b = await newBoard();
            clock += 5 * 60 * 60_000;
            try {
                refused(await deal(b.id), 'This board has closed\\.');
            } finally { clock = Date.now(); }
            assert.equal((await suggestions(b.id)).length, 0);
        });

        await check('a board that has used up the deck says no idea is left', async () => {
            const b = await newBoard({ accessible_only: true });
            const deck = IDEAS.filter((i) => i.accessible).length;
            for (let i = 0; i < deck; i++) assert.equal((await deal(b.id)).status, 303);
            refused(await deal(b.id), 'There is no unused safe idea left for this board\\.');
            assert.equal((await suggestions(b.id)).length, deck);
        });

        await check('the Vote and Accept forms on a board record the vote and the acceptance', async () => {
            const b = await newBoard();
            assert.equal((await deal(b.id)).status, 303);
            const [q] = await suggestions(b.id);

            const viewerPage = await t.get('/quests/boards/' + b.id, { as: kim });
            const vote = viewerPage.text.match(/<form method="post" action="([^"]+)" class="fu-inline"><button class="fu-btn fu-btn-small" type="submit">Vote<\/button>/);
            assert.ok(vote, 'the board shows a Vote form');
            const voted = await t.get(vote[1], { as: kim, form: {}, method: 'POST' });
            assert.equal(voted.status, 303, voted.text.slice(0, 200));
            assert.equal(voted.headers.get('location'), `/q/${q.slug}?voted=1`);
            assert.equal((await suggestions(b.id))[0].votes, 1);

            const ownerPage = await t.get('/quests/boards/' + b.id, { as: ada });
            const accept = ownerPage.text.match(/<form method="post" action="([^"]+)" class="fu-inline"><button class="fu-btn fu-btn-small fu-btn-quiet" type="submit">Accept this one<\/button>/);
            assert.ok(accept, 'the streamer sees an Accept form');
            const accepted = await t.get(accept[1], { as: ada, form: {}, method: 'POST' });
            assert.equal(accepted.status, 303, accepted.text.slice(0, 200));
            assert.equal(accepted.headers.get('location'), `/q/${q.slug}?saved=1`);
            assert.equal((await suggestions(b.id))[0].status, 'accepted');
        });
    } finally {
        await t.close();
    }
    done();
})();
