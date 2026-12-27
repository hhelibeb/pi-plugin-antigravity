<div align="center">
  <img src="assets/logo.svg" alt="Pi Coding Agent" width="84" height="84" />
  <h1>Pi Plugin for Antigravity</h1>
  <p>在 <strong>Google Antigravity</strong> 中调用本地 <strong>Pi coding agent</strong> CLI 执行代码审查、根因排查与编码委派。零外部依赖，默认最小权限工具边界。</p>
  <p>
    <a href="https://github.com/hhelibeb/pi-plugin-antigravity/actions/workflows/ci.yml"><img src="https://github.com/hhelibeb/pi-plugin-antigravity/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/hhelibeb/pi-plugin-antigravity/releases/latest"><img src="https://img.shields.io/github/v/release/hhelibeb/pi-plugin-antigravity?color=2f6fed" alt="最新版本" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.0.0" />
    <img src="https://img.shields.io/badge/dependencies-0-blue" alt="零依赖" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-red.svg" alt="MITNC-1.1 许可证" /></a>
  </p>
  <p><a href="README.md">English</a> | <strong>简体中文</strong></p>
</div>

## 概述

`pi-plugin-antigravity` 将 **Google Antigravity**（`agy` CLI、Antigravity 2.0 客户端或 Antigravity IDE）与本地 **Pi coding agent**（`pi` CLI）连接起来。你可以在当前工作区中通过自然语言或斜杠命令，直接发起只读代码审查、对抗性架构评审或受限权限的编码委派。

插件包含三个组成部分：

- **Skills（技能）**：`pi`、`pi-setup`、`pi-review`、`pi-delegate`、`pi-jobs`，通过 Antigravity 的渐进式披露按需加载；完整 CLI 契约位于 `skills/pi/references/cli-runtime.md`。
- **子代理（Subagent）**：`pi-rescue`，可通过 `invoke_subagent` 转发复杂调试或实现任务。
- **零依赖 Node.js 运行器**：`scripts/pi-runner.mjs`，默认通过 `pi --mode rpc`（支持回退 `--mode json`）驱动 Pi，提供实时阶段/成本/卡死预警、运行中 `steer` / `follow-up` / `abort` 纠偏、分级工具边界与会话历史记录。

本项目是独立社区项目，设计参考了 [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) 与 [`vacuityv/codex-plugin-antigravity`](https://github.com/vacuityv/codex-plugin-antigravity)，与 Google 或 Pi 官方维护者无隶属关系。

## 架构

插件不依赖 MCP 服务或私有通信协议，默认直接通过标准 CLI（`pi --mode rpc`，基于 stdin/stdout JSONL 协议，兼容 `--mode json`）驱动本地 `pi` 可执行文件，因此也可以在任意终端或 CI 环境中独立调用。

```mermaid
flowchart LR
  A["Antigravity 代理"] -->|"skills (run_command) / pi-rescue (task)"| B["pi-runner.mjs"]
  A -.->|"steer / follow-up / abort"| B
  B -->|"JSONL RPC (stdin)"| C["pi --mode rpc"]
  C -->|"JSONL 事件流 (stdout)"| B
  B -->|"实时进度与卡死预警 (stderr)"| A
  B -->|"最终文本 (stdout)"| A
```

## 环境要求

- **Pi coding agent** `1.7.0` 及以上版本（支持 `--mode rpc` 与 `--mode json`）
- **已完成模型认证**：运行一次 `pi` 并执行 `/login`，或运行 `pi auth login <provider>`
- **Node.js** `22.0.0` 及以上版本（官方维护期 LTS：22、24、26）
- **Google Antigravity**：`agy` CLI、Antigravity 2.0 应用或 Antigravity IDE
- **Git**：使用 `review` 和 `adversarial-review` 时必需

## 安装

本项目直接通过 **GitHub** 分发，无需 npmjs 账号，也无需配置 GitHub Packages Token。

### 方式一：通过 `npx` 一键安装（推荐）

```bash
# 安装默认分支最新版本
npx github:hhelibeb/pi-plugin-antigravity

# 指定版本 Tag 或 SemVer 范围
npx github:hhelibeb/pi-plugin-antigravity#v0.2.4
npx "github:hhelibeb/pi-plugin-antigravity#semver:^0.2.4"
```

安装脚本在检测到 `agy` CLI 时会自动调用 `agy plugin install`，未检测到时则自动回退到将干净的插件文件复制到 `~/.gemini/config/plugins/pi`。

常用选项：

```bash
# 仅安装到当前工作区（.agents/plugins/pi）
npx github:hhelibeb/pi-plugin-antigravity --workspace

# 跳过 `agy` CLI，直接复制到全局插件目录 ~/.gemini/config/plugins/pi
npx github:hhelibeb/pi-plugin-antigravity --copy

# 卸载插件（附加 --workspace 可卸载当前工作区内的副本）
npx github:hhelibeb/pi-plugin-antigravity uninstall
```

也可以通过 `npm` 全局安装，或直接从 GitHub Releases 的 `.tgz` 压缩包安装（后者无需本机安装 Git）：

```bash
# 通过 GitHub 短路径全局安装（同时提供 `pi-plugin-antigravity` 与 `pi-runner` 命令）
npm install -g github:hhelibeb/pi-plugin-antigravity#v0.2.4
pi-plugin-antigravity

# 或直接安装 GitHub Release 发布的 .tgz 包（无需 Git）
npm install -g https://github.com/hhelibeb/pi-plugin-antigravity/releases/download/v0.2.4/pi-plugin-antigravity-0.2.4.tgz
pi-plugin-antigravity
```

### 方式二：使用 `agy` CLI 安装（GitHub 链接或本地克隆）

在 `agy` `1.6.2` 及以上版本中，可直接通过 GitHub 仓库 URL 一键安装与覆盖升级（也可在 Antigravity 对话内直接运行 `/plugin install https://github.com/hhelibeb/pi-plugin-antigravity`）：

```bash
agy plugin install https://github.com/hhelibeb/pi-plugin-antigravity
agy plugin list
```

重复执行同一条 `agy plugin install` 命令即可原地覆盖升级。若使用较旧版本 `agy` 或本地源码目录：

```bash
git clone https://github.com/hhelibeb/pi-plugin-antigravity.git
agy plugin install ./pi-plugin-antigravity
agy plugin list
```

执行 `agy plugin list` 应显示 `pi` 插件及其 5 个技能和 1 个子代理（`pi-rescue`）；卸载执行 `agy plugin uninstall pi`。

### 方式三：手动复制（全局或单个工作区）

```bash
# 全局 Antigravity 插件目录
cp -r pi-plugin-antigravity ~/.gemini/config/plugins/pi

# 或仅对单个工作区生效
mkdir -p path/to/project/.agents/plugins
cp -r pi-plugin-antigravity path/to/project/.agents/plugins/pi
```

重启 Antigravity 并运行 `/skills`，确认已发现 `pi`、`pi-setup`、`pi-review`、`pi-delegate` 与 `pi-jobs`。

## 快速验证

在 Antigravity 中询问 **“Pi 配置好了吗？”**（或运行 `/pi-setup`），底层将执行：

```bash
node ~/.gemini/config/plugins/pi/scripts/pi-runner.mjs setup
```

Windows PowerShell 下可直接执行：

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs" setup
```

`setup` 会输出 Pi CLI 版本、可执行文件解析路径、默认模型与认证状态、当前目录是否为 Git 仓库以及任务存储目录。

## 使用方式

| 自然语言请求 | 对应命令 |
| --- | --- |
| “检查 Pi 是否就绪” | `pi-runner.mjs setup` |
| “用 Pi 审查我未提交的改动” | `review`（只读） |
| “用 Pi 对比 main 分支审查当前改动” | `review --base main`（只读） |
| “用 Pi 对当前方案做对抗性设计评审” | `adversarial-review -- "<关注点>"`（只读） |
| “让 Pi 排查这个问题” | `task -- "<提示词>"`（默认只读） |
| “让 Pi 直接修改文件修复问题” | `task --write -- "<提示词>"` |
| “让 Pi 运行排查脚本或测试命令” | `task --shell -- "<提示词>"` |
| “让 Pi 修复并运行测试” | `task --write --shell -- "<提示词>"` |
| “继续上一次的 Pi 会话” | `task --resume-last -- "<提示词>"` |
| “中途给正在运行的 Pi 任务纠偏” | `steer [--job <id>] -- "<纠偏指令>"` |
| “给正在运行的 Pi 任务追加后续步骤” | `follow-up [--job <id>] -- "<后续指令>"` |
| “优雅中止当前 Pi 任务（或仅打断卡住的 bash）” | `abort [job-id] [--bash]` |
| “查看 Pi 任务状态 / 摘要日志 / 结果 / 强杀” | `status` / `log --summary` / `result` / `cancel` |

在 `agy` CLI 中，也可以直接通过斜杠命令触发：`/pi-setup`、`/pi-review`、`/pi-delegate`、`/pi-jobs`。

## 权限与安全模型

由于 Pi 本身不内置操作系统级沙箱，`review` 与 `adversarial-review` 始终强制使用严格白名单 `--tools read,grep,find,ls`（针对不受信代码 diff 彻底隔离扩展、MCP 与 `codemode`）。对于 `task`，运行器默认通过增量 `--tools` 配合 `--exclude-tools` 限定内置工具边界，同时保留用户配置的扩展、MCP 适配器、`tool_search` 与 `codemode`；传入 `--lean` 时会切换为严格 `--tools` 白名单并禁用扩展与 MCP：

| 命令 / 预设 | 工具边界 |
| --- | --- |
| `review`、`adversarial-review` | 严格白名单 `read,grep,find,ls`（强制锁定；传入 `--write`/`--shell`/`--tools` 会被忽略并警告） |
| `task`（默认） | 只读内置工具：禁用 `edit,write,bash,powershell`（保留扩展/MCP） |
| `task --write` | 仅文件编辑：禁用 `bash,powershell` |
| `task --shell` | 命令执行：禁用 `edit,write`（注意：shell 命令本身仍以当前系统用户权限运行） |
| `task --write --shell` | 完整内置权限（读写 + 命令执行 + 扩展/MCP） |
| `task --tools a,b,c` | 精确使用自定义 `--tools` 白名单，覆盖预设 |

关键安全保障：

- `--shell` 以当前系统用户权限执行命令，仅在明确需要运行测试、构建或 Git 命令时启用。
- 非交互式调用默认传递 `--approve` 以避免项目信任提示卡住；处理不可信仓库时可传入 `--no-project-trust`（改为 `--no-approve`）。
- 未知选项（长/短选项）以及缺少值的选项都会在启动 `pi` 前直接退出并返回状态码 `2`，防止 `--writ` 这类拼写错误静默改变权限预设。
- 代码审查提示词会对 diff 与未跟踪文件使用动态长度的反引号围栏（防止 Markdown 围栏逃逸），并明确将仓库内容标注为不可信数据。

完整威胁模型与漏洞披露流程见 [SECURITY.md](SECURITY.md)。

## 执行模式与任务管理

- **在 Antigravity 内调用（推荐前台模式）**：建议直接以前台模式运行 `pi-runner.mjs`，由 Antigravity 的 `run_command` 托管异步后台执行与完成回调。每次工具调用的进度都会实时输出到 `stderr`。
- **在独立终端调用（`--background`）**：脱离当前进程运行并立即返回任务 ID。需要注意：在 Windows 或受控工具 Shell（例如 Antigravity 的 `run_command`）中，父 Shell 退出时可能会清理整棵子进程树，导致 `--background` 脱离进程被提前终止；在这类环境中请使用前台模式。
- **会话续接（`--resume-last`）**：无论前台还是后台运行，完成后都会在 `${PI_CODING_AGENT_DIR:-~/.pi/agent}/antigravity-plugin/jobs/<job-id>/meta.json` 记录 `sessionId`，在同一目录下可直接用 `--resume-last` 续接最近一次会话。

任务记录目录结构：

```text
meta.json     状态、模式、实时阶段/活跃工具、轮次、token/成本估算、最近事件时间、pid、sessionId
argv.json     后台任务完整的 pi 启动参数（与 meta.json 分离存储）
prompt.txt    后台 RPC 任务的完整提示词（与 meta.json 分离存储）
control.json  单任务临时 127.0.0.1 Bearer 鉴权控制端点（任务结束自动删除）
pi.log        原始 NDJSON 事件流（前台与后台任务均实时记录；默认过滤高频 TUI 状态刷屏事件）
output.txt    最终助手输出文本
```

可通过 `status [--all]`、`steer [--job <id>] -- "<指令>"`、`follow-up [--job <id>] -- "<指令>"`、`abort [job-id] [--bash]`、`result [job-id]`、`log [job-id] --summary`、`cancel [job-id]` 与 `prune [--days 14]` 监控、纠偏或清理任务记录。`status` 显示的短任务 ID（如 `task…abc123`）可直接复制用于上述所有命令。

## 超长提示词处理

默认的 `--mode rpc` 通过 stdin JSONL 传输提示词，不受操作系统命令行长度上限限制。

当使用 `--mode json` 时，操作系统对命令行参数长度存在硬限制（Windows 整行上限 32,767 字符，POSIX 单参数上限 128 KiB），内联大 diff 时容易触发 `ENAMETOOLONG`。当提示词超过字节预算（Windows 默认 `24,000` 字节，POSIX 默认 `100,000` 字节，可通过 `PI_SUBAGENT_MAX_ARG_BYTES` 覆盖）时：

1. 运行器将完整提示词写入 `${PI_SUBAGENT_PROMPTS:-<tmpdir>/pi-antigravity-prompts}/`。
2. 向 Pi 传递简短指引路径，由 Pi 使用 `read` 工具读取完整内容。
3. 若自定义 `--tools` 列表遗漏了 `read`，运行器会自动补入 `read` 并发出告警。
4. 执行 `prune` 时会一并清理过期的临时提示词文件。

## 环境变量配置

| 变量名 | 说明 |
| --- | --- |
| `PI_BIN` | 指定 `pi` 可执行文件路径（不在 `PATH` 中时使用） |
| `PI_SUBAGENT_MODEL` | 显式覆盖委派任务的默认模型 |
| `PI_SUBAGENT_MODE` | 默认 Pi 协议模式：`rpc`（默认）或 `json` |
| `PI_SUBAGENT_STALL_SEC` | 无新事件触发卡死预警的静默秒数阈值（默认 `300`，`0` 禁用） |
| `PI_SUBAGENT_JOBS` | 自定义任务元数据与日志存储目录 |
| `PI_SUBAGENT_LOG_UI` | 设为 `1` 时在 `pi.log` 中保留高频 TUI 状态刷新事件（如 `setStatus`） |
| `PI_SUBAGENT_PROMPTS` | 自定义超长提示词临时文件目录 |
| `PI_SUBAGENT_MAX_ARG_BYTES` | 覆盖触发提示词落盘的字节阈值 |
| `PI_CODING_AGENT_DIR` | Pi 配置目录（默认 `~/.pi/agent`） |
| `PI_SUBAGENT_RUNNER` | `pi-runner.mjs` 绝对路径覆盖（供 Skill 与 `pi-rescue` 读取） |

## 故障排查

- **`Pi CLI: not found`**：确认 `pi` 已加入 `PATH`，或设置 `PI_BIN=/full/path/to/pi`。
- **`Auth: unconfigured`**：Pi 尚未设置默认模型。运行 `pi` 并执行 `/model` 选择默认模型，或设置 `PI_SUBAGENT_MODEL=<provider>/<model>`。
- **退出码 `2`（`unknown option` / `missing value`）**：运行 `node scripts/pi-runner.mjs --help` 查看支持的选项。取值选项同时支持 `--flag value` 与 `--flag=value`（布尔开关不接受 `=值`）。
- **Windows 下 `--background` 任务无日志即失败**：父工具 Shell 退出时终止了脱离的子进程。请去掉 `--background` 改为前台运行，由 Antigravity 托管异步执行。
- **排查后台任务失败原因**：运行 `node scripts/pi-runner.mjs log <job-id> --tail 40` 或 `node scripts/pi-runner.mjs result <job-id>` 查看原始事件日志或 stderr。

## 项目结构

```text
plugin.json                      Antigravity 插件清单
assets/logo.svg                  插件图标
agents/
  pi-rescue.md                   供 invoke_subagent 调用的转发子代理
skills/
  pi/SKILL.md                    主入口技能与命令路由
  pi/references/cli-runtime.md   CLI 运行时规范（按需加载）
  pi-setup/SKILL.md              /pi-setup
  pi-review/SKILL.md             /pi-review
  pi-delegate/SKILL.md           /pi-delegate
  pi-jobs/SKILL.md               /pi-jobs
scripts/
  install-plugin.mjs             面向 `npx` / `npm` 的独立插件安装与卸载脚本
  pi-runner.mjs                  CLI 主入口
  validate-plugin.mjs            离线清单、Skill/Agent 与语法校验器
  lib/proc.mjs                   二进制解析、参数构造、JSON/RPC 运行器与静默卡死监测
  lib/control.mjs                单任务 127.0.0.1 Bearer 鉴权 RPC 控制服务端与客户端
  lib/git.mjs                    Git 变更采集、未跟踪文件读取与审查提示词构建
  lib/jobs.mjs                   原子写入的本地任务存储与状态校正
  lib/prompt.mjs                 超长提示词落盘与过期清理
  lib/output.mjs                 耗时、token 用量与表格格式化工具
test/                            基于 node:test 的单元测试与桩 CLI 端到端测试
```

## 本地开发与校验

```bash
npm run check                  # 离线校验插件清单、Skill/Agent 元数据及 JS 语法
npm test                       # 运行单元测试与端到端测试（node --test）
agy plugin validate --strict . # 使用 Antigravity 官方校验器检查插件
node scripts/pi-runner.mjs setup
```

贡献指南见 [CONTRIBUTING.md](CONTRIBUTING.md)，版本记录见 [CHANGELOG.md](CHANGELOG.md)，许可协议见 [LICENSE](LICENSE)。

## 已知限制

- **使用 Skill 而非 `commands/`**：Antigravity 插件加载的是 `skills/`、`agents/`、`rules/`、`hooks` 与 `mcpServers`，不加载独立的 `commands/` 目录，因此所有入口均以 Skill 形式提供。
- **模型解析**：仅在显式传入 `--model` 或设置 `PI_SUBAGENT_MODEL` 时传递 `--model` 参数；未指定时交由 Pi 自行根据 `settings.json` 与有效凭证解析默认模型。
- **Windows 包装脚本**：Node.js 无法绕过 Shell 直接安全执行 `.cmd`/`.ps1` 包装脚本，因此运行器优先解析底层 JS 入口文件（托管安装或 npm 全局包），仅在兜底路径使用转义后的 `cmd.exe`。
- **审查体积预算**：未跟踪文件最多内联 20 个、总计 60 KB（自动跳过符号链接与二进制文件）；diff 在 200 KB 处按 UTF-8 字符边界安全截断，其余文件可由 Pi 使用只读工具按需读取。
