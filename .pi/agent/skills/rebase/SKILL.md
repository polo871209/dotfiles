---
name: rebase
description: Rebase the current branch onto a target and resolve conflicts non-interactively.
disable-model-invocation: true
---

Rebase the current branch onto the target the user names. If the user names none, use the **base ref**: `origin/$(gh pr view --json baseRefName -q .baseRefName)`, or `origin/HEAD` when the branch has no PR. Run `git fetch origin` first, and use the `origin/` tip of a named branch. If `origin/HEAD` does not resolve, run `git remote set-head origin --auto`.

If the worktree has uncommitted changes, stop and report, because they can belong to other agents in this tree.

Note the `HEAD` SHA before you start. It is the **undo point**.

Prefix every `git rebase` and `gh stack rebase` command with `GIT_EDITOR=true`. A bare `--continue` opens an editor and waits forever.

## Start

- **Stack:** if `gh stack view --json` lists the current branch and the target is the stack's trunk, run `gh stack rebase`, which moves every layer, and use its `--continue` and `--abort`.
- **Squash-merged base:** if `git log --oneline <target>..HEAD` holds commits of another branch whose PR was squash-merged into the target, run `git rebase --onto <target> <last commit of that branch>`.
- **Otherwise:** `git rebase <target>`.

## Resolve conflicts

- In a rebase, `--ours` is the target and `--theirs` is the commit being replayed.
- Read why each side changed the hunk (`git show REBASE_HEAD`, `git log -p <undo point>..<target> -- <path>`), then write a result that keeps both intents.
- For a lockfile or generated file, take `--ours` and regenerate it with the project's tool.
- If a conflict needs a product decision, ask the user, giving the hunk and one option per side. If no user can answer, abort and report the conflict.

After you resolve conflicts, run the project's checks.

Done when no rebase is in progress and the checks pass or each failure is named. Report the outcome, the undo point, and, if the branch was pushed, that the remote needs `git push --force-with-lease`.
