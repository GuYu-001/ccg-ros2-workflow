# CCG-ROS2 - ROS2 多模型协作开发

<div align="center">

<img src="https://raw.githubusercontent.com/GuYu-001/ccg-ros2-workflow/main/assets/logo/ccg-logo-cropped.png" alt="CCG Workflow" width="400">

[![GitHub stars](https://img.shields.io/github/stars/GuYu-001/ccg-ros2-workflow?style=social)](https://github.com/GuYu-001/ccg-ros2-workflow)
[![NPM Downloads](https://img.shields.io/npm/dt/ccg-ros2-workflow?style=flat-square&color=blue)](https://www.npmjs.com/package/ccg-ros2-workflow)
[![npm version](https://img.shields.io/npm/v/ccg-ros2-workflow.svg)](https://www.npmjs.com/package/ccg-ros2-workflow)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/GuYu-001/ccg-ros2-workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/GuYu-001/ccg-ros2-workflow/actions/workflows/ci.yml)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-Compatible-green.svg)](https://claude.ai/code)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-blue?logo=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PHBhdGggZD0iTTEyIDJDNi40OCAyIDIgNi40OCAyIDEyczQuNDggMTAgMTAgMTAgMTAtNC40OCAxMC0xMFMxNy41MiAyIDEyIDJ6bTEgMTdoLTJ2LTJoMnYyem0yLjA3LTcuNzVsLS45Ljkydi4wMUM0LjE3IDEyLjE3IDE0IDEzIDE0IDEzaC0yYzAtMS4xLjktMiAyLTJzMi0uOSAyLTItLjktMi0yLTJINmMwLTIuMjEgMS43OS00IDQtNGgyYzIuMjEgMCA0IDEuNzkgNCA0IDAgLjg4LS4zNiAxLjY4LS45MyAyLjI1eiIgZmlsbD0id2hpdGUiLz48L3N2Zz4=)](https://deepwiki.com/GuYu-001/ccg-ros2-workflow)

[简体中文](./README.zh-CN.md) | [English](./README.md)

</div>

## 安装与升级

本分支是 `3.8.0-ros2.3` 开发候选。先用 `npm view ccg-ros2-workflow dist-tags.latest` 确认已发布版本。`3.8.0-ros2.2` 的安装方式见[升级指南](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/docs/upgrade-3.8-ros2.md)。以下命令安装 npm 当前的 latest。

```bash
npx ccg-ros2-workflow@latest update
npx ccg-ros2-workflow@latest doctor --json
```

候选版安装器要求独立的 `preset-5.17.0-ros2.3`，依次检查 `SHA256SUMS` 和包装器版本。该发布件尚未就绪或校验失败时保留原二进制。旧客户端继续使用各自的固定版本。

### 本地协作诊断

在目标仓库运行 `ccg-ros2-workflow doctor --workspace .` 查看 ROS2 候选包、接口和消费者。`ccg-ros2-workflow task` 列出当前分支任务，追加目录名可选定任务。`ccg-ros2-workflow status --tasks --json` 读取本工作树的派发记录。这些命令不启动模型或设备。

包装器新增 `--parallel --schedule=ready --run-id=<id>`。集成前用 `requires_verified` 检查新生成的 JSON 或 JUnit 报告和输入摘要。详见[协作指南](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/docs/collaboration.md)。

### 安装注意事项


- 已移除会改写会话的 `/ccg:hi`。迁移只清理能确认归属且未修改的旧技能文件，不读取或改写会话记录。切换原生模式时，`--skills none` 清空受管入口，`doctor` 会列出保留的旧文件。
- 安装和 API 配置默认不新增 Bash 权限。仅在需要自动批准该包装器的所有参数时使用 `init --allow-wrapper`。卸载只撤回本工具新增且尚未修改的规则。
- 对于没有归属记录的旧通配规则，先检查 `~/.claude/settings.json` 中的 `permissions.allow`。确认后可在 `init` 或 `uninstall` 时显式添加 `--remove-legacy-wrapper-permissions`。这会删除三种匹配的历史规则，包括自行添加的同名条目。

## 只安装需要的 Skills

Skills 可以独立安装，也可以在 CCG 初始化向导里选择。每个选中的技能都有一个 `ccg-` 原生入口，脚本和参考资料保存在版本化源码缓存里。

```bash
npx ccg-ros2-workflow skills catalog
npx ccg-ros2-workflow skills install verify-quality ros2-control
npx ccg-ros2-workflow skills list --installed --json
npx ccg-ros2-workflow skills update
npx ccg-ros2-workflow skills remove ros2-control
# 装入 Codex 原生 Skills
npx ccg-ros2-workflow skills install verify-quality --target codex
# 给完整框架保存按需选择
npx ccg-ros2-workflow init --skills verify-quality,verify-security
npx ccg-ros2-workflow doctor --json
```

Claude Code 使用 `/ccg-verify-quality`，Codex 使用 `$ccg-verify-quality`。管理器只暴露选中的入口，保留完整资源依赖，遇到归属冲突会拒绝覆盖，修改过的缓存也会保留。菜单新增 **S. Skills 管理**、**V. 环境诊断**。重装沿用最新选择；`--skills all` 选择完整目录，`--skills none` 为空选择。已有全量安装可继续使用兼容模式。

`doctor --json` 输出带 schema 版本的检查报告，包括 check ID、状态、修复指引和失败/警告数量。它识别真实 Claude/Codex/Skills-only 模式，检查所选后端（包括审查路由）、Hook 注册和受管技能；失败退出码为 1。版本和文件检查验证配置状态，不调用模型，也不代表厂商 API 可用性验证。

独立 Codex 模式检查自身 CLI、配置和已安装文件；共享 Claude 路由配置为可选，缺少外部模型委派工具时给出警告和安装指引。

模型动作 Hook 跟随实际路由和具体型号，同一后端只调用一次；纯 Claude 配置使用原生 Agent。原生模式按需发现技能，兼容模式的知识片段有固定大小上限。

### Claude 规划，OpenCode / DeepSeek 实施

先在 OpenCode 用 `/connect` 配好 provider，再运行 `opencode models`（DeepSeek 可用 `opencode models deepseek`）查询实际型号。在 CCG 模型菜单选择 **OpenCode** 并填写对应的 `provider/model`。Claude Code 继续负责主控，worker 通过已有 wrapper 执行；改路由、重装和更新都会保留型号，CCG 不接管 provider 凭据。

## CCG-ROS2 是什么？

**CCG-ROS2 是基于上游 CCG 的 ROS2 开发工作流引擎。** Claude 负责主控编排，Codex 负责底层控制，Antigravity 负责上层应用；通过 Go 编译的 codeagent-wrapper 也可配置 Grok、Kimi Code、OpenCode、Claude、Gemini 等后端。

### ROS2 专项能力

默认面向实体机器人的 **ROS2 Humble**，执行时以项目实际发行版和工作空间为准。`/ccg:go` 读取 `package.xml`、colcon 包拓扑、launch、参数和接口，将 `perception`、`control`、`navigation`、`manipulation`、`hardware`、`upper-app` 映射到对应 `ros2-*` 技能。原生模式只加载已选择且可发现的技能，兼容模式读取全量资源。

七个模型后端统一采用 ROS2 分工：**backend 底层控制**负责 C++ `rclcpp`、驱动、实时控制和 `ros2_control`；**frontend 上层应用**负责 Python `rclpy`、launch、参数、RViz/Gazebo 和 Nav2/MoveIt 配置。[54 个角色提示词清单](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/docs/ros2-prompt-inventory.md) 列出了全部文件及引用方。角色覆盖 package 边界、`.msg/.srv/.action`、Topic/Service/Action 与 QoS 兼容性、生命周期、executor/callback group、tf2 和硬件安全。

一条命令，描述你要做什么，引擎自动处理一切。

```bash
npx ccg-ros2-workflow    # 60 秒安装
```

## 架构

<div align="center">
<img src="https://raw.githubusercontent.com/GuYu-001/ccg-ros2-workflow/main/assets/readme/architecture-zh.png" alt="CCG 架构" width="800">
</div>

**Claude Code** 是主控编排器。它分析你的意图、选择策略、管理整个工作流。**Hook 引擎**每轮注入状态，确保 Claude 永不丢失上下文 —— 即使上下文被压缩。**codeagent-wrapper**（编译的 Go 二进制）作为桥梁，将 Claude 连接到外部模型进行并行分析和审查。

## 工作流程

```
你: /ccg:go 添加带生命周期管理的电机控制器

入口:
  读取 git/项目上下文 + package.xml/colcon/launch/接口
  分类：功能 / L 复杂度 / control / 高风险
  创建 task.json，选择 full-collaborate

full-collaborate 七阶段:
  1. 研究与上下文分析
  2. 多模型方案构思
  3. 详细规划 → 硬停，等待你审批并选择实施模式
  4. 按批准模式实施
  5. 迭代交叉审查与修复
  6. 最终软件验收
  7. 硬件部署准备 → 记录结果、确认后归档
```

计划审批时由你选择 Agent Teams 或外部模型 Builder，引擎不会默选团队。`guided-develop` 同样为七阶段：需求增强、上下文检索、多模型分析、计划审批、实施、含迭代审查的验证、硬件部署准备；实施可选 Claude 或外部模型 Builder。其余五个改代码策略保留精简阶段，在完成前调用同一套 ROS2 验证和部署检查。

ROS2 软件质量门在硬件隔离或仿真配置下执行 `colcon build`、`colcon test`、`colcon test-result --verbose` 和相关 `launch_testing`。部署准备包含默认 dry-run/仿真的部署脚本、只读硬件依赖检查、资源具备时的 Gazebo 验证、交付与回滚说明。缺少 ROS/SDK、必需仿真资源或硬件时标记 **blocked / not run**，不得记作通过；仿真不证明真机安全。

真机激活、电机动作、CAN/串口写、主机权限和安全上限变更均须另行明确授权。部署准备完成不代表机器人已上线。非 ROS2 任务或用户明确跳过部署时记录 `deployment.status: "skipped"`，仍正常归档；跳过部署不等于跳过必需的软件验证。

每一轮，Hook 注入任务状态：

```text
  <ccg-state>
  任务: add-motor-controller (进行中)
  策略: full-collaborate
  阶段: 4-实施
  </ccg-state>
```

## 10 种内置策略

引擎根据任务类型和复杂度自动选择最佳策略：

| 策略 | 适用场景 | 外部模型 | Agent Teams |
|------|---------|:---:|:---:|
| `direct-fix` | 简单 bug，单文件 | — | — |
| `quick-implement` | 小功能，范围明确 | — | — |
| `guided-develop` | 中等功能，需要规划 | 双模型分析/审查 | — |
| `full-collaborate` | 复杂功能，跨模块 | 双模型并行 | 用户选择 |
| `debug-investigate` | 复杂 bug，原因未知 | 双模型诊断 | — |
| `refactor-safely` | 代码重构 | 双模型审查 | — |
| `deep-research` | 技术调研 | 双模型探索 | — |
| `optimize-measure` | 性能优化 | 可选 | — |
| `review-audit` | 代码审查 | 双模型交叉审查 | — |
| `git-action` | commit、rollback、分支 | — | — |

小任务采用精简流程；即使只改一行，ROS2 安全检查也适用。

## 核心能力

### 会话 Hook 与 ROS2 检查

安装器保留同一事件下的用户 Hook，并按秒设置各处理器的超时。

| Hook | 触发时机 | 作用 |
|------|---------|------|
| `workflow-state.js` | 每轮用户消息 | 注入当前任务状态面包屑 |
| `session-start.js` | 会话开始/压缩 | 重新注入完整项目上下文 |
| `subagent-context.js` | Agent/Bash 调用 | 将 spec 直接注入子 agent 的 prompt |
| `skill-router.js` | 每轮用户消息 | 按关键词自动注入域知识 |

`session-guards.js` 由 `subagent-context.js` 在 Bash 调用前按需加载。只有检测到 Claude Code ≥ 2.1.101 才会额外注册 `PostToolUseFailure` 来记录重复失败。所有护栏默认关闭。

### 任务系统 — 持久化生命周期

中等及以上复杂度的任务获得持久化目录：

```
.ccg/tasks/add-motor-controller/
├── task.json         # 状态、策略、阶段、门控
├── requirements.md   # 增强需求
├── plan.md           # 已审批的实施计划
├── context.jsonl     # 子 agent 注入的 spec 文件
├── review.md         # 审查结果
└── research/         # 持久化研究成果
```

### 质量关卡 — 内置安全与质量检查

| 关卡 | 触发条件 |
|------|---------|
| `/ccg:verify-security` | 新模块、安全相关变更 |
| `/ccg:verify-quality` | 变更超过 30 行 |
| `/ccg:verify-change` | 文档同步检查 |
| `/ccg:verify-module` | 模块结构检查 |
| `/ccg:gen-docs` | 自动生成 README + DESIGN |

ROS2 代码变更还须执行上述共用软件与部署质量门。Codex 工作流 Hook 根据任务意图、变更路径和暂存/未暂存差异识别电机/执行器控制、急停、实时循环、CAN/串口写及安全限位，要求独立安全审查。这些提醒不能代替硬件安全系统。

### 领域参考资料

仓库包含 50 份领域 Markdown 文件。npm 分发 14 个领域的 43 份文件，其中包含六个 ROS2 专项领域。`domains/security` 下的 7 份参考资料仅保留在仓库，`verify-security` 检查工具随 npm 包提供。

`架构` · `DevOps` · `AI/MLOps` · `开发语言` · `基础设施` · `移动端` · `数据工程` · `编排` · `ROS2 上层应用` · `ROS2 感知` · `ROS2 控制` · `ROS2 导航` · `ROS2 操作` · `ROS2 硬件`

## 命令

### 12 个核心工作流命令（含 5 个 OpenSpec 命令）

工作流模式与技能选择相互独立。默认兼容技能包另外生成上表的 5 个质量命令和 `/ccg:scrapling`，共 6 个额外入口。选择原生技能后，只为选中的技能注册入口。

| 安装方式 | 质量检查调用示例 |
|---|---|
| 兼容技能包或 Claude Code 插件 | `/ccg:verify-quality` |
| Claude Code 原生技能 | `/ccg-verify-quality` |
| Codex 原生技能 | `$ccg-verify-quality` |

下表列出核心命令。

| 命令 | 说明 |
|------|------|
| `/ccg:go` | **智能入口** — 描述你要做什么，引擎自动处理 |
| `/ccg:commit` | 智能 Conventional Commit |
| `/ccg:rollback` | 交互式回滚 |
| `/ccg:clean-branches` | 清理已合并分支 |
| `/ccg:worktree` | Worktree 管理 |
| `/ccg:init` | 初始化项目 CLAUDE.md |
| `/ccg:context` | 项目上下文管理 |

### OpenSpec 集成

| 命令 | 说明 |
|------|------|
| `/ccg:spec-init` | 初始化 OPSX 环境 |
| `/ccg:spec-research` | 需求 → 约束集 |
| `/ccg:spec-plan` | 零决策可执行计划 |
| `/ccg:spec-impl` | 按规范实施 + 归档 |
| `/ccg:spec-review` | 双模型交叉审查 |

### Legacy 工作流模式（额外 18 个工作流命令）

包括 `/ccg:workflow`、`/ccg:plan`、`/ccg:execute`、`/ccg:frontend`、`/ccg:backend`、`/ccg:analyze`、`/ccg:debug`、`/ccg:optimize`、`/ccg:test`、`/ccg:review`、`/ccg:team` 等。

## 快速开始

**方式 A：完整安装（多模型编排 + 命令 + hooks + binary，推荐）**

```bash
# 安装（交互式向导）
npx ccg-ros2-workflow

# 或非交互式使用默认配置
npx ccg-ros2-workflow init --skip-prompt
```

需要 **Node.js 20+** 和 **Claude Code CLI**。Codex CLI、Grok CLI、Kimi Code CLI 和 Antigravity 为可选（启用多模型功能）。

默认 ROS2 上层应用后端 Antigravity 需要 `agy` 支持 `--output-format stream-json`。选择 Antigravity 时，安装器会检查 `agy --help`，无法确认支持时会给出提示。若缺少该选项，请运行 `agy update`，然后用 `npx ccg-ros2-workflow doctor` 复查。

从包装器 `5.17.0-ros2.3` 起，各后端均不再由包装器自动跳过审批。旧 `--skip-permissions` 和 `CODEAGENT_SKIP_PERMISSIONS` 不再放宽权限。Codex 和 Claude 支持 `--access=read-only`。Antigravity 的 `--access=plan` 仅用于计划，不能保证只读。后端和宿主的实际权限仍需核对。

**方式 B：原生插件（仅技能，零依赖，v3.5.1+）**

只想要 ROS2 领域知识、通用工程参考和质量关卡，不需要多模型编排时：

```bash
claude plugin marketplace add GuYu-001/ccg-ros2-workflow
claude plugin install ccg@ccg
```

技能以 `/ccg:<skill>` 形式调用。无需 npx、无需 binary。多模型命令因含模板占位符不随插件分发，需方式 A。

**Codex 主导模式：** Codex CLI ≥ 0.129 会跳过未信任的 hook，因此 `npx ccg-ros2-workflow codex-mode install` 会在 `~/.codex/config.toml` 的 `[hooks.state]` 中为自己的 `ccg-workflow.py` 记录信任；你的其他 hook 和该文件的其余内容保持原样。撤销方法：在 Codex 中运行 `/hooks`，或执行 `npx ccg-ros2-workflow codex-mode uninstall`。如果安装器提示未能记录信任，请在 Codex 中运行 `/hooks` 手动信任 `ccg-workflow.py`；可用 `npx ccg-ros2-workflow doctor` 检查当前信任状态。

## CLI 命令大全

```bash
npx ccg-ros2-workflow                          # 交互式菜单
npx ccg-ros2-workflow init                     # 交互式安装向导
npx ccg-ros2-workflow update                   # 检查更新并刷新已安装的工作流
npx ccg-ros2-workflow backup create            # 创建配置快照
npx ccg-ros2-workflow backup list              # 列出快照和标识
npx ccg-ros2-workflow backup restore latest    # 预览并确认恢复
npx ccg-ros2-workflow backup prune --keep 20   # 保留最近 20 份
npx ccg-ros2-workflow doctor                   # 环境健康检查
npx ccg-ros2-workflow doctor --json            # 机器可读的诊断报告
npx ccg-ros2-workflow skills list              # 查看目录与原生选择
npx ccg-ros2-workflow status                   # 安装概况
npx ccg-ros2-workflow codex-mode install       # 安装 Codex 主导模式
npx ccg-ros2-workflow codex-mode uninstall     # 卸载 Codex 主导模式
npx ccg-ros2-workflow uninstall                # 卸载 CCG
npx ccg-ros2-workflow config mcp               # 配置 MCP Token
npx ccg-ros2-workflow diagnose-mcp             # 诊断 MCP 问题
```

## 配置

```
~/.claude/
├── commands/ccg/          # 斜杠命令
├── hooks/ccg/             # Hook 脚本（6 个脚本）
├── skills/ccg/            # 兼容模式的全量技能
├── skills/ccg-<slug>      # 已选择的原生技能入口
├── .ccg-skills/           # 原生选择清单与资源缓存
├── rules/                 # 自动触发规则
├── .ccg/
│   ├── config.toml        # 模型路由、MCP、性能配置
│   ├── backups/           # 本地配置快照，卸载后保留
│   ├── engine/            # 10 个策略文件 + 模型路由器
│   └── prompts/           # 七个模型后端的 54 个角色提示词
└── bin/codeagent-wrapper  # 多模型桥接（Go 二进制）
```

### 按后端配置推理强度

在安装向导或菜单中为每个后端选择可用的型号和强度。下面的 `config.toml` 示例让 Codex 在加载 `reviewer.md` 时使用更高的审查强度。省略 `model` 可沿用后端默认型号。手动编辑后需重新生成相关模板。

```toml
[routing.models.codex]
effort = "medium"
reviewEffort = "high"
```

配置变更前会自动保存快照，默认保留 20 份。快照可能含密钥和 shell 配置，请勿分享。恢复只处理清单内的文件。命令、技能目录与包装器需要重新安装。

### 环境变量

在 `~/.claude/settings.json` 的 `"env"` 中设置：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `CCG_GUARDS` | 关闭 | 用逗号组合 `ros2`、`long-command`、`wrapper-concurrency`、`repeat-failure`，或用 `all` |
| `CCG_GUARD_MODE` | `warn` | `warn` 提示，`block` 拒绝命中的调用 |
| `CCG_GUARD_MAX_COLCON` | `4` | `ros2` 检查显式指定的并行编译任务数 |
| `CODEX_TIMEOUT` | `7200` | `1–10000` 按秒处理。更大的整数按毫秒换算，向下取整到秒。无效值或非正数使用默认值 |
| `CODEAGENT_POST_MESSAGE_DELAY` | `5` | 完成后延迟（秒） |
| `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` | 未设置 | 设为 `1` 启用 Agent Teams 并行 |

`ros2` 会检查部分设备写入、激活命令和同名 launch 进程。它只识别部分命令模式。真机操作仍需独立安全审查和用户明确授权。

## 更新 / 卸载

```bash
npx ccg-ros2-workflow@latest update # 更新到最新版
npx ccg-ros2-workflow doctor     # 更新后健康检查
npx ccg-ros2-workflow uninstall  # 移除工作流，保留快照
```

## 致谢

- [stellarlinkco/myclaude](https://github.com/stellarlinkco/myclaude) — codeagent-wrapper 灵感来源
- [UfoMiao/zcf](https://github.com/UfoMiao/zcf) — Git 工具参考
- [mindfold-ai/Trellis](https://github.com/mindfold-ai/Trellis) — Hook 状态注入模式
- [ace-tool](https://linux.do/t/topic/1344562) — MCP 代码检索

## 贡献者

<!-- readme: contributors -start -->
<table>
<tr>
    <td align="center"><a href="https://github.com/fengshao1227"><img src="https://avatars.githubusercontent.com/fengshao1227?v=4&s=100" width="100;" alt="fengshao1227"/><br /><sub><b>fengshao1227</b></sub></a></td>
    <td align="center"><a href="https://github.com/SXP-Simon"><img src="https://avatars.githubusercontent.com/SXP-Simon?v=4&s=100" width="100;" alt="SXP-Simon"/><br /><sub><b>SXP-Simon</b></sub></a></td>
    <td align="center"><a href="https://github.com/RebornQ"><img src="https://avatars.githubusercontent.com/RebornQ?v=4&s=100" width="100;" alt="RebornQ"/><br /><sub><b>RebornQ</b></sub></a></td>
    <td align="center"><a href="https://github.com/Sakuranda"><img src="https://avatars.githubusercontent.com/Sakuranda?v=4&s=100" width="100;" alt="Sakuranda"/><br /><sub><b>Sakuranda</b></sub></a></td>
    <td align="center"><a href="https://github.com/Mriris"><img src="https://avatars.githubusercontent.com/Mriris?v=4&s=100" width="100;" alt="Mriris"/><br /><sub><b>Mriris</b></sub></a></td>
    <td align="center"><a href="https://github.com/23q3"><img src="https://avatars.githubusercontent.com/23q3?v=4&s=100" width="100;" alt="23q3"/><br /><sub><b>23q3</b></sub></a></td>
    <td align="center"><a href="https://github.com/MrNine-666"><img src="https://avatars.githubusercontent.com/MrNine-666?v=4&s=100" width="100;" alt="MrNine-666"/><br /><sub><b>MrNine-666</b></sub></a></td>
</tr>
<tr>
    <td align="center"><a href="https://github.com/GGzili"><img src="https://avatars.githubusercontent.com/GGzili?v=4&s=100" width="100;" alt="GGzili"/><br /><sub><b>GGzili</b></sub></a></td>
</tr>
</table>
<!-- readme: contributors -end -->

## 联系

问题反馈请提交 [GitHub Issues](https://github.com/GuYu-001/ccg-ros2-workflow/issues)。

## Star 历史

[![Star History Chart](https://api.star-history.com/svg?repos=GuYu-001/ccg-ros2-workflow&type=timeline&legend=top-left)](https://www.star-history.com/#GuYu-001/ccg-ros2-workflow&type=timeline&legend=top-left)

## 许可证

MIT

---

v3.8.0-ros2.3 | [Issues](https://github.com/GuYu-001/ccg-ros2-workflow/issues) | [Contributing](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/CONTRIBUTING.md)
