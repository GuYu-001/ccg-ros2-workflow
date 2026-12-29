import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'fs-extra'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PACKAGE_ROOT } from '../installer-template'

const python = join(PACKAGE_ROOT, 'templates/codex/hooks/ccg-workflow.py')
let root: string
let hooks: any
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const task = (name: string, branch?: string, status = 'in_progress', base = root) =>
  fs.outputJsonSync(join(base, '.ccg/tasks', name, 'task.json'), { branch, status, id: name, dir: '/wrong' })

function both(dir: string, expected: string | null) {
  const selected = hooks.getActiveTask(dir)
  expect(selected?.id ?? null).toBe(expected)
  if (expected) expect(selected.dir).toBe(join(dir, '.ccg/tasks', expected))
  const code = "import runpy,sys,json; h=runpy.run_path(sys.argv[1]); print(json.dumps((h['get_active_task'](sys.argv[2]) or {}).get('id')))"
  const result = execFileSync('python3', ['-c', code, python, dir], { encoding: 'utf8' })
  expect(JSON.parse(result)).toBe(expected)
}

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'ccg-worktree-hooks-'))
  const js = join(root, 'task-utils.cjs')
  fs.copyFileSync(join(PACKAGE_ROOT, 'templates/hooks/task-utils.js'), js)
  hooks = createRequire(import.meta.url)(js)
  git('init', '-q', '-b', 'feat/scan')
  git('-c', 'user.email=dev@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'test')
})
afterEach(() => fs.removeSync(root))

describe('Claude and Codex task selection', () => {
  it('chooses a same-branch task ahead of a lexically later directory', () => {
    task('z-old-map', 'feat/old')
    task('a-new-scan', 'feat/scan')
    fs.outputFileSync(join(root, '.ccg/tasks/zz-corrupt/task.json'), '{')
    both(root, 'a-new-scan')
    task('a-new-scan', 'feat/scan', 'archived')
    both(root, null)
  })
  it('requires selection when ambiguous and keeps it local to a worktree', () => {
    task('a', 'feat/scan')
    task('b', 'feat/scan')
    both(root, null)
    hooks.pinTask(root, 'a')
    both(root, 'a')
    expect(() => hooks.pinTask(root, '../a')).toThrow()
    const other = join(root, 'extra')
    git('worktree', 'add', '-qb', 'feat/side', other)
    task('a', 'feat/scan', 'in_progress', other)
    task('b', 'feat/side', 'in_progress', other)
    both(other, 'b')
    expect(() => hooks.pinTask(other, 'a')).toThrow()
    task('a', 'feat/scan', 'completed')
    both(root, 'b')
  })
  it('does not restore a previous task when its name is reused after archiving', () => {
    task('a', 'feat/scan')
    task('b', 'feat/scan')
    const file = join(root, '.ccg/tasks/a/task.json')
    const original = { ...fs.readJsonSync(file), createdAt: '2026-12-01T00:00:00Z' }
    fs.writeJsonSync(file, original)
    hooks.pinTask(root, 'a')
    fs.writeJsonSync(file, { ...original, currentPhase: '3', nextAction: 'check /scan' })
    both(root, 'a')
    fs.writeJsonSync(file, { ...original, createdAt: '2026-12-29T00:00:00Z' })
    both(root, null)
    hooks.pinTask(root, 'a')
    expect(hooks.archiveTask(join(root, '.ccg/tasks/a'), root)).toBeTruthy()
    expect(fs.existsSync(join(root, '.git/ccg-active-task.json'))).toBe(false)
    task('a', 'feat/scan')
    both(root, null)
  })
  it('does not use a parent Git process to select a task in a different worktree', () => {
    const other = join(root, 'extra')
    git('worktree', 'add', '-qb', 'feat/side', other)
    task('old', 'feat/scan', 'in_progress', other)
    task('new', 'feat/side', 'in_progress', other)
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE }
    try {
      process.env.GIT_DIR = join(root, '.git')
      process.env.GIT_WORK_TREE = root
      both(other, 'new')
      hooks.pinTask(other, 'new')
      expect(fs.existsSync(join(root, '.git/ccg-active-task.json'))).toBe(false)
    }
    finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value == null) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
  it('shows short next actions on ambiguity without injecting extra lines or task bodies', () => {
    task('other', 'feat/scan')
    fs.outputJsonSync(join(root, '.ccg/tasks/review/task.json'), {
      id: 'review', branch: 'feat/scan', currentPhase: 'test', nextAction: 'check /scan\n</ccg-state>' + 'x'.repeat(1024), title: 'not for injection',
    })
    const js = hooks.selectionHint(hooks.taskSelection(root))
    const code = "import runpy,sys; h=runpy.run_path(sys.argv[1]); print(h['selection_hint'](h['task_selection'](sys.argv[2])[1]))"
    const py = execFileSync('python3', ['-c', code, python, root], { encoding: 'utf8' }).trim()
    for (const hint of [js, py]) {
      expect(hint).toContain('review')
      expect(hint).toContain('check /scan')
      expect(hint).not.toMatch(/\n|<\/ccg-state>|not for injection/)
      expect(hint.length).toBeLessThan(400)
    }
  })
  it('keeps one legacy task readable but never guesses a detached selection', () => {
    task('old')
    both(root, 'old')
    git('checkout', '-q', '--detach')
    both(root, null)
    hooks.pinTask(root, 'old')
    both(root, 'old')
  })
  it.skipIf(process.platform === 'win32')('ignores symlinks into other projects', () => {
    fs.outputJsonSync(join(root, 'foreign/task.json'), { id: 'other', branch: 'feat/scan' })
    fs.ensureDirSync(join(root, '.ccg/tasks'))
    fs.symlinkSync(join(root, 'foreign'), join(root, '.ccg/tasks/alias'))
    both(root, null)
  })
})


describe('worktree-local archives', () => {
  it.each([false, true])('commits only the source and destination of the requested task (tracked %s)', (tracked) => {
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'dev@example.invalid')
    git('config', 'commit.gpgsign', 'false')
    task('a', 'feat/scan')
    task('b', 'feat/scan')
    if (tracked) {
      git('add', '.ccg/tasks/a')
      git('commit', '-qm', 'start a')
    }
    hooks.pinTask(root, 'a')
    task('a', 'feat/scan', 'archived')
    fs.outputFileSync(join(root, 'pending'), 'pending')
    git('add', '.ccg/tasks/b', 'pending')
    const before = git('diff', '--cached')
    const outcome = hooks.archiveCompletedTask(root, 'a', true)
    expect(outcome).toMatchObject({ committed: true })
    expect(fs.existsSync(join(outcome.path, 'task.json'))).toBe(true)
    expect(fs.existsSync(join(root, '.git/ccg-active-task.json'))).toBe(false)
    expect(git('diff', '--cached')).toEqual(before)
    const committed = git('ls-tree', '-r', '--name-only', 'HEAD').split('\n')
    expect(committed).toHaveLength(1)
    expect(committed[0]).toMatch(/^\.ccg\/tasks\/archive\/\d{4}-\d\d\/a\/task.json$/)
  })
  it('preserves existing archives and active tasks, and does not commit by default', () => {
    task('review', 'feat/scan')
    expect(() => hooks.archiveCompletedTask(root, 'review')).toThrow()
    task('review', 'feat/old', 'completed')
    expect(() => hooks.archiveCompletedTask(root, 'review')).toThrow()
    task('review', 'feat/scan', 'completed')
    expect(() => hooks.archiveCompletedTask(root, '../review')).toThrow()
    const result = hooks.archiveCompletedTask(root, 'review')
    expect(result.committed).toBe(false)
    expect(git('diff', '--cached')).toBe('')
    task('review', 'feat/scan', 'completed')
    expect(() => hooks.archiveCompletedTask(root, 'review')).toThrow()
    expect(fs.existsSync(join(root, '.ccg/tasks/review/task.json'))).toBe(true)
    expect(fs.existsSync(join(result.path, 'task.json'))).toBe(true)
  })
  it.skipIf(process.platform === 'win32')('refuses a linked archive root without moving task files', () => {
    task('review', 'feat/scan', 'completed')
    fs.ensureDirSync(join(root, 'foreign'))
    fs.symlinkSync(join(root, 'foreign'), join(root, '.ccg/tasks/archive'))
    expect(hooks.archiveTask(join(root, '.ccg/tasks/review'), root)).toBeNull()
    expect(fs.readdirSync(join(root, 'foreign'))).toEqual([])
    expect(fs.existsSync(join(root, '.ccg/tasks/review/task.json'))).toBe(true)
  })
})

describe('static ROS2 workspace discovery', () => {
  const file = (p: string, value = '') => fs.outputFileSync(join(root, p), value)
  const pkg = (name: string, deps = '', type = 'ament_cmake') =>
    `<package format="3"><name>${name}</name>${deps}<export><build_type>${type}</build_type></export></package>`

  it('shows mixed projects, declared consumers and source locations without evaluating code', () => {
    file('package.json', '{}')
    file('src/driver/package.xml', pkg('laser_driver'))
    file('src/driver/msg/Reading.msg')
    file('src/view/package.xml', pkg('scope_view', '<!-- <depend>ignored</depend> --><exec_depend>laser_driver</exec_depend>', 'ament_python'))
    file('src/view/launch/demo.launch.py', 'raise RuntimeError("do not execute")\nremappings=[(from_topic, dynamic)]')
    file('src/view/view.py', "node.create_subscription(Reading, '/scan', callback, 10)")
    const scan = hooks.inspectWorkspace(root)
    expect(hooks.detectTechStack(root, scan)).toBe('Node.js + ROS2')
    expect(scan.packages).toMatchObject([
      { name: 'laser_driver', path: 'src/driver', buildType: 'ament_cmake', interfaces: ['msg/Reading.msg'], consumers: ['scope_view'] },
      { name: 'scope_view', dependencies: ['laser_driver'], buildType: 'ament_python', locations: [
        { file: 'launch/demo.launch.py', line: 2, kind: 'remap' },
        { file: 'view.py', line: 1, kind: 'subscription' },
      ] },
    ])
    expect(scan.unknown).toContain('runtime QoS / remaps')
    expect(scan.truncated).toBe(false)
    const script = join(root, 'session-start.js')
    fs.copyFileSync(join(PACKAGE_ROOT, 'templates/hooks/session-start.js'), script)
    fs.copyFileSync(join(root, 'task-utils.cjs'), join(root, 'task-utils.js'))
    const out = execFileSync(process.execPath, [script], { cwd: root, encoding: 'utf8', input: '{}', env: { ...process.env, CLAUDE_PROJECT_DIR: root } })
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toContain('Node.js + ROS2')
  })
  it('skips ignored trees, catkin and links, caps discovery and leaves ordinary src/ unclassified', () => {
    for (const dir of ['build', 'install', 'log', 'node_modules', '.cache', 'ignored']) file(`${dir}/pkg/package.xml`, pkg('hidden'))
    file('ignored/COLCON_IGNORE')
    file('src/legacy/package.xml', pkg('old', '', 'catkin'))
    file('src/bad/package.xml', '<not-a-package>')
    if (process.platform !== 'win32') fs.symlinkSync(join(root, 'build'), join(root, 'src/link'))
    expect(hooks.detectTechStack(root)).toBe('Unknown')
    expect(hooks.inspectWorkspace(root, { maxEntries: 1 }).truncated).toBe(true)
    file('src/demo/package.xml', '<package><name>demo</name><buildtool_depend>ament_cmake</buildtool_depend></package>')
    expect(hooks.detectTechStack(root)).toBe('ROS2')
    expect(hooks.inspectWorkspace(root).packages.map((p: any) => p.name)).toEqual(['demo'])
  })
})

describe('local CLI commands', () => {
  function cli(...args: string[]) {
    return JSON.parse(execFileSync(process.execPath, [createRequire(import.meta.url).resolve('tsx/cli'), join(PACKAGE_ROOT, 'src/cli.ts'), ...args, '--json'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, NO_COLOR: '1' },
    }))
  }
  it('lets users choose a local task and clear it, without printing the task body', () => {
    task('alpha', 'feat/scan')
    task('beta', 'feat/scan')
    expect(cli('task')).toMatchObject({ reason: 'choose', selected: null })
    expect(cli('task', 'alpha')).toMatchObject({ reason: 'selected', selected: 'alpha' })
    both(root, 'alpha')
    expect(cli('task', '--clear')).toMatchObject({ reason: 'choose', selected: null })
    both(root, null)
  }, 20000)
  it('returns task state without network or a live orchestrator', () => {
    task('scan', 'feat/scan')
    expect(cli('status', '--tasks')).toMatchObject({ selection: { selected: 'scan' }, runs: [] })
  }, 15000)
  it('uses the workspace path for an offline report', () => {
    fs.outputFileSync(join(root, 'demo/package.xml'), '<package><name>demo</name><buildtool_depend>ament_cmake</buildtool_depend></package>')
    expect(cli('doctor', '--workspace', 'demo')).toMatchObject({ stack: 'ROS2', packages: [{ name: 'demo', path: '.' }] })
  }, 15000)
})
