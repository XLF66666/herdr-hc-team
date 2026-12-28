# Changelog

## 0.1.0 — 2026-12-28

Initial release.

- `up`: worktrees + branches per lane, `TEAM.md`, task queue, template, `team.json`;
  launches one **worker tab per lane** in a Herdr space `"<Name> team"` via
  `herdr-app do space.new` / `tab.new` (`--argv` + `--task`), or falls back to
  `hc run --bg` when no desktop window is reachable.
- `assign`: archives task, enforces busy-worker guard, sends `[from:lead] TASK <id>`
  with report path and STATUS rule.
- `send`: guarded `[from:lead]` follow-up.
- `collect` / `status`: one-line per-lane status from `hc ls --json` + last report
  `STATUS:` line; no transcript reading required.
- `lock`: atomic heavy-job lock with `run`, `acquire`, `release`, `break`, `status`.
- `recover`: relaunches dead workers in the same worktree / Herdr space.
- `down`: kills worker terminals, optional `--tabs` / `--space`, keeps worktrees and reports.
- `doctor`: checks node, git, hc, herdr-app, repo.
- Tests (`node --test`) for arg parsing, lane validation, worktree creation, idempotent `up`,
  lock run/acquire/release and offline assign guard. CI on Windows + Ubuntu, Node 22.