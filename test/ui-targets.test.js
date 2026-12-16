'use strict';
// Task 30 UI note #1669: the five small links in the home's guide, board and plan cards reach 44 px on a phone through
// an invisible ::after on the links themselves.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'fun.css'), 'utf8');
const coarse = [...css.matchAll(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
assert.match(coarse, /\.fu-more, \.fu-first-list a, \.fu-demo-board a, \.fu-demo-plan a \{ position: relative; \}/);
assert.match(coarse, /\.fu-more::after \{ content: ''; position: absolute; left: 0; right: 0; top: -14px; bottom: -14px; \}/);
assert.match(coarse, /\.fu-first-list a::after, \.fu-demo-board a::after, \.fu-demo-plan a::after \{ content: ''; position: absolute; left: 0; right: 0; top: -13px; bottom: -13px; \}/);
console.log('ui-targets: Fun home card links reach 44 px on a phone');
