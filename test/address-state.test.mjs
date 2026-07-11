// The 'addressed' comment state — the agent loop closer. Reviewer files a
// comment -> agent fixes the doc + `seal address` -> the human sees "Addressed
// by agent" and Confirms (resolve) or Reopens. Covers: the CLI transition, the
// agent-note thread reply, status counts, the rendered badge/buttons (serve vs
// static), and the /api/address serve endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { SEAL, makeWorkspace, runSeal, sealToken } from './helper.mjs';
import { renderReviewPage } from '../skills/seal-review/scripts/render-core.mjs';

function readSidecarRaw(ws) { return readFileSync(ws.sidecar, 'utf8'); }
function commentRecords(raw) {
  const out = [];
  for (const m of raw.matchAll(/```json seal:comment\n([\s\S]*?)\n```/g)) out.push(JSON.parse(m[1]));
  return out;
}

// ---- CLI: address / confirm / reopen ---------------------------------------
test('address flips a comment to addressed; resolve confirms; reopen reverts', () => {
  const ws = makeWorkspace({ git: true });
  try {
    runSeal(['init', '--in', ws.doc, '--no-render'], { cwd: ws.dir });
    const c = runSeal(['comment', '--in', ws.doc, '--body', 'fix the goals section', '--no-render'], { cwd: ws.dir });
    const id = c.json.id;

    const a = runSeal(['address', '--in', ws.doc, '--id', id, '--no-render'], { cwd: ws.dir });
    assert.equal(a.code, 0, a.stderr);
    assert.equal(a.json.action, 'address');
    assert.equal(commentRecords(readSidecarRaw(ws))[0].status, 'addressed');

    let st = runSeal(['status', '--in', ws.doc, '--json'], { cwd: ws.dir });
    assert.equal(st.json.comments.open, 0, 'addressed is not open');
    assert.equal(st.json.comments.addressed, 1);
    assert.equal(st.json.comments.resolved, 0, 'addressed is not resolved either');

    // human reopens: back in front of the agent
    runSeal(['reopen', '--in', ws.doc, '--id', id, '--no-render'], { cwd: ws.dir });
    assert.equal(commentRecords(readSidecarRaw(ws))[0].status, 'open');

    // agent addresses again, human confirms via resolve
    runSeal(['address', '--in', ws.doc, '--id', id, '--no-render'], { cwd: ws.dir });
    runSeal(['resolve', '--in', ws.doc, '--id', id, '--no-render'], { cwd: ws.dir });
    assert.equal(commentRecords(readSidecarRaw(ws))[0].status, 'resolved');
    st = runSeal(['status', '--in', ws.doc, '--json'], { cwd: ws.dir });
    assert.equal(st.json.comments.addressed, 0);
    assert.equal(st.json.comments.resolved, 1);
  } finally { ws.cleanup(); }
});

test('address --body appends an agent thread reply before flipping the status', () => {
  const ws = makeWorkspace({ git: true });
  try {
    runSeal(['init', '--in', ws.doc, '--no-render'], { cwd: ws.dir });
    const c = runSeal(['comment', '--in', ws.doc, '--body', 'needs a source', '--no-render'], { cwd: ws.dir });
    const a = runSeal(['address', '--in', ws.doc, '--id', c.json.id, '--body', 'added the citation in Risks', '--no-render'], { cwd: ws.dir });
    assert.equal(a.code, 0, a.stderr);

    const cm = commentRecords(readSidecarRaw(ws))[0];
    assert.equal(cm.status, 'addressed');
    assert.equal(cm.thread.length, 1);
    assert.equal(cm.thread[0].author, 'agent');
    assert.equal(cm.thread[0].body, 'added the citation in Risks');
  } finally { ws.cleanup(); }
});

test('address on a non-existent id fails loud and leaves the sidecar alone', () => {
  const ws = makeWorkspace({ git: true });
  try {
    runSeal(['init', '--in', ws.doc, '--no-render'], { cwd: ws.dir });
    const before = readSidecarRaw(ws);
    const r = runSeal(['address', '--in', ws.doc, '--id', 'c_nope_zzzz', '--no-render'], { cwd: ws.dir });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /no comment with id/i);
    assert.equal(readSidecarRaw(ws), before);
  } finally { ws.cleanup(); }
});

// ---- render: badge, Confirm/Reopen, count line ------------------------------
function minimalOpts(overrides = {}) {
  return {
    title: 'My Spec',
    srcName: 'spec.md',
    mdRaw: '# My Spec\n\nA paragraph of content.\n\n## Section One\n\nBody.',
    contentHash: 'abcdef0123456789',
    wordCount: 9,
    roles: [],
    curatedRoles: [],
    comments: [],
    ...overrides,
  };
}

test('serve mode: addressed card shows the badge + Confirm/Reopen; count line renders', () => {
  const cmt = [
    { id: 'c_1', author: 'ana', body: 'fix this', status: 'addressed' },
    { id: 'c_2', author: 'bob', body: 'also this', status: 'addressed' },
    { id: 'c_3', author: 'cat', body: 'open one', status: 'open' },
  ];
  const html = renderReviewPage(minimalOpts({ mode: 'serve', comments: cmt }));
  assert.ok(html.includes('Addressed by agent'), 'badge renders');
  assert.ok(html.includes('data-confirm="c_1"'), 'addressed card offers Confirm');
  assert.ok(html.includes('data-reopen="c_1"'), 'addressed card offers Reopen');
  assert.ok(!html.includes('data-dismiss="c_1"'), 'addressed card drops Dismiss');
  assert.ok(!html.includes('data-confirm="c_3"'), 'open card has no Confirm');
  assert.ok(html.includes('2 addressed · awaiting your confirmation'), 'rail count line');
  assert.ok(html.includes("'/api/resolve'"), 'Confirm posts to the existing resolve endpoint');
});

test('static export: addressed badge renders but no Confirm/Reopen buttons', () => {
  const cmt = [{ id: 'c_1', author: 'ana', body: 'fix this', status: 'addressed' }];
  const html = renderReviewPage(minimalOpts({ mode: 'static', comments: cmt }));
  assert.ok(html.includes('Addressed by agent'), 'badge renders offline too');
  assert.ok(!html.includes('data-confirm='), 'no Confirm button in static export');
  assert.ok(!html.includes('data-reopen="c_1"'), 'no Reopen button in static export');
});

test('addressed suggestion card gets the addressed sg-badge', () => {
  const cmt = [{ id: 'c_1', author: 'cat', body: '', status: 'addressed', suggestion: 'new text', anchor: { quote: 'paragraph of content' }, anchor_status: 'here' }];
  const html = renderReviewPage(minimalOpts({ mode: 'serve', comments: cmt }));
  assert.ok(html.includes('<span class="sg-badge addr">addressed</span>'));
});

test('no addressed comments -> the count line is absent (container stays for live swap)', () => {
  const html = renderReviewPage(minimalOpts({ comments: [{ id: 'c_1', author: 'a', body: 'x', status: 'open' }] }));
  assert.ok(!html.includes('awaiting your confirmation'));
  assert.ok(html.includes('id="addrNote"'), 'empty container ships so liveRefresh can fill it');
});

// ---- serve: /api/address endpoint + page round-trip -------------------------
async function withServe(fn) {
  const ws = makeWorkspace({ git: true });
  runSeal(['init', '--in', ws.doc], { cwd: ws.dir });
  const port = 14000 + Math.floor(Math.random() * 50000);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SEAL, 'serve', '--in', ws.doc, '--port', String(port)], {
    cwd: ws.dir, env: { ...process.env, CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    if (/live review at|seal serve/.test(stderr)) { try { await fetch(base + '/api/state'); ready = true; break; } catch {} }
    if (child.exitCode != null) break;
    await delay(50);
  }
  try {
    if (!ready) throw new Error('serve never came up: ' + stderr);
    return await fn({ base, ws });
  } finally { try { child.kill('SIGKILL'); } catch {} await delay(20); ws.cleanup(); }
}

test('serve: /api/address marks addressed; Confirm (resolve) and Reopen round-trip', () => withServe(async ({ base, ws }) => {
  const token = await sealToken(base);
  const post = (path, body) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-seal-token': token }, body: JSON.stringify(body),
  }).then((r) => r.json());

  const c = await post('/api/comment', { author: 'ana', body: 'tighten the goals' });
  assert.equal(c.ok, true);

  const a = await post('/api/address', { id: c.id });
  assert.equal(a.ok, true);
  assert.equal(commentRecords(readFileSync(ws.sidecar, 'utf8'))[0].status, 'addressed');

  let html = await (await fetch(base + '/')).text();
  assert.ok(html.includes('Addressed by agent'), 'live page shows the badge');
  assert.ok(html.includes(`data-confirm="${c.id}"`), 'live page offers Confirm');
  assert.ok(html.includes('1 addressed · awaiting your confirmation'), 'live page shows the count line');

  // Reopen puts it back in the agent's court
  const ro = await post('/api/reopen', { id: c.id });
  assert.equal(ro.ok, true);
  assert.equal(commentRecords(readFileSync(ws.sidecar, 'utf8'))[0].status, 'open');

  // address again, then Confirm = the existing /api/resolve
  await post('/api/address', { id: c.id });
  const rs = await post('/api/resolve', { id: c.id });
  assert.equal(rs.ok, true);
  assert.equal(commentRecords(readFileSync(ws.sidecar, 'utf8'))[0].status, 'resolved');
  html = await (await fetch(base + '/')).text();
  assert.ok(!html.includes('awaiting your confirmation'), 'count line clears after confirmation');
}));
