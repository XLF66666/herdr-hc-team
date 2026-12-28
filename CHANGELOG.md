# Changelog

## 0.2.0 — 2026-12-28

Crew-inspired long-lived team upgrades, still zero-dependency Node for `herdr-app + hc`.

- **Roles**: `--lanes api,ui:reviewer,tests:tester` (`implementer` default, plus `reviewer`,
  `tester`, `analyst`). Each lane gets `<skill>/templates/roles/<role>.md` in its bootstrap and its
  role is shown in `status` / `collect` / `brief`. Re-running `up` without `:role` keeps roles.
- **Persistent memory**: `remember <lane|lead> "..."`, `memory show|list|forget`; stored in
  `<wt-root>/memory/<owner>.md` (capped entries/chars, refuses secrets/tokens/private keys) and
  injected into every bootstrap on launch and `recover`.
- **Verdicts**: `accept <lane> [--issues|--blocked] [--note "..."] [--force]` records pass/issues/
  blocked in `team.verdict` (written to the terminal label for Herdr). `pass` requires
  `STATUS: done` and `UNVERIFIED: none` in the report.
- **Brief**: `brief [--json]` attention-first overview (offline with task, blocked/error, reports
  ready for accept, `issues` verdicts, lock).
- **Report headers**: tasks now ask for `RESULT: PASS|FAIL` and `UNVERIFIED: ...` before `STATUS:`;
  `collect`/`status` parse them.
- **Decision levels**: `assign` refuses `Decision level: hard-to-undo` tasks without
  `User confirmation:`; `assign` clears old verdict and labels the task.
- **Recovery**: `revive` alias for `recover`; refresh `TEAM.md`; regenerated `TEAM.md` on `up`
  (no longer only with `--force-protocol`, which stays as a compatibility no-op).
- **Templates**: rewritten `TEAM.md`, `task-template.md`, new `templates/roles/*.md`.
- Tests: added role parsing, memory (incl. secret refusal), accept gate, brief JSON, and
  hard-to-undo guard coverage; suite now 9 tests.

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