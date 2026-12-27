import { execFileSync } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'
import { installWorkflows, uninstallWorkflows } from '../installer'
import { getSkillCatalog, installedNames, installSkills, listSkills } from '../skill-manager'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(p => fs.remove(p))) })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'ccg-native-install-'))
  directories.push(root)
  await fs.ensureDir(join(root, 'bin'))
  const binary = join(root, 'bin', 'codeagent-wrapper')
  await fs.writeFile(binary, '#!/usr/bin/env node\nconsole.log("codeagent-wrapper version 5.17.0-ros2.1")\n', { mode: 0o755 })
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
