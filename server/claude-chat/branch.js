'use strict';

// Which records of a transcript file belong to the conversation a tab's terminal shows.
//
// One .jsonl can hold several branches: a rewind (Esc Esc) leaves the old turns in the file, and two
// processes on one conversation (a second window, a later --resume) both append to it. Claude Code links
// every record to the one before it (parentUuid; across a compaction through logicalParentUuid) and stamps
// the process run that wrote it (session_id). The branch shown is the chain that ends at the newest record
// of the tab's own process; parallel tool results and other side records hanging off that chain stay,
// other branches (they start with a prompt, or come from another run) are left out.

function recParent(r) {
  return (r && (r.parentUuid || r.lp || r.logicalParentUuid)) || '';
}

function recSid(r) {
  return (r && (r.sid || r.session_id)) || '';
}

const NOT_A_PROMPT_RE = /^\s*(?:\[Request interrupted by user|<(?:task-notification|local-command-std|bash-std|teammate-message)\b)/;

// A prompt typed by a person: where a new branch starts
function isHumanPrompt(r) {
  if (!r || r.type !== 'user' || r.isMeta) return false;
  const origin = r.originKind || (r.origin && r.origin.kind) || '';
  if (origin && origin !== 'human') return false;
  const c = r.message && r.message.content;
  if (typeof c === 'string') return Boolean(c.trim()) && !NOT_A_PROMPT_RE.test(c);
  if (!Array.isArray(c)) return false;
  let text = false;
  for (const b of c) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'tool_result') return false;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      if (NOT_A_PROMPT_RE.test(b.text)) return false;
      text = true;
    } else if (b.type === 'image') {
      text = true;
    }
  }
  return text;
}

function newState(runId, since = 0) {
  return {
    runId: runId || '',
    since, // the process started here: older records are history it resumed, whoever wrote them
    accepted: new Set(),
    rejected: new Set(),
    order: new Map(),
    n: 0,
    lastPromptIdx: -1,
    head: '', // parent of the oldest record of the branch read so far ('' once the start is reached)
    leaf: '',
  };
}

function mark(st, r, ok) {
  if (ok) {
    st.accepted.add(r.uuid);
    st.order.set(r.uuid, st.n);
    if (isHumanPrompt(r)) st.lastPromptIdx = st.n;
    st.n += 1;
    if (r.type !== 'link') st.leaf = r.uuid;
  } else {
    st.rejected.add(r.uuid);
  }
}

// chain from `leaf` up through the records at hand; returns { chain, head }
function walkChain(byUuid, leaf) {
  const chain = new Set();
  let head = '';
  let r = leaf;
  while (r && !chain.has(r.uuid)) {
    chain.add(r.uuid);
    const p = recParent(r);
    if (!p) { head = ''; break; }
    const pr = byUuid.get(p);
    if (!pr) { head = p; break; }
    r = pr;
  }
  return { chain, head };
}

// Off-chain record: kept when it hangs off kept records and does not start a branch of its own
function sideRecordOk(r, st, byUuid) {
  const sid = recSid(r);
  const accepted = st.accepted;
  if (st.runId && sid && sid !== st.runId && !(st.since && Date.parse(r.timestamp) < st.since)) return false;
  if (isHumanPrompt(r)) return false;
  const p = recParent(r);
  if (!p) return false;
  if (accepted.has(p)) return true;
  return !byUuid.has(p); // its parent is older than what was read: assume it belongs
}

function filterWith(records, chain, st) {
  const byUuid = new Map();
  for (const r of records) if (r && r.uuid) byUuid.set(r.uuid, r);
  const out = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    if (!r.uuid) { out.push(r); continue; } // metadata lines (mode, title, cost)
    const ok = chain.has(r.uuid) || sideRecordOk(r, st, byUuid);
    mark(st, r, ok);
    if (ok && r.type !== 'link') out.push(r);
  }
  return out;
}

/**
 * A fresh read of the end of the file. run: the tab's process ({ runId }) or null when unknown, then the
 * newest record decides the branch (a rewind still drops the abandoned turns).
 */
function selectSnapshot(records, run) {
  const list = Array.isArray(records) ? records : [];
  const runId = (run && run.runId) || '';
  const st = newState(runId, run && Number(run.startedAt) > 0 ? Number(run.startedAt) - 5000 : 0);
  const byUuid = new Map();
  for (const r of list) if (r && r.uuid) byUuid.set(r.uuid, r);
  let leaf = null;
  // what the user sends carries no session_id in newer versions: a prompt after the run's last record is its own
  // while its process works on it, unless another run wrote after it
  const own = !runId || (run.ahead ? 0 : run.status === 'idle' ? Number(run.statusUpdatedAt || 0) + 2000 : Infinity);
  for (let i = list.length - 1; i >= 0 && !leaf; i--) {
    const r = list[i];
    if (!r || !r.uuid) continue;
    if (!runId || recSid(r) === runId || (!recSid(r) && isHumanPrompt(r) && Date.parse(r.timestamp) <= own)) leaf = r;
  }
  for (let i = list.length - 1; i >= 0 && !leaf; i--) {
    if (list[i] && list[i].uuid) leaf = list[i];
  }
  if (!leaf) {
    return { records: list.filter((r) => r && r.type !== 'link'), state: st };
  }
  const { chain, head } = walkChain(byUuid, leaf);
  st.head = head;
  const out = filterWith(list, chain, st);
  return { records: out, state: st };
}

/**
 * Records appended since the last read. rewind: a prompt that continues from before the previous prompt
 * (the user rewound): the caller re-reads so the abandoned turns disappear.
 */
function acceptIncrement(st, records) {
  const out = [];
  let rewind = false;
  for (const r of (Array.isArray(records) ? records : [])) {
    if (!r || typeof r !== 'object') continue;
    if (!r.uuid) { out.push(r); continue; }
    if (st.accepted.has(r.uuid) || st.rejected.has(r.uuid)) continue;
    const sid = recSid(r);
    const p = recParent(r);
    let ok;
    if (st.runId && sid) ok = sid === st.runId;
    else ok = !(p && st.rejected.has(p));
    if (ok && isHumanPrompt(r) && p && st.order.has(p) && st.order.get(p) < st.lastPromptIdx) rewind = true;
    mark(st, r, ok);
    if (ok && r.type !== 'link') out.push(r);
  }
  return { records: out, rewind };
}

/**
 * A page the node already cut out of the branch (the turn index, remote-jsonl.js): every record of it is
 * accepted as it is; only the bookkeeping for later increments (order, last prompt, leaf) is set up.
 */
function stateFromPage(records, run) {
  const list = Array.isArray(records) ? records : [];
  const st = newState((run && run.runId) || '', run && Number(run.startedAt) > 0 ? Number(run.startedAt) - 5000 : 0);
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    if (r.uuid) mark(st, r, true);
    if (r.type !== 'link') out.push(r);
  }
  return { records: out, state: st };
}

/** An older page of the same file: continues the branch upward from where the newer pages stopped. */
function selectOlder(st, records) {
  const list = Array.isArray(records) ? records : [];
  if (!st || !st.head) return { records: [], done: Boolean(st) };
  const byUuid = new Map();
  for (const r of list) if (r && r.uuid) byUuid.set(r.uuid, r);
  const start = byUuid.get(st.head);
  if (!start) return { records: [], done: false };
  const { chain, head } = walkChain(byUuid, start);
  st.head = head;
  const out = filterWith(list, chain, newState(st.runId, st.since));
  return { records: out, done: !head };
}

module.exports = { selectSnapshot, acceptIncrement, selectOlder, stateFromPage, isHumanPrompt };
