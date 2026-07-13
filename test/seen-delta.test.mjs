// Re-review delta — "what changed since I last looked".
// - blockIds / seenDelta pure computation (content-addressed, ordinal-free ids)
// - `seal seen --as` writes a per-viewer marker on the sidecar state record (round-trip)
// - `seal render --as` bakes the banner + .chg highlights into the static page
// - serve: POST /api/seen records the marker; the page ships seenBoot + the Mark button
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { SEAL, initWorkspace, makeWorkspace, runSeal, sealToken } from './helper.mjs';
import { blockIds, blockInfos, seenDelta } from '../skills/seal-review/scripts/render-core.mjs';

const DOC_V1 = `# Title

## One
Alpha paragraph.

## Two
Beta paragraph.
`;
// v2: block 2 edited in place, blocks 5-6 added — v1's "Alpha paragraph." id
// disappears but its edited form ("Alpha paragraph edited.", same block type, high word
// overlap) pairs with it, so the edit counts as changed, NOT removed — mirroring hosted
// computeSeenDelta's similarity pairing.
const DOC_V2 = `# Title

## One
Alpha paragraph edited.

## Two
Beta paragraph.

## Three
Brand new section.
`;

const sidecarState = (ws) => {
  const m = readFileSync(ws.sidecar, 'utf8').match(/```json seal:state\n(.*)\n```/);
  assert.ok(m, 'sidecar has a seal:state record');
  return JSON.parse(m[1]);
};

// ---- pure computation -------------------------------------------------------

test('blockIds: stable, content-addressed, ordinal-free sha1(block source)', () => {
  const ids = blockIds(DOC_V1);
  assert.equal(ids.length, 5);
  assert.deepEqual(ids, blockIds(DOC_V1));
  assert.equal(ids[0], createHash('sha1').update('# Title', 'utf8').digest('hex'));
  assert.equal(ids[2], createHash('sha1').update('Alpha paragraph.', 'utf8').digest('hex'));
});

test('seenDelta: unchanged doc → no changed blocks, nothing removed', () => {
  const infos = blockInfos(DOC_V1);
  assert.deepEqual(seenDelta(infos, infos), { changed: [], removed: 0 });
});

test('seenDelta: edited + added blocks are changed; an in-place edit is not removed', () => {
  const d = seenDelta(blockInfos(DOC_V2), blockInfos(DOC_V1));
  assert.deepEqual(d.changed, [2, 5, 6]);
  assert.equal(d.removed, 0);
});

// A PURE in-place edit (no adds, no deletes) reads "1 block changed" with 0 removed,
// matching hosted: the vanished pre-edit block is paired to its edited form (same block
// type, high word overlap), so it is counted once as a change and never as a removal.
test('seenDelta: pure in-place edit is one changed, zero removed', () => {
  const edited = `# Title

## One
Alpha paragraph edited.

## Two
Beta paragraph.
`;
  const d = seenDelta(blockInfos(edited), blockInfos(DOC_V1));
  assert.deepEqual(d.changed, [2]);
  assert.equal(d.removed, 0);
});

test('seenDelta: deletion-only shows as removed, not changed', () => {
  const v1 = blockInfos(DOC_V1);
  assert.deepEqual(seenDelta(v1.slice(0, 4), v1), { changed: [], removed: 1 });
});

// A single MID-document insert must flag ONLY the new block, not the whole tail.
// Content-addressed ids are ordinal-free, so downstream blocks keep their ids when
// an earlier block shifts — matching hosted blockDiff (text-based) semantics.
test('seenDelta: mid-doc insert flags only the inserted block', () => {
  const inserted = `# Title

## One
Alpha paragraph.

Inserted middle paragraph.

## Two
Beta paragraph.
`;
  // blocks: 0 #Title, 1 ##One, 2 Alpha, 3 Inserted, 4 ##Two, 5 Beta
  const d = seenDelta(blockInfos(inserted), blockInfos(DOC_V1));
  assert.deepEqual(d.changed, [3]);
  assert.equal(d.removed, 0);
});

// A single MID-document delete must count exactly one removed and flag nothing changed,
// even though every following block's ordinal shifts up by one.
test('seenDelta: mid-doc delete is one removed, nothing changed', () => {
  const deleted = `# Title

## One

## Two
Beta paragraph.
`;
  // "Alpha paragraph." removed; ##Two + Beta shift up but keep their ids
  const d = seenDelta(blockInfos(deleted), blockInfos(DOC_V1));
  assert.deepEqual(d.changed, []);
  assert.equal(d.removed, 1);
});

// A real deletion masked by a same-slot insert is STILL counted, because seenDelta pairs
// by content (block type + word overlap), not by ordinal — pinned identically to hosted
// (packages/core/test/seen-delta.unit.test.js). The Retention EDIT pairs to its own new
// wording (high overlap) and cancels, but ## Scope + its body are dissimilar to the new
// ## Rollout blocks, so the genuine deletion (2 blocks) is surfaced, not masked.
test('seenDelta: a real deletion masked by a same-slot insert is still counted (edit + delete + insert)', () => {
  const seen = `# Payments PRD

## Retention
Records are kept for 30 days.

## Scope
Card + ACH.
`;
  const after = `# Payments PRD

## Retention
Records are kept for 90 days.

## Rollout
Phased by region.
`;
  const d = seenDelta(blockInfos(after), blockInfos(seen));
  assert.deepEqual(d.changed, [2, 3, 4]); // edited Retention para + ## Rollout + its para
  assert.equal(d.removed, 2); // ## Scope + its para, genuinely deleted (not masked by the refill)
});

// PURE delete+insert (NO in-place edit anywhere): a whole section is deleted and an
// appended section reuses the freed slots. The new blocks are dissimilar to the deleted
// ones, so neither cancels a removal — removed is the true 2. This is the exact case the
// hosted suite pins (same similarity-pairing algorithm), so the plugin stays covered
// identically and a silent change in the removed-count behavior fails here.
test('seenDelta: a whole section deleted + a dissimilar appended section counts both removals', () => {
  const seen = `# Doc

## Keep
Keep body.

## Gone
Gone body.
`;
  const after = `# Doc

## Keep
Keep body.

## New
New body.
`;
  const d = seenDelta(blockInfos(after), blockInfos(seen));
  assert.deepEqual(d.changed, [3, 4]); // ## New heading + its paragraph
  assert.equal(d.removed, 2); // ## Gone + its body, genuinely deleted (dissimilar to ## New)
});

// ---- CLI: seen marker round-trip -------------------------------------------

test('seal seen --as writes a per-viewer marker that round-trips the sidecar', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    const r = runSeal(['seen', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.action, 'seen');
    assert.equal(r.json.viewer, 'Dana');
    assert.equal(r.json.blocks, 5);

    const state = sidecarState(ws);
    assert.deepEqual(Object.keys(state), ['kind', 'status', 'content_hash', 'seen', 'updated_at']);
    assert.deepEqual(state.seen.Dana.block_ids, blockIds(DOC_V1));
    assert.equal(state.seen.Dana.content_hash, runSeal(['hash', '--in', ws.doc], { cwd: ws.dir }).json.content_hash);
    assert.match(state.seen.Dana.at, /^\d{4}-\d{2}-\d{2}T/);

    // a second viewer and a later mutation both preserve existing markers
    assert.equal(runSeal(['seen', '--in', ws.doc, '--as', 'Bob'], { cwd: ws.dir }).code, 0);
    assert.equal(runSeal(['comment', '--in', ws.doc, '--body', 'hi', '--author', 'x'], { cwd: ws.dir }).code, 0);
    const again = sidecarState(ws);
    assert.ok(again.seen.Dana && again.seen.Bob);
  } finally { ws.cleanup(); }
});

test('seal seen without --as fails loud', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    const r = runSeal(['seen', '--in', ws.doc], { cwd: ws.dir });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /viewer is required/);
  } finally { ws.cleanup(); }
});

// ---- static render: baked banner + highlights -------------------------------

test('render --as bakes the banner, chg classes and Next-change jump', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    assert.equal(runSeal(['seen', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    ws.write('doc.md', DOC_V2);
    assert.equal(runSeal(['render', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    const html = ws.read('doc.review.html');
    assert.match(html, /id="seenBanner"/);
    assert.match(html, /3 blocks changed since your last review<\/span>/);
    assert.match(html, /<p id="blk-2"[^>]*class="chg"/);
    assert.match(html, /<h2 id="blk-5"[^>]*class="chg"/);
    assert.ok(!/<p id="blk-4"[^>]*class="chg"/.test(html), 'unchanged block is not highlighted');
    assert.match(html, /id="seenNext"/);
    assert.ok(!/id="seenMark"/.test(html), 'static export has no Mark-as-reviewed button');
  } finally { ws.cleanup(); }
});

// A mid-doc insert must light up only the inserted block in the baked page, never the
// tail that merely shifted position — the render mirrors the pure seenDelta above.
test('render --as after a mid-doc insert highlights only the new block', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    assert.equal(runSeal(['seen', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    ws.write('doc.md', `# Title

## One
Alpha paragraph.

Inserted middle paragraph.

## Two
Beta paragraph.
`);
    assert.equal(runSeal(['render', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    const html = ws.read('doc.review.html');
    assert.match(html, /1 block changed since your last review/);
    assert.match(html, /<p id="blk-3"[^>]*class="chg"/);
    assert.ok(!/<h2 id="blk-4"[^>]*class="chg"/.test(html), 'shifted heading is not highlighted');
    assert.ok(!/<p id="blk-5"[^>]*class="chg"/.test(html), 'shifted paragraph is not highlighted');
  } finally { ws.cleanup(); }
});

// A pure-deletion delta (nothing changed, only removals) leads with the removal
// count — "0 blocks changed … (N removed)" reads as a non-event. Mirrors the hosted
// review-page.mjs banner and suppresses the Next-change button.
test('render --as after pure deletion leads with the removal count, no Next-change', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    assert.equal(runSeal(['seen', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    ws.write('doc.md', `# Title

## One
Alpha paragraph.
`);
    assert.equal(runSeal(['render', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    const html = ws.read('doc.review.html');
    assert.match(html, /id="seenBanner"/);
    assert.match(html, /2 blocks removed since your last review<\/span>/);
    assert.ok(!/0 blocks changed/.test(html), 'does not lead with a zero-changed count');
    assert.ok(!/id="seenNext"/.test(html), 'no Next-change button when nothing changed');
    assert.ok(!/class="chg"/.test(html), 'nothing highlighted on a pure deletion');
  } finally { ws.cleanup(); }
});

test('emitted page scripts are syntactically valid JS (incl. the seen client code)', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    assert.equal(runSeal(['seen', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    ws.write('doc.md', DOC_V2);
    assert.equal(runSeal(['render', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    const html = ws.read('doc.review.html');
    const scripts = [...html.matchAll(/<script(?: type="module")?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length >= 2, 'page has its inline scripts');
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    for (const s of scripts) assert.doesNotThrow(() => new AsyncFunction(s), 'inline script parses');
    assert.match(scripts[0], /function seenApply/);
    assert.match(scripts[0], /function seenNextJump/);
    assert.match(scripts[0], /function seenMarkReviewed/);
    // seenApply leads with the removal count on a pure-deletion delta (parity with the
    // static banner and hosted review-page.mjs), never "0 blocks changed".
    assert.match(scripts[0], /removed since your last review/);
  } finally { ws.cleanup(); }
});

test('render without --as (or for an unknown viewer) shows no banner', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    assert.equal(runSeal(['seen', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    ws.write('doc.md', DOC_V2);
    assert.equal(runSeal(['render', '--in', ws.doc], { cwd: ws.dir }).code, 0);
    assert.ok(!/id="seenBanner"/.test(ws.read('doc.review.html')));
    assert.equal(runSeal(['render', '--in', ws.doc, '--as', 'Nobody'], { cwd: ws.dir }).code, 0);
    assert.ok(!/id="seenBanner"/.test(ws.read('doc.review.html')));
  } finally { ws.cleanup(); }
});

test('render --as with an up-to-date marker shows no banner and no chg blocks', () => {
  const ws = initWorkspace({ content: DOC_V1 });
  try {
    assert.equal(runSeal(['seen', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    assert.equal(runSeal(['render', '--in', ws.doc, '--as', 'Dana'], { cwd: ws.dir }).code, 0);
    const html = ws.read('doc.review.html');
    assert.ok(!/id="seenBanner"/.test(html));
    assert.ok(!/class="chg/.test(html));
  } finally { ws.cleanup(); }
});

// ---- serve: /api/seen + client boot data ------------------------------------

async function withServe(fn) {
  const ws = makeWorkspace({ git: true, content: DOC_V1 });
  runSeal(['init', '--in', ws.doc], { cwd: ws.dir });
  const port = 14000 + Math.floor(Math.random() * 50000);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SEAL, 'serve', '--in', ws.doc, '--port', String(port)], {
    cwd: ws.dir, env: { ...process.env, CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
  // Poll /api/state directly (don't gate on a stderr banner) with a per-probe
  // AbortController so a hung connect can't block, and a generous deadline so a cold
  // start under load from this file's own earlier subprocess spawns isn't starved.
  let ready = false;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1000);
    try { await fetch(base + '/api/state', { signal: ac.signal }); ready = true; break; }
    catch { await delay(50); }
    finally { clearTimeout(t); }
  }
  try {
    if (!ready) throw new Error('serve never came up (exit=' + child.exitCode + '): ' + stderr);
    return await fn({ base, ws });
  } finally { try { child.kill('SIGKILL'); } catch {} await delay(20); ws.cleanup(); }
}

test('serve: POST /api/seen records the marker; the page ships seenBoot + Mark button', () => withServe(async ({ base, ws }) => {
  const token = await sealToken(base);
  const before = await (await fetch(base + '/')).text();
  assert.match(before, /"seenBoot":\{"ids":\[/);
  assert.match(before, /id="seenMark"/);
  assert.match(before, /id="seenBanner" hidden/);

  const r = await fetch(base + '/api/seen', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-seal-token': token },
    body: JSON.stringify({ viewer: 'Dana' }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.viewer, 'Dana');
  assert.equal(j.blocks, 5);

  const state = sidecarState(ws);
  assert.deepEqual(state.seen.Dana.block_ids, blockIds(DOC_V1));

  const after = await (await fetch(base + '/')).text();
  assert.match(after, /"seenBoot":\{"ids":\[/);
  assert.match(after, /"Dana"/);
}));

test('serve: POST /api/seen without a viewer is rejected', () => withServe(async ({ base }) => {
  const token = await sealToken(base);
  const r = await fetch(base + '/api/seen', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-seal-token': token }, body: '{}',
  });
  const j = await r.json();
  assert.equal(j.ok, false);
  assert.match(j.error, /viewer is required/);
}));
