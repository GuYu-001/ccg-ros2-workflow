import type { CAC } from 'cac'
import cac from 'cac'
import { snapshotSafe } from './utils/backup'
import { backupCommand } from './commands/backup'
import type { CliOptions } from './types'
import ansis from 'ansis'
import { version } from '../package.json'
import { homedir } from 'node:os'
import { join } from 'pathe'
import { configMcp } from './commands/config-mcp'
import { taskCommand, taskStatus, workspaceCommand } from './commands/collaboration'
import { doctor, status } from './commands/doctor'
import { diagnoseMcp, fixMcp } from './commands/diagnose-mcp'
import { init } from './commands/init'
import { showMainMenu } from './commands/menu'
import { update } from './commands/update'
import { registerSkillCommands } from './commands/skills'
import { i18n, initI18n } from './i18n'
import { readCcgConfig } from './utils/config'
import { installCodexMode, uninstallCodexMode, uninstallWorkflows } from './utils/installer'

function customizeHelp(sections: any[]): any[] {
  sections.unshift({
    title: '',
    body: ansis.cyan.bold(`CCG-ROS2 - ROS2 Multi-Model Workflow v${version}`),
  })

  sections.push({
    title: ansis.yellow(i18n.t('cli:help.commands')),
    body: [
      `  ${ansis.cyan('ccg-ros2-workflow')}              ${i18n.t('cli:help.commandDescriptions.showMenu')}`,
      `  ${ansis.cyan('ccg-ros2-workflow init')} | ${ansis.cyan('i')}     ${i18n.t('cli:help.commandDescriptions.initConfig')}`,
      `  ${ansis.cyan('ccg-ros2-workflow config mcp')}   ${i18n.t('cli:help.commandDescriptions.configMcp')}`,
      `  ${ansis.cyan('ccg-ros2-workflow diagnose-mcp')} ${i18n.t('cli:help.commandDescriptions.diagnoseMcp')}`,
      `  ${ansis.cyan('ccg-ros2-workflow fix-mcp')}      ${i18n.t('cli:help.commandDescriptions.fixMcp')}`,
      `  ${ansis.cyan('ccg-ros2-workflow doctor')}       Check installation health or inspect --workspace <path>`,
      `  ${ansis.cyan('ccg-ros2-workflow task')}         Show or select a task in this worktree`,
      `  ${ansis.cyan('ccg-ros2-workflow backup')}       ${i18n.t('cli:help.commandDescriptions.backup')}`,
      `  ${ansis.cyan('ccg-ros2-workflow update')}       ${i18n.t('menu:options.update')}`,
      `  ${ansis.cyan('ccg-ros2-workflow status')}       Show installation or --tasks for offline progress`,
      `  ${ansis.cyan('ccg-ros2-workflow codex-mode')}   Install/uninstall Codex-Led mode`,
      `  ${ansis.cyan('ccg-ros2-workflow uninstall')}    Uninstall CCG (non-interactive)`,
      '',
      ansis.gray(`  ${i18n.t('cli:help.shortcuts')}`),
      `  ${ansis.cyan('ccg-ros2-workflow i')}            ${i18n.t('cli:help.shortcutDescriptions.quickInit')}`,
    ].join('\n'),
  })

  sections.push({
    title: ansis.yellow(i18n.t('cli:help.options')),
    body: [
      `  ${ansis.green('--lang, -l')} <lang>         ${i18n.t('cli:help.optionDescriptions.displayLanguage')} (zh-CN, en)`,
      `  ${ansis.green('--force, -f')}               ${i18n.t('cli:help.optionDescriptions.forceOverwrite')}`,
      `  ${ansis.green('--help, -h')}                ${i18n.t('cli:help.optionDescriptions.displayHelp')}`,
      `  ${ansis.green('--version, -v')}             ${i18n.t('cli:help.optionDescriptions.displayVersion')}`,
      '',
      ansis.gray(`  ${i18n.t('cli:help.nonInteractiveMode')}`),
      `  ${ansis.green('--skip-prompt, -s')}         ${i18n.t('cli:help.optionDescriptions.skipAllPrompts')}`,
      `  ${ansis.green('--frontend, -F')} <models>   ${i18n.t('cli:help.optionDescriptions.frontendModels')}`,
      `  ${ansis.green('--backend, -B')} <models>    ${i18n.t('cli:help.optionDescriptions.backendModels')}`,
      `  ${ansis.green('--install-dir, -d')} <path>  ${i18n.t('cli:help.optionDescriptions.installDir')}`,
    ].join('\n'),
  })

  sections.push({
    title: ansis.yellow(i18n.t('cli:help.examples')),
    body: [
      ansis.gray(`  # ${i18n.t('cli:help.exampleDescriptions.showInteractiveMenu')}`),
      `  ${ansis.cyan('npx ccg-ros2-workflow')}`,
      '',
      ansis.gray(`  # ${i18n.t('cli:help.exampleDescriptions.runFullInitialization')}`),
      `  ${ansis.cyan('npx ccg-ros2-workflow init')}`,
      `  ${ansis.cyan('npx ccg-ros2-workflow i')}`,
      '',
      ansis.gray(`  # ${i18n.t('cli:help.exampleDescriptions.customModels')}`),
      `  ${ansis.cyan('npx ccg-ros2-workflow i --skip-prompt --frontend antigravity,codex --backend codex')}`,
      '',
    ].join('\n'),
  })

  return sections
}

export async function setupCommands(cli: CAC): Promise<void> {
  try {
    const config = await readCcgConfig()
    const defaultLang = config?.general?.language || 'zh-CN'
    await initI18n(defaultLang)
  }
  catch {
    await initI18n('zh-CN')
  }

  registerSkillCommands(cli)

  // Default command - show menu
  cli
    .command('', i18n.t('cli:help.commandDescriptions.showMenu'))
    .alias('menu')
    .option('--lang, -l <lang>', `${i18n.t('cli:help.optionDescriptions.displayLanguage')} (zh-CN, en)`)
    .action(async (options: CliOptions) => {
      if (options.lang) {
        await initI18n(options.lang)
      }
      await showMainMenu()
    })

  // Init command
  cli
    .command('init', i18n.t('cli:help.commandDescriptions.initConfig'))
    .alias('i')
    .option('--lang, -l <lang>', `${i18n.t('cli:help.optionDescriptions.displayLanguage')} (zh-CN, en)`)
    .option('--force, -f', i18n.t('cli:help.optionDescriptions.forceOverwrite'))
    .option('--skip-prompt, -s', i18n.t('cli:help.optionDescriptions.skipAllPrompts'))
    .option('--skip-mcp', 'Skip MCP configuration (used during update)')
    .option('--frontend, -F <models>', i18n.t('cli:help.optionDescriptions.frontendModels'))
    .option('--backend, -B <models>', i18n.t('cli:help.optionDescriptions.backendModels'))
    .option('--skills <names>', 'Native skills: comma-separated names, all, or none')
    .option('--allow-wrapper', 'Allow Bash commands starting with this installation’s wrapper path')
    .option('--remove-legacy-wrapper-permissions', 'Remove the three historical wrapper permission patterns from settings.json')
    .option('--install-dir, -d <path>', i18n.t('cli:help.optionDescriptions.installDir'))
    .action(async (options: CliOptions) => {
      if (options.lang) {
        await initI18n(options.lang)
      }
      await init(options)
    })

  // Update command (interactive: confirms, may ask to reconfigure routing)
  cli
    .command('update', i18n.t('cli:help.commandDescriptions.update'))
    .action(async () => {
      if (!process.stdin.isTTY) {
        console.error(ansis.red(`✗ ${i18n.t('cli:errors.updateNeedsTty')}`))
        process.exitCode = 1
        return
      }
      await update()
    })

  // Backups of the user config files CCG modifies
  cli
    .command('backup [action] [target]', i18n.t('cli:help.commandDescriptions.backup'))
    .option('--json', 'Print list or create output as JSON')
    .option('--yes, -y', 'Restore without asking (required when stdin is not a TTY)')
    .option('--keep <n>', 'prune: how many of the newest backups to keep (default 20)')
    .action(async (action: string | undefined, target: string | undefined, options: { json?: boolean, yes?: boolean, keep?: string | number }) => {
      const code = await backupCommand(action ?? 'list', target, options)
      if (code !== 0) process.exitCode = code
    })

  // Diagnose MCP command
  cli
    .command('diagnose-mcp', i18n.t('cli:help.commandDescriptions.diagnoseMcp'))
    .action(async () => {
      await diagnoseMcp()
    })

  // Fix MCP command (Windows only)
  cli
    .command('fix-mcp', i18n.t('cli:help.commandDescriptions.fixMcp'))
    .action(async () => {
      await snapshotSafe('fix-mcp')
      await fixMcp()
    })

  // Config MCP command
  cli
    .command('config <subcommand>', i18n.t('cli:help.commandDescriptions.configMcp'))
    .action(async (subcommand: string) => {
      if (subcommand === 'mcp') {
        await snapshotSafe('config-mcp')
        await configMcp()
      }
      else {
        console.log(ansis.red(i18n.t('common:unknownSubcommand', { subcommand })))
        console.log(ansis.gray(i18n.t('common:availableSubcommands', { list: 'mcp' })))
      }
    })

  // Doctor: environment health check
  cli
    .command('doctor', 'Check CCG installation health')
    .option('--json', 'Print machine-readable diagnostic report')
    .option('--workspace <path>', 'Inspect local ROS2 packages and declared consumers offline')
    .action(async (options) => {
      if (options.workspace !== undefined) return workspaceCommand(options.workspace, options.json)
      await doctor(options)
    })

  cli
    .command('task [directory]', 'List or select a task by directory name in this Git worktree')
    .option('--json', 'Print machine-readable task candidates')
    .option('--clear', 'Clear the worktree-local selection')
    .option('--archive', 'Move the specified finished task into the monthly archive')
    .option('--commit', 'With --archive, commit only that task in the local Git repository')
    .action(taskCommand)

  // Status: show current installation overview
  cli
    .command('status', 'Show CCG installation status')
    .option('--tasks', 'Read local task state and recent dispatch attempts offline')
    .option('--json', 'Print --tasks output as JSON')
    .option('--run-id <id>', 'Select a worktree-local run with --tasks')
    .option('--handoff <file>', 'Compare a local handoff with --tasks --run-id')
    .action(async (options) => {
      if (options.tasks) return taskStatus(options)
      if (options.json || options.runId || options.handoff) throw new Error('Use status --tasks to inspect local runs.')
      await status()
    })

  // Codex mode: non-interactive install/uninstall
  cli
    .command('codex-mode <action>', 'Install or uninstall Codex-Led mode (non-interactive)')
    .action(async (action: string) => {
      if (action === 'install') {
        await snapshotSafe('codex-mode-install')
        const result = await installCodexMode()
        if (result.success) {
          console.log(ansis.green('✓ Codex mode installed'))
          console.log(result.message)
        }
        else {
          console.error(ansis.red(`✗ ${result.message}`))
          process.exitCode = 1
        }
      }
      else if (action === 'uninstall') {
        await snapshotSafe('codex-mode-uninstall')
        const result = await uninstallCodexMode()
        if (result.success) {
          console.log(ansis.green('✓ Codex mode uninstalled'))
        }
        else {
          console.error(ansis.red('✗ Codex mode uninstall incomplete'))
          process.exitCode = 1
        }
        if (result.removed.length) console.log(ansis.gray(`  Removed: ${result.removed.join(', ')}`))
        for (const reason of result.skipped) console.log(ansis.yellow(`  Skipped: ${reason}`))
      }
      else {
        console.error(ansis.red(`Unknown action: ${action}`))
        console.log(ansis.gray('Usage: ccg-ros2-workflow codex-mode <install|uninstall>'))
        process.exitCode = 1
      }
    })

  // Uninstall CCG (Claude Code mode): non-interactive
  cli
    .command('uninstall', 'Uninstall CCG workflows from ~/.claude/ (non-interactive)')
    .option('--remove-legacy-wrapper-permissions', 'Remove the three historical wrapper permission patterns from settings.json')
    .action(async (options: CliOptions) => {
      const installDir = join(homedir(), '.claude')
      await snapshotSafe('uninstall')
      const result = await uninstallWorkflows(installDir, { removeLegacyWrapperPermissions: options.removeLegacyWrapperPermissions === true })
      for (const note of result.warnings ?? []) console.warn(ansis.yellow(note))
      if (result.success) {
        console.log(ansis.green('✓ CCG uninstalled'))
        if (result.removedCommands.length > 0) console.log(ansis.gray(`  Commands: ${result.removedCommands.length} removed`))
        if (result.removedHooks) console.log(ansis.gray('  Hooks: removed'))
        if (result.removedBin) console.log(ansis.gray('  Binary: removed'))
      }
      else {
        console.error(ansis.red('✗ Uninstall failed'))
        for (const err of result.errors) console.error(ansis.gray(`  ${err}`))
        process.exitCode = 1
      }
    })

  cli.help(sections => customizeHelp(sections))
  cli.version(version)
}

function isCacError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'CACError'
}

/** cac throws CACError for bad input; show one line + a hint instead of a stack trace. */
function reportCliError(cli: CAC, error: Error): void {
  const unknown = cli.matchedCommand?.name === '' && error.message.startsWith('Unused args') && cli.args.length > 0
  const message = unknown ? i18n.t('cli:errors.unknownCommand', { command: String(cli.args[0]) }) : error.message
  console.error(ansis.red(`✗ ${message}`))
  console.error(ansis.gray(`  ${i18n.t('cli:errors.helpHint')}`))
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const cli = cac('ccg-ros2-workflow')
  await setupCommands(cli)
  try {
    cli.parse(argv, { run: false })
    // cac 6 lets the default command swallow unknown positional arguments.
    if (cli.matchedCommand?.name === '' && cli.args.length) {
      reportCliError(cli, new Error('Unused args'))
      process.exitCode = 1
      return
    }
    await cli.runMatchedCommand()
  }
  catch (error) {
    if (!isCacError(error)) throw error
    reportCliError(cli, error)
    process.exitCode = 1
  }
}
