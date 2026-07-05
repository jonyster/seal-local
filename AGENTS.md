# AGENTS.md — driving sealmd from any AI coding agent

`sealmd` is a **fully-local document review tool**. The whole thing is one
zero-dependency Node CLI, so it works the same from **Claude Code, Cursor, OpenAI
Codex, GitHub Copilot**, or any agent that can run a shell command. This file is
the canonical, tool-agnostic guide; the per-tool files (`.cursor/rules/…`,
`.github/copilot-instructions.md`, the Claude `SKILL.md`) all point back here.

## The model

Two committed files per document, side by side. Think Google-Docs-style review, but local and git-native: role-tailored summaries, anchored comments, and suggestions (propose old→new; Accept applies the change to the doc). Local-first: the review page makes no external requests (one exception: the pinned Mermaid CDN runtime, fetched only when the doc contains a diagram, with an offline fallback), and Slack/Teams/email notifications are opt-in (off unless you configure a webhook or key):

- `doc.md` — the document under review (you read & write it).
- `doc.seal.md` — the sidecar: comments and suggestions, as
  structured `json seal:<kind>` blocks. Commit both.
- `doc.review.html` — a self-contained review page, regenerated, **gitignored**.

Approval isn't tracked by the plugin. When the doc is ready, open a normal GitHub PR (`seal pr`) and let the team approve, comment on, or merge it on GitHub.

## The CLI

```
node <repo>/skills/seal-review/scripts/seal.mjs <command> --in <doc.md> [opts]
```

Requires Node ≥ 18. No `npm install`. (In Claude Code the path is
`${CLAUDE_PLUGIN_ROOT}/skills/seal-review/scripts/seal.mjs`; elsewhere use the
path where this repo is checked out.)

| Command | What it does |
|---|---|
| `init --in doc.md [--owner N] [--notify git,slack,…]` | Create the sidecar + notification setup. |
| `status --in doc.md [--json]` | Comments, suggestions, resolve state, anchor health. |
| `comment --in doc.md --body B [--anchor "exact span"] [--suggest "replacement"] [--mention a,b]` | File a comment/suggestion; `@name` in the body tags people. |
| `accept --in doc.md --id ID` | **Apply a suggestion to `doc.md`** and resolve it. |
| `resolve --in doc.md --id ID` | Resolve/close a comment (`dismiss` is an alias). |
| `reopen --in doc.md --id ID` | Reopen a resolved comment. |
| `reply --in doc.md --id ID --body B` | Reply in a thread. |
| `commit --in doc.md [--message M] [--push]` | Stage doc + sidecar (+ summaries) in one commit; `--push` pushes. |
| `pr --in doc.md` | Open a GitHub PR for the doc (approval happens there via `gh`). |
| `summary --in doc.md --role "Label" --file s.json` | Write a role-tailored summary (see live loop). |
| `render --in doc.md [--open]` | (Re)generate the static review page. |
| `start --in doc.md [--port N] [--open]` | Init-if-needed **then** serve. Use this to launch — it never errors on a fresh doc. |
| `serve --in doc.md [--port N] [--open] [--slack-webhook URL]` | **Live** loopback review server (requires an existing sidecar; prefer `start`). |

## The live loop (agent-in-the-loop)

When a human wants an interactive review, **you are the loop**:

1. Launch the server **as a background process** so its output reaches you:
   `node <repo>/skills/seal-review/scripts/seal.mjs start --in doc.md --open`
   (`start` = init-if-needed + serve; plain `serve` errors on a doc with no sidecar yet)
2. Each human action prints one `SEAL_EVENT {…}` line on stdout. React:
   - `summary_request {role}` → write a role-tailored digest, run `seal summary --in doc.md --role "<role>" --file <json>`. The page polls and swaps it in.
   - `comment` / `suggestion` / `accept` / `doc_edited` → triage, reply, or revise the doc and let it re-render.
3. Stop the background process when the user is done.

No agent is needed for the non-generative actions (comment, mention, accept,
dismiss, edit, status, render) — only a *new typed role* (generate) calls back to you. Everything writes the local files; git is the transport.

## Guarantees / non-goals

The local plugin does review only — comments and suggestions. It has no
approval / sign-off / quorum / submit concept: approval is your normal GitHub PR,
which the team approves or merges on GitHub (Seal doesn't track that state).

Content-hash–bound, tamper-**evident** (not tamper-proof — the sidecar is editable
plaintext; git history is the real audit trail). Identity is self-asserted.
In-app, verified-identity (WebAuthn) approvals with stages/quorum + a hosted shared
link are the paid `seal publish` step (the hosted sealmd.net tier), out of scope here.
