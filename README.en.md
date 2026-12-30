<div align="center">

# herdr-hc-team

**A multi-agent team skill for the new Herdr desktop app (`herdr-app`) + herdr-core (`hc`)**

One lead + 2–4 role-tagged workers, each in its own git worktree, branch and Herdr tab.
5-line tasks, 3-line reports, and **acceptance by evidence — not by "done"**.

[![version](https://img.shields.io/badge/version-0.7.0-blue)](CHANGELOG.md)
[![node](https://img.shields.io/badge/node-%E2%89%A518-3C873A)](package.json)
[![tests](https://img.shields.io/badge/tests-23%20passing-brightgreen)](test/team.test.mjs)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[GitHub](https://github.com/XLF66666/herdr-hc-team) · [Gitee](https://gitee.com/xie-linfeng-666/herdr-hc-team)

[中文](README.md) · **English**

</div>

---

## What it is

- **You talk to the lead only.** The lead splits the work into file-area *lanes* and hands each
  lane to one dedicated worker.
- **Every worker has its own ground**: a git worktree, a branch `team/<prefix>-<lane>`, a Herdr
  tab, a role, and typed long-term memory.
- **Every result passes an evidence gate**: changed-file scope, check exit code, report format.
  The verdict and its evidence are stored in `team.json`.

New stack only: `hc` (herdr-core) + `herdr-app`. No legacy `herdr` CLI, no `HERDR_ENV=1`, no
bash / jq / Python. One Node script runs on Windows, macOS and Linux.

## Why it exists

| Common failure | How this skill handles it |
|---|---|
| Parallel agents edit the same file and collide | One worktree + branch + exclusive `Own` file list per lane; out-of-scope edits are rejected |
| "Done" without running tests, or a `git commit` hiding unrelated files | `verify` diffs everything since the task base — **committed + uncommitted + untracked** — and reruns `Done when` itself |
| Destructive changes (drop table, delete endpoint) slip through | `hard-to-undo` tasks need the user's confirmation quote and an independent `auditor` report with `AUDIT: PASS` |
| Every session forgets the last pitfalls | Typed per-worker memory (`pref` / `fact` / `pitfall` / `decision`), injected by task relevance on launch |
| Transcripts bloat the lead's context | Tasks and reports are files on disk; `collect` prints one status line per lane |

## How it works

```text
you
 │ chat
 ▼
lead ── assign ──▶ worker: api     worktree + branch team/demo-api
 │                 worker: ui      (reviewer, read-only)
 │                 worker: tests   (tester)
 │                      │
 │ ◀── reports/<id>.md ─┘   first lines RESULT / UNVERIFIED, last line STATUS
 │
 ▼ verify → accept (evidence gate)
 ├─ changed files ⊆ Own (committed or not)
 ├─ Done when command exits 0
 └─ RESULT: PASS · UNVERIFIED: none · STATUS: done
 │
 ▼ lead merges into the main checkout only when the user allows it
```

**Lead loop**: plan lanes → `up` → write task → `assign` → wait → `brief` / `collect` →
`verify` → `accept` → merge (with permission) → `down`.

## Quick start

### Requirements

- Node.js ≥ 18, git, and `hc` (herdr-core) on `PATH`
- `herdr-app` optional — with its window open every worker gets a visible tab; without it workers
  launch via `hc run --bg`

### Install as a skill

```bash
npx skills add E:\herdr-hc-team --skill herdr-hc-team -g -y

# or manage it through skillshare (Windows junction example):
mklink /J "%APPDATA%\skillshare\skills\herdr-hc-team" "E:\herdr-hc-team"
skillshare sync --no-tui
```

### First run (5 commands)

```powershell
cd E:\herdr-hc-team

node scripts\team.mjs doctor                # check node / git / hc / herdr-app
node scripts\team.mjs up --name Demo --repo E:\my-repo --lanes api,ui:reviewer,tests:tester
node scripts\team.mjs status                # idle / working / blocked / offline per lane
node scripts\team.mjs assign api tasks\my-first-task.md
node scripts\team.mjs brief                 # start every check-in here
```

Then `collect` → `verify api` → `accept api --note "verify ok, diff reviewed"`.
Finish with `down --tabs --space`.

> Or tell your agent: *"Use the herdr-hc-team skill to start a team on `E:\proj` with lanes
> `api,tests` and give `api` this task: ..."* — the lead follows `SKILL.md`.

## Roles

| Role | Good for | Writes |
|---|---|---|
| `implementer` (default) | Editing code, adding tests, running checks | Files in `Own` only |
| `reviewer` | Reviewing diffs, findings with `file:line` | Report only |
| `tester` | Running tests/builds with real commands and output | Report only (tests only if `Own` lists them) |
| `analyst` | Research, options, decision-ready plans | Report only unless `Own` lists files |
| `auditor` | Independent audit of a `hard-to-undo` task; report includes `AUDIT: PASS` | Report only |

## Three workflow modes

```text
light (default)  assign ──────────────────────────────▶ implement ─▶ report ─▶ verify ─▶ accept

gated            assign ─▶ proposal ─▶ approve ───────▶ implement ─▶ report ─▶ verify ─▶ accept

hard-to-undo     assign (needs User confirmation:) ─▶ implement ─▶ auditor AUDIT: PASS ─▶ accept
```

- **light** — assign and implement directly.
- **gated** — `up --workflow gated`: each task starts with `proposals/<id>.md`; the lead runs
  `approve <lane>` before any code is touched.
- **hard-to-undo** — drops, deletes, migrations, public APIs/dependencies, releases. The task
  must carry `Decision level: hard-to-undo` and `User confirmation: <quote + when>` or `assign`
  refuses it; acceptance is blocked until an `auditor` lane passes.

## What counts as "done"

| Gate | What is checked | When it fails |
|---|---|---|
| Report | `STATUS: done` and `UNVERIFIED: none` (or `无`) | `accept` refuses the pass |
| Scope | All changes since the task base — **committed + working tree + untracked** — ⊆ `Own` | `verify` fails and lists the out-of-scope files |
| Check | `Done when` rerun in the worktree, exit 0; takes the heavy-job lock when the task used `lock run` | `verify` fails with exit code and output tail |
| Audit | hard-to-undo: `AUDIT: PASS` in the auditor report + `accept --audit-of` recorded | Target lane cannot be accepted as pass |

Worker report format:

```md
RESULT: PASS
UNVERIFIED: none

## What changed
- app/main.py: add X-Request-Id middleware

## Verification
- pytest -q: 14 passed in 2.31s

STATUS: done — header middleware + tests added
```

Each `accept` stores the evidence — commit, baseline, commits since baseline, changed files,
scope result, check exit code, output tail — in the verdict in `team.json`.

## Command cheat sheet

| Group | Commands | Purpose |
|---|---|---|
| Check | `doctor [repo] [--wt-root D]` | Environment + hc capability probe + bridge status |
| Start | `up --name N --repo R --lanes a,b:tester` | Worktrees, team files, launch workers (idempotent) |
| Observe | `status [--json]` · `brief [--json]` · `collect` · `stats` | Status table / attention summary / report digest / stats |
| Dispatch | `assign <lane> <file\|->` · `approve <lane>` · `send <lane> "..."` · `wait <lane\|all>` | Assign, approve, follow up, wait |
| Accept | `verify <lane>` · `accept <lane> [--issues\|--blocked] [--learn "..."] [--audit-of <id>]` | Evidence check → record verdict |
| Memory | `remember <owner> "..."` · `memory show\|list\|forget\|prune` | Typed long-term memory |
| Maintain | `lock status\|acquire\|release\|break\|run` · `recover` (`revive`) · `down [--tabs --space]` | Heavy-job lock, crash recovery, teardown |
| Platform | `hooks install\|status atomcode` · `bridge install\|status\|stop\|uninstall` | Windows AtomCode status hooks; desktop hc relay for sandboxed Codex |

Full flags, exit codes, JSON fields and env vars: **[references/COMMANDS.md](references/COMMANDS.md)**.

## What `up` creates

```text
<repo>-team/                      sibling of the repo; the main checkout stays clean
├── TEAM.md                       generated rulebook (workers read this first)
├── TEAM.user.md                  preserved local edits of TEAM.md (also read)
├── team.json                     lanes, branches, worktrees, terminals, verdicts, audits
├── tasks/QUEUE.md                lead's queue
├── tasks/task-template.md        copy of the task template
├── tasks/<task-id>.md            archived tasks
├── reports/<task-id>.md          worker reports (RESULT / UNVERIFIED / STATUS)
├── proposals/<task-id>.md        gated workflow proposals
├── memory/lead.md · <lane>.md    long-term memory
├── lock.json                     heavy-job lock (on demand)
├── .bridge/                      desktop bridge queue (req/ res/ status.json bridge.log, on demand)
└── worktrees/<prefix>-<lane>/    one git worktree per lane
```

## Memory

- One entry per line: `- [2026-12-29] [pitfall] Run pytest before reporting #tests @expires=2027-01-28`
- Types: `pref`, `fact`, `pitfall`, `decision`
- Caps: 25 entries / 4000 chars per owner; credential-like text refused; punctuation-insensitive dedupe
- Injection on launch/`recover`: expired entries skipped; above 12 active entries, ranked by task
  words/tags (`pref` +2, `decision` +1)
- `accept <lane> --learn "lesson"` is pass-only; refused with `--issues` / `--blocked`

## Heavy-job lock

```powershell
node scripts\team.mjs lock run --owner api -- pytest -q
```

One team-wide lock for builds, installs, full test suites and migrations. `lock run` acquires,
runs, always releases and preserves the exit code; a busy lock fails fast with the holder.
`verify` takes the same lock when a task's `Done when` was wrapped in `lock run`.

## Agents and platforms

- Any interactive CLI agent that accepts an initial prompt: `claude` (default), `codex`,
  `atomcode`, ... passed via `--agent "codex --model gpt-5"`.
- **Windows entrypoints**: globally installed `claude` / `codex` are usually npm `.cmd` wrappers;
  `hc run` rejects them when the initial prompt spans lines (`is a batch file: it can't take an
  argument with a line break`). Pass the native `.exe` (or `node <pkg>/bin/<tool>.js`) instead.
  For Codex, team.mjs now appends `--no-daemon` and `--add-dir <team root>` automatically (so
  workers can read/write `TEAM.md` and `reports/` outside their worktree), and refuses `.cmd` /
  `.bat` agents up front.
- **Windows sandbox (Codex)**: inside Codex's Windows sandbox account (`CodexSandboxOffline`) `hc`
  is denied access to the herdr-core named pipe (`os error 5`), although it can write the project's
  team directory. Use the **desktop bridge** below.
- Windows, macOS, Linux — needs only Node 18+, git and `hc`.
- AtomCode on Windows: `node scripts\team.mjs hooks install atomcode` installs OSC 7501 status
  hooks (fixes `unknown` status).

## Windows Codex sandbox: the desktop bridge

Inside Codex's Windows sandbox, `hc` is refused by the OS (the pipe only grants `SYSTEM` and the
desktop user). Previously you had to run team.mjs by hand in a desktop PowerShell; now **install
the bridge once from the desktop** and Codex can run the whole loop by itself:

```powershell
# once, in a normal desktop PowerShell (not inside Codex): adds a logon autostart shortcut and starts it
node scripts\team.mjs bridge install --wt-root E:\my-repo-team

node scripts\team.mjs bridge status        # running? pid / heartbeat / pending requests
node scripts\team.mjs bridge stop          # stop now
node scripts\team.mjs bridge uninstall     # remove autostart and stop
```

How it works:

- The bridge runs as the desktop user, polls `<team root>/.bridge/req/*.json`, executes `hc`, writes
  `res/*.json`, and refreshes a heartbeat in `status.json` every 1.5s. That directory lives inside
  the project workspace, which the sandbox account can read and write.
- **No change to Codex commands**: `hc()` in team.mjs tries a direct call first; when it fails with
  `cannot access its pipe` and the bridge is alive, later calls transparently go through the bridge.
  If the bridge dies, calls fail fast with a restart hint and the direct path is re-probed.
- **Least privilege**: the bridge only runs terminal-command subcommands (`ls, get, run, send, wait,
  read, keys, interrupt, label, kill, rm, put, --version, --help`) and refuses `exec / server / file /
  machine / update` and anything else.
- **Trust boundary**: while the bridge runs, any process that can write `<team root>/.bridge` can
  drive `hc` terminals as the desktop user. Enable it only for workspaces you trust; `bridge stop`
  when idle. Set `HC_TEAM_BRIDGE=0` to ignore the bridge, or `HC_TEAM_BRIDGE_DIR` to use a custom
  queue directory.
- **The queue must be writable by the sandbox**: keep the team root inside a directory the Codex
  workspace can write (usually inside the project folder, e.g. `E:\proj\proj-hc-team`), or launch
  Codex with `--add-dir <team root>`; otherwise Codex cannot even write request files.
- `team.mjs doctor --wt-root <team root>` reports whether the bridge is running.

## How it differs from other team skills

| | Older team skills | **herdr-hc-team** |
|---|---|---|
| Runtime | legacy `herdr` CLI + `HERDR_ENV=1` | new `herdr-app` + `hc` |
| Dependencies | bash + jq + python | one Node script, zero deps |
| OS | mostly macOS / Linux | Windows / macOS / Linux |
| Isolation | varies | worktree + branch per lane, always |
| Acceptance | trust the worker's "done" | live hc state + baseline diff + check exit code + report format |
| Recovery | manual | `recover` relaunches in the same worktree, session dir and space |

## Documentation map

| Document | For | Content |
|---|---|---|
| [`README.md`](README.md) / [`README.en.md`](README.en.md) | Humans | Overview, quick start, usage |
| [`SKILL.md`](SKILL.md) | Agents (loaded on trigger) | Lead manual, ~160 lines |
| [`references/COMMANDS.md`](references/COMMANDS.md) | Humans / Agents | Every command, flag, exit code, JSON field |
| [`references/PROTOCOL.md`](references/PROTOCOL.md) | Maintainers / Agents | Normative rules: roles, decision levels, reports, acceptance gate, lock, recovery |
| [`references/TROUBLESHOOTING.md`](references/TROUBLESHOOTING.md) | Humans / Agents | Error-by-error fixes: startup, `unknown` status, verify/accept refusals, lock, worktrees |
| [`templates/task-template.md`](templates/task-template.md) | Lead | Task shape + worked example |
| [`templates/roles/`](templates/roles/) | Workers | Role prompts |
| [`CHANGELOG.md`](CHANGELOG.md) | Humans | Release history |

## Development

```powershell
npm test        # 23 tests: unit + integration + fake-hc end-to-end (incl. bridge fallback); no real agents launched
```

Tests point `HC_BIN` / `HERDR_APP_BIN` at Node fake backends, so the full lifecycle runs without a
real hc. CI covers Windows and Ubuntu (Node 22). Contributions welcome — keep zero dependencies.

## Credits

Built on the good ideas of earlier community herdr team skills, rewritten for `herdr-app` + `hc`:

- `markvdd/skills@herdr-team` — worktree per lane, fixed-session recovery, heavy-job lock, generated TEAM.md
- `arkezar/skills@herdr-team` — role separation (lead / analyst / auditor), proposal before action, SDLC gates
- `shunk031/skills@shunk031-herdr-orchestrate-workers` — evidence over reports, guarded messaging, independent review
- `pedronauck/skills@herdr-orchestration` — controller / worker split, one named tab per worker
- `dailybothq/herdr-peers@herdr-peers` — explicit lead ownership and message discipline
- [`singlebase-us/crew`](https://github.com/singlebase-us/crew) — long-lived roles, typed persistent memory, verdicts, `brief`, `RESULT:` / `UNVERIFIED:` headers, decision levels

## License

[MIT](LICENSE)