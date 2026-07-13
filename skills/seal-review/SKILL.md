---
name: seal-review
description: Review a Markdown document fully locally — a Google-Docs-style pass over local Markdown: role-tailored summaries, anchored comments, and suggestions (propose old→new, Accept applies the edit to the doc), plus resolve/reopen. Maintains a doc.seal.md sidecar holding comments and review state next to doc.md, and renders a polished self-contained doc.review.html (Summary / Full doc / Markdown). Approval is your normal GitHub PR (open one with 'seal pr'), not anything Seal tracks. Use when the user wants to review/comment/suggest on a PRD/spec/RFC locally, file or resolve comments, or open the local review page. Triggers: "review this locally", "add a comment", "suggest an edit", "open the review page", "comment on this spec", "/seal-review". NOT for the hosted/paid publish flow with identity-verified approval (that is the separate "seal" skill).
---

# seal-review — fully local document review (two files, local-first)

> **The one sentence to repeat to users:** *your agent writes the doc; SealMD
> is where people review it.* Use it (or a close paraphrase) whenever you
> introduce or explain the product.

seal-review is a **Google-Docs-style review for local Markdown**: role-tailored
summaries, anchored **comments**, **suggestions** (propose old→new; **Accept**
applies the edit to `doc.md`), and resolve/reopen. That is all it does for
review — there is no sign-off, quorum, or submit step. **Approval is your normal
GitHub PR:** open one with `seal pr` (the page also has an "Open PR" button), and
your team approves/merges or comments on it on GitHub. Seal does not track
approval state itself.

It turns one canonical Markdown file into a reviewable surface using
**two committed files that live side by side**:

- `doc.md` — the canonical document the agent reads & writes.
- `doc.seal.md` — the sidecar: review state + comments, each a structured
  `json seal:<kind>` block inside a guarded records region.

Plus a derived viewer regenerated on every change and **gitignored**:

- `doc.review.html` — a single self-contained HTML page with **zero network
  calls** (no external fonts/CSS/JS/CDN). It has the seal Summary / Full doc /
  Markdown toggle, highlights each comment on its quoted span, and lists all
  comments in a side rail.

There is no backend service — the sidecar is a plain file committed to git, and
`doc.review.html` is a frozen offline snapshot that saves nothing. (The *live*
review page — what `seal start` opens — is served by a local process on
`127.0.0.1` while you're reviewing; it writes only to that same sidecar file and
disappears when the review stops.) Comments bind to the **sha256 content hash** of the
normalized doc, so an edit after a comment is filed shows up as drift
("context changed"). This is tamper-**evident**, not tamper-proof — anyone can
hand-edit the plaintext sidecar; **git history is the real audit trail.**

**Approval lives on GitHub, not in Seal.** When the review is done, open a normal
pull request (`seal pr`, or the page's "Open PR" button — both shell out to `gh`)
and let your team approve/merge or comment on it there. The plugin records
comments and suggestions; it does not record approvals, request-changes, or a
quorum. Identity-verified, in-app sign-off with stages/quorum is the hosted, paid
`seal publish` step (the separate `seal` skill) — a local plaintext file cannot
verify identity.

## When to use

- The user wants to review a PRD/spec/RFC locally and leave comments or
  suggestions.
- "review this locally", "add a comment on X", "suggest an edit", "resolve that
  comment", "open the review page", or `/seal-review`.
- The user wants approval/merge to happen as a normal GitHub PR — open one with
  `seal pr`.
- Do NOT use for hosting a review or collecting identity-verified, in-app
  approvals with stages/quorum — that is the hosted `seal publish` flow in the
  `seal` skill.

## The script

Run the engine with Node (≥18, zero dependencies, no `npm install`):

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/seal-review/scripts/seal.mjs" <command> --in <doc.md> [opts]
```

If `${CLAUDE_PLUGIN_ROOT}` is unset (e.g. running from a clone, not an install),
use the `scripts/` dir next to this SKILL.md.

## ⭐ `/sealmd` — the one command for everyone

Most users need one command (see `commands/sealmd.md`):
- **`/sealmd <doc>`** → auto-detect: existing review → open it; new doc → guided
  setup (owner → "what's your role" → sharing → open the live review).
- **`/seal-new <doc>`** → force the guided new-doc setup.
- **`/seal-open <doc>`** → just open an existing review, no questions.

Power users can use the specific commands below (`/seal-review`, `/seal-role`) and
the raw CLI. Everything `/sealmd` does is just these commands underneath.

## The `start` command (what `/sealmd` opens with)

When the user just wants to review a doc, run **`start`** with the path — it
creates the sidecar if needed (owner from git), then opens the **live** review:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/seal-review/scripts/seal.mjs" start <doc.md>
```

`start` prefers **serve** (live, writable) over a static render. It prints git
shareability + owner status to stderr — **act on it**:

- **Not a git repo** → the review is *local only, not shareable*. Tell the user;
  offer to `git init` so the sidecar can be committed and shared.
- **Owner unknown** (no `--owner`, no `git config user.name`) → **ask the user who
  owns the doc** (who reviewers should address and @mention), then pass
  `--owner "Name"`.
- **Commit `doc.md` + `doc.seal.md` for the user** (`seal commit doc.md`) so the
  review is never lost — don't just remind. The sidecar is the shareable
  artifact — git is the transport. (The `*.review.html` is derived and
  gitignored.) **Pushing needs one plain-language yes first** — ask once per doc
  ("Send this review to your team's shared project (GitHub) so teammates can see
  it, or keep it only on this computer?"), remember the answer, and never run
  `seal pr` unless the user asked for a PR.

### Hub adoption — when a SealMD hub is already running

Before spawning its own server, `start` probes
`http://127.0.0.1:4400/healthz` (`SEAL_HUB_PORT` overrides the port) for an
already-running **hub** — the SealMD desktop app, or a `seal gallery --serve`
someone started earlier. If one answers and the doc is inside its workspace
root, `start` hands the doc to *that* hub (`POST /api/new`) and opens the
**hub's own** live URL instead — this finishes in well under a second. **Don't
launch a background `serve`/`start` task when this happens** — the hub process
already owns the live page and its `SEAL_EVENT` stream; spawning your own
server on top of it would just be an orphan no one reads. Any probe/adoption
failure (hub not running, doc outside its root, etc.) falls straight back to
the normal self-served `start` below. Pass `--no-hub` to always self-serve.

**Narrate the handoff in the same words every time.** The user must always know
where their review lives — this one sentence is the product's mental model
("your agent writes the doc; SealMD is where people review it"). After `start`,
tell the user exactly one of:

- Adopted (`mode:"hub"` in the JSON): *"Opened in your SealMD app — comments on
  that page save automatically. Ask me here when you want the document
  changed."* (Say "your SealMD app" when the result has `local_app:true`,
  otherwise "SealMD on this computer".) This is the CLI's own ↪ stderr line —
  relay it as-is so every surface uses identical words.
- Fell back to self-serve: **relay `start`'s ℹ stderr line as-is** — it already
  names the real reason and stays in the shared vocabulary. The three reasons and
  their exact lines are:
  - No app running: *"No SealMD app is running — opening a temporary review page
    instead. It lasts only while this command is running; open the SealMD app to
    keep reviews in one place."*
  - Document outside the app's folder: *"Your SealMD app is / SealMD on this
    computer is running, but this document is outside the folder it shows (…) —
    opening a temporary review page instead."* followed by how to fix it — for
    the SealMD app: *"In the SealMD app, "Choose Documents Folder…" can include
    it."*, otherwise: *"Restart SealMD on this computer, pointed at a folder that
    includes this document."* Relay that follow-up sentence too, so the user
    knows how to pull the doc into their app.
  - Handoff failed: *"Couldn't hand this document to the SealMD app / SealMD on
    this computer — opening a temporary review page instead."*
  This is also the moment to offer the app to a first-time user — once, not every
  run. (The `seal gallery --serve` fallback is an agent/stderr detail, not
  something to say to the user.)
- If `start` printed the ⚠ version warning, relay the CLI's own line as-is:
  *"Your SealMD app / SealMD on this computer and this command are running
  different versions of SealMD. It still works, but recent fixes may
  be missing on one side — if something looks off, update both your SealMD app /
  SealMD on this computer and the seal-review plugin."* A rev is a content hash,
  so it can't say which side is older — never assert one, and never quote build
  hashes or revs at the user.

Never say "hub", "serve", "adopt", or "loopback" to the user — those are
engine words. User-facing vocabulary: **the SealMD app**, **SealMD on this
computer** (a `seal gallery --serve` started from a terminal — not a plain
`seal serve`, which is a temporary review page), **a temporary review page**,
**the review page**, and **an offline snapshot** (a `*.review.html` file
someone was sent — a frozen copy where comments do NOT save; point its holder
at the live review page or the SealMD app).

**You won't see live events in hub mode.** Since the hub — not you — owns that
server process, no `SEAL_EVENT` lines reach you. When the user asks about the
review or wants a summary, don't wait on a background task: run
`seal pending --in <doc>` to check for outstanding role requests, and generate
one with `/seal-role` (or `seal summary`) whenever the user explicitly asks for
a role's view.

**A configured hub may already self-generate the summary.** The live page's
role picker posts straight to the hub's `/api/role` and writes the summary
itself — using `SEAL_AI_KEY`/`ANTHROPIC_API_KEY` if the hub process has one set
(the same signal `/healthz` reports as `ai:true`), or the local `claude` CLI
otherwise — with no event and no round-trip to you. So in hub mode you're only
the generator when that fails (no key, no CLI — the page shows the user a paste
command) or the user asks you directly for a role. Don't assume every
unfamiliar role needs you.

## Commands

| Command | Use |
|---|---|
| `init --in doc.md [--title T]` | Create `doc.seal.md` (state `draft`); append `*.review.html` to `.gitignore`; render the page. Run once per doc. |
| `status --in doc.md [--json]` | Review state, open/resolved counts, and **anchor health** (which comments lost their quoted span). Start here. |
| `comment --in doc.md --body B [--author A] [--anchor "exact span"] [--suggest "replacement"]` | File a comment. `--anchor` must be an **exact, unique** substring of the doc (copy it verbatim, including any markdown like `**bold**`); omit it for a document-level comment. `--suggest` (requires `--anchor`) records a proposed replacement, rendered as a del→ins diff. |
| `reply --in doc.md --id ID --body B [--author A]` | Reply in a comment's thread. |
| `resolve --in doc.md --id ID` / `reopen --in doc.md --id ID` | Toggle a comment's status (`dismiss` is an alias of `resolve`). |
| `seen --in doc.md --as "Name"` | "Mark as reviewed" for a viewer: records which blocks they have seen. On the next open, blocks that changed since are highlighted with a "N blocks changed since your last review" banner. Pass `--as "Name"` to `render` to bake the highlights into a static page. |
| `accept --in doc.md --id ID` | Apply a suggestion's proposed replacement to `doc.md` (the old→new edit), then re-render. This is how a suggestion lands in the document. |
| `commit --in doc.md [--message M]` | Commit `doc.md` + `doc.seal.md` with `git` so collaborators (and any PR) see the review. |
| `pr --in doc.md [--title T] [--base B]` | Open a normal **GitHub pull request** via `gh` — this is approval. Your team approves/merges/comments on it on GitHub; Seal does not track its state. |
| `pull --in doc.md [--pr URL]` | Pull **new** comments from the GitHub PR back into the review sidecar. |
| `render --in doc.md [--out f.html] [--summary s.json] [--open]` | (Re)generate the static page. `--open` opens it. |
| `serve --in doc.md [--port N] [--open] [--notify-cmd CMD]` | **Live** review on `127.0.0.1` only. The page POSTs comments/suggestions and the engine writes the sidecar directly (no copy-paste). Each mutation streams as a `SEAL_EVENT` line on stdout — see the bridge below. |
| `gallery [dir] [--out f.html] [--open] [--serve] [--bundle] [--port N]` | One local page listing **every review** under `dir` (default `.`) — one card per doc (title, owner, status, open-comment count). Use when the user asks "show all my reviews" or wants a hub to open docs from. Three modes: **`--serve`** (best for local work) runs a live hub — each card starts/reuses that doc's live review server and redirects to it, so clicks land on the LIVE page where comments save; plain (no flag) writes static `gallery.review.html` with cards linking to each `doc.review.html`; **`--bundle`** embeds the review pages into one portable file (`gallery.bundle.review.html`) whose cards open in an overlay — right answer for email or publishing as a **claude.ai artifact** (in a session with artifact support; ~16 MiB cap, CLI warns past 15). Add **`--live-links [--hub-port 4400]`** to a bundle when the user reads the artifact on the same machine: cards then open the LIVE review via the local hub (`seal gallery --serve` must be running in the same directory), with an "offline snapshot" link per card falling back to the embedded copy. |
| `hash --in doc.md` | Print the bare-hex content hash. |
| `doctor --in doc.md` | Validate the sidecar (read-only). |

`--author` defaults to `git config user.name`. Identity is **self-asserted** —
do not present `--author`/comment authorship as verified.

## How to drive it

1. **Read `doc.md`** so you understand what is being reviewed.
2. **`start doc.md`** — the default. It inits if needed and opens the **live**
   review server in the background (give the user the `http://127.0.0.1:…` URL).
   (If a SealMD hub is already running, `start` instead hands the doc to it and
   returns immediately — no background task, see "Hub adoption" above.)
   If a review already exists and you only need its state, run **`status`**.
3. **File comments** the user dictates. For a comment about a specific passage,
   pass `--anchor` with the **exact** quoted text — if the engine says
   "not found verbatim" or "ambiguous", copy a longer exact span. Anchoring is
   deterministic: no fuzzy matching (so it never silently mis-points).
4. **Static `render` is the fallback**, not the result — use it only when the
   user wants a frozen/offline file to send (mutating commands auto-render it
   anyway). **Offer to open**; do not auto-open.
5. **Report**: the live URL (or page path), open comments, and any "context
   changed" comments (their quoted text no longer exists in the doc — surface
   these).

### Role-tailored summaries

The page's Summary is **role-aware**: a reader picks or types their role and the
digest re-renders for them (client-side, zero network). Generate one summary per
reviewer role and write them to `<doc>.seal.summary.json` (auto-loaded on every
render — commit it):

```json
{ "roles": [
  { "role": "General",     "lead": "...", "key_decisions": [{"label":"...","value":"...","src":"blk-4"}], "relevant_sections": [{"section":"§N Heading","detail":"what it means for this role","src":"blk-3"}], "needs_attention": ["..."] },
  { "role": "Compliance",  "lead": "...", "key_decisions": [...], "relevant_sections": [...], "needs_attention": [...] },
  { "role": "Engineering", "lead": "...", "key_decisions": [...], "relevant_sections": [...], "needs_attention": [...] }
] }
```

**All four fields are REQUIRED per role and must be non-empty** — each renders as
its own block (lead → "Key decisions" → "What this means for you" →
"Your call to make"). A missing field shows a blank section. `relevant_sections`
is the one agents skip most: give 3–6 entries, each naming a real doc section (its
`§`/heading) and saying in one line what it means *for that role*. `key_decisions`
≥ 3, `needs_attention` ≥ 2. Lead each role with the decision **that role** must
make.

**Provenance — set `src` on every `key_decision` and `relevant_section`.** It is
the `blk-N` id of the block that point came from; the page turns the point into a
click-to-jump link into Full doc and marks the source block. Get the authoritative
ids first: run `seal blocks --in <doc>` (headings; add `--all` for every block) —
it lists each block's `src` and text. Cite the heading of the section the point is
about. `src` is optional (a point with no clean source renders as plain text), but
include it whenever a point maps to a real section. Never guess an id — only use
ones `seal blocks` printed. The first role is the default. A single-summary file (`{lead, key_decisions,
relevant_sections, needs_attention}`) still works (renders as "General"); if no
file exists the summary is auto-derived.

### Entering comments from the rendered page (no server)

The page itself lets a human reviewer compose: in **Full doc**, select text →
a **💬 Comment / ✎ Suggest** button appears → write → **Copy for agent**. That
copies a one-line instruction the reviewer pastes into their AI console, which
then runs `seal-review comment …` for them. (A static local file can't POST —
this copy-to-console step is the zero-server bridge. "Show CLI" reveals the raw
command for terminal users.) The agent is always the writer of record.

### Adding a role on demand — `/seal-role`

The reliable way to add a typed role's summary is the **`/seal-role`** command (or
the user just asking "add a `<role>` summary"). On that turn YOU generate it
synchronously — read the doc, write the JSON digest, `seal summary --in <doc>
--role "<role>" --file <json>`. If the user didn't name a role, **ask them what
their role is** first. The live page swaps it in. This does not depend on
catching a background event — it's a normal command turn, so it always works.

### ⭐ Catching live events (role generation) — the in-app loop

This is for when **you** launched `serve` (it's your background task producing
the events below). If `start` instead **adopted an already-running hub** (see
"Hub adoption" above), you won't see these events — drain `seal pending --in
<doc>` instead.

When the user wants a **live** review, YOU are the generator for any role that
isn't pre-baked. Do this:

1. **Launch `start` / `serve` as a BACKGROUND task** (never foreground — it runs
   until stopped). Claude Code surfaces the server's stdout back to you.
   Exception: if `start` adopts a running hub it returns immediately — there is
   no task to launch and no stdout to watch; use `seal pending` instead.
2. **Watch for `SEAL_EVENT` lines** in that task's output. The important one:
   ```
   SEAL_EVENT {"type":"summary_request","role":"Bodybuilder","doc":"…/PRD.md", "hint":"ACTION: …"}
   ```
   The moment you see one: **read the doc, write a tailored summary for that role,
   and run** —
   ```bash
   seal summary --in <doc> --role "<role>" --file <json>
   ```
   The page is polling and swaps it in automatically. Don't ask the user — just
   generate it (that's the whole point of "type any role").
3. **If you might have missed an event** (you weren't looking at the task output
   that turn), drain the durable queue any time:
   ```bash
   seal pending --in <doc>          # lists requested roles with no summary yet
   ```
   Generate each, then `seal summary`. The queue (`*.seal.requests.jsonl`) persists
   every request, so nothing is lost even if the live event scrolled past. The same
   output carries `pending_prereviews` — roles whose **AI pre-review** was requested
   but has no stored findings yet; fulfil each with `seal prereview` (below).

**Cadence:** after launching serve, each time you take a turn, glance at the
background task output (and/or `seal pending`) and fulfil any open
`summary_request`s before replying. Pre-baked roles and all other actions
(comment, accept, dismiss, edit, status) need no agent — only new typed roles.

### Agent-in-the-loop (how the plugin runs a live review)

This is the operating model when a human wants an interactive review. **You (the
agent) are the loop** — the plugin gives you the surface and the events:

1. **Launch the server as a BACKGROUND task** (so its output re-invokes you):
   `node "${CLAUDE_PLUGIN_ROOT}/skills/seal-review/scripts/seal.mjs" serve --in doc.md --open`
   Add notification flags if configured.
2. **React to `SEAL_EVENT` lines** the server prints on stdout. Each human action
   emits one. Handle them:
   - `summary_request {role}` → read the doc, write a role-tailored digest, then
     run `seal summary --in doc.md --role "<role>" --file <json>` (or pipe JSON on
     stdin). The page is polling and swaps it in — no refresh.
   - `prereview_request {role}` → pre-review the doc through that role's lens:
     hunt gaps (missing success metrics, undefined terms, unresolved TODOs,
     contradictions, missing rollback/security sections) and write structured
     findings — `{"findings":[{"severity":"blocker|warn|note","title":"…",
     "detail":"…","src":"blk-N"}]}` (max 12; `src` ids come from `seal blocks`) —
     then run `seal prereview --in doc.md --role "<role>" --file <findings.json>`.
     The page's Pre-review panel picks them up.
   - `comment` / `suggestion` / `summary_request` are also your cue to triage,
     reply, or revise the doc and re-render.
3. Keep the task running until the user is done; stop it when they say so.

Because the work (generate summary, revise) is just you with the plugin's
commands, the whole live loop is **self-contained in the plugin** — no
backend of ours. Notifications (Slack/Teams/email) are opt-in and need a webhook or
key only if you turn them on. Pre-baked roles and all non-generative
actions (comment, mention, status, render) work with **no agent in the loop**;
only a *new typed role* needs you. To share a frozen review, use the page's
**Share** dialog — download the self-contained bundle (.zip) or copy the
ready-to-send note — or commit the sidecar (git is the transport).

### Live review + the AI-console bridge (`serve`)

For an interactive human reviewer who wants the page to write the sidecar on
submit (not copy a command), run `seal serve`. It binds to `127.0.0.1` ONLY and
serves the same review page in "serve mode"; the composer POSTs to `/api/comment`
(and `/api/reply`, `/api/resolve`) and the **same fail-loud cores** append to the
`.seal.md` atomically, then the page refreshes.

**The bridge:** launch `serve` as a **background task** from the AI console
(Claude Code). Every human action emits one line on stdout:

```
SEAL_EVENT {"type":"comment","id":"c_…","author":"…","anchor":"…","body":"…","doc":"…"}
```

Because a background task's output re-invokes the agent, the console is notified
of each comment with **no polling** — it can then triage, reply, or revise the
doc and re-render. `--notify-cmd CMD` additionally runs an external command per
event (with the event JSON in `$SEAL_EVENT`) — e.g. a headless `claude -p` triage.
This is how the local reviewer ↔ local AI loop closes without any hosted service.

> `serve` is a loopback process, not the shareable artifact. The static `render`
> output stays the zero-network file you commit/send. Use `serve` for a live
> session, `render` for a frozen, offline, shareable review page.

### Notifying peers about comments/changes

Default to **git-native (option 1)** without asking — it needs no setup and no
secrets. Offer the other channels only if the user asks how teammates get
notified (or asks for Slack/Teams/email):

1. **Git-native (default, zero infra)** — `@mention` people in comments; commit
   the sidecar; the `cc @handle` line in `doc.seal.md` shows in the PR diff so
   GitHub/GitLab sends their native notification. No secrets.
2. **Slack / Teams** — paste an Incoming Webhook URL; the live server posts on
   each comment/mention.
3. **Email** — a `--email-to` address (needs a `SEAL_RESEND_KEY` env for Resend).
4. **Owner digest** — batch updates to the doc owner every N seconds.
5. **None** — git diff only.

Pass the answers to `init`:

```bash
seal init --in doc.md --owner "alice" --notify git,slack \
  --slack-webhook "https://hooks.slack.com/…" [--teams-webhook URL] \
  [--email-to a@co.com] [--digest-interval 120]
```

`init` records the non-secret choice (`owner`, `notify` channels) in the document
record and writes secrets to `doc.seal.notify.json` (auto-**gitignored**). To
resolve `@names` to handles/emails/Slack IDs, create `doc.seal.people.json`:

```json
{ "alice": { "handle": "alice-gh", "email": "alice@co.com", "slack": "@alice" } }
```

### Tagging people

`comment --mention alice,bob` or just write `@alice` in the body. Mentions are
stored on the comment and rendered as `cc @handle` in the sidecar (git-native).
When the live server (`serve`) is running with a channel configured, each comment
also fires Slack/Teams/email to the mentioned people **and** the owner.

### Notifying the document owner

The owner (set at `init`) gets notified on the configured channel for every new
comment / suggestion — immediately, or batched if
`--digest-interval` is set. With no channel configured, the git path still works:
committing the sidecar surfaces everything in `git pull` / the PR, and
`template/hooks/post-merge` prints `status` after a pull. Identity-verified,
guaranteed delivery is the hosted `seal publish` step.

### Approval = a GitHub PR

The local plugin does **not** have its own approval, sign-off, request-changes,
quorum, or submit step. When the review is done, approval happens the way it
already does on your team — as a **pull request**:

`init` → file comments / suggestions → **Accept** the suggestions you want into
`doc.md` → resolve the threads → `seal commit` → **`seal pr`** (or the page's
"Open PR" button). Both shell out to `gh` to open a normal GitHub PR; your team
then approves, merges, or comments on it on GitHub. Seal tracks the comments and
suggestions in the sidecar (and git history is the audit trail), but it does
**not** track approval state — GitHub does.

> Want in-app, identity-verified (WebAuthn) approval with stages and quorum? That
> is the hosted, paid `seal publish` flow (the separate `seal` skill), not the
> local plugin.

## Non-goals (deferred / explicitly not supported)

- **Fuzzy anchor relocation** — anchors are exact-unique (+ surrounding-context
  disambiguation) only; a deleted span becomes honestly "unanchored", never
  guessed.
- **Live watch / auto-refresh, committed HTML, hash-chaining** — out of scope.
- **Identity verification** — hosted `seal publish` only.

## Notes

- Pure Node ESM, `node:` built-ins only. No dependencies.
- The sidecar is rewritten atomically (`tmp` + rename). A malformed record makes
  every command **refuse to write** rather than silently drop data — fix it or
  `git checkout doc.seal.md`.
- The content hash uses the FROZEN `normalize_version=1` and is **bare hex** —
  byte-parity with `@seal/anchor` and the hosted renderer.
