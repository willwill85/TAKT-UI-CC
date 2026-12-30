'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Where a small settings document is kept. This one is a file; the TAKT in Cloudflare (cloud/) hands in its own
 * database with the same two functions.
 */
function fileStore(file) {
  return {
    /** The document, or null when there is none yet. An unreadable disk throws: never overwrite it with defaults. */
    load() {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
        return null;
      }
    },
    save(doc) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
  };
}

module.exports = { fileStore };
