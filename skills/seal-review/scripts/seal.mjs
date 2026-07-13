#!/usr/bin/env node
// ============================================================================
// sealmd — fully local, file-based document review engine (v1: REVIEW).
//
// TWO committed files living side by side:
//   doc.md         the canonical document the agent reads & writes
//   doc.seal.md    the sidecar: review state + comments, as structured
//                  `json seal:<kind>` blocks inside a guarded records region.
// Plus a derived, gitignored viewer:
//   doc.review.html  regenerated on every change; never committed.
//
// No server, no network. Comments bind to the sha256 content hash of the
// normalized doc, so a later edit is visible as drift (tamper-EVIDENT, not
// tamper-proof — anyone can hand-edit the plaintext sidecar; git is the real
// audit trail). Approval lives in the user's GitHub PR (`seal pr`), not in
// this engine — Seal does not track approval state locally.
//
// Zero dependencies. ESM. Importable (guarded entrypoint).
//
// Commands:
//   init     --in doc.md [--title T]              create the sidecar + gitignore the html
//   status   --in doc.md [--json]                 review state, comments, anchor health
//   comment  --in doc.md [--author A] --body B [--anchor "exact quoted span"]
//   reply    --in doc.md --id ID [--author A] --body B
//   resolve  --in doc.md --id ID                  mark a comment resolved
//   reopen   --in doc.md --id ID                  reopen a resolved comment
//   address  --in doc.md --id ID [--body note]    agent marks a comment addressed (awaiting human confirm)
//   render   --in doc.md [--out f.html] [--summary s.json] [--open]
//   hash     --in doc.md                          print bare-hex content hash
//   doctor   --in doc.md [--json]                 validate the sidecar (read-only)
//
// Mutating commands auto-regenerate the HTML unless --no-render.
// Sidecar defaults to <doc-without-.md>.seal.md; override with --sidecar.
// ============================================================================

import { readFileSync, writeFileSync, existsSync, realpathSync, renameSync, appendFileSync, readdirSync, statSync, mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { randomBytes, createHash } from 'node:crypto';
import { dirname, basename, relative, resolve, extname, sep, join } from 'node:path';
import { normalizeMarkdown, contentHash } from './anchor.mjs';
import { renderReviewPage, deriveSummary, markdownBlocks, blockInfos, seenDelta, escapeHtml, minCss, decodeEntities, THEME_CSS, SEAL_SVG, FAVICON_HREF } from './render-core.mjs';
import { resolveMentions, notifyEnabled, dispatch as notifyDispatch, makeDigest, resolvePerson,
  sendSlack, sendTeams, sendEmail, sendEmailRich, formatEvent, extractPeople } from './notify.mjs';

// Runtime guard: sealmd targets Node 18+. Give old-Node users a clear message
// instead of a raw crash deeper in. Dependency-free.
{
  const major = parseInt((process.versions && process.versions.node || '0').split('.')[0], 10);
  if (major < 18) {
    console.error(`sealmd requires Node.js 18 or newer — you're on ${process.version}. Please upgrade: https://nodejs.org`);
    process.exit(1);
  }
}

function buildNotifyCfg(doc) {
  const p = readNotifyPrefs(doc); const e = process.env;
  return {
    slack: arg('slack-webhook') || p.slack_webhook || e.SEAL_SLACK_WEBHOOK || null,
    teams: arg('teams-webhook') || p.teams_webhook || e.SEAL_TEAMS_WEBHOOK || null,
    email: {
      to: arg('email-to') || p.email_to || e.SEAL_EMAIL_TO || null,
      from: arg('email-from') || p.email_from || e.SEAL_EMAIL_FROM || 'seal-review@localhost',
      resendKey: e.SEAL_RESEND_KEY || null,
    },
    digestInterval: parseInt(arg('digest-interval') || p.digest_interval || '0', 10) || 0,
  };
}

// Absolute path to this engine (for the composer's copyable CLI command).
let ENGINE = 'seal.mjs';
try { ENGINE = realpathSync(process.argv[1] || ''); } catch {}

const SCHEMA_VERSION = 1;
const NORM_VERSION = 1;
const BEGIN = '<!-- seal:records:begin -->';
const END = '<!-- seal:records:end -->';

// ---- tiny utils -----------------------------------------------------------
function arg(name) { const i = process.argv.indexOf(`--${name}`); return i !== -1 ? process.argv[i + 1] : null; }
function flag(name) { return process.argv.includes(`--${name}`); }
function die(msg) { console.error('seal: ' + msg); process.exit(1); }
const isTTY = process.stdout.isTTY && !process.env.CI;
const c = (code, s) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const SHORT = (h) => (h || '').slice(0, 12);
function nowISO() { return new Date().toISOString(); }
function rid(prefix) {
  // sortable-ish, collision-safe enough for local single-writer use:
  // base36 time + 4 random base36 chars.
  const t = Date.now().toString(36);
  let r = '';
  for (let i = 0; i < 4; i++) r += Math.floor(Math.random() * 36).toString(36);
  return `${prefix}_${t}_${r}`;
}
function gitUser(dir) {
  try { return execFileSync('git', ['config', 'user.name'], { cwd: dir, encoding: 'utf8' }).trim() || null; }
  catch { return null; }
}

// ---- paths ----------------------------------------------------------------
function docPath() {
  let p = arg('in');
  if (!p) {
    // positional path: an argv item ending in .md that isn't a flag value
    for (let i = 2; i < process.argv.length; i++) {
      const a = process.argv[i];
      if (/\.md$/i.test(a) && !a.startsWith('-') && !(process.argv[i - 1] || '').startsWith('--')) { p = a; break; }
    }
  }
  if (!p) die('provide the doc: --in <doc.md> (or pass the path as an argument)');
  return p;
}
// git context for owner + shareability.
function gitInfo(dir) {
  const SILENT = { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  const git = (args) => { try { return execFileSync('git', args, SILENT).trim() || null; } catch { return null; } };
  const root = git(['rev-parse', '--show-toplevel']);
  return { inRepo: !!root, root, remote: git(['remote', 'get-url', 'origin']), name: git(['config', 'user.name']), email: git(['config', 'user.email']) };
}
let START_OPEN = false;
let AUTO_COMMIT = false;   // serve: commit+push after every comment/suggestion
function sidecarPath(doc) { return arg('sidecar') || doc.replace(/\.md$/i, '') + '.seal.md'; }
function htmlPath(doc) { return arg('out') || doc.replace(/\.md$/i, '') + '.review.html'; }
function readDoc(doc) { if (!existsSync(doc)) die(`doc not found: ${doc}`); return readFileSync(doc, 'utf8'); }
function liveHash(doc) { return contentHash(readDoc(doc)); }

// ---- role-tailored summaries (persisted in <doc>.seal.summary.json) --------
function summaryFilePath(doc) { return doc.replace(/\.md$/i, '') + '.seal.summary.json'; }
function baselinePath(doc) { return doc.replace(/\.md$/i, '') + '.seal.baseline.md'; }

// Split markdown into sections at ATX headings: [{ heading, body }].
function splitSections(md) {
  const out = []; let cur = { heading: '(intro)', body: [] };
  for (const l of String(md).split('\n')) {
    const m = l.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (m) { out.push(cur); cur = { heading: m[1].trim(), body: [] }; } else cur.body.push(l);
  }
  out.push(cur);
  return out.map((s) => ({ heading: s.heading, body: s.body.join('\n').trim() }));
}
// What changed in the doc since the last brief was generated (the baseline snapshot)
// — section-level: added / removed / modified, ranked high-first. The Change Brief
// shows ONLY these, so it reflects edits, not the whole digest.
function docChanges(doc) {
  const cur = readDoc(doc);
  let base;
  try { base = readFileSync(baselinePath(doc), 'utf8'); }
  catch { try { writeFileSync(baselinePath(doc), cur); } catch {} return { hasBaseline: true, items: [] }; }   // lazy bootstrap = up to date
  if (base === cur) return { hasBaseline: true, items: [] };
  // Pair sections by (heading, occurrence) so DUPLICATE headings don't diff against
  // each other. The key is heading for the first occurrence, "heading\x00N" after.
  const keyed = (secs) => { const seen = new Map(); return secs.map((s) => { const n = seen.get(s.heading) || 0; seen.set(s.heading, n + 1); return { ...s, key: n ? `${s.heading}\x00${n}` : s.heading }; }); };
  const A = keyed(splitSections(base)), B = keyed(splitSections(cur));
  const ah = new Map(A.map((s) => [s.key, s.body])), bh = new Map(B.map((s) => [s.key, s.body]));
  // heading → blk-N (jump target into the Full doc), from the CURRENT render blocks
  const blkOf = new Map();
  try { for (const b of markdownBlocks(cur)) if (/^h[1-6]$/.test(b.tag)) blkOf.set(b.text.trim(), b.blk); } catch {}
  const snip = (s, n = 150) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
  // line-level before/after: lines present in one side but not the other
  const lineDelta = (o, n) => {
    const ol = o.split('\n').map((x) => x.trim()).filter(Boolean), nl = n.split('\n').map((x) => x.trim()).filter(Boolean);
    const os = new Set(ol), ns = new Set(nl);
    return { before: ol.filter((l) => !ns.has(l)), after: nl.filter((l) => !os.has(l)) };
  };
  const items = [];
  for (const s of B) {
    const src = blkOf.get(s.heading) || null;
    if (!ah.has(s.key)) items.push({ heading: s.heading, kind: 'added', sev: 'high', src, after: snip(s.body) });
    else if (ah.get(s.key) !== s.body) {
      const d = lineDelta(ah.get(s.key), s.body);
      const n = d.before.length + d.after.length;
      if (n === 0) continue;   // whitespace/blank-only delta — not a real change
      items.push({ heading: s.heading, kind: 'modified', sev: n > 4 ? 'med' : 'low', src, before: snip(d.before.join(' ')), after: snip(d.after.join(' ')) });
    }
  }
  for (const s of A) if (!bh.has(s.key)) items.push({ heading: s.heading, kind: 'removed', sev: 'high', src: null, before: snip(s.body) });
  const rank = { high: 0, med: 1, low: 2 };
  items.sort((x, y) => rank[x.sev] - rank[y.sev]);
  return { hasBaseline: true, items };
}
function readSummaryRoles(doc) {
  const sp = arg('summary') && existsSync(arg('summary')) ? arg('summary') : summaryFilePath(doc);
  if (!existsSync(sp)) return [];
  try {
    const j = JSON.parse(readFileSync(sp, 'utf8'));
    if (Array.isArray(j.roles)) return j.roles;
    if (Array.isArray(j)) return j;
    if (j.lead || j.key_decisions) return [{ role: j.role || 'General', ...j }];
  } catch {}
  return [];
}
export function findRole(roles, name) {
  if (!name) return null;
  const n = name.trim().toLowerCase();
  return roles.find((r) => (r.role || '').toLowerCase() === n)
    || roles.find((r) => { const rl = (r.role || '').toLowerCase(); return rl && (rl.includes(n) || n.includes(rl.split(/[ (]/)[0])); })
    || null;
}
// Which reviewer ROLE owns a section heading? Scans each role's summary relevant_sections
// (entries are heading strings or { section } objects) for a label matching `heading`.
// This is how `seal pull` routes an inbound PR comment to the responsible role — the local
// echo of hosted's section→role mapping. Returns the role name or null.
export function roleForSection(roles, heading) {
  if (!heading) return null;
  const h = heading.trim().toLowerCase();
  const label = (s) => String(typeof s === 'string' ? s : (s.section || s.label || '')).trim().toLowerCase();
  // Exact heading match first — avoids "Overview" routing on "Cost Overview" / "Overview of X".
  for (const r of roles || []) for (const s of (r.relevant_sections || r.sections || [])) if (label(s) === h) return r.role || null;
  // Then containment, as a looser fallback.
  for (const r of roles || []) for (const s of (r.relevant_sections || r.sections || [])) { const l = label(s); if (l && (l.includes(h) || h.includes(l))) return r.role || null; }
  return null;
}
// A person in the people directory whose `role` (or reviewer_role) matches `role` — so we can
// mention them BY EMAIL. people.json entries are free-form, so a curated `role` field is the
// bridge the plugin otherwise lacks. Returns { name, email } or null.
export function personForRole(people, role) {
  if (!role) return null;
  const want = role.trim().toLowerCase();
  for (const [name, v] of Object.entries(people || {})) {
    if (name.startsWith('_') || !v || typeof v !== 'object') continue;
    const pr = String(v.role || v.reviewer_role || '').trim().toLowerCase();
    if (pr && (pr === want || pr.includes(want) || want.includes(pr))) return { name, email: v.email || null };
  }
  return null;
}
// ---- people directory + notification prefs --------------------------------
function peopleFilePath(doc) { return doc.replace(/\.md$/i, '') + '.seal.people.json'; }
// Weakest people layer: recent git authors of the doc's repo — real names +
// emails with zero curation. Bots and CI identities are noise, not reviewers.
function gitPeople(doc) {
  const out = {};
  try {
    const lines = execFileSync('git', ['log', '--format=%aN|%aE', '-100'],
      { cwd: dirname(doc), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n');
    for (const l of lines) {
      const [name, email] = l.split('|');
      if (!name || out[name]) continue;
      if (/\[bot\]|^claude\b|^github-actions/i.test(name) || /noreply|no-reply/i.test(email || '')) continue;
      out[name] = email ? { email } : {};
      if (Object.keys(out).length >= 20) break;
    }
  } catch {} // not a repo / no git → no layer
  return out;
}
function readPeople(doc) {
  // Base: recent git authors (weakest). Then people scraped from the doc.
  // Override: explicit <doc>.seal.people.json (handles/slack/email the user curated).
  let docPeople = {};
  try { docPeople = extractPeople(normalizeMarkdown(readDoc(doc))); } catch {}
  let filePeople = {};
  const p = peopleFilePath(doc);
  if (existsSync(p)) { try { const j = JSON.parse(readFileSync(p, 'utf8')); if (j && typeof j === 'object') filePeople = j; } catch {} }
  const merged = gitPeople(doc);
  for (const [k, v] of Object.entries(docPeople)) merged[k] = { ...(merged[k] || {}), ...v }; // doc fields win over git
  for (const [k, v] of Object.entries(filePeople)) {
    if (k.startsWith('_')) { merged[k] = v; continue; }
    merged[k] = { ...(merged[k] || {}), ...v };  // file fields win, doc fills gaps
  }
  return merged;
}
function requestsPath(doc) { return doc.replace(/\.md$/i, '') + '.seal.requests.jsonl'; }
// The doc's author/publisher — the natural owner. From frontmatter author/owner,
// or an "Author:" / "Prepared by:" line. Falls back to null (caller uses git user).
function docAuthor(md) {
  const text = String(md || '');
  // 1. frontmatter author/owner
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (fm) {
    const m = fm[1].match(/^\s*(?:author|owner)\s*:\s*(.+?)\s*$/im);
    if (m) { const v = m[1].replace(/^["']|["']$/g, '').split(/[<(]/)[0].trim(); if (v) return v; }
  }
  // 2. an "Author:" / "Owner:" / "Prepared by:" line — keyword case-insensitive,
  //    but extract the NAME case-sensitively (a Capitalised name), so we don't
  //    grab a following lowercase word.
  const line = text.match(/^.*?\b(?:author|owner|prepared by|written by)\b\s*:?\s*(.+)$/im);
  if (line) {
    const rest = line[1].replace(/\*\*/g, '').trim();
    const nm = rest.match(/^([A-Z][a-zA-Z'’.-]+(?:\s+[A-Z][a-zA-Z'’.-]+){0,2})/);
    if (nm) return nm[1].trim();
  }
  return null;
}
function notifyPrefsPath(doc) { return doc.replace(/\.md$/i, '') + '.seal.notify.json'; }
function readNotifyPrefs(doc) {
  const p = notifyPrefsPath(doc);
  if (!existsSync(p)) return {};
  try { return JSON.parse(readFileSync(p, 'utf8')) || {}; } catch { return {}; }
}

function upsertSummaryRole(doc, roleObj) {
  const sp = summaryFilePath(doc);
  let roles = readSummaryRoles(doc);
  const i = roles.findIndex((r) => (r.role || '').toLowerCase() === (roleObj.role || '').toLowerCase());
  if (i >= 0) roles[i] = roleObj; else roles.push(roleObj);
  const tmp = sp + '.tmp';
  writeFileSync(tmp, JSON.stringify({ roles }, null, 2));
  renameSync(tmp, sp);
  return sp;
}

// ---- AI pre-review findings (persisted in <doc>.seal.prereview.json) -------
// Structured role-rubric findings the agent writes BEFORE humans read: gaps,
// undefined terms, unresolved TODOs, contradictions — filtered through one
// reviewer role's lens. Same storage shape as summaries: { roles: [...] }.
function prereviewFilePath(doc) { return doc.replace(/\.md$/i, '') + '.seal.prereview.json'; }
function readPrereviewRoles(doc) {
  const pp = prereviewFilePath(doc);
  if (!existsSync(pp)) return [];
  try {
    const j = JSON.parse(readFileSync(pp, 'utf8'));
    if (Array.isArray(j.roles)) return j.roles;
  } catch {}
  return [];
}
function upsertPrereviewRole(doc, roleObj) {
  const pp = prereviewFilePath(doc);
  let roles = readPrereviewRoles(doc);
  const i = roles.findIndex((r) => (r.role || '').toLowerCase() === (roleObj.role || '').toLowerCase());
  if (i >= 0) roles[i] = roleObj; else roles.push(roleObj);
  const tmp = pp + '.tmp';
  writeFileSync(tmp, JSON.stringify({ roles }, null, 2));
  renameSync(tmp, pp);
  return pp;
}

// ---- canonical serializers (fixed key order per kind => stable diffs) ------
const KEY_ORDER = {
  document: ['kind', 'seal_schema_version', 'normalization_version', 'source', 'title', 'owner', 'notify', 'created_at'],
  state: ['kind', 'status', 'content_hash', 'seen', 'updated_at'],
  comment: ['kind', 'id', 'author', 'anchor', 'suggestion', 'accepted', 'mentions', 'body', 'status', 'content_hash', 'created_at', 'thread', 'origin', 'external_ref'],
};
function canon(kind, obj) {
  const order = KEY_ORDER[kind];
  const out = {};
  for (const k of order) if (obj[k] !== undefined) out[k] = obj[k];
  return JSON.stringify(out); // compact, one line
}
function humanLine(kind, o) {
  if (kind === 'document') return `**${o.title}** · created ${o.created_at.slice(0, 10)}`;
  if (kind === 'state') return `Status: **${o.status}** · pinned \`${SHORT(o.content_hash)}\``;
  if (kind === 'comment') {
    const q = o.anchor ? ` · on "${o.anchor.quote.slice(0, 40)}${o.anchor.quote.length > 40 ? '…' : ''}"` : '';
    const kindLabel = o.suggestion != null ? 'suggestion' : 'comment';
    const cc = o.mentions && o.mentions.length ? ' · cc ' + o.mentions.map((m) => '@' + m.handle).join(' ') : '';
    return `**${o.author}** · ${kindLabel} · ${o.status}${q}${cc} — ${o.body.replace(/\n/g, ' ').slice(0, 60)}`;
  }
  return '';
}

// ---- sidecar read (FAIL-LOUD) ---------------------------------------------
// Only fences inside the BEGIN/END guard are parsed. Any unparseable record, or
// a fence-label/kind mismatch, aborts — we NEVER derive a sidecar from a partial
// parse (a later write would then permanently drop the lost records).
function parseSidecar(text, sp) {
  const a = text.indexOf(BEGIN), b = text.indexOf(END);
  if (a === -1 || b === -1 || b < a) die(`sidecar ${sp} is missing its records region (${BEGIN} … ${END}) — refusing to touch it`);
  // Guard against silent data loss: a second region, or a seal record sitting
  // OUTSIDE the guard, would be dropped on the next rewrite. Refuse instead.
  if (text.indexOf(BEGIN, a + BEGIN.length) !== -1 || text.indexOf(END, b + END.length) !== -1)
    die(`sidecar ${sp}: multiple records regions — refusing to write. Keep one ${BEGIN} … ${END} block.`);
  if (/```json seal:[a-z]+/.test(text.slice(0, a) + text.slice(b + END.length)))
    die(`sidecar ${sp}: a seal record exists OUTSIDE the ${BEGIN}/${END} guard — refusing to write (it would be dropped). Move it inside the guard or remove it.`);
  const region = text.slice(a + BEGIN.length, b);
  const re = /```json seal:([a-z]+)\n([\s\S]*?)\n```/g;
  // `approvals` is kept as an always-empty array for back-compat with callers that
  // still read r.approvals during the transition. Legacy seal:approval records are
  // parsed-and-ignored (approval now lives in the GitHub PR), never re-emitted.
  const records = { document: null, state: null, comments: [], approvals: [] };
  const seen = new Set();
  let m, idx = 0;
  while ((m = re.exec(region)) !== null) {
    const label = m[1];
    let obj;
    try { obj = JSON.parse(m[2]); }
    catch (e) { die(`sidecar ${sp}: record #${idx} (seal:${label}) is not valid JSON — ${e.message}. Refusing to write; fix or restore from git.`); }
    if (obj.kind !== label) die(`sidecar ${sp}: record #${idx} fence label "seal:${label}" != kind "${obj.kind}". Refusing to write.`);
    if (label === 'document') records.document = obj;
    else if (label === 'state') records.state = obj;
    else if (label === 'comment') {
      if (!obj.id) die(`sidecar ${sp}: comment #${idx} has no id. Refusing to write.`);
      if (seen.has(obj.id)) die(`sidecar ${sp}: duplicate comment id ${obj.id}. Refusing to write.`);
      seen.add(obj.id);
      records.comments.push(obj);
    } else if (label === 'approval') {
      // legacy approval record — parsed and ignored (approval now lives in the
      // GitHub PR). Intentionally NOT stored, so it is dropped on the next rewrite.
    } else die(`sidecar ${sp}: unknown record kind "${label}" #${idx}. Refusing to write.`);
    idx++;
  }
  if (!records.document) die(`sidecar ${sp}: no seal:document record found. Refusing to write.`);
  return records;
}
function loadSidecar(doc) {
  const sp = sidecarPath(doc);
  if (!existsSync(sp)) die(`no sidecar at ${sp} — run \`seal init --in ${doc}\` first`);
  return { sp, r: parseSidecar(readFileSync(sp, 'utf8'), sp) };
}

// ---- sidecar render + atomic write ----------------------------------------
function block(kind, obj) {
  return `${humanLine(kind, obj)}\n\n\`\`\`json seal:${kind}\n${canon(kind, obj)}\n\`\`\``;
}
function renderSidecar(r) {
  const L = [];
  L.push(`# Seal · ${r.document.source}`);
  L.push('');
  L.push('<!-- Review sidecar managed by the `seal-review` skill. Edit via the skill, not by hand.');
  L.push(`     This file + the doc beside it (${r.document.source}) are the entire review — no server.`);
  L.push('     Each record is one compact JSON block; the line above it is a human summary. -->');
  L.push('');
  L.push(BEGIN);
  L.push('');
  L.push('## Document');
  L.push('');
  L.push(block('document', r.document));
  L.push('');
  L.push('## State');
  L.push('');
  L.push(block('state', r.state));
  L.push('');
  L.push('## Comments');
  L.push('');
  if (r.comments.length === 0) L.push('_No comments yet._');
  for (const cm of r.comments) { L.push(block('comment', cm)); L.push(''); }
  L.push(END);
  L.push('');
  return L.join('\n').replace(/\n{3,}/g, '\n\n');
}
function writeSidecar(sp, r) {
  const tmp = sp + '.tmp';
  writeFileSync(tmp, renderSidecar(r), 'utf8');
  renameSync(tmp, sp);
}

// ---- anchors --------------------------------------------------------------
const CTX = 32;
function makeAnchor(normDoc, quote) {
  const q = normalizeMarkdown(quote).trim();
  if (!q) throw new Error('anchor is empty');
  const first = normDoc.indexOf(q);
  if (first === -1) throw new Error('anchor text not found verbatim in the doc — copy an exact span');
  const second = normDoc.indexOf(q, first + 1);
  let prefix = '', suffix = '';
  if (second !== -1) {
    // ambiguous: capture context to disambiguate; require uniqueness of prefix+q+suffix
    prefix = normDoc.slice(Math.max(0, first - CTX), first);
    suffix = normDoc.slice(first + q.length, first + q.length + CTX);
    const probe = prefix + q + suffix;
    if (normDoc.indexOf(probe) !== normDoc.lastIndexOf(probe)) throw new Error('anchor is ambiguous (appears multiple times) — select a longer, unique span');
    let n = 0; for (let i = normDoc.indexOf(q); i !== -1; i = normDoc.indexOf(q, i + 1)) n++;
    console.error(`⚠ anchor "${q}" appears ${n}× — pinned the FIRST match via surrounding context. Pass a longer span to target another.`);
  }
  return { quote: q, prefix, suffix };
}
// read-time resolution: exact-unique, then context-unique, else unanchored
function resolveAnchor(anchor, normDoc) {
  if (!anchor) return 'none';
  const q = anchor.quote;
  const f = normDoc.indexOf(q);
  if (f !== -1 && normDoc.indexOf(q, f + 1) === -1) return 'here';
  const probe = (anchor.prefix || '') + q + (anchor.suffix || '');
  if (probe !== q) {
    const pf = normDoc.indexOf(probe);
    if (pf !== -1 && normDoc.indexOf(probe, pf + 1) === -1) return 'here';
  }
  return 'unanchored';
}

// ---- build the review page (HTML string) ----------------------------------
function buildPage(doc, r, { mode = 'static', token = '' } = {}) {
  const md = normalizeMarkdown(readDoc(doc));
  const ch = contentHash(md);
  const wordCount = (md.match(/\S+/g) || []).length;
  // Role-tailored summaries. A --summary file may be either a single summary
  // { lead, key_decisions, needs_attention } or a role set { roles: [{role, ...}] }.
  // Persisted across renders in <doc>.seal.summary.json so the agent generates
  // them once. Falls back to a single auto-derived "General" summary.
  let roles = [];
  const sCandidates = [arg('summary'), doc.replace(/\.md$/i, '') + '.seal.summary.json'].filter(Boolean);
  for (const sp of sCandidates) {
    if (!existsSync(sp)) continue;
    try {
      const j = JSON.parse(readFileSync(sp, 'utf8'));
      if (Array.isArray(j.roles)) roles = j.roles;
      else if (Array.isArray(j)) roles = j;
      else if (j.lead || j.key_decisions) roles = [{ role: j.role || 'General', ...j }];
      if (roles.length) break;
    } catch {}
  }
  // No agent-authored summary on file → we render an auto-derived one and flag it
  // as generic so the page doesn't dress a headings-restatement as a role-tailored digest.
  const genericSummary = !roles.length;
  if (genericSummary) roles = [{ role: 'General', ...deriveSummary(md, wordCount) }];
  const comments = r.comments.map((cm) => ({ ...cm, anchor_status: resolveAnchor(cm.anchor, md) }));
  // Re-review delta ("what changed since I last looked"): seen markers live on the
  // sidecar state record as { viewer: { content_hash, block_ids, at } }. A static
  // render bakes the --as viewer's delta into the page; serve ships the marker map
  // and the page resolves the viewer client-side (its localStorage identity — the
  // same one /api/comment attributes authors with).
  const infos = blockInfos(md);
  const ids = infos.map((b) => b.id);
  const seenMap = (r.state && r.state.seen) || {};
  let seen = null;
  if (mode !== 'serve') {
    const asViewer = (arg('as') || '').trim();
    const marker = asViewer ? seenMap[asViewer] : null;
    // marker.blocks ([{id,text,type}]) on new markers → similarity pairing; older markers
    // carry only block_ids, so seenDelta falls back to the ordinal heuristic for them.
    if (marker) seen = { viewer: asViewer, ...seenDelta(infos, marker.blocks || marker.block_ids), at: marker.at };
  }
  const seenBoot = mode === 'serve' ? { ids, infos, viewers: seenMap } : null;
  let srcUrl = null;
  try { srcUrl = pathToFileURL(realpathSync(doc)).href; } catch {}
  // Canonical reviewer-role taxonomy — identical to ai/summary.mjs REVIEWER_ROLES /
  // ROLE_META, so the role pills + datalist match sealmd.net exactly.
  const curatedRoles = [
    { value: 'legal_compliance', label: 'Legal & Compliance' },
    { value: 'engineering', label: 'Engineering' },
    { value: 'gtm', label: 'GTM' },
    { value: 'ciso', label: 'CISO' },
    { value: 'product_manager', label: 'Product Manager' },
    { value: 'ux_designer', label: 'UX Designer' },
    { value: 'content_designer', label: 'Content Designer' },
    { value: 'privacy', label: 'Privacy' },
    { value: 'data_analytics', label: 'Data & Analytics' },
    { value: 'customer_support', label: 'Customer Support' },
    { value: 'finance', label: 'Finance' },
    { value: 'general', label: 'General' },
  ];
  // people directory for the @-mention picker (name + handle + email so the
  // composer can auto-fill the notify field when you tag someone).
  const peopleDir = readPeople(doc);
  const people = Object.keys(peopleDir).filter((k) => !k.startsWith('_'))
    .map((name) => ({ name, handle: peopleDir[name].handle || name, email: peopleDir[name].email || null }));
  // Resolve the repo regardless of mode so the filename can link to GitHub even in a
  // static export (commit/PR controls stay serve-gated via the mode-restricted `git`).
  const gitAll = gitInfo(dirname(doc));
  const git = (mode === 'serve') ? gitAll : { inRepo: false, remote: null };
  // Prefer a GitHub blob link over the file:// URL — browsers block file:// nav anyway,
  // and a teammate's link is more useful. Falls back to file:// (which the serve page
  // turns into a "reveal in Finder" action) when the repo isn't on GitHub.
  const ghUrl = githubBlobUrl(gitAll, doc);
  if (ghUrl) srcUrl = ghUrl;
  return renderReviewPage({
    title: r.document.title, owner: r.document.owner || null, srcName: r.document.source, srcUrl, docPath: doc, enginePath: ENGINE,
    roles, curatedRoles, reviewerRole: (roles[0] && roles[0].role) || 'General',
    prereviews: readPrereviewRoles(doc),
    people, canCommit: git.inRepo, gitRemote: git.remote, autoCommit: AUTO_COMMIT, dirty: gitDirty(doc, git), unshared: unsharedComments(doc, git), changes: docChanges(doc),
    canPR: git.inRepo && !!git.remote && ghReady(),
    mdRaw: md, contentHash: ch, wordCount, comments, mode, token, generic: genericSummary, seen, seenBoot,
    // SEAL_LOCAL_APP=1 (set by the Mac app): hide the sealmd.net sign-in/publish
    // paths — the desktop app is standalone, no account needed.
    localApp: process.env.SEAL_LOCAL_APP === '1',
    // set by the gallery hub on its serve children → shows a "← Documents" back link
    hubUrl: process.env.SEAL_HUB_URL || null,
    renderedAt: 'rendered ' + nowISO(),
  });
}
// true if the review's committable files have uncommitted git changes
function gitDirty(doc, git) {
  if (!git || !git.inRepo) return false;
  try {
    const files = [doc, sidecarPath(doc)]; const sj = summaryFilePath(doc); if (existsSync(sj)) files.push(sj);
    const pj = prereviewFilePath(doc); if (existsSync(pj)) files.push(pj);
    const rel = files.map((f) => { try { return relative(git.root, realpathSync(f)); } catch { return f; } });
    const st = execFileSync('git', ['status', '--porcelain', '--', ...rel], { cwd: git.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return st.trim().length > 0;
  } catch { return false; }
}
// Are there unshared COMMENTS/SUGGESTIONS specifically? The share nudge keys on
// this (not gitDirty, which also lights up for doc/summary edits). True when the
// sidecar (the file holding comments) is either uncommitted OR committed but not
// yet pushed — i.e. reviewers can't see the comments yet. Local-only (no fetch).
function unsharedComments(doc, git) {
  if (!git || !git.inRepo) return false;
  try {
    const G = (args) => execFileSync('git', args, { cwd: git.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    let rel; try { rel = relative(git.root, realpathSync(sidecarPath(doc))); } catch { rel = sidecarPath(doc); }
    if (G(['status', '--porcelain', '--', rel]).length > 0) return true;       // uncommitted comments
    const ahead = parseInt(G(['rev-list', '--count', '@{u}..HEAD']) || '0', 10) || 0;  // committed-but-unpushed
    if (ahead > 0 && G(['diff', '--name-only', '@{u}', 'HEAD', '--', rel]).length > 0) return true;
    return false;
  } catch { return false; }   // no upstream / detached / errors → treat as shared (don't nag)
}
// Fast-forward the local branch to its upstream so a doc edited on GitHub lands
// in the working tree (the serve renders the LOCAL doc). FF-ONLY: never rewrites
// or merges local work — if the branch has diverged or a local change would be
// clobbered, git refuses and we skip. Returns true if the doc actually advanced.
function ffMergeFromUpstream(doc) {
  try {
    const g = gitInfo(dirname(doc));
    if (!g.inRepo || !g.remote) return false;
    const G = (args) => execFileSync('git', args, { cwd: g.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const br = G(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!br || br === 'HEAD') return false;                 // detached → skip
    G(['fetch', 'origin', br]);
    const before = G(['rev-parse', 'HEAD']);
    G(['merge', '--ff-only', `origin/${br}`]);              // aborts (throws) if not a clean fast-forward
    return G(['rev-parse', 'HEAD']) !== before;
  } catch { return false; }
}
function regen(doc, r) {
  if (flag('no-render')) return null;
  const out = htmlPath(doc);
  writeFileSync(out, buildPage(doc, r), 'utf8');
  return out;
}
// Freshly export the review HTML, then zip it with the sidecar + source .md
// (+ summaries) into one attachable archive. Returns { zip|null, dir, files, names }.
// zip===null means the `zip` tool is absent — caller hands back the folder instead.
function makeBundle(doc) {
  const { r } = loadSidecar(doc);
  const htmlFile = htmlPath(doc);
  writeFileSync(htmlFile, buildPage(doc, r, { mode: 'static' }), 'utf8');
  const parts = [htmlFile, doc, sidecarPath(doc)];
  const sj = summaryFilePath(doc); if (existsSync(sj)) parts.push(sj);
  const pj = prereviewFilePath(doc); if (existsSync(pj)) parts.push(pj);
  const files = parts.filter((f) => existsSync(f));
  const dir = dirname(realpathSync(doc));
  const base = basename(doc).replace(/\.md$/i, '');
  const zipPath = `${dir}/${base}.review-bundle.zip`;
  const names = files.map((f) => basename(f));
  try {
    try { execFileSync('rm', ['-f', zipPath]); } catch {}
    execFileSync('zip', ['-j', '-q', zipPath, ...files], { cwd: dir });
    return { zip: zipPath, dir, files, names };
  } catch {
    return { zip: null, dir, files, names };
  }
}
function maybeOpen(htmlFile) {
  if (!htmlFile || !flag('open')) return;
  if (!isTTY) { console.error(`open: ${pathToFileURL(htmlFile).href}`); return; }
  const cmd = process.platform === 'darwin' ? ['open', [htmlFile]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', htmlFile]]
    : ['xdg-open', [htmlFile]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); }
  catch { console.error(`could not open; file at ${pathToFileURL(htmlFile).href}`); }
}
// Reveal a file in the OS file manager (Finder / Explorer / default), selected
// where the platform supports it. macOS: `open -R`; Windows: `explorer /select,`;
// Linux has no portable "select", so open the containing folder.
// Build an https GitHub blob URL for the doc from the origin remote + current branch,
// so the page can link the filename to GitHub. Returns null for non-GitHub repos.
function githubBlobUrl(git, doc) {
  if (!git || !git.inRepo || !git.remote || !git.root) return null;
  const m = git.remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (!m) return null;
  let branch = 'HEAD';
  try { branch = execFileSync('git', ['-C', git.root, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim() || 'HEAD'; } catch { /* detached/no-commits → HEAD */ }
  let rel; try { rel = relative(git.root, realpathSync(doc)); } catch { rel = relative(git.root, doc); }
  rel = rel.split('\\').join('/');
  return `https://github.com/${m[1]}/blob/${encodeURIComponent(branch)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

function revealInFileManager(file) {
  let abs = file; try { abs = realpathSync(file); } catch {}
  const cmd = process.platform === 'darwin' ? ['open', ['-R', abs]]
    : process.platform === 'win32' ? ['explorer', ['/select,' + abs]]
    : ['xdg-open', [dirname(abs)]];
  spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref();
}
function out(obj) { console.log(JSON.stringify(obj)); }

// ---- gitignore the derived html on init -----------------------------------
function ensureGitignore(doc) {
  const dir = dirname(realpathSync(doc));
  let root = dir;
  try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim(); } catch {}
  const gi = root + '/.gitignore';
  // *.review.html = derived view; *.seal.notify.json = holds webhook URLs/secrets;
  // *.seal.baseline.md = local "doc as of the last brief" snapshot for the Change Brief.
  const lines = ['*.review.html', '*.seal.notify.json', '*.seal.requests.jsonl', '*.seal.baseline.md', '*.seal.share.json'];
  let body = ''; try { body = readFileSync(gi, 'utf8'); } catch {}
  const have = new Set(body.split('\n').map((l) => l.trim()));
  const add = lines.filter((l) => !have.has(l));
  if (!add.length) return false;
  appendFileSync(gi, (body && !body.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n');
  return gi;
}

// Build a notify-prefs object from setup flags and persist it (gitignored).
// Channels: comma list in --notify (git|slack|teams|email). Secrets live here
// or in env; the document only records the non-secret channel choice + owner.
function writeNotifyPrefs(doc, channels) {
  const prefs = {
    channels,
    slack_webhook: arg('slack-webhook') || null,
    teams_webhook: arg('teams-webhook') || null,
    email_to: arg('email-to') || null,
    email_from: arg('email-from') || null,
    digest_interval: parseInt(arg('digest-interval') || '0', 10) || 0,
    note: 'Secrets (webhook URLs, email) — gitignored. Resend key via SEAL_RESEND_KEY env. Edit freely.',
  };
  const p = notifyPrefsPath(doc);
  writeFileSync(p, JSON.stringify(prefs, null, 2));
  return p;
}

// ===========================================================================
// Commands
// ===========================================================================
// Create the sidecar. Owner defaults to git user.name (so "according to git"),
// overridable with --owner. Returns details; throws nothing if already exists.
function initSidecar(doc, { force = false } = {}) {
  const sp = sidecarPath(doc);
  if (existsSync(sp) && !force) return { sp, created: false };
  const md = normalizeMarkdown(readDoc(doc));
  const h = contentHash(md);
  const now = nowISO();
  const source = basename(doc);
  const h1 = md.match(/^#\s+(.+?)\s*$/m);
  const git = gitInfo(dirname(doc));
  const ownerFlag = arg('owner');
  const da = docAuthor(md);                                  // the doc's author = publisher
  const owner = ownerFlag || da || git.name || undefined;    // explicit > doc author > git user
  const ownerSrc = ownerFlag ? 'flag' : (da ? 'doc' : (git.name ? 'git' : 'none'));
  const channels = (arg('notify') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const r = {
    document: {
      kind: 'document', seal_schema_version: SCHEMA_VERSION, normalization_version: NORM_VERSION,
      source, title: arg('title') || (h1 ? h1[1].replace(/[*_`]/g, '').trim() : source.replace(/\.md$/i, '')),
      owner, notify: channels.length ? channels : undefined,
      created_at: now,
    },
    state: { kind: 'state', status: 'draft', content_hash: h, updated_at: now },
    comments: [], approvals: [],
  };
  writeSidecar(sp, r);
  try { writeFileSync(baselinePath(doc), readDoc(doc)); } catch {}   // Change Brief baseline = doc at review start
  const gi = ensureGitignore(doc);
  const notifyFile = channels.length ? writeNotifyPrefs(doc, channels) : null;
  return { sp, r, created: true, owner, ownerSource: ownerSrc, channels, notifyFile, contentHash: h, gitignore: gi, git };
}
function cmdInit() {
  const doc = docPath();
  const sp = sidecarPath(doc);
  if (existsSync(sp) && !flag('force')) die(`sidecar already exists: ${sp} (use --force to overwrite)`);
  const res = initSidecar(doc, { force: flag('force') });
  const html = regen(doc, res.r); maybeOpen(html);
  out({ ok: true, action: 'init', sidecar: res.sp, content_hash: res.contentHash, owner: res.owner || null, owner_source: res.ownerSource, notify: res.channels, notify_file: res.notifyFile, gitignore: res.gitignore || 'already-ignored', html });
}
// `start <doc.md>` — the one simple command: init if needed (owner from git),
// warn about git shareability, then open the live review.
async function cmdStart() {
  const doc = docPath();
  const sp = sidecarPath(doc);
  const git = gitInfo(dirname(doc));
  let initRes = null;
  if (!existsSync(sp)) initRes = initSidecar(doc, {});
  const { r } = loadSidecar(doc);
  const owner = r.document.owner;
  // shareability guidance (the agent reads stderr; surfaces to the user)
  if (!git.inRepo) console.error('⚠  Not a git repo — this review is LOCAL ONLY (not shareable). `git init`, then commit doc.md + the .seal.md so others can view it.');
  else console.error(`✓  git repo${git.remote ? ' (' + git.remote + ')' : ''} — commit ${basename(doc)} + ${basename(sp)} so collaborators can view the review.`);
  if (!owner) console.error('⚠  No owner set, and git has no user.name. Set one: `--owner "Name"` (or `git config user.name`). The owner is the doc author / notify target.');
  else console.error(`👤 Owner: ${owner}${initRes ? ` (from ${initRes.ownerSource})` : ''}.`);
  // Hub adoption: if a gallery hub (`seal gallery --serve`) is already live on the
  // loopback port and this doc lives inside its workspace root, hand the doc to
  // THAT process instead of spawning our own live server — so one hub owns every
  // live page (the desktop app opens each card in a single window). ANY failure
  // falls through to the status-quo self-served path below; adoption must never
  // make `start` worse than not trying.
  if (!flag('no-hub')) {
    const adopt = await tryAdoptHub(doc, sp);
    if (adopt.adopted) return;
    // The teaching moment for the fallback: name what this session is, WHY the
    // handoff didn't happen, and the durable alternative — in the same words the
    // page's provenance chip uses. "No app running" when one IS running (just on
    // a different folder) would be a lie, so each reason gets its own line.
    if (adopt.reason === 'outside-root') console.error(`ℹ  ${adopt.localApp ? 'Your SealMD app is' : 'SealMD on this computer is'} running, but this document is outside the folder it shows (${adopt.root}) — opening a temporary review page instead. ${adopt.localApp ? 'In the SealMD app, "Choose Documents Folder…" can include it.' : 'Restart SealMD on this computer, pointed at a folder that includes this document.'}`);
    else if (adopt.reason === 'handoff-failed') console.error(`ℹ  Couldn't hand this document to ${adopt.localApp ? 'the SealMD app' : 'SealMD on this computer'} — opening a temporary review page instead.`);
    else console.error('ℹ  No SealMD app is running — opening a temporary review page instead. It lasts only while this command is running; open the SealMD app to keep reviews in one place.');
  }
  START_OPEN = true;
  cmdServe();
}
// This CLI's own revision: a content hash of the engine — seal.mjs AND
// render-core.mjs, since a renderer-only change (page chrome, provenance chip)
// is exactly the kind of skew the stale-bundled-CLI incident shipped. Cheap,
// needs no version bumping, and identical bytes ⇒ identical rev. /healthz
// reports it so an adopting `start` can detect a hub running DIFFERENT code.
let CLI_REV_CACHE = null;
function cliRev() {
  if (CLI_REV_CACHE) return CLI_REV_CACHE;
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const h = createHash('sha256');
    for (const f of ['seal.mjs', 'render-core.mjs']) h.update(readFileSync(join(dir, f)));
    CLI_REV_CACHE = h.digest('hex').slice(0, 12);
  } catch { CLI_REV_CACHE = 'unknown'; }
  return CLI_REV_CACHE;
}
// Path containment on the OS's real separator — a hardcoded '/' never matches the
// backslash paths Windows resolve()/realpathSync() return, wrongly rejecting every
// doc there. `s` is injectable only so tests can exercise the win32 form from any OS.
export function underRoot(child, root, s = sep) {
  return (child + s).startsWith(root.endsWith(s) ? root : root + s);
}
// Try to hand `doc` to an already-running gallery hub on the loopback SEAL_HUB_PORT
// (default 4400). Returns {adopted:true} ONLY when the hub adopted the doc and we
// emitted the success result + opened its url. Every failure returns
// {adopted:false, reason} so the caller can say WHY it fell back:
//   'no-hub'         — nothing (or a foreign server) answered on the port
//   'outside-root'   — a hub answered but the doc is outside its root (+ root)
//   'handoff-failed' — hub identified, but /api/new failed or returned a bad url
// The caller self-serves on all of them; adoption never makes `start` worse.
async function tryAdoptHub(doc, sp) {
  const NO_HUB = { adopted: false, reason: 'no-hub' };
  const port = Number(process.env.SEAL_HUB_PORT) || 4400;
  const base = `http://127.0.0.1:${port}`;  // loopback only — never trust a remote "hub"
  try {
    // 1) identify the hub and learn its workspace root. The `app` marker keeps a
    // random dev server squatting the port from being mistaken for the seal hub.
    const hr = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1500) });
    if (!hr.ok) return NO_HUB;
    const j = await hr.json();
    if (!j || j.app !== 'sealmd-hub' || !j.root) return NO_HUB;
    // Past this point a real hub answered, so failures must NOT claim "no app is
    // running" — they carry localApp so the fallback line names the right surface.
    const failed = { adopted: false, reason: 'handoff-failed', localApp: !!j.localApp };
    // 2) the doc must live INSIDE the hub's root. realpath BOTH sides so a symlinked
    // component (macOS /tmp → /private/tmp, a symlinked Documents, or a link under
    // root) can't false-reject a valid doc or smuggle one in from outside — mirrors
    // the /api/new realpath hardening.
    let realDoc, realRoot;
    try { realDoc = realpathSync(doc); } catch { return failed; }
    try { realRoot = realpathSync(j.root); } catch { return failed; }
    if (!underRoot(realDoc, realRoot)) return { adopted: false, reason: 'outside-root', root: realRoot, localApp: !!j.localApp };
    // 3) ask the hub to init + serve the doc; it returns the live url it owns.
    // Everything from here on is a POST-identification failure: a real hub already
    // answered /healthz, so if the handoff throws (timeout, dropped connection,
    // non-JSON/HTML body, a hub too old to have /api/new → 404 whose body isn't
    // JSON) it must surface as 'handoff-failed' naming the right surface — NOT fall
    // through to the outer catch, which would lie with "No SealMD app is running".
    try {
      const pr = await fetch(base + '/api/new', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: realDoc }),
        signal: AbortSignal.timeout(30000),
      });
      const pj = await pr.json();
      if (!pj || pj.ok !== true || !pj.url) return failed;   // no url → hub couldn't serve it; self-serve instead
      const url = pj.url;
      // Constrain the hub-returned URL to loopback http: a squatter that faked
      // /healthz can't send the browser to https://evil.example or a custom
      // scheme that launches an app. Scheme + host only — the PORT is
      // legitimately the hub's choice (each doc gets its own serve child), so a
      // fake hub can still point at another local port; blast radius there is a
      // local GET in a browser. (Node's URL parser returns IPv6 hostnames WITH
      // brackets: '[::1]'.)
      let u; try { u = new URL(url); } catch { return failed; }
      if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return failed;
      // A hub running different code than this CLI still works (adopt anyway — never
      // worse than self-serve), but say so LOUDLY: the silent version of this skew is
      // exactly how the stale-bundled-CLI incident stayed invisible. A rev is a
      // content hash — it proves the two DIFFER, not which is older — and the stale
      // side is just as often this marketplace-cached CLI as the hub, so name both
      // fixes and assert no direction. Plain words, no raw hashes — the agent relays
      // this line to a non-technical user.
      const surface = j.localApp ? 'your SealMD app' : 'SealMD on this computer';
      if (j.rev !== cliRev()) {   // any difference (incl. a hub too old to report `rev`) is skew
        // sentence-initial position needs the capital; mid-sentence uses `surface` as-is
        const surfaceCap = surface[0].toUpperCase() + surface.slice(1);
        console.error(`⚠  ${surfaceCap} and this command are running different versions of SealMD. It still works, but recent fixes may be missing on one side — if something looks off, update both ${surface} and the seal-review plugin.`);
      }
      // open the hub's live page (its process owns it). SEAL_NO_OPEN suppresses the
      // browser spawn so tests can assert the JSON without launching a browser.
      if (!process.env.SEAL_NO_OPEN) {
        const cmd = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
        try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch {}
      }
      console.error(`↪ Opened in ${surface} — comments on that page save automatically. Ask me here when you want the document changed.`);
      out({ ok: true, action: 'start', mode: 'hub', url, sidecar: sp, hub_rev: j.rev || null, local_app: !!j.localApp });
      return { adopted: true };
    } catch { return failed; }   // handoff threw AFTER a hub was identified — say so honestly
  } catch { return NO_HUB; }   // no hub answered /healthz — nothing (or a foreign server) on the port
}

// ---- mutation cores (no argv, no stdout; throw on error) -------------------
// Shared by the CLI wrappers and the `serve` HTTP handlers so a browser POST
// goes through the exact same fail-loud sidecar logic the CLI uses.
function findComment(r, id) { const cm = r.comments.find((x) => x.id === id); if (!cm) throw new Error(`no comment with id ${id}`); return cm; }

// `externalRef` + `origin` tag a comment that came FROM an external system (the GitHub PR,
// via `seal pull`) so re-pulls dedupe and the outbound mirror skips it (no echo back).
function coreComment(doc, { author, body, anchor, suggestion, mention, externalRef, origin }) {
  if (!body) throw new Error('body is required');
  const { sp, r } = loadSidecar(doc);
  const md = normalizeMarkdown(readDoc(doc));
  if (suggestion != null && !anchor) throw new Error('a suggestion needs an anchor (the span it replaces)');
  const people = readPeople(doc);
  const explicit = Array.isArray(mention) ? mention : (mention ? [mention] : []);
  const mentions = resolveMentions(people, body, explicit);  // [{name,handle,email,slack}]
  const cm = {
    kind: 'comment', id: rid('c'), author: author || gitUser(dirname(doc)) || 'anonymous',
    anchor: anchor ? makeAnchor(md, anchor) : null,
    suggestion: suggestion != null ? suggestion : undefined,
    mentions: mentions.length ? mentions.map((m) => ({ name: m.name, handle: m.handle, email: m.email || undefined })) : undefined,
    body,
    status: 'open', content_hash: contentHash(md), created_at: nowISO(), thread: [],
    origin: origin || undefined,
    external_ref: externalRef || undefined,
  };
  r.comments.push(cm);
  writeSidecar(sp, r);
  return { cm, sp, r, mentions };
}
function coreReply(doc, { id, author, body, externalRef }) {
  if (!id) throw new Error('id is required');
  if (!body) throw new Error('body is required');
  const { sp, r } = loadSidecar(doc);
  const cm = findComment(r, id);
  // external_ref pins a GitHub reply id so a re-pull dedupes it (thread entries are serialized
  // whole, so the extra field persists without a KEY_ORDER entry).
  cm.thread.push({ author: author || gitUser(dirname(doc)) || 'anonymous', body, created_at: nowISO(), external_ref: externalRef || undefined });
  writeSidecar(sp, r);
  return { cm, sp, r };
}
// Status machine: open -> addressed (agent fixed the doc, awaiting human
// confirmation) -> resolved (human confirms) | open (human reopens). The direct
// open -> resolved human path (dismiss) stays.
const COMMENT_STATUSES = ['open', 'addressed', 'resolved'];
function coreSetStatus(doc, { id, status }) {
  if (!id) throw new Error('id is required');
  if (!COMMENT_STATUSES.includes(status)) throw new Error(`invalid status '${status}' — expected one of ${COMMENT_STATUSES.join('|')}`);
  const { sp, r } = loadSidecar(doc);
  const cm = findComment(r, id);
  cm.status = status;
  writeSidecar(sp, r);
  return { cm, sp, r };
}
// Record a "seen" marker for a viewer: the block ids of the doc as it stands now.
// Powers the re-review delta — the next render highlights blocks whose id is NOT
// in the viewer's marker ("N blocks changed since your last review").
function coreSeen(doc, { viewer }) {
  const who = String(viewer || '').trim();
  if (!who) throw new Error('viewer is required');
  const { sp, r } = loadSidecar(doc);
  const md = normalizeMarkdown(readDoc(doc));
  const infos = blockInfos(md);
  // block_ids kept for backward compatibility (older readers); blocks carries the
  // text+type the re-review delta pairs on (seenDelta / hosted computeSeenDelta parity).
  r.state.seen = { ...(r.state.seen || {}), [who]: { content_hash: contentHash(md), block_ids: infos.map((b) => b.id), blocks: infos, at: nowISO() } };
  writeSidecar(sp, r);
  return { sp, r, viewer: who, blocks: infos.length };
}
// Phase-2 style preservation: make an inserted snippet adopt the document's own
// Markdown style before it is spliced in, so an accepted suggestion can't smuggle
// foreign formatting (e.g. `*` bullets into a `-` doc, or `~~~` fences into a ```
// doc) onto the exact line under review. Deterministic — it COUNTS the doc's
// existing style, never a model: these bytes land in the git diff, so a model is
// the wrong tool. Scope is the two churniest cases — list bullet marker and fenced
// code char. Inline emphasis (`*x*`), thematic breaks (`* * *`), and code-block
// INTERIORS are left untouched. Bullet/fence char is presentation-neutral in
// Markdown, so rewriting it changes bytes, never rendering.
const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;            // thematic break, not a bullet
function dominantBullet(doc) {
  const counts = { '-': 0, '*': 0, '+': 0 };
  for (const line of doc.split('\n')) {
    if (HR_RE.test(line)) continue;
    const m = line.match(/^\s*([-*+])\s+\S/);
    if (m) counts[m[1]]++;
  }
  let best = null, n = 0;
  for (const [ch, c] of Object.entries(counts)) if (c > n) { best = ch; n = c; }
  return best; // null when the doc has no bullet lists
}
function dominantFence(doc) {
  let bt = 0, td = 0;
  for (const line of doc.split('\n')) {
    if (/^\s*`{3,}/.test(line)) bt++; else if (/^\s*~{3,}/.test(line)) td++;
  }
  return td > bt ? '~' : '`'; // backtick wins ties (the common default)
}
export function restyleToDoc(snippet, doc) {
  const bullet = dominantBullet(doc);
  const fence = dominantFence(doc);
  let open = null; // original char of the fence currently open in the snippet, or null
  return snippet.split('\n').map((line) => {
    const fm = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (fm) {
      const ch = fm[2][0];
      if (open == null) open = ch;                                  // opening fence
      else if (ch === open && /^\s*$/.test(fm[3])) open = null;     // matching close
      return fm[1] + fence.repeat(fm[2].length) + fm[3];           // restyle the marker
    }
    if (open) return line;                                          // inside a code block — never touch
    if (bullet && !HR_RE.test(line)) {
      const bm = line.match(/^(\s*)([-*+])(\s+)/);
      if (bm) return bm[1] + bullet + bm[3] + line.slice(bm[0].length);
    }
    return line;
  }).join('\n');
}

// Accept a suggestion: apply its replacement to the DOC (doc.md) and resolve it.
// Edits the markdown file — the content hash changes and anchored comments re-resolve.
function coreAccept(doc, { id }) {
  const { sp, r } = loadSidecar(doc);
  const cm = findComment(r, id);
  if (cm.suggestion == null) throw new Error('not a suggestion');
  if (!cm.anchor) throw new Error('suggestion has no anchor to replace');
  const raw = readDoc(doc);
  const q = cm.anchor.quote;
  // Restyle the inserted text to the doc's own bullet/fence style (Phase-2 style
  // preservation) so the accepted edit doesn't churn formatting on the line under review.
  const edit = restyleToDoc(cm.suggestion, raw);
  let newRaw;
  const first = raw.indexOf(q);
  if (first === -1) throw new Error('could not find the original text in the doc — edit it manually');
  if (raw.indexOf(q, first + 1) === -1) {
    newRaw = raw.slice(0, first) + edit + raw.slice(first + q.length);
  } else {
    // ambiguous: disambiguate with the stored prefix/suffix context
    const probe = (cm.anchor.prefix || '') + q + (cm.anchor.suffix || '');
    const at = raw.indexOf(probe);
    if (at === -1 || raw.indexOf(probe, at + 1) !== -1) throw new Error('the text appears multiple times — accept by editing manually');
    newRaw = raw.slice(0, at) + (cm.anchor.prefix || '') + edit + (cm.anchor.suffix || '') + raw.slice(at + probe.length);
  }
  writeFileSync(doc, newRaw);
  cm.status = 'resolved';
  cm.accepted = true;
  writeSidecar(sp, r);
  return { cm, sp, r };
}

// Owner edit: overwrite doc.md with new markdown (e.g. from the Markdown editor).
function coreSaveDoc(doc, { markdown }) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('refusing to write empty markdown');
  const tmp = doc + '.tmp';
  writeFileSync(tmp, markdown);
  renameSync(tmp, doc);
  return { content_hash: contentHash(markdown) };
}

// ---- CLI wrappers ----------------------------------------------------------
function cmdComment() {
  const doc = docPath();
  const mention = (arg('mention') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const { cm, sp, r } = coreComment(doc, { author: arg('author'), body: arg('body'), anchor: arg('anchor'), suggestion: arg('suggest'), mention });
  const html = regen(doc, r); maybeOpen(html);
  out({ ok: true, action: cm.suggestion != null ? 'suggest' : 'comment', id: cm.id, anchored: !!cm.anchor, mentions: cm.mentions || [], sidecar: sp, html });
}
function cmdReply() {
  const doc = docPath();
  const { cm, r } = coreReply(doc, { id: arg('id'), author: arg('author'), body: arg('body') });
  const html = regen(doc, r); maybeOpen(html);
  out({ ok: true, action: 'reply', id: cm.id, html });
}
function cmdSetStatus(status) {
  const doc = docPath();
  const { cm, r } = coreSetStatus(doc, { id: arg('id'), status });
  const html = regen(doc, r); maybeOpen(html);
  out({ ok: true, action: status === 'resolved' ? 'resolve' : 'reopen', id: cm.id, html });
}
// Agent marks a comment addressed after fixing the doc: optional --body note lands
// on the thread (author 'agent') first, then the status flips to 'addressed' so the
// human sees "Addressed by agent" and Confirms (resolve) or Reopens.
function cmdAddress() {
  const doc = docPath();
  const id = arg('id');
  const note = arg('body');
  if (note) coreReply(doc, { id, author: 'agent', body: note });
  const { cm, r } = coreSetStatus(doc, { id, status: 'addressed' });
  const html = regen(doc, r); maybeOpen(html);
  out({ ok: true, action: 'address', id: cm.id, html });
}
function cmdAccept() {
  const doc = docPath();
  const { cm, r } = coreAccept(doc, { id: arg('id') });
  const html = regen(doc, r); maybeOpen(html);
  out({ ok: true, action: 'accept', id: cm.id, content_hash: liveHash(doc), html });
}
// `seal seen --as "Name"` — the explicit "Mark as reviewed": records which blocks
// this viewer has seen, so the next open highlights what changed since.
function cmdSeen() {
  const doc = docPath();
  const { r, viewer, blocks } = coreSeen(doc, { viewer: arg('as') });
  const html = regen(doc, r); maybeOpen(html);
  out({ ok: true, action: 'seen', viewer, blocks, html });
}
function cmdRender() {
  const doc = docPath();
  const { r } = loadSidecar(doc);
  const html = regen(doc, r); // respects --out
  maybeOpen(html);
  out({ ok: true, action: 'render', html, content_hash: liveHash(doc) });
}

function cmdHash() { out({ ok: true, action: 'hash', content_hash: liveHash(docPath()) }); }

// ---- share: escalate a LOCAL doc to a hosted public read-only link ---------
// The one place the plugin sends anything off-machine. Consent-gated: the first
// share of a doc returns needs_consent (no upload); the user re-runs with
// --confirm; after that, share state is recorded in <doc>.seal.share.json and
// every later share is silent. Publishing by stable source_name means re-sharing
// an edited doc targets the SAME hosted source; a byte-identical re-run replays
// the same link (idempotency key = hash(title+md)), while a normalize-identical
// edit hits the server's content dedup (no fresh link — we keep the saved one).
// ponytail: consent is a plaintext local flag (state.shared_at). A local process
// can forge it to skip the notice — acceptable: the local fs is already the
// plugin's trust boundary, and the token still gates the actual upload.
function shareStatePath(doc) { return doc.replace(/\.md$/i, '') + '.seal.share.json'; }

// ---- hosted API token store -------------------------------------------------
// The browser-connect flow (Share dialog → sealmd.net → POST /api/connect) writes
// the token here so later shares need no env var. SEAL_API_TOKEN env still wins.
// SEAL_TOKEN_FILE overrides the path (tests point it at a temp file so a real
// ~/.seal/token on the dev machine can't leak into assertions).
function tokenFilePath() { return process.env.SEAL_TOKEN_FILE || join(homedir(), '.seal', 'token'); }
function storedToken() {
  try { const t = readFileSync(tokenFilePath(), 'utf8').trim(); return t || null; } catch { return null; }
}
function storeToken(token) {
  const p = tokenFilePath();
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, token + '\n', { mode: 0o600 });
  try { chmodSync(p, 0o600); } catch {} // mode option is ignored when the file already exists
}

// Core share flow, callable from the CLI (cmdShare) AND the serve page
// (/api/share). Returns a result object; throws Error on failure (the CLI
// wrapper die()s, the serve route JSONs the message back to the dialog).
async function coreShare(doc, { confirm = false, title: wantedTitle = null } = {}) {
  if (!existsSync(doc)) throw new Error(`doc not found: ${doc}`); // fail fast before showing the consent notice
  const statePath = shareStatePath(doc);
  // Distinguish "never shared" (absent) from "corrupt state" — the latter silently
  // loses the consent flag, source-name lock, and saved link, so say so.
  let state = {};
  if (existsSync(statePath)) {
    try { state = JSON.parse(readFileSync(statePath, 'utf8')); }
    catch { console.error(`seal: share state at ${statePath} is unreadable; treating this doc as unshared`); }
  }
  // A hand-edited state that kept shared_at but lost the source identity would
  // re-derive the name from basename and could silently target a different hosted
  // source than the one first locked. Treat that as corrupt rather than guess.
  if (state.shared_at && !state.source_id && !state.source_name) {
    console.error(`seal: share state at ${statePath} is missing its source identity; treating this doc as unshared`);
    state = {};
  }
  const base = (process.env.SEAL_API_BASE || 'https://www.sealmd.net').replace(/\/$/, '');
  // Require https before sending the token — HTTP would expose it over an insecure transport
  // (localhost may be plain http for dev). This does not vouch for an arbitrary https host.
  let host; try { host = new URL(base); } catch { throw new Error(`invalid SEAL_API_BASE: ${base}`); }
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host.hostname);
  if (host.protocol !== 'https:' && !isLocal) throw new Error(`refusing to send your token over ${host.protocol}// — SEAL_API_BASE must be https`);
  const consented = !!state.shared_at;

  // One-time notice, then silent (the consent model the user chose).
  if (!consented && !confirm) {
    return { ok: true, action: 'share', needs_consent: true, doc: basename(doc), host: base,
      notice: `Sharing uploads the document body of "${basename(doc)}" — never your local comments — to ${base} and mints a public, read-only link (viewable by anyone, may be cached or indexed, expires in about two weeks). Re-run with --confirm to proceed.` };
  }

  const token = process.env.SEAL_API_TOKEN || storedToken();
  if (!token) {
    const e = new Error('to share a hosted link, use Connect in the Share dialog (seal serve), or mint a token at ' + base + '/settings/tokens and set SEAL_API_TOKEN=<token> in the environment seal runs in, then retry');
    e.code = 'no_token'; // the serve dialog switches to the browser-connect flow on this
    throw e;
  }
  const md = readDoc(doc);
  if (!md.trim()) throw new Error('nothing to share — the doc is empty');
  // Identity: once we know the hosted source_id (captured on the first share) we
  // re-share BY ID, so two different local docs that happen to share a basename
  // (frontend/spec.md vs backend/spec.md) can never collide onto one hosted source,
  // and a hosted-side rename can't fork a new one. The first share is by name.
  const wanted = wantedTitle;
  const title = state.source_name || wanted || basename(doc).replace(/\.md$/i, '');
  const titleIgnored = (state.source_name || state.source_id) && wanted && wanted !== state.source_name ? wanted : null;
  const reqBody = state.source_id ? { source_id: state.source_id, markdown: md } : { source_name: title, markdown: md };
  const idem = createHash('sha256').update((state.source_id || title) + '\0' + md).digest('hex');

  let res, body;
  try {
    res = await fetch(base + '/api/publish', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': idem },
      body: JSON.stringify(reqBody),
    });
    body = await res.json().catch(() => ({}));
  } catch (e) { throw new Error(`could not reach ${base}: ${e.message}`); }
  if (!res.ok) {
    const msg = (body && body.error && body.error.message) || res.statusText || `HTTP ${res.status}`;
    throw new Error(`publish failed (${res.status}): ${msg}` + (res.status === 401 ? ' — check SEAL_API_TOKEN' : ''));
  }
  const unchanged = !!(body.deduped || body.replayed);
  // A dedup/replay response carries no fresh share_path; fall back to the link we
  // already saved. If there's no link anywhere — a first-time share the server
  // dedups (content already published), or a malformed 2xx — we can't hand back a
  // URL, so fail loud and point the user at the site rather than report success.
  const freshLink = !!body.share_path;
  const url = freshLink ? base + body.share_path : (state.share_url || null);
  if (!url) throw new Error(`${base} accepted the upload but returned no share link — this content may already be published; open ${base} to grab the link, or edit the doc and re-share`);

  // A content-changing re-share mints a NEW version-bound link; the previously
  // distributed link freezes to the OLD content. Tell the caller so it can warn.
  const newLink = !!(freshLink && state.version_id && body.version_id && body.version_id !== state.version_id);
  // Share links live ~2 weeks. On a dedup fallback (no fresh mint) the saved link
  // may already be past that, so flag it rather than hand back a likely-dead URL.
  const mintedAt = freshLink ? nowISO() : (state.minted_at || state.shared_at || null); // backfill for pre-minted_at state
  const staleLink = !freshLink && mintedAt && (Date.now() - Date.parse(mintedAt)) > 14 * 864e5;

  const prev = state;
  state = { ...prev, shared_at: nowISO(), source_name: title,
    source_id: body.source_id ?? prev.source_id,
    version_id: body.version_id ?? prev.version_id,
    content_hash: body.content_hash ?? prev.content_hash,
    minted_at: mintedAt, share_url: url };
  try { ensureGitignore(doc); } catch {} // advisory hygiene — must never strand a successful upload
  const tmp = statePath + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, statePath);

  const notes = [];
  if (newLink) notes.push('A new link was minted for the edited content; any previously shared link now shows the older version.');
  if (staleLink) notes.push('The doc is unchanged so no new link was minted, and the saved link is over ~2 weeks old — it may have expired. Edit the doc and re-share to mint a fresh one.');
  if (titleIgnored) notes.push(`--title "${titleIgnored}" was ignored: this doc's hosted source is locked to "${title}" from the first share; re-titling would fork a second source.`);
  return { ok: true, action: 'share', url, version_id: state.version_id, unchanged,
    first_share: !consented,
    ...(notes.length ? { note: notes.join(' ') } : {}),
    ...(titleIgnored ? { title_ignored: titleIgnored, source_name: title } : {}) };
}

async function cmdShare() {
  const doc = docPath();
  // Guard against `--title --confirm` swallowing the next flag as the value.
  const wantedRaw = arg('title');
  const wanted = wantedRaw && !wantedRaw.startsWith('-') ? wantedRaw : null;
  const r = await coreShare(doc, { confirm: flag('confirm'), title: wanted });
  out(r);
  if (!r.needs_consent) process.exit(0); // fetch's keepalive socket would otherwise hold the event loop open
}

// `seal mcp` — wire an MCP client to seal. Always prints the LOCAL stdio server
// (mcp.mjs next to this file — file-based reviews, no account needed); adds the
// hosted sealmd.net config when a token exists (browser-connect store or
// SEAL_API_TOKEN — the connect flow never shows the token, so without this a
// user would have to re-mint one by hand). --json for machines.
function cmdMcp() {
  const base = (process.env.SEAL_API_BASE || 'https://www.sealmd.net').replace(/\/$/, '');
  const token = process.env.SEAL_API_TOKEN || storedToken();
  const mcpPath = join(dirname(fileURLToPath(import.meta.url)), 'mcp.mjs');
  const endpoint = base + '/api/mcp';
  const auth = token ? 'Bearer ' + token : null;
  if (flag('json')) {
    console.log(JSON.stringify({
      ok: true, action: 'mcp',
      local: { mcpServers: { 'sealmd-local': { command: 'node', args: [mcpPath] } } },
      hosted: token ? { endpoint, mcpServers: { seal: { url: endpoint, headers: { Authorization: auth } } } } : null,
    }, null, 2));
    return;
  }
  console.log('seal MCP — two servers, same tool names (agents work unchanged against either):\n');
  console.log('Local (this machine, doc.md files, no account):');
  console.log('  claude mcp add sealmd-local -- node ' + mcpPath);
  console.log('  (scope which docs it sees with SEAL_ROOT=<dir>; defaults to the cwd)\n');
  if (token) {
    console.log('Hosted (' + endpoint + '):');
    console.log('  Claude Code:\n    claude mcp add --transport http seal ' + endpoint + ' --header "Authorization: ' + auth + '"\n');
    console.log('  Cursor (~/.cursor/mcp.json):\n' + JSON.stringify({ mcpServers: { seal: { url: endpoint, headers: { Authorization: auth } } } }, null, 2) + '\n');
    // Windsurf needs serverUrl, not url — the combined snippet silently fails there
    console.log('  Windsurf (~/.codeium/windsurf/mcp_config.json):\n' + JSON.stringify({ mcpServers: { seal: { serverUrl: endpoint, headers: { Authorization: auth } } } }, null, 2) + '\n');
    console.log('The connect-flow token covers the standard loop (read / publish / comment). Tokens can never approve.');
  } else {
    console.log('Hosted (' + endpoint + '): no token yet — open a live review and use Share → "Connect sealmd.net account", or mint one at ' + base + '/settings/tokens, then re-run seal mcp.');
  }
}

// List every top-level block with its blk-N id, so a summary author can cite the
// exact jump target (src) for each key_decision / relevant_section. Headings only
// by default (the useful anchors); --all includes paragraphs/tables/etc.
function cmdBlocks() {
  const doc = docPath();
  const all = markdownBlocks(readDoc(doc));
  const blocks = arg('all') != null ? all : all.filter((b) => /^h[1-6]$/.test(b.tag));
  out({ ok: true, action: 'blocks', count: blocks.length, blocks: blocks.map((b) => ({ src: b.blk, tag: b.tag, text: b.text.slice(0, 120) })) });
}

// ---- serve: generate a role summary WITHOUT the round-trip to the AI console.
// Shells out to the user's local `claude` CLI (their existing auth — still no
// API key in the plugin). The page's role picker POSTs /api/role; on success the
// summary lands in <doc>.seal.summary.json exactly as if the console wrote it.
function generateRoleSummary(doc, role) {
  const md = readDoc(doc);
  const heads = markdownBlocks(md).filter((b) => /^h[1-6]$/.test(b.tag))
    .map((b) => ({ src: b.blk, text: b.text.slice(0, 120) }));
  // Is "role" actually a PERSON the review knows about? (people directory =
  // git authors + doc-scraped + curated people.json). If so, tailor to the
  // person, and let claude pull whatever else it knows about them from the
  // project's own context (CLAUDE.md / memory — loaded because we run the CLI
  // in the doc's directory).
  let person = null;
  try {
    const ppl = readPeople(doc);
    const hit = Object.keys(ppl).find((k) => !k.startsWith('_') && k.toLowerCase() === role.toLowerCase());
    if (hit) person = { name: hit, ...ppl[hit] };
  } catch {}
  const who = person
    ? [`This summary is for a specific PERSON, not a generic role: ${person.name}` +
       (person.role ? ` (role: ${person.role})` : '') + (person.email ? ` <${person.email}>` : '') + '.',
       'Use everything you know about this person from the project context available to you (CLAUDE.md, memory files, this repo) — their role, responsibilities, concerns, past feedback — and write the summary for THEM: their decisions, their risks, in their terms. Do not invent facts about them; where you know nothing, fall back to what their role implies.']
    : [`Write it for the reviewer role: "${role}".`];
  const prompt = [
    'Write a tailored review summary of the document below.',
    ...who,
    'Return ONLY one JSON object — no markdown fences, no prose before or after — with exactly these fields:',
    '{"lead":"...","key_decisions":[{"label":"...","value":"...","src":"blk-N"}],"relevant_sections":[{"section":"...","detail":"...","src":"blk-N"}],"needs_attention":["..."]}',
    'This summary is worthless if it would read the same for a different role. Filter EVERYTHING through what THIS reader owns, decides, and would block the document for. Use the document\'s real numbers, thresholds, and names — never generic phrasing.',
    'Rules:',
    '- lead: one or two sentences naming the specific decision THIS reader must make and the few things in the doc that force it. State their stakes. It must NOT merely restate what the document proposes. BAD: "Approve the redesign to hit the 60% target." GOOD (CISO): "Decide whether to sign off on the reduced data-collection scope and the EU-residency claim before launch."',
    '- key_decisions: at least 4. label = the decision or tradeoff this reader faces; value = the concrete substance PLUS why it matters to THIS role (the risk, cost, or consequence they own). The value must add information the label does not — never restate the label. If a value could be dropped without losing anything, it is wrong.',
    '- relevant_sections: 3 to 6, each a real section title with one line on the consequence for THIS reader specifically — not a neutral description of the section.',
    '- needs_attention: at least 4 sharp, concrete open questions THIS reader would raise — the gaps, unverified claims, and risks they are accountable for. Not generic ("what is the ROI?").',
    'src must be one of the block ids below — never invent one; omit src when no section fits.',
    'BLOCKS: ' + JSON.stringify(heads),
    'DOCUMENT:', md,
  ].join('\n');
  const shape = (raw, from) => {
    const s = String(raw); const a = s.indexOf('{'); const z = s.lastIndexOf('}');
    if (a < 0 || z <= a) throw new Error(`${from} returned no JSON`);
    let j; try { j = JSON.parse(s.slice(a, z + 1)); } catch (e) { throw new Error(`${from} returned invalid JSON: ${e.message}`); }
    const bad = ['lead', 'key_decisions', 'relevant_sections', 'needs_attention']
      .filter((k) => !j[k] || (Array.isArray(j[k]) && !j[k].length));
    if (bad.length) throw new Error(`summary missing ${bad.join(', ')}`);
    return { role, lead: j.lead, key_decisions: j.key_decisions,
      relevant_sections: j.relevant_sections, needs_attention: j.needs_attention,
      source_hash: liveHash(doc) };
  };
  // Preferred: a hosted AI key so the review page generates summaries with no CLI
  // and no sign-in. Two shapes, both zero-dependency raw fetch (the plugin ships no
  // runtime deps). Caveat vs the CLI path: no CLAUDE.md/memory context, prompt only.
  //   SEAL_AI_KEY  → OpenAI-compatible chat completions (OpenRouter by default)
  //   ANTHROPIC_API_KEY → Anthropic Messages API
  // Cheap/free models (OpenRouter free tier) flake often: empty content, prose
  // around the JSON, or a response truncated mid-object. Retry a few times before
  // giving up — each attempt re-asks and shape() re-validates, so a good response
  // on any attempt wins. Claude's own API is reliable enough not to need this.
  const retrying = async (fn, tries) => {
    let last;
    for (let i = 0; i < tries; i++) {
      try { return await fn(); } catch (e) { last = e; }
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 500 * (i + 1)));  // brief backoff
    }
    throw last;
  };
  // Per-attempt timeout is short (90s, override via SEAL_AI_TIMEOUT) BECAUSE we retry:
  // 4 tries + backoff stays under ~6 min instead of 4×4min=16min if a flaky free
  // model stalls every attempt. The spinner should give up in minutes, not forever.
  if (process.env.SEAL_AI_KEY) return retrying(() => openaiRoleSummary(prompt).then((text) => shape(text, 'AI')), 4);
  if (process.env.ANTHROPIC_API_KEY) return apiRoleSummary(prompt).then((text) => shape(text, 'Claude API'));
  return new Promise((resolve, reject) => {
    // cwd = doc's directory so the claude CLI loads THAT project's CLAUDE.md and
    // memory — this is where the person knowledge comes from.
    execFile('claude', ['-p', prompt], { cwd: dirname(doc), timeout: 240000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        return reject(new Error(err.code === 'ENOENT'
          ? 'no AI configured for summaries — set SEAL_AI_KEY (any OpenAI-compatible key) or ANTHROPIC_API_KEY'
          : `summary generation failed: ${String(err.message || err).slice(0, 200)}`));
      }
      try { resolve(shape(stdout, 'claude')); } catch (e) { reject(e); }
    });
  });
}

// Direct Messages API call for role summaries. Adaptive thinking + a JSON output
// schema so the response is guaranteed parseable. Model overridable via SEAL_AI_MODEL.
const SUMMARY_SCHEMA = (() => {
  const srcItem = (extra) => ({ type: 'object', additionalProperties: false,
    required: Object.keys(extra), properties: { ...extra, src: { type: 'string' } } });
  return {
    type: 'object', additionalProperties: false,
    required: ['lead', 'key_decisions', 'relevant_sections', 'needs_attention'],
    properties: {
      lead: { type: 'string' },
      key_decisions: { type: 'array', items: srcItem({ label: { type: 'string' }, value: { type: 'string' } }) },
      relevant_sections: { type: 'array', items: srcItem({ section: { type: 'string' }, detail: { type: 'string' } }) },
      needs_attention: { type: 'array', items: { type: 'string' } },
    },
  };
})();
// OpenAI-compatible chat completions (OpenRouter, or any base via SEAL_AI_BASE_URL).
// No JSON-schema enforcement here — the prompt already demands one JSON object and
// shape() extracts it, so this stays provider-agnostic.
async function openaiRoleSummary(prompt) {
  const base = (process.env.SEAL_AI_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + process.env.SEAL_AI_KEY,
      'content-type': 'application/json',
      'x-title': 'SealMD',
    },
    body: JSON.stringify({
      model: process.env.SEAL_AI_MODEL || 'openai/gpt-4o',
      // 3000 truncated the larger role summaries mid-JSON on cheap models; 4000
      // covers the biggest we saw with headroom. Override via SEAL_AI_MAX_TOKENS.
      max_tokens: parseInt(process.env.SEAL_AI_MAX_TOKENS || '4000', 10),
      // ask for a JSON object; most OpenRouter models honor it and it sharply cuts
      // the "prose around the JSON" failures. Ignored models still work (shape()
      // extracts the object either way), so it's a safe provider-agnostic hint.
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(parseInt(process.env.SEAL_AI_TIMEOUT || '90000', 10)),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`AI ${res.status}: ${String(j?.error?.message || 'request failed').slice(0, 200)}`);
  const text = j?.choices?.[0]?.message?.content || '';
  if (!text) throw new Error('AI returned no text');
  return text;
}
async function apiRoleSummary(prompt) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.SEAL_AI_MODEL || 'claude-opus-4-8',
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      output_config: { format: { type: 'json_schema', schema: SUMMARY_SCHEMA } },
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(240000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${String(j?.error?.message || 'request failed').slice(0, 200)}`);
  if (j.stop_reason === 'refusal') throw new Error('Claude API declined this request');
  const text = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!text) throw new Error('Claude API returned no text');
  return text;
}

// One-shot: add src="blk-N" to existing summary points that lack it, matching
// each point's section/label to a heading block. For role summaries written
// before the flow emitted jump targets. Only fills missing src; never overwrites.
function cmdBackfill() {
  const doc = docPath();
  const heads = markdownBlocks(readDoc(doc)).filter((b) => /^h[1-6]$/.test(b.tag));
  // strip leading "§N." / "#" / numbering + punctuation so "§3 Risks" ~ "Risks".
  const norm = (s) => String(s || '').toLowerCase()
    .replace(/^[\s§#*]*\d+(\.\d+)*\.?\s*/, '').replace(/[^a-z0-9 ]+/g, '').trim();
  const match = (label) => {
    const l = norm(label); if (!l) return null;
    let h = heads.find((b) => norm(b.text) === l);                                  // exact
    if (!h) h = heads.find((b) => { const t = norm(b.text); return t && (t.includes(l) || l.includes(t)); }); // contains
    return h ? h.blk : null;
  };
  const roles = readSummaryRoles(doc);
  if (!roles.length) { out({ ok: true, action: 'backfill', filled: 0, roles: 0, note: 'no summaries' }); return; }
  let filled = 0;
  for (const r of roles) {
    for (const o of (r.relevant_sections || [])) if (o && typeof o === 'object' && !o.src) { const b = match(o.section || o.label); if (b) { o.src = b; filled++; } }
    for (const o of (r.key_decisions || [])) if (o && typeof o === 'object' && !o.src) { const b = match(o.label); if (b) { o.src = b; filled++; } }
  }
  const sp = summaryFilePath(doc), tmp = sp + '.tmp';
  writeFileSync(tmp, JSON.stringify({ roles }, null, 2)); renameSync(tmp, sp);
  try { const { r } = loadSidecar(doc); regen(doc, r); } catch {} // refresh static page
  out({ ok: true, action: 'backfill', filled, roles: roles.length, file: sp });
}

// Stage the review's committable files (doc + review file + role summaries) and
// commit — the shareable artifacts. Never touches the gitignored derived/secret
// files. Core (throws); used by the CLI and the serve /api/commit endpoint.
function coreCommit(doc, { message, push, resetBaseline } = {}) {
  const git = gitInfo(dirname(doc));
  if (!git.inRepo) throw new Error('not a git repo — this review is local-only / not shareable. Run `git init` first.');
  const sp = sidecarPath(doc);
  if (!existsSync(sp)) throw new Error('no review file — run init first');
  const files = [doc, sp];
  const sj = summaryFilePath(doc); if (existsSync(sj)) files.push(sj);
  const pj = prereviewFilePath(doc); if (existsSync(pj)) files.push(pj);
  const rel = files.map((f) => { try { return relative(git.root, realpathSync(f)); } catch { return f; } });
  const G = (args) => execFileSync('git', args, { cwd: git.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  G(['add', '--', ...rel]);
  const msg = message || `seal: review ${basename(doc)}`;
  let committed = false;
  try { G(['commit', '-m', msg]); committed = true; } catch { /* nothing to commit */ }
  let pushed = false, pushError = null;
  if (committed && push) { try { G(['push']); pushed = true; } catch (e) { pushError = String(e.message || e).split('\n')[0]; } }
  // explicit share = the reviewer has caught up with the current doc → reset the
  // Change Brief baseline. (Per-comment auto-commit passes resetBaseline=false.)
  if (committed && resetBaseline) { try { writeFileSync(baselinePath(doc), readDoc(doc)); } catch {} }
  return { committed, pushed, pushError, files: rel, message: committed ? msg : null, remote: git.remote };
}
function cmdCommit() {
  const doc = docPath();
  const dashM = (() => { const i = process.argv.indexOf('-m'); return i !== -1 ? process.argv[i + 1] : null; })();
  const r = coreCommit(doc, { message: arg('message') || arg('m') || dashM, push: flag('push'), resetBaseline: true });
  out({ ok: true, action: 'commit', ...r, push_error: r.pushError, note: r.committed ? null : 'nothing to commit (no changes since last commit)' });
}

// Resolve the gh binary. A background `serve` may inherit a thin PATH that omits
// ~/.local/bin or Homebrew, so probe common locations, not just bare `gh`. Cached.
let _ghBin;
function ghBin() {
  if (_ghBin !== undefined) return _ghBin;
  const home = process.env.HOME || '';
  const cands = ['gh', `${home}/.local/bin/gh`, '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'];
  for (const c of cands) {
    try { execFileSync(c, ['--version'], { stdio: ['ignore', 'ignore', 'ignore'] }); _ghBin = c; return c; }
    catch { /* try next */ }
  }
  _ghBin = null; return null;
}
// gh CLI available + authenticated? Cached. Lets us offer "commit & open PR"
// with no MCP server — the local gh login does the GitHub write.
let _ghReady;
function ghReady() {
  if (_ghReady !== undefined) return _ghReady;
  const bin = ghBin();
  if (!bin) { _ghReady = false; return false; }
  try { execFileSync(bin, ['auth', 'status'], { stdio: ['ignore', 'ignore', 'ignore'] }); _ghReady = true; }
  catch { _ghReady = false; }
  return _ghReady;
}

// The 1-based line in `docText` an anchor points at: locate prefix+quote (the prefix
// disambiguates repeated quotes), else the bare quote. null if neither is found.
export function anchorDocLine(docText, anchor = {}) {
  const q = anchor.quote || '';
  if (!q) return null; // no quote = degenerate anchor; a prefix match must not place it on line 1
  const pre = anchor.prefix || '';
  let off = -1;
  if (pre) { const i = docText.indexOf(pre + q); if (i >= 0) off = i + pre.length; }
  if (off < 0) { const i = docText.indexOf(q); if (i < 0 || !q) return null; off = i; }
  return docText.slice(0, off).split('\n').length;
}

// RIGHT-side line numbers that are actually part of the PR diff for `rel`. GitHub only
// accepts a review comment on a line in the diff; a file unchanged on the branch yields
// an empty set (→ every comment falls back to the summary).
export function changedRightLines(G, base, head, rel) {
  let diff = '';
  try { diff = G(['diff', `${base}...${head}`, '--unified=0', '--', rel]); } catch { return new Set(); }
  const set = new Set();
  for (const line of diff.split('\n')) {
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!m) continue;
    const start = +m[1];
    const count = m[2] === undefined ? 1 : +m[2];
    for (let i = 0; i < count; i++) set.add(start + i);
  }
  return set;
}

// Mirror the sidecar's OPEN comments onto a GitHub PR. Comments whose anchor line is in
// the PR diff become inline review comments; the rest collapse into one summary comment.
// Idempotent: inline comments carry a `seal:c=<id>` marker (skipped if already posted) and
// the summary comment carries `seal:pr-comments` (its prior copy is deleted before repost).
// Best-effort + throws nothing the caller cares about — corePR wraps it. Returns counts.
// Body for a mirrored review comment. A suggestion becomes a NATIVE GitHub
// ```suggestion block (author gets one-click "Commit suggestion") — but only when
// native:true (the comment sits inline on the diff line it replaces) and the
// replacement holds no ``` fence (which would break the block). Otherwise it
// degrades to plain `_Suggested:_` text (used for the non-inline summary path).
export function formatReviewComment(c, { native = false } = {}) {
  const who = c.author ? `**${c.author}**: ` : '';
  const thread = (c.thread || []).map((t) => `\n\n↳ **${t.author || '?'}**: ${t.body || ''}`).join('');
  let sug = '';
  if (c.suggestion != null) {
    const s = String(c.suggestion);
    sug = native && !s.includes('```')
      ? `\n\n\`\`\`suggestion\n${s}\n\`\`\``
      : `\n\n_Suggested:_ \`${s.replace(/`/g, '​`')}\``;
  }
  return `${who}${c.body || ''}${sug}${thread}`;
}

function corePostReviewComments(doc, git, { prUrl, head, base }) {
  const GHB = ghBin();
  if (!GHB || !git?.inRepo) return { inline: 0, summary: 0, skipped: 0 };
  const repo = (() => { try { return execFileSync(GHB, ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: git.root, encoding: 'utf8' }).trim(); } catch { return null; } })();
  const n = (prUrl && (prUrl.match(/\/pull\/(\d+)/) || [])[1]) || null;
  if (!repo || !n) return { inline: 0, summary: 0, skipped: 0 };

  const G = (args) => execFileSync('git', args, { cwd: git.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const ghApi = (args, input) => execFileSync(GHB, ['api', ...args], { cwd: git.root, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const ghJSON = (path) => { try { return JSON.parse(ghApi([path, '--paginate']) || '[]'); } catch { return []; } };

  // Skip comments that came FROM GitHub (origin==='github', via `seal pull`) — re-posting
  // them would echo a reviewer's own PR comment back onto the PR.
  const open = loadSidecar(doc).r.comments.filter((c) => (c.status || 'open') === 'open' && c.origin !== 'github');
  if (!open.length) return { inline: 0, summary: 0, skipped: 0 };

  const docText = readDoc(doc);
  const rel = (() => { try { return relative(git.root, realpathSync(doc)); } catch { return basename(doc); } })().split('\\').join('/');
  const commitId = (() => { try { return G(['rev-parse', head]); } catch { return null; } })();
  const diffLines = changedRightLines(G, base, head, rel);

  // Already-posted inline ids (dedupe across re-runs / PR reuse).
  const posted = new Set(ghJSON(`repos/${repo}/pulls/${n}/comments`).filter((c) => /seal:c=/.test(c.body || '')).map((c) => (c.body.match(/seal:c=([^\s>]+)/) || [])[1]));

  const fmt = (c, opts) => formatReviewComment(c, opts);

  let inline = 0, skipped = 0;
  const leftover = [];
  for (const c of open) {
    const line = anchorDocLine(docText, c.anchor || {});
    if (commitId && line && diffLines.has(line)) {
      if (posted.has(c.id)) { skipped++; continue; }
      try {
        ghApi(['--method', 'POST', `repos/${repo}/pulls/${n}/comments`, '--input', '-'],
          JSON.stringify({ body: `<!-- seal:c=${c.id} -->\n${fmt(c, { native: true })}`, commit_id: commitId, path: rel, line, side: 'RIGHT' }));
        inline++;
      } catch { leftover.push({ c, line }); } // e.g. line not resolvable → summary
    } else {
      leftover.push({ c, line });
    }
  }

  // Off-diff comments: one issue comment EACH, carrying a seal:c=<id> marker — so a
  // reviewer can reply to a specific comment and a `seal pull` threads that reply
  // under the right parent (a single bulk summary couldn't be replied-to per item).
  let summary = 0;
  if (leftover.length) {
    const existing = ghJSON(`repos/${repo}/issues/${n}/comments`);
    // retire the old single bulk summary if a prior version posted one
    for (const ic of existing) {
      if (/^<!--\s*seal:pr-comments/m.test(ic.body || '')) { try { ghApi(['--method', 'DELETE', `repos/${repo}/issues/comments/${ic.id}`]); } catch { /* ignore */ } }
    }
    const issuePosted = new Set(existing.map((ic) => (String(ic.body || '').match(/^<!--\s*seal:c=([^\s>]+)/m) || [])[1]).filter(Boolean));
    for (const { c, line } of leftover) {
      if (issuePosted.has(c.id)) { skipped++; continue; }
      const loc = line ? `line ${line}` : 'the document';
      const q = (c.anchor || {}).quote ? ` · on “${c.anchor.quote.slice(0, 80)}${c.anchor.quote.length > 80 ? '…' : ''}”` : '';
      const head = `<!-- seal:c=${c.id} -->\n🦭 **Seal review** · _${loc}_${q}`;
      try { ghApi(['--method', 'POST', `repos/${repo}/issues/${n}/comments`, '--input', '-'], JSON.stringify({ body: `${head}\n\n${fmt(c)}` })); summary++; } catch { /* ignore */ }
    }
  }
  return { inline, summary, skipped };
}

// Commit the review artifacts onto a feature branch, push, and open (or reuse) a
// GitHub PR via `gh` — no MCP needed, the local gh login does the write. Core
// (throws); used by the CLI `pr` command and the serve /api/pr endpoint.
function corePR(doc, { title, body, branch } = {}) {
  const git = gitInfo(dirname(doc));
  if (!git.inRepo) throw new Error('not a git repo — run `git init` first');
  if (!git.remote) throw new Error('no git remote — add one: git remote add origin <url>');
  if (!ghReady()) throw new Error('GitHub CLI not ready — install `gh` and run `gh auth login`');
  const G = (args) => execFileSync('git', args, { cwd: git.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const GHB = ghBin();
  const GH = (args) => execFileSync(GHB, args, { cwd: git.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  // PR base = repo default branch (ask gh, fall back to origin/HEAD, then main)
  let base = null;
  try { base = GH(['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name']); } catch {}
  if (!base) { try { base = G(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, ''); } catch {} }
  base = base || 'main';
  const cur = (() => { try { return G(['rev-parse', '--abbrev-ref', 'HEAD']); } catch { return base; } })();
  // on the base branch (or detached) → cut a feature branch so the PR has a diff
  let head = cur;
  if (cur === base || cur === 'HEAD') {
    head = branch || `seal/review-${basename(doc).replace(/\.md$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-')}`;
    try { G(['rev-parse', '--verify', head]); G(['checkout', head]); }   // exists → switch
    catch { G(['checkout', '-b', head]); }                               // else create
  }
  // stage + commit the review files on this branch (no push — we push the branch)
  const ttl = title || `Seal review: ${basename(doc).replace(/\.md$/i, '')}`;
  const commit = coreCommit(doc, { message: `seal: ${ttl}`, push: false });
  let pushed = false, pushError = null;
  try { G(['push', '-u', 'origin', head]); pushed = true; } catch (e) { pushError = String(e.message || e).split('\n')[0]; }
  // open the PR, or return the existing one for this branch
  let url = null, created = false;
  try { url = GH(['pr', 'view', head, '--json', 'url', '-q', '.url']); } catch {}
  if (!url) {
    url = GH(['pr', 'create', '--base', base, '--head', head, '--title', ttl,
      '--body', body || `Seal review of \`${basename(doc)}\`.`]);
    created = true;
  }
  // Mirror the review comments onto the PR (inline where the diff allows, else a summary).
  // Best-effort: a comment-posting hiccup must never fail an otherwise-open PR.
  let comments = null;
  try { comments = corePostReviewComments(doc, git, { prUrl: url, head, base }); } catch { /* advisory: never fail an open PR over comment mirroring */ }
  return { url, head, base, created, committed: commit.committed, pushed, pushError, remote: git.remote, comments };
}
function cmdPR() {
  const doc = docPath();
  const r = corePR(doc, { title: arg('title'), body: arg('body'), branch: arg('branch') });
  out({ ok: true, action: 'pr', ...r, push_error: r.pushError });
}

// Inbound half of two-way GitHub sync (Phase 2): pull NEW comments from the doc's PR back
// into the sidecar. Skips Seal's OWN posted comments (seal:c= / seal:pr-comments markers) and
// anything already imported (external_ref `gh:<id>`). Each import is anchored to the quoted
// line, names the GitHub author + section in the body, and mentions the doc OWNER — the local
// notify target. (The plugin has no role→person map, so the hosted "tag the section's role
// reviewer" degrades to the owner here; section-reviewer routing is a sealmd.net feature.)
// Drop the quoted block a GitHub "quote reply" prepends, leaving just the new text.
// SAFETY: only strip the LEADING contiguous `>` run, and only when that run quotes
// one of OUR comments (carries a seal:c= / seal:pr-comments marker). A human reply
// that is itself a Markdown blockquote (no marker) is kept verbatim — never drop a
// reviewer's content. (A genuine quote-reply with no new text strips to empty → the
// caller treats it as a no-op and skips it.)
export function stripGithubQuote(s) {
  const raw = String(s || '');
  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length && /^\s*>/.test(lines[i])) i++;
  if (i === 0) return raw.trim();                                    // no leading quote
  if (!/seal:c=|seal:pr-comments/.test(lines.slice(0, i).join('\n'))) return raw.trim(); // human blockquote, not our quote-reply
  while (i < lines.length && !lines[i].trim()) i++;                  // skip the blank gap
  return lines.slice(i).join('\n').trim();
}
// The seal:c=<id> a quote-reply carries names the local comment it replies to.
export function sealCommentRef(s) { const m = String(s || '').match(/seal:c=([^\s>)]+)/); return m ? m[1] : null; }

function corePull(doc, { prUrl } = {}) {
  const git = gitInfo(dirname(doc));
  if (!git.inRepo) throw new Error('not a git repo — run `git init` first');
  const GHB = ghBin();
  if (!GHB || !ghReady()) throw new Error('GitHub CLI not ready — install `gh` and run `gh auth login`');
  const repo = (() => { try { return execFileSync(GHB, ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: git.root, encoding: 'utf8' }).trim(); } catch { return null; } })();
  let url = prUrl;
  if (!url) { try { url = execFileSync(GHB, ['pr', 'view', '--json', 'url', '-q', '.url'], { cwd: git.root, encoding: 'utf8' }).trim(); } catch { /* no PR for branch */ } }
  const n = (url && (url.match(/\/pull\/(\d+)/) || [])[1]) || null;
  if (!repo || !n) throw new Error('no PR found for this branch — open one with `seal pr` first (or pass --pr <url>)');

  const ghApi = (args) => execFileSync(GHB, ['api', ...args], { cwd: git.root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const ghJSON = (p) => { try { return JSON.parse(ghApi([p, '--paginate']) || '[]'); } catch { return []; } };

  const { r } = loadSidecar(doc);
  const owner = r.document.owner || null;
  const roles = readSummaryRoles(doc);   // role → relevant_sections, for section→role routing
  const people = readPeople(doc);         // name → { handle, email, role? }, for role→person email
  const rel = (() => { try { return relative(git.root, realpathSync(doc)); } catch { return basename(doc); } })().split('\\').join('/');
  // A PR comment's line indexes the doc AT THE PR HEAD COMMIT, which can differ from the working
  // tree. Read the head version of the file for the quote/section the reviewer actually saw, then
  // anchor that quote into the CURRENT doc (coreComment) — if it still exists it anchors, else it
  // degrades to doc-level. Fall back to the working tree if the head blob can't be read.
  const G = (args) => execFileSync('git', args, { cwd: git.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let docLines;
  try {
    const headSha = execFileSync(GHB, ['pr', 'view', n, '--json', 'headRefOid', '-q', '.headRefOid'], { cwd: git.root, encoding: 'utf8' }).trim();
    docLines = G(['show', `${headSha}:${rel}`]).split('\n');
  } catch { docLines = readDoc(doc).split('\n'); }
  // Dedup across roots AND thread replies; ext→root-id lets a GitHub reply thread under its parent.
  const have = new Set();
  const extToId = new Map();
  for (const c of r.comments) {
    if (c.external_ref) { have.add(c.external_ref); extToId.set(c.external_ref, c.id); }
    for (const t of (c.thread || [])) if (t.external_ref) have.add(t.external_ref);
  }
  // OUR posts carry the marker at the START of a line. A reviewer's "quote reply"
  // pastes our comment too, but quoted (lines prefixed with `> `) — so match the
  // marker only when it's NOT inside a quote, else we'd skip the human's reply.
  const isOurs = (b) => /^<!--\s*seal:(c=|pr-comments)/m.test(b || '');
  const stripQuote = stripGithubQuote;
  const sealParentOf = sealCommentRef;
  // Nearest heading at or above a 1-based line — used to name the section in the imported body.
  const sectionFor = (ln) => {
    for (let i = Math.min(ln, docLines.length) - 1; i >= 0; i--) {
      const m = (docLines[i] || '').match(/^#{1,6}\s+(.+?)\s*#*$/);
      if (m) return m[1].trim();
    }
    return null;
  };

  let imported = 0, skipped = 0;
  const add = (ghId, login, rawText, ln, inReplyTo) => {
    const ext = `gh:${ghId}`;
    if (have.has(ext)) { skipped++; return; }
    const text = stripQuote(rawText);   // just the reply, not the quoted comment
    if (!text) { skipped++; return; }   // pure quote, nothing new
    // Thread under a parent: a GitHub review reply (in_reply_to) we already mirrored,
    // OR a quote-reply whose quoted text carries our seal:c=<localId> marker.
    const markerId = sealParentOf(rawText);
    const parentId = (inReplyTo ? extToId.get(`gh:${inReplyTo}`) : null)
      || (markerId && r.comments.some((c) => c.id === markerId) ? markerId : null);
    if (parentId) {
      coreReply(doc, { id: parentId, author: login, body: `**@${login}** replied on the GitHub PR:\n\n${text}`, externalRef: ext });
      have.add(ext); imported++;
      return;
    }
    const lt = ln ? String(docLines[ln - 1] || '').trim() : '';
    const sec = ln ? sectionFor(ln) : null;
    // Route to the section's reviewer: section → role (from the summaries) → a person with that
    // role (mentioned by email). Fall back to the doc owner. Name both role + section in the body.
    const role = roleForSection(roles, sec);
    const person = personForRole(people, role);
    const mentionTarget = person ? person.name : (owner || null);
    const forWhom = role ? ` — for the **${role}** reviewer` : '';
    const body = `**@${login}** on the GitHub PR${forWhom}${sec ? ` (§ ${sec})` : ''}:\n\n${text}`;
    const opts = { author: login, body, mention: mentionTarget ? [mentionTarget] : [], externalRef: ext, origin: 'github' };
    // makeAnchor throws if the line isn't found verbatim or is ambiguous in the (possibly
    // changed) doc — degrade to a doc-level comment rather than failing the whole pull.
    let cm;
    try { ({ cm } = coreComment(doc, { ...opts, anchor: lt || undefined })); }
    catch { ({ cm } = coreComment(doc, { ...opts, anchor: undefined })); }
    extToId.set(ext, cm.id); have.add(ext); imported++;
  };

  // Inline review comments (anchored to a line of OUR doc); then general PR comments (doc-level).
  // Roots before replies so a reply's parent is already in extToId.
  // Skip our own posts, bot noise (Vercel/CI deploy comments, etc.), and — for
  // review comments — anything not anchored to OUR doc. Keeps the import to the
  // human review of this document.
  const human = (c) => !isOurs(c.body) && (c.user?.type || 'User') !== 'Bot';
  const review = ghJSON(`repos/${repo}/pulls/${n}/comments`).filter((c) => human(c) && (!c.path || c.path.split('\\').join('/') === rel));
  const issue = ghJSON(`repos/${repo}/issues/${n}/comments`).filter(human);
  // Every external_ref still present on the PR — anything we imported but that's now absent was
  // deleted on GitHub.
  const present = new Set([...review, ...issue].map((c) => `gh:${c.id}`));
  for (const c of review.filter((c) => c.in_reply_to_id == null)) add(c.id, c.user?.login || 'unknown', c.body || '', c.line ?? c.original_line ?? null, null);
  for (const c of review.filter((c) => c.in_reply_to_id != null)) add(c.id, c.user?.login || 'unknown', c.body || '', c.line ?? c.original_line ?? null, c.in_reply_to_id);
  for (const c of issue) add(c.id, c.user?.login || 'unknown', c.body || '', null, null);

  // Archive (resolve) previously-imported ROOT comments deleted on GitHub. Never hard-delete —
  // matches Seal's never-delete rule. ponytail: thread-reply deletes + body edits don't sync in
  // the plugin's pull model (hosted gets both via webhooks); a stale body is the known trade-off.
  let resolved = 0;
  const { r: r2 } = loadSidecar(doc);
  for (const c of r2.comments) {
    if (c.origin === 'github' && c.external_ref && !present.has(c.external_ref) && (c.status || 'open') === 'open') {
      coreSetStatus(doc, { id: c.id, status: 'resolved' }); resolved++;
    }
  }
  const { r: r3 } = loadSidecar(doc); // reload after any resolves for render
  return { url, repo, pr: Number(n), imported, skipped, resolved, r: r3 };
}
function cmdPull() {
  const doc = docPath();
  const r = corePull(doc, { prUrl: arg('pr') });
  const html = regen(doc, r.r); maybeOpen(html);
  out({ ok: true, action: 'pull', url: r.url, pr: r.pr, imported: r.imported, skipped: r.skipped, resolved: r.resolved, html });
}

// Role summaries the live page requested but that don't exist yet. The agent
// drains this (generate each + `seal summary`) — works even if it missed the
// live SEAL_EVENT (e.g. wasn't watching the background task at that instant).
function cmdPending() {
  const doc = docPath();
  const rp = requestsPath(doc);
  const roles = readSummaryRoles(doc);
  const preRoles = readPrereviewRoles(doc);
  const pending = []; const seen = new Set();
  const pendingPre = [];
  // Pre-review lines are aggregated (not first-seen-wins) so a later regenerate line for a
  // role that also has an earlier plain request still carries its regenerate flag.
  const preReq = new Map(); // role(lower) -> { role, regenerate }
  if (existsSync(rp)) {
    for (const line of readFileSync(rp, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let q; try { q = JSON.parse(line); } catch { continue; }
      const role = (q.role || '').trim(); if (!role) continue;
      const k = role.toLowerCase();
      // pre-review requests carry kind:'prereview'; plain lines stay summary
      // requests, so the existing `pending` shape is untouched.
      if (q.kind === 'prereview') {
        const prev = preReq.get(k);
        preReq.set(k, { role: prev ? prev.role : role, regenerate: (prev && prev.regenerate) || !!q.regenerate });
        continue;
      }
      if (seen.has(k)) continue; seen.add(k);
      if (!findRole(roles, role)) pending.push(role);     // not yet generated (fuzzy)
    }
    // A pre-review role is pending when it has no findings yet, OR a regenerate was asked
    // and the stored findings are still stale (source_hash != the live doc) — so a missed
    // live prereview_request event can't strand a regenerate. Once the agent regenerates
    // (findings re-pinned to the live hash), the role drops out, so a persisted
    // regenerate line never keeps the role perpetually pending.
    const live = liveHash(doc);
    for (const { role, regenerate } of preReq.values()) {
      const existing = findRole(preRoles, role);
      if (!existing || (regenerate && existing.source_hash !== live)) pendingPre.push(role);
    }
  }
  out({ ok: true, action: 'pending', pending, pending_prereviews: pendingPre, doc });
}

// Write/replace a role-tailored summary into <doc>.seal.summary.json. The AI
// console calls this in response to a `summary_request` event (or proactively).
// Reads the summary body from --file <json>, --json '<inline>', or stdin.
function cmdSummary() {
  const doc = docPath();
  const role = arg('role'); if (!role) die('--role "<label>" is required');
  let raw = arg('json');
  if (!raw && arg('file')) raw = readFileSync(arg('file'), 'utf8');
  if (!raw && !process.stdin.isTTY) { try { raw = readFileSync(0, 'utf8'); } catch {} }
  if (!raw) die('provide the summary as --file <json>, --json "<...>", or on stdin');
  let body; try { body = JSON.parse(raw); } catch (e) { die(`summary JSON invalid: ${e.message}`); }
  const roleObj = {
    role, lead: body.lead || body.role_lead || '',
    key_decisions: body.key_decisions || [],
    relevant_sections: body.relevant_sections || body.sections || [],
    needs_attention: body.needs_attention || body.needs_your_judgment || [],
    source_hash: liveHash(doc),   // the doc version this summary was written for (drift detection)
  };
  const sp = upsertSummaryRole(doc, roleObj);
  // re-render so the static page reflects the new role too
  let html = null; try { const { r } = loadSidecar(doc); html = regen(doc, r); } catch {}
  out({ ok: true, action: 'summary', role, file: sp, html });
}

// Write/replace AI pre-review findings for a role into <doc>.seal.prereview.json.
// The agent calls this in response to a `prereview_request` event (or proactively).
// Validation is fail-loud: unknown severity or a missing title aborts; findings
// are capped at PREREVIEW_MAX; a src that names no real block is dropped so the
// panel never renders a broken jump target.
const PREREVIEW_SEVERITIES = ['blocker', 'warn', 'note'];
const PREREVIEW_MAX = 12;
function shapePrereviewFindings(body, doc) {
  const list = Array.isArray(body) ? body : Array.isArray(body && body.findings) ? body.findings : null;
  if (!list) throw new Error('pre-review JSON must be {"findings":[{severity,title,detail,src?}]}');
  const ids = new Set(markdownBlocks(readDoc(doc)).map((b) => b.blk));
  const out = [];
  for (const f of list) {
    if (!f || typeof f !== 'object') throw new Error('each finding must be an object {severity,title,detail,src?}');
    const severity = String(f.severity || '').trim().toLowerCase();
    if (!PREREVIEW_SEVERITIES.includes(severity)) throw new Error(`finding severity must be one of ${PREREVIEW_SEVERITIES.join('/')} — got "${f.severity}"`);
    const title = String(f.title || '').trim();
    if (!title) throw new Error('each finding needs a non-empty title');
    const finding = { severity, title, detail: String(f.detail || '').trim() };
    const src = String(f.src || '').trim();
    if (src && ids.has(src)) finding.src = src;
    out.push(finding);
  }
  return out.slice(0, PREREVIEW_MAX);
}
function cmdPrereview() {
  const doc = docPath();
  const role = arg('role'); if (!role) die('--role "<label>" is required');
  let raw = arg('json');
  if (!raw && arg('file')) raw = readFileSync(arg('file'), 'utf8');
  if (!raw && !process.stdin.isTTY) { try { raw = readFileSync(0, 'utf8'); } catch {} }
  if (!raw) die('provide the findings as --file <json>, --json "<...>", or on stdin');
  let body; try { body = JSON.parse(raw); } catch (e) { die(`pre-review JSON invalid: ${e.message}`); }
  let findings; try { findings = shapePrereviewFindings(body, doc); } catch (e) { die(String(e.message || e)); }
  const roleObj = { role, findings, source_hash: liveHash(doc) };
  const pp = upsertPrereviewRole(doc, roleObj);
  let html = null; try { const { r } = loadSidecar(doc); html = regen(doc, r); } catch {}
  out({ ok: true, action: 'prereview', role, findings: findings.length, file: pp, html });
}

// ---- serve: loopback live review (the page writes the sidecar) -------------
// Binds to 127.0.0.1 ONLY (never a public interface). The page POSTs each
// comment/suggestion/decision; the same fail-loud cores append to the .seal.md.
// Every mutation is also emitted as a one-line EVENT to stdout — so when the AI
// console (Claude Code) launches `serve` as a background task, it is notified of
// each human action and can act, with no polling. Optional --notify-cmd runs an
// external command per event (e.g. a `claude -p` headless triage).
function emitEvent(ev) {
  process.stdout.write('SEAL_EVENT ' + JSON.stringify(ev) + '\n');
  const nc = arg('notify-cmd');
  if (nc) { try { spawn(nc, { shell: true, stdio: 'ignore', env: { ...process.env, SEAL_EVENT: JSON.stringify(ev) } }).unref(); } catch {} }
}
export function readBody(req) {
  return new Promise((resolve) => {
    let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
    req.on('close', () => resolve({})); // destroy() (over-cap) never fires 'end' — first resolve wins
    req.on('error', () => resolve({}));
  });
}
// ---- serve: doc-relative media assets ---------------------------------------
// The live page renders doc-relative images (![x](assets/foo.png)); the browser
// then requests them from the loopback server, which previously only knew / and
// /api/* → 404. Serve them, but hardened like the rest of serve:
//   - the resolved file must realpath back INSIDE the doc's own directory
//     (blocks ../ traversal AND symlink escapes — same posture as serve-security),
//   - media MIME types only (png/jpg/jpeg/gif/svg/webp/avif); everything else 404s,
//   - seal's own sidecar/secret/derived files are never served, even if a name
//     were crafted to match.
const ASSET_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif',
};
function serveDocAsset(doc, pathname, res) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return false; }   // malformed %-escape → 404
  if (rel.includes('\0')) return false;
  const ext = extname(rel).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(ASSET_TYPES, ext)) return false;   // media whitelist only
  let base, target;
  try {
    base = realpathSync(dirname(doc));
    target = realpathSync(resolve(base, '.' + (rel.startsWith('/') ? rel : '/' + rel)));
  } catch { return false; }                                              // missing file → 404
  if (!target.startsWith(base + sep)) return false;                     // escaped the doc dir → 404
  // A symlink can rename the real file: re-check the RESOLVED extension too, and
  // never serve seal-generated artifacts regardless of how they're addressed.
  if (extname(target).toLowerCase() !== ext) return false;
  if (/\.seal\.|\.review\.html$|\.review-bundle\.zip$/i.test(basename(target))) return false;
  let data;
  try { data = readFileSync(target); } catch { return false; }
  res.writeHead(200, { 'content-type': ASSET_TYPES[ext], 'content-length': data.length, 'x-content-type-options': 'nosniff' });
  res.end(data);
  return true;
}
function cmdServe() {
  const doc = docPath();
  const r0 = loadSidecar(doc).r; // validate up front (fail loud before binding)
  let port = parseInt(arg('port') || '4317', 10);
  // notifications: peers (@mentions) + owner via Slack/Teams/email, optionally batched.
  const ncfg = buildNotifyCfg(doc);
  const reviewUrl = `http://127.0.0.1:${port}/`;
  const ownerPerson = r0.document.owner ? resolvePerson(readPeople(doc), r0.document.owner) : null;
  async function sendBatch(evs) {
    if (!evs.length) return;
    const text = evs.length === 1 ? formatEvent(evs[0], reviewUrl)
      : `📋 ${evs.length} review updates on *${r0.document.title}*\n` + evs.map((e) => '• ' + formatEvent(e, '').split('\n')[0]).join('\n') + `\n${reviewUrl}`;
    const emails = new Set(); if (ncfg.email.to) emails.add(ncfg.email.to);
    if (ownerPerson && ownerPerson.email) emails.add(ownerPerson.email);
    for (const e of evs) { for (const m of e.mentions || []) if (m.email) emails.add(m.email); for (const x of e.extraEmails || []) emails.add(x); }
    const jobs = [];
    if (ncfg.slack) jobs.push(sendSlack(ncfg.slack, text));
    if (ncfg.teams) jobs.push(sendTeams(ncfg.teams, text));
    if (ncfg.email.resendKey) for (const to of emails) jobs.push(sendEmail({ ...ncfg.email, to }, `Seal review · ${r0.document.title}`, text));
    try { await Promise.all(jobs); } catch {}
  }
  const digest = makeDigest(ncfg, sendBatch);
  const notify = (ev) => { if (notifyEnabled(ncfg)) digest.add({ ...ev, docTitle: r0.document.title }); };
  AUTO_COMMIT = flag('auto-commit');
  // best-effort commit+push after a mutation when auto-commit is on
  const autoCommitFire = () => {
    if (!AUTO_COMMIT) return;
    try { const r = coreCommit(doc, { push: true }); if (r.committed) emitEvent({ type: 'committed', pushed: r.pushed, doc }); } catch {}
  };
  const J = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  // SECURITY: the loopback bind is NOT an auth boundary — any web page the reviewer
  // has open can POST to 127.0.0.1, and DNS-rebinding defeats the bind. So: reject a
  // foreign Host (rebind), reject a cross-site Origin/Sec-Fetch (CSRF), and require a
  // per-session token (minted here, injected into the page) on every mutation. The
  // token is unguessable and same-origin-policy keeps a hostile page from reading it.
  const SESSION_TOKEN = randomBytes(18).toString('base64url');
  // Browser-connect: single pending handshake (nonce + expiry). Minted by
  // /api/connect/start, consumed once by the cross-origin /api/connect POST.
  let pendingConnect = null;
  // Presence: the page polls /api/state every ~10s, so a recent poll means a browser
  // is open. Used to gate doc auto-pull + the brief-refresh loop to "only when viewed".
  let lastClientPollMs = 0;
  const pageOpen = () => lastClientPollMs > 0 && (Date.now() - lastClientPollMs) < 20000;
  const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  const hostOk = (req) => LOOPBACK.has((req.headers.host || '').replace(/:\d+$/, ''));
  const originOk = (req) => { const o = req.headers.origin; if (!o) return true; try { return LOOPBACK.has(new URL(o).hostname); } catch { return false; } };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const sfs = req.headers['sec-fetch-site'];
      if (!hostOk(req)) return J(res, 403, { ok: false, error: 'forbidden host' });
      // /api/connect is the ONE deliberately cross-origin route: the sealmd.net tokens
      // page POSTs the freshly-minted token straight to this loopback server. It runs
      // before the same-origin gates; its auth is the unguessable single-use nonce from
      // /api/connect/start (10-min expiry), and the Origin must be exactly the hosted base.
      if (url.pathname === '/api/connect' && (req.method === 'OPTIONS' || req.method === 'POST')) {
        const allowed = new URL(process.env.SEAL_API_BASE || 'https://www.sealmd.net').origin;
        const cors = { 'access-control-allow-origin': allowed, vary: 'Origin' };
        const Jc = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', ...cors }); res.end(JSON.stringify(obj)); };
        if (req.method === 'OPTIONS') {
          // access-control-allow-private-network: Chrome's Private Network Access
          // preflight for public→loopback requests.
          res.writeHead(204, { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-allow-private-network': 'true', 'access-control-max-age': '600' });
          return res.end();
        }
        if ((req.headers.origin || '') !== allowed) return Jc(403, { ok: false, error: 'origin not allowed' });
        const b = await readBody(req);
        const pend = pendingConnect; pendingConnect = null; // single-use: any attempt burns it
        if (!pend || String(b.state || '') !== pend.nonce || Date.now() > pend.exp) {
          return Jc(403, { ok: false, error: 'connect request expired or unknown — reopen the Share dialog and click Connect again' });
        }
        const tok = String(b.token || '').trim();
        if (!/^[\x21-\x7e]{20,300}$/.test(tok)) return Jc(400, { ok: false, error: 'that does not look like a token' });
        storeToken(tok);
        emitEvent({ type: 'connected', doc, hint: 'sealmd.net account connected — hosted share links now work without SEAL_API_TOKEN' });
        return Jc(200, { ok: true });
      }
      // `same-site` is allowed: the gallery hub 302s from its port to this one, and
      // ports don't count toward "site" — so hub→doc navigation arrives as same-site.
      // Only another loopback-served page can produce it (a hostile INTERNET page is
      // always cross-site), and mutations still require the session token.
      if (!originOk(req) || (sfs && sfs !== 'same-origin' && sfs !== 'same-site' && sfs !== 'none')) return J(res, 403, { ok: false, error: 'cross-site request blocked' });
      // /api/closing is exempt from the token gate: it's fired via sendBeacon (which
      // cannot set headers), mutates nothing, and only emits a "browser closed" hint.
      if (req.method !== 'GET' && url.pathname !== '/api/closing' && req.headers['x-seal-token'] !== SESSION_TOKEN) return J(res, 403, { ok: false, error: 'missing or invalid session token' });
      if (req.method === 'GET' && url.pathname === '/') {
        const { r } = loadSidecar(doc);
        const html = buildPage(doc, r, { mode: 'serve', token: SESSION_TOKEN });
        // gzip when the client advertises it — the page is ~170KB of inline HTML/CSS/JS
        // that compresses ~3.5x, the single biggest loadspeed win for the live path.
        if (/\bgzip\b/i.test(req.headers['accept-encoding'] || '')) {
          const gz = gzipSync(html);
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', vary: 'Accept-Encoding' });
          res.end(gz); return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', vary: 'Accept-Encoding' }); res.end(html); return;
      }
      // presence probe (does NOT count as a view — only the page's /api/state does)
      if (req.method === 'GET' && url.pathname === '/api/presence') {
        return J(res, 200, { ok: true, open: pageOpen(), since_ms: lastClientPollMs ? Date.now() - lastClientPollMs : null });
      }
      // raw markdown for the in-page doc editor (loopback + same-site gated like every route)
      if (req.method === 'GET' && url.pathname === '/api/rawdoc') {
        return J(res, 200, { ok: true, markdown: readDoc(doc), hash: liveHash(doc) });
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        lastClientPollMs = Date.now();   // the page is polling → it's open
        const { r } = loadSidecar(doc);
        // summary_sig changes when a role brief OR a pre-review is (re)generated,
        // so the page reloads to show it even though the DOC hash is unchanged.
        const sumSig = (() => {
          const readOr = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
          const s = readOr(summaryFilePath(doc)), p = readOr(prereviewFilePath(doc));
          return (s || p) ? contentHash(s + '\n--\n' + p) : '';
        })();
        return J(res, 200, { ok: true, comments: r.comments.length, auto_commit: AUTO_COMMIT, hash: liveHash(doc), summary_sig: sumSig });
      }
      // commit + push the review from the page
      if (req.method === 'POST' && url.pathname === '/api/commit') {
        const b = await readBody(req);
        const r = coreCommit(doc, { message: b.message, push: b.push !== false, resetBaseline: true });
        emitEvent({ type: 'committed', committed: r.committed, pushed: r.pushed, doc });
        return J(res, 200, { ok: true, ...r, push_error: r.pushError });
      }
      // commit the review onto a branch + open a GitHub PR via `gh` (no MCP)
      if (req.method === 'POST' && url.pathname === '/api/pr') {
        const b = await readBody(req);
        try {
          const pr = corePR(doc, { title: b.title, body: b.body, branch: b.branch });
          emitEvent({ type: 'pr_opened', url: pr.url, head: pr.head, base: pr.base, created: pr.created, doc });
          return J(res, 200, { ok: true, ...pr, push_error: pr.pushError });
        } catch (e) { return J(res, 200, { ok: false, error: String(e.message || e) }); }
      }
      // generate a role summary in-place via the local `claude` CLI (no console round-trip)
      if (req.method === 'POST' && url.pathname === '/api/role') {
        const b = await readBody(req);
        const role = String(b.role || '').trim().slice(0, 64);
        if (!role) return J(res, 200, { ok: false, error: 'role required' });
        try {
          const roleObj = await generateRoleSummary(doc, role);
          upsertSummaryRole(doc, roleObj);
          try { const { r } = loadSidecar(doc); regen(doc, r); } catch {}
          emitEvent({ type: 'summary_written', role, doc });
          return J(res, 200, { ok: true, role });
        } catch (e) { return J(res, 200, { ok: false, error: String(e.message || e) }); }
      }
      // one-click hosted read-only link (same consent + token gates as `seal share`;
      // the dialog shows the consent notice on the first call, then confirms)
      if (req.method === 'POST' && url.pathname === '/api/share') {
        const b = await readBody(req);
        try {
          const r = await coreShare(doc, { confirm: !!b.confirm });
          if (r.url) emitEvent({ type: 'shared', url: r.url, doc });
          return J(res, 200, r);
        } catch (e) { return J(res, 200, { ok: false, error: String(e.message || e), code: e.code }); }
      }
      // browser-connect: mint the single-use nonce and hand back the hosted connect URL
      if (req.method === 'POST' && url.pathname === '/api/connect/start') {
        pendingConnect = { nonce: randomBytes(24).toString('base64url'), exp: Date.now() + 10 * 60 * 1000 };
        const base = (process.env.SEAL_API_BASE || 'https://www.sealmd.net').replace(/\/$/, '');
        // req.headers.host is loopback-validated above — it's the callback the hosted page POSTs to
        return J(res, 200, { ok: true, url: base + '/settings/tokens?connect=' + encodeURIComponent(req.headers.host) + '&state=' + pendingConnect.nonce });
      }
      // paste fallback (same-origin, session-token gated like every mutation)
      if (req.method === 'POST' && url.pathname === '/api/connect/token') {
        const b = await readBody(req);
        const tok = String(b.token || '').trim();
        if (!/^[\x21-\x7e]{20,300}$/.test(tok)) return J(res, 200, { ok: false, error: 'that does not look like a token — copy the whole seal_sk_… value' });
        storeToken(tok);
        return J(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/connect/status') {
        return J(res, 200, { ok: true, connected: !!(process.env.SEAL_API_TOKEN || storedToken()) });
      }
      // toggle auto-commit (commit+push after each comment/suggestion)
      if (req.method === 'POST' && url.pathname === '/api/autocommit') {
        const b = await readBody(req);
        AUTO_COMMIT = !!b.on;
        return J(res, 200, { ok: true, auto_commit: AUTO_COMMIT });
      }
      // browser is closing — tell the AI console the commit/share status
      if (req.method === 'POST' && url.pathname === '/api/closing') {
        const git = gitInfo(dirname(doc));
        const uncommitted = gitDirty(doc, git);
        let hint;
        if (!git.remote) hint = 'review browser closed. No git remote — the review is saved on disk (local-only). To share it, connect a repo and run `seal commit --push`.';
        else if (uncommitted) hint = `the reviewer left with UNCOMMITTED changes — run: seal commit ${doc} --push`;
        else hint = 'review browser closed; everything is committed & pushed.';
        emitEvent({ type: 'browser_closed', uncommitted, has_remote: !!git.remote, doc, hint });
        return J(res, 200, { ok: true, uncommitted, has_remote: !!git.remote });
      }
      // export a portable, self-contained static review file to share (the
      // loopback URL only works on this machine; the HTML file does not).
      // reveal the exported review file in the OS file manager (Finder/Explorer).
      // Path is recomputed server-side — never taken from the client.
      if (req.method === 'POST' && url.pathname === '/api/reveal') {
        const outFile = htmlPath(doc);
        if (!existsSync(outFile)) return J(res, 404, { ok: false, error: 'file not exported yet' });
        try { revealInFileManager(outFile); return J(res, 200, { ok: true, file: outFile }); }
        catch (e) { return J(res, 500, { ok: false, error: String(e.message || e) }); }
      }
      // reveal the SOURCE doc.md in the OS file manager — what the filename chip clicks
      // when the repo isn't on GitHub. Path recomputed server-side.
      if (req.method === 'POST' && url.pathname === '/api/reveal-doc') {
        if (!existsSync(doc)) return J(res, 404, { ok: false, error: 'doc not found' });
        try { revealInFileManager(doc); return J(res, 200, { ok: true, file: doc }); }
        catch (e) { return J(res, 500, { ok: false, error: String(e.message || e) }); }
      }
      // bundle all shareable files (review.html + sidecar + source .md + summaries)
      // into ONE zip for the user to attach. Falls back to the folder path if the
      // `zip` tool isn't present. Paths recomputed server-side.
      if (req.method === 'POST' && url.pathname === '/api/bundle') {
        const bnd = makeBundle(doc);
        if (bnd.zip) emitEvent({ type: 'bundle_ready', zip: bnd.zip, files: bnd.names, doc });
        return J(res, 200, { ok: true, zip: bnd.zip, dir: bnd.dir, files: bnd.names });
      }
      // download the bundle straight from the browser: build fresh, stream as a
      // zip attachment so the browser saves it (no folder reveal needed).
      if (req.method === 'GET' && url.pathname === '/api/bundle.zip') {
        const bnd = makeBundle(doc);
        if (!bnd.zip) return J(res, 501, { ok: false, error: 'the `zip` tool is not available on this machine' });
        const data = readFileSync(bnd.zip);
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${basename(bnd.zip)}"`,
          'content-length': data.length,
        });
        res.end(data); return;
      }
      // actually SEND the review by email via Resend (SEAL_RESEND_KEY), with the
      // bundle attached. Returns { sent:false, reason } when not configured so the
      // page can fall back to opening a local mail draft.
      if (req.method === 'POST' && url.pathname === '/api/send-email') {
        const b = await readBody(req);
        const ncfg = buildNotifyCfg(doc);
        const to = (Array.isArray(b.to) ? b.to : String(b.to || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
        if (!ncfg.email.resendKey) return J(res, 200, { ok: true, sent: false, reason: 'no-resend-key' });
        if (!to.length) return J(res, 200, { ok: true, sent: false, reason: 'no-recipients' });
        const bnd = makeBundle(doc);
        const attachments = bnd.zip
          ? [{ filename: basename(bnd.zip), content: readFileSync(bnd.zip).toString('base64') }] : [];
        const r = await sendEmailRich(ncfg.email, { to, subject: b.subject || 'Seal review', text: b.body || '', attachments });
        if (r.ok) { emitEvent({ type: 'email_sent', to, doc, attached: attachments.length > 0 }); return J(res, 200, { ok: true, sent: true, to, attached: attachments.length > 0 }); }
        return J(res, 200, { ok: true, sent: false, reason: r.error || 'send-failed' });
      }
      // reveal an arbitrary review artifact (zip / folder) — POST { what:'zip'|'dir' }
      if (req.method === 'POST' && url.pathname === '/api/reveal-bundle') {
        const b = await readBody(req);
        const dir = dirname(realpathSync(doc));
        const base = basename(doc).replace(/\.md$/i, '');
        const target = b.what === 'zip' ? `${dir}/${base}.review-bundle.zip` : dir;
        if (!existsSync(target)) return J(res, 404, { ok: false, error: 'not found — bundle first' });
        try { revealInFileManager(target); return J(res, 200, { ok: true, file: target }); }
        catch (e) { return J(res, 500, { ok: false, error: String(e.message || e) }); }
      }
      // role-tailored summary: poll for a role (exact or nearest) — generated on demand
      if (req.method === 'GET' && url.pathname === '/api/summary') {
        const roles = readSummaryRoles(doc);
        const want = url.searchParams.get('role') || '';
        const hit = findRole(roles, want);
        return J(res, 200, hit ? { ok: true, status: 'ready', role: hit.role, summary: hit }
          : { ok: true, status: 'none', role: want, available: roles.map((r) => r.role) });
      }
      // AI pre-review: poll for a role's stored findings
      if (req.method === 'GET' && url.pathname === '/api/prereview') {
        const roles = readPrereviewRoles(doc);
        const want = url.searchParams.get('role') || '';
        const hit = findRole(roles, want);
        return J(res, 200, hit ? { ok: true, status: 'ready', role: hit.role, findings: hit.findings, source_hash: hit.source_hash }
          : { ok: true, status: 'none', role: want, available: roles.map((r) => r.role) });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        // ponytail: no sidecar lock — every core* mutator is synchronous (load→mutate→
        // writeSidecar with no await between), so the event loop serializes concurrent
        // POSTs and writeSidecar's tmp+rename is atomic. Keep mutators sync; if one ever
        // gains an await mid-mutation, add a per-doc lock or it races (lost update).
        let result;
        if (url.pathname === '/api/comment') {
          const { cm } = coreComment(doc, { author: body.author, body: body.body, anchor: body.anchor, suggestion: body.suggestion, mention: body.mention });
          result = { ok: true, id: cm.id, anchored: !!cm.anchor, suggestion: cm.suggestion != null, mentions: cm.mentions || [] };
          const ev = { type: cm.suggestion != null ? 'suggestion' : 'comment', id: cm.id, author: cm.author, anchor: cm.anchor ? cm.anchor.quote : null, body: cm.body, suggestion: cm.suggestion ?? null, mentions: cm.mentions || [], extraEmails: body.email ? String(body.email).split(',').map((s) => s.trim()).filter(Boolean) : [], doc };
          emitEvent(ev); notify(ev); autoCommitFire();
        } else if (url.pathname === '/api/reply') {
          const { cm } = coreReply(doc, body); result = { ok: true, id: cm.id };
          const ev = { type: 'reply', id: cm.id, author: body.author, body: body.body, doc };
          emitEvent(ev); notify(ev); autoCommitFire();
        } else if (url.pathname === '/api/resolve' || url.pathname === '/api/dismiss') {
          const { cm } = coreSetStatus(doc, { id: body.id, status: 'resolved' }); result = { ok: true, id: cm.id };
          emitEvent({ type: 'dismiss', id: cm.id, doc }); autoCommitFire();
        } else if (url.pathname === '/api/reopen') {
          const { cm } = coreSetStatus(doc, { id: body.id, status: 'open' }); result = { ok: true, id: cm.id };
          emitEvent({ type: 'reopen', id: cm.id, doc }); autoCommitFire();
        } else if (url.pathname === '/api/address') {
          const { cm } = coreSetStatus(doc, { id: body.id, status: 'addressed' }); result = { ok: true, id: cm.id };
          emitEvent({ type: 'address', id: cm.id, doc, hint: 'agent marked a comment addressed — awaiting human confirmation' }); autoCommitFire();
        } else if (url.pathname === '/api/seen') {
          const s = coreSeen(doc, { viewer: body.viewer });
          result = { ok: true, viewer: s.viewer, blocks: s.blocks };
          emitEvent({ type: 'seen', viewer: s.viewer, doc }); autoCommitFire();
        } else if (url.pathname === '/api/accept') {
          const { cm } = coreAccept(doc, { id: body.id });
          result = { ok: true, id: cm.id, content_hash: liveHash(doc) };
          emitEvent({ type: 'accept', id: cm.id, doc, hint: 'a suggestion was applied to the doc — content hash changed' }); autoCommitFire();
        } else if (url.pathname === '/api/doc') {
          const { content_hash } = coreSaveDoc(doc, { markdown: body.markdown });
          result = { ok: true, content_hash };
          // defer_commit: autosave-while-typing writes the file but skips the
          // per-save commit/push (the editor fires one commit on exit instead).
          emitEvent({ type: 'doc_edited', doc, content_hash, hint: 'owner edited the document' });
          if (!body.defer_commit) autoCommitFire();
        } else if (url.pathname === '/api/summary') {
          // request a role-tailored summary; if not present, ask the AI console (event) to generate it
          const roles = readSummaryRoles(doc);
          const want = (body.role || '').trim();
          const hit = findRole(roles, want);
          // regenerate: doc drifted, so re-ask the agent to rewrite an EXISTING role's brief
          if (hit && body.regenerate) {
            try { appendFileSync(requestsPath(doc), JSON.stringify({ role: hit.role, at: nowISO(), regenerate: true }) + '\n'); } catch {}
            emitEvent({ type: 'summary_request', role: hit.role, doc, regenerate: true, hint: `ACTION: the doc changed — regenerate the "${hit.role}" brief and run: seal summary --in ${doc} --role "${hit.role}" --file <json>` });
            return J(res, 200, { ok: true, status: 'generating', role: hit.role });
          }
          if (hit) return J(res, 200, { ok: true, status: 'ready', role: hit.role, summary: hit });
          // durable queue so the agent can fulfil it even if it missed the live event
          try { appendFileSync(requestsPath(doc), JSON.stringify({ role: want, at: nowISO() }) + '\n'); } catch {}
          emitEvent({ type: 'summary_request', role: want, doc, hint: `ACTION: generate a role-tailored summary for "${want}" and run: seal summary --in ${doc} --role "${want}" --file <json>` });
          return J(res, 200, { ok: true, status: 'generating', role: want });
        } else if (url.pathname === '/api/prereview') {
          // request an AI pre-review; if not stored, ask the AI console (event) to generate it
          const roles = readPrereviewRoles(doc);
          const want = (body.role || '').trim();
          const hit = findRole(roles, want);
          if (hit && !body.regenerate) return J(res, 200, { ok: true, status: 'ready', role: hit.role, findings: hit.findings });
          const role = hit ? hit.role : want;
          // durable queue (kind:'prereview' keeps summary drainers untouched)
          try { appendFileSync(requestsPath(doc), JSON.stringify({ kind: 'prereview', role, at: nowISO(), ...(body.regenerate ? { regenerate: true } : {}) }) + '\n'); } catch {}
          emitEvent({ type: 'prereview_request', role, doc, hint: `ACTION: pre-review this doc for the "${role}" role — findings [{severity:blocker|warn|note,title,detail,src:"blk-N"}] for gaps, undefined terms, unresolved TODOs, contradictions — then run: seal prereview --in ${doc} --role "${role}" --file <findings.json>` });
          return J(res, 200, { ok: true, status: 'generating', role });
        } else { return J(res, 404, { ok: false, error: 'unknown route' }); }
        return J(res, 200, result);
      }
      // GET fallback: doc-relative media assets referenced by the doc (containment-
      // checked + MIME-whitelisted in serveDocAsset; anything else falls to 404).
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
        if (serveDocAsset(doc, url.pathname, res)) return;
      }
      J(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      J(res, 400, { ok: false, error: String(e.message || e) });
    }
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { digest.stop(); } catch {} process.exit(0); });
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      const next = port + 1;
      console.error(`seal serve — port ${port} busy, trying ${next}…`);
      port = next;
      server.listen(port, '127.0.0.1');
    } else { die(String(err && err.message || err)); }
  });
  server.listen(port, '127.0.0.1', () => {
    const u = `http://127.0.0.1:${port}/`;
    console.error(`seal serve — live review at ${u}  (loopback only; Ctrl-C to stop)`);
    console.error(`Posts write ${sidecarPath(doc)} via the same fail-loud engine. Events stream to stdout for the AI console.`);
    if (notifyEnabled(ncfg)) console.error(`Notifications ON → ${[ncfg.slack && 'slack', ncfg.teams && 'teams', ncfg.email.resendKey && 'email'].filter(Boolean).join(', ')}${ncfg.digestInterval ? ` (digest every ${ncfg.digestInterval}s)` : ''}`);
    emitEvent({ type: 'serve_started', url: u, doc });
    // Auto-pull GitHub PR replies back into the sidecar so the live page reflects
    // them with no manual `seal pull`. Best-effort: silent when there's no PR /
    // gh isn't ready. `--pull-interval 0` disables. ponytail: corePull is sync
    // (blocking gh calls) like autoCommit already is — fine at a 45s cadence; move
    // to async if a serve ever needs sub-second responsiveness during a pull.
    const pullSecs = parseInt(arg('pull-interval') || '45', 10);
    if (pullSecs > 0 && ghReady()) {
      let pulling = false;
      const pullTick = () => {
        if (pulling) return;
        if (!pageOpen()) return;   // only sync while someone's viewing the review
        pulling = true;
        // 1) fast-forward the DOC from GitHub (edits made on github.com land locally)
        try {
          if (ffMergeFromUpstream(doc)) {
            const h = liveHash(doc);
            emitEvent({ type: 'doc_synced', doc, content_hash: h, hint: 'doc updated from GitHub — the role summary/brief is now stale; regenerate it from the role menu' });
          }
        } catch { /* skip */ }
        // 2) pull the PR COMMENTS into the sidecar
        try { const r = corePull(doc, {}); if (r.imported || r.resolved) emitEvent({ type: 'pr_synced', imported: r.imported, resolved: r.resolved, pr: r.pr, doc, hint: 'pulled new GitHub PR comments into the review' }); }
        catch { /* no PR yet / transient — retry next tick */ }
        finally { pulling = false; }
      };
      const iv = setInterval(pullTick, pullSecs * 1000); iv.unref && iv.unref();
      const kick = setTimeout(pullTick, 3000); kick.unref && kick.unref();
    }
    if (flag('open') || START_OPEN) {
      const cmd = process.platform === 'darwin' ? ['open', [u]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : ['xdg-open', [u]];
      try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch {}
    }
  });
}

function cmdStatus() {
  const doc = docPath();
  const { r } = loadSidecar(doc);
  const md = normalizeMarkdown(readDoc(doc));
  const live = contentHash(md);
  const comments = r.comments.map((cm) => ({ ...cm, anchor_status: resolveAnchor(cm.anchor, md) }));
  const open = comments.filter((cm) => cm.status === 'open');
  const addressed = comments.filter((cm) => cm.status === 'addressed');
  const unanchored = comments.filter((cm) => cm.anchor && cm.anchor_status !== 'here');
  const summary = {
    ok: true, action: 'status', title: r.document.title, source: r.document.source,
    content_hash: live,
    comments: { total: comments.length, open: open.length, addressed: addressed.length, resolved: comments.length - open.length - addressed.length },
    unanchored_comments: unanchored.length,
    html: htmlPath(doc),
  };
  if (flag('json')) { out(summary); return; }
  const L = [];
  L.push(`${c('1', '📄 ' + summary.title)}  ${c('2', '(' + summary.source + ')')}`);
  L.push(`   hash ${c('2', SHORT(live))}`);
  L.push(`   comments: ${c('1', open.length)} open${addressed.length ? ` / ${addressed.length} addressed (awaiting confirmation)` : ''} / ${comments.length} total`);
  for (const cm of open) {
    const tag = cm.anchor_status === 'unanchored' ? c('33', '⚠ context changed') : cm.anchor ? c('32', 'anchored') : c('2', 'doc-level');
    L.push(`     ${c('2', cm.id)} [${cm.author}] ${tag}  ${cm.body.replace(/\n/g, ' ').slice(0, 56)}${cm.body.length > 56 ? '…' : ''}`);
  }
  if (unanchored.length) L.push(c('33', `   ⚠ ${unanchored.length} comment(s) lost their anchor (the quoted text is gone)`));
  L.push('');
  L.push(`   ${c('2', 'review page:')} ${htmlPath(doc)}`);
  L.push(`   ${c('2', 'open it:')} seal render --in ${doc} --open`);
  console.log(L.join('\n'));
}

function cmdDoctor() {
  const doc = docPath();
  const sp = sidecarPath(doc);
  if (!existsSync(sp)) die(`no sidecar at ${sp}`);
  // parseSidecar already fails loud on any structural problem; reaching here = OK.
  const r = parseSidecar(readFileSync(sp, 'utf8'), sp);
  const res = { ok: true, action: 'doctor', sidecar: sp, records: { comments: r.comments.length }, valid: true };
  if (flag('json')) { out(res); return; }
  console.log(c('32', `✓ ${sp} is well-formed`) + ` · ${r.comments.length} comment(s)`);
}

// ---- gallery: one local page listing every review under a directory --------
// Mirrors the sealmd.net gallery for the local plugin: scan for *.seal.md
// sidecars, one card per review, each card links to its doc.review.html.
// Parsing here is LENIENT by design (unlike parseSidecar): a broken sidecar
// is skipped with a warning, never fatal — a dashboard must not die because
// one review is corrupt. Nothing here writes to any sidecar.
function scanSidecars(root) {
  const found = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'build']);
  const walk = (dir, depth) => {
    if (depth > 10) return;   // ponytail: fixed depth cap, no cycle detection — symlink loops are the caller's exotica
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || skip.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && /\.seal\.md$/i.test(e.name)) found.push(p);
    }
  };
  walk(root, 0);
  return found.sort();
}
function galleryEntry(sp) {
  let text; try { text = readFileSync(sp, 'utf8'); } catch { return null; }
  const re = /```json seal:([a-z]+)\n([\s\S]*?)\n```/g;
  let docRec = null, state = null, open = 0, total = 0, suggestions = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    let obj; try { obj = JSON.parse(m[2]); } catch { continue; }
    if (m[1] === 'document') docRec = obj;
    else if (m[1] === 'state') state = obj;
    else if (m[1] === 'comment') {
      total++;
      if (obj.status === 'open') open++;
      if (obj.suggestion != null) suggestions++;
    }
  }
  if (!docRec || !docRec.title) return null;
  const html = sp.replace(/\.seal\.md$/i, '.review.html');
  return {
    sidecar: sp,
    doc: sp.replace(/\.seal\.md$/i, '.md'),
    title: decodeEntities(docRec.title), owner: docRec.owner || null, source: docRec.source || basename(sp),
    status: (state && state.status) || 'open',
    updated: (state && state.updated_at) || docRec.created_at || null,
    open, total, suggestions,
    html: existsSync(html) ? html : null,
  };
}
// Prototype-faithful port of the hosted gallery board (packages/core/gallery-page.mjs
// on sealmd.net): same header chrome, pagehead, search, section head, and list-row
// .doc cards — local and hosted feel like one product. Hosted-only concerns
// (auth/avatar menu, workflow tabs, stage pips, feedback widget) are dropped;
// theme persists under the local review page's 'seal-theme' key.
function relTime(iso, now) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const s = Math.max(0, Math.floor((now - then) / 1000));
  if (s < 45) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d === 1) return 'yesterday';
  if (d < 30) return `${d}d ago`;
  const mo = Math.floor(d / 30);
  return mo < 12 ? `${mo}mo ago` : `${Math.floor(mo / 12)}y ago`;
}
const GAL_ICN = {
  check: '<svg class="icon" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
  plus: '<svg class="icon" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  search: '<svg class="icon" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4-4"/></svg>',
  sun: '<svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M19 5l-1.5 1.5M6.5 17.5L5 19"/></svg>',
  moon: '<svg class="icon" viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
  github: '<svg class="icon" viewBox="0 0 24 24"><path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.9a3.4 3.4 0 0 0-.9-2.6c3-.3 6.2-1.5 6.2-6.7A5.2 5.2 0 0 0 20 4.8 4.9 4.9 0 0 0 19.9 1S18.7.7 16 2.5a13.4 13.4 0 0 0-7 0C6.3.7 5.1 1 5.1 1A4.9 4.9 0 0 0 5 4.8a5.2 5.2 0 0 0-1.4 3.6c0 5.2 3.2 6.4 6.2 6.7A3.4 3.4 0 0 0 9 17.7V22"/></svg>',
  file: '<svg class="icon" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
  link: '<svg class="icon" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>',
};
function galleryBadge(e) {
  if (e.status === 'approved') return `<span class="badge approved">${GAL_ICN.check}Approved</span>`;
  if (e.status === 'draft' && !e.total) return '<span class="badge draft">Draft</span>';
  return '<span class="badge review">In review</span>';
}
function buildGalleryPage(entries, root, outFile, { bundle = false, serve = false, liveLinks = false, hubPort = 4400, app = false } = {}) {
  // realpath both sides: /tmp vs /private/tmp style symlinks otherwise yield
  // relative links that resolve to nowhere.
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const outDir = real(dirname(resolve(outFile)));
  const rel = (p) => relative(outDir, real(p)).split(sep).join('/');
  const now = Date.now();
  const cards = entries.map((e, idx) => {
    const when = relTime(e.updated, now);
    const openTxt = e.open
      ? `${e.open} open comment${e.open === 1 ? '' : 's'}${e.suggestions ? ` · ${e.suggestions} suggestion${e.suggestions === 1 ? '' : 's'}` : ''}`
      : 'no open comments';
    // --live-links: card targets the gallery hub on this machine for a LIVE
    // review; the embedded copy stays reachable via the "offline snapshot"
    // button (the [data-doc] overlay handler) for when the hub isn't running.
    const live = bundle && liveLinks && e.embed != null;
    const snap = live ? `<button class="snap" type="button" data-doc="${e.embedIndex}" data-doc-title="${escapeHtml(e.title)}">offline snapshot</button>` : '';
    const body = `<div class="main">
      <div class="title">${escapeHtml(e.title)}</div>
      <div class="meta">
        <span class="origin">${escapeHtml(e.source)}</span>
        ${e.owner ? `<span>· ${escapeHtml(e.owner)}</span>` : ''}
        ${when ? `<span>· ${escapeHtml(when)}</span>` : ''}
      </div>
      ${e.html || serve ? '' : `<div class="askline warn">not rendered — run: seal render --in ${escapeHtml(e.doc)}</div>`}
    </div>
    <div class="right">
      ${galleryBadge(e)}
      <span class="ptxt">${escapeHtml(openTxt)}</span>
      ${snap}
    </div>`;
    const dataTitle = escapeHtml(e.title.toLowerCase());
    // state key drives the gallery filter strip (mirrors galleryBadge)
    const cardState = e.status === 'approved' ? 'approved' : (e.status === 'draft' && !e.total ? 'draft' : 'review');
    const D = `data-title="${dataTitle}" data-state="${cardState}" data-open="${e.open > 0 ? 1 : 0}"`;
    // serve mode: EVERY card opens live (the hub starts a `seal serve` on demand
    // and redirects) — a missing review.html is irrelevant, serve renders live.
    if (serve) return `<a class="doc" href="/open/${idx}" ${D}>${body}</a>`;
    if (!e.html) return `<div class="doc dead" ${D}>${body}</div>`;
    if (live) return `<a class="doc" href="http://127.0.0.1:${hubPort}/open/${idx}" target="_blank" rel="noopener" ${D}>${body}</a>`;
    // bundle mode: the review pages ride inside this file, so a card opens an
    // overlay iframe instead of navigating to a sibling file that won't exist
    // wherever the bundle lands (claude.ai artifact, email attachment, …).
    return bundle
      ? `<a class="doc" href="#" data-doc="${e.embedIndex}" data-doc-title="${escapeHtml(e.title)}" ${D}>${body}</a>`
      : `<a class="doc" href="${escapeHtml(rel(e.html))}" ${D}>${body}</a>`;
  }).join('\n');
  // filter strip counts (only render a tab when it has ≥1 doc; hosted-style .seg)
  const nAll = entries.length;
  const nReview = entries.filter((e) => !(e.status === 'approved') && !(e.status === 'draft' && !e.total)).length;
  const nOpen = entries.filter((e) => e.open > 0).length;
  const nDraft = entries.filter((e) => e.status === 'draft' && !e.total).length;
  const nApproved = entries.filter((e) => e.status === 'approved').length;
  const segBtn = (f, label, n, on) => n ? `<button data-f="${f}"${on ? ' class="on"' : ''} role="tab" aria-selected="${on ? 'true' : 'false'}">${label}${n < nAll ? `<span class="cnt">${n}</span>` : ''}</button>` : '';
  const filterStrip = (nReview && nDraft) || nOpen || nApproved
    ? `<div class="seg" id="galfilter" role="tablist" aria-label="Filter documents">${segBtn('all', 'All', nAll, true)}${segBtn('review', 'In review', nReview, false)}${segBtn('open', 'Open comments', nOpen, false)}${segBtn('draft', 'Draft', nDraft, false)}${segBtn('approved', 'Approved', nApproved, false)}</div>`
    : '';
  const embeds = bundle
    ? entries.filter((e) => e.embed != null).map((e, i) =>
        `<script type="application/json" class="embedded-doc" id="doc-${i}">${JSON.stringify(e.embed).replace(/</g, '\\u003c')}</script>`).join('\n')
    : '';
  // First-run teaching moment: three cards that ARE the product explanation. A
  // non-technical user should leave this screen knowing the whole loop.
  const empty = `<div class="empty"><section class="teach" aria-label="How SealMD works">
    <div class="teach-card"><div class="teach-n" aria-label="Step 1">1</div><h3 class="teach-title">A document gets written</h3><span>You, or your AI agent, write plain Markdown — a PRD, a spec, a proposal.</span></div>
    <div class="teach-card"><div class="teach-n" aria-label="Step 2">2</div><h3 class="teach-title">It shows up here</h3><span>${app
      ? 'Click <b>New document</b> above (or ask your agent to review a doc) and it appears as a card.'
      : 'Ask your agent to review a doc and it appears as a card.'}</span></div>
    <div class="teach-card"><div class="teach-n" aria-label="Step 3">3</div><h3 class="teach-title">People review it</h3><span>Comments, suggested edits, and role summaries — saved in a small file right next to the document.</span></div>
  </section><div class="empty-cta"><span>Nothing here yet — looking in <code>${escapeHtml(root)}</code>. Reload after starting a review.</span></div></div>`;
  const dirName = basename(root) || root;
  return `<!DOCTYPE html><html lang="en" data-theme="dark"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#5266eb">
<link rel="icon" type="image/svg+xml" href="${FAVICON_HREF}">
<title>SealMD — Documents</title>
<script>(function(){var t='dark';try{var m=document.cookie.match(/(?:^|; )seal-theme=(dark|light)/);t=(m&&m[1])||localStorage.getItem('seal-theme')||t;}catch(e){}
// set via JS, not only the <html> attribute: hosts that re-wrap this page in
// their own skeleton (claude.ai artifacts) drop attributes on the outer <html>
document.documentElement.setAttribute('data-theme',t);})();</script>
<style>${minCss(`
  ${THEME_CSS}
  *{box-sizing:border-box}
  body{margin:0;background:var(--app);color:var(--ink);line-height:1.5;letter-spacing:-.005em;-webkit-font-smoothing:antialiased;
    font-family:var(--font-sans);transition:background var(--t-base) var(--ease),color var(--t-base) var(--ease)}
  a{color:inherit;text-decoration:none}
  button{font-family:inherit}
  code{font-family:var(--font-mono)}
  .icon{width:16px;height:16px;display:inline-block;flex-shrink:0;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;vertical-align:middle}
  header.top{background:var(--panel-2);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:50}
  header.top .row{display:flex;align-items:center;gap:12px;padding:8px 16px;flex-wrap:wrap}
  .logo{display:flex;align-items:center;gap:8px;font-weight:600;font-size:16px;color:var(--ink);letter-spacing:-.01em}
  .seal-mark{display:inline-flex;color:var(--seal)} .seal-mark svg{width:28px;height:22px;display:block}
  .spacer{flex:1}
  .iconbtn{width:34px;height:34px;padding:0;border-radius:var(--r-md);border:1px solid var(--line);background:var(--fill);color:var(--ink-soft);display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
  .iconbtn:hover{background:var(--fill-strong)}
  .thi{display:inline-flex;align-items:center}
  :root[data-theme="dark"] .thi-moon{display:none}
  :root:not([data-theme="dark"]) .thi-sun{display:none}
  main{max-width:1180px;margin:0 auto;padding:26px 22px 80px}
  .pagehead{display:flex;align-items:flex-end;gap:16px}
  .pagehead h1{font-size:23px;font-weight:600;letter-spacing:-.02em;margin:0}
  .pagehead .sub{font-size:13px;color:var(--muted);margin-top:3px}
  .btn{border:0;border-radius:var(--r-md);padding:8px 13px;font-size:13px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:7px;transition:background var(--t-fast) var(--ease)}
  .btn .icon{width:15px;height:15px}
  .btn.primary{background:var(--seal);color:var(--on-accent)} .btn.primary:hover{background:var(--seal-press)}
  .btn.ghost{background:var(--fill);color:var(--ink-soft);border:1px solid var(--line-strong)} .btn.ghost:hover{background:var(--fill-strong)}
  .newwrap{position:relative}
  .newpop input{width:100%;border:1px solid var(--line-strong);border-radius:var(--r-sm);background:var(--input-fill);color:var(--ink);font-size:12.5px;font-family:var(--font-mono);padding:8px 10px;outline:0;margin-bottom:9px}
  .newpop input:focus{border-color:var(--seal)}
  .newpop .np-err{font-size:11.5px;color:var(--amber);margin-bottom:9px}
  .newpop .npchoice{width:100%;justify-content:center}
  .newpop .np-or{font-size:11px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--muted);margin:12px 0 9px;text-align:center}
  .newpop{position:absolute;right:0;top:calc(100% + 8px);min-width:340px;background:var(--paper);border:1px solid var(--line-strong);border-radius:var(--r-md);box-shadow:var(--shadow-pop);padding:14px;z-index:80;text-align:left}
  .np-title{font-size:13px;font-weight:600;margin-bottom:10px}
  .np-row{display:flex;align-items:center;gap:10px;margin-bottom:8px;font-size:12.5px}
  .np-row code{background:var(--panel);padding:3px 8px;border-radius:var(--r-sm);font-size:12px}
  .np-k{font-size:11.5px;font-weight:600;color:var(--muted);min-width:82px}
  .np-hint{font-size:11.5px;color:var(--muted);margin-top:10px}
  .toolrow{display:flex;align-items:center;gap:10px;margin:20px 0 8px}
  /* filter tabs — hosted gallery .seg parity */
  .seg{display:inline-flex;background:var(--fill,var(--panel));border:1px solid var(--line);border-radius:var(--r-md);padding:3px}
  .seg button{border:0;background:transparent;padding:6px 13px;border-radius:var(--r-sm);font-size:13px;color:var(--muted);cursor:pointer;font-weight:500;font-family:inherit;display:inline-flex;align-items:center;gap:6px}
  .seg button.on{background:var(--thumb,var(--paper));color:var(--ink);box-shadow:var(--shadow-soft,0 0 2px rgba(175,178,206,.5))}
  .seg button:hover:not(.on){color:var(--ink-soft)}
  .seg button .cnt{font-size:11px;background:var(--seal-soft);color:var(--seal-ink);border-radius:var(--r-pill);padding:0 6px;font-weight:600}
  .search{flex:1;max-width:280px;margin-left:auto;display:flex;align-items:center;gap:7px;background:var(--input-fill);border:1px solid var(--line-strong);border-radius:var(--r-md);padding:7px 11px}
  .search:focus-within{border-color:var(--seal)}
  .search input{border:0;outline:0;background:transparent;color:var(--ink);font-size:13px;width:100%;font-family:inherit}
  .search .icon{width:14px;height:14px;color:var(--muted)}
  .section{margin-top:26px}
  .section > .shead{display:flex;align-items:center;gap:9px;margin-bottom:12px}
  .section .shead h2{font-size:14px;font-weight:600;letter-spacing:.01em;margin:0;color:var(--ink)}
  .section .shead .n{font-size:12px;color:var(--muted);background:var(--fill);border-radius:var(--r-pill);padding:1px 9px;font-weight:600}
  .section .shead .hint{font-size:12px;color:var(--muted);margin-left:auto}
  .grid{display:grid;gap:12px}
  .doc{position:relative;background:var(--paper);border:1px solid var(--card-border);box-shadow:var(--shadow-card);border-radius:var(--r-lg);padding:15px 17px;display:grid;grid-template-columns:1fr auto;gap:6px 18px;cursor:pointer;transition:box-shadow var(--t-fast),transform var(--t-fast)}
  .doc:hover{box-shadow:var(--shadow-pop);transform:translateY(-1px)}
  .doc.dead{cursor:default;opacity:.75}
  .doc.dead:hover{transform:none;box-shadow:var(--shadow-card)}
  .doc .main{min-width:0}
  .doc .title{font-size:15px;font-weight:600;color:var(--ink);margin:0 0 4px;display:flex;align-items:center;gap:8px}
  .doc .meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--muted)}
  .origin{display:inline-flex;align-items:center;gap:4px;font-family:var(--font-mono);font-size:11px;color:var(--muted);background:var(--panel);padding:2px 7px;border-radius:var(--r-sm)}
  .doc .right{display:flex;flex-direction:column;align-items:flex-end;justify-content:center;gap:8px;text-align:right}
  .badge{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;border-radius:var(--r-pill);padding:3px 10px;white-space:nowrap;letter-spacing:.005em}
  .badge .icon{width:12px;height:12px}
  .badge.draft{background:var(--fill);color:var(--muted)}
  .badge.review{background:var(--seal-soft);color:var(--seal-ink)}
  .badge.approved{background:var(--ok-soft);color:var(--ok);border:1px solid var(--ok-line)}
  .ptxt{font-size:11px;color:var(--muted)}
  .snap{border:0;background:none;padding:0;font-size:11px;color:var(--seal);cursor:pointer;font-family:inherit}
  .snap:hover{text-decoration:underline}
  .askline{font-size:12px;color:var(--ink-soft);display:flex;align-items:center;gap:6px;margin-top:4px}
  .askline.warn{color:var(--amber)}
  .empty{text-align:center;padding:34px;color:var(--muted);font-size:13px;border:1px dashed var(--line-strong);border-radius:var(--r-lg)}
  .empty-cta{margin-top:16px;display:flex;flex-direction:column;align-items:center;gap:8px}
  .teach{display:flex;gap:14px;justify-content:center;flex-wrap:wrap;text-align:left}
  .teach-card{flex:1 1 180px;max-width:240px;padding:16px;border:1px solid var(--line);border-radius:var(--r-lg);display:flex;flex-direction:column;gap:6px;font-size:13px}
  .teach-card .teach-title{margin:0;font-size:13px;font-weight:600;color:var(--ink)}
  .teach-card span{color:var(--muted);line-height:1.45}
  .teach-n{width:22px;height:22px;border-radius:50%;background:var(--seal);color:var(--on-accent);display:grid;place-items:center;font-size:12px;font-weight:700}
  .empty-cta span{font-size:12px;color:var(--muted);max-width:52ch}
  .hidden{display:none !important}
  .viewer{position:fixed;inset:0;z-index:100;background:var(--app);display:flex;flex-direction:column}
  .viewer[hidden]{display:none}
  .viewer .vbar{display:flex;align-items:center;gap:10px;padding:8px 16px;background:var(--panel-2);border-bottom:1px solid var(--line)}
  .viewer .vtitle{font-weight:600;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .viewer iframe{flex:1;border:0;width:100%}
  .vback{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line-strong);background:var(--fill);color:var(--ink-soft);border-radius:var(--r-md);padding:6px 11px;font-size:12.5px;cursor:pointer;font-weight:500}
  .vback:hover{background:var(--panel-hover)}
  @media(max-width:640px){
    main{padding:20px 14px 64px}
    .search{max-width:none}
    .doc{grid-template-columns:1fr}
    .doc .right{align-items:flex-start;text-align:left;margin-top:6px;flex-direction:row;flex-wrap:wrap}
  }
`)}</style>
</head><body>
<header class="top">
  <div class="row">
    <span class="logo"><span class="seal-mark">${SEAL_SVG}</span> Seal</span>
    <div class="spacer"></div>
    ${serve ? `<button class="btn ghost" type="button" id="galconnect" title="Connect your sealmd.net account so public share links mint in one click" hidden>${GAL_ICN.link}Connect sealmd.net</button>` : ''}
    <button class="iconbtn" type="button" title="Toggle theme"
      onclick="(function(){var r=document.documentElement;var t=r.getAttribute('data-theme')==='dark'?'light':'dark';r.setAttribute('data-theme',t);try{document.cookie='seal-theme='+t+';path=/;max-age=31536000';localStorage.setItem('seal-theme',t);}catch(e){}})()"><span class="thi thi-moon">${GAL_ICN.moon}</span><span class="thi thi-sun">${GAL_ICN.sun}</span></button>
  </div>
</header>
<main>
  <div class="pagehead">
    <div><h1>Documents</h1><div class="sub">${serve
      ? `Live reviews under <code>${escapeHtml(root)}</code> — click a card to open its live review page; comments save to the review file next to the document.`
      : `Local reviews under <code>${escapeHtml(root)}</code> — a snapshot of what was on disk when this page was built.`}</div></div>
    <div class="spacer"></div>
    <div class="newwrap">
      <button class="btn primary" type="button" id="newdoc" aria-haspopup="true" aria-expanded="false">${GAL_ICN.plus}New document</button>
      <div class="newpop" id="newpop" hidden>
        ${app
          ? `<button class="btn ghost npchoice" type="button" id="newlocal">${GAL_ICN.file}Choose a Markdown file…</button>`
          : `<div class="np-title">Start a review on a local file</div><div class="np-row"><span class="np-k">CLI</span><code>seal your-doc.md</code></div>`}
        ${serve
          ? `<div class="np-or">or open one from GitHub</div>
             <input id="ghurl" type="url" spellcheck="false" placeholder="https://github.com/owner/repo/blob/main/doc.md">
             <div class="np-err" id="gherr" hidden></div>
             <button class="btn primary npchoice" type="button" id="ghgo">${GAL_ICN.github}Open from GitHub</button>
             <div class="np-hint">Public repos and gists. Saved under this folder, then reviewed locally.</div>`
          : `<div class="np-hint">Then rerun <code>seal gallery</code> and it appears here.</div>`}
      </div>
    </div>
  </div>
  ${entries.length ? `<div class="toolrow">${filterStrip}<div class="search">${GAL_ICN.search}<input id="q" type="search" placeholder="Search documents…" autocomplete="off"></div></div>` : ''}
  <div class="section">
    <div class="shead"><h2>All documents in ${escapeHtml(dirName)}</h2><span class="n">${entries.length}</span><span class="hint">every *.seal.md review under this folder</span></div>
    ${entries.length ? `<div class="grid">\n${cards}\n</div>` : empty}
  </div>
</main>
${embeds}
${bundle ? `<div class="viewer" id="viewer" hidden>
  <div class="vbar"><button class="vback" type="button" id="vback">← All documents</button><span class="vtitle" id="vtitle"></span></div>
  <iframe id="vframe" title="Review"></iframe>
</div>` : ''}
<script>
  (function(){
    var viewer = document.getElementById('viewer');
    if(viewer){
      var vframe = document.getElementById('vframe'), vtitle = document.getElementById('vtitle');
      function vclose(){ viewer.hidden = true; vframe.removeAttribute('srcdoc'); document.body.style.overflow=''; }
      document.getElementById('vback').addEventListener('click', vclose);
      document.addEventListener('keydown', function(e){ if(e.key === 'Escape' && !viewer.hidden) vclose(); });
      document.addEventListener('click', function(e){
        var card = e.target.closest('[data-doc]'); if(!card) return;
        e.preventDefault();
        var el = document.getElementById('doc-' + card.getAttribute('data-doc')); if(!el) return;
        vtitle.textContent = card.getAttribute('data-doc-title') || '';
        vframe.srcdoc = JSON.parse(el.textContent);
        viewer.hidden = false; document.body.style.overflow='hidden';
      });
    }
    // New document: one popover with two entry points (matches sealmd.net) —
    // "Choose a file…" (native picker, desktop app only) and "From GitHub" (URL box
    // → POST /api/new, works in the app and a plain browser hitting the hub).
    var nativeNew = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.seal;
    var nb = document.getElementById('newdoc'), np = document.getElementById('newpop');
    if(nb && np){
      nb.addEventListener('click', function(e){ e.stopPropagation(); var show = np.hidden; np.hidden = !show; nb.setAttribute('aria-expanded', String(show)); if(show){ var f=document.getElementById('ghurl'); if(f) setTimeout(function(){ f.focus(); }, 0); } });
      document.addEventListener('click', function(e){ if(!np.hidden && !np.contains(e.target)){ np.hidden = true; nb.setAttribute('aria-expanded','false'); } });
      document.addEventListener('keydown', function(e){ if(e.key === 'Escape' && !np.hidden){ np.hidden = true; nb.setAttribute('aria-expanded','false'); nb.focus(); } });
    }
    var nl = document.getElementById('newlocal');
    if(nl && nativeNew) nl.addEventListener('click', function(e){ e.stopPropagation(); window.webkit.messageHandlers.seal.postMessage({action:'newReview'}); });
    var ghurl = document.getElementById('ghurl'), ghgo = document.getElementById('ghgo'), gherr = document.getElementById('gherr');
    if(ghgo && ghurl){
      function ghsubmit(){
        var u = ghurl.value.trim(); if(!u) return;
        gherr.hidden = true; ghgo.disabled = true; var lbl = ghgo.textContent; ghgo.textContent = 'Opening…';
        function fail(msg){ gherr.textContent = msg; gherr.hidden = false; ghgo.disabled = false; ghgo.textContent = lbl; }
        fetch('/api/new', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ url: u }) })
          .then(function(r){ return r.json().catch(function(){ return { ok:false, error:'unexpected response from SealMD — try again' }; }); })
          .then(function(j){ if(j && j.ok){ location.reload(); } else { fail((j && j.error) || "Couldn't open that link — check the URL and try again"); } })
          .catch(function(){ fail("Couldn't reach SealMD — make sure it's still running, then try again."); });
      }
      ghgo.addEventListener('click', function(e){ e.stopPropagation(); ghsubmit(); });
      ghurl.addEventListener('keydown', function(e){ if(e.key === 'Enter'){ e.preventDefault(); ghsubmit(); } });
    }
    // One-click sealmd.net connect: mint a nonce, open the hosted sign-in tab, poll
    // until the token lands. After this, per-doc "Get public link" needs no login.
    var gc = document.getElementById('galconnect');
    if(gc){
      fetch('/api/connect/status').then(function(r){ return r.json(); }).then(function(s){ if(s && s.connected){ gc.textContent = 'sealmd.net ✓'; gc.disabled = true; } gc.hidden = false; }).catch(function(){ gc.hidden = false; });
      gc.addEventListener('click', function(){
        var orig = gc.textContent; gc.disabled = true; gc.textContent = 'Opening sign-in…';
        fetch('/api/connect/start', { method:'POST', headers:{'content-type':'application/json'}, body:'{}' })
          .then(function(r){ return r.json(); })
          .then(function(s){
            if(!s || !s.ok){ gc.textContent = orig; gc.disabled = false; return; }
            window.open(s.url, '_blank', 'noopener');
            gc.textContent = 'Waiting for sign-in…';
            var t0 = Date.now();
            var iv = setInterval(function(){
              if(Date.now() - t0 > 5*60*1000){ clearInterval(iv); gc.textContent = orig; gc.disabled = false; return; }
              fetch('/api/connect/status').then(function(r){ return r.json(); }).then(function(st){ if(st && st.connected){ clearInterval(iv); gc.textContent = 'sealmd.net ✓'; } }).catch(function(){});
            }, 2000);
          }).catch(function(){ gc.textContent = orig; gc.disabled = false; });
      });
    }
    var q = document.getElementById('q');
    var seg = document.getElementById('galfilter');
    var activeF = 'all';
    function matchF(d){
      if(activeF==='all') return true;
      if(activeF==='open') return d.getAttribute('data-open')==='1';
      return (d.getAttribute('data-state')||'')===activeF;
    }
    function apply(){
      var term = q ? q.value.trim().toLowerCase() : '';
      [].forEach.call(document.querySelectorAll('.doc'), function(d){
        var hit = (!term || (d.getAttribute('data-title')||'').indexOf(term)>=0) && matchF(d);
        d.classList.toggle('hidden', !hit);
      });
    }
    if(q) q.addEventListener('input', apply);
    if(seg) seg.addEventListener('click', function(e){
      var b = e.target.closest('button[data-f]'); if(!b) return;
      activeF = b.getAttribute('data-f');
      [].forEach.call(seg.querySelectorAll('button'), function(x){ var on=x===b; x.classList.toggle('on',on); x.setAttribute('aria-selected', on?'true':'false'); });
      apply();
    });
  })();
</script>
</body></html>`;
}
function scanGalleryEntries(root) {
  const entries = [];
  for (const sp of scanSidecars(root)) {
    const e = galleryEntry(sp);
    if (e) entries.push(e);
    else console.error(`seal: skipping unreadable sidecar ${sp}`);
  }
  entries.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
  return entries;
}
// gallery --serve: a loopback hub. GET / rescans and serves the gallery; a card
// links to /open/<idx>, which lazily spawns (or reuses) a `seal serve` child for
// that doc and 302s to its live URL — so a click lands on the LIVE review, not a
// frozen export. Children die with the hub.
// Normalize a GitHub link to a raw-content URL + a filename. Accepts a blob URL
// (github.com/OWNER/REPO/blob/REF/PATH), an already-raw URL (raw.githubusercontent
// .com/…), or a gist raw URL. Returns null for anything else — the ONLY hosts we
// fetch, so a loopback page can't turn /api/new into an SSRF to an internal service.
function githubRawUrl(input) {
  let u;
  try { u = new URL(input.trim()); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  const name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
  if (host === 'raw.githubusercontent.com' || host === 'gist.githubusercontent.com') {
    return { raw: u.origin + u.pathname, name };
  }
  if (host === 'github.com' || host === 'www.github.com') {
    // /OWNER/REPO/blob/REF/PATH…  →  raw.githubusercontent.com/OWNER/REPO/REF/PATH…
    const parts = u.pathname.split('/').filter(Boolean);
    const bi = parts.indexOf('blob');
    if (bi >= 2 && parts.length > bi + 1) {
      const [owner, repo] = parts;
      const rest = parts.slice(bi + 1).join('/');
      return { raw: `https://raw.githubusercontent.com/${owner}/${repo}/${rest}`, name };
    }
  }
  return null;
}

function cmdGalleryServe(root) {
  let port = parseInt(arg('port') || '4400', 10);
  const kids = new Map();   // sidecar path → { child, url, starting }
  // Browser-connect handshake (same design as the doc-serve server): a single-use
  // nonce minted by /api/connect/start, burned by the cross-origin /api/connect POST
  // the sealmd.net tokens page makes. Connect once at the hub → every doc can share.
  let hubPendingConnect = null;
  function ensureServe(e) {
    const k = kids.get(e.sidecar);
    if (k && k.child.exitCode == null) return k.starting;
    const child = spawn(process.execPath, [ENGINE, 'serve', '--in', e.doc], {
      // tell the review server where the gallery hub is, so it can show a
      // "← Documents" back link (the desktop app opens cards in one window).
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', SEAL_HUB_URL: `http://127.0.0.1:${port}/` },
    });
    const rec = { child, url: null };
    rec.starting = new Promise((res, rej) => {
      const timer = setTimeout(() => { rej(new Error('review server did not start within 15s')); try { child.kill(); } catch {} }, 15000);
      let buf = '';
      child.stdout.on('data', (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (!line.startsWith('SEAL_EVENT ')) continue;
          try {
            const ev = JSON.parse(line.slice('SEAL_EVENT '.length));
            if (ev.type === 'serve_started' && ev.url) { clearTimeout(timer); rec.url = ev.url; res(ev.url); }
          } catch { /* partial/foreign line */ }
        }
      });
      child.on('exit', () => { clearTimeout(timer); kids.delete(e.sidecar); if (!rec.url) rej(new Error('review server exited before it was ready')); });
    });
    rec.starting.catch(() => {});   // handled per-request; avoid unhandled-rejection crash
    kids.set(e.sidecar, rec);
    return rec.starting;
  }
  // After /api/new inits a doc, find its gallery entry (match on realpath'd doc
  // path) and start/reuse its live server, so the response can hand the caller a
  // ready url. Returns null if the entry can't be found or served — the caller
  // then returns ok:true without a url and the client falls back to self-serving.
  async function hubServeUrl(docFile) {
    try {
      let rp; try { rp = realpathSync(docFile); } catch { rp = resolve(docFile); }
      const entry = scanGalleryEntries(root).find((e) => {
        try { return realpathSync(e.doc) === rp; } catch { return resolve(e.doc) === rp; }
      });
      if (!entry) return null;
      return await ensureServe(entry);
    } catch { return null; }
  }
  // Same boundary story as cmdServe: loopback bind is not auth. Reject foreign
  // Host (DNS rebinding would let a web page read the doc index) and cross-site
  // Origin/Sec-Fetch (a drive-by page hitting /open/N would spawn serve children).
  const GAL_LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  const server = createServer(async (req, res) => {
    try {
      if (!GAL_LOOPBACK.has((req.headers.host || '').replace(/:\d+$/, ''))) { res.writeHead(403).end('forbidden host'); return; }
      const url = new URL(req.url, 'http://127.0.0.1');
      // /api/connect is the ONE deliberately cross-origin route: the sealmd.net tokens
      // page POSTs the freshly-minted token straight to this loopback hub. It runs
      // BEFORE the same-origin gate; its auth is the single-use nonce from
      // /api/connect/start (10-min expiry) and an Origin that is exactly the hosted base.
      if (url.pathname === '/api/connect' && (req.method === 'OPTIONS' || req.method === 'POST')) {
        const allowed = new URL(process.env.SEAL_API_BASE || 'https://www.sealmd.net').origin;
        const cors = { 'access-control-allow-origin': allowed, vary: 'Origin' };
        const Jc = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', ...cors }); res.end(JSON.stringify(obj)); };
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-allow-private-network': 'true', 'access-control-max-age': '600' });
          return res.end();
        }
        if ((req.headers.origin || '') !== allowed) return Jc(403, { ok: false, error: 'origin not allowed' });
        const b = await readBody(req);
        const pend = hubPendingConnect; hubPendingConnect = null; // single-use: any attempt burns it
        if (!pend || String(b.state || '') !== pend.nonce || Date.now() > pend.exp) {
          return Jc(403, { ok: false, error: 'connect request expired or unknown — click Connect again' });
        }
        const tok = String(b.token || '').trim();
        if (!/^[\x21-\x7e]{20,300}$/.test(tok)) return Jc(400, { ok: false, error: 'that does not look like a token' });
        storeToken(tok);
        return Jc(200, { ok: true });
      }
      const o = req.headers.origin;
      if (o) { let ok = false; try { ok = GAL_LOOPBACK.has(new URL(o).hostname); } catch {} if (!ok) { res.writeHead(403).end('forbidden origin'); return; } }
      if ((req.headers['sec-fetch-site'] || '') === 'cross-site') { res.writeHead(403).end('forbidden'); return; }
      // POSTs the hub accepts: create a review (/api/new) + browser-connect handshake.
      // Everything else is GET (gallery + /open redirects).
      if (req.method !== 'GET' && !['/api/new', '/api/connect/start', '/api/connect/token'].includes(url.pathname)) { res.writeHead(405).end(); return; }
      // browser-connect: mint the single-use nonce + hand back the hosted connect URL
      if (req.method === 'POST' && url.pathname === '/api/connect/start') {
        hubPendingConnect = { nonce: randomBytes(24).toString('base64url'), exp: Date.now() + 10 * 60 * 1000 };
        const base = (process.env.SEAL_API_BASE || 'https://www.sealmd.net').replace(/\/$/, '');
        // req.headers.host is loopback-validated above — it's the callback the hosted page POSTs to
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, url: base + '/settings/tokens?connect=' + encodeURIComponent(req.headers.host) + '&state=' + hubPendingConnect.nonce }));
        return;
      }
      // paste fallback (same-origin, gated by the loopback/origin checks above)
      if (req.method === 'POST' && url.pathname === '/api/connect/token') {
        const b = await readBody(req);
        const tok = String(b.token || '').trim();
        if (!/^[\x21-\x7e]{20,300}$/.test(tok)) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'that does not look like a token' })); return; }
        storeToken(tok);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/connect/status') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, connected: !!(process.env.SEAL_API_TOKEN || storedToken()) }));
        return;
      }
      // identity marker so the desktop app can tell "the seal hub" from any
      // random dev server squatting the port before adopting it
      if (url.pathname === '/healthz') {
        // Report whether a hosted-AI key is in effect (and which model) so the desktop
        // app can show its one-time privacy disclosure even when the key comes from the
        // login shell's profile — which the Finder-launched app's own env never sees.
        const ai = !!(process.env.SEAL_AI_KEY || process.env.ANTHROPIC_API_KEY);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          app: 'sealmd-hub', root, ai,
          // rev lets an adopting `start` detect a hub running different code (the
          // stale-bundled-CLI incident); localApp tells it the hub belongs to the
          // desktop app, so user-facing wording can say "SealMD app", not jargon.
          rev: cliRev(), localApp: process.env.SEAL_LOCAL_APP === '1',
          aiModel: ai ? (process.env.SEAL_AI_MODEL || (process.env.ANTHROPIC_API_KEY ? 'claude-opus-4-8' : 'openrouter/free')) : null,
          aiBase: ai ? (process.env.SEAL_AI_KEY ? (process.env.SEAL_AI_BASE_URL || 'https://openrouter.ai/api/v1') : 'https://api.anthropic.com') : null,
        }));
        return;
      }
      if (url.pathname === '/') {
        const entries = scanGalleryEntries(root);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-seal-hub': '1', 'cache-control': 'no-store' })
          .end(buildGalleryPage(entries, root, join(root, 'gallery.review.html'), { serve: true, app: process.env.SEAL_LOCAL_APP === '1' }));
        return;
      }
      // Create a review from inside the app — no Claude, no CLI. The desktop app's
      // native file picker POSTs the chosen .md path; we init its sidecar in-process.
      // Loopback + Host/Origin gated above; path must be a real .md under root (no
      // arbitrary-filesystem init from a drive-by loopback page).
      if (req.method === 'POST' && url.pathname === '/api/new') {
        const send = (code, o) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
        const b = await readBody(req);
        // From a GitHub URL: fetch the raw Markdown, save it under root, then init.
        // Restricted to GitHub hosts (no arbitrary-URL SSRF from a loopback page).
        if (b.url) {
          try {
            const gh = githubRawUrl(String(b.url));
            if (!gh) return send(400, { ok: false, error: 'paste a GitHub link to a .md file (github.com/…/blob/… or a raw URL)' });
            const r = await fetch(gh.raw, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
            if (!r.ok) return send(502, { ok: false, error: `GitHub returned ${r.status} — is the file public?` });
            const text = await r.text();
            if (text.length > 5 * 1024 * 1024) return send(413, { ok: false, error: 'file is too large' });
            // land it under root with a safe basename (no path separators / traversal)
            const name = gh.name.replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '') || 'document.md';
            let dest = join(resolve(root), /\.(md|markdown)$/i.test(name) ? name : name + '.md');
            for (let i = 1; existsSync(dest); i++) dest = join(resolve(root), name.replace(/(\.[^.]+)?$/, `-${i}$1`));
            writeFileSync(dest, text, 'utf8');
            const sp = sidecarPath(dest);
            if (!existsSync(sp)) initSidecar(dest, {});
            emitEvent({ type: 'review_created', doc: dest, source: gh.raw });
            // hand back the live url too (adopters open it directly); ok:true stays
            // present with or without url so the Mac app's ok===true check is unaffected.
            const u = await hubServeUrl(dest);
            return send(200, u ? { ok: true, sidecar: sp, doc: dest, url: u } : { ok: true, sidecar: sp, doc: dest });
          } catch (e) { return send(500, { ok: false, error: String(e.message || e).slice(0, 200) }); }
        }
        const p = resolve(String(b.path || ''));
        if (!/\.(md|markdown)$/i.test(p)) return send(400, { ok: false, error: 'pick a Markdown (.md) file' });
        let st; try { st = statSync(p); } catch { return send(404, { ok: false, error: 'file not found' }); }
        if (!st.isFile()) return send(400, { ok: false, error: 'not a file' });
        // Containment is checked on realpaths ONLY (below) — a textual pre-check here
        // would reject valid paths whenever root sits under a symlinked component
        // (macOS /var → /private/var: `start` POSTs the realpath'd doc) while adding
        // no security: a symlink under root escaping outside passes textual anyway.
        // (mirrors serveDocAsset's realpathSync hardening).
        let real; try { real = realpathSync(p); } catch { return send(404, { ok: false, error: 'file not found' }); }
        // realpath the root too: otherwise a root under a symlinked component (macOS
        // /tmp → /private/tmp, a symlinked Documents) would reject every valid file.
        let realRoot; try { realRoot = realpathSync(resolve(root)); } catch { realRoot = resolve(root); }
        if (!underRoot(real, realRoot)) return send(400, { ok: false, error: 'file must be inside this workspace folder' });
        try {
          const sp = sidecarPath(p);
          if (!existsSync(sp)) initSidecar(p, {});
          emitEvent({ type: 'review_created', doc: p });
          // include the live url for adopters; ok:true is present regardless so the
          // Mac app (which only checks ok===true) is backward compatible.
          const u = await hubServeUrl(p);
          return send(200, u ? { ok: true, sidecar: sp, url: u } : { ok: true, sidecar: sp });
        } catch (e) { return send(500, { ok: false, error: String(e.message || e) }); }
      }
      const m = url.pathname.match(/^\/open\/(\d+)$/);
      if (m) {
        // resolve the index against a FRESH scan (same sort as the page render);
        // indices come from the page, never raw paths — no traversal surface.
        const e = scanGalleryEntries(root)[Number(m[1])];
        if (!e) { res.writeHead(404, { 'content-type': 'text/plain' }).end('unknown document — reload the gallery'); return; }
        const u = await ensureServe(e);
        res.writeHead(302, { location: u }).end();
        return;
      }
      res.writeHead(404).end();
    } catch (err) {
      console.error(err);
      res.writeHead(502, { 'content-type': 'text/plain' }).end('SealMD couldn\'t open that review — reload this page to try again.');
    }
  });
  const shutdown = () => { for (const { child } of kids.values()) { try { child.kill(); } catch {} } process.exit(0); };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
  // Desktop app mode: the app is pinned to one port and kills us on quit — but
  // not on crash/Force Quit. Self-terminate when reparented to launchd (ppid 1)
  // so no orphan hub (running a stale bundled CLI) survives the app.
  if (process.env.SEAL_LOCAL_APP === '1') setInterval(() => { if (process.ppid === 1) shutdown(); }, 5000).unref();
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      // strict mode (desktop app): the caller is pinned to this port — moving
      // would strand it, so fail loudly instead of auto-bumping.
      if (flag('port-strict') || process.env.SEAL_LOCAL_APP === '1') die(`port ${port} is already in use`);
      const next = port + 1;
      console.error(`seal gallery — port ${port} busy, trying ${next}…`);
      port = next;
      server.listen(port, '127.0.0.1');
    } else { die(String(err && err.message || err)); }
  });
  server.listen(port, '127.0.0.1', () => {
    const u = `http://127.0.0.1:${port}/`;
    console.error(`seal gallery — live hub at ${u}  (loopback only; Ctrl-C stops it and every review it opened)`);
    out({ ok: true, action: 'gallery', mode: 'serve', url: u, root });
    if (flag('open') && !process.env.SEAL_NO_OPEN) {
      const cmd = process.platform === 'darwin' ? ['open', [u]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : ['xdg-open', [u]];
      try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch {}
    }
  });
}
function cmdGallery() {
  const pos = process.argv[3] && !process.argv[3].startsWith('-') ? process.argv[3] : null;
  const root = resolve(pos || '.');
  try { if (!statSync(root).isDirectory()) die(`not a directory: ${root}`); }
  catch { die(`not a directory: ${root}`); }
  if (flag('serve')) return cmdGalleryServe(root);
  const entries = scanGalleryEntries(root);
  const bundle = flag('bundle');
  const liveLinks = flag('live-links');
  if (liveLinks && !bundle) die('--live-links only applies to --bundle (plain gallery already links local files; --serve is already live)');
  const hubPort = parseInt(arg('hub-port') || '4400', 10);
  if (bundle) {
    let i = 0;
    for (const e of entries) {
      if (!e.html) continue;
      try { e.embed = readFileSync(e.html, 'utf8'); e.embedIndex = i++; }
      catch { e.html = null; }
    }
  }
  // default name ends in .review.html so init's *.review.html gitignore rule covers it
  const outFile = arg('out') || join(root, bundle ? 'gallery.bundle.review.html' : 'gallery.review.html');
  const page = buildGalleryPage(entries, root, outFile, { bundle, liveLinks, hubPort });
  writeFileSync(outFile, page, 'utf8');
  const res = { ok: true, action: 'gallery', docs: entries.length, rendered: entries.filter((e) => e.html).length, out: outFile };
  if (bundle) {
    res.bundle = true;
    res.bytes = Buffer.byteLength(page);
    // claude.ai artifacts reject pages over 16 MiB — warn before the publish fails
    if (res.bytes > 15 * 1024 * 1024) console.error(`seal: bundle is ${(res.bytes / 1048576).toFixed(1)} MiB — over ~16 MiB it can't be published as a claude.ai artifact`);
  }
  out(res);
  maybeOpen(outFile);
}

// ===========================================================================
const USAGE = `seal-review — fully local, two-file document review (doc.md + doc.seal.md).

Usage: node seal.mjs <command> --in <doc.md> [opts]
       (a bare .md path — \`node seal.mjs <doc.md>\` — is shorthand for \`start\`.)

Everyday:
  start     <doc.md>   the one command: init if needed (owner from git) + open live review
  comment   --body B [--author A] [--anchor "exact span"] [--suggest "replacement"] [--mention name,name]
  reply     --id ID --body B [--author A]
  accept    apply a suggestion into the doc   --id ID
  resolve   --id ID   (alias: dismiss)      reopen --id ID
  address   --id ID [--body NOTE]   agent marks a comment addressed (awaiting human confirmation)
  seen      mark the doc reviewed for a viewer  --as "Name"   (the next open
            highlights the blocks that changed since — pass --as to render too)
  status    comments + anchors      [--json]
  gallery   one page listing every review under a directory  [dir] [--out f.html] [--open]
            --serve runs a live hub: each card starts/reuses that doc's live
            review server (seal serve) and redirects to it  [--port N]
            --bundle embeds the review pages INTO the gallery (one portable file:
            cards open in an overlay — works as a claude.ai artifact, attachment, …)
            --bundle --live-links: cards target the local hub instead
            (http://127.0.0.1:<hub-port>/open/<n>, new tab) so a click opens the
            LIVE review when \`seal gallery --serve\` is running on this machine;
            the embedded copy stays reachable via "offline snapshot"  [--hub-port 4400]

Sharing:
  commit    stage + commit the review (doc + .seal.md + summaries) to git  [-m "msg"] [--push]
  share     escalate the doc to a hosted public read-only link (sealmd.net)
            first run prints a one-time notice; re-run with --confirm; then silent
            [--confirm] [--title T]  (token: Share → Connect in the live page,
            or SEAL_API_TOKEN from sealmd.net/settings/tokens)
  mcp       print ready-to-paste MCP client config: the LOCAL stdio server
            (mcp.mjs, file-based reviews, no account) always; the hosted agent
            API too when a token is connected  [--json]
  pr        open/reuse a GitHub PR for the review + mirror the comments onto it
  pull      pull NEW comments from the PR back into the review  [--pr URL]
  summary   write a role-tailored summary  --role "Label" [--file j.json | --json '…' | stdin]
  prereview write AI pre-review findings for a role  --role "Label" [--file j.json | --json '…' | stdin]
            body: {"findings":[{severity:blocker|warn|note, title, detail, src:"blk-N"?}]} (max 12)

Advanced / plumbing (start does most of this for you):
  init      create the sidecar + notification setup
            [--title T] [--owner "Name"] [--notify git,slack,teams,email]
            [--slack-webhook URL] [--teams-webhook URL] [--email-to ADDR] [--digest-interval SECS] [--force]
  render    frozen offline page (static/offline — start wraps this for live review)   [--out f.html] [--summary s.json] [--open]
  serve     raw live server (live — start wraps this)  [--port N] [--open] [--notify-cmd CMD]
  blocks    list addressable blocks           [--all]
  backfill-src   backfill source spans for existing anchors
  pending   list role summaries + pre-reviews the live page requested but that don't exist yet  [--json]
  hash      print bare-hex content hash
  doctor    validate the sidecar (read-only)               [--json]

Flow: comment / suggest / resolve on the doc locally. To get approval, open a PR
(\`seal pr\`) and have the team approve or merge it on GitHub — Seal does not track
approval state locally. Mutating commands auto-render unless --no-render.
Sidecar defaults to <doc>.seal.md.

Most users just run /sealmd <doc> in Claude Code (guided) — this CLI is the engine underneath.`;

// ---- unknown-flag validation ------------------------------------------------
// A typo'd flag used to be silently ignored — `--sugest` quietly turned a
// suggestion into a plain comment. Validate argv against a per-command allowlist
// and fail loud, with a "did you mean" hint when something close exists.
// `value` flags consume the next argv token; `bool` flags stand alone.
const NOTIFY_OPTS = ['slack-webhook', 'teams-webhook', 'email-to', 'email-from', 'digest-interval'];
const RENDER_V = ['out', 'summary'];            // regen() / buildPage read these
const RENDER_B = ['no-render', 'open'];
const SERVE_OPTS = { value: ['port', 'notify-cmd', 'pull-interval', ...NOTIFY_OPTS, ...RENDER_V], bool: ['open', 'auto-commit'] };
const COMMAND_FLAGS = {
  init: { value: ['title', 'owner', 'notify', ...NOTIFY_OPTS, ...RENDER_V], bool: ['force', ...RENDER_B] },
  start: { value: ['title', 'owner', 'notify', ...SERVE_OPTS.value], bool: ['force', 'no-hub', ...SERVE_OPTS.bool] },
  serve: SERVE_OPTS,
  status: { value: [], bool: ['json'] },
  comment: { value: ['author', 'body', 'anchor', 'suggest', 'mention', ...RENDER_V], bool: RENDER_B },
  reply: { value: ['id', 'author', 'body', ...RENDER_V], bool: RENDER_B },
  resolve: { value: ['id', ...RENDER_V], bool: RENDER_B },
  dismiss: { value: ['id', ...RENDER_V], bool: RENDER_B },
  reopen: { value: ['id', ...RENDER_V], bool: RENDER_B },
  address: { value: ['id', 'body', ...RENDER_V], bool: RENDER_B },
  accept: { value: ['id', ...RENDER_V], bool: RENDER_B },
  seen: { value: ['as', ...RENDER_V], bool: RENDER_B },
  render: { value: [...RENDER_V, 'as'], bool: RENDER_B },
  gallery: { value: ['out', 'port', 'hub-port'], bool: ['open', 'bundle', 'serve', 'live-links'] },
  summary: { value: ['role', 'file', 'json', ...RENDER_V], bool: RENDER_B },
  prereview: { value: ['role', 'file', 'json', ...RENDER_V], bool: RENDER_B },
  pending: { value: [], bool: ['json'] },
  commit: { value: ['message', 'm'], bool: ['push'] },
  pr: { value: ['title', 'body', 'branch'], bool: [] },
  pull: { value: ['pr', ...RENDER_V], bool: RENDER_B },
  hash: { value: [], bool: [] },
  share: { value: ['title'], bool: ['confirm'] },
  mcp: { value: [], bool: ['json'] },
  blocks: { value: [], bool: ['all'] },
  'backfill-src': { value: ['summary'], bool: [] },
  doctor: { value: [], bool: ['json'] },
};
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
function validateFlags(cmd) {
  const spec = COMMAND_FLAGS[cmd];
  if (!spec) return;   // help / unknown-command paths keep their own handling
  const value = new Set(['in', 'sidecar', ...(spec.value || [])]);
  const bool = new Set(spec.bool || []);
  const all = [...value, ...bool];
  for (let i = 3; i < process.argv.length; i++) {   // argv[2] is the command (or bare .md path)
    const a = process.argv[i];
    if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }   // `seal <cmd> --help` shows usage
    if (!a.startsWith('--') || a === '--') continue;   // positionals, single-dash (-m), bare -- pass through
    const name = a.slice(2);
    if (value.has(name)) { i++; continue; }   // skip this flag's value token
    if (bool.has(name)) continue;
    // nearest accepted flag: prefix match first, then a small edit distance
    const pref = all.filter((c) => (c.startsWith(name) && name.length >= 3) || (name.startsWith(c) && c.length >= 3));
    let best = null, bd = Infinity;
    for (const cand of all) { const d = levenshtein(name, cand); if (d < bd) { bd = d; best = cand; } }
    const hint = pref.length ? pref[0] : (bd <= 2 ? best : null);
    die(`unknown option '--${name}'${hint ? ` — did you mean '--${hint}'?` : ''}`);
  }
}

async function run() {
  const cmd0 = process.argv[2];
  // `seal <doc.md>` (bare path) is shorthand for `start`.
  const cmd = (cmd0 && /\.md$/i.test(cmd0) && !cmd0.startsWith('-')) ? 'start' : cmd0;
  validateFlags(cmd);
  try {
    switch (cmd) {
      case 'start': await cmdStart(); break;
      case 'init': cmdInit(); break;
      case 'status': cmdStatus(); break;
      case 'comment': cmdComment(); break;
      case 'reply': cmdReply(); break;
      case 'resolve': case 'dismiss': cmdSetStatus('resolved'); break;
      case 'reopen': cmdSetStatus('open'); break;
      case 'address': cmdAddress(); break;
      case 'accept': cmdAccept(); break;
      case 'seen': cmdSeen(); break;
      case 'render': cmdRender(); break;
      case 'gallery': cmdGallery(); break;
      case 'serve': cmdServe(); break;
      case 'summary': cmdSummary(); break;
      case 'prereview': cmdPrereview(); break;
      case 'pending': cmdPending(); break;
      case 'commit': cmdCommit(); break;
      case 'pr': cmdPR(); break;
      case 'pull': cmdPull(); break;
      case 'hash': cmdHash(); break;
      case 'share': cmdShare().catch((e) => die(String(e.message || e))); break;
      case 'mcp': cmdMcp(); break;
      case 'blocks': cmdBlocks(); break;
      case 'backfill-src': cmdBackfill(); break;
      case 'doctor': cmdDoctor(); break;
      case '--help': case '-h': case 'help': console.log(USAGE); process.exit(0);
      default:
        if (cmd) console.error(`seal: unknown command '${cmd0}'\n`);
        console.error(USAGE);
        process.exit(cmd ? 1 : 0);
    }
  } catch (e) { die(String(e.message || e)); }
}

let invokedDirectly = false;
try {
  invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
} catch {
  // A `bun build --compile` standalone binary: process.argv[1] is a virtual
  // /$bunfs path with no real inode, so realpathSync throws. In that build seal
  // IS the entrypoint, so run directly.
  invokedDirectly = import.meta.url.includes('/$bunfs/') || typeof Bun !== 'undefined';
}
if (invokedDirectly) run();
