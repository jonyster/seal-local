// ============================================================================
// sealmd — render core. Markdown -> self-contained, zero-network HTML.
//
// High-fidelity visual + behavioral port of the production sealmd.net review
// page (packages/core/review-page.mjs). Calm paper, single Mercury-indigo
// accent, wax-seal mark, 760px doc + 312px rail, light+dark token swap.
//
// Production parity:
//   - production token set (light+dark, :root[data-theme]) verbatim
//   - chrome -> modebanner (underline view tabs) -> workspace(pagecol + rail)
//   - .rolepick inline role switcher: "Summary · written for <role>" button -> a
//     listbox of every taxonomy role + a "type a role" custom field (#lensForm)
//   - summary surface: role-tailored lead, key decisions,
//     "What this means for you" (relevant_sections), "Your call to make"
//   - .railseg (Change Brief / Comments) with .railpane toggling
//   - cards in the production .card / .sg suggestion style
//   - bidirectional anchor<->comment focus via <mark class="cmt-hl" data-anchor>
//     + client-side wrapFirst() + Google-Docs alignCards() in Full doc
//   - SERVE mode role generation: skeleton -> POST/poll /api/summary
//
// sealmd extras production lacks (kept, restyled native):
//   - select-text -> Comment composer (.selcompose) + serve POST /api/comment
//     vs static "copy for agent" fallback
//   - view/scroll/role persistence across the post-save (window.__sealReloading=true,location.reload())
//
// No npm/network deps: KaTeX is vendored (scripts/vendor/katex.mjs), pure ESM,
// self-contained (inline CSS/JS, no network refs). Math renders to browser-native
// MathML — no KaTeX CSS or webfonts shipped, so the artifact stays offline-safe.
// system-ui font stack (Roboto first if locally installed; no webfont fetch).
// ============================================================================

import { createHash } from 'node:crypto';
import katex from './vendor/katex.mjs';

// ---- render-time minifiers (zero-dep) -------------------------------------
// The inline <style> and <script> shells are the plugin's own hand-authored
// boilerplate, reshipped byte-identical in every render. Stripping comments +
// collapsing whitespace trims ~15-25% off both the served payload and the
// offline .review.html — with zero behavior change (DOM ids + JS logic are
// untouched). Deliberately conservative: neither pass edits string contents.
//
// minCss: the CSS block carries no template interpolations and no `content:`
// value contains whitespace or `/*`, so full comment-strip + whitespace-collapse
// is safe.
export function minCss(css) {
  return String(css)
    .replace(/\/\*[\s\S]*?\*\//g, '')      // /* ... */ comments
    .replace(/\s+/g, ' ')                   // collapse all whitespace runs
    .replace(/\s*([{}:;,>])\s*/g, '$1')     // drop whitespace around structural punctuation
    .replace(/;}/g, '}')                    // trailing semicolons before }
    .trim();
}
// minJs: string/regex-context-safe by construction — it ONLY removes lines whose
// first non-whitespace characters are `//` (full-line comments) and collapses
// leading indentation + blank lines. It never touches inline `//` (e.g. a URL
// inside a string mid-line) and never rewrites token contents.
export function minJs(js) {
  return String(js)
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))   // drop whole-line // comments
    .map((line) => line.replace(/^\s+/, ''))    // strip leading indentation
    .filter((line) => line.length > 0)          // drop now-blank lines
    .join('\n');
}

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
// TeX -> MathML (self-contained, no CSS/fonts). throwOnError:false renders bad
// input in-place; the catch falls back to the literal source if KaTeX blows up.
function renderMath(tex, display) {
  try { return katex.renderToString(tex, { output: 'mathml', displayMode: display, throwOnError: false }); }
  catch { return escapeHtml((display ? '$$' : '$') + tex + (display ? '$$' : '$')); }
}
// Decode HTML entities to their characters so a title authored as "# &nbsp;X"
// shows the space, not a literal "&nbsp;", once it passes back through escapeHtml.
const NAMED_ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™' };
export function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    const k = e.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, k) ? NAMED_ENTITIES[k] : m;
  });
}
const SAFE_URL = /^(https?:|mailto:|#|\/|\.\/|\.\.\/|[^:]*$)/i;
function safeUrl(url) { return SAFE_URL.test(url.trim()) ? url : '#blocked-unsafe-url'; }

export function renderInline(text) {
  const codeSpans = [];
  let out = text.replace(/(`+)([^`]|[^`].*?[^`])\1(?!`)/g, (m, ticks, code) => {
    const token = ` CODE${codeSpans.length} `;
    codeSpans.push(`<code>${escapeHtml(code.trim())}</code>`);
    return token;
  });
  // Inline math `$...$` — extract (as a code-span placeholder) before escaping so the
  // raw MathML survives and the TeX source is not mangled. Guards keep `$5 and $10` prose.
  // Pandoc rule: a closing $ immediately followed by a digit is currency, not math —
  // otherwise "$300/mo … ($25–90" pairs its two $s into one garbled formula.
  out = out.replace(/\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?!\d)/g, (m, tex) => {
    const token = ` CODE${codeSpans.length} `;
    codeSpans.push(renderMath(tex.replace(/\\\$/g, '$'), false));
    return token;
  });
  // Raw inline HTML (common in agent/README output): render a small whitelist as
  // placeholders so it survives escaping, strip pure-layout containers, and decode
  // entities so "&nbsp;" reads as a space. Anything not whitelisted still escapes
  // to visible text. Attributes are dropped (href/src re-emitted via safeUrl only),
  // so no style/event handlers pass through.
  const keepHtml = (h) => { const token = ` CODE${codeSpans.length} `; codeSpans.push(h); return token; };
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/<br\s*\/?>/gi, () => keepHtml('<br>'));
  out = out.replace(/<(\/?)(sub|sup|kbd|ins|u|s|b|i|em|strong|del|small|mark)>/gi,
    (m, close, tag) => keepHtml(`<${close}${tag.toLowerCase()}>`));
  out = out.replace(/<a\s[^>]*href=(["'])(.*?)\1[^>]*>/gi,
    (m, q, url) => keepHtml(`<a href="${escapeHtml(safeUrl(url))}">`));
  out = out.replace(/<\/a>/gi, () => keepHtml('</a>'));
  out = out.replace(/<img\s[^>]*src=(["'])(.*?)\1[^>]*\/?>/gi, (m, q, src) => {
    const alt = (m.match(/alt=(["'])(.*?)\1/i) || [, , ''])[2];
    return keepHtml(/^https?:/i.test(src.trim())
      ? `<span class="img-blocked" title="remote image not loaded (offline-safe)">🖼 ${escapeHtml(alt || src)}</span>`
      : `<img src="${escapeHtml(safeUrl(src))}" alt="${escapeHtml(alt)}">`);
  });
  out = out.replace(/<\/?(?:div|center|span|p|font|section|figure|figcaption|picture|source|details|summary)\b[^>]*>/gi, '');
  out = decodeEntities(out);
  out = escapeHtml(out);
  // Block REMOTE images — a live <img src=http…> would make the "self-contained,
  // zero-network" page phone home on open. Allow only data:/relative sources.
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g,
    (m, alt, src) => /^https?:/i.test(src.trim())
      ? `<span class="img-blocked" title="remote image not loaded (offline-safe)">🖼 ${alt || escapeHtml(src)}</span>`
      : `<img src="${escapeHtml(safeUrl(src))}" alt="${alt}">`);
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g,
    (m, label, url) => `<a href="${escapeHtml(safeUrl(url))}">${label}</a>`);
  out = out.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__(.+?)__/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>');
  out = out.replace(/(^|[^_\w])_([^_\s][^_]*?)_(?![\w])/g, '$1<em>$2</em>');
  out = out.replace(/~~([^~]+?)~~/g, '<del>$1</del>');
  out = out.replace(/ CODE(\d+) /g, (m, i) => codeSpans[+i]);
  return out;
}

export function renderMarkdown(md) {
  return mdBlockHtml(md).map((b, n) => addBlockId(b, n)).join('\n');
}

// Top-level blocks in document order, each { html, src } where src is the exact
// source markdown for that block. Array index === blk-N. This is the single source
// of truth for block segmentation; mdBlockHtml, renderMarkdown, renderDocBody and
// markdownBlocks all build on it so blk ids (and data-md round-trips) always line up.
function mdBlockSegs(md) {
  const lines = md.split('\n');
  const segs = [];
  let i = 0;
  const isBlank = (l) => l.trim() === '';
  function parseTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    const cells = []; let cur = ''; let codeTicks = 0;
    for (let k = 0; k < s.length; k++) {
      if (s[k] === '`') {
        let run = 1; while (s[k + run] === '`') run++;
        if (codeTicks === 0) codeTicks = run; else if (run === codeTicks) codeTicks = 0;
        cur += s.slice(k, k + run); k += run - 1; continue;
      }
      if (codeTicks === 0 && s[k] === '\\' && s[k + 1] === '|') { cur += '|'; k++; continue; }
      if (codeTicks === 0 && s[k] === '|') { cells.push(cur); cur = ''; continue; }
      cur += s[k];
    }
    cells.push(cur); return cells.map((c) => c.trim());
  }
  function isTableSeparator(line) {
    const s = line.trim();
    if (!/[|]/.test(s) && !/^:?-+:?$/.test(s)) return false;
    const cells = parseTableRow(s);
    if (cells.length === 0) return false;
    return cells.every((c) => /^:?-{1,}:?$/.test(c.replace(/\s/g, '')) && c.includes('-'));
  }
  function parseList(start) {
    const listItemRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
    const baseMatch = lines[start].match(listItemRe);
    const baseIndent = baseMatch[1].length;
    const ordered = /\d/.test(baseMatch[2]);
    const tag = ordered ? 'ol' : 'ul';
    let out = `<${tag}>`; let j = start;
    while (j < lines.length) {
      const line = lines[j];
      if (isBlank(line)) {
        let k = j + 1; while (k < lines.length && isBlank(lines[k])) k++;
        if (k < lines.length && listItemRe.test(lines[k])) {
          const ni = lines[k].match(listItemRe)[1].length;
          if (ni >= baseIndent) { j = k; continue; }
        }
        break;
      }
      const m = line.match(listItemRe);
      if (!m) break;
      const indent = m[1].length;
      if (indent < baseIndent) break;
      if (indent > baseIndent) { const nested = parseList(j); out = out.replace(/<\/li>$/, nested.html + '</li>'); j = nested.next; continue; }
      const task = m[3].match(/^\[([ xX])\]\s+(.*)$/);
      out += task
        ? `<li class="task-list-item"><input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ${renderInline(task[2])}</li>`
        : `<li>${renderInline(m[3])}</li>`;
      j++;
    }
    out += `</${tag}>`; return { html: out, next: j };
  }
  while (i < lines.length) {
    let line = lines[i];
    if (isBlank(line)) { i++; continue; }
    const start = i;
    const push = (h) => segs.push({ html: h, src: lines.slice(start, i).join('\n') });
    const fence = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const marker = fence[2][0]; const fenceLen = fence[2].length; const lang = fence[3].trim().split(/\s+/)[0];
      const code = []; i++;
      while (i < lines.length) {
        const close = lines[i].match(/^(\s*)(`{3,}|~{3,})\s*$/);
        if (close && close[2][0] === marker && close[2].length >= fenceLen) { i++; break; }
        code.push(lines[i]); i++;
      }
      if (/^mermaid$/i.test(lang)) { push(`<pre class="mermaid">${escapeHtml(code.join('\n'))}</pre>`); continue; }
      if (/^(math|latex|tex)$/i.test(lang)) { push(renderMath(code.join('\n').trim(), true)); continue; }
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      push(`<pre><code${cls}>${escapeHtml(code.join('\n'))}</code></pre>`); continue;
    }
    if (/^\s*\$\$/.test(line)) {
      const body = line.replace(/^\s*\$\$/, '');
      const single = body.match(/^(.*?)\$\$\s*$/);            // single-line $$ x $$
      if (single && single[1].trim()) { i++; push(renderMath(single[1].trim(), true)); continue; }
      const buf = body.trim() ? [body] : []; i++;             // multi-line until closing $$
      while (i < lines.length) {
        const close = lines[i].match(/^(.*?)\$\$\s*$/);
        if (close) { if (close[1].trim()) buf.push(close[1]); i++; break; }
        buf.push(lines[i]); i++;
      }
      push(renderMath(buf.join('\n').trim(), true)); continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) { i++; push(`<h${heading[1].length}>${renderInline(heading[2])}</h${heading[1].length}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { i++; push('<hr>'); continue; }
    if (/^\s*>\s?/.test(line)) {
      const quoted = [];
      while (i < lines.length && (/^\s*>\s?/.test(lines[i]) || (!isBlank(lines[i]) && quoted.length))) {
        if (isBlank(lines[i])) break;
        quoted.push(lines[i].replace(/^\s*>\s?/, '')); i++;
      }
      push(`<blockquote>${renderMarkdown(quoted.join('\n'))}</blockquote>`); continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = parseTableRow(line);
      const aligns = parseTableRow(lines[i + 1]).map((cell) => {
        const s = cell.replace(/\s/g, ''); const left = s.startsWith(':'); const right = s.endsWith(':');
        if (left && right) return 'center'; if (right) return 'right'; if (left) return 'left'; return '';
      });
      i += 2; const rows = [];
      while (i < lines.length && lines[i].includes('|') && !isBlank(lines[i])) { rows.push(parseTableRow(lines[i])); i++; }
      let t = '<table><thead><tr>';
      header.forEach((h, cidx) => { const a = aligns[cidx] ? ` style="text-align:${aligns[cidx]}"` : ''; t += `<th${a}>${renderInline(h)}</th>`; });
      t += '</tr></thead><tbody>';
      for (const r of rows) { t += '<tr>'; for (let cc = 0; cc < header.length; cc++) { const a = aligns[cc] ? ` style="text-align:${aligns[cc]}"` : ''; t += `<td${a}>${renderInline(r[cc] !== undefined ? r[cc] : '')}</td>`; } t += '</tr>'; }
      t += '</tbody></table>'; push(t); continue;
    }
    if (/^(\s*)([-*+]|\d+[.)])\s+/.test(line)) { const { html: lh, next } = parseList(i); i = next; push(lh); continue; }
    const para = [];
    while (i < lines.length && !isBlank(lines[i])) {
      const l = lines[i];
      if (/^(#{1,6})\s+/.test(l)) break;
      if (/^(\s*)(`{3,}|~{3,})/.test(l)) break;
      if (/^\s*\$\$/.test(l)) break;
      if (/^\s*>\s?/.test(l)) break;
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) break;
      if (/^(\s*)([-*+]|\d+[.)])\s+/.test(l)) break;
      if (l.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      para.push(l); i++;
    }
    if (para.length) {
      const joined = para.map((p) => p.replace(/ {2,}$/, ' BR ')).join('\n');
      push(`<p>${renderInline(joined).replace(/ BR \n/g, '<br>\n')}</p>`);
    }
  }
  return segs;
}

// Backward-compatible view: just the rendered HTML per block (renderMarkdown +
// markdownBlocks consume this and are unaffected by the src tracking above).
function mdBlockHtml(md) { return mdBlockSegs(md).map((s) => s.html); }

// Top-level blocks with their blk-N id and plain text. Same segmentation as
// renderMarkdown, so blk ids always match the rendered anchors. Used to give a
// summary author the authoritative list of jump targets (`seal blocks`).
export function markdownBlocks(md) {
  return mdBlockHtml(md).map((b, n) => ({
    n, blk: `blk-${n}`,
    tag: (b.match(/^\s*<([a-z0-9]+)/i) || [, ''])[1].toLowerCase(),
    text: b.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
  }));
}

// Content-addressed per-block ids for the re-review delta ("what changed since I
// last looked"). id = sha1(block source) — ordinal-FREE on purpose: the `changed`
// highlight set is a pure id-set difference, so folding the ordinal in would make a
// single mid-doc insert/delete shift every downstream ordinal and flag the whole tail
// as changed. Hashing content alone makes the delta text-based, mirroring hosted
// blockDiff (packages/core/ai/change-brief.mjs — diff by block text). These ids are only
// self-consistent within the plugin (same normalized md feeds both mark + render);
// they are NOT byte-identical to hosted sha1(normalizedText + US + ordinal) and are
// never compared across the two. mdBlockSegs preserves order, so index i in the
// returned array still lines up with blk-i in the rendered doc.
export function blockIds(md) {
  return mdBlockSegs(md).map((s) => createHash('sha1').update(s.src, 'utf8').digest('hex'));
}

// Content-addressed block records for the re-review delta: { id, text, type }.
// id === blockIds (sha1(block source), so index i still lines up with blk-i). text +
// type feed the similarity pairing in seenDelta (mirroring hosted computeSeenDelta): a
// vanished "seen" block only counts as an in-place EDIT rather than a removal when an
// added block of the SAME type shares enough of its words. type is a coarse block class.
export function blockInfos(md) {
  return mdBlockSegs(md).map((s) => ({
    id: createHash('sha1').update(s.src, 'utf8').digest('hex'),
    text: s.src,
    type: classifyBlock(s.src),
  }));
}

// Coarse block class for edit-vs-unrelated pairing. Mirrors the intent of hosted
// @seal/anchor classify(); the exact labels needn't byte-match hosted (these ids are
// never compared across the two), only be self-consistent so same-kind blocks can pair
// and different-kind blocks never do.
function classifyBlock(src) {
  const first = (src || '').split('\n', 1)[0];
  if (/^#{1,6}\s/.test(first)) return 'heading';
  if (/^\s*(`{3,}|~{3,})/.test(first)) return 'code';
  if (/^\s*>\s?/.test(first)) return 'blockquote';
  if (/^\s*([-*+]|\d+[.)])\s+/.test(first)) return 'list';
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(first)) return 'hr';
  if (/^\s*\$\$/.test(first)) return 'math';
  if (first.includes('|')) return 'table';
  return 'paragraph';
}

// Jaccard word-overlap of two blocks (1 when both are wordless, e.g. a rule) and the bar
// above which an added block counts as an EDIT of a removed one. Ported from hosted
// review.mjs (blockWords / blockSimilarity / EDIT_SIMILARITY) so the plugin and
// sealmd.net compute the removed count identically.
function blockWords(text) {
  return new Set(String(text || '').toLowerCase().match(/[a-z0-9]+/g) || []);
}
function blockSimilarity(a, b) {
  const A = blockWords(a); const B = blockWords(b);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  const union = A.size + B.size - inter;
  return union === 0 ? 0 : inter / union;
}
const EDIT_SIMILARITY = 0.5;

// Pure delta between a viewer's seen marker and the current doc:
// `changed` = indices (=== blk-N) of current blocks whose id is not in the seen set
// (new or edited blocks — the highlight set). `removed` = seen blocks now gone with
// nothing put in their place. An in-place edit surfaces as a removed+added pair of the
// SAME block type with high word overlap; that pair is already counted as a change, so
// its removal is NOT counted — but a genuinely new block that merely reused a deleted
// block's slot does NOT cancel the deletion. This is the similarity-based pairing hosted
// uses (computeSeenDelta in packages/core/review.mjs), so plugin and hosted compute
// `removed` identically (same delete+append edit => removed 2 on both sides).
//
// current/seen accept rich block records ({id,text,type} from blockInfos) OR legacy
// id-string arrays (older markers stored only block_ids). With id-only inputs there is
// no text to pair on, so it falls back to the prior ordinal cancel-by-slot approximation,
// preserving those markers' earlier behavior.
export function seenDelta(current, seen) {
  const cur = (current || []).map((b) => (typeof b === 'string' ? { id: b } : b));
  const sn = (seen || []).map((b) => (typeof b === 'string' ? { id: b } : b));
  const seenIds = new Set(sn.map((b) => b.id));
  const curIds = new Set(cur.map((b) => b.id));
  const changed = [];
  cur.forEach((b, i) => { if (!seenIds.has(b.id)) changed.push(i); });
  // Legacy id-only inputs → no text to pair on; keep the prior ordinal heuristic.
  if (cur.some((b) => b.text == null) || sn.some((b) => b.text == null)) {
    const addedAt = new Set(changed);
    let removed = 0;
    sn.forEach((b, i) => { if (!curIds.has(b.id) && !addedAt.has(i)) removed++; });
    return { changed, removed };
  }
  const added = cur.filter((b) => !seenIds.has(b.id));
  const removedBlocks = sn.filter((b) => !curIds.has(b.id));
  const paired = new Array(added.length).fill(false);
  let removed = 0;
  for (const r of removedBlocks) {
    let best = -1; let bestSim = 0;
    for (let i = 0; i < added.length; i++) {
      if (paired[i] || added[i].type !== r.type) continue;
      const sim = blockSimilarity(r.text, added[i].text);
      if (sim > bestSim) { bestSim = sim; best = i; }
    }
    if (best >= 0 && bestSim >= EDIT_SIMILARITY) { paired[best] = true; continue; }
    removed++;
  }
  return { changed, removed };
}

// Inject id="blk-N" into the first tag of a top-level rendered block.
function addBlockId(block, n) {
  return block.replace(/^(\s*)<([a-z0-9]+)(\s|>)/i, (m, ws, tag, rest) =>
    `${ws}<${tag} id="blk-${n}"${rest === '>' ? '>' : rest}`);
}

// Inject id="blk-N" + extra attributes into the first tag of a rendered block.
function addBlockAttrs(block, n, extra) {
  return block.replace(/^(\s*)<([a-z0-9]+)(\s|>)/i, (m, ws, tag, rest) =>
    `${ws}<${tag} id="blk-${n}"${extra}${rest === '>' ? '>' : rest}`);
}

// Merge class="chg" into a rendered block's first tag WITHOUT emitting a
// duplicate class attribute (e.g. <pre class="mermaid"> — the parser would
// silently drop the second class and break Mermaid rendering).
function addChgClass(block) {
  return block.replace(/^(\s*)<([a-z0-9]+)([^>]*)>/i, (m, ws, tag, attrs) =>
    /\bclass="/.test(attrs) ? `${ws}<${tag}${attrs.replace(/\bclass="/, 'class="chg ')}>` : `${ws}<${tag} class="chg"${attrs}>`);
}

// A block is inline-editable (owner Edit mode) when it's a heading or a single-line
// paragraph — lists/tables/code/blockquotes round-trip poorly from contenteditable, so
// they keep their original markdown (data-md) on save.
function isEditableBlock(md) {
  const t = md.trim();
  return /^#{1,6}\s/.test(md) ||
    (!/\n/.test(md) && t.length > 0 && !/^\s*([-*+]\s|\d+[.)]\s|>|\||`{3}|~{3}|#{1,6}(?!\s))/.test(t));
}

// Render the doc body block-by-block, tagging each top-level block with its source
// markdown (data-md) and marking headings/single-line paragraphs inline-editable
// (data-editable="1"). The client rebuilds full-doc markdown from data-md — swapping
// only the blocks the owner edited — and POSTs it to /api/doc. Kept separate from
// renderMarkdown so its unit contract (and nested blockquote rendering) stay untouched.
// `changed` (optional Set of block indices) marks re-review delta blocks with
// class="chg" — the "changed since your last review" highlight.
export function renderDocBody(md, changed = null) {
  return mdBlockSegs(md).map((b, n) => {
    const editable = isEditableBlock(b.src) ? ' data-editable="1"' : '';
    const html = changed && changed.has(n) ? addChgClass(b.html) : b.html;
    return addBlockAttrs(html, n, ` data-md="${escapeHtml(b.src)}"${editable}`);
  }).join('\n');
}

export function deriveSummary(md, wordCount) {
  const lines = md.split('\n');
  let lead = '';
  for (const raw of lines) {
    const l = raw.trim();
    if (!l || /^#{1,6}\s/.test(l) || /^[-*+]\s/.test(l) || /^\d+[.)]\s/.test(l)) continue;
    if (l.startsWith('>') || l.startsWith('|') || l.startsWith('```')) continue;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) continue;
    lead = l.replace(/^#{1,6}\s+/, ''); break;
  }
  if (!lead) lead = 'Document ready for review.';
  const key_decisions = [];
  const relevant_sections = [];
  // Drive off the rendered block list so each section's src=blk-N matches the
  // anchor the renderer emits (and so fenced "## ..." inside code never counts).
  // b.text is tag-stripped RENDERED html, so it is already HTML-escaped ("&amp;").
  // Decode it back to plain text here — the summary renderer (summaryReadyInner)
  // escapes exactly once on output, so leaving entities in would double-escape
  // ("Goals & Non-Goals" → "Goals &amp;amp; Non-Goals").
  // Pair each h2 with the first prose sentence of its section body, so the
  // fallback reads as a digest ("Market Strategy — Growth #1 is Israel or
  // Brazil…") instead of a bare outline of headings.
  const blocks = markdownBlocks(md);
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.tag !== 'h2') continue;
    const label = decodeEntities(b.text).replace(/[*_`]/g, '').trim();
    if (!label) continue;
    let first = '';
    for (let j = i + 1; j < blocks.length && !/^h[12]$/.test(blocks[j].tag); j++) {
      const t = decodeEntities(blocks[j].text || '').replace(/\s+/g, ' ').trim();
      if (blocks[j].tag === 'p' && t) { first = t; break; }
    }
    // first sentence, capped — one clause of substance per section
    if (first) {
      const m = first.match(/^.{20,240}?[.!?](?=\s|$)/);
      first = (m ? m[0] : first.slice(0, 240)).trim();
    }
    key_decisions.push({ label, value: first || 'See the Full doc for this section.', src: b.blk });
    relevant_sections.push({ section: label, detail: first || 'See the Full doc for this section.', src: b.blk });
    if (key_decisions.length >= 8) break;
  }
  if (key_decisions.length === 0) key_decisions.push({ label: 'Length', value: `${wordCount} words` });
  return {
    role_lead: lead, lead,
    key_decisions,
    relevant_sections: relevant_sections.slice(0, 6),
    needs_your_judgment: [`Auto-derived summary. Full document is ${wordCount} words — open "Full doc" to verify nothing material is missing.`],
    needs_attention: [`Auto-derived summary. Full document is ${wordCount} words — open "Full doc" to verify nothing material is missing.`],
  };
}

// ---- role slugging (mirrors ai/summary.mjs slugifyRole) --------------------
function slugifyRole(input) {
  return String(input == null ? '' : input)
    .trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

// ---- ICONS (verbatim from production ICONS map) ----------------------------
const ICONS = {
  spark: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v6M12 15v6M3 12h6M15 12h6"/></svg>',
  arrow: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  check: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg>',
};

// ---- the canonical summary inner-HTML for ONE role -------------------------
// Accepts the role object the caller passes: { role, lead|role_lead,
// key_decisions:[{label,value}], needs_attention|needs_your_judgment:[...],
// relevant_sections?:[{section,detail}] }. Produces the READY-state markup
// AFTER the .lenspills (lead / key decisions / what-this-means / your-call).
function summaryReadyInner(summary, wordCount, generic = false) {
  const lead = String(summary.role_lead || summary.lead || '');
  // Tolerate BOTH shapes: objects ({label,value} / {section,detail}) AND bare
  // strings (older/other agent output). A string key_decision has no label, so we
  // render it full-width instead of an empty label cell. Then drop truly-blank
  // entries so a partial summary never shows an empty header / row.
  const kds = (summary.key_decisions || [])
    .map((k) => (typeof k === 'string' ? { label: '', value: k } : (k || {})))
    .filter((k) => String(k.label || '').trim() || String(k.value || '').trim());
  const secs = (summary.relevant_sections || [])
    .map((s) => (typeof s === 'string' ? { section: '', detail: s } : (s || {})))
    .filter((s) => String(s.section || '').trim() || String(s.detail || '').trim());
  const judg = (summary.needs_your_judgment || summary.needs_attention || [])
    .map((n) => (typeof n === 'string' ? n : (n && (n.value || n.detail || n.text)) || ''))
    .filter((n) => String(n || '').trim());
  // ponytail: src="blk-N" provenance link (summary point -> full-doc block).
  // When present the point becomes a clickable jump target; absent -> plain, as before.
  // cls() merges 'hassrc' into the element's existing class so we never emit a
  // duplicate class attribute (the parser silently drops the second one).
  const hasSrc = (o) => String(o.src || '').trim();
  const cls = (base, o) => { const c = [base, hasSrc(o) ? 'hassrc' : ''].filter(Boolean).join(' '); return c ? ` class="${c}"` : ''; };
  const srcAttr = (o) => (hasSrc(o) ? ` data-src="${escapeHtml(hasSrc(o))}" tabindex="0" role="button" title="Jump to source in full doc"` : '');
  const jarr = (o) => (hasSrc(o) ? '<span class="jarr" aria-hidden="true">↪</span>' : '');
  const keys = kds.map((k) => {
    const lab = String(k.label || '').trim();
    const val = renderInline(String(k.value || ''));
    return lab ? `<li${cls('', k)}${srcAttr(k)}><span class="kk">${escapeHtml(lab)}${jarr(k)}</span><span class="vv">${val}</span></li>`
      : `<li${cls('nolabel', k)}${srcAttr(k)}><span class="vv">${val}${jarr(k)}</span></li>`;
  }).join('\n');
  const rsecs = secs.map((s) => {
    const sec = String(s.section || '').trim();
    const det = renderInline(String(s.detail || ''));
    return sec ? `<div${cls('rsec', s)}${srcAttr(s)}><div class="rsh">${escapeHtml(sec)}${jarr(s)}</div><div class="rsd">${det}</div></div>`
      : `<div${cls('rsec', s)}${srcAttr(s)}><div class="rsd">${det}${jarr(s)}</div></div>`;
  }).join('\n');
  const judges = judg
    .map((n) => `<div class="judge"><span class="ji"></span><span>${renderInline(String(n))}</span></div>`).join('\n');
  return `<p class="lead">${renderInline(lead)}</p>
${kds.length ? `<h3>Key decisions</h3><ul class="keys">${keys}</ul>` : ''}
${secs.length ? `<h3>What this means for you</h3><div class="rsecs">${rsecs}</div>` : ''}
${judg.length ? `<h3>Your call to make</h3>${judges}` : ''}
<div class="meta2"><span>Full document: <b>${wordCount.toLocaleString()} words</b></span><span class="sep">·</span><span>${generic ? 'auto-derived from headings' : 'written for your role'}</span><span class="sep">·</span><span>open “Full doc” for everything</span></div>`;
}

// ---- the AI pre-review panel inner-HTML for ONE role ------------------------
// Structured findings the agent wrote before humans read: severity chips (counts)
// up top, then each finding as severity tag + title + detail, with the same
// data-src/hassrc click-to-jump provenance the summary points use.
const PREREV_TAG = { blocker: 'Blocker', warn: 'Warning', note: 'Note' };
const PREREV_NOUN = { blocker: 'blocker', warn: 'warning', note: 'note' };
const PREREV_HEAD = '<div class="pr-hd"><span class="pr-k">Pre-review</span>';
export function prereviewReadyInner(pr) {
  if (!pr) return '';
  const findings = (Array.isArray(pr.findings) ? pr.findings : [])
    .filter((f) => f && PREREV_TAG[f.severity] && String(f.title || '').trim());
  // A stored pre-review that came back clean is a first-class outcome, not an
  // absence of one — render an explicit clean-state panel (hosted parity, the
  // review-page.mjs .prv-clear card) so a clean role never falls through to the
  // "Run AI pre-review" request affordance.
  if (!findings.length) return `${PREREV_HEAD}</div><div class="pr-clear">✓ No gaps flagged — the rubric check came back clean for this lens.</div>`;
  const counts = { blocker: 0, warn: 0, note: 0 };
  for (const f of findings) counts[f.severity]++;
  const chips = ['blocker', 'warn', 'note'].filter((s) => counts[s])
    .map((s) => `<span class="pr-chip ${s}">${counts[s]} ${PREREV_NOUN[s]}${counts[s] === 1 ? '' : 's'}</span>`).join('');
  const items = findings.map((f) => {
    const src = String(f.src || '').trim();
    const jump = src ? ` data-src="${escapeHtml(src)}" tabindex="0" role="button" title="Jump to this block in the Full doc"` : '';
    return `<div class="pr-item ${escapeHtml(f.severity)}${src ? ' hassrc' : ''}"${jump}><span class="pr-sev ${escapeHtml(f.severity)}">${PREREV_TAG[f.severity]}</span><div class="pr-bd"><div class="pr-t">${escapeHtml(String(f.title || '').trim())}${src ? '<span class="jarr" aria-hidden="true">↪</span>' : ''}</div>${String(f.detail || '').trim() ? `<div class="pr-d">${renderInline(String(f.detail))}</div>` : ''}</div></div>`;
  }).join('');
  return `${PREREV_HEAD}${chips}</div><div class="pr-list">${items}</div>`;
}
// The "no findings yet" body for serve mode — a request affordance the client
// wires to POST /api/prereview (queues the role for the AI console to fulfil).
const PREREV_REQ_HTML = `${PREREV_HEAD}</div><div class="pr-empty">No AI pre-review for this role yet.</div><button class="btn ghost tiny pr-req" type="button">Run AI pre-review</button>`;

function avInitials(name) { return escapeHtml(String(name || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()); }

// ---- one comment / suggestion card -----------------------------------------
// data-anchor + data-quote drive the client-side wrapFirst() highlight and
// the bidirectional focus. Suggestions use the production .sg card shape.
// Set per-render by renderReviewPage so cardActions can tell serve vs static
// export apart (the accept/dismiss row is display:none outside serve mode).
let RENDER_MODE = 'static';
function cardActions(c) {
  // owner actions (shown only in serve mode via body.can-edit). Accept applies a
  // suggestion to the doc; Dismiss resolves the comment.
  // accepted is terminal: the suggestion is already in the doc. Show that on any
  // status (a reopened-after-accept comment must not re-offer a broken Accept).
  if (c.accepted) return '<div class="cacc">✓ applied to the document</div>';
  // Addressed = the agent fixed the doc and awaits the human's word. The badge
  // renders everywhere (static included); Confirm (→ resolved) and Reopen (→ open)
  // are serve-only like every other mutation.
  if (c.status === 'addressed') {
    const badge = '<div class="cbadge addr">✓ Addressed by agent</div>';
    return RENDER_MODE === 'serve'
      ? `${badge}<div class="cactions owneract"><button class="btn primary tiny" data-confirm="${escapeHtml(c.id)}">Confirm</button><button class="btn ghost tiny" data-reopen="${escapeHtml(c.id)}">Reopen</button></div>`
      : badge;
  }
  // Resolved comments keep a Reopen affordance (hosted parity) so a dismissal is
  // reversible from the page, not only via the CLI. Static export stays button-free.
  if (c.status === 'resolved') return RENDER_MODE === 'serve'
    ? `<div class="cactions owneract"><button class="btn ghost tiny" data-reopen="${escapeHtml(c.id)}">Reopen</button></div>`
    : '';
  const accept = c.suggestion != null ? `<button class="btn primary tiny" data-accept="${escapeHtml(c.id)}">Accept</button>` : '';
  // Reply threads through the existing POST /api/reply — live server only (the
  // static export has no server to save to, so its markup stays unchanged).
  const reply = RENDER_MODE === 'serve' ? `<button class="btn ghost tiny" data-reply="${escapeHtml(c.id)}">Reply</button>` : '';
  const row = `<div class="cactions owneract">${reply}${accept}<button class="btn ghost tiny" data-dismiss="${escapeHtml(c.id)}">Dismiss</button></div>`;
  // In the static export the action row is hidden (no server to save to), leaving
  // suggestion cards with a proposal but no visible way to accept/resolve. Emit a
  // small inline note in its place so recipients know how to act on it.
  if (RENDER_MODE !== 'serve') {
    const verb = c.suggestion != null ? 'accept or resolve' : 'resolve';
    const noun = c.suggestion != null ? 'suggestion' : 'comment';
    return `${row}<div class="static-act-note">Send this back to the document owner, who can ${verb} this ${noun}.</div>`;
  }
  return row;
}
function card(c) {
  const isSug = c.suggestion != null;
  const disposed = c.status === 'resolved';
  const anchor = c.anchor && c.anchor_status === 'here' ? c.id : '';
  const anchorAttrs = anchor
    ? ` data-anchor="${escapeHtml(anchor)}" data-quote="${escapeHtml(c.anchor.quote)}"`
    : '';
  const thread = (c.thread || []).map((t) =>
    `<div class="reply"><span class="rav">${avInitials(t.author)}</span><div class="rb"><div class="rn">${escapeHtml(t.author)}</div><div>${renderInline(t.body)}</div></div></div>`).join('');
  const threadHtml = thread ? `<div class="thread">${thread}</div>` : '';

  if (isSug) {
    const badge = disposed ? '<span class="sg-badge no">resolved</span>'
      : c.status === 'addressed' ? '<span class="sg-badge addr">addressed</span>'
      : '<span class="sg-badge open">open</span>';
    const old = c.anchor ? c.anchor.quote : '';
    return `<div class="card sg${disposed ? ' disposed' : ''}" id="card-${escapeHtml(c.id)}" data-cmt-id="${escapeHtml(c.id)}"${anchorAttrs}>
  <div class="chead"><span class="av agent">${avInitials(c.author)}</span>
    <div style="min-width:0"><div class="who-name">${escapeHtml(c.author)}</div><div class="who-sub">suggestion</div></div>
    ${badge}</div>
  ${old ? `<div class="sg-q">${renderInline(old)}</div>` : ''}
  <div class="sg-prop"><span class="sg-arrow">→</span>${renderInline(c.suggestion)}</div>
  ${c.body ? `<div class="sg-disp">${renderInline(c.body)}</div>` : ''}
  ${threadHtml}${cardActions(c)}</div>`;
  }

  const quoted = c.anchor
    ? `<div class="quoted">Marked on “${escapeHtml(c.anchor.quote.slice(0, 80))}${c.anchor.quote.length > 80 ? '…' : ''}”</div>`
    : '';
  return `<div class="card${disposed ? ' disposed' : ''}" id="card-${escapeHtml(c.id)}" data-cmt-id="${escapeHtml(c.id)}"${anchorAttrs}>
  <div class="chead"><span class="av">${avInitials(c.author)}</span>
    <div style="min-width:0"><div class="who-name">${escapeHtml(c.author)}</div><div class="who-sub">${escapeHtml(c.status)}</div></div>
    <span class="ctype">comment</span></div>
  ${quoted}<div class="ctext">${renderInline(c.body)}</div>${threadHtml}${cardActions(c)}</div>`;
}

export const SEAL_SVG = `<svg viewBox="0 0 80 64" fill="none" stroke="currentColor" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M40 6 C41.74 6, 42.87 13.56, 45.21 14.25 C47.55 14.94, 52.6 9.19, 54.06 10.13 C55.52 11.07, 52.38 18.04, 53.98 19.89 C55.58 21.73, 62.93 19.62, 63.65 21.2 C64.37 22.78, 57.96 26.95, 58.31 29.37 C58.66 31.78, 65.98 33.98, 65.74 35.7 C65.49 37.42, 57.84 37.46, 56.83 39.69 C55.81 41.91, 60.79 47.71, 59.65 49.03 C58.51 50.34, 52.06 46.24, 50 47.56 C47.95 48.88, 48.99 56.46, 47.33 56.95 C45.66 57.44, 42.44 50.5, 40 50.5 C37.56 50.5, 34.34 57.44, 32.67 56.95 C31.01 56.46, 32.05 48.88, 30 47.56 C27.94 46.24, 21.49 50.34, 20.35 49.03 C19.21 47.71, 24.19 41.91, 23.17 39.69 C22.16 37.46, 14.51 37.42, 14.26 35.7 C14.02 33.98, 21.34 31.78, 21.69 29.37 C22.04 26.95, 15.63 22.78, 16.35 21.2 C17.07 19.62, 24.42 21.73, 26.02 19.89 C27.62 18.04, 24.48 11.07, 25.94 10.13 C27.4 9.19, 32.45 14.94, 34.79 14.25 C37.13 13.56, 38.26 6, 40 6 Z"/><circle cx="40" cy="32" r="13"/><path d="M33.5 32.5 L38 37 L47.5 26"/></svg>`;
// Favicon = the same seal stamp. Data-URI favicons have no currentColor context,
// so bake the brand stroke (#5266eb) in; crop viewBox to a square around the mark.
const FAVICON_SVG = SEAL_SVG
  .replace('viewBox="0 0 80 64"', 'xmlns="http://www.w3.org/2000/svg" viewBox="8 0 64 64"')
  .replace('stroke="currentColor"', 'stroke="#5266eb"');
export const FAVICON_HREF = 'data:image/svg+xml;base64,' + Buffer.from(FAVICON_SVG).toString('base64');

// Shared design tokens — the single source for the Seal look. The review page
// interpolates this into its stylesheet; the gallery page (seal.mjs) imports it
// so gallery + review headers can never drift apart.
export const THEME_CSS = `
  :root,:root[data-theme="light"]{
    color-scheme:light;
    --font-sans:'Roboto',system-ui,-apple-system,"Segoe UI","Helvetica Neue",Arial,sans-serif;
    --font-mono:ui-monospace,"SF Mono","Roboto Mono",Menlo,Consolas,monospace;
    --app:#f0f1f6;--paper:#ffffff;--panel:#f4f5f9;--panel-2:#fbfcfd;--panel-hover:#eceef4;
    --line:rgba(112,115,147,0.10);--line-strong:rgba(112,115,147,0.16);
    --ink:#1e1e2a;--ink-soft:#363644;--muted:#70707d;--faint:#9d9da8;--ink-press:#0d111c;
    --seal:#5266eb;--seal-ink:#3e4fc9;--seal-soft:#eef0fe;--seal-line:#d2d9f4;--seal-press:#4354c8;
    --ok:#036e43;--ok-line:#bfe3d0;--ok-soft:#e3f1ea;--ok-press:#025a37;
    --amber:#a44200;--amber-soft:#f6ecdd;
    --violet:#5266eb;--violet-soft:#eef0fe;--violet-ring:#b9c3ef;--violet-line:#d2d9f4;
    --sev-high:#b3334c;
    --ins:#036e43;--ins-soft:#e3f1ea;--del:#b3334c;--del-soft:#fbeae6;
    --mark:#f3eccf;--mark-focus:#e9dcaf;
    --fill:rgba(112,115,147,0.10);--fill-strong:rgba(112,115,147,0.16);
    --thumb:#ffffff;--input-fill:#ffffff;--on-accent:#ffffff;--on-ok:#ffffff;
    --w-read:400;--w-interact:500;--w-announce:500;
    --r-paper:8px;--r-sm:4px;--r-md:8px;--r-lg:10px;--r-pill:9999px;
    --ease:cubic-bezier(0.16,1,0.3,1);--t-fast:120ms;--t-base:180ms;--t-slow:260ms;--t-med:.22s;
    --shadow-card:0 0 2px rgba(175,178,206,.56),0 1px 4px rgba(4,4,52,.10);
    --shadow-pop:0 0 2px rgba(175,178,206,.56),0 6px 20px rgba(4,4,52,.12);
    --shadow-soft:0 0 2px rgba(175,178,206,.5);--shadow:var(--shadow-pop);
    --card-border:transparent;--toast-bg:#1e1e2a;--toast-ink:#ffffff;
  }
  :root[data-theme="dark"]{
    color-scheme:dark;
    --app:#10101a;--paper:#1e1e2a;--panel:#272735;--panel-2:#171721;--panel-hover:#30303f;
    --line:rgba(180,183,200,0.12);--line-strong:rgba(180,183,200,0.20);
    --ink:#f4f5f9;--ink-soft:#dddde5;--muted:#9d9da8;--faint:#70707d;--ink-press:#000000;
    --seal:#8da4f5;--seal-ink:#a9bcff;--seal-soft:#23263a;--seal-line:#34385a;--seal-press:#6d86f0;
    --ok:#77c599;--ok-line:#2a4a3a;--ok-soft:#18271f;--ok-press:#5fb083;
    --amber:#f0a868;--amber-soft:#3a2e1c;
    --violet:#8da4f5;--violet-soft:#23263a;--violet-ring:#5266eb;--violet-line:#34385a;
    --sev-high:#ff7a90;
    --ins:#77c599;--ins-soft:#18271f;--del:#ff7a90;--del-soft:rgba(193,67,46,.16);
    --mark:#3f3a26;--mark-focus:#574f30;
    --fill:rgba(180,183,200,0.08);--fill-strong:rgba(180,183,200,0.16);
    --thumb:#272735;--input-fill:rgba(180,183,200,0.08);--on-accent:#ffffff;--on-ok:#10101a;
    --shadow-card:0 0 2px rgba(0,0,0,.40),0 1px 4px rgba(0,0,0,.45);
    --shadow-pop:0 1px 2px rgba(0,0,0,.45),0 8px 24px rgba(0,0,0,.55);
    --shadow-soft:0 0 2px rgba(0,0,0,.4);--shadow:var(--shadow-pop);
    --card-border:var(--line);--toast-bg:#272735;--toast-ink:#f4f5f9;
  }`;

export function renderReviewPage({
  title, owner = null, srcName, srcUrl, docPath = '', enginePath = 'seal', roles = [],
  curatedRoles = [], reviewerRole = '', people = [], prereviews = [],
  canCommit = false, gitRemote = null, autoCommit = false, dirty = false, unshared = false, canPR = false, changes = null,
  mdRaw, contentHash, wordCount, comments = [], renderedAt = '', mode = 'static', token = '', generic = false,
  localApp = false, hubUrl = null, seen = null, seenBoot = null,
}) {
  title = decodeEntities(title);   // "# &nbsp;X" → space, not a literal "&nbsp;"
  RENDER_MODE = mode;              // let cardActions() distinguish serve vs static export
  const isGeneric = generic || !roles.length;   // auto-derived summary, not agent-tailored
  if (!roles.length) roles = [{ role: 'General', ...deriveSummary(mdRaw, wordCount) }];

  const comms = comments.map((c) => ({ ...c, anchor_status: c.anchor_status || (c.anchor ? 'unanchored' : 'none') }));
  const here = comms.filter((c) => c.anchor_status === 'here');
  const unanchored = comms.filter((c) => c.anchor && c.anchor_status !== 'here');
  const suggestions = comms.filter((c) => c.suggestion != null);
  const plainComments = comms.filter((c) => c.suggestion == null);

  const fullHtml = renderDocBody(mdRaw, seen && seen.changed.length ? new Set(seen.changed) : null);

  // ---- re-review delta banner ("N blocks changed since your last review") ----
  // Static export: baked server-side when the render was given a --as viewer with
  // a seen marker. Serve: rendered hidden and populated client-side (seenApply)
  // from SEAL.seenBoot once the page knows the viewer's localStorage identity —
  // the same identity comments are attributed with. No marker → no banner.
  const seenBanner = mode === 'serve'
    ? '<div class="seenbanner" id="seenBanner" hidden><span class="sb-txt" id="seenTxt"></span><button class="btn ghost tiny" id="seenNext" type="button">Next change</button></div>'
    : (seen && (seen.changed.length || seen.removed)
        ? `<div class="seenbanner" id="seenBanner"><span class="sb-txt" id="seenTxt">${seen.changed.length === 0 ? `${seen.removed} block${seen.removed === 1 ? '' : 's'} removed since your last review` : `${seen.changed.length} block${seen.changed.length === 1 ? '' : 's'} changed since your last review${seen.removed ? ` (${seen.removed} removed)` : ''}`}</span>${seen.changed.length ? '<button class="btn ghost tiny" id="seenNext" type="button">Next change</button>' : ''}</div>`
        : '');
  const seenMarkBtn = mode === 'serve'
    ? '<button class="seenmark" id="seenMark" type="button" title="Record that you have reviewed this version — the next time it changes, the changed blocks are highlighted for you">✓ Mark as reviewed</button>'
    : '';

  // http(s) url → open it (GitHub). Otherwise a button that reveals doc.md in the OS
  // file manager (browsers block file:// nav, so a plain link wouldn't work).
  const srcIsHttp = /^https?:/i.test(srcUrl || '');
  const srcChip = srcIsHttp
    ? `<a class="src" id="srcChip" href="${escapeHtml(srcUrl)}" target="_blank" rel="noopener" title="Open ${escapeHtml(srcName)} on GitHub">${escapeHtml(srcName)} ↗</a>`
    : `<button type="button" class="src" id="srcChip" title="Reveal ${escapeHtml(srcName)} in your file manager">${escapeHtml(srcName)}</button>`;
  const verChip = `v·${escapeHtml(contentHash.slice(0, 7))}`;

  // Provenance chip — every page says WHO is serving it, in words a non-developer
  // can act on. This is the "which mode am I in" answer that used to live nowhere.
  // Each state gets its own glyph AND spells the save/no-save answer in the
  // VISIBLE label (tooltips don't exist on touch, and screen readers announce the
  // text, not the title): 🟢 = live, comments save; ⏳ = live but short-lived,
  // comments still save; 📄 = frozen file, nothing saves. A padlock is avoided —
  // it misreads as "locked/read-only" — so privacy ("private to this computer")
  // lives in the plain-words tooltip.
  const provChip = mode !== 'serve'
    ? '<span class="src" aria-label="Review location: offline snapshot, read-only — comments do not save here" title="A frozen copy: comments typed here do not save. Ask whoever sent it for the live review link — or open the document in SealMD">📄 offline snapshot · read-only</span>'
    : localApp
      ? '<span class="src" aria-label="Review location: the SealMD app on this computer — comments save automatically" title="This page belongs to the SealMD app, private to this computer — comments save automatically">🟢 SealMD app · comments save</span>'
      : hubUrl
        ? '<span class="src" aria-label="Review location: SealMD running on this computer — comments save automatically" title="This page belongs to SealMD started from a terminal, private to this computer — comments save automatically">🟢 SealMD on this computer · comments save</span>'
        : '<span class="src" aria-label="Review location: a temporary review page — comments still save, only the page itself is short-lived" title="A temporary review page — comments save to the review file, but the page itself goes away when the review stops running. Open the SealMD app to keep reviews in one place">⏳ temporary review page · comments still save</span>';

  // ---- role data: key everything by slug(label) -----------------------------
  const roleMap = {};   // slug -> ready inner html
  const roleLabels = {}; // slug -> human label
  for (const r of roles) {
    const slug = slugifyRole(r.role) || 'general';
    roleMap[slug] = summaryReadyInner(r, wordCount, isGeneric);
    roleLabels[slug] = r.role;
  }
  let defaultLabel = reviewerRole || roles[0].role;
  let defaultSlug = slugifyRole(defaultLabel) || slugifyRole(roles[0].role) || 'general';
  // ponytail: reviewerRole may name a role with no baked summary (e.g. owner role
  // set but no summary.json generated yet) → roleMap[defaultSlug] is undefined and
  // #sumReady renders empty. Fall back to the first role that actually has a body.
  if (!roleMap[defaultSlug]) {
    defaultSlug = slugifyRole(roles[0].role) || 'general';
    defaultLabel = roleLabels[defaultSlug] || roles[0].role;
  }

  // Curated taxonomy (objects {value,label}) — matches sealmd.net's role picker.
  // Fall back to deriving from the pre-generated role labels if not supplied.
  const taxonomy = (Array.isArray(curatedRoles) && curatedRoles.length && typeof curatedRoles[0] === 'object')
    ? curatedRoles.map((c) => ({ slug: c.value, label: c.label }))
    : roles.map((r) => ({ slug: slugifyRole(r.role) || 'general', label: r.role }));
  // ensure every taxonomy slug has a label for client-side labelFor()
  for (const t of taxonomy) if (!roleLabels[t.slug]) roleLabels[t.slug] = t.label;
  // the reviewer's own role always gets a listbox entry (first), even when it
  // isn't in the curated taxonomy — otherwise there's no "For you" to return to.
  if (!isGeneric && !taxonomy.some((t) => t.slug === defaultSlug))
    taxonomy.unshift({ slug: defaultSlug, label: defaultLabel });

  // Single inline role-picker dropdown (mirrors sealmd.net demo.html .rolepick).
  // Spark + "Summary · written for <role>" + a button that opens a listbox of every
  // role the renderer has (taxonomy), plus a "type a role" custom field (#lensForm /
  // #roleInput — the existing custom-role submit path). When the summary is
  // auto-derived (no agent) AND we're in static mode, there's nothing to switch to,
  // so we degrade to a plain non-interactive label (no button/menu).
  const rpSpark = ICONS.spark.replace('class="icon"', 'class="rp-spark"');
  // "For you" framing (prototype sumswitch parity): the default role is the
  // reviewer's own, so the picker reads "written for you (<Role>)" and its
  // listbox entry "For you · <Role>". Suppressed for auto-derived summaries —
  // a generic digest isn't written for anyone.
  const youCur = (slug, label) => (!isGeneric && slug === defaultSlug) ? `you (${label})` : label;
  const youOpt = (slug, label) => (!isGeneric && slug === defaultSlug) ? `For you · ${label}` : label;
  const rpOpts = taxonomy.map((t) =>
    `<button type="button" role="option" class="rp-opt${t.slug === defaultSlug ? ' is-on' : ''}" data-role="${escapeHtml(t.slug)}">${escapeHtml(youOpt(t.slug, t.label))}</button>`).join('');
  const summaryHtml = (isGeneric && mode !== 'serve')
    ? `<div class="rolepick">${rpSpark}<span class="rp-pre">Auto-generated summary · <b>no agent yet</b></span></div>
<div id="sumReady">${roleMap[defaultSlug]}</div>`
    : `<div class="rolepick">
  ${rpSpark}
  <span class="rp-pre">Summary · written for</span>
  <button type="button" class="rp-btn" aria-haspopup="listbox" aria-expanded="false">
    <span class="rp-cur">${escapeHtml(youCur(defaultSlug, defaultLabel))}</span>
    <svg class="rp-car" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
  </button>
  <div class="rp-menu" role="listbox" hidden>
    <form class="rp-custom" id="lensForm">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
      <input id="roleInput" type="text" placeholder="Type a role…" aria-label="Type a role" spellcheck="false">
    </form>
    <div class="rp-sep"></div>
    ${rpOpts}
  </div>
</div>
<div id="sumReady">${roleMap[defaultSlug]}</div>`;

  // ---- AI pre-review: per-role structured findings, keyed by slug like the
  // summaries. The active role's panel bakes into the rail; the client swaps it
  // on role switch (updatePrereview). Serve mode with nothing stored renders the
  // request affordance; a static export renders nothing.
  const preMap = {};
  for (const p of (Array.isArray(prereviews) ? prereviews : [])) {
    const slug = slugifyRole(p && p.role) || 'general';
    const inner = prereviewReadyInner(p);
    if (inner) preMap[slug] = inner;
  }
  const preReviewHtml = preMap[defaultSlug] || (mode === 'serve' ? PREREV_REQ_HTML : '');

  // ---- Change Brief rail pane: what CHANGED in the doc since the brief was written
  // (the baseline snapshot), ranked high-first — added/removed sections = High,
  // modified = Med. Each a number badge + severity tag (mirrors the prototype). Not
  // the role digest. Empty/no-baseline → "up to date". Re-renders on summary_sig.
  const chg = changes && Array.isArray(changes.items) ? changes.items.slice(0, 8) : [];
  const kindLabel = { added: 'Added', removed: 'Removed', modified: 'Edited' };
  const sevLabel = { high: 'High', med: 'Medium', low: 'Low' };
  let _bn = 0;
  const briefItems = chg.map((i) => {
    const jump = i.src ? ` data-src="${escapeHtml(i.src)}" tabindex="0" role="button" title="Jump to this section in the Full doc"` : '';
    let delta = '';
    if (i.kind === 'added') delta = i.after ? `<div class="bchg-delta"><span class="bchg-new">${escapeHtml(i.after)}</span></div>` : '';
    else if (i.kind === 'removed') delta = i.before ? `<div class="bchg-delta"><span class="bchg-old">${escapeHtml(i.before)}</span></div>` : '';
    else if (i.before || i.after) delta = `<div class="bchg-delta">${i.before ? `<span class="bchg-old">${escapeHtml(i.before)}</span> ` : ''}${i.after ? `<span class="bchg-new">${escapeHtml(i.after)}</span>` : ''}</div>`;
    return `<div class="bchg ${i.sev}${i.src ? ' hassrc' : ''}"${jump}><span class="bchg-n">${++_bn}</span><div class="bchg-bd"><div class="bchg-h">${escapeHtml(String(i.heading || ''))}${i.src ? '<span class="bchg-jump" aria-hidden="true">↪</span>' : ''}</div>${delta}<span class="bchg-sev ${i.sev}">${kindLabel[i.kind] || 'Changed'} · ${sevLabel[i.sev] || ''}</span></div></div>`;
  }).join('');
  const briefBody = briefItems
    ? `<div class="bchglist">${briefItems}</div>`
    : (changes && changes.hasBaseline
        ? `<div class="brief-uptodate">No changes since this brief was written — you're up to date.</div>`
        : `Change tracking starts once a role brief is generated. Open <b>Summary</b> for the digest, or <b>Full doc</b> to read every section.`);

  // ---- rail: comments + suggestions -----------------------------------------
  const suggestionsHtml = suggestions.length
    ? `<div class="sg-sec">${suggestions.map(card).join('\n')}</div>`
    : '';
  const cardsHtml = plainComments.map(card).join('\n');
  const cmtCount = plainComments.length;
  const sugCount = suggestions.length;
  const totalCount = comms.length;
  const hasDisposed = comms.some((c) => c.status === 'resolved');
  // Agent-addressed comments awaiting the human's Confirm/Reopen. The #addrNote
  // container always renders (empty when 0) so liveRefresh can swap it in place.
  const addressedCount = comms.filter((c) => c.status === 'addressed').length;
  const addressedNote = addressedCount
    ? `<div class="addr-note">${addressedCount} addressed · awaiting your confirmation</div>`
    : '';
  // Always land the reviewer on the Comments pane (composer + empty-state prompt),
  // the most common first task; Change Brief stays available as a secondary tab.
  const railStart = 'comments';

  const railEmpty = totalCount === 0
    ? `<div class="rail-empty" id="railEmpty">No comments or suggestions yet. Add one above, or select any text in the document to pin a comment.</div>`
    : '';
  const unanchoredNote = unanchored.length
    ? `<div class="rolenote" style="margin-top:10px"><span>⚠ ${unanchored.length} comment(s) lost their anchor — the marked text is no longer in the document.</span></div>`
    : '';

  // ---- client data ----------------------------------------------------------
  // The default role's summary is ALSO emitted as visible DOM in #sumReady, so
  // shipping it again in SEAL.summaries doubles the largest single payload term.
  // Omit it here; the client reads the default from the cached #sumReady node
  // (see DEFAULT_SUMMARY_HTML + summaryFor() below).
  const shippedSummaries = {};
  for (const k in roleMap) if (k !== defaultSlug) shippedSummaries[k] = roleMap[k];
  const SEAL_JS_DATA = JSON.stringify({
    summaries: shippedSummaries, prereviews: preMap, labels: roleLabels, defaultSlug, generic: isGeneric, title: title || srcName, owner: owner || null,
    docPath, enginePath, srcName, mode, wordCount, contentHash,
    people: Array.isArray(people) ? people : [],
    taxonomy: taxonomy.map((t) => ({ slug: t.slug, label: t.label })),
    canCommit, gitRemote, autoCommit, dirty, unshared, canPR, token, localApp,
    seenBoot: seenBoot || null,
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html><html lang="en" data-theme="dark"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="icon" type="image/svg+xml" href="${FAVICON_HREF}">
<title>${escapeHtml(title)} — Seal review</title>
<style>${minCss(`
  ${THEME_CSS}
  *{box-sizing:border-box}
  html,body{height:auto}
  body{margin:0;background:var(--app);color:var(--ink);font-family:var(--font-sans);overflow:visible;line-height:1.5;
    transition:background var(--t-base) var(--ease),color var(--t-base) var(--ease);-webkit-font-smoothing:antialiased;font-weight:400}
  button,input,select,textarea{font-family:inherit}
  a{color:var(--seal)}code{font-family:var(--font-mono)}
  .icon{width:1em;height:1em;display:inline-block;vertical-align:-.12em}
  ::selection{background:var(--violet-soft);color:var(--ink)}
  :root[data-theme="dark"] ::selection{background:#34406e;color:#f4f5f9}
  /* chrome / header / substrip */
  .chrome{position:sticky;top:0;z-index:50;background:var(--panel-2)}
  header.top{background:var(--panel-2);border-bottom:1px solid var(--line);position:relative;z-index:50}
  header.top .row{display:flex;align-items:center;gap:12px;padding:8px 16px;flex-wrap:wrap}
  .backdocs{display:inline-flex;align-items:center;gap:5px;text-decoration:none;color:var(--muted);font-size:13px;font-weight:600;padding:5px 10px 5px 7px;border:1px solid var(--line-strong);border-radius:var(--r-md);margin-right:6px;transition:background var(--t-fast,.15s),color var(--t-fast,.15s)}
  .backdocs:hover{background:var(--fill);color:var(--ink-soft)}
  .backdocs svg{width:15px;height:15px}
  .logo{display:flex;align-items:center;gap:8px;font-weight:600;font-size:16px;color:var(--ink);letter-spacing:-.01em;text-decoration:none;cursor:pointer}
  .logo:hover{opacity:.8}
  .seal-mark{display:inline-flex;align-items:center;justify-content:center;color:var(--seal)}
  .seal-mark svg{width:28px;height:22px;display:block}
  .titlewrap{display:flex;flex-direction:row;align-items:baseline;gap:7px;min-width:0}
  .doctitle{flex:1;font-weight:600;font-size:18px;color:var(--ink);letter-spacing:-.01em;margin-left:2px;outline:none;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .docver{flex:0 0 auto;font-size:11.5px;font-weight:600;color:var(--muted);background:var(--panel);border-radius:var(--r-sm);padding:2px 6px}
  .readprompt{display:flex;align-items:center;gap:12px;min-width:0;flex-wrap:wrap}
  .spacer{flex:1}
  .src{font-family:var(--font-mono);font-size:11.5px;color:var(--muted);background:var(--fill);padding:2px 8px;border-radius:var(--r-sm);text-decoration:none;border:0;cursor:pointer;line-height:1.5}
  button.src:hover,a.src:hover{color:var(--ink);background:var(--fill-strong,var(--fill))}
  a.src:hover{background:var(--panel-hover)}
  .ghost{border:1px solid var(--line-strong);background:var(--fill);color:var(--ink-soft);border-radius:var(--r-md);padding:6px 11px;font-size:12.5px;cursor:pointer;font-family:inherit;font-weight:500}
  .ghost:hover{background:var(--panel-hover)}
  .substrip{display:flex;align-items:center;gap:8px;padding:0 16px 8px 16px;font-size:12px;color:var(--muted);flex-wrap:wrap}
  .badge{font-size:11.5px;font-weight:600;border-radius:var(--r-pill);padding:3px 10px;border:1px solid var(--line-strong);background:var(--fill);color:var(--muted)}
  .badge.ok{color:var(--ok);background:var(--ok-soft);border-color:var(--ok-line)}
  .badge.amber{color:var(--amber);background:var(--amber-soft);border-color:#e7d3b0}
  .badge.seal{color:var(--seal);background:var(--seal-soft);border-color:var(--seal-line)}
  /* mode banner (underline view tabs) */
  .sharenudge{display:flex;align-items:center;gap:10px;padding:8px 14px;font-size:12.5px;
    border-bottom:1px solid var(--line);background:color-mix(in srgb,var(--seal) 14%,var(--panel-2));color:var(--ink-soft);position:relative;z-index:47}
  .sharenudge[hidden]{display:none}
  .sharenudge .sn-txt{flex:1;min-width:0}
  .sharenudge .sn-x{border:0;background:none;color:var(--muted);cursor:pointer;font-size:16px;line-height:1;padding:0 2px}
  .modebanner{font-size:12px;padding:0 10px;display:flex;align-items:center;gap:4px;
    border-bottom:1px solid var(--line);background:var(--panel-2);color:var(--muted);position:relative;z-index:46}
  .modebanner b{color:var(--ink-soft);font-weight:500}
  .modebanner #viewSeg{margin-right:auto;align-self:stretch;background:transparent;border:0;border-radius:0;padding:0;gap:2px;display:inline-flex}
  .modebanner #viewSeg button{font-size:14px;font-weight:600;padding:11px 16px 9px;border-radius:0;color:var(--muted);
    background:transparent;box-shadow:none;border:0;border-bottom:2px solid transparent;cursor:pointer;font-family:inherit}
  .modebanner #viewSeg button:hover{color:var(--ink-soft);background:var(--fill)}
  .modebanner #viewSeg button.on{color:var(--ink);font-weight:700;background:transparent;box-shadow:none;border-bottom-color:var(--seal)}
  .mb-desc{min-width:0;max-width:640px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--muted);padding:9px 0}
  /* workspace / columns */
  .workspace{position:static;top:auto;overflow-y:visible}
  .canvas-area{display:flex;justify-content:center;gap:32px;padding:32px 24px 150px;min-height:100%;max-width:1160px;margin:0 auto}
  .pagecol{width:760px;max-width:100%;flex-shrink:1;min-width:0}
  .summary{display:none;background:var(--paper);border:1px solid var(--line);border-radius:var(--r-lg);box-shadow:var(--shadow-card);padding:32px}
  body.view-summary .summary{display:block}
  .page{display:none;background:var(--paper);border:1px solid var(--card-border);border-radius:var(--r-lg);box-shadow:var(--shadow-card);padding:56px 72px;min-height:880px;position:relative;color:var(--ink-soft)}
  body.view-full .page{display:block}
  .rail{width:312px;flex-shrink:0;position:relative}
  .railhdr{font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin:0 0 10px;font-weight:600}

  /* ================= IDE 3-panel layout (default) =================
     Summary (sticky LEFT) · live doc (CENTER) · rail (RIGHT), all visible at once.
     Reuses the existing #docSummary / #page / .rail nodes. */
  /* IDE mode owns the whole viewport — panels split one screen, so no centered
     column cap; the doc panel absorbs every spare px. */
  body.view-ide .canvas-area{justify-content:flex-start;align-items:flex-start;max-width:none;padding-left:20px;padding-right:20px;--ide-sumw:360px;--ide-railw:312px}
  body.view-ide .workspace{overflow:visible}       /* let the window scroll so the summary can pin */
  body.view-ide .pagecol{display:flex;gap:28px;width:auto;flex:1 1 auto;min-width:0;position:relative}
  body.view-ide .summary{display:block;flex:0 0 var(--ide-sumw);width:var(--ide-sumw);position:sticky;top:24px;align-self:flex-start;max-height:calc(100vh - 48px);overflow-y:auto}
  body.view-ide .page{display:block;flex:1 1 auto;min-width:0}
  body.view-ide .rail{flex:0 0 var(--ide-railw);width:var(--ide-railw)}
  body.view-ide #viewSeg{display:none}             /* both panels always shown — view tabs are redundant */
  /* drag-resize splitter at the summary/doc boundary (lives in .pagecol, not inside the
     overflow:auto summary which would clip the handle) */
  .ide-rz{display:none}
  body.view-ide .ide-rz{display:block;position:absolute;top:0;bottom:0;width:16px;cursor:col-resize;z-index:7;touch-action:none;left:calc(var(--ide-sumw) + 6px)}
  body.view-ide .ide-rz::after{content:"";position:absolute;top:0;bottom:0;left:50%;width:2px;transform:translateX(-50%);background:var(--line);transition:background .12s ease}
  body.view-ide .ide-rz:hover::after,body.view-ide .ide-rz.drag::after{background:var(--seal)}
  body.view-ide .ide-rz:focus-visible{outline:2px solid var(--seal);outline-offset:-2px}
  body.view-ide.hide-summary .ide-rz,body.view-ide.maxed .ide-rz{display:none}
  body.resizing{cursor:col-resize;user-select:none}
  @media (max-width:1100px){
    body.view-ide .ide-rz{display:none}
    body.view-ide .pagecol{flex-direction:column;align-items:stretch}
    body.view-ide .summary{position:static;width:100%;flex:none;max-height:none}
    body.view-ide .panel-toggles{display:none}
  }
  /* panel toggles (VS-Code style) in the mode banner */
  .panel-toggles{display:none}
  body.view-ide .panel-toggles{display:inline-flex;align-items:center;gap:2px;margin-right:8px;padding-right:10px;border-right:1px solid var(--line)}
  .ptg{width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:var(--r-sm);background:transparent;color:var(--muted);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:background .12s ease,color .12s ease}
  .ptg svg{width:18px;height:18px}
  .ptg:hover{background:var(--fill);color:var(--ink-soft)}
  .ptg[aria-pressed="true"]{color:var(--ink-soft)}
  .ptg .fp{opacity:0;transition:opacity .12s ease}
  .ptg[aria-pressed="true"] .fp{opacity:.22}
  .ptg:focus-visible{outline:2px solid var(--seal);outline-offset:2px}
  body.view-ide.hide-summary .summary{display:none}
  body.view-ide.hide-rail .rail{display:none}
  /* per-panel maximize / restore */
  .ide-max{display:none}
  body.view-ide .ide-max{display:inline-flex;position:absolute;top:10px;right:10px;z-index:6;width:26px;height:26px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--paper);color:var(--muted);cursor:pointer;align-items:center;justify-content:center;opacity:.42;transition:opacity .12s,color .12s,background .12s}
  body.view-ide .summary:hover .ide-max,body.view-ide .page:hover .ide-max,body.view-ide .rail:hover .ide-max,body.view-ide .ide-max:focus-visible{opacity:1}
  body.view-ide .ide-max:hover{color:var(--ink-soft);background:var(--fill)}
  body.view-ide .ide-max svg{width:15px;height:15px}
  body.view-ide .ide-max .mn-i,body.view-ide .ide-max .ide-max-lbl{display:none}
  body.view-ide.maxed .ide-max .mx-i{display:none}
  body.view-ide.maxed .ide-max .mn-i{display:inline-flex}
  /* full-screen: an obvious, always-visible "Exit full screen" pill below the chrome */
  body.view-ide.maxed .ide-max{position:fixed;top:124px;right:24px;z-index:60;width:auto;height:32px;padding:0 13px;gap:7px;opacity:1;font:inherit;font-size:12px;font-weight:600;color:var(--ink-soft);background:var(--paper);border-color:var(--line-strong);box-shadow:0 2px 10px rgba(0,0,0,.22)}
  body.view-ide.maxed .ide-max .ide-max-lbl{display:inline}
  body.view-ide.maxed .ide-max:hover{color:var(--ink);background:var(--fill)}
  body.view-ide.maxed .canvas-area{justify-content:center}
  body.view-ide.maxed .summary,body.view-ide.maxed .page,body.view-ide.maxed .rail{display:none}
  body.view-ide.max-summary .summary{display:block;flex:none;width:100%;max-width:860px;margin:0 auto;position:relative}
  body.view-ide.max-doc .page{display:block;max-width:900px;margin:0 auto}
  body.view-ide.max-rail .pagecol{display:none}
  body.view-ide.max-rail .rail{display:block;width:100%;max-width:760px;margin:0 auto}
  /* the rail is a fixed reading column — no maximize handle (only summary + doc expand/resize) */
  body.view-ide .rail > .ide-max,body.view-ide .rail > .ide-rz{display:none}
  /* wide screens: let prose breathe wider than the classic 70ch column */
  body.view-ide .page :is(p,li){max-width:85ch}
  /* ================= end IDE layout ================= */
  /* document typography */
  .page :is(h1,h2,h3,h4,p,li,td,th){font-family:var(--font-sans)}
  .page h1{font-size:28px;font-weight:500;margin:0 0 6px;color:var(--ink);letter-spacing:-.02em;line-height:1.25}
  .page h2{font-size:19px;font-weight:500;margin:24px 0 8px;color:var(--ink);letter-spacing:-.01em;line-height:1.3}
  .page h3{font-size:15px;font-weight:500;margin:16px 0 4px;color:var(--ink)}
  .page h4{font-size:13.5px;font-weight:600;margin:14px 0 4px;color:var(--ink-soft)}
  .page p{font-size:16px;line-height:1.7;color:var(--ink-soft);margin:8px 0;max-width:70ch}
  .page strong{color:var(--ink);font-weight:600}
  .page ul,.page ol{margin:8px 0;padding-left:24px}
  .page li{font-size:16px;line-height:1.7;color:var(--ink-soft);margin:4px 0;max-width:70ch}
  /* Wide tables scroll horizontally instead of squeezing every cell into a tall
     word-per-line stack (block + max-content + overflow-x). */
  .page table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch;width:max-content;max-width:100%;
    border-collapse:collapse;margin:12px 0;font-size:13px}
  .page th,.page td{border:1px solid var(--line);padding:8px 12px;text-align:left;vertical-align:top;min-width:150px;max-width:320px}
  .page td:first-child,.page th:first-child{min-width:96px}
  .page th{background:var(--panel);font-weight:600;font-size:12px;color:var(--ink)}
  .page blockquote{border-left:3px solid var(--seal-line);background:var(--seal-soft);margin:12px 0;padding:8px 16px;color:var(--ink-soft);border-radius:0 var(--r-sm) var(--r-sm) 0}
  .page hr{border:0;border-top:1px solid var(--line);margin:24px 0}
  .page code{font-size:13px;background:var(--panel);padding:1px 5px;border-radius:var(--r-sm);color:var(--seal-ink)}
  .page pre{background:var(--panel);color:var(--ink-soft);border-radius:var(--r-md);padding:16px 18px;overflow-x:auto;font-size:13px;border:1px solid var(--line)}
  .page pre code{background:transparent;color:inherit;padding:0}
  /* mermaid: pre-render, reserve space + show the styled source box (from .page pre);
     post-render (mermaid sets data-processed), drop the box and center the SVG, which
     keeps its intrinsic width so a wide diagram scrolls (overflow-x:auto) instead of
     shrinking illegibly to fit .page */
  pre.mermaid:not([data-processed]){min-height:120px}
  /* While loading (import + run pending) hide the raw source so the reviewer sees a
     clean placeholder box, not a flash of 'graph TD; A-->B' that then swaps to an SVG. */
  pre.mermaid:not([data-processed]):not(.mermaid-fallback){color:transparent;position:relative;
    background-image:linear-gradient(100deg,transparent 30%,var(--panel) 50%,transparent 70%);
    background-size:200% 100%;animation:mermShimmer 1.4s linear infinite}
  /* A 'Loading diagram…' label so a slow CDN import reads as pending, not dead/broken
     (mirrors the .mermaid-fallback::before pattern). Cleared once processed/fallback. */
  pre.mermaid:not([data-processed]):not(.mermaid-fallback)::before{content:"Loading diagram…";
    display:block;font-family:var(--font-sans);font-size:11px;color:var(--muted)}
  @keyframes mermShimmer{from{background-position:200% 0}to{background-position:-200% 0}}
  /* Genuine failure (CDN blocked/offline or an unparseable diagram) re-reveals the
     readable source and labels it as a diagram — matching the img-blocked chip pattern. */
  pre.mermaid.mermaid-fallback{color:var(--ink-soft)}
  pre.mermaid.mermaid-fallback::before{content:"Diagram source (preview unavailable)";display:block;
    font-family:var(--font-sans);font-size:11px;color:var(--muted);margin-bottom:8px}
  pre.mermaid[data-processed]{background:transparent;border:0;padding:0;overflow-x:auto;max-width:100%;text-align:center}
  /* Let the SVG keep its intrinsic width so a diagram wider than the doc column
     overflows and the container's overflow-x:auto engages (legible + scrollable)
     rather than being clamped to 100% and shrunk unreadably small. */
  pre.mermaid[data-processed] svg{max-width:none;height:auto}
  /* in-doc anchor highlight */
  mark.cmt-hl{background:var(--amber-soft,#fdf0d0);border-bottom:2px solid #e7b54d;border-radius:2px;padding:0 1px;cursor:pointer;color:inherit;transition:background var(--t-fast,.15s) ease}
  mark.cmt-hl:hover,mark.cmt-hl.active{background:#f7d98a}
  :root[data-theme="dark"] mark.cmt-hl{background:#5a4a1e;border-bottom-color:#caa23f;color:#f4f5f9}
  :root[data-theme="dark"] mark.cmt-hl:hover,:root[data-theme="dark"] mark.cmt-hl.active{background:#7a6526}
  body.view-ide mark.cmt-hl{border-bottom:2px solid var(--amber)}   /* hosted parity: amber underline in the 3-panel view */
  .anchor{scroll-margin-top:120px}.blk{position:relative}
  .page [id^="blk-"]{scroll-margin-top:120px}
  /* ponytail: summary->doc provenance jump */
  .hassrc{cursor:pointer;border-radius:6px;transition:background var(--t-fast,.15s) ease}
  .hassrc:hover,.hassrc:focus{background:var(--seal-soft);outline:none}
  .jarr{margin-left:6px;color:var(--seal);font-size:.85em;opacity:.4;transition:opacity var(--t-fast,.15s) ease}
  .hassrc:hover .jarr,.hassrc:focus .jarr{opacity:1}
  .page [id^="blk-"].blk-ref{position:relative}
  .page [id^="blk-"].blk-ref::before{content:"";position:absolute;left:-14px;top:.25em;bottom:.25em;width:3px;border-radius:2px;background:var(--seal);opacity:.55}
  .page [id^="blk-"].blk-flash{animation:blkflash 1.5s ease}
  @keyframes blkflash{0%,100%{background:transparent}12%{background:var(--seal-soft)}}
  /* re-review delta: blocks changed since the viewer's "Mark as reviewed" marker */
  .page [id^="blk-"].chg{position:relative;background:var(--amber-soft);border-radius:var(--r-sm)}
  .page [id^="blk-"].chg::before{content:"";position:absolute;left:-14px;top:.25em;bottom:.25em;width:3px;border-radius:2px;background:var(--amber);opacity:.75}
  .seenbanner{display:flex;align-items:center;gap:10px;margin:0 0 18px;padding:8px 12px;font-size:12.5px;
    border:1px solid var(--line-strong);border-left:3px solid var(--amber);border-radius:var(--r-md);background:var(--amber-soft);color:var(--ink-soft)}
  .seenbanner[hidden]{display:none}
  .seenbanner .sb-txt{flex:1;min-width:0;font-weight:var(--w-announce)}
  .seenmark{display:inline-flex;position:absolute;top:10px;right:44px;z-index:6;align-items:center;gap:5px;padding:4px 10px;font:inherit;font-size:12px;font-weight:600;
    border:1px solid var(--line);border-radius:var(--r-sm);background:var(--paper);color:var(--muted);cursor:pointer;opacity:.5;transition:opacity .12s,color .12s,border-color .12s}
  .page:hover .seenmark,.seenmark:focus-visible{opacity:1;color:var(--ok);border-color:var(--ok-line)}
  body.view-md .seenmark{display:none}
  /* inline block editor (serve + owner): edit headings/paragraphs in place, like sealmd.net */
  body.editing-on #docBody [data-editable]{border-radius:5px;cursor:text;transition:background .12s ease,box-shadow .12s ease}
  body.editing-on #docBody [data-editable]:hover{background:var(--fill)}
  body.editing-on #docBody [data-editable][contenteditable="true"]:focus{outline:none;background:var(--paper);box-shadow:0 0 0 2px var(--violet-soft),0 0 0 3px var(--violet-ring)}
  /* hover "+" inserter in the gap after each block (edit mode) — add a section right there */
  .blk-add{display:none}
  body.editing-on .blk-add{display:block;position:relative;height:12px;margin:1px 0;cursor:pointer}
  body.editing-on .blk-add::before{content:"";position:absolute;left:0;right:0;top:50%;height:1px;background:var(--seal);opacity:0;transition:opacity .12s ease}
  body.editing-on .blk-add::after{content:"+";position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:19px;height:19px;line-height:17px;text-align:center;border:1px solid var(--line);border-radius:50%;background:var(--paper);color:var(--muted);font-size:14px;opacity:0;transition:opacity .12s ease,color .12s ease,border-color .12s ease}
  body.editing-on .blk-add:hover::before{opacity:.5}
  body.editing-on .blk-add:hover::after{opacity:1;color:var(--seal);border-color:var(--seal)}
  /* summary surface */
  .summary .lead{font-size:18px;line-height:1.55;color:var(--ink);margin:16px 0 0;font-weight:400}
  .summary .lead b,.summary .lead strong{font-weight:600}
  .summary h3{font-size:11px;text-transform:uppercase;letter-spacing:.06em;font-weight:600;color:var(--muted);margin:24px 0 4px}
  .task-list-item{list-style:none}
  .task-list-item input[type=checkbox]{margin:0 .4em 0 -1.1em;vertical-align:middle}
  .katex-display,math[display=block]{display:block;margin:.8em 0;text-align:center;overflow-x:auto}
  .summary ul.keys{list-style:none;padding:0;margin:8px 0 0}
  .summary ul.keys li{display:flex;gap:12px;align-items:flex-start;padding:12px 0;border-bottom:1px solid var(--line);font-size:15px}
  .summary ul.keys li .kk{color:var(--muted);min-width:152px;font-size:13px;padding-top:2px}
  .summary ul.keys li.nolabel .vv{flex:1}
  .summary ul.keys li .vv{color:var(--ink)}
  .summary ul.keys li .vv b,.summary ul.keys li .vv strong{color:var(--ink);font-weight:600}
  .summary .judge{background:var(--panel);border:0;border-left:2px solid var(--sev-high);border-radius:var(--r-sm);padding:12px 14px;margin-top:14px;color:var(--ink-soft);font-size:14px;line-height:1.55;display:flex;gap:10px;align-items:flex-start}
  .summary .judge .ji{flex-shrink:0;width:7px;height:7px;border-radius:50%;background:var(--sev-high);margin-top:7px}
  .summary .judge b,.summary .judge strong{color:var(--ink);font-weight:600}
  /* 3-panel view: "Your call to make" reads as amber, not severity-red (hosted parity) */
  body.view-ide .summary .judge{border-left-color:var(--amber)}
  body.view-ide .summary .judge .ji{background:var(--amber)}
  /* 3-panel view is narrow: stack each key decision (label above value) instead of the
     two-column label→value split used at full width (hosted parity) */
  body.view-ide .summary ul.keys li{flex-wrap:wrap}
  body.view-ide .summary ul.keys li .kk{min-width:0;flex:0 0 auto}
  .summary .meta2{font-size:12px;color:var(--muted);margin-top:24px;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  .summary .meta2 .sep{color:var(--line-strong)}
  .rsecs{margin-top:4px}
  .rsec{padding:9px 0;border-bottom:1px dashed var(--line)}
  .rsh{font-weight:650;font-size:14px;color:var(--ink)}
  .rsd{font-size:14px;color:var(--ink-soft);margin-top:2px;line-height:1.5}
  .rsd b,.rsd strong{color:var(--ink);font-weight:600}
  /* role switcher — inline .rolepick dropdown */
  .rolepick{position:relative;display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:16px;font-size:13px;color:var(--muted)}
  .rolepick .rp-spark{width:15px;height:15px;color:var(--seal);flex-shrink:0}
  .rp-pre{font-weight:500}
  .rp-btn{display:inline-flex;align-items:center;gap:6px;padding:5px 6px 5px 12px;border-radius:var(--r-pill);border:1px solid var(--line-strong);background:var(--panel);color:var(--ink);font:inherit;font-weight:600;cursor:pointer;transition:background var(--t-fast) var(--ease),border-color var(--t-fast) var(--ease)}
  .rp-btn:hover{background:var(--panel-hover);border-color:var(--seal-line)}
  .rp-btn[aria-expanded="true"]{border-color:var(--seal);background:var(--seal-soft)}
  .rp-car{width:15px;height:15px;color:var(--muted);transition:transform var(--t-fast) var(--ease)}
  .rp-btn[aria-expanded="true"] .rp-car{transform:rotate(180deg)}
  .rp-menu{position:absolute;top:calc(100% + 6px);left:0;z-index:50;min-width:236px;background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-lg,12px);box-shadow:var(--shadow-pop);padding:6px}
  .rp-menu[hidden]{display:none}
  .rp-opt{display:flex;align-items:center;gap:10px;width:100%;text-align:left;padding:8px 10px;border:0;background:none;border-radius:var(--r-md);font:inherit;font-size:13.5px;color:var(--ink-soft);cursor:pointer}
  .rp-opt:hover{background:var(--panel-hover);color:var(--ink)}
  .rp-opt::before{content:"";width:7px;height:7px;border-radius:50%;flex-shrink:0;box-shadow:inset 0 0 0 1.5px var(--line-strong)}
  .rp-opt.is-on{color:var(--ink);font-weight:600}
  .rp-opt.is-on::before{background:var(--seal);box-shadow:none}
  .rp-sep{height:1px;background:var(--line);margin:6px 4px}
  .rp-custom{display:flex;align-items:center;gap:9px;padding:5px 10px}
  .rp-custom svg{width:14px;height:14px;color:var(--muted);flex-shrink:0}
  .rp-custom input{flex:1;min-width:0;border:0;background:none;font:inherit;font-size:13.5px;color:var(--ink);padding:3px 0}
  .rp-custom input::placeholder{color:var(--faint)}
  .rolenote{background:var(--amber-soft);color:var(--amber);border-radius:8px;padding:7px 11px;font-size:12.5px;margin:8px 0;display:flex;align-items:center;gap:8px}
  .rolenote b{font-weight:600}
  .rolenote .copycmd{white-space:nowrap;flex-shrink:0}
  .rolenote .copycmd code{background:rgba(0,0,0,.18);padding:0 4px;border-radius:3px}
  .rolenote{flex-wrap:wrap}
  .rolenote .pastecmd{font-family:var(--mono,ui-monospace,SFMono-Regular,Menlo,monospace);background:rgba(0,0,0,.22);color:var(--ink,#fff);padding:2px 7px;border-radius:5px;font-size:12px;white-space:nowrap}
  .rolenote .sk-spin{width:13px;height:13px;border:2px solid color-mix(in srgb,var(--amber) 30%,transparent);border-top-color:var(--amber);border-radius:50%;animation:sk-spin .7s linear infinite;flex-shrink:0}
  /* skeleton */
  .summary .prep-tag{display:inline-flex;align-items:center;gap:8px;font-size:18px;line-height:1.55;color:var(--ink);margin:16px 0 0;font-weight:400}
  .summary .prep-tag .sk-spin{width:14px;height:14px;border:2px solid var(--line-strong);border-top-color:var(--muted);border-radius:50%;animation:sk-spin .7s linear infinite;flex-shrink:0}
  @keyframes sk-spin{to{transform:rotate(360deg)}}
  .sk-summary{margin-top:20px;display:flex;flex-direction:column;gap:10px}
  .sk-summary .sk-line,.sk-summary .sk-h{border-radius:var(--r-sm);background:linear-gradient(90deg,var(--fill) 25%,var(--fill-strong) 37%,var(--fill) 63%);background-size:400% 100%;animation:sk-shimmer 1.4s ease infinite}
  .sk-summary .sk-line{height:13px}
  .sk-summary .sk-h{height:15px;width:34%;margin-top:10px}
  .sk-summary .sk-w80{width:80%}.sk-summary .sk-w60{width:60%}
  @keyframes sk-shimmer{0%{background-position:100% 0}100%{background-position:0 0}}
  @media (prefers-reduced-motion:reduce){
    .rolenote .sk-spin,.summary .prep-tag .sk-spin{animation:none}
    .sk-summary .sk-line,.sk-summary .sk-h{animation:none;background:var(--fill)}
  }
  /* rail seg + panes */
  .railseg{display:inline-flex;background:var(--fill);border:1px solid var(--line);border-radius:var(--r-md);padding:3px;width:100%;margin-bottom:12px}
  .railseg button{flex:1;border:0;background:transparent;padding:8px;border-radius:var(--r-md);font-size:13px;color:var(--ink-soft);cursor:pointer;font-weight:500;display:flex;align-items:center;justify-content:center;gap:6px}
  .railseg button.on{background:var(--thumb);color:var(--ink);box-shadow:var(--shadow-soft);font-weight:500}
  .railseg .cnt{font-size:10px;font-weight:600;background:var(--muted);color:var(--paper);border-radius:var(--r-sm);padding:0 6px;min-width:16px;text-align:center}
  .railseg button.on .cnt{background:var(--ink)}
  .railseg button.on .cnt.muted{background:var(--muted)}
  .railseg .cnt.sug{background:var(--seal);color:#fff;margin-left:4px}
  .railseg button.on .cnt.sug{background:var(--seal)}
  .railpane{display:none}
  .railpane.on{display:block}
  .brief{background:var(--paper);border:1px solid var(--card-border);border-radius:var(--r-lg);padding:16px;margin-bottom:12px;box-shadow:var(--shadow-card)}
  .brief .bh{margin-bottom:16px}
  .brief .k{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:4px}
  .brief .t{font-size:14px;font-weight:500;color:var(--ink);margin-bottom:4px}
  .brief .s{font-size:11px;color:var(--muted)}
  .brief .bbody{font-size:13px;color:var(--ink-soft);line-height:1.55}
  .brief-lead{margin:0 0 12px;color:var(--ink)}
  .bchglist{display:flex;flex-direction:column;gap:8px}
  .bchg{display:flex;gap:9px;align-items:flex-start;padding:9px 10px;border:1px solid var(--line);border-radius:var(--r-md);background:var(--paper)}
  .bchg.high{border-left:3px solid var(--sev-high,#b3334c)}
  .bchg.med{border-left:3px solid var(--amber,#d9a800)}
  .bchg.low{border-left:3px solid var(--ink-soft)}
  .bchg.hassrc{cursor:pointer}
  .bchg.hassrc:hover{border-color:var(--seal);box-shadow:0 0 0 1px var(--seal)}
  .bchg-jump{margin-left:5px;color:var(--seal);font-size:11px}
  .bchg-delta{font-size:11.5px;line-height:1.45;margin-top:5px}
  .bchg-old{color:var(--muted);text-decoration:line-through;text-decoration-thickness:1px;text-decoration-color:color-mix(in srgb,var(--del,#b3334c) 55%,transparent)}
  .bchg-new{color:var(--ink-soft);box-shadow:inset 0 -2px 0 var(--ins,#cfe8cf)}
  .bchg-n{flex-shrink:0;width:18px;height:18px;border-radius:50%;background:var(--ink-soft);color:var(--paper);font-size:10px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;margin-top:1px}
  .bchg-bd{min-width:0;flex:1}
  .bchg-h{font-size:12.5px;line-height:1.4;color:var(--ink)}
  .bchg-sev{display:inline-flex;align-items:center;gap:5px;margin-top:6px;font-size:9px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
  .bchg-sev::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--muted)}
  .bchg-sev.high::before{background:var(--sev-high,#b3334c)}
  .bchg-sev.med::before{background:var(--amber,#d9a800)}
  .brief-uptodate{font-size:12.5px;color:var(--muted);line-height:1.5}
  .brieffoot{font-size:11px;color:var(--muted);padding:0 16px 12px;text-align:center}
  /* AI pre-review panel (rail, above the composer) */
  .prerev{background:var(--paper);border:1px solid var(--card-border);border-radius:var(--r-lg);box-shadow:var(--shadow-card);padding:14px;margin-bottom:12px}
  .prerev:empty{display:none}
  .prerev .pr-hd{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  .prerev .pr-k{font-size:11px;text-transform:uppercase;letter-spacing:.06em;font-weight:600;color:var(--muted);margin-right:auto}
  .pr-chip{font-size:11px;font-weight:600;border-radius:var(--r-pill);padding:2px 8px;border:1px solid var(--line-strong);background:var(--fill);color:var(--muted)}
  .pr-chip.blocker{color:var(--sev-high);background:var(--del-soft);border-color:transparent}
  .pr-chip.warn{color:var(--amber);background:var(--amber-soft);border-color:transparent}
  .pr-list{margin-top:4px}
  .pr-item{display:flex;gap:8px;align-items:flex-start;padding:10px 0;border-bottom:1px solid var(--line)}
  .pr-item:last-child{border-bottom:0;padding-bottom:2px}
  .pr-item.hassrc{cursor:pointer}
  .pr-sev{flex-shrink:0;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;border-radius:var(--r-sm);padding:2px 6px;margin-top:1px;color:var(--muted);background:var(--fill)}
  .pr-sev.blocker{color:var(--sev-high);background:var(--del-soft)}
  .pr-sev.warn{color:var(--amber);background:var(--amber-soft)}
  .pr-item .pr-bd{min-width:0}
  .pr-item .pr-t{font-size:13px;font-weight:600;color:var(--ink);line-height:1.4}
  .pr-item .pr-d{font-size:12.5px;color:var(--ink-soft);margin-top:2px;line-height:1.5}
  .pr-empty{font-size:12.5px;color:var(--muted);margin-top:8px;line-height:1.5}
  .pr-clear{font-size:12.5px;color:var(--ink-soft);margin-top:8px;line-height:1.5}
  .prerev .pr-req{margin-top:8px}
  .pr-pending{display:flex;gap:8px;align-items:center;font-size:12.5px;color:var(--ink-soft);margin-top:10px;line-height:1.45}
  .pr-pending .sk-spin{width:14px;height:14px;border:2px solid var(--line-strong);border-top-color:var(--muted);border-radius:50%;animation:sk-spin .7s linear infinite;flex-shrink:0}
  .cmt-compose{margin-bottom:12px}
  .cmt-quote{display:flex;align-items:flex-start;gap:6px;background:var(--panel);border-left:2px solid var(--seal);padding:8px 12px;margin-bottom:8px;border-radius:var(--r-sm);font-size:12px;color:var(--ink-soft)}
  .cmt-quote[hidden]{display:none}
  .cmt-quote .cq-text{flex:1;min-width:0}
  .cmt-quote .cq-x{border:0;background:none;color:var(--muted);cursor:pointer;font-size:15px;line-height:1}
  #cmtInput{width:100%;border:1px solid var(--line);border-radius:8px;padding:8px 12px;font-size:13px;font-family:inherit;resize:vertical;min-height:60px;outline:none;color:var(--ink);background:var(--input-fill)}
  #cmtInput:focus{border-color:var(--seal);box-shadow:0 0 0 2px var(--seal-soft)}
  #cmtAuthor{width:100%;border:1px solid var(--line);border-radius:8px;padding:7px 12px;font-size:12.5px;font-family:inherit;outline:none;color:var(--ink);background:var(--input-fill);margin-top:8px}
  #cmtAuthor:focus{border-color:var(--seal)}
  .cmt-summary-hint{margin-top:7px;font-size:11.5px;line-height:1.45;color:var(--muted)}
  .linkbtn{border:0;background:none;padding:0;font:inherit;color:var(--seal);cursor:pointer;text-decoration:underline}
  .cmt-summary-hint .linkbtn{font-size:inherit}
  /* once a passage is pinned the comment is already anchored — drop the hint */
  .cmt-compose:has(.cmt-quote:not([hidden])) .cmt-summary-hint{display:none}
  .cmt-compose-row{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;font-size:12px}
  .cmt-hint{color:var(--muted);flex:1}
  .cmt-out{background:var(--panel);border:1px solid var(--line);border-radius:var(--r-sm);padding:9px 11px;font-family:var(--font-mono);font-size:11px;color:var(--ink-soft);white-space:pre-wrap;word-break:break-all;margin-top:8px;display:none}
  .cmt-filter{display:flex;gap:6px;margin-bottom:12px}
  /* cards */
  .cards{display:flex;flex-direction:column;gap:12px}
  .sg-sec{margin-bottom:12px;display:flex;flex-direction:column;gap:12px}
  .rail-empty{font-size:13px;color:var(--muted);padding:16px;text-align:center;line-height:1.5}
  .card{background:var(--paper);border:1px solid var(--card-border);border-radius:var(--r-lg);box-shadow:var(--shadow-card);padding:12px;cursor:pointer;transition:box-shadow var(--t-fast) var(--ease),border-color var(--t-fast) var(--ease);position:relative}
  .card.focus,.card.cur{border-color:var(--violet);box-shadow:0 0 0 2px var(--violet-soft),var(--shadow-card)}
  .card.disposed{opacity:.6}
  .cfilter{display:inline-flex;gap:2px;background:var(--fill);border:1px solid var(--line);border-radius:var(--r-md);padding:2px;margin-bottom:10px}
  .cfilter button{border:0;background:none;color:var(--muted);font:inherit;font-size:12px;font-weight:600;padding:5px 11px;border-radius:calc(var(--r-md) - 2px);cursor:pointer}
  .cfilter button.on{background:var(--paper);color:var(--ink);box-shadow:var(--shadow-card)}
  body.cf-open #paneComments .card.disposed{display:none!important}
  body.cf-dismissed #paneComments .card:not(.disposed){display:none!important}
  .card .chead{display:flex;align-items:center;gap:8px;margin-bottom:8px}
  .card .av{width:26px;height:26px;border-radius:50%;background:var(--ink-soft);color:var(--paper);font-size:10px;font-weight:500;display:flex;align-items:center;justify-content:center;flex-shrink:0}
  .card .av.agent{background:var(--violet)}.card .av.pm{background:var(--ok)}
  .card .who-name{font-size:13px;font-weight:600;color:var(--ink)}
  .card .who-sub{font-size:11px;color:var(--muted)}
  .card .ctype{margin-left:auto;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;padding:2px 8px;border-radius:var(--r-sm);background:var(--panel);color:var(--muted)}
  .card .ctype.suggest{background:var(--seal-soft);color:var(--seal)}
  /* 3-panel view: the type tag is plain uppercase text, not a filled pill (hosted parity) */
  body.view-ide #cards .ctype{background:transparent;padding:0;font-size:10px;font-weight:700;color:var(--muted)}
  .card .quoted{font-size:11px;color:var(--muted);border-left:2px solid var(--line);padding:2px 0 2px 8px;margin:4px 0 8px;line-height:1.4;max-height:48px;overflow:hidden}
  .card .ctext{font-size:13px;color:var(--ink-soft);line-height:1.55}
  .card .body{font-size:13px;color:var(--ink-soft);line-height:1.5}
  .thread{margin-top:8px;display:flex;flex-direction:column;gap:8px}
  .reply{display:flex;gap:8px}
  .reply .rav{width:22px;height:22px;border-radius:50%;background:var(--muted);color:var(--paper);font-size:9px;font-weight:500;display:flex;align-items:center;justify-content:center;flex-shrink:0}
  .reply .rb{font-size:13px;color:var(--ink-soft);line-height:1.45}
  .reply .rb .rn{font-weight:600;color:var(--ink);font-size:12px;margin-bottom:1px}
  /* suggestion card */
  .card.sg{border-left:3px solid var(--violet)}
  .card.sg.disposed{opacity:.72}
  .sg-badge{font-size:10.5px;font-weight:700;border-radius:999px;padding:1px 7px;margin-left:auto}
  .sg-badge.open{background:var(--violet-soft);color:var(--violet)}
  .sg-badge.no{background:#fbeae6;color:#c1432e}
  .sg-badge.addr{background:var(--ok-soft);color:var(--ok)}
  .cbadge.addr{font-size:11px;color:var(--ok);margin-top:8px;font-weight:600}
  .addr-note{background:var(--ok-soft);color:var(--ok);border-radius:8px;padding:7px 11px;font-size:12.5px;font-weight:600;margin:0 0 10px}
  .sg-q{font-size:12px;color:var(--muted);text-decoration:line-through;border-left:2px solid var(--line);padding-left:8px;margin:6px 0 3px}
  .sg-prop{font-size:14px;color:var(--ink);background:var(--violet-soft);border-radius:7px;padding:7px 10px}
  .sg-arrow{color:var(--violet);font-weight:700;margin-right:4px}
  .sg-disp{font-size:12.5px;color:var(--ink-soft);margin-top:6px}
  /* 3-panel view (hosted parity): the rail has no always-on composer — you comment by
     selecting text in the doc (the floating composer). It only appears here if a quote
     is pinned into the rail. The whole-document hint is hidden with it. */
  body.view-ide #paneComments .cmt-compose{display:none}
  body.view-ide #paneComments .cmt-compose:has(#cmtQuote:not([hidden])){display:block}
  body.view-ide #paneComments .cmt-summary-hint{display:none}
  body.view-ide #paneComments .cmt-compose textarea{min-height:40px}
  /* full-doc Google-Docs margin notes */
  body.view-full #paneComments .cmt-compose,body.view-full #paneComments #railEmpty{display:none}
  body.view-full #paneComments .sg-sec{position:relative;z-index:7;margin-bottom:10px}
  body.view-full #cards{position:relative;padding:6px 0}
  body.view-full #cards>.card{position:absolute;left:0;right:0;margin:0;box-shadow:var(--shadow-card);transition:top .16s ease,box-shadow var(--t-fast) ease}
  body.view-full #cards>.card.cur{z-index:6;box-shadow:0 0 0 2px var(--seal),var(--shadow-pop)}
  .card.flash{animation:cardflash 1s ease}
  @keyframes cardflash{0%,100%{box-shadow:var(--shadow-card)}25%{box-shadow:0 0 0 2px var(--seal)}}
  /* footer / jump / toast / composer */
  /* header ··· More menu */
  .hmenu{position:relative}
  #moreBtn{font-size:16px;line-height:1;letter-spacing:1px;padding:6px 10px}
  .hm-list{position:absolute;top:calc(100% + 4px);right:0;z-index:60;min-width:210px;background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-md);box-shadow:var(--shadow-pop,0 6px 20px rgba(4,4,52,.12));padding:5px;display:flex;flex-direction:column;gap:1px}
  .hm-list[hidden]{display:none}
  .hm-list button{display:flex;align-items:center;justify-content:space-between;gap:12px;text-align:left;background:transparent;border:0;color:var(--ink);font:inherit;font-size:13px;cursor:pointer;padding:8px 10px;border-radius:var(--r-sm)}
  .hm-list button:hover{background:var(--fill)}
  .hm-list kbd{font-family:inherit;font-size:11px;color:var(--muted);background:var(--fill);border-radius:4px;padding:1px 5px}
  /* ⌘K command palette */
  .cmdk{position:fixed;inset:0;z-index:300;background:rgba(4,4,20,.42);display:flex;align-items:flex-start;justify-content:center;padding-top:14vh}
  .cmdk[hidden]{display:none}
  .cmdk-box{width:min(560px,92vw);background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-lg);box-shadow:var(--shadow-pop,0 20px 60px rgba(4,4,52,.4));overflow:hidden}
  #cmdkInput{width:100%;box-sizing:border-box;border:0;border-bottom:1px solid var(--line);background:transparent;color:var(--ink);font:inherit;font-size:15px;padding:15px 18px;outline:0}
  .cmdk-list{max-height:min(52vh,420px);overflow-y:auto;padding:6px}
  .cmdk-item{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:var(--r-sm);cursor:pointer;color:var(--ink);font-size:13.5px}
  .cmdk-item .ci-cat{margin-left:auto;font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em}
  .cmdk-item.sel,.cmdk-item:hover{background:var(--seal-soft);color:var(--seal-ink,var(--seal))}
  .cmdk-empty{padding:16px 14px;color:var(--muted);font-size:13px}
  .offline-banner{position:fixed;top:0;left:0;right:0;z-index:200;background:#b3261e;color:#fff;text-align:center;padding:7px 14px;font-size:12.5px;font-weight:600;box-shadow:var(--shadow-card)}
  .offline-banner code{background:rgba(255,255,255,.18);border-radius:3px;padding:0 4px}
  .opt-pending{opacity:.6}
  body.offline #cmtPost,body.offline #scPost,body.offline [data-accept],body.offline [data-dismiss],body.offline [data-confirm],body.offline [data-reopen],body.offline #selbtn{pointer-events:none;opacity:.45}
  body.offline #cmtInput,body.offline #scInput{opacity:.6;pointer-events:none}
  .railjump{position:fixed;right:16px;bottom:64px;z-index:81;display:none;align-items:center;gap:7px;background:var(--ink);color:var(--paper);padding:8px 12px;border-radius:var(--r-pill);font-size:12px;font-weight:600;text-decoration:none;box-shadow:var(--shadow-pop);cursor:pointer}
  .railjump:hover{background:var(--ink-press)}
  .railjump .rj-count{background:var(--paper);color:var(--ink);border-radius:999px;font-size:11px;font-weight:600;min-width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;padding:0 5px}
  .toast{position:fixed;bottom:64px;left:50%;transform:translateX(-50%) translateY(20px);background:var(--toast-bg);color:var(--toast-ink);padding:12px 16px;border-radius:var(--r-lg);font-size:13px;font-weight:500;box-shadow:var(--shadow-pop);z-index:90;opacity:0;pointer-events:none;border:1px solid var(--card-border);transition:opacity var(--t-slow) var(--ease),transform var(--t-slow) var(--ease);display:flex;align-items:center;gap:9px;max-width:90%}
  .toast.on{opacity:1;transform:translateX(-50%) translateY(0)}
  .toast .ts{width:24px;height:24px;border-radius:50%;background:var(--ok);display:flex;align-items:center;justify-content:center;flex-shrink:0}
  .toast .ts .icon{width:14px;height:14px;color:#fff}
  .selcompose{position:fixed;z-index:85;width:300px;max-width:calc(100vw - 24px);background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-md);box-shadow:var(--shadow-pop);padding:10px;animation:pop var(--t-fast) var(--ease)}
  .selcompose[hidden]{display:none}
  .sc-modetabs{display:inline-flex;background:var(--fill);border:1px solid var(--line);border-radius:var(--r-md);padding:2px;margin-bottom:8px}
  .sc-modetabs button{border:0;background:transparent;padding:4px 11px;border-radius:var(--r-sm);font-size:12px;cursor:pointer;color:var(--ink-soft);font-family:inherit;font-weight:500}
  .sc-modetabs button.on{background:var(--thumb);color:var(--ink);box-shadow:var(--shadow-soft)}
  .sc-quote{font-size:11.5px;font-style:italic;color:var(--muted);border-left:2px solid var(--seal);padding:2px 0 2px 8px;margin-bottom:7px;max-height:42px;overflow:hidden;line-height:1.4}
  .selcompose textarea,.selcompose input{width:100%;border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;font-size:13px;resize:vertical;outline:none;color:var(--ink);background:var(--input-fill);margin-bottom:7px}
  .selcompose textarea{min-height:46px}
  /* @-mention picker + will-notify chips */
  .mentionmenu{position:fixed;z-index:95;min-width:180px;max-width:260px;background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-md);box-shadow:var(--shadow-pop);padding:4px;max-height:220px;overflow:auto}
  .mentionmenu[hidden]{display:none}
  .mentionmenu .mi{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:var(--r-sm);cursor:pointer;font-size:13px}
  .mentionmenu .mi.sel,.mentionmenu .mi:hover{background:var(--panel-hover)}
  .mentionmenu .mav{width:20px;height:20px;border-radius:50%;background:var(--seal);color:#fff;font-size:9px;font-weight:600;display:flex;align-items:center;justify-content:center}
  .mentionmenu .mh{color:var(--muted);font-size:11px}
  .willnotify{display:flex;flex-wrap:wrap;gap:4px;margin:2px 0 7px;font-size:11px;color:var(--muted);align-items:center}
  .willnotify .nchip{background:var(--seal-soft);color:var(--seal-ink);border:1px solid var(--seal-line);border-radius:var(--r-pill);padding:1px 8px;font-weight:600}
  /* owner actions */
  .owneract{display:none}
  body.can-edit .owneract{display:inline-flex}
  .cactions{gap:6px;margin-top:9px}
  body.can-edit .cactions{display:flex}
  /* static export: shown in place of the hidden accept/dismiss row */
  .static-act-note{margin-top:9px;font-size:11.5px;color:var(--muted);line-height:1.4}
  .static-act-note code{font-size:11px;background:var(--fill);border:1px solid var(--line);border-radius:4px;padding:0 4px}
  body.can-edit .static-act-note{display:none}
  .cacc{font-size:11px;color:var(--ins);margin-top:8px;font-weight:600}
  /* in-page inline editor toggle (serve + owner only) — the ✎ Edit button flips the doc
     into block-by-block contenteditable editing (body.editing-on), like sealmd.net */
  .editdoc{display:none;position:absolute;top:10px;left:10px;z-index:6;align-items:center;gap:5px;padding:4px 10px;font:inherit;font-size:12px;font-weight:600;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--paper);color:var(--muted);cursor:pointer;opacity:.5;transition:opacity .12s,color .12s,background .12s,border-color .12s}
  body.can-edit .editdoc{display:inline-flex}
  .page:hover .editdoc,.editdoc:focus-visible,body.editing-on .editdoc{opacity:1}
  .editdoc:hover{color:var(--ink-soft);background:var(--fill)}
  body.editing-on .editdoc{color:var(--seal);border-color:var(--seal-line);background:var(--seal-soft)}
  /* Markdown source view (mode: Markdown) */
  .docmd{display:none;flex-direction:column;gap:10px}
  body.view-md #docBody{display:none}
  body.view-md .docmd{display:flex}
  body.view-md .editdoc{display:none}
  .mdbar{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--muted);border-bottom:1px solid var(--line);padding-bottom:8px}
  .md-src{margin:0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.6;color:var(--ink-soft);tab-size:2}
  /* substrip mode menu (Reviewing / Writing / Markdown) — hosted-style dropdown */
  .modemenu{position:relative;margin-left:2px}
  .mm-btn{display:inline-flex;align-items:center;gap:7px;background:transparent;border:0;color:var(--ink-soft);font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;padding:5px 8px;border-radius:var(--r-sm)}
  .mm-btn:hover{background:var(--fill)}
  .mm-dot{width:7px;height:7px;border-radius:50%;background:var(--seal)}
  body.view-md .mm-dot,body.editing-on .mm-dot{background:var(--amber)}
  .mm-caret{width:14px;height:14px;color:var(--muted)}
  .mm-list{position:absolute;top:calc(100% + 4px);left:0;z-index:40;min-width:230px;background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-md);box-shadow:var(--shadow-pop,0 6px 20px rgba(4,4,52,.12));padding:5px;display:flex;flex-direction:column;gap:1px}
  .mm-list[hidden]{display:none}   /* [hidden] must win over the explicit display */
  .mm-list button{display:flex;flex-direction:column;align-items:flex-start;gap:1px;text-align:left;background:transparent;border:0;color:var(--ink);font:inherit;font-size:13px;font-weight:600;cursor:pointer;padding:8px 10px;border-radius:var(--r-sm)}
  .mm-list button small{font-weight:400;font-size:11.5px;color:var(--muted)}
  .mm-list button:hover{background:var(--fill)}
  .mm-list button.on{background:var(--seal-soft);color:var(--seal-ink,var(--seal))}
  .mm-list button.on small{color:var(--seal-ink,var(--seal));opacity:.8}
  /* inline reply composer (serve mode) — matches the selection composer inputs */
  .replybox{margin-top:8px}
  .replybox[hidden]{display:none}
  .replybox textarea{width:100%;border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;font-size:13px;resize:vertical;outline:none;color:var(--ink);background:var(--input-fill);min-height:42px;margin-bottom:4px}
  .replybox textarea:focus{border-color:var(--seal);box-shadow:0 0 0 2px var(--seal-soft)}
  .sc-email{width:100%;border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;font-size:13px;outline:none;color:var(--ink);background:var(--input-fill);margin-bottom:7px}
  .sc-email:focus{border-color:var(--seal);box-shadow:0 0 0 2px var(--seal-soft)}
  .sc-email.autofilled{border-color:var(--seal-line);background:var(--seal-soft)}
  /* share dialog: send kit */
  .sharebtns{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;align-items:center}
  #bundleRow .filepath{margin:8px 0 6px}
  .sharefiles{list-style:none;margin:6px 0 10px;padding:0;display:flex;flex-direction:column;gap:5px}
  .sharefiles li{display:flex;align-items:baseline;gap:8px;font-size:12.5px}
  .sharefiles code{background:var(--input-fill,rgba(0,0,0,.06));border:1px solid var(--line);border-radius:5px;padding:1px 6px;color:var(--ink);white-space:nowrap}
  .sharefiles .fnote{color:var(--muted);font-size:11.5px}
  .copyblock{margin:8px 0;border:1px solid var(--line);border-radius:var(--r-md);overflow:hidden;background:var(--panel)}
  .copyblock .cbhd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 9px;font-size:11.5px;font-weight:600;color:var(--ink-soft);background:var(--fill);border-bottom:1px solid var(--line)}
  .copyblock textarea.copytext{width:100%;box-sizing:border-box;border:0;outline:none;resize:vertical;padding:9px 10px;font:inherit;font-size:12px;line-height:1.5;color:var(--ink);background:transparent;white-space:pre-wrap}
  .sharedlg{position:fixed;inset:0;z-index:120;background:rgba(16,16,26,.4);display:flex;align-items:center;justify-content:center}
  .sharedlg[hidden]{display:none}
  .sharecard{background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-lg);box-shadow:var(--shadow-pop);padding:18px 20px;width:440px;max-width:calc(100vw - 32px)}
  .sharehd{display:flex;align-items:center;justify-content:space-between;font-weight:600;font-size:15px;margin-bottom:10px}
  .sharecard .opt{border:1px solid var(--line);border-radius:var(--r-md);padding:11px 13px;margin-bottom:9px}
  .sharecard .opt b{font-size:13px}.sharecard .opt p{margin:3px 0 0;font-size:12.5px;color:var(--muted);line-height:1.5}
  .sharecard .opt code{font-size:11.5px;background:var(--panel);padding:1px 5px;border-radius:4px;word-break:break-all}
  .sharecard .opt .btn{margin-top:8px}
  .sharecard .opt .filepath{margin:6px 0 0}.sharecard .opt .filepath code{display:block;padding:5px 7px;word-break:break-all}
  .sharecard .opt .filebtns{display:flex;gap:6px;flex-wrap:wrap}
  .selcompose textarea:focus,.selcompose input:focus{border-color:var(--seal);box-shadow:0 0 0 2px var(--seal-soft)}
  .sc-out{background:var(--panel);border:1px solid var(--line);border-radius:var(--r-sm);padding:8px 10px;font-family:var(--font-mono);font-size:11px;color:var(--ink-soft);white-space:pre-wrap;word-break:break-all;margin-bottom:7px;display:none}
  .sc-row{display:flex;justify-content:flex-end;gap:7px;margin-top:4px;align-items:center}
  .sc-hint{font-size:11px;color:var(--muted);flex:1;line-height:1.35}
  #selbtn{position:absolute;display:none;z-index:84;gap:4px}
  #selbtn button{border:1px solid var(--line-strong);background:var(--paper);color:var(--ink);border-radius:var(--r-md);padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;box-shadow:var(--shadow-pop);font-family:inherit}
  #selbtn button:hover{background:var(--panel-hover)}
  .btn{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line-strong);background:var(--fill);color:var(--ink-soft);border-radius:var(--r-md);padding:7px 13px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit}
  .btn.primary{background:var(--seal);color:var(--on-accent);border-color:var(--seal)}
  .btn.primary:hover{background:var(--seal-press)}
  .btn.ghost{background:var(--fill);color:var(--ink-soft)}
  .btn.tiny{padding:5px 10px;font-size:12px}
  .autocommit{display:inline-flex;align-items:center;gap:5px;font-size:12.5px;color:var(--ink-soft);border:1px solid var(--line-strong);background:var(--fill);border-radius:var(--r-md);padding:6px 10px;cursor:pointer;user-select:none}
  .autocommit input{accent-color:var(--seal);margin:0}
  #prRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .swc{display:inline-flex;align-items:center;gap:9px;font-size:12.5px;font-weight:600;color:var(--ink-soft);padding:8px 13px;border:1px solid var(--line-strong);background:var(--fill);border-radius:var(--r-md);cursor:pointer;user-select:none}
  .swc input{position:absolute;opacity:0;width:0;height:0}
  .swc .tr{position:relative;width:32px;height:18px;border-radius:999px;background:var(--line-strong);transition:background .15s;flex:none}
  .swc .tr::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:transform .15s}
  .swc input:checked + .tr{background:var(--seal)}
  .swc input:checked + .tr::after{transform:translateX(14px)}
  .swc input:focus-visible + .tr{outline:2px solid var(--seal);outline-offset:2px}
  .swc[aria-disabled=true]{opacity:.55;cursor:default}
  /* uniform Share-dialog controls: one height, one gap, aligned */
  .sharecard .opt .btn,.sharecard .opt .swc{min-height:36px;padding-top:0;padding-bottom:0;box-sizing:border-box;margin-top:8px}
  .sharecard #prRow,.sharecard .sharebtns{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  @keyframes pop{from{transform:translateY(5px) scale(.99);opacity:0}to{transform:none;opacity:1}}
  /* responsive */
  @media (max-width:1100px){
    .canvas-area{flex-direction:column;align-items:center;gap:24px;padding:24px 16px 150px}
    .pagecol{width:100%;max-width:760px}
    .rail{width:100%;max-width:760px}
    .railjump{display:inline-flex}
    body.view-full #cards>.card[data-anchor]{position:relative;left:auto;right:auto;top:auto !important}
  }
  @media (max-width:1024px){.doctitle{max-width:200px}}
  @media (max-width:640px){
    .page{padding:32px 22px;min-height:0}
    .summary{padding:22px}
    .railseg button{min-height:40px}
    header.top .row{gap:8px;padding:8px 12px}
    .doctitle{max-width:120px}
    .readprompt{flex-basis:100%;order:5;gap:10px}
    .canvas-area{padding:16px 8px 150px;gap:16px}
  }
`)}</style>
<!-- With scripts disabled (hardened/sandboxed reader) nothing ever adds .mermaid-fallback,
     so the transparent-source rule above would leave a permanently blank box. Keep the
     diagram source legible when JS never runs. -->
<noscript><style>pre.mermaid{color:var(--ink-soft)!important}</style></noscript></head>
<body class="mode-view view-ide${hasDisposed ? ' cf-open' : ''}">
<div class="chrome" id="chrome">
  <header class="top">
    <div class="row">
      ${hubUrl ? `<a class="backdocs" href="${escapeHtml(hubUrl)}" title="Back to Documents (⌘[)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>Documents</a>` : ''}
      <a class="logo" href="https://sealmd.net" target="_blank" rel="noopener" title="Seal — sealmd.net"><span class="seal-mark">${SEAL_SVG}</span> Seal</a>
      <div class="titlewrap">
        <div class="doctitle" id="docTitle" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
        <span class="docver" id="sealHandle" title="Document version">${verChip}</span>
      </div>
      <div class="readprompt">
      </div>
      <span class="spacer"></span>
      ${(!gitRemote && canCommit) ? `<button class="ghost" id="needRemote" title="This document isn’t on GitHub yet — connect it to share the review">↗ Connect to GitHub to share</button>` : ''}
      <button class="ghost" id="shareBtn" title="Share this review">↗ Share</button>
      <button class="ghost" id="themeBtn" title="Toggle theme" aria-label="Toggle theme">◐</button>
      ${mode === 'serve' ? `<div class="hmenu" id="moreMenu">
        <button class="ghost" id="moreBtn" type="button" aria-haspopup="true" aria-expanded="false" title="More" aria-label="More actions">···</button>
        <div class="hm-list" id="moreList" role="menu" hidden>
          <button data-act="cmdk" role="menuitem">Command palette<kbd>⌘K</kbd></button>
          <button data-act="copypath" role="menuitem">Copy document path</button>
          <button data-act="copymd" role="menuitem">Copy Markdown source</button>
          ${canCommit ? '<button data-act="commit" role="menuitem">Commit &amp; push</button>' : ''}
          <button data-act="reload" role="menuitem">Reload</button>
        </div>
      </div>` : ''}
      ${provChip}
    </div>
    <div class="substrip">
      ${srcChip}
      <span style="margin-left:2px">${escapeHtml(defaultLabel)} view</span>
    </div>
  </header>
  ${(mode === 'serve' && gitRemote && canCommit) ? `<div class="sharenudge" id="shareNudge"${(unshared && totalCount > 0 && !autoCommit) ? '' : ' hidden'}>
    <span class="sn-txt"><b>Your comments aren't shared yet</b> — saved on this machine but not pushed. Reviewers won't see them until you do.</span>
    <button class="btn primary tiny" id="nudgeCommit">↗ Commit &amp; push</button>
    <button class="sn-x" id="nudgeDismiss" type="button" aria-label="Dismiss">&times;</button>
  </div>` : ''}
  <div class="modebanner" id="modeBanner">
    <div class="panel-toggles">
      <button class="ptg" id="tgSummary" type="button" aria-pressed="true" aria-label="Toggle summary panel" title="Summary panel (⌘⌥B · Ctrl+Alt+B)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><line x1="9" y1="5" x2="9" y2="19"/><rect class="fp" x="3.8" y="5.8" width="4.4" height="12.4" rx="1" fill="currentColor" stroke="none"/></svg></button>
      <button class="ptg" id="tgRail" type="button" aria-pressed="true" aria-label="Toggle activity panel" title="Activity panel (⌘⌥K · Ctrl+Alt+K)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><line x1="15" y1="5" x2="15" y2="19"/><rect class="fp" x="15.8" y="5.8" width="4.4" height="12.4" rx="1" fill="currentColor" stroke="none"/></svg></button>
    </div>
    <div class="seg" id="viewSeg">
      <button data-view="summary" class="on">Summary</button>
      <button data-view="full">Full doc</button>
    </div>
    ${mode === 'serve' ? `<div class="modemenu" id="modeMenu">
      <button class="mm-btn" id="mmBtn" type="button" aria-haspopup="true" aria-expanded="false"><span class="mm-dot"></span><span id="mmLabel">Reviewing</span><svg class="mm-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></button>
      <div class="mm-list" id="mmList" role="menu" hidden>
        <button data-mode="review" role="menuitem" class="on">Reviewing<small>Comment &amp; suggest on the document</small></button>
        <button data-mode="write" role="menuitem">Writing<small>Edit the document text</small></button>
        <button data-mode="markdown" role="menuitem">Markdown<small>Read the raw .md source</small></button>
      </div>
    </div>` : `<span class="mb-desc" id="modeBannerDesc">— read-only export.</span>`}
  </div>
</div>

<div class="workspace" id="workspace">
  <div class="canvas-area">
    <div class="pagecol">
      <section class="summary" id="docSummary"><button class="ide-max" data-max="summary" type="button" aria-label="Expand summary panel" title="Expand / restore panel (Esc)"><svg class="mx-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/></svg><svg class="mn-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3"/></svg><span class="ide-max-lbl">Exit full screen</span></button>${summaryHtml}</section>
      <article class="page" id="page"><button class="ide-max" data-max="doc" type="button" aria-label="Expand document panel" title="Expand / restore panel (Esc)"><svg class="mx-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/></svg><svg class="mn-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3"/></svg><span class="ide-max-lbl">Exit full screen</span></button>${mode === 'serve' ? '<button class="editdoc" id="editDoc" type="button" title="Edit the document inline">✎ Edit</button><div class="docmd" id="docMd" hidden><div class="mdbar"><span>Raw Markdown source</span><span class="spacer"></span><button class="btn ghost tiny" id="mdCopy" type="button">Copy</button></div><pre class="md-src" id="mdSrc"></pre></div>' : ''}${seenMarkBtn}${seenBanner}<div class="docbody" id="docBody">${fullHtml}</div></article>
      <div class="ide-rz" data-rz="sum" tabindex="0" role="separator" aria-orientation="vertical" aria-label="Resize summary panel"></div>
    </div>
    <aside class="rail">
      <div class="railseg" id="railSeg">
        <button data-pane="brief"${railStart === 'brief' ? ' class="on"' : ''}>Change Brief</button>
        <button data-pane="comments"${railStart === 'comments' ? ' class="on"' : ''}>Comments <span class="cnt muted" id="cmtCnt"${cmtCount ? '' : ' style="display:none"'}>${cmtCount}</span><span class="cnt sug" id="sugCnt"${sugCount ? '' : ' style="display:none"'}>${sugCount} sug</span></button>
      </div>

      <div class="railpane${railStart === 'brief' ? ' on' : ''}" id="paneBrief">
        <div class="brief" id="brief">
          <div class="bh"><div class="k">Change Brief</div>
            <div class="t">${chg.length ? `${chg.length} change${chg.length === 1 ? '' : 's'} since this brief` : (changes && changes.hasBaseline ? 'What changed since this brief' : 'Change tracking not started yet')}</div></div>
          <div class="bbody">${briefBody}</div>
        </div>
        <div class="brieffoot">Edits since the <b>${escapeHtml(defaultLabel)}</b> brief was written · ranked by impact.</div>
      </div>

      <div class="railpane${railStart === 'comments' ? ' on' : ''}" id="paneComments">
        <div class="prerev" id="preReview">${preReviewHtml}</div>
        <div class="cmt-compose">
          <div class="cmt-quote" id="cmtQuote" hidden><span class="cq-text" id="cmtQuoteText"></span>
            <button class="cq-x" id="cmtQuoteClear" type="button" aria-label="Remove pin">&times;</button></div>
          <textarea id="cmtInput" placeholder="Add a comment on this document… (type @ to tag)" rows="2"></textarea>
          <div class="cmt-summary-hint" id="cmtSummaryHint">Commenting on the whole document. To pin a comment to a specific passage, <button type="button" class="linkbtn" id="cmtToFull">select any text</button> in the document.</div>
          <input id="cmtAuthor" placeholder="Your name">
          <div class="cmt-compose-row">
            <span class="spacer"></span>
            <button class="btn ghost tiny" id="cmtCancel" type="button">Cancel</button>
            <button class="btn primary tiny" id="cmtPost" type="button">Save</button>
          </div>
          <pre class="cmt-out" id="cmtOut"></pre>
        </div>
        ${hasDisposed ? `<div class="cfilter" id="cFilter"><button data-cf="open" class="on">Open</button><button data-cf="dismissed">Dismissed</button><button data-cf="all">All</button></div>` : ''}
        <div id="addrNote">${addressedNote}</div>
        <div id="suggBox">${suggestionsHtml}</div>
        <div class="cards" id="cards">${cardsHtml}</div>
        <div id="railExtra">${unanchoredNote}${railEmpty}</div>
      </div>
    </aside>
  </div>
</div>

<a class="railjump" id="railJump" href="#railSeg">Brief &amp; comments${totalCount ? `<span class="rj-count">${totalCount}</span>` : ''}</a>

<div class="offline-banner" id="offlineBanner" hidden>⚠ Disconnected — ${localApp ? 'the SealMD app' : 'the review page'} went offline; comments, suggestions &amp; edits are paused until it's back.</div>
<div class="toast" id="toast"></div>
<div class="cmdk" id="cmdk" hidden><div class="cmdk-box"><input id="cmdkInput" type="text" placeholder="Type a command…" autocomplete="off" spellcheck="false"><div class="cmdk-list" id="cmdkList" role="listbox"></div></div></div>

<div id="selbtn"><button data-act="comment">💬 Comment</button><button data-act="suggest">✎ Suggest</button></div>
<div class="selcompose" id="selCompose" hidden>
  <div class="sc-modetabs" id="scModeTabs"><button data-mode="comment" class="on">Comment</button><button data-mode="suggest">Suggest</button></div>
  <div class="sc-quote" id="scQuote"></div>
  <input id="scSuggest" placeholder="Proposed replacement text" style="display:none">
  <textarea id="scInput" placeholder="Add comment… (type @ to tag)"></textarea>
  <pre class="sc-out" id="scOut"></pre>
  <div class="sc-row">
    <span class="spacer"></span>
    <button class="btn ghost tiny" id="scCancel">Cancel</button>
    <button class="btn primary tiny" id="scPost">Comment</button>
  </div>
</div>
<div class="mentionmenu" id="mentionMenu" hidden></div>
<div class="sharedlg" id="shareDlg" hidden>
  <div class="sharecard">
    <div class="sharehd">↗ Share this review <button class="btn ghost tiny" id="shareClose">×</button></div>
    <div id="shareBody"></div>
  </div>
</div>

<script>${minJs(`
const SEAL = ${SEAL_JS_DATA};
// The default role's summary is shipped ONCE, as the initial #sumReady DOM (not
// re-inlined in SEAL.summaries). Cache it now so a role-switch back to the default
// can restore it. summaryFor(slug) is the single lookup both paths go through.
var DEFAULT_SUMMARY_HTML=(function(){var d=document.getElementById('sumReady');return d?d.innerHTML:'';})();
function summaryFor(slug){return slug===SEAL.defaultSlug?DEFAULT_SUMMARY_HTML:(SEAL.summaries[slug]||'');}
function hasSummary(slug){return slug===SEAL.defaultSlug||!!SEAL.summaries[slug];}
// SECURITY: attach the per-session token to every same-origin /api/* call so the
// server can reject anything that didn't originate from this page (CSRF defense).
if(SEAL.token){const _f=window.fetch;window.fetch=(u,o)=>{o=o||{};if(typeof u==='string'&&u.startsWith('/api/')){o.headers={...(o.headers||{}),'x-seal-token':SEAL.token};}return _f(u,o);};}
// Theme rides a COOKIE, not localStorage: every review server gets a fresh port and
// localStorage is per-origin (port included), so the choice never stuck across docs.
// Cookies ignore the port — one choice covers the hub and every review page.
const root=document.documentElement, tk='seal-theme';
function themeGet(){try{const m=document.cookie.match(/(?:^|; )seal-theme=(dark|light)/);if(m)return m[1];return localStorage.getItem(tk);}catch(e){return null;}}
function themeSet(n){try{document.cookie='seal-theme='+n+';path=/;max-age=31536000';localStorage.setItem(tk,n);}catch(e){}}
try{const s=themeGet(); if(s) root.setAttribute('data-theme',s);}catch(e){}
document.getElementById('themeBtn').onclick=()=>{const n=root.getAttribute('data-theme')==='dark'?'light':'dark';root.setAttribute('data-theme',n);themeSet(n);};

var body=document.body, page=document.getElementById('page'),
    cardsEl=document.getElementById('cards'), workspace=document.getElementById('workspace');

// ---- ?layout=classic — single-column fallback (hosted parity). Drops the IDE
// 3-panel shell and brings the Summary | Full-doc tabs back as the primary nav
// (#viewSeg is only hidden under body.view-ide; setView() drives it as before).
try{if(new URL(location.href).searchParams.get('layout')==='classic'){body.classList.remove('view-ide');body.classList.add('view-summary');}}catch(e){}

// ---- view toggle (persist so post-save reload doesn't jump to Summary) ----
function setView(v){
  // In the IDE 3-panel layout the summary + doc are BOTH always visible, so a view
  // switch never changes the layout — it only runs the full-doc side effects (anchor
  // highlighting / card alignment) that other code triggers via setView('full').
  if(body.classList.contains('view-ide')){
    if(v==='full'){highlightAnchors();scheduleAlign();markReferencedBlocks();}
    return;
  }
  document.querySelectorAll('#viewSeg button').forEach(x=>x.classList.toggle('on',x.dataset.view===v));
  body.classList.remove('view-summary','view-full','view-md');body.classList.add('view-'+v);
  try{sessionStorage.setItem('seal-view',v)}catch(e){}
  if(v==='full'){highlightAnchors();scheduleAlign();markReferencedBlocks();}
  // ponytail: re-mark on role switch only if it proves needed — pills live in the
  // summary header, hidden in full view, so this covers the common path.
}
document.getElementById('viewSeg').addEventListener('click',e=>{const b=e.target.closest('button');if(b)setView(b.dataset.view);});
{const tf=document.getElementById('cmtToFull');if(tf)tf.onclick=()=>{setView('full');if(page&&page.scrollIntoView)page.scrollIntoView({behavior:'smooth',block:'start'});};}

// ===== IDE 3-panel: panel toggles, maximize (URL-synced), drag-resize — all persisted =====
(function(){
  if(!body.classList.contains('view-ide')) return;
  var canvas=document.querySelector('.canvas-area');
  function lsGet(k){ try{ return localStorage.getItem('seal.ide.'+k); }catch(_){ return null; } }
  function lsSet(k,v){ try{ localStorage.setItem('seal.ide.'+k, v); }catch(_){} }
  function clamp(x,lo,hi){ return Math.max(lo, Math.min(hi, x)); }
  // -- panel show/hide (persist globally across docs) --
  function setPanelHidden(which, hidden){
    body.classList.toggle(which==='summary'?'hide-summary':'hide-rail', hidden);
    var b=document.getElementById(which==='summary'?'tgSummary':'tgRail');
    if(b) b.setAttribute('aria-pressed', String(!hidden));
    lsSet(which==='summary'?'hideSummary':'hideRail', hidden?'1':'0');
  }
  function togglePanel(which){ setPanelHidden(which, !body.classList.contains(which==='summary'?'hide-summary':'hide-rail')); }
  var tgS=document.getElementById('tgSummary'), tgR=document.getElementById('tgRail');
  if(tgS) tgS.addEventListener('click', function(){ togglePanel('summary'); });
  if(tgR) tgR.addEventListener('click', function(){ togglePanel('rail'); });
  if(lsGet('hideSummary')==='1') setPanelHidden('summary', true);
  if(lsGet('hideRail')==='1') setPanelHidden('rail', true);
  // -- maximize / restore, reflected in ?max= so browser Back exits full screen --
  function applyMax(which){
    body.classList.remove('maxed','max-summary','max-doc','max-rail');
    if(which){ body.classList.add('maxed','max-'+which); }
  }
  function currentMax(){ return body.classList.contains('max-summary')?'summary':body.classList.contains('max-doc')?'doc':null; }
  function toggleMax(which){
    if(currentMax()===which){
      if(history.state && history.state.sealMax){ history.back(); return; }
      applyMax(null);
      var u0=new URL(location.href); u0.searchParams.delete('max'); history.replaceState({}, '', u0); return;
    }
    applyMax(which);
    var u=new URL(location.href); u.searchParams.set('max', which);
    history.pushState({sealMax:which}, '', u);
  }
  function restoreMax(){ var w=currentMax(); if(w) toggleMax(w); }
  window.addEventListener('popstate', function(e){
    var which=(e.state && e.state.sealMax) || new URL(location.href).searchParams.get('max') || null;
    applyMax(which==='summary'||which==='doc' ? which : null);
  });
  document.addEventListener('click', function(e){
    var mb=e.target.closest('.ide-max'); if(!mb) return; e.preventDefault(); toggleMax(mb.getAttribute('data-max'));
  });
  document.addEventListener('keydown', function(e){
    if(e.key==='Escape' && body.classList.contains('maxed')){ restoreMax(); return; }
    if((e.metaKey||e.ctrlKey) && e.altKey){
      if(e.code==='KeyB'){ e.preventDefault(); togglePanel('summary'); }
      else if(e.code==='KeyK'){ e.preventDefault(); togglePanel('rail'); }
    }
  });
  (function(){ var m=new URL(location.href).searchParams.get('max'); if(m==='summary'||m==='doc') applyMax(m); })();
  // -- drag / keyboard resize of the summary width (persist globally) --
  if(canvas){
    var saved=parseInt(lsGet('sumw'),10);
    if(saved) canvas.style.setProperty('--ide-sumw', clamp(saved,280,560)+'px');
    function px(v){ return parseInt(getComputedStyle(canvas).getPropertyValue(v),10) || 0; }
    var rz=document.querySelector('.ide-rz[data-rz="sum"]');
    if(rz){
      function setW(w){ var cw=clamp(w,280,560); canvas.style.setProperty('--ide-sumw', cw+'px'); lsSet('sumw', cw); }
      rz.addEventListener('mousedown', function(e){
        e.preventDefault(); var sx=e.clientX, sw=px('--ide-sumw');
        rz.classList.add('drag'); body.classList.add('resizing');
        function mv(ev){ setW(sw + (ev.clientX - sx)); }
        function up(){ rz.classList.remove('drag'); body.classList.remove('resizing'); document.removeEventListener('mousemove',mv); document.removeEventListener('mouseup',up); }
        document.addEventListener('mousemove',mv); document.addEventListener('mouseup',up);
      });
      rz.addEventListener('keydown', function(e){ var d=e.key==='ArrowLeft'?-16:(e.key==='ArrowRight'?16:0); if(!d) return; e.preventDefault(); setW(px('--ide-sumw')+d); });
    }
  }
  // doc is always visible in IDE — run the full-view side effects once on load
  try{ highlightAnchors(); scheduleAlign(); markReferencedBlocks(); }catch(_){}
})();

// ---- rail pane toggle ----
function setPane(name){
  document.querySelectorAll('#railSeg button').forEach(b=>b.classList.toggle('on',b.dataset.pane===name));
  document.querySelectorAll('.railpane').forEach(p=>p.classList.toggle('on',p.id==='pane'+name[0].toUpperCase()+name.slice(1)));
  if(name==='comments')scheduleAlign();
}
document.getElementById('railSeg').addEventListener('click',e=>{const b=e.target.closest('button');if(b)setPane(b.dataset.pane);});
// comment filter: Open (hide dismissed) / Dismissed / All
const cFilter=document.getElementById('cFilter');
function setCFilter(f){body.classList.remove('cf-open','cf-dismissed','cf-all');body.classList.add('cf-'+f);
  if(cFilter)cFilter.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.cf===f));
  try{sessionStorage.setItem('seal-cfilter',f)}catch(e){}
  scheduleAlign();}
if(cFilter){cFilter.addEventListener('click',e=>{const b=e.target.closest('button');if(b)setCFilter(b.dataset.cf);});
  var _cf=null;try{_cf=sessionStorage.getItem('seal-cfilter')}catch(e){}
  setCFilter(_cf==='dismissed'||_cf==='all'?_cf:'open');}

// ---- role switcher (inline .rolepick dropdown) ----
function slugifyRole(s){return String(s==null?'':s).toLowerCase().trim().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,64);}
function nearestRole(input){
  // The default slug isn't in SEAL.summaries anymore (its body lives in the DOM),
  // so fold it back into the candidate set here for matching + fallback.
  const want=slugifyRole(input); const keys=[SEAL.defaultSlug].concat(Object.keys(SEAL.summaries).filter(k=>k!==SEAL.defaultSlug));
  if(hasSummary(want)) return {hit:want,exact:true};
  let best=null,score=0;
  for(const k of keys){const a=k.split('_'),b=want.split('_');const ov=a.filter(x=>b.includes(x)).length;if(ov>score){score=ov;best=k;}}
  return {hit:best||keys[0],exact:false};
}
function labelFor(slug){return SEAL.labels[slug]||slug.replace(/_/g,' ').replace(/\\b\\w/g,c=>c.toUpperCase());}
// picker display: the reviewer's own role reads "you (<Role>)" (For-you default)
function displayLabel(slug){const l=labelFor(slug);return(!SEAL.generic&&slug===SEAL.defaultSlug)?'you ('+l+')':l;}
// The .rolepick header is stable; the summary body (#sumReady) and any role-note are
// hot-swapped. clearAfterPicker() drops everything after the .rolepick so a fresh
// body can be appended, mirroring the old clearAfterPills() but anchored on .rolepick.
function clearAfterPicker(){
  const host=document.getElementById('docSummary');const pick=host.querySelector('.rolepick');
  if(!pick)return{host,pick:null};
  let n=pick.nextSibling;while(n){const x=n;n=n.nextSibling;x.remove();}
  return {host,pick};
}
// Reflect the active role in the picker: button label + the listbox dot.
function setActiveRole(slug,label){
  const cur=document.querySelector('#docSummary .rp-cur');if(cur)cur.textContent=label;
  document.querySelectorAll('#docSummary .rp-opt').forEach(o=>o.classList.toggle('is-on',o.dataset.role===slug));
}
function escapeText(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function escapeAttr(s){return escapeText(s).replace(/"/g,'&quot;');}
function applyRole(slug){
  const {pick}=clearAfterPicker();if(!pick)return;
  const wrap=document.createElement('div');wrap.id='sumReady';wrap.innerHTML=summaryFor(slug);
  pick.parentNode.appendChild(wrap);
  setActiveRole(slug,displayLabel(slug));
  updatePrereview(slug,labelFor(slug));
  try{sessionStorage.setItem('seal-role',slug)}catch(e){}
}
// No live generation, no spinner, no polling: hand the user the EXACT command to
// paste into their AI session. The tailored summary appears here after they run
// it and the page re-renders. Show the nearest baked summary meanwhile.
function showPasteCommand(label,near){
  const {pick}=clearAfterPicker();if(!pick)return;
  const cmd='/sealmd:seal-role "'+label+'"';
  const note=document.createElement('div');note.className='rolenote';
  note.innerHTML='<span>No <b>'+escapeText(label)+'</b> summary yet. Paste this into your AI session (Claude Code) to generate one — it shows up here after you run it. Meanwhile you\\'re seeing <b>'+escapeText(labelFor(near))+'</b>.</span>'+
    '<code class="pastecmd">'+escapeText(cmd)+'</code>'+
    '<button class="btn ghost tiny copycmd" data-copycmd="'+escapeAttr(cmd)+'">Copy</button>';
  pick.after(note);
  const wrap=document.createElement('div');wrap.id='sumReady';wrap.innerHTML=summaryFor(near);
  pick.parentNode.appendChild(wrap);
  setActiveRole(near,label);
  updatePrereview(slugifyRole(label)||near,label);
}

// Serve: generate the summary right here — POST /api/role, the server shells out
// to the local claude CLI and writes the summary file; reload picks it up.
// Falls back to the paste command if the CLI is missing or generation fails.
function generateRoleLive(label,near){
  const {pick}=clearAfterPicker();if(!pick)return;
  const note=document.createElement('div');note.className='rolenote';
  note.innerHTML='<span class="sk-spin"></span><span>Generating the <b>'+escapeText(label)+'</b> summary — usually under a minute. Meanwhile you\\'re seeing <b>'+escapeText(labelFor(near))+'</b>.</span>';
  pick.after(note);
  const wrap=document.createElement('div');wrap.id='sumReady';wrap.innerHTML=summaryFor(near);
  pick.parentNode.appendChild(wrap);
  setActiveRole(near,label);
  updatePrereview(slugifyRole(label)||near,label);
  // On failure: the desktop app has its own AI, so a paste-into-Claude-Code fallback
  // makes no sense there — just report the error (hosted behaves the same way).
  // server-side generation errors keep their own message; a NETWORK failure goes
  // through netFail so the surface name matches the chip (never a raw e.message)
  const onFail=(msg)=>{note.remove();if(msg)toast(msg);if(!SEAL.localApp)showPasteCommand(label,near);else applyRole(near);};
  fetch('/api/role',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({role:label})})
    .then(r=>r.json())
    .then(j=>{
      if(j.ok){try{sessionStorage.setItem('seal-role',slugifyRole(label))}catch(e){}location.reload();}
      else onFail(j.error||'The summary didn\\'t generate — try that role again.');
    })
    .catch(e=>{netFail(e,"the summary didn't generate.");onFail(null);});
}

// The single role-switch entry point (reused by .rp-opt clicks and #lensForm submit).
function gotoRole(raw){
  const label=String(raw||'').trim();if(!label)return;
  const {hit,exact}=nearestRole(label);
  if(exact){applyRole(hit);return;}
  // Unknown role: serve generates it in-place via the local claude CLI; a static
  // page can't POST, so it hands over the paste command instead.
  if(SEAL.mode==='serve'){generateRoleLive(label,hit);return;}
  showPasteCommand(label,hit);
}
// ---- .rolepick open/close + option select ----
function closeRolePick(){const m=document.querySelector('#docSummary .rp-menu:not([hidden])');
  if(m){m.setAttribute('hidden','');const b=m.parentNode.querySelector('.rp-btn');if(b)b.setAttribute('aria-expanded','false');}}
document.getElementById('docSummary').addEventListener('click',e=>{
  const btn=e.target.closest('.rp-btn');
  if(btn){const menu=btn.parentNode.querySelector('.rp-menu');if(!menu)return;
    const willOpen=menu.hasAttribute('hidden');
    if(willOpen){menu.removeAttribute('hidden');btn.setAttribute('aria-expanded','true');}
    else{menu.setAttribute('hidden','');btn.setAttribute('aria-expanded','false');}return;}
  const opt=e.target.closest('.rp-opt');
  if(opt){closeRolePick();
    const slug=opt.dataset.role, label=opt.textContent.trim();
    if(hasSummary(slug)) applyRole(slug);       // pre-generated -> instant
    else gotoRole(label);                        // taxonomy role -> nearest baked + paste cmd
    return;}
});
// custom "type a role" field (#lensForm / #roleInput) — existing submit path
document.getElementById('docSummary').addEventListener('submit',e=>{
  if(!e.target.closest('#lensForm'))return;e.preventDefault();
  closeRolePick();
  gotoRole(document.getElementById('roleInput').value);
});
// close on outside-click and Escape
document.addEventListener('click',e=>{if(!e.target.closest('.rolepick'))closeRolePick();});
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeRolePick();});
// The active role + its summary body render server-side; no initial JS pass needed.

// ---- AI pre-review panel: follows the active role ----
// SEAL.prereviews[slug] holds each role's ready panel HTML (the default role's is
// also baked into #preReview server-side). A role with no stored findings shows the
// "Run AI pre-review" affordance in serve mode; a static export shows nothing
// (.prerev:empty collapses). The request POSTs /api/prereview, which queues the
// role for the AI console; the fulfilled findings bump summary_sig -> page reload.
var PREREV_REQ=${JSON.stringify(mode === 'serve' ? PREREV_REQ_HTML : '')};
var PREREV_SLUG=SEAL.defaultSlug,PREREV_LABEL=labelFor(SEAL.defaultSlug);
function updatePrereview(slug,label){
  PREREV_SLUG=slug;PREREV_LABEL=label||labelFor(slug);
  var el=document.getElementById('preReview');if(!el)return;
  el.innerHTML=SEAL.prereviews[slug]||(SEAL.mode==='serve'?PREREV_REQ:'');
}
function requestPrereview(){
  var el=document.getElementById('preReview');if(!el||SEAL.mode!=='serve')return;
  var slug=PREREV_SLUG,label=PREREV_LABEL;
  el.innerHTML='<div class="pr-hd"><span class="pr-k">Pre-review</span></div><div class="rolenote"><span class="sk-spin"></span><span>Pre-reviewing for <b>'+escapeText(label)+'</b> — findings appear here when the agent finishes.</span></div>';
  fetch('/api/prereview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({role:label})})
    .then(r=>r.json())
    .then(j=>{
      if(j.ok&&j.status==='ready'){location.reload();return;}
      if(!j.ok){updatePrereview(slug,label);toast(j.error||"the pre-review didn't start.");}
    })
    .catch(e=>{updatePrereview(slug,label);netFail(e,"the pre-review didn't start.");});
}
document.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('.pr-req');if(b)requestPrereview();});

// ---- bidirectional anchor <-> comment focus ----
function cleanQuote(s){return String(s||'').replace(/[*_\`]/g,'').replace(/\\s+/g,' ').trim();}
function anchorEl(anchor){if(!anchor||!page)return null;return page.querySelector('mark.cmt-hl[data-anchor="'+CSS.escape(anchor)+'"]');}
function wrapFirst(root,quote,anchor){
  // Exact-unique only. No truncation/fuzzy fallback: matching a prefix or the
  // first of several occurrences silently mis-points the highlight at the wrong
  // (sometimes contradictory) span while the engine reports the anchor healthy.
  // 0 or >1 matches of the FULL cleaned quote -> no highlight, not a guess.
  var q=cleanQuote(quote);if(q.length<2)return null;
  var walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,null),node,hit=null;
  while((node=walker.nextNode())){
    if(node.parentNode&&node.parentNode.closest&&node.parentNode.closest('mark.cmt-hl,pre,code'))continue;
    var txt=node.nodeValue;if(!txt)continue;
    var idx=txt.indexOf(q);if(idx<0)continue;
    if(hit||txt.indexOf(q,idx+1)>=0)return null;  // ambiguous -> bail
    hit={node:node,idx:idx};
  }
  if(!hit)return null;
  try{var range=document.createRange();range.setStart(hit.node,hit.idx);range.setEnd(hit.node,Math.min(hit.idx+q.length,hit.node.nodeValue.length));
    var mark=document.createElement('mark');mark.className='cmt-hl';if(anchor)mark.setAttribute('data-anchor',anchor);
    range.surroundContents(mark);return mark;}catch(_){return null;}
}
function highlightAnchors(){
  if(!cardsEl||!page)return;
  cardsEl.querySelectorAll('.card[data-anchor]').forEach(function(c){
    if(c.getAttribute('data-hl')==='1')return;c.setAttribute('data-hl','1');
    var anchor=c.getAttribute('data-anchor');var quote=c.getAttribute('data-quote');
    if(anchor&&quote)wrapFirst(page,quote,anchor);
  });
}
function alignCards(){
  if(!cardsEl)return;
  var topCards=[];var k=cardsEl.children;
  // ALL cards (anchored + unanchored) participate: anchored ones align to their
  // anchor line; unanchored (want<0) stack at the top. Both share the collision
  // cursor below, so an absolute anchored card never lands on an unanchored one.
  for(var i=0;i<k.length;i++){if(k[i].classList&&k[i].classList.contains('card')&&k[i].offsetParent!==null)topCards.push(k[i]);}
  if(!body.classList.contains('view-full')){cardsEl.style.minHeight='';for(var z=0;z<k.length;z++)if(k[z].style)k[z].style.top='';return;}
  var base=cardsEl.getBoundingClientRect().top;
  var items=topCards.map(function(c){var a=c.getAttribute('data-anchor');var el=a?anchorEl(a):null;
    return {c:c,want:el?(el.getBoundingClientRect().top-base):-1};});
  items.sort(function(x,y){return (x.want<0?-1e9:x.want)-(y.want<0?-1e9:y.want);});
  var cursor=0;
  for(var n=0;n<items.length;n++){var t=Math.max(items[n].want<0?0:items[n].want,cursor);
    items[n].c.style.top=t+'px';cursor=t+items[n].c.offsetHeight+10;}
  cardsEl.style.minHeight=Math.max(cursor,page?page.offsetHeight:0)+'px';
}
var relayTimer=null;function scheduleAlign(){clearTimeout(relayTimer);relayTimer=setTimeout(alignCards,60);}
function activate(anchor){
  if(!anchor)return;
  if(!body.classList.contains('view-full'))setView('full');
  setPane('comments');
  var el=anchorEl(anchor);
  var card=cardsEl&&cardsEl.querySelector('.card[data-anchor="'+CSS.escape(anchor)+'"]');
  (cardsEl?cardsEl.querySelectorAll('.card'):[]).forEach(c=>c.classList.remove('cur'));
  if(card)card.classList.add('cur');
  if(el){el.classList.add('active');setTimeout(()=>el.classList.remove('active'),1400);
    if(el.scrollIntoView)el.scrollIntoView({behavior:'smooth',block:'center'});}
  scheduleAlign();
}
if(page)page.addEventListener('click',function(e){var m=e.target.closest('mark.cmt-hl');if(m){activate(m.getAttribute('data-anchor'));}});
if(cardsEl)cardsEl.addEventListener('click',function(e){
  if(e.target.closest('button,input,textarea,a'))return;
  var card=e.target.closest('.card[data-anchor]');if(card)activate(card.getAttribute('data-anchor'));
});
var alignRaf=0;
function alignOnScroll(){if(alignRaf)return;alignRaf=requestAnimationFrame(function(){alignRaf=0;alignCards();});}
window.addEventListener('scroll',alignOnScroll);
window.addEventListener('resize',scheduleAlign);
window.addEventListener('load',function(){highlightAnchors();alignCards();markReferencedBlocks();});
setTimeout(function(){highlightAnchors();alignCards();},300);
setTimeout(alignCards,800);

// ---- live in-place refresh (no full reload → no blink, no scroll jump) ----
// Re-fetch the page and swap ONLY the dynamic regions: the cards list, the open-
// suggestion box, the unanchored/empty notes, the count chip, and the doc body
// (so anchor marks re-wrap). The server is the one source of card markup; nothing
// is rebuilt here. Falls back to a hard reload if anything goes wrong.
async function liveRefresh(){
  try{
    const html=await (await fetch('/',{credentials:'same-origin'})).text();
    const doc=new DOMParser().parseFromString(html,'text/html');
    const repl=(id)=>{const a=document.getElementById(id),b=doc.getElementById(id);if(a&&b)a.innerHTML=b.innerHTML;};
    repl('cards');repl('suggBox');repl('addrNote');repl('railExtra');repl('page');
    const nc=doc.getElementById('cmtCnt'),cc=document.getElementById('cmtCnt');
    if(nc&&cc){cc.textContent=nc.textContent;cc.style.display=(nc.textContent&&nc.textContent!=='0')?'':'none';}
    const ns=doc.getElementById('sugCnt'),cs=document.getElementById('sugCnt');
    if(ns&&cs){cs.textContent=ns.textContent;cs.style.display=ns.style.display;}
    try{setPane('comments');}catch(_){}
    highlightAnchors();scheduleAlign();markReferencedBlocks();seenApply();
  }catch(e){window.__sealReloading=true;location.reload();}
}

// ---- re-review delta: highlight what changed since the viewer's marker ----
// Serve only: SEAL.seenBoot = { ids (current block ids, index === blk-N), infos
// (current [{id,text,type}] for the similarity pairing), viewers (name -> {block_ids,
// blocks, at}) }. The viewer is the same localStorage identity that comments are
// attributed with. Static exports bake the delta server-side (seal render --as "Name"),
// so seenApply no-ops there (no seenBoot).
var seenCycle=-1;
// Similarity pairing mirror of render-core seenDelta / hosted computeSeenDelta: a seen
// block that vanished is only cancelled (an in-place edit, not a removal) when an added
// block of the SAME type shares >= 0.5 of its words.
function seenWordSet(t){var m=(''+(t||'')).toLowerCase().match(/[a-z0-9]+/g)||[],s={},i;for(i=0;i<m.length;i++)s[m[i]]=1;return s;}
function seenSim(a,b){var A=seenWordSet(a),B=seenWordSet(b),ak=Object.keys(A),bk=Object.keys(B);if(!ak.length&&!bk.length)return 1;var inter=0,i;for(i=0;i<ak.length;i++)if(B[ak[i]])inter++;var u=ak.length+bk.length-inter;return u?inter/u:0;}
function seenRemoved(curInfos,seenBlocks,curSet,seenSet){
  var added=curInfos.filter(function(b){return !seenSet[b.id];});
  var rem=seenBlocks.filter(function(b){return !curSet[b.id];});
  var paired=added.map(function(){return false;}),count=0;
  rem.forEach(function(r){
    var best=-1,bestSim=0,i;
    for(i=0;i<added.length;i++){if(paired[i]||added[i].type!==r.type)continue;var sim=seenSim(r.text,added[i].text);if(sim>bestSim){bestSim=sim;best=i;}}
    if(best>=0&&bestSim>=0.5){paired[best]=true;return;}
    count++;
  });
  return count;
}
function seenApply(){
  var boot=SEAL.seenBoot,banner=document.getElementById('seenBanner');
  if(!boot||!banner)return;
  var viewer='';try{viewer=(localStorage.getItem('seal-author')||'').trim()}catch(_){}
  var marker=viewer&&boot.viewers?boot.viewers[viewer]:null;
  if(!marker){banner.hidden=true;return;}
  var seenIds=marker.block_ids||[];
  var had={};seenIds.forEach(function(id){had[id]=1;});
  var cur={};boot.ids.forEach(function(id){cur[id]=1;});
  var changed=[];boot.ids.forEach(function(id,i){if(!had[id])changed.push(i);});
  var removed;
  if(boot.infos&&marker.blocks){
    removed=seenRemoved(boot.infos,marker.blocks,cur,had);
  }else{
    var addedAt={};changed.forEach(function(i){addedAt[i]=1;});
    removed=0;seenIds.forEach(function(id,i){if(!cur[id]&&!addedAt[i])removed++;});
  }
  changed.forEach(function(i){var el=document.getElementById('blk-'+i);if(el)el.classList.add('chg');});
  if(!changed.length&&!removed){banner.hidden=true;return;}
  var t=document.getElementById('seenTxt');
  if(t)t.textContent=changed.length===0?(removed+' block'+(removed===1?'':'s')+' removed since your last review'):(changed.length+' block'+(changed.length===1?'':'s')+' changed since your last review'+(removed?' ('+removed+' removed)':''));
  var nx=document.getElementById('seenNext');if(nx)nx.style.display=changed.length?'':'none';
  banner.hidden=false;
}
function seenNextJump(){
  var blks=page?page.querySelectorAll('.docbody .chg'):[];
  if(!blks.length)return;
  seenCycle=(seenCycle+1)%blks.length;
  var el=blks[seenCycle];
  if(!body.classList.contains('view-full'))setView('full');
  el.classList.remove('blk-flash');void el.offsetWidth;el.classList.add('blk-flash');
  if(el.scrollIntoView)el.scrollIntoView({behavior:'smooth',block:'center'});
}
async function seenMarkReviewed(){
  var viewer='';try{viewer=(localStorage.getItem('seal-author')||'').trim()}catch(_){}
  if(!viewer){
    viewer=(prompt('Your name — so the next open can highlight what changed for you:')||'').trim();
    if(!viewer)return;
    try{localStorage.setItem('seal-author',viewer)}catch(_){}
  }
  try{
    var j=await(await fetch('/api/seen',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({viewer:viewer})})).json();
    if(!j.ok){toast('Error: '+(j.error||'failed'));return;}
    if(SEAL.seenBoot){if(!SEAL.seenBoot.viewers)SEAL.seenBoot.viewers={};SEAL.seenBoot.viewers[viewer]={block_ids:SEAL.seenBoot.ids.slice(),blocks:SEAL.seenBoot.infos?SEAL.seenBoot.infos.slice():undefined,at:new Date().toISOString()};}
    var banner=document.getElementById('seenBanner');if(banner)banner.hidden=true;
    if(page)page.querySelectorAll('.docbody .chg').forEach(function(el){el.classList.remove('chg');});
    seenCycle=-1;
    toast('Marked as reviewed — the next time this document changes, the changed blocks are highlighted for you');
  }catch(e){netFail(e,"that didn't save.");}
}
document.addEventListener('click',function(e){
  if(e.target.closest&&e.target.closest('#seenNext')){e.preventDefault();seenNextJump();return;}
  if(e.target.closest&&e.target.closest('#seenMark')){e.preventDefault();seenMarkReviewed();return;}
});
if(SEAL.mode==='serve')seenApply();

// ---- optimistic comment append (zero network round-trip before it shows) ----
// Render the new comment card from what the user typed, drop it in instantly, then
// POST in the background. On success reconcile the temp id → real id; on failure
// roll the card back out and restore the draft. Markup MUST mirror the server card()
// comment branch (render-core card()). Suggestions/accept/dismiss keep liveRefresh —
// less frequent, and the server owns their (more complex) markup.
let optSeq=0;
function bumpCount(d){const cc=document.getElementById('cmtCnt');if(!cc)return;const n=Math.max(0,(parseInt(cc.textContent||'0',10)||0)+d);cc.textContent=n;cc.style.display=n?'':'none';}
function optCard(c){
  const anc=c.anchor?(' data-anchor="'+escapeText(c.id)+'" data-quote="'+escapeText(c.anchor)+'"'):'';
  const quoted=c.anchor?('<div class="quoted">Marked on “'+escapeText(c.anchor.slice(0,80))+(c.anchor.length>80?'…':'')+'”</div>'):'';
  return '<div class="card opt-pending" id="card-'+escapeText(c.id)+'" data-cmt-id="'+escapeText(c.id)+'"'+anc+'>'
    +'<div class="chead"><span class="av">'+escapeText(avLetters(c.author))+'</span>'
    +'<div style="min-width:0"><div class="who-name">'+escapeText(c.author)+'</div><div class="who-sub">open</div></div>'
    +'<span class="ctype">comment</span></div>'
    +quoted+'<div class="ctext">'+escapeText(c.body)+'</div>'
    // 'data-repl'+'y=' split: the static export ships this JS source and pins that the
    // literal string data-reply= never appears there (no Reply affordance offline).
    +'<div class="cactions owneract"><button class="btn ghost tiny" data-repl'+'y="'+escapeText(c.id)+'">Reply</button><button class="btn ghost tiny" data-dismiss="'+escapeText(c.id)+'">Dismiss</button></div>'
    +'</div>';
}
function avLetters(n){return String(n||'?').trim().split(/\\s+/).map(w=>w[0]||'').join('').slice(0,2).toUpperCase()||'?';}
function appendOpt(c){
  if(!cardsEl)return;
  const re=document.getElementById('railEmpty');if(re)re.style.display='none';
  cardsEl.insertAdjacentHTML('beforeend',optCard(c));
  bumpCount(1);
  try{setPane('comments');}catch(_){}
  if(c.anchor){highlightAnchors();scheduleAlign();}
}
function confirmOpt(tmpId,realId){
  const el=document.getElementById('card-'+tmpId);if(!el)return;
  el.classList.remove('opt-pending');
  if(realId&&realId!==tmpId){
    el.id='card-'+realId;el.setAttribute('data-cmt-id',realId);
    if(el.getAttribute('data-anchor')){
      el.setAttribute('data-anchor',realId);
      const mk=page&&page.querySelector('mark.cmt-hl[data-anchor="'+CSS.escape(tmpId)+'"]');if(mk)mk.setAttribute('data-anchor',realId);
    }
    const ds=el.querySelector('[data-dismiss]');if(ds)ds.setAttribute('data-dismiss',realId);
    const rp=el.querySelector('[data-reply]');if(rp)rp.setAttribute('data-reply',realId);
  }
}
function removeOpt(tmpId){const el=document.getElementById('card-'+tmpId);if(el)el.remove();bumpCount(-1);
  const cc=document.getElementById('cmtCnt');const re=document.getElementById('railEmpty');
  if(re&&cc&&(!cc.textContent||cc.textContent==='0'))re.style.display='';}

// ---- connection guard: comments need the local seal serve reachable. This is a
// LOCAL-first page, so the signal is "can I reach 127.0.0.1's serve", NOT the
// internet (navigator.onLine). A dead serve (terminal closed) → block writes +
// banner; recovers automatically when serve answers again. Static export never
// posts to a server, so the guard is serve-mode only. ----
let ONLINE=true;
function setOnline(on){
  on=!!on;if(ONLINE===on)return;ONLINE=on;
  document.body.classList.toggle('offline',!on);
  const b=document.getElementById('offlineBanner');if(b)b.hidden=on;
  if(!on)toast('Disconnected — comments are paused until '+surfaceName()+' is back');
  else toast('Reconnected');
}
// last doc hash + summary signature the page is showing
let SEEN_HASH=SEAL.contentHash;
let SEEN_SUM=null;   // first poll seeds it (no reload on the seed)
async function pingServe(){
  try{
    const r=await fetch('/api/state',{cache:'no-store',credentials:'same-origin'});setOnline(r.ok);
    const j=await r.json().catch(()=>null);
    if(j&&SEEN_SUM===null&&j.summary_sig!=null)SEEN_SUM=j.summary_sig;   // seed, don't reload
    // Doc content OR a regenerated brief (summary_sig) → full reload so the Summary
    // view, role brief, drift badge, and SEAL.contentHash all update (liveRefresh
    // only swaps the Full-doc body + comments). Preserve pane + scroll across it.
    // Don't reload while the owner is editing the doc — our own autosaves change the
    // hash; adopt the new hash silently so we don't clobber the open editor.
    if(body.classList.contains('editing-on')){ if(j){if(j.hash)SEEN_HASH=j.hash;if(j.summary_sig!=null)SEEN_SUM=j.summary_sig;} return; }
    if(j&&((j.hash&&j.hash!==SEEN_HASH)||(j.summary_sig!=null&&j.summary_sig!==SEEN_SUM))&&!document.hidden){
      SEEN_HASH=j.hash;SEEN_SUM=j.summary_sig;
      try{var _p=document.querySelector('#railSeg button.on');if(_p)sessionStorage.setItem('seal-pane',_p.dataset.pane);sessionStorage.setItem('seal-scroll',String(window.scrollY));}catch(_){}
      window.__sealReloading=true;location.reload();
    }
  }
  catch(_){setOnline(false);}
}
if(SEAL.mode==='serve'){
  setInterval(pingServe,10000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)pingServe();});
  window.addEventListener('online',pingServe);
  window.addEventListener('offline',()=>setOnline(false));
}

// ---- summary -> full-doc provenance jump (ponytail prototype) ----
// Delegated on document so it survives client-side summary re-render (applyRole).
function jumpToSrc(src){
  if(!src)return;
  if(!body.classList.contains('view-full'))setView('full');
  var el=document.getElementById(src);if(!el)return;
  el.classList.remove('blk-flash');void el.offsetWidth;el.classList.add('blk-flash');
  setTimeout(function(){el.classList.remove('blk-flash');},1500);
  if(el.scrollIntoView)el.scrollIntoView({behavior:'smooth',block:'center'});
}
document.addEventListener('click',function(e){var s=e.target.closest&&e.target.closest('.hassrc[data-src]');if(s)jumpToSrc(s.getAttribute('data-src'));});
document.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){var s=e.target.closest&&e.target.closest('.hassrc[data-src]');if(s){e.preventDefault();jumpToSrc(s.getAttribute('data-src'));}}});
// Persistent gutter mark on blocks the (currently visible) summary cites. Role-aware:
// reads .hassrc from the live summary, so switching role re-marks. Visible in Full doc.
function markReferencedBlocks(){
  if(!page)return;
  page.querySelectorAll('[id^="blk-"].blk-ref').forEach(function(b){b.classList.remove('blk-ref');});
  var sum=document.getElementById('docSummary');if(!sum)return;
  sum.querySelectorAll('.hassrc[data-src]').forEach(function(s){var el=document.getElementById(s.getAttribute('data-src'));if(el)el.classList.add('blk-ref');});
}

// ---- selection composer (sealmd extra) ----
const selbtn=document.getElementById('selbtn'),sc=document.getElementById('selCompose'),
  scQuote=document.getElementById('scQuote'),scInput=document.getElementById('scInput'),
  scSuggest=document.getElementById('scSuggest'),scOut=document.getElementById('scOut'),
  scPost=document.getElementById('scPost');
let curQuote='',curMode='comment',cAuthor='',lastSelRect=null;
try{cAuthor=localStorage.getItem('seal-author')||''}catch(e){}
const isServe=SEAL.mode==='serve';
scPost.textContent=isServe?'Save':'Copy comment to send back';
function shq(s){return '"'+String(s).replace(/"/g,'\\\\"')+'"';}
function inDoc(node){return page&&page.contains(node);}
document.addEventListener('mouseup',e=>{
  if(sc&&!sc.hidden)return;
  if(!(body.classList.contains('view-full')||body.classList.contains('view-ide'))){selbtn.style.display='none';return;}
  const s=window.getSelection();const t=s&&s.toString().trim();
  if(t&&t.length>1&&s.anchorNode&&inDoc(s.anchorNode)){
    const r=s.getRangeAt(0).getBoundingClientRect();
    selbtn.style.display='flex';selbtn.style.left=(window.scrollX+r.left)+'px';selbtn.style.top=(window.scrollY+r.bottom+6)+'px';curQuote=t;lastSelRect=r;
  }else selbtn.style.display='none';
});
function placeCompose(){
  if(lastSelRect){
    const l=Math.max(12,Math.min(window.innerWidth-312,lastSelRect.left));
    sc.style.left=l+'px';sc.style.top=Math.min(lastSelRect.bottom+8,window.innerHeight-260)+'px';return;
  }
  const m=Math.max(12,Math.min(window.innerWidth-312,window.innerWidth/2-150));sc.style.left=m+'px';sc.style.top=Math.min(window.innerHeight-260,120)+'px';
}
function openComp(mode){
  curMode=mode;selbtn.style.display='none';sc.hidden=false;placeCompose();
  scQuote.textContent=curQuote||'(no text selected — document-level)';
  scSuggest.style.display=mode==='suggest'?'block':'none';
  document.querySelectorAll('#scModeTabs button').forEach(b=>b.classList.toggle('on',b.dataset.mode===mode));
  scPost.textContent=isServe?'Save':'Copy comment to send back';scOut.style.display='none';scInput.focus();
  if(mode==='suggest'&&!scSuggest.value)scSuggest.value=curQuote;
}
selbtn.addEventListener('click',e=>{const b=e.target.closest('button');if(b)openComp(b.dataset.act);});
document.getElementById('scModeTabs').addEventListener('click',e=>{const b=e.target.closest('button');if(b)openComp(b.dataset.mode);});
document.getElementById('scCancel').onclick=()=>{sc.hidden=true;};
function buildAgent(){const who=cAuthor||'me';const q=curQuote?(' on "'+curQuote.slice(0,80)+(curQuote.length>80?'…':'')+'"'):'';
  if(curMode==='suggest')return 'seal-review: suggest changing'+q+' → "'+scSuggest.value.trim()+'" — '+(scInput.value.trim()||'(no note)')+' (by '+who+')';
  return 'seal-review: comment'+q+' — "'+(scInput.value.trim()||'')+'" (by '+who+')';}
function buildCli(){const a=['comment','--in',shq(SEAL.docPath),'--author',shq(cAuthor||'me')];if(curQuote)a.push('--anchor',shq(curQuote));if(curMode==='suggest')a.push('--suggest',shq(scSuggest.value.trim()));a.push('--body',shq(scInput.value.trim()));return 'node '+shq(SEAL.enginePath)+' '+a.join(' ');}
const TOAST_CHECK=${JSON.stringify(ICONS.check)};
function toast(m,spin){const t=document.getElementById('toast');t.innerHTML=(spin?'<span class="sk-spin"></span>':'<span class="ts">'+TOAST_CHECK+'</span>')+'<span>'+escapeText(m)+'</span>';t.classList.add('on');setTimeout(()=>t.classList.remove('on'),1900);}
// Every network-failure toast names the SAME surface the provenance chip does:
// "the SealMD app" when this page belongs to the app, else the mode-agnostic
// "the review page" (the disconnect banner's term). Raw errors go to the
// console for debugging — never into a toast a non-technical reviewer reads.
function surfaceName(){return SEAL.localApp?'the SealMD app':'the review page';}
function netFail(e,what){console.error(e);setOnline(false);toast("Couldn't reach "+surfaceName()+" — "+what+" Check it's still running, then try again.");}
scPost.onclick=async()=>{
  try{localStorage.setItem('seal-author',cAuthor)}catch(e){}
  if(isServe){
    if(!ONLINE){toast('Disconnected — comments are paused until '+surfaceName()+' is back');return;}
    const bodyTxt=scInput.value.trim();const anchor=curQuote||null;
    // Suggestions: server owns the (tracked-change) markup → POST then liveRefresh.
    if(curMode==='suggest'){
      const payload={author:cAuthor||'me',body:bodyTxt,anchor,suggestion:scSuggest.value.trim()};
      try{const res=await fetch('/api/comment',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});const j=await res.json();
        if(j.ok){toast('Suggestion sent');sc.hidden=true;scInput.value='';scSuggest.value='';liveRefresh();}
        else toast('Error: '+(j.error||'unknown'));}
      catch(e){setOnline(false);netFail(e,"that didn't save.");}
      return;
    }
    // Comment: optimistic — show instantly, POST in the background, reconcile/rollback.
    if(!bodyTxt){scInput.focus();return;}
    const tmp='tmp-'+(++optSeq);appendOpt({id:tmp,author:cAuthor||'me',body:bodyTxt,anchor});
    sc.hidden=true;scInput.value='';scSuggest.value='';
    try{const res=await fetch('/api/comment',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({author:cAuthor||'me',body:bodyTxt,anchor})});const j=await res.json();
      if(j.ok){confirmOpt(tmp,j.id);toast('Comment saved');}
      else{removeOpt(tmp);toast('Error: '+(j.error||'unknown'));}}
    catch(e){removeOpt(tmp);setOnline(false);netFail(e,"that didn't save.");}
    return;
  }
  const txt=buildAgent();
  try{await navigator.clipboard.writeText(txt);toast('Copied — send this back to the document owner');}
  catch(e){scOut.textContent=txt;scOut.style.display='block';toast('Copy failed — select below');}
};

// ---- rail comment compose (document-level, mirrors selection composer) ----
const cmtInput=document.getElementById('cmtInput'),cmtAuthor=document.getElementById('cmtAuthor'),
  cmtPost=document.getElementById('cmtPost'),cmtOut=document.getElementById('cmtOut'),cmtCancel=document.getElementById('cmtCancel');
try{if(cmtAuthor)cmtAuthor.value=localStorage.getItem('seal-author')||''}catch(e){}
if(cmtCancel)cmtCancel.onclick=()=>{cmtInput.value='';if(cmtOut)cmtOut.style.display='none';};
if(cmtPost){
  cmtPost.textContent=isServe?'Save':'Copy comment to send back';
  cmtPost.onclick=async()=>{
    const who=(cmtAuthor&&cmtAuthor.value.trim())||'me';
    try{localStorage.setItem('seal-author',who)}catch(e){}
    const bodyTxt=cmtInput.value.trim();if(!bodyTxt){cmtInput.focus();return;}
    if(isServe){
      if(!ONLINE){toast('Disconnected — comments are paused until '+surfaceName()+' is back');return;}
      const tmp='tmp-'+(++optSeq);appendOpt({id:tmp,author:who,body:bodyTxt,anchor:null});
      cmtInput.value='';
      try{const res=await fetch('/api/comment',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({author:who,body:bodyTxt,anchor:null})});const j=await res.json();
        if(j.ok){confirmOpt(tmp,j.id);toast('Comment saved');}
        else{removeOpt(tmp);cmtInput.value=bodyTxt;toast('Error: '+(j.error||'unknown'));}}
      catch(e){removeOpt(tmp);cmtInput.value=bodyTxt;setOnline(false);netFail(e,"that didn't save.");}
      return;
    }
    const txt='seal-review: comment — "'+bodyTxt+'" (by '+who+')';
    try{await navigator.clipboard.writeText(txt);toast('Copied — send this back to the document owner');}
    catch(e){cmtOut.textContent=txt;cmtOut.style.display='block';toast('Copy failed — select below');}
  };
}

// ---- @-mention picker + will-notify chips ----
const PEOPLE=SEAL.people||[];
const mm=document.getElementById('mentionMenu');
let mmTarget=null, mmItems=[], mmSel=0, mmStart=-1;
function mmInitials(n){return String(n||'?').split(/\\s+/).map(w=>w[0]).join('').slice(0,2).toUpperCase();}
function closeMenu(){mm.hidden=true;mmTarget=null;mmItems=[];}
function openMenu(ta,frag,start){
  const q=frag.toLowerCase();
  mmItems=PEOPLE.filter(p=>p.name.toLowerCase().includes(q)||(p.handle||'').toLowerCase().includes(q)).slice(0,8);
  if(!mmItems.length){closeMenu();return;}
  mmTarget=ta;mmStart=start;mmSel=0;
  mm.innerHTML=mmItems.map((p,i)=>'<div class="mi'+(i===0?' sel':'')+'" data-i="'+i+'"><span class="mav">'+mmInitials(p.name)+'</span><span>'+escapeText(p.name)+'</span><span class="mh">@'+escapeText(p.handle||p.name)+'</span></div>').join('');
  const r=ta.getBoundingClientRect();mm.style.left=Math.min(r.left,window.innerWidth-270)+'px';mm.style.top=(r.bottom+4)+'px';mm.hidden=false;
}
function pickMention(i){
  if(!mmTarget||!mmItems[i])return;
  const p=mmItems[i], v=mmTarget.value, caret=mmTarget.selectionStart;
  mmTarget.value=v.slice(0,mmStart)+'@'+p.name+' '+v.slice(caret);
  const np=mmStart+p.name.length+2;mmTarget.setSelectionRange(np,np);
  closeMenu();mmTarget.focus();updateNotify(mmTarget);
}
mm.addEventListener('mousedown',e=>{const it=e.target.closest('.mi');if(it){e.preventDefault();pickMention(+it.dataset.i);}});
function onMentionKey(e){
  if(mm.hidden)return;
  if(e.key==='ArrowDown'){e.preventDefault();mmSel=(mmSel+1)%mmItems.length;}
  else if(e.key==='ArrowUp'){e.preventDefault();mmSel=(mmSel-1+mmItems.length)%mmItems.length;}
  else if(e.key==='Enter'||e.key==='Tab'){e.preventDefault();pickMention(mmSel);return;}
  else if(e.key==='Escape'){closeMenu();return;}
  else return;
  mm.querySelectorAll('.mi').forEach((el,i)=>el.classList.toggle('sel',i===mmSel));
}
function updateNotify(ta){
  const box=ta.parentNode.querySelector('.willnotify');
  const names=(ta.value.match(/@([a-z0-9._-]+)/gi)||[]).map(s=>s.slice(1).toLowerCase());
  const hit=PEOPLE.filter(p=>names.some(n=>p.name.toLowerCase()===n||(p.handle||'').toLowerCase()===n||p.name.toLowerCase().split(' ')[0]===n));
  if(box)box.innerHTML=hit.length?'will notify: '+hit.map(p=>'<span class="nchip">@'+escapeText(p.handle||p.name)+'</span>').join(''):'';
}
function attachMentions(ta){
  if(!ta||!PEOPLE.length)return;
  const wn=document.createElement('div');wn.className='willnotify';ta.after(wn);
  ta.addEventListener('input',()=>{
    const c=ta.selectionStart,pre=ta.value.slice(0,c),m=pre.match(/@([a-z0-9._-]*)$/i);
    if(m)openMenu(ta,m[1],c-m[1].length-1);else closeMenu();
    updateNotify(ta);
  });
  ta.addEventListener('keydown',onMentionKey);
  ta.addEventListener('blur',()=>setTimeout(closeMenu,150));
}
attachMentions(scInput);attachMentions(cmtInput);

// ---- Share (every supported path shown; no "how do you want to share?") ----
const shareDlg=document.getElementById('shareDlg');
document.getElementById('shareClose').onclick=()=>shareDlg.hidden=true;
shareDlg.addEventListener('click',e=>{if(e.target===shareDlg)shareDlg.hidden=true;});
function renderShare(){
  const b=document.getElementById('shareBody');
  let html='';
  // GitHub PR via local gh CLI — no MCP needed. Top of the dialog when available.
  if(isServe&&SEAL.canPR){
    html+='<div class="opt"><b>🐙 Commit &amp; open a Pull Request</b><p>Commits the review onto a branch and opens a GitHub PR via the local <code>gh</code> CLI — no integration to connect.</p><div id="prRow"><button class="btn primary tiny" id="prGo">Commit &amp; open PR</button><label class="swc" id="autoPushLbl" title="Commit &amp; push the sidecar after every comment, so concurrent reviewers stay in sync"><input type="checkbox" id="autoPush"'+(SEAL.autoCommit?' checked':'')+'><span class="tr"></span>auto push</label></div></div>';
  }
  // Send to reviewers — download the bundle (.zip) from the browser + copy a
  // ready-to-send note. (Slack / email channels dropped for now.)
  let combined='';
  if(isServe){
    const T=SEAL.title||SEAL.srcName||'this document';
    const fmd=SEAL.srcName||'doc.md';
    const fhtml=fmd.replace(/\\.md$/,'.review.html');
    const fseal=fmd.replace(/\\.md$/,'.seal.md');
    const zipName=fmd.replace(/\\.md$/,'.review-bundle.zip');
    const hi='Hi'+(SEAL.owner?' '+SEAL.owner:'')+',';
    combined=hi+'\\n\\nI\\'ve reviewed "'+T+'" — my comments are in the files below.\\n\\nOpen '+fhtml+' to see them — it\\'s a self-contained page that opens offline, no install. My comments and the review state live in '+fseal+', right next to the doc.\\n\\nHere are the files (all in '+zipName+'):\\n• '+fhtml+' — the review page with my comments\\n• '+fseal+' — the comments + review state\\n• '+fmd+' — the source document\\n\\nThanks!';
    const ownerLabel=SEAL.owner?escapeText(SEAL.owner):'the owner';
    html+='<div class="opt"><b>📤 Send your review back</b><p>Download the bundle (your comments included), then copy the note and send both to '+ownerLabel+'.</p>'+
      '<div class="sharebtns">'+
        '<button class="btn primary tiny" id="bundleGo">⬇ Download bundle (.zip)</button>'+
        '<button class="btn ghost tiny" id="copyMsg">Copy message</button></div></div>';
  }else{
    // Pure-reader (no terminal) return path: gather every comment on the page and
    // let a non-technical approver copy them or open a pre-filled email to the owner.
    var ownerLbl2=SEAL.owner?escapeText(SEAL.owner):'the document owner';
    html+='<div class="opt"><b>💬 Send your feedback back</b><p>Copy every comment on this page, or open a pre-filled email to '+ownerLbl2+' — no terminal needed.</p>'+
      '<div class="sharebtns">'+
        '<button class="btn primary tiny" id="copyAllCmts">Copy all my comments</button>'+
        '<button class="btn ghost tiny" id="emailCmts">Email to owner</button></div></div>';
    html+='<div class="opt"><b>📄 Forward this file</b><p>This whole page is one HTML file — email or Slack the file itself. It opens offline, nothing to install. For a live page where everyone\\'s comments land in one place, open the document in SealMD (or run <code>seal serve</code> in the doc folder).</p></div>';
  }
  // Public read-only share link. Needs a sealmd.net account, but only ONCE: the
  // first "Get public link" opens the browser to sign in (Google or an email
  // magic link) and stores a token in ~/.seal/token — every share after that is
  // silent. So it's offered even in the desktop app.
  if(isServe){
    const note = SEAL.localApp ? '<span class="sh-note"> First time: a browser tab opens to sign in once (Google or email) — then every link is one click.</span>' : '';
    html+='<div class="opt"><b>🔗 Public web link</b><p>Puts a read-only copy of the doc on sealmd.net for ~2 weeks — send the URL to anyone.'+note+'</p>'+
      '<div id="shareLinkRow" class="sharebtns"><button class="btn primary tiny" id="shareLinkGo">Get public link</button></div></div>';
  }else{
    html+='<div class="opt"><b>🔗 Public web link</b><p>Puts a read-only copy of the doc on sealmd.net for ~2 weeks — send the URL to anyone. Needs <code>SEAL_API_TOKEN</code>. Run in your terminal or ask your agent:</p>'+
      '<div class="sharebtns"><code class="pastecmd">seal share</code><button class="btn ghost tiny" data-copycmd="seal share">Copy</button></div></div>';
  }
  // Identity-verified sign-off (Publish) is hosted-only and heavier — hide it in
  // the desktop app to keep the local surface about sharing, not approval.
  if(!SEAL.localApp){
    html+='<div class="opt"><b>🌐 Publish for real sign-off</b><p>When approvals matter: <code>seal publish</code> puts the doc on <a href="https://sealmd.net" target="_blank" rel="noopener">sealmd.net</a> — reviewers open one link, sign in once, and every approval is tied to a verified identity. No install for them.</p></div>';
  }
  b.innerHTML=html;
  const prGo=document.getElementById('prGo');
  if(prGo)prGo.onclick=async()=>{
    prGo.textContent='Opening PR…';prGo.disabled=true;
    try{const j=await(await fetch('/api/pr',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).json();
      if(j.ok&&j.url){document.getElementById('prRow').innerHTML='<p>PR ready: <a href="'+j.url+'" target="_blank" rel="noopener">'+escapeText(j.url)+'</a>'+(j.push_error?' <span style="color:var(--muted)">(push warning: '+escapeText(j.push_error)+')</span>':'')+'</p><button class="btn ghost tiny" id="prCopy">Copy link</button>';
        const pc=document.getElementById('prCopy');if(pc)pc.onclick=()=>navigator.clipboard.writeText(j.url).then(()=>toast('PR link copied'));
        toast(j.created?'PR opened ✓':'PR updated ✓');}
      else{toast('Error: '+(j.error||'PR failed'));prGo.textContent='Commit & open PR';prGo.disabled=false;}}
    catch(e){netFail(e,"the PR didn't open.");prGo.textContent='Commit & open PR';prGo.disabled=false;}
  };
  // One-click public link: first POST returns needs_consent + notice → inline
  // confirm; second POST (confirm:true) uploads and hands back the link.
  const shareGo=document.getElementById('shareLinkGo');
  if(shareGo){
    const row=document.getElementById('shareLinkRow');
    const showLink=j=>{row.innerHTML='<p><a href="'+j.url+'" target="_blank" rel="noopener">'+escapeText(j.url)+'</a>'+(j.note?' <span style="color:var(--muted)">'+escapeText(j.note)+'</span>':'')+'</p><button class="btn ghost tiny" id="shareLinkCopy">Copy link</button>';
      document.getElementById('shareLinkCopy').onclick=()=>navigator.clipboard.writeText(j.url).then(()=>toast('Link copied'));
      toast(j.unchanged?'Link ready (unchanged doc — same link)':'Public link minted ✓');};
    const fail=msg=>{row.innerHTML='<p style="color:var(--muted)">'+escapeText(msg)+'</p><button class="btn ghost tiny" id="shareLinkRetry">Retry</button>';
      document.getElementById('shareLinkRetry').onclick=()=>renderShare();};
    const post=async confirm=>{
      try{return await(await fetch('/api/share',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(confirm?{confirm:true}:{})})).json();}
      catch(e){console.error(e);return {ok:false,error:"Couldn't reach "+surfaceName()+" — check it's still running."};}};
    // agreed: the consent click sticks for this dialog session, so the auto-retry
    // after browser-connect goes straight to upload instead of re-asking.
    let agreed=false,connPoll=null;
    const stopPoll=()=>{if(connPoll){clearInterval(connPoll);connPoll=null;}};
    const runShare=async()=>{
      stopPoll();
      row.innerHTML='<p style="color:var(--muted);font-size:12px">Working…</p>';
      const j=await post(agreed);
      if(!j.ok){if(j.code==='no_token'){connectUI();return;}fail(j.error||'Share failed — try again');return;}
      if(j.url){showLink(j);return;}
      if(j.needs_consent){
        // the notice's CTA sentence is for the CLI; here the button IS the CTA
        row.innerHTML='<p class="consent" style="font-size:12px">'+escapeText((j.notice||'').replace(/\\s*Re-run with --confirm[^.]*\\./,''))+'</p>'+
          '<button class="btn primary tiny" id="shareLinkYes">I understand — get link</button>';
        document.getElementById('shareLinkYes').onclick=async()=>{
          const y=document.getElementById('shareLinkYes');y.textContent='Uploading…';y.disabled=true;
          agreed=true;
          const k=await post(true);
          if(k.ok&&k.url)showLink(k);
          else if(k.code==='no_token')connectUI();
          else fail(k.error||'Share failed — try again');
        };
      }
    };
    // No token yet → one-time browser connect: open the hosted tokens page in connect
    // mode, poll until the token lands, then finish the share automatically.
    function connectUI(){
      row.innerHTML='<p style="font-size:12px">One-time setup: connect your sealmd.net account. A tab opens — click <b>Connect</b> there and your link finishes minting here.</p>'+
        '<button class="btn primary tiny" id="connGo">Connect sealmd.net account</button>';
      document.getElementById('connGo').onclick=async()=>{
        const g=document.getElementById('connGo');g.textContent='Waiting for the other tab…';g.disabled=true;
        let s;try{s=await(await fetch('/api/connect/start',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).json();}catch(e){console.error(e);s={ok:false,error:"Couldn't reach "+surfaceName()+" — check it's still running."};}
        if(!s.ok){fail(s.error||"Couldn't start the sign-in — try again");return;}
        window.open(s.url,'_blank','noopener');
        row.insertAdjacentHTML('beforeend',
          '<p style="font-size:12px;color:var(--muted);margin-top:10px">Tab did not connect? Paste the token here instead:</p>'+
          '<div class="sharebtns"><input id="connTok" type="password" placeholder="seal_sk_…" style="flex:1;min-width:0;background:transparent;color:inherit;border:1px solid var(--line,#444);border-radius:6px;padding:4px 8px;font:inherit;font-size:12px">'+
          '<button class="btn ghost tiny" id="connSave">Save</button></div>');
        document.getElementById('connSave').onclick=async()=>{
          const v=document.getElementById('connTok').value.trim();if(!v)return;
          try{const t=await(await fetch('/api/connect/token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:v})})).json();
            if(t.ok){toast('Token saved ✓');runShare();}else toast('Error: '+(t.error||'invalid token'));}
          catch(e){netFail(e,"the token didn't save.");}
        };
        const t0=Date.now();
        connPoll=setInterval(async()=>{
          if(!row.isConnected){stopPoll();return;}
          if(Date.now()-t0>5*60*1000){stopPoll();fail('Sign-in timed out — try again');return;}
          try{const st=await(await fetch('/api/connect/status')).json();
            if(st.connected){stopPoll();toast('sealmd.net connected ✓');runShare();}}catch(e){}
        },2000);
      };
    }
    shareGo.onclick=()=>{shareGo.textContent='Checking…';shareGo.disabled=true;runShare();};
  }
  // Auto-push toggle — flips server-side AUTO_COMMIT so the sidecar is committed
  // and pushed after every change, keeping concurrent reviewers in sync.
  const autoPush=document.getElementById('autoPush'),autoPushLbl=document.getElementById('autoPushLbl');
  if(autoPush)autoPush.onchange=async()=>{
    const next=autoPush.checked;
    autoPush.disabled=true;if(autoPushLbl)autoPushLbl.setAttribute('aria-disabled','true');
    try{const j=await(await fetch('/api/autocommit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({on:next})})).json();
      if(j&&j.ok){SEAL.autoCommit=j.auto_commit;autoPush.checked=j.auto_commit;if(j.auto_commit){const sn=document.getElementById('shareNudge');if(sn)sn.hidden=true;}toast(j.auto_commit?'Auto push on — sidecar pushed after each change':'Auto push off');}
      else{autoPush.checked=!next;toast('Error: '+((j&&j.error)||'failed'));}}
    catch(e){autoPush.checked=!next;netFail(e,"the setting didn't change.");}
    finally{autoPush.disabled=false;if(autoPushLbl)autoPushLbl.removeAttribute('aria-disabled');}
  };
  // Copy the ready-to-send note (no visible text box).
  const copyMsg=document.getElementById('copyMsg');
  if(copyMsg)copyMsg.onclick=()=>{
    const done=()=>{const o=copyMsg.textContent;copyMsg.textContent='Copied ✓';setTimeout(()=>{copyMsg.textContent=o;},1400);toast('Message copied — paste it wherever you share');};
    if(navigator.clipboard){navigator.clipboard.writeText(combined).then(done).catch(()=>{const t=document.createElement('textarea');t.value=combined;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove();done();});}
    else{const t=document.createElement('textarea');t.value=combined;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove();done();}
  };
  // Download the bundle (.zip) straight from the browser — the server builds it
  // fresh and streams it as an attachment.
  const bundleGo=document.getElementById('bundleGo');
  if(bundleGo)bundleGo.onclick=()=>{
    const a=document.createElement('a');a.href='/api/bundle.zip';a.download='';
    document.body.appendChild(a);a.click();a.remove();
    toast('Downloading the bundle…');
  };
  // ---- static return path: gather all comments on the page → copy / mailto ----
  // Reads them straight from the rendered cards so no extra data is inlined.
  function collectComments(){
    const out=[];
    document.querySelectorAll('.card[data-cmt-id]').forEach(function(card){
      const who=(card.querySelector('.who-name')||{}).textContent||'me';
      const q=(card.querySelector('.quoted, .sg-q')||{}).textContent||'';
      const isSug=card.classList.contains('sg');
      let line;
      if(isSug){
        const prop=(card.querySelector('.sg-prop')||{}).textContent||'';
        const note=(card.querySelector('.sg-disp')||{}).textContent||'';
        line='['+who+'] suggestion'+(q?' '+q.trim():'')+': '+prop.replace(/^→/,'').trim()+(note?' — '+note.trim():'');
      }else{
        const body=(card.querySelector('.ctext')||{}).textContent||'';
        line='['+who+'] comment'+(q?' '+q.trim():'')+': '+body.trim();
      }
      out.push(line);
    });
    return out;
  }
  function feedbackText(){
    const T=SEAL.title||SEAL.srcName||'this document';
    const lines=collectComments();
    if(!lines.length)return 'I reviewed "'+T+'" — no comments to send back.';
    return 'My review comments on "'+T+'":\\n\\n'+lines.map(function(l,i){return (i+1)+'. '+l;}).join('\\n');
  }
  const copyAll=document.getElementById('copyAllCmts');
  if(copyAll)copyAll.onclick=function(){
    const txt=feedbackText();
    const done=function(){copyAll.textContent='Copied ✓';setTimeout(function(){copyAll.textContent='Copy all my comments';},1400);toast('Comments copied — paste them wherever you send feedback');};
    if(navigator.clipboard){navigator.clipboard.writeText(txt).then(done).catch(function(){const t=document.createElement('textarea');t.value=txt;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove();done();});}
    else{const t=document.createElement('textarea');t.value=txt;document.body.appendChild(t);t.select();document.execCommand('copy');t.remove();done();}
  };
  const emailBtn=document.getElementById('emailCmts');
  if(emailBtn)emailBtn.onclick=function(){
    const T=SEAL.title||SEAL.srcName||'this document';
    // mailto: only — no recipient hard-coded (owner may not have a known address).
    const href='mailto:?subject='+encodeURIComponent('Review feedback: '+T)+'&body='+encodeURIComponent(feedbackText());
    window.location.href=href;
  };
}
document.getElementById('shareBtn').onclick=()=>{renderShare();shareDlg.hidden=false;};

// ---- owner actions: accept suggestion / dismiss comment / edit the doc ----
if(isServe)document.body.classList.add('can-edit');

// ---- in-page INLINE editor: the ✎ Edit button flips the doc into block-by-block
// contenteditable editing (like sealmd.net), not a raw-markdown textarea. Every top-level
// block carries data-md (its source markdown); headings + single-line paragraphs also carry
// data-editable and become contenteditable in edit mode. collectMarkdown rebuilds the whole
// doc from data-md, swapping only the blocks the owner touched. A debounced autosave POSTs
// it to /api/doc with defer_commit:true (writes the file, skips the commit); leaving edit
// mode fires one final non-deferred save so the server auto-commits it. ----
var editDirty=false,editSaveT=null,editSaving=false,editSavePending=false;
function editDocBody(){return document.getElementById('docBody');}
function editableBlocks(){var d=editDocBody();return d?d.querySelectorAll('[data-editable]'):[];}
function editSetLabel(state){
  var b=document.getElementById('editDoc');if(!b)return;
  if(state==='saving'){b.textContent='Saving…';return;}
  if(state==='error'){b.textContent='Save failed';return;}
  b.textContent=body.classList.contains('editing-on')?'✓ Done':'✎ Edit';
}
// The block's editable plain text (textContent minus any comment-count chip), trimmed.
function editBlockText(blk){var c=blk.cloneNode(true);[].forEach.call(c.querySelectorAll('.blk-cn'),function(x){x.remove();});return (c.textContent||'').trim();}
function editBlockToMd(blk){
  var orig=blk.getAttribute('data-md')||'';
  if(blk.getAttribute('data-dirty')!=='1')return orig;
  var txt=editBlockText(blk);var h=orig.match(/^#{1,6}/);
  return h?h[0]+' '+txt:txt;
}
function editCollectMarkdown(){
  var d=editDocBody();if(!d)return null;
  var bs=d.querySelectorAll('[data-md]');if(!bs.length)return null;
  var parts=[];
  for(var i=0;i<bs.length;i++){
    var b=bs[i];
    if(b.getAttribute('data-newsec')==='1'&&b.getAttribute('data-dirty')!=='1')continue; // untouched placeholder — skip
    parts.push(editBlockToMd(b));
  }
  return parts.join('\\n\\n');
}
function editSaveDoc(commit){
  if(!isServe)return;
  if(!ONLINE){editSetLabel('error');toast('Disconnected — wait for '+surfaceName()+' to come back, then try again');return;}
  if(editSaving){editSavePending=true;return;}
  var md=editCollectMarkdown();if(md==null)return;
  editSaving=true;editSetLabel('saving');
  fetch('/api/doc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({markdown:md,defer_commit:!commit})})
    .then(function(r){return r.json();})
    .then(function(j){
      editSaving=false;
      if(j&&j.ok){
        var bs=editableBlocks();
        for(var i=0;i<bs.length;i++){if(bs[i].getAttribute('data-dirty')==='1'){bs[i].setAttribute('data-md',editBlockToMd(bs[i]));bs[i].removeAttribute('data-dirty');}}
        editDirty=false;editSetLabel('saved');
        if(editSavePending){editSavePending=false;editScheduleSave();}
        else if(commit){toast('Document saved');}
      }else{editSavePending=false;editSetLabel('error');toast('Save failed: '+((j&&j.error)||'error'));}
    })
    .catch(function(e){editSaving=false;editSetLabel('error');netFail(e,"your edit wasn't saved.");});
}
function editScheduleSave(){clearTimeout(editSaveT);editSaveT=setTimeout(function(){editSaveDoc(false);},1200);}
// a hover "+" inserter sits in the gap after each block (edit mode) to add a section there
function editEnsureInserters(){
  var d=editDocBody();if(!d)return;
  var bs=d.querySelectorAll(':scope > *');
  for(var i=0;i<bs.length;i++){var b=bs[i];
    if(b.classList&&b.classList.contains('blk-add'))continue;
    var nx=b.nextSibling;if(nx&&nx.classList&&nx.classList.contains('blk-add'))continue;
    var ins=document.createElement('div');ins.className='blk-add';ins.setAttribute('title','Add a section here');ins.setAttribute('aria-label','Add a section here');
    b.parentNode.insertBefore(ins,b.nextSibling);
  }
}
function editRemoveInserters(){var d=editDocBody();if(!d)return;[].forEach.call(d.querySelectorAll('.blk-add'),function(x){x.remove();});}
function editNewBlock(tag,text,md){
  var el=document.createElement(tag);el.textContent=text;
  el.setAttribute('data-editable','1');el.setAttribute('data-md',md);el.setAttribute('data-newsec','1');
  if(body.classList.contains('editing-on'))el.setAttribute('contenteditable','true');
  return el;
}
function editInsertSectionAfter(ad){
  var d=editDocBody();if(!d)return;
  var h=editNewBlock('h2','New section','## New section'),p=editNewBlock('p','Write here…','Write here…');
  d.insertBefore(p,ad.nextSibling);d.insertBefore(h,ad.nextSibling);
  editEnsureInserters();editDirty=true;
  try{h.focus();var r=document.createRange();r.selectNodeContents(h);r.collapse(false);var s=window.getSelection();s.removeAllRanges();s.addRange(r);}catch(_){}
}
// drop any new section the owner added but left as untouched placeholder text
function editCleanupNewSections(){
  var d=editDocBody();if(!d)return;
  [].forEach.call(d.querySelectorAll('[data-newsec]'),function(b){
    var t=(b.textContent||'').trim();
    if(b.getAttribute('data-dirty')!=='1'&&(t===''||t==='New section'||t==='Write here…'))b.remove();
    else b.removeAttribute('data-newsec');
  });
}
function editSetBlocksEditable(on){
  var bs=editableBlocks();
  for(var i=0;i<bs.length;i++){if(on)bs[i].setAttribute('contenteditable','true');else bs[i].removeAttribute('contenteditable');}
  if(on)editEnsureInserters();
}
// keep the substrip mode-menu label in sync when edit mode is toggled from the ✎ button
function editSyncModeLabel(m){
  var list=document.getElementById('mmList'),lbl=document.getElementById('mmLabel');
  if(list)[].forEach.call(list.querySelectorAll('button'),function(b){b.classList.toggle('on',b.dataset.mode===m);});
  if(lbl)lbl.textContent=m==='write'?'Writing':m==='markdown'?'Markdown':'Reviewing';
}
function sealEnterEdit(){
  if(!isServe||body.classList.contains('editing-on'))return;
  if(!ONLINE){toast('Disconnected — wait for '+surfaceName()+' to come back, then try again');return;}
  body.classList.remove('view-md');
  body.classList.add('editing-on');
  editSetBlocksEditable(true);
  editSetLabel('saved');editSyncModeLabel('write');
}
function sealExitEdit(){
  if(!body.classList.contains('editing-on'))return;
  editCleanupNewSections();
  body.classList.remove('editing-on');
  editSetBlocksEditable(false);editRemoveInserters();
  clearTimeout(editSaveT);
  if(editDirty)editSaveDoc(true); // final non-deferred save → server auto-commits
  editSetLabel('saved');editSyncModeLabel('review');
}
(function(){
  var btn=document.getElementById('editDoc');if(!btn||!isServe)return;
  btn.onclick=function(){if(body.classList.contains('editing-on'))sealExitEdit();else sealEnterEdit();};
  var d=editDocBody();if(!d)return;
  d.addEventListener('input',function(e){
    if(!body.classList.contains('editing-on'))return;
    var blk=e.target&&e.target.closest?e.target.closest('[data-editable]'):null;if(!blk)return;
    blk.setAttribute('data-dirty','1');editDirty=true;editScheduleSave();
  });
  d.addEventListener('click',function(e){var ad=e.target&&e.target.closest?e.target.closest('.blk-add'):null;if(ad)editInsertSectionAfter(ad);});
  // undo a just-added section left untouched: on blur out of ALL new blocks, remove
  // the ones still holding the default placeholder text; keep any the owner wrote in.
  d.addEventListener('focusout',function(){setTimeout(function(){
    var af=document.activeElement;
    if(af&&af.closest&&af.closest('[data-newsec]'))return;
    editCleanupNewSections();
  },0);});
})();
// flush a pending edit on tab-hide so the last keystrokes aren't lost
document.addEventListener('visibilitychange',function(){if(document.hidden&&editDirty&&!editSaving){clearTimeout(editSaveT);editSaveDoc(false);}});
// Shared chrome closer so the three header/substrip menus are mutually exclusive —
// opening one closes the rest (buttons stopPropagation, so this must be explicit).
function sealCloseChrome(keep){
  if(keep!=='mode'){var l=document.getElementById('mmList');if(l)l.hidden=true;var b=document.getElementById('mmBtn');if(b)b.setAttribute('aria-expanded','false');}
  if(keep!=='more'){var ml=document.getElementById('moreList');if(ml)ml.hidden=true;var mb=document.getElementById('moreBtn');if(mb)mb.setAttribute('aria-expanded','false');}
  if(keep!=='pal'){var p=document.getElementById('cmdk');if(p)p.hidden=true;}
}
document.addEventListener('keydown',function(e){if(e.key==='Escape')sealCloseChrome('');});
// ---- substrip mode menu: Reviewing / Writing / Markdown (hosted-style) ----
(function(){
  const mm=document.getElementById('modeMenu'); if(!mm||!isServe)return;
  const btnEl=document.getElementById('mmBtn'),list=document.getElementById('mmList'),
        lbl=document.getElementById('mmLabel'),mdSrc=document.getElementById('mdSrc'),
        mdCopy=document.getElementById('mdCopy');
  function openMenu(o){if(o)sealCloseChrome('mode');list.hidden=!o;btnEl.setAttribute('aria-expanded',o?'true':'false');}
  btnEl.onclick=e=>{e.stopPropagation();openMenu(list.hidden);};
  document.addEventListener('click',()=>openMenu(false));
  list.addEventListener('click',e=>e.stopPropagation());
  function setActive(mode){[].forEach.call(list.querySelectorAll('button'),b=>b.classList.toggle('on',b.dataset.mode===mode));
    lbl.textContent=mode==='write'?'Writing':mode==='markdown'?'Markdown':'Reviewing';}
  async function toMarkdown(){
    try{const j=await(await fetch('/api/rawdoc')).json(); if(!j||!j.ok){toast('Could not load the source');return;} mdSrc.textContent=j.markdown;}
    catch(e){netFail(e,"the Markdown didn't load.");return;}
    sealExitEdit();
    body.classList.add('view-md');setActive('markdown');
  }
  [].forEach.call(list.querySelectorAll('button'),b=>{b.onclick=()=>{openMenu(false);const m=b.dataset.mode;
    if(m==='markdown'){toMarkdown();return;}
    body.classList.remove('view-md');
    if(m==='write'){setActive('write');sealEnterEdit();return;}
    sealExitEdit();setActive('review');
  };});
  if(mdCopy)mdCopy.onclick=()=>{if(navigator.clipboard)navigator.clipboard.writeText(mdSrc.textContent).then(()=>toast('Markdown copied'));};
})();

// ---- ··· More menu + ⌘K command palette ----
(function(){
  if(!isServe)return;
  function copy(t,msg){if(navigator.clipboard)navigator.clipboard.writeText(t).then(()=>toast(msg));else toast(t);}
  async function copyMd(){try{const j=await(await fetch('/api/rawdoc')).json();if(j&&j.ok)copy(j.markdown,'Markdown copied');}catch(e){netFail(e,"the Markdown didn't copy.");}}
  // One commit implementation for every entry point (Share dialog, ··· menu, ⌘K):
  // doCommit owns the wording, so no path can drift back to raw server strings.
  async function commitPush(){if(!ONLINE){toast('Disconnected — wait for '+surfaceName()+' to come back, then try again');return;}toast('Committing…');await doCommit(true);}
  const mode=(m)=>()=>{const b=document.querySelector('#mmList button[data-mode="'+m+'"]');if(b){document.getElementById('mmList').hidden=false;b.click();}};
  // command registry for the palette
  const cmds=[
    {cat:'Mode',label:'Reviewing mode',run:mode('review')},
    {cat:'Mode',label:'Writing mode — edit the document',run:mode('write')},
    {cat:'Mode',label:'Markdown source',run:mode('markdown')},
  ];
  (SEAL.taxonomy||[]).forEach(t=>cmds.push({cat:'Summary',label:'Summary for '+t.label,run:()=>{if(typeof gotoRole==='function')gotoRole(t.label);}}));
  cmds.push({cat:'Action',label:'Share this review',run:()=>document.getElementById('shareBtn').click()});
  cmds.push({cat:'Action',label:'Toggle theme',run:()=>document.getElementById('themeBtn').click()});
  if(SEAL.canCommit)cmds.push({cat:'Action',label:'Commit & push',run:commitPush});
  cmds.push({cat:'Action',label:'Copy document path',run:()=>copy(SEAL.docPath||'','Path copied')});
  cmds.push({cat:'Action',label:'Copy Markdown source',run:copyMd});
  cmds.push({cat:'View',label:'Reload',run:()=>location.reload()});
  // palette
  const pal=document.getElementById('cmdk'),inp=document.getElementById('cmdkInput'),listEl=document.getElementById('cmdkList');
  let sel=0,shown=[];
  function render(){const term=inp.value.trim().toLowerCase();shown=cmds.filter(c=>c.label.toLowerCase().indexOf(term)>=0);sel=0;
    listEl.innerHTML=shown.length?shown.map((c,i)=>'<div class="cmdk-item'+(i===0?' sel':'')+'" data-i="'+i+'" role="option">'+escapeText(c.label)+'<span class="ci-cat">'+escapeText(c.cat)+'</span></div>').join(''):'<div class="cmdk-empty">No matching command</div>';}
  function openPal(){sealCloseChrome('pal');pal.hidden=false;inp.value='';render();inp.focus();}
  function closePal(){pal.hidden=true;}
  function exec(i){const c=shown[i];closePal();if(c)setTimeout(c.run,0);}
  if(inp){
    inp.addEventListener('input',render);
    inp.addEventListener('keydown',e=>{
      if(e.key==='ArrowDown'){e.preventDefault();sel=Math.min(sel+1,shown.length-1);}
      else if(e.key==='ArrowUp'){e.preventDefault();sel=Math.max(sel-1,0);}
      else if(e.key==='Enter'){e.preventDefault();exec(sel);return;}
      else if(e.key==='Escape'){closePal();return;}
      else return;
      [].forEach.call(listEl.children,(el,i)=>el.classList.toggle('sel',i===sel));
      const s=listEl.children[sel];if(s&&s.scrollIntoView)s.scrollIntoView({block:'nearest'});
    });
    listEl.addEventListener('click',e=>{const it=e.target.closest('.cmdk-item');if(it)exec(+it.dataset.i);});
    pal.addEventListener('click',e=>{if(e.target===pal)closePal();});
    document.addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&(e.key==='k'||e.key==='K')){e.preventDefault();pal.hidden?openPal():closePal();}});
  }
  // ··· More menu
  const moreBtn=document.getElementById('moreBtn'),moreList=document.getElementById('moreList');
  if(moreBtn&&moreList){
    moreBtn.onclick=e=>{e.stopPropagation();const o=moreList.hidden;if(o)sealCloseChrome('more');moreList.hidden=!o;moreBtn.setAttribute('aria-expanded',o?'true':'false');};
    document.addEventListener('click',()=>{moreList.hidden=true;moreBtn.setAttribute('aria-expanded','false');});
    moreList.addEventListener('click',e=>{e.stopPropagation();const b=e.target.closest('button[data-act]');if(!b)return;moreList.hidden=true;
      const a=b.dataset.act;
      if(a==='cmdk')openPal();
      else if(a==='copypath')copy(SEAL.docPath||'','Path copied');
      else if(a==='copymd')copyMd();
      else if(a==='commit')commitPush();
      else if(a==='reload')location.reload();
    });
  }
})();
async function ownerPost(url,payload,msg){
  if(!ONLINE){toast('Disconnected — wait for '+surfaceName()+' to come back, then try again');return;}
  try{const j=await(await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})).json();
    if(j&&j.ok){toast(msg);liveRefresh();}
    else toast('Error: '+((j&&j.error)||'failed'));}
  catch(e){setOnline(false);netFail(e,"that didn't save.");}
}
// ---- inline reply composer (serve mode): Reply button reveals a textarea that
// POSTs to the existing /api/reply; liveRefresh() then re-renders the thread. ----
function openReplyBox(btn){
  const card=btn.closest('.card');if(!card)return;
  let box=card.querySelector('.replybox');
  if(box){box.hidden=!box.hidden;if(!box.hidden)box.querySelector('textarea').focus();return;}
  box=document.createElement('div');box.className='replybox';
  box.innerHTML='<textarea placeholder="Reply…"></textarea>'
    +'<div class="sc-row"><span class="spacer"></span>'
    +'<button class="btn ghost tiny" data-rcancel>Cancel</button>'
    +'<button class="btn primary tiny" data-rsend="'+escapeAttr(btn.dataset.reply)+'">Reply</button></div>';
  const row=card.querySelector('.cactions');
  if(row)row.insertAdjacentElement('beforebegin',box);else card.appendChild(box);
  box.querySelector('textarea').focus();
}
async function sendReply(btn){
  const box=btn.closest('.replybox');if(!box)return;
  const ta=box.querySelector('textarea');const bodyTxt=ta.value.trim();
  if(!bodyTxt){ta.focus();return;}
  btn.disabled=true;
  await ownerPost('/api/reply',{id:btn.dataset.rsend,author:cAuthor||'me',body:bodyTxt},'Reply saved');
  btn.disabled=false;
}
document.addEventListener('click',e=>{
  const ac=e.target.closest('[data-accept]');if(ac){e.preventDefault();e.stopPropagation();ownerPost('/api/accept',{id:ac.dataset.accept},'Suggestion applied to doc.md');return;}
  const ds=e.target.closest('[data-dismiss]');if(ds){e.preventDefault();e.stopPropagation();ownerPost('/api/dismiss',{id:ds.dataset.dismiss},'Comment dismissed');return;}
  const cf=e.target.closest('[data-confirm]');if(cf){e.preventDefault();e.stopPropagation();ownerPost('/api/resolve',{id:cf.dataset.confirm},'Confirmed — comment resolved');return;}
  const ro=e.target.closest('[data-reopen]');if(ro){e.preventDefault();e.stopPropagation();ownerPost('/api/reopen',{id:ro.dataset.reopen},'Comment reopened');return;}
  const rp=e.target.closest('[data-reply]');if(rp){e.preventDefault();e.stopPropagation();openReplyBox(rp);return;}
  const rs=e.target.closest('[data-rsend]');if(rs){e.preventDefault();e.stopPropagation();sendReply(rs);return;}
  const rc=e.target.closest('[data-rcancel]');if(rc){e.preventDefault();e.stopPropagation();const b=rc.closest('.replybox');if(b)b.hidden=true;return;}
},true);

// ---- filename chip: reveal doc.md in the OS file manager (GitHub variant is a plain <a>) ----
const srcChipEl=document.getElementById('srcChip');
if(srcChipEl&&srcChipEl.tagName==='BUTTON')srcChipEl.onclick=async()=>{
  if(SEAL.mode!=='serve'){toast('Available on the live review page only — this is an offline snapshot');return;}
  try{const j=await(await fetch('/api/reveal-doc',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).json();
    toast(j.ok?'Revealed '+(SEAL.srcName||'the file')+' in your file manager':'Could not reveal: '+(j.error||'error'));}
  catch(e){netFail(e,"the file didn't open.");}
};

// ---- copy a /sealmd:seal-role command to paste into Claude Code ----
document.addEventListener('click',e=>{const b=e.target.closest('[data-copycmd]');if(!b)return;
  e.preventDefault();const cmd=b.getAttribute('data-copycmd');
  (navigator.clipboard?navigator.clipboard.writeText(cmd):Promise.reject()).then(()=>toast('Copied — paste in Claude Code: '+cmd)).catch(()=>{prompt('Copy this into Claude Code:',cmd);});});

// ---- git: commit & push from the SHARE modal + auto-commit + close handling ----
// The commit/auto controls live in the Share dialog (renderShare wires their
// click/change). doCommit looks up the modal button live since it's re-rendered.
async function doCommit(loud){
  const cg=document.getElementById('commitGo');
  if(cg){cg.disabled=true;cg.textContent='Committing…';}
  try{const j=await(await fetch('/api/commit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({push:true})})).json();
    if(j.ok){SEAL.dirty=false;
      if(loud)toast(j.committed?(j.pushed?'Committed & pushed ✓':'Saved on this computer ✓ (not connected to GitHub, so nothing was sent there)'):'Nothing to commit');
      if(j.committed&&!j.pushed&&j.push_error)console.error(j.push_error);}
    else if(loud)toast('Commit failed — check the review is still running, then try again.');}
  catch(e){if(loud)netFail(e,"the commit didn't run.");else console.error(e);}
  if(cg){cg.disabled=false;cg.textContent='Commit & push now';}
}
// "Your comments aren't shared yet" nudge — commit & push inline, or dismiss
// for this load (reappears after the next comment, since the page reloads dirty).
const shareNudge=document.getElementById('shareNudge');
if(shareNudge){
  const nc=document.getElementById('nudgeCommit');
  if(nc)nc.onclick=async()=>{nc.disabled=true;nc.textContent='Pushing…';await doCommit(true);if(!SEAL.dirty)shareNudge.hidden=true;nc.disabled=false;nc.innerHTML='↗ Commit &amp; push';};
  const nd=document.getElementById('nudgeDismiss');
  if(nd)nd.onclick=()=>{shareNudge.hidden=true;};
}
// "Add a repo to share" — repo has no remote, so committing wouldn't share anything
const needRemote=document.getElementById('needRemote');
if(needRemote)needRemote.onclick=()=>toast('This document isn’t connected to GitHub yet, so the review can’t be shared there. Open it from a repo that’s already on GitHub — or a technical teammate can connect one (git remote add origin).');
// before closing: only nag if there's a REMOTE to push to (otherwise the review
// is already saved on disk — committing wouldn't share anything). Always beacon
// the AI console so it knows the browser closed.
window.addEventListener('beforeunload',function(e){
  try{navigator.sendBeacon('/api/closing','{}');}catch(_){}
  // skip the unsaved-changes nag on the app's OWN reloads (after a comment /
  // accept / dismiss) — only warn on a real tab close / navigation away.
  if(window.__sealReloading)return;
  if(SEAL.gitRemote&&SEAL.dirty&&!SEAL.autoCommit){e.preventDefault();e.returnValue='You have uncommitted review changes — Commit & push before leaving?';return e.returnValue;}
});

// ---- restore view / pane / role / scroll after reload ----
try{
  const v=sessionStorage.getItem('seal-view');if(v)setView(v);
  const pn=sessionStorage.getItem('seal-pane');if(pn){setPane(pn);sessionStorage.removeItem('seal-pane');}
  const rr=sessionStorage.getItem('seal-role');
  if(rr&&hasSummary(rr))applyRole(rr);
  const scp=sessionStorage.getItem('seal-scroll');if(scp!==null){window.scrollTo(0,+scp);sessionStorage.removeItem('seal-scroll');}
}catch(e){}
`)}</script>
<script type="module">
// Mermaid rendering. BOTH modes attempt the same pinned-CDN dynamic import(): SERVE
// (the owner's live local session) and the STATIC export (a shared .review.html opened
// online renders diagrams too, instead of always showing the source box). Offline / CSP /
// firewalled jsdelivr → the import() throws and the catch below restores the labelled
// source-box fallback (the documented offline degrade), so a static file opened with no
// network stays fully legible. Mermaid is pinned to an exact patch (no floating major)
// with securityLevel:'strict' (htmlLabels off, click/script disabled, SVG through
// mermaid's DOMPurify). No npm dep.
// PARITY: this mermaid boot block is dual-implemented byte-for-byte in the hosted shell
// (packages/core/review-page.mjs). renderMermaid + the theme observer + the #page
// childList observer must stay textually identical across both; the ONLY intentional
// differences are the import URL (pinned jsdelivr here vs self-hosted /vendor in hosted)
// and the SERVE-gated #page observer below. Any edit here must be mirrored there.
// renderMermaid re-queries pre.mermaid live on each run (not a boot-time NodeList)
// so it re-renders after liveRefresh() swaps #page innerHTML (SERVE mode only).
const SERVE=${mode === 'serve' ? 'true' : 'false'};
try{
  const nodes=document.querySelectorAll('pre.mermaid');
  if(nodes.length){
    const m=(await import('https://cdn.jsdelivr.net/npm/mermaid@11.6.0/dist/mermaid.esm.min.mjs')).default;
    let running=false,pending=false;
    async function renderMermaid(){
      if(running){ pending=true; return; } running=true;
      try{
        // Re-query the LIVE DOM each run instead of a boot-time NodeList: liveRefresh()
        // replaces #page innerHTML with freshly server-rendered <pre class="mermaid"> nodes,
        // detaching the originally-captured nodes. Re-stash source only where absent so the
        // fresh (unprocessed, data-src-less) nodes get stashed + rendered while already-
        // rendered ones keep their original source for a clean theme re-parse.
        const nodes=document.querySelectorAll('pre.mermaid');
        nodes.forEach(function(n){ if(n.dataset.src==null) n.dataset.src=n.textContent; });
        const dark=document.documentElement.getAttribute('data-theme')!=='light';
        // Skip nodes that already proved unrenderable in a prior run: re-parsing them
        // just flashes them blank then back to fallback on every theme toggle, and they
        // can't succeed anyway. Only re-render diagrams that produced an SVG (or are new).
        nodes.forEach(function(n){ if(n.dataset.mermaidFailed) return; n.removeAttribute('data-processed'); n.classList.remove('mermaid-fallback'); n.textContent=n.dataset.src; });
        m.initialize({startOnLoad:false,theme:dark?'dark':'default',securityLevel:'strict',suppressErrorRendering:true});
        // Empty/whitespace-only blocks can't parse ('No diagram type detected') and
        // would poison the batch — leave them showing the (empty) source box. Also skip
        // already-failed nodes (kept in their fallback state above).
        const run=Array.prototype.filter.call(nodes,function(n){ return n.dataset.src.trim() && !n.dataset.mermaidFailed; });
        // suppressErrors:true -> a bad diagram gets skipped, later valid ones still render.
        await m.run({nodes:run,suppressErrors:true});
        // Untrusted agent markdown is often malformed: if a node didn't gain an SVG,
        // restore the readable source box (labelled via .mermaid-fallback) instead of
        // leaving an error graphic/blank or a transparent placeholder. Iterate ALL nodes
        // (not just run) so empty/whitespace-only blocks — excluded from run above — also
        // fall through to the labelled fallback instead of an invisible 120px placeholder.
        // Flag the failure so a later theme-only re-render leaves it untouched (no flash).
        nodes.forEach(function(n){ if(n.dataset.mermaidFailed) return; if(!n.querySelector('svg')){ n.dataset.mermaidFailed='1'; n.removeAttribute('data-processed'); n.classList.add('mermaid-fallback'); n.textContent=n.dataset.src; } });
      }catch(e){
        // Import blocked (offline / CSP / firewalled jsdelivr): reveal + label the source
        // so the reviewer sees a diagram couldn't load, not unexplained raw text.
        document.querySelectorAll('pre.mermaid').forEach(function(n){ n.removeAttribute('data-processed'); n.classList.add('mermaid-fallback'); if(n.dataset.src!=null) n.textContent=n.dataset.src; });
      }
      running=false;
      if(pending){ pending=false; renderMermaid(); }
    }
    await renderMermaid();
    // Re-render on live theme toggle so a dark-baked palette isn't left on a white page.
    let t; new MutationObserver(function(){ clearTimeout(t); t=setTimeout(renderMermaid,120); })
      .observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
    // Re-render after liveRefresh() swaps #page innerHTML: the server re-emits raw,
    // unprocessed pre.mermaid nodes, so without this every diagram reverts to the stuck
    // transparent 'Loading diagram…' placeholder. Debounced (same 120ms as the theme
    // observer); the re-run naturally re-stashes + renders only the fresh unrendered
    // nodes. SERVE only — a static export never swaps #page.
    const pg=document.getElementById('page');
    if(SERVE&&pg){ let t2; new MutationObserver(function(){ clearTimeout(t2); t2=setTimeout(renderMermaid,120); })
      .observe(pg,{childList:true}); }
  }
}catch(e){
  // The CDN import() itself failed (offline / CSP / firewalled jsdelivr) before any
  // render ran, so the placeholders are still transparent. Reveal + label the source
  // on every diagram so it reads as 'preview unavailable', not a broken blank box.
  document.querySelectorAll('pre.mermaid:not([data-processed])').forEach(function(n){ n.classList.add('mermaid-fallback'); });
}
</script>
</body></html>`;
}
