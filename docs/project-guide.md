# CCG 项目手册

本文以 CCG-ROS2 为主线，对照上游 CCG，讲解从安装、分工、实施到验证和维护的完整流程。版本基线为 2026-12-28 核对的 `3.8.0-ros2.2`。改进提案单列在[优化路线图](./optimization-roadmap.md)。

[第一次使用](#start) · [命令速查](#commands) · [模型与角色](#models) · [双机器人案例](#case) · [排障](#diagnostics) · [版本核对](#release)

<a id="overview"></a>

## 01 CCG 解决什么问题

一个团队要给机器人增加第二套激光雷达显示。负责驱动的人看发布端，负责应用的人看 launch 和 RViz。双方都能说自己的配置正确，却可能在看两个不同的话题。CCG 的价值在于让两边基于**同一个需求、同一组接口和同一份验收记录**工作。

Claude Code 通常负责组织任务。它读项目、判断任务规模，决定是否请其他模型分析，再向用户提交计划。复杂任务能把计划、审查意见和验证结果留在项目里，下次会话可以接着查。一个说明文字的小改动则可以直接处理。

### 两个仓库怎样分工

| 维度 | 上游 ccg-workflow | ROS2 版 ccg-ros2-workflow |
| --- | --- | --- |
| 本次对照 | `3.8.6` · `3192921` | `3.8.0-ros2.2` · `19e9915` |
| 面向对象 | 通用软件开发，按前端、后端分工 | 保留通用开发，增加 ROS2 上层应用、底层控制分工 |
| 共用设计 | 智能入口、10 种策略、任务记录、Hook、Go 包装器 | 沿用这些机制，加入包拓扑、接口、仿真和部署检查 |
| 命令入口 | `npx ccg-workflow`，包内命令 `ccg` | `npx ccg-ros2-workflow`，同名命令 |
| 运行时声明 | Node `^22.22.2`、`^24.15.0` 或 `>=26` | 已打包 CLI 要求 Node `>=20` |
| 包装器 | `5.17.0` | `5.17.0-ros2.2`，本仓库提供独立下载件 |

**选用建议**　维护机器人项目或开发其配套服务时，优先使用 ROS2 分支。两边的版本号独立演进。两套安装器都涉及用户级 Claude 目录，对照试用建议用两个独立的测试环境。

### 先分清三个结果

- **装好工具**意味着命令、配置和所选模型的程序可被发现。账号、额度及远程调用仍需独立验证。
- **完成代码**要有改动清单和测试依据。CCG 本身不提供 ROS 发行版、驱动、仿真模型或设备。
- **准备好部署**表示方案和检查项已交付。设备是否实际运行、由谁授权、通过了哪些检查，需要分别记录。

基线可查 [上游源码](https://github.com/fengshao1227/ccg-workflow/tree/3192921a0add1f27869b17bcdb93c03f235cb80d)、[ROS2 版源码](https://github.com/GuYu-001/ccg-ros2-workflow/tree/19e99159f6aa48ced76c1414283659a2944088b6) 和 [npm 指定版本](https://www.npmjs.com/package/ccg-ros2-workflow/v/3.8.0-ros2.2)。

<a id="architecture"></a>

## 02 从一句需求到一次交付

用户在终端运行安装器，在项目会话中提出需求。中间有四种不同的机制，排障时先判断是哪一层出了问题。

| 层次 | 实际职责 | 最先查看的位置 |
| --- | --- | --- |
| 安装器 | TypeScript CLI 写配置、渲染模板、安装技能和检查包装器 | `src/cli-setup.ts`、`src/commands/`、`src/utils/installer.ts` |
| 编排规则 | 主控读取 Markdown，判断任务类型、选择策略、安排审批和审查 | `templates/commands/go.md`、`templates/engine/` |
| 会话事件 | Node.js 或 Python 脚本在特定时点提供状态、上下文和提示 | `templates/hooks/`、`templates/codex/hooks/` |
| 外部执行 | Go 程序读取角色文件，启动所选模型 CLI，收集输出和会话标识 | `codeagent-wrapper/`、`templates/prompts/` |

### 一条典型路径

1. **识别范围。** 主控检查 Git 状态、语言和项目结构。遇到 ROS2，进一步检查包、节点、接口和启动配置。
2. **选择策略。** 类型与复杂度给出起点，风险决定是否需要更严格的审查。适用时先创建任务目录。
3. **拆分工作。** 上下层使用同一份接口信息。主控解决建议中的冲突，写出改哪些文件、怎样测试、哪些动作要单独批准。
4. **批准后实施。** 按策略选择执行者。执行者变更文件，主控检查差异并收集测试、审查及尚未验证的项目。
5. **确认交付。** 项目可沉淀规范、归档任务和组织 Git 提交。发布 npm、部署文档站和操作设备各有独立流程。

### 三个位置要分开看

- **仓库源码**包含可维护的安装器和模板。改了源码要重建或重新安装，已安装的副本才可能改变。
- **用户目录**的 `~/.claude/.ccg/` 保存配置、引擎、角色和备份。命令、事件脚本、技能、包装器分别位于 `~/.claude/` 下的不同子目录。
- **项目目录**的 `.ccg/tasks/` 保存任务，`.ccg/spec/` 保存工程约定，按需启用的 `.context/` 保存决策历史。三者可以分别存在。

> **判断依据**　Markdown 定义模型应遵循的流程。脚本能执行部分检查，文件权限、宿主审批、CI 和设备隔离仍各自生效。排障时应先查看实际文件、命令退出码和日志。

<a id="start"></a>

## 03 第一次使用

**已有安装先用 `status` 查看当前状态。** 新用户准备 Node.js 20 或更高版本、Git 和 Claude Code。默认多模型路线还会使用 Codex CLI 和 Antigravity CLI，分别确认能在当前账户下工作。仅使用打包版 CLI 时无须自己编译 Go。

### 在终端确认版本

```bash
node --version
npm view ccg-ros2-workflow dist-tags.latest
npx ccg-ros2-workflow@3.8.0-ros2.2 --version
```

第二行查询当前发布指针，第三行固定手册对应的 CLI。选择交互安装可运行 `npx ccg-ros2-workflow@3.8.0-ros2.2`，在菜单中设置上下层模型及技能。已有安装的升级和备份见[第 15 节](#maintenance)。

### 在干净环境复现默认安装

```bash
npx ccg-ros2-workflow@3.8.0-ros2.2 init --lang zh-CN --skip-prompt --skip-mcp
npx ccg-ros2-workflow@3.8.0-ros2.2 status
npx ccg-ros2-workflow@3.8.0-ros2.2 doctor --json
```

这会写入当前用户的配置，默认目录为 `~/.claude/`。`--skip-mcp` 跳过可选检索服务。默认包装器从 GitHub 对应版本下载。已有安装会沿用部分配置，结果可能不同。

本次用公开 npm 包、空白用户目录和预置的已核验 macOS ARM64 包装器试装。默认得到 **18 个命令、6 个脚本、5 个事件处理器、4 类事件**。诊断返回 0 项失败、2 项警告，分别为兼容技能和未配置 MCP。未请求在线模型。

### 在项目目录启动 Claude Code

开启新会话后输入下列请求。这里有意先让主控解释现有代码，避免第一次使用就修改业务文件。

```text
/ccg:go 只读分析本项目的入口和数据流。列出源码依据和未确认项。
不要修改业务文件、提交代码、调用外部模型或运行设备相关命令。
```

核对输出能否指向真实文件、区分事实与推断。若严格要求目录零写入，先用副本试验。中等以上任务可能创建 `.ccg/tasks/` 元数据，宿主也可能保存会话记录。

<a id="cli"></a>

## 04 终端命令和主控模式

本节表格省略前缀 `npx ccg-ros2-workflow@3.8.0-ros2.2`。例如表中的 `status` 在终端运行，`/ccg:go` 则在 Claude Code 会话中输入。

| 子命令 | 何时使用 | 需要留意 |
| --- | --- | --- |
| 留空或 `menu` | 进入交互菜单，管理安装、路由、服务和技能 | 可用 `--lang zh-CN` |
| `init` 或 `i` | 安装或重新生成用户级工作流 | `--force` 可能覆盖手工编辑 |
| `status` | 查看版本、命令、模型、包装器和任务概况 | 在目标项目目录运行 |
| `doctor --json` | 按检查项定位故障 | 有失败时退出码为 1，警告单列 |
| `skills` | 管理原生技能 | 默认目标为 Claude，Codex 需另选 |
| `config mcp` | 配置可选的代码检索等服务 | 服务凭据留在本机 |
| `diagnose-mcp`、`fix-mcp` | 排查 MCP 配置，后者修复 Windows 命令包装 | 修复会写配置 |
| `backup`、`update` | 保存配置快照、交互升级 | 升级在交互终端执行 |
| `codex-mode` | 安装或卸载 Codex 主导模式 | 与仅装 Codex 技能不同 |
| `uninstall` | 非交互卸载默认 Claude 安装 | 先核对路径和备份，勿作试探命令 |

### 谁负责组织工作

**Claude 主控。** 默认由 Claude 组织任务。如暂时没有两个外部 CLI，可在初始化时选择 `--frontend claude --backend claude`。按模型路由模板，这种组合使用 Claude 原生 Agent 分担工作，不经包装器调用外部 CLI。报告应注明来自同一模型的不同上下文。

**Codex 主控。** 单独运行以下操作后，在 Codex 会话里用自然语言交代目标。主导模式使用自己的规则和 Python 3 Hook，模板要求小任务也保留记录。

```bash
npx ccg-ros2-workflow@3.8.0-ros2.2 codex-mode install
npx ccg-ros2-workflow@3.8.0-ros2.2 doctor --json
```

安装器管理 `~/.codex/AGENTS.md` 中的 CCG 区块、`hooks.json`、Hook 信任、版本标记和研究、实施、审查三份代理配置。两套主控并存时，本次实测 `mode` 为 `both`。移除这组集成用 `codex-mode uninstall`。

<a id="commands"></a>

## 05 会话中的 12 个核心命令

日常需求先用 `/ccg:go`。已经知道自己在做项目初始化、规范管理或 Git 操作时，可以直接选择下表对应的入口。

| Claude Code 命令 | 适用场景和结果 |
| --- | --- |
| `/ccg:go` | 用自然语言描述目标，按任务类型、范围、领域和风险选择策略 |
| `/ccg:init` | 扫描项目并生成或更新根目录和模块级 `CLAUDE.md` 索引 |
| `/ccg:context` | 用 `init` 初始化决策记录，`log` 补备注，`show` 和 `history` 查询 |
| `/ccg:spec-init` | 检查并初始化 OpenSpec 环境，可能涉及安装额外 CLI |
| `/ccg:spec-research` | 把需求转成约束和可验证条件，准备变更提案 |
| `/ccg:spec-plan` | 消除实现歧义，拆成可以执行和检查的步骤 |
| `/ccg:spec-impl` | 按已确认的规范实施、复核并处理归档 |
| `/ccg:spec-review` | 独立比对规范、实现和风险，可在实施前后调用 |
| `/ccg:commit` | 读取 Git 差异，建议拆分、生成提交说明并按流程提交 |
| `/ccg:worktree` | `list` 查看，`add` 新建，`migrate` 迁移，`remove` 和 `prune` 清理 |
| `/ccg:clean-branches` | 识别已合并或陈旧分支，默认预览。远程分支另行选择 |
| `/ccg:rollback` | 选择分支和目标历史，预览 `revert` 或 `reset` 的影响 |

### 三个常见混淆

**安装和建档。** 终端 `init` 配置这台电脑。会话 `/ccg:init` 为当前项目写说明。可选的 `/ccg:context init` 又是一套决策记录。

**预览和提交。** 仅想要提交说明时，用 `/ccg:go 只读查看暂存区并草拟提交说明，不执行 Git 写操作`。清理和回退可显式加 `--dry-run`。模板可能先同步远端引用，使用前检查当前分支和未保存改动。

**旧命令和兼容技能。** 初始化向导中的“旧版兼容”另加 18 个工作流入口，与兼容技能产生的 6 个命令是两个独立选项。旧工作流包括 `workflow`、`plan`、`execute`、`frontend`、`backend`、`codex-exec`、`feat`、`analyze`、`debug`、`optimize`、`test`、`review`、`enhance`、`team` 及 `team-research`、`team-plan`、`team-exec`、`team-review`，均使用 `/ccg:` 前缀。

<a id="routing"></a>

## 06 智能入口怎样选择策略

以 Claude 主控的 `/ccg:go` 为准。主控先读 Git 状态、项目清单和相关源码，再区分**做什么、改多大、属于哪一层、失败会有什么后果**。你可以要求它先给出理由，再调整选择。

| 任务 | S 小范围 | M 单模块 | L 或 XL 跨模块 |
| --- | --- | --- | --- |
| 修复故障 | `direct-fix` | `debug-investigate` | `debug-investigate` |
| 新增功能 | `quick-implement` | `guided-develop` | `full-collaborate` |
| 重构 | `direct-fix` | `refactor-safely` | `refactor-safely` |
| 调研 | `deep-research` | `deep-research` | `deep-research` |
| 性能优化 | `optimize-measure` | `optimize-measure` | `optimize-measure` |
| 审查 | `review-audit` | `review-audit` | `review-audit` |
| Git 操作 | `git-action` | `git-action` | `git-action` |

### 怎样估计范围

- **S** 通常是单文件、少于 30 行且边界明确的修改。比如纠正一个显示标签。
- **M** 通常涉及同一模块的 2 至 5 个文件。比如增加一个可选显示参数和对应测试。
- **L** 通常覆盖至少 5 个文件且跨模块。比如同时协调发布端、启动入口和可视化配置。恰好 5 个文件时，要看是否跨模块。
- **XL** 包括架构、接口或数据结构变化。比如修改自定义消息并迁移多个消费者。模板要求不确定时选高一级。

### 风险可以改变路线

低风险通常可逆且已有测试。修改现有行为至少应说明回归风险。API 契约、认证、迁移及涉及执行器、联锁、实时循环、设备写入或安全限值的变更属于高风险信号。即使只有一行，也应独立评估。

按照入口规则，高风险且当前策略没有外部审查时要升级，例如 `direct-fix` 升至 `debug-investigate`。以“审查”“回滚”等开头可能直接进入专门路线。“直接做”等短语会缩短分析，不应拿来取得设备操作授权。

> **判断是否选对**　“为什么慢”需要基线、复现和同条件复测。“比较两种实现”需要约束和取舍。两者都涉及性能，前者通常走 `optimize-measure`，后者更适合 `deep-research`。

<a id="phases"></a>

## 07 哪些步骤要停下来等人

中等功能和复杂功能都有七个阶段。审批发生在不同位置。调试、调研、审查和小修使用各自的流程，不能用同一张七阶段表套在所有请求上。

| 阶段 | guided-develop · 中等功能 | full-collaborate · 复杂功能 |
| --- | --- | --- |
| 1 | 澄清需求、边界和验收条件 | 研究项目及需求完整度 |
| 2 | 检索相关上下文 | 上下层并行提出方案 |
| 3 | 多视角分析 | **详细规划，等待批准和执行者选择** |
| 4 | **制定计划，等待批准和执行者选择** | 按范围实施，检查并行写入边界 |
| 5 | 按批准的计划实施 | 审查、修正并复验 |
| 6 | 迭代审查，记录软件验证 | 最终验收，汇总差异与未验证项 |
| 7 | 记录部署准备、跳过或阻塞 | 同样按部署协议记录结果 |

### 审批时看四件事

1. **范围。** 列出允许修改的包和文件。跨层时明确谁负责共享接口，避免并行改同一文件。
2. **执行者。** 中等功能可由 Claude 或外部模型写代码。完整协作可选择 Claude Agent Teams 或外部模型。模板标有 `HARD STOP` 时需要用户答复。
3. **验证。** 明确原问题怎样复现、什么结果算修复、如何证明旧用法仍可用。测试资源缺失时先写明影响。
4. **边界。** 将改代码、提交 Git、发布和操作设备分别约定。批准一份代码计划只覆盖这份计划授权的动作。

### 一条可直接使用的审批回复

```text
同意第 2 版计划，由 Claude 实施。只改 scope_view 的 launch、显示配置
和测试。保留单机默认行为。禁止接入设备、提交或推送。若发现要改驱动，
先列证据和新增范围，暂停等我决定。
```

迭代审查协议最多 3 轮。记录每轮发现、修复和复测，仍未收敛时返回规划，保留未解决项。任务收尾可以提炼项目规范并归档。部分模板包含归档提交步骤，要求只读或暂不提交时应在任务开头说明。

<a id="models"></a>

## 08 模型、角色和包装器

`frontend` 和 `backend` 是工作分工。默认前者为 Antigravity，负责 Python 节点、launch、参数、界面和仿真集成。后者为 Codex，负责 C++ 节点、驱动、实时循环和控制接口。Claude 汇总冲突，必要时请用户裁决。

### 角色怎样随阶段切换

| 角色文件 | 期望输出 |
| --- | --- |
| `analyzer.md`、`architect.md` | 找出事实、依赖和约束，比较方案与接口边界 |
| `debugger.md`、`optimizer.md` | 可复现的假设、测量基线、修复后对照 |
| `builder.md` | 在批准范围内实施，交付文件差异和验证记录 |
| `tester.md`、`reviewer.md` | 独立设计检查，按影响列出问题、证据和遗留风险 |
| `frontend.md` | 部分后端额外提供的上层应用角色 |

包内有 Codex、Antigravity、Claude、OpenCode、Kimi、Gemini、Grok 七组提示词。每组七个通用角色，另有五份上层角色，共 **54 份**。角色文件数与单次启动的模型数无关。若两个视角实际共用同一后端，报告要标明来源。

### 配置一次调用

优先从菜单选择型号和强度。以下为 `~/.claude/.ccg/config.toml` 的局部示例，已有同名表时合并字段。手改后要备份自定义模板并重新生成相关配置。

```toml
[routing.models.codex]
effort = "medium"
reviewEffort = "high"
```

包装器先判断任务中是否指定 `reviewer.md`，再把 `ROLE_FILE` 指向的角色内容注入任务。因此，仅在文字里写“请审查”未必选中 `reviewEffort`。OpenCode 的型号沿用所配提供商的 `provider/model`。实际支持的强度取决于后端。

### 调用缓慢时查哪里

`codeagent-wrapper` 支持标准输入、`resume` 续接会话、`--parallel` 任务并行、`--progress` 进度和 `--lite` 关闭 Web UI。`CODEAGENT_MAX_PARALLEL_WORKERS` 控制一次并行执行的工作数。`CODEX_TIMEOUT` 默认 7200 秒，1 至 10000 以秒计，更大的整数按旧版毫秒解释。先核对单位和会话 ID，再决定是否重试。

有关实际调用权限，请在使用外部执行者前阅读[第 13 节](#boundaries)。角色是工作指令，能否写入文件由执行环境共同决定。

<a id="skills"></a>

## 09 技能的三种装法

先选宿主，再决定需要完整工作流，还是只需要几个工具。以下三种入口外观相似，来源和维护方式不同。

| 形式 | 入口示例 | 范围 |
| --- | --- | --- |
| 完整安装的兼容技能 | `/ccg:verify-quality` | 在核心命令之外生成 6 个命令，兼容资料在 `~/.claude/skills/ccg/` |
| CLI 选择的原生技能 | Claude 用 `/ccg-ros2-control`，Codex 用 `$ccg-ros2-control` | 只暴露选择的入口。资源在受管的版本化缓存中 |
| Claude 插件市场 | `/ccg:ros2-control` | 单独分发技能，完整引擎、工作流 Hook 和包装器需另装 |

### 安装一组常用技能

以下用 macOS 或 Linux 的反斜线续行。其他终端可把续行合为一行并去掉反斜线。

```bash
npx ccg-ros2-workflow@3.8.0-ros2.2 skills catalog
npx ccg-ros2-workflow@3.8.0-ros2.2 skills install \
  ros2-upper-app ros2-perception verify-quality
npx ccg-ros2-workflow@3.8.0-ros2.2 skills list --installed --json
npx ccg-ros2-workflow@3.8.0-ros2.2 skills install verify-quality --target codex
```

本次试装从兼容技能切换到前三项后，核心命令仍有 12 个，Claude 的 3 个原生入口均显示 `healthy`。Codex 单独安装了 1 个。原生入口分别位于 `~/.claude/skills/` 和 `~/.agents/skills/`。列表只统计当前宿主的受管原生入口，兼容安装时空列表是可能的。

### 21 项目录怎样理解

- **14 个领域**包括六个 ROS2 专项，以及 `ai`、`architecture`、`data-engineering`、`development`、`devops`、`infrastructure`、`mobile` 和 `orchestration`。
- **5 个工程工具**包括 `gen-docs` 和 `verify-change`、`verify-module`、`verify-quality`、`verify-security`。
- **其余两项**为 `multi-agent` 协作和 `scrapling` 网页资料提取。兼容模式额外生成的命令是五个工程工具与 `scrapling`。

首次完整安装也能用 `init --skills ros2-control,verify-quality` 指定集合。`all` 全选，`none` 清空受管选择。后续用 `skills update` 或 `skills remove 名称` 管理，可加 `--target codex`。插件由插件市场独立管理，避免重复安装同名入口。

<a id="tasks"></a>

## 10 下一次会话如何接上进度

Claude 智能入口对 M 及以上、非 `git-action` 的任务要求在项目下创建目录。S 级默认跳过。Codex 主导模式按其自身模板对小任务也建档。记录由执行者写入，Hook 负责读取和提示。

| 项目内文件 | 记录内容与用途 |
| --- | --- |
| `.ccg/tasks/<任务>/task.json` | 任务、分支、策略、风险、阶段、待确认事项和下一步 |
| `context.jsonl` | 每行一个引用，包含路径、原因及可选角色范围 |
| `plan.md`、`review.md` | 实施边界和审查发现，对应阶段按需生成 |
| `validation.md`、`deployment.md` | 软件验证与部署准备分开留证 |
| `.ccg/tasks/archive/YYYY-MM/` | 已结束任务的归档位置，终态由 `status` 标识 |

### Claude 侧的 4 类事件

| 事件 | 行为 |
| --- | --- |
| `SessionStart` | 启动、清空或压缩后提示项目、分支、模型与当前任务 |
| `UserPromptSubmit` | 两个处理器分别补充任务进度、路由匹配的技能或模型动作 |
| `PreToolUse` | 在 Bash 或 Agent 调用前按角色选择上下文，并检查已启用的护栏 |
| `PostToolUseFailure` | 记录符合条件的 Bash 失败，供重复失败检查使用 |

默认安装中的第六个脚本 `task-utils.js` 是共享工具。兼容模式的领域摘要最多选两项，总预算 8000 个字符。原生模式由宿主发现已安装技能。给 `context.jsonl` 增加角色范围时，可参考下列一行。

```json
{"file":"src/scope_view/config/view.yaml","reason":"核对话题","roles":["implement","review"]}
```

### 任务提示不对时

先比对当前分支、任务名、`status`、`gate` 和 `nextAction`。JS Hook 连续三次看到相同阶段和下一步会提示循环。用户仍在审批时，先核实等待原因。存在多个未完成任务时，当前实现可能按目录名选中旧任务，应明确指定本次任务路径，必要时分开工作树。

`.ccg/spec/` 适合保存可复用的项目约定。`.context/` 适合保存“为什么做这个选择”。归档前检查文件是否包含本机路径、敏感输入或无关改动。

<a id="domains"></a>

## 11 六个 ROS2 专项怎样配合

从项目的实际包结构出发。一个仓库可能同时包含 Web 控制台和 ROS2 工作空间。出现 `package.json` 后仍需检查 `src/` 中的 `package.xml`，结合 `ament_cmake`、`ament_python`、`CMakeLists.txt` 或 `setup.py` 判断。单有一个 `src/` 目录不足以确认 ROS2。

| 领域技能 | 先看哪些材料 | 可要求 CCG 交付什么 |
| --- | --- | --- |
| `ros2-upper-app` | launch、参数 YAML、rclpy、RViz、Gazebo | 启动顺序、参数来源与覆盖关系表 |
| `ros2-perception` | 雷达、相机、点云处理、传感器消息 | 发布端和消费端对照，含时间戳、坐标系和 QoS |
| `ros2-navigation` | Nav2、SLAM、定位、代价地图、行为树 | 地图到定位和规划的依赖图，失败复现条件 |
| `ros2-manipulation` | MoveIt、URDF、SRDF、规划组、关节轨迹 | 模型、规划配置和关节名称的一致性清单 |
| `ros2-control` | 控制器、硬件接口、生命周期、实时循环 | 状态切换和异常处理路径，列出待验证条件 |
| `ros2-hardware` | 串口、CAN、I²C、SPI、设备权限和驱动 | 依赖清单、模拟传输方案和离线排查记录 |

### 多个包如何共享一份事实

**界定工作空间。** 写清根目录、发行版、已加载的环境和叠加层。可在工作空间根目录用 `colcon list` 列包。缺少工具时从源码清单整理，并注明命令未运行。不要从生成目录猜测当前实现。

**建立接口清单。** 记录哪些节点发布或消费 Topic、Service、Action，接口类型、重映射、命名空间和 QoS 分别来自哪里。涉及坐标变换和时序时，再记录 tf2、时钟、生命周期及回调并发关系。

**限定材料范围。** 上层技能附带 launch、参数、Python 节点、RViz 和仿真专题资料。只载入任务所需的部分。原生技能未安装时说明缺口，仍可继续阅读项目源码。

> **示例**　“导航看不到激光数据”先交给感知和导航视角核对输入输出，再让上层视角检查启动文件最终采用哪份配置。只有证据指向驱动，才把范围扩展到硬件层。

<a id="case"></a>

## 12 实例 · 双机器人只显示一路激光

以下为虚构的离线教学案例。假设 `scope_view` 包在单机模式正常，增加第二个仿真实例后，两个窗口显示同一路数据。任务目标是恢复两个独立视图，同时保留旧的单机用法。

### 第一步 · 先找证据

```text
/ccg:go 只读排查 scope_view 的双实例显示。对照两个实例从 launch
参数到最终订阅话题的映射。列出文件位置、尚未排除的解释和最小测试。
仅使用源码及已有离线记录，不启动设备，不修改代码，不提交。
```

假设读到了下表中的信息。此时可以提出优先排查的方向，还不能断定根因。尤其要区分模板默认值、覆盖值和运行时实际值。

| 核对项 | 实例 A | 实例 B |
| --- | --- | --- |
| 离线记录里的发布话题 | `/a/scan` | `/b/scan` |
| 显示配置里的订阅值 | `/a/scan` | `/a/scan` |
| 要求的对应关系 | A 只显示 A | B 只显示 B |

**分工。** 底层视角核对消息类型、发布记录和 QoS。上层视角追踪哪个启动参数或配置文件决定了订阅值。若最终话题已经匹配，应继续检查坐标系、时间和显示过滤条件，不要仅凭字符串差异修改驱动。

### 第二步 · 把计划写成可验收的要求

```text
/ccg:go 给 scope_view 增加按实例选择显示话题的能力，旧默认值不变。
先给计划和反例。限定 launch、显示配置和相关测试，未经确认不改驱动。
使用离线数据，跳过硬件部署，不提交。
```

若局限在单模块的少量文件，通常可走 `guided-develop`。如果连消息定义与其他包也要改，应重新评估范围。审批后至少验证单机默认、双实例分离、错误映射三个场景。用内容不同的两组样本，确认交换输入时测试会失败。

### 第三步 · 要求给出结果边界

交付中列出所改文件、实际执行命令、对照结果和日志。若只完成配置检查，结论应写成“配置已分开，运行时订阅待验证”。缺少 ROS 环境时，把补测条件写入 `validation.md`。按本例用户要求，部署记为 `skipped`。

<a id="boundaries"></a>

## 13 验证、护栏与执行权限

先确认测试内容和环境已经过审查，且与真实设备隔离。以下仅展示仓库 `phase-guide.md` 中的软件验证次序，以示例包 `scope_view` 为名。实际运行时换成真实的受影响包，并包含接口的下游消费者。

```bash
colcon build --packages-up-to scope_view
colcon test --packages-select scope_view
colcon test-result --verbose
```

### 三份结论分别填写

| 范围 | 证据 | 未完成时怎样写 |
| --- | --- | --- |
| 软件 | 工作空间、ROS 环境、目标包、退出码、测试数量与日志 | 缺 SDK 或构建失败写明原因。测试进程启动成功后仍要看汇总 |
| 仿真 | 运行场景、模拟输入、节点状态、接口和预期结果 | 缺模型或未启动记 `not run`，注明补测条件 |
| 部署与真机 | 准备清单、授权范围、执行记录与待验证项 | 用户跳过记 `skipped`，必要条件不足记 `blocked` |

第七阶段的 `deployment.status = completed` 表示部署准备完成。只有真机实际验证记录才能支持相应的设备结论。软件受阻时应停止设备激活。按项目协议，涉及设备写入和激活必须独立审查并单独取得用户明确授权。

### Claude 会话护栏

可将下面的字段合并到 `~/.claude/settings.json` 已有的 `env` 对象中。不要覆盖其他设置。护栏默认关闭。

```json
{
  "CCG_GUARDS": "ros2,wrapper-concurrency,repeat-failure",
  "CCG_GUARD_MODE": "warn",
  "CCG_GUARD_MAX_COLCON": "4"
}
```

`warn` 发出提醒，`block` 拒绝匹配的调用。另有 `long-command` 检查长命令。测试中模拟 12 个并行编译任务，阈值 4 时两种模式分别返回提示和拒绝。检查只覆盖部分命令形式，内部错误可能直接放行。

> **两层权限要分别核对。** 安装器默认不新增 Bash 放行规则。此版本包装器调用 Codex 默认会要求跳过审批和沙箱，`CODEX_REQUIRE_APPROVAL=true` 可取消该默认参数。直接通过包装器调用 Claude 另有独立的跳过权限参数。请在隔离环境核对实际调用，避免向分析任务提供设备或发布凭据。

<a id="quality"></a>

## 14 通用项目、质量检查和 OpenSpec

CCG 也能用于机器人之外的项目。以“给日志查看器增加 CSV 导出”为例，先写清筛选范围、列顺序、编码、空数据和错误处理，再选择实施方式。

```text
/ccg:go 给日志查看器增加 CSV 导出。只导出当前筛选结果，保留列顺序。
先找现有导出组件和测试，说明空数据、逗号、引号、换行的处理。先给计划。
```

如果只改一个模块，可用中等功能流程。若多个客户端共同消费同一导出格式，适合先固化约定，再分工实现。

### 什么时候启用 OpenSpec

1. 用 `/ccg:spec-init` 检查 OpenSpec 环境。模板中可执行程序名为 `openspec`，可能安装额外依赖。
2. 用 `/ccg:spec-research` 收集现有消费者、兼容要求和未决问题。`/ccg:spec-plan` 把约束变成具体任务和反例。
3. 审批后用 `/ccg:spec-impl` 实施，用 `/ccg:spec-review` 独立比对接口、实现和测试。审查也可提前用于评估提案。

### 五个工具各回答一个问题

| 工具 | 适合回答 | 仍需补充 |
| --- | --- | --- |
| `gen-docs` | README 和 DESIGN 有没有基本结构 | 真实命令、设计取舍和限制 |
| `verify-module` | 模块结构、必要文档是否完整 | 真实安装、导入和调用 |
| `verify-change` | 变更影响哪些文件，文档是否同步 | 下游兼容与业务回归 |
| `verify-quality` | 支持的代码文件是否触发质量规则 | 先核对扫描数，再看具体告警 |
| `verify-security` | 规则是否发现需要复查的风险线索 | 人工判断、项目已有检查及授权边界 |

**实际限制。** 当前 `verify-quality` 的文件清单包含 `.cpp` 和 `.py`，未包含 `.hpp` 和 `.yaml`。本次将后两类文件单独放入测试目录，得到 `files_scanned = 0`、`passed = true`。此时应记录“未覆盖”，并按文件类型补充已有编译、配置或接口测试。

回到 CSV 示例，最终应以含逗号、引号、换行及空集的样本验证导出内容。通用扫描只能补充这种面向需求的验收。

<a id="maintenance"></a>

## 15 更新、备份和回退

升级前先确认目标版本、当前主控和技能模式。用户目录的配置快照、项目源码的 Git 历史、工作流模板的自定义副本解决不同问题，分别保留。

### 一次可追溯的升级

```bash
npm view ccg-ros2-workflow dist-tags.latest
npx ccg-ros2-workflow@3.8.0-ros2.2 backup create --json
npx ccg-ros2-workflow@3.8.0-ros2.2 backup list --json
```

记下快照 ID，并单独保留改过的技能、命令和角色。确认 `latest` 是想要的版本后，在交互终端运行以下两行。`update` 面向最新版本，固定调用它的 CLI 版本也不等于固定更新目标。

```bash
npx ccg-ros2-workflow@latest update
npx ccg-ros2-workflow@latest doctor --json
```

已启用 Codex 主导模式时可重新运行 `codex-mode install` 刷新。Codex 原生技能另用 `skills update --target codex` 更新。旧插件由宿主更新。使用自定义 `--install-dir` 时，先核对各命令的目标目录，当前更新和卸载路径主要面向默认安装。

### 恢复前确认覆盖范围

- `~/.claude/.ccg/backups/` 默认保留最近 20 份配置快照。相同配置可能复用已有快照。清理命令是 `backup prune --keep 20`，执行前先核对保留数。
- 快照按清单包含部分 Claude、Codex、Gemini、MCP 和 shell 文件。它们可能含密钥和个人规则。不要随项目提交或上传。
- 交互式 `backup restore <ID>` 先展示变更计划，确认后可能创建、替换或删除清单内的文件。恢复前保存当前状态。本次用临时目录修改一份配置再恢复，文件与备份前逐字节一致。
- 自定义冲突文件可能另存于 `preserved-*`，需手动比较。源码、完整命令树、技能资源、模型缓存和包装器不在配置快照内。必要时按目标版本重新安装。

### 旧版迁移

`/ccg:hi` 和改写会话的工具已退出当前分发。迁移保留无法确认归属的旧文件，先检查诊断提示。`--allow-wrapper` 会按包装器绝对路径放行其调用参数。`--remove-legacy-wrapper-permissions` 会移除三类历史匹配项，包括自行添加的同名规则，需先核对 `permissions.allow`。

<a id="diagnostics"></a>

## 16 排障时从哪里查起

先用 `status` 看概况，再跑 `doctor --json`。重点记录版本、`mode`、`backends`、失败数、警告数及每个失败检查的 `id`、`detail` 和 `remediation`。对外提供复现信息时删去个人路径、令牌和原始配置。

| 现象 | 优先核对 | 建议处理 |
| --- | --- | --- |
| 找不到 `/ccg:go` | 是否只装了插件或原生技能 | 完整安装后确认 `~/.claude/commands/ccg/go.md` 存在，再开新会话 |
| 技能列表为空 | `claude.skills` 和 `--target` | 区分兼容模式、空的原生选择和另一个宿主 |
| 上层模型启动失败 | `cli.antigravity.output-format` | 在宿主所用环境查看 `agy --help`，确认支持所需的 `--output-format` |
| 包装器版本错误 | `binary.wrapper`、平台、下载标签 | 检查六平台清单对应条目和版本，校验失败时保留原文件 |
| 任务一直提示旧进度 | 当前分支及多个 `task.json` | 对照任务名和终态，避免错误归档仍在进行的工作 |
| 项目显示 Unknown | 根目录标记和子目录的 ROS 清单 | 明确给出 workspace 路径，要求按 `package.xml` 核对 |
| 代码检索没有结果 | `mcp.config`、工作目录和索引 | 先用本地源码对照，再单独检查服务配置 |
| 诊断正常但模型不回复 | 目标 CLI 登录、网络、额度和超时单位 | 在相同环境单独核实后端，先用无敏感内容的最小请求 |

### 没有 MCP 能做什么

安装向导提供 fast-context、ace-tool 系列和 ContextWeaver 等可选方案。可用 `config mcp` 设置服务，用 `diagnose-mcp` 排查配置。`doctor` 只报告相应配置状态。服务变更会尝试刷新受影响模板，手改文件需要核对。

无服务时仍可先用本地检索建立证据。以下命令只列出 Git 已跟踪的候选文件，再搜索相关术语。未跟踪的新包需单独检查。

```bash
git status --short --branch
git ls-files '*package.xml' '*.launch.py' '*.yaml' '*.msg' '*.srv' '*.action'
git grep -n -E 'scan_topic|LaserScan|remappings' -- src/
```

<a id="maintainers"></a>

## 17 维护者怎样改动和验证 CCG

修改前先确定行为由哪里提供。只改提示词可以改善模型的作业说明。想保证某个条件不满足就退出，则要在程序或 CI 中增加可测试的判断。

| 修改目标 | 优先查看 | 最小回归检查 |
| --- | --- | --- |
| CLI 参数、安装、升级 | `src/cli-setup.ts`、`src/commands/`、`src/utils/` | 空目录安装、已有配置升级和回退 |
| 智能入口、阶段与分工 | `templates/commands/go.md`、`templates/engine/` | 小修、跨包、高风险与跳过部署四种样例 |
| 提示词和知识 | `templates/prompts/`、`templates/skills/` | 角色路径、技能目录、npm 文件白名单和插件清单 |
| 任务状态与注入 | `templates/hooks/`、`templates/codex/` | JS 和 Python 对同一任务的选择与终态是否一致 |
| 模型调用和平台支持 | `codeagent-wrapper/` | 替身 CLI 参数、并发、取消、超时与平台版本 |
| 文档、发布与校验 | `docs/`、`.github/workflows/`、`.github/scripts/` | 文档链接、打包清单、下载校验与版本一致性 |

### 在开发副本里验证

ROS2 版采用 npm，仓库 `.node-version` 指向 Node 22。以下命令在仓库根目录运行，`npm ci` 会重建依赖，Go 检查需相应工具链。打包版 CLI 的最低运行版本和开发工具要求分开考虑。

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run docs:build -- --base /ccg-ros2-workflow/
(cd codeagent-wrapper && CGO_ENABLED=0 go test ./...)
npm pack --ignore-scripts --dry-run
```

### 一个典型改动

例如增加 ROS2 专项资料，先确认技能索引和支持文件，再检查 `package.json` 的 `files`、插件发现路径和模板引用。用空白用户目录安装打好的包，验证兼容模式、原生入口、`--skills none` 及 Codex 目标。只在仓库内看到文件还不能证明用户安装后也能读到。

同理，上游同步应逐项对照任务策略、执行器参数、包名、后端默认配置、权限和 ROS2 验证规则。优先保留现有的分发路径及迁移保障，再判断哪些通用改动值得合并。

<a id="release"></a>

## 18 版本交付和证据索引

CCG-ROS2 有三条独立的交付路径。用户从 npm 安装 CLI 与模板，安装器从 GitHub 获取对应平台的 Go 程序，Claude 插件市场则直接使用仓库中的技能资源。文档站另有自己的构建与部署流程。

### 本次版本核对

| 对象 | 2026-12-28 核对结果 |
| --- | --- |
| 源码 | [提交 19e9915](https://github.com/GuYu-001/ccg-ros2-workflow/commit/19e99159f6aa48ced76c1414283659a2944088b6) 对应 `3.8.0-ros2.2`，公开 npm 包的 `gitHead` 与完整提交号一致 |
| npm | [公开版本元数据](https://registry.npmjs.org/ccg-ros2-workflow/3.8.0-ros2.2) 对应的下载件通过 SHA-512 校验，核对时 `latest` 指向本版 |
| 内容 | 210 个文件逐一匹配本地候选包。压缩文件摘要不同，解压后的原始 tar 字节一致 |
| 包装器 | [preset-5.17.0-ros2.2](https://github.com/GuYu-001/ccg-ros2-workflow/releases/tag/preset-5.17.0-ros2.2) 有 macOS、Linux、Windows 各 amd64 与 arm64 以及 `SHA256SUMS` |
| 自动化 | [CI](https://github.com/GuYu-001/ccg-ros2-workflow/actions/runs/52206345087) 重跑通过。[六平台构建](https://github.com/GuYu-001/ccg-ros2-workflow/actions/runs/52206345101) 与[文档构建](https://github.com/GuYu-001/ccg-ros2-workflow/actions/runs/52206345109) 均完成。文档站当次跳过部署 |

### 哪些结论还不能下

[发布演练](https://github.com/GuYu-001/ccg-ros2-workflow/actions/runs/52230892976) 完成打包检查，但 npm 令牌交换返回 404。此次公开版本未见 `dist.attestations.provenance`。现有证据支持内容匹配，不能据此认定 GitHub 自动发布身份链已经打通。已发布的版本无需重发。

六个平台的文件摘要通过检查，与在六种系统中实际运行模型是两项不同的验收。本次手册使用隔离目录和替身程序验证了安装、技能、诊断、快照、部分事件与调用参数。示例未调用在线模型、ROS2 运行时、仿真器或真实设备。

### 延伸阅读

- [安装与迁移说明](./upgrade-3.8-ros2.md) 提供现有配置处理、授权和发布前检查步骤。
- [角色清单](./ros2-prompt-inventory.md) 对照七个后端的文件和工作流引用。
- [优化路线图](./optimization-roadmap.md) 列出已复现的问题、拟议改动和验收条件。
