# CCG-ROS2 多智能体协作指南

适用于候选版 `ccg-ros2-workflow 3.8.0-ros2.3` 与 `codeagent-wrapper 5.17.0-ros2.3`。先核对本地版本。旧版仍可参考[项目手册](./project-guide.md)。[优化路线图](./optimization-roadmap.md)保留了改动前的实验和提案。

## 先看当前项目

在要处理的 Git 工作树中执行以下命令。它们只读取本地信息。使用源码时先在 CCG 仓库执行 `npm ci`、`npm run build`，之后可以用 `node /绝对路径/ccg-ros2-workflow/bin/ccg.mjs` 代替下面的 CLI 名称。

```bash
ccg-ros2-workflow --version
codeagent-wrapper --version
ccg-ros2-workflow doctor --workspace .
ccg-ros2-workflow task --json
ccg-ros2-workflow status --tasks
```

`doctor --workspace . --json` 扫描混合项目中的 ROS2 候选包。输出包括清单声明的依赖、反向消费者、构建类型、接口定义、发布订阅与 remap 的源码位置。未安装 colcon 也能读取。源码位置只供定位，条件依赖需要人工复核。动态插件、外部消费者、实际 QoS、在线连接及 ROS 环境均列为未知。

- 默认最多深入 8 层、检查 10,000 个目录项。单文件上限 256 KiB，清单和源码总读取量分别限制在 2 MiB 与 4 MiB。会话启动只读清单，最多检查 4,000 个目录项。
- 跳过符号链接、隐藏目录、构建输出和包含 `COLCON_IGNORE`、`AMENT_IGNORE` 或 `CATKIN_IGNORE` 的目录。`truncated` 为真时检查 `skipped`、重复包名及未遍历的目录。扫描不会执行 launch、setup 或工程脚本。
- 兼容模式按已安装资料匹配感知、控制、导航、机械臂、硬件和上层应用，一次最多注入两个领域。原生模式保持宿主的技能选择。英文 can 不触发 CAN 总线路由。

### 恢复与切换任务

Claude 和 Codex 优先读取当前工作树中有效的手动选择，其次匹配唯一的同分支任务。选择记录保存在 `git rev-parse --absolute-git-dir` 返回的私有目录中。命令接受 `.ccg/tasks/` 下的目录名，不接受任意路径。

```bash
ccg-ros2-workflow task
ccg-ros2-workflow task a-new-scan
ccg-ros2-workflow task --clear
```

选择会核对分支、目录名、任务 ID 和创建时间。出现多个同分支候选或 HEAD 已脱离分支时，需要手动选择。候选提示会列出最近的阶段和下一步。切换分支、归档或任务损坏后，旧选择不再生效。只有一份无分支字段的旧任务且未脱离分支时继续兼容，依据显示为 `legacy`。清除手动选择后仍可按分支自动匹配。`status` 不带 `--tasks` 时保留原有的安装状态查询。

任务结束后先将 `task.json` 的 `status` 记为 `completed` 或 `archived`，再运行 `ccg-ros2-workflow task a-new-scan --archive`。命令只移动指定任务到当月归档目录，并清除对应选择。同名归档、非终态、分支不符或归档路径含符号链接时停止。默认不提交。需要同时提交本任务的移动时，在该命令末尾加 `--commit`。本地提交失败时归档文件仍保留，检查暂存区后处理。其他任务和已暂存的无关文件不会被带入提交。

## 权限和文件范围

包装器保留后端的审批机制。历史上的 `--skip-permissions`、`CODEAGENT_SKIP_PERMISSIONS` 与 `CODEX_REQUIRE_APPROVAL=false` 均不能要求包装器添加跳过审批的参数。无人值守任务可能需要调整宿主设置。`doctor --json` 调用 `codeagent-wrapper --access-policy`，在 `binary.wrapper.access` 显示包装器支持的选项和来源。版本不匹配或探测失败时策略显示未知。它无法证明操作系统或宿主的最终权限。

| 任务 | 方式 | 边界 |
| --- | --- | --- |
| 分析、架构、审查 | `ROLE_FILE` 读取 analyzer、architect 或 reviewer 时默认要求 `read-only` | Codex 使用只读沙箱，Claude 限制为 Read、Glob、Grep。禁用 MCP 混用 |
| 写入 | 新 Codex 会话加 `writes:`，采用 `workspace-write` | 按仓库根声明文件或目录，执行后检查 Git 差异 |
| 普通旧任务 | `host` | 仍按宿主和后端配置执行。旧调用未声明文件范围时没有范围检查 |
| Antigravity 计划 | 单独显式选 `--access=plan` | 仅作建议性计划，须另行确认隔离环境。无法满足只读请求会停止 |
| 其他后端 | 普通任务可用 `host` | 无法强制只读时停止相应角色派发，记录缺少的审查方 |

单任务用 `--access=read-only` 等参数。批次在每个任务块中写 `access: read-only`。`--guard-writes` 拒绝未声明范围的写入、恢复旧写入会话、无强制只读能力的角色以及建议性计划。严格批次或带 `review_inputs` 的审查如果找不到角色文件，或文件为空、不可读，会在派发前停止。使用已批准的环境，不要通过去掉角色标记或保护选项让失败的任务继续。

- `writes: src/view.cpp,config` 只允许相对路径和字面目录。禁止通配符、路径穿越、.git 及路径中的符号链接。报告本身是额外声明的输出。
- 共用工作树的写入串行执行。具有明确先后依赖的编辑保留在同一工作树中。互不依赖的写入范围重叠时，默认从干净的 HEAD 建立独立工作树。两边指定 `worktree: shared` 又存在并发冲突时拒绝派发。
- `worktree: isolated` 将结果留在仓库旁的 `.ccg-worktree-*`，不额外复制未跟踪的 `.env`、密钥和缓存。主控先查看 `git worktree list` 和实际差异，再决定合入哪份。依赖未交付隔离改动的计划会停止。合并后需重新测试。不会自动覆盖、合并或清理用户文件。
- 范围检查负责发现 Git 可见的越界差异、分支切换、异常提交和范围外已暂存内容的变化。它不防止写入发生，也不覆盖被 Git 忽略的文件、仓库外路径或设备。请由宿主限制这些权限。

## 双机器人示例

目标是验证两个机器人分别读取自己的激光数据。A 核对接口，B 准备离线样本，C 只等 A，D 验证 C，E 需要 B 就绪且 D 验证通过。C 不必等待 B。用同一批次的 `resources: simulation` 串行使用独占仿真资源。

下面是 D、诊断和 E 的任务文件示例。假定 A、B、C 已交付，项目有可信的测试入口。将路径和最低用例数换成项目实际值。不要把这个片段直接交给未知项目执行。

```text
---TASK---
id: D
workdir: .
writes: reports/D-01.xml
inputs: src/view/node.cpp,config/params.yaml,src/driver/msg/Scan.msg
verification: reports/D-01.xml
min_tests: 2
resources: offline-fixture
---CONTENT---
只运行已获准的离线测试，将本轮 JUnit 报告写入 reports/D-01.xml。
---TASK---
id: diagnose
access: read-only
after: D
---CONTENT---
读取本轮检查结果，指出失败的配置或缺失证据。
---TASK---
id: E
access: read-only
requires_verified: D
---CONTENT---
复核两个离线样本及当前版本的接口一致性。禁止调用设备。
```

将已审核的任务文件交给包装器会实际调用配置的后端。命令中的 `- .` 指定本批次所在的 Git 工作树，未指定时采用当前目录。

```bash
codeagent-wrapper --parallel --guard-writes --schedule=ready --run-id=dual-scan - . < tasks.txt
ccg-ros2-workflow status --tasks --run-id dual-scan --json
```

要在不调用模型的条件下演练完整流程，使用下文的[离线回归](#offline)。

### 执行完成和验证通过

默认 `--schedule=layered` 保留原分层顺序。`--schedule=ready` 按直接依赖、可用执行名额和资源调度。`CODEAGENT_MAX_PARALLEL_WORKERS` 控制同一批次的上限。独占资源只在这一次包装器进程中协调，跨进程不要共用同一模拟器或写目录。

| 依赖 | 启动条件 |
| --- | --- |
| `dependencies: A,B` | 两项执行都成功，没有已知的验证失败 |
| `after: D` | D 的进程正常返回，即使报告未通过也可以运行诊断。若 D 进程失败，则另行安排诊断 |
| `requires_verified: D` | D 的结构化验证通过，调度前重新核对输入与报告摘要 |

所有依赖字段均会形成图中的边。环、缺失的依赖和无效字段会阻止派发。若 D 返回 0，但报告显示 2 项失败，诊断可以继续，E 保持阻塞，整批退出码非零。只有文本摘要的旧任务无法满足 `requires_verified`。独立的失败计数行可提示未验证。

- 声明 `verification:` 时必须同时列出 `inputs:`。输入为实际的普通文件。摘要包括文件路径和内容，在 Git 根目录也包括 HEAD。每次尝试使用新的报告路径。在执行前已存在的报告视为过期，不会被本轮覆盖。整批结束前还会复查已通过的报告、验证输入和审查输入。后续任务改变了这些内容时，原结果标为 `stale`，整批返回非零。
- 默认 `verification_kind: tests` 接受 JUnit XML 的实际 testcase 或 JSON 的整数计数，例如 `{"status":"passed","passed":14,"failed":0,"errors":0,"skipped":0,"total":14}`。JSON 只接受以上六个小写字段，其中 `status`、`passed` 和 `failed` 必填。其他运行器的输出先转换成此格式，不能同时提供口径不同的计数。JUnit 同时核对用例中的失败或跳过节点和 `status`、`result` 属性。`min_tests:` 可提高最低通过数。缺失、零用例、跳过、计数冲突、重复字段、报告大于 16 MiB 或输入变化都会阻止验收。
- `verification_kind: quality` 只接受 v2 质量扫描报告。`checked_files` 必须覆盖声明的输入，且没有跳过项或读取错误。质量扫描和测试应分开派发，必要时让 E 同时依赖两份结果。源代码扫描不能证明 YAML 节点、类型和取值范围正确。
- `quality_checker.js --json` 在空目录或全无适用文件时给出 `not_applicable`，混合覆盖给出 `partial`，两者的 `passed` 均为 `null`。`--require-coverage` 对覆盖不足返回 3，规则失败返回 1，读取错误返回 2。`--report-version=1` 只为旧布尔值调用者保留，不能用于 v2 验收。
- 包装器不替代可信的测试运行器。它只能核对声明的输入和报告，无法确认未列入范围的消费者、伪造的测试或设备状态。主控仍须检查实际命令、测试日志、包与消费者清单，合并后重新验证。


## 重试和跨会话交接

指定 `--run-id` 后，协调者在本工作树的 Git 私有目录中写入 `ccg/runs/<runId>/000001.jsonl`。未指定时不建立派发记录。运行编号和任务编号为 1–64 位字母、数字、下划线或短横线，首位须为字母或数字。每条事件都有批次、轮次、消息编号，子任务另有 `taskId`、`attemptId` 和 `workerId`。不记录完整提示词、模型输出、会话令牌或环境变量。文件含本机工作目录和相对报告路径，分享前需要脱敏。

1. 先用 `status --tasks --run-id dual-scan --json` 查明上次执行状态、证据与等待原因。`closed` 仅表示协调者已结束本轮，验收仍看 `verification`。已启动但缺少完成回执会显示 `unconfirmed`。发现截断、忽略的消息或执行者状态不明时，先核实进程与工作树。
2. 同一 ID 和轮次以独占方式创建，重复启动会被拒绝。工作树准备失败且尚未派发时，本轮记录 `blocked` 并正常关闭，修正计划后可以显式重试。上一轮未关闭、缺少回执或末行截断时禁止直接递增轮次。确认旧写入停止或完成隔离后才能由唯一主控安排恢复，不自动重派。
3. 重新审核整份任务计划，给报告换一个新文件名，再使用同一 `--run-id=dual-scan` 和 `--attempt=2`。新轮次会重新执行所提交的任务图。没有自动续跑、跨进程资源锁或跨工作树隐式合并。
4. 列表默认显示最近 20 个批次，每个批次最多回放最近 10 轮。`history` 保存较早的执行记录，`olderAttempts` 标出更早的轮数，原文件仍然保留。读到的是执行当时的结论，重新使用证据前需复核当前工作区。

### 审查意见和重复率

审查任务使用 `ROLE_FILE: .../reviewer.md`、`review_inputs: src/view.cpp,config/params.yaml` 与 `risk: high`，并开启派发记录。`review_inputs` 只用于审查，不能和写入或测试报告同时声明。各轮另存 `review-{attemptId}.md`，`review.md` 作为索引。保留实际审查者、风险、输入、耗时、发现与未解决项。单方缺席时列出复核缺口。

`reviews.repeatedInputs` 统计同一批次最近各轮具有相同后端、声明模型、风险、任务摘要与输入摘要的审查。它不判定意见是否相同，不省略任何审查。高风险或用户要求独立复核时必须保留独立意见。未配置具体型号时显示 `backend-default`，以实际后端记录为准。

### 可选的 Orca 离线对照

不需要安装 Orca。`--handoff` 只读取一个本地 JSON 对照文件，不连接 Orca，不启动、重试或取消远端会话。`ccg-handoff-v1` 是本项目定义的离线格式，不能直接当作 Orca 原生接口。外部系统仅对照已经存在的本地派发。

```bash
ccg-ros2-workflow status --tasks --run-id dual-scan --handoff handoff.json --json
```

```json
{
  "schema": "ccg-handoff-v1",
  "source": "orca",
  "runId": "dual-scan",
  "messages": [
    {
      "taskId": "D",
      "attemptId": "D-02",
      "workerId": "codex:D-02",
      "inputRevision": "用当前派发的实际摘要替换",
      "messageId": "m17",
      "type": "question",
      "questionId": "q3",
      "orcaTaskId": "remote-D",
      "orcaDispatchId": "dispatch-02"
    }
  ]
}
```

`source` 也可为 `local`，此时省略两个 Orca 字段。`inputRevision` 填当前任务的输入摘要，尚无输入摘要时用 `scopeDigest`。`type` 支持 `progress`、`question`、`decision`、`completed` 和 `cancelled`。答复带相同 `questionId` 和 `answer`，取值 `yes`、`no`、`withdrawn`。旧轮次、错误执行者、输入不符和重复消息会被忽略。冲突答复交由主控处理。外部消息不能修改本地验收结果或授予设备权限。

## 设备授权

软件验证、仿真和真机操作分别记录。计划审批和软件通过均不授予设备权限。真机相关操作要在当前会话核对授权人、目标、动作、范围、被审版本、有效期和独立审查。拒绝、撤回、未答复、超时或范围改变时停止，保存 `blocked` 及原因。

- Claude 的直接 Bash 防护仍需启用 `CCG_GUARDS=ros2`。当前任务在 `task.json` 的 `deployment.hardwareRequest` 中声明 `target`、`action`、`inputRevision` 和 `commandSha256`，后两者是 64 位小写十六进制摘要。命令摘要使用未经改写的整条命令的 UTF-8 字节计算。
- `deployment.hardwareAuthorization` 的四项范围字段须完全相同，另须有 `decision`、`by` 和含时区的 `expiresAt`。识别到的直接设备操作在未获确认、过期、已撤回或命令不一致时被拒绝。`approved` 最多触发宿主重新询问，`CCG_GUARD_MODE=block` 继续拒绝。项目文件无法自动放行。
- 没有这两项记录的旧任务沿用原防护配置。Codex 的提示 Hook 不能拦截操作。命令识别仅覆盖部分直接命令，不能分析所有脚本、插件和间接访问。实际权限由宿主、隔离环境及现场控制措施保证。

<a id="offline"></a>

## 离线回归和发布

在已安装依赖的候选源码根目录执行。下面的 macOS / Linux 演练创建临时 Git 项目，使用替身检查启动参数，不访问模型、ROS 网络或硬件。

```bash
npm run typecheck
npm test
npm run build
(cd codeagent-wrapper && CGO_ENABLED=0 go test ./...)
(cd codeagent-wrapper && go test -race ./...)
(cd codeagent-wrapper && CGO_ENABLED=0 go build -o codeagent-wrapper .)
node .github/scripts/check-collaboration.mjs
```

`check-collaboration.mjs` 也接受已经安装的 `bin/ccg.mjs` 与包装器的路径。它会检查安装后的权限探测、混合项目识别、分支选择、直接依赖调度、质量报告、失败阻塞、诊断继续、拒绝重复派发和第二轮恢复。

正式交付前先在干净提交构建六个平台，确认独立的 `preset-5.17.0-ros2.3`。仅测试和文档变化留在 CI。改变发布输入需要提高包装器版本并同步安装器。发布工作流分开显示构建物、npm 候选、OIDC 身份交换与公开交付。演练和正式发布在各自运行内使用已核验并归档的压缩包。明确的身份交换失败会使演练失败，缺少证据时显示 `unverified`。只有公开版本、latest、提交、下载摘要和来源证明都匹配，才显示公开交付成功。已暂存的版本等待查询，不覆盖已有下载件。
