// Browser-connect flow: /api/connect/start (nonce mint), the deliberately
// cross-origin /api/connect (token drop from sealmd.net), /api/connect/token
// (paste fallback), /api/connect/status, and coreShare's stored-token fallback.
// No network beyond loopback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SEAL, makeWorkspace, runSeal, sealToken } from './helper.mjs';

const HOSTED = 'https://www.sealmd.net'; // default SEAL_API_BASE → allowed connect origin

async function withServe(fn, extraEnv = {}) {
  const ws = makeWorkspace({ git: true });
  runSeal(['init', '--in', ws.doc], { cwd: ws.dir });
  const port = 14000 + Math.floor(Math.random() * 50000);
  const base = `http://127.0.0.1:${port}`;
  const tokenFile = join(ws.dir, 'token-store');
  const env = { ...process.env, CI: '1', NO_COLOR: '1', PATH: '/usr/bin:/bin', SEAL_TOKEN_FILE: tokenFile, ...extraEnv };
  delete env.SEAL_API_TOKEN;
  const child = spawn(process.execPath, [SEAL, 'serve', '--in', ws.doc, '--port', String(port)], {
    cwd: ws.dir, env, stdio: ['ignore', 'pipe', 'pipe'],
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
    return await fn({ base, tokenFile });
  } finally { try { child.kill('SIGKILL'); } catch {} await delay(20); ws.cleanup(); }
}

const post = async (base, token, path, body, headers = {}) => (await fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-seal-token': token, ...headers }, body: JSON.stringify(body),
})).json();

// start → cross-origin drop with the right Origin + nonce → token stored 0600 → status flips
test('full connect handshake stores the token (0600) and status reports connected', () => withServe(async ({ base, tokenFile }) => {
  const st = await sealToken(base);
  let s = await fetch(base + '/api/connect/status').then((r) => r.json());
  assert.equal(s.connected, false);
  const start = await post(base, st, '/api/connect/start', {});
  assert.equal(start.ok, true);
  assert.match(start.url, /^https:\/\/www\.sealmd\.net\/settings\/tokens\?connect=127\.0\.0\.1%3A\d+&state=[A-Za-z0-9_-]{20,}$/);
  const nonce = new URL(start.url).searchParams.get('state');
  // the hosted page's POST: cross-site origin, no x-seal-token — nonce is the auth
  const drop = await (await fetch(base + '/api/connect', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: HOSTED, 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ state: nonce, token: 'seal_sk_' + 'a'.repeat(30) }),
  })).json();
  assert.equal(drop.ok, true);
  assert.equal(readFileSync(tokenFile, 'utf8').trim(), 'seal_sk_' + 'a'.repeat(30));
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  s = await fetch(base + '/api/connect/status').then((r) => r.json());
  assert.equal(s.connected, true);
}));

test('connect drop is refused: wrong origin, wrong/expired nonce, nonce single-use', () => withServe(async ({ base }) => {
  const st = await sealToken(base);
  const drop = (origin, body) => fetch(base + '/api/connect', {
    method: 'POST', headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify(body),
  });
  // no handshake started yet
  let r = await drop(HOSTED, { state: 'x'.repeat(32), token: 'seal_sk_' + 'a'.repeat(30) });
  assert.equal(r.status, 403);
  const start = await post(base, st, '/api/connect/start', {});
  const nonce = new URL(start.url).searchParams.get('state');
  // wrong origin
  r = await drop('https://evil.example.com', { state: nonce, token: 'seal_sk_' + 'a'.repeat(30) });
  assert.equal(r.status, 403);
  // wrong nonce — and it burns the pending handshake (single-use, success or not)
  r = await drop(HOSTED, { state: 'wrong-' + 'x'.repeat(26), token: 'seal_sk_' + 'a'.repeat(30) });
  assert.equal(r.status, 403);
  r = await drop(HOSTED, { state: nonce, token: 'seal_sk_' + 'a'.repeat(30) });
  assert.equal(r.status, 403); // burned above
}));

test('connect drop rejects a garbage token without storing it', () => withServe(async ({ base, tokenFile }) => {
  const st = await sealToken(base);
  const start = await post(base, st, '/api/connect/start', {});
  const nonce = new URL(start.url).searchParams.get('state');
  const r = await fetch(base + '/api/connect', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: HOSTED, 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ state: nonce, token: 'short' }),
  });
  assert.equal(r.status, 400);
  assert.throws(() => statSync(tokenFile));
}));

test('OPTIONS preflight carries CORS + private-network headers for the hosted origin only', () => withServe(async ({ base }) => {
  const r = await fetch(base + '/api/connect', { method: 'OPTIONS', headers: { origin: HOSTED } });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), HOSTED);
  assert.equal(r.headers.get('access-control-allow-private-network'), 'true');
}));

test('paste fallback /api/connect/token stores a plausible token, rejects garbage', () => withServe(async ({ base, tokenFile }) => {
  const st = await sealToken(base);
  let j = await post(base, st, '/api/connect/token', { token: 'nope' });
  assert.equal(j.ok, false);
  j = await post(base, st, '/api/connect/token', { token: 'seal_sk_' + 'b'.repeat(30) });
  assert.equal(j.ok, true);
  assert.equal(readFileSync(tokenFile, 'utf8').trim(), 'seal_sk_' + 'b'.repeat(30));
}));

test('/api/share flags the missing token with code no_token', () => withServe(async ({ base }) => {
  const st = await sealToken(base);
  const j = await post(base, st, '/api/share', { confirm: true });
  assert.equal(j.ok, false);
  assert.equal(j.code, 'no_token');
}));

test('coreShare falls back to the stored token when SEAL_API_TOKEN is unset', () => {
  const ws = makeWorkspace({ git: true });
  try {
    runSeal(['init', '--in', ws.doc], { cwd: ws.dir });
    const tokenFile = join(ws.dir, 'token-store');
    writeFileSync(tokenFile, 'seal_sk_' + 'c'.repeat(30) + '\n');
    // unreachable local base: getting past the no_token gate to a network error
    // proves the stored token was picked up
    const r = runSeal(['share', '--in', ws.doc, '--confirm'], {
      cwd: ws.dir, env: { SEAL_API_TOKEN: '', SEAL_TOKEN_FILE: tokenFile, SEAL_API_BASE: 'http://127.0.0.1:9' },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /could not reach/);
    assert.doesNotMatch(r.stderr, /settings\/tokens and set SEAL_API_TOKEN/);
  } finally { ws.cleanup(); }
});
