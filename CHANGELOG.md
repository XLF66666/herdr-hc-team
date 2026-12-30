# Changelog

## 0.7.0 — 2026-12-31

Desktop bridge: sandboxed Codex on Windows can now run `team.mjs` on its own — no manual desktop
PowerShell reruns.

- **`bridge` command** (`serve|install|status|stop|uninstall`): file-queue relay in
  `<team root>/.bridge/` (`req/`, `res/`, `status.json` heartbeat every 1.5s, `bridge.log`).
  `bridge install` (run once from a normal desktop PowerShell) creates a Windows Startup `.lnk`
  for logon autostart and starts the relay detached; `bridge stop` / `bridge uninstall` clean up;
  `bridge status [--json]` reports pid/heartbeat/pending.
- **Automatic hc fallback**: `team.mjs` remembers the team root and, when a direct `hc` call fails
  with `cannot access its pipe`, transparently routes the request through a live bridge (and
  short-circuits later calls via `HC_BRIDGE_MODE`). Dead bridges fail fast with exit `124` and a
  restart hint. `HC_TEAM_BRIDGE=0` disables; `HC_TEAM_BRIDGE_DIR` overrides the queue path.
- **Least-privilege relay allowlist**: only terminal subcommands are executed (`ls, get, run, send,
  wait, read, keys, interrupt, label, kill, rm, put, --version, --help`); `exec`, `server`, `file`,
  `machine`, `update` are refused with exit 2.
- **Agent launch hardening**: Codex agents automatically get `--no-daemon` and
  `--add-dir <team root>` (workers can write `TEAM.md` / `reports/` outside their worktree under
  the Codex sandbox); `.cmd` / `.bat` agent paths are refused up front with a clear hint.
- **`doctor`**: accepts `--wt-root`, reports `hc bridge` liveness, and prints an `hc pipe` hint with
  the `bridge install` command when pipe access is denied.
- Docs: README / README.en sections for the Windows Codex bridge, `references/COMMANDS.md` bridge
  reference and env vars, `references/TROUBLESHOOTING.md` bridge troubleshooting, `SKILL.md` notes.
- Tests: 23 passing (added bridge queue/allowlist, bridge auto-fallback end-to-end, agent argv
  normalization, doctor pipe hint).

## 0.6.1 — 2026-12-31

Windows + Codex hardening from a real team launch incident on Windows.

- **`doctor` detects hc pipe access denied**: when `hc ls --json` fails with
  `cannot access its pipe` / `os error 5`, the hint now points to the Windows sandbox account case
  (e.g. Codex `CodexSandboxOffline`) and tells you to run from a normal desktop PowerShell or
  disable the agent sandbox.
- Docs: new troubleshooting section **Windows: `hc` pipe access denied / agent wrapper errors**
  covering the herdr-core pipe DACL (SYSTEM + launching user only), npm `.cmd` wrappers rejected by
  `hc run` for multi-line prompts, and the mandatory `--no-daemon` flag for Codex workers.
- README / README.en: Windows entrypoint and Windows sandbox notes under Agents and platforms.

## 0.6.0 — 2026-12-29

Gate-hardening and polish release after a quality review.

- **verify/accept now cover committed work**: `assign` records the lane branch's base commit
  (`taskMeta.baseCommit`); `verify <lane>` diffs `base..HEAD` plus the working tree and untracked
  files (`git diff <base> --name-only --no-renames` + `git status`). Previously a worker could
  `git commit` an out-of-scope file and pass verify with an empty `changedFiles` list. Evidence
  now includes `baseline` and `commits` (commits since baseline).
- **Missing task metadata fails verify** instead of silently skipping the Own/Done when checks
  (use `--force` only after checking by hand).
- **verify keeps the heavy-job lock**: when the task's `Done when` was wrapped in `lock run`, the
  lead's verify acquires the same lock (busy lock → verify fails with a retry hint).
- **`lock release` requires `--owner`** (or `--force`); previously a release without `--owner`
  cleared any lane's lock.
- **`send` to a blocked worker works**: `team.mjs send` passes `--force` to `hc send` when the
  worker state is `blocked` (hc refuses otherwise); `assign --force` / `approve --force` do the same.
- **Label fallback fixed**: `hc ls --json` carries no labels, so `laneLive` re-finds a stale
  terminal address with `hc ls --json --label team=<prefix> --label worker=<name>`.
- **`wait all [lane...]`** implemented (one `hc wait` per lane); `send` and `wait` accept `--wt-root`;
  `send` accepts messages starting with `--` after `--`.
- **`accept --learn` is pass-only** (refused with `--issues`/`--blocked`; use `remember`).
  Memory dates/TTL now use the local calendar day instead of UTC.
- `HC_BIN` / `HERDR_APP_BIN` may point to a `.js`/`.mjs` Node script (run with the current Node
  binary) so tests can drive a fake `hc` / `herdr-app`.
- Docs: fixed `wait all`, `memory show`, `--learn` wording; `Done when` runs via the system shell
  (cmd.exe on Windows); SKILL.md quick start no longer hardcodes a broken `$team` variable;
  TEAM.md lane count wording aligned with `--max-lanes`; task template explains committed changes.
- Tests: added a stub-hc end-to-end test (up/status/assign/blocked send/wait all/gated approve/
  recover/down), label fallback, committed out-of-scope regression, missing-metadata verify
  failure, lock release ownership and `--learn` on issues; suite now 18 tests.
- Docs revamp: `README.md` rewritten in Chinese as the primary human guide (problem framing,
  architecture diagram, 5-command quick start, workflow modes, evidence gates, command cheat
  sheet) with a modern English twin `README.en.md`; `SKILL.md` slimmed to the lead loop + rules
  with a docs map; full command/flag/JSON/env-var reference moved to `references/COMMANDS.md`;
  TOCs added to `COMMANDS.md`, `PROTOCOL.md` and `TROUBLESHOOTING.md` (symptom index table).

## 0.5.0 — 2026-12-29

Compatibility and observability release: AtomCode status hooks, status fallbacks, backend adapter,
configurable lane limits, and lightweight stats.

- **Backend adapter**: all terminal I/O (`list`, `launch`, `send`, `label`, `wait`, `kill`) goes
  through one `backend` object (currently `herdr`). `HC_TEAM_BACKEND` selects it; any value other
  than `herdr` exits with a clear usage error.
- **AtomCode OSC 7501 hooks (Windows)**: `hooks install atomcode [--data-dir D]` writes
  `herdr-osc7501.cs`, compiles `herdr-osc7501.exe` with the built-in .NET Framework `csc.exe`,
  and merges 5 hooks (SessionStart/UserPromptSubmit/Stop/StopFailure/SessionEnd) into
  `hooks.json` while preserving existing hooks and writing a `.bak` backup. Data dir resolution:
  `--data-dir` > `ATOMCODE_HOME` > `~/.atomcode/data` or `%APPDATA%` dir containing `hooks.json`
  > `D:\AtomCode\data` > default. `hooks status atomcode` checks the exe and all 5 hook entries
  (exit 1 when anything is missing).
- **Unknown-state guidance**: `status` and `brief` now explain `unknown` (agent has no OSC 7501
  reporting), suggest `hc read <terminal> --lines 40`, and for AtomCode suggest
  `hooks install atomcode`; `brief` treats `unknown` as an attention item.
- **Configurable lane limit**: `up --max-lanes N` (1..8, default 4, stored in `team.maxLanes`);
  lane count above 4 prints a warning; exceeding the limit hints `--max-lanes 5..8`.
- **`stats [--json]`**: per-lane tasks/reports/verdict/active/expired memory plus totals,
  workflow, max lanes, and audit pass counts.
- `recover` also recreates `proposals/`; `info` shows backend, workflow, maxLanes, audits and
  per-lane stage/proposalFile.
- Tests: added `parseMemoryLine` / `buildAtomCodeHooks` / `hooks status` coverage and integration
  tests for atomcode hook generation, `status` unknown hints, 5-lane warning/`--max-lanes`,
  `stats`, gated workflow and audit gates; suite now 17 tests.

## 0.4.0 — 2026-12-29

Workflow and memory depth release: typed memory, independent auditing, gated proposals.

- **Memory v2**: typed entries `- [YYYY-MM-DD] [type] text #tag @expires=YYYY-MM-DD`
  (`type` = `pref`/`fact`/`pitfall`/`decision`, with Chinese aliases accepted on input; untyped
  old entries read as `fact`). `remember` accepts `--type`, `--tag` (up to 5), `--ttl-days`
  (1..3650); duplicates (punctuation-insensitive) and credentials are refused. Expired entries
  are ignored; when more than 12 active entries exist, injection picks the most relevant
  (task/lane words, tags, `pref`/`decision` weight) and keeps original order. `memory show`,
  `list`, `forget`, `prune` updated.
- **`accept --learn "..." [--learn-type] [--learn-tag] [--learn-days]`**: on a pass, saves a
  typed lesson (duplicate entries are skipped and noted in the verdict as `learned`).
- **`auditor` role**: new `templates/roles/auditor.md`; read-only roles `reviewer`, `analyst`,
  `auditor` reject any worktree change when the task has no `Own`. Auditor report needs
  `AUDIT: PASS`; task carries `Audit of: <task-id>` or lead passes `--audit-of <task-id>`.
  Accepted auditor passes record `team.audits[taskId]`.
- **Hard-to-undo audit gate**: `assign` marks `Decision level: hard-to-undo` tasks
  `requiresAudit` and appends audit instructions; `accept` pass on such a task is refused until
  a passing audit exists (auditor accept with `AUDIT: PASS`, `--force` bypass recorded).
- **Gated workflow**: `up --workflow light|gated` (stored in `team.workflow`, shown in TEAM.md);
  in gated mode `assign` sends a PROPOSAL ONLY prompt, the worker writes
  `proposals/<task-id>.md` and reports `proposal ready`; `approve <lane> [--note]` validates the
  proposal and worker state, archives the proposal report as `<id>-proposal.md`, sends
  `APPROVED` with the archived task path, and switches the lane to stage `implement`. Pending
  proposals block further `assign`. `status`/`brief`/`collect` show the stage and `brief` prompts
  `approve` instead of `accept`.
- Templates updated (TEAM.md, task template, roles); tests added for memory v2, gated workflow,
  auditor role and audit gates; suite now 17 tests.

## 0.3.0 — 2026-12-29

Trust and stability release: workspace verification, capability probing, and safe rule edits.

- **`verify <lane>`**: reads the archived task schema (`Own`, `Done when` stored at `assign`),
  checks `git status --porcelain` for files outside `Own` (files, directories, or globs like
  `tests/**`), and reruns the `Done when` command inside the worktree (a leading
  `lock run --owner X --` is stripped). Supports `--json` and `--timeout` (default 180s); exits 1
  on failure.
- **`accept` now verifies passes**: a default pass requires a clean report and verify OK; failures
  refuse the pass. The verdict stores evidence (`commit`, `changedFiles`, `diffStat`, `scope`,
  `check` exit code/output tail, `report`). `--force` bypasses and is recorded as `forced: true`.
- **`doctor` capability probe**: prints hc and herdr-app versions, validates `hc ls --json`
  (`terminals` with `address`/`state`), checks `hc --help` for `wait`/`send`/`label`, and gives
  actionable hints when something is missing or incompatible. Repo check no longer aborts early.
- **`TEAM.md` edit protection**: generated files carry a marker and `team.teamMdHash` in
  `team.json`; if TEAM.md was hand-edited, the next `up`/`recover` saves that version as
  `TEAM.user.md` and workers are told to read both. `--force-protocol` remains a compatibility no-op.
- Task template and TEAM.md updated to require a precise `Own` list and a runnable `Done when`
  command, and to document `verify` / evidence.
- Tests: added `parseTask`, `normalizeCheckCommand`, `pathMatchesOwn`, TEAM.md backup/read and
  verify/accept integration coverage; suite now 13 tests.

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