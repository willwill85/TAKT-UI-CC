'use strict';

function shSingleQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

module.exports = { shSingleQuote };
