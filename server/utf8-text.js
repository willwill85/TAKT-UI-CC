'use strict';

const { StringDecoder } = require('node:string_decoder');

// Pipes and sockets hand over bytes in arbitrary chunks. Decoding each chunk on its own turns a
// multi-byte character (any CJK text) that straddles two reads into U+FFFD; one decoder per
// stream keeps the incomplete bytes until the rest arrives.
function createUtf8Collector() {
  const decoder = new StringDecoder('utf8');
  let text = '';
  let ended = false;
  return {
    push(chunk) {
      if (ended || chunk == null) return;
      text += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    },
    end() {
      if (!ended) {
        ended = true;
        text += decoder.end();
      }
      return text;
    },
    get text() {
      return text;
    },
  };
}

module.exports = { createUtf8Collector };
