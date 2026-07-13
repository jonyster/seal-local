// `seal start` hub adoption — when a `gallery --serve` hub is already live on
// the loopback SEAL_HUB_PORT and the doc lives inside its workspace root,
// `start` hands the doc to that hub (POST /api/new) instead of spawning its
// own `serve` child. Covers: happy-path adoption, root-mismatch fallback to
// self-serve, and the hub's /api/new returning a live `url`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { SEAL, makeWorkspace } from './helper.mjs';
import { underRoot } from '../skills/seal-review/scripts/seal.mjs';

// Ephemeral ports high enough to dodge both the default 4317/4400 and other
// suites' fixed ports.
function randomPort() { return 40000 + Math.floor(Math.random() * 20000); }

// Spawn `seal gallery <root> --serve --port <port>` and wait for its /healthz
// to answer as the seal hub. Bounded retries so a broken hub fails fast, not
// by hanging the suite.
async function startHub(root, port) {
  const child = spawn(process.execPath, [SEAL, 'gallery', root, '--serve', '--port', String(port)], {
    cwd: root, env: { ...process.env, CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderrBuf += d; });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    if (child.exitCode != null) throw new Error(`hub exited early (code ${child.exitCode}): ${stderrBuf}`);
    try {
      const r = await fetch(base + '/healthz');
      const j = await r.json();
      if (j && j.app === 'sealmd-hub') up = true;
    } catch { /* not up yet */ }
    if (!up) await delay(50);
  }
  if (!up) { try { child.kill('SIGKILL'); } catch {}; throw new Error(`hub never came up on ${base}: ${stderrBuf}`); }
  return { child, base, getStderr: () => stderrBuf };
}

async function stopChild(child) {
  if (!child || child.exitCode != null) return;
  await new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000);
  });
}

test('start: adopts a live hub when the doc is inside its root', async () => {
  const ws = makeWorkspace();
  const port = randomPort();
  const hub = await startHub(ws.dir, port);
  // Run `start` as a bounded async child rather than execFileSync: on
  // successful adoption the process exits quickly after printing the result
  // line, but a FAILED adoption falls through to `cmdServe()`, which runs a
  // live server forever and would hang a synchronous execFileSync call (and
  // the whole suite) rather than failing fast. Race the hub-adoption result
  // line against the self-serve fallback's SEAL_EVENT so either outcome is
  // detected quickly and reported, never silently hung on.
  const child = spawn(process.execPath, [SEAL, 'start', ws.doc], {
    cwd: ws.dir,
    env: {
      ...process.env, CI: '1', NO_COLOR: '1',
      SEAL_HUB_PORT: String(port), SEAL_NO_OPEN: '1', SEAL_TOKEN_FILE: '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let resultLine = null;
    let selfServeEvent = null;
    let stdoutBuf = '', stderrBuf = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl); stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.startsWith('SEAL_EVENT ')) {
          try { const ev = JSON.parse(line.slice('SEAL_EVENT '.length)); if (ev.type === 'serve_started') selfServeEvent = ev; } catch {}
        } else {
          try { const j = JSON.parse(line); if (j.action === 'start') resultLine = j; } catch {}
        }
      }
    });
    child.stderr.on('data', (d) => { stderrBuf += d; });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !resultLine && !selfServeEvent && child.exitCode == null) await delay(50);

    assert.ok(
      !selfServeEvent,
      `start did NOT adopt the hub — fell back to self-serve on ${selfServeEvent && selfServeEvent.url}. ` +
      `stderr: ${stderrBuf}`
    );
    assert.ok(resultLine, `expected a JSON start result within 10s; stderr: ${stderrBuf}`);
    assert.equal(resultLine.ok, true);
    assert.equal(resultLine.mode, 'hub', `expected hub adoption, got: ${JSON.stringify(resultLine)} / stderr: ${stderrBuf}`);
    assert.match(resultLine.url, /^http:\/\/127\.0\.0\.1:\d+\/$/, 'hub hands back a live loopback url');
    // pin the adopted narration line the agent relays verbatim to the user
    assert.match(stderrBuf, /↪ Opened in SealMD on this computer — comments on that page save automatically\. Ask me here when you want the document changed\./);

    const page = await fetch(resultLine.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /html/);
    const body = await page.text();
    assert.match(body, /<html/i);

    assert.ok(existsSync(ws.sidecar), 'doc.seal.md sidecar exists after adoption');
  } finally {
    await stopChild(child);
    await stopChild(hub.child);
    ws.cleanup();
  }
});

test('start: a doc outside the hub root is NOT adopted — falls back to self-serve', async () => {
  const hubWs = makeWorkspace({ docName: 'inside.md' });
  const outsideWs = makeWorkspace({ docName: 'outside.md' });
  const hubPort = randomPort();
  const ownPort = randomPort();
  const hub = await startHub(hubWs.dir, hubPort);
  let outsideChild = null;
  try {
    outsideChild = spawn(process.execPath, [SEAL, 'start', outsideWs.doc, '--port', String(ownPort)], {
      cwd: outsideWs.dir,
      env: {
        ...process.env, CI: '1', NO_COLOR: '1',
        SEAL_HUB_PORT: String(hubPort), SEAL_NO_OPEN: '1', SEAL_TOKEN_FILE: '/dev/null',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const events = [];
    const lines = [];
    let stdoutBuf = '', stderrBuf = '';
    outsideChild.stdout.setEncoding('utf8');
    outsideChild.stderr.setEncoding('utf8');
    outsideChild.stdout.on('data', (d) => {
      stdoutBuf += d;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl); stdoutBuf = stdoutBuf.slice(nl + 1);
        lines.push(line);
        if (line.startsWith('SEAL_EVENT ')) { try { events.push(JSON.parse(line.slice('SEAL_EVENT '.length))); } catch {} }
      }
    });
    outsideChild.stderr.on('data', (d) => { stderrBuf += d; });

    // Bounded wait: either it self-serves (serve_started SEAL_EVENT, process
    // keeps running) or it exits early (bug) — either way we stop polling.
    const deadline = Date.now() + 10000;
    let sawServeStarted = false;
    while (Date.now() < deadline) {
      if (events.some((e) => e.type === 'serve_started')) { sawServeStarted = true; break; }
      if (outsideChild.exitCode != null) break;
      await delay(50);
    }

    assert.ok(sawServeStarted, `expected the out-of-root doc to self-serve (serve_started event); stdout lines: ${JSON.stringify(lines)} / stderr: ${stderrBuf}`);
    // the fallback line must name the REAL reason — a hub is running, the doc is
    // just outside its folder — not falsely claim "No SealMD app is running"
    assert.match(stderrBuf, /outside the folder it shows/, 'fallback stderr explains the outside-root reason');
    // pin the non-app remedy sentence (the app-surface counterpart is pinned below)
    assert.match(stderrBuf, /Restart SealMD on this computer, pointed at a folder that includes this document\./);
    assert.doesNotMatch(stderrBuf, /No SealMD app is running/, 'must not claim no app is running when one is');
    // Never adopted: no start/hub result line on stdout.
    assert.ok(!lines.some((l) => { try { const j = JSON.parse(l); return j.action === 'start' && j.mode === 'hub'; } catch { return false; } }), 'must not print a hub-adoption result for an out-of-root doc');
    const ev = events.find((e) => e.type === 'serve_started');
    assert.match(ev.url, new RegExp(`^http://127\\.0\\.0\\.1:${ownPort}/$`), 'self-serves on its OWN port, not the hub');
  } finally {
    await stopChild(outsideChild);
    await stopChild(hub.child);
    hubWs.cleanup();
    outsideWs.cleanup();
  }
});

// The provenance surfaces — /healthz identity fields and the page chips — are the
// product's "which mode am I in" answer; these assertions pin the exact wording so
// a copy drift between CLI, page, and SKILL.md fails loudly instead of shipping.
test('provenance: /healthz reports rev + localApp; live page and static render carry the right chips', async () => {
  const ws = makeWorkspace();
  const port = randomPort();
  const hub = await startHub(ws.dir, port);
  try {
    const h = await (await fetch(`${hub.base}/healthz`)).json();
    assert.match(h.rev, /^[0-9a-f]{12}$/, '/healthz rev is a 12-hex engine content hash');
    assert.equal(h.localApp, false, 'CLI-started hub is not the desktop app');

    const j = await (await fetch(`${hub.base}/api/new`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: ws.doc }),
    })).json();
    assert.equal(j.ok, true, JSON.stringify(j));
    const page = await (await fetch(j.url)).text();
    // the visible chip label must carry the save answer (touch/screen-reader users
    // never get the title tooltip) — pin the full string, not just the surface name
    assert.match(page, /🟢 SealMD on this computer · comments save/, 'hub-served chip names the server AND says comments save, in the visible label');
    // pin against the FULL chip labels — bare phrases like "offline snapshot" also
    // appear in the page's toast/help strings, which every mode legitimately embeds
    assert.doesNotMatch(page, /⏳ temporary review page · comments still save|📄 offline snapshot · read-only/, 'live hub page must not carry another mode\'s chip');

    execFileSync(process.execPath, [SEAL, 'render', '--in', ws.doc], { cwd: ws.dir });
    const staticHtml = readFileSync(join(ws.dir, 'doc.review.html'), 'utf8');
    assert.match(staticHtml, /📄 offline snapshot · read-only/, 'static render chip says frozen + read-only in the visible label');
    assert.doesNotMatch(staticHtml, /🟢 SealMD (app|on this computer) · comments save/, 'static render must not carry a live chip');
  } finally {
    await stopChild(hub.child);
    ws.cleanup();
  }
});

// Containment must compare on the OS's real separator — Windows resolve() returns
// backslash paths, and a hardcoded '/' rejects every valid doc there. The separator
// is injected so the win32 form is exercised from any OS.
test('underRoot: containment works with both separators', () => {
  // posix
  assert.ok(underRoot('/root/a/doc.md', '/root', '/'));
  assert.ok(underRoot('/root/a/doc.md', '/root/', '/'), 'trailing separator on root');
  assert.ok(underRoot('/root', '/root', '/'), 'root itself is inside root');
  assert.ok(!underRoot('/root2/doc.md', '/root', '/'), 'sibling prefix is NOT inside');
  assert.ok(!underRoot('/other/doc.md', '/root', '/'));
  // win32
  assert.ok(underRoot('C:\\docs\\a\\doc.md', 'C:\\docs', '\\'));
  assert.ok(underRoot('C:\\docs\\a\\doc.md', 'C:\\docs\\', '\\'), 'trailing separator on root');
  assert.ok(!underRoot('C:\\docs2\\doc.md', 'C:\\docs', '\\'), 'sibling prefix is NOT inside');
  assert.ok(!underRoot('D:\\docs\\doc.md', 'C:\\docs', '\\'), 'different drive is NOT inside');
});

test('hub /api/new: POST returns ok:true + a live url that serves HTML', async () => {
  const ws = makeWorkspace();
  const port = randomPort();
  const hub = await startHub(ws.dir, port);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/new`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: ws.doc }),
    });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true, JSON.stringify(j));
    assert.match(j.url, /^http:\/\/127\.0\.0\.1:\d+\/$/, '/api/new hands back a live url');

    const page = await fetch(j.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /html/);
    assert.match(await page.text(), /<html/i);
  } finally {
    await stopChild(hub.child);
    ws.cleanup();
  }
});

// A hub that answers /healthz but fails the handoff must produce the
// 'handoff-failed' fallback line naming the RIGHT surface (localApp:false →
// "SealMD on this computer"), never "No SealMD app is running". The child then
// self-serves; its page must carry the "temporary review page" chip — pinning
// the two provenance strings the happy-path test can't reach.
test('start: a hub that rejects /api/new → handoff-failed fallback + temporary-page chip', async () => {
  const ws = makeWorkspace();
  const fakePort = randomPort();
  const ownPort = randomPort();
  const fake = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'sealmd-hub', root: ws.dir, localApp: false, rev: 'deadbeefdead' }));
      return;
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'nope' }));
  });
  await new Promise((r) => fake.listen(fakePort, '127.0.0.1', r));
  let child = null;
  try {
    child = spawn(process.execPath, [SEAL, 'start', ws.doc, '--port', String(ownPort)], {
      cwd: ws.dir,
      env: { ...process.env, CI: '1', NO_COLOR: '1', SEAL_HUB_PORT: String(fakePort), SEAL_NO_OPEN: '1', SEAL_TOKEN_FILE: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutBuf = '', stderrBuf = '';
    let serveUrl = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl); stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.startsWith('SEAL_EVENT ')) { try { const ev = JSON.parse(line.slice('SEAL_EVENT '.length)); if (ev.type === 'serve_started') serveUrl = ev.url; } catch {} }
      }
    });
    child.stderr.on('data', (d) => { stderrBuf += d; });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !serveUrl && child.exitCode == null) await delay(50);

    assert.ok(serveUrl, `expected self-serve fallback; stderr: ${stderrBuf}`);
    assert.match(stderrBuf, /Couldn't hand this document to SealMD on this computer/, 'handoff-failed line names the non-app surface');
    assert.doesNotMatch(stderrBuf, /No SealMD app is running/, 'must not claim no app is running — a hub answered');

    const page = await (await fetch(serveUrl)).text();
    assert.match(page, /⏳ temporary review page · comments still save/, 'self-served chip says temporary AND that comments save (not "will be lost")');
  } finally {
    await stopChild(child);
    await new Promise((r) => fake.close(r));
    ws.cleanup();
  }
});

// A hub that answers /healthz but THROWS on /api/new (times out, drops the
// connection, or returns a non-JSON/HTML body — e.g. an old hub with no
// /api/new route) must ALSO surface as 'handoff-failed', never fall through to
// the "No SealMD app is running" outer catch. This exercises the post-
// identification throw path the 500-JSON handoff-failed test can't reach.
test('start: a hub whose /api/new returns a non-JSON body → handoff-failed, not "no app"', async () => {
  const ws = makeWorkspace();
  const fakePort = randomPort();
  const ownPort = randomPort();
  const fake = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'sealmd-hub', root: ws.dir, localApp: false, rev: 'deadbeefdead' }));
      return;
    }
    // 200 OK but an HTML body → pr.json() THROWS inside the handoff
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><h1>not the api you were looking for</h1>');
  });
  await new Promise((r) => fake.listen(fakePort, '127.0.0.1', r));
  let child = null;
  try {
    child = spawn(process.execPath, [SEAL, 'start', ws.doc, '--port', String(ownPort)], {
      cwd: ws.dir,
      env: { ...process.env, CI: '1', NO_COLOR: '1', SEAL_HUB_PORT: String(fakePort), SEAL_NO_OPEN: '1', SEAL_TOKEN_FILE: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutBuf = '', stderrBuf = '';
    let serveUrl = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl); stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.startsWith('SEAL_EVENT ')) { try { const ev = JSON.parse(line.slice('SEAL_EVENT '.length)); if (ev.type === 'serve_started') serveUrl = ev.url; } catch {} }
      }
    });
    child.stderr.on('data', (d) => { stderrBuf += d; });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !serveUrl && child.exitCode == null) await delay(50);

    assert.ok(serveUrl, `expected self-serve fallback; stderr: ${stderrBuf}`);
    assert.match(stderrBuf, /Couldn't hand this document to SealMD on this computer/, 'a thrown handoff still names the right surface');
    assert.doesNotMatch(stderrBuf, /No SealMD app is running/, 'a hub answered /healthz — must not claim none is running');
  } finally {
    await stopChild(child);
    await new Promise((r) => fake.close(r));
    ws.cleanup();
  }
});

// The version-skew warning: a hub that COMPLETES a successful /api/new handoff
// but reports a `rev` different from this CLI's must trigger the plain-words
// warning — and it must NOT assert a direction (a content-hash rev has no
// before/after), must name BOTH fixes, and must be reachable at all (the
// handoff-failed test never gets here). This is the one string item 5 left
// untested.
test('start: a mismatched hub rev on a successful handoff → version-neutral skew warning', async () => {
  const ws = makeWorkspace();
  const fakePort = randomPort();
  const fake = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'sealmd-hub', root: ws.dir, localApp: false, rev: 'deadbeefdead' }));
      return;
    }
    if (req.url === '/api/new') {
      // a real, loopback http url the CLI will accept (open is suppressed by SEAL_NO_OPEN)
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: `http://127.0.0.1:${fakePort}/` }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => fake.listen(fakePort, '127.0.0.1', r));
  let child = null;
  try {
    child = spawn(process.execPath, [SEAL, 'start', ws.doc], {
      cwd: ws.dir,
      env: { ...process.env, CI: '1', NO_COLOR: '1', SEAL_HUB_PORT: String(fakePort), SEAL_NO_OPEN: '1', SEAL_TOKEN_FILE: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutBuf = '', stderrBuf = '';
    let resultLine = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl); stdoutBuf = stdoutBuf.slice(nl + 1);
        try { const jj = JSON.parse(line); if (jj.action === 'start') resultLine = jj; } catch {}
      }
    });
    child.stderr.on('data', (d) => { stderrBuf += d; });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !resultLine && child.exitCode == null) await delay(50);

    assert.ok(resultLine, `expected a hub-adoption result; stderr: ${stderrBuf}`);
    assert.equal(resultLine.mode, 'hub', 'the doc WAS adopted despite the skew (never worse than self-serve)');
    assert.match(stderrBuf, /running different versions of SealMD/, 'warns about the skew in plain words');
    assert.match(stderrBuf, /update both SealMD on this computer and the seal-review plugin/, 'names BOTH fixes and the right surface');
    assert.doesNotMatch(stderrBuf, /older version|newer version/, 'must not assert a direction a content-hash rev cannot prove');
  } finally {
    await stopChild(child);
    await new Promise((r) => fake.close(r));
    ws.cleanup();
  }
});

// The desktop-app chip: a serve child launched with SEAL_LOCAL_APP=1 (how the
// Mac app's hub spawns everything) must present as "SealMD app".
test('serve with SEAL_LOCAL_APP=1 renders the "SealMD app" provenance chip', async () => {
  const ws = makeWorkspace();
  const port = randomPort();
  let child = null;
  try {
    execFileSync(process.execPath, [SEAL, 'init', '--in', ws.doc], { cwd: ws.dir });
    child = spawn(process.execPath, [SEAL, 'serve', '--in', ws.doc, '--port', String(port)], {
      cwd: ws.dir,
      env: { ...process.env, CI: '1', NO_COLOR: '1', SEAL_LOCAL_APP: '1', SEAL_NO_OPEN: '1', SEAL_TOKEN_FILE: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutBuf = '', stderrBuf = '';
    let serveUrl = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl); stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.startsWith('SEAL_EVENT ')) { try { const ev = JSON.parse(line.slice('SEAL_EVENT '.length)); if (ev.type === 'serve_started') serveUrl = ev.url; } catch {} }
      }
    });
    child.stderr.on('data', (d) => { stderrBuf += d; });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !serveUrl && child.exitCode == null) await delay(50);

    assert.ok(serveUrl, `serve never started; stderr: ${stderrBuf}`);
    const page = await (await fetch(serveUrl)).text();
    assert.match(page, /🟢 SealMD app · comments save/, 'app-owned serve chip names the app AND says comments save, in the visible label');
    assert.doesNotMatch(page, /⏳ temporary review page · comments still save/, 'app-owned serve does not carry the temporary chip');
  } finally {
    await stopChild(child);
    ws.cleanup();
  }
});

// ---- fallback-wording matrix ------------------------------------------------
// One helper: run `start` against a scripted fake hub (or a dead port) and
// collect the fallback stderr + the self-served page. These pin the reason
// lines' exact user-facing wording per surface (localApp true/false).
async function runStartFallback({ healthz, apiNew, port, doc, dir }) {
  let fake = null;
  const fakePort = port ?? randomPort();
  if (healthz) {
    fake = createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(healthz));
        return;
      }
      const body = apiNew || { status: 500, json: { ok: false, error: 'nope' } };
      res.writeHead(body.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body.json));
    });
    await new Promise((r) => fake.listen(fakePort, '127.0.0.1', r));
  }
  const ownPort = randomPort();
  const child = spawn(process.execPath, [SEAL, 'start', doc, '--port', String(ownPort)], {
    cwd: dir,
    env: { ...process.env, CI: '1', NO_COLOR: '1', SEAL_HUB_PORT: String(fakePort), SEAL_NO_OPEN: '1', SEAL_TOKEN_FILE: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdoutBuf = '', stderrBuf = '', serveUrl = null;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    stdoutBuf += d;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl); stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.startsWith('SEAL_EVENT ')) { try { const ev = JSON.parse(line.slice('SEAL_EVENT '.length)); if (ev.type === 'serve_started') serveUrl = ev.url; } catch {} }
    }
  });
  child.stderr.on('data', (d) => { stderrBuf += d; });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !serveUrl && child.exitCode == null) await delay(50);
  return {
    serveUrl,
    stderr: () => stderrBuf,
    async cleanup() {
      await stopChild(child);
      if (fake) await new Promise((r) => fake.close(r));
    },
  };
}

test('fallback wording: desktop app (localApp:true), doc outside its folder', async () => {
  const ws = makeWorkspace();
  const r = await runStartFallback({
    // root must be a REAL directory (a nonexistent one fails realpath → the
    // handoff-failed branch) that simply doesn't contain the temp-workspace doc
    healthz: { app: 'sealmd-hub', root: '/tmp', localApp: true, rev: 'deadbeefdead' },
    doc: ws.doc, dir: ws.dir,
  });
  try {
    assert.ok(r.serveUrl, `expected self-serve fallback; stderr: ${r.stderr()}`);
    assert.match(r.stderr(), /Your SealMD app is running, but this document is outside the folder it shows/);
    assert.match(r.stderr(), /Choose Documents Folder/, 'app remedy names the app menu item');
    assert.doesNotMatch(r.stderr(), /No SealMD app is running/);
  } finally { await r.cleanup(); ws.cleanup(); }
});

test('fallback wording: desktop app (localApp:true), handoff fails', async () => {
  const ws = makeWorkspace();
  const r = await runStartFallback({
    healthz: { app: 'sealmd-hub', root: ws.dir, localApp: true, rev: 'deadbeefdead' },
    doc: ws.doc, dir: ws.dir,
  });
  try {
    assert.ok(r.serveUrl, `expected self-serve fallback; stderr: ${r.stderr()}`);
    assert.match(r.stderr(), /Couldn't hand this document to the SealMD app/);
    assert.doesNotMatch(r.stderr(), /No SealMD app is running/);
  } finally { await r.cleanup(); ws.cleanup(); }
});

test('fallback wording: nothing on the port → the genuine no-app line + temporary chip', async () => {
  const ws = makeWorkspace();
  const r = await runStartFallback({ healthz: null, doc: ws.doc, dir: ws.dir });
  try {
    assert.ok(r.serveUrl, `expected self-serve fallback; stderr: ${r.stderr()}`);
    assert.match(r.stderr(), /No SealMD app is running — opening a temporary review page instead/);
    const page = await (await fetch(r.serveUrl)).text();
    assert.match(page, /temporary review page · comments still save/, 'self-served page carries the temporary chip with its save cue');
  } finally { await r.cleanup(); ws.cleanup(); }
});

test('security: a hub returning a non-loopback url is refused — handoff-failed, never opened', async () => {
  const ws = makeWorkspace();
  const r = await runStartFallback({
    healthz: { app: 'sealmd-hub', root: ws.dir, localApp: false, rev: 'deadbeefdead' },
    apiNew: { status: 200, json: { ok: true, sidecar: 'x', url: 'https://evil.example/phish' } },
    doc: ws.doc, dir: ws.dir,
  });
  try {
    assert.ok(r.serveUrl, `expected self-serve fallback; stderr: ${r.stderr()}`);
    assert.match(r.stderr(), /Couldn't hand this document to SealMD on this computer/);
    assert.doesNotMatch(r.stderr(), /evil\.example/, 'the poisoned url is never surfaced');
  } finally { await r.cleanup(); ws.cleanup(); }
});
