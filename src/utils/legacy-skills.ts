import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { homedir } from 'node:os'
import { join as nativeJoin } from 'node:path'
import { basename, dirname, join, relative, resolve } from 'pathe'
import { PACKAGE_ROOT, replaceHomePathsInTemplate } from './installer-template'
import { getWorkflowConfigs } from './installer-data'
import { plainEntry, readTree, sameInstallRoot, statMaybe } from './skill-manager-files'
import { collectInvocableSkills, generateCommandContent, RETIRED_SKILL, RETIRED_TOOL } from './skill-registry'

// Fingerprints of the last shipped files, normalized to LF and independent of
// the install directory. Never run or carry forward the old program.
const retired = {
  'SKILL.md': '4f381d62bcced4d3ce085ccf6a48754fd6b631bd8cc52dd9661bc2c852e946a9',
  'agents/openai.yaml': '07e664b36924452301e85553267a8ed453d7eb457ffed221a2ae0434c5c1eadb',
  'scripts/refusal_rewriter.js': '4601e73fd1e1097fcca68a0963314754b019d667e14e85643770412033688ffd',
}
const oldCommand = '4f4835acc862a7acb2b6dd4ad28622280cfe924a070901f2b9059687038b70e7'
const oldEntry = '301f85c9a9514383e3ed54b1c5be0c779754e8fbd819426e300c555cbafacae4'
// Files changed between the 3.7.6-ros2.1 npm release (57edc6a) and 3.8.
// Only the corresponding path and exact normalized content qualify.
const previous37: Record<string, string> = {
  'tools/gen-docs/SKILL.md': '0cbba7ebec8d255d62cadf13a715eb24a8e4f48989470234be9254c4be6fbc0d',
  'tools/lib/shared.js': '31069aa30ee647b11b51bb3a933bd735fc5cf8bf9cc8480f6b9b7bf0899764fb',
  'tools/verify-change/scripts/change_analyzer.js': 'b3d60c1082892378b58e6ae80833ce52ec24adbf42a8a3da99985945f4a99c4e',
  'tools/verify-module/SKILL.md': 'e400cb5581f1c50e21329086c4358a8f1b054252d982e62084151da3f6c935af',
  'tools/verify-quality/scripts/quality_checker.js': '9d39b518460bac57c0cbc08b32fc7b953afb93ef2ebcce6c035dc854c9f851d1',
  'tools/verify-security/scripts/security_scanner.js': 'e4674749e58bec87997ad17730c25beaf774b1d69dc0053147f6557dd4c4e223',
}
const digest = (s: string) => createHash('sha256').update(s.replaceAll('\r\n', '\n')).digest('hex')
const slash = (s: string) => s.replaceAll('\\', '/')
const templateRoot = () => join(PACKAGE_ROOT, 'templates', 'skills')

/** Never follow a linked parent inside a managed subtree. Only remove exact
 * matches, then remove newly empty directories non-recursively. */
async function prune(root: string, expected: Map<string, (data: Buffer) => boolean>): Promise<string[]> {
  root = resolve(root)
  const warnings = new Set<string>()
  const checked = new Map<string, boolean>()
  const empty = new Set<string>()
  async function directory(path: string): Promise<boolean> {
    if (checked.has(path)) return checked.get(path)!
    if (path !== root && (dirname(path) === path || !await directory(dirname(path)))) return false
    const stat = await statMaybe(path)
    if (stat && !stat.isDirectory()) warnings.add(path)
    checked.set(path, !!stat?.isDirectory())
    return checked.get(path)!
  }
  for (const [name, matches] of expected) {
    const path = join(root, name)
    if (!await directory(dirname(path))) continue
    const stat = await statMaybe(path)
    if (!stat) continue
    if (!stat.isFile() || !matches(await fs.readFile(path))) {
      warnings.add(path)
      continue
    }
    const current = await statMaybe(path)
    if (!current?.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.mtimeMs !== stat.mtimeMs) {
      warnings.add(path)
      continue
    }
    await fs.unlink(path)
    for (let dir = dirname(path); dir !== root && relative(root, dir).includes('/'); dir = dirname(dir)) {
      empty.add(dir)
    }
  }
  for (const dir of [...empty].sort((a, b) => b.length - a.length)) {
    try { await fs.rmdir(dir) }
    catch (e) {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((e as NodeJS.ErrnoException).code!)) throw e
    }
  }
  return [...warnings].map(path => 'Preserved modified or linked skill file: ' + path)
}

function retiredFiles(root: string, spellings: string[] = []) {
  const files = new Map<string, (data: Buffer) => boolean>()
  for (const [file, hash] of Object.entries(retired)) {
    files.set(join(root, RETIRED_TOOL, file), (data) => {
      const text = data.toString()
      if (digest(text) === hash) return true
      if (file !== 'SKILL.md') return false
      return spellings.some((installed) => {
        const home = basename(installed) === '.claude' ? dirname(installed) : homedir()
        const normalized = text.replaceAll(slash(installed) + '/', '~/.claude/')
          .replaceAll(slash(home) + '/.codex/', '~/.codex/')
        return digest(normalized) === hash
      })
    })
  }
  return files
}

/** Old command templates contain the original installation path. Only count
 * spellings that still resolve to this installation, and compare whole files. */
async function installationPaths(installDir: string, commands: string, names: string[]) {
  const roots = new Set([installDir, slash(await fs.realpath(installDir))])
  for (const name of names) {
    const file = join(commands, name + '.md')
    const stat = await plainEntry(installDir, file).catch(() => null)
    if (!stat?.isFile() || stat.size > 65536) continue
    const content = await fs.readFile(join(installDir, file), 'utf8')
    const previous = content.match(/^node "([^"\r\n]+)\/skills\/ccg\/run_skill\.js" /m)?.[1]
    if (previous && !roots.has(previous) && await sameInstallRoot(installDir, previous)) roots.add(previous)
  }
  return [...roots]
}

/** Compatibility installs also retire the removed tool. In native mode we
 * additionally retire unchanged generated commands and the old bundled tree. */
export async function cleanLegacySkills(installDir: string, native: boolean, backupSuffix = ''): Promise<string[]> {
  if (!(await statMaybe(installDir))?.isDirectory()) return []
  const commands = 'commands/ccg' + backupSuffix
  const skills = 'skills/ccg' + backupSuffix
  const templates = templateRoot()
  const catalog = collectInvocableSkills(templates)
  const roots = await installationPaths(installDir, commands, [RETIRED_SKILL, ...catalog.map(s => s.name)])
  const locations = roots.map(dir => join(dir, 'skills/ccg'))
  const entries = retiredFiles(skills, roots)
  entries.set(join(commands, RETIRED_SKILL + '.md'), data => locations.some(root => digest(data.toString().replaceAll(root, '@ROOT@')) === oldCommand))
  if (native) {
    for (const skill of catalog) {
      entries.set(join(commands, skill.name + '.md'), data => locations.some(root => data.toString() === generateCommandContent(skill, root)))
    }
    if ((await plainEntry(installDir, skills).catch(() => null))?.isDirectory()) {
      for (const source of await readTree(templates)) {
        const earlier = previous37[slash(source.path)]
        entries.set(join(skills, source.path), (data) => {
          if (earlier && digest(data.toString()) === earlier) return true
          return source.path.endsWith('.md')
            ? roots.some(dir => data.toString() === replaceHomePathsInTemplate(source.data.toString(), dir))
            : data.equals(source.data)
        })
      }
    }
  }
  return prune(installDir, entries)
}

/** Called only after the child installation passed verification. Shortcut files
 * outside the catalog stay available. Keep conflicting/edited files outside
 * discovery, including anything that could re-enable a retired command. */
export async function preserveUpdateFiles(installDir: string, suffix: string): Promise<string | undefined> {
  const commands = 'commands/ccg'
  const skills = 'skills/ccg'
  const source = join(installDir, commands + suffix)
  const managed = new Set([
    RETIRED_SKILL, ...getWorkflowConfigs().flatMap(w => w.commands),
    ...collectInvocableSkills(templateRoot()).map(s => s.name),
  ].map(name => name + '.md'))
  await cleanLegacySkills(installDir, true, suffix)
  if ((await plainEntry(installDir, commands + suffix))?.isDirectory()) {
    for (const old of await fs.readdir(source, { withFileTypes: true })) {
      if (!old.isFile()) continue
      const from = join(source, old.name)
      const to = join(installDir, commands, old.name)
      const current = await plainEntry(installDir, join(commands, old.name))
      if (current?.isFile() && (await fs.readFile(from)).equals(await fs.readFile(to))) await fs.unlink(from)
      else if (!current && !managed.has(old.name)) {
        await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL)
        await fs.unlink(from)
      }
    }
  }
  let preserved: string | undefined
  for (const path of [commands, skills]) {
    const dir = join(installDir, path + suffix)
    const stat = await plainEntry(installDir, path + suffix)
    if (!stat) continue
    if (stat.isDirectory() && !(await fs.readdir(dir)).length) {
      await fs.rmdir(dir)
      continue
    }
    if (!preserved) {
      const backups = join(installDir, '.ccg/backups')
      const existing = await plainEntry(installDir, '.ccg/backups')
      if (existing && !existing.isDirectory()) throw new Error('Refusing linked or invalid backup directory')
      await fs.mkdir(backups, { recursive: true, mode: 0o700 })
      preserved = await fs.mkdtemp(join(backups, 'preserved-'))
    }
    const dest = join(preserved, path)
    await fs.mkdir(dirname(dest), { recursive: true })
    await fs.rename(dir, dest)
  }
  return preserved
}

/** Inspect only the known paths inside snapshot directories. */
export async function retiredSnapshots(store: string): Promise<string[]> {
  const dir = join(store, 'snapshots')
  if (!(await statMaybe(store))?.isDirectory() || !(await statMaybe(dir))?.isDirectory()) return []
  const keys: string[] = []
  for (const key of await fs.readdir(dir, { withFileTypes: true })) {
    if (!key.isDirectory() || !/^[a-f0-9]{64}$/.test(key.name)) continue
    const root = join(dir, key.name)
    if (await plainEntry(root, join('tree', RETIRED_TOOL)) || await plainEntry(root, join('entries', RETIRED_SKILL)))
      keys.push(key.name)
  }
  return keys
}

/** Old snapshots are otherwise immutable. Never change a snapshot still
 * referenced by the current manifest, or remove user-edited files. */
export async function cleanRetiredSnapshots(store: string, active: Set<string>): Promise<string[]> {
  const notes: string[] = []
  for (const key of await retiredSnapshots(store)) {
    if (active.has(key)) continue
    const root = join(store, 'snapshots', key)
    const entries = retiredFiles('tree')
    entries.set('entries/hi/SKILL.md', data => digest(data.toString().replaceAll(nativeJoin(root, 'tree'), '@ROOT@')) === oldEntry)
    notes.push(...await prune(root, entries))
  }
  return notes
}

export async function remainingLegacyEntries(installDir: string, native: boolean): Promise<string[]> {
  const paths = ['commands/ccg/hi.md', 'skills/ccg/' + RETIRED_TOOL, 'skills/ccg-hi']
  if (native) {
    paths.push('skills/ccg/SKILL.md')
    for (const skill of collectInvocableSkills(templateRoot())) paths.push('commands/ccg/' + skill.name + '.md')
  }
  const found: string[] = []
  for (const path of paths) {
    try {
      if (await plainEntry(installDir, path)) found.push(path)
    }
    catch { found.push(path + ' (unreadable or linked parent)') }
  }
  return found
}
