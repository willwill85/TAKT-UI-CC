'use strict';

// /rewind and the conversation view. Claude Code writes nothing to the transcript when it goes back: the old turns
// stay the newest records until the next message starts a branch. Until then the view is cut here.

const flat = (x) => String(x || '').replace(/\s+/g, ' ').trim();

/** The last step of /rewind (what to restore): its options, the one under the cursor, and the start of the message */
function rewindStep(panel) {
  if (!panel || !/^Rewind/i.test(panel.title || '')) return null;
  const options = [];
  const quote = [];
  let at = -1;
  for (const l of panel.lines || []) {
    const m = /^\s*(❯)?\s*\d+\.\s+(.+?)\s*$/.exec(l);
    if (m) {
      if (m[1]) at = options.length;
      options.push(m[2]);
    } else if (/^\s*│/.test(l) && !/^\s*│\s*\([^)]*ago\)\s*$/.test(l)) quote.push(l.replace(/^\s*│/, ''));
  }
  return at >= 0 && options.some((o) => /^Restore /i.test(o)) ? { options, at, quote: flat(quote.join(' ')).replace(/\s*(?:…|\.\.\.)$/, '') } : null;
}

/** The message these keys take the conversation back to (its start, as the panel shows it), '' when they do not */
function rewindsTo(panel, keys) {
  const step = rewindStep(panel);
  if (!step) return '';
  let at = step.at;
  for (const k of Array.isArray(keys) ? keys : []) {
    if (k === 'Down') at = Math.min(step.options.length - 1, at + 1);
    else if (k === 'Up') at = Math.max(0, at - 1);
    else if (/^[1-9]$/.test(k)) return /conversation/i.test(step.options[k - 1] || '') && /^Restore /i.test(step.options[k - 1]) ? step.quote : '';
    else if (k === 'Enter') return /^Restore .*conversation/i.test(step.options[at]) ? step.quote : '';
    else return '';
  }
  return '';
}

/** That message among the events, newest first; skip: how many later messages have the same text */
function findPrompt(events, text, skip = 0) {
  const want = flat(text);
  if (!want) return null;
  let left = skip;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'message.user' && e.payload && flat(e.payload.text).startsWith(want) && left-- <= 0) return e;
  }
  return null;
}

/** The events before the message the conversation went back to; null once a newer message was sent (the cut is over) */
function cutEvents(events, cut) {
  const i = events.findIndex((e) => e.type === 'message.user' && e.payload && e.payload.uuid === cut.uuid);
  if (i < 0 || events.slice(i + 1).some((e) => e.type === 'message.user' && !cut.later.has(e.payload.uuid))) return null;
  // the turn's own opening event goes with it
  return events.slice(0, i > 0 && events[i - 1].type === 'turn.start' ? i - 1 : i);
}

/** A cut at that message; later: the messages after it that go with it */
function makeCut(events, prompt) {
  const at = events.indexOf(prompt);
  return { uuid: prompt.payload.uuid, text: prompt.payload.text, later: new Set(events.slice(at + 1).filter((e) => e.type === 'message.user').map((e) => e.payload.uuid)) };
}

module.exports = { rewindStep, rewindsTo, findPrompt, cutEvents, makeCut, flat };
