'use strict';

// The board may outlive a handle. Exercise the HTTP routes with a real store and Live adapter;
// only the channel response is replaced, without sending a request outside the process.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { createUpstreams } = require('../server/upstreams');

(async () => {
    const t = await boot();
    try {
        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const created = await t.get('/api/v1/quests/boards', { as: ada, json: { live_username: 'ada', title: 'Mural walk' } });
        assert.equal(created.status, 201, created.text);
        const path = '/quests/boards/' + created.json().id;
        const watchUrl = 'https://openvibe.live/u/' + ada.subject;

        function liveChannel(fields) {
            const channel = { username: 'ada', subject_id: ada.subject, display_name: 'AdA', ...fields };
            const fetchImpl = async (target) => {
                const url = new URL(target);
                assert.equal(url.pathname, '/api/streams/channel/by-subject/' + ada.subject);
                assert.equal(url.search, '?pollOnly=1');
                return Response.json({ channel, streams: [{ title: 'Out for a walk' }] });
            };
            t.ctx.upstreams.liveChannel = createUpstreams({ config: t.config, fetchImpl }).liveChannel;
        }

        await check('the public board, Markdown twin and rejected form credit the owner, not the viewer', async () => {
            liveChannel({});
            const page = await t.get(path);
            assert.equal(page.status, 200);
            assert.match(page.text, /AdA on OpenVibe\.Live/);
            const watch = page.text.match(/href="([^"]+)" rel="noopener">Watch @ada<\/a>/);
            assert.ok(watch);
            assert.equal(watch[1], watchUrl);
            const api = await t.get('/api/v1' + path);
            assert.equal(api.status, 200);
            assert.deepEqual(Object.keys(api.json().board).sort(), Object.keys(created.json()).sort());
            const twin = await t.get(path + '.md');
            assert.equal(twin.status, 200);
            assert.match(twin.text, /AdA on OpenVibe\.Live/);
            const form = await t.get(path + '/suggest', { as: bo, form: { title: '' } });
            assert.equal(form.status, 400);
            assert.doesNotMatch(form.text, /Quest board · yours/);
            assert.match(form.text, /AdA on OpenVibe\.Live/);
            assert.ok(form.text.includes(watchUrl));
        });

        await check('escape display text and use the verified channel handle for a blank name', async () => {
            liveChannel({ display_name: '<Ada & Bo>' });
            const page = await t.get(path);
            assert.match(page.text, /&lt;Ada &amp; Bo&gt; on OpenVibe\.Live/);
            assert.ok(!page.text.includes('<Ada & Bo>'));
            assert.ok(page.text.includes(watchUrl));
            liveChannel({ display_name: '   ', username: 'newhandle' });
            const blank = await t.get(path);
            assert.match(blank.text, /newhandle on OpenVibe\.Live/);
            assert.match(blank.text, /Watch @newhandle<\/a>/);
        });

        await check('a reassigned handle, missing proof or outage cannot supply the byline', async () => {
            for (const subject_id of [bo.subject, null, undefined]) {
                liveChannel({ subject_id, display_name: 'WrongUser' });
                const page = await t.get(path);
                assert.equal(page.status, 200);
                assert.doesNotMatch(page.text, /WrongUser|ada on OpenVibe\.Live/i);
                assert.doesNotMatch(page.text, /Watch @ada|Live now\./);
                assert.ok(page.text.includes(watchUrl), 'the saved subject, not the reply, sets the destination');
                assert.ok(!page.text.includes('https://openvibe.live/@ada'));
            }
            t.ctx.upstreams.liveChannel = async () => { throw new Error('Live unavailable'); };
            const page = await t.get(path);
            assert.equal(page.status, 200);
            assert.doesNotMatch(page.text, /ada on OpenVibe\.Live/i);
            assert.ok(page.text.includes(watchUrl));
        });

        await check('deletion suppresses a previously verified name, even on a warm Live read', async () => {
            liveChannel({});
            assert.match((await t.get(path)).text, /AdA on OpenVibe\.Live/);
            await t.ctx.s.db.exec('UPDATE fun_quest_boards SET streamer_subject = NULL WHERE id = $1', [created.json().id]);
            const page = await t.get(path);
            assert.equal(page.status, 200);
            assert.doesNotMatch(page.text, /ada on OpenVibe\.Live|Watch @ada|Live now\./i);
            assert.ok(page.text.includes('href="https://openvibe.live/" rel="noopener">Watch on Live'));
            assert.ok(!page.text.includes(watchUrl));
        });
    } finally {
        await t.close();
        done();
    }
})();
