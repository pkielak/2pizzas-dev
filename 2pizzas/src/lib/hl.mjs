// Ported from the old server-side renderers (ui/chat.mjs, layout.mjs):
// transcript-line parsing. The text renderer moved to md.mjs (full
// markdown — issue #40); the gitea helpers live there too and are
// re-exported here so existing importers keep working.

import { renderMarkdown, giteaHref, giteaRepoHref } from './md.mjs';
export { renderMarkdown, giteaHref, giteaRepoHref };

// raw text → safe HTML (the markdown renderer; the old chip/link rules
// are built in)
export const hlText = (raw) => renderMarkdown(raw);

// interactive block normalization (issue #40) — shared by parseLine and
// the live accumulator (transcript.mjs): a malformed event is DROPPED
// (returns null → no block), never rendered as a broken card
const normOptions = (o) =>
  (Array.isArray(o) ? o : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 8);
export const normRichQuestion = (e, promptKey) => {
  const prompt = String(e[promptKey] ?? '').trim();
  const options = normOptions(e.options);
  if (!prompt || !options.length) return null;
  return { kind: e.type === 'poll' ? 'poll' : 'question', id: e.id ?? null,
    // idx: the server's per-session index for this block (chat.mjs stamps it
    // on emit) — a poll_vote event correlates to the card by idx, not by the
    // agent's optional id
    idx: e.idx ?? null,
    prompt, options, multi: !!e.multi,
    answered: null, votes: {}, myVote: null };
};
export const normRichDiff = (e) => {
  const lines = (Array.isArray(e.lines) ? e.lines : [])
    .filter((l) => l && typeof l === 'object' && typeof l.text === 'string' && typeof l.t === 'string')
    .map((l) => ({ t: l.t, text: l.text })).slice(0, 500);
  if (!lines.length) return null;
  return { kind: 'diff', path: String(e.path ?? '').trim(), lines };
};
export const normRichProgress = (e) => {
  const step = +e.step, total = +e.total;
  if (!Number.isFinite(step) || !Number.isFinite(total) || total <= 0) return null;
  return { kind: 'progress', step, total, label: String(e.label ?? '').trim() };
};
export const normRichStatus = (e) => {
  const text = String(e.text ?? '').trim();
  if (!text) return null;
  return { kind: 'status', level: ['success', 'error', 'info'].includes(e.level) ? e.level : 'info', text };
};

// one transcript line (event JSON string or plain marker text) → a block
// object for TranscriptBlocks.svelte. Returns null for live-only events
// (they never reach the persisted log). Tolerates an already-parsed
// object (defensive — the /history API and the SSE stream both send raw
// strings; a format drift must not silently blank the transcript).
export const parseLine = (line) => {
  if (typeof line !== 'string') line = JSON.stringify(line);
  let e;
  try { e = JSON.parse(line); }
  catch { return typeof line === 'string' && line.startsWith('[2pizzas]') ? { kind: 'settle', text: line } : null; }
  switch (e.type) {
    case 'user_message': return { kind: 'user', text: e.message };
    case 'text_block': return { kind: 'text', text: e.text, settled: true };
    case 'tool_call': return { kind: 'tool', name: e.name, arg: String(e.arg).slice(0, 200) };
    case 'gitea_ref': return { kind: 'ref', refKind: e.kind, number: e.number, url: e.url };
    case 'question': case 'poll':
      return normRichQuestion(e, e.type === 'poll' ? 'question' : 'prompt');
    case 'diff': return normRichDiff(e);
    case 'progress': return normRichProgress(e);
    case 'status': return normRichStatus(e);
    case 'settle': return { kind: 'settle', text: 'settled' };
    case 'compacted': return { kind: 'compacted' };
    case 'error': return { kind: 'error', message: e.message };
    default: return null;
  }
};

// OLD task logs are plain console text (the pre-transcript filter format).
// The agent-relevant lines map onto the SAME block kinds the transcript
// uses — agent text renders as .mtext exactly like the chat, thinking as
// the collapsible .mthinking (the old filters dropped the thinking text,
// so its body is empty), tools as .mtool — leaving only the `$ …`
// bootstrap noise as a dim `console` block. [2pizzas] / [opencode]
// markers are handled by the callers.
export const parseLegacyLine = (line) => {
  const t = String(line);
  if (t.startsWith('[2pizzas]')) return null;
  const tool = /^  ▸ (\S+)\s*(.*)$/.exec(t);
  if (tool) return { kind: 'tool', name: tool[1], arg: tool[2].slice(0, 200) };
  if (/^  └ thinking\s*$/.test(t)) return { kind: 'thinking', text: '', settled: true };
  // old pi filter's toolcall_start line: `  └ <toolName>`
  const tstart = /^  └ (\S+)\s*$/.exec(t);
  if (tstart) return { kind: 'tool', name: tstart[1], arg: '' };
  const failed = /^  ✗ (.+)$/.exec(t);
  if (failed) return { kind: 'error', message: failed[1] };
  const oe = /^\[opencode\] ERROR:\s*(.*)$/.exec(t);
  if (oe) return { kind: 'error', message: oe[1] };
  if (t.startsWith('$ ')) return { kind: 'console', text: t };
  if (t.trim()) return { kind: 'text', text: t, settled: true };
  return null;
};

// parseLine + task-log fallback. Lines that DO parse as JSON are live-only
// events (text_delta, working, tool_end, …) — the settled view never
// renders them (the settled text_block carries the text). Unparseable
// lines are old-format console text — parseLegacyLine maps them onto the
// chat block kinds. A few [2pizzas] markers get a better home than the
// generic settle block: the usage marker is carried by the ctx footer,
// and an ERROR marker is an error block.
export const parseTaskLine = (line) => {
  const b = parseLine(line);
  if (b) {
    if (b.kind === 'settle' && typeof b.text === 'string') {
      if (b.text.startsWith('[2pizzas] usage:')) return null;
      if (b.text.startsWith('[2pizzas] ERROR:'))
        return { kind: 'error', message: b.text.slice('[2pizzas] ERROR:'.length).trim() };
    }
    return b;
  }
  if (typeof line !== 'string' || !line.trim()) return null;
  try { JSON.parse(line); return null; } // parseable JSON = live-only event
  catch { return parseLegacyLine(line); }
};

// whole old/new task log → blocks; consecutive agent-text lines merge into
// one block (a paragraph is one .mtext, not one per line)
export const parseTaskLog = (log) => {
  const blocks = [];
  for (const line of String(log).split('\n')) {
    const b = parseTaskLine(line);
    if (!b) continue;
    const last = blocks[blocks.length - 1];
    if (b.kind === 'text' && last && last.kind === 'text' && last.settled) {
      last.text += '\n' + b.text;
      continue;
    }
    blocks.push(b);
  }
  return blocks;
};
