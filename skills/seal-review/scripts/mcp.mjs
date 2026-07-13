#!/usr/bin/env node
// sealmd local MCP server — stdio, zero-dep. Mirrors the hosted /api/mcp tool
// names over local doc.md + doc.seal.md files so agents work unchanged against
// either backend. Deliberately absent (parity with plugin rules): seal_approve
// (never exists anywhere), seal_export_audit + share (hosted-only).
// Register: claude mcp add sealmd-local -- node <this file>
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), 'seal.mjs');
const ROOT = process.env.SEAL_ROOT || process.cwd();

const docPath = (a) => {
  if (!a.doc) throw new Error('missing required param: doc (path to the .md file)');
  const p = resolve(ROOT, a.doc);
  if (!p.endsWith('.md')) throw new Error('doc must be a .md file');
  // never let a tool write the sidecar/derived files directly, and keep every
  // doc under SEAL_ROOT — the server's whole authority boundary
  if (/\.seal\.md$/i.test(p)) throw new Error('doc must be the .md source, not the .seal.md sidecar');
  if (p !== ROOT && !p.startsWith(resolve(ROOT) + sep)) throw new Error('doc is outside SEAL_ROOT (' + ROOT + ')');
  return p;
};
const sidecarOf = (doc) => doc.replace(/\.md$/, '.seal.md');

function cli(args, { json = true } = {}) {
  let out;
  try {
    out = execFileSync(process.execPath, [ENGINE, ...args], {
      encoding: 'utf8', env: { ...process.env, CI: '1' }, maxBuffer: 16 * 1024 * 1024,
    });
  } catch (e) {
    // surface the CLI's own message, not execFileSync's generic "command failed"
    throw new Error(String(e.stderr || '').trim() || String(e.message || e));
  }
  if (!json) return out;
  const line = out.trim().split('\n').findLast((l) => l.startsWith('{'));
  return line ? JSON.parse(line) : {};
}

// sidecar records live in ```json seal:<kind> fences
function records(doc, kind) {
  const sp = sidecarOf(doc);
  if (!existsSync(sp)) return [];
  const re = new RegExp('```json seal:' + kind + '\\n([\\s\\S]*?)\\n```', 'g');
  const out = [];
  for (const m of readFileSync(sp, 'utf8').matchAll(re)) {
    try { out.push(JSON.parse(m[1])); } catch { /* skip corrupt record */ }
  }
  return out;
}

function feedback(doc) {
  const open = records(doc, 'comment').filter((c) => c.status === 'open');
  const shape = (c) => ({
    id: c.id, author: c.author, body: c.body, anchor: c.anchor?.quote ?? null,
    created_at: c.created_at,
    thread: (c.thread || []).map((t) => ({ author: t.author, body: t.body, created_at: t.created_at })),
  });
  return {
    source: { doc },
    open_comments: open.filter((c) => c.suggestion == null).map(shape),
    open_suggestions: open.filter((c) => c.suggestion != null).map((c) => ({ ...shape(c), proposed_text: c.suggestion })),
  };
}

const etagOf = (doc) => {
  const st = cli(['status', '--in', doc, '--json']);
  const last = records(doc, 'comment').map((c) => c.created_at).sort().at(-1) || '';
  return {
    etag: createHash('sha256').update(st.content_hash + JSON.stringify(st.comments) + last).digest('hex').slice(0, 16),
    st, last,
  };
};

const DOC_PROP = { doc: { type: 'string', description: 'Path to the reviewed .md file (absolute, or relative to SEAL_ROOT)' } };

const TOOLS = [
  {
    name: 'seal_list_docs',
    description: 'List local documents under review beneath SEAL_ROOT: title, open feedback counts, last update.',
    inputSchema: { type: 'object', properties: {} },
    run: () => {
      // zero-dep recursive scan (no /usr/bin/find — Windows has none)
      const found = [];
      const walk = (d, depth) => {
        if (depth > 12) return;
        let entries; try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
          const p = join(d, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (e.isFile() && /\.seal\.md$/i.test(e.name)) found.push(p);
        }
      };
      walk(resolve(ROOT), 0);
      const docs = found.map((sp) => {
        const doc = sp.replace(/\.seal\.md$/, '.md');
        const meta = records(doc, 'document')[0] || {};
        const cs = records(doc, 'comment');
        return { doc, title: meta.title || doc, owner: meta.owner || null, open_comments: cs.filter((c) => c.status === 'open').length, total_comments: cs.length };
      });
      return { docs, counts: { total: docs.length } };
    },
  },
  {
    name: 'seal_publish',
    description: 'Write the full Markdown as the document\'s new content — the agent\'s ONLY edit path. A new path CREATES the review (init). Existing comments stay anchored; the review page re-renders.',
    inputSchema: { type: 'object', properties: { ...DOC_PROP, markdown: { type: 'string', description: 'Full Markdown content' } }, required: ['doc', 'markdown'] },
    run: (a) => {
      const doc = docPath(a);
      const created = !existsSync(sidecarOf(doc));
      writeFileSync(doc, a.markdown);
      if (created) cli(['init', '--in', doc]);
      cli(['backfill-src', '--in', doc]);
      const st = cli(['status', '--in', doc, '--json']);
      return { content_hash: st.content_hash, html: st.html, created };
    },
  },
  {
    name: 'seal_doc_info',
    description: 'Metadata for one document: title, content hash, open/resolved feedback counts, rendered page path.',
    inputSchema: { type: 'object', properties: DOC_PROP, required: ['doc'] },
    run: (a) => cli(['status', '--in', docPath(a), '--json']),
  },
  {
    name: 'seal_feed',
    description: 'Cheap change-detector: feedback counts + etag. Pass the prior etag as if_none_match to get { unchanged: true } when nothing moved; call seal_get_feedback only on change.',
    inputSchema: { type: 'object', properties: { ...DOC_PROP, if_none_match: { type: 'string' } }, required: ['doc'] },
    run: (a) => {
      const doc = docPath(a);
      const { etag, st, last } = etagOf(doc);
      if (a.if_none_match && a.if_none_match === etag) return { unchanged: true, etag };
      return { etag, source: { doc }, counts: st.comments, last_activity_at: last || null };
    },
  },
  {
    name: 'seal_get_feedback',
    description: 'The OPEN human feedback (comments + suggested edits with proposed_text) on a document, so the agent can revise. Comments already marked addressed are excluded — do not re-fix them.',
    inputSchema: { type: 'object', properties: DOC_PROP, required: ['doc'] },
    run: (a) => feedback(docPath(a)),
  },
  {
    name: 'seal_get_blocks',
    description: 'The document\'s anchored blocks plus the full current markdown to revise from.',
    inputSchema: { type: 'object', properties: DOC_PROP, required: ['doc'] },
    run: (a) => {
      const doc = docPath(a);
      const b = cli(['blocks', '--in', doc, '--all']);
      return { source: { doc }, markdown: readFileSync(doc, 'utf8'), blocks: b.blocks || [] };
    },
  },
  {
    name: 'seal_reply',
    description: 'Post a disposition reply on a thread (reply_to = comment id), or a new anchored comment (anchor = exact doc text). Authored as "agent".',
    inputSchema: {
      type: 'object',
      properties: { ...DOC_PROP, body: { type: 'string' }, reply_to: { type: 'string', description: 'Comment id to reply to' }, anchor: { type: 'string', description: 'Exact text span to anchor a new comment to' } },
      required: ['doc', 'body'],
    },
    run: (a) => {
      const doc = docPath(a);
      const r = a.reply_to
        ? cli(['reply', '--in', doc, '--id', a.reply_to, '--body', a.body, '--author', 'agent'])
        : cli(['comment', '--in', doc, '--body', a.body, '--author', 'agent', ...(a.anchor ? ['--anchor', a.anchor] : [])]);
      return { comment_id: r.id, ok: r.ok };
    },
  },
  {
    name: 'seal_prereview',
    description: 'Write structured AI pre-review findings for one reviewer role — gaps, undefined terms, unresolved TODOs, contradictions, filtered through that role\'s lens. Replaces the role\'s previous findings; the review page shows them as the Pre-review panel. Max 12 findings; src (a blk-N id from seal_get_blocks) makes a finding click-to-jump.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DOC_PROP,
        role: { type: 'string', description: 'Reviewer role label, e.g. "Eng Lead"' },
        findings: {
          type: 'array',
          description: 'The findings, most severe first',
          items: {
            type: 'object',
            properties: {
              severity: { type: 'string', enum: ['blocker', 'warn', 'note'] },
              title: { type: 'string', description: 'One-line statement of the gap' },
              detail: { type: 'string', description: 'Why it matters for this role' },
              src: { type: 'string', description: 'Block id (blk-N) to jump to' },
            },
            required: ['severity', 'title'],
          },
        },
      },
      required: ['doc', 'role', 'findings'],
    },
    run: (a) => {
      if (!a.role || !String(a.role).trim()) throw new Error('missing required param: role');
      const r = cli(['prereview', '--in', docPath(a), '--role', String(a.role), '--json', JSON.stringify({ findings: a.findings })]);
      return { ok: r.ok, role: r.role, findings: r.findings };
    },
  },
  {
    name: 'seal_mark_addressed',
    description: 'Mark a comment thread addressed after fixing the doc (default) — the human then Confirms (resolves) or Reopens it on the review page. action "resolve" closes it outright; "reopen" reverses. Archives, never deletes.',
    inputSchema: {
      type: 'object',
      properties: { ...DOC_PROP, comment_id: { type: 'string' }, action: { type: 'string', enum: ['addressed', 'resolve', 'reopen'] } },
      required: ['doc', 'comment_id'],
    },
    run: (a) => {
      const action = a.action === 'resolve' || a.action === 'reopen' ? a.action : 'address';
      const r = cli([action, '--in', docPath(a), '--id', a.comment_id]);
      return { status: action === 'reopen' ? 'open' : action === 'resolve' ? 'resolved' : 'addressed', ok: r.ok };
    },
  },
];

// ---- MCP stdio plumbing (newline-delimited JSON-RPC 2.0) ----
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  line = line.trim();
  if (!line) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.method?.startsWith('notifications/')) return;
  const { id, method, params } = req;
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'sealmd-local', version: '0.1.0' },
      } });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    } else if (method === 'tools/call') {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) throw new Error(`unknown tool: ${params?.name}. Available: ${TOOLS.map((t) => t.name).join(', ')}`);
      const result = tool.run(params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false } });
    } else if (id != null) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (e) {
    if (id != null) send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(e.message || e) }], isError: true } });
  }
});
