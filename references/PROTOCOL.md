# Team protocol

This is the normative version of what `team.mjs` generates into `TEAM.md`.

**Contents**: [Roles](#roles) · [Decision levels](#decision-levels) ·
[Persistent memory](#persistent-memory) · [Gated workflow](#gated-workflow) ·
[Lane isolation](#lane-isolation) · [Message format](#message-format) ·
[Acceptance gate](#acceptance-gate) · [Heavy-job lock](#heavy-job-lock) ·
[Recovery](#recovery) · [Teardown](#teardown)

## Roles

- **Lead** (one): talks to the user, splits work into lanes, starts the team, assigns tasks,
  verifies evidence, integrates with the user's approval, stops the team.
- **Worker** (2–4, `--max-lanes` up to 8 with a warning): one per lane, one git worktree, one
  branch, one terminal/tab. Has a role: `implementer` (default; edits and checks), `reviewer`
  (reviews diffs, read-only), `tester` (runs the suite/build), `analyst` (researches and proposes,
  read-only unless its task lists an `Own`), `auditor` (independent read-only audit). Only edits
  its lane's files, only does the assigned task, reports once, stops.
- **Verdicts**: after checking evidence the lead runs `accept <lane>` → `pass` (default),
  `--issues`, or `--blocked`, stored in `team.verdict` and written to the terminal label.
  A `pass` requires the report to have `STATUS: done` and `UNVERIFIED: none`, verify OK, and for
  auditor lanes `AUDIT: PASS` + `--audit-of`/`Audit of:`.
- **Backend**: terminal I/O is isolated in one adapter object (`herdr` today, selected with
  `HC_TEAM_BACKEND`); a different backend only needs list/launch/send/label/wait/kill.

## Decision levels

- Routine / reversible changes: lead assigns directly.
- `Decision level: hard-to-undo` (data drops, deletes, rewrites, force pushes, destructive
  migrations): task MUST include `User confirmation: <who/when>`; `assign` refuses otherwise.
  `assign` additionally marks it audit-gated (`requiresAudit`) and appends audit instructions; a
  `pass` accept is refused until an `auditor` lane has been accepted with `AUDIT: PASS`
  (`team.audits[taskId].verdict === 'pass'`). `--force` bypasses and is recorded.
- Read-only roles (`reviewer`, `analyst`, `auditor`) with an empty `Own` must not change any
  worktree file; `verify` reports `read-only <role> lane changed files: ...`.
- Reports carry `RESULT: PASS|FAIL` and `UNVERIFIED: ...` before `STATUS:`; auditor reports add
  `AUDIT: PASS` or `AUDIT: ISSUES`.

## Persistent memory

- File: `<wt-root>/memory/<owner>.md` (`lead` or a lane name), plain markdown list.
- Entry format: `- [YYYY-MM-DD] [type] text #tag @expires=YYYY-MM-DD`; `type` is `pref` (偏好),
  `fact` (事实/默认), `pitfall` (踩坑), or `decision` (决策). Old untyped entries are read as
  `fact`; tags are optional (max 5 per entry) and TTL becomes `@expires`.
- `remember <owner> "..." [--type] [--tag] [--ttl-days 1..3650]` appends one entry; caps apply
  (entries and chars), secrets/credentials and punctuation-insensitive duplicates are refused.
  `memory show|list|forget|prune` inspect, retire, or drop expired entries.
- Injection on `up`/`recover`: expired entries are skipped; when more than 12 active entries
  exist, entries are scored by task/lane word and tag matches (`pref` +2, `decision` +1) and the
  top 12 are injected in original order. Memory is guidance, not task state; `accept --learn`
  (allowed on a pass only, duplicates skipped) records a lesson. Dates use the local calendar day.
- `TEAM.md` is regenerated on every `up`/`recover`. Generated files begin with
  `<!-- herdr-hc-team:generated v=... -->` and their hash is kept in `team.json` (`teamMdHash`).
  If TEAM.md differs from that hash (or lacks the marker on first run), the current content is
  saved as `TEAM.user.md` before regenerating, and workers are told to read both files; local
  additions in `TEAM.user.md` therefore survive `up`/`recover`.

## Gated workflow

- Selected with `up --workflow gated` (`team.workflow`, shown in `TEAM.md`); default is `light`.
- In gated mode `assign` sends only a PROPOSAL ONLY prompt: the worker reads the archived task,
  writes `<wt-root>/proposals/<task-id>.md` (approach, files, verification, risks) without editing
  code, and reports `STATUS: done — proposal ready`. The lane stage becomes `proposal` with a
  `proposalFile`; another `assign` is refused while a proposal is pending.
- The lead reviews the proposal and runs `approve <lane> [--note "..."] [--force]`: the proposal
  file must exist, the worker must be live and not `working`/`blocked` (unless `--force`), the
  proposal report is archived as `reports/<task-id>-proposal.md`, the lane stage becomes
  `implement`, and the worker is sent `[from:lead] APPROVED <task-id>` with instructions to
  implement the archived task and write an implementation report. Normal verify/accept follow.
- `status`, `brief`, and `collect` show the stage; `brief` says `proposal ready — ... approve`
  instead of asking for accept.

## Lane isolation

- Lane names match `[a-z0-9][a-z0-9_-]{0,19}` and are unique.
- Branch: `team/<prefix>-<lane>`; worktree: `<wt-root>/worktrees/<prefix>-<lane>`.
- Lanes are split by **file area**, never by "step 1 / step 2" of the same file.
- A lane may read anything through `git show` / read-only commands, but writes only inside its
  worktree and only the files listed in the task's "Own".

## Message format

- Task: `[from:lead] TASK <id>` followed by Goal / Plan / Own / Done when / Report (gated mode:
  a PROPOSAL ONLY message; the full task stays archived and is referenced on approve).
- Follow-up: `[from:lead] ...`; approval: `[from:lead] APPROVED <task-id> ...`.
- Worker final report: file `reports/<task-id>.md`; includes `RESULT: PASS|FAIL` and
  `UNVERIFIED: none|<items>`; last line inside the file and in the final chat reply:
  `STATUS: done — ...`, `STATUS: blocked — ...`, or `STATUS: failed — ...`.
- No worker-to-worker messages by default.

## Acceptance gate

A lane's task is accepted only when all are true:

1. `hc` reports the worker finished its turn (idle/done) — no longer `working`.
2. `verify <lane>` passes: changed files **since the task's base commit** — commits on the lane
   branch (`git diff <base>..HEAD`) plus working-tree changes and untracked files (`git status`) —
   limited to the task's `Own` patterns (files, directories, or globs), and the task's `Done when`
   command exits 0 in the worktree. `assign` stores `Own`, `Done when` and the base commit SHA
   from the lane worktree; a leading `lock run --owner X --` is stripped before rerunning and
   verify takes the heavy-job lock itself (busy lock fails verify, retry after the job finishes).
   Tasks without `Own`/`Done when` metadata fail verify.
3. The "Done when" command passes (rerun by the lead via `verify` / `accept`; runs through the
   system shell — cmd.exe on Windows, `sh` on Unix — so tasks should keep it cross-shell or use
   `node -e`).
4. `reports/<task-id>.md` exists and ends with `STATUS: done`, with `UNVERIFIED: none`.
5. For auditor lanes: the report contains `AUDIT: PASS` and the lead records
   `accept <auditor> --audit-of <task-id>` (or the task had `Audit of: <task-id>`); this stores
   `team.audits[task-id] = {task, auditor, verdict: 'pass', at, note, forced}`.
6. For `hard-to-undo` tasks: `team.audits[task-id].verdict === 'pass'` must exist before a target
   lane can be accepted as pass.
7. Lead records `accept <lane>`, which reruns verify for a pass and stores the evidence (commit,
   commits since baseline, baseline, changed files, diff stat, scope result, check exit code/output
   tail, report status, audit when relevant). `--learn "..."` appends a typed memory entry after
   a pass (duplicates skipped); it is refused with `--issues`/`--blocked` (use `remember`).
   Issues go back via `send`. `accept --force` bypasses failures and is recorded as `forced: true`.

Otherwise: `blocked` → answer the exact ask via `send`; `failed` → decide retry, narrower task,
or take over; no response for too long → `hc read <worker> --lines 60`, then `hc interrupt`.

## Heavy-job lock

- File: `<wt-root>/lock.json`, created atomically (O_EXCL).
- One holder at a time, fields: `owner`, `pid`, `since`, `command`.
- `lock run --owner <lane> -- <cmd>` acquires, runs, releases in `finally`.
- `lock status` shows holder and whether its pid is alive.
- `lock release` requires `--owner <lane>` (use `--force` to clear any lock deliberately).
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