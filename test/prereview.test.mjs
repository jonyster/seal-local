// ============================================================================
// AI pre-review (Feature: structured role-rubric findings before humans read):
//   - `prereview` (cmdPrereview): validation (severity whitelist, title required,
//     cap 12, src gated against real block ids), upsert into
//     <doc>.seal.prereview.json, --file / --json / stdin input paths.
//   - `pending` (cmdPending): pending_prereviews surfacing, backward-compatible
//     `pending` shape (summary requests untouched by prereview lines).
//   - serve: GET/POST /api/prereview (ready / queue + generating + SEAL_EVENT).
//   - render: the Pre-review panel (chips, severity tags, jump targets) in both
//     the baked page and prereviewReadyInner directly (pure-module layer).
//   - MCP: the seal_prereview tool wrapping the CLI.
//
// APPEND-ONLY. Imports the shared harness, defines only local helpers here.
// ============================================================================
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { initWorkspace, runSeal, SEAL, SCRIPTS, sealToken } from './helper.mjs';
import { prereviewReadyInner } from '../skills/seal-review/scripts/render-core.mjs';

// ---------------------------------------------------------------------------
// local helpers (NOT added to the shared harness — parallel authors race on it)
// ---------------------------------------------------------------------------

const FINDINGS = {
  findings: [
    { severity: 'blocker', title: 'No success metrics', detail: 'Goals section names no measurable outcome.', src: 'blk-3' },
    { severity: 'warn', title: 'Anchor drift risk unmitigated', detail: 'Risks names the drift but no mitigation.', src: 'blk-6' },
    { severity: 'note', title: 'No glossary', detail: 'Terms like "sidecar" are undefined.' },
  ],
};

function seedPrereview(ws, role = 'Eng Lead', body = FINDINGS) {
  const res = runSeal(['prereview', '--in', ws.doc, '--role', role, '--json', JSON.stringify(body)], { cwd: ws.dir });
  assert.equal(res.code, 0, res.stderr);
  return res;
}

// Spawn `seal serve`, wait for the listener, run fn, guarantee kill (same shape
// as the other serve test files — deliberately duplicated, not shared).
async function withServe(ws, extraArgs, fn) {
  const port = 14000 + Math.floor(Math.random() * 50000);
  const child = spawn(process.execPath, [SEAL, 'serve', '--in', ws.doc, '--port', String(port), ...(extraArgs || [])], {
    cwd: ws.dir,
    env: { ...process.env, CI: '1', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    if (/live review at/.test(stderr) || /seal serve/.test(stderr)) {
      try { await fetch(base + '/api/state'); ready = true; break; } catch { /* not up yet */ }
    }
    if (child.exitCode != null) break;
    await delay(50);
  }
  try {
    if (!ready) throw new Error(`serve never came up. stderr=${stderr} stdout=${stdout}`);
    return await fn({ base, child, getStdout: () => stdout });
  } finally {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    await delay(20);
  }
}

const jpost = async (base, path, body) => {
  const token = await sealToken(base);
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seal-token': token }, body: JSON.stringify(body || {}) });
  return { status: r.status, json: await r.json().catch(() => null) };
};

// ===========================================================================
// prereview (cmdPrereview) — validation + persistence
// ===========================================================================

test('prereview --json validates and writes <doc>.seal.prereview.json', () => {
  const ws = initWorkspace();
  try {
    const res = seedPrereview(ws);
    assert.equal(res.json.action, 'prereview');
    assert.equal(res.json.role, 'Eng Lead');
    assert.equal(res.json.findings, 3);
    assert.ok(ws.exists('doc.seal.prereview.json'), 'prereview json file created');
    const saved = JSON.parse(ws.read('doc.seal.prereview.json'));
    assert.ok(Array.isArray(saved.roles), 'roles is an array');
    assert.equal(saved.roles.length, 1);
    const role = saved.roles[0];
    assert.equal(role.role, 'Eng Lead');
    assert.match(role.source_hash, /^[0-9a-f]{64}$/, 'source_hash pins the doc version');
    assert.equal(role.findings.length, 3);
    assert.deepEqual(role.findings[0], { severity: 'blocker', title: 'No success metrics', detail: 'Goals section names no measurable outcome.', src: 'blk-3' });
  } finally { ws.cleanup(); }
});

test('prereview rejects an unknown severity (fail-loud, no file)', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['prereview', '--in', ws.doc, '--role', 'PM', '--json',
      JSON.stringify({ findings: [{ severity: 'critical', title: 'x' }] })], { cwd: ws.dir });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /severity must be one of blocker\/warn\/note/);
    assert.ok(!ws.exists('doc.seal.prereview.json'), 'no prereview file on invalid input');
  } finally { ws.cleanup(); }
});

test('prereview rejects a finding without a title', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['prereview', '--in', ws.doc, '--role', 'PM', '--json',
      JSON.stringify({ findings: [{ severity: 'note', title: '  ' }] })], { cwd: ws.dir });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /non-empty title/);
  } finally { ws.cleanup(); }
});

test('prereview rejects a body without a findings array', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['prereview', '--in', ws.doc, '--role', 'PM', '--json', '{"items":[]}'], { cwd: ws.dir });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /"findings"/);
  } finally { ws.cleanup(); }
});

test('prereview with invalid JSON fails loud', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['prereview', '--in', ws.doc, '--role', 'PM', '--json', '{nope'], { cwd: ws.dir });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /pre-review JSON invalid/);
  } finally { ws.cleanup(); }
});

test('prereview without --role fails loud', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['prereview', '--in', ws.doc, '--json', '{"findings":[]}'], { cwd: ws.dir });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /--role/);
  } finally { ws.cleanup(); }
});

test('prereview caps findings at 12', () => {
  const ws = initWorkspace();
  try {
    const many = { findings: Array.from({ length: 15 }, (_, i) => ({ severity: 'note', title: `finding ${i}` })) };
    const res = seedPrereview(ws, 'QA', many);
    assert.equal(res.json.findings, 12, 'reported count is capped');
    const role = JSON.parse(ws.read('doc.seal.prereview.json')).roles[0];
    assert.equal(role.findings.length, 12, 'stored count is capped');
  } finally { ws.cleanup(); }
});

test('prereview drops a src that names no real block, keeps a valid one', () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws, 'QA', { findings: [
      { severity: 'warn', title: 'good src', src: 'blk-1' },
      { severity: 'warn', title: 'bogus src', src: 'blk-999' },
    ] });
    const [good, bogus] = JSON.parse(ws.read('doc.seal.prereview.json')).roles[0].findings;
    assert.equal(good.src, 'blk-1', 'valid block id kept');
    assert.equal(bogus.src, undefined, 'unknown block id dropped');
  } finally { ws.cleanup(); }
});

test('prereview normalizes severity case and accepts a bare findings array', () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws, 'QA', [{ severity: 'BLOCKER', title: 'shouty' }]);
    const role = JSON.parse(ws.read('doc.seal.prereview.json')).roles[0];
    assert.equal(role.findings[0].severity, 'blocker');
  } finally { ws.cleanup(); }
});

test('prereview upsert REPLACES an existing role (case-insensitive)', () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws, 'Eng Lead', { findings: [{ severity: 'note', title: 'v1' }] });
    seedPrereview(ws, 'eng lead', { findings: [{ severity: 'note', title: 'v2' }] });
    const roles = JSON.parse(ws.read('doc.seal.prereview.json')).roles;
    assert.equal(roles.length, 1, 'replaced, not duplicated');
    assert.equal(roles[0].findings[0].title, 'v2');
  } finally { ws.cleanup(); }
});

test('prereview reads the body from --file and from stdin', () => {
  const ws = initWorkspace();
  try {
    ws.write('pre.json', JSON.stringify({ findings: [{ severity: 'warn', title: 'from a file' }] }));
    const f = runSeal(['prereview', '--in', ws.doc, '--role', 'Legal', '--file', 'pre.json'], { cwd: ws.dir });
    assert.equal(f.code, 0, f.stderr);
    const s = runSeal(['prereview', '--in', ws.doc, '--role', 'CTO'], {
      cwd: ws.dir, input: JSON.stringify({ findings: [{ severity: 'note', title: 'piped in' }] }),
    });
    assert.equal(s.code, 0, s.stderr);
    const roles = JSON.parse(ws.read('doc.seal.prereview.json')).roles;
    assert.equal(roles.find((r) => r.role === 'Legal').findings[0].title, 'from a file');
    assert.equal(roles.find((r) => r.role === 'CTO').findings[0].title, 'piped in');
  } finally { ws.cleanup(); }
});

// ===========================================================================
// pending — pending_prereviews (backward-compatible shape)
// ===========================================================================

test('pending surfaces pending_prereviews separately, leaving `pending` untouched', () => {
  const ws = initWorkspace();
  try {
    ws.write('doc.seal.requests.jsonl',
      JSON.stringify({ role: 'Eng Lead' }) + '\n' +
      JSON.stringify({ kind: 'prereview', role: 'Security' }) + '\n' +
      JSON.stringify({ kind: 'prereview', role: 'security' }) + '\n');
    const res = runSeal(['pending', '--in', ws.doc], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(res.json.pending, ['Eng Lead'], 'prereview lines never leak into pending');
    assert.deepEqual(res.json.pending_prereviews, ['Security'], 'deduped case-insensitively');
  } finally { ws.cleanup(); }
});

test('pending omits prereview roles already fulfilled (fuzzy findRole)', () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws, 'Engineering Lead');
    ws.write('doc.seal.requests.jsonl',
      JSON.stringify({ kind: 'prereview', role: 'Eng' }) + '\n' +
      JSON.stringify({ kind: 'prereview', role: 'Security' }) + '\n');
    const res = runSeal(['pending', '--in', ws.doc], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(res.json.pending_prereviews, ['Security']);
  } finally { ws.cleanup(); }
});

test('pending with no requests file reports empty pending_prereviews', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['pending', '--in', ws.doc], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(res.json.pending_prereviews, []);
  } finally { ws.cleanup(); }
});

// A regenerate request for an ALREADY-generated role must re-surface once the doc drifted
// (stored findings now stale), so a missed live prereview_request event can't strand the
// regenerate — the /api/prereview handler queues `{kind:'prereview',regenerate:true}`.
test('pending re-enqueues a prereview regenerate when the stored findings are stale', () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws, 'Eng Lead');                 // findings pinned to the current doc
    ws.write('doc.md', ws.read('doc.md') + '\n\n## New section\n\nDrifted content.\n'); // doc drifts → findings stale
    ws.write('doc.seal.requests.jsonl',
      JSON.stringify({ kind: 'prereview', role: 'Eng Lead' }) + '\n' +          // earlier plain request
      JSON.stringify({ kind: 'prereview', role: 'Eng Lead', regenerate: true }) + '\n'); // then a regenerate
    const res = runSeal(['pending', '--in', ws.doc], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(res.json.pending_prereviews, ['Eng Lead'], 'a regenerate re-surfaces a generated-but-stale role');
  } finally { ws.cleanup(); }
});

// A persisted regenerate line must NOT keep a role perpetually pending: once the findings
// match the live doc (nothing to regenerate), the role drops out of pending_prereviews.
test('pending does not re-enqueue a prereview regenerate whose findings already match the live doc', () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws, 'Eng Lead');                 // findings pinned to the current (un-drifted) doc
    ws.write('doc.seal.requests.jsonl',
      JSON.stringify({ kind: 'prereview', role: 'Eng Lead', regenerate: true }) + '\n');
    const res = runSeal(['pending', '--in', ws.doc], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(res.json.pending_prereviews, [], 'a fulfilled regenerate does not stay pending');
  } finally { ws.cleanup(); }
});

// ===========================================================================
// serve — /api/prereview
// ===========================================================================

test('serve: GET /api/prereview returns stored findings, else status none', async () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws);
    await withServe(ws, [], async ({ base }) => {
      const ready = await fetch(base + '/api/prereview?role=Eng%20Lead').then((r) => r.json());
      assert.equal(ready.status, 'ready');
      assert.equal(ready.role, 'Eng Lead');
      assert.equal(ready.findings.length, 3);
      const none = await fetch(base + '/api/prereview?role=Security').then((r) => r.json());
      assert.equal(none.status, 'none');
      assert.deepEqual(none.available, ['Eng Lead']);
    });
  } finally { ws.cleanup(); }
});

test('serve: POST /api/prereview queues a kind:prereview request + emits prereview_request', async () => {
  const ws = initWorkspace();
  try {
    await withServe(ws, [], async ({ base, getStdout }) => {
      const gen = await jpost(base, '/api/prereview', { role: 'Security' });
      assert.equal(gen.json.status, 'generating');
      assert.equal(gen.json.role, 'Security');
      assert.ok(ws.exists('doc.seal.requests.jsonl'), 'request persisted to jsonl');
      const line = JSON.parse(ws.read('doc.seal.requests.jsonl').trim().split('\n').at(-1));
      assert.equal(line.kind, 'prereview');
      assert.equal(line.role, 'Security');
      await delay(50);
      assert.match(getStdout(), /SEAL_EVENT .*"type":"prereview_request"/, 'event streamed to stdout');
      assert.match(getStdout(), /seal prereview --in/, 'hint tells the agent the exact command');
    });
  } finally { ws.cleanup(); }
});

test('serve: POST /api/prereview with stored findings answers ready; regenerate re-queues', async () => {
  const ws = initWorkspace();
  try {
    seedPrereview(ws);
    await withServe(ws, [], async ({ base }) => {
      const hit = await jpost(base, '/api/prereview', { role: 'Eng Lead' });
      assert.equal(hit.json.status, 'ready');
      assert.equal(hit.json.findings.length, 3);
      assert.ok(!ws.exists('doc.seal.requests.jsonl'), 'no queue write for a ready role');
      const re = await jpost(base, '/api/prereview', { role: 'Eng Lead', regenerate: true });
      assert.equal(re.json.status, 'generating');
      const line = JSON.parse(ws.read('doc.seal.requests.jsonl').trim().split('\n').at(-1));
      assert.equal(line.kind, 'prereview');
      assert.equal(line.regenerate, true);
    });
  } finally { ws.cleanup(); }
});

test('serve: page bakes the Pre-review panel for the default role; empty role shows the request affordance', async () => {
  const ws = initWorkspace();
  try {
    // give the prereview role a summary so it becomes the page's default role
    runSeal(['summary', '--in', ws.doc, '--role', 'Eng Lead', '--json', JSON.stringify({ lead: 'x' })], { cwd: ws.dir });
    seedPrereview(ws);
    await withServe(ws, [], async ({ base }) => {
      const page = await fetch(base + '/').then((r) => r.text());
      assert.match(page, /pr-k">Pre-review</, 'panel header baked');
      assert.match(page, /1 blocker/, 'severity chip counts');
      assert.match(page, /1 warning/, 'warn chip pluralized noun');
      assert.match(page, /No success metrics/, 'finding title rendered');
      assert.match(page, /pr-item blocker hassrc" data-src="blk-3"/, 'jump target wired to the block id');
      assert.match(page, /pr-req/, 'request affordance shipped for role switches');
    });
  } finally { ws.cleanup(); }
});

test('serve: a stored-but-clean prereview shows the clean panel, not the request loop', async () => {
  const ws = initWorkspace();
  try {
    runSeal(['summary', '--in', ws.doc, '--role', 'Eng Lead', '--json', JSON.stringify({ lead: 'x' })], { cwd: ws.dir });
    seedPrereview(ws, 'Eng Lead', { findings: [] });
    await withServe(ws, [], async ({ base }) => {
      const page = await fetch(base + '/').then((r) => r.text());
      // The rendered #preReview div is the clean panel — not the request affordance
      // (whose pr-empty/pr-req markup still ships as a JS constant for role switches).
      assert.match(page, /id="preReview"><div class="pr-hd"><span class="pr-k">Pre-review<\/span><\/div><div class="pr-clear">/, 'clean panel baked into the default role slot');
      assert.match(page, /came back clean/, 'clean-state copy present');
    });
  } finally { ws.cleanup(); }
});

test('serve: page with NO stored prereview shows the Run AI pre-review button', async () => {
  const ws = initWorkspace();
  try {
    await withServe(ws, [], async ({ base }) => {
      const page = await fetch(base + '/').then((r) => r.text());
      assert.match(page, /Run AI pre-review/, 'request affordance baked in serve mode');
    });
  } finally { ws.cleanup(); }
});

// ===========================================================================
// render — static export + prereviewReadyInner (pure module)
// ===========================================================================

test('static render bakes findings but never the request button', () => {
  const ws = initWorkspace();
  try {
    runSeal(['summary', '--in', ws.doc, '--role', 'Eng Lead', '--json', JSON.stringify({ lead: 'x' })], { cwd: ws.dir });
    seedPrereview(ws);
    runSeal(['render', '--in', ws.doc], { cwd: ws.dir });
    const html = ws.read('doc.review.html');
    assert.match(html, /pr-k">Pre-review</, 'panel present in the static export');
    assert.match(html, /No success metrics/, 'findings baked');
    assert.ok(!/Run AI pre-review/.test(html), 'a frozen page cannot request generation');
  } finally { ws.cleanup(); }
});

test('prereviewReadyInner: chips count per severity, jump attrs only with src', () => {
  const inner = prereviewReadyInner({ role: 'QA', findings: [
    { severity: 'blocker', title: 'A', detail: 'd1', src: 'blk-1' },
    { severity: 'blocker', title: 'B' },
    { severity: 'note', title: 'C', detail: '' },
  ] });
  assert.match(inner, /2 blockers/, 'blocker chip pluralized');
  assert.match(inner, /1 note/, 'note chip');
  assert.ok(!/warning/.test(inner), 'no chip for an absent severity');
  assert.match(inner, /data-src="blk-1"/, 'src finding gets the jump target');
  assert.equal((inner.match(/data-src=/g) || []).length, 1, 'src-less findings get none');
  assert.match(inner, /pr-sev blocker/, 'severity tag class');
});

test('prereviewReadyInner: clean stored pre-review renders the clean-state panel', () => {
  const clean = prereviewReadyInner({ findings: [] });
  assert.match(clean, /pr-k">Pre-review</, 'clean panel keeps the header');
  assert.match(clean, /pr-clear/, 'clean-state card present');
  assert.match(clean, /came back clean/, 'clean-state copy (hosted parity)');
  assert.ok(!/pr-list/.test(clean), 'no findings list on a clean panel');
});

test('prereviewReadyInner: drops malformed findings; a null pre-review renders nothing', () => {
  assert.equal(prereviewReadyInner(null), '');
  assert.equal(prereviewReadyInner(undefined), '');
  const inner = prereviewReadyInner({ findings: [
    { severity: 'critical', title: 'bad severity' },
    { severity: 'warn', title: '' },
    { severity: 'warn', title: 'kept' },
  ] });
  assert.match(inner, /kept/);
  assert.ok(!/bad severity/.test(inner), 'unknown severity filtered');
  assert.match(inner, /1 warning/, 'only the valid finding counted');
});

test('prereviewReadyInner escapes HTML in titles and src', () => {
  const inner = prereviewReadyInner({ findings: [
    { severity: 'note', title: '<script>x</script>', src: '"><img>' },
  ] });
  assert.ok(!/<script>/.test(inner), 'title escaped');
  assert.ok(!/"><img>/.test(inner), 'src escaped');
});

// ===========================================================================
// MCP — seal_prereview tool
// ===========================================================================

test('mcp: seal_prereview writes findings via the CLI; invalid severity errors', async () => {
  const MCP = join(SCRIPTS, 'mcp.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'seal-mcp-pre-'));
  const doc = join(dir, 'spec.md');
  writeFileSync(doc, '# Spec\n\n## Goals\nShip the thing without breaking prod.\n');
  execFileSync(process.execPath, [SEAL, 'init', '--in', doc], { env: { ...process.env, CI: '1' } });

  const srv = spawn(process.execPath, [MCP], { env: { ...process.env, SEAL_ROOT: dir, CI: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '', nextId = 0;
  srv.stdout.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg); pending.delete(msg.id);
    }
  });
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = ++nextId;
    pending.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.delete(id)) rej(new Error(`timeout: ${method}`)); }, 20000);
  });

  try {
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    const { tools } = await rpc('tools/list');
    assert.ok(tools.some((t) => t.name === 'seal_prereview'), 'tool listed');

    const ok = await rpc('tools/call', { name: 'seal_prereview', arguments: {
      doc: 'spec.md', role: 'Eng Lead',
      findings: [{ severity: 'blocker', title: 'No rollback plan', detail: 'Goals promises prod safety with no rollback.', src: 'blk-1' }],
    } });
    assert.equal(ok.isError ?? false, false, `errored: ${ok.content?.[0]?.text}`);
    assert.equal(ok.structuredContent.role, 'Eng Lead');
    assert.equal(ok.structuredContent.findings, 1);
    const saved = JSON.parse(execFileSync(process.execPath, ['-e',
      `process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(dir, 'spec.seal.prereview.json'))}, 'utf8'))`], { encoding: 'utf8' }));
    assert.equal(saved.roles[0].findings[0].src, 'blk-1');

    const bad = await rpc('tools/call', { name: 'seal_prereview', arguments: {
      doc: 'spec.md', role: 'Eng Lead', findings: [{ severity: 'fatal', title: 'x' }],
    } });
    assert.equal(bad.isError, true, 'invalid severity must error');
    assert.match(bad.content[0].text, /severity/);

    const noRole = await rpc('tools/call', { name: 'seal_prereview', arguments: { doc: 'spec.md', role: ' ', findings: [] } });
    assert.equal(noRole.isError, true, 'blank role rejected');
  } finally {
    srv.kill();
  }
});
