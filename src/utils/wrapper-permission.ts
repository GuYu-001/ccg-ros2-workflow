import fs from 'node:fs/promises'
import { join, resolve } from 'pathe'
import { quoteCommandPath } from './installer-template'
import { atomicJson, sameInstallRoot, statMaybe } from './skill-manager-files'

const oldRules = new Set(['Bash(*codeagent-wrapper*)', 'Bash(~/.claude/bin/codeagent-wrapper*)', 'Bash(codeagent-wrapper*)'])
export const legacyPermissionWarning = 'Legacy wrapper permission found in settings.json. Review permissions.allow. Use --remove-legacy-wrapper-permissions only if you want to remove all historical CCG patterns.'

export function hasLegacyWrapperPermission(allow: unknown): boolean {
  return Array.isArray(allow) && allow.some(rule => oldRules.has(rule))
}

export interface WrapperPermissionOptions {
  allowWrapper?: boolean
  removeLegacyWrapperPermissions?: boolean
}

/** A permission is ours only when this installation actually added it.
 * Old wildcard permissions predate ownership records, so removal is opt-in. */
export async function syncWrapperPermission(root: string, options: WrapperPermissionOptions & { uninstall?: boolean }): Promise<string[]> {
  const file = join(root, 'settings.json')
  const state = join(root, '.ccg', 'wrapper-permission.json')
  const stat = await statMaybe(file)
  if (!stat) return []
  const configDir = await statMaybe(join(root, '.ccg'))
  if (!stat.isFile() || (configDir && !configDir.isDirectory()))
    throw new Error('Refusing linked or invalid wrapper settings')
  const before = await fs.readFile(file, 'utf8')
  const settings = JSON.parse(before)
  const permissions = settings?.permissions
  const createdAllow = permissions?.allow === undefined
  const allow = permissions?.allow ?? []
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)
    || (permissions !== undefined && (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)))
    || !Array.isArray(allow) || permissions?.allow === null)
    throw new Error('Invalid permissions.allow in settings.json. Existing settings preserved.')

  const marker = await statMaybe(state)
  if (marker && !marker.isFile()) throw new Error('Invalid wrapper permission ownership record')
  const record = marker && JSON.parse(await fs.readFile(state, 'utf8'))
  const recognized = record?.version === 1 && await sameInstallRoot(root, record.installDir)
  const installDir = recognized ? record.installDir : resolve(root)
  const binary = resolve(installDir, 'bin', process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper')
  const rule = 'Bash(' + quoteCommandPath(binary) + ' *)'
  const owned = recognized && record.rule === rule
  const matches = allow.filter((item: unknown) => item === rule).length
  const notes: string[] = []
  let changed = false

  if (hasLegacyWrapperPermission(allow)) {
    if (options.removeLegacyWrapperPermissions) {
      permissions.allow = allow.filter((item: string) => !oldRules.has(item))
      changed = true
    }
    else notes.push(legacyPermissionWarning)
  }

  if (owned && options.uninstall && matches === 1) {
    permissions.allow = permissions.allow.filter((item: unknown) => item !== rule)
    if (!permissions.allow.length && record.createdAllow) delete permissions.allow
    if (!Object.keys(permissions).length && record.createdPermissions) delete settings.permissions
    changed = true
  }
  if (owned && matches > 1) notes.push('Duplicate wrapper permissions preserved. Review permissions.allow.')
  const grant = !options.uninstall && options.allowWrapper === true && matches === 0
  if (grant) {
    if (/[\r\n*?()]/.test(binary)) throw new Error('Cannot safely scope a wrapper permission to this path.')
    if (marker && !owned) throw new Error('Unrecognized wrapper permission record preserved')
    settings.permissions ??= {}
    settings.permissions.allow ??= []
    settings.permissions.allow.push(rule)
    changed = true
  }
  if (changed) {
    if (await fs.readFile(file, 'utf8') !== before) throw new Error('Concurrent change to settings.json preserved')
    await atomicJson(file, settings)
  }
  if (grant) {
    try {
      await atomicJson(state, { version: 1, installDir, rule, createdPermissions: !permissions, createdAllow })
    }
    catch (error) {
      // Do not leave an untracked automatic approval behind on a failed install.
      if (await fs.readFile(file, 'utf8') === JSON.stringify(settings, null, 2) + '\n')
        await atomicJson(file, JSON.parse(before))
      throw error
    }
  }
  else if (owned && (options.uninstall || matches !== 1)) await fs.unlink(state)
  return notes
}
