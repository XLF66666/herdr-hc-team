---
name: herdr-hc-team
description: Run a multi-agent team natively on the new Herdr desktop app and herdr-core (hc). One lead orchestrator plus 2-4 (up to 8) role-tagged workers (implementer, reviewer, tester, analyst, auditor), each in its own git worktree and Herdr tab, with typed persistent memory, optional gated proposal workflow, independent audit gate for hard-to-undo tasks, evidence-based acceptance with automatic verify, a heavy-job lock, AtomCode status hooks, and crash recovery. Use when the user asks to start a team, spin up workers, delegate coding tasks to parallel agents, or recover a team - on Windows, macOS, or Linux. Not for the legacy `herdr` CLI.
---

# herdr-hc-team

A team is **one lead + 2–4 role-tagged workers** (`implementer`, `reviewer`, `tester`, `analyst`,
`auditor`; `--max-lanes` raises the limit to 8 with a warning). The lead plans, assigns, verifies
and integrates; each worker owns one *lane* (a file area), runs in its own git worktree and its own
Herdr tab, keeps typed long-term memory, and reports back in machine-readable form. Everything runs
on **herdr-core (`hc`)** and, when a desktop window is open, **herdr-app** for the visible tabs.
Optional `--workflow gated` makes each task start with a proposal that the lead releases with
`approve`; `Decision level: hard-to-undo` tasks need an independent `auditor` lane pass.

This skill is for the new stack only: `hc` + `herdr-app`. It never calls the legacy `herdr`
binary and never expects `HERDR_ENV=1`.

## Requirements

- `hc` on `PATH` (herdr-core) — required.
- `git` and Node.js 18+ — required.
- `herdr-app` on `PATH` with its window open — optional; without it workers still run via
  `hc run --bg` and show up under the lead's tab.
- The lead agent should already know `hc --skill` and `herdr-app --skill`. If unsure, read them.

## Quick start (lead)

All commands are in `<skill-dir>/scripts/team.mjs` (run with `node`; zero npm dependencies).
Set `TEAM` once to keep commands short:

```powershell
# PowerShell
$team = "node $env:USERPROFILE\.agents\skills\herdr-hc-team\scripts\team.mjs"
node <skill-dir>/scripts/team.mjs doctor
node <skill-dir>/scripts/team.mjs up --name MyApp --repo E:\repo --lanes api,ui:reviewer,tests:tester [--workflow gated]
node <skill-dir>/scripts/team.mjs status
node <skill-dir>/scripts/team.mjs assign api <task-file-or-markdown>
node <skill-dir>/scripts/team.mjs approve api --note "proposal ok"   # gated workflow only
node <skill-dir>/scripts/team.mjs collect
node <skill-dir>/scripts/team.mjs brief
node <skill-dir>/scripts/team.mjs verify api
node <skill-dir>/scripts/team.mjs accept api --note "verify ok, diff reviewed" --learn "lesson"
node <skill-dir>/scripts/team.mjs remember api "pytest -q before reporting"
```

`up` creates:

```
<repo>-team/                     (default wt-root, outside the repo so it never dirties git)
  TEAM.md                        generated team rulebook every worker must read first
  TEAM.user.md                   local rules preserved from a hand-edited TEAM.md (also read)
  team.json                      state: lanes, branches, worktrees, terminals, space
  tasks/QUEUE.md                 lead's queue
  tasks/task-template.md         task shape
  tasks/<task-id>.md             archived task texts
  reports/<task-id>.md           worker reports (RESULT + UNVERIFIED + STATUS)
  proposals/<task-id>.md         gated workflow proposals (before code edits)
  memory/lead.md                 lead's typed long-term memory
  memory/<lane>.md               worker memory (relevant non-expired entries injected on launch/recover)
  lock.json                      heavy-job lock (created on demand)
  worktrees/<prefix>-<lane>/     one git worktree per lane (branch team/<prefix>-<lane>)
```

### Commands

| Command | What it does |
|---|---|
| `doctor [repo]` | Checks node/git/hc/herdr-app/repo plus hc version, `hc ls --json` shape and wait/send/label support; prints actionable hints. |
| `up --name N --repo R --lanes a,b:tester [--workflow light\|gated] [--max-lanes N] [--agent "claude"] [--wt-root P] [--base HEAD] [--ui auto\|app\|hc] [--no-launch] [--dry-run] [--relaunch] [--force-protocol]` | Creates worktrees + team files, launches one Herdr tab per worker in a dedicated space `"<Name> team"` (or via `hc run`), sends each worker its bootstrap prompt (role rules + relevant memory). Idempotent. Roles: `implementer` (default), `reviewer`, `tester`, `analyst`, `auditor`. `--max-lanes` 1..8 (default 4; >4 prints a warning). `--workflow gated` enables proposal-before-implementation. `TEAM.md` is regenerated on every `up`/`recover`; hand edits are kept as `TEAM.user.md`. |
| `status [--json]` | Live table: lane, role, terminal, worker status (idle/working/blocked/error/offline), verdict, lock owner, latest task/report. |
| `assign <lane> <task-file \| -> [--force]` | Archives the task, parses and stores `Own`, `Done when` and `Audit of` for verification, then sends `[from:lead] TASK <id>` with the report path and report rules. In gated workflow sends PROPOSAL ONLY first; refuses when a proposal is pending. Refuses busy workers; hard-to-undo without `User confirmation:` is refused and otherwise audit-gated. Clears the old verdict. |
| `approve <lane> [--note "..."] [--force]` | Gated workflow: checks `proposals/<task-id>.md` exists, archives the proposal report as `<id>-proposal.md`, sets stage `implement`, sends `[from:lead] APPROVED <task-id>` with the task archive path. |
| `send <lane> <message> [--force]` | Guarded follow-up message (auto-prefixed `[from:lead]`). Refuses if the worker is busy unless `--force`. |
| `collect [lane...] [--full] [--json]` | Pulls each lane's live state + latest report's `STATUS:` / `RESULT:` / `UNVERIFIED:` lines. `--full` prints full reports. |
| `brief [--json]` | Attention-first summary: offline/blocked/error, reports awaiting accept, `issues` verdicts, lock. Start every check-in with this. |
| `verify <lane> [--json] [--timeout S]` | Worktree evidence: changed files vs task `Own`, out-of-scope list, rerun `Done when` command (strips a leading `lock run --owner X --`). Exit 1 on failure. |
| `accept <lane> [--issues\|--blocked] [--note "..."] [--learn "lesson"] [--audit-of <task>] [--timeout S] [--force]` | Record the lead's verdict (default `pass`) into `team.verdict` on the terminal label. `pass` requires a clean report (`STATUS: done`, `UNVERIFIED: none`) **and** verify OK; evidence (commit, changed files, scope, check exit code) is stored in the verdict. Auditor lanes need `--audit-of`/`Audit of:` and `AUDIT: PASS` in the report; accepting them records the audit approval (`team.audits`). Hard-to-undo tasks need that approval before a target pass is accepted. `--learn` saves a typed memory lesson (duplicates skipped). `--force` bypasses and is recorded as forced. |
| `remember <lane\|lead> "..." [--type pref\|fact\|pitfall\|decision] [--tag t] [--ttl-days N]` | Save one typed long-term lesson to `memory/<owner>.md` (max entries/chars, secrets refused, punctuation-insensitive dedupe). |
| `memory show\|list\|forget\|prune ...` | Inspect, retire, or prune expired memory entries. |
| `wait <lane> [--timeout S]` | Waits on one worker using `hc wait` (never sleep/poll). For workers launched via `hc run` under the lead, prefer `hc wait --children all`; for workers in separate Herdr tabs, wait lane by lane in separate tool calls. |
| `lock status \| acquire --owner <lane> \| release --owner <lane> [--force] \| break \| run --owner <lane> -- <cmd>` | Team-wide heavy-job lock (one build/test at a time). `lock run` wraps a command and always releases. |
| `recover` (alias `revive`) | Relaunches workers whose terminal disappeared, reusing the same worktree, session data and Herdr space; refreshes `TEAM.md` and memory dir. |
| `hooks install\|status atomcode [--data-dir D]` | Windows: compile `herdr-osc7501.exe` and merge the 5 OSC 7501 status hooks into AtomCode's `hooks.json` (backs up, preserves other hooks), or check status. Start a fresh AtomCode session after install. |
| `stats [--json]` | Team activity summary: tasks, reports, verdicts, active memory, audits, workflow, max lanes. |
| `down [--tabs] [--space]` | Kills worker terminals (on the user's request only). Worktrees, branches, tasks and reports are always kept. |

## Lead loop (follow this exactly)

1. **Plan lanes by file area** so workers never touch the same files (e.g. `api,web,tests`).
   Pick 2 lanes for a small task, up to 4 (`--max-lanes` allows up to 8, but >4 prints a
   warning and is rarely a good idea).
2. `up` once (add `--workflow gated` if the user wants every change proposed and approved first).
   Check `status`: every worker should be `idle` (a brand-new agent may show `unknown`/`starting`
   for a few seconds; read `hc read <t> --lines 40` if it stays there — `status`/`brief` also
   print this hint and suggest `hooks install atomcode` for AtomCode agents).
3. **Write the task** using `templates/task-template.md`: one goal, a short plan, the files the
   worker owns, a concrete "done when" command, and the report path. Keep it to ~5 lines + detail.
4. `assign <lane> <file>`. Do useful work of your own while workers run. Wait with
   `hc wait --children all` when workers are your hc children (`--ui hc` launched from your
   terminal); for workers in separate Herdr tabs, call `wait <lane> --timeout 180` for one lane
   at a time, ending the tool call after each wait so reports/messages can arrive.
   In **gated** workflow, when the proposal report arrives (`stage=proposal`, `brief` says
   `proposal ready`), read `proposals/<id>.md`, then run `approve <lane> [--note "..."]` to let the
   worker implement; a second `assign` is refused while a proposal is pending.
5. **Collect evidence, not claims.** Run `brief` then `collect`. For each report: open the report,
   inspect `git -C <worktree> diff`, run `verify <lane>` (rechecks `Own` scope and reruns
   `Done when`), and confirm no files outside the lane changed.
6. Record the verdict with `accept <lane> --note "..."` (verify runs again automatically; evidence
   is saved) or `--issues --note "..."` / `--blocked`. For `hard-to-undo` tasks the pass accept is
   refused until an `auditor` lane has run `accept <auditor> --audit-of <task-id>` with
   `AUDIT: PASS` in its report. If issues, send the gaps back with `send <lane> "..."`, or
   `assign` the next task. Reuse workers. Save a lasting lesson with
   `remember <lane|lead> "<text>" --type pitfall --tag <area>` or
   `accept <lane> --learn "<lesson>"` so the next task starts smarter. Use `--force` only after
   checking by hand; it is recorded in the verdict.
7. **Integrate only when the user allows it.** The lead merges/cherry-picks in the main
   checkout; workers never merge, push, or touch the main checkout. After integrating, delete the
   merged branch with `git branch -d` (never `git clean -ffdx`).
8. `down` when the user says the team is done (or leave it running if asked).

## Worker rules (also baked into every generated TEAM.md)

- Work **only** inside your own worktree; never touch the main checkout or another lane.
- Do not start other agents, do not run `git push`, do not merge or switch branches.
- Messages starting with `[from:lead]` come from the lead: do that task only, then stop.
- Write the report to the path in the task; start with `RESULT: PASS` or `RESULT: FAIL`,
  list anything unverified on a line `UNVERIFIED: none` (or the items, one per line or comma
  separated — a non-`none` value blocks a pass accept), and end with exactly one line:
  `STATUS: done — <one line>`, `STATUS: blocked — <what you need>`, or
  `STATUS: failed — <why>`. End your chat reply with the same `STATUS:` line.
- If blocked, say precisely what decision/credential/file is needed; then stop (hc marks the
  terminal `blocked`), do not spin.
- Run heavy commands (`build`, full test suite, migrations) through
  `node scripts/team.mjs lock run --owner <lane> -- <cmd>` so the team never runs two at once.
- Keep the worktree clean of unrelated edits; list every changed file in the report.

## Roles and decision levels

- `implementer` — default; edits its lane, runs the check.
- `reviewer` — reads diffs and reports issues; read-only (edits are rejected by `verify`).
- `tester` — runs tests/builds, reports exact commands and output summary.
- `analyst` — researches and proposes; read-only unless its task lists an `Own`.
- `auditor` — independent read-only audit for `hard-to-undo` tasks. The task needs `Audit of:
  <task-id>` (or the lead passes `--audit-of <task-id>` to `accept`) and the report must contain
  `AUDIT: PASS` (or `AUDIT: ISSUES`); a passing auditor accept records `team.audits[task-id]`,
  which unlocks the pass accept of the audited task.
- Tasks marked `Decision level: hard-to-undo` (drops, deletes, rewrites, force pushes) must include
  `User confirmation: <who said so and when>` before `assign` will send them; `assign` also marks
  them audit-gated and appends the audit instruction to the task text.
- Memory entries are typed (`pref`/`fact`/`pitfall`/`decision`), optionally tagged and expiring
  (`--ttl-days`). On launch/recover only non-expired entries are considered; with >12 entries the
  most relevant (task words/tags + `pref`/`decision`) are injected. `memory prune` removes expired.
- `TEAM.md` is regenerated on every `up`/`recover`; if you hand-edit it, the next run saves your
  version as `TEAM.user.md` and workers read both. Put persistent rules in memory or `TEAM.user.md`.
- Task files need a precise `Own` (files/dirs/globs) and a runnable `Done when` command; `verify`
  and `accept` enforce them. `Own: none` on a read-only role forbids any change.
- Optional backend: all terminal I/O goes through a `backend` adapter (`HC_TEAM_BACKEND`, only
  `herdr` supported today). `hooks install atomcode` sets up OSC 7501 status on Windows.

## Evidence-based acceptance (why this skill exists)

- A worker saying "done" is a claim. The gate is: live `hc` state + git diff in its worktree +
  the "done when" command passing + report file containing `STATUS: done`.
- Never read a full worker transcript unless something is wrong: reports are files, and
  `collect` prints one status line per lane. This keeps the lead's context small.
- If a worker stalls: `hc read <worker> --lines 60`, then `hc interrupt <worker>` or
  `hc send <worker> "..."`. Do not kill a worker without telling the user why.

## Agent support

`--agent` accepts any interactive CLI agent command, quoted (it should accept an initial prompt
argument, as `claude`, `codex`, and `atomcode` do):

```powershell
node scripts/team.mjs up --name Lab --repo E:\lab-platform --lanes api,ui --agent "claude"
node scripts/team.mjs up --name Lab --repo E:\lab-platform --lanes api,ui --agent "atomcode"
node scripts/team.mjs up --name Lab --repo E:\lab-platform --lanes api,ui --agent "codex --model gpt-5"
```

Windows note: pass executable names, not `.cmd` shims, and keep the command interactive
(never one-shot print modes). The same argv is used for the initial task via `herdr-app`
(for agents that accept a first message) or via `hc run` + `hc send` (fallback).

## Safety and boundaries

- One lead only. Only the lead talks to the user, assigns tasks, merges or deletes anything.
- Always pass `--bg` when starting agents with `hc`; never block on a foreground agent screen.
- Never poll or `sleep` waiting for `hc` — use `wait`, `hc wait <t>`, or `hc wait --children all`.
- Ask the user before: deleting files/terminals, force-pushing, installing dependencies that
  change the system, merging into protected branches, or closing a Herdr space.
- If the user asks you to stop, run `down` (removes worker terminals; worktrees stay).

## Troubleshooting

See `references/TROUBLESHOOTING.md` for startup dialogs, missing status, worktree conflicts,
AgentCode/AtomCode OSC status, and hc quirks. Details of the protocol live in
`references/PROTOCOL.md`.