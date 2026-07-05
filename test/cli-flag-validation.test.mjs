// Unknown-flag validation: a typo'd flag used to be SILENTLY ignored — the worst
// case being `--sugest`, which quietly filed a suggestion as a plain comment.
// Now every command validates argv against its allowlist, exits 1, and offers a
// "did you mean" when something close exists. Positional args stay untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initWorkspace, makeWorkspace, runSeal } from './helper.mjs';

test('a typo\'d --sugest is rejected with a did-you-mean, and files NO comment', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['comment', '--in', ws.doc, '--author', 'ana', '--body', 'fix it',
      '--anchor', 'primary goal', '--sugest', 'replacement text'], { cwd: ws.dir });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /unknown option '--sugest'/);
    assert.match(res.stderr, /did you mean '--suggest'\?/);
    // fail LOUD means fail EARLY: nothing was written to the sidecar
    assert.ok(!readFileSync(ws.sidecar, 'utf8').includes('fix it'), 'no comment was filed');
  } finally { ws.cleanup(); }
});

test('an unrecognized flag with nothing close omits the did-you-mean', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['status', '--in', ws.doc, '--zzqqxx'], { cwd: ws.dir });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /unknown option '--zzqqxx'/);
    assert.ok(!/did you mean/.test(res.stderr), 'no suggestion when nothing is close');
  } finally { ws.cleanup(); }
});

test('a prefix typo suggests the full flag (--anchr → --anchor)', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['comment', '--in', ws.doc, '--body', 'x', '--anchr', 'primary goal'], { cwd: ws.dir });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /did you mean '--anchor'\?/);
  } finally { ws.cleanup(); }
});

test('every real flag still passes: comment with author/body/anchor/suggest/mention', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['comment', '--in', ws.doc, '--author', 'ana', '--body', 'swap',
      '--anchor', 'primary goal', '--suggest', 'main goal', '--mention', 'Bob', '--no-render'], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.action, 'suggest');
  } finally { ws.cleanup(); }
});

test('a value that itself starts with -- is not mistaken for a flag', () => {
  const ws = initWorkspace();
  try {
    const res = runSeal(['comment', '--in', ws.doc, '--body', '--body looks like a flag', '--no-render'], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
  } finally { ws.cleanup(); }
});

test('positional doc path still works (seal hash doc.md), and per-command flags validate', () => {
  const ws = initWorkspace();
  try {
    const ok = runSeal(['hash', ws.doc], { cwd: ws.dir });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.json.content_hash, /^[0-9a-f]{64}$/);
    // `--json` is fine on status but NOT a hash flag
    const bad = runSeal(['hash', ws.doc, '--json'], { cwd: ws.dir });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /unknown option '--json'/);
  } finally { ws.cleanup(); }
});

test('commit keeps its single-dash -m and positional path (seal commit doc.md -m msg)', () => {
  const ws = makeWorkspace({ git: true });
  try {
    assert.equal(runSeal(['init', '--in', ws.doc], { cwd: ws.dir }).code, 0);
    const res = runSeal(['commit', ws.doc, '-m', 'my message'], { cwd: ws.dir });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.committed, true);
    assert.equal(res.json.message, 'my message');
  } finally { ws.cleanup(); }
});

test('render accepts --out and --summary; rejects a typo\'d --sumary', () => {
  const ws = initWorkspace();
  try {
    const ok = runSeal(['render', '--in', ws.doc, '--out', ws.doc.replace(/\.md$/, '.custom.html')], { cwd: ws.dir });
    assert.equal(ok.code, 0, ok.stderr);
    assert.ok(ws.exists('doc.custom.html'));
    const bad = runSeal(['render', '--in', ws.doc, '--sumary', 'x.json'], { cwd: ws.dir });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /did you mean '--summary'\?/);
  } finally { ws.cleanup(); }
});

test('resolve/reopen/reply validate their flags (--i typo → --id or --in hint, exit 1)', () => {
  const ws = initWorkspace();
  try {
    const c = runSeal(['comment', '--in', ws.doc, '--body', 'note', '--no-render'], { cwd: ws.dir });
    assert.equal(c.code, 0);
    const bad = runSeal(['resolve', '--in', ws.doc, '--idd', c.json.id], { cwd: ws.dir });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /unknown option '--idd' — did you mean '--id'\?/);
    const ok = runSeal(['resolve', '--in', ws.doc, '--id', c.json.id, '--no-render'], { cwd: ws.dir });
    assert.equal(ok.code, 0, ok.stderr);
  } finally { ws.cleanup(); }
});

test('`seal <cmd> --help` prints usage and exits 0 (never "unknown option")', () => {
  const ws = initWorkspace();
  try {
    for (const args of [['comment', '--help'], ['status', '-h', '--in', ws.doc]]) {
      const res = runSeal(args, { cwd: ws.dir });
      assert.equal(res.code, 0);
      assert.match(res.stdout, /seal/i);
      assert.ok(!/unknown option/.test(res.stderr));
    }
  } finally { ws.cleanup(); }
});
