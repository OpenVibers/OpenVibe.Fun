'use strict';
/**
 * A quest vote follows the rule a plan vote does (plan 159): who may vote is who may see it.
 *
 *   - "Only me" and "Specific people" are both kept as the column value 'hidden'; the vote refused every such quest,
 *     its streamer's and its members' votes too. Now the streamer votes on Only me, members on Specific people, and
 *     anyone else gets "No such quest", the same answer as its page.
 *   - A chat vote or a chat check comes from a public channel with no reader, so it counts only on Everyone and Anyone
 *     with the link. Before, a chat check on a private quest counted.
 *   - A staff takedown (status hidden) and a passed-over suggestion (rejected) still take no votes.
 *   - A quest made before the share rows (its column decides) and a share lookup that fails both read as the narrower word.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');
        const di = t.network.addUser('di');
        const mod = t.network.addUser('mod', { role: 'global_mod' });
        const store = t.ctx.store;
        const chatter = () => t.network.addUser(`c${Math.random().toString(36).slice(2, 10)}`).subject;

        const share = (slug, o = {}) => {
            const { headers, ...rest } = o;
            return t.get(`/api/v1/quest/${encodeURIComponent(slug)}/share`, { ...rest, headers: { 'x-requested-with': 'ov-share', ...(headers || {}) } });
        };
        const setAudience = async (slug, body) => {
            const first = await share(slug, { as: kim });
            assert.strictEqual(first.status, 200, first.text);
            const saved = await share(slug, { as: kim, method: 'PUT', json: body, headers: { 'if-match': first.headers.get('etag') } });
            assert.strictEqual(saved.status, 200, saved.text);
            assert.strictEqual(await t.ctx.s.db.value('SELECT visibility FROM fun_quests WHERE slug = $1', [slug]), body.audience === 'link' ? 'unlisted' : 'hidden');
        };
        const vote = (slug, who) => t.get(`/api/v1/quests/${slug}/vote`, { as: who, json: {} });
        const chatVote = (slug) => store.castQuestVote({ slug, chatAuthor: chatter(), chatChannel: kim.subject, via: 'chat', chatMessageId: `v-${Math.random()}` });
        const chatCheck = (slug) => store.recordQuestCheck({ slug, chatAuthor: chatter(), chatChannel: kim.subject, via: 'chat', chatMessageId: `c-${Math.random()}` });
        const votes = async (slug) => Number(await t.ctx.s.db.value('SELECT COUNT(*)::int FROM fun_quest_votes v JOIN fun_quests q ON q.id = v.quest_id WHERE q.slug = $1', [slug]));

        const board = await store.createBoard({ streamerSubject: kim.subject, title: 'Saturday quests', liveUsername: 'kim', chatUsername: 'kim', chatSubject: kim.subject });
        assert.strictEqual(board.ok, true, board.message);
        // Accepting a quest closes its board; the later checks suggest on a second one.
        const open = await store.createBoard({ streamerSubject: kim.subject, title: 'Sunday quests', liveUsername: 'kim', chatUsername: 'kim', chatSubject: kim.subject });
        const suggest = async (title, boardId = board.board.id) => {
            const out = await store.createSuggestion({ boardId, subject: bo.subject, title, brief: 'Ten minutes, all safe.', category: 'silly' });
            assert.strictEqual(out.ok, true, out.message);
            return out.quest.slug;
        };
        const chosen = await suggest('Find the oldest tree in the park');
        const passed = await suggest('Count the red doors on one street');
        assert.strictEqual((await store.acceptQuest({ slug: chosen, subject: kim.subject })).ok, true);

        await check('Only me: its streamer votes on the API and the page; nobody else, and no chat, learns it is there', async () => {
            await setAudience(chosen, { audience: 'private' });
            const own = await vote(chosen, kim);
            assert.strictEqual(own.status, 200, own.text);
            assert.strictEqual(own.json().votes, 1);
            const form = await t.get(`/q/${chosen}/vote`, { as: kim, form: { go: '1' } });
            assert.strictEqual(form.status, 303, form.text.slice(0, 200));
            const other = await vote(chosen, bo);
            assert.strictEqual(other.status, 404, other.text);
            assert.strictEqual(other.json().code, 'fun.quest_not_found');
            const viaChat = await chatVote(chosen);
            assert.strictEqual(viaChat.ok, false);
            assert.strictEqual(viaChat.code, 'fun.quest_not_found');
            assert.strictEqual(await votes(chosen), 1, 'only the streamer\'s vote is stored');
        });

        await check('Specific people: a member votes, a stranger and chat do not', async () => {
            await setAudience(chosen, { audience: 'people', members: [{ name: 'bo', role: 'viewer' }] });
            const member = await vote(chosen, bo);
            assert.strictEqual(member.status, 200, member.text);
            assert.strictEqual(member.json().votes, 2);
            assert.strictEqual((await vote(chosen, kim)).status, 200, 'the streamer still votes');
            const stranger = await vote(chosen, di);
            assert.strictEqual(stranger.status, 404, stranger.text);
            assert.ok(!stranger.text.includes('oldest tree'), 'a refusal never shows the title');
            assert.strictEqual((await chatVote(chosen)).code, 'fun.quest_not_found');
            assert.strictEqual(await votes(chosen), 2);
        });

        await check('a chat check on a private quest does not count; with the link it does', async () => {
            assert.strictEqual((await store.setQuestStatus({ slug: chosen, subject: kim.subject, to: 'live' })).ok, true);
            assert.strictEqual((await store.setQuestStatus({ slug: chosen, subject: kim.subject, to: 'completed' })).ok, true);
            const refused = await chatCheck(chosen);
            assert.strictEqual(refused.ok, false, JSON.stringify(refused));
            assert.strictEqual(refused.code, 'fun.quest_not_found');
            await setAudience(chosen, { audience: 'private' });
            assert.strictEqual((await chatCheck(chosen)).ok, false);
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT COUNT(*)::int FROM fun_quest_checks c JOIN fun_quests q ON q.id = c.quest_id WHERE q.slug = $1', [chosen])), 0);
            await setAudience(chosen, { audience: 'link' });
            const counted = await chatCheck(chosen);
            assert.strictEqual(counted.ok, true, JSON.stringify(counted));
            assert.strictEqual(counted.checks, 1);
            assert.strictEqual((await chatVote(chosen)).ok, true, 'a link quest takes chat votes as before');
        });

        await check('a passed-over suggestion and a staff takedown take no votes, not even the streamer\'s', async () => {
            const rejected = await vote(passed, kim);
            assert.strictEqual(rejected.status, 404, rejected.text);
            const hide = await t.get(`/api/v1/quests/${chosen}/hide`, { as: mod, method: 'POST' });
            assert.strictEqual(hide.status, 200, hide.text);
            assert.strictEqual((await vote(chosen, kim)).status, 404);
            assert.strictEqual((await chatVote(chosen)).ok, false);
        });

        await check('a quest made before the share rows: its hidden column is Only me, its unlisted column a link', async () => {
            const old = await suggest('Draw the skyline from a bench', open.board.id);
            await t.ctx.s.db.exec("DELETE FROM shares WHERE service = 'fun' AND kind = 'quest' AND resource_id = $1", [old]);
            assert.strictEqual((await vote(old, di)).status, 200, 'unlisted, with no share row, reads as a link');
            await t.ctx.s.db.exec("UPDATE fun_quests SET visibility = 'hidden' WHERE slug = $1", [old]);
            assert.strictEqual((await vote(old, kim)).status, 200, 'its streamer still votes');
            assert.strictEqual((await vote(old, bo)).status, 404);
            assert.strictEqual((await chatVote(old)).ok, false);
        });

        await check('a share lookup that fails reads as the column, never as open', async () => {
            const slug = await suggest('Find a mural with a bird in it', open.board.id);
            await setAudience(slug, { audience: 'people', members: [{ name: 'bo', role: 'viewer' }] });
            const { audienceOf, canView } = t.ctx.sharing;
            t.ctx.sharing.audienceOf = async () => { throw new Error('shares unavailable'); };
            t.ctx.sharing.canView = async () => { throw new Error('shares unavailable'); };
            try {
                assert.strictEqual((await vote(slug, di)).status, 404);
                assert.strictEqual((await vote(slug, bo)).status, 404, 'a member is refused while the list cannot be read');
                assert.strictEqual((await vote(slug, kim)).status, 200, 'the streamer is known without it');
                assert.strictEqual((await chatVote(slug)).ok, false);
            } finally {
                Object.assign(t.ctx.sharing, { audienceOf, canView });
            }
        });

        await check('a staff takedown of a Specific-people or Only-me quest is a takedown: no member, streamer or chat votes after it', async () => {
            // The column word 'hidden' is also how Specific people and Only me are kept, so it cannot mean "already taken down".
            for (const audience of [{ audience: 'people', members: [{ name: 'bo', role: 'viewer' }] }, { audience: 'private' }]) {
                const slug = await suggest(audience.members ? 'Spot a bench with a plaque' : 'Spot a bench with a cat on it', open.board.id);
                await setAudience(slug, audience);
                const hide = await t.get(`/api/v1/quests/${slug}/hide`, { as: mod, method: 'POST' });
                assert.strictEqual(hide.status, 200, hide.text);
                assert.strictEqual(await t.ctx.s.db.value('SELECT status FROM fun_quests WHERE slug = $1', [slug]), 'hidden', 'the takedown is kept');
                assert.strictEqual((await vote(slug, bo)).status, 404, 'a member no longer votes');
                assert.strictEqual((await vote(slug, kim)).status, 404, 'nor its streamer');
                assert.strictEqual(await votes(slug), 0);
                const again = await t.get(`/api/v1/quests/${slug}/hide`, { as: mod, method: 'POST' });
                assert.strictEqual(again.status, 200, 'a second takedown changes nothing');
            }
        });
    } finally {
        await t.close();
    }
    done();
})();
