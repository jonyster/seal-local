// `seal gallery` — one local page listing every review under a directory.
// Cards link to each doc's review.html; broken sidecars are skipped, not fatal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { SEAL, initWorkspace, runSeal } from './helper.mjs';

const DOC_B = '# Rollout Plan\n\n## Overview\n\nphased rollout across regions.\n';

function withSecondDoc(ws) {
  mkdirSync(join(ws.dir, 'sub'), { recursive: true });
  writeFileSync(join(ws.dir, 'sub', 'plan.md'), DOC_B, 'utf8');
  const res = runSeal(['init', '--in', join(ws.dir, 'sub', 'plan.md')], { cwd: ws.dir });
  assert.equal(res.code, 0, res.stderr);
}

test('gallery lists every review, links rendered html, flags unrendered', () => {
  const ws = initWorkspace();
  try {
    withSecondDoc(ws);
    // doc.md: comment → auto-renders doc.review.html. sub/plan.md: left unrendered.
    const c = runSeal(['comment', '--in', ws.doc, '--author', 'QA', '--body', 'looks off'], { cwd: ws.dir });
    assert.equal(c.code, 0, c.stderr);
    assert.ok(ws.exists('doc.review.html'));
    rmSync(join(ws.dir, 'sub', 'plan.review.html'), { force: true });

    const g = runSeal(['gallery', ws.dir], { cwd: ws.dir });
    assert.equal(g.code, 0, g.stderr);
    assert.deepEqual({ ok: g.json.ok, docs: g.json.docs, rendered: g.json.rendered }, { ok: true, docs: 2, rendered: 1 });

    const outFile = join(ws.dir, 'gallery.review.html');
    assert.ok(existsSync(outFile), 'default output is gallery.review.html (covered by the *.review.html gitignore rule)');
    const html = readFileSync(outFile, 'utf8');
    assert.match(html, /Sample PRD/);
    assert.match(html, /Rollout Plan/);
    assert.match(html, /href="doc\.review\.html"/, 'rendered doc gets a relative link');
    assert.match(html, /1 open comment/);
    assert.match(html, /not rendered — run: seal render/, 'unrendered doc gets a hint, not a dead link');
    assert.doesNotMatch(html, /href="sub\/plan\.review\.html"/);
  } finally { ws.cleanup(); }
});

test('gallery skips a corrupt sidecar and an out-of-tree --out still links relatively', () => {
  const ws = initWorkspace();
  try {
    ws.write('broken.seal.md', '```json seal:document\nnot json\n```\n');
    const outFile = join(ws.dir, 'elsewhere', 'g.html');
    mkdirSync(join(ws.dir, 'elsewhere'));
    const g = runSeal(['gallery', ws.dir, '--out', outFile], { cwd: ws.dir });
    assert.equal(g.code, 0, g.stderr);
    assert.equal(g.json.docs, 1, 'corrupt sidecar skipped');   // (skip warning goes to stderr, which runSeal drops on success)
    assert.match(readFileSync(outFile, 'utf8'), /href="\.\.\/doc\.review\.html"/, 'links are relative to --out');
  } finally { ws.cleanup(); }
});

test('gallery --bundle embeds review pages and drops file links', () => {
  const ws = initWorkspace();
  try {
    const c = runSeal(['comment', '--in', ws.doc, '--author', 'QA', '--body', 'bundle me'], { cwd: ws.dir });
    assert.equal(c.code, 0, c.stderr);
    const g = runSeal(['gallery', ws.dir, '--bundle'], { cwd: ws.dir });
    assert.equal(g.code, 0, g.stderr);
    assert.equal(g.json.bundle, true);
    assert.ok(g.json.bytes > 0);
    const html = readFileSync(join(ws.dir, 'gallery.bundle.review.html'), 'utf8');
    assert.match(html, /class="embedded-doc" id="doc-0"/, 'review page embedded as JSON script');
    assert.match(html, /data-doc="0"/, 'card wired to embedded doc');
    assert.match(html, /id="viewer"/, 'overlay viewer present');
    // display:flex on .viewer would defeat the hidden attribute — the close
    // button then only blanks the iframe, leaving the bar stuck on screen
    assert.match(html, /\.viewer\[hidden\]\{display:none\}/, 'hidden attribute must beat display:flex');
    assert.doesNotMatch(html, /href="doc\.review\.html"/, 'no sibling-file links in bundle');
    assert.ok(html.includes(JSON.stringify('bundle me').slice(1, -1)), 'comment body travels inside the bundle');
  } finally { ws.cleanup(); }
});

test('gallery --bundle --live-links: cards target the hub, snapshot stays embedded', () => {
  const ws = initWorkspace();
  try {
    runSeal(['render', '--in', ws.doc], { cwd: ws.dir });
    const g = runSeal(['gallery', ws.dir, '--bundle', '--live-links', '--hub-port', '4409'], { cwd: ws.dir });
    assert.equal(g.code, 0, g.stderr);
    const html = readFileSync(join(ws.dir, 'gallery.bundle.review.html'), 'utf8');
    assert.match(html, /href="http:\/\/127\.0\.0\.1:4409\/open\/0" target="_blank"/, 'card links to the local hub');
    assert.match(html, /class="snap"[^>]*data-doc="0"/, 'offline snapshot button wired to the embed');
    assert.match(html, /class="embedded-doc" id="doc-0"/, 'review page still embedded');
    // without --bundle the flag is an error, not a silent no-op
    const bad = runSeal(['gallery', ws.dir, '--live-links'], { cwd: ws.dir });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--live-links only applies to --bundle/);
  } finally { ws.cleanup(); }
});

test('gallery --serve: card URL 302s to a live review server', async () => {
  const ws = initWorkspace();
  const port = 24000 + Math.floor(Math.random() * 10000);
  const hub = spawn(process.execPath, [SEAL, 'gallery', ws.dir, '--serve', '--port', String(port)], {
    cwd: ws.dir, env: { ...process.env, CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try { await fetch(`http://127.0.0.1:${port}/`); up = true; } catch { await delay(50); }
      if (hub.exitCode != null) break;
    }
    assert.ok(up, 'gallery hub came up');
    const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(page, /href="\/open\/0"/, 'card links to /open/<idx>');
    const r = await fetch(`http://127.0.0.1:${port}/open/0`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    const live = r.headers.get('location');
    assert.match(live, /^http:\/\/127\.0\.0\.1:\d+\/$/, 'redirects to a loopback live server');
    const state = await (await fetch(live + 'api/state')).json();
    assert.ok(state, 'live serve answers /api/state');
    const r2 = await fetch(`http://127.0.0.1:${port}/open/0`, { redirect: 'manual' });
    assert.equal(r2.headers.get('location'), live, 'second click reuses the same live server');
    assert.equal((await fetch(`http://127.0.0.1:${port}/open/99`)).status, 404);
  } finally {
    try { hub.kill('SIGTERM'); } catch {}
    await delay(100);
    try { hub.kill('SIGKILL'); } catch {}
    ws.cleanup();
  }
});

test('gallery on an empty directory renders the empty state', () => {
  const ws = initWorkspace();
  try {
    const emptyDir = join(ws.dir, 'nothing');
    mkdirSync(emptyDir);
    const g = runSeal(['gallery', emptyDir], { cwd: ws.dir });
    assert.equal(g.code, 0, g.stderr);
    assert.equal(g.json.docs, 0);
    const html = readFileSync(join(emptyDir, 'gallery.review.html'), 'utf8');
    // teaching empty state: the three-step loop + which folder is being watched
    assert.match(html, /Nothing here yet/);
    assert.match(html, /A document gets written/);
    assert.match(html, /People review it/);
  } finally { ws.cleanup(); }
});
