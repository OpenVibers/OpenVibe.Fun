'use strict';
/**
 * Group plans: options, one vote per person, a tie refused, the owner decides, the winner goes to the viewer's own
 * Today through Today's public API with the viewer's token and an idempotency key. No service token, no posting to
 * anyone else's calendar. Public plans are listed; a hidden one is 404.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const kim = t.network.addUser('kim');
        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const mod = t.network.addUser('mod', { role: 'global_mod' });
        const future = new Date(Date.now() + 172_800_000).toISOString();
        let plan = null;

        await check('a signed-in person starts a public plan with options; unlisted stays out of the list', async () => {
            const r = await t.get('/api/v1/plans', { as: kim, json: { title: 'Friday with the group', summary: 'Two choices.', city: 'Portland', starts_at: future, timezone: 'UTC', visibility: 'public', options: [{ title: 'Mural walk', accessible: true }, { title: 'Bowling' }] } });
            assert.strictEqual(r.status, 201, r.text);
            plan = r.json();
            assert.strictEqual(plan.status, 'voting');
            assert.strictEqual(plan.options.length, 2);
            assert.strictEqual(plan.visibility, 'public');
            const list = await t.get('/api/v1/plans');
            assert.ok(list.json().plans.some((p) => p.slug === plan.slug));
            const unlisted = await t.get('/api/v1/plans', { as: kim, json: { title: 'A private share link', starts_at: future, timezone: 'UTC', options: [{ title: 'Option' }] } });
            assert.strictEqual(unlisted.status, 201);
            assert.ok(!(await t.get('/api/v1/plans')).json().plans.some((p) => p.slug === unlisted.json().slug));
            assert.strictEqual((await t.get(`/api/v1/plans/${unlisted.json().slug}`)).status, 200);
        });

        await check('one vote per person, a second vote changes it, and a tie is refused', async () => {
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}/vote`, { as: kim, json: { option_id: plan.options[0].id } })).status, 200);
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}/vote`, { as: kim, json: { option_id: plan.options[1].id } })).status, 200);
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT COUNT(*)::int FROM fun_plan_votes WHERE plan_id = $1', [plan.id])), 1);
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}/vote`, { as: ada, json: { option_id: plan.options[0].id } })).status, 200);
            const tie = await t.get(`/api/v1/plans/${plan.slug}/decide`, { as: kim, json: {} });
            assert.strictEqual(tie.status, 409);
            assert.strictEqual(tie.json().code, 'fun.plan_tie');
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}/vote`, { as: bo, json: { position: 2 } })).status, 200);
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}/decide`, { as: ada, json: {} })).status, 403);
            const decided = await t.get(`/api/v1/plans/${plan.slug}/decide`, { as: kim, json: {} });
            assert.strictEqual(decided.status, 200, decided.text);
            assert.strictEqual(decided.json().status, 'decided');
            assert.strictEqual(decided.json().winner_option_id, plan.options[1].id);
        });

        await check('the winner is added to the viewer\'s own Today with their token and an idempotency key', async () => {
            const r = await t.get(`/api/v1/plans/${plan.slug}/today`, { as: kim, json: {} });
            assert.strictEqual(r.status, 201, r.text);
            assert.match(r.json().url, /^https:\/\/openvibe\.today\/e\/evt_test_/);
            assert.strictEqual(t.upstreams.state.todayEvents.length, 1);
            const call = t.upstreams.state.todayEvents[0];
            assert.match(call.auth, /^Bearer /);
            assert.strictEqual(call.idempotency_key, `fun-plan-${plan.id}`);
            assert.strictEqual(call.body.kind, 'event');
            assert.strictEqual(call.body.title, 'Fun: Friday with the group');
            assert.match(call.body.description, /Bowling/);
            assert.strictEqual(call.body.visibility, 'public');
            assert.strictEqual(call.body.tz, 'UTC');
            assert.ok(call.body.starts_at.startsWith(future.slice(0, 16)));
        });

        await check('an undecided plan, a cross-site write and a not-signed-in call are refused before Today', async () => {
            const future2 = new Date(Date.now() + 190_000_000).toISOString();
            const p = await t.get('/api/v1/plans', { as: kim, json: { title: 'Not decided yet', starts_at: future2, timezone: 'UTC', options: [{ title: 'One' }] } });
            assert.strictEqual(p.status, 201);
            const early = await t.get(`/api/v1/plans/${p.json().slug}/today`, { as: kim, json: {} });
            assert.strictEqual(early.status, 409);
            assert.strictEqual(early.json().code, 'fun.plan_not_decided');
            const cross = await t.get(`/api/v1/plans/${plan.slug}/vote`, { as: kim, json: { option_id: plan.options[0].id }, origin: 'https://evil.example' });
            assert.strictEqual(cross.status, 403);
            assert.strictEqual(cross.json().code, 'fun.cross_site');
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}/today`, { json: {} })).status, 401);
            assert.strictEqual(t.upstreams.state.todayEvents.length, 1);
        });

        await check('the plan page has the options, vote forms, the winner and the Today form', async () => {
            const r = await t.get(`/plans/${plan.slug}`, { as: kim });
            assert.strictEqual(r.status, 200);
            assert.ok(r.text.includes('id="fu-plan"'));
            assert.ok(r.text.includes('id="fu-plan-options"'));
            assert.ok(r.text.includes('id="fu-plan-actions"'));
            assert.ok(r.text.includes('Mural walk'));
            assert.ok(r.text.includes('Bowling'));
            assert.ok(r.text.includes('Add the winner to my Today'));
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
            const pub = await t.get(`/plans/${plan.slug}`);
            assert.strictEqual(pub.headers.get('cache-control'), 'public, max-age=60');
        });

        await check('staff can hide; a report is stored; the plan page and document are gone', async () => {
            const rep = await t.get(`/api/v1/plans/${plan.slug}/report`, { as: bo, json: { kind: 'spam', reason: 'This is a duplicate plan' } });
            assert.strictEqual(rep.status, 201, rep.text);
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}/hide`, { as: kim, method: 'POST' })).status, 403);
            const hide = await t.get(`/api/v1/plans/${plan.slug}/hide`, { as: mod, method: 'POST' });
            assert.strictEqual(hide.status, 200);
            assert.strictEqual((await t.get(`/api/v1/plans/${plan.slug}`)).status, 404);
            assert.ok(!(await t.get('/api/v1/plans')).json().plans.some((p) => p.slug === plan.slug));
            const tomb = await t.ctx.s.db.maybe("SELECT payload FROM fun_outbox WHERE topic = 'fun.index_document.deleted' ORDER BY created_at DESC LIMIT 1");
            assert.strictEqual(tomb.payload.deleted, true);
            assert.strictEqual(tomb.payload.type, 'plan');
        });
        await check('a private plan: its owner and the people it is shared with vote, nobody else sees it; its owner removes it', async () => {
            // 12-07: "Only me" is kept as 'hidden', and every vote on it was "No such plan", the owner's too
            const r = await t.get('/api/v1/plans', { as: kim, json: { title: 'Only for me', starts_at: future, timezone: 'UTC', visibility: 'hidden', options: [{ title: 'A' }, { title: 'B' }] } });
            assert.strictEqual(r.status, 201, r.text);
            const p = r.json();
            const vote = (who) => t.get(`/api/v1/plans/${p.slug}/vote`, { as: who, json: { option_id: p.options[0].id } });
            assert.strictEqual((await vote(kim)).status, 200, 'its owner votes');
            assert.strictEqual((await vote(bo)).status, 404, 'somebody else does not even learn it is there');
            const gone = await t.get(`/plans/${p.slug}/hide`, { as: kim, form: { go: '1' } });
            assert.ok([302, 303].includes(gone.status), gone.text.slice(0, 200));
            assert.strictEqual((await vote(kim)).status, 404, 'a removed plan takes no votes');
            const other = await t.get('/api/v1/plans', { as: ada, json: { title: 'Ada plans', starts_at: future, timezone: 'UTC', options: [{ title: 'X' }] } });
            const refused = await t.get(`/plans/${other.json().slug}/hide`, { as: kim, form: { go: '1' } });
            assert.ok(refused.status >= 400, 'nobody removes somebody else\'s plan');
        });
        await check('a private plan\'s guessable slug tells a stranger nothing: Today, options, decide, report and remove are "No such plan"', async () => {
            // A slug comes from the title, so "Only me" must hold for every route, not only the page and the vote
            const r = await t.get('/api/v1/plans', { as: kim, json: { title: 'Secret birthday dinner', starts_at: future, timezone: 'UTC', visibility: 'hidden', options: [{ title: 'Noodle bar' }, { title: 'Taco place' }] } });
            assert.strictEqual(r.status, 201, r.text);
            const p = r.json();
            assert.strictEqual(p.slug, 'secret-birthday-dinner');
            assert.strictEqual((await t.get(`/api/v1/plans/${p.slug}/vote`, { as: kim, json: { option_id: p.options[0].id } })).status, 200);
            assert.strictEqual((await t.get(`/api/v1/plans/${p.slug}/decide`, { as: kim, json: {} })).status, 200);
            const before = t.upstreams.state.todayEvents.length;
            for (const [route, body] of [['today', {}], ['options', { title: 'Pizza' }], ['decide', {}], ['report', { kind: 'spam', reason: 'Just looking' }]]) {
                const x = await t.get(`/api/v1/plans/${p.slug}/${route}`, { as: bo, json: body });
                assert.strictEqual(x.status, 404, `${route}: ${x.text}`);
                assert.strictEqual(x.json().code, 'fun.plan_not_found', route);
            }
            for (const route of ['today', 'options', 'decide', 'report', 'hide']) {
                const x = await t.get(`/plans/${p.slug}/${route}`, { as: bo, form: { go: '1', title: 'Pizza', reason: 'Just looking' } });
                assert.strictEqual(x.status, 404, `page ${route}: ${x.status}`);
                assert.ok(!x.text.includes('Secret birthday dinner') && !x.text.includes('Noodle bar'), `page ${route} shows nothing of it`);
            }
            assert.strictEqual(t.upstreams.state.todayEvents.length, before, 'nothing went to a stranger\'s Today');
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT COUNT(*)::int FROM fun_reports WHERE target_id = $1', [p.id])), 0);
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT COUNT(*)::int FROM fun_plan_options WHERE plan_id = $1', [p.id])), 2);
            assert.strictEqual(await t.ctx.s.db.value('SELECT status FROM fun_plans WHERE id = $1', [p.id]), 'decided');
            const mine = await t.get(`/api/v1/plans/${p.slug}/today`, { as: kim, json: {} });
            assert.strictEqual(mine.status, 409, 'its owner reads it, but "Only me" is not published on Today either');
            assert.strictEqual(mine.json().code, 'fun.plan_not_public');
            assert.strictEqual(t.upstreams.state.todayEvents.length, before);
        });
        await check('source-audience-preserved: Today publishes only a plan for Everyone, as public, from the API and the page alike', async () => {
            // Reading a plan is not publishing it. Today has only public and followers events, both seen by others, so a
            // plan for the link, Specific people or Only me never reaches Today, whoever may read it, and the page says so.
            let n = 0;
            const decided = async (visibility) => {
                n += 1;
                const r = await t.get('/api/v1/plans', { as: kim, json: { title: `Audience ${visibility} ${n}`, starts_at: future, timezone: 'UTC', visibility, options: [{ title: 'Ramen' }] } });
                assert.strictEqual(r.status, 201, r.text);
                const p = r.json();
                assert.strictEqual((await t.get(`/api/v1/plans/${p.slug}/vote`, { as: kim, json: { option_id: p.options[0].id } })).status, 200);
                assert.strictEqual((await t.get(`/api/v1/plans/${p.slug}/decide`, { as: kim, json: {} })).status, 200);
                return p;
            };
            const calls = () => t.upstreams.state.todayEvents.length;
            const api = (p, who = kim) => t.get(`/api/v1/plans/${p.slug}/today`, { as: who, json: {} });
            const page = (p, who = kim) => t.get(`/plans/${p.slug}/today`, { as: who, form: { go: '1' } });
            const refusedBoth = async (p, code, label, who = kim) => {
                const before = calls();
                const a = await api(p, who);
                assert.strictEqual(a.status, 409, `${label} api: ${a.text}`);
                assert.strictEqual(a.json().code, code, `${label} api`);
                const w = await page(p, who);
                assert.strictEqual(w.status, 409, `${label} page: ${w.status}`);
                assert.strictEqual(calls(), before, `${label}: nothing was sent to Today`);
            };

            // Everyone: published, and only ever as public, by both callers
            const pub = await decided('public');
            let before = calls();
            const a = await api(pub);
            assert.strictEqual(a.status, 201, a.text);
            const w = await page(pub, ada);
            assert.strictEqual(w.status, 303, `page: ${w.status}`);
            assert.strictEqual(calls(), before + 2);
            for (const e of t.upstreams.state.todayEvents.slice(before)) assert.strictEqual(e.body.visibility, 'public');
            const shown = await t.get(`/plans/${pub.slug}`, { as: ada });
            assert.ok(shown.text.includes(`action="/plans/${pub.slug}/today"`), 'a public plan offers Today');
            assert.match(shown.text, /id="fu-plan-today-note">Today publishes it: a public event on your OpenVibe\.Today calendar/, 'and says it is published, for anyone');

            // Anyone with the link, Only me, Specific people: refused for the owner and for a reader with the link alike
            const link = await decided('unlisted');
            await refusedBoth(link, 'fun.plan_not_public', 'link, owner');
            await refusedBoth(link, 'fun.plan_not_public', 'link, reader', ada);
            const hidden = await decided('hidden');
            await refusedBoth(hidden, 'fun.plan_not_public', 'only me, owner');
            const people = await decided('hidden');
            await t.ctx.s.db.exec("UPDATE shares SET audience = 'people' WHERE service = 'fun' AND kind = 'plan' AND resource_id = $1", [people.slug]);
            await refusedBoth(people, 'fun.plan_not_public', 'specific people, owner');
            // the share row rules: a plan whose old column still says public but whose audience is the link is not public
            const moved = await decided('public');
            await t.ctx.s.db.exec("UPDATE shares SET audience = 'link' WHERE service = 'fun' AND kind = 'plan' AND resource_id = $1", [moved.slug]);
            await refusedBoth(moved, 'fun.plan_not_public', 'column public, audience link');
            // ...and its own page, read by the owner and by a reader with the link, offers no Today button either
            for (const who of [kim, ada]) {
                const movedPage = await t.get(`/plans/${moved.slug}`, { as: who });
                assert.strictEqual(movedPage.status, 200);
                assert.ok(!movedPage.text.includes(`action="/plans/${moved.slug}/today"`), 'the page follows the share row, not the stale column');
                assert.ok(!movedPage.text.includes('Today publishes it'), 'and does not say it is published');
                assert.match(movedPage.text, /id="fu-plan-today-note">This plan is not public, so it does not go on OpenVibe\.Today/);
            }
            // A share lookup that fails is not "no row": the stale public column must not publish it, from either POST
            const realAudienceOf = t.ctx.sharing.audienceOf;
            t.ctx.sharing.audienceOf = async () => { throw new Error('shares lookup failed'); };
            try {
                for (const p of [moved, pub]) {
                    const before = calls();
                    const a = await api(p);
                    assert.strictEqual(a.status, 503, `failed lookup api: ${a.text}`);
                    assert.strictEqual(a.json().code, 'fun.plan_audience_unavailable');
                    const w = await page(p);
                    assert.strictEqual(w.status, 503, `failed lookup page: ${w.status}`);
                    assert.ok(!w.text.includes(`action="/plans/${p.slug}/today"`), 'the refusal page offers no Today button');
                    assert.strictEqual(calls(), before, 'a failed lookup sends nothing to Today');
                }
                // and a stranger cannot read it on the column's word while the lookup fails
                assert.strictEqual((await t.get(`/plans/${moved.slug}`, { as: ada })).status, 404);
                const ownPage = await t.get(`/plans/${moved.slug}`, { as: kim });
                assert.strictEqual(ownPage.status, 200);
                assert.ok(!ownPage.text.includes(`action="/plans/${moved.slug}/today"`));
                assert.match(ownPage.text, /id="fu-plan-today-note">Who can see this plan could not be checked/);
            } finally {
                t.ctx.sharing.audienceOf = realAudienceOf;
            }
            const linkPage = await t.get(`/plans/${link.slug}`, { as: ada });
            assert.strictEqual(linkPage.status, 200);
            assert.ok(!linkPage.text.includes(`action="/plans/${link.slug}/today"`), 'a plan that is not public offers no Today button');
            assert.match(linkPage.text, /id="fu-plan-today-note">This plan is not public, so it does not go on OpenVibe\.Today/);

            // Not decided, and removed by its owner: nothing to publish, whatever the audience was
            const open = await t.get('/api/v1/plans', { as: kim, json: { title: 'Audience still voting', starts_at: future, timezone: 'UTC', visibility: 'public', options: [{ title: 'Ramen' }] } });
            await refusedBoth(open.json(), 'fun.plan_not_decided', 'not decided');
            const removed = await decided('public');
            const gone = await t.get(`/plans/${removed.slug}/hide`, { as: kim, form: { go: '1' } });
            assert.ok([302, 303].includes(gone.status), gone.text.slice(0, 200));
            await refusedBoth(removed, 'fun.plan_not_decided', 'removed');

            // Unknown words have no Today audience: the event body itself refuses them
            const { planEvent, todayVisibility } = require('../server/today');
            const row = { title: 'X', slug: 'x', starts_at: future, timezone: 'UTC', visibility: 'public' };
            const win = { title: 'Ramen' };
            assert.strictEqual(planEvent({ baseUrl: 'https://openvibe.fun' }, row, win, { audience: 'public' }).visibility, 'public');
            for (const [vis, aud] of [['public', undefined], ['public', null], ['public', 'link'], ['public', 'people'], ['public', 'private'], ['public', 'followers'], ['public', 'Public'], ['unlisted', 'public'], ['hidden', 'public'], [undefined, 'public'], ['everyone', 'public']]) {
                assert.strictEqual(todayVisibility({ ...row, visibility: vis }, aud), null, `${vis}/${aud}`);
                assert.throws(() => planEvent({ baseUrl: 'https://openvibe.fun' }, { ...row, visibility: vis }, win, { audience: aud }), /public plan/, `${vis}/${aud}`);
            }
            assert.throws(() => planEvent({ baseUrl: 'https://openvibe.fun' }, row, win), /public plan/, 'no audience given');
        });
    } finally {
        await t.close();
    }
    done();
})();
