import fs from 'fs-extra'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'pathe'
import { parse } from 'smol-toml'
import { engines, version } from '../../package.json'
import { ccgHooksTrusted, hasCcgHook, installedCcgHookTrustEntries, installedHookCommand } from './codex-hook-trust'
import type { SkillManagerOptions } from './skill-manager'
import { listSkills, SKILL_MANIFEST_FILE } from './skill-manager'
import { EXPECTED_BINARY_VERSION, parseWrapperVersion } from './installer'
import { AGY_CLI, executeVersion, probeAgyOutputFormat } from './cli-probe'
import { remainingLegacyEntries, retiredSnapshots } from './legacy-skills'
import { hasLegacyWrapperPermission, legacyPermissionWarning } from './wrapper-permission'

export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip'
interface WrapperAccess {
  source: 'wrapper'
  default: 'host'
  backends: Record<string, string[]>
}

export interface DoctorCheck {
  access?: WrapperAccess
  id: string
  label: string
  status: DoctorStatus
  detail: string
  remediation: string | null
}
export interface DoctorReport {
  schemaVersion: 1
  version: string
  mode: 'claude' | 'codex' | 'both' | 'skills' | 'none'
  backends: string[]
  checks: DoctorCheck[]
  failureCount: number
  warningCount: number
}
export interface DoctorDependencies {
  home?: string
  installDir?: string
  codexDir?: string
  configPath?: string
  platform?: NodeJS.Platform
  nodeVersion?: string
  exec?: (file: string, args: string[]) => string | null
  output?: (text: string) => void
  setExitCode?: (code: number) => void
  skillPaths?: Partial<Record<'claude' | 'codex', SkillManagerOptions>>
}
type RecordValue = Record<string, unknown>
const HOOK_FILES = ['task-utils.js', 'workflow-state.js', 'session-start.js', 'subagent-context.js', 'skill-router.js', 'session-guards.js']
const HOOK_EVENTS: Record<string, string[]> = {
  UserPromptSubmit: ['workflow-state.js', 'skill-router.js'],
  SessionStart: ['session-start.js'],
  PreToolUse: ['subagent-context.js'],
  PostToolUseFailure: ['session-guards.js'],
}
const HOOK_HANDLER_COUNT = Object.values(HOOK_EVENTS).flat().length
/** Registered only on Claude Code >= 2.1.101 (see installer.ts); absence isn't a failure. */
const OPTIONAL_HOOK_EVENTS = new Set(['PostToolUseFailure'])
const REQUIRED_HANDLER_COUNT = Object.entries(HOOK_EVENTS).filter(([e]) => !OPTIONAL_HOOK_EVENTS.has(e)).flatMap(([, n]) => n).length
/** Claude Code hook timeouts are seconds; CCG < 3.8 wrote milliseconds (10000 = ~2.8 h). */
const MAX_SANE_HOOK_TIMEOUT_SEC = 600
const BACKENDS: Record<string, { label: string, commands: string[], windows: string[] }> = {
  codex: { label: 'Codex CLI', commands: ['codex'], windows: ['codex.cmd', 'codex.exe'] },
  gemini: { label: 'Gemini CLI', commands: ['gemini'], windows: ['gemini.cmd'] },
  antigravity: AGY_CLI,
  claude: { label: 'Claude CLI', commands: ['claude'], windows: ['claude.exe', 'claude.cmd'] },
  kimi: { label: 'Kimi Code CLI', commands: ['kimi'], windows: ['kimi.exe'] },
  grok: { label: 'Grok CLI', commands: ['grok'], windows: ['grok.exe'] },
  opencode: { label: 'OpenCode CLI', commands: ['opencode'], windows: ['opencode.exe', 'opencode.cmd'] },
}

function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}
async function readText(path: string): Promise<string | null> {
  try { return await fs.readFile(path, 'utf8') }
  catch { return null }
}
async function files(path: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(path, { withFileTypes: true })
    return entries.filter(e => e.isFile()).map(e => e.name)
  }
  catch { return [] }
}
function check(id: string, label: string, status: DoctorStatus, detail: string, remediation?: string): DoctorCheck {
  return { id, label, status, detail, remediation: status === 'pass' || status === 'skip' ? null : remediation || 'Run npx ccg-ros2-workflow to repair the installation.' }
}
type SemVer = [number, number, number]
function parseSemVer(value: string): SemVer | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][\w.-]*)?$/.exec(value.trim())
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null
}
function compareSemVer(a: SemVer, b: SemVer): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}
/** Tiny subset of semver ranges, enough for package.json engines: `^x.y.z`, `>=x.y.z`, `x.y.z`, joined by `||`. */
export function satisfiesNodeRange(nodeVersion: string, range: string): boolean {
  const current = parseSemVer(nodeVersion)
  if (!current) return false
  return range.split('||').map(part => part.trim()).some((part) => {
    const caret = part.startsWith('^')
    const gte = part.startsWith('>=')
    const base = parseSemVer(part.slice(caret ? 1 : gte ? 2 : 0))
    if (!base) return false
    if (caret) return current[0] === base[0] && compareSemVer(current, base) >= 0
    return gte ? compareSemVer(current, base) >= 0 : compareSemVer(current, base) === 0
  })
}
/** pass inside engines.node; warn on a supported major outside the range; fail below the oldest major. */
export function nodeVersionCheck(nodeVersion: string, range: string = engines.node): DoctorCheck {
  const majors = range.split('||').map(part => parseSemVer(part.trim().replace(/^(\^|>=)/, ''))?.[0]).filter((m): m is number => m !== undefined)
  const current = parseSemVer(nodeVersion)
  const status: DoctorStatus = satisfiesNodeRange(nodeVersion, range) ? 'pass' : current && majors.length > 0 && current[0] >= Math.min(...majors) ? 'warn' : 'fail'
  return check('runtime.node', 'Node.js', status, `${nodeVersion} (requires ${range})`, `Install Node.js ${range}.`)
}
function versionDetail(raw: string): string {
  // Do not echo arbitrary executable output (or terminal escape sequences).
  const match = raw.match(/\b(?:v)?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)\b/)
  return match ? `v${match[1]}` : 'Available (--version succeeded)'
}

async function readConfiguration(path: string): Promise<{ config: RecordValue, result: DoctorCheck }> {
  const text = await readText(path)
  if (text === null) {
    return { config: {}, result: check('config', 'CCG config', 'warn', 'Not found or unreadable', 'Run npx ccg-ros2-workflow to configure model routing.') }
  }
  try {
    const config = record(parse(text))
    const configured = Object.keys(record(config.routing)).length > 0
    return { config, result: check('config', 'CCG config', configured ? 'pass' : 'fail', configured ? 'Readable TOML with model routing' : 'Missing model routing', 'Reconfigure model routing with npx ccg-ros2-workflow.') }
  }
  catch {
    return { config: {}, result: check('config', 'CCG config', 'fail', 'Invalid TOML', 'Repair config.toml syntax or run npx ccg-ros2-workflow to reconfigure.') }
  }
}

function selectedBackends(config: RecordValue): { names: string[], invalid: boolean } {
  const names = new Set<string>()
  const routing = record(config.routing)
  let invalid = false
  for (const section of ['frontend', 'backend', 'review']) {
    const route = record(routing[section])
    if ((section !== 'review' && typeof route.primary !== 'string') || !Array.isArray(route.models)) invalid = true
    const values = [route.primary, ...(Array.isArray(route.models) ? route.models : [])].filter(v => v !== undefined)
    for (const value of values) {
      if (typeof value !== 'string' || !Object.hasOwn(BACKENDS, value)) invalid = true
      else names.add(value)
    }
    if (Array.isArray(route.models) && route.models.length === 0) invalid = true
  }
  return { names: [...names].sort(), invalid }
}

async function modeChecks(installDir: string, codexDir: string, hasNativeSkills: boolean) {
  const commandFiles = (await files(join(installDir, 'commands', 'ccg'))).filter(f => f.endsWith('.md'))
  const claude = commandFiles.length > 0 || await fs.pathExists(join(installDir, 'commands', 'ccg.md'))
  const marker = await readText(join(codexDir, '.ccg-version'))
  const agents = await readText(join(codexDir, 'AGENTS.md'))
  const codex = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(marker?.trim() || '') || !!agents?.includes('<!-- CCG:START')
  const mode: DoctorReport['mode'] = claude ? (codex ? 'both' : 'claude') : (codex ? 'codex' : hasNativeSkills ? 'skills' : 'none')
  return { mode, commandFiles, managedAgents: !!agents?.includes('<!-- CCG:START') }
}

function normalized(command: string): string { return command.replaceAll('\\', '/') }
function registeredHandlers(settings: RecordValue, event: string): RecordValue[] {
  const entries = record(settings.hooks)[event]
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry) => {
    const handlers = record(entry).hooks
    return Array.isArray(handlers)
      ? handlers.map(record).filter(h => h.type === 'command' && typeof h.command === 'string')
      : []
  })
}
function registeredCommands(settings: RecordValue, event: string): string[] {
  return registeredHandlers(settings, event).map(h => String(h.command))
}
async function references(command: string, path: string): Promise<boolean> {
  // The installer emits literal paths. Match complete tokens without invoking a
  // shell, and resolve e.g. /tmp vs /private/tmp only for a possible match.
  const value = normalized(command.replaceAll("'\\''", '\0'))
  const expected = normalized(path)
  for (const token of value.matchAll(/(?:^|\s)(?:"([^"]*)"|'([^']*)'|([^\s'"]+))(?=\s|$)/g)) {
    const file = (token[1] ?? token[2] ?? token[3]).replaceAll('\0', "'")
    if (file === expected) return true
    if (!isAbsolute(file) || file.startsWith('//') || basename(file) !== basename(expected)) continue
    try {
      if (await fs.realpath(file) === await fs.realpath(path)) return true
    }
    catch { /* A missing or inaccessible hook does not match. */ }
  }
  return false
}

async function claudeChecks(installDir: string, commandFiles: string[]): Promise<DoctorCheck[]> {
  const hookDir = join(installDir, 'hooks', 'ccg')
  const hookFiles = await files(hookDir)
  const missing = HOOK_FILES.filter(f => !hookFiles.includes(f))
  const settings = await readText(join(installDir, 'settings.json'))
  let registered = 0
  let requiredRegistered = 0
  let staleTimeouts = 0
  let oldPermission = false
  try {
    const json = record(JSON.parse(settings || '{}'))
    oldPermission = hasLegacyWrapperPermission(record(json.permissions).allow)
    for (const [event, names] of Object.entries(HOOK_EVENTS)) {
      const handlers = registeredHandlers(json, event)
      for (const name of names) {
        const registeredPaths = await Promise.all(handlers.map(h => references(String(h.command), join(hookDir, name))))
        const matches = handlers.filter((_, index) => registeredPaths[index])
        if (matches.length > 0) {
          registered++
          if (!OPTIONAL_HOOK_EVENTS.has(event)) requiredRegistered++
        }
        if (matches.some(h => typeof h.timeout === 'number' && h.timeout > MAX_SANE_HOOK_TIMEOUT_SEC)) staleTimeouts++
      }
    }
  }
  catch { /* Report broken registration without echoing settings or errors. */ }
  const rules = (await files(join(installDir, 'rules'))).filter(f => f.startsWith('ccg-') && f.endsWith('.md'))
  const hasEngineCommand = await fs.pathExists(join(installDir, 'commands', 'ccg.md'))
  return [
    check('claude.commands', 'Commands', commandFiles.length > 0 || hasEngineCommand ? 'pass' : 'fail', `${commandFiles.length} workflow commands${hasEngineCommand ? ', engine entry installed' : ''}`),
    check('claude.hooks', 'Hooks', missing.length === 0 ? 'pass' : 'fail', `${HOOK_FILES.length - missing.length}/${HOOK_FILES.length} scripts${missing.length ? `; missing: ${missing.join(', ')}` : ''}`),
    check('claude.hook-registration', 'Hook registration', requiredRegistered < REQUIRED_HANDLER_COUNT ? 'fail' : staleTimeouts > 0 ? 'warn' : 'pass', `${registered}/${HOOK_HANDLER_COUNT} handlers across ${Object.keys(HOOK_EVENTS).length} events in settings.json${requiredRegistered === REQUIRED_HANDLER_COUNT && registered < HOOK_HANDLER_COUNT ? '; optional PostToolUseFailure guard not registered (needs Claude Code >= 2.1.101)' : ''}${staleTimeouts > 0 ? `; ${staleTimeouts} with a timeout over ${MAX_SANE_HOOK_TIMEOUT_SEC}s (milliseconds from an older CCG; run ccg-ros2-workflow update)` : ''}`),
    check('claude.rules', 'Rules', rules.length >= 2 ? 'pass' : 'warn', `${rules.length} CCG rules installed`),
    ...(oldPermission ? [check('claude.wrapper-permissions', 'Wrapper permissions', 'warn', 'Historical broad wrapper permission in settings.json', legacyPermissionWarning)] : []),
  ]
}

async function codexChecks(codexDir: string, managedAgents: boolean): Promise<DoctorCheck[]> {
  const required = ['agents/ccg-implement.toml', 'agents/ccg-review.toml', 'agents/ccg-research.toml', 'hooks/ccg-workflow.py']
  const present = await Promise.all(required.map(path => fs.pathExists(join(codexDir, path))))
  let settings: RecordValue = {}
  try {
    settings = record(JSON.parse(await readText(join(codexDir, 'hooks.json')) || '{}'))
  }
  catch { /* Do not expose user hook commands. */ }
  let validConfig = false
  let parsedConfig: RecordValue = {}
  const configText = await readText(join(codexDir, 'config.toml'))
  try {
    parsedConfig = configText === null ? {} : record(parse(configText))
    validConfig = configText !== null
  }
  catch { /* Configuration contents and errors may contain provider secrets. */ }
  const trustEntries = await installedCcgHookTrustEntries(settings, codexDir)
  const hookRegistered = hasCcgHook(settings, codexDir)
  // A legacy path needs reinstalling; a current path with user options needs
  // manual review. Do not claim to know Codex's trust hash for a custom matcher.
  const legacyOnly = hookRegistered && !registeredCommands(settings, 'UserPromptSubmit').includes(installedHookCommand(codexDir))
  const hookTrusted = ccgHooksTrusted(trustEntries, parsedConfig)
  const marker = await readText(join(codexDir, '.ccg-version'))
  return [
    check('codex.agents', 'Codex mode', managedAgents ? 'pass' : 'fail', managedAgents ? 'CCG managed AGENTS.md installed' : 'CCG managed AGENTS.md missing', 'Run ccg-ros2-workflow codex-mode install.'),
    check('codex.artifacts', 'Codex files', present.every(Boolean) ? 'pass' : 'fail', `${present.filter(Boolean).length}/${required.length} managed agent and hook files`, 'Run ccg-ros2-workflow codex-mode install.'),
    check('codex.hook-registration', 'Codex hooks', hookRegistered ? 'pass' : 'fail', hookRegistered ? 'CCG workflow hook registered' : 'CCG workflow hook not registered', 'Run ccg-ros2-workflow codex-mode install.'),
    ...(hookRegistered ? [legacyOnly
      ? check('codex.hook-trust', 'Codex hook trust', 'warn', 'Outdated CCG hook registration', 'Run ccg-ros2-workflow codex-mode install.')
      : check('codex.hook-trust', 'Codex hook trust', hookTrusted ? 'pass' : 'warn', hookTrusted ? 'CCG workflow hook trusted' : !trustEntries.length ? 'Custom CCG hook registration; verify its approval in /hooks' : 'CCG workflow hook not trusted; codex-cli >= 0.129 skips it', 'Run ccg-ros2-workflow codex-mode install, or review and trust ccg-workflow.py in Codex with /hooks.')] : []),
    check('codex.config', 'Codex config', validConfig ? 'pass' : 'fail', validConfig ? 'Readable Codex TOML' : 'Missing or invalid Codex TOML', 'Run ccg-ros2-workflow codex-mode install or repair the existing Codex config.toml.'),
    check('codex.version', 'Codex marker', /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(marker?.trim() || '') ? 'pass' : 'fail', marker ? 'CCG version marker present' : 'CCG version marker missing', 'Run ccg-ros2-workflow codex-mode install.'),
  ]
}

function readWrapperAccess(raw: string | null): WrapperAccess | null {
  if (!raw || raw.length > 8192) return null
  try {
    const data = record(JSON.parse(raw))
    if (data.version !== EXPECTED_BINARY_VERSION || data.default !== 'host') return null
    const allowed = new Set(['host', 'read-only', 'workspace-write', 'plan'])
    const backends: Record<string, string[]> = {}
    for (const [name, entries] of Object.entries(record(data.backends))) {
      if (!Object.hasOwn(BACKENDS, name) || !Array.isArray(entries) || !entries.includes('host')
        || entries.some(value => !allowed.has(value))) return null
      backends[name] = entries
    }
    return Object.keys(backends).length ? { source: 'wrapper', default: 'host', backends } : null
  }
  catch { return null }
}

async function wrapperCheck(installDir: string, platform: NodeJS.Platform, exec: NonNullable<DoctorDependencies['exec']>, standalone = false): Promise<DoctorCheck> {
  const wrapper = join(installDir, 'bin', platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper')
  const raw = await fs.pathExists(wrapper) ? exec(wrapper, ['--version']) : null
  const label = standalone ? 'External delegation' : 'Binary'
  if (!raw) return standalone
    ? check('binary.wrapper', label, 'warn', 'Wrapper not installed or not runnable; M+ external model delegation is unavailable', 'Run ccg-ros2-workflow init to install the external model delegation toolchain.')
    : check('binary.wrapper', label, 'fail', 'codeagent-wrapper not found or --version failed')
  const version = parseWrapperVersion(raw)
  if (version !== EXPECTED_BINARY_VERSION) {
    return check('binary.wrapper', label, 'warn', `codeagent-wrapper version ${version ?? 'unrecognized'}, expected ${EXPECTED_BINARY_VERSION}, policy unknown`, 'Run ccg-ros2-workflow update.')
  }
  const access = readWrapperAccess(exec(wrapper, ['--access-policy']))
  if (!access) return check('binary.wrapper', label, 'warn', `v${version} · policy unknown`, 'Check codeagent-wrapper --access-policy before delegating.')
  const support = Object.entries(access.backends).map(([name, modes]) => `${name} (${modes.join(', ')})`).join(' · ')
  const detail = `v${version} · default ${access.default} · ${support} · plan is advisory. Host settings were not probed.`
  return { ...check('binary.wrapper', label, 'pass', detail), access }
}

async function standaloneDelegationChecks(installDir: string, codexDir: string, home: string, platform: NodeJS.Platform, exec: NonNullable<DoctorDependencies['exec']>): Promise<DoctorCheck[]> {
  const agents = await readText(join(codexDir, 'AGENTS.md')) || ''
  const names = [...new Set([...agents.matchAll(/--backend ([a-z][a-z0-9-]*)\b/g)].map(match => match[1]))].filter(name => Object.hasOwn(BACKENDS, name))
  const promptFiles = names.flatMap(name => ['analyzer', 'reviewer'].map(role => join(installDir, '.ccg', 'prompts', name, `${role}.md`)))
  const hasPrompts = promptFiles.length > 0 && (await Promise.all(promptFiles.map(path => fs.pathExists(path)))).every(Boolean)
  const drivers = await backendChecks(names.filter(name => name !== 'codex'), false, home, platform, exec)
  return [
    await wrapperCheck(installDir, platform, exec, true),
    check('codex.role-prompts', 'Delegation prompts', hasPrompts ? 'pass' : 'warn', hasPrompts ? 'External role prompts found' : 'Role prompts not installed; external model delegation is incomplete', 'Run ccg-ros2-workflow init to install role prompts and configure external model CLIs.'),
    ...drivers.map(driver => ({ ...driver, id: driver.id.replace('cli.', 'cli.delegation.'), status: driver.status === 'fail' ? 'warn' as const : driver.status, detail: driver.status === 'fail' ? `${driver.detail}; external model delegation is unavailable` : driver.detail })),
  ]
}

async function backendChecks(names: string[], pureClaude: boolean, home: string, platform: NodeJS.Platform, exec: NonNullable<DoctorDependencies['exec']>) {
  if (pureClaude) return [check('routing.pure-claude', 'Pure Claude Code', 'pass', 'Agent Teams mode; no external model CLI required')]
  const checks: DoctorCheck[] = []
  for (const name of names) {
    const spec = BACKENDS[name]
    const candidates = platform === 'win32' ? spec.windows : spec.commands
    let output: string | null = null
    let selected: string | undefined
    for (const command of candidates) {
      output = exec(command, ['--version'])
      if (output) { selected = command; break }
    }
    if (!output && name === 'grok') {
      const fallback = join(home, '.grok', 'bin', platform === 'win32' ? 'grok.exe' : 'grok')
      if (await fs.pathExists(fallback)) output = exec(fallback, ['--version'])
    }
    checks.push(check(`cli.${name}`, spec.label, output ? 'pass' : 'fail', output ? versionDetail(output) : 'Not found or --version failed', `Install ${spec.label} and ensure ${spec.commands[0]} is on PATH, then run ccg-ros2-workflow doctor.`))
    if (name === 'antigravity' && selected) {
      const available = probeAgyOutputFormat(selected, exec) === 'supported'
      checks.push(check('cli.antigravity.output-format', 'Antigravity stream output', available ? 'pass' : 'warn',
        available ? 'agy supports --output-format' : 'Could not confirm --output-format support; the wrapper needs stream-json.',
        'Run agy update, then confirm agy --help lists --output-format.'))
    }
  }
  return checks
}

async function mcpCheck(home: string, codexDir: string, mode: DoctorReport['mode']): Promise<DoctorCheck> {
  let count = 0
  let invalid = false
  for (const [path, kind] of [[join(home, '.claude.json'), 'json'], [join(codexDir, 'config.toml'), 'toml']]) {
    if ((kind === 'json' && mode === 'codex') || (kind === 'toml' && mode === 'claude')) continue
    const text = await readText(path)
    if (!text) continue
    try {
      const parsed = record(kind === 'json' ? JSON.parse(text) : parse(text))
      count += Object.keys(record(parsed[kind === 'json' ? 'mcpServers' : 'mcp_servers'])).length
    }
    catch { invalid = true }
  }
  return check('mcp.config', 'MCP servers', invalid ? 'warn' : count ? 'pass' : 'warn', invalid ? 'MCP configuration unreadable' : `${count} configured (connectivity not tested)`, 'Run ccg-ros2-workflow diagnose-mcp for MCP configuration and connectivity checks.')
}

function nativeSkillPaths(home: string, installDir: string, target: 'claude' | 'codex', deps: DoctorDependencies) {
  const root = target === 'claude' ? installDir : join(home, '.agents')
  return { nativeDir: join(root, 'skills'), storeDir: join(root, '.ccg-skills'), ...deps.skillPaths?.[target], target }
}

async function skillChecks(home: string, installDir: string, mode: DoctorReport['mode'], deps: DoctorDependencies): Promise<DoctorCheck[]> {
  const targets: ('claude' | 'codex')[] = []
  for (const target of ['claude', 'codex'] as const) {
    const paths = nativeSkillPaths(home, installDir, target, deps)
    if (mode === 'both' || mode === target || await fs.pathExists(join(paths.storeDir, SKILL_MANIFEST_FILE))) targets.push(target)
  }
  const checks = await Promise.all(targets.map(async (target) => {
    const paths = nativeSkillPaths(home, installDir, target, deps)
    const id = `${target}.skills`
    if (!await fs.pathExists(join(paths.storeDir, SKILL_MANIFEST_FILE))) {
      const legacy = await fs.pathExists(join(installDir, 'skills', 'ccg', 'SKILL.md'))
      return check(id, `${target === 'claude' ? 'Claude' : 'Codex'} skills`, 'warn', legacy ? 'Legacy bundled skills found; native selection not configured' : 'No managed native skill selection', `Run ccg-ros2-workflow skills list --target ${target} to select native skills.`)
    }
    try {
      const entries = (await listSkills(paths)).filter(entry => entry.installed)
      const broken = entries.filter(entry => !entry.healthy)
      return check(id, `${target === 'claude' ? 'Claude' : 'Codex'} skills`, broken.length ? 'fail' : 'pass', `${entries.length - broken.length}/${entries.length} managed skills healthy`, `Run ccg-ros2-workflow skills update --target ${target} to repair managed skills.`)
    }
    catch {
      return check(id, `${target === 'claude' ? 'Claude' : 'Codex'} skills`, 'fail', 'Managed skill manifest or directories are invalid', `Inspect managed skill paths and run ccg-ros2-workflow skills list --target ${target}.`)
    }
  }))
  for (const target of targets) {
    const { storeDir } = nativeSkillPaths(home, installDir, target, deps)
    const stale = await retiredSnapshots(storeDir).catch(() => null)
    if (!stale || stale.length) checks.push(check(`${target}.retired-cache`, 'Retired skill cache', 'warn',
      stale ? `${stale.length} snapshots retain obsolete skill files` : 'Could not inspect skill cache',
      `Run ccg-ros2-workflow skills update --target ${target}. Review preserved edits in .ccg-skills/snapshots.`))
  }
  return checks
}

export async function collectDoctorReport(deps: DoctorDependencies = {}): Promise<DoctorReport> {
  const home = deps.home || homedir()
  const installDir = deps.installDir || join(home, '.claude')
  const codexDir = deps.codexDir || join(home, '.codex')
  const configPath = deps.configPath || join(installDir, '.ccg', 'config.toml')
  const platform = deps.platform || process.platform
  const exec = deps.exec || executeVersion
  const nodeVersion = deps.nodeVersion || process.version
  const { config, result } = await readConfiguration(configPath)
  const nativeManifests = await Promise.all((['claude', 'codex'] as const).map(target => fs.pathExists(join(nativeSkillPaths(home, installDir, target, deps).storeDir, SKILL_MANIFEST_FILE))))
  const { mode, commandFiles, managedAgents } = await modeChecks(installDir, codexDir, nativeManifests.some(Boolean))
  const workflowInstalled = mode === 'claude' || mode === 'both'
  if (mode === 'codex') {
    result.status = result.status === 'warn' ? 'skip' : result.status === 'fail' ? 'warn' : 'pass'
    if (result.status === 'skip') result.detail = 'Claude routing config is optional for standalone Codex mode'
    result.remediation = result.status === 'warn' ? 'Repair optional Claude routing config before enabling external model delegation.' : null
  }
  if (workflowInstalled && result.status === 'warn') result.status = 'fail'
  const { names, invalid } = workflowInstalled ? selectedBackends(config) : { names: mode === 'codex' ? ['codex'] : [], invalid: false }
  const pureClaude = names.length === 1 && names[0] === 'claude' && !invalid
  const checks: DoctorCheck[] = [
    nodeVersionCheck(nodeVersion),
    result,
    check('installation.mode', 'Installation', mode === 'none' ? 'fail' : 'pass', mode === 'none' ? 'No CCG managed installation found' : `CCG ${mode} mode`),
  ]
  if (workflowInstalled && Object.keys(config).length > 0) checks.push(check('routing.backends', 'Model routing', invalid ? 'fail' : 'pass', invalid ? 'Invalid or unsupported backend routing' : names.join(', '), 'Reconfigure frontend, backend and review routing with npx ccg-ros2-workflow.'))
  if (workflowInstalled) checks.push(...await claudeChecks(installDir, commandFiles))
  if (workflowInstalled || nativeManifests[0]) {
    const performance = record(config.performance)
    const native = performance.skillsMode !== 'legacy' && (performance.skillsMode === 'native' || Array.isArray(performance.skillsProfile) || nativeManifests[0])
    const entries = await remainingLegacyEntries(installDir, native)
    if (entries.length) checks.push(check('claude.legacy-skills', 'Legacy skill files', 'warn', entries.join(', '), 'Review preserved files and remove obsolete commands manually. Re-run init to clean unmodified legacy entries.'))
  }
  if (mode === 'codex' || mode === 'both') checks.push(...await codexChecks(codexDir, managedAgents))
  if (mode === 'codex') checks.push(...await standaloneDelegationChecks(installDir, codexDir, home, platform, exec))
  if (!pureClaude && workflowInstalled) {
    checks.push(await wrapperCheck(installDir, platform, exec))
  }
  checks.push(...await backendChecks(names, pureClaude, home, platform, exec))
  checks.push(...await skillChecks(home, installDir, mode, deps))
  checks.push(await mcpCheck(home, codexDir, mode))
  return { schemaVersion: 1, version, mode, backends: names, checks, failureCount: checks.filter(c => c.status === 'fail').length, warningCount: checks.filter(c => c.status === 'warn').length }
}
