// `seal mcp` — MCP client config from the stored/env token. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runSeal } from './helper.mjs';

const TOK = 'seal_sk_' + 'm'.repeat(30);

function withTokenFile(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'seal-mcp-'));
  const file = join(dir, 'token');
  writeFileSync(file, TOK + '\n');
  try { return fn(file); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('mcp without any token fails loud with connect + mint guidance', () => {
  const r = runSeal(['mcp'], { env: { SEAL_API_TOKEN: '' } });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Connect sealmd\.net account/);
  assert.match(r.stderr, /settings\/tokens/);
});

test('mcp prints Claude Code / Cursor / Windsurf configs from the stored token', () => withTokenFile((file) => {
  const r = runSeal(['mcp'], { env: { SEAL_API_TOKEN: '', SEAL_TOKEN_FILE: file } });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /claude mcp add --transport http seal https:\/\/www\.sealmd\.net\/api\/mcp/);
  assert.match(r.stdout, new RegExp('Bearer ' + TOK));
  assert.match(r.stdout, /"url": "https:\/\/www\.sealmd\.net\/api\/mcp"/);   // Cursor
  assert.match(r.stdout, /"serverUrl": "https:\/\/www\.sealmd\.net\/api\/mcp"/); // Windsurf needs serverUrl
  assert.match(r.stdout, /never approve/);
}));

test('mcp --json emits parseable config and respects SEAL_API_BASE', () => withTokenFile((file) => {
  const r = runSeal(['mcp', '--json'], { env: { SEAL_API_TOKEN: '', SEAL_TOKEN_FILE: file, SEAL_API_BASE: 'https://staging.example.com/' } });
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.endpoint, 'https://staging.example.com/api/mcp');
  assert.equal(j.mcpServers.seal.url, 'https://staging.example.com/api/mcp');
  assert.equal(j.mcpServers.seal.headers.Authorization, 'Bearer ' + TOK);
}));

test('env SEAL_API_TOKEN wins over the stored token', () => withTokenFile((file) => {
  const r = runSeal(['mcp', '--json'], { env: { SEAL_API_TOKEN: 'seal_sk_envwins_' + 'e'.repeat(16), SEAL_TOKEN_FILE: file } });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /envwins/);
  assert.doesNotMatch(r.stdout, new RegExp(TOK));
}));
