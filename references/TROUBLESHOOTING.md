# Troubleshooting

Find your symptom in the table, then read that section.

| Symptom / error | Section |
|---|---|
| `hc` missing, wrong binary, no `HC_TERMINAL_ID` | [`hc` not found / wrong binary](#hc-not-found--wrong-binary) |
| `hc` cannot access its pipe (`os error 5`), Windows sandbox / desktop bridge | [Windows: `hc` pipe access denied / desktop bridge](#windows-hc-pipe-access-denied--desktop-bridge) |
| `batch file` cannot take a line break, `.cmd` agent refused | [Windows: agent wrapper errors](#windows-agent-wrapper-errors) |
| Bridge not running / `refused hc subcommand` / `already running` | [Desktop bridge issues](#desktop-bridge-issues) |
| Tab opens but the worker never turns `idle`, dialog on screen | [Worker tab opens but never becomes `idle`](#worker-tab-opens-but-never-becomes-idle) |
| Status shows `unknown` (AtomCode / no OSC 7501) | [Worker state is `unknown`](#worker-state-is-unknown-no-status) |
| `pending proposal`, `approve` refused, proposal missing | [Gated workflow errors](#gated-workflow-assign-approve-or-pending-proposal-errors) |
| `AUDIT: PASS` missing, hard-to-undo needs auditor | [Audit gate errors](#audit-gate-errors-auditor--hard-to-undo) |
| `worker is busy` on `assign` | [`assign` refuses: worker is busy](#assign-refuses-worker-is-busy) |
| `git worktree add` fails, branch exists | [`git worktree add` fails](#git-worktree-add-fails) |
| Team space/tab disappeared | [Space/tab not visible](#spacetab-not-visible) |
| `wait` hangs or times out | [Waiting hangs or returns early](#waiting-hangs-or-returns-early) |
| Lock held but nothing running | [Lock says held but nothing runs](#lock-says-held-but-nothing-runs) |
| `doctor` capability failures | [`doctor` reports hc capability failures](#doctor-reports-hc-capability-failures) |
| `verify` fails / `accept` refuses a pass | [`verify` fails or `accept` refuses a pass](#verify-fails-or-accept-refuses-a-pass) |
| Memory refused / not injected | [Memory refused or not injected](#memory-refused-or-not-injected) |
| Lane limit, stats, backend | [Lane limit / stats / backend](#lane-limit--stats--backend) |
| `down`, leftover tabs/worktrees | [`down` / cleanup](#down--cleanup) |

## `hc` not found / wrong binary

- `team.mjs doctor` tells you if `hc` or `herdr-app` is missing.
- Override binaries with env vars: `HC_BIN`, `HERDR_APP_BIN`.
- `herdr` (the old CLI) is **not** needed and not used. If a terminal has no `HC_TERMINAL_ID`,
  `team.mjs` still works: workers are launched independently.

## Windows: `hc` pipe access denied / desktop bridge

- **`the Windows core exists but this process cannot access its pipe: 拒绝访问。 (os error 5)`**:
  herdr-core serves its named pipe (`\\.\pipe\herdr-core-<user>-default.sock`) through a DACL that
  allows only `SYSTEM` and the user account that started the core. A process running under Codex's
  Windows sandbox account (`CodexSandboxOffline`) is a different SID and is denied even though the
  core is alive. `team.mjs doctor` detects this case and prints a hint.
- **Fix — desktop bridge (recommended, one-time setup)**: the sandbox account *can* read/write
  files inside the project workspace, including the team directory. Run once in a normal desktop
  PowerShell (not inside Codex):

  ```powershell
  node scripts\team.mjs bridge install --wt-root E:\my-repo-team
  ```

  This creates a Windows Startup shortcut (`herdr-hc-team-bridge-<hash>.lnk`) for logon autostart
  and starts the relay right away. From then on, Codex runs `team.mjs` commands itself: on the first
  `cannot access its pipe`, `hc()` detects the live bridge (`<team root>/.bridge/status.json`) and
  transparently routes the call through it. No flags, no manual desktop reruns. Check with
  `bridge status`, `doctor --wt-root <team root>`; stop with `bridge stop`, remove autostart with
  `bridge uninstall`.
- **Alternative**: run `team.mjs` from a normal desktop PowerShell, or start the agent with its
  sandbox disabled (e.g. `codex --no-daemon --sandbox danger-full-access`). Do not try to "fix" this
  by elevating the desktop shell — elevation is not the cause.

## Desktop bridge issues

- **Bridge not running / calls still say `cannot access its pipe`**: run `bridge install` from
  a *normal desktop PowerShell*. `bridge install` refuses inside a sandboxed session (it probes
  `hc ls --json` first) because the relay itself needs pipe access. If the machine just rebooted,
  check that the Startup shortcut exists and run `bridge status`. Also make sure the team root is
  inside a directory the sandbox account can write (the Codex workspace or a `--add-dir` path),
  otherwise the sandboxed process cannot create `<team root>/.bridge/req/*.json`.
- **`bridge stopped responding` (exit 124)**: the heartbeat in `.bridge/status.json` is older than
  15s and the relay is gone or frozen. Restart with `bridge install` (idempotent) or `bridge serve`.
  Pending request files are discarded by the client; unresolved `res/` files older than 10 minutes
  are swept by the relay.
- **`bridge already running ... (pid N)`**: one relay per team root. Use `bridge status` / `bridge
  stop`, or leave it running.
- **`bridge refused hc subcommand "..."` (exit 2)**: the relay's allowlist only permits terminal
  subcommands (`ls, get, run, send, wait, read, keys, interrupt, label, kill, rm, put, --version,
  --help`). `exec`, `server`, `file`, `machine`, `update` are never relayed by design.
- **`bridge did not become ready`**: inspect `<team root>/.bridge/bridge.log`; usually `hc` is not
  on PATH for the desktop session that started the relay.
- **Security note**: while the relay runs, any process that can write `<team root>/.bridge` can
  drive `hc` terminals as the desktop user. Enable only on trusted workspaces, `bridge stop` when
  idle. `HC_TEAM_BRIDGE=0` disables the client fallback; `HC_TEAM_BRIDGE_DIR` overrides the queue
  path.

## Windows: agent wrapper errors

- **`hc run failed ... is a batch file: it can't take an argument with a line break`**:
  npm global installs put `claude.cmd` / `codex.cmd` first on PATH; `hc run` cannot hand a
  multi-line initial prompt to a batch wrapper. Pass the real executable instead, e.g.
  `--agent "D:/nodejs/node_global/node_modules/@anthropic-ai/claude-code/bin/claude.exe"` or the
  native `codex.exe` under `node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/...`.
  `team.mjs up` / `recover` now refuses `.cmd` / `.bat` agents immediately (exit 2) with the same
  hint instead of failing later at launch.
- **Codex workers**: pass the native `codex.exe`; `team.mjs` automatically appends `--no-daemon`
  and `--add-dir <team root>` to Codex agents when launching workers (so workers can read/write
  `TEAM.md` / `reports/` outside their worktree in the Codex sandbox). Keeping `--no-daemon` in
  `team.json`'s `agent` array is harmless — it is deduplicated. Without `--no-daemon` Codex uses
  its shared background server and its commands run outside hc, breaking status and reporting.

## Worker tab opens but never becomes `idle`

- New agents may show `unknown` or `starting` while a trust dialog is open. Read the screen:
  `hc read <terminal> --lines 60`.
- If a dialog needs an answer, the lead or the user should answer it in the Herdr window once;
  later launches remember the choice.
- The bootstrap prompt is passed as the agent's initial prompt argument (`herdr-app do tab.new
  --task ...` / `hc run ... <agent> "<prompt>"`). Use an interactive agent that accepts an
  initial prompt (`claude`, `codex`, `atomcode`); a plain shell just sees the text as arguments.
- A worker launched through `herdr-app do tab.new --task ...` gets its bootstrap as the first
  message. If the screen shows the prompt unsent, check `hc get <terminal> --json`
  (`first_message` or `reported`) and `hc read`. Do not blindly resend; read first.

## Worker state is `unknown` (no status)

- Agent status comes from OSC 7501 reporting. Claude Code reports natively. Some agents
  (e.g. older AtomCode builds) do not; `team.mjs status` then shows `unknown` while the terminal
  is alive. Use `hc read <terminal> --lines 40` to check progress. Since v0.5.0 `status` and
  `brief` print this hint themselves, and `brief` lists `unknown` lanes as needing attention.
- On Windows, install AtomCode's reporter in one step:
  `node scripts/team.mjs hooks install atomcode [--data-dir <AtomCode data dir>]`. It writes
  `herdr-osc7501.cs`, compiles `herdr-osc7501.exe` (needs the .NET Framework `csc.exe`, present on
  standard Windows), merges 5 hooks into `hooks.json` (others preserved, old file backed up as
  `hooks.json.bak`), then verify with `hooks status atomcode`. **Start a fresh AtomCode session**
  (new worker/tab) so the hooks load; a session that was already open keeps its old hook set.
- If `hooks install` says csc was not found, install .NET Framework 4.x or run
  `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` availability check; on non-Windows the
  command exits with a clear "Windows only" error — use the agent's native reporting or read the
  screen with `hc read`.

## Gated workflow: `assign`, `approve`, or pending proposal errors

- `pending proposal` on `assign`: the worker is still in `proposal` stage. Review
  `proposals/<task-id>.md`, then run `approve <lane>`; only after stage returns to `implement`
  (or after the task is accepted) can the next task be assigned.
- `approve` refuses because no proposal file: the worker may still be writing it (`status` should
  show `working`) or the report was `blocked`/`failed`; read the report tail or
  `hc read <terminal> --lines 40` before retrying.
- `approve` refuses because the worker is working/blocked: wait for the turn to finish, answer a
  blocked worker with `send`, or use `--force` only after checking the screen.
- `brief` says `proposal ready` — do **not** run `accept`; run `approve <lane> [--note "..."]`.

## Audit gate errors (`auditor` / hard-to-undo)

- `accept` refuses an auditor pass without `--audit-of <task-id>` (or `Audit of:` in the task):
  pass the audited task id explicitly.
- `auditor report lacks "AUDIT: PASS"`: the auditor must include a line with `AUDIT: PASS` (or
  `AUDIT: ISSUES`); have it rewrite the report or use `--force` with a note after manual review.
- `hard-to-undo task requires an auditor pass first`: assign an `auditor` lane with
  `Audit of: <task-id>`, let it write `AUDIT: PASS`, then `accept <auditor> --audit-of <task-id>`.
- `read-only <role> lane changed files: ...`: reviewer/analyst/auditor lanes must not edit files
  when the task has no `Own`; revert the changes or reassign implementation to an implementer lane.

## `assign` refuses: "worker is busy"

- The worker's live status is `working` or `blocked`. Wait for its report, or if it is `blocked`
  answer with `send <lane> "..."`. `--force` exists but should only be used by the lead when it
  has read the screen and knows the worker is waiting for input.

## `git worktree add` fails

- Branch already exists from an earlier team run: `team.mjs up` reuses the existing branch and
  worktree. If the path exists but is not a valid worktree, remove that path manually (after
  confirming nothing is uncommitted) or pick a fresh `--wt-root`.
- Base branch missing: pass `--base <branch>` (default `HEAD`). For repos without commits, make
  an initial commit first.

## Space/tab not visible

- `herdr-app ls` shows whether the `"<Name> team"` space exists. If the user closed it, run
  `team.mjs recover`: it recreates the space and relaunches dead workers in the same worktrees.
- If the app is closed, workers started by `hc` keep running; `--ui hc` launches without tabs.

## Waiting hangs or returns early

- `hc wait` default timeout is 180s. A timeout is a check-in, not a failure: call `wait` again.
- `hc wait --children all` only covers workers started as the lead's hc children (`--ui hc`).
  Workers in separate Herdr tabs are not hc children; use `team.mjs wait all` (per-terminal
  `hc wait`) or read `collect` after messages arrive.
- Never `sleep` in a loop to poll hc.

## Lock says held but nothing runs

- `team.mjs lock status` prints the holder pid and whether the process is alive.
- If the pid is gone, the lead may run `team.mjs lock break`; otherwise wait or ask the holder.

## `doctor` reports hc capability failures

- `hc ls --json failed: ... (is herdr-core running?)`: start herdr-core / the Herdr app and retry;
  if the error says `cannot access its pipe` / `os error 5` (Windows), see
  [Windows: `hc` pipe access denied](#windows-hc-pipe-access-denied--agent-wrapper-errors);
  otherwise update `hc` (the skill needs the JSON `ls` shape with `terminals[].address`
  and `terminals[].state`).
- `hc --help lacks: wait, send, label`: your `hc` is older than this skill expects; update
  herdr-core or point `HC_BIN` at the current binary. `HC_BIN` / `HERDR_APP_BIN` may also point to
  a `.js` / `.mjs` Node script (run with the current Node binary) — used by the test suite's fake
  backends; avoid relying on it for real work.
- `send` to a `blocked` worker is allowed: `team.mjs send` passes `--force` to `hc send` itself
  when the worker state is `blocked`; `assign --force` / `approve --force` do the same.
- `herdr-app` or `git repo` warnings/failures: pass the repo path (`doctor E:\proj`); app checks are
  optional when launching with `--ui hc`.

## `verify` fails or `accept` refuses a pass

- `changes outside Own: ...`: the worker edited files not listed in the task's `Own` — this
  includes files it already **committed** on the lane branch (verify diffs from the task's base
  commit, plus the working tree and untracked files). Either send it back to revert/move the
  change (preferred) or, if the task file's `Own` was wrong, update the task metadata and
  re-verify; `accept --issues` records the problem. `verify --json` shows `baseline`, `commits`
  (commits since baseline) and `changedFiles` for inspection.
- `Done when failed (exit N): ...`: rerun `verify <lane> --json` to see the command and output
  tail; fix the code or the task's `Done when` command. A timeout means the check is too slow —
  pass `--timeout 600` or make the check narrower. `Done when` runs through the system shell
  (cmd.exe on Windows, `sh` on Unix): keep it cross-shell or use `node -e "..."`.
- `heavy-job lock is busy ...`: the task's `Done when` was wrapped in `lock run`; verify takes the
  same lock, so another lane's build/test is still running. Wait for it to finish and rerun verify.
- `task has no task metadata (Own / Done when) ...`: the lane has no stored task metadata (assigned
  before the fields existed, or `team.json` was edited by hand). Assign the task again, or use
  `--force --note "..."` only after checking the worktree yourself.
- `--force` is recorded as `forced: true` in the verdict evidence — use it sparingly and say why.

## `accept` refuses a pass

- Check the latest report: it must contain `STATUS: done` and `UNVERIFIED: none` (word `none`, or
  Chinese `无`). If the worker left items unverified, send it back with `send` or record
  `accept <lane> --issues --note "..."`.

## Memory refused or not injected

- `remember` rejects text that looks like credentials (API keys, tokens, passwords, private keys);
  rephrase without the secret.
- Duplicate entries (same text ignoring spacing/punctuation) are refused; the existing entry is
  kept. Invalid type (not `pref|fact|pitfall|decision`) or `--ttl-days` outside 1..3650 is an error.
- Memory caps apply per owner; run `memory list` and `memory forget <owner> <n>` to free room.
  Expired entries (`@expires` passed) are ignored on injection and removed by `memory prune`.
- With more than 12 active entries only the most relevant (task/lane words, tags, `pref` and
  `decision`) are injected; `memory list` shows active/expired counts per owner, and
  `memory show <owner>` lists numbered entries with expired ones marked.
- Roles/memory are injected on `up`/`recover`; restart or `recover` a live worker to refresh its
  bootstrap, or message it the lesson directly. `accept --learn "lesson"` saves a lesson only on a
  pass (duplicates are skipped and noted in `verdict.learned`); with `--issues` / `--blocked` it is
  refused — use `remember` directly instead.

## Lane limit / stats / backend

- `--max-lanes N` accepts 1..8 (default 4). More than 4 lanes prints a warning but works; more than
  the configured value tells you to raise `--max-lanes 5..8`. Prefer ≤4 lanes for real work.
- `stats [--json]` summarizes tasks, reports, verdicts, memory (active/expired) and audits; if
  numbers look stale, check `status` first — stats are read from disk files and `team.json`.
- `HC_TEAM_BACKEND` currently accepts only `herdr`; anything else exits with a usage error by
  design (the adapter is the extension point for a future backend).

## `down` / cleanup

- `down` kills the team's worker terminals only. `--tabs` closes those tabs. `--space` closes the
  team space if it is empty/owned by the team.
- Worktrees, branches, tasks, reports stay. Deleting them is a human decision.