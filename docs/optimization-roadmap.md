# CCG-ROS2 优化路线图

2026-12-29 修订。项目基线为 [CCG-ROS2 `3.8.0-ros2.2`](https://github.com/GuYu-001/ccg-ros2-workflow/tree/19e99159f6aa48ced76c1414283659a2944088b6)，沿用上游 CCG `3.8.6` 的比较和原版复核记录。本次对照 [Stably AI 的 Orca](https://github.com/stablyai/orca/tree/79229aa712aa90d10a229679f2868f7a7120b663) 调整优先级。现行用法见[项目手册](./project-guide.md)，以下新增字段、检查与界面均为提案。

<a id="priorities"></a>

## 00 多智能体协作先改哪几项

**保留 CCG 的 ROS2 分工、交叉审查和分层验收。** 借鉴 [Stably AI 的 Orca](https://orca.dev/docs/cli/orchestration)，先让主控知道谁能写、哪份结果有效，再让就绪的任务提前开始。现有 CCG 可独立运行。

原有 8 项扩为 12 项。原第 05 项“验证证据”从 P1 升至 P0，现为第 03 项。新增第 04、06、07、12 项。点击编号查看提案。规模是相对工程量估计。

| 编号 | 优化目标 | 主要依据 | 验收条件 | 规模 |
| --- | --- | --- | --- | --- |
| [01 · P0](#permissions) | 执行权限与角色一致 | 实测启动参数 | 默认保留审批，拒绝后不执行 | 中 |
| [02 · P0](#coverage) | 说明扫描覆盖范围 | 扫描数为零仍通过 | 未覆盖时明确显示未检查 | 小 |
| [03 · P0](#evidence) | 分开执行和验收 | 失败报告未阻断 | 修复可继续，集成等待测试通过 | 中 |
| [04 · P0](#isolation) | 隔离冲突写入 | 同一文件写入实验 | 两份修改均可追溯，合并后重测 | 中 |
| [05 · P1](#resume) | 找回当前任务 | 两套 Hook 实测 | 换工作树不误选旧任务 | 中 |
| [06 · P1](#dispatch) | 追踪派发与消息 | 重派与迟到回报 | 旧回报无效，重复消息只计一次 | 中 |
| [07 · P1](#scheduling) | 按依赖推进任务 | 10 次调度实验 | 独立慢任务不挡已就绪的工作 | 大 |
| [08 · P1](#concurrency) | 稳定并发测试 | CI 曾超时 | 串行反例被识别，并发数不超限 | 小 |
| [09 · P1](#workspace) | 识别 ROS2 工作空间 | 启动与路由实测 | 混合仓库能列出包及未知项 | 中 |
| [10 · P1](#publishing) | 分开显示发布状态 | 发布演练 | 打包与授权可分别判定 | 中 |
| [11 · P2](#review) | 减少重复审查 | 审查记录可覆盖 | 减少重复，高风险审查完整 | 中 |
| [12 · P2](#visibility) | 任务视图与 Orca 接入 | 多会话交接 | 可定位等待原因，无重复派发 | 中 |

### 建议怎样拆分改动

- **P0 先补权限和验收。** 先让 [02](#coverage) 报告零覆盖，再由 [03](#evidence) 检查是否满足必检要求。扩大并行写入范围前落实 [01](#permissions) 和 [04](#isolation)。
- **P1 再改调度。** 先完成 [05](#resume)、[06](#dispatch) 和 [08](#concurrency)，再试 [07](#scheduling)。[09](#workspace) 可以并行推进，[10](#publishing) 在下次自动发布前单独验收。
- **P2 按实际需求投入。** 先量化重复审查和排障成本，再决定是否接入 Orca。用[双机器人案例](#pilot)走一遍验收流程。

<a id="permissions"></a>

## 01 让执行权限与任务角色一致

**复现。** 用正式发布的 macOS ARM64 包装器，分别以记录参数后立即退出的本地程序充当 Codex 和 Claude。测试只检查启动参数，不接触真实模型、凭据或硬件。

| 调用方式 | 观察结果 |
| --- | --- |
| Codex，审批变量为默认行为 | 参数中有 `--dangerously-bypass-approvals-and-sandbox` |
| Codex，`CODEX_REQUIRE_APPROVAL=true` | 上述参数消失，实际审批由后端配置决定 |
| 通过包装器直接调用 Claude，两种变量值 | 两次都有 `--dangerously-skip-permissions` |

这与安装时是否给 Claude 写入 Bash 放行规则是不同层次。这里的 Claude 行指直接通过包装器调 CLI。双端都选 Claude 时，模型路由模板要求使用原生 Agent，走另一条路径。

### 明确谁能执行哪种动作

审查控制器参数的命名只需读取源码。提示词写了“只读”，还要由执行环境限制写入。计划审批、软件验收和设备动作分别记录，设备操作需单独核对明确同意、授权人、目标、动作范围和被审版本。

在 Orca 的 [`resolveGate`](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/src/main/runtime/orchestration/db/decision-gates/decision-gate-store.ts#L124-L164) 函数样例中，问题答完后，即使回复是 `no`，没有其他阻塞的通用任务也可回到 `ready`。该函数没有启动动作。CCG 应保留拒绝结论，无答复、范围已变或用户拒绝时均不放行对应操作。

### 建议的改动

1. 把普通分析、审查、受限写入分别映射到后端实际支持的权限。默认保留宿主审批。缺少只读能力时，显式中止或改用已隔离的只读副本。
2. Builder 获取经确认的工作目录和改动范围。使用独立工作树控制文件冲突，另用执行环境限制写入和设备访问。工作树本身没有权限隔离效果。
3. 扩展 `doctor` 显示最终采用的执行策略、来源和不支持的选项。缺少能力时不要自动升级权限。迁移时明确提示旧的无人值守流程可能需要调整。

**改动入口**　[Codex 参数生成](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/executor.go#L778-L800)、[Claude 参数生成](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/backend.go#L84-L103)、`src/utils/doctor-checks.ts`。

**验收**　用替身覆盖新会话、续接和并行调用。默认无跳过审批参数。只读任务在隔离测试目录无法写文件。权限不足时报告具体原因。另测拒绝、撤回、换目标和授权等待超时，均须安全退出。

<a id="coverage"></a>

## 02 让“已通过”说明检查了什么

**复现。** 从正式包安装原生 `verify-quality`，直接运行其资源目录下的 `scripts/quality_checker.js`，参数为临时目录和 `--json`。两个目录都能正常读取，命令退出码均为 0。

| 输入 | 目录中的文件数 | 当前 `files_scanned` | 当前 `passed` |
| --- | --- | --- | --- |
| `status.hpp`、`params.yaml` | 2 | 0 | `true` |
| 在上面增加 `status.cpp`、`view.py` | 4 | 2 | `true` |

工具在自己支持的文件里没有找到致命问题。用户容易把结果理解为整个变更已经过检查。尤其在只改参数或 C++ 头文件时，实际覆盖可能为零。

### 建议先改报告，再扩展检查

第一步保留当前扫描规则，补足候选数、已扫描数和跳过原因。以下是**拟议输出**，当前版本尚不提供这些字段。

```json
{
  "status": "not_applicable",
  "files_considered": 2,
  "files_scanned": 0,
  "skipped_by_extension": { ".hpp": 1, ".yaml": 1 },
  "passed": null
}
```

第二步把 `.h`、`.hpp`、`.cc`、`.cxx` 加入相应代码规则的测试。YAML 交由配置检查，验证目标节点、参数名、类型及项目约定。缺少对应规则时保留“未覆盖”。把覆盖信息交给[下游验收](#evidence)，配置规则和源码规则分开计数。

### 怎样平稳升级

- 先增加版本化报告和未覆盖警告，更新调用它的技能、文档和 CI。旧调用者依赖布尔值时，通过显式版本选择过渡。
- 区分无适用文件、规则检测到问题、路径不可读、扫描工具崩溃。只有策略要求覆盖却未满足时才阻止该项验收。
- 回归样本包括空目录、只有头文件、只有 YAML、混合输入和不可读路径。每项都要断言状态、计数和对应退出码。

**改动入口**　[质量扫描器](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/skills/tools/verify-quality/scripts/quality_checker.js)、`verify-quality/SKILL.md` 和 `verify-change` 中的扩展名分类。

<a id="evidence"></a>

## 03 执行完成后，哪些任务可以继续

**实测**　在发布版 Go 包装器中，让前置任务输出 `12 passed, 2 failed` 并以 0 退出。下游仍然启动，整批返回 0。改为进程明确失败后，依赖它的任务会被跳过。这里测的是包装器，完整主控仍可按[阶段规则](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/engine/phase-guide.md#L209-L249)复核。

[执行器](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/executor.go#L522-L565)按退出码和错误判断失败，[汇总代码](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/main.go#L316-L359)在整批结束后才提取测试数量。[Orca 的任务说明](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/src/cli/skills/guides/orchestration.md#L184-L195)也区分收集结果与检验通过。测试人员可以完成取证，同时报告两项失败。

### 先区分“拿到报告”和“必须通过”

| 前置任务的实际结果 | 可继续的工作 | 需要等待的工作 |
| --- | --- | --- |
| 进程已结束，报告有 2 项失败 | 查日志、修复、复测 | 依赖测试通过的集成和发布 |
| 报告缺失、零用例或必查文件未覆盖 | 补证据，标记未检查 | 必需的验证条件仍未满足 |
| 测试通过后又改了默认话题 | 保留旧报告，标为 `stale` | 受影响的配置和消费者须重测 |
| 当前版本的软件检查全部通过 | 启动符合条件的下一项验证 | 仿真和真机各自保留实际状态 |

### 证据应指向同一份输入

在完成一项任务时读取测试工具的结构化报告，核对目标包、接口消费者、应执行用例及失败数。把提交号、未提交差异、相关未跟踪文件和配置摘要一起绑定到报告。文字摘要可用于提示，不能单独作为放行凭据。

沿用 `task.json`、`validation.md` 和 `deployment.md`。分别记执行状态、验证结论和设备授权，保留命令、退出码、可查的脱敏日志及未运行原因。缺证据时由主控安排补验。

**最小改动**　在 `executor.go` 中，每收到一项结果就调用只读校验器，再决定能否启动下游任务。`main.go` 沿用同一份判定生成摘要。对旧任务先报告缺失字段，要求验证通过的步骤一律等待有效证据。避免直接把摘要中出现的 `failed` 当作失败判据。

**验收**　用成功、失败、零用例、缺依赖、用户跳过、过期及缺报告回放。只有适用的必检项都通过，才能解锁相应步骤。合并后的版本另测，任何软件结果都不能代替设备授权。[查看验收示例](#pilot)

<a id="isolation"></a>

## 04 防止并行任务覆盖同一份改动

**实测**　两名写入者共用 `workdir: .`，按预设顺序改同一份 `config.yaml`。两次都成功退出，最后只剩第二份内容。改用从同一提交创建的两棵 Git 工作树，两份修改都保留下来。实验刻意让文件范围重叠，用来检查执行器能否发现冲突。

CCG 已有[文件归属约定](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/skills/orchestration/multi-agent/SKILL.md#L415-L443)、[工作树命令](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/commands/worktree.md#L15-L77)和逐任务的 [`workdir`](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/config.go#L35-L80)。可借鉴 [Orca 的工作区选择](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/src/cli/skills/guides/orchestration.md#L70-L87)，让主控在派发前决定是否需要隔离。

| 场景 | 派发前的安排 | 交付时的检查 |
| --- | --- | --- |
| 多人只读审查 | 共享同一版本的只读副本，分别给出审查目标 | 记录各自结论，检查基线未变 |
| 修改不同文件 | 列出可写路径和负责人，构建、安装、日志目录分开 | 核对实际差异，越界时停止集成 |
| 两人都要写一份配置 | 先选唯一写入者或排队执行。要比较方案时另建工作树 | 保留两份差异，冲突由负责人裁决 |
| 同一问题有两种解法 | 从同一基线分别改 launch 与显示配置 | 用相同样本比较，选定一份再合入 |

### 把结果交到下一位执行者手里

工作树之间看不到对方未提交的改动。上游应交付带版本的接口清单、补丁或已确认的提交。下游核对版本再开始。集成者在合并后的工作树复测单机默认、双实例分离、错误映射和接口消费者。

**举例**　Codex 和 Antigravity 可以同时分析配置，但两人都要改 `params.yaml` 时，先分配唯一写入者。另一个执行者只提交字段建议。若两份解法需要对比，主控负责新建独立工作树，禁止直接覆盖已有修改。

**权限边界**　工作树能隔开各自的工作目录。审批、设备访问和仿真资源仍由执行环境控制。现有工作树模板提及复制 `.env`，建议自动建树时仅传入批准的必要配置。写入范围未知、环境无法隔离或工作树创建失败时暂停并行写入。

**改动与验收**　在[完整协作模板](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/engine/strategies/full-collaborate.md#L145-L286)声明范围，派发前检查路径重叠。复跑同文件、越界写入及合并冲突样例。未确认合并或仍有未提交内容时保留工作树，不自动清理。

<a id="resume"></a>

## 05 多个任务并行时接回正确进度

**复现。** 在临时 Git 仓库切到 `feat/scan`，在 `.ccg/tasks/` 下同时放置两份有效的 `task.json`。除了任务名、分支和创建日期，其他关键字段保持一致。

| 任务目录 | 记录的分支 | 创建日期 | 状态 |
| --- | --- | --- | --- |
| `z-old-map` | `feat/old` | 12 月 1 日 | `in_progress` |
| `a-new-scan` | `feat/scan` | 12 月 28 日 | `in_progress` |

Claude 的会话启动信息正确显示了 `feat/scan`，提示的却是 `z-old-map`。Codex 的 Python 选择函数也返回旧任务。将旧任务标记为 `archived` 后，两端才选中 `a-new-scan`。原因是当前两段实现都按目录名逆序取第一个非终态任务。

### 建议的选择规则

| 优先级 | 条件 | 行为 |
| --- | --- | --- |
| 1 | 当前工作树明确选定了有效、同分支的未完成任务 | 直接恢复，并显示选中依据 |
| 2 | 没有明确选择，但同分支只有一个候选 | 使用该候选，并提示任务路径 |
| 3 | 同分支有多个候选或分支关系不明 | 展示名称和上次动作，请用户选择，暂停自动注入 |
| 4 | 无候选或原任务已归档 | 清除失效引用，不跨分支自动借用任务 |

把当前选择放在工作树本地，避免通过提交把个人选择带给其他人。保留旧任务的读取兼容，缺分支字段、临时脱离分支或任务损坏时提供手动选择。更新时间只用于排序。选定任务后，再按[当前派发记录](#dispatch)核对谁仍在运行。

**当前可用的做法**　为并行任务分开工作树，开始时点名 `.ccg/tasks/a-new-scan/` 并核对提示。只有确实结束的任务才应归档。点名可以纠正主控理解，尚不能改变 Hook 自身的排序算法。

**改动入口与验收**　[JS 任务选择](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/hooks/task-utils.js#L50-L79) 和 [Python 任务选择](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/codex/hooks/ccg-workflow.py#L74-L94) 共用同一批测试数据。覆盖目录反序、同分支双任务、已归档、缺字段、损坏 JSON 和两个工作树。两端结果应一致。


<a id="dispatch"></a>

## 06 重试后只采纳当前派发的结果

[上节](#resume)帮助找回当前任务。重试后，还要确认哪一次尝试有权交付。在 CCG 中，`session_id` 用于接续[模型会话](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/engine/model-router.md#L120-L158)。建议参考 [Orca 的任务与派发记录](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/src/main/runtime/orchestration/db/schema/create-graph-tables-sql.ts#L152-L265)，给每次尝试单独编号。

| 拟议记录 | 双机器人案例 | 主控需要核对什么 |
| --- | --- | --- |
| 协作 `runId` | `dual-scan-01` | 这次修复的范围、基线和协调者 |
| 子任务 `taskId` | D，检查配置 | 前置条件、需要检查的输入和产物 |
| 派发 `attemptId` | `D-01`、`D-02` | 当前接受哪一次尝试的回报 |
| 执行者 `workerId` | `review-2` | 实际后端、会话、工作树及进程状态 |
| 消息 `messageId` | `m-17` | 问题交给谁、是否已处理、关联哪次派发 |

### 如果第一次尝试失联

1. **先查是否还在运行。** 超时后核对执行者与工作树。旧进程仍可能写入时，暂停复用目录。确认终止或隔离旧写入后，撤销旧派发的交付资格，再登记 `D-02`。
2. **核对每条回报。** 主控作为唯一状态写入者，检查当前派发、执行者和输入版本。`D-01` 的迟到回报只记历史。`D-02` 的同一条完成消息只处理一次。关闭会话后也能恢复这份判断。
3. **让问题得到答复。** 将进度、问题、决定、产物和完成映射到统一记录。沿用 [Teams 消息](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/engine/strategies/full-collaborate.md#L212-L240)、外部 CLI 结果和 [Codex 子代理回报](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/codex/AGENTS.md#L228-L293)。普通进度只更新记录，待决定的问题才通知主控。

**建议的存储方式**　在现有任务目录中增加一份仅追加的事件记录，`task.json` 仍保存当前进度。按协作、任务、派发和消息编号去重。用问题编号关联答复，相同答复重发时保留一次，冲突答复交由主控裁决。只保存摘要与脱敏产物路径。

**验证依据**　Orca 函数测试中，[过期派发](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/src/main/runtime/orchestration/db/dispatch-context/attempt-task-settlement.ts#L108-L147)返回 `stale_dispatch`，[身份变化](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/src/main/runtime/orchestration/workers/reports/worker-report-admission.ts#L33-L53)返回 `worker_identity_changed`。这些是对照样例，这里仅核验了 Orca 的函数行为。

**验收**　先记录事件，暂不干预原流程。回放乱序、重复、失联、取消和主控重启。旧消息不能解除阻塞，重启后同一任务不能启动两次。没有派发记录的旧任务仍可人工恢复。

<a id="scheduling"></a>

## 07 按直接依赖调度，减少无关等待

继续用[双机器人显示问题](./project-guide.md#case)。一条工作链是 `A → C → D → E`，另一条是 `B → E`。修改显示配置只需要接口清单，离线样本在集成验证时才需要。

| 编号与任务 | 前置条件 | 交付内容 |
| --- | --- | --- |
| A · 核对接口 | 无 | 话题、消息类型和默认值清单 |
| B · 清点离线样本 | 无 | 两路可区分的样本及版本 |
| C · 修改显示配置 | A 的接口清单可用 | launch 与配置差异 |
| D · 检查配置 | C 的改动可读取 | 对应被测版本的检查报告 |
| E · 集成验证 | B 的样本齐备且 D 通过 | 合并版本的回归结果 |

### A 做完时，C 为什么还在等

**CCG 包装器实测**　两个执行名额，A、B 分别模拟 80 和 520 毫秒的工作。两组各 5 次，10 次都是 A 完成、B 完成、C 才启动。A 结束到 C 开始的中位间隔为 487.8 毫秒，含进程启动开销。[Go 执行循环](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/executor.go#L450-L535)先等整层结束，提高并发上限无法去掉这段等待。

**Orca 函数对照**　调用 [`promoteReadyTasks`](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/src/main/runtime/orchestration/db/tasks/task-store.ts#L191-L219) 时，A 完成、B 仍在执行，C 就能转为 `ready`。D 结束后若 B 仍未完成，E 保持等待。就绪后还需协调者派发。这次只比较依赖判断，未测量真实模型的速度。

### 建议保留阶段检查，逐项安排执行

保留[环路与缺失依赖校验](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/executor.go#L308-L372)。每收到一份有效结果，只重查受它影响的直接后继。核对[验收条件](#evidence)、权限、可写路径、独占资源和并发名额后再派发。接口冻结或人工审批需要所有人等待时，显式写进计划。

**改动入口**　修改 `executeConcurrent` 和[协作策略](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/templates/engine/strategies/full-collaborate.md#L180-L220)，让包装器与 Teams 使用相同的前置条件。先对照新旧顺序，把原先依赖整层等待的隐含条件写入计划。

**验收**　如果 C 还要读取 B 的样本，就把 B 加为前置条件。固定 B 较慢且有空余名额，原图的 C 应在 B 完成前启动，新增依赖后则要等待 B。B 明确失败时，第一张图允许 C、D 继续，E 保持阻塞。超时或取消后确认执行者停止再归还独占资源。[并发测试方法](#concurrency)

<a id="concurrency"></a>

## 08 直接验证任务确实并行

**证据。** 在同一提交上，[Go 1.21 首次测试](https://github.com/GuYu-001/ccg-ros2-workflow/actions/runs/52206345087/job/161439617040) 的 `TestParallelExecuteConcurrent` 用了 410.37 毫秒，超过 400 毫秒上限。[重跑](https://github.com/GuYu-001/ccg-ros2-workflow/actions/runs/52206345087/job/161516341329) 通过。现有用例启动三个假任务，各等待 150 毫秒，同时检查总耗时和并发峰值。

### 补充实验

将同一版本的 Go 源码复制到临时目录，单独执行该用例。只修改 `CODEAGENT_MAX_PARALLEL_WORKERS`，每种设置运行一次。下表为本机 Go 1.27.2 的观察值，仅用于说明测试条件。

| 并行上限 | 单次报告耗时 | 结果 | 如何解释 |
| --- | --- | --- | --- |
| 1 | 约 468 毫秒 | 失败 | 明确要求串行的配置与测试预期冲突 |
| 2 | 约 310 毫秒 | 通过 | 三个任务需要分批完成 |
| 3 | 约 160 毫秒 | 通过 | 三个任务可以同时进入 |

本地实验说明用例会继承外部并行上限。它不能确定首次 GitHub 超时的具体原因，调度、日志和主机负载仍可能影响用时。

### 建议的测试设计

1. **固定实验条件。** 并行用例用 `t.Setenv` 显式设为 3，单工作者另设独立用例。避免开发者的本机配置改变测试意图。
2. **用同步信号判断重叠。** 每个假任务到达时上报 ID，然后等待统一放行。测试线程看到两个不同 ID 同时处于等待中后再放行。断言结果完整、没有重复，且并发峰值不超限。
3. **区分正确性与性能。** 超时只用于防止死锁，失败时也要释放等待者。性能回归交给基准测试和多次采样，保留耗时供排查。

**验收**　并行条件下重复 100 次并通过竞态检查。强制串行的反例必须能被并行断言识别。单工作者用例应有序完成。

**调度回归**　固定两个名额并让 B 等待放行。按[第 07 项](#scheduling)切换 C 的依赖。只依赖 A 时先收到 C 的启动信号，再释放 B。依赖 A、B 时核对 C 的启动记录晚于 B 完成。另测循环、缺依赖、失败、取消和超时。

**改动入口**　[并发测试](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/main_test.go#L2852-L2886) 及 `executor.go` 的 `executeConcurrent`。只改该测试时应同时核对[发布构建的触发条件](#publishing)。

<a id="workspace"></a>

## 09 让 CCG 开场就能读懂 ROS2 工作空间

**复现。** 在只有 `src/scope_view/package.xml` 和 `CMakeLists.txt` 等项目线索的临时仓库，启动 Hook 给出 `Tech: Unknown`。兼容技能模式下，“检查 Nav2 的雷达点云和 /scan 话题”也没有自动注入领域资料。同一 Hook 对 API 设计提示能返回资料。

`/ccg:go` 本身已经要求主控扫描 ROS2 清单。缺口发生在更早的会话提示和普通消息路由阶段。每次靠主控重新寻找同一批文件，容易遗漏混合仓库中并非位于根目录的包。

### 例子 · 工作空间内还有一个 Web 控制台

假设仓库有 `package.json`、`src/laser_driver` 和 `src/scope_view`。建议增加可选的只读工作空间报告，如 `doctor --workspace .`。这是未来接口，当前请使用[手册中的现有排查方法](./project-guide.md#diagnostics)。

| 信息 | 可以自动得到的内容 | 仍要明确保留的未知项 |
| --- | --- | --- |
| 项目组成 | Node.js 项目、两个 ROS2 候选包、构建类型 | ROS 环境是否已经加载 |
| 包关系 | 清单声明的依赖、消息定义和可见消费者 | 动态加载的插件和外部包 |
| 话题映射 | 发布、订阅和 remap 的源码位置 | 运行期参数、实际在线连接和 QoS 配对 |
| 领域建议 | 激光数据指向感知，显示配置指向上层应用 | 资料未安装时列出缺失项 |

### 最小可行实现

给清单扫描设定目录深度和文件数上限。跳过 `build/`、`install/` 和 `log/`，尊重忽略目录，不执行 launch 或项目脚本。用同一份领域映射生成会话提示和 `/ccg:go` 参考表，原生模式只提示已选技能。需要运行时数据的字段保持“待确认”。将包关系提供给[任务计划](#scheduling)，由主控确认本次需要的依赖和消费者。

**验收**　准备纯 ROS2、Web 与 ROS2 混合、仅有 `src/` 的普通项目、无 colcon、含动态 remap 五组样本。前两组能识别包，后两种缺失信息不产生虚假结论。普通英文 can 不应触发 CAN 硬件分类。

**改动入口**　`templates/hooks/task-utils.js` 的 `detectTechStack`、`skill-router.js`、`templates/commands/go.md` 和 `src/utils/doctor-checks.ts`。

<a id="publishing"></a>

## 10 分开显示发布准备和发布成功

**证据。** [演练 52230892976](https://github.com/GuYu-001/ccg-ros2-workflow/actions/runs/52230892976/job/161518332622) 通过了六平台校验、测试和打包，GitHub 身份令牌请求成功，npm 交换令牌却返回 404。演练进程最终以 0 退出。之后 npm 正式包已公开，公开内容与候选包逐文件一致，未见来源证明字段。

### 建议给发布摘要设置四行结果

| 阶段 | 成功需要的证据 | 本次应怎样显示 |
| --- | --- | --- |
| 构建物 | 六个下载件、清单、包装器版本匹配 | 通过 |
| npm 候选包 | 名称、版本、文件清单和本地摘要 | 通过 |
| GitHub 发布身份 | 配置匹配，令牌交换无已知错误 | 本次演练交换失败 |
| 公开交付 | 公开版本、latest、提交、下载件与来源证明分项核对 | 内容一致，未见来源证明 |

**第一步。** 在 `publish.yml` 演练中识别明确的交换错误，写入脱敏摘要并标为未就绪。没有交换证据时显示“未验证”。在 npm 管理端核对仓库、`publish.yml` 和 `npm-publish` 环境。不得记录令牌或把登录凭据放进报告。

**第二步。** 保留现有正式发布的严格校验。优先让审核和发布使用同一份已归档的压缩包，记录 Node、npm、Go 的具体版本。压缩摘要不同可以再查解压内容帮助诊断，但不能静默放宽原有完整性要求。

**第三步。** 包装器工作流当前监听 `codeagent-wrapper/**`。仅修改测试也可能重构建，同版本因嵌入新提交号而与旧清单冲突。将测试和文档变动留在 CI，只有影响发布件的改动才进入版本化构建，并在发布前检查版本递增。旧标签保持只读。

**验收**　准备身份交换失败、无交换证据、版本已暂存、来源证明缺失、测试文件单独修改和二进制内容变化六种案例。失败原因应独立展示，暂存时等待查询，禁止覆盖旧下载件。现有 `3.8.0-ros2.2` 无需再次发布。

相关实现见[发布工作流](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/.github/workflows/publish.yml)、[公开包核验](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/.github/scripts/check-npm.mjs)和[包装器构建](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/.github/workflows/build-binaries.yml)。

<a id="review"></a>

## 11 减少重复审查，保留独立意见

**设计机会。** 模型动作 Hook 已能在同一后端重复出现时去重，Codex 也有避免未变更差异反复触发审查的提示。完整协作仍需多轮审查，且模板中的 `review.md` 可被下一轮覆盖。先记录每轮输入与来源，才能判断哪些调用有价值。

### 例子 · 一次跨层修复的三轮变化

| 轮次 | 实际变化 | 建议的审查动作 |
| --- | --- | --- |
| 第 1 轮 | 订阅逻辑和启动配置都改了 | 上下层分别审查，保留两份意见及共同接口结论 |
| 第 2 轮 | 只修正说明文档中的拼写 | 核对文档差异。输入和证据未变的代码审查可引用原记录 |
| 第 3 轮 | 又修改默认话题或 QoS | 使相关旧结论失效，重做受影响的跨层审查与验证 |

判定条件至少包括实际改动、接口、测试依据、角色规则和风险级别。涉及高风险范围、审查者缺席、配置不明或用户明确要求独立复核时，应重新审查。不能因为模型名称相同就合并两个职责不同的任务。

### 先试点记录，再决定是否减少调用

按[独立派发](#dispatch)保留各轮摘要，记录角色、实际后端、输入标识、耗时、发现和未解决问题。对外展示可用三种描述，“两个独立后端”“同一模型的两个独立视角”“仅收到一方结果”。一方失败时明示缺口，无需保存原始提示词和完整模型输出。

从近期任务中选一组脱敏样例，先只统计重复率。让新规则在旁路判断可复用的内容，仍按原流程执行，逐项核对有没有漏掉重要发现。通过回放后再对低风险任务试用。

**比较两种修复时**　参考 [Orca 的同题多方案示例](https://orca.dev/docs/recipes/parallel-agents)，在相同基线和样本上独立验证两份修改。记录采用理由，只合入选定方案，再审查最终差异。

**建议衡量**　每项任务的实际调用次数、等待时间中位数、重复意见比例、漏掉的已知问题数和高风险复核完整性。只在已知问题无新增遗漏、必要审查没有减少时接受节省。当前没有实测节费比例。

**改动入口**　`templates/engine/model-router.md`、`templates/engine/phase-guide.md`、`templates/hooks/skill-router.js` 和两套开发策略。

<a id="visibility"></a>

## 12 显示等待原因，按需接入 Orca

**一次跨会话交接**　第二天打开项目时，维护者需要知道哪个任务在等、要找谁、改哪一版、何时能继续。现有 [`status`](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/src/cli-setup.ts#L180-L189) 显示安装概况，[包装器视图](https://github.com/GuYu-001/ccg-ros2-workflow/blob/19e99159f6aa48ced76c1414283659a2944088b6/codeagent-wrapper/server.go#L557-L607)已有会话信息。建议先读取第 [06](#dispatch) 项的记录，增加项目任务视图。

### 一个拟议的只读视图

| 任务与派发 | 当前状态 | 维护者下一步 |
| --- | --- | --- |
| B · `B-01` | 离线样本齐备 | 核对版本，等待 E 取用 |
| D · `D-01` | 已被替代，迟到报告显示通过 | 仅供查阅，不能改变当前结论 |
| D · `D-02` | 执行完成，12 通过、2 失败 | 打开当前工作树和脱敏报告，派发修复 |
| E · 尚未派发 | 等待 D 重新验证 | 保留阻塞原因，不重复启动 |

列表还应显示实际后端、工作树、被测版本、待确认问题与最近证据。重启时标明状态最后更新时间。缺少执行者回执时显示“待核对”，不把会话消失推断为任务完成。

### 什么时候值得接入 Orca

- **个人开发或单包修复**　沿用 `/ccg:go`。仅在需要时展开任务记录，保持默认安装和离线使用路径。
- **团队已使用 Orca**　可先试只读映射，再用隔离任务验证派发。CCG 定义 ROS2 范围、依赖和验收要求，Orca 管理指定任务的会话与派发。每项任务只允许一个协调者负责启动和重试。
- **对端失联**　暂停重派，查询原派发及工作树状态。确认已结束或隔离旧写入后，才可明确交回本地主控。不可在远端状态未知时自动再跑一份。

**实施范围**　先把等待原因放进现有视图，独立评估适配器。若团队决定接入，记录 CCG 派发编号与 Orca 任务、派发编号的对应关系，保留本地验收记录。先比较一次交接需要查阅的会话数和定位耗时，再决定是否扩展界面。

**验收**　关闭并重开主会话，能定位 D 的失败证据和 E 的等待原因。分别演练未安装 Orca、版本不兼容、同一结果重复到达和断线重连。确认本地流程可独立运行、同一任务没有双重派发。Orca 的[编排接口](https://orca.dev/docs/cli/orchestration)仍属实验能力，接入前按目标版本核对。

<a id="pilot"></a>

## 附 双机器人案例的验收推演

**目标**　沿用[第 07 项的任务图](#scheduling)。B 负责离线样本，D 检查配置，E 做集成验证。先用离线数据验证放行规则，再考虑接入执行器。以下是拟议记录，现有 CLI 不读取这些新增字段。

```json
{
  "runId": "dual-scan-01", "taskId": "D", "attemptId": "D-02",
  "workerId": "review-2", "worktreeId": "view-checks",
  "inputRevision": "fixture-v2",
  "workerState": "completed",
  "verification": {
    "status": "failed", "passed": 12, "failed": 2,
    "evidence": "checks/D-02.json"
  },
  "hardwareAuthorization": "not_granted"
}
```

### 什么时候可以开始 E

假设执行者、工作树、软件权限均符合要求，执行名额充足。以下判断仅适用于集成验证。

| B 的样本 | D 的报告 | 应怎样处理 E |
| --- | --- | --- |
| 未齐备 | 当前有效且通过 | 等待 B，保留 D 的有效报告 |
| 齐备 | 当前有效，有 2 项失败 | 先修复再测，暂缓 E |
| 齐备 | 只有旧派发的通过报告 | 保留历史，等待当前派发 |
| 齐备 | 参数已改、缺失或零用例 | 补测当前输入，暂缓 E |
| 齐备 | 当前有效且必检项通过 | E 可就绪，合并版本仍需实际回归 |

**试用与回退**　先只记录新旧两套判断，仍按现行流程执行。复核差异后在隔离副本试用新调度。出现错误放行、重复派发或越界写入时暂停新派发，核对在途任务，恢复分层调度并保留证据。任何一行都不允许自动激活设备。

**复核范围**　2026-12-29 以 [CCG `19e9915`](https://github.com/GuYu-001/ccg-ros2-workflow/tree/19e99159f6aa48ced76c1414283659a2944088b6) 和 macOS ARM64 包装器 `5.17.0-ros2.2` 做离线替身实验，另有 24 个相关 Go 测试通过。[Orca `1.4.214`](https://github.com/stablyai/orca/blob/79229aa712aa90d10a229679f2868f7a7120b663/package.json) 取自 `79229aa`，仅测试部分函数。未运行 Orca 桌面端、在线模型、ROS2、仿真或真机。
