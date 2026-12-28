# CCG-ROS2 3.8 升级与验证

`3.8.0-ros2.1` 于 2026-12-27 发布到 npm，集成原版 3.8.6 中适用于 ROS2 分支的改动。`3.8.0-ros2.2` 修复技能迁移、授权和诊断问题。运行 `npm view ccg-ros2-workflow dist-tags.latest` 可确认 npm 当前提供的版本。

Claude 负责编排，Codex 负责底层控制，Antigravity 负责上层应用。保留六个 ROS2 专项技能、七阶段工作流和真机单独授权要求。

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

预期包装器输出 `5.17.0-ros2.2`，两个备份命令输出 JSON。子 shell 退出后原 HOME 自动恢复。可在子 shell 内另跑 `node bin/ccg.mjs doctor --json`。未配置 MCP 时会提示警告，缺少选定的 CLI 时会报告对应问题。诊断只检查本地安装与配置，不会验证实际模型调用或机器人动作。试用结束后可清理打印出的临时目录。

## 已有安装

1. 确认 npm 的 `latest` 指向目标版本后再用 `npx ccg-ros2-workflow@latest update`。发布前使用上面的临时目录。项目内自定义模板、技能和工作区请单独保留。
2. 更新后使用 `npx ccg-ros2-workflow doctor --json` 查看 `failureCount` 与 `warningCount`。`3.8.0-ros2.2` 安装器从本仓库 `preset-5.17.0-ros2.2` 获取平台文件和 `SHA256SUMS`，校验通过才执行版本检查。缺少清单、重复条目、摘要错误和版本不匹配都会阻止替换。
3. 在菜单中设置上下层模型、普通任务的 `effort` 与加载 `reviewer.md` 时使用的 `reviewEffort`。旧的单独型号字段仍可读取。手工修改 `~/.claude/.ccg/config.toml` 后，先保留自定义模板，再运行交互式 `init` 确认并重新生成模板。
4. 通过 `config mcp` 更改服务后，系统按已配置服务刷新受影响的命令和代理。只自动改写仍与安装记录匹配的文件。没有相应 MCP 时可使用 `rg`、`colcon list` 和 `package.xml` 检索项目。此保护针对 MCP 刷新，强制重装仍可能覆盖自定义模板。
5. 如已启用 Codex 主导模式，运行 `npx ccg-ros2-workflow codex-mode install` 刷新。安装和卸载仅处理 `AGENTS.md` 的 CCG 标记块。标记重复或不完整时，先人工检查冲突。

## 清理旧技能和权限

- 默认兼容模式提供 12 个核心工作流命令，并额外生成 6 个技能命令。`init --skills none` 切换为零项原生选择。`init --skills ros2-control` 只保留该原生入口。也可通过 `skills install`、`skills remove` 或技能菜单更改选择。已使用 Codex 原生技能时，另运行 `npx ccg-ros2-workflow@latest skills update --target codex`。
- 已从分发包和插件移除改写会话的功能。迁移按已知文件内容识别旧的 `hi.md`、相关工具和缓存，保留无法确认归属的内容。已有插件需要在 Claude Code 中更新插件。迁移不读取历史会话，无法恢复早先被改写的记录。
- `skills list --installed --json` 仅列出受管的原生入口。`doctor --json` 的 `claude.legacy-skills` 单独提示旧入口，`claude.retired-cache` 和 `codex.retired-cache` 会提示保留下来的旧资源。先检查改动，再决定是否移走这些文件。`update` 会恢复独立命令，把冲突或已修改的旧文件另存到 `~/.claude/.ccg/backups/preserved-*/` 并显示路径。此目录单独保留，需手动比对，无法用 `backup restore` 直接恢复。
- 安装、更新和 API 配置默认不授予 Bash 权限。显式执行 `init --allow-wrapper` 会允许以当前包装器绝对路径开头的调用，包含任意参数。该选项不代表允许操作真机。`.ccg/wrapper-permission.json` 只记录本工具新加的条目。卸载时用户原有、重复或已编辑的条目会保留。
- 旧版没有记录权限归属。看到 `claude.wrapper-permissions` 时，先检查 `~/.claude/settings.json` 中的 `permissions.allow`。只有确认三种旧规则都可以删除时，才在 `init` 或 `uninstall` 后加 `--remove-legacy-wrapper-permissions`。该选项按完整字符串匹配 `Bash(*codeagent-wrapper*)`、`Bash(~/.claude/bin/codeagent-wrapper*)` 和 `Bash(codeagent-wrapper*)`，也会删除手动添加的相同规则。

`CODEX_TIMEOUT` 默认 7200 秒。`1` 至 `10000` 按秒解释。更大的整数按毫秒除以 1000 并向下取整，例如 `10001` 表示 10 秒。无效值和非正数回退到默认值。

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
- 在根目录运行 `bash codeagent-wrapper/build-all.sh dist-wrapper/3.8.0-ros2.2/preset`，检查 macOS、Linux、Windows 两种架构的六个可执行文件及 `SHA256SUMS`。本地构建不上传资产。
- 维护者确认后，将已审查的变更合并到 `main`。等待 `build-binaries.yml` 通过，确认 `preset-5.17.0-ros2.2` 下有六个平台的文件和 `SHA256SUMS`。旧客户端使用的 `preset` 保持原样。新版本的清单与 GitHub 下载件必须一致。
- 在已登录的维护者环境用 `npm trust list ccg-ros2-workflow` 核对 [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)。选择 GitHub Actions，仓库为 `GuYu-001/ccg-ros2-workflow`，工作流文件名为 `publish.yml`，环境为 `npm-publish`。上次发布的 OIDC 交换返回 404，实际通过本地 npm 登录发布。若查询返回 401，需要具备包管理权限的会话。
- 手动触发 `publish.yml` 默认执行演练。演练检查六个下载件、Linux x64 版本和待发 npm 包，无法验证 npm 的 OIDC 交换。核对版本、插件清单和更新日志日期后，在已批准的提交上创建发布标签。真实发布使用 `latest`，随后核对注册表的 `gitHead`、来源证明元数据和下载件的 SHA-512。若提示已暂存，先核实扫描状态，避免重复发布。
- 文档工作流始终构建 VitePress。只有在 GitHub Pages 已启用且来源设为 GitHub Actions 时才部署。可在 [Pages 设置](https://github.com/GuYu-001/ccg-ros2-workflow/settings/pages) 核对状态。
