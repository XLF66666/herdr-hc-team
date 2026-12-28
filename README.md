# herdr-hc-team

A native multi-agent **team skill for the new Herdr desktop app (`herdr-app`) + herdr-core (`hc`)**.
One lead orchestrator, 2–4 role-tagged workers (`implementer` / `reviewer` / `tester` / `analyst`) —
each in its own git worktree and its own Herdr tab — with a tiny task protocol, persistent
per-worker memory, verdict-based acceptance with automatic `verify` (Own scope + rerun `Done when`),
a heavy-job lock, a `brief` attention summary, a capability-probing `doctor`, safe `TEAM.md`
handling (`TEAM.user.md`), and one-command recovery. Inspired by
[singlebase-us/crew](https://github.com/singlebase-us/crew)'s
long-lived employees, but zero-dependency and native to `herdr-app + hc`.

Unlike most existing `herdr-team` / `herdr-orchestration` skills, it does **not** depend on the
legacy `herdr` CLI, `HERDR_ENV=1`, bash, `jq`, or Python. It runs on **Windows, macOS, and Linux**
with only Node.js 18+, git, and `hc`.

[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![CI](https://img.shields.io/badge/CI-Windows%20%2B%20Ubuntu-blue)](.github/workflows/ci.yml)

## 中文简介

专为**新版 Herdr 桌面版（herdr-app）+ herdr-core（hc）**写的多 agent 团队 skill：
1 个主控（lead）+ 2~4 个带角色的 worker（implementer / reviewer / tester / analyst），
每个 worker 一个独立 git worktree、一个独立 Herdr 标签页；
5 行任务书 + 一行式 `RESULT:` / `UNVERIFIED:` / `STATUS:` 回报；主控按 git diff 和测试命令验收，
并用 `verify` / `accept` 自动核验（改了 Own 以外的文件或 Done when 命令失败会拒绝 pass，
结论里记录 commit、改动文件、命令退出码）；`doctor` 探测 hc / herdr-app 版本与 JSON 能力；
支持**长期员工记忆**（`remember` / `memory`，启动时自动注入，自动拒绝密钥凭据）；
`brief` 一屏列出所有需处理项；自带重任务锁；worker 掉线后 `recover` / `revive` 原地拉起；
不依赖旧 `herdr` CLI / bash / jq / Python，Windows、macOS、Linux 通用。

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
  memory/lead.md              lead's long-term lessons
  memory/<lane>.md            each worker's long-term memory (injected on launch/recover)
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
| `brief [--json]` | Attention-first summary: blocked/error/offline, reports awaiting accept, `issues` verdicts, lock. |
| `verify <lane> [--json] [--timeout S]` | Recheck worktree: changed files vs `Own`, rerun `Done when`; exit 1 on failure. |
| `accept <lane> [--issues\|--blocked] [--note "..."] [--timeout S]` | Record verdict on `team.verdict` label; pass requires a clean report **and** verify OK, and stores evidence. |
| `remember <lane\|lead> "..."` | Save a long-term lesson to `memory/<owner>.md` (refuses secrets, capped). |
| `memory show\|list\|forget ...` | Inspect or retire long-term memory entries. |
| `wait <lane>` | Wait on one worker through `hc wait` (no sleep/poll). Use `hc wait --children all` for hc-run children under the lead. |
| `lock ...` | Shared heavy-job lock: `status`, `acquire`, `release`, `break`, `run`. |
| `recover` (alias `revive`) | Relaunch dead workers in the same worktree and space; refreshes `TEAM.md`. |
| `down` | Kill worker terminals (`--tabs` closes their tabs, `--space` closes the team space). |

Useful options: `--wt-root`, `--base`, `--prefix`, `--agent`, `--ui app|hc|auto`,
`--no-launch`, `--dry-run`, `--relaunch`, `--force-protocol`. Lane syntax `--lanes api,ui:reviewer,tests:tester`
(default role `implementer`). Run `node scripts/team.mjs <cmd> --help`.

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