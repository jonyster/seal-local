<div align="center">

# ◆ &nbsp;sealmd

### Get the right people to actually review what your agent wrote.

*Point sealmd at any agent-written Markdown doc — PRD, spec, RFC, contract — and it becomes a clean review page right in your repo. Each reviewer gets an AI summary written for their role, jumps to the slice that's theirs, comments, and suggests edits — and your git stays the source of truth, with accepted changes committing straight back. Sign-off is your normal GitHub PR. No copy-paste, no chasing review in Slack.*

<br>

[![Zero dependencies](https://img.shields.io/badge/dependencies-0-success)](#)
[![Node ≥18](https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-black)](LICENSE)

<br>

```
/sealmd
```

<sub>Install once for your agent — Claude Code: see <a href="#install">Quick start</a>; Cursor / Codex / Copilot: see <a href="AGENTS.md">AGENTS.md</a>.</sub>

</div>

---

## Why

Your agent writes a PRD, a spec, an RFC. Then a human has to **actually read it** — and a 6,000-word doc nobody reads is a rubber stamp, not a review.

**sealmd** makes that review real, without a SaaS or an account — and **your git stays the source of truth**:

- **A doc, not a dashboard** — a calm, paper-feeling page a busy reviewer reads in minutes.
- **~90-second summary your agent tailors to each reviewer's role** — Compliance sees compliance, Eng sees architecture (a generic one renders if you skip it).
- **Comment & suggest right on the text** — select a span, leave a note or a proposed edit; **Accept** commits the change straight back. Google-Docs-style review, in your repo.
- **Sign-off is your PR** — when the doc's ready, open a GitHub PR (`seal pr`) and your team approves or comments on it on GitHub. Seal doesn't invent its own approval state.
- **No lock-in** — it's two Markdown files in your repo. Diff them, commit them, own them.

> The local tier is **honest, not cryptographic**: authors are self-asserted and the sidecar is editable text — `git diff` and git history are the audit trail (tamper-**evident** via a sha256 content-hash, not tamper-proof). Verified identity + an in-app, identity-verified approval workflow are the separate paid `seal publish` step. Everything else is right here, free.

---

## Who it's for

Anyone whose **agent produces docs that other people need to review** — you run the agent (Claude Code, Cursor, Codex, Copilot); the reviewers just open a page, comment, and suggest. When it's time to sign off, open a GitHub PR. You don't have to be an engineer; you do have to run an agent.

---

## The model

```
doc.md            the document under review                              ← committed
doc.seal.md       the sidecar: comments, suggestions, state             ← committed
doc.review.html   a self-contained review page                          ← generated, gitignored
```

`doc.seal.md` is human-readable Markdown whose records live in guarded `json seal:<kind>` blocks — readable in any editor, diffable in any PR, parseable by the tool.

---

## Quick start

In **Claude Code** (or Cursor / Codex / Copilot), first time? **Install below and
restart Claude Code first** — the `/sealmd` command only loads after a restart.
Once installed (see [Install](#install) below), just say:

```
/sealmd doc.md
```

`/sealmd` is the only command most people need. **New doc** → it asks the owner
and your role, then opens the live review. **Existing doc** → it just opens it.
(`/seal-new` and `/seal-open` are the explicit versions; `/seal-role` adds another
role-tailored summary.)

In the page → pick a **role** for a tailored summary → select text to **Comment / Suggest** → **Accept** a suggestion (it rewrites `doc.md`). When the doc's ready, open a GitHub PR (`seal pr`) and your team signs off there.

#### Install

1. **Add the marketplace** — `jonyster/sealmd` is the GitHub repo to add:
   ```
   /plugin marketplace add jonyster/sealmd
   ```
2. **Install the plugin** — `sealmd` is the marketplace name to install from:
   ```
   /plugin install sealmd@sealmd    # sealmd@sealmd = plugin-name@marketplace-name (both named sealmd)
   ```
3. **⚠️ Restart Claude Code** — this step is not optional. The `/sealmd` command
   only loads after a restart; run it before restarting and you'll get an
   `unknown command` error.

> **Troubleshooting — `/sealmd` says unknown command?** You almost certainly
> skipped the restart. Fully quit and reopen Claude Code, then try again.

**Update to the latest** (restart alone won't fetch new versions — refresh the marketplace cache first):
```
/plugin marketplace update sealmd
/plugin                            # sealmd → Update, then restart
```
**Cursor / Codex / Copilot:** no plugin install — the rules/instructions files ship in the repo; see [AGENTS.md](AGENTS.md) for the one-step wiring.

<details>
<summary>Power users — drive the CLI directly</summary>

The whole engine is one plain Node CLI: `skills/seal-review/scripts/seal.mjs`. Subcommands: `start`, `comment`, `accept`, `resolve`, `reopen`, `reply`, `dismiss`, `pending`, `status`, `summary`, `gallery`, `pr`, `share`, `serve`, `render`, `commit`, `init`, `pull`, `doctor`, `hash`. (Suggestions are filed via `comment` with `old → new` and applied via `accept`.)

```bash
ENG="node /path/to/sealmd/skills/seal-review/scripts/seal.mjs"
$ENG start   doc.md                                                  # init-if-needed + open live review
$ENG comment --in doc.md --body "tighten scope" --anchor "exact span" --mention alice
$ENG comment --in doc.md --body "why" --anchor "old text" --suggest "new text"   # a suggestion
$ENG accept  --in doc.md --id <id>                                   # apply the suggestion to doc.md
$ENG pr      --in doc.md                                             # open a GitHub PR for sign-off (via gh)
```
</details>

<details>
<summary>Wire it into any AI agent</summary>

The engine is one plain CLI, so the same tool drives them all — each just reads its own instruction file:

| Agent | Reads |
|---|---|
| **Claude Code** | `.claude-plugin/` + `skills/seal-review/SKILL.md` — install via `/plugin` |
| **Cursor** | `.cursor/rules/seal-review.mdc` |
| **OpenAI Codex** | `AGENTS.md` |
| **GitHub Copilot** | `.github/copilot-instructions.md` |

All point back to the canonical [`AGENTS.md`](AGENTS.md).
</details>

---

## How the live review works

```mermaid
flowchart TD
    H["🧑 Reviewer · browser"]
    S["⚙️ sealmd serve · 127.0.0.1 (loopback)"]
    A["🤖 AI agent"]
    F["📄 doc.md + doc.seal.md"]
    G["🔀 git / PR (sign-off)"]
    N["📣 Slack · Teams · Email (opt-in)"]

    H -->|"comment · suggest · @tag"| S
    S -->|"writes"| F
    F -->|"commit · seal pr"| G
    S <-->|"SEAL_EVENT ⇄ role summary"| A
    S -.->|"opt-in webhooks"| N
```

The review server binds `127.0.0.1` and token-authenticates every action. The page **writes your local files**; each action streams a `SEAL_EVENT` to the agent, which writes back role-tailored summaries. There's no backend of ours — the core review loop needs no keys; only opt-in Slack / Teams / email notifications make any outbound call. Git is the transport between people.

---

## Features

| | |
|---|---|
| **Role-tailored summaries** | Pick or type a role; your agent writes the digest for it. A generic summary renders with no agent. |
| **Anchored comments** | Select text → comment. Click a highlight → jump to its comment, and back. |
| **Suggestions** | Propose `old → new`; **Accept** applies it straight to `doc.md`. |
| **Resolve / reopen** | Mark a comment thread resolved, or reopen it. |
| **Rich rendering** | Mermaid diagrams, LaTeX math (KaTeX — self-hosted, offline), and task-list checkboxes (native, disabled inputs — offline) all render in the page. |
| **Sign-off via PR** | When the doc's ready, open a GitHub PR (`seal pr`, via local `gh`); your team approves/merges it on GitHub. |
| **@mentions** | Tag people (auto-scraped from the doc); notify via opt-in Slack / Teams / email. |
| **Gallery** | `seal gallery [dir]` — one page listing every review under a folder (title, owner, status, open comments). `--serve` turns it into a live hub: clicking a card starts (or reuses) that doc's live review server and lands you on the live page, comments and all. `--bundle` embeds the review pages into the gallery itself: one portable file you can email — or publish as a **claude.ai artifact** (ask Claude Code: "publish gallery.bundle.review.html as an artifact") so your reviews are one click away from any device. |
| **Share** | A GitHub PR (via local `gh`), a portable self-contained HTML file, or a hosted read-only link (`seal share`). `seal share` uploads the doc **body** to sealmd.net for a ~2-week public read-only link — it needs a `SEAL_API_TOKEN` (mint one at [sealmd.net/settings/tokens](https://sealmd.net/settings/tokens)) and is consent-gated by a one-time notice, so it's the one sharing path that leaves your machine. It is **not** the paid identity-verified approval flow — that's the separate hosted `seal publish`. |
| **Dark by default** | Calm-paper light + dark, remembers your choice. |

---

## What it does — and doesn't

**Does** — anchored comments and suggestions on the live text, **Accept** that rewrites `doc.md`, resolve/reopen threads, role-tailored summaries, rich rendering (Mermaid diagrams, LaTeX math via KaTeX, native checkboxes), and a self-contained review **file** whose only outbound call is the Mermaid diagram runtime (fetched from a pinned CDN, and only when the doc actually has a diagram — gracefully falling back to the diagram source when offline).

**Doesn't** — verify identity (authors are self-asserted), make the sidecar immutable (it's editable text — `git diff` and the sha256 content-hash are the backstop), track its own approval/quorum state (sign-off is your GitHub PR), or guarantee notification delivery. Cryptographic identity and an in-app, identity-verified approval workflow are the hosted `seal publish` boundary.

> Two honest caveats: (1) the offline guarantee is about the generated `doc.review.html` **file** — while `seal serve` runs it is a local web server (loopback-bound and token-authenticated, but a server); (2) the review file makes exactly **one** network call of its own — the Mermaid diagram runtime, loaded via a runtime `import()` from a pinned jsdelivr CDN, and only if the doc contains a diagram (it falls back to showing the diagram source when offline or CSP-blocked). Everything else — CSS, fonts, the JS shell, math (KaTeX is vendored/self-hosted), checkboxes, comments, suggestions — is **inlined** into the single file; external images or links you put in the doc also load on open.

---

## Data handling

sealmd runs on your machine and stores everything in your own repo (`doc.md` + `doc.seal.md`). **No telemetry. Nothing is sent to the author or any sealmd service by default.**

Outbound network is **opt-in only**, off by default:

| Channel | Fires when you set | Data sent | To |
|---|---|---|---|
| Slack / Teams | `--slack-webhook` / `--teams-webhook` (or `SEAL_SLACK_WEBHOOK` / `SEAL_TEAMS_WEBHOOK`) | event text (who / what / doc title) | the webhook **you** provide |
| Email | `SEAL_RESEND_KEY` + `--email-to` (`SEAL_EMAIL_TO` / `SEAL_EMAIL_FROM`) | event text | [Resend](https://resend.com) under **your** key |
| GitHub PR | `seal pr` / `seal commit --push` | your commits & PR | GitHub, via your local `gh` CLI |
| Hosted read-only link | `seal share` (needs `SEAL_API_TOKEN`) | the **document body** | sealmd.net — mints a ~2-week-expiring public read-only link; consent-gated by a one-time notice |

A portable HTML file (`seal render`) sends **nothing of yours** — its only fetch is the pinned Mermaid runtime, and only when the doc contains a diagram (offline fallback: the diagram source). Webhook URLs and keys live in `*.seal.notify.json`, which is gitignored — remove the flags/env and the tool makes zero outbound calls. `seal share` is the one path that leaves your machine, and it is distinct from the paid identity-verified `seal publish` approval flow.

---

## Agent access (MCP)

`seal mcp` prints ready-to-paste MCP client config for both backends — same tool names, so an agent works unchanged against either:

- **Local** (always available, fully offline): a zero-dep stdio server over your `doc.md`/`doc.seal.md` files — `claude mcp add sealmd-local -- node <plugin>/skills/seal-review/scripts/mcp.mjs`, scoped by `SEAL_ROOT`.
- **Hosted** (shown once a token is connected — Share → *Connect sealmd.net account* in the live page, or `SEAL_API_TOKEN`): `https://www.sealmd.net/api/mcp`.

Neither backend has an approval tool — sign-off stays human (GitHub PR locally; verified session on sealmd.net).

---

## Roadmap

Fuzzy anchor relocation · `seal watch` auto-refresh · committed-HTML mode · git-provenance / signed-commit identity. *(Unshipped — not available yet.)*

---

<div align="center">

**MIT** · zero runtime dependencies · Node ≥18 · built to be forked · PRs welcome

*For the agents that write the docs — and the people who review them.*

</div>
