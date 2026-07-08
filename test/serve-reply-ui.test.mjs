// Reply UI in serve mode: every open comment card carries a Reply affordance
// that POSTs to the existing /api/reply with the session token; the thread then
// renders on the next page fetch. The static export ships no Reply button.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { SEAL, makeWorkspace, runSeal, sealToken } from './helper.mjs';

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

test('serve page shows Reply on open cards; /api/reply threads and re-renders', () => withServe(async ({ base, ws }) => {
  const token = await sealToken(base);
  const post = (path, body) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-seal-token': token }, body: JSON.stringify(body),
  }).then((r) => r.json());

  const c = await post('/api/comment', { author: 'ana', body: 'needs a source' });
  assert.equal(c.ok, true);

  let html = await (await fetch(base + '/')).text();
  assert.ok(html.includes(`data-reply="${c.id}"`), 'open comment card has a Reply button');
  assert.ok(html.includes('data-rsend'), 'reply composer JS shipped');

  const r = await post('/api/reply', { id: c.id, author: 'bob', body: 'added the source link' });
  assert.equal(r.ok, true);

  html = await (await fetch(base + '/')).text();
  assert.ok(html.includes('added the source link'), 'thread reply renders on the live page');
  assert.ok(readFileSync(ws.sidecar, 'utf8').includes('added the source link'), 'reply persisted to the sidecar');

  // dismissing removes the Reply affordance from that card
  const d = await post('/api/dismiss', { id: c.id });
  assert.equal(d.ok, true);
  html = await (await fetch(base + '/')).text();
  assert.ok(!html.includes(`data-reply="${c.id}"`), 'resolved card no longer offers Reply');

  // …but a resolved card DOES offer Reopen (hosted parity), and it round-trips
  assert.ok(html.includes(`data-reopen="${c.id}"`), 'resolved card offers Reopen');
  const ro = await post('/api/reopen', { id: c.id });
  assert.equal(ro.ok, true);
  html = await (await fetch(base + '/')).text();
  assert.ok(html.includes(`data-reply="${c.id}"`), 'reopened card offers Reply again');
  assert.ok(!html.includes(`data-reopen="${c.id}"`), 'reopened card no longer offers Reopen');
}));
