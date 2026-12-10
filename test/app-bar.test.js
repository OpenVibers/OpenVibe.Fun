'use strict';
// The phone's bottom bar (12-09, UI note #382: Fun was one of four sites without it). Every page hands the navbar the
// main places, each with a glyph, five at most.
const assert = require('node:assert/strict');
const test = require('node:test');
const { renderPage } = require('../server/render/layout');

const config = { baseUrl: 'https://openvibe.fun' };
const appBarOf = (html) => {
    const m = html.match(/"appBar":(\[[^\]]*\])/);
    assert.ok(m, 'the navbar is given an app bar');
    return JSON.parse(m[1]);
};

test('every page gives the phone app bar the main places, each with a glyph', () => {
    const bar = appBarOf(renderPage({ title: 'Quests', body: '<p>x</p>', config, path: '/quests' }));
    assert.deepEqual(bar.map((t) => t.href), ['/', '/guide', '/quests', '/plans', '/live']);
    assert.ok(bar.length <= 5, 'five at most');
    assert.ok(bar.every((t) => /^[a-z][a-z0-9-]*$/.test(t.icon)), 'each place has a glyph');
});

test('a signed-in page gets the same bar', () => {
    const bar = appBarOf(renderPage({ title: 'Plans', body: '<p>x</p>', config, path: '/plans', viewer: { kind: 'user', id: 'u1', username: 'ada' } }));
    assert.equal(bar.length, 5);
});
