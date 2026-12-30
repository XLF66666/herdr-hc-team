# Command reference

Everything is one zero-dependency Node script: `node scripts/team.mjs <command> [options]`.
Run it from the skill folder or call the full path to `team.mjs`. Every command accepts `--help`.

```powershell
node scripts/team.mjs --help
node scripts/team.mjs <command> --help
```

**Contents**: [Conventions](#conventions) · [Environment variables](#environment-variables) ·
[Team lifecycle](#team-lifecycle) · [Work dispatch](#work-dispatch) ·
[Evidence and acceptance](#evidence-and-acceptance) · [Memory](#memory) ·
[Heavy-job lock](#heavy-job-lock) · [Platform helpers](#platform-helpers) ·
[Files and formats](#files-and-formats)

## Conventions

- `<lane>` — lane name given to `up --lanes` (lowercase `a-z 0-9 - _`, max 20 chars).
- `--wt-root <dir>` — team directory (default `<repo>-team`, next to the repo). `up` prints it;
  other commands find it from the current folder (`TEAM.json` lookup upward) or take `--wt-root`.
- Exit codes: `0` ok · `1` check failed / not a pass · `2` usage error or refused by a guard.
- `--json` on `status`, `brief`, `collect`, `verify`, `accept`, `stats` prints one JSON object.
- Nothing calls the legacy `herdr` CLI; the only runtime dependencies are `hc`, `git`, Node 18+.

## Environment variables

| Variable | Purpose |
|---|---|
| `HC_BIN` | Path to `hc` (default `hc`). A `.js` / `.mjs` / `.cjs` path runs with the current Node binary — used by the test suite's fake backends. |
| `HERDR_APP_BIN` | Path to `herdr-app` (default `herdr-app`). Same Node-script rule. |
| `HC_TEAM_BACKEND` | Terminal backend adapter; only `herdr` is supported. Any other value exits with a usage error. |
| `ATOMCODE_HOME` | Alternate AtomCode data directory for `hooks`. |
| `HC_TERMINAL_ID` | Your own `hc` terminal address (read by `hc`, not required by `team.mjs`). |
| `HC_TEAM_BRIDGE` | `0` / `off` disables the desktop bridge fallback in `team.mjs` (default: enabled when a bridge is running). |
| `HC_TEAM_BRIDGE_DIR` | Override the bridge queue directory (default `<wt-root>/.bridge`). |

---

## Team lifecycle

### `doctor [repo] [--wt-root <dir>]`

Checks Node ≥ 18, git, `hc`, `herdr-app`, and the repo. Probes `hc --version`,
`hc ls --json` shape, and `wait` / `send` / `label` support. Every line is `ok` or a hint.
When `hc` fails with `cannot access its pipe` / `os error 5` (Windows sandbox account such as
`CodexSandboxOffline`), it prints an `hc pipe` line with the bridge install command. If a team
root is given (`--wt-root`) or discoverable from cwd, an `hc bridge` line reports whether the
desktop bridge is running; `hc` calls in this command automatically use the bridge when present.

```powershell
node scripts/team.mjs doctor
node scripts/team.mjs doctor E:\my-repo --wt-root E:\my-repo-team
```

### `up --name <Name> --repo <path> --lanes <spec> [options]`

Creates `<wt-root>/` (`TEAM.md`, `team.json`, `tasks/`, `reports/`, `proposals/`, `memory/`),
one git worktree + branch per lane, and launches one worker per lane with its bootstrap prompt.
Idempotent: running it again reuses worktrees/branches and refreshes `TEAM.md`.

| Option | Default | Meaning |
|---|---|---|
| `--name <Name>` | repo folder name | Team name shown in Herdr (`<Name> team` space). |
| `--repo <path>` | current directory | Main git checkout. |
| `--lanes a,b:role,c` | — | File-area lanes, 1–4 (up to 8 with `--max-lanes`). Roles: `implementer` (default), `reviewer`, `tester`, `analyst`, `auditor`. |
| `--workflow light\|gated` | `light` | `gated`: every task writes a proposal first; implementation starts after `approve`. |
| `--max-lanes N` | `4` | Allow up to N lanes (1..8). Above 4 prints a warning; exceeding the limit is refused. |
| `--agent "<cmd>"` | `claude` | Interactive agent command (quoted). Must accept an initial prompt argument. |
| `--wt-root <dir>` | `<repo>-team` | Where team files and worktrees live. |
| `--base <ref>` | `HEAD` | Base ref for new lane branches. |
| `--prefix <p>` | from `--name` | Branch / terminal prefix (`team/<prefix>-<lane>`). |
| `--ui auto\|app\|hc` | `auto` | `app`: one Herdr tab per worker in a dedicated space. `hc`: `hc run --bg` workers. `auto` picks app when reachable. |
| `--no-launch` | off | Prepare worktrees and files only. |
| `--dry-run` | off | Print the plan and change nothing. |
| `--relaunch` | off | Kill and restart workers that are still alive. |
| `--force-protocol` | off | Accepted for compatibility; `TEAM.md` is always regenerated and hand edits are kept as `TEAM.user.md`. |

`up` creates:

```text
<wt-root>/
  TEAM.md                 generated team rulebook (workers read this first)
  TEAM.user.md            preserved hand edits of TEAM.md (also read)
  team.json               lanes, branches, worktrees, terminals, verdicts, audits
  tasks/QUEUE.md          lead's queue
  tasks/task-template.md  copy of the task template
  tasks/<task-id>.md      archived task text
  reports/<task-id>.md    worker reports
  proposals/<task-id>.md  gated workflow proposals
  memory/lead.md          lead memory
  memory/<lane>.md        worker memory
  lock.json               heavy-job lock (created on demand)
  worktrees/<prefix>-<lane>/   git worktree on branch team/<prefix>-<lane>
```

### `status [--json]`

Live table: lane, role, terminal address, worker state (`idle` / `working` / `blocked` / `error` /
`unknown` / `offline`), verdict, lock owner, latest task and report.

### `brief [--json]`

Attention-first summary. Start every check-in here. Lists: offline / blocked / error / unknown
lanes, proposals waiting for `approve`, reports waiting for `accept`, verdicts marked `issues`,
and the lock holder.

### `collect [lane...] [--full] [--json]`

Per-lane live state plus the latest report's `STATUS:` / `RESULT:` / `UNVERIFIED:` lines.
`--full` prints whole reports; `--json` for scripts.

### `stats [--json]`

Counts of tasks, reports, verdicts, active/expired memory, audit passes, workflow and max lanes.

### `info`

Prints the `team.json` path and a one-screen summary (backend, workflow, lanes, audits).

### `recover [--ui auto|app|hc]` (alias `revive`)

Re-checks every lane's stored terminal against `hc ls --json`. Dead workers are relaunched in
the same worktree, branch and Herdr space, with a bootstrap that says it was recovered and points
at `TEAM.md`, the latest task and relevant memory. Live workers are never restarted.

### `down [--tabs] [--space]`

Kills the team's worker terminals (`--tabs` closes their tabs, `--space` closes the team space).
Worktrees, branches, tasks, reports and memory are always kept.

---

## Work dispatch

### `assign <lane> <task-file|-> [--force]`

1. Archives the task as `tasks/<task-id>.md`.
2. Parses and stores `Own`, `Done when`, `Audit of`, `Decision level`, and the lane branch's
   current `HEAD` commit (`taskMeta.baseCommit`) for later verification.
3. Refuses busy workers (`working` / `blocked`) unless `--force`; refuses `hard-to-undo` tasks
   without `User confirmation:`.
4. Sends `[from:lead] TASK <id> ...` with the report path (or a **PROPOSAL ONLY** prompt in
   gated workflow). Clears the previous verdict.

### `approve <lane> [--note "..."] [--force]`

Gated workflow only. Requires `proposals/<task-id>.md`; renames the proposal report to
`reports/<task-id>-proposal.md`, sets stage `implement`, and sends
`[from:lead] APPROVED <task-id>` with the task archive path.

### `send <lane> <message> [--force] [--wt-root <dir>]`

Guarded follow-up message, auto-prefixed `[from:lead]`. Refuses a `working` worker unless
`--force`. When the worker state is `blocked`, `--force` is passed to `hc send` automatically
(hc refuses blocked sends otherwise). Use `--` before a message that starts with `--`.

### `wait <lane|all> [--timeout S] [--wt-root <dir>]`

Runs `hc wait` on one lane, or on every live lane in turn with `all` (`wait all api ui` limits
to those lanes). A timeout is a check-in, not a failure — call it again. For workers launched
via `hc run` as your children (`--ui hc`), prefer `hc wait --children all`.

---

## Evidence and acceptance

### `verify <lane> [--json] [--timeout S]`

Collects worktree evidence and exits `1` on any problem:

- **Baseline**: `taskMeta.baseCommit` (recorded at `assign`); older/deleted metadata falls back to
  `git merge-base <team.base> HEAD`.
- **Changed files** = tracked changes since baseline (`git diff --name-only --no-renames <base>`,
  which includes commits on the lane branch, staged and unstaged edits) ∪ untracked files
  (`git status --porcelain -uall`).
- **Scope**: every changed file must match the task's `Own` (file, directory, or glob such as
  `tests/**`, `src/*.ts`). Read-only roles (`reviewer`, `analyst`, `auditor`) with no `Own` must
  change nothing.
- **Check**: reruns the task's `Done when` command in the worktree (system shell: `cmd.exe` on
  Windows, `sh` on Unix). If the command was wrapped in `lock run --owner X --`, verify takes the
  heavy-job lock itself; a busy lock fails verify with a retry hint.
- **Metadata**: a task with no stored `Own` / `Done when` fails verify (use `--force` on `accept`
  only after checking by hand).

`--json` fields: `lane`, `task`, `ok`, `worktree`, `baseline`, `commit`, `commits` (subjects since
baseline), `changedFiles`, `diffStat`, `scope {own, outOfScope, ok, readOnly}`, `check {command,
exitCode, ok, locked, timedOut, outputTail}`, `report {file, exists, status, unverified,
unverifiedOk}`, `forced`, `problems[]`, `notes[]`.

### `accept <lane> [--issues|--blocked] [--note "..."] [--learn "lesson"] [--audit-of <task>] [--timeout S] [--force] [--json]`

Records the lead's verdict in `team.json` and on the terminal label (`team.verdict`).

- **pass** (default): requires `reports/<task-id>.md` with `STATUS: done` and `UNVERIFIED: none`
  (or `无`) **and** `verify` OK. Evidence is stored in the verdict. Implied `--force` is recorded
  as `forced: true`.
- **`--issues` / `--blocked`**: records the verdict without verify; send the gaps back with `send`.
- **`--learn "lesson"`**: pass only. Saves one typed memory entry to the lane's
  `memory/<lane>.md` (duplicates skipped, noted in `verdict.learned`). With `--issues` /
  `--blocked` it is refused — use `remember`. `--learn-type`, `--learn-tag`, `--learn-days N`
  control the entry.
- **Auditor lanes**: pass requires `AUDIT: PASS` in the report plus `--audit-of <task-id>` (or
  `Audit of:` in the task). Records `team.audits[task-id]`.
- **Hard-to-undo tasks**: pass accept refused until `team.audits[task-id].verdict === 'pass'`
  exists (or `--force`).

---

## Memory

### `remember <lane|lead> "<lesson>" [--type pref|fact|pitfall|decision] [--tag t] [--ttl-days N] [--wt-root <dir>]`

Appends one typed entry to `memory/<owner>.md`. Caps: 25 entries, 4000 chars per owner. Refuses
credential-like text and punctuation-insensitive duplicates. Types: `pref` (偏好), `fact` (事实,
default), `pitfall` (踩坑), `decision` (决策). Dates and expiry use the local calendar day.

Entry format on disk:

```text
- [2026-12-29] [pitfall] Run pytest before reporting #tests @expires=2027-01-28
```

### `memory show|list|forget|prune`

| Subcommand | Effect |
|---|---|
| `show <owner>` | Lists numbered entries; expired entries marked. |
| `list` | Active / expired counts per owner. |
| `forget <owner> <n>` | Removes entry number `n` from `show`. |
| `prune` | Drops expired entries. |

Injection on `up` / `recover`: expired entries are skipped; with more than 12 active entries the
script scores by task/lane word and tag matches (`pref` +2, `decision` +1) and injects the top 12
in original order.

---

## Heavy-job lock

One team-wide lock so two lanes never run builds, installs, full test suites or migrations at
the same time. File: `<wt-root>/lock.json` (created atomically).

| Command | Effect |
|---|---|
| `lock status` | Shows holder, command, pid and whether the pid is alive. |
| `lock acquire --owner <lane>` | Takes the lock or fails fast printing the holder. |
| `lock release --owner <lane> [--force]` | Releases only if owned by `<lane>`; `--owner` is required unless `--force`. |
| `lock break` | Clears the lock — lead only, only after `lock status` shows the pid is gone. |
| `lock run --owner <lane> -- <cmd...>` | Acquires, runs `<cmd>`, always releases in `finally`; preserves the exit code. |

---

## Platform helpers

### `hooks install|status atomcode [--data-dir D]` (Windows)

Writes `herdr-osc7501.cs`, compiles `herdr-osc7501.exe` with the built-in .NET Framework
`csc.exe`, and merges 5 OSC 7501 status hooks (`SessionStart`, `UserPromptSubmit`, `Stop`,
`StopFailure`, `SessionEnd`) into AtomCode's `hooks.json`. Backs up the old file as
`hooks.json.bak` and preserves other hooks. `status` verifies the exe and all 5 entries (exit 1 if
anything is missing). Start a fresh AtomCode session after installing. Data dir resolution:
`--data-dir` > `ATOMCODE_HOME` > `~/.atomcode/data` or `%APPDATA%` dir with `hooks.json` >
`D:\AtomCode\data` > default.

### `bridge [serve|install|status|stop|uninstall] [--wt-root <dir>]`

Desktop relay for sandboxed agents (Codex on Windows): runs `hc` as the desktop user when a
sandboxed process cannot open the herdr-core pipe. Queue lives in `<wt-root>/.bridge/`:

```text
.bridge/
  req/<id>.json     request  { id, args, timeoutMs, ts }
  res/<id>.json     response { id, ok, status, stdout, stderr, ts }   (deleted after the client reads it)
  status.json       heartbeat { pid, version, wtRoot, hc, host, startedAt, updatedAt, pending }   (1.5s)
  bridge.log        one line per relayed request
```

| Action | Behavior |
|---|---|
| `serve` | Run the relay loop in this session (probes `hc ls --json` once; refuses if another live bridge exists). `--once` handles queued requests and exits (used by tests); `--interval <ms>` sets poll interval (≥20, default 150). |
| `install` | Must run where `hc` works (normal desktop PowerShell). Creates a Windows Startup shortcut `herdr-hc-team-bridge-<sha1(wtRoot)8>.lnk` for logon autostart and starts the relay immediately (`--no-start` skips starting). On non-Windows prints the manual `serve` command. |
| `status [--json]` | `{ running, pid, root, hc, version, heartbeatAgeMs, pending }` or `{ running: false, root, hint }`. Heartbeat older than 15s counts as not running. |
| `stop` | Stops the daemon recorded in `status.json`. |
| `uninstall` | Removes the Startup shortcut and stops the relay. |

**Automatic fallback**: `team.mjs` runs `hc` directly first. On `cannot access its pipe`
(`isHcPipeDenied`) with a live bridge and an available queue dir (from `--wt-root`, team root
lookup, `HC_TEAM_BRIDGE_DIR`, or `HC_BRIDGE_MODE`), the call is sent through the bridge instead;
the process remembers this (`HC_BRIDGE_MODE`) so later calls skip the failing direct attempt.
If the bridge stops responding, the client returns exit `124` with a restart hint.

**Subcommand allowlist** (relay refuses everything else with exit `2`):
`ls, get, run, send, wait, read, keys, interrupt, label, kill, rm, put, --version, --help`.
Dangerous or non-terminal subcommands (`exec`, `server`, `file`, `machine`, `update`, ...) are
never relayed. Trust boundary: any process that can write `<wt-root>/.bridge` can drive `hc`
terminals as the desktop user while the bridge runs. The queue directory must also be writable by
the sandboxed caller (keep the team root inside the Codex workspace, or launch Codex with
`--add-dir <wt-root>`), otherwise request files cannot be written.

**Agent normalization**: for Codex agents (`codex`, `codex.exe`, `node codex.js`), `up` / `recover`
add `--no-daemon` and `--add-dir <team root>` automatically (unless already present), so workers can
write `TEAM.md`/`reports/` outside their worktree under the Codex sandbox. `.cmd` / `.bat` agent
paths are refused with exit `2` because `hc run` cannot pass multi-line prompts to batch wrappers.

---

## Files and formats

- **Task file** — see `templates/task-template.md`. Required for verification: `Own:` and a
  runnable `Done when:`. Hard-to-undo tasks also need `Decision level: hard-to-undo`,
  `User confirmation: ...` and an auditor pass.
- **Report file** — `reports/<task-id>.md`, first lines `RESULT: PASS|FAIL|ISSUES|BLOCKED` and
  `UNVERIFIED: none|<items>`, last line `STATUS: done|blocked|failed — <one line>`. Auditor
  reports add `AUDIT: PASS|ISSUES|BLOCKED`.
- **`TEAM.md`** — regenerated on every `up` / `recover`; hand edits are preserved as
  `TEAM.user.md` and workers are told to read both.
- **Cleanup** — after integrating, delete merged branches with `git branch -d`; never use
  `git clean -ffdx` or force branch deletion as routine cleanup.