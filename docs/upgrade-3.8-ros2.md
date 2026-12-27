# CCG-ROS2 3.8 升级与验证

`3.8.0-ros2.1` 选取原版 3.8.6 中适用于 ROS2 分支的改动。Claude 负责编排，Codex 负责底层控制，Antigravity 负责上层应用。保留六个 ROS2 专项技能、七阶段工作流和真机单独授权要求。

## 发布前在本地验证

以下命令适用于 macOS 和 Linux。从仓库根目录运行，使用近期的 Node 20 补丁版本或 Node 22、24、26，以及 Go 1.21 或更高版本。开发工具对 Node 的要求高于已打包 CLI，建议用仓库 `.node-version` 指定的主版本开发。

```bash
npm ci
npm run build
(
  set -eu
  sandbox="$(mktemp -d)"
  export HOME="$sandbox"
  mkdir -p "$HOME/.claude/bin"
  (cd codeagent-wrapper && CGO_ENABLED=0 go build -trimpath -o "$HOME/.claude/bin/codeagent-wrapper" .)
  "$HOME/.claude/bin/codeagent-wrapper" --version
  node bin/ccg.mjs init --lang zh-CN --skip-prompt --skip-mcp \
    --skills ros2-upper-app,ros2-perception,ros2-control,ros2-navigation,ros2-manipulation,ros2-hardware
  node bin/ccg.mjs backup create --json
  node bin/ccg.mjs backup list --json
  printf 'Test HOME = %s\n' "$sandbox"
)
```

预期包装器输出 `5.17.0-ros2.1`，两个备份命令输出 JSON。子 shell 退出后原 HOME 自动恢复。可在子 shell 内另跑 `node bin/ccg.mjs doctor --json`。未配置 MCP 时会提示警告，缺少选定的 CLI 时会报告对应问题。诊断只检查本地安装与配置，不会验证实际模型调用或机器人动作。试用结束后可清理打印出的临时目录。

## 已有安装

1. 确认 npm 的 `latest` 指向目标版本后再用 `npx ccg-ros2-workflow@latest update`。发布前使用上面的临时目录。项目内自定义模板、技能和工作区请单独保留。
2. 更新后使用 `npx ccg-ros2-workflow doctor --json` 查看 `failureCount` 与 `warningCount`。安装器只从本仓库 `preset` 获取平台文件和 `SHA256SUMS`，校验通过才执行版本检查。缺少清单、重复条目、摘要错误和版本不匹配都会阻止替换。
3. 在菜单中设置上下层模型、普通任务的 `effort` 与加载 `reviewer.md` 时使用的 `reviewEffort`。旧的单独型号字段仍可读取。手工修改 `~/.claude/.ccg/config.toml` 后，先保留自定义模板，再运行交互式 `init` 确认并重新生成模板。
4. 通过 `config mcp` 更改服务后，系统按已配置服务刷新受影响的命令和代理。只自动改写仍与安装记录匹配的文件。没有相应 MCP 时可使用 `rg`、`colcon list` 和 `package.xml` 检索项目。此保护针对 MCP 刷新，强制重装仍可能覆盖自定义模板。
5. 如已启用 Codex 主导模式，运行 `npx ccg-ros2-workflow codex-mode install` 刷新。安装和卸载仅处理 `AGENTS.md` 的 CCG 标记块。标记重复或不完整时，先人工检查冲突。

## 配置回退

```bash
npx ccg-ros2-workflow backup list
npx ccg-ros2-workflow backup restore latest
```

可把 `latest` 换成列表内的 ID。恢复时先查看变更计划。非交互环境需要显式传入 `--yes`。发生改动前会先保存当前状态，便于撤销本次恢复。恢复会按快照创建、替换或移除清单内的文件，缺失目录需要重新安装才能生成。

备份目录为 `~/.claude/.ccg/backups/`，默认保留最近 20 份，卸载后继续保留。相同配置会复用已有快照。备份可能包含 API 密钥、MCP 设置、shell 配置和个人规则，请勿提交或分享。POSIX 下目录权限为 `0700`，文件权限为 `0600`。快照覆盖默认位置的指定文件，不包含整个 HOME、源代码、模型缓存、工作流目录或二进制。恢复前会检查路径、符号链接和文件摘要。

## ROS2 护栏与权限

可向现有 `~/.claude/settings.json` 的 `env` 对象合并以下字段。保留其他环境变量和 Hook。

```json
{
  "CCG_GUARDS": "ros2,wrapper-concurrency,repeat-failure",
  "CCG_GUARD_MODE": "warn",
  "CCG_GUARD_MAX_COLCON": "4"
}
```

护栏默认关闭。`ros2` 能提示过高的显式编译并发、部分设备写入或激活命令，在支持进程参数查询的平台还会检查同名 launch。`block` 会拒绝匹配的调用。重复失败检测依赖可选的 `PostToolUseFailure` 事件。检测器只识别部分命令形式，无法覆盖所有脚本、别名和远程调用。

真机执行仍需独立安全审查与用户明确授权。包装器不会向 `agy` 转发跳过权限的开关。其他后端保留各自的执行策略，例如可通过 `CODEX_REQUIRE_APPROVAL=true` 让 Codex 使用自身审批配置。在有设备访问权的环境中请先检查各后端权限。软件测试和仿真结果不能替代硬件验证。

## 维护者发布顺序

- 在分支上运行 `npm run typecheck`、`npm test`、`npm run build`、`npm run docs:build`。在 `codeagent-wrapper/` 中运行 `CGO_ENABLED=0 go test ./...`，支持竞态检测的环境可另跑 `go test -race -short ./...`。
- 在根目录运行 `bash codeagent-wrapper/build-all.sh dist-wrapper/3.8.0-ros2.1`，检查 macOS、Linux、Windows 两种架构的六个可执行文件及 `SHA256SUMS`。本地构建不上传资产。
- 维护者确认发布后，先把包含包装器变更的提交推送到 `main`，等待构建任务成功。核对 GitHub `preset` 资产与 `5.17.0-ros2.1`。CI 中的发布检查会下载 Linux x64 文件并校验摘要和版本。
- 确认 `package.json`、锁文件和插件版本一致，才创建对应发布标签。npm 工作流使用 `latest` 分发 ROS2 预发布版本。最后检查 `npm view ccg-ros2-workflow dist-tags.latest` 和全新环境安装结果。
