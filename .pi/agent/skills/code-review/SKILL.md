---
name: code-review
description: Review the diff since a fixed point for bugs, security, standards, spec, and stale docs, and rate its risk 1-10. Fixes stale docs in place.
disable-model-invocation: true
---

Review the diff between `HEAD` and a fixed point on separate axes. Each pass runs as a hidden subagent with fresh context. The `reviewer` agent carries the rubric, the finding format, and the smell baseline in its own prompt. Pass it only the brief for its axis.

- **Bugs** (two passes): is the code correct?
- **Security**: does the change open a path across a trust boundary?
- **Standards**: does the code follow the repo's documented standards?
- **Docs**: did the diff make a doc or comment false? This skill fixes those in place.
- **Spec** (only when a spec exists): does the code implement it?

## 1. Pin the fixed point

The fixed point is what the user names: a SHA, branch, tag, or `HEAD~5`. If the user names none, use the **base ref** from `../rebase/SKILL.md` and rebase onto it with that skill. If the rebase stops, review the branch as it is and name the reason in the report.

The diff command is `git diff <fixed-point>...HEAD`. The commit list is `git log <fixed-point>..HEAD --oneline`. The changed files are `git diff --name-only <fixed-point>...HEAD`.

If every changed file is prose (`*.md`, `*.mdx`, `*.txt`, `*.rst`), run only the Standards and Docs passes, and skip step 4.

Completion: `git rev-parse <fixed-point>` succeeds and the diff is non-empty. Otherwise stop and report.

## 2. Gather intent

- The PR title, body, and closing issues with `gh pr view --json title,body,closingIssuesReferences`, if a PR exists.
- The full commit messages with `git log <fixed-point>..HEAD --format=%B`.
- The spec: what the user passed, else the issues the PR closes or a commit names with `Fixes #<n>`, fetched with `gh issue view`.

## 3. Find standards sources

List every file that documents how to write code in this repo. `CODING_STANDARDS.md`, `CONTRIBUTING.md`, and every `AGENTS.md`, `AGENTS.override.md`, and `CLAUDE.md` on the path of a changed file must be on the list when they exist.

## 4. Run the tools

1. Run the project's type check and lint on the changed files. Each error on a line the diff changed is a verified Bugs finding.
2. Build the security packet:

   ```bash
   OUT=$(mktemp -d)
   node ~/dotfiles/.agents/skills/security-audit/diff-review/build-packet.cjs --base <fixed-point> --head HEAD --out "$OUT/review-packet.md" --meta "$OUT/review-meta.json"
   ```

   Exit 10 means no code to review: skip the Security pass. Any other non-zero exit: skip it and report the error.

Completion: every tool error is a finding or sits on an unchanged line, and the packet status is known.

## 5. Spawn the passes

Send every `subagent` call in one message, in the foreground.

Every `reviewer` task gets the diff command, the changed files, the commit list, the intent, one brief, and a 400-word cap. Both Bugs tasks also get the tool errors from step 4, so the reviewers skip them.

- **Bugs, diff pass**: "Read only the diff. Flag bugs you can prove from the diff alone: wrong logic, broken types or imports, unhandled errors, security holes."
- **Bugs, context pass**: "Read the changed code with its context. Follow callers with `lsp` references and check history with `git log -S` for reverted fixes. Flag bugs in the changed code, including callers it breaks. Add `Untested:`, listing each changed behavior that no test exercises."
- **Standards**: the files from step 3. "Flag every place the diff breaks a documented rule. Add baseline smells."
- **Docs**: "Find every doc and comment the diff made false or incomplete: comments in and near changed hunks, and repo text (README, `docs/`, `AGENTS.md`, skills, doc comments, help text) that names a symbol, flag, path, configuration key, or behavior the diff changed, renamed, added, or removed. Quote the stale text. The trigger is the hunk that makes it false."
- **Spec**, if a spec exists: the spec path or contents. "Flag requirements that are missing or partial, behavior the spec did not ask for, and requirements implemented wrong."

The **Security** task goes to `agent: "security-reviewer"`, with `$OUT/review-packet.md` as the whole task.

## 6. Verify every finding

Subagent findings are often false. Treat each one as a claim and check it against the repository:

- The cited range exists and overlaps the diff. For Docs, the quoted text exists at the cited path.
- The code does what the finding says. Read around the hunk, because the guard a finding calls missing often lives outside it.
- For Bugs, the trigger is reachable from a real caller or input.
- For Security, the attacker controls the input, and no control on the path stops it.
- A quoted rule or spec line exists at its `path:line` and says what the finding claims.
- For a missing requirement, search the whole branch before you accept that it is absent.

Map Security findings to the reviewer format: `critical`, `high`, `medium`, `low` become P0-P3, and confidence `high` becomes `traced`, else `reasoned`.

Merge duplicates. Keep only the verified part of a partly true finding. Drop a finding when the code refutes it with evidence as strong as the finding. Drop unproven P2 and P3 findings without a trace. List an unproven P0 or P1 under `## Unconfirmed`, with the fact that would settle it.

If a reviewer lists a changed file under `Not checked`, or the security reply lists it under `not_reviewed`, run that axis again on those files.

If a PR exists, fetch its open threads with `github_pr` and `select: "comments"` only after you verify, so your verdicts stay independent. Mark each finding that a thread already raises with the thread's handle.

Completion: every finding is verified, unconfirmed, or dropped, and every changed file was checked on every axis that ran.

## 7. Fix stale docs

Fix every verified Docs finding without asking. Rewrite only the false words so the text matches the code, in the style and length around it. If the stale text is a comment outside the `Comments` keep list of the system prompt, delete it.

Completion: every verified Docs finding is fixed, and this step's edits touch only doc and comment lines.

## 8. Rate the risk

Give the whole change one risk rating from 1 to 10: how likely merging it hurts users or systems, how badly, and how hard it is to undo. Weigh the verified findings, what the change touches (data or schema, deletes, auth, public APIs and configuration keys, concurrency, deploy order), how many callers the changed symbols have, its size, and the `Untested` list.

- 1-3: contained. A revert fixes any damage.
- 4-6: users can see wrong behavior until a fix ships.
- 7-8: outage, security hole, or bad data that needs a hotfix or cleanup.
- 9-10: likely irreversible data loss or breach.

Completion: one rating, backed by the two or three facts that drive it most.

## 9. Report

Name the fixed point. List the verified findings under `## Bugs`, `## Security`, `## Standards`, and `## Spec` for each axis that ran, highest priority first within each axis. Keep the axes separate, because code can follow every rule and still implement the wrong thing. Add `## Unconfirmed` when it has entries. Under `## Docs fixed`, list each edited `path:line` with one line on what changed. Under `## Risk`, give `<n>/10`, the facts that drive it, and the `Untested` list, one line each. Name every pass that did not run.

End with one line: `Patch is correct` when no Bugs or Security finding is P0 or P1, else `Patch is incorrect`, then `Risk <n>/10`, the finding count, and the worst finding of each axis.
