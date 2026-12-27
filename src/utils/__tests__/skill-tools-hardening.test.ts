import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '../../..')
const isWin = process.platform === 'win32'
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function stageHooks() {
  const dir = tempDir('ccg-hooks-')
  fs.copyFileSync(join(ROOT, 'templates/hooks/task-utils.js'), join(dir, 'task-utils.js'))
  fs.writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}\n')
  return dir
}

describe.skipIf(isWin)('hooks: git runs without a shell and outside the cwd search path', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })

  function project() {
    const dir = tempDir('ccg-proj-')
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'user.email', 'ci@example.invalid')
    git(dir, 'config', 'user.name', 'ci')
    git(dir, 'config', 'commit.gpgsign', 'false')
    const marker = join(dir, 'hijacked')
    fs.writeFileSync(join(dir, 'git'), `#!/bin/sh\necho x > "${marker}"\n`, { mode: 0o755 })
    return { dir, marker }
  }

  function withDotPath<T>(fn: () => T): T {
    const saved = process.env.PATH
    process.env.PATH = `.${delimiter}${delimiter}${saved}`
    try { return fn() } finally { process.env.PATH = saved }
  }

  it('getGitInfo ignores a git planted in the project', () => {
    const utils = createRequire(join(stageHooks(), 'package.json'))('./task-utils.js')
    const { dir, marker } = project()
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
    const info = withDotPath(() => utils.getGitInfo(dir))
    expect(info.branch).toBe('main')
    expect(info.dirtyCount).toBe(1) // the planted ./git itself
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('autoCommitTask passes the message as one argument, never as shell text', () => {
    const utils = createRequire(join(stageHooks(), 'package.json'))('./task-utils.js')
    const { dir, marker } = project()
    fs.mkdirSync(join(dir, '.ccg/tasks/t1'), { recursive: true })
    fs.writeFileSync(join(dir, '.ccg/tasks/t1/task.json'), '{}\n')
    fs.writeFileSync(join(dir, 'pending.txt'), 'user work')
    git(dir, 'add', 'pending.txt')
    const message = 'chore: "; touch pwned; echo " $(touch pwned2) `touch pwned3`'
    expect(withDotPath(() => utils.autoCommitTask(dir, message))).toBe(true)
    expect(git(dir, 'log', '-1', '--format=%s').trim()).toBe(message)
    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('pending.txt')
    for (const f of ['pwned', 'pwned2', 'pwned3']) expect(fs.existsSync(join(dir, f))).toBe(false)
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('resolveExecutable skips empty and relative PATH entries', () => {
    const utils = createRequire(join(stageHooks(), 'package.json'))('./task-utils.js')
    const { dir } = project()
    expect(utils.resolveExecutable('git', { PATH: `.${delimiter}${delimiter}rel/bin` })).toBeNull()
    expect(utils.resolveExecutable('git', { PATH: dir })).toBe(join(dir, 'git'))
  })
})
