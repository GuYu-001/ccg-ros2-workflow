import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

// npm publish <tarball> uses the manifest inside the archive. Capture gitHead
// in a clean staging directory without rewriting the checked-out manifest.
const sha = process.env.GITHUB_SHA
const dest = process.env.RUNNER_TEMP
assert.match(sha, /^[a-f0-9]{40}$/)
assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), sha)
execFileSync('git', ['diff', '--exit-code', '--quiet', 'HEAD', '--'])
// An npm files glob may pick up local drafts or generated scripts that
// git diff doesn't see. Only the clean build's dist/ output is generated.
const tracked = new Set(execFileSync('git', ['ls-tree', '-rz', '--name-only', sha], {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
}).split('\0'))
const stage = mkdtempSync(join(dest, 'ccg-package-'))
function pack(cwd, args) {
  const raw = execFileSync('npm', ['pack', '--ignore-scripts', '--json', ...args], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const [result] = JSON.parse(raw)
  return result
}
const paths = pkg => pkg.files.map(f => f.path).sort()
try {
  const before = pack(process.cwd(), ['--dry-run'])
  assert.equal(before.name, 'ccg-ros2-workflow')
  for (const file of paths(before)) {
    assert.ok(!isAbsolute(file) && !file.split('/').includes('..'))
    assert.ok(tracked.has(file) || file.startsWith('dist/'), 'Untracked package input: ' + file)
    mkdirSync(dirname(join(stage, file)), { recursive: true })
    copyFileSync(file, join(stage, file))
  }
  const manifest = join(stage, 'package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(manifest, JSON.stringify({ ...pkg, gitHead: sha }, null, 2) + '\n')
  const packed = pack(stage, ['--pack-destination', dest])
  assert.equal(packed.filename, before.filename)
  assert.deepEqual(paths(packed), paths(before), 'File list changed while staging candidate')
  writeFileSync(join(dest, 'npm-pack.json'), JSON.stringify([packed], null, 2) + '\n')
  appendFileSync(process.env.GITHUB_ENV, 'TARBALL=' + join(dest, packed.filename) + '\n')
  console.log(packed.filename, packed.files.length, 'files', packed.integrity, sha)
}
finally { rmSync(stage, { recursive: true, force: true }) }
