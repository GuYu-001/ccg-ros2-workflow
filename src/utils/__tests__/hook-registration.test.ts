import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'fs-extra'

// Keep every homedir()-relative read/write (CCG config, ~/.claude.json) in a sandbox.
const sandbox = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  const { join } = require('node:path') as typeof import('node:path')
  return mkdtempSync(join(require('node:os').tmpdir(), 'ccg-hookreg-home-'))
})
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => sandbox }
})

const { getAllCommandIds, installWorkflows, supportsOptionalHookEvents, uninstallWorkflows } = await import('../installer')

const EXPECTED = readFileSync(join(__dirname, '..', 'installer.ts'), 'utf-8').match(/EXPECTED_BINARY_VERSION = '([^']+)'/)![1]

async function prepare(dir: string): Promise<void> {
  const bin = join(dir, 'bin', process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper')
  await fs.outputFile(bin, `#!/usr/bin/env node\nconsole.log("codeagent-wrapper version ${EXPECTED}")\n`, { mode: 0o755 })
}

type Handler = { type: string, command: string, timeout?: number }
type Group = { matcher?: string, hooks: Handler[] }
const settingsOf = async (dir: string) => (await fs.readJson(join(dir, 'settings.json'))).hooks as Record<string, Group[]>
const ccgGroups = (groups: Group[] = []) => groups.filter(g => g.hooks.some(h => /hooks[\\/]ccg[\\/]/.test(h.command)))
const install = (dir: string, claudeCodeVersion: string | null = '2.1.337') => installWorkflows(getAllCommandIds(), dir, true, { mcpProvider: 'skip', mcpServers: [], claudeCodeVersion } as any)

describe.skipIf(process.platform === 'win32')('CCG hook registration in settings.json', () => {
  const dirs: string[] = []
  const fresh = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ccg-hookreg-'))
    dirs.push(dir)
    await prepare(dir)
    return dir
  }
  afterAll(async () => { for (const d of [...dirs, sandbox]) await fs.remove(d) })

  it('adds a wrapper permission only on request and removes the owned rule after reinstall', async () => {
    const dir = await fresh()
    const file = join(dir, 'settings.json')
    const original = { allow: ['Read(README.md)'], deny: ['Read(.env)'] }
    await fs.writeJson(file, { permissions: original })
    await install(dir)
    expect((await fs.readJson(file)).permissions).toEqual(original)
    const permission = 'Bash(' + join(dir, 'bin/codeagent-wrapper') + ' *)'
    for (let i = 0; i < 2; i++) {
      const result = await installWorkflows(['go'], dir, true, { allowWrapper: true, mcpProvider: 'skip' })
      expect(result.errors).toEqual([])
      expect((await fs.readJson(file)).permissions.allow).toEqual(['Read(README.md)', permission])
    }
    await install(dir)
    expect((await uninstallWorkflows(dir)).success).toBe(true)
    expect((await fs.readJson(file)).permissions).toEqual(original)
  })

  it('does not take ownership of an identical existing permission, or remove an edited rule', async () => {
    for (const existing of [true, false]) {
      const dir = await fresh()
      const file = join(dir, 'settings.json')
      const permission = 'Bash(' + join(dir, 'bin/codeagent-wrapper') + ' *)'
      await fs.writeJson(file, { permissions: { allow: existing ? [permission] : [] } })
      await installWorkflows(['go'], dir, true, { allowWrapper: true, mcpProvider: 'skip' })
      const settings = await fs.readJson(file)
      expect(settings.permissions.allow).toEqual([permission])
      if (!existing) {
        settings.permissions.allow[0] = 'Bash(my-wrapper --help)'
        await fs.writeJson(file, settings)
      }
      await uninstallWorkflows(dir)
      expect((await fs.readJson(file)).permissions).toEqual(settings.permissions)
    }
  })

  it('leaves unowned old rules alone unless explicitly asked to remove the exact legacy patterns', async () => {
    const dir = await fresh()
    const file = join(dir, 'settings.json')
    const keep = ['Read(README.md)', 'Bash(codeagent-wrapper --version)']
    const allow = [...keep, 'Bash(*codeagent-wrapper*)', 'Bash(~/.claude/bin/codeagent-wrapper*)']
    await fs.writeJson(file, { permissions: { allow } })
    expect((await install(dir)).warnings?.join(' ')).toContain('--remove-legacy-wrapper-permissions')
    expect((await fs.readJson(file)).permissions.allow).toEqual(allow)
    const result = await uninstallWorkflows(dir, { removeLegacyWrapperPermissions: true })
    expect(result.errors).toEqual([])
    expect((await fs.readJson(file)).permissions.allow).toEqual(keep)
  })

  it('revokes the original owned rule when uninstall uses an alias of the installation home', async () => {
    const dir = await fresh()
    const root = join(dir, 'home/.claude')
    await fs.copy(join(dir, 'bin'), join(root, 'bin'))
    await fs.symlink(join(dir, 'home'), join(dir, 'alias'), 'junction')
    expect((await installWorkflows(['go'], root, true, { allowWrapper: true, mcpProvider: 'skip' })).success).toBe(true)
    expect((await uninstallWorkflows(join(dir, 'alias/.claude'))).success).toBe(true)
    expect((await fs.readJson(join(root, 'settings.json'))).permissions).toBeUndefined()
  })

  it('refuses a linked settings file without touching its target', async () => {
    const dir = await fresh()
    const elsewhere = join(dir, 'personal.json')
    const user = { permissions: { allow: ['Read(user)'] } }
    await fs.writeJson(elsewhere, user)
    await fs.symlink(elsewhere, join(dir, 'settings.json'))
    expect((await installWorkflows(['go'], dir, true, { allowWrapper: true, mcpProvider: 'skip' })).success).toBe(false)
    expect((await uninstallWorkflows(dir)).success).toBe(false)
    expect(await fs.readJson(elsewhere)).toEqual(user)
  })

  it('preserves duplicated rules when ownership is ambiguous', async () => {
    const dir = await fresh()
    const file = join(dir, 'settings.json')
    await installWorkflows(['go'], dir, true, { allowWrapper: true, mcpProvider: 'skip' })
    const settings = await fs.readJson(file)
    settings.permissions.allow.push(settings.permissions.allow[0])
    await fs.writeJson(file, settings)
    const result = await uninstallWorkflows(dir)
    expect(result.warnings?.join(' ')).toContain('Duplicate')
    expect((await fs.readJson(file)).permissions).toEqual(settings.permissions)
  })

  it('does not restore a revoked permission during an ordinary update', async () => {
    const dir = await fresh()
    const file = join(dir, 'settings.json')
    await installWorkflows(['go'], dir, true, { allowWrapper: true, mcpProvider: 'skip' })
    const settings = await fs.readJson(file)
    expect(settings.permissions?.allow).toHaveLength(1)
    const old = settings.permissions.allow
    delete settings.permissions
    await fs.writeJson(file, settings)
    await install(dir)
    expect((await fs.readJson(file)).permissions).toBeUndefined()
    await fs.writeJson(file, { permissions: { allow: old } })
    await uninstallWorkflows(dir)
    expect((await fs.readJson(file)).permissions.allow).toEqual(old)
  })

  it('registers every handler with a timeout in seconds, including the session guard', { timeout: 60_000 }, async () => {
    const dir = await fresh()
    expect((await install(dir)).errors).toEqual([])
    const hooks = await settingsOf(dir)
    expect(Object.keys(hooks).sort()).toEqual(['PostToolUseFailure', 'PreToolUse', 'SessionStart', 'UserPromptSubmit'])
    for (const handler of Object.values(hooks).flatMap(groups => groups.flatMap(g => g.hooks))) {
      expect(handler.timeout).toBeGreaterThan(0)
      expect(handler.timeout).toBeLessThanOrEqual(60)
    }
    expect(hooks.PostToolUseFailure).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: `node ${join(dir, 'hooks', 'ccg', 'session-guards.js')}`, timeout: 5 }] }])
    expect(await fs.pathExists(join(dir, 'hooks', 'ccg', 'session-guards.js'))).toBe(true)
  })

  it('runs hooks and wrapper commands when the home path needs shell quoting', async () => {
    const dir = join(await fresh(), "My robot's $HOME")
    await prepare(dir)
    expect((await install(dir)).errors).toEqual([])
    const run = (command: string) => execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', input: '{}', timeout: 5000 })
    const guard = (await settingsOf(dir)).PostToolUseFailure[0].hooks[0]
    expect(run(guard.command)).toBe('')
    const command = await fs.readFile(join(dir, 'commands/ccg/spec-review.md'), 'utf8')
    const path = command.match(/command: "(.*?) --progress/)![1]
    expect(run(JSON.parse('"' + path + '"') + ' --version')).toContain(EXPECTED)
  })

  it('keeps user handlers in mixed groups on install and uninstall', async () => {
    const dir = await fresh()
    const mine = { type: 'command', command: 'echo preserve-me' }
    const shared = { matcher: 'Bash', hooks: [mine, { type: 'command', command: 'node /old/hooks/ccg/subagent-context.js' }] }
    await fs.outputJson(join(dir, 'settings.json'), { hooks: { PreToolUse: [shared] } })
    expect((await install(dir)).errors).toEqual([])
    expect((await settingsOf(dir)).PreToolUse[1]).toEqual({ matcher: 'Bash', hooks: [mine] })
    await uninstallWorkflows(dir)
    expect((await settingsOf(dir)).PreToolUse).toEqual([{ matcher: 'Bash', hooks: [mine] }])
  })

  it('rewrites millisecond timeouts from older releases and drops duplicate CCG entries', { timeout: 60_000 }, async () => {
    const dir = await fresh()
    const ccg = (name: string, timeout: number) => ({ type: 'command', command: `node ${join(dir, 'hooks', 'ccg', name)}`, timeout })
    const user = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine', timeout: 30 }] }
    await fs.outputJson(join(dir, 'settings.json'), {
      env: { KEEP: '1' },
      hooks: {
        UserPromptSubmit: [{ hooks: [ccg('workflow-state.js', 10000), ccg('skill-router.js', 5000)] }, { hooks: [ccg('workflow-state.js', 10000)] }],
        SessionStart: [{ matcher: 'startup|clear|compact', hooks: [ccg('session-start.js', 15000)] }],
        PreToolUse: [user, { matcher: 'Bash|Agent', hooks: [ccg('subagent-context.js', 15000)] }],
      },
    })
    expect((await install(dir)).errors).toEqual([])
    const settings = await fs.readJson(join(dir, 'settings.json'))
    expect(settings.env).toEqual({ KEEP: '1' })
    const hooks = settings.hooks as Record<string, Group[]>
    expect(ccgGroups(hooks.UserPromptSubmit)).toHaveLength(1)
    expect(hooks.UserPromptSubmit[0].hooks.map(h => h.timeout)).toEqual([10, 5])
    expect(hooks.SessionStart[0].hooks[0].timeout).toBe(15)
    // The user's own hook keeps its place and value; CCG's entry is rewritten in its old slot.
    expect(hooks.PreToolUse).toHaveLength(2)
    expect(hooks.PreToolUse[0]).toEqual(user)
    expect(hooks.PreToolUse[1].hooks[0].timeout).toBe(15)
    expect(JSON.stringify(hooks)).not.toMatch(/"timeout":\s*(10000|5000|15000)/)
  })

  it('uninstall removes every CCG event entry, including PostToolUseFailure, and keeps user hooks', { timeout: 60_000 }, async () => {
    const dir = await fresh()
    await install(dir)
    const settings = await fs.readJson(join(dir, 'settings.json'))
    const user = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }
    settings.hooks.PostToolUseFailure.push(user)
    await fs.writeJson(join(dir, 'settings.json'), settings)
    expect((await uninstallWorkflows(dir)).removedHooks).toBe(true)
    expect((await fs.readJson(join(dir, 'settings.json'))).hooks).toEqual({ PostToolUseFailure: [user] })
  })

  it('skips PostToolUseFailure unless Claude Code is known to be >= 2.1.101, and drops a stale CCG entry', { timeout: 60_000 }, async () => {
    for (const version of ['2.1.100', null]) {
      const dir = await fresh()
      const user = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node /home/me/my-hook.js' }] }
      const stale = { matcher: 'Bash', hooks: [{ type: 'command', command: `node ${join(dir, 'hooks', 'ccg', 'session-guards.js')}`, timeout: 5 }] }
      await fs.outputJson(join(dir, 'settings.json'), { hooks: { PostToolUseFailure: [user, stale] } })
      await install(dir, version)
      const hooks = await settingsOf(dir)
      expect(hooks.PostToolUseFailure, String(version)).toEqual([user])
      expect(Object.keys(hooks).sort()).toEqual(['PostToolUseFailure', 'PreToolUse', 'SessionStart', 'UserPromptSubmit'])
    }
    const bare = await fresh()
    await install(bare, '2.1.90')
    expect(Object.keys(await settingsOf(bare)).sort()).toEqual(['PreToolUse', 'SessionStart', 'UserPromptSubmit'])
  })

  it('compares Claude Code versions numerically', () => {
    expect(supportsOptionalHookEvents('2.1.101 (Claude Code)')).toBe(true)
    expect(supportsOptionalHookEvents('2.1.337')).toBe(true)
    expect(supportsOptionalHookEvents('3.0.0')).toBe(true)
    expect(supportsOptionalHookEvents('2.1.99')).toBe(false)
    expect(supportsOptionalHookEvents('2.0.200')).toBe(false)
    expect(supportsOptionalHookEvents(null)).toBe(false)
    expect(supportsOptionalHookEvents('garbage')).toBe(false)
  })
})
