<div align="center">

# herdr-hc-team

**给新版 Herdr（`herdr-app` + `hc`）用的多 Agent 团队 Skill**

一个主控（lead）+ 2–4 个带角色的 worker，各自独立 worktree / 分支 / 标签页。
任务 5 行，回报 3 行，**验收看证据，不听“做完了”**。

[![version](https://img.shields.io/badge/version-0.7.0-blue)](CHANGELOG.md)
[![node](https://img.shields.io/badge/node-%E2%89%A518-3C873A)](package.json)
[![tests](https://img.shields.io/badge/tests-23%20passing-brightgreen)](test/team.test.mjs)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[GitHub](https://github.com/XLF66666/herdr-hc-team) · [Gitee](https://gitee.com/xie-linfeng-666/herdr-hc-team)

**中文** · [English](README.en.md)

</div>

---

## 这是什么

- **你只和 lead 对话。** lead 把工作按文件区域拆成几条 *lane*，每条 lane 交给一个专属 worker。
- **每个 worker 有自己的地盘**：独立的 git worktree、分支 `team/<prefix>-<lane>`、Herdr 标签页、角色和长期记忆。
- **成果必须过证据门禁**：改动范围、命令退出码、报告格式，缺一项就不算通过；结论会连同证据一起存入 `team.json`。

只支持新栈：`herdr-core`（`hc`）+ `herdr-app`。不调用旧 `herdr` CLI，不需要 `HERDR_ENV=1`、bash、jq 或 Python；
Windows、macOS、Linux 一套脚本跑到底。

## 它解决什么问题

| 常见翻车现场 | 这个 skill 的做法 |
|---|---|
| 几个 Agent 同时改同一个文件，冲突收场 | 一条 lane 一个 worktree + 分支 + 独占文件清单（`Own`），跨 lane 改动直接被拒 |
| Agent 说“做完了”，其实测试没跑；或者 `git commit` 后偷偷夹带无关文件 | `verify` 按任务基线比对**已提交 + 未提交**的全部改动，并亲自重跑 `Done when` 命令 |
| 改数据库、删接口这种操作被随手执行 | `hard-to-undo` 任务必须带用户确认原话，还要独立 `auditor` 出具 `AUDIT: PASS` 才能验收 |
| 每次都要重新交代一遍踩过的坑 | 每个 worker 有类型化长期记忆（偏好 / 事实 / 踩坑 / 决策），启动时按当前任务相关性注入 |
| 主控上下文被聊天记录撑爆 | 任务和报告都落盘成文件，`collect` 一行显示一个 lane 的状态 |

## 工作流一张图

```text
你（用户）
   │ 聊天
   ▼
Lead（主控 agent）── assign ──▶ worker: api     worktree + 分支 team/demo-api
   │                          worker: ui      （reviewer，只读）
   │                          worker: tests   （tester）
   │                                │
   │ ◀──── 报告 reports/<id>.md ────┘   首两行 RESULT / UNVERIFIED，末行 STATUS
   │
   ▼ verify → accept（证据门禁）
   ├─ 变更文件 ⊆ Own（含已提交的）
   ├─ Done when 命令 exit 0
   └─ RESULT: PASS · UNVERIFIED: none · STATUS: done
   │
   ▼ 用户同意后由 lead 合并回主仓库
```

**lead 的标准循环**：规划 lane → `up` 启动 → 写任务 `assign` → 等回报 → `brief` / `collect` → `verify` → `accept` → （用户允许时）合并 → 用完 `down`。

## 快速开始

### 1. 环境要求

- Node.js ≥ 18、git、`hc`（herdr-core，已在 PATH）
- `herdr-app` 可选：窗口开着时每个 worker 一个可见标签页；没有窗口时自动退回 `hc run --bg`

### 2. 安装为 Skill

```powershell
# 方式 A：skills.sh CLI
npx skills add E:\herdr-hc-team --skill herdr-hc-team -g -y

# 方式 B：用 skillshare 统一管理（Windows 示例，目录联接）
mklink /J "%APPDATA%\skillshare\skills\herdr-hc-team" "E:\herdr-hc-team"
skillshare sync --no-tui
```

### 3. 第一次跑（5 条命令）

```powershell
cd E:\herdr-hc-team

node scripts\team.mjs doctor
# 检查 node / git / hc / herdr-app 和仓库，逐行 ok 或给出修复提示

node scripts\team.mjs up --name Demo --repo E:\my-repo --lanes api,ui:reviewer,tests:tester
# 创建 E:\my-repo-team\、三个 worktree，并在 Herdr 里开 "Demo team" 空间

node scripts\team.mjs status
# 看每个 lane 的实时状态：idle / working / blocked / offline

node scripts\team.mjs assign api tasks\my-first-task.md
# 把任务发给 api（任务写法见 templates/task-template.md）

node scripts\team.mjs brief
# 一屏列出需要你处理的事：谁卡住了、谁交报告了、谁等你 approve/accept
```

之后：`collect` 看回报 → `verify api` → `accept api --note "verify ok, diff reviewed"`。
用完 `node scripts\team.mjs down --tabs --space`。

> **也可以直接对 Agent 说**：“用 herdr-hc-team 在 `E:\proj` 开一个团队，lane 用 `api,tests`，把 `<任务>` 交给 `api`。”
> 剩下的 lead 会按 `SKILL.md` 里的循环自己走。

## 角色

| 角色 | 适合做什么 | 写权限 |
|---|---|---|
| `implementer`（默认） | 改代码、补测试、跑检查 | 仅 `Own` 列出的文件 |
| `reviewer` | 审 diff，按 `file:line` 给意见 | 只写报告 |
| `tester` | 跑测试和构建，贴真实命令与输出 | 只写报告（`Own` 列了测试文件才可改） |
| `analyst` | 调研、给方案、拆实现步骤 | 只写报告（除非 `Own` 列了文件） |
| `auditor` | 对 `hard-to-undo` 任务做独立审计，报告写 `AUDIT: PASS` | 只写报告 |

## 三种工作模式

```text
light（默认）  assign ─────────────────────────────────▶ 实现 ─▶ 报告 ─▶ verify ─▶ accept

gated          assign ─▶ proposal ─▶ approve ─────────▶ 实现 ─▶ 报告 ─▶ verify ─▶ accept
               （只写 proposals/<id>.md，不改代码）

hard-to-undo   assign（任务需带 User confirmation:）─▶ 实现 ─▶ auditor AUDIT: PASS ─▶ accept
```

- **light**：直接分配，直接实现。适合大多数日常改动。
- **gated**：`up --workflow gated`。每条任务先出方案，lead 看过 `proposals/<id>.md` 再 `approve` 才允许动代码。
- **hard-to-undo**：删功能 / 删数据 / 迁移 / 公共接口或依赖 / 对外发布。任务里必须写
  `Decision level: hard-to-undo` 和 `User confirmation: <原话 + 时间>`，`assign` 会拒绝缺确认的任务，
  并要求独立 `auditor` lane 通过后才能验收。

## 验收：什么才算“做完”

| 门槛 | 检查什么 | 不过会怎样 |
|---|---|---|
| 报告 | `STATUS: done` 且 `UNVERIFIED: none`（或 `无`） | `accept` 拒绝 pass |
| 范围 | 任务基线以来所有改动（**已提交 + 工作区 + 未跟踪**）⊆ `Own` | `verify` 失败并列出越界文件 |
| 验证命令 | 在 worktree 里重跑 `Done when`，exit 0；带 `lock run` 时自动取锁 | `verify` 失败并输出退出码和输出尾部 |
| 审计 | hard-to-undo：`auditor` 报告含 `AUDIT: PASS` 且已 `accept --audit-of` | 目标 lane 不能 accept pass |

worker 报告长这样：

```md
RESULT: PASS
UNVERIFIED: none

## What changed
- app/main.py: add X-Request-Id middleware

## Verification
- pytest -q: 14 passed in 2.31s

STATUS: done — header middleware + tests added
```

每次 `accept` 的证据（commit、基线、基线之后的提交、改动文件、范围结果、命令退出码、输出尾部）都会写进 `team.json` 的 verdict，事后可查。

## 命令速查

| 分类 | 命令 | 一句话说明 |
|---|---|---|
| 检查 | `doctor [repo] [--wt-root D]` | 检查环境 + hc 能力探测 + bridge 运行状态 |
| 启动 | `up --name N --repo R --lanes a,b:tester` | 建 worktree / 团队文件并启动 worker（幂等） |
| 观察 | `status [--json]` · `brief [--json]` · `collect` · `stats` | 状态表 / 待办优先摘要 / 报告摘要 / 统计 |
| 派活 | `assign <lane> <file\|->` · `approve <lane>` · `send <lane> "..."` · `wait <lane\|all>` | 分配、批准提案、追问、等待 |
| 验收 | `verify <lane>` · `accept <lane> [--issues\|--blocked] [--learn "..."] [--audit-of <id>]` | 证据检查 → 记录结论 |
| 记忆 | `remember <owner> "..."` · `memory show\|list\|forget\|prune` | 类型化长期记忆管理 |
| 维护 | `lock status\|acquire\|release\|break\|run` · `recover`（别名 `revive`）· `down [--tabs --space]` | 重任务锁、掉线重连、收队 |
| 平台 | `hooks install\|status atomcode` · `bridge install\|status\|stop\|uninstall` | Windows AtomCode 状态钩子；桌面 hc 中继（沙箱里的 Codex 免手动代跑） |

完整参数、退出码、JSON 字段、环境变量：[`references/COMMANDS.md`](references/COMMANDS.md)。

## `up` 会创建什么

```text
<repo>-team/                      默认在仓库旁边，主仓库永远不会被弄脏
├── TEAM.md                       团队规则书（生成；worker 启动先读它）
├── TEAM.user.md                  手改 TEAM.md 被保留下来时的本地规则（也会被读）
├── team.json                     lane / 分支 / worktree / 终端 / verdict / audits
├── tasks/QUEUE.md                主控的待办队列
├── tasks/task-template.md        任务模板拷贝
├── tasks/<task-id>.md            每份分配过的任务存档
├── reports/<task-id>.md          worker 报告（RESULT / UNVERIFIED / STATUS）
├── proposals/<task-id>.md        gated 模式的方案
├── memory/lead.md · <lane>.md    长期记忆
├── lock.json                     重任务锁（按需创建）
├── .bridge/                      桌面中继文件队列（req/ res/ status.json bridge.log，按需创建）
└── worktrees/<prefix>-<lane>/    每条 lane 的 git worktree
```

## 长期记忆

- 每行一条：`- [2026-12-29] [pitfall] pytest 通过再回报 #tests @expires=2027-01-28`
- 四种类型：`pref` 偏好 · `fact` 事实 · `pitfall` 踩坑 · `decision` 决策
- 每个 owner 上限 25 条 / 4000 字符；自动拒绝密钥凭据；忽略标点去重
- 启动或 `recover` 时注入：过期条目跳过；超过 12 条时按当前任务关键词 / 标签相关性挑选
- `accept <lane> --learn "教训"` 只在通过 pass 时写入；被 `--issues` / `--blocked` 调用时拒绝

```powershell
node scripts\team.mjs remember api "pytest -q always before reporting" --type pitfall --tag tests
node scripts\team.mjs memory list
node scripts\team.mjs memory show api
```

## 重任务锁

两条 lane 同时跑 `cargo build` / 全量测试会互相抢缓存和磁盘。所有重命令都走同一把锁：

```powershell
node scripts\team.mjs lock run --owner api -- pytest -q
```

取锁、执行、必定释放，退出码原样返回；锁被占用时立刻失败并打印持有者。`verify` 遇到带锁的
`Done when` 也会自动取同一把锁。

## 适配的 Agent 与平台

- **Agent**：任何可交互、接受首条 prompt 的 CLI，如 `claude`（默认）、`codex`、`atomcode`；`--agent "codex --model gpt-5"` 这样传。
- **Windows 入口**：npm 全局安装的 `claude` / `codex` 往往是 `.cmd` 批处理包装器，`hc run` 给它传多行首条
  prompt 会报 `is a batch file: it can't take an argument with a line break`。请改传原生 `.exe`（或
  `node <pkg>/bin/<tool>.js`）；Codex 还会被自动补上 `--no-daemon` 和 `--add-dir <团队根>`（允许 worker
  读写 worktree 之外的 `TEAM.md` / `reports/`），无需手写。
- **Windows 沙箱（Codex）**：Codex 的 Windows 沙箱账户（`CodexSandboxOffline`）访问不了 herdr-core 命名
  管道（`os error 5`），但它能读写所在项目的团队目录。本 skill 自带**桌面中继（bridge）**：见下节。
- **平台**：Windows / macOS / Linux；只用 Node 18+、git、hc。
- **AtomCode（Windows）**：`node scripts\team.mjs hooks install atomcode` 一键安装 OSC 7501 状态钩子，
  解决状态显示 `unknown` 的问题。

## Windows 上的 Codex 沙箱：桌面中继（bridge）

Codex 在 Windows 沙箱里发起 `hc` 会被系统拒绝（管道只授权给 `SYSTEM` 和当前桌面用户）。以前只能由你
在桌面 PowerShell 手动代跑；现在**在桌面终端装一次中继即可**，之后 Codex 自己就能跑完整流程：

```powershell
# 仅一次：在普通桌面 PowerShell（不是 Codex 会话）里执行，创建登录自启快捷方式并立即启动
node scripts\team.mjs bridge install --wt-root E:\my-repo-team

node scripts\team.mjs bridge status        # 运行中？pid / 心跳 / 待处理请求数
node scripts\team.mjs bridge stop          # 停掉当前中继
node scripts\team.mjs bridge uninstall     # 删除登录自启并停止
```

工作方式：

- 中继以桌面用户身份常驻，轮询 `<团队根>/.bridge/req/*.json`，执行 `hc`，把结果写到 `res/`，并每 1.5 秒
  刷新心跳 `status.json`；该目录位于项目工作区，沙箱账户可读写。
- **无需改任何 Codex 命令**：`team.mjs` 的 `hc()` 先尝试直连；一旦遇到 `cannot access its pipe`
  且中继存活，后续调用自动改走中继；中继挂了会立即返回提示并自动回退直连检测。
- **最小权限**：中继只放行终端命令类子命令（`ls, get, run, send, wait, read, keys, interrupt, label, kill,
  rm, put, --version, --help`），拒绝 `exec / server / file / machine / update` 等。
- **安全边界**：中继运行期间，能写 `<团队根>/.bridge` 的进程都能以桌面用户身份驱动 `hc` 终端；只对可信
  工作区启用，不用时 `bridge stop`。`HC_TEAM_BRIDGE=0` 可让 `team.mjs` 忽略中继、`HC_TEAM_BRIDGE_DIR`
  可指向自定义队列目录。
- **队列目录要对沙箱可写**：团队根要放在 Codex 工作区能写的目录（通常是项目目录内，如
  `E:\proj\proj-hc-team`），或在启动 Codex 时加 `--add-dir <团队根>`；否则 Codex 连请求文件都写不进去。
- `team.mjs doctor --wt-root <团队根>` 会显示 `hc bridge` 是否在运行。

## 和其他 team skill 的区别

| | 旧版 team skill | **herdr-hc-team** |
|---|---|---|
| 运行时 | 旧 `herdr` CLI + `HERDR_ENV=1` | 新 `herdr-app` + `hc` |
| 依赖 | bash + jq + python | 单个 Node 脚本，零依赖 |
| 系统 | 多为 macOS / Linux | Windows / macOS / Linux |
| 隔离 | 看实现 | 每条 lane 固定 worktree + 分支 |
| 验收 | 相信 worker 的 "done" | hc 实时状态 + 基线 diff + 命令退出码 + 报告格式 |
| 恢复 | 手动 | `recover` 原地拉起，沿用 worktree / 会话目录 / 空间 |

## 文档地图

| 文档 | 给谁看 | 内容 |
|---|---|---|
| [`README.md`](README.md) / [`README.en.md`](README.en.md) | 人 | 项目介绍、快速开始、使用方式 |
| [`SKILL.md`](SKILL.md) | Agent（触发后加载） | Lead 操作手册，约 160 行 |
| [`references/COMMANDS.md`](references/COMMANDS.md) | 人 / Agent | 全部命令、参数、退出码、JSON 字段 |
| [`references/PROTOCOL.md`](references/PROTOCOL.md) | 维护者 / Agent | 规范：角色、决策级别、报告格式、验收门禁、锁、恢复 |
| [`references/TROUBLESHOOTING.md`](references/TROUBLESHOOTING.md) | 人 / Agent | 按报错查：启动卡住、状态 unknown、verify/accept 被拒、锁、worktree |
| [`templates/task-template.md`](templates/task-template.md) | Lead | 任务模板 + 完整示例 |
| [`templates/roles/`](templates/roles/) | worker | 各角色提示词 |
| [`CHANGELOG.md`](CHANGELOG.md) | 人 | 版本变化 |

## 开发

```powershell
npm test        # 23 项：单元 + 集成 + 假 hc 端到端（含 bridge 回退），不启动真实 Agent
```

测试用 `HC_BIN` / `HERDR_APP_BIN` 指向 Node 写的假后端，因此不需要真实 hc 也能跑完整生命周期。
CI 覆盖 Windows 和 Ubuntu（Node 22）。欢迎贡献，保持零依赖。

## 致谢

吸收了社区早期 herdr team skill 的好点子，并针对 `herdr-app` + `hc` 重写：

- `markvdd/skills@herdr-team` — worktree per lane、固定会话恢复、重任务锁、生成的 TEAM.md
- `arkezar/skills@herdr-team` — 角色分工（lead / analyst / auditor）、先方案后动手、SDLC 门禁
- `shunk031/skills@shunk031-herdr-orchestrate-workers` — 证据优先、受控消息、独立评审
- `pedronauck/skills@herdr-orchestration` — controller / worker 分离，一个 worker 一个命名标签页
- `dailybothq/herdr-peers@herdr-peers` — 明确的 lead 所有权与消息纪律
- [`singlebase-us/crew`](https://github.com/singlebase-us/crew) — 长期员工角色、类型化持久记忆、verdict、`brief`、`RESULT:` / `UNVERIFIED:` 报告头与决策级别

## License

[MIT](LICENSE)