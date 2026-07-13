---
description: The one command for local document review. `/sealmd new <doc>` guides owner → your role → opens it. `/sealmd open <doc>` opens an existing review. No sub-command = auto-detect.
---

You are running the **sealmd** review flow. `$ARGUMENTS` may contain a doc path.
Be conversational — ask one question at a time, use sensible defaults, never dump
the whole list at once.

**Plain language:** to the user, call `<doc>.seal.md` **"the review file"** (it
holds the comments + suggestions, lives next to the doc, commit it). Never say
"sidecar" — it's jargon. Same for other internal terms below.

**What this is:** a Google-Docs-style **local** Markdown review — role-tailored
summaries, anchored **comments**, **suggestions** (propose old→new; Accept applies
the edit to the doc), and resolve/reopen. That's the whole review surface. There's
**no approval / sign-off / quorum / submit** here. **Approval = a normal GitHub
PR:** open one (`seal pr`) and your team reviews/approves/merges it on GitHub. Seal
doesn't track approval state itself. (The hosted tier — `seal publish` /
sealmd.net — is what has the in-app, identity-verified approval workflow.)

ENGINE (use ONLY this — the sealmd plugin's CLI):
`node "${CLAUDE_PLUGIN_ROOT}/skills/seal-review/scripts/seal.mjs"` (fallback: the
`scripts/` dir next to this command's skill). Call it `seal` below.

**CRITICAL:**
- Always open the **LIVE local server** (`seal start` / `seal serve`, run as a
  **background task**) and give the user the `http://127.0.0.1:…` URL. **Never**
  produce a static `*.review.html` as the result, and never run `render` as the
  primary action. **Exception:** if a SealMD hub is already running on this
  machine, `seal start` *hands the doc to it* instead of spawning a server —
  it returns almost instantly with the hub's own URL. Don't launch a background
  task in that case (there's no server of yours to watch); still give the user
  the URL. See `SKILL.md`'s "Hub adoption" section for the details — including
  the **fixed narration sentences** to use: relay `seal start`'s own stderr line
  verbatim. When it adopted the app that's the "Opened in your SealMD app…" line;
  when it fell back there are **three** reason-specific lines (no app running /
  document outside the app's folder / handoff failed) documented word-for-word in
  `SKILL.md` — quote whichever one the CLI printed, don't paraphrase a new one.
  And the rule: never say hub/serve/adopt to the user.
- This is **not** the hosted "seal" skill. Do **not** use any other `seal`
  command/skill that renders a static page or mentions `seal publish` /
  `SEAL_API_TOKEN`. If you can't resolve `${CLAUDE_PLUGIN_ROOT}`, find this
  plugin's `seal.mjs` on disk — don't fall back to a different tool.
  **One exception:** this engine's own `seal share` (step 5) is the sanctioned,
  opt-in hosted-link escalation — it uses `SEAL_API_TOKEN` deliberately and is
  allowed. The guardrail above is about not switching to a *different* tool.

## Step 0 — parse intent + find the doc

`$ARGUMENTS` may start with a sub-command:
- **`new`** → set up a new review (the journey below), even if a sidecar exists
  (then `init --force` only if they confirm overwriting).
- **`open`** → open an existing review, no questions.
- *(no sub-command)* → **auto-detect:** existing sidecar → `open`; else → `new`.

**Pick the doc — show a TWO-option menu (`AskUserQuestion`).** (Applies to
`/sealmd`, `/seal-new`, and `/seal-open` alike.) If `$ARGUMENTS` already has a
`.md` path or a git URL, skip the menu and use it. Otherwise ask:
- **"GitHub"** — the user pastes a git repo URL or a link to a `.md`. For a
  repo/remote, **`git clone <url>` locally first** and review the doc *inside the
  clone* (so the review file commits + pushes back = shareable); a bare raw-file
  URL is fetched but **local-only**.
- **"Local file"** — paste/type the path to a local `.md` (the automatic "Other"
  free-text slot). Suggest the likeliest `.md` as the placeholder if one is obvious.

Only after they pick, call it `DOC`. Existing = `<DOC>.seal.md` exists
(`seal status --in DOC --json` succeeds).

## `open` — open an existing review

Run `seal start DOC` as a **background task**. Give the user the
`http://127.0.0.1:…` URL. Done — no questions. (If there's no sidecar yet, say so
and offer `/sealmd new DOC`.) If a hub is already running, `start` adopts it and
returns immediately with its URL instead — no background task needed then.

## `new` — set up a review (ask one at a time)

1. **Confirm the doc** — "Reviewing `DOC` — correct?"
2. **Owner = the doc's author/publisher**, not the local reviewer. `init` detects
   it from the doc (frontmatter `author:`/`owner:` or an "Author:" line); if the
   doc has none, it falls back to the git user. **Confirm: "Owner = *<detected>*?"**
   — and if the doc was published by someone else (e.g. an external repo) make sure
   the owner is *that* author, not you. If nothing's detected, **ask who the doc's
   author is**. (Override with `--owner "Name"`.)
3. **Your role** — **ask: "What's your role for this review?"** (Compliance, Eng,
   PM, Legal, a job title — anything). You'll generate that role's summary so
   their view is tailored from the first open.
4. **Sharing — don't ask about transport; auto-detect.** Sharing is always git,
   so there's no transport choice to present. Repo has a remote → step 5 commits,
   and pushes **only after the one-time plain-language yes** (see step 5). No
   remote (or not a repo) → tell the user it's **local-only / saved on disk** and
   offer to add one (`git remote add origin <url>`, or open from a cloned repo).
   Never show a sharing menu — the only sharing question is that single
   push consent.
5. **Set up + start:**
   ```bash
   seal init   --in DOC --owner "<owner>"
   seal blocks --in DOC                                            # heading → blk-N jump targets
   seal summary --in DOC --role "<their role>" --file <tmp.json>   # generate their tailored view
   seal start  DOC                                                 # opens the LIVE review (background)
   ```
   Build `<tmp.json>` and set `"src":"blk-N"` on each `key_decision` /
   `relevant_section` (from `seal blocks`) so summary points link into the Full
   doc. See `/seal-role` for the full schema.
   **In a git repo, COMMIT the review so nothing is lost — don't just remind.** Run
   **`seal commit DOC`** (one call: stages the doc + review file +
   summaries, commits; never touches the gitignored derived/secret files).
   **Before the first push, ask ONCE — in plain language, the user may not be
   technical** (AskUserQuestion): "Send this review to your team's shared project
   (GitHub) so teammates can see it, or keep it only on this computer?" Options:
   **Share with team** / **Keep on this computer**. Remember the answer for this
   doc: share → this and every later commit uses `seal commit DOC --push`; keep
   local → plain `seal commit DOC` from then on, no re-asking (mention they can
   say "share it with the team" anytime to change). **Never push without that one
   yes, and never run `seal pr` unless the user asked for a PR.**
   If `DOC` isn't in a git repo, say the review is **local-only / not shareable**
   and offer to `git init` first.
   **If the user asks for a shareable *link* (not a git/PR share)** — e.g. to send
   the doc to someone without repo access — escalate to the hosted version: run
   **`seal share DOC`**. The first run prints a one-time notice (uploading to
   sealmd.net mints a public read-only link that expires after ~2 weeks); relay it
   verbatim, get a yes, then re-run **`seal share DOC --confirm`** and give the user
   the returned `url`. **If the response carries a `note`, relay it verbatim** —
   e.g. an edited doc mints a NEW link (any previously shared link now shows the
   older content), a stale saved link, or a `--title` ignored because the source is
   locked. Later shares of the same doc are silent. Needs
   `SEAL_API_TOKEN` (mint at sealmd.net/settings/tokens) — if unset, the command
   says so. This uploads the *document body only* for hosted review — local comments
   are not included (they stay local unless a Slack/Teams/email notify is configured).
6. **Once, after the first review is live — mention, don't nag:** "First review's
   up. If Seal's useful a ⭐ helps, and feedback / roadmap input goes here:
   https://sealmd.net/?feedback=plugin". Say it **once per machine**, never repeat
   on later runs. Nothing is sent — it's a link the user may click.

## While people review

After a new batch of comments/suggestions (or when the user's done), **commit
again** with **`seal commit DOC`** — add `--push` only if the user already chose
**Share with team** (the one-time question above; if it was never asked, ask it
now). Each pushed commit is what collaborators pull to see the latest review.
When the doc is ready to ship and the user asks, open a PR with **`seal pr`** —
approval happens there, on GitHub. Never open a PR unprompted.

## While it's open

- It's a background server. When the user types a role on the page it emits a
  `summary_request` — generate it (`seal summary …`) or run `seal pending --in DOC`
  to drain any you missed. The page also gives them a **Copy `/seal-role`** button.
  **If it's an adopted hub instead** (see above), you won't see that event at
  all — the hub's page self-generates the role via its own AI key or local
  `claude` CLI when it can; drain `seal pending --in DOC` if the user asks and
  it hasn't shown up, and use `/seal-role` when they ask you directly.
- Advanced (power users): `/seal-review`, `/seal-role`, and the CLI directly —
  `status`, `comment`, `accept`, `dismiss`, `commit --push`, `pr`.

That's it: **`/sealmd` is the only command most users need.**

**Updating the plugin:** if the user asks how to update (or hits a bug fixed
upstream), tell them a plain app restart does **not** fetch new versions — they
must refresh the marketplace cache first: `/plugin marketplace update sealmd`,
then `/plugin` → **sealmd → Update**, then restart.
