# CCG-ROS2 工作流

CCG-ROS2 让 Claude 编排开发任务，默认由 Codex 负责底层控制、Antigravity 负责上层应用。通过 `/ccg:go` 描述目标，工作流会按任务复杂度选择分析、实施与审查方式。

## 项目手册与优化建议

- [CCG 项目手册](./project-guide.md) 对照上游和 ROS2 版，说明安装、命令、模型分工、任务恢复和验证。新用户可以从[第一次使用](./project-guide.md#start)或[双机器人激光显示案例](./project-guide.md#case)开始。
- [优化路线图](./optimization-roadmap.md) 结合 Orca 的多智能体协作，按优先级列出 12 项建议。可从[执行与验收](./optimization-roadmap.md#evidence)、[工作树隔离](./optimization-roadmap.md#isolation)和[双机器人验收案例](./optimization-roadmap.md#pilot)开始。基线为 `3.8.0-ros2.2`。
- [候选版协作指南](./collaboration.md) 说明 `3.8.0-ros2.3` 已实现的命令、执行边界、离线交接和回归测试。

## 使用指南

- [安装与升级到 3.8.0-ros2.2](./upgrade-3.8-ros2.md) 介绍版本确认、旧技能清理、包装器授权、配置快照、回退、护栏和发布检查。
- [ROS2 角色提示词清单](./ros2-prompt-inventory.md) 列出七个后端的 54 个角色文件及工作流引用。
- [中文使用说明](https://github.com/GuYu-001/ccg-ros2-workflow/blob/main/README.zh-CN.md) 包含安装、模型路由和技能选择方法。

软件测试和仿真结果不能代替真机验证。涉及设备写入或激活时，必须完成独立安全审查，并取得用户明确授权。

## English

The [English README](https://github.com/GuYu-001/ccg-ros2-workflow#readme) covers installation, model routing and configuration backups. The [role inventory](./ros2-prompt-inventory.md) maps each backend to the ROS2 prompts it can load.
