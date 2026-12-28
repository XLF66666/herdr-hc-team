# Troubleshooting

## `hc` not found / wrong binary

- `team.mjs doctor` tells you if `hc` or `herdr-app` is missing.
- Override binaries with env vars: `HC_BIN`, `HERDR_APP_BIN`.
- `herdr` (the old CLI) is **not** needed and not used. If a terminal has no `HC_TERMINAL_ID`,
  `team.mjs` still works: workers are launched independently.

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
  is alive. Use `hc read <terminal> --lines 40` to check progress.
- On Windows, AtomCode can report via hooks that write OSC 7501 to the ancestor console; if you
  use that setup, a fresh AtomCode session must be started after installing the hooks.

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
  if it still fails, update `hc` (the skill needs the JSON `ls` shape with `terminals[].address`
  and `terminals[].state`).
- `hc --help lacks: wait, send, label`: your `hc` is older than this skill expects; update
  herdr-core or point `HC_BIN` at the current binary.
- `herdr-app` or `git repo` warnings/failures: pass the repo path (`doctor E:\proj`); app checks are
  optional when launching with `--ui hc`.

## `verify` fails or `accept` refuses a pass

- `changes outside Own: ...`: the worker edited files not listed in the task's `Own`. Either send
  it back to revert/move the change (preferred) or, if the task file's `Own` was wrong, update the
  task metadata and re-verify; `accept --issues` records the problem.
- `Done when failed (exit N): ...`: rerun `verify <lane> --json` to see the command and output
  tail; fix the code or the task's `Done when` command. A timeout means the check is too slow —
  pass `--timeout 600` or make the check narrower.
- `task has no Own list / no runnable Done when command — check skipped`: the task was written
  without a machine-checkable field (or assigned before v0.3). Update the task template so future
  tasks include `Own:` and `Done when:`; use `--force --note "..."` only when you checked manually.
- `--force` is recorded as `forced: true` in the verdict evidence — use it sparingly and say why.

## `accept` refuses a pass

- Check the latest report: it must contain `STATUS: done` and `UNVERIFIED: none` (word `none`, or
  Chinese `无`). If the worker left items unverified, send it back with `send` or record
  `accept <lane> --issues --note "..."`.

## Memory refused or not injected

- `remember` rejects text that looks like credentials (API keys, tokens, passwords, private keys);
  rephrase without the secret.
- Memory caps apply per owner; run `memory list` and `memory forget <owner> <n>` to free room.
- Roles/memory are injected on `up`/`recover`; restart or `recover` a live worker to refresh its
  bootstrap, or message it the lesson directly.

## `down` / cleanup

- `down` kills the team's worker terminals only. `--tabs` closes those tabs. `--space` closes the
  team space if it is empty/owned by the team.
- Worktrees, branches, tasks, reports stay. Deleting them is a human decision.