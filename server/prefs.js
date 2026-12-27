'use strict';
/**
 * What the computer and the phones share about how you use TAKT: saved prompts and pinned conversations.
 *   GET  /api/prefs                       { prompts: [{ id, text }], pins: ["<nodeId>|<conversation id>"] }
 *   POST /api/prefs  { prompts }          the whole list, in its order
 *   POST /api/prefs  { pin: "<nodeId>|<conversation id>", on }
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_PROMPTS = 60;
const MAX_TEXT = 8000;
const MAX_PINS = 200;
const FIRST = ['继续', '先说方案，不要改代码', '跑一遍测试，通过后提交'];

function cleanPrompts(list) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const text = String((p && p.text) || '').trim().slice(0, MAX_TEXT);
    if (!text || seen.has(text) || out.length >= MAX_PROMPTS) continue;
    seen.add(text);
    out.push({ id: /^[\w-]{1,40}$/.test(p.id || '') ? p.id : crypto.randomUUID().slice(0, 8), text });
  }
  return out;
}

const cleanPin = (s) => (typeof s === 'string' && /^[^|\s]{1,80}\|[\w.-]{1,120}$/.test(s) ? s : '');

function createPrefs({ file, sendJson, readJsonBody }) {
  let data = null;

  function load() {
    if (data) return data;
    let o = null;
    try {
      o = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; // unreadable for now: never overwrite it with the defaults
    }
    data = {
      prompts: o && Array.isArray(o.prompts) ? cleanPrompts(o.prompts) : cleanPrompts(FIRST.map((text) => ({ text }))),
      pins: ((o && Array.isArray(o.pins) && o.pins) || []).map(cleanPin).filter(Boolean).slice(0, MAX_PINS),
    };
    return data;
  }

  function save(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    data = next;
  }

  function change(body) {
    const cur = load();
    if (Array.isArray(body.prompts)) save({ ...cur, prompts: cleanPrompts(body.prompts) });
    else if (cleanPin(body.pin)) {
      const rest = cur.pins.filter((p) => p !== body.pin);
      save({ ...cur, pins: body.on === true ? [body.pin, ...rest].slice(0, MAX_PINS) : rest });
    } else return false;
    return true;
  }

  async function handleHttp(req, res) {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...load() });
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    const ok = change((await readJsonBody(req)) || {});
    return sendJson(res, ok ? 200 : 400, ok ? { ok: true, ...load() } : { ok: false, error: '没有可保存的内容' });
  }

  return { get: load, change, handleHttp };
}

module.exports = { createPrefs, cleanPrompts };
