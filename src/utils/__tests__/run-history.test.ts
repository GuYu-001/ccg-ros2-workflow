import { join } from 'node:path'
import { tmpdir } from 'node:os'
import fs from 'fs-extra'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readRuns } from '../run-history'

let root: string
const id = 'dual-scan'
const rev = '01'.repeat(32)
const scope = '02'.repeat(32)
beforeEach(() => { root = fs.mkdtempSync(join(tmpdir(), 'ccg-journal-')) })
afterEach(() => fs.removeSync(root))

function attempt(n: number, taskId = 'D') {
  const attemptId = `${taskId}-${String(n).padStart(2, '0')}`
  return { taskId, attemptId, workerId: `codex:${attemptId}`, backend: 'codex' }
}

function events(n: number) {
  return [
    { event: 'opened' },
    { event: 'planned', ...attempt(n), role: 'reviewer', risk: 'high', model: 'dev', scopeDigest: scope, worktree: '/tmp/repo' },
    { event: 'planned', ...attempt(n, 'E'), dependencies: ['D'], requiresVerified: ['D'] },
    { event: 'started', ...attempt(n) },
    { event: 'completed', ...attempt(n), inputRevision: rev, verification: 'failed', passed: 12, failed: 2, evidence: 'D.json', durationMs: 70, exitCode: 0 },
    { event: 'blocked', ...attempt(n, 'E'), reason: 'waiting for verification: D (failed)' },
    { event: 'closed' },
  ].map((event, i) => ({
    ...event, schema: 1, runId: id, attempt: n, messageId: `${n}:${i + 1}`, at: new Date(1700000000000 + i).toISOString(),
  }))
}
function write(n: number, lines: unknown[], tail = '') {
  const name = `${String(n).padStart(6, '0')}.jsonl`
  fs.outputFileSync(join(root, 'ccg/runs', id, name), lines.map(e => JSON.stringify(e)).join('\n') + '\n' + tail)
}

describe('read-only local history', () => {
  it('replays out of order, ignores duplicate, stale or foreign messages and retains past attempts', () => {
    const one = events(1)
    write(1, one)
    const two = events(2)
    write(2, [two[0], two[1], two[2], two[4], two[3], two[4], one[4], two[5], two[6],
      { ...two[4], workerId: 'intruder', messageId: '2:8', verification: 'passed' }])
    const [run] = readRuns(root, { runId: id })
    expect(run).toMatchObject({ runId: id, attempt: 2, closed: true, ignoredMessages: 3 })
    expect(run.tasks).toMatchObject([
      { attemptId: 'D-02', state: 'completed', verification: 'failed', failed: 2, evidence: 'D.json' },
      { attemptId: 'E-02', state: 'blocked', reason: 'waiting for verification: D (failed)' },
    ])
    expect(run.history[0].tasks[0].attemptId).toBe('D-01')
    expect(run.reviews).toMatchObject({ calls: 2, repeatedInputs: 1, highRisk: 2, skipped: 0 })
    expect(readRuns(root, { runId: id })).toEqual([run])
  })

  it('marks an unfinished restart and partial line as unconfirmed and shows outstanding prerequisites', () => {
    write(1, events(1).slice(0, 4), '{"event":')
    const [run] = readRuns(root, {})
    expect(run.closed).toBe(false)
    expect(run.tasks).toMatchObject([{ state: 'unconfirmed' }, { state: 'waiting', waitingFor: ['D'] }])
  })

  it('invalidates an old pass without rewriting the earlier evidence', () => {
    const list = events(1)
    write(1, [...list.slice(0, 4), { ...list[4], verification: 'passed', failed: 0 },
      { ...list[5], ...attempt(1), event: 'invalidated', verification: 'stale' }, { ...list[5], messageId: '1:7' }, { ...list[6], messageId: '1:8' }])
    expect(readRuns(root, {})[0].tasks[0]).toMatchObject({ verification: 'stale', evidence: 'D.json' })
  })

  it('refuses unsafe paths and incompatible handoffs, and works offline without a history', () => {
    expect(readRuns(root, {})).toEqual([])
    expect(() => readRuns(root, { runId: '../other' })).toThrow()
    write(1, events(1))
    const handoff = join(root, 'map.json')
    fs.writeJsonSync(handoff, { schema: 'unknown' })
    expect(() => readRuns(root, { runId: id, handoff })).toThrow(/schema/)
  })

  it('maps external questions, keeps conflicting replies and never promotes an external completion', () => {
    write(1, events(1))
    write(2, events(2))
    const handoff = join(root, 'map.json')
    const base = { ...attempt(2), inputRevision: rev, orcaTaskId: 'ext1', orcaDispatchId: 'ext2' }
    const msg = (n: number, type: string, answer?: string) => ({ ...base, messageId: String(n), type, questionId: 'Q', answer })
    fs.writeJsonSync(handoff, {
      schema: 'ccg-handoff-v1', runId: id, source: 'orca',
      messages: [msg(1, 'question'), msg(2, 'decision', 'no'), msg(2, 'decision', 'no'), msg(3, 'decision', 'yes'),
        msg(4, 'completed'), { ...msg(5, 'completed'), ...attempt(1) }, { ...msg(6, 'decision', 'yes'), inputRevision: 'outdated' }],
    })
    const [run] = readRuns(root, { runId: id, handoff })
    expect(run.tasks[0]).toMatchObject({ verification: 'failed', attemptId: 'D-02' })
    expect(run.tasks[1].state).toBe('blocked')
    expect(run.handoff).toMatchObject({
      source: 'orca', ignored: 3, accepted: 4,
      questions: [{ taskId: 'D', questionId: 'Q', status: 'conflict' }],
      links: [{ taskId: 'D', orcaTaskId: 'ext1', orcaDispatchId: 'ext2' }],
    })
  })
})
