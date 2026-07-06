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

test('mcp without any token still prints the local server + hosted guidance', () => {
  const r = runSeal(['mcp'], { env: { SEAL_API_TOKEN: '' } });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /claude mcp add sealmd-local -- node .*mcp\.mjs/);
  assert.match(r.stdout, /SEAL_ROOT/);
  assert.match(r.stdout, /Connect sealmd\.net account/);
  assert.doesNotMatch(r.stdout, /Bearer/);
});

test('mcp prints local + Claude Code / Cursor / Windsurf hosted configs from the stored token', () => withTokenFile((file) => {
  const r = runSeal(['mcp'], { env: { SEAL_API_TOKEN: '', SEAL_TOKEN_FILE: file } });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /claude mcp add sealmd-local -- node .*mcp\.mjs/);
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
  assert.match(j.local.mcpServers['sealmd-local'].args[0], /mcp\.mjs$/);
  assert.equal(j.hosted.endpoint, 'https://staging.example.com/api/mcp');
  assert.equal(j.hosted.mcpServers.seal.url, 'https://staging.example.com/api/mcp');
  assert.equal(j.hosted.mcpServers.seal.headers.Authorization, 'Bearer ' + TOK);
}));

test('mcp --json without a token has hosted: null but a usable local block', () => {
  const r = runSeal(['mcp', '--json'], { env: { SEAL_API_TOKEN: '' } });
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.hosted, null);
  assert.equal(j.local.mcpServers['sealmd-local'].command, 'node');
});

test('env SEAL_API_TOKEN wins over the stored token', () => withTokenFile((file) => {
  const r = runSeal(['mcp', '--json'], { env: { SEAL_API_TOKEN: 'seal_sk_envwins_' + 'e'.repeat(16), SEAL_TOKEN_FILE: file } });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /envwins/);
  assert.doesNotMatch(r.stdout, new RegExp(TOK));
}));
