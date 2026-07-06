// `seal share` escalates a local doc to a hosted link — consent-gated.
// Offline gates run without network; the publish round-trip is exercised against
// a local http stub pointed at via SEAL_API_BASE (127.0.0.1 is allowed over http).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { initWorkspace, runSeal, runSealAsync } from './helper.mjs';

// Spin a one-shot publish stub. `handler(reqBody)` returns the JSON to send;
// returns { base, calls, close }.
async function stub(handler) {
  const calls = [];
  const srv = createServer((req, res) => {
    let buf = '';
    req.on('data', (d) => (buf += d));
    req.on('end', () => {
      const body = buf ? JSON.parse(buf) : {};
      calls.push({ url: req.url, auth: req.headers['authorization'], idem: req.headers['idempotency-key'], body });
      const { status = 201, json } = handler(body, calls.length);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, calls, close: () => new Promise((r) => srv.close(r)) };
}

test('first share returns a one-time notice and uploads nothing', () => {
  const ws = initWorkspace();
  const r = runSeal(['share', '--in', ws.doc], { cwd: ws.dir });
  assert.equal(r.code, 0);
  assert.equal(r.json.needs_consent, true);
  assert.match(r.json.notice, /public, read-only link/);
  assert.match(r.json.notice, /about two weeks/);
  assert.match(r.json.notice, /never your local comments/, 'body-only claim stays');
  assert.doesNotMatch(r.json.notice, /only thing/, 'no egress-exclusivity claim (Slack/Teams/email would contradict it)');
  assert.equal((r.json.notice.match(/Re-run with --confirm/g) || []).length, 1, 'exactly one CTA');
  assert.equal(ws.exists('doc.seal.share.json'), false, 'no share state written before consent');
  ws.cleanup();
});

test('--confirm without a token fails loud with the mint URL', () => {
  const ws = initWorkspace();
  const r = runSeal(['share', '--in', ws.doc, '--confirm'], { cwd: ws.dir, env: { SEAL_API_TOKEN: '' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /settings\/tokens/);
  ws.cleanup();
});

test('refuses to send the token over plain http to a non-local host', () => {
  const ws = initWorkspace();
  const r = runSeal(['share', '--in', ws.doc, '--confirm'],
    { cwd: ws.dir, env: { SEAL_API_TOKEN: 't', SEAL_API_BASE: 'http://evil.example.com' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /must be https/);
  ws.cleanup();
});

test('successful mint returns the link and records share state', async () => {
  const ws = initWorkspace();
  const s = await stub(() => ({ status: 201, json: { version_id: 'v1', content_hash: 'h1', share_path: '/r/tok1' } }));
  try {
    const r = await runSealAsync(['share', '--in', ws.doc, '--confirm'],
      { cwd: ws.dir, env: { SEAL_API_TOKEN: 'tok', SEAL_API_BASE: s.base } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.url, s.base + '/r/tok1');
    assert.equal(r.json.first_share, true);
    assert.equal(s.calls[0].auth, 'Bearer tok');
    assert.ok(s.calls[0].idem, 'sends an idempotency key');
    const state = JSON.parse(ws.read('doc.seal.share.json'));
    assert.equal(state.share_url, s.base + '/r/tok1');
    assert.equal(state.version_id, 'v1');
  } finally { await s.close(); ws.cleanup(); }
});

test('dedup response (no share_path) preserves the previously saved link', async () => {
  const ws = initWorkspace();
  // Pre-seed consented state with a good link (as if shared before).
  ws.write('doc.seal.share.json', JSON.stringify({
    shared_at: '2026-01-01T00:00:00.000Z', source_name: 'doc',
    version_id: 'vOld', content_hash: 'hOld', share_url: 'https://www.sealmd.net/r/OLD',
  }));
  const s = await stub(() => ({ status: 200, json: { deduped: true, share_path: null, version_id: 'vOld', content_hash: 'hOld' } }));
  try {
    const r = await runSealAsync(['share', '--in', ws.doc],
      { cwd: ws.dir, env: { SEAL_API_TOKEN: 'tok', SEAL_API_BASE: s.base } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.unchanged, true);
    assert.equal(r.json.url, 'https://www.sealmd.net/r/OLD', 'falls back to the saved link');
    const state = JSON.parse(ws.read('doc.seal.share.json'));
    assert.equal(state.share_url, 'https://www.sealmd.net/r/OLD', 'saved link not clobbered');
  } finally { await s.close(); ws.cleanup(); }
});

test('captures source_id on first share, then re-shares by id (not name)', async () => {
  const ws = initWorkspace();
  const s = await stub((reqBody, n) => n === 1
    ? { status: 201, json: { source_id: 'SRC1', version_id: 'v1', content_hash: 'h1', share_path: '/r/tok1' } }
    : { status: 201, json: { source_id: 'SRC1', version_id: 'v2', content_hash: 'h2', share_path: '/r/tok2' } });
  try {
    const r1 = await runSealAsync(['share', '--in', ws.doc, '--confirm'],
      { cwd: ws.dir, env: { SEAL_API_TOKEN: 'tok', SEAL_API_BASE: s.base } });
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(JSON.parse(ws.read('doc.seal.share.json')).source_id, 'SRC1');
    assert.equal(s.calls[0].body.source_name, 'doc', 'first share sends the name');

    ws.write('doc.md', '# Edited\n\nnew body\n'); // change content so it's not a replay
    const r2 = await runSealAsync(['share', '--in', ws.doc],
      { cwd: ws.dir, env: { SEAL_API_TOKEN: 'tok', SEAL_API_BASE: s.base } });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(s.calls[1].body.source_id, 'SRC1', 're-share targets the locked source id');
    assert.equal(s.calls[1].body.source_name, undefined, 're-share does not send a name (no basename collision)');
  } finally { await s.close(); ws.cleanup(); }
});

test('401 from the server fails loud with the token hint', async () => {
  const ws = initWorkspace();
  const s = await stub(() => ({ status: 401, json: { error: { code: 'unauthorized', message: 'bad token' } } }));
  try {
    const r = await runSealAsync(['share', '--in', ws.doc, '--confirm'],
      { cwd: ws.dir, env: { SEAL_API_TOKEN: 'nope', SEAL_API_BASE: s.base } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /check SEAL_API_TOKEN/);
  } finally { await s.close(); ws.cleanup(); }
});

test('a content-changing re-share mints a new link and flags the drift', async () => {
  const ws = initWorkspace();
  ws.write('doc.seal.share.json', JSON.stringify({
    shared_at: '2026-01-01T00:00:00.000Z', source_name: 'doc',
    version_id: 'vOld', share_url: 'https://www.sealmd.net/r/OLD',
  }));
  const s = await stub(() => ({ status: 201, json: { version_id: 'vNew', content_hash: 'hNew', share_path: '/r/NEW' } }));
  try {
    const r = await runSealAsync(['share', '--in', ws.doc],
      { cwd: ws.dir, env: { SEAL_API_TOKEN: 'tok', SEAL_API_BASE: s.base } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.url, s.base + '/r/NEW');
    assert.match(r.json.note, /previously shared link/);
  } finally { await s.close(); ws.cleanup(); }
});

test('first-share dedup with no saved link fails loud instead of reporting success', async () => {
  const ws = initWorkspace();
  ws.write('doc.seal.share.json', JSON.stringify({ shared_at: '2026-01-01T00:00:00.000Z', source_name: 'doc' }));
  const s = await stub(() => ({ status: 200, json: { deduped: true, share_path: null } }));
  try {
    const r = await runSealAsync(['share', '--in', ws.doc],
      { cwd: ws.dir, env: { SEAL_API_TOKEN: 'tok', SEAL_API_BASE: s.base } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no share link/);
  } finally { await s.close(); ws.cleanup(); }
});
