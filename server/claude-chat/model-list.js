'use strict';
/**
 * The models offered in the conversation's model menu, by version. Claude Code keeps the ids it knows in its own
 * ~/.claude.json (its price table); a node whose Claude Code has no such table gets the list below. Picking one
 * types `/model <id>`, the same as in the terminal.
 */

const FALLBACK_IDS = [
  'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5',
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-haiku-5-5',
];
const LINES = ['opus', 'sonnet', 'fable', 'haiku'];
const SHOWN_PER_LINE = 2; // older ones sit under 更多型号
const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function parseModelId(id) {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(String(id || ''));
  return m ? { id: m[0], line: m[1], major: Number(m[2]), minor: Number(m[3] || 0), dated: /-\d{8}$/.test(m[0]) } : null;
}

function modelList(knownIds) {
  const parse = (ids) => (Array.isArray(ids) ? ids : []).map(parseModelId).filter(Boolean);
  let known = parse(knownIds);
  if (!known.length) known = parse(FALLBACK_IDS);
  const byVersion = new Map();
  for (const m of known) {
    const k = `${m.line}:${m.major}.${m.minor}`;
    if (!byVersion.has(k) || byVersion.get(k).dated) byVersion.set(k, m);
  }
  const rank = (l) => (LINES.includes(l) ? LINES.indexOf(l) : LINES.length);
  const sorted = [...byVersion.values()].sort((a, b) =>
    rank(a.line) - rank(b.line) || a.line.localeCompare(b.line) || b.major - a.major || b.minor - a.minor);
  const count = {};
  return [{ id: 'default', name: '默认（由 Claude Code 决定）', line: '', efforts: ALL_EFFORTS }].concat(sorted.map((m) => {
    count[m.line] = (count[m.line] || 0) + 1;
    return {
      id: m.id,
      name: `${m.line[0].toUpperCase()}${m.line.slice(1)} ${m.major}${m.minor ? `.${m.minor}` : ''}`,
      line: m.line,
      latest: count[m.line] === 1,
      older: count[m.line] > SHOWN_PER_LINE,
      efforts: m.line === 'haiku' ? ['low', 'medium', 'high'] : ALL_EFFORTS,
    };
  }));
}

module.exports = { modelList, parseModelId };
