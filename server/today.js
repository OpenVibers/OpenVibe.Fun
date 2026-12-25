'use strict';

/**
 * The one body Fun sends to OpenVibe.Today's public event API. It is the person's own event, created with their own
 * Network token; the title and description are the plan's public words, never a look description, and the link back
 * is the plan page. No service token, no calendar fan-out.
 *
 * Today has no "only me" event: `public` is on the person's channel calendar for anyone, `followers` reaches everyone
 * who follows them. Either is wider than a plan for "Anyone with the link", "Specific people" or "Only me", so only a
 * plan seen by Everyone goes on Today, and it goes as `public`. Anything narrower, or a word Fun does not know, has no
 * Today audience at all: the callers refuse it before Today is called.
 */
function todayVisibility(plan, audience) {
    return plan && plan.visibility === 'public' && audience === 'public' ? 'public' : null;
}

function planEvent(config, plan, winner, { audience = null } = {}) {
    const visibility = todayVisibility(plan, audience);
    if (!visibility) throw new Error('Only a public plan goes on OpenVibe.Today.');
    const start = new Date(plan.starts_at);
    return {
        kind: 'event',
        title: `Fun: ${plan.title}`.slice(0, 120),
        description: `${winner.title}${winner.place_name ? ` at ${winner.place_name}` : ''}. Chosen on OpenVibe.Fun: ${String(config.baseUrl).replace(/\/+$/, '')}/plans/${plan.slug}`.slice(0, 1000),
        starts_at: start.toISOString(),
        ends_at: new Date(start.getTime() + 2 * 60 * 60_000).toISOString(),
        tz: plan.timezone,
        visibility,
    };
}

module.exports = { planEvent, todayVisibility };
