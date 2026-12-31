import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const webRoot = existsSync(resolve(process.cwd(), 'src/design-system/icons'))
  ? process.cwd()
  : resolve(process.cwd(), 'apps/web')
const iconsDirectory = resolve(webRoot, 'src/design-system/icons')
const registryFiles = ['entities', 'actions', 'status', 'navigation', 'fields', 'editor'].map((namespace) =>
  resolve(iconsDirectory, `icon-registry.${namespace}.ts`)
)
const implementationFiles = readdirSync(iconsDirectory, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/u.test(entry.name))
  .map((entry) => resolve(iconsDirectory, entry.name))

describe('icon registry structure', () => {
  it('limits vendor imports to six static named registries', () => {
    const lucideImporters: string[] = []

    for (const file of implementationFiles) {
      const source = readFileSync(file, 'utf8')

      expect(source).not.toMatch(/import\s+\*\s+as/u)
      expect(source).not.toMatch(/\bimport\s*\(/u)
      expect(source).not.toMatch(/React\.lazy/u)
      expect(source).not.toMatch(/@phosphor-icons\/react/u)
      if (source.includes("from 'lucide-react'")) lucideImporters.push(basename(file))
    }

    expect(lucideImporters.sort()).toEqual(registryFiles.map((file) => basename(file)).sort())
    for (const file of registryFiles) {
      const source = readFileSync(file, 'utf8')
      expect(source).toMatch(/import\s*\{[\s\S]*?\}\s*from 'lucide-react'/u)
    }
  })

  // 0 since 2026-10-02: the last twelve CircleDot residues (edit, save, refresh, download,
  // reject, retry, initiative, workflow, automation, proposal, danger, completed) got real glyphs.
  // Before: `navigation.menu` left the ledger when the mobile tab bar gained its Menu tab, and
  // `action.filter`, `action.sort` and `action.delete` left it when the Contacts list gave them
  // their real glyphs (SearchCheck, ChevronsUpDown, Trash2).
  it('records no icon-residue placeholders', () => {
    const residueCount = registryFiles.reduce((count, file) => {
      const source = readFileSync(file, 'utf8')
      return count + (source.match(/PLACEHOLDER — ICON-RESIDUE/gu)?.length ?? 0)
    }, 0)

    expect(residueCount).toBe(0)
  })

  it('keeps the approved Knowledge semantic mapped statically to Brain', () => {
    const source = readFileSync(resolve(iconsDirectory, 'icon-registry.navigation.ts'), 'utf8')

    expect(source).toMatch(/\bBrain\b/u)
    expect(source).toContain("'navigation.knowledge': Brain")
  })

  it('keeps the approved shell action semantics mapped to exact static Lucide imports', () => {
    const source = readFileSync(resolve(iconsDirectory, 'icon-registry.actions.ts'), 'utf8')

    expect(source).toMatch(/\bPanelRightClose\b/u)
    expect(source).toMatch(/\bChevronsUpDown\b/u)
    expect(source).toMatch(/\bHand\b/u)
    expect(source).toContain("'action.toggleSidebar': PanelRightClose")
    expect(source).toContain("'action.switchWorkspace': ChevronsUpDown")
    expect(source).toContain("'action.toggleQuiet': Hand")
  })

  it('keeps the approved chat pane semantics mapped to exact static Lucide imports', () => {
    const source = readFileSync(resolve(iconsDirectory, 'icon-registry.actions.ts'), 'utf8')

    expect(source).toMatch(/\bEye\b/u)
    expect(source).toMatch(/\bEyeOff\b/u)
    expect(source).toMatch(/\bGitBranch\b/u)
    expect(source).toContain("'action.showContext': Eye")
    expect(source).toContain("'action.hideContext': EyeOff")
    expect(source).toContain("'action.branch': GitBranch")
  })
})
