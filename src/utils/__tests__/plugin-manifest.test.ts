import { execSync } from 'node:child_process'
import fs from 'fs-extra'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { collectInvocableSkills, collectSkills } from '../skill-registry'
import { getCoreCommandIds } from '../installer-data'

const ROOT = join(__dirname, '../../..')
const SKILLS_DIR = join(ROOT, 'templates/skills')
const pkg = fs.readJsonSync(join(ROOT, 'package.json'))
const marketplace = fs.readJsonSync(join(ROOT, '.claude-plugin/marketplace.json'))
const entry = marketplace.plugins[0]

/** Every SKILL.md under `dir`, as paths relative to `dir`. */
function findSkillFiles(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const ent of fs.readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name
    if (ent.isDirectory())
      out.push(...findSkillFiles(dir, r))
    else if (ent.name === 'SKILL.md')
      out.push(r)
  }
  return out
}

/**
 * The marketplace lets Claude Code install CCG's skills natively via
 * `claude plugin marketplace add GuYu-001/ccg-ros2-workflow` + `claude plugin install ccg@ccg`.
 * It lives outside the npm tarball and outside the installer, so nothing else
 * catches a stale version or a broken layout — these assertions do.
 *
 * Layout (v3.8.0): the plugin root is `templates/skills`, NOT the repo root.
 * The repo root holds `bin/ccg.mjs` (npm CLI entry) and `CLAUDE.md`; as a plugin
 * root, `claude plugin validate --strict` fails on both (bin/ is refused by
 * claude.ai, root CLAUDE.md is never loaded). There is no plugin.json: the
 * marketplace entry is the manifest, so nothing plugin-specific lands inside
 * templates/ (which the npx installer copies to ~/.claude/skills/ccg).
 */
describe('plugin manifests — native marketplace install', () => {
  const PLUGIN_ROOT = join(ROOT, entry.source)

  it('marketplace declares exactly the ccg plugin, sourced from templates/skills', () => {
    expect(marketplace.name).toBe('ccg')
    expect(marketplace.plugins).toHaveLength(1)
    expect(entry.name).toBe('ccg')
    expect(entry.source).toBe('./templates/skills')
    expect(fs.statSync(PLUGIN_ROOT).isDirectory()).toBe(true)
  })

  it('no plugin.json anywhere: the marketplace entry is the manifest', () => {
    // A plugin.json in the plugin root would make the entry's `skills` list an
    // append to it (strict) or a conflict (strict:false). One manifest only.
    expect(fs.existsSync(join(ROOT, '.claude-plugin/plugin.json'))).toBe(false)
    expect(fs.existsSync(join(PLUGIN_ROOT, '.claude-plugin'))).toBe(false)
  })

  it('plugin root has nothing `plugin validate --strict` rejects, and no auto-loaded components', () => {
    // bin/: claude.ai refuses the plugin (CC >= 2.1.336 warns). CLAUDE.md: warned,
    // never loaded. commands/agents/hooks/.mcp.json would be auto-scanned.
    for (const name of ['bin', 'CLAUDE.md', 'commands', 'agents', 'hooks', 'skills', '.mcp.json', '.lsp.json'])
      expect(fs.existsSync(join(PLUGIN_ROOT, name)), `${entry.source}/${name}`).toBe(false)
  })

  it('declares only skills — never templates/commands (unresolved {{...}} placeholders)', () => {
    for (const key of ['commands', 'agents', 'hooks', 'mcpServers', 'lspServers', 'outputStyles'])
      expect(entry[key], key).toBeUndefined()
    // the plugin root can't reach templates/commands: paths must stay inside it
    for (const p of entry.skills as string[]) {
      expect(p.startsWith('./'), p).toBe(true)
      expect(p.includes('..'), p).toBe(false)
      expect(fs.statSync(join(PLUGIN_ROOT, p)).isDirectory(), p).toBe(true)
    }
  })

  it('every SKILL.md under the plugin root is reachable through `skills`', () => {
    // CC scan rule: a listed dir holding SKILL.md is ONE skill; otherwise each
    // <child>/SKILL.md is a skill. Not recursive. Pre-3.8 pointed at
    // templates/skills itself, whose own SKILL.md made the whole tree load as
    // the single skill `ccg-skills`. Adding a skill folder means listing it here.
    const exposed = new Set<string>()
    for (const p of entry.skills as string[]) {
      const dir = join(PLUGIN_ROOT, p)
      const rel = p === './' || p === '.' ? '' : `${p.replace(/^\.\//, '').replace(/\/$/, '')}/`
      if (fs.existsSync(join(dir, 'SKILL.md'))) {
        exposed.add(`${rel}SKILL.md`)
        continue
      }
      for (const child of fs.readdirSync(dir)) {
        if (fs.existsSync(join(dir, child, 'SKILL.md')))
          exposed.add(`${rel}${child}/SKILL.md`)
      }
    }
    const missing = findSkillFiles(PLUGIN_ROOT).filter(f => !exposed.has(f))
    expect(missing).toEqual([])
    for (const domain of ['perception', 'control', 'navigation', 'manipulation', 'hardware', 'upper-app'])
      expect(exposed.has(`domains/ros2-${domain}/SKILL.md`)).toBe(true)
    expect(exposed.has('tools/verify-security/SKILL.md')).toBe(true)
  })

  // `plugin validate` skips a source that "is or traverses a symlink"; keep the
  // tree plain files so the git-clone + cache copy is exactly what's in git.
  it('plugin root has no symlinks', () => {
    const links: string[] = []
    const walk = (rel: string): void => {
      for (const ent of fs.readdirSync(join(PLUGIN_ROOT, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${ent.name}` : ent.name
        if (ent.isSymbolicLink())
          links.push(r)
        else if (ent.isDirectory())
          walk(r)
      }
    }
    walk('')
    expect(links).toEqual([])
  })

  it('publishes fork support links and plugin ownership', () => {
    expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/GuYu-001/ccg-ros2-workflow.git' })
    expect(pkg.homepage).toBe('https://github.com/GuYu-001/ccg-ros2-workflow#readme')
    expect(pkg.bugs.url).toBe('https://github.com/GuYu-001/ccg-ros2-workflow/issues')
    expect(entry.author).toEqual({ name: 'GuYu-001', url: 'https://github.com/GuYu-001' })
    expect(marketplace.owner).toEqual({ name: 'GuYu-001', url: 'https://github.com/GuYu-001' })
  })

  it('manifest versions track package.json (bump both together)', () => {
    expect(marketplace.metadata.version).toBe(pkg.version)
    expect(entry.version).toBe(pkg.version)
  })
})

describe('npm tarball does not ship red-team notes', () => {
  it('files whitelist never includes domains/security (npm scanner hold)', () => {
    // 3.6.5 / 3.6.6 PUT succeeded then never became GET-able. The installer
    // excludes this directory during copy. Shipping it in the tarball is the
    // remaining dual-use surface. Keep the files in git, not in npm.
    // `.npmignore` does NOT override a directory already listed in `files`.
    const files: string[] = pkg.files
    expect(files.some(f => f === 'templates/skills/' || f.endsWith('domains/security') || f.includes('domains/security/'))).toBe(false)
    expect(files).toContain('templates/skills/domains/ai/')
    // A stale local tool directory must not silently re-enter a release.
    expect(files).not.toContain('templates/skills/tools/')
    for (const tool of ['lib', 'gen-docs', 'verify-change', 'verify-module', 'verify-quality', 'verify-security'])
      expect(files).toContain('templates/skills/tools/' + tool + '/')
  })

  it('npm pack includes routed builders and ROS2 skills without excluded notes', { timeout: 60_000 }, () => {
    const out = execSync('npm pack --dry-run --json --ignore-scripts', {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const packed: string[] = JSON.parse(out)[0].files.map((f: { path: string }) => f.path)
    expect(packed.filter(p => /override-refusal|refusal_rewriter|\/hi\.md$/.test(p))).toEqual([])
    expect(fs.existsSync(join(SKILLS_DIR, 'tools/override-refusal'))).toBe(false)
    for (const scope of ['hooks', 'skills']) {
      const boundary = `templates/${scope}/package.json`
      expect(packed).toContain(boundary)
      expect(fs.readJsonSync(join(ROOT, boundary)).type).toBe('commonjs')
    }
    const docs = packed.filter(p => p.startsWith('templates/skills/domains/') && p.endsWith('.md'))
    expect(docs).toHaveLength(43)
    expect(new Set(docs.map(path => path.split('/')[3])).size).toBe(14)
    expect(getCoreCommandIds()).toHaveLength(12)
    expect(collectInvocableSkills(SKILLS_DIR).map(s => s.name).sort()).toEqual([
      'gen-docs', 'scrapling', 'verify-change', 'verify-module', 'verify-quality', 'verify-security',
    ])
    for (const name of ['README.md', 'README.zh-CN.md']) {
      const readme = fs.readFileSync(join(ROOT, name), 'utf8')
      expect(readme).toContain('v' + pkg.version + ' |')
      expect(readme).toContain(String(docs.length))
      expect(readme).toContain('--allow-wrapper')
      expect(readme).toContain('--remove-legacy-wrapper-permissions')
      expect(readme).toContain('1–10000')
      for (const [, path] of readme.matchAll(/(?:src="|\]\()([^\s")]+)/g)) {
        if (path.startsWith('https://') || path.startsWith('#')) continue
        expect(packed).toContain(path.replace(/^\.\//, ''))
      }
    }
    expect(packed.some(p => p.includes('templates/skills/domains/security'))).toBe(false)
    expect(packed.some(p => p.endsWith('red-team.md') || p.endsWith('pentest.md') || p.endsWith('vuln-research.md'))).toBe(false)
    expect(packed).toContain('templates/skills/domains/ai/SKILL.md')
    expect(packed).toContain('templates/skills/tools/verify-security/SKILL.md')
    for (const name of ['ros2-upper-app', 'ros2-perception', 'ros2-control', 'ros2-navigation', 'ros2-manipulation', 'ros2-hardware']) {
      expect(packed).toContain(`templates/skills/domains/${name}/SKILL.md`)
    }
    for (const backend of ['antigravity', 'claude', 'codex', 'gemini', 'grok', 'kimi', 'opencode']) {
      expect(packed).toContain(`templates/prompts/${backend}/builder.md`)
    }
    expect(packed.filter(p => /^(?:dsh-ccg\/|templates\/skills\/(?:bt-panel\/|seo-page-builder\/|adsense-site-auditor\/|impeccable\/|domains\/(?:seo|frontend-design)\/))/.test(p))).toEqual([])
  })
})

describe('ROS2 plugin skill bundle', () => {
  const skills = collectSkills(SKILLS_DIR)
  const ros2Names = ['ros2-upper-app', 'ros2-perception', 'ros2-control', 'ros2-navigation', 'ros2-manipulation', 'ros2-hardware']

  it('discovers all six ROS2 domains through the published skill directory', () => {
    const ros2 = skills.filter(s => s.name.startsWith('ros2-'))
    expect(ros2.map(s => s.name).sort()).toEqual([...ros2Names].sort())
    for (const skill of ros2) {
      expect(skill.category).toBe('domain')
      expect(skill.userInvocable).toBe(false)
    }
  })

  it('keeps quality gates invocable without exposing knowledge-only ROS2 domains', () => {
    const invocable = skills.filter(s => s.userInvocable).map(s => s.name).sort()
    expect(invocable.length).toBeLessThanOrEqual(12)
    expect(invocable).toEqual(expect.arrayContaining(['verify-security', 'verify-quality', 'verify-change', 'verify-module', 'gen-docs']))
    expect(invocable.filter(name => ros2Names.includes(name))).toEqual([])
  })

  it('does not expose excluded website or design skills', () => {
    const excluded = skills.filter(s => /^(?:impeccable\/|domains\/(?:frontend-design|seo)(?:\/|$)|bt-panel(?:\/|$)|seo-page-builder(?:\/|$)|adsense-site-auditor(?:\/|$))/.test(s.relPath))
    expect(excluded.map(s => s.relPath)).toEqual([])
  })
})
