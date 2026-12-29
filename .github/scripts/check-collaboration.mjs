// Offline, cross-language smoke test for a built wrapper + an installed npm tarball.
// Run on Linux or macOS. The only codex on the fixture's PATH is the stub below.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

const cli = resolve(process.argv[2] || 'bin/ccg.mjs')
const wrapper = resolve(process.argv[3] || 'codeagent-wrapper/codeagent-wrapper')
const scan = resolve(dirname(cli), '../templates/skills/tools/verify-quality/scripts/quality_checker.js')
const tmp = mkdtempSync(join(tmpdir(), 'ccg-dual-scan-'))
const cwd = join(tmp, 'fixture with spaces')
const env = {
  HOME: tmp, TMPDIR: tmp, CODEX_HOME: join(tmp, 'codex-home'), PATH: tmp + ':/usr/bin:/bin',
  CODEAGENT_MAX_PARALLEL_WORKERS: '2', CODEAGENT_LITE_MODE: '1', GIT_CONFIG_NOSYSTEM: '1',
  SCANNER: scan, NO_COLOR: '1',
}
function file(relative, data) {
  const full = join(cwd, relative)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, data)
}
function run(command, args, ok = true, input) {
  const result = spawnSync(command, args, { cwd, env, input, encoding: 'utf8', timeout: 30000 })
  assert.ok(!result.error && result.status !== null && (result.status === 0) === (ok === true),
    `${args.join(' ')}\n${result.error || ''}\n${result.stdout}\n${result.stderr}`)
  if (ok instanceof RegExp) assert.match(result.stdout + '\n' + result.stderr, ok)
  return result.stdout
}
const report = (...args) => JSON.parse(run(process.execPath, [cli, ...args, '--json']))
const batch = (n, ok) => run(wrapper, ['--lite', '--parallel', '--run-id=dual-scan', '--attempt=' + n,
  '--guard-writes', '--schedule=ready', '-', cwd], ok, [
  ['A', 'access: read-only'],
  ['B', 'access: read-only'],
  ['C', 'dependencies: A\nwrites: view.json'],
  ['D', `dependencies: C\ninputs: view.json,src/driver/msg/Scan.msg\nwrites: checks/D${n}.json\nverification: checks/D${n}.json\nmin_tests: 2`],
  ['Q', `dependencies: C\ninputs: src/view/node.hpp\nwrites: checks/Q${n}.json\nverification: checks/Q${n}.json\nverification_kind: quality`],
  ['diagnose', 'access: read-only\nafter: D'],
  ['E', 'access: read-only\ndependencies: B\nrequires_verified: D,Q'],
].map(([id, meta]) => `---TASK---\nid: ${id}\n${meta}\n---CONTENT---\n${id} ${n}\n`).join(''))

try {
  mkdirSync(cwd)
  symlinkSync(process.execPath, join(tmp, 'node'))
  // Keep the user's Git binary available to both architectures without
  // putting the rest of the host PATH (including real model CLIs) in scope.
  const git = (process.env.PATH || '').split(delimiter)
    .filter(dir => isAbsolute(dir) && resolve(dir) !== process.cwd())
    .map(dir => join(dir, 'git'))
    .find(file => {
      try { accessSync(file, constants.X_OK); return statSync(file).isFile() }
      catch { return false }
    })
  assert.ok(git, 'Git is required on an absolute PATH entry')
  symlinkSync(git, join(tmp, 'git'))
  writeFileSync(join(tmp, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs')
const assert = require('node:assert/strict')
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') {
  console.log('codex-cli 0.0.0-offline')
  process.exit(0)
}
const prompt = args.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : args.at(-1)
const [id, n] = prompt.trim().split(' ')
assert.equal(args[args.indexOf('--sandbox') + 1], ['C','D','Q'].includes(id) ? 'workspace-write' : 'read-only')
assert.ok(!args.some(a => a.includes('dangerously')))
assert.equal(process.env.CCG_DELEGATED, '1')
if (id === 'B') {
  // This task intentionally waits for C. A layer barrier would deadlock.
  const until = Date.now() + 8000
  while (!fs.existsSync('view.json') && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  assert.ok(fs.existsSync('view.json'))
}
if (id === 'C') fs.writeFileSync('view.json', JSON.stringify(n === '1' ? ['/scan','/scan'] : ['/a/scan','/b/scan']))
if (id === 'D') {
  const current = JSON.parse(fs.readFileSync('view.json'))
  const passed = ['/a/scan','/b/scan'].filter((topic,i) => current[i] === topic).length
  fs.writeFileSync('checks/D' + n + '.json', JSON.stringify({ status: passed === 2 ? 'passed' : 'failed', passed, failed: 2 - passed }), {flag: 'wx'})
}
if (id === 'Q') {
  const out = require('node:child_process').execFileSync(process.execPath, [process.env.SCANNER,'src/view/node.hpp','--json','--require-coverage'])
  fs.writeFileSync('checks/Q' + n + '.json', out, {flag: 'wx'})
}
console.log(JSON.stringify({type:'thread.started',thread_id:'private-session'}))
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'private-response'}}))
`, { mode: 0o700 })
  file('package.json', '{}')
  file('src/driver/package.xml', '<package><name>laser_driver</name><buildtool_depend>ament_cmake</buildtool_depend></package>')
  file('src/driver/msg/Scan.msg', 'float64 range\n')
  file('src/view/package.xml', '<package><name>scope_view</name><depend>laser_driver</depend><buildtool_depend>ament_cmake</buildtool_depend></package>')
  file('src/view/node.hpp', '#pragma once\n')
  file('.ccg/tasks/view/task.json', JSON.stringify({ id: 'view', branch: 'feat/scan', status: 'in_progress' }))
  file('.ccg/tasks/z-old/task.json', JSON.stringify({ id: 'z-old', branch: 'main', status: 'in_progress' }))
  mkdirSync(join(cwd, 'checks'))
  run('git', ['init', '-q', '-b', 'feat/scan'])
  run('git', ['add', '.'])
  run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'])
  // Exercise the installed CLI's real probe whitelist, not only a stubbed
  // doctor dependency. This deliberately incomplete home has no hooks.
  const root = join(tmp, '.claude')
  for (const dir of ['.ccg', 'bin', 'commands']) mkdirSync(join(root, dir), { recursive: true })
  symlinkSync(wrapper, join(root, 'bin/codeagent-wrapper'))
  writeFileSync(join(root, 'commands/ccg.md'), '# CCG')
  writeFileSync(join(root, '.ccg/config.toml'), ['frontend', 'backend', 'review']
    .map(name => `[routing.${name}]\nprimary = "codex"\nmodels = ["codex"]\n`).join(''))
  const policy = JSON.parse(run(wrapper, ['--access-policy']))
  assert.deepEqual(policy.backends.codex, ['host', 'read-only', 'workspace-write'])
  assert.deepEqual(policy.backends.claude, ['host', 'read-only'])
  assert.deepEqual(policy.backends.antigravity, ['host', 'plan'])
  const doctor = JSON.parse(run(process.execPath, [cli, 'doctor', '--json'], false))
  const binary = doctor.checks.find(c => c.id === 'binary.wrapper')
  assert.equal(binary?.status, 'pass', JSON.stringify(binary))
  assert.deepEqual(binary.access, { source: 'wrapper', default: 'host', backends: policy.backends })
  const workspace = report('doctor', '--workspace', '.')
  assert.equal(workspace.stack, 'Node.js + ROS2')
  assert.deepEqual(workspace.packages[0].consumers, ['scope_view'])
  assert.equal(report('task').selected, 'view')
  const status = () => report('status', '--tasks', '--run-id', 'dual-scan').runs[0]
  const tasks = () => Object.fromEntries(status().tasks.map(t => [t.taskId, t]))
  batch(1, /waiting for verification: D \(failed\)/)
  const first = tasks()
  assert.equal(first.D.failed, 2)
  assert.equal(first.Q.filesScanned, 1)
  assert.equal(first.diagnose.state, 'completed')
  assert.match(first.E.reason, /D \(failed\)/)
  const history = join(cwd, '.git/ccg/runs/dual-scan/000001.jsonl')
  const initial = readFileSync(history, 'utf8')
  assert.doesNotMatch(initial, /private-(session|response)/)
  batch(1, /cannot claim run dual-scan attempt 1/)
  assert.equal(readFileSync(history, 'utf8'), initial)
  batch(2, true)
  const second = tasks()
  assert.equal(second.E.state, 'completed')
  assert.equal(second.D.passed, 2)
  assert.notEqual(second.D.inputRevision, first.D.inputRevision)
  assert.equal(status().history[0].attempt, 1)
  assert.equal(status().closed, true)
  // Exercise archive defaults against the packed CLI, leaving the Git index intact.
  const beforeArchive = run('git', ['rev-parse', 'HEAD']).trim()
  report('task', 'view')
  run(process.execPath, [cli, 'task', 'view', '--archive'], false)
  file('.ccg/tasks/view/task.json', JSON.stringify({ id: 'view', branch: 'feat/scan', status: 'completed' }))
  const archived = report('task', 'view', '--archive')
  assert.equal(archived.committed, false)
  assert.equal(JSON.parse(readFileSync(join(archived.path, 'task.json'), 'utf8')).id, 'view')
  assert.equal(run('git', ['diff', '--cached', '--name-only']), '')
  assert.equal(run('git', ['rev-parse', 'HEAD']).trim(), beforeArchive)
  assert.equal(report('task').selected, null)
  console.log('OK · scoped archive, installed wrapper policy, mixed workspace, branch selection, guarded DAG, quality coverage, failed D blocks E, duplicate refusal, retry, journal replay')
}
finally { rmSync(tmp, { recursive: true, force: true }) }
