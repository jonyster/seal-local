// People directory picks up recent git authors (weakest layer) — real names +
// emails for the @-mention picker with zero curation; curated file still wins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { makeWorkspace, runSeal } from './helper.mjs';

function commitAll(ws, name, email, msg) {
  execSync(`git add -A && git -c user.name="${name}" -c user.email="${email}" commit -qm "${msg}"`, { cwd: ws.dir });
}

test('git authors appear in the page people directory; bots filtered; people.json wins', () => {
  const ws = makeWorkspace({ git: true });
  try {
    commitAll(ws, 'Alice Author', 'alice@example.com', 'add doc');
    writeFileSync(ws.doc, readFileSync(ws.doc, 'utf8') + '\nmore\n');
    commitAll(ws, 'dependabot[bot]', 'x@users.noreply.github.com', 'bump');
    runSeal(['init', '--in', ws.doc], { cwd: ws.dir });
    // curated override: Alice gets a handle the git layer can't know
    writeFileSync(ws.doc.replace(/\.md$/, '.seal.people.json'),
      JSON.stringify({ 'Alice Author': { handle: 'alice.a' } }), 'utf8');
    const r = runSeal(['render', '--in', ws.doc], { cwd: ws.dir });
    assert.equal(r.code, 0, r.stderr);
    const html = readFileSync(ws.html, 'utf8');
    assert.ok(html.includes('Alice Author'), 'git author missing from people');
    assert.ok(html.includes('alice.a'), 'curated handle lost');
    assert.ok(!html.includes('dependabot'), 'bot author leaked into people');
  } finally { ws.cleanup(); }
});
