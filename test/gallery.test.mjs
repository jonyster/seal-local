// `seal gallery` — one local page listing every review under a directory.
// Cards link to each doc's review.html; broken sidecars are skipped, not fatal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initWorkspace, runSeal } from './helper.mjs';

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

test('gallery on an empty directory renders the empty state', () => {
  const ws = initWorkspace();
  try {
    const emptyDir = join(ws.dir, 'nothing');
    mkdirSync(emptyDir);
    const g = runSeal(['gallery', emptyDir], { cwd: ws.dir });
    assert.equal(g.code, 0, g.stderr);
    assert.equal(g.json.docs, 0);
    assert.match(readFileSync(join(emptyDir, 'gallery.review.html'), 'utf8'), /No reviews found/);
  } finally { ws.cleanup(); }
});
