import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

type Fields = Record<string, unknown>
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const isId = (v: unknown): v is string => typeof v === 'string' && identifier.test(v)
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v)
const string = (v: unknown) => typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').slice(0, 4096) : ''
const ids = (v: unknown) => Array.isArray(v) ? v.filter(isId) : []
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) ? v : ''

export interface HistoryOptions {
  runId?: string
  handoff?: string
}

interface TaskView {
  taskId: string
  attemptId: string
  workerId: string
  state: 'waiting' | 'unconfirmed' | 'completed' | 'blocked' | 'failed'
  reason: string
  backend: string
  model: string
  role: string
  risk: string
  worktree: string
  access: string
  dependencies: string[]
  requiresVerified: string[]
  after: string[]
  waitingFor: string[]
  scopeDigest: string
  verification?: string
  inputRevision?: string
  evidenceDigest?: string
  evidence?: string
  kind?: string
  filesScanned?: number
  passed?: number
  failed?: number
  exitCode?: number
  durationMs?: number
}

function readSmall(file: string) {
  const info = lstatSync(file)
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error('Expected a regular local history file of at most 16 MiB.')
  return readFileSync(file, 'utf8')
}

// Replay only complete, coordinator-issued transitions. Never infer success
// from a disappearing process, a partial line or an external notification.
function replay(file: string, runId: string, attempt: number) {
  const tasks = new Map<string, TaskView>()
  const events = new Map<number, Fields>()
  let ignoredMessages = 0
  const lines = readSmall(file).split('\n')
  const partial = !!lines.pop()
  for (const line of lines) {
    let e: unknown
    try { e = JSON.parse(line) }
    catch { ignoredMessages++; continue }
    if (!object(e) || e.schema !== 1 || e.runId !== runId || e.attempt !== attempt) {
      ignoredMessages++
      continue
    }
    const n = Number(string(e.messageId).split(':')[1])
    if (!count(n) || e.messageId !== `${attempt}:${n}` || events.has(n)) { ignoredMessages++; continue }
    events.set(n, e)
  }
  let closed = false
  let updatedAt = ''
  let next = 1
  for (const n of [...events.keys()].sort((a, b) => a - b)) {
    const e = events.get(n)!
    if (closed || n !== next || (n === 1 && e.event !== 'opened')) { ignoredMessages++; continue }
    next++
    updatedAt = string(e.at)
    if (n === 1) continue
    if (e.event === 'closed') {
      closed = tasks.size > 0 && [...tasks.values()].every(t => t.state !== 'waiting' && t.state !== 'unconfirmed')
      if (!closed) ignoredMessages++
      continue
    }
    const id = e.taskId
    const attemptId = `${string(id)}-${String(attempt).padStart(2, '0')}`
    if (!isId(id) || !isId(e.backend) || e.attemptId !== attemptId || e.workerId !== `${e.backend}:${attemptId}`) {
      ignoredMessages++
      continue
    }
    const task = tasks.get(id)
    if (!task && e.event === 'planned') {
      tasks.set(id, {
        taskId: id, attemptId, workerId: string(e.workerId), state: 'waiting', reason: 'awaiting dispatch',
        backend: e.backend, model: string(e.model), role: string(e.role), risk: string(e.risk) || 'unknown',
        worktree: string(e.worktree), access: string(e.access), scopeDigest: digest(e.scopeDigest),
        dependencies: ids(e.dependencies), requiresVerified: ids(e.requiresVerified), after: ids(e.after), waitingFor: [],
      })
    }
    else if (!task || e.workerId !== task.workerId) ignoredMessages++
    else if (e.event === 'started' && task.state === 'waiting') {
      task.state = 'unconfirmed'
      task.reason = 'started, no completion receipt'
    }
    else if (e.event === 'blocked' && task.state === 'waiting') {
      task.state = 'blocked'
      task.reason = string(e.reason)
    }
    else if ((e.event === 'completed' || e.event === 'failed') && task.state === 'unconfirmed') {
      task.state = e.event
      task.reason = string(e.reason)
      task.exitCode = typeof e.exitCode === 'number' ? e.exitCode : undefined
      task.durationMs = count(e.durationMs)
      task.verification = string(e.verification) || 'unverified'
      task.inputRevision = digest(e.inputRevision)
      task.evidenceDigest = digest(e.evidenceDigest)
      task.evidence = string(e.evidence)
      task.kind = string(e.kind)
      task.filesScanned = count(e.filesScanned)
      task.passed = count(e.passed)
      task.failed = count(e.failed)
    }
    else if (e.event === 'invalidated' && task.state === 'completed') {
      task.verification = 'stale'
      task.reason = 'input or evidence changed'
    }
    else ignoredMessages++
  }
  for (const task of tasks.values()) {
    if (task.state !== 'waiting' && task.state !== 'blocked') continue
    task.waitingFor = task.dependencies.filter(dep => {
      const upstream = tasks.get(dep)
      if (upstream?.state !== 'completed') return true
      if (task.after.includes(dep)) return false
      return upstream.verification !== 'passed' && (task.requiresVerified.includes(dep) || upstream.verification !== 'unverified')
    })
    if (task.state === 'waiting' && task.waitingFor.length) task.reason = `waiting for ${task.waitingFor.join(', ')}`
  }
  return { runId, attempt, closed: closed && !partial, partial, updatedAt, ignoredMessages, tasks: [...tasks.values()] }
}

function reviewStats(tasks: TaskView[]) {
  const known = new Set<string>()
  let repeatedInputs = 0
  const calls = tasks.filter(t => t.role === 'reviewer' && t.durationMs !== undefined)
  for (const t of calls) {
    if (!t.inputRevision || !t.scopeDigest) continue
    const key = JSON.stringify([t.backend, t.model, t.risk, t.scopeDigest, t.inputRevision])
    if (known.has(key)) repeatedInputs++
    known.add(key)
  }
  // Observation only. No execution or review is ever skipped by this metric.
  return { calls: calls.length, repeatedInputs, highRisk: calls.filter(t => t.risk === 'high').length, skipped: 0 }
}

// This is a local interchange format. No Orca installation, credentials,
// executable or network access is required. Replies can never grant access.
function handoffView(file: string, run: ReturnType<typeof replay>) {
  const input: unknown = JSON.parse(readSmall(file))
  if (!object(input) || input.schema !== 'ccg-handoff-v1' || input.runId !== run.runId ||
    !['local', 'orca'].includes(string(input.source)) || !Array.isArray(input.messages)) {
    throw new Error('Unknown handoff schema, source or run.')
  }
  const tasks = new Map(run.tasks.map(t => [t.taskId, t]))
  const links = new Map<string, { taskId: string, attemptId: string, orcaTaskId: string, orcaDispatchId: string }>()
  const questions = new Map<string, { taskId: string, questionId: string, status: string }>()
  const seen = new Set<string>()
  let ignored = 0
  for (const m of input.messages) {
    if (!object(m)) { ignored++; continue }
    const task = tasks.get(string(m.taskId))
    if (!task || !isId(m.messageId) || m.attemptId !== task.attemptId || m.workerId !== task.workerId
      || !m.inputRevision || m.inputRevision !== (task.inputRevision || task.scopeDigest)
      || !['question', 'decision', 'progress', 'completed', 'cancelled'].includes(string(m.type))) {
      ignored++
      continue
    }
    const key = `${task.attemptId}:${m.messageId}`
    if (seen.has(key)) { ignored++; continue }
    if ((m.type === 'question' || m.type === 'decision') && (!isId(m.questionId)
      || (m.type === 'decision' && !['yes', 'no', 'withdrawn'].includes(string(m.answer))))) {
      ignored++
      continue
    }
    if (input.source === 'orca') {
      const prior = links.get(task.taskId)
      if (!isId(m.orcaTaskId) || !isId(m.orcaDispatchId) || (prior && (m.orcaTaskId !== prior.orcaTaskId || m.orcaDispatchId !== prior.orcaDispatchId))) {
        ignored++
        continue
      }
      links.set(task.taskId, { taskId: task.taskId, attemptId: task.attemptId, orcaTaskId: m.orcaTaskId, orcaDispatchId: m.orcaDispatchId })
    }
    seen.add(key)
    if (m.type === 'question' || m.type === 'decision') {
      const questionId = string(m.questionId)
      const qid = `${task.taskId}:${questionId}`
      const q = questions.get(qid) || { taskId: task.taskId, questionId, status: 'pending' }
      if (m.type === 'decision' && q.status !== m.answer) q.status = q.status === 'pending' ? string(m.answer) : 'conflict'
      questions.set(qid, q)
    }
  }
  return { source: input.source, accepted: seen.size, ignored, links: [...links.values()], questions: [...questions.values()] }
}

export function readRuns(gitDir: string | null, options: HistoryOptions) {
  if (options.runId !== undefined && !isId(options.runId)) throw new Error('Invalid --run-id.')
  if (options.handoff && !options.runId) throw new Error('--handoff requires --run-id.')
  const base = gitDir && join(gitDir, 'ccg', 'runs')
  if (!base || !existsSync(base)) {
    if (options.runId) throw new Error('Run not found in this worktree.')
    return []
  }
  for (const dir of [join(gitDir!, 'ccg'), base]) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Expected a local journal directory.')
  }
  const runs = readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory() && isId(d.name) && (!options.runId || d.name === options.runId))
    .flatMap((d) => {
      const path = join(base, d.name)
      const files = readdirSync(path, { withFileTypes: true }).filter(f => f.isFile() && /^\d{6}\.jsonl$/.test(f.name)).map(f => f.name).sort().reverse()
      return files.length ? [{ runId: d.name, path, files, at: lstatSync(join(path, files[0])).mtimeMs }] : []
    })
  if (!runs.length && options.runId) throw new Error('Run not found in this worktree.')
  return runs.sort((a, b) => b.at - a.at).slice(0, 20).map(({ runId, path, files }) => {
    const [current, ...history] = files.slice(0, 10).map(file => replay(join(path, file), runId, Number(file.slice(0, 6))))
    const reviews = reviewStats([current, ...history].flatMap(r => r.tasks))
    const handoff = options.handoff ? handoffView(options.handoff, current) : undefined
    return { ...current, reviews, history, olderAttempts: Math.max(0, files.length - 10), handoff }
  })
}
