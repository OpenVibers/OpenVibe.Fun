'use strict';
// Buttons are a finger's target (12-09, UI note #372: Open a board on Live measured 191 x 42 px, the small buttons 34).
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

test('every button is at least 44 px tall, a small one too on a touch screen', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'fun.css'), 'utf8');
    assert.match(css, /\.fu-btn \{[^}]*min-height: 44px/);
    assert.match(css, /@media \(pointer: coarse\) \{ \.fu-btn-small \{ min-height: 44px; \} \}/);
});
