import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { readRuns, type HistoryOptions } from '../utils/run-history'
import { PACKAGE_ROOT } from '../utils/installer-template'

interface Task {
  _name: string
  branch?: string
  currentPhase?: string
  nextAction?: string
}

interface Workspace {
  root: string
  packages: {
    name: string
    path: string
    buildType: string
    dependencies: string[]
    consumers: string[]
    domains: string[]
    interfaces: string[]
    locations: { file: string, line: number, kind: string }[]
  }[]
  truncated: boolean
  skipped: { path: string, reason: string }[]
  unknown: string[]
}

// Use the package's own hook, never a project's copy or its setup scripts.
const hooks = createRequire(import.meta.url)(join(PACKAGE_ROOT, 'templates/hooks/task-utils.js')) as {
  findProjectRoot: (cwd: string) => string | null
  hardwareDecision: (task: Task | null) => string | null
  taskSelection: (root: string) => { task: Task | null, branch: string | null, reason: string, candidates: Task[], pointer: string | null }
  archiveCompletedTask: (root: string, name: string, commit?: boolean) => { path: string, committed: boolean }
  pinTask: (root: string, name?: string) => void
  inspectWorkspace: (root: string) => Workspace
  detectTechStack: (root: string, inventory: Workspace) => string
}

function brief(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').slice(0, 200) : ''
}

function selection() {
  return hooks.taskSelection(hooks.findProjectRoot(process.cwd()) || process.cwd())
}

function localTasks({ task, branch, reason, candidates } = selection()) {
  return {
    branch, reason, hardwareDecision: hooks.hardwareDecision(task), selected: task?._name ?? null,
    candidates: candidates.map(t => ({
      name: t._name, branch: t.branch || null, phase: brief(t.currentPhase), next: brief(t.nextAction),
    })),
  }
}

export function taskCommand(name: string | undefined, options: { clear?: boolean, json?: boolean, archive?: boolean, commit?: boolean }) {
  if (options.commit && !options.archive) throw new Error('--commit requires --archive.')
  if (options.archive) {
    if (!name || options.clear) throw new Error('Use task <directory> --archive without --clear.')
    const result = hooks.archiveCompletedTask(hooks.findProjectRoot(process.cwd()) || process.cwd(), name, options.commit)
    if (options.json) console.log(JSON.stringify(result, null, 2))
    else console.log(`Archived ${brief(result.path)} · ${result.committed ? 'committed locally' : 'not committed'}`)
    if (options.commit && !result.committed) {
      console.error('The task was moved, but the local commit failed. Review the working tree and index.')
      process.exitCode = 1
    }
    return
  }
  if (options.clear && name != null) throw new Error('Use a task directory or --clear.')
  if (options.clear || name != null) hooks.pinTask(hooks.findProjectRoot(process.cwd()) || process.cwd(), name)
  const result = localTasks()
  if (options.json) return console.log(JSON.stringify(result, null, 2))
  console.log(`Branch ${brief(result.branch) || 'unknown / detached'} · ${result.reason} · ${brief(result.selected) || '—'}`)
  for (const candidate of result.candidates) {
    console.log(`${result.selected === candidate.name ? '*' : ' '} ${brief(candidate.name)}  ${candidate.phase}  ${candidate.next}`)
  }
  if (result.reason === 'choose') console.log('Select with ccg-ros2-workflow task <directory>')
}

export function workspaceCommand(directory: string, json = false) {
  const scan = hooks.inspectWorkspace(resolve(directory))
  const stack = hooks.detectTechStack(scan.root, scan)
  if (json) return console.log(JSON.stringify({ stack, ...scan }, null, 2))
  console.log(`${brief(scan.root)} · ${stack} · ${scan.packages.length} ROS2 candidates${scan.truncated ? ' (partial)' : ''}`)
  for (const pkg of scan.packages) {
    console.log(`${pkg.name}  ${brief(pkg.path)}  ${pkg.buildType}`)
    for (const key of ['dependencies', 'consumers', 'interfaces', 'domains'] as const) {
      if (pkg[key].length) console.log(`  ${key}  ${pkg[key].map(brief).join(', ')}`)
    }
    for (const hint of pkg.locations) console.log(`  ${hint.kind}  ${brief(hint.file)}:${hint.line}`)
  }
  for (const skip of scan.skipped) console.log(`Skipped  ${brief(skip.path)}  ${skip.reason}`)
  console.log(`Unknown  ${scan.unknown.join(', ')}`)
}

export function taskStatus(options: HistoryOptions & { json?: boolean }) {
  const local = selection()
  const runs = readRuns(local.pointer ? dirname(local.pointer) : null, options)
  const current = localTasks(local)
  if (options.json) return console.log(JSON.stringify({ selection: current, runs }, null, 2))
  console.log(`Task ${brief(current.selected) || '—'} · ${current.reason} · ${brief(current.branch) || 'unknown / detached'}`)
  if (current.hardwareDecision) console.log(`Hardware  ${current.hardwareDecision}`)
  if (!runs.length) console.log('No tracked runs in this worktree.')
  for (const run of runs) {
    console.log(`\n${run.runId} #${run.attempt} · ${run.closed ? 'closed' : 'unconfirmed'} · ${brief(run.updatedAt)}`)
    for (const t of run.tasks) {
      console.log([t.attemptId, t.backend, t.role, t.state, t.verification, t.reason].filter(Boolean).map(brief).join(' · '))
      if (t.worktree) console.log(`  ${brief(t.worktree)}`)
      if (t.evidence && t.kind === 'quality') console.log(`  ${brief(t.evidence)} · ${t.filesScanned} files checked`)
      else if (t.evidence) console.log(`  ${brief(t.evidence)} · ${t.passed} passed, ${t.failed} failed`)
      if (t.inputRevision) console.log(`  input ${t.inputRevision}`)
    }
    if (run.ignoredMessages) console.log(`Ignored messages  ${run.ignoredMessages}`)
    if (run.reviews.calls) console.log(`Reviews  ${run.reviews.calls} · repeated inputs ${run.reviews.repeatedInputs} · skipped 0`)
    if (run.handoff) {
      console.log(`Read-only ${run.handoff.source} handoff · ${run.handoff.accepted} matched · ${run.handoff.ignored} ignored`)
      for (const q of run.handoff.questions) console.log(`  ${q.taskId} · ${q.questionId} · ${q.status}`)
    }
  }
}
