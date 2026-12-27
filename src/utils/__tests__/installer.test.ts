import { createHash } from 'node:crypto'
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'fs-extra'
import { getAllCommandIds, getWorkflowById, getWorkflowConfigs, injectConfigVariables, installWorkflows, uninstallWorkflows, verifyBinaryVersion } from '../installer'

const fixture = vi.hoisted(() => ({
  asset: '',
  downloads: [] as { url: string, destination: string }[],
  simulatedPlatform: false,
  failDownloads: false,
  versionOverride: '',
  badChecksum: false,
  stagedProbes: 0,
}))
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, execFile: vi.fn((file, args, _options, cb) => {
    if (file !== 'curl' || args.at(-1) !== 'https://github.com/GuYu-001/ccg-ros2-workflow/releases/download/preset/SHA256SUMS')
      throw new Error('Unexpected checksum URL')
    const asset = basename(fixture.downloads.at(-1)!.url)
    const digest = fixture.badChecksum ? '0'.repeat(64) : createHash('sha256').update(readFileSync(fixture.asset)).digest('hex')
    cb(null, `${digest}  ${asset}\n`)
  }), execFileSync: vi.fn((file: string, args: string[], options?: import('node:child_process').ExecFileSyncOptions) => {
    if (file === 'curl') {
      const destination = args[args.indexOf('-o') + 1]
      const url = args.at(-1)!
      if (!destination || !fixture.asset) throw new Error('Unexpected fixture download request')
      fixture.downloads.push({ destination, url })
      if (fixture.failDownloads) {
        writeFileSync(destination, 'partial download')
        throw new Error('Fixture release download interrupted')
      }
      copyFileSync(fixture.asset, destination)
      return Buffer.alloc(0)
    }
    if (basename(file).startsWith('.ccg-') && args[0] === '--version') fixture.stagedProbes++
    if ((fixture.simulatedPlatform || fixture.versionOverride) && args[0] === '--version') {
      return `codeagent-wrapper version ${fixture.versionOverride || '5.17.0-ros2.1'}\n`
    }
    const output = actual.execFileSync(file, args, options)
    // Windows uses a runnable Node PE fixture. Verify execution for real, then
    // normalize its identity; this checks installation, not the real Go binary.
    return process.platform === 'win32' && file.endsWith('.exe') && args[0] === '--version'
      ? 'codeagent-wrapper version 5.17.0-ros2.1\n' : output
  }) }
})
let assetDirectory: string
beforeAll(async () => {
  assetDirectory = await fs.mkdtemp(join(tmpdir(), 'ccg-binary-fixture-'))
  fixture.asset = join(assetDirectory, 'wrapper-asset')
  if (process.platform === 'win32') await fs.copy(process.execPath, fixture.asset)
  else await fs.writeFile(fixture.asset, '#!/usr/bin/env node\nconsole.log("codeagent-wrapper version 5.17.0-ros2.1")\n', { mode: 0o600 })
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('Installer tests must not use live HTTP'))))
})
afterAll(async () => { vi.unstubAllGlobals(); await fs.remove(assetDirectory) })

/** Preinstall a matching runnable fixture for tests whose purpose is not downloading. */
async function installWithFixture(...args: Parameters<typeof installWorkflows>) {
  const destination = join(args[1], 'bin', process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper')
  await fs.ensureDir(join(args[1], 'bin'))
  await fs.copyFile(fixture.asset, destination)
  if (process.platform !== 'win32') await fs.chmod(destination, 0o755)
  return installWorkflows(...args)
}

// Helper: find package root
function findPackageRoot(): string {
  let dir = import.meta.dirname
  for (let i = 0; i < 10; i++) {
    try {
      readFileSync(join(dir, 'package.json'))
      return dir
    }
    catch {
      dir = join(dir, '..')
    }
  }
  throw new Error('Could not find package root')
}

const PACKAGE_ROOT = findPackageRoot()
const TEMPLATES_DIR = join(PACKAGE_ROOT, 'templates', 'commands')
const LEGACY_TEMPLATES_DIR = join(PACKAGE_ROOT, 'templates', 'commands-legacy')

// ─────────────────────────────────────────────────────────────
// A. Workflow registry consistency
// ─────────────────────────────────────────────────────────────
describe('workflow registry', () => {
  it('uses registered spec command names in the implementation handoff', () => {
    const impl = readFileSync(join(TEMPLATES_DIR, 'spec-impl.md'), 'utf8')
    expect(impl).toContain('/ccg:spec-impl')
    expect(impl).not.toContain('/ccg:spec:')
  })
  it('getAllCommandIds returns at least 20 commands', () => {
    const ids = getAllCommandIds()
    expect(ids.length).toBeGreaterThanOrEqual(20)
  })

  it('every command ID has a matching template file', () => {
    const ids = getAllCommandIds()
    for (const id of ids) {
      const workflow = getWorkflowById(id)
      expect(workflow, `workflow config missing for: ${id}`).toBeDefined()
      for (const cmd of workflow!.commands) {
        const corePath = join(TEMPLATES_DIR, `${cmd}.md`)
        const legacyPath = join(LEGACY_TEMPLATES_DIR, `${cmd}.md`)
        expect(
          fs.existsSync(corePath) || fs.existsSync(legacyPath),
          `template missing: ${cmd}.md (checked commands/ and commands-legacy/)`,
        ).toBe(true)
      }
    }
  })

  it('every template file has a matching workflow config', () => {
    const coreFiles = readdirSync(TEMPLATES_DIR)
      .filter(f => f.endsWith('.md'))
      .map(f => f.replace('.md', ''))
    const legacyFiles = fs.existsSync(LEGACY_TEMPLATES_DIR)
      ? readdirSync(LEGACY_TEMPLATES_DIR).filter(f => f.endsWith('.md')).map(f => f.replace('.md', ''))
      : []
    const allTemplates = [...coreFiles, ...legacyFiles]
    const allCommands = getAllCommandIds()
      .flatMap(id => getWorkflowById(id)!.commands)

    for (const template of allTemplates) {
      expect(
        allCommands.includes(template),
        `template "${template}.md" has no workflow config`,
      ).toBe(true)
    }
  })

  it('getWorkflowConfigs returns sorted by order', () => {
    const configs = getWorkflowConfigs()
    for (let i = 1; i < configs.length; i++) {
      expect(configs[i].order).toBeGreaterThanOrEqual(configs[i - 1].order)
    }
  })

  it('all workflows have both name and nameEn', () => {
    const configs = getWorkflowConfigs()
    for (const config of configs) {
      expect(config.name, `${config.id} missing name`).toBeTruthy()
      expect(config.nameEn, `${config.id} missing nameEn`).toBeTruthy()
    }
  })

  it('all workflow IDs are unique', () => {
    const ids = getAllCommandIds()
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('getWorkflowById returns undefined for unknown id', () => {
    expect(getWorkflowById('nonexistent')).toBeUndefined()
  })
})

// ─────────────────────────────────────────────────────────────
// B. injectConfigVariables — routing & liteMode
// ─────────────────────────────────────────────────────────────
describe('injectConfigVariables — routing variables', () => {
  it('injects frontend primary model', () => {
    const input = 'primary: {{FRONTEND_PRIMARY}}'
    const result = injectConfigVariables(input, {
      routing: { frontend: { models: ['gemini'], primary: 'gemini' } },
    })
    expect(result).toBe('primary: gemini')
  })

  it('injects backend primary model', () => {
    const input = 'primary: {{BACKEND_PRIMARY}}'
    const result = injectConfigVariables(input, {
      routing: { backend: { models: ['codex'], primary: 'codex' } },
    })
    expect(result).toBe('primary: codex')
  })

  it('injects frontend models as JSON', () => {
    const input = 'models: {{FRONTEND_MODELS}}'
    const result = injectConfigVariables(input, {
      routing: { frontend: { models: ['gemini', 'claude'] } },
    })
    expect(result).toBe('models: ["gemini","claude"]')
  })

  it('injects review models', () => {
    const input = 'review: {{REVIEW_MODELS}}'
    const result = injectConfigVariables(input, {
      routing: { review: { models: ['codex', 'gemini'] } },
    })
    expect(result).toBe('review: ["codex","gemini"]')
  })

  it('injects routing mode', () => {
    const input = 'mode: {{ROUTING_MODE}}'
    const result = injectConfigVariables(input, {
      routing: { mode: 'smart' },
    })
    expect(result).toBe('mode: smart')
  })

  it('defaults to standard routing when not specified', () => {
    const input = '{{FRONTEND_PRIMARY}} / {{BACKEND_PRIMARY}}'
    const result = injectConfigVariables(input, {})
    expect(result).toBe('antigravity / codex')
  })
})

describe('injectConfigVariables — liteMode', () => {
  it('injects --lite flag when liteMode is true', () => {
    const input = 'codeagent-wrapper {{LITE_MODE_FLAG}}--backend codex'
    const result = injectConfigVariables(input, { liteMode: true })
    expect(result).toBe('codeagent-wrapper --lite --backend codex')
  })

  it('injects empty string when liteMode is false', () => {
    const input = 'codeagent-wrapper {{LITE_MODE_FLAG}}--backend codex'
    const result = injectConfigVariables(input, { liteMode: false })
    expect(result).toBe('codeagent-wrapper --backend codex')
  })

  it('injects empty string when liteMode is not specified', () => {
    const input = 'codeagent-wrapper {{LITE_MODE_FLAG}}--backend codex'
    const result = injectConfigVariables(input, {})
    expect(result).toBe('codeagent-wrapper --backend codex')
  })
})

// ─────────────────────────────────────────────────────────────
// C. Template variable completeness
// ─────────────────────────────────────────────────────────────
describe('template variable completeness', () => {
  function collectTemplateFiles(dir: string): string[] {
    const files: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        files.push(...collectTemplateFiles(fullPath))
      }
      else if (entry.name.endsWith('.md')) {
        files.push(fullPath)
      }
    }
    return files
  }

  const allTemplates = collectTemplateFiles(TEMPLATES_DIR)

  it('finds template files', () => {
    expect(allTemplates.length).toBeGreaterThan(0)
  })

  for (const file of allTemplates) {
    const relativePath = file.replace(PACKAGE_ROOT + '/', '')

    it(`${relativePath}: no unprocessed {{variables}} after full injection`, () => {
      const content = readFileSync(file, 'utf-8')
      const result = injectConfigVariables(content, {
        routing: {
          mode: 'smart',
          frontend: { models: ['gemini'], primary: 'gemini' },
          backend: { models: ['codex'], primary: 'codex' },
          review: { models: ['codex', 'gemini'] },
        },
        liteMode: false,
        mcpProvider: 'ace-tool',
      })

      // Find any remaining {{ }} template variables
      const remaining = result.match(/\{\{[A-Z_]+\}\}/g) || []
      // Filter out known non-CCG variables (user-facing placeholders like {{项目路径}})
      const ccgVars = remaining.filter(v =>
        !v.includes('项目') && !v.includes('相关') && !v.includes('WORKDIR'),
      )
      expect(ccgVars, `unprocessed variables in ${relativePath}: ${ccgVars.join(', ')}`).toEqual([])
    })
  }
})

// ─────────────────────────────────────────────────────────────
// D. installWorkflows E2E — contextweaver provider
//    Skipped by default: this provider triggers a real
//    `npm install -g @hsingjui/contextweaver` which performs
//    network IO and may need sudo. Run manually when validating
//    contextweaver flow: `vitest --testNamePattern contextweaver`
// ─────────────────────────────────────────────────────────────
describe.skip('installWorkflows E2E — mcpProvider="contextweaver"', () => {
  const tmpDir = join(tmpdir(), `ccg-test-cw-${Date.now()}`)

  afterAll(async () => {
    await fs.remove(tmpDir)
  })

  it('installs all workflows without errors', async () => {
    const result = await installWithFixture(getAllCommandIds(), tmpDir, true, {
      mcpProvider: 'contextweaver',
    })
    expect(result.success).toBe(true)
    expect(result.errors).toEqual([])
  }, 120_000)

  it('generated command files contain contextweaver references', async () => {
    const planContent = readFileSync(join(tmpDir, 'commands', 'ccg', 'plan.md'), 'utf-8')
    expect(planContent).toContain('mcp__contextweaver__codebase-retrieval')
    expect(planContent).not.toContain('{{MCP_SEARCH_TOOL}}')
    expect(planContent).not.toContain('mcp__ace-tool')
  })

  it('generated agent planner uses contextweaver in tools', async () => {
    const content = readFileSync(join(tmpDir, 'agents', 'ccg', 'planner.md'), 'utf-8')
    expect(content).toContain('mcp__contextweaver__codebase-retrieval')
  })
})

// ─────────────────────────────────────────────────────────────
// E. uninstallWorkflows E2E
// ─────────────────────────────────────────────────────────────
describe('uninstallWorkflows E2E', () => {
  const tmpDir = join(tmpdir(), `ccg-test-uninstall-${Date.now()}`)

  afterAll(async () => {
    await fs.remove(tmpDir)
  })

  it('installs then uninstalls cleanly', async () => {
    // First install
    const installResult = await installWithFixture(getAllCommandIds(), tmpDir, true, {
      mcpProvider: 'ace-tool',
    })
    expect(installResult.success).toBe(true)

    // Verify files exist
    expect(fs.existsSync(join(tmpDir, 'commands', 'ccg', 'workflow.md'))).toBe(true)

    // Now uninstall
    const uninstallResult = await uninstallWorkflows(tmpDir)
    expect(uninstallResult.success).toBe(true)
    expect(uninstallResult.removedCommands.length).toBeGreaterThan(0)

    // Verify commands directory removed
    expect(fs.existsSync(join(tmpDir, 'commands', 'ccg'))).toBe(false)
  })

  it('uninstall on empty dir succeeds without errors', async () => {
    const emptyDir = join(tmpdir(), `ccg-test-empty-${Date.now()}`)
    const result = await uninstallWorkflows(emptyDir)
    expect(result.success).toBe(true)
    expect(result.errors).toEqual([])
    await fs.remove(emptyDir)
  })
})

// ─────────────────────────────────────────────────────────────
// F. Binary installation
// ─────────────────────────────────────────────────────────────
describe('installWorkflows — binary installation', () => {
  const tmpDir = join(tmpdir(), `ccg-test-bin-${Date.now()}`)

  afterAll(async () => {
    await fs.remove(tmpDir)
  })

  it('removes only stale wrapper staging files even when the installed version matches', async () => {
    const dir = join(tmpDir, 'interrupted')
    const bin = join(dir, 'bin')
    const stale = '.ccg-a0000000-aaaa-4000-8000-000000000001'
    const active = '.ccg-a0000000-aaaa-4000-8000-000000000002'
    const other = '.ccg-notes'
    for (const file of [stale, stale + '.exe', active, other]) await fs.outputFile(join(bin, file), file)
    const old = new Date(Date.now() - 60 * 60_000)
    for (const file of [stale, stale + '.exe', other]) await fs.utimes(join(bin, file), old, old)
    expect((await installWithFixture(['go'], dir, false, { skillsProfile: [] })).success).toBe(true)
    const files = await fs.readdir(bin)
    expect(files).not.toContain(stale)
    expect(files).not.toContain(stale + '.exe')
    expect(files).toContain(active)
    expect(files).toContain(other)
  })

  it('refreshes generated templates without overwriting role prompts', async () => {
    const dir = join(tmpDir, 'refresh')
    const command = join(dir, 'commands/ccg/spec-impl.md')
    const engine = join(dir, '.ccg/engine/strategies/guided-develop.md')
    const role = join(dir, '.ccg/prompts/codex/builder.md')
    for (const file of [command, engine, role]) await fs.outputFile(file, 'edited')
    const config = { routing: { backend: { primary: 'kimi' } }, liteMode: true, skillsProfile: [] }
    await installWithFixture(getAllCommandIds(), dir, false, config)
    expect(await fs.readFile(command, 'utf8')).toBe('edited')
    expect(await fs.readFile(engine, 'utf8')).toBe('edited')
    await installWithFixture(getAllCommandIds(), dir, false, { ...config, refreshTemplates: true })
    for (const file of [command, engine])
      expect(await fs.readFile(file, 'utf8')).toContain('--backend kimi')
    expect(await fs.readFile(engine, 'utf8')).toContain('--lite')
    expect(await fs.readFile(role, 'utf8')).toBe('edited')
  })

  it('does not leak wrapper stderr when reading a binary version', async () => {
    const dir = join(tmpDir, 'noisy')
    const bin = join(dir, 'bin', process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper')
    await fs.ensureDir(dirname(bin))
    const badOption = '--private-wrapper-diagnostic'
    if (process.platform === 'win32') await fs.copyFile(process.execPath, bin)
    else await fs.writeFile(bin, `#!/bin/sh\necho '${badOption}' >&2\nexit 1\n`, { mode: 0o755 })
    const control = spawnSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: badOption } })
    expect(control.stderr).toContain(badOption)
    const script = `import { installedBinaryVersion } from './src/utils/installer.ts'; process.env.NODE_OPTIONS = process.argv[2]; console.log(await installedBinaryVersion(process.argv[1]))`
    const probe = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir, badOption], { cwd: PACKAGE_ROOT, encoding: 'utf8' })
    expect(probe.status, probe.stderr).toBe(0)
    expect(probe.stdout.trim()).toBe('null')
    expect(probe.stderr).not.toContain('private-wrapper-diagnostic')
  })

  it('installs codeagent-wrapper binary for current platform', async () => {
    const before = fixture.downloads.length
    const result = await installWorkflows(['workflow'], tmpDir, true, {
      mcpProvider: 'skip',
    })

    expect(result.binInstalled).toBe(true)
    expect(result.binPath).toBeTruthy()

    const binaryName = process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper'
    const installed = join(result.binPath!, binaryName)
    expect(fs.existsSync(installed)).toBe(true)
    expect(await fs.readFile(installed)).toEqual(await fs.readFile(fixture.asset))
    expect(fixture.downloads.slice(before)).toHaveLength(1)
    expect(dirname(fixture.downloads.at(-1)!.destination)).toBe(dirname(installed))
    expect(fixture.downloads.at(-1)?.destination).not.toBe(installed)
    expect(await fs.readdir(result.binPath!)).toEqual([binaryName])
    expect(fixture.downloads.at(-1)?.url).toMatch(/^https:\/\/github\.com\/GuYu-001\/ccg-ros2-workflow\/releases\/download\/preset\/codeagent-wrapper-(darwin|linux|windows)-(amd64|arm64)(?:\.exe)?$/)
    if (process.platform !== 'win32') expect((await fs.stat(installed)).mode & 0o777).toBe(0o755)
    expect(await verifyBinaryVersion(tmpDir)).toBe(true)
  })

  it.each([
    ['darwin', 'x64', 'codeagent-wrapper-darwin-amd64', 'codeagent-wrapper'],
    ['darwin', 'arm64', 'codeagent-wrapper-darwin-arm64', 'codeagent-wrapper'],
    ['linux', 'x64', 'codeagent-wrapper-linux-amd64', 'codeagent-wrapper'],
    ['linux', 'arm64', 'codeagent-wrapper-linux-arm64', 'codeagent-wrapper'],
    ['win32', 'x64', 'codeagent-wrapper-windows-amd64.exe', 'codeagent-wrapper.exe'],
    ['win32', 'arm64', 'codeagent-wrapper-windows-arm64.exe', 'codeagent-wrapper.exe'],
  ])('downloads the fork asset for %s/%s', async (platform, arch, asset, executable) => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')!
    const directory = join(tmpDir, `${platform}-${arch}`)
    const before = fixture.downloads.length
    try {
      Object.defineProperty(process, 'platform', { value: platform })
      Object.defineProperty(process, 'arch', { value: arch })
      fixture.simulatedPlatform = true
      const result = await installWorkflows(['go'], directory, true, { mcpProvider: 'skip' })
      expect(result.binInstalled).toBe(true)
      expect(await fs.readFile(join(directory, 'bin', executable))).toEqual(await fs.readFile(fixture.asset))
      expect(fixture.downloads.slice(before)).toEqual([{
        url: `https://github.com/GuYu-001/ccg-ros2-workflow/releases/download/preset/${asset}`,
        destination: expect.any(String),
      }])
      const destination = fixture.downloads.at(-1)!.destination
      expect(dirname(destination)).toBe(join(directory, 'bin'))
      expect(basename(destination)).not.toBe(executable)
      expect(await fs.readdir(join(directory, 'bin'))).toEqual([executable])
    }
    finally {
      fixture.simulatedPlatform = false
      Object.defineProperty(process, 'platform', platformDescriptor)
      Object.defineProperty(process, 'arch', archDescriptor)
    }
  })

  it('keeps curl retries and fetch fallback on the fork when downloads fail', async () => {
    const before = fixture.downloads.length
    vi.mocked(fetch).mockClear()
    fixture.failDownloads = true
    try {
      const directory = join(tmpDir, 'unavailable')
      const bin = join(directory, 'bin')
      const name = process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper'
      const old = '#!/bin/sh\necho "codeagent-wrapper version 5.15.0"\n'
      await fs.outputFile(join(bin, name), old, { mode: 0o755 })
      const result = await installWorkflows(['go'], directory, true, { mcpProvider: 'skip' })
      expect(result.success).toBe(false)
      expect(result.binInstalled).not.toBe(true)
      const urls = fixture.downloads.slice(before).map(download => download.url)
      expect(urls).toHaveLength(2)
      for (const url of [...urls, ...vi.mocked(fetch).mock.calls.map(call => String(call[0]))]) {
        expect(url).toMatch(/^https:\/\/github\.com\/GuYu-001\/ccg-ros2-workflow\/releases\/download\/preset\//)
      }
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
      expect(result.errors.join('\n')).toContain('https://github.com/GuYu-001/ccg-ros2-workflow/releases/tag/preset')
      expect(await fs.readFile(join(bin, name), 'utf8')).toBe(old)
      expect(await fs.readdir(bin)).toEqual([name])
    }
    finally {
      fixture.failDownloads = false
    }
  })

  it('discards a completed download with unreadable version without replacing the installed wrapper', async () => {
    const directory = join(tmpDir, 'invalid-version')
    const bin = join(directory, 'bin')
    const name = process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper'
    const old = '#!/bin/sh\necho "codeagent-wrapper version 5.15.0"\n'
    await fs.outputFile(join(bin, name), old, { mode: 0o755 })
    fixture.versionOverride = 'unrecognized'
    try {
      const result = await installWorkflows(['go'], directory, true, { mcpProvider: 'skip' })
      expect(result.errors.join(' ')).toContain('could not read codeagent-wrapper version')
      expect(result.success).toBe(false)
      expect(await fs.readFile(join(bin, name), 'utf8')).toBe(old)
      expect(await fs.readdir(bin)).toEqual([name])
    }
    finally { fixture.versionOverride = '' }
  })

  it('does not execute a checksum mismatch and preserves the installed file', async () => {
    const directory = join(tmpDir, 'bad-checksum')
    const bin = join(directory, 'bin')
    const name = process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper'
    const old = '#!/bin/sh\necho "codeagent-wrapper version 5.15.0"\n'
    await fs.outputFile(join(bin, name), old, { mode: 0o755 })
    const before = fixture.stagedProbes
    fixture.badChecksum = true
    try {
      const result = await installWorkflows(['go'], directory, true, { mcpProvider: 'skip' })
      expect(result.success).toBe(false)
      expect(result.errors.join(' ')).toContain('SHA-256 mismatch')
      expect(fixture.stagedProbes).toBe(before)
      expect(await fs.pathExists(join(directory, 'commands/ccg/go.md'))).toBe(false)
      expect(await fs.pathExists(join(directory, 'settings.json'))).toBe(false)
      expect(await fs.readFile(join(bin, name), 'utf8')).toBe(old)
      expect(await fs.readdir(bin)).toEqual([name])
    }
    finally { fixture.badChecksum = false }
  })

  it('refuses to install a stale preset in place of the expected version', async () => {
    fixture.versionOverride = '5.15.0'
    try {
      const result = await installWorkflows(['go'], join(tmpDir, 'stale-preset'), true, { mcpProvider: 'skip' })
      expect(result.success).toBe(false)
      expect(result.binInstalled).not.toBe(true)
      expect(result.binVersionMismatch).toBe(true)
      expect(result.binaryVersion).toBe('5.15.0')
      const binaryName = process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper'
      expect(await fs.pathExists(join(tmpDir, 'stale-preset/bin', binaryName))).toBe(false)
    }
    finally { fixture.versionOverride = '' }
  })

  it('only automatically rebuilds the preset on main wrapper pushes and still permits manual dispatch', async () => {
    const workflow = await fs.readFile(join(findPackageRoot(), '.github/workflows/build-binaries.yml'), 'utf8')
    expect(workflow).toMatch(/^\s{2}push:\n\s{4}branches: \[main\]\n\s{4}paths:\n\s+- 'codeagent-wrapper\/\*\*'/m)
    expect(workflow).toMatch(/^  workflow_dispatch:/m)
  })
})

// ─────────────────────────────────────────────────────────────
// G. Prompts installation
// ─────────────────────────────────────────────────────────────
describe('installWorkflows — prompts installation', () => {
  const tmpDir = join(tmpdir(), `ccg-test-prompts-${Date.now()}`)

  afterAll(async () => {
    await fs.remove(tmpDir)
  })

  it('installs prompts and a builder role for all seven selectable backends', { timeout: 30_000 }, async () => {
    const result = await installWithFixture(getAllCommandIds(), tmpDir, true, {
      mcpProvider: 'skip',
    })
    expect(result.success).toBe(true)
    expect(result.installedPrompts).toHaveLength(54)

    // Check model directories exist
    const promptsDir = join(tmpDir, '.ccg', 'prompts')
    expect(fs.existsSync(join(promptsDir, 'codex'))).toBe(true)
    expect(fs.existsSync(join(promptsDir, 'gemini'))).toBe(true)

    // Check at least one prompt per model
    const codexFiles = readdirSync(join(promptsDir, 'codex')).filter(f => f.endsWith('.md'))
    const geminiFiles = readdirSync(join(promptsDir, 'gemini')).filter(f => f.endsWith('.md'))
    expect(codexFiles.length).toBeGreaterThanOrEqual(5)
    expect(geminiFiles.length).toBeGreaterThanOrEqual(5)

    // Grok prompts (v3.2.0): full role set including builder.md
    expect(fs.existsSync(join(promptsDir, 'grok'))).toBe(true)
    const grokFiles = readdirSync(join(promptsDir, 'grok')).filter(f => f.endsWith('.md'))
    expect(grokFiles.length).toBeGreaterThanOrEqual(7)
    expect(grokFiles).toContain('builder.md')
    for (const backend of ['antigravity', 'claude', 'codex', 'gemini', 'grok', 'kimi', 'opencode']) {
      expect(result.installedPrompts).toContain(`${backend}/builder`)
      expect(await fs.readFile(join(promptsDir, backend, 'builder.md'), 'utf8')).toContain('ROS2 implementation engineer')
    }
  })
})

// ─────────────────────────────────────────────────────────────
// H. Skills namespace isolation (skills/ccg/)
// ─────────────────────────────────────────────────────────────
describe('skills namespace isolation', () => {
  const tmpDir = join(tmpdir(), `ccg-test-skills-${Date.now()}`)

  afterAll(async () => {
    await fs.remove(tmpDir)
  })

  it('installs skills under skills/ccg/ namespace', { timeout: 30_000 }, async () => {
    const result = await installWithFixture(['workflow'], tmpDir, true, {
      mcpProvider: 'skip',
    })
    expect(result.success).toBe(true)
    expect(result.installedSkills).toBeGreaterThanOrEqual(6)

    // Skills must be under skills/ccg/, not skills/ root
    expect(fs.existsSync(join(tmpDir, 'skills', 'ccg', 'SKILL.md'))).toBe(true)
    expect(fs.existsSync(join(tmpDir, 'skills', 'ccg', 'tools'))).toBe(true)
    expect(fs.existsSync(join(tmpDir, 'skills', 'ccg', 'orchestration'))).toBe(true)

    // Red-team notes stay in git, never land in the user install (AV false positives
    // + npm publish-time scanner). Other domain knowledge still installs.
    expect(fs.existsSync(join(tmpDir, 'skills', 'ccg', 'domains', 'security'))).toBe(false)
    expect(fs.existsSync(join(tmpDir, 'skills', 'ccg', 'domains', 'ai'))).toBe(true)
  })

  it('uninstall only removes skills/ccg/, preserves user skills', async () => {
    // Simulate a user-created skill at skills/my-custom-skill/SKILL.md
    const userSkillDir = join(tmpDir, 'skills', 'my-custom-skill')
    await fs.ensureDir(userSkillDir)
    await fs.writeFile(join(userSkillDir, 'SKILL.md'), '# My Custom Skill')

    // Uninstall CCG
    const result = await uninstallWorkflows(tmpDir)
    expect(result.success).toBe(true)
    expect(result.removedSkills.length).toBeGreaterThan(0)

    // CCG skills gone
    expect(fs.existsSync(join(tmpDir, 'skills', 'ccg'))).toBe(false)

    // User skill preserved!
    expect(fs.existsSync(join(userSkillDir, 'SKILL.md'))).toBe(true)

    // Cleanup
    await fs.remove(userSkillDir)
  })

  it('migrates old v1.7.73 layout to skills/ccg/', { timeout: 30_000 }, async () => {
    const migrateDir = join(tmpdir(), `ccg-test-migrate-${Date.now()}`)

    // Simulate old layout: skills/{tools,orchestration,SKILL.md,run_skill.js}
    const oldSkills = join(migrateDir, 'skills')
    await fs.ensureDir(join(oldSkills, 'tools', 'verify-security'))
    await fs.ensureDir(join(oldSkills, 'orchestration', 'multi-agent'))
    await fs.writeFile(join(oldSkills, 'SKILL.md'), '# Old Root')
    await fs.writeFile(join(oldSkills, 'run_skill.js'), '// old')
    await fs.writeFile(join(oldSkills, 'tools', 'verify-security', 'SKILL.md'), '# Old Security')
    await fs.writeFile(join(oldSkills, 'orchestration', 'multi-agent', 'SKILL.md'), '# Old Multi-Agent')

    // Also add a user skill that should NOT be migrated
    await fs.ensureDir(join(oldSkills, 'brainstorming'))
    await fs.writeFile(join(oldSkills, 'brainstorming', 'SKILL.md'), '# User Brainstorming')

    // Install triggers migration
    const result = await installWithFixture(['workflow'], migrateDir, true, {
      mcpProvider: 'skip',
    })
    expect(result.success).toBe(true)

    // CCG skills moved to skills/ccg/
    expect(fs.existsSync(join(migrateDir, 'skills', 'ccg', 'SKILL.md'))).toBe(true)
    expect(fs.existsSync(join(migrateDir, 'skills', 'ccg', 'tools'))).toBe(true)
    expect(fs.existsSync(join(migrateDir, 'skills', 'ccg', 'orchestration'))).toBe(true)

    // User skill untouched at original location
    expect(fs.existsSync(join(migrateDir, 'skills', 'brainstorming', 'SKILL.md'))).toBe(true)

    // Old CCG items no longer at root level
    expect(fs.existsSync(join(migrateDir, 'skills', 'tools'))).toBe(false)
    expect(fs.existsSync(join(migrateDir, 'skills', 'orchestration'))).toBe(false)

    await fs.remove(migrateDir)
  })
})
