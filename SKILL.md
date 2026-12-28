---
name: herdr-hc-team
description: Run a multi-agent team natively on the new Herdr desktop app and herdr-core (hc). One lead orchestrator plus 2-4 workers, each in its own git worktree and Herdr tab, with a 5-line task protocol, evidence-based acceptance, a heavy-job lock, and crash recovery. Use when the user asks to start a team, spin up workers, delegate coding tasks to parallel agents, or recover a team - on Windows, macOS, or Linux. Not for the legacy `herdr` CLI.
---

# herdr-hc-team

A team is **one lead + 2–4 workers**. The lead plans, assigns, verifies and integrates; each
worker owns one *lane* (a file area), runs in its own git worktree and its own Herdr tab, and
reports back in machine-readable form. Everything runs on **herdr-core (`hc`)** and, when a
desktop window is open, **herdr-app** for the visible tabs.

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
node <skill-dir>/scripts/team.mjs up --name MyApp --repo E:\repo --lanes api,ui,tests
node <skill-dir>/scripts/team.mjs status
node <skill-dir>/scripts/team.mjs assign api <task-file-or-markdown>
node <skill-dir>/scripts/team.mjs collect
```

`up` creates:

```
<repo>-team/                     (default wt-root, outside the repo so it never dirties git)
  TEAM.md                        generated team rulebook every worker must read first
  team.json                      state: lanes, branches, worktrees, terminals, space
  tasks/QUEUE.md                 lead's queue
  tasks/task-template.md         task shape
  tasks/<task-id>.md             archived task texts
  reports/<task-id>.md           worker reports
  lock.json                      heavy-job lock (created on demand)
  worktrees/<prefix>-<lane>/     one git worktree per lane (branch team/<prefix>-<lane>)
```

### Commands

| Command | What it does |
|---|---|
| `doctor` | Checks node/git/hc/herdr-app/repo readiness. |
| `up --name N --repo R --lanes a,b [--agent "claude"] [--wt-root P] [--base HEAD] [--ui auto\|app\|hc] [--no-launch] [--dry-run] [--relaunch] [--force-protocol]` | Creates worktrees + team files, launches one Herdr tab per worker in a dedicated space `"<Name> team"` (or via `hc run`), sends each worker its bootstrap prompt. Idempotent: re-running adds new lanes and never touches live workers or existing worktrees. |
| `status [--json]` | Live table: lane, terminal, worker status (idle/working/blocked/error/offline), lock owner, latest task/report. |
| `assign <lane> <task-file \| -> [--force]` | Archives the task, then sends the worker `[from:lead] TASK <id>` with the report path and STATUS rule. Refuses if the worker is busy. `-` reads the task from stdin. |
| `send <lane> <message> [--force]` | Guarded follow-up message (auto-prefixed `[from:lead]`). Refuses if the worker is busy unless `--force`. |
| `collect [lane...] [--full] [--json]` | Pulls each lane's live state + latest report's `STATUS:` line. `--full` prints full reports. |
| `wait <lane> [--timeout S]` | Waits on one worker using `hc wait` (never sleep/poll). For workers launched via `hc run` under the lead, prefer `hc wait --children all`; for workers in separate Herdr tabs, wait lane by lane in separate tool calls. |
| `lock status \| acquire --owner <lane> \| release --owner <lane> [--force] \| break \| run --owner <lane> -- <cmd>` | Team-wide heavy-job lock (one build/test at a time). `lock run` wraps a command and always releases. |
| `recover` | Relaunches workers whose terminal disappeared, reusing the same worktree, session data and Herdr space. |
| `down [--tabs] [--space]` | Kills worker terminals (on the user's request only). Worktrees, branches, tasks and reports are always kept. |

## Lead loop (follow this exactly)

1. **Plan lanes by file area** so workers never touch the same files (e.g. `api,web,tests`).
   Pick 2 lanes for a small task, up to 4 — never more.
2. `up` once. Check `status`: every worker should be `idle` (a brand-new agent may show
   `unknown`/`starting` for a few seconds; read `hc read <t> --lines 40` if it stays there).
3. **Write the task** using `templates/task-template.md`: one goal, a short plan, the files the
   worker owns, a concrete "done when" command, and the report path. Keep it to ~5 lines + detail.
4. `assign <lane> <file>`. Do useful work of your own while workers run. Wait with
   `hc wait --children all` when workers are your hc children (`--ui hc` launched from your
   terminal); for workers in separate Herdr tabs, call `wait <lane> --timeout 180` for one lane
   at a time, ending the tool call after each wait so reports/messages can arrive.
5. **Collect evidence, not claims.** Run `collect`. For each `done`: open the report only if
   needed, inspect `git -C <worktree> diff`, run the "done when" check yourself (or
   `lock run --owner lead -- <cmd>`), and confirm no files outside the lane changed.
6. Send fixes with `send <lane> "..."`, or `assign` the next task. Reuse workers across tasks.
7. **Integrate only when the user allows it.** The lead merges/cherry-picks in the main
   checkout; workers never merge, push, or touch the main checkout.
8. `down` when the user says the team is done (or leave it running if asked).

## Worker rules (also baked into every generated TEAM.md)

- Work **only** inside your own worktree; never touch the main checkout or another lane.
- Do not start other agents, do not run `git push`, do not merge or switch branches.
- Messages starting with `[from:lead]` come from the lead: do that task only, then stop.
- Write the report to the path in the task and end the reply with exactly one line:
  `STATUS: done — <one line>`, `STATUS: blocked — <what you need>`, or
  `STATUS: failed — <why>`.
- If blocked, say precisely what decision/credential/file is needed; then stop (hc marks the
  terminal `blocked`), do not spin.
- Run heavy commands (`build`, full test suite, migrations) through
  `node scripts/team.mjs lock run --owner <lane> -- <cmd>` so the team never runs two at once.
- Keep the worktree clean of unrelated edits; list every changed file in the report.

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