'use strict';
// `node --test test/` on Node versions that resolve a directory argument as a module: load every test file.
const fs = require('node:fs');
const path = require('node:path');

for (const f of fs.readdirSync(__dirname).filter((n) => n.endsWith('.test.js')).sort()) {
  require(path.join(__dirname, f));
}
