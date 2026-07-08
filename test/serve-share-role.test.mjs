// /api/share (one-click hosted link) and /api/role (in-place role summary via
// the local claude CLI) — consent gating and CLI-missing fallback, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { SEAL, makeWorkspace, runSeal, sealToken } from './helper.mjs';

// PATH stripped to system dirs so `claude` is never found (deterministic, no
// accidental real generation), and no SEAL_API_TOKEN so share can't upload.
async function withServe(fn) {
  const ws = makeWorkspace({ git: true });
  runSeal(['init', '--in', ws.doc], { cwd: ws.dir });
  const port = 14000 + Math.floor(Math.random() * 50000);
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, CI: '1', NO_COLOR: '1', PATH: '/usr/bin:/bin', SEAL_TOKEN_FILE: '/dev/null' };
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
    return await fn({ base });
  } finally { try { child.kill('SIGKILL'); } catch {} await delay(20); ws.cleanup(); }
}

const post = async (base, token, path, body) => (await fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-seal-token': token }, body: JSON.stringify(body),
})).json();

test('POST /api/share first call returns needs_consent (no upload)', () => withServe(async ({ base }) => {
  const token = await sealToken(base);
  const j = await post(base, token, '/api/share', {});
  assert.equal(j.ok, true);
  assert.equal(j.needs_consent, true);
  assert.match(j.notice, /public, read-only link/);
}));

test('POST /api/share confirm without SEAL_API_TOKEN fails with token guidance', () => withServe(async ({ base }) => {
  const token = await sealToken(base);
  const j = await post(base, token, '/api/share', { confirm: true });
  assert.equal(j.ok, false);
  assert.match(j.error, /SEAL_API_TOKEN/);
}));

test('POST /api/role without a role is rejected', () => withServe(async ({ base }) => {
  const token = await sealToken(base);
  const j = await post(base, token, '/api/role', {});
  assert.equal(j.ok, false);
  assert.match(j.error, /role required/);
}));

test('POST /api/role with no AI configured returns the key-setup fallback error', () => withServe(async ({ base }) => {
  const token = await sealToken(base);
  const j = await post(base, token, '/api/role', { role: 'CFO' });
  assert.equal(j.ok, false);
  assert.match(j.error, /SEAL_AI_KEY|ANTHROPIC_API_KEY/);
}));
