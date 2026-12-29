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

it.skipIf(process.platform === 'win32').each(['matching', 'stale', 'unavailable', 'unreadable', 'missing-sums', 'mismatch', 'missing-windows', 'bad-arm64', 'duplicate'])(
  'runs the publish gate offline (asset: %s)', async (state) => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'ccg-preset-'))
    try {
      const url = 'https://github.com/GuYu-001/ccg-ros2-workflow/releases/download/preset-' + EXPECTED_BINARY_VERSION
      const expected = state === 'stale' ? '0.0.1' : EXPECTED_BINARY_VERSION
      await fs.writeFile(join(dir, 'asset'), `#!/bin/sh\n[ "$1" = --version ] || exit 2\necho "codeagent-wrapper version ${expected}"\nexit ${state === 'unreadable' ? 1 : 0}\n`)
      const digest = createHash('sha256').update(await fs.readFile(join(dir, 'asset'))).digest('hex')
      const assets = ['darwin', 'linux', 'windows'].flatMap(os => ['amd64', 'arm64'].map(arch =>
        'codeagent-wrapper-' + os + '-' + arch + (os === 'windows' ? '.exe' : '')))
      if (state === 'duplicate') assets.push(assets[0])
      await fs.writeFile(join(dir, 'SHA256SUMS'), assets.map(name =>
        (state === 'mismatch' ? '0'.repeat(64) : digest) + '  ' + name + '\n').join(''))
      await fs.writeFile(join(dir, 'curl'), `#!/bin/sh
while [ "$#" -gt 0 ]; do case "$1" in -o) shift; dest="$1";; https:*) url="$1";; esac; shift; done
case "$url" in
  '${url}/SHA256SUMS') ${state === 'missing-sums' ? 'exit 22' : 'cp "$FIXTURE/SHA256SUMS" "$dest"'}; exit;;
  '${url}/codeagent-wrapper-'*) ;;
  *) exit 2;;
esac
if [ "$url" = '${url}/codeagent-wrapper-windows-arm64.exe' ]; then
  ${state === 'missing-windows' ? 'exit 22' : state === 'bad-arm64' ? 'echo corrupted > "$dest"; exit' : ':'}
fi
${state === 'unavailable' ? 'exit 22' : 'cp "$FIXTURE/asset" "$dest"'}
`, { mode: 0o755 })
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

it('uses the shared build script only on main for preset publication', async () => {
  const build = parse(await fs.readFile(join(root, '.github/workflows/build-binaries.yml'), 'utf8')).jobs.build
  expect(build.if).toBe("github.ref == 'refs/heads/main'")
  const cross = build.steps.find((step: { name: string }) => step.name === 'Cross-compile binaries')
  expect(cross['working-directory']).toBe('codeagent-wrapper')
  expect(cross.run).toContain('bash build-all.sh ../artifacts')
})

it.skipIf(process.platform === 'win32')('builds and checksums exactly the six preset targets and stages failed builds separately', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'ccg-cross-'))
  try {
    const out = join(dir, 'test output')
    const names = ['darwin', 'linux', 'windows'].flatMap(os => ['amd64', 'arm64'].map(arch =>
      'codeagent-wrapper-' + os + '-' + arch + (os === 'windows' ? '.exe' : '')))
    await fs.writeFile(join(dir, 'go'), `#!/bin/sh
set -eu
test "$CGO_ENABLED" = 0
test "$GOOS" != "$FAIL_PLATFORM" || exit 1
while [ "$1" != "-o" ]; do shift; done
printf '%s/%s%s' "$GOOS" "$GOARCH" "$FAIL_PLATFORM" > "$2"
`, { mode: 0o755 })
    const run = (fail = '') => spawnSync('bash', [join(root, 'codeagent-wrapper/build-all.sh'), out], {
      cwd: dir,
      env: { ...process.env, PATH: dir + delimiter + process.env.PATH, FAIL_PLATFORM: fail },
      encoding: 'utf8',
    })
    expect(run().status).toBe(0)
    expect(run('linux').status).not.toBe(0)
    expect((await fs.readdir(out)).sort()).toEqual(['SHA256SUMS', ...names].sort())
    const lines = (await fs.readFile(join(out, 'SHA256SUMS'), 'utf8')).trim().split('\n')
    for (const name of names) {
      const data = await fs.readFile(join(out, name), 'utf8')
      expect(data).toBe(name.slice('codeagent-wrapper-'.length).replace('.exe', '').replace('-', '/'))
      expect(lines).toContain(createHash('sha256').update(data).digest('hex') + '  ' + name)
    }
    expect(lines).toHaveLength(6)
  }
  finally { await fs.remove(dir) }
})
it('keeps earlier wrapper releases and verifies downloads after a new upload', async () => {
  const source = await fs.readFile(join(root, '.github/workflows/build-binaries.yml'), 'utf8')
  expect(source).not.toMatch(/release delete|--clobber/)
  expect(source).toContain('gh release create "$tag"')
  expect(source).toContain('gh release download "$tag"')
  expect(source).toContain('cmp artifacts/SHA256SUMS')
})

it('defaults manual npm runs to dry mode and never treats a generic conflict as a staged version', async () => {
  const steps = workflow.jobs.publish.steps
  expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true)
  expect(workflow.jobs.publish.environment).toBe('npm-publish')
  expect(steps.find((s: any) => s.name === 'Publish').run).toContain('publish-result.mjs live')
  const command = await fs.readFile(join(root, '.github/scripts/publish-result.mjs'), 'utf8')
  expect(command).toContain('Cannot publish over previously staged version')
  expect(command).not.toMatch(/\|code E409/)
  expect(command).toContain('ENEEDAUTH')
  expect(command).toContain('npm-publish')
  expect(steps.some((s: any) => s.run?.includes('check-npm.mjs --published'))).toBe(true)
})

it.skipIf(process.platform === 'win32').each(['disabled', 'legacy', 'workflow', 'error'])(
  'builds docs but only deploys to enabled Actions Pages (%s)', async (state) => {
    const pages = parse(await fs.readFile(join(root, '.github/workflows/deploy-docs.yml'), 'utf8'))
    const { build, deploy } = pages.jobs
    const probe = build.steps.find((s: any) => s.id === 'availability')
    expect(probe).toBeDefined()
    expect(build.steps.find((s: any) => s.name === 'Build docs').if).toBeUndefined()
    expect(deploy.if).toContain("needs.build.outputs.enabled == 'true'")
    const dir = await fs.mkdtemp(join(tmpdir(), 'ccg-pages-'))
    try {
      await fs.writeFile(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  *has_pages*) echo ${state === 'disabled' ? 'false' : 'true'};;
  *build_type*) ${state === 'error' ? 'exit 1' : 'echo ' + state};;
  *) exit 2;;
esac
`, { mode: 0o755 })
      const output = join(dir, 'result')
      const result = spawnSync('bash', ['-ec', probe.run], {
        cwd: root, env: { ...process.env, GITHUB_REPOSITORY: 'org/project', GITHUB_OUTPUT: output, PATH: dir + delimiter + process.env.PATH }, encoding: 'utf8',
      })
      if (state === 'error') expect(result.status).not.toBe(0)
      else {
        expect(result.status).toBe(0)
        expect(await fs.readFile(output, 'utf8')).toContain('enabled=' + (state === 'workflow'))
      }
    }
    finally { await fs.remove(dir) }
  })

it.each(['valid', 'digest', 'version', 'tag', 'gitHead', 'provenance', 'bytes', 'url'])(
  'checks registry content against the reviewed package (%s)', async (state) => {
    const script = join(root, '.github/scripts/check-npm.mjs')
    const { validateRelease } = await import(script)
    const pack = { name: 'ccg-ros2-workflow', version: '3.8.0-ros2.2', integrity: 'sha512-sample' }
    const gitHead = 'a'.repeat(40)
    const url = 'https://registry.npmjs.org/' + pack.name + '/-/' + pack.name + '-' + pack.version + '.tgz'
    const metadata = {
      'dist-tags': { latest: state === 'tag' ? '3.8.0-ros2.1' : pack.version },
      versions: {
        [pack.version]: {
          name: pack.name, version: state === 'version' ? '0.0.0' : pack.version, gitHead: state === 'gitHead' ? 'b'.repeat(40) : gitHead,
          dist: {
            integrity: state === 'digest' ? 'sha512-fake' : pack.integrity,
            tarball: state === 'url' ? 'https://example.org/wrong.tgz' : url,
            ...(state === 'provenance' ? {} : { attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } }),
          },
        },
      },
    }
    const verify = () => validateRelease(metadata, pack, gitHead, state === 'bytes' ? 'sha512-corrupt' : pack.integrity)
    if (state === 'valid') expect(verify()).toBe(url)
    else expect(verify).toThrow()
  })

it.skipIf(process.platform === 'win32').each([
  ['dry', 'npm http fetch POST 404 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/ccg-ros2-workflow 57ms', 0, 'failed', false],
  ['dry', 'npm http fetch POST 201 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/ccg-ros2-workflow 23ms', 0, 'verified', true],
  ['dry', 'npm http fetch GET 200 https://token.actions.githubusercontent.com\nnpm notice Signed provenance', 0, 'unverified', true],
  ['dry', 'npm http fetch POST 201 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/other 30ms', 0, 'unverified', true],
  ['dry', 'npm error code ENEEDAUTH', 1, 'failed', false],
  ['live', 'npm error Cannot publish over previously staged version', 1, 'unverified', true],
  ['live', 'npm error code E409', 1, 'unverified', false],
] as const)('classifies %s without logging credentials (%s)', async (mode, line, code, identity, ok) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'ccg-npm-exchange-'))
  try {
    const out = join(dir, 'result')
    const step = workflow.jobs.publish.steps.find((s: any) => s.name === (mode === 'dry' ? 'Publish (dry run)' : 'Publish'))
    const tarball = join(dir, 'reviewed candidate.tgz')
    await fs.writeFile(tarball, 'fixture')
    await fs.writeFile(join(dir, 'npm'), `#!/bin/sh
[ "$1" = publish ] && [ "$2" = "$TARBALL" ] || exit 88
echo "$LINE"
echo "Authorization: Bearer never-print-this" >&2
exit "$CODE"
`, { mode: 0o755 })
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd: root, encoding: 'utf8', env: {
        ...process.env, TARBALL: tarball, LINE: line, CODE: String(code), GITHUB_OUTPUT: out,
        PATH: dir + delimiter + process.env.PATH,
      },
    })
    expect(result.status === 0).toBe(ok)
    const output = await fs.readFile(out, 'utf8')
    expect(output).toContain(`identity=${identity}`)
    expect(output + result.stderr + result.stdout).not.toContain('never-print-this')
    if (line.includes('previously staged')) expect(output).toContain('delivery=staged')
  }
  finally { await fs.remove(dir) }
})

it('separates four release outcomes and retains the candidate archive', async () => {
  const summary = workflow.jobs.summary
  expect(summary.if).toContain('always()')
  expect(summary.needs).toEqual(['verify-preset', 'publish'])
  for (const label of ['Preset', 'Candidate', 'Identity', 'Public delivery'])
    expect(summary.steps[0].run).toContain(label)
  const steps = workflow.jobs.publish.steps
  expect(steps.some((s: any) => s.uses?.startsWith('actions/upload-artifact@') && s.with.path.includes('npm-pack.json'))).toBe(true)
  expect(steps.find((s: any) => s.name === 'Publish').run).toContain('npm publish "$TARBALL"')
  const build = parse(await fs.readFile(join(root, '.github/workflows/build-binaries.yml'), 'utf8'))
  expect(build.on.push.paths).toEqual(expect.arrayContaining(['!codeagent-wrapper/**/*_test.go', '!codeagent-wrapper/**/*.md']))
  expect(build.jobs.build.steps.some((s: any) => s.run?.includes('check-wrapper-version'))).toBe(true)
})

it('requires a newer matching wrapper on runtime pushes, allowing manual retries', async () => {
  const script = join(root, '.github/scripts/check-wrapper-version.mjs')
  const { checkVersion } = await import(script)
  const before = '5.17.0-ros2.9'
  const next = '5.17.0-ros2.10'
  expect(() => checkVersion(before, next, next)).not.toThrow()
  expect(() => checkVersion(before, before, before)).toThrow()
  expect(() => checkVersion(next, before, before)).toThrow()
  expect(() => checkVersion(before, next, before)).toThrow()
  expect(() => checkVersion(undefined, next, next)).not.toThrow()
})

it.skipIf(process.platform === 'win32')('packages the reviewed commit into the candidate, leaving the checkout intact', async () => {
  const temp = await fs.mkdtemp(join(tmpdir(), 'ccg-archive-'))
  try {
    const dir = join(temp, 'repo')
    await fs.ensureDir(dir)
    const source = JSON.stringify({ name: 'ccg-ros2-workflow', version: '1.0.0-ros2.1', files: ['dist', 'templates/'] })
    await fs.outputFile(join(dir, 'package.json'), source)
    await fs.outputFile(join(dir, 'dist/demo.js'), 'original')
    await fs.outputFile(join(dir, 'private-note'), 'do not ship')
    function git(...args: string[]) {
      const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
      expect(result.status).toBe(0)
      return result.stdout.trim()
    }
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'test')
    const sha = git('rev-parse', 'HEAD')
    const pack = (ref: string) => spawnSync(process.execPath, [join(root, '.github/scripts/pack-candidate.mjs')], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_SHA: ref, RUNNER_TEMP: temp, GITHUB_ENV: join(temp, 'env') },
    })
    expect(pack('0'.repeat(40)).status).not.toBe(0)
    const result = pack(sha)
    expect(result.status, result.stderr).toBe(0)
    const [candidate] = await fs.readJSON(join(temp, 'npm-pack.json'))
    const path = join(temp, candidate.filename)
    expect(candidate.files.map((f: any) => f.path).sort()).toEqual(['dist/demo.js', 'package.json'])
    const manifest = spawnSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }).stdout
    expect(JSON.parse(manifest).gitHead).toBe(sha)
    expect(await fs.readFile(join(temp, 'env'), 'utf8')).toContain('TARBALL=' + path)
    expect(await fs.readFile(join(dir, 'package.json'), 'utf8')).toBe(source)
    // npm packs untracked templates even when git diff HEAD is clean.
    const original = await fs.readFile(path)
    await fs.outputFile(join(dir, 'templates/hooks/extra.js'), 'unreviewed')
    const invalid = pack(sha)
    expect(invalid.status).not.toBe(0)
    expect(invalid.stderr).toContain('Untracked package input')
    expect((await fs.readFile(path)).equals(original)).toBe(true)
  }
  finally { await fs.remove(temp) }
}, 15000)
