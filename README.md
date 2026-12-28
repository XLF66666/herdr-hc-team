# herdr-hc-team

A native multi-agent **team skill for the new Herdr desktop app (`herdr-app`) + herdr-core (`hc`)**.
One lead orchestrator, 2–4 role-tagged workers (`implementer` / `reviewer` / `tester` / `analyst` /
`auditor`; configurable up to 8) — each in its own git worktree and its own Herdr tab — with a tiny
task protocol, typed persistent per-worker memory, optional gated workflow (proposal → approve),
verdict-based acceptance with automatic `verify`, an independent audit gate for hard-to-undo
tasks, a capability-probing `doctor`, AtomCode OSC 7501 hook installer, a heavy-job lock, a `brief`
attention summary, and one-command recovery. Inspired by
[singlebase-us/crew](https://github.com/singlebase-us/crew)'s
long-lived employees, but zero-dependency and native to `herdr-app + hc`.

Unlike most existing `herdr-team` / `herdr-orchestration` skills, it does **not** depend on the
legacy `herdr` CLI, `HERDR_ENV=1`, bash, `jq`, or Python. It runs on **Windows, macOS, and Linux**
with only Node.js 18+, git, and `hc`.

[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![CI](https://img.shields.io/badge/CI-Windows%20%2B%20Ubuntu-blue)](.github/workflows/ci.yml)

## 中文简介

专为**新版 Herdr 桌面版（herdr-app）+ herdr-core（hc）**写的多 agent 团队 skill：
1 个主控（lead）+ 2~4 个带角色的 worker（implementer / reviewer / tester / analyst / auditor，
可用 `--max-lanes` 放宽到 8），每个 worker 一个独立 git worktree、一个独立 Herdr 标签页；
5 行任务书 + 一行式 `RESULT:` / `UNVERIFIED:` / `STATUS:` 回报；主控按 git diff 和测试命令验收；
`verify` / `accept` 自动核验（改了 Own 以外的文件或 Done when 命令失败会拒绝 pass，结论记录
commit、改动文件、命令退出码）；`doctor` 探测 hc / herdr-app 版本与 JSON 能力；
可选 **gated 工作流**（先写 proposal，`approve` 后才允许改代码）；
**hard-to-undo 任务必须经过独立 auditor 角色审计**（报告 `AUDIT: PASS`）；
**长期记忆 v2**（`pref / fact / pitfall / decision` 分类、tag、TTL 过期、去重、按任务相关性注入，
`accept --learn` 由 lead 审核后写入）；`remember` / `memory` 管理，自动拒绝密钥凭据；
`brief` 一屏列出所有需处理项；**AtomCode 状态钩子一键安装** `hooks install atomcode`（Windows
OSC 7501，解决状态 unknown）；后端 I/O 收在一层适配器（当前 herdr）；自带重任务锁；
worker 掉线后 `recover` / `revive` 原地拉起；不依赖旧 `herdr` CLI / bash / jq / Python，
Windows、macOS、Linux 通用。

```powershell
git clone git@gitee.com:xie-linfeng-666/herdr-hc-team.git E:\herdr-hc-team
cd E:\herdr-hc-team
node scripts\team.mjs doctor
node scripts\team.mjs up --name MyApp --repo <你的git仓库> --lanes api,ui:reviewer,tests:tester
node scripts\team.mjs assign api <任务文件>
node scripts\team.mjs collect
node scripts\team.mjs verify api
node scripts\team.mjs accept api --note "verify ok, diff reviewed"
node scripts\team.mjs remember api "pytest -q always before reporting"
node scripts\team.mjs brief
```

安装给 agent 用：`npx skills add E:\herdr-hc-team --skill herdr-hc-team -g`（或把该目录放进
skillshare 源目录后 `skillshare sync`）。

## Install

```bash
git clone git@gitee.com:xie-linfeng-666/herdr-hc-team.git
cd herdr-hc-team

# install as a skill into your agents (skills.sh CLI)
npx skills add . --skill herdr-hc-team -g -y

# or: copy/junction this folder into your skillshare source and run skillshare sync
# Windows example (junction, single source of truth):
#   mklink /J "%APPDATA%\skillshare\skills\herdr-hc-team" "E:\herdr-hc-team"
#   skillshare sync --no-tui
```

Verified with `npx skills add . --list` → finds exactly one skill: `herdr-hc-team`.

Requirements: `hc` (herdr-core) on PATH, `git`, Node.js 18+. `herdr-app` on PATH is optional but
recommended so every worker gets a visible tab in a dedicated space.

## Why another team skill?

| | Legacy team skills | **herdr-hc-team** |
|---|---|---|
| Runtime | old `herdr` CLI, `HERDR_ENV=1` | new `herdr-app` + `hc` |
| Scripts | bash + jq + python | single Node.js file, zero deps |
| OS | mostly macOS/Linux | Windows / macOS / Linux |
| Worker isolation | varies | git worktree + branch per lane, always |
| Acceptance | trust the worker's "done" | live hc state + git diff + check command + report |
| Recovery | partial / manual | `recover` reattaches dead workers to the same worktree |
| Context cost | lead often re-reads transcripts | 1-line status per report, report files stay on disk |
| Agents | Claude-centric | any interactive CLI agent (`claude`, `atomcode`, `codex`, ...) |

## Quick start

```bash
# 1. check your machine
node scripts/team.mjs doctor

# 2. start a team (creates <repo>-team/, worktrees, TEAM.md, and a Herdr space "<Name> team")
node scripts/team.mjs up --name Lab --repo E:\lab-platform --lanes api,ui,tests

# 3. see everyone
node scripts/team.mjs status

# 4. give lane "api" a task (or pipe it: assign api -)
node scripts/team.mjs assign api tasks/my-first-task.md

# 5. collect reports (one STATUS line per lane; --full for the whole report)
node scripts/team.mjs collect

# 6. when the user says the team is done
node scripts/team.mjs down --tabs --space
```

For the lead agent, just say: *"use the herdr-hc-team skill to start a team on E:\proj with lanes
api,tests and give api this task: ..."*

## What `up` creates

```
<repo>-team/
  TEAM.md                     team rulebook (generated; workers read this first)
  TEAM.user.md                local rules preserved from hand-edited TEAM.md (optional, also read)
  team.json                   lanes, branches, worktrees, terminal ids, Herdr space
  tasks/QUEUE.md              the lead's queue
  tasks/task-template.md      5-line task template
  tasks/<task-id>.md          each assigned task, archived
  reports/<task-id>.md        each worker's report (RESULT + UNVERIFIED + STATUS lines)
  proposals/<task-id>.md      gated workflow proposals (written before any code edit)
  memory/lead.md              lead's long-term memory
  memory/<lane>.md            each worker's long-term memory (relevant entries injected on launch/recover)
  lock.json                   heavy-job lock (one build/test at a time)
  worktrees/<prefix>-<lane>/  git worktree on branch team/<prefix>-<lane>
```

Everything lives outside the repo, so the main checkout never gets dirty. Each worker's changes
stay on its own branch until the lead (with the user's approval) integrates them.

## Task protocol in 5 lines

```
[from:lead] TASK <id>
Goal:     one sentence
Plan:     short bullets (your approach, not micro-steps)
Own:      files/dirs you own + branch
Done when: exact command (e.g. node scripts/team.mjs lock run --owner api -- pytest -q)
Report:   <repo>-team/reports/<id>.md  — include RESULT: PASS|FAIL + UNVERIFIED: none|..., end with STATUS: done|blocked|failed
```

Role templates (`templates/roles/*.md`) are included in every bootstrap: reviewers only review
(read-only lanes recommended), testers run the suite, implementers edit code, analysts research.
Tasks marked `Decision level: hard-to-undo` must also carry `User confirmation: <who/when>` or
`assign` refuses them. `Own` and `Done when` are parsed and stored at assign time: `verify <lane>`
checks `git status` for changes outside `Own` (files, dirs, or globs like `tests/**`) and reruns
the `Done when` command (stripping a leading `lock run --owner X --`). `accept <lane>` runs verify
automatically for a pass and records the evidence in `team.verdict`; pass still requires a report
with `STATUS: done` and `UNVERIFIED: none`. `--force` bypasses and is recorded as forced.

- Lead assigns and verifies; workers report and stop. **Workers never message each other**
  unless the user's task explicitly makes two lanes collaborate through files.
- "Done" only counts after the lead checks `git diff` + runs/reads the check command.
- Blocked workers say exactly what they need and stop — the lead answers with `send`.

## Commands

| Command | Description |
|---|---|
| `doctor [repo]` | Check node, git, hc, herdr-app and repo; probe hc version, `hc ls --json` shape and wait/send/label support, herdr-app version, with actionable hints. |
| `up` | Create worktrees + files, launch workers in tabs (or `hc run` fallback). Idempotent. |
| `status [--json]` | Live per-lane table with hc status, lock owner, last task/report. |
| `assign <lane> <file\|->` | Archive task and send `[from:lead] TASK ...`; refuses busy workers. |
| `send <lane> <msg>` | Guarded follow-up message. |
| `collect [lane...]` | Per-lane live state + latest report `STATUS:`/`RESULT:`/`UNVERIFIED:` lines (`--full`, `--json`). |
| `brief [--json]` | Attention-first summary: offline/blocked/error/unknown, proposals ready for `approve`, reports awaiting accept, `issues` verdicts, lock. |
| `verify <lane> [--json] [--timeout S]` | Recheck worktree: changed files vs `Own`, rerun `Done when`; exit 1 on failure. |
| `accept <lane> [--issues\|--blocked] [--note "..."] [--learn "lesson"] [--audit-of <task>] [--timeout S]` | Record verdict on `team.verdict` label; pass requires a clean report and verify OK (plus `AUDIT: PASS` and `--audit-of` for auditor lanes, and an existing pass audit for hard-to-undo tasks), and stores evidence. |
| `approve <lane> [--note "..."]` | Gated workflow: approve `proposals/<task-id>.md`, archive its report as `<id>-proposal.md`, send `[from:lead] APPROVED <task-id>`. |
| `remember <lane\|lead> "..." [--type pref\|fact\|pitfall\|decision] [--tag t] [--ttl-days N]` | Save a typed lesson to `memory/<owner>.md` (refuses secrets, dedupes, capped). |
| `memory show\|list\|forget\|prune` | Inspect, retire, or prune expired long-term memory entries. |
| `hooks install\|status atomcode [--data-dir D]` | Windows: compile `herdr-osc7501.exe` and merge 5 OSC 7501 hooks into AtomCode's `hooks.json` (preserves other hooks, backs up); `status` checks them. |
| `stats [--json]` | Per-lane activity summary: tasks, reports, verdict, active memory, audits, workflow, max lanes. |
| `wait <lane>` | Wait on one worker through `hc wait` (no sleep/poll). Use `hc wait --children all` for hc-run children under the lead. |
| `lock ...` | Shared heavy-job lock: `status`, `acquire`, `release`, `break`, `run`. |
| `recover` (alias `revive`) | Relaunch dead workers in the same worktree and space; refreshes `TEAM.md`. |
| `down` | Kill worker terminals (`--tabs` closes their tabs, `--space` closes the team space). |

Useful options: `--wt-root`, `--base`, `--prefix`, `--agent`, `--ui app|hc|auto`, `--workflow light|gated`,
`--max-lanes N` (1..8, default 4; more than 4 prints a warning), `--no-launch`, `--dry-run`, `--relaunch`,
`--force-protocol`. Lane syntax `--lanes api,ui:reviewer,tests:tester` (default role `implementer`,
roles `implementer`, `reviewer`, `tester`, `analyst`, `auditor`). Run `node scripts/team.mjs <cmd> --help`.

### Gated workflow and auditor

- `up --workflow gated`: every `assign` sends a proposal-only prompt. The worker writes
  `proposals/<task-id>.md` (approach, files, verification, risks) and reports `STATUS: done —
  proposal ready`; `approve <lane>` checks the proposal exists, keeps the old report as
  `<task-id>-proposal.md`, and sends `APPROVED` so the worker implements the archived task.
- `auditor` lanes are read-only: `verify` rejects any worktree change when the task has no `Own`.
  A `Decision level: hard-to-undo` task is audit-gated: the auditor lane's report must contain
  `AUDIT: PASS`, the lead runs `accept <auditor> --audit-of <task-id>`, and only then can the
  target lane be accepted as pass. `--force` bypasses and is recorded as forced.

### Memory v2

- Entries look like `- [2026-12-29] [pitfall] text #tag @expires=2027-01-28`; types are
  `pref` (偏好), `fact` (事实), `pitfall` (踩坑), `decision` (决策). Old untyped entries are read
  as `fact`. Duplicates (punctuation-insensitive) are refused; credentials are refused.
- On launch/`recover`, only non-expired entries are considered; when there are more than 12,
  entries matching the current task's tags/words plus `pref`/`decision` entries are injected.
  `memory prune` drops expired entries; `accept --learn "..." [--learn-type ...] [--learn-tag ...]`
  saves a lesson after a pass (duplicates are skipped).

### AtomCode status hooks (Windows)

`node scripts/team.mjs hooks install atomcode` writes `herdr-osc7501.cs/.exe` into the AtomCode data
dir (`--data-dir`, else `ATOMCODE_HOME`, else detected), merges 5 OSC 7501 hooks into `hooks.json`
(backing up the old file), and leaves other hooks untouched. Start a fresh AtomCode session after
installing. `status` shows `unknown` when an agent has no OSC 7501 reporting; check the screen with
`hc read <terminal> --lines 40` — `status`/`brief` print this hint automatically.

### Backend adapter

All terminal I/O (`list`, `launch`, `send`, `label`, `wait`, `kill`) goes through one backend
object in `scripts/team.mjs` (currently `herdr`; `HC_TEAM_BACKEND` accepts only `herdr` today), so a
future backend (e.g. tmux) only has to implement those six methods.

Note: `TEAM.md` is regenerated on every `up` / `recover`. If you hand-edit it, the next run saves
your version as `TEAM.user.md` (and workers are told to read both), so local rules are not lost.
Lasting rules can also go into `templates/TEAM.md` or the lead's memory (`remember lead "..."`).
Cleanup after integration uses `git branch -d`, never `git clean -ffdx`.

## How it uses hc and herdr-app

- Launch: `herdr-app do space.new` / `tab.new` with `--argv` and `--task` puts each worker in a
  named tab inside its own space, in its worktree folder, and sends the bootstrap prompt.
  If no window is available (`--ui hc`), it uses `hc run --bg --name <prefix>-<lane> --cwd <worktree>`
  then `hc send` for the bootstrap.
- Status: `hc ls --json` (live state, agent status from OSC 7501).
- Messages: `hc send`, guarded by status checks in the script.
- Waiting: `hc wait <terminal>` or `hc wait --children all`.
- Cleanup: `hc kill`, optionally `herdr-app do tab.close` / `space.close --confirmed true`.

It reads `hc --skill` and `herdr-app --skill` manuals instead of guessing flags.

## Credits & prior art

This skill takes the good parts of earlier community work and rewrites the mechanics for
`herdr-app` + `hc` (no legacy `herdr` CLI, no bash/jq/Python):

- `markvdd/skills@herdr-team` — first team skill for the new Herdr Windows app + hc: worktree per
  lane, 2x2 workers, fixed sessions for recovery, heavy-job lock, generated TEAM.md.
- `arkezar/skills@herdr-team` — role separation (lead/analyst/auditor), proposal-before-action,
  SDLC gates, team files kept in a dedicated folder.
- `shunk031/skills@shunk031-herdr-orchestrate-workers` — evidence over reports, guarded messaging,
  independent review, lifecycle cleanup.
- `pedronauck/skills@herdr-orchestration` — controller/worker split, one named tab per worker.
- `dailybothq/herdr-peers@herdr-peers` — explicit lead ownership and message discipline.
- Agent-kit "herdr-team" (dev.to article _How I Manage 13 AI Coding Agents Across 10 Projects_) —
  5-line task briefs, `[from:lead]` messages, one-line `STATUS:` reports, cross-model review.
- [`singlebase-us/crew`](https://github.com/singlebase-us/crew) — long-lived employee roles,
  persistent per-employee memory (size-capped, credential-refusing), verdicts, brief summary,
  `RESULT:` / `UNVERIFIED:` report headers and decision levels ("hard-to-undo needs user
  confirmation"). Re-implemented in zero-dependency Node for `herdr-app + hc`.

## Compatibility

- **herdr-core**: current `hc` (manual says: not the older `herdr`). Requires the agent command to
  be interactive and accept an initial prompt argument (`claude`, `codex`, `atomcode`, ...).
- **herdr-app**: current desktop app with `do space.new` / `tab.new` / `tab.close` / `space.close`.
- **Agents**: Claude Code, AtomCode, Codex, Gemini CLI, or any interactive command. No one-shot
  print modes. AtomCode on Windows reports status via OSC 7501 hooks (see troubleshooting).

## Development

```bash
npm test          # unit + integration tests (temp git repo, no real agents launched)
node scripts/team.mjs up --help
```

CI runs on Windows and Ubuntu with Node 22. Contributions welcome — keep zero dependencies.

## License

MIT