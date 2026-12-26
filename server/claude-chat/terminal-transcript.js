'use strict';

const MAX_TOOL_RESULT_CHARS = 16000;

function clipText(str, max = MAX_TOOL_RESULT_CHARS) {
  const s = typeof str === 'string' ? str : String(str == null ? '' : str);
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.65);
  const tail = max - head;
  return `${s.slice(0, head)}\n… [已截断 ${s.length - max} 字符] …\n${s.slice(-tail)}`;
}

function extractToolResultContent(rawContent) {
  const images = [];
  if (typeof rawContent === 'string') {
    return { output: clipText(rawContent), images };
  }
  if (!Array.isArray(rawContent)) {
    if (rawContent == null) return { output: '', images };
    try {
      return { output: clipText(JSON.stringify(rawContent, null, 2)), images };
    } catch {
      return { output: clipText(String(rawContent)), images };
    }
  }
  const parts = [];
  for (const b of rawContent) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'image' && b.source && typeof b.source === 'object') {
      const src = b.source;
      if (src.type === 'base64' && typeof src.data === 'string') {
        images.push({
          mediaType: src.media_type || 'image/png',
          dataUrl: `data:${src.media_type || 'image/png'};base64,${src.data}`,
        });
      } else if (src.type === 'takt_ref') {
        images.push({
          off: src.off,
          idx: src.idx,
          mt: src.mt || src.media_type || 'image/png',
          u: src.u || src.uuid || '',
        });
      }
    }
  }
  return { output: clipText(parts.join('\n')), images };
}

const NOISE_TAGS = [
  'command-name',
  'command-message',
  'command-args',
  'local-command-caveat',
  'system-reminder',
  'tools-used-before-summary',
];
const NOISE_RE = new RegExp(`<(${NOISE_TAGS.join('|')})>[\\s\\S]*?<\\/\\1>`, 'g');

function stripNoise(s) {
  return String(s || '')
    .replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, (_, cmd) => `! ${cmd.trim()}`)
    .replace(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/g, '')
    .replace(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/g, '')
    .replace(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/g, '')
    .replace(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/g, '')
    .replace(NOISE_RE, '')
    .replace(/\[Request interrupted by user[^\]]*\]/g, '')
    .trim();
}

const INTERRUPT_RE = /\[Request interrupted by user( for tool use)?[^\]]*\]/;

function readBashOutput(raw) {
  const s = String(raw || '');
  if (!/<bash-std(?:out|err)>/.test(s)) return null;
  const out = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(s);
  const err = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/.exec(s);
  return { stdout: out ? out[1].replace(/\s+$/, '') : '', stderr: err ? err[1].replace(/\s+$/, '') : '' };
}

function decodeEntities(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// Code Mode: REPL answers "(dispatched #N)" and the script's output arrives later inside a Poll result as
// <event kind="repl-eval" eval="N">…<log>…</log><result>…</result> (or <error>)…</event>
function readReplEvents(text) {
  const evs = [];
  const re = /<event\b([^>]*)>([\s\S]*?)<\/event>/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const attrs = m[1];
    if (!/\bkind="repl-eval"/.test(attrs)) continue;
    const n = /\beval="(\d+)"/.exec(attrs);
    if (!n) continue;
    const body = m[2];
    const logs = [];
    const lre = /<log>([\s\S]*?)<\/log>/g;
    let lm;
    while ((lm = lre.exec(body)) !== null) logs.push(decodeEntities(lm[1]));
    const res = /<result>([\s\S]*?)<\/result>/.exec(body);
    const err = /<error>([\s\S]*?)<\/error>/.exec(body);
    evs.push({
      evalNo: n[1],
      logs,
      result: res ? decodeEntities(res[1]) : '',
      error: err ? decodeEntities(err[1]) : '',
    });
  }
  return evs;
}

function readHookErrors(obj) {
  const errs = Array.isArray(obj.hookErrors) ? obj.hookErrors : [];
  const texts = errs.map((e) => (typeof e === 'string' ? e : (e && (e.error || e.message || e.stderr)) || '')).map((x) => String(x).trim()).filter(Boolean);
  if (obj.preventedContinuation) texts.push(`Stop hook 阻止了继续${obj.stopReason ? `：${obj.stopReason}` : ''}`);
  return texts;
}

// colours and links that commands such as /context print for the terminal
const ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;:?]*[ -/]*[@-~]/g;

function extractLocalCommandOutputs(raw) {
  const notices = [];
  const s = String(raw || '');
  const re = /<(local-command-stdout|local-command-stderr)>([\s\S]*?)(?:<\/\1>|$)/g; // a long output is cut before its end tag
  let m;
  while ((m = re.exec(s)) !== null) {
    const text = m[2].replace(ANSI_RE, '').replace(/^\s*\n|\s+$/g, '').replace(/^ (?=\S)/, '');
    if (text) notices.push({ text, isError: m[1] === 'local-command-stderr' });
  }
  return notices;
}

function readXmlTag(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(String(xml || ''));
  return m ? m[1].trim() : '';
}

function formatTaskNotification(body) {
  const taskId = readXmlTag(body, 'task-id');
  const toolUseId = readXmlTag(body, 'tool-use-id');
  const rawStatus = readXmlTag(body, 'status').toLowerCase();
  const summary = readXmlTag(body, 'summary');
  const outputFile = readXmlTag(body, 'output-file');
  const usageXml = readXmlTag(body, 'usage');
  const toolUses = readXmlTag(usageXml, 'tool_uses');
  const durationMs = Number(readXmlTag(usageXml, 'duration_ms') || 0);

  // the summary names what ended: Background command "…" failed with exit code 1 / Agent "…" finished /
  // MCP task x1 (server/tool) completed. / Monitor "…" stream ended
  const said = /^(Background command|Agent|Monitor|MCP task)\s+(?:"([\s\S]*)"|(\S+(?: \([^)]*\))?))\s*([^"]*)$/.exec(decodeEntities(summary));
  const KINDS = { 'Background command': '后台命令', Agent: '子代理', Monitor: '监听', 'MCP task': 'MCP 任务' };
  const what = said ? KINDS[said[1]] : (toolUses ? '子代理' : '后台任务');
  const exit = said && /exit code (-?\d+)/.exec(said[4]);
  const why = said && /^failed:\s*([\s\S]+)/.exec(said[4]);
  const failed = rawStatus === 'failed' || rawStatus === 'error';
  let statusLabel = `${what}更新`;
  if (rawStatus === 'completed') statusLabel = `${what}${said && said[1] === 'Monitor' ? '结束' : '完成'}`;
  else if (failed) statusLabel = `${what}失败${exit ? `（退出码 ${exit[1]}）` : ''}`;
  else if (rawStatus === 'killed' || rawStatus === 'stopped') statusLabel = `${what}已停止`;
  const name = said ? `${String(said[2] || said[3]).replace(/\s+/g, ' ').trim()}${why ? `：${why[1].trim()}` : ''}` : summary;

  const metaParts = [];
  if (toolUses && /^\d+$/.test(toolUses)) metaParts.push(`${toolUses} 次工具`);
  if (Number.isFinite(durationMs) && durationMs > 0) {
    metaParts.push(durationMs >= 1000 ? `${Math.round(durationMs / 1000)}s` : `${Math.round(durationMs)}ms`);
  }

  const noticeText = `${statusLabel}${name ? ` · ${name}` : ''}${metaParts.length ? `（${metaParts.join(' · ')}）` : ''}`;
  return {
    taskId,
    toolUseId,
    status: rawStatus || 'completed',
    summary,
    outputFile,
    noticeText,
    failed,
  };
}

function extractSystemUserEnvelopes(raw) {
  const taskEvents = [];
  const systemNotices = [];
  let strippedText = String(raw || '');

  strippedText = strippedText.replace(/<task-notification>([\s\S]*?)<\/task-notification>/gi, (_, body) => {
    taskEvents.push(formatTaskNotification(body));
    return '';
  });

  strippedText = strippedText.replace(/<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>/gi, (_, attrs, body) => {
    const idMatch = /\bteammate_id\s*=\s*["']([^"']*)["']/i.exec(attrs || '');
    const sumMatch = /\bsummary\s*=\s*["']([^"']*)["']/i.exec(attrs || '');
    const id = idMatch ? idMatch[1].trim() : '';
    const rawBody = String(body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const bodySummary = (sumMatch ? sumMatch[1].trim() : '') || (rawBody.length > 100 ? `${rawBody.slice(0, 99)}…` : rawBody);
    systemNotices.push({
      kind: 'task',
      text: `协作成员消息${id ? ` · ${id}` : ''}${bodySummary ? `：${bodySummary}` : ''}`,
    });
    return '';
  });

  return { strippedText, taskEvents, systemNotices };
}

function parseTs(raw, fallback = Date.now()) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

function resolveMaxContextTokens(model, totalTokens = 0) {
  const s = String(model || '').trim();
  if (/1m/i.test(s) || Number(totalTokens || 0) > 200000) return 1000000;
  if (!/haiku/i.test(s) && (/(?:^|-)claude-(?:opus|sonnet)-[5-9]/i.test(s) || /^(?:opus|sonnet)$/i.test(s))) {
    return 1000000;
  }
  return 200000;
}

function buildContextUsage(usage, model) {
  if (!usage || typeof usage !== 'object') return null;
  const input = Number(usage.input_tokens || 0);
  const cacheRead = Number(usage.cache_read_input_tokens || 0);
  const cacheCreate = Number(usage.cache_creation_input_tokens || 0);
  const totalTokens = input + cacheRead + cacheCreate;
  if (totalTokens <= 0) return null;
  const rawMaxTokens = resolveMaxContextTokens(model, totalTokens);
  const percentage = Math.min(100, Math.max(0, Math.round((totalTokens / rawMaxTokens) * 100)));
  return {
    percentage,
    totalTokens,
    rawMaxTokens,
    fromJsonl: true,
    categories: [
      { name: '直传输入', tokens: input },
      { name: '缓存读取', tokens: cacheRead },
      { name: '缓存写入', tokens: cacheCreate },
    ],
  };
}

// Plumbing of Code Mode / deferred tools: never shown
const HIDDEN_INTERNAL_TOOLS = new Set(['ToolSearch', 'searchTools', 'describeTool', 'Poll']);
// Code Mode runs all real work through REPL: shown as one light "执行脚本" row, so the turn shows that work
// was done and the prose before and after it stays two blocks
const COMPACT_INTERNAL_TOOLS = new Set(['REPL']);
const COMPACT_TOOL_CHARS = 6000;

function compactInternalInput(input) {
  const inp = input && typeof input === 'object' ? input : {};
  const out = {};
  if (typeof inp.description === 'string') out.description = inp.description.slice(0, 300);
  if (typeof inp.code === 'string') out.code = clipText(inp.code, COMPACT_TOOL_CHARS);
  return out;
}

// "/model opus" typed into Claude Code is stored as <command-name>/model</command-name><command-args>opus</command-args>
function extractSlashCommand(raw) {
  const s = String(raw || '');
  const nm = /<command-name>([\s\S]*?)<\/command-name>/.exec(s);
  if (!nm) return '';
  const name = nm[1].trim();
  if (!name) return '';
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(s);
  return [name.startsWith('/') ? name : `/${name}`, args ? args[1].trim() : ''].filter(Boolean).join(' ');
}

// The same prompt recorded twice in a row within this window is one message; anything else is told apart
// by uuid, so two identical prompts sent on purpose both show
const USER_DUP_WINDOW_MS = 2000;

/**
 * existingToolNames / existingSeenMsgIds are updated in place (incremental parsing of a live transcript);
 * carry holds the open turn and the last user message between incremental calls, so a turn_duration
 * line that arrives in its own chunk still closes the turn with its full token counts.
 */
function parseJsonlRecordsToEvents(records, {
  startSeq = 1,
  idPrefix = 'hist',
  existingToolNames,
  existingSeenMsgIds,
  carry = null,
} = {}) {
  const events = [];
  let seq = startSeq;
  const toolNameById = existingToolNames instanceof Map ? existingToolNames : new Map();
  const seenMsgIds = existingSeenMsgIds instanceof Set ? existingSeenMsgIds : new Set();
  const emittedByMsg = new Map();
  const emittedUserTexts = [];
  const seenUserUuids = new Set();

  let openTurn = (carry && carry.openTurn) || null;
  let lastUser = (carry && carry.lastUser) || null; // { text, ts } of the previous user record, reset by any reply
  let ended = Boolean(carry && carry.ended); // a turn_duration closed the last run: output after it is a new run
  let pendingBash = (carry && carry.pendingBash) || null; // "! cmd" typed in the terminal, waiting for its output
  const replByEval = carry && carry.replByEval instanceof Map ? carry.replByEval : new Map();
  const replOpen = carry && carry.replOpen instanceof Set ? carry.replOpen : new Set(); // scripts still running

  const push = (type, payload, ts, suffix = '') => {
    const ev = {
      id: `${idPrefix}-${seq}${suffix ? `-${suffix}` : ''}`,
      seq: seq++,
      ts,
      type,
      payload,
    };
    events.push(ev);
    return ev;
  };

  const flushTurnStats = (ts, durationOverrideMs = null) => {
    if (!openTurn) return;
    if (openTurn.requests > 0 || openTurn.outputTokens > 0) {
      const durationMs = typeof durationOverrideMs === 'number' && durationOverrideMs >= 0
        ? durationOverrideMs
        : Math.max(0, (openTurn.lastTs || ts) - openTurn.startedAt);
      push('turn.stats', {
        durationMs,
        apiMs: 0,
        ttftMs: null,
        requests: openTurn.requests || 1,
        inputTokens: openTurn.inputTokens,
        outputTokens: openTurn.outputTokens,
        cacheReadTokens: openTurn.cacheReadTokens,
        cacheCreationTokens: openTurn.cacheCreationTokens,
        costUsd: null,
        model: openTurn.model || '',
        stopReason: 'end_turn',
      }, ts, 'stats');
    }
    openTurn = null;
  };

  const newOpenTurn = (ts, model = '') => ({ startedAt: ts, lastTs: ts, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, model });

  // A run nobody typed a prompt for (cron, a background task finishing, Claude continuing on its own)
  const startAutoTurn = (origin, label, ts, detail = '') => {
    flushTurnStats(ts);
    push('turn.start', { origin, label: String(label || '').slice(0, 300), detail: String(detail || '').slice(0, 600) }, ts);
    openTurn = newOpenTurn(ts);
    ended = false;
    lastUser = null;
  };

  const emitUser = (text, uuid, ts, images = [], extra = null) => {
    const dupByUuid = Boolean(uuid) && seenUserUuids.has(uuid);
    const dupByText = images.length === 0 && lastUser && lastUser.text === text
      && Math.abs(ts - lastUser.ts) <= USER_DUP_WINDOW_MS;
    if (uuid) seenUserUuids.add(uuid);
    if (dupByUuid || dupByText) return false;
    flushTurnStats(ts);
    lastUser = { text, ts };
    ended = false;
    emittedUserTexts.push({ text, ts });
    openTurn = newOpenTurn(ts);
    push('message.user', { uuid: uuid || '', text, images: images.slice(0, 12), ...(extra || {}) }, ts);
    return true;
  };

  const meta = {
    permissionMode: '',
    model: '',
    effort: '',
    modelTs: 0,
    title: '',
    totalCostUsd: null,
    modelUsage: null,
    contextUsage: null,
  };

  for (let i = 0; i < (Array.isArray(records) ? records.length : 0); i++) {
    const obj = records[i];
    if (!obj || typeof obj !== 'object') continue;
    const t = obj.type;
    const ts = parseTs(obj.timestamp);
    if (t === 'link') continue; // a record that only keeps the conversation tree connected

    if (t === 'permission-mode' && obj.permissionMode) {
      meta.permissionMode = String(obj.permissionMode);
      push('native.mode', { permissionMode: meta.permissionMode }, ts);
      continue;
    }
    if ((t === 'custom-title' || t === 'ai-title') && (obj.customTitle || obj.aiTitle)) {
      meta.title = String(obj.customTitle || obj.aiTitle);
      continue;
    }
    if (t === 'cost-state') {
      if (typeof obj.totalCostUSD === 'number') meta.totalCostUsd = obj.totalCostUSD;
      if (obj.modelUsage && typeof obj.modelUsage === 'object') meta.modelUsage = obj.modelUsage;
      continue;
    }

    if (t === 'system') {
      const sub = obj.subtype;
      if (sub === 'compact_boundary') {
        meta.contextUsage = null;
        const cm = obj.compactMetadata && typeof obj.compactMetadata === 'object' ? obj.compactMetadata : {};
        // an automatic compaction happens in the middle of a turn, which goes on after it
        if (cm.trigger === 'manual') flushTurnStats(ts);
        push('native.compact', {
          status: 'completed',
          trigger: cm.trigger || 'auto',
          preTokens: Number(cm.preTokens || cm.pre_tokens || 0),
        }, ts);
      } else if (sub === 'turn_duration') {
        flushTurnStats(ts, Number(obj.durationMs || 0));
        ended = true;
      } else if (sub === 'local_command' && typeof obj.content === 'string') {
        // slash commands typed in the terminal (/model, /usage, /restart …) and what they printed
        const slash = extractSlashCommand(obj.content);
        if (slash) emitUser(slash, obj.uuid, ts, [], { command: true });
        for (const n of extractLocalCommandOutputs(obj.content)) {
          push('native.notice', { kind: n.isError ? 'command-error' : 'command', text: n.text }, ts);
        }
      } else if (sub === 'scheduled_task_fire') {
        startAutoTurn('cron', String(obj.content || '定时任务').trim(), ts, typeof obj.prompt === 'string' ? obj.prompt : '');
      } else if (sub === 'away_summary' && obj.content) {
        push('native.notice', { kind: 'recap', text: String(obj.content).trim() }, ts);
      } else if (sub === 'stop_hook_summary') {
        for (const text of readHookErrors(obj)) push('native.notice', { kind: 'hook-error', text }, ts);
      } else if (sub === 'api_error') {
        const err = obj.error && typeof obj.error === 'object' ? (obj.error.message || (obj.error.error && obj.error.error.message) || '') : String(obj.error || '');
        const retry = Number(obj.retryInMs || 0) > 0 ? `，${Math.round(Number(obj.retryInMs) / 1000)} 秒后重试${obj.retryAttempt ? `（第 ${obj.retryAttempt}${obj.maxRetries ? `/${obj.maxRetries}` : ''} 次）` : ''}` : '';
        push('native.notice', { kind: 'error', text: `API 错误${err ? `：${String(err).slice(0, 300)}` : ''}${retry}` }, ts);
      } else if (sub === 'informational' && obj.content && !obj.isMeta) {
        const text = String(obj.content).trim();
        const unknown = /^Unknown (?:slash )?command:\s*(\/\S+)/i.exec(text);
        if (unknown) {
          // the only trace of what was typed: shown as the command with its error
          emitUser(unknown[1], obj.uuid, ts, [], { command: true });
          push('native.notice', { kind: 'command-error', text: '没有这个命令' }, ts);
        } else if (text && !/^Code Mode is on,/i.test(text)) {
          push('native.notice', { kind: 'info', text }, ts);
        }
      }
      continue;
    }

    if (obj.isSidechain || obj.isCompactSummary || obj.isVisibleInTranscriptOnly) continue;

    if (t === 'user') {
      const msg = obj.message;
      const content = msg && msg.content;
      const textParts = [];
      const userImages = [];
      const taskEvents = [];
      const systemNotices = [];
      const commandNotices = [];
      const bashOuts = [];
      const originKind = obj.originKind || (obj.origin && obj.origin.kind) || '';
      if (!obj.isMeta && originKind && originKind !== 'human' && !openTurn) {
        startAutoTurn(originKind === 'task-notification' ? 'task' : 'auto', originKind === 'task-notification' ? '后台任务结束，Claude 继续' : 'Claude 自动继续', ts);
      }

      const processUserText = (rawStr) => {
        const slash = extractSlashCommand(rawStr);
        if (slash) textParts.push(slash);
        const env = extractSystemUserEnvelopes(rawStr);
        if (env.taskEvents.length) taskEvents.push(...env.taskEvents);
        if (env.systemNotices.length) systemNotices.push(...env.systemNotices);
        commandNotices.push(...extractLocalCommandOutputs(env.strippedText));
        const im = INTERRUPT_RE.exec(env.strippedText);
        if (im) systemNotices.push({ kind: 'interrupt', text: im[1] ? '已中断：工具调用被取消' : '已中断' });
        const bo = readBashOutput(env.strippedText);
        if (bo) bashOuts.push(bo);
        const bi = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(env.strippedText);
        if (bi) pendingBash = { command: bi[1].trim(), uuid: obj.uuid || '' };
        const clean = stripNoise(env.strippedText);
        if (!clean) return;
        if (/^This session is being continued from a previous conversation that ran out of context\./i.test(clean)) {
          systemNotices.push({ kind: 'info', text: '已从压缩上下文继续对话' });
          return;
        }
        textParts.push(clean);
      };

      if (typeof content === 'string') {
        processUserText(content);
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'tool_result' && b.tool_use_id) {
            const toolUseId = String(b.tool_use_id);
            const toolName = toolNameById.get(toolUseId) || '';
            if (toolName === 'Poll') {
              // the output of earlier REPL scripts: shown on their own rows
              for (const re of readReplEvents(extractToolResultContent(b.content).output)) {
                const replId = replByEval.get(re.evalNo);
                if (!replId) continue;
                replOpen.delete(re.evalNo);
                const body = [re.logs.join('\n'), re.error || re.result].filter((x) => x && x.trim()).join('\n');
                push('tool.result', {
                  toolUseId: replId,
                  output: clipText(body || '（完成，无输出）', COMPACT_TOOL_CHARS),
                  isError: Boolean(re.error),
                  images: [],
                  parentToolUseId: null,
                }, ts);
              }
            }
            if (toolName === 'Poll' && replOpen.size) {
              // "2 evals still pending: #12 running for 3s; …": a script not named there has ended although its
              // result can't be read (a long answer arrives clipped)
              const polled = extractToolResultContent(b.content).output;
              const still = new Set(Array.from(polled.matchAll(/#(\d+) (?:running|waiting|queued|detached)/g), (x) => x[1]));
              if (/kind="repl-(?:eval|status)"/.test(polled)) {
                for (const no of Array.from(replOpen)) {
                  if (still.has(no)) continue;
                  replOpen.delete(no);
                  push('tool.result', { toolUseId: replByEval.get(no), output: '（完成）', isError: false, images: [], parentToolUseId: null }, ts);
                }
              }
            }
            if (HIDDEN_INTERNAL_TOOLS.has(toolName)) continue;
            const extracted = extractToolResultContent(b.content);
            const output = COMPACT_INTERNAL_TOOLS.has(toolName) ? clipText(extracted.output, COMPACT_TOOL_CHARS) : extracted.output;
            if (toolName === 'REPL') {
              const dm = /^\s*\(dispatched #(\d+)\)/.exec(output);
              if (dm) {
                // only sent off: it runs until a Poll brings its result
                replByEval.set(dm[1], toolUseId);
                replOpen.add(dm[1]);
                push('tool.pending', { toolUseId }, ts);
                continue;
              }
            }
            const { images } = extracted;
            push('tool.result', {
              toolUseId,
              output,
              isError: Boolean(b.is_error),
              images,
              parentToolUseId: null,
              // the output was clipped: the record's byte offset, to fetch it whole when the step is opened
              ...(Number.isInteger(b.full) && b.full >= 0 ? { fullOff: b.full } : {}),
            }, ts);

            if (toolName === 'AskUserQuestion') {
              const answers = obj.toolUseResult && typeof obj.toolUseResult.answers === 'object'
                ? obj.toolUseResult.answers
                : null;
              push('approval.resolved', {
                approvalId: `hist-${toolUseId}`,
                toolUseId,
                toolName,
                decision: b.is_error ? 'deny' : 'allow',
                answers: answers || undefined,
              }, ts);
            } else if (toolName === 'ExitPlanMode') {
              push('approval.resolved', {
                approvalId: `hist-${toolUseId}`,
                toolUseId,
                toolName,
                decision: b.is_error ? 'reject' : 'approve',
              }, ts);
            }
          } else if (b.type === 'text' && typeof b.text === 'string') {
            processUserText(b.text);
          } else if (b.type === 'image' && b.source && b.source.type === 'takt_ref') {
            const s = b.source;
            userImages.push({ off: s.off, idx: s.idx, mt: s.mt || 'image/png', u: s.u || obj.uuid || '' });
          }
        }
      }

      for (const te of taskEvents) {
        if (te.toolUseId) {
          push('tool.task', {
            taskId: te.taskId || '',
            toolUseId: te.toolUseId,
            status: te.status || 'completed',
            summary: te.summary || '',
            outputFile: te.outputFile || '',
          }, ts);
        }
        push('native.notice', { kind: 'task', text: te.noticeText, ...(te.failed ? { failed: true } : {}) }, ts);
      }
      for (const sn of systemNotices) {
        push('native.notice', sn, ts);
      }
      for (const n of commandNotices) {
        push('native.notice', { kind: n.isError ? 'command-error' : 'command', text: n.text }, ts);
      }

      if (!obj.isMeta && (textParts.length > 0 || userImages.length > 0)) {
        emitUser(textParts.join('\n\n'), obj.uuid, ts, userImages);
      }
      // "! cmd" run in the terminal's bash mode: one Bash row with what it printed
      for (const bo of bashOuts) {
        const output = [bo.stdout, bo.stderr].filter(Boolean).join('\n');
        if (pendingBash) {
          const toolUseId = `bang-${pendingBash.uuid || obj.uuid || seq}`;
          const input = { command: pendingBash.command };
          toolNameById.set(toolUseId, 'Bash');
          push('tool.requested', { toolUseId, toolName: 'Bash', input, parentToolUseId: null }, ts);
          push('tool.result', { toolUseId, output: clipText(output), isError: Boolean(bo.stderr && !bo.stdout), images: [], parentToolUseId: null }, ts);
          pendingBash = null;
        } else if (output) {
          push('native.notice', { kind: 'command', text: output }, ts);
        }
      }
      continue;
    }

    if (t === 'assistant' && obj.message && typeof obj.message === 'object') {
      if (obj.isMeta) continue;
      const m = obj.message;
      if (obj.isApiErrorMessage) {
        // "You've hit your limit", "API Error: …": written by Claude Code, not an answer from the model
        const parts = typeof m.content === 'string' ? [m.content] : (Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text) : []);
        const message = parts.map((x) => String(x || '').trim()).filter(Boolean).join('\n') || 'API 错误';
        lastUser = null;
        push('run.error', { message: clipText(message, 2000), kind: String(obj.apiError || 'api_error') }, ts);
        continue;
      }
      if (!openTurn && ended && !obj.isVirtual) startAutoTurn('auto', 'Claude 自动继续', ts);
      const mid = m.id || obj.uuid || `asst-${i}`;
      const rawModel = obj.requestedModel || m.model;
      if (typeof rawModel === 'string' && rawModel && !rawModel.startsWith('<')) {
        meta.model = rawModel;
        meta.modelTs = ts;
      }
      if (typeof obj.effort === 'string' && obj.effort) {
        meta.effort = obj.effort;
      } else if (typeof obj.perTurnEffort === 'string' && obj.perTurnEffort) {
        meta.effort = obj.perTurnEffort;
      }

      if (!openTurn) openTurn = newOpenTurn(ts, meta.model);
      openTurn.lastTs = ts;
      if (meta.model) openTurn.model = meta.model;

      const ctx = buildContextUsage(m.usage, meta.model);
      if (ctx) meta.contextUsage = ctx;

      let seen = emittedByMsg.get(mid);
      if (!seen) {
        seen = {
          uuids: new Set(),
          toolIds: new Set(),
          texts: new Set(),
          thinkings: new Set(),
          countedUsage: seenMsgIds.has(mid),
        };
        emittedByMsg.set(mid, seen);
      }
      if (obj.uuid) {
        if (seen.uuids.has(obj.uuid)) continue;
        seen.uuids.add(obj.uuid);
      }
      seenMsgIds.add(mid);
      if (!seen.countedUsage && m.usage && typeof m.usage === 'object') {
        seen.countedUsage = true;
        openTurn.requests += 1;
        openTurn.inputTokens += Number(m.usage.input_tokens || 0);
        openTurn.outputTokens += Number(m.usage.output_tokens || 0);
        openTurn.cacheReadTokens += Number(m.usage.cache_read_input_tokens || 0);
        openTurn.cacheCreationTokens += Number(m.usage.cache_creation_input_tokens || 0);
      }

      const content = m.content;
      if (typeof content === 'string') {
        const clean = stripNoise(content);
        if (clean && clean !== 'No response requested.' && !seen.texts.has(clean)) {
          seen.texts.add(clean);
          lastUser = null;
          push('text.delta', { text: clean, parentToolUseId: null }, ts);
        }
      } else if (Array.isArray(content)) {
        for (let bIdx = 0; bIdx < content.length; bIdx++) {
          const b = content[bIdx];
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'thinking' && typeof b.thinking === 'string') {
            if (!b.thinking.trim() || seen.thinkings.has(b.thinking)) continue;
            seen.thinkings.add(b.thinking);
            lastUser = null;
            // thinkingDisplay "updates": short progress notes the terminal prints as ordinary "●" lines
            push('thinking.delta', {
              text: clipText(b.thinking, 120000),
              parentToolUseId: null,
              ...(obj.thinkingDisplay === 'updates' ? { display: 'updates' } : {}),
            }, ts);
          } else if (b.type === 'text' && typeof b.text === 'string') {
            const clean = stripNoise(b.text);
            if (!clean || clean === 'No response requested.' || seen.texts.has(clean)) continue;
            seen.texts.add(clean);
            lastUser = null;
            push('text.delta', { text: clean, parentToolUseId: null }, ts);
          } else if (b.type === 'tool_use' && b.name) {
            const toolUseId = String(b.id || `hist-tool-${i}-${bIdx}`);
            const toolName = String(b.name);
            toolNameById.set(toolUseId, toolName);
            if (HIDDEN_INTERNAL_TOOLS.has(toolName) || seen.toolIds.has(toolUseId)) continue;
            seen.toolIds.add(toolUseId);
            lastUser = null;
            if (COMPACT_INTERNAL_TOOLS.has(toolName)) {
              push('tool.requested', { toolUseId, toolName, input: compactInternalInput(b.input), parentToolUseId: null, compact: true }, ts);
              continue;
            }
            const input = b.input && typeof b.input === 'object' ? b.input : {};
            // (the input travels once: a separate tool.input event would only repeat it)
            push('tool.requested', { toolUseId, toolName, input, parentToolUseId: null }, ts);
          }
        }
      }
    }
  }

  return {
    events,
    nextSeq: seq,
    toolNameById,
    seenMsgIds,
    emittedUserTexts,
    meta,
    carry: { openTurn, lastUser, ended, pendingBash, replByEval, replOpen },
  };
}

module.exports = {
  parseJsonlRecordsToEvents,
  stripNoise,
  clipText,
  extractToolResultContent,
  buildContextUsage,
  resolveMaxContextTokens,
};
