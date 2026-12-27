import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import fs from 'fs-extra'
import { parse } from 'yaml'
import { expect, it } from 'vitest'
import { EXPECTED_BINARY_VERSION } from '../installer'

const root = join(import.meta.dirname, '../../..')
const workflow = parse(await fs.readFile(join(root, '.github/workflows/publish.yml'), 'utf8'))
const gate = workflow.jobs['verify-preset']

it.each([
  ['Publish', false],
  ['Publish (dry run)', true],
] as const)('%s validates the prerelease with the public latest tag', (name, dryRun) => {
  const step = workflow.jobs.publish.steps.find((step: { name?: string }) => step.name === name)
  expect(step?.if).toBe(dryRun ? 'inputs.dry_run' : '${{ !inputs.dry_run }}')
  const command = step.run.match(/^(?:out=\$\()?npm publish ([^&\n)]+)/m)?.[1]?.trim()
  expect(command).toMatch(/(?:^| )--tag latest(?: |$)/)
  expect(command).toMatch(/(?:^| )--access public(?: |$)/)
  expect(command?.split(/\s+/)).toContain('--provenance')
  expect(command?.split(/\s+/).includes('--dry-run')).toBe(dryRun)
})

it('requires an unprivileged preset check for both release tags and dry runs', () => {
  expect(workflow.jobs.publish.needs).toBe('verify-preset')
  expect(workflow.jobs.publish.if).toBeUndefined()
  expect(gate.permissions).toEqual({ contents: 'read' })
  expect(gate.if).toBeUndefined()
  expect(gate['continue-on-error']).toBeUndefined()
  for (const step of gate.steps)
    expect(step['continue-on-error']).toBeUndefined()
  const step = gate.steps.find((step: { run?: string }) => step.run === 'bash .github/scripts/check-preset.sh')
  expect(step).toBeDefined()
  expect(step.if).toBeUndefined()
})

it.skipIf(process.platform === 'win32').each(['matching', 'stale', 'unavailable', 'unreadable', 'missing-sums', 'mismatch'])(
  'runs the publish gate offline (asset: %s)', async (state) => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'ccg-preset-'))
    try {
      const url = 'https://github.com/GuYu-001/ccg-ros2-workflow/releases/download/preset/codeagent-wrapper-linux-amd64'
      const expected = state === 'matching' ? EXPECTED_BINARY_VERSION : '0.0.1'
      await fs.writeFile(join(dir, 'asset'), `#!/bin/sh\n[ "$1" = --version ] || exit 2\necho "codeagent-wrapper version ${expected}"\nexit ${state === 'unreadable' ? 1 : 0}\n`)
      const digest = createHash('sha256').update(await fs.readFile(join(dir, 'asset'))).digest('hex')
      await fs.writeFile(join(dir, 'SHA256SUMS'), `${state === 'mismatch' ? '0'.repeat(64) : digest}  codeagent-wrapper-linux-amd64\n`)
      await fs.writeFile(join(dir, 'curl'), `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do case "$1" in -o) shift; dest="$1";; https:*) url="$1";; esac; shift; done\nif [ "$url" = '${url.slice(0, url.lastIndexOf('/'))}/SHA256SUMS' ]; then ${state === 'missing-sums' ? 'exit 22' : 'cp "$FIXTURE/SHA256SUMS" "$dest"'}; exit; fi\n[ "$url" = '${url}' ] || exit 2\n${state === 'unavailable' ? 'exit 22' : 'cp "$FIXTURE/asset" "$dest"'}\n`, { mode: 0o755 })
      const result = spawnSync('bash', ['.github/scripts/check-preset.sh'], {
        cwd: root, env: { ...process.env, FIXTURE: dir, PATH: dir + delimiter + process.env.PATH }, encoding: 'utf8',
      })
      expect(result.status).toBe(state === 'matching' ? 0 : 1)
      if (state === 'matching') expect(result.stdout).toContain(EXPECTED_BINARY_VERSION)
      else expect(result.stderr).toMatch(/build-binaries.*main/)
      if (state === 'mismatch') expect(result.stderr).toContain('SHA-256 mismatch')
      if (state === 'missing-sums') expect(result.stderr).toContain('Cannot download SHA256SUMS')
      if (state === 'stale') {
        expect(result.stderr).toContain(expected)
        expect(result.stderr).toContain(EXPECTED_BINARY_VERSION)
      }
    }
    finally { await fs.remove(dir) }
  },
)
