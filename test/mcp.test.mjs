// End-to-end check of the local MCP server: initialize → tools/list → the
// publish → feedback → reply → resolve loop an agent actually runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP = join(HERE, '..', 'skills', 'seal-review', 'scripts', 'mcp.mjs');
const ENGINE = join(HERE, '..', 'skills', 'seal-review', 'scripts', 'seal.mjs');

test('mcp server: full agent loop over stdio', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seal-mcp-'));
  execFileSync('git', ['init', '-q', dir]);
  const doc = join(dir, 'spec.md');
  writeFileSync(doc, '# Spec\n\nFirst draft.\n');
  execFileSync(process.execPath, [ENGINE, 'init', '--in', doc, '--owner', 'T', '--notify', 'git'], { env: { ...process.env, CI: '1' } });
  execFileSync(process.execPath, [ENGINE, 'comment', '--in', doc, '--body', 'needs detail', '--author', 'Reviewer', '--anchor', 'First draft', '--no-render'], { env: { ...process.env, CI: '1' } });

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
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    assert.equal(r.isError ?? false, false, `${name} errored: ${r.content?.[0]?.text}`);
    return r.structuredContent;
  };

  try {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    assert.equal(init.serverInfo.name, 'sealmd-local');

    const { tools } = await rpc('tools/list');
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('seal_publish') && names.includes('seal_get_feedback'));
    assert.ok(!names.some((n) => /approve/.test(n)), 'no approval tool, ever');

    const listed = await call('seal_list_docs', {});
    assert.equal(listed.docs.length, 1);
    assert.equal(listed.docs[0].open_comments, 1);

    const fb = await call('seal_get_feedback', { doc: 'spec.md' });
    assert.equal(fb.open_comments.length, 1);
    assert.equal(fb.open_comments[0].body, 'needs detail');
    const cid = fb.open_comments[0].id;

    const feed1 = await call('seal_feed', { doc: 'spec.md' });
    assert.ok(feed1.etag);
    const feed2 = await call('seal_feed', { doc: 'spec.md', if_none_match: feed1.etag });
    assert.equal(feed2.unchanged, true);

    const pub = await call('seal_publish', { doc: 'spec.md', markdown: '# Spec\n\nFirst draft, now with detail.\n' });
    assert.ok(pub.content_hash);
    const blocks = await call('seal_get_blocks', { doc: 'spec.md' });
    assert.match(blocks.markdown, /now with detail/);

    const rep = await call('seal_reply', { doc: 'spec.md', body: 'addressed in latest revision', reply_to: cid });
    assert.ok(rep.ok);
    // default action = 'addressed': the agent hands the thread back for human confirmation
    const done = await call('seal_mark_addressed', { doc: 'spec.md', comment_id: cid });
    assert.equal(done.status, 'addressed');

    // addressed comments leave the agent's feedback feed — no re-fixing
    const fbAfter = await call('seal_get_feedback', { doc: 'spec.md' });
    assert.equal(fbAfter.open_comments.length, 0);

    // explicit escape hatch: action 'resolve' closes the thread outright
    const closed = await call('seal_mark_addressed', { doc: 'spec.md', comment_id: cid, action: 'resolve' });
    assert.equal(closed.status, 'resolved');
    // and 'reopen' puts it back in front of the agent
    const reopened = await call('seal_mark_addressed', { doc: 'spec.md', comment_id: cid, action: 'reopen' });
    assert.equal(reopened.status, 'open');
    const fbReopened = await call('seal_get_feedback', { doc: 'spec.md' });
    assert.equal(fbReopened.open_comments.length, 1);

    const feed3 = await call('seal_feed', { doc: 'spec.md', if_none_match: feed1.etag });
    assert.equal(feed3.unchanged ?? false, false, 'etag must change after activity');

    // authority boundary: no sidecar writes, no escaping SEAL_ROOT
    const sidecar = await rpc('tools/call', { name: 'seal_publish', arguments: { doc: 'spec.seal.md', markdown: 'x' } });
    assert.equal(sidecar.isError, true, 'sidecar must be rejected');
    assert.match(sidecar.content[0].text, /sidecar/);
    const outside = await rpc('tools/call', { name: 'seal_get_feedback', arguments: { doc: '../outside.md' } });
    assert.equal(outside.isError, true, 'path outside SEAL_ROOT must be rejected');
    assert.match(outside.content[0].text, /SEAL_ROOT/);
  } finally {
    srv.kill();
  }
});
