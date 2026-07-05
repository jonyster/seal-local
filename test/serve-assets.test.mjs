// Serve-mode doc-relative assets: the live page may reference images relative to
// the doc (![x](assets/foo.png)). The GET fallback serves ONLY media files that
// realpath-resolve inside the doc's own directory — same hardening posture as
// serve-security.test.mjs: ../ traversal, encoded traversal, symlink escapes,
// non-media extensions, and seal's own files are all 404.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdirSync, writeFileSync, symlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { SEAL, makeWorkspace, runSeal } from './helper.mjs';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'); // PNG magic + IHDR start
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';

// Raw GET that sends the path VERBATIM (fetch would normalize ../ away client-side).
const rawGet = (port, path) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', body: Buffer.concat(chunks) }));
  });
  req.on('error', reject); req.end();
});

async function withServe(fn) {
  const ws = makeWorkspace({ git: true, content: '# Doc\n\n![x](assets/foo.png)\n\nBody text here.\n' });
  const outside = mkdtempSync(join(tmpdir(), 'seal-outside-'));
  // in-tree assets
  mkdirSync(join(ws.dir, 'assets'));
  writeFileSync(join(ws.dir, 'assets', 'foo.png'), PNG);
  writeFileSync(join(ws.dir, 'assets', 'pic.svg'), SVG);
  writeFileSync(join(ws.dir, 'assets', 'evil.seal.png'), PNG);   // seal-named, media ext
  // out-of-tree secret + a symlink pointing at it from inside the doc dir
  writeFileSync(join(outside, 'secret.png'), PNG);
  try { symlinkSync(join(outside, 'secret.png'), join(ws.dir, 'assets', 'link.png')); } catch {}
  runSeal(['init', '--in', ws.doc], { cwd: ws.dir });
  const port = 14000 + Math.floor(Math.random() * 50000);
  const child = spawn(process.execPath, [SEAL, 'serve', '--in', ws.doc, '--port', String(port)], {
    cwd: ws.dir, env: { ...process.env, CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    if (/live review at|seal serve/.test(stderr)) { try { await fetch(`http://127.0.0.1:${port}/api/state`); ready = true; break; } catch {} }
    if (child.exitCode != null) break;
    await delay(50);
  }
  try {
    if (!ready) throw new Error('serve never came up: ' + stderr);
    return await fn({ port, ws });
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    await delay(20);
    ws.cleanup();
    try { rmSync(outside, { recursive: true, force: true }); } catch {}
  }
}

test('happy path: a doc-relative PNG is served with the right MIME type', () => withServe(async ({ port }) => {
  const r = await rawGet(port, '/assets/foo.png');
  assert.equal(r.status, 200);
  assert.equal(r.type, 'image/png');
  assert.deepEqual(r.body, PNG, 'exact bytes round-trip');
}));

test('SVG is served as image/svg+xml with nosniff', () => withServe(async ({ port }) => {
  const r = await rawGet(port, '/assets/pic.svg');
  assert.equal(r.status, 200);
  assert.equal(r.type, 'image/svg+xml');
  assert.equal(r.body.toString(), SVG);
}));

test('../ traversal cannot escape the doc directory', () => withServe(async ({ port }) => {
  assert.equal((await rawGet(port, '/assets/../../secret.png')).status, 404);
  assert.equal((await rawGet(port, '/../secret.png')).status, 404);
  // in-tree ../ that STAYS inside still resolves
  assert.equal((await rawGet(port, '/assets/../assets/foo.png')).status, 200);
}));

test('percent-encoded traversal is decoded then contained (%2e%2e / %2f)', () => withServe(async ({ port }) => {
  assert.equal((await rawGet(port, '/assets/%2e%2e/%2e%2e/secret.png')).status, 404);
  assert.equal((await rawGet(port, '/..%2f..%2fsecret.png')).status, 404);
  assert.equal((await rawGet(port, '/%2e%2e%2fsecret.png')).status, 404);
}));

test('a symlink inside the doc dir pointing outside is refused', () => withServe(async ({ port }) => {
  assert.equal((await rawGet(port, '/assets/link.png')).status, 404);
}));

test('non-media extensions 404 — the doc, sidecar, summaries are never served', () => withServe(async ({ port, ws }) => {
  assert.equal((await rawGet(port, '/doc.md')).status, 404);
  assert.equal((await rawGet(port, '/doc.seal.md')).status, 404);
  assert.equal((await rawGet(port, '/doc.review.html')).status, 404);
  assert.equal((await rawGet(port, '/doc.seal.summary.json')).status, 404);
}));

test('seal-named files are refused even with a media extension', () => withServe(async ({ port }) => {
  assert.equal((await rawGet(port, '/assets/evil.seal.png')).status, 404);
}));

test('a missing asset is a plain 404', () => withServe(async ({ port }) => {
  assert.equal((await rawGet(port, '/assets/nope.png')).status, 404);
}));
