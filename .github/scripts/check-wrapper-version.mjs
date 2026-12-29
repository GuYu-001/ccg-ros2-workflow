import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

function parts(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)-ros2\.(\d+)$/.exec(version)
  assert.ok(m, 'Expected a ROS2 wrapper version')
  return m.slice(1).map(n => BigInt(n))
}

export function checkVersion(before, current, installer) {
  assert.equal(current, installer, 'Go and installer wrapper versions differ')
  const now = parts(current)
  if (!before) return
  const old = parts(before)
  const i = now.findIndex((n, i) => n !== old[i])
  assert.ok(i >= 0 && now[i] > old[i], 'Bump the wrapper version when changing release inputs. Published presets are immutable.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const go = 'codeagent-wrapper/main.go'
  const extract = text => text.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1]
  const sha = process.env.PREVIOUS_SHA
  let before
  if (sha && !/^0+$/.test(sha)) {
    assert.match(sha, /^[a-f0-9]{40}$/)
    before = extract(execFileSync('git', ['show', sha + ':' + go], { encoding: 'utf8' }))
    assert.ok(before, 'Cannot determine the previous wrapper version')
  }
  const next = extract(readFileSync(go, 'utf8'))
  const installer = readFileSync('src/utils/installer.ts', 'utf8').match(/^export const EXPECTED_BINARY_VERSION = '([^']+)'/m)?.[1]
  checkVersion(before, next, installer)
  console.log('Wrapper and installer agree on', next)
}
