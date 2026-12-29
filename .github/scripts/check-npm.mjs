import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const registry = 'https://registry.npmjs.org/'
const hash = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64')

export function validateRelease(metadata, pack, sha, downloaded) {
  const { name, version, integrity } = pack
  const current = metadata.versions[version]
  const url = registry + name + '/-/' + name + '-' + version + '.tgz'
  assert.equal(current?.name, name, 'Unexpected registry package')
  assert.equal(current.version, version, 'Unexpected registry version')
  assert.equal(metadata['dist-tags'].latest, version, 'latest points to another version')
  assert.ok(sha && current.gitHead === sha, 'npm gitHead differs from the reviewed commit')
  assert.equal(current.dist.tarball, url, 'Unexpected registry tarball URL')
  assert.equal(current.dist.integrity, integrity, 'npm integrity differs from the reviewed package')
  assert.ok(current.dist.attestations?.provenance?.predicateType, 'Missing npm provenance metadata')
  if (downloaded !== undefined) assert.equal(downloaded, integrity, 'Downloaded tarball differs from the reviewed package')
  return url
}

async function get(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error('Registry HTTP ' + response.status + ' for ' + url)
  return response
}

async function checkPackage(mode) {
  assert.ok(['--preflight', '--published'].includes(mode), 'Specify --preflight or --published')
  const dir = process.env.RUNNER_TEMP
  const { name, version } = JSON.parse(await readFile('package.json', 'utf8'))
  assert.equal(name, 'ccg-ros2-workflow')
  const [pack] = JSON.parse(await readFile(join(dir, 'npm-pack.json'), 'utf8'))
  assert.equal(pack.name, name)
  assert.equal(pack.version, version)
  assert.equal(pack.filename, name + '-' + version + '.tgz')
  assert.equal(hash(await readFile(join(dir, pack.filename))), pack.integrity)
  const paths = new Set(pack.files.map(f => f.path))
  for (const file of ['bin/ccg.mjs', 'dist/cli.mjs', 'templates/skills/package.json', 'templates/hooks/package.json', 'templates/hooks/task-utils.js', 'templates/skills/tools/verify-quality/scripts/quality_checker.js', 'README.md', 'README.zh-CN.md', 'templates/skills/tools/verify-security/SKILL.md']) {
    assert.ok(paths.has(file), 'Package missing ' + file)
  }
  for (const file of paths) {
    assert.doesNotMatch(file, /(?:^|\/)(?:override-refusal|refusal_rewriter\.js|hi\.md|domains\/security)(?:\/|$)/)
  }
  if (mode === '--preflight') {
    const metadata = await (await get(registry + name)).json()
    assert.equal(metadata.name, name)
    assert.ok(!Object.hasOwn(metadata.versions, version), name + '@' + version + ' already published')
    console.log('Candidate', pack.filename, pack.files.length, 'files', pack.integrity)
    return
  }

  // A staged upload may be accepted before the public index or attestation is visible.
  for (let attempt = 1; attempt <= 45; attempt++) {
    const metadata = await (await get(registry + name)).json()
    const current = metadata.versions[version]
    if (current && metadata['dist-tags'].latest === version && current.dist?.attestations?.provenance) {
      const url = validateRelease(metadata, pack, process.env.GITHUB_SHA)
      const bytes = await (await get(url)).arrayBuffer()
      validateRelease(metadata, pack, process.env.GITHUB_SHA, hash(new Uint8Array(bytes)))
      console.log('Verified public package', url, process.env.GITHUB_SHA, pack.integrity)
      return
    }
    if (attempt < 45) {
      console.log('Waiting for npm visibility, latest and provenance. Attempt ' + attempt + '/45')
      await delay(20000)
    }
  }
  throw new Error('Registry verification incomplete. Inspect npm scan status, latest and provenance before retrying.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await checkPackage(process.argv[2])
