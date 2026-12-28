import type { ModelRouting, ModelType } from '../types'
import ansis from 'ansis'
import { type ChildProcess, exec, spawn, type SpawnOptions } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'fs-extra'
import inquirer from 'inquirer'
import ora from 'ora'
import { homedir } from 'node:os'
import { join, relative } from 'pathe'
import { plainEntry } from '../utils/skill-manager-files'
import { preserveUpdateFiles } from '../utils/legacy-skills'
import { checkForUpdates, compareVersions } from '../utils/version'
import { getWorkflowById } from '../utils/installer-data'
import { readCcgConfig, writeCcgConfig } from '../utils/config'
import { snapshotSafe } from '../utils/backup'
import { migrateToV1_4_0, needsMigration } from '../utils/migration'
import { i18n } from '../i18n'

const execAsync = promisify(exec)

interface InstallTiming {
  timeoutMs?: number
  graceMs?: number
}

class UnconfirmedStop extends Error {}

function runInstaller({ timeoutMs = 300_000, graceMs = 5_000 }: InstallTiming): Promise<void> {
  const args = ['--yes', 'ccg-ros2-workflow@latest', 'init', '--force', '--skip-mcp', '--skip-prompt']
  const windows = process.platform === 'win32'
  const options: SpawnOptions = {
    detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, CCG_UPDATE_MODE: 'true' },
  }
  // .cmd needs cmd.exe. Only this fixed command goes through a shell, without an argv array.
  const child = windows
    ? spawn(`npx.cmd ${args.join(' ')}`, { ...options, shell: true })
    : spawn('npx', args, options)

  return new Promise((resolve, reject) => {
    const pid = child.pid
    let closed = false
    let stopping: Error | undefined
    let spawnError: Error | undefined
    let killer: ChildProcess | undefined
    let taskkillSucceeded = false
    let poll: NodeJS.Timeout | undefined
    let escalate: NodeJS.Timeout | undefined
    let deadline: NodeJS.Timeout | undefined
    const timeout = setTimeout(() => stop(new Error('init timed out')), timeoutMs)
    const interrupt = () => stop(new Error('init interrupted (SIGINT)'))
    process.on('SIGINT', interrupt)

    function finish(error?: Error) {
      clearTimeout(timeout)
      clearTimeout(deadline)
      clearTimeout(escalate)
      clearInterval(poll)
      process.off('SIGINT', interrupt)
      if (error) reject(error)
      else resolve()
    }

    function signalGroup(signal: NodeJS.Signals | 0): boolean {
      if (!pid) return false
      try { process.kill(-pid, signal) }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
      return false
    }

    function confirmStop() {
      // 'close' only accounts for npx. Its descendants may still have the install directory open.
      if (closed && (windows ? taskkillSucceeded : signalGroup(0))) {
        finish(stopping)
        return true
      }
      return false
    }

    function stop(reason: Error) {
      if (stopping) return
      stopping = reason
      deadline = setTimeout(() => {
        if (confirmStop()) return
        child.unref()
        killer?.unref()
        finish(new UnconfirmedStop(reason.message))
      }, windows ? graceMs : graceMs * 2)
      if (!pid) return
      if (windows) {
        killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        killer.once('error', () => { /* Cannot confirm; keep backups at the deadline. */ })
        killer.once('close', (code) => {
          taskkillSucceeded = code === 0
          confirmStop()
        })
      }
      else {
        signalGroup('SIGTERM')
        poll = setInterval(confirmStop, 50)
        escalate = setTimeout(() => { if (!confirmStop()) signalGroup('SIGKILL') }, graceMs)
      }
    }

    child.once('error', error => { spawnError = error })
    child.once('close', (code, signal) => {
      closed = true
      if (spawnError && !pid) return finish(spawnError) // spawn failed: no tree was started
      if (stopping) { confirmStop(); return }
      const failure = spawnError ?? (code === 0 ? undefined : new Error(`init: ${signal ?? `exit ${code}`}`))
      if (failure && !windows && pid && !signalGroup(0)) stop(failure)
      else finish(failure)
    })
  })
}

/**
 * Main update command - checks for updates and installs if available
 */
export async function update(timing: InstallTiming = {}): Promise<void> {
  console.log()
  console.log(ansis.cyan.bold(`🔄 ${i18n.t('update:checking')}`))
  console.log()

  const spinner = ora(i18n.t('update:checkingLatest')).start()

  try {
    const { hasUpdate, currentVersion, latestVersion } = await checkForUpdates()

    // Check if local workflow version differs from running version
    const config = await readCcgConfig()
    const localVersion = config?.general?.version || '0.0.0'
    const needsWorkflowUpdate = compareVersions(currentVersion, localVersion) > 0

    spinner.stop()

    if (!latestVersion) {
      console.log(ansis.red(`❌ ${i18n.t('update:cannotConnect')}`))
      return
    }

    console.log(`${i18n.t('update:currentVersion')}: ${ansis.yellow(`v${currentVersion}`)}`)
    console.log(`${i18n.t('update:latestVersion')}: ${ansis.green(`v${latestVersion}`)}`)
    if (localVersion !== '0.0.0') {
      console.log(`${i18n.t('update:localWorkflow')}: ${ansis.gray(`v${localVersion}`)}`)
    }
    console.log()

    // Determine effective update status
    const effectiveNeedsUpdate = hasUpdate || needsWorkflowUpdate
    let defaultConfirm = effectiveNeedsUpdate

    let message: string
    if (hasUpdate) {
      message = i18n.t('update:newVersionFound', { latest: latestVersion, current: currentVersion })
      defaultConfirm = true
    }
    else if (needsWorkflowUpdate) {
      message = i18n.t('update:localOutdated', { local: localVersion, current: currentVersion })
      defaultConfirm = true
    }
    else {
      message = i18n.t('update:alreadyLatest', { current: currentVersion })
      defaultConfirm = false
    }

    const { confirmUpdate } = await inquirer.prompt([{
      type: 'confirm',
      name: 'confirmUpdate',
      message,
      default: defaultConfirm,
    }])

    if (!confirmUpdate) {
      console.log(ansis.gray(i18n.t('update:cancelled')))
      return
    }

    // Pass localVersion as fromVersion for accurate display
    const fromVersion = localVersion !== '0.0.0' ? localVersion : currentVersion
    await performUpdate(fromVersion, latestVersion || currentVersion, hasUpdate, timing)
  }
  catch (error) {
    spinner.stop()
    console.log(ansis.red(`❌ ${i18n.t('update:error', { error: String(error) })}`))
  }
}

/**
 * Ask user if they want to reconfigure model routing
 */
async function askReconfigureRouting(currentRouting?: ModelRouting): Promise<ModelRouting | null> {
  console.log()
  console.log(ansis.cyan.bold(`🔧 ${i18n.t('init:summary.modelRouting')}`))
  console.log()

  if (currentRouting) {
    console.log(ansis.gray(`${i18n.t('menu:api.currentConfig')}`))
    console.log(`  ${ansis.cyan('Frontend:')} ${currentRouting.frontend.models.map(m => ansis.green(m)).join(', ')}`)
    console.log(`  ${ansis.cyan('Backend:')} ${currentRouting.backend.models.map(m => ansis.blue(m)).join(', ')}`)
    console.log()
  }

  const { reconfigure } = await inquirer.prompt([{
    type: 'confirm',
    name: 'reconfigure',
    message: i18n.t('init:selectFrontendModels'),
    default: false,
  }])

  if (!reconfigure) {
    return null
  }

  console.log()

  // Frontend models selection
  const { selectedFrontend } = await inquirer.prompt([{
    type: 'checkbox',
    name: 'selectedFrontend',
    message: i18n.t('init:selectFrontendModels'),
    choices: [
      { name: 'Antigravity', value: 'antigravity' as ModelType, checked: currentRouting?.frontend.models.includes('antigravity') ?? true },
      { name: 'Grok', value: 'grok' as ModelType, checked: currentRouting?.frontend.models.includes('grok') ?? false },
      { name: 'Kimi', value: 'kimi' as ModelType, checked: currentRouting?.frontend.models.includes('kimi') ?? false },
      { name: 'OpenCode', value: 'opencode' as ModelType, checked: currentRouting?.frontend.models.includes('opencode') ?? false },
      { name: 'Claude', value: 'claude' as ModelType, checked: currentRouting?.frontend.models.includes('claude') ?? false },
      { name: 'Codex', value: 'codex' as ModelType, checked: currentRouting?.frontend.models.includes('codex') ?? false },
      { name: `Gemini (${i18n.t('init:model.deprecated')})`, value: 'gemini' as ModelType, checked: currentRouting?.frontend.models.includes('gemini') ?? false },
    ],
    validate: (answer: string[]) => answer.length > 0 || i18n.t('init:validation.selectAtLeastOne'),
  }])

  // Backend models selection
  const { selectedBackend } = await inquirer.prompt([{
    type: 'checkbox',
    name: 'selectedBackend',
    message: i18n.t('init:selectBackendModels'),
    choices: [
      { name: 'Codex', value: 'codex' as ModelType, checked: currentRouting?.backend.models.includes('codex') ?? true },
      { name: 'Grok', value: 'grok' as ModelType, checked: currentRouting?.backend.models.includes('grok') ?? false },
      { name: 'Kimi', value: 'kimi' as ModelType, checked: currentRouting?.backend.models.includes('kimi') ?? false },
      { name: 'OpenCode', value: 'opencode' as ModelType, checked: currentRouting?.backend.models.includes('opencode') ?? false },
      { name: 'Antigravity', value: 'antigravity' as ModelType, checked: currentRouting?.backend.models.includes('antigravity') ?? false },
      { name: 'Claude', value: 'claude' as ModelType, checked: currentRouting?.backend.models.includes('claude') ?? false },
      { name: `Gemini (${i18n.t('init:model.deprecated')})`, value: 'gemini' as ModelType, checked: currentRouting?.backend.models.includes('gemini') ?? false },
    ],
    validate: (answer: string[]) => answer.length > 0 || i18n.t('init:validation.selectAtLeastOne'),
  }])

  const frontendModels = selectedFrontend as ModelType[]
  const backendModels = selectedBackend as ModelType[]

  // Build new routing config
  const newRouting: ModelRouting = {
    frontend: {
      models: frontendModels,
      primary: frontendModels[0],
      strategy: frontendModels.length > 1 ? 'parallel' : 'fallback',
    },
    backend: {
      models: backendModels,
      primary: backendModels[0],
      strategy: backendModels.length > 1 ? 'parallel' : 'fallback',
    },
    review: {
      models: [...new Set([...frontendModels, ...backendModels])],
      strategy: 'parallel',
    },
    mode: currentRouting?.mode || 'smart',
    geminiModel: currentRouting?.geminiModel,
    grokModel: currentRouting?.grokModel,
    kimiModel: currentRouting?.kimiModel,
    opencodeModel: currentRouting?.opencodeModel,
    models: currentRouting?.models,
  }

  console.log()
  console.log(ansis.green('✓ New config:'))
  console.log(`  ${ansis.cyan('Frontend:')} ${frontendModels.map(m => ansis.green(m)).join(', ')}`)
  console.log(`  ${ansis.cyan('Backend:')} ${backendModels.map(m => ansis.blue(m)).join(', ')}`)
  console.log()

  return newRouting
}

/**
 * Check if CCG is installed globally via npm
 */
async function checkIfGlobalInstall(): Promise<boolean> {
  try {
    const { stdout } = await execAsync('npm list -g ccg-ros2-workflow --depth=0', { timeout: 5000 })
    return stdout.includes('ccg-ros2-workflow@')
  }
  catch {
    return false
  }
}

/**
 * Perform the actual update process
 */
async function performUpdate(fromVersion: string, toVersion: string, isNewVersion: boolean, timing: InstallTiming): Promise<void> {
  console.log()
  console.log(ansis.yellow.bold(`⚙️  ${i18n.t('update:starting')}`))
  console.log()

  // Check if installed globally via npm
  const isGlobalInstall = await checkIfGlobalInstall()

  // If globally installed and only workflow needs update (package is already latest)
  if (isGlobalInstall && !isNewVersion) {
    console.log(ansis.cyan(`ℹ️  ${i18n.t('update:globalDetected')}`))
    console.log()
    console.log(ansis.green(`✓ ${i18n.t('update:packageLatest')} (v${toVersion})`))
    console.log(ansis.yellow(`⚙️  ${i18n.t('update:workflowOnly')}`))
    console.log()
  }
  else if (isGlobalInstall && isNewVersion) {
    console.log(ansis.yellow(`⚠️  ${i18n.t('update:globalDetected')}`))
    console.log()
    console.log(`${i18n.t('update:recommendNpm')}`)
    console.log()
    console.log(ansis.cyan('  npm install -g ccg-ros2-workflow@latest'))
    console.log()
    console.log(ansis.gray(i18n.t('update:willUpdateBoth')))
    console.log()

    const { useNpmUpdate } = await inquirer.prompt([{
      type: 'confirm',
      name: 'useNpmUpdate',
      message: i18n.t('update:useNpmUpdate'),
      default: true,
    }])

    if (useNpmUpdate) {
      console.log()
      console.log(ansis.cyan(i18n.t('update:runInNewTerminal')))
      console.log()
      console.log(ansis.cyan.bold('  npm install -g ccg-ros2-workflow@latest'))
      console.log()
      console.log(ansis.gray(`(${i18n.t('update:autoUpdateAfter')})`))
      console.log()
      return
    }

    console.log()
    console.log(ansis.yellow(`⚠️  ${i18n.t('update:continueBuiltin')}`))
    console.log(ansis.gray(i18n.t('update:willNotUpdateCli')))
    console.log()
  }

  // Step 1: Download latest package
  let spinner = ora(i18n.t('update:downloading')).start()

  try {
    if (process.platform === 'win32') {
      spinner.text = i18n.t('update:clearingCache')
      try {
        await execAsync('npx clear-npx-cache', { timeout: 10000 })
      }
      catch {
        const npxCachePath = join(homedir(), '.npm', '_npx')
        try {
          await fs.remove(npxCachePath)
        }
        catch {
          // Cache clearing failed, but continue anyway
        }
      }
    }

    spinner.text = i18n.t('update:downloading')
    await execAsync(`npx --yes ccg-ros2-workflow@latest --version`, { timeout: 60000 })
    spinner.succeed(i18n.t('update:downloadDone'))
  }
  catch (error) {
    spinner.fail(i18n.t('update:downloadFailed'))
    console.log(ansis.red(`${i18n.t('common:error')}: ${error}`))
    return
  }

  // Back up the user config files before the first write (warns, never aborts)
  const beforeUpdate = await snapshotSafe('update')

  // Step 2: Auto-migrate from old directory structure (if needed)
  if (await needsMigration()) {
    spinner = ora(i18n.t('update:migrating')).start()
    const migrationResult = await migrateToV1_4_0()

    if (migrationResult.migratedFiles.length > 0) {
      spinner.info(ansis.cyan(i18n.t('update:migrationDone')))
      console.log()
      for (const file of migrationResult.migratedFiles) {
        console.log(`  ${ansis.green('✓')} ${file}`)
      }
      if (migrationResult.skipped.length > 0) {
        console.log()
        console.log(ansis.gray(`  ${i18n.t('update:migrationSkipped')}`))
        for (const file of migrationResult.skipped) {
          console.log(`  ${ansis.gray('○')} ${file}`)
        }
      }
      console.log()
    }

    if (migrationResult.errors.length > 0) {
      spinner.warn(ansis.yellow(i18n.t('update:migrationErrors')))
      for (const error of migrationResult.errors) {
        console.log(`  ${ansis.red('✗')} ${error}`)
      }
      console.log()
    }
  }

  // ── Atomic update: backup → install → verify → cleanup / rollback ──
  // Old approach deleted everything BEFORE installing, so if install failed
  // the user was left with nothing. New approach backs up first, installs new,
  // verifies, then cleans up backups. On failure, restores from backup.

  const installDir = join(homedir(), '.claude')
  const BACKUP_SUFFIX = '.ccg-update-bak'

  // Directories to back up before installing new version
  const backupTargets = [
    join(installDir, 'commands', 'ccg'),
    join(installDir, 'agents', 'ccg'),
    join(installDir, 'skills', 'ccg'),
    join(installDir, 'hooks', 'ccg'),
    join(installDir, '.ccg', 'engine'),
  ]

  // Step 3: Back up existing files (move to *.ccg-update-bak)
  spinner = ora(i18n.t('update:removingOld')).start()

  const backedUp: string[] = []
  try {
    for (const dir of backupTargets) {
      const path = relative(installDir, dir)
      if (await plainEntry(installDir, path + BACKUP_SUFFIX))
        throw new Error('Review the existing rollback directory before retrying: ' + dir + BACKUP_SUFFIX)
      const current = await plainEntry(installDir, path)
      if (current && !current.isDirectory()) throw new Error('Refusing linked or invalid installation directory: ' + dir)
    }
    for (const dir of backupTargets) {
      if (await fs.pathExists(dir)) {
        const backupPath = dir + BACKUP_SUFFIX
        await fs.move(dir, backupPath)
        backedUp.push(dir)
      }
    }
    spinner.succeed(i18n.t('update:oldRemoved'))
  }
  catch (error) {
    // Backup failed — restore what we moved and abort
    spinner.warn(`Backup failed: ${error}`)
    process.exitCode = 1
    for (const dir of backedUp) {
      const backupPath = dir + BACKUP_SUFFIX
      try {
        if (await fs.pathExists(backupPath)) {
          await fs.move(backupPath, dir)
        }
      }
      catch { /* best-effort restore */ }
    }
    console.log(ansis.yellow('  旧版本文件已保留 / Old files preserved'))
    return
  }

  // Step 4: Install new workflows using the latest version via npx
  spinner = ora(i18n.t('update:installingNew')).start()

  let installSuccess = false
  try {
    // Let the new init own the terminal, including the order of its warnings.
    spinner.stop()
    await runInstaller(timing)

    // Step 5: Verify new installation actually produced files
    const commandsDir = join(installDir, 'commands', 'ccg')
    const installed = new Set((await fs.pathExists(commandsDir) ? await fs.readdir(commandsDir, { withFileTypes: true }) : [])
      .filter(file => file.isFile() && file.name.endsWith('.md'))
      .map(file => file.name.slice(0, -3)))

    if (installed.size > 0) {
      installSuccess = true
      spinner.succeed(i18n.t('update:installDone'))

      // Include generated skill commands and display only files actually produced
      // by this installer. Personal commands are restored after the summary.
      const config = await readCcgConfig()
      const ordered = (config?.workflows?.installed ?? []).flatMap(id => getWorkflowById(id)?.commands ?? [id])
      const commands = new Set([...ordered.filter(cmd => installed.has(cmd)), ...installed])
      console.log()
      console.log(ansis.cyan(i18n.t('update:installed', { count: commands.size })))
      for (const cmd of commands) {
        console.log(`  ${ansis.gray('•')} /ccg:${cmd}`)
      }
    }
    else {
      // Subprocess reported success but no files were created
      spinner.fail(i18n.t('update:installFailed'))
      console.log(ansis.red('  Install subprocess completed but no command files were created'))
    }
  }
  catch (error) {
    spinner.fail(i18n.t('update:installFailed'))
    console.log(ansis.red(`${i18n.t('common:error')}: ${error}`))
    if (error instanceof UnconfirmedStop) {
      process.exitCode = 1
      console.log(ansis.yellow('安装进程可能仍在运行，未回滚，已保留备份。确认进程已退出后，请重新运行 ccg-ros2-workflow update。'))
      console.log('The installer may still be running. Backups were kept; retry ccg-ros2-workflow update after it exits.')
      return
    }
  }

  // Step 6: Cleanup or rollback
  if (installSuccess) {
    const skillDirs = new Set([join(installDir, 'commands/ccg'), join(installDir, 'skills/ccg')])
    if (backedUp.some(dir => skillDirs.has(dir))) {
      try {
        const saved = await preserveUpdateFiles(installDir, BACKUP_SUFFIX)
        if (saved) console.warn(ansis.yellow('已保留不同的命令和技能文件 / Preserved differing commands and skills in ' + saved))
      }
      catch (error) {
        console.warn(ansis.yellow(`Review remaining ${BACKUP_SUFFIX} backups before retrying: ${error}`))
      }
    }
    for (const dir of backedUp) {
      if (skillDirs.has(dir)) continue
      try {
        await fs.remove(dir + BACKUP_SUFFIX)
      }
      catch { /* non-critical: stale backup files */ }
    }
  }
  else {
    if (beforeUpdate) console.log(ansis.gray(`  Config snapshot: ccg-ros2-workflow backup restore ${beforeUpdate.id}`))
    // Failure: restore from backups so user still has a working installation
    process.exitCode = 1
    console.log()
    console.log(ansis.yellow.bold('  ⚠ 正在恢复旧版本文件 / Restoring old version files...'))
    let restored = 0
    for (const dir of backedUp) {
      const backupPath = dir + BACKUP_SUFFIX
      try {
        // Remove any partial install artifacts
        if (await fs.pathExists(dir)) {
          await fs.remove(dir)
        }
        if (await fs.pathExists(backupPath)) {
          await fs.move(backupPath, dir)
          restored++
        }
      }
      catch (restoreErr) {
        console.log(ansis.red(`  Failed to restore ${dir}: ${restoreErr}`))
      }
    }

    if (restored > 0) {
      console.log(ansis.green(`  ✓ 已恢复 ${restored} 个目录 / Restored ${restored} directories`))
      console.log(ansis.gray('    旧版命令仍可正常使用 / Old commands still work'))
    }
    console.log()
    console.log(ansis.yellow(i18n.t('update:manualRetry')))
    console.log(ansis.cyan('  npx ccg-ros2-workflow@latest'))
    return
  }

  console.log()
  console.log(ansis.green.bold(`✅ ${i18n.t('update:updateDone')}`))
  console.log()
  if (compareVersions(toVersion, fromVersion) > 0) {
    console.log(ansis.gray(i18n.t('update:upgradedFromTo', { from: fromVersion, to: toVersion })))
  }
  else {
    console.log(ansis.gray(i18n.t('update:reinstalled', { version: toVersion })))
  }
  console.log()
}
