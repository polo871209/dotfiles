# my pi harness

<!-- AGENT: when you add, remove, or materially change an extension here, update its bullet below. One bullet per extension: what it does and when it applies, in one clause. No mechanism. -->

Personal agent harness on [pi](https://github.com/earendil-works/pi): more tools, less context bloat, fewer reasons to leave the terminal.

## Design rules

1. **Deterministic first.** If a script, regex, or fixed branch can do the step, do not prompt an LLM.
2. **Protect main-agent context.** Keep data out of history unless the next turn needs it.
3. **Idempotent hooks.** Dedupe repeatable lifecycle side effects per session.
4. **Borrow the dev environment.** The Nvim configuration owns LSP, formatters, and diagnostics. Reuse it instead of reimplementing it.
5. **Say what, not how.** Model-facing descriptions and this index state capability and trigger, never mechanism.

## Working on pi itself

Before you change pi-native behavior, read the relevant docs in the installed `@earendil-works/pi-coding-agent` package. Stop when the API and its constraints are covered.

- Report a tool failure with a throw or `isError: true`. Pi ignores an `error` field and shows the call as a success.
- A tool that returns data declares `outputSchema` and returns `structuredContent`, because codemode scripts receive that value instead of the text.
- Every tool declares `annotations`: `readOnlyHint` and `openWorldHint` always, plus `destructiveHint` and `idempotentHint` when it writes. Annotate the worst action of a multi-action tool. Set `readOnlyHint` or `idempotentHint` only if a rerun after a crash repeats no side effect.
- Work that outlives its tool call, such as a background subagent run, writes a start entry and an end entry with `pi.appendEntry()`. On `session_start`, a start entry without an end entry means pi stopped mid-run, so report that run as interrupted.

## What it adds to vanilla pi

### Tools for the model

- **`web-search.ts`** — searches or fetches web targets for external research, scoped by domain or recency, ranked and filtered for relevance, and returns GitHub links as local files, threads, or Actions logs, videos as transcripts, PDFs as text, and pages that block bots or need JavaScript as markdown.
- **`lsp/`** — hover, file outlines, and rename, plus deterministic post-edit diagnostics and fixes. The agent's repair of those diagnostics stays in its context but out of the transcript, so the final answer stays last on screen.
- **`github-pr.ts`** — fetches a PR's metadata, failing checks, review bodies and threads, or diff, and once the comments are fixed locally, closes the items the agent names plus the outdated threads and settled summaries a review classifier finds, and returns anything new, changed, or still open.
- **`subagent/`** — delegates external research, read-only repo recon, or parallel review to an isolated agent. It runs in the foreground or background, returns compact structured results, shows each run's live status in pi without Rex status or notifications, delivers background results as a message, and adds each run's token cost to the session totals.
- **`quiet-bash.ts`** — sends large `bash` output to a log, except output from commands that read files, diffs, or search hits, and the agent gets its start, its end, and the log path.
- **`ask/`** — structured choices when a request needs clarification, under the agent's report of what it found, with the answers shown in the transcript in the same style as user messages.
- **`browser/`** — on `/browser`, offers a background browser-use agent on your Helium profile that finishes web tasks such as searches, forms, and data extraction, for one session or, with `/browser repo`, as the default for a repository and all its worktrees, and shows `browser:` in the footer while it is on.

### Cleaner context

- **`skill-packs.ts`** — on `/lark`, `/gws`, or `/obsidian`, enables Lark/Feishu, Google Workspace, or Obsidian skills for one session or, with `/<name> repo`, as the default for a repository and all its worktrees.
- **`poteto/`** — on `/poteto`, switches the session into pstack's poteto mode with the latest pstack skills, for one session or, with `/poteto repo`, as the default for a repository and all its worktrees.
- **`folder-context.ts`** — loads the agent instructions of a subfolder once per session, when a tool first touches a file under it.
- **`btw.ts`** — answers a `/btw` side question with the session as context, outside the main agent's history.

### Workflow shortcuts

- **`go.ts`** — resumes an interrupted or stalled agent turn.
- **`yeet.ts`** — validates, writes Conventional Commits, and pushes current changes in the background while you keep typing.
- **`worktree.ts`** — only in a repo set up by the `clone` shell function, on `/wt`, a task on an existing branch, or a request for a new branch, continues the session on a copy in a branch's folder, starts an independent agent in a new worktree and background tab, lists worktrees and whether each remote branch is deleted, and on `/wt done` only, deletes a branch with its folder, discarding uncommitted changes. Everything except moving the session on `/wt <branch>` is the `git wt` behind the shell's `wt`. When pi exits, the shell that started it moves to the session's last folder.
- **`fork-window.ts`** — on `/fork` or `/clone` in Rex, continues the conversation in a new Rex window right after this one, while this pane keeps the original.
- **`runbook/`** — shows commands the user must run, under the agent's report of what they do and why, as steps they can run in pi and answer prompts for, paste into a Rex terminal block, or copy. It hands failed output back to the agent for a fix in place, and reports on the next turn which steps ran and how they ended.
- **`copy.ts`** — copies a code block from the last response or the whole session transcript, from a command, a shortcut, or a link under each code block.
- **`hex.ts`** — on `/hex` with an optional hint, teaches Hex dictation the names it misheard in recent dictations, in the background and outside the agent's context.
- **`usage.ts`** — reports Claude Pro/Max usage and quota reset times.
- **`auto-rename.ts`** — titles each session from its requests, weighted toward the latest one, and shows the title on the Rex tab. A name the user set is kept.

### Outside pi

- **`caffeinate/`** — keeps the Mac awake while the agent works and Wi-Fi is connected, even with the lid closed, for at most 100 minutes per run.
- **`posthog.ts`** — sends model, token, cost, and latency metrics, plus which tools were offered and how each call was used and what it cost, to PostHog when `posthog.json` holds a token. It never sends prompts, outputs, or free-text tool arguments.
- **`rex-bridge.ts`** — sends Nvim selections or diagnostics from the same Rex session to pi, and tells Nvim which file pi edited last.

### TUI

- **`tui.ts`** — compact interface with session state, Mermaid diagrams fitted to the terminal width, and clicks on `pi-` links routed to other extensions.

## Layout

Single-file extensions sit at the top level. Each directory is one extension, except `shared/`, which holds utilities used by several, and `tools/`, which holds the vendored anti-slop Oxlint plugin (provenance and update notes in its `UPSTREAM.md`). Pi loads every top-level `*.ts` and `*/index.ts` as an extension, so code that is not an extension sits two levels down and tool configs stay JSON. `node_modules` links to `../npm/node_modules`.

An on-off feature registers through `shared/toggle.ts`, which gives it `/<name>` for the session and `/<name> repo` for a repository default that covers every worktree.
