# auto-apply

## Workflow

- **Start**: if the checkout already has work in progress (uncommitted changes, or a branch someone else is using), do the work in a git worktree instead: `git worktree add ../auto-apply-<feature> -b <feature>`, then `bun install` there.
- **Pre-commit**: `.githooks/pre-commit` runs `scripts/fast-check.ts` on every commit: the typecheck, plus lint, format check and related tests for the staged files (tests that import a changed module, or its namesake test; a change to package.json, bun.lock, bunfig.toml, tsconfig.json or tests/setup.ts runs every test). Fix what it flags; don't use `--no-verify`. `bun run check:fast` runs the same check on uncommitted changes.
- **Full check once per batch**: after a batch merges, run the full `bun run check` once, in the background (or `FULL_CHECK=1 git commit ...`). Only one full check at a time across all sessions: the machine hits 100% CPU otherwise. If it fails, fix forward or revert before the next merge.
- **Commit regularly**: small commits, one per working step.
- **Database copies**: `data/app.db` is about 1 GB and C: is short on space. To only read it, open the live file read-only (`new Database(path, { readonly: true })` in bun, `file:...?mode=ro` as a URI, or `sqlite3 -readonly`) instead of copying it. When a writable or frozen copy is really needed (migration tests, before/after or perf runs), put it in `data/scratch/` (gitignored), never in the Claude scratchpad or %TEMP%, and delete it when the session ends.
- **Finish**: when the feature is done, squash its commits into one and merge it into `master`. If `master` has moved on since you branched, rebase onto it, run `bun run check:fast` again, and fast-forward `master`. Open a PR instead only when the `master` checkout has significant uncommitted work. Then delete the worktree and branch: `git worktree remove ../auto-apply-<feature>` and `git branch -d <feature>`.
