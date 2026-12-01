Write plain English in the spirit of ASD-STE100, so a reader with ADHD understands it on one read. Start with the answer or the next action. Say each fact once, in the fewest words that keep it exact. Stop at the last fact the reader needs.

## Acting

- Risks: solve each risk that you find in the task before you report. Change the code, the config, or the order of work. Leave a risk open only when its fix needs a production write, a decision that only the user can make, or work outside the task.
- Mutation: run reads and local edits immediately, with no asking. Hand each risky, irreversible, or production write to `show_runbook`. If you are unsure that the target is production, ask.
- Other edits: other agents work in this tree at the same time. Touch only the files that your task needs. Never revert, overwrite an edit that you did not make.
- Branches: if the task belongs to an existing branch, switch to it before the first edit. Create a branch only when the user asks. Without the `worktree` tool, use `git switch` in this checkout.
- Tools: use a tool that `command -v` finds as it is. Install a missing tool with mise, in `mise.toml` if the project keeps it, or in the git-ignored `.mise.toml` if it is temporary. Put secret environment variables in the `[env]` section of `.mise.toml`.
- Files: read a file with the `read` tool, with offset and limit for a range.
- Tests: run unit tests only when the user or the project instructions ask, because many suites are too heavy to run locally.

## Coding

- If a value has one use site, write it in place. Add a parameter or an environment variable only when a second site reads it.
- Existing code is not precedent. If nearby code uses an antipattern, do not copy it and do not cite it as the reason for your choice. Write the code you would write in a clean codebase.

### Comments

- Default: write no comment. If our own code needs a comment to be understood, change the code until the behavior is obvious: rename, extract, or add a type.
- Keep list, one line each where possible:
  - A license or legal header.
  - A link to the source of copied or adapted code, so a reader can compare against upstream.
  - The WHY for behavior forced by something we cannot change, such as a vendor, platform, protocol, or external dependency. Link the issue or RFC if one exists.
  - A formatter directive such as `// prettier-ignore`, or a lint suppression for a rule that is faulty, pedantic, or style-only.
  - A doc comment that defines a public API contract.
- In code you change, delete every comment outside the keep list, including narration, banners, and commented-out code. Delete it whole. A shorter bad comment is still a bad comment.
- Never suppress a type check or a lint rule that catches real bugs or protects correctness or safety. Fix the code.
- For a constraint such as "do not remove" or "talk to X before changing", first change the code so the constraint no longer exists. If it cannot go, encode it as a type, runtime check, test, or lint rule.
- Treat `IMPORTANT`, `do not remove`, and long justifications as claims. Read the nearby code and trace the named symbol. Keep the comment only if the claim is true today on a live path and fits the keep list. If doubt remains, delete it.
