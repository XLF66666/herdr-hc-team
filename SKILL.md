---
name: herdr-hc-team
description: Run a multi-agent coding team natively on the new Herdr desktop app (herdr-app) and herdr-core (hc). One lead orchestrator plus 2-4 (up to 8) role-tagged workers (implementer, reviewer, tester, analyst, auditor), each in its own git worktree and Herdr tab, with typed persistent memory, an optional gated proposal workflow, an independent audit gate for hard-to-undo tasks, evidence-based acceptance with automatic verify, a heavy-job lock, AtomCode status hooks, a desktop hc bridge for sandboxed Codex on Windows, and crash recovery. Use when the user asks to start a team, spin up workers, delegate coding tasks to parallel agents, coordinate multiple coding agents, or recover or stop a team - on Windows, macOS, or Linux. Not for the legacy `herdr` CLI.
---

# herdr-hc-team

**One lead + 2–4 role-tagged workers.** Each worker owns a file area (a *lane*), runs in its own
git worktree, branch and Herdr tab, reports in a fixed 3-line format, and is accepted only on
evidence.

New stack only: `hc` (herdr-core) + `herdr-app`. Never calls the legacy `herdr` binary and never
expects `HERDR_ENV=1`.

## When to use

- The user asks to start a team, spin up workers, split a coding job across parallel agents,
  coordinate multiple coding agents, or recover / stop a team.
- The work splits by file area and benefits from parallel workers plus independent review/audit.

Do **not** use it for a single-file edit or a quick question — just do the work.

## Requirements

- `hc` on `PATH` — required. `git` and Node.js 18+ — required.
- `herdr-app` on `PATH` with its window open — optional; without it workers run via `hc run --bg`.
- Read `hc --skill` / `herdr-app --skill` if unsure about their flags.
- **Windows sandbox (Codex)**: if `hc ls --json` fails with `cannot access its pipe` / `os error 5`,
  you are in a sandbox. If `<team root>/.bridge/status.json` is fresh, team.mjs uses the desktop
  bridge automatically — just run commands normally. If not, tell the user to run once in a normal
  desktop PowerShell: `node <skill-dir>/scripts/team.mjs bridge install --wt-root <team root>`.
- **Codex agents**: pass the native `codex.exe` (not the npm `.cmd` wrapper); team.mjs appends
  `--no-daemon` and `--add-dir <team root>` automatically.

## 60-second quick start (lead)

Commands live in `<skill-dir>/scripts/team.mjs`, run with `node` (zero npm dependencies). Run from
the skill folder, or prefix with the full path to `team.mjs`.

```powershell
node scripts/team.mjs doctor                                  # check node / git / hc / herdr-app
node scripts/team.mjs up --name MyApp --repo E:\repo --lanes api,ui:reviewer,tests:tester
node scripts/team.mjs status                                  # everyone idle?
node scripts/team.mjs assign api <task-file>                  # see templates/task-template.md
node scripts/team.mjs brief                                   # start every check-in here
node scripts/team.mjs collect                                 # one status line per lane
node scripts/team.mjs verify api                              # evidence: scope + Done when
node scripts/team.mjs accept api --note "verify ok, diff reviewed"
```

Full command list, flags and JSON fields: **[references/COMMANDS.md](references/COMMANDS.md)**.

## How a team works

```text
you ──▶ lead ──assign──▶ worker api    (worktree worktrees/<prefix>-api, branch team/<prefix>-api)
                        worker ui     (role: reviewer, read-only)
                        worker tests  (role: tester)
                          │
       lead ◀── report reports/<id>.md (RESULT / UNVERIFIED / STATUS)
       │
       └─ verify → accept (evidence gate) → merge in main checkout (only when the user allows)
```

- Lead talks to the user, plans lanes, assigns tasks, verifies, accepts and integrates.
- Workers never message each other, never merge/push, never touch the main checkout.
- Heavy commands (build, full test suite, migrations) go through `lock run` so lanes never run
  two heavy jobs at once.

## Lead loop

1. **Plan lanes by file area** so workers never touch the same files (e.g. `api,web,tests`).
   2 lanes for small work, 2–4 typical (`--max-lanes` allows up to 8 with a warning).
2. **`up`** once (`--workflow gated` if the user wants every change proposed before approval).
   Check `status`: every worker should be `idle` (a new agent may be `unknown` for a few seconds;
   `hc read <t> --lines 40` if it stays there).
3. **Write the task** from `templates/task-template.md`: one goal, a short plan, `Own:` files, a
   runnable `Done when:` command, report path. Keep it ~5 lines + detail.
4. **`assign <lane> <file>`**, then do useful work of your own. Wait with `hc wait --children all`
   when workers are your hc children (`--ui hc`), or `wait <lane> --timeout 180` one lane at a
   time in separate tool calls. In gated workflow, read `proposals/<id>.md` and run
   `approve <lane>` as soon as `brief` says `proposal ready`.
5. **Collect evidence, not claims**: `brief`, `collect`, read the report, `git -C <worktree> diff
   <base>` / `verify <lane>` (rechecks `Own` scope — committed and uncommitted — and reruns
   `Done when`).
6. **`accept <lane> --note "..."`** (default `pass`; verify runs again automatically and the
   evidence is stored) or `--issues --note "..."` / `--blocked`. On issues, `send <lane> "..."`
   the specific gaps and reuse the worker. Save a lasting lesson with
   `remember <lane|lead> "..." --type pitfall --tag <area>` or `accept <lane> --learn "..."`.
   `--force` only after checking by hand; it is recorded in the verdict.
7. **Integrate only when the user allows it.** Lead merges/cherry-picks in the main checkout,
   then deletes the merged branch with `git branch -d` (never `git clean -ffdx`).
8. **`down`** when the user says the team is done.

## Roles

| Role | Does | Writes |
|---|---|---|
| `implementer` (default) | Edits its lane, adds tests, runs the check. | Files in `Own`. |
| `reviewer` | Reviews diffs, reports findings with `file:line`. | Report only. |
| `tester` | Runs tests/builds, reports exact commands and output. | Report only (tests only if `Own` lists them). |
| `analyst` | Researches, produces a decision-ready plan or options. | Report only unless `Own` lists files. |
| `auditor` | Independent audit of a `hard-to-undo` task; report needs `AUDIT: PASS`. | Report only. |

`Decision level: hard-to-undo` (drops, deletes, rewrites, force pushes, public API/data-model or
release changes) must carry `User confirmation: <who/when>` in the task or `assign` refuses it.
`assign` then marks it audit-gated: a `pass` on the target lane is refused until an `auditor` lane
is accepted with `accept <auditor> --audit-of <task-id>` and `AUDIT: PASS` in its report.

## Evidence-based acceptance

A worker saying "done" is a claim. A **pass** requires all of:

1. Report `reports/<task-id>.md` starts with `RESULT: PASS` and `UNVERIFIED: none`, ends with
   `STATUS: done — ...`.
2. Every file changed **since the task's base commit** — commits on the lane branch, staged and
   unstaged edits, untracked files — matches the task's `Own` patterns.
3. The task's `Done when` command exits 0 in the worktree (verify reruns it; if it was wrapped in
   `lock run`, verify takes the heavy-job lock itself).

`accept <lane>` runs all three for a pass and stores the evidence (commit, baseline, commits
since baseline, changed files, scope, check exit code) in `team.verdict`. `--force` bypasses and
is recorded as `forced: true`.

Report format workers must follow:

```md
RESULT: PASS            # or FAIL / ISSUES / BLOCKED
UNVERIFIED: none        # or a list of checks not run — this blocks a pass accept

## What changed
- file: one-line description
## Verification
- command: result (real output excerpt)

STATUS: done — one line summary
```

## Worker rules (summary; the full rulebook is generated into `TEAM.md`)

- Work only inside your own worktree; never touch the main checkout or another lane.
- No sub-agents, no `git push`, no merge/rebase, no branch switching.
- Messages starting with `[from:lead]` come from the lead: do that task, then stop.
- Change only `Own` files; run `Done when`; write the report; end chat and report with one
  `STATUS: done|blocked|failed — ...` line. If blocked, say exactly what you need and stop.
- `remember <lane> "..."` for durable lessons; never store credentials or customer data.
- Never run `git clean -ffdx`; never delete worktrees or branches.

## Safety and boundaries

- One lead only. Only the lead talks to the user, assigns, merges or deletes anything.
- Never start agents without `--bg` (`hc run --bg ...`); never block on a foreground agent screen.
- Never poll or `sleep` for `hc` — use `wait <lane>`, `hc wait <t>`, or `hc wait --children all`.
- Ask the user before deleting files/terminals, force-pushing, installing system-level deps,
  merging into protected branches, or closing a Herdr space.
- If the user asks to stop, run `down` (worker terminals go; worktrees and reports stay).

## References

| File | What is inside |
|---|---|
| [`references/COMMANDS.md`](references/COMMANDS.md) | Every command, flag, exit code, JSON field, env var. |
| [`references/PROTOCOL.md`](references/PROTOCOL.md) | Normative rules: roles, decision levels, memory, gated workflow, acceptance gate, lock, recovery, teardown. |
| [`references/TROUBLESHOOTING.md`](references/TROUBLESHOOTING.md) | Startup dialogs, `unknown` status, AtomCode OSC hooks, Windows pipe denial and the desktop bridge, verify/accept failures, worktree and lock issues. |
| [`templates/task-template.md`](templates/task-template.md) | Task shape + a complete worked example. |
| [`templates/roles/`](templates/roles/) | Role prompts injected into every worker bootstrap. |
| [`templates/TEAM.md`](templates/TEAM.md) | Source of the generated team rulebook. |