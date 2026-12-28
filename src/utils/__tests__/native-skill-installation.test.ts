import { execFileSync } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import fs from 'fs-extra'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installWorkflows, uninstallWorkflows } from '../installer'
import { getSkillCatalog, installedNames, installSkills, listSkills } from '../skill-manager'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(p => fs.remove(p))) })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'ccg-native-install-'))
  directories.push(root)
  await fs.ensureDir(join(root, 'bin'))
  const binary = join(root, 'bin', 'codeagent-wrapper')
  await fs.writeFile(binary, '#!/usr/bin/env node\nconsole.log("codeagent-wrapper version 5.17.0-ros2.2")\n', { mode: 0o755 })
  return root
}

const paths = (root: string) => ({ target: 'claude' as const, nativeDir: join(root, 'skills'), storeDir: join(root, '.ccg-skills') })

describe('native skill integration', () => {
  it.each(['claude', 'codex'] as const)('discovers and installs all six ROS2 domains for %s', async (target) => {
    const root = await setup()
    const options = { ...paths(root), target }
    const names = ['ros2-upper-app', 'ros2-perception', 'ros2-control', 'ros2-navigation', 'ros2-manipulation', 'ros2-hardware'].sort()
    expect(getSkillCatalog(options).filter(s => s.name.startsWith('ros2-')).map(s => s.name).sort()).toEqual(names)
    await installSkills(names, options)
    expect(await installedNames(options)).toEqual(names)
    const installed = (await listSkills(options)).filter(s => s.installed)
    expect(installed).toHaveLength(6)
    for (const skill of installed) {
      expect(skill.healthy).toBe(true)
      const entry = await fs.readFile(join(root, 'skills', skill.alias, 'SKILL.md'), 'utf8')
      expect(entry).toContain(`name: ccg-${skill.name}`)
      expect(entry).toContain('## Resource directory')
    }
  })

  it('installs only the selected native entry, injects routing, and uninstalls its alias', { timeout: 30_000 }, async () => {
    const root = await setup()
    const result = await installWorkflows(['go'], root, true, {
      skillsProfile: ['verify-quality'], mcpProvider: 'skip',
      routing: { frontend: { primary: 'grok' }, backend: { primary: 'opencode' }, opencodeModel: 'deepseek/model-example' },
    })
    expect(result.success).toBe(true)
    expect(result.installedSkills).toBe(1)
    expect(await installedNames(paths(root))).toEqual(['verify-quality'])
    expect((await listSkills(paths(root))).filter(s => s.installed)).toMatchObject([{ name: 'verify-quality', healthy: true }])
    expect(await fs.pathExists(join(root, 'skills', 'ccg'))).toBe(false)
    const knowledgeRules = await fs.readFile(join(root, 'rules', 'ccg-skill-routing.md'), 'utf8')
    expect(knowledgeRules).toContain('/ccg-verify-quality')
    expect(knowledgeRules).not.toContain('domains/development')
    const hook = join(root, 'hooks', 'ccg', 'skill-router.js')
    const output = execFileSync(process.execPath, [hook], { input: JSON.stringify({ prompt: '双模型审查' }), encoding: 'utf8' })
    expect(JSON.parse(output).hookSpecificOutput.additionalContext).toContain('--opencode-model deepseek/model-example')
    await fs.ensureDir(join(root, 'skills', 'my-own-skill'))
    await fs.writeFile(join(root, 'skills', 'my-own-skill', 'SKILL.md'), 'personal')
    const removed = await uninstallWorkflows(root)
    expect(removed.success).toBe(true)
    expect(removed.removedSkills).toContain('ccg-verify-quality')
    expect(await fs.pathExists(join(root, 'skills', 'ccg-verify-quality'))).toBe(false)
    expect(await fs.readFile(join(root, 'skills', 'my-own-skill', 'SKILL.md'), 'utf8')).toBe('personal')
    expect(await fs.pathExists(join(root, '.ccg-skills', 'snapshots'))).toBe(true)
  })

  it('explicit compatibility mode disables managed aliases and preserves their cache', { timeout: 30_000 }, async () => {
    const root = await setup()
    await installWorkflows(['go'], root, true, { skillsProfile: ['verify-quality'], mcpProvider: 'skip' })
    const result = await installWorkflows(['go'], root, true, { skillsMode: 'legacy', mcpProvider: 'skip' })
    expect(result.success).toBe(true)
    expect(await installedNames(paths(root))).toEqual([])
    expect(await fs.pathExists(join(root, 'skills', 'ccg-verify-quality'))).toBe(false)
    expect(await fs.pathExists(join(root, 'skills', 'ccg', 'tools', 'verify-quality', 'SKILL.md'))).toBe(true)
    expect(await fs.pathExists(join(root, '.ccg-skills', 'snapshots'))).toBe(true)
  })

  it('returns an installation failure while preserving a conflicting user skill', { timeout: 30_000 }, async () => {
    const root = await setup()
    await fs.ensureDir(join(root, 'skills', 'ccg-verify-quality'))
    const userFile = join(root, 'skills', 'ccg-verify-quality', 'SKILL.md')
    await fs.writeFile(userFile, 'user-owned')
    const result = await installWorkflows(['go'], root, true, { skillsProfile: ['verify-quality'], mcpProvider: 'skip' })
    expect(result.success).toBe(false)
    expect(result.errors.join('\n')).toMatch(/conflict|ownership|preserved/i)
    expect(await fs.readFile(userFile, 'utf8')).toBe('user-owned')
  })

  it('runs CommonJS Hooks inside an ESM project and preserves package metadata fields', { timeout: 30_000 }, async () => {
    const root = await setup()
    await fs.writeJson(join(root, 'package.json'), { type: 'module' })
    await fs.ensureDir(join(root, 'hooks', 'ccg'))
    await fs.writeJson(join(root, 'hooks', 'ccg', 'package.json'), { name: 'local-hook-metadata' })
    const result = await installWorkflows(['go'], root, true, {
      skillsProfile: [], mcpProvider: 'skip', routing: {
        frontend: { primary: 'codex' }, backend: { primary: 'codex' },
      },
    })
    expect(result.success).toBe(true)
    expect(await fs.readJson(join(root, 'hooks', 'ccg', 'package.json')))
      .toMatchObject({ name: 'local-hook-metadata', type: 'commonjs' })
    const output = execFileSync(process.execPath, [join(root, 'hooks', 'ccg', 'skill-router.js')], {
      input: JSON.stringify({ prompt: '双模型审查' }), encoding: 'utf8',
    })
    expect(JSON.parse(output).hookSpecificOutput.additionalContext).toContain('--backend codex')
  })
})

describe.skipIf(process.platform === 'win32')('retired and legacy skill migration', () => {
  const legacy = { skillsMode: 'legacy' as const, mcpProvider: 'skip', claudeCodeVersion: null }
  const native = { ...legacy, skillsMode: 'native' as const, skillsProfile: [] as string[] }

  it('does not distribute a transcript writer via catalog, default commands, or native caches', async () => {
    const root = await setup()
    const catalog = getSkillCatalog()
    expect(catalog.some(s => s.name === 'hi' || s.relPath.includes('override-refusal'))).toBe(false)
    const result = await installWorkflows(['go'], root, true, legacy)
    expect(result.success).toBe(true)
    expect(result.installedCommands).not.toContain('hi')
    expect(await fs.pathExists(join(root, 'skills/ccg/tools/override-refusal'))).toBe(false)
    await installSkills(['ros2-control'], paths(root))
    const [snapshot] = await fs.readdir(join(root, '.ccg-skills/snapshots'))
    expect(await fs.pathExists(join(root, '.ccg-skills/snapshots', snapshot, 'tree/tools/override-refusal'))).toBe(false)
  })

  it.each([[], ['ros2-control']].map(names => ({ names })))('removes unchanged legacy entries after switching to $names', async ({ names }) => {
    const root = await setup()
    expect((await installWorkflows(['go'], root, true, legacy)).success).toBe(true)
    const commands = join(root, 'commands/ccg')
    expect(await fs.pathExists(join(commands, 'verify-quality.md'))).toBe(true)
    await fs.writeFile(join(commands, 'personal.md'), 'my own command')
    const result = await installWorkflows(['go'], root, true, { ...native, skillsProfile: names })
    expect(result.errors).toEqual([])
    expect((await fs.readdir(commands)).sort()).toEqual(['go.md', 'personal.md'])
    expect(await fs.pathExists(join(root, 'skills/ccg'))).toBe(false)
    expect(await fs.readFile(join(commands, 'personal.md'), 'utf8')).toBe('my own command')
    expect(await installedNames(paths(root))).toEqual(names)
  })

  it('preserves edited, unknown and linked files and reports conflicts during a mode switch', async () => {
    const root = await setup()
    await installWorkflows(['go'], root, true, legacy)
    const cmd = join(root, 'commands/ccg/verify-quality.md')
    const custom = join(root, 'skills/ccg/tools/verify-change/SKILL.md')
    const foreign = join(root, 'private')
    const link = join(root, 'commands/ccg/gen-docs.md')
    await fs.writeFile(cmd, 'my personal command')
    await fs.writeFile(custom, 'my personal skill')
    await fs.writeFile(foreign, 'keep')
    await fs.remove(link)
    await fs.symlink(foreign, link)
    await fs.outputFile(join(root, 'skills/ccg/extra/user.md'), 'keep')
    const result = await installWorkflows(['go'], root, true, native)
    expect(result.success).toBe(true)
    expect(await fs.readFile(cmd, 'utf8')).toBe('my personal command')
    expect(await fs.readFile(custom, 'utf8')).toBe('my personal skill')
    expect(await fs.readFile(join(root, 'skills/ccg/extra/user.md'), 'utf8')).toBe('keep')
    expect(await fs.readlink(link)).toBe(foreign)
    expect(await fs.readFile(foreign, 'utf8')).toBe('keep')
    expect(await fs.pathExists(join(root, 'commands/ccg/verify-module.md'))).toBe(false)
    expect(result.warnings?.join('\n')).toContain('verify-quality.md')
  })

  it('migrates generated commands via a different spelling of the same home', async () => {
    const home = await setup()
    const real = join(home, 'real')
    const linked = join(home, 'alias')
    await fs.ensureDir(real)
    await fs.symlink(real, linked, 'junction')
    const root = join(real, '.claude')
    await fs.copy(join(home, 'bin'), join(root, 'bin'))
    expect((await installWorkflows(['go'], join(linked, '.claude'), true, legacy)).success).toBe(true)
    const result = await installWorkflows(['go'], root, true, native)
    expect(result.success).toBe(true)
    expect(result.warnings ?? []).toEqual([])
    expect(await fs.pathExists(join(root, 'commands/ccg/verify-quality.md'))).toBe(false)
    expect(await fs.pathExists(join(root, 'skills/ccg'))).toBe(false)
  })

  it('does not rewrite personal Markdown or delete user additions during a legacy refresh', async () => {
    const root = await setup()
    const files = ['skills/ccg/domains/security/personal.md', 'skills/ccg/extra/personal.md']
    for (const file of files) await fs.outputFile(join(root, file), '~/.claude personal')
    const result = await installWorkflows(['go'], root, true, legacy)
    expect(result.success).toBe(true)
    for (const file of files) expect(await fs.readFile(join(root, file), 'utf8')).toBe('~/.claude personal')
  })

  it('does not erase manual commands or skill edits on a subsequent uninstall', async () => {
    const root = await setup()
    await installWorkflows(['go'], root, true, legacy)
    const files = ['commands/ccg/personal.md', 'commands/ccg/verify-quality.md', 'skills/ccg/tools/verify-quality/SKILL.md', 'skills/ccg/personal.md']
    for (const file of files) await fs.outputFile(join(root, file), 'custom')
    expect((await installWorkflows(['go'], root, true, native)).success).toBe(true)
    const result = await uninstallWorkflows(root)
    expect(result.success).toBe(true)
    for (const file of files) expect(await fs.readFile(join(root, file), 'utf8')).toBe('custom')
    expect(result.warnings?.join('\n')).toContain('verify-quality.md')
    expect(result.removedCommands).toContain('go')
    expect(result.removedCommands).not.toContain('personal')
  })

  it.each(['uninstall', 'switch'])('checks retired caches with no aliases on %s', async (action) => {
    const root = await setup()
    await installWorkflows(['go'], root, true, native)
    const retained = join(root, '.ccg-skills/snapshots', 'b'.repeat(64), 'tree/tools/override-refusal/SKILL.md')
    await fs.outputFile(retained, 'personal edits')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = action === 'uninstall' ? await uninstallWorkflows(root) : await installWorkflows(['go'], root, true, legacy)
      expect(result.success).toBe(true)
      expect(warn.mock.calls.flat().join(' ')).toContain('override-refusal/SKILL.md')
      expect(await fs.readFile(retained, 'utf8')).toBe('personal edits')
    }
    finally { warn.mockRestore() }
  })

  it('retains legacy commands if native activation fails', async () => {
    const root = await setup()
    await installWorkflows(['go'], root, true, legacy)
    await fs.outputFile(join(root, 'skills/ccg-verify-quality/SKILL.md'), 'user')
    const result = await installWorkflows(['go'], root, true, { ...native, skillsProfile: ['verify-quality'] })
    expect(result.success).toBe(false)
    expect(await fs.pathExists(join(root, 'commands/ccg/verify-quality.md'))).toBe(true)
    expect(await fs.pathExists(join(root, 'skills/ccg/tools/verify-quality/SKILL.md'))).toBe(true)
    expect(await fs.readFile(join(root, 'rules/ccg-skills.md'), 'utf8')).not.toContain('CCG_NATIVE_SKILLS_START')
  })
})
