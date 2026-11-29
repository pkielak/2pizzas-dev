// Shared rich-event extraction (issue #40) — the ONE definition of the
// interactive block format (question / poll / diff / progress / status).
// Used by:
//   2pizzas/chat.mjs                — imports this module normally
//   2pizzas/assets/output_filter.mjs + opencode_filter.mjs
//     — these are inlined into the job bootstrap as SINGLE files (tasks.mjs
//       prepends this file's source with `export ` stripped), so this file
//       must stay import-free (no top-level imports of its own)
// A fix to the format (e.g. the fence regex) lands in ONE place now.

export const RICH_TYPES = new Set(['question', 'poll', 'diff', 'progress', 'status']);

export const richValid = (e) => {
  if (!e || typeof e !== 'object' || !RICH_TYPES.has(e.type)) return false;
  const opts = (o) => Array.isArray(o) && o.length > 0 && o.every((x) => typeof x === 'string' && x.trim());
  switch (e.type) {
    case 'question': return typeof e.prompt === 'string' && e.prompt.trim() && opts(e.options);
    case 'poll': return typeof e.question === 'string' && e.question.trim() && opts(e.options);
    case 'diff': return Array.isArray(e.lines) && e.lines.length > 0 &&
      e.lines.every((l) => l && typeof l.t === 'string' && typeof l.text === 'string');
    case 'progress': return Number.isFinite(+e.step) && Number.isFinite(+e.total) && +e.total > 0 &&
      typeof e.label === 'string';
    case 'status': return typeof e.text === 'string' && e.text.trim();
  }
};
export const extractRich = (text) => {
  const events = [];
  const out = String(text).replace(/```(?:json)?[ \t]*\n([\s\S]*?)```/g, (m, body) => {
    let e;
    try { e = JSON.parse(body.trim()); } catch { return m; }
    if (!richValid(e)) return m;
    events.push(e);
    return '';
  });
  return { text: out.replace(/\n{3,}/g, '\n\n'), events };
};
