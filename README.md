# CCG-ROS2 - Multi-Model ROS2 Development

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

[简体中文](./README.zh-CN.md) | English

</div>

## Install or upgrade

This branch targets `3.8.0-ros2.3`. Run `npm view ccg-ros2-workflow dist-tags.latest` to check availability. See the [upgrade guide](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/docs/upgrade-3.8-ros2.md) for `3.8.0-ros2.2`. These commands use the currently published latest tag.

```bash
npx ccg-ros2-workflow@latest update
npx ccg-ros2-workflow@latest doctor --json
```

The candidate installer requires `preset-5.17.0-ros2.3`. Missing assets or failed checksum and version checks leave the installed binary in place. Earlier clients keep their own preset URLs.

### Local collaboration diagnostics

Run `ccg-ros2-workflow doctor --workspace .` to inspect ROS2 candidate packages, interfaces and declared consumers. Use `ccg-ros2-workflow task` to list tasks on this branch and append a directory name to select one. `ccg-ros2-workflow status --tasks --json` reads dispatch history for this worktree. These commands run offline.

Opt in to `--parallel --schedule=ready --run-id=<id>` in the wrapper. Use `requires_verified` for integration steps that need a fresh JSON or JUnit report matching the current inputs. See the [collaboration guide](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/docs/collaboration.md).

### Installation notes


- The session-rewriting `/ccg:hi` command has been removed. Migration cleans only recognized, unchanged skill files and leaves conversation history untouched. In native mode `--skills none` clears managed entries. `doctor` reports retained legacy files.
- Setup and API configuration grant no new Bash permissions by default. Use `init --allow-wrapper` only if you want to approve all arguments to the installed wrapper. Uninstall revokes only an unchanged rule added by this tool.
- Review old wildcards in `permissions.allow` in `~/.claude/settings.json`. Use `--remove-legacy-wrapper-permissions` with `init` or `uninstall` to remove all three historic patterns, including any identical rules added by hand.

## Choose the skills you use

Install native skills independently, or select them during the CCG setup wizard. Each selected skill gets a `ccg-` entry; its scripts and references live in a versioned source cache.

```bash
npx ccg-ros2-workflow skills catalog
npx ccg-ros2-workflow skills install verify-quality ros2-control
npx ccg-ros2-workflow skills list --installed --json
npx ccg-ros2-workflow skills update
npx ccg-ros2-workflow skills remove ros2-control
# Codex native skills
npx ccg-ros2-workflow skills install verify-quality --target codex
# Configure the framework with a saved selection
npx ccg-ros2-workflow init --skills verify-quality,verify-security
npx ccg-ros2-workflow doctor --json
```

Claude Code uses `/ccg-verify-quality`; Codex uses `$ccg-verify-quality`. The manager exposes only selected entries, keeps supporting resources together, refuses ownership conflicts and preserves edited caches. The menu has **S. Manage Skills** and **V. Doctor**. Reinstalling retains the latest selection; `--skills all` selects the catalog and `--skills none` selects none. Existing full installations remain available as compatibility mode.

`doctor --json` returns a versioned report with check IDs, status, remediation, and failure/warning counts. It detects the actual Claude/Codex/Skills-only mode, validates the selected backends (including review routes), Hook registrations and managed skills. Failures exit with code 1. Version and filesystem checks establish configuration health; they do not call a model or prove vendor API access.

Standalone Codex mode checks its own CLI, configuration and installed files. Missing shared Claude routing is optional; missing external delegation tools are reported as warnings with setup instructions.

Model-action Hooks now follow the configured routes and concrete model IDs, avoid duplicate calls to one backend, and use native Agents for pure Claude setups. Native mode uses on-demand skill discovery; legacy knowledge excerpts have a fixed size limit.

### Use an OpenCode worker, including DeepSeek

Configure your provider in OpenCode with `/connect`, then query `opencode models` (or `opencode models deepseek`) for its actual model IDs. In CCG's model menu choose **OpenCode** and enter that `provider/model`. Keep Claude Code as the coordinator; the worker runs through the existing wrapper. CCG preserves the chosen model when changing routing, reinstalling or updating, and does not manage the provider credentials.

## What is CCG-ROS2?

**CCG-ROS2 is a ROS2 development workflow engine for Claude Code**, based on upstream CCG. Claude orchestrates while Codex handles low-level control and Antigravity handles upper-layer applications. Grok, Kimi Code, OpenCode, Claude, and Gemini remain configurable backends through the Go binary bridge.

### ROS2 Focus

The default target is **ROS2 Humble** on physical robots; the engine checks the project's actual distribution and workspace. `/ccg:go` reads `package.xml`, colcon package topology, launch files, parameters and interfaces, then maps `perception`, `control`, `navigation`, `manipulation`, `hardware` and `upper-app` to the corresponding `ros2-*` skills. Native mode loads only selected, discovered skills; compatibility mode uses the bundled resources.

Across all seven model backends, **backend** means C++ `rclcpp`, drivers, real-time control and `ros2_control`; **frontend** means Python `rclpy`, launch, parameters, RViz/Gazebo and Nav2/MoveIt configuration. The [54-role inventory](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/docs/ros2-prompt-inventory.md) records every prompt and its consumers. Roles cover package boundaries, `.msg/.srv/.action`, Topic/Service/Action and QoS compatibility, lifecycle, executors/callback groups, tf2 and hardware safety.

One command. Describe what you want. The engine handles the rest.

```bash
npx ccg-ros2-workflow    # Install in 60 seconds
```

## Architecture

<div align="center">
<img src="https://raw.githubusercontent.com/GuYu-001/ccg-ros2-workflow/main/assets/readme/architecture.png" alt="CCG Architecture" width="800">
</div>

**Claude Code** is the lead orchestrator. It analyzes your intent, selects a strategy, and manages the entire workflow. The **Hook Engine** injects state every turn so Claude never loses context — even after compaction. The **codeagent-wrapper** (a compiled Go binary) bridges Claude to external models for parallel analysis and review.

## How It Works

```
You: /ccg:go add a lifecycle-managed motor controller

Entry:
  Reads git/project context + package.xml/colcon/launch/interfaces
  Classifies feature / L complexity / control / high risk
  Creates task.json and selects full-collaborate

full-collaborate: seven stages
  1. Research and context analysis
  2. Multi-model solution design
  3. Detailed plan → HARD STOP for your approval and execution-mode choice
  4. Implementation using the approved mode
  5. Iterative cross-review and fixes
  6. Final software validation
  7. Hardware deployment preparation → record outcome, confirm and archive
```

At plan approval, you choose Agent Teams or external-model Builders; the engine does not silently choose a team. `guided-develop` also has seven stages: requirements, context, model analysis, plan approval, implementation, verification with iterative review, and deployment preparation. Its implementation choice is Claude or external-model Builders. The five other code-changing strategies keep their compact phases and call the same ROS2 validation/deployment checks before completion.

ROS2 software gates run `colcon build`, `colcon test`, `colcon test-result --verbose` and relevant `launch_testing` in an isolated or simulated configuration. Deployment preparation covers a dry-run/simulation-default deployment script, read-only hardware dependency checks, Gazebo validation when available, and delivery/rollback instructions. Missing ROS/SDK, required simulation resources or hardware is recorded as **blocked / not run**, never passed. Simulation does not establish real-robot safety.

Physical activation, motor motion, CAN/serial writes, host permission changes and changes to safety limits require separate explicit approval. A prepared deployment is not a claim that a robot is live. Non-ROS2 tasks or an explicit deployment opt-out record `deployment.status: "skipped"` and still archive normally; skipped deployment never skips required software validation.

Every turn, a hook injects the task breadcrumb:

```text
  <ccg-state>
  Task: add-motor-controller (in_progress)
  Strategy: full-collaborate
  Phase: 4-implementation
  </ccg-state>
```

## 10 Built-in Strategies

The engine auto-selects the right strategy based on task type and complexity:

| Strategy | When | External Models | Agent Teams |
|----------|------|:---:|:---:|
| `direct-fix` | Simple bug, single file | — | — |
| `quick-implement` | Small feature, clear scope | — | — |
| `guided-develop` | Medium feature, needs planning | Dual analysis/review | — |
| `full-collaborate` | Complex feature, multi-module | Dual parallel | User-selected |
| `debug-investigate` | Complex bug, unknown cause | Dual diagnosis | — |
| `refactor-safely` | Code restructuring | Dual review | — |
| `deep-research` | Technical research | Dual exploration | — |
| `optimize-measure` | Performance optimization | Optional | — |
| `review-audit` | Code review | Dual cross-review | — |
| `git-action` | commit, rollback, branches | — | — |

Small tasks use compact workflows. ROS2 safety checks apply even to one-line changes.

## Core Features

### Session hooks and ROS2 checks

The installer preserves user hooks on shared events and sets timeouts in seconds.

| Hook | Event | What it does |
|------|-------|-------------|
| `workflow-state.js` | Every turn | Injects current task state as breadcrumb |
| `session-start.js` | Session start/compact | Re-injects full project context |
| `subagent-context.js` | Agent/Bash spawn | Injects spec directly into subagent prompts |
| `skill-router.js` | Every turn | Auto-injects domain knowledge by keyword |

`subagent-context.js` loads `session-guards.js` for Bash calls when enabled. The installer registers `PostToolUseFailure` for repeated failures only when it detects Claude Code ≥ 2.1.101. All guards are off by default.

### Task System — Persistent Lifecycle

Medium+ complexity tasks get a persistent directory:

```
.ccg/tasks/add-motor-controller/
├── task.json         # Status, strategy, phase, gate
├── requirements.md   # Enhanced requirements
├── plan.md           # Approved implementation plan
├── context.jsonl     # Spec files for sub-agent injection
├── review.md         # Review results
└── research/         # Persisted research findings
```

### Quality Gates — Built-in Security & Quality

| Gate | Trigger |
|------|---------|
| `/ccg:verify-security` | New modules, security changes |
| `/ccg:verify-quality` | Changes > 30 lines |
| `/ccg:verify-change` | Doc sync check |
| `/ccg:verify-module` | Module structure check |
| `/ccg:gen-docs` | Auto-generate README + DESIGN |

ROS2 code changes also use the shared software and deployment gates above. The Codex workflow Hook flags motor/actuator control, emergency stops, real-time loops, CAN/serial writes and safety limits from task intent, changed paths and staged/unstaged diffs. These reminders require independent safety review; they do not replace a hardware safety system.

### Domain references

The repository holds 50 domain Markdown files. The npm package includes 43 across 14 domains, including six ROS2 specializations. Seven reference files in `domains/security` stay in Git. The `verify-security` checker ships with npm.

`Architecture` · `DevOps` · `AI/MLOps` · `Development` · `Infrastructure` · `Mobile` · `Data Engineering` · `Orchestration` · `ROS2 Upper App` · `ROS2 Perception` · `ROS2 Control` · `ROS2 Navigation` · `ROS2 Manipulation` · `ROS2 Hardware`

## Commands

### 12 core workflow commands including five OpenSpec commands

Workflow mode and skill selection are independent. The default compatibility bundle adds six commands, the five quality commands above and `/ccg:scrapling`. Native mode registers only selected skills.

| Installation | Quality check example |
|---|---|
| Compatibility bundle or Claude Code plugin | `/ccg:verify-quality` |
| Claude Code native skill | `/ccg-verify-quality` |
| Codex native skill | `$ccg-verify-quality` |

The core commands are listed below.

| Command | Description |
|---------|-------------|
| `/ccg:go` | **Smart entry** — describe what you want, engine handles the rest |
| `/ccg:commit` | Smart conventional commit |
| `/ccg:rollback` | Interactive rollback |
| `/ccg:clean-branches` | Clean merged branches |
| `/ccg:worktree` | Worktree management |
| `/ccg:init` | Initialize project CLAUDE.md |
| `/ccg:context` | Project context management |

### OpenSpec Integration

| Command | Description |
|---------|-------------|
| `/ccg:spec-init` | Initialize OPSX environment |
| `/ccg:spec-research` | Requirements → constraints |
| `/ccg:spec-plan` | Constraints → zero-decision plan |
| `/ccg:spec-impl` | Execute plan + archive |
| `/ccg:spec-review` | Dual-model cross-review |

### Legacy workflow mode (18 additional workflow commands)

Includes `/ccg:workflow`, `/ccg:plan`, `/ccg:execute`, `/ccg:frontend`, `/ccg:backend`, `/ccg:analyze`, `/ccg:debug`, `/ccg:optimize`, `/ccg:test`, `/ccg:review`, `/ccg:team`, and more.

## Quick Start

**Option A — full install (multi-model orchestration + commands + hooks + binary, recommended)**

```bash
# Install (interactive wizard)
npx ccg-ros2-workflow

# Or non-interactive with defaults
npx ccg-ros2-workflow init --skip-prompt
```

Requires **Node.js 20+** and **Claude Code CLI**. Codex CLI, Grok CLI, Kimi Code CLI, and Antigravity are optional (enable multi-model features).

The default ROS2 upper-layer backend, Antigravity, requires an `agy` CLI that supports `--output-format stream-json`. When Antigravity is selected, the installer checks `agy --help` and warns if it cannot confirm support. If the flag is missing, run `agy update` and recheck with `npx ccg-ros2-workflow doctor`.

Wrapper `5.17.0-ros2.3` preserves backend permission checks. Legacy `--skip-permissions` and `CODEAGENT_SKIP_PERMISSIONS` cannot relax them. Codex and Claude support `--access=read-only`. Antigravity `--access=plan` is advisory. Verify effective permissions in the host and backend settings.

**Option B — native plugin (skills only, zero dependencies, v3.5.1+)**

Want just the ROS2 domain knowledge, engineering references, and quality gates without the multi-model orchestration?

```bash
claude plugin marketplace add GuYu-001/ccg-ros2-workflow
claude plugin install ccg@ccg
```

Skills are invoked as `/ccg:<skill>`. No npx, no binary. The multi-model commands ship only through Option A (their templates carry install-time placeholders that a native plugin can't resolve).

**Codex-led mode:** Codex CLI ≥ 0.129 skips untrusted hooks, so `npx ccg-ros2-workflow codex-mode install` records trust for its own `ccg-workflow.py` hook in `~/.codex/config.toml` (`[hooks.state]`). Your other hooks and the rest of that file are left as they are. To undo it, run `/hooks` in Codex or `npx ccg-ros2-workflow codex-mode uninstall`. If the installer reports that it could not record trust, run `/hooks` in Codex and trust `ccg-workflow.py` yourself; `npx ccg-ros2-workflow doctor` shows the current trust state.

## CLI Commands

```bash
npx ccg-ros2-workflow                          # Interactive menu
npx ccg-ros2-workflow init                     # Interactive install wizard
npx ccg-ros2-workflow update                   # Check for updates and refresh the installation
npx ccg-ros2-workflow backup create            # Snapshot configuration
npx ccg-ros2-workflow backup list              # List snapshot IDs
npx ccg-ros2-workflow backup restore latest    # Preview changes and confirm
npx ccg-ros2-workflow backup prune --keep 20   # Keep the newest 20 snapshots
npx ccg-ros2-workflow doctor                   # Environment health check
npx ccg-ros2-workflow doctor --json            # Machine-readable health report
npx ccg-ros2-workflow skills list              # Catalog and native selection
npx ccg-ros2-workflow status                   # Installation overview
npx ccg-ros2-workflow codex-mode install       # Install Codex-Led mode
npx ccg-ros2-workflow codex-mode uninstall     # Uninstall Codex-Led mode
npx ccg-ros2-workflow uninstall                # Uninstall CCG
npx ccg-ros2-workflow config mcp               # Configure MCP tokens
npx ccg-ros2-workflow diagnose-mcp             # Diagnose MCP issues
```

## Configuration

```
~/.claude/
├── commands/ccg/          # Slash commands
├── hooks/ccg/             # Hook scripts (6 files)
├── skills/ccg/            # Legacy bundled skills
├── skills/ccg-<slug>      # Selected native skill entries
├── .ccg-skills/           # Native selection manifest and resource cache
├── rules/                 # Auto-trigger rules
├── .ccg/
│   ├── config.toml        # Model routing, MCP, performance
│   ├── backups/           # Local snapshots retained after uninstall
│   ├── engine/            # 10 strategy files + model router
│   └── prompts/           # 54 role prompts across seven model backends
└── bin/codeagent-wrapper  # Multi-model bridge (Go binary)
```

### Reasoning effort by backend

Use the installer or menu to choose a model and supported effort levels for each backend. This `config.toml` example gives Codex a higher effort when loading `reviewer.md`. Omit `model` to use the backend default. Regenerate the templates after manual edits.

```toml
[routing.models.codex]
effort = "medium"
reviewEffort = "high"
```

Automatic snapshots cover selected configuration files and retain the newest 20. Keep them private because they can contain credentials and shell settings. Restore covers the listed files. Reinstall commands, skills and the wrapper separately.

### Environment Variables

Set in `~/.claude/settings.json` under `"env"`:

| Variable | Default | Description |
|----------|---------|-------------|
| `CCG_GUARDS` | off | Comma-separated `ros2`, `long-command`, `wrapper-concurrency`, `repeat-failure`, or `all` |
| `CCG_GUARD_MODE` | `warn` | `warn` gives feedback, `block` denies matching calls |
| `CCG_GUARD_MAX_COLCON` | `4` | Threshold for an explicit `colcon build --parallel-workers` count |
| `CODEX_TIMEOUT` | `7200` | `1–10000` means seconds. Larger integers are milliseconds rounded down to whole seconds. Invalid or nonpositive values use the default |
| `CODEAGENT_POST_MESSAGE_DELAY` | `5` | Post-completion delay |
| `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` | unset | Set `1` for parallel Agent Teams |

The `ros2` guard checks for selected device writes, activation commands and duplicate launches. It only detects some command patterns. Hardware operations still require independent safety review and explicit authorization.

## Update / Uninstall

```bash
npx ccg-ros2-workflow@latest update # Update to latest
npx ccg-ros2-workflow doctor     # Check health after update
npx ccg-ros2-workflow uninstall  # Remove workflows and retain snapshots
```

## Credits

- [stellarlinkco/myclaude](https://github.com/stellarlinkco/myclaude) — codeagent-wrapper inspiration
- [UfoMiao/zcf](https://github.com/UfoMiao/zcf) — Git tools reference
- [mindfold-ai/Trellis](https://github.com/mindfold-ai/Trellis) — Hook-based workflow state patterns
- [ace-tool](https://linux.do/t/topic/1344562) — MCP code retrieval

## Contributors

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

## Contact

Please report issues through [GitHub Issues](https://github.com/GuYu-001/ccg-ros2-workflow/issues).

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=GuYu-001/ccg-ros2-workflow&type=timeline&legend=top-left)](https://www.star-history.com/#GuYu-001/ccg-ros2-workflow&type=timeline&legend=top-left)

## License

MIT

---

v3.8.0-ros2.3 | [Issues](https://github.com/GuYu-001/ccg-ros2-workflow/issues) | [Contributing](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/CONTRIBUTING.md)
