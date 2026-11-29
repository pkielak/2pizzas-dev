// Markdown renderer for the chat/task transcripts (issue #40).
// renderMarkdown(raw) → safeHtml: ALL html in the source text is escaped
// first — only the tags the renderer itself emits are trusted. Streaming-
// friendly by construction: incomplete syntax (an unclosed code fence, a
// stray `**`, a half-typed table) just renders as plain text until the
// block settles — there is no state carried between render calls.
//
// The Gitea-ref-linking and host-command-chip rules from the old hlText()
// live here too, so markdown text keeps both behaviors.

// NUL is escaped too: the inline() stash placeholders are \u0000<i>\u0000 —
// an unescaped source NUL-digit-NUL would be misread as a placeholder in
// the restore loop and replaced with `stash[i]` ("undefined" out of range)
const esc = (s) =>
  String(s).replace(/[&<>"'\u0000]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '\u0000': '&#0;' }[c]));

// re-point Gitea issue/PR + raw-content URLs at THIS host (the agent sees
// container-internal hostnames; the browser needs the operator's). Used for
// links AND image src — a Gitea-hosted image referenced by the container
// hostname would not resolve in the browser
const GITEA_RE = /^https?:\/\/[^/]+(\/[^#?]*?(?:\/issues|\/pulls)\/\d+|\/[^#?]*?\/raw\/[^#?]*)/;
export const giteaHref = (u) => {
  const m = GITEA_RE.exec(u || '');
  return m ? location.protocol + '//' + location.hostname + ':3000' + m[1] : u;
};

// build a gitea URL for a repo path (owner/name) + optional sub-path
export const giteaRepoHref = (repo, suffix = '') =>
  location.protocol + '//' + location.hostname + ':3000/' + repo + (suffix ? '/' + suffix : '');

// bare Gitea issue/PR URLs + host-command chips (the old hlText rules)
const BARE_GITEA_RE = /https?:\/\/[^\s"'<>)]*?\/(?:issues|pulls)\/\d+/g;
const CMD_RE = /\.\/(setup\.sh\s+\S+|deploy\.sh)/;

// block javascript:/data:/vbscript: hrefs (runs AFTER esc(), so the scheme
// is intact and matchable — a [x](javascript:alert(1)) link yields '#')
const safeUrl = (u) =>
  /^(javascript|data|vbscript):/i.test(String(u ?? '').trim()) ? '#' : u;

// inline formatting: ALL source text is escaped up front (esc() at the top),
// so the only live tags in the output are the ones this function emits.
// Capture groups (code content, link text, image alt) are substrings of the
// already-escaped text, so they stay inert — no source HTML can reach the DOM.
const inline = (s) => {
  s = esc(s);
  // code spans / images / links first — pulled out as placeholders so the
  // bare-URL + chip pass below cannot corrupt the tags it generates
  const stash = [];
  const put = (html) => {
    stash.push(html);
    return `\u0000${stash.length - 1}\u0000`;
  };
  s = s.replace(/`([^`\n]+)`/g, (_m, c) => put(`<code>${c}</code>`));
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, url) =>
    // giteaHref like the link path — a Gitea-hosted image referenced by a
    // container-internal hostname must resolve in the browser too
    put(`<img src="${giteaHref(safeUrl(url))}" alt="${alt}" loading="lazy">`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, t, url) =>
    put(`<a href="${giteaHref(safeUrl(url))}" target="_blank" rel="noopener">${t}</a>`));
  // bold / italic / strikethrough (unclosed markers stay literal)
  s = s.replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+?)\*/g, '$1<em>$2</em>')
    .replace(/~~([^\n]+?)~~/g, '<s>$1</s>');
  // bare Gitea URLs + command chips
  let out = '', last = 0;
  const re = new RegExp(BARE_GITEA_RE.source + '|' + CMD_RE.source, 'g');
  for (const m of s.matchAll(re)) {
    out += s.slice(last, m.index);
    out += m[0].startsWith('./')
      ? `<code class="cmdchip">${m[1]}</code>`
      : `<a class="glref" href="${giteaHref(m[0])}" target="_blank" rel="noopener">${m[0]}</a>`;
    last = m.index + m[0].length;
  }
  s = out + s.slice(last);
  // restore the stashed fragments — LOOP: a code span / image stashed
  // INSIDE a link's fragment leaves a nested placeholder that a single pass
  // never re-scans (it would survive into the HTML as raw NUL bytes and the
  // inner tag would silently vanish)
  let guard = 0;
  while (/\u0000\d+\u0000/.test(s) && guard++ < 64) {
    s = s.replace(/\u0000(\d+)\u0000/g, (_m, i) => stash[+i]);
  }
  return s;
};

// ── tiny syntax highlighter (strings / comments / keywords / numbers) ──
const KW = {
  js: 'abstract|arguments|async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|finally|for|from|function|if|import|in|instanceof|interface|let|new|of|return|static|super|switch|this|throw|try|type|typeof|var|void|while|with|yield|enum|implements|private|public|readonly|true|false|null|undefined',
  ts: 'abstract|arguments|async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|finally|for|from|function|if|import|in|instanceof|interface|let|new|of|return|static|super|switch|this|throw|try|type|typeof|var|void|while|with|yield|enum|implements|private|public|readonly|true|false|null|undefined',
  python: 'and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|True|False|None|self|print',
  bash: 'if|then|else|elif|fi|for|while|do|done|case|esac|function|local|export|return|exit|set|source|cd|echo|sudo|docker|git|npm|node|curl|bash|sh',
  c: 'auto|break|case|char|const|continue|default|do|double|else|enum|extern|float|for|goto|if|inline|int|long|register|restrict|return|short|signed|sizeof|static|struct|switch|typedef|union|unsigned|void|volatile|while|true|false|NULL',
  yaml: 'true|false|null|yes|no',
  json: 'true|false|null',
};
const aliasLang = { typescript: 'ts', javascript: 'js', python3: 'python', py: 'python', sh: 'bash', shell: 'bash', zsh: 'bash', yml: 'yaml', c: 'c', cpp: 'c', h: 'c', go: 'c', rs: 'c', rust: 'c' };

const highlightCode = (code, lang) => {
  let l = (lang || '').toLowerCase();
  l = aliasLang[l] || l;
  if (!KW[l]) return esc(code);
  // per-language token shapes, in priority order (named groups → class)
  const alts = [];
  if (l === 'json') alts.push('(?<k>"[^"\\n]*"(?=\\s*:))');
  if (l === 'yaml') alts.push('(?<k>^[ \\t-]*[\\w$.-]+(?=\\s*:))');
  alts.push(
    l === 'python' || l === 'bash' || l === 'yaml'
      ? '(?<c>#[^\\n]*)'
      : '(?<c>///[^\\n]*|//[^\\n]*|/\\*[\\s\\S]*?\\*/)',
  );
  let s = '"(?:[^"\\\\\\n]|\\\\.)*"|\'(?:[^\'\\\\\\n]|\\\\.)*\'';
  if (l === 'js' || l === 'ts') s += '|`(?:[^`\\\\]|\\\\.)*`';
  alts.push(`(?<s>${s})`, `(?<w>\\b(?:${KW[l]})\\b)`, '(?<n>\\b\\d[\\d._]*\\b)');
  const re = new RegExp(alts.join('|'), 'gm');
  const cls = { k: 'tok-key', c: 'tok-com', s: 'tok-str', w: 'tok-kw', n: 'tok-num' };
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    out += esc(code.slice(last, m.index));
    const g = Object.keys(m.groups).find((k) => m.groups[k] != null);
    out += `<span class="${cls[g]}">${esc(m[0])}</span>`;
    last = m.index + m[0].length;
  }
  return out + esc(code.slice(last));
};

// fenced block → <pre> with copy button + language label (css: .mdcode)
const codeBlock = (code, lang) => {
  const l = (lang || '').toLowerCase();
  const label = l ? `<span class="langtag">${esc(l)}</span>` : '';
  return `<pre class="mdcode"><button type="button" class="copybtn" aria-label="copy code">copy</button>${label}<code class="lang-${esc(l)}">${highlightCode(code, l)}</code></pre>`;
};

// list item → <li> (task-list items get a read-only checkbox)
const itemHtml = (txt) => {
  const t = /^\[([ xX])\]\s*([\s\S]*)$/.exec(txt);
  if (t) {
    const done = t[1] !== ' ';
    return `<li class="task${done ? ' done' : ''}"><input type="checkbox" disabled${done ? ' checked' : ''}> <span>${inline(t[2])}</span></li>`;
  }
  return `<li>${inline(txt)}</li>`;
};

// items: [{ind: nested, txt, ord}] — 2 levels max (nested items nest INSIDE
// their parent <li>), ul/ol per marker
const listHtml = (items) => {
  const tag = (o) => (o.ord ? 'ol' : 'ul');
  const tops = []; // {it, sub: []}
  for (const it of items) {
    if (it.ind && tops.length) tops[tops.length - 1].sub.push(it);
    else tops.push({ it, sub: [] }); // a nested item with no parent floats up
  }
  let html = '', openTag = null;
  for (const { it, sub } of tops) {
    if (openTag !== tag(it)) {
      if (openTag) html += `</${openTag}>`;
      html += `<${tag(it)}>`;
      openTag = tag(it);
    }
    html += itemHtml(it.txt);
    if (sub.length) html = html.slice(0, -5) + `<ul>${sub.map((s) => itemHtml(s.txt)).join('')}</ul></li>`;
  }
  if (openTag) html += `</${openTag}>`;
  return html;
};

// table row → cells (leading/trailing pipes dropped)
const splitRow = (line) =>
  line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

// ── the renderer ────────────────────────────────────────────────────────
export const renderMarkdown = (raw) => {
  raw = String(raw).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n');
  const lines = raw.split('\n');
  const out = [];
  let para = [];
  // soft breaks render as <br> (chat readability — agent output is line
  // oriented, not strict-markdown paragraphs)
  const flush = () => {
    if (!para.length) return;
    out.push(`<p>${para
      .map((l) => inline(l) + (/[ ]{2,}$|\\$/.test(l) ? '<br>' : ''))
      .join('<br>')}</p>`);
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // fenced code block
    const f = /^\s*```(\S*)\s*$/.exec(line);
    if (f) {
      flush();
      const lang = f[1];
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { body.push(lines[i]); i++; }
      if (i < lines.length) { i++; out.push(codeBlock(body.join('\n'), lang)); }
      // unclosed fence (streaming) — render as plain text until it closes
      else out.push(`<p>${body.map(inline).join('<br>')}</p>`);
      continue;
    }
    // heading (# … ######, capped at h4)
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      const tag = h[1].length <= 3 ? 'h4' : h[1].length === 4 ? 'h5' : 'h6';
      out.push(`<${tag}>${inline(h[2])}</${tag}>`);
      i++;
      continue;
    }
    // horizontal rule
    if (/^\s{0,3}((\*[\s*]*){3,}|(-[\s-]*){3,}|(_[\s_]*){3,})$/.test(line)) {
      flush();
      out.push('<hr>');
      i++;
      continue;
    }
    // blockquote
    if (/^\s{0,3}>/.test(line)) {
      flush();
      const q = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        q.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${q.map(inline).join('<br>')}</blockquote>`);
      continue;
    }
    // table: a | row followed by a |---| separator
    if (line.includes('|') && i + 1 < lines.length &&
        /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flush();
      const header = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push(`<div class="mdtable"><table><thead><tr>${header
        .map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows
        .map((r) => `<tr>${header.map((_c, j) => `<td>${inline(r[j] ?? '')}</td>`).join('')}</tr>`)
        .join('')}</tbody></table></div>`);
      continue;
    }
    // list (- / * / + / 1. — up to 2 indent levels)
    if (/^\s{0,4}([-*+]|\d+\.)\s+\S/.test(line)) {
      flush();
      const items = [];
      while (i < lines.length) {
        const m = /^\s{0,4}([-*+]|\d+\.)\s+(\S.*)$/.exec(lines[i]);
        if (!m) break;
        items.push({ ind: /^\s/.test(lines[i]), txt: m[2], ord: /\d/.test(m[1]) });
        i++;
      }
      out.push(listHtml(items));
      continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    para.push(line);
    i++;
  }
  flush();
  return out.join('');
};
