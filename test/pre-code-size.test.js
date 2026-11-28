'use strict';
// Code inside a code block keeps the block's size (11-28): `code, pre { font-size: .88em }` shrank the block and the code
// in it again (13 px x .88 x .88 = 11.4 px, under the 12 px floor).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/app.css'), 'utf8');
assert.ok(css.includes('pre code { overflow-wrap: normal; font-size: inherit; }'), 'code in a block inherits the block\'s size');
console.log('pre-code-size: code in a code block is not shrunk twice');
