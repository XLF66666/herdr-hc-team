# Team protocol

This is the normative version of what `team.mjs` generates into `TEAM.md`.

## Roles

- **Lead** (one): talks to the user, splits work into lanes, starts the team, assigns tasks,
  verifies evidence, integrates with the user's approval, stops the team.
- **Worker** (2–4): one per lane, one git worktree, one branch, one terminal/tab. Has a role:
  `implementer` (default; edits and checks), `reviewer` (reviews diffs, preferably read-only),
  `tester` (runs the suite/build), `analyst` (researches and proposes). Only edits its lane's
  files, only does the assigned task, reports once, stops.
- **Verdicts**: after checking evidence the lead runs `accept <lane>` → `pass` (default),
  `--issues`, or `--blocked`, stored in `team.verdict` and written to the terminal label.
  A `pass` requires the report to have `STATUS: done` and `UNVERIFIED: none`.

## Decision levels

- Routine / reversible changes: lead assigns directly.
- `Decision level: hard-to-undo` (data drops, deletes, rewrites, force pushes, destructive
  migrations): task MUST include `User confirmation: <who/when>`; `assign` refuses otherwise.
- Reports carry `RESULT: PASS|FAIL` and `UNVERIFIED: ...` before `STATUS:`.

## Persistent memory

- File: `<wt-root>/memory/<owner>.md` (`lead` or a lane name), plain markdown list.
- `remember <owner> "..."` appends one entry; caps apply (entries and chars), secrets/credentials
  are refused; `memory show|list|forget` inspect/retire entries.
- Memory and role rules are injected into the worker bootstrap on `up`/`recover`; memory is
  guidance, not a place for task state (tasks/reports remain the source of truth).
- `TEAM.md` is regenerated on every `up`/`recover`; put durable custom rules in memory.

## Lane isolation

- Lane names match `[a-z0-9][a-z0-9_-]{0,19}` and are unique.
- Branch: `team/<prefix>-<lane>`; worktree: `<wt-root>/worktrees/<prefix>-<lane>`.
- Lanes are split by **file area**, never by "step 1 / step 2" of the same file.
- A lane may read anything through `git show` / read-only commands, but writes only inside its
  worktree and only the files listed in the task's "Own".

## Message format

- Task: `[from:lead] TASK <id>` followed by Goal / Plan / Own / Done when / Report.
- Follow-up: `[from:lead] ...`
- Worker final report: file `reports/<task-id>.md`; includes `RESULT: PASS|FAIL` and
  `UNVERIFIED: none|<items>`; last line inside the file and in the final chat reply:
  `STATUS: done — ...`, `STATUS: blocked — ...`, or `STATUS: failed — ...`.
- No worker-to-worker messages by default.

## Acceptance gate

A lane's task is accepted only when all are true:

1. `hc` reports the worker finished its turn (idle/done) — no longer `working`.
2. `git -C <worktree> status --short` and `diff --stat` show changes limited to `Own`.
3. The "Done when" command passes (re-run by the lead when uncertain).
4. `reports/<task-id>.md` exists and ends with `STATUS: done`, with `UNVERIFIED: none`.
5. Lead records `accept <lane>` after checking; issues go back via `send` with a new task or fix.

Otherwise: `blocked` → answer the exact ask via `send`; `failed` → decide retry, narrower task,
or take over; no response for too long → `hc read <worker> --lines 60`, then `hc interrupt`.

## Heavy-job lock

- File: `<wt-root>/lock.json`, created atomically (O_EXCL).
- One holder at a time, fields: `owner`, `pid`, `since`, `command`.
- `lock run --owner <lane> -- <cmd>` acquires, runs, releases in `finally`.
- `lock status` shows holder and whether its pid is alive.
- `lock break` is only for stale locks after checking the pid is gone; the lead may do this,
  workers never do.

## Recovery

- `recover` checks every lane's stored terminal against `hc ls --json`.
- Dead/missing terminal: launches a new agent in the **same worktree** (session data inside the
  agent's directory remains), in the existing space/tab if possible, with a bootstrap that says
  it was recovered and to read `TEAM.md`, then the latest assigned task (if any).
- Live terminals are never restarted by `recover`. Worktrees and branches are never deleted.

## Teardown

- `down`: kill live worker terminals via `hc kill`; `--tabs` also closes their Herdr tabs;
  `--space` closes the team space (asks the app to confirm programmatically).
- Worktrees, branches, `TEAM.md`, tasks and reports are kept on disk.
- Only the user can ask for deletion; the lead never deletes worktrees or branches on its own.
- After a branch is merged, remove it with `git branch -d` (safe delete); never use
  `git clean -ffdx` or force branch deletion as routine cleanup.