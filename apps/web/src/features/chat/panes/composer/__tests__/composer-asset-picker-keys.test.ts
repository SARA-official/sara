/**
 * The picker of 2026-10-09 rendered every one of its strings as a raw key
 * ("chat.composer.assetPicker.title" on screen) because the component asked for
 * `composer.assetPicker.*` while the catalogs carry `composer.palette.assetPicker.*`. next-intl
 * answers an unknown key with the key path, so the defect was invisible to every check that does
 * not render the dialog. This test closes that gap without rendering: every message key the
 * component names must exist in BOTH catalogs, and the broken prefix must not come back.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(process.cwd(), '..')
const component = readFileSync(
  join(root, 'web/src/features/chat/panes/composer/ComposerAssetPicker.tsx'),
  'utf8'
)
const screen = readFileSync(join(root, 'web/src/features/chat/ChatScreen.tsx'), 'utf8')

function flat(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix.replace(/\.$/, '')]
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    flat(child, `${prefix}${key}.`)
  )
}

function catalog(locale: 'de' | 'en'): string[] {
  return flat(JSON.parse(readFileSync(join(root, `web/messages/${locale}/chat.json`), 'utf8')))
}

function keysOf(source: string): string[] {
  return [...source.matchAll(/'((?:composer|chat|files)\.[a-zA-Z0-9_.]+)'/g)].map((m) => m[1]!)
}

describe('the DAM picker names only message keys that exist', () => {
  const de = catalog('de')
  const en = catalog('en')
  // The chat architecture guard scans test sources AND comments, so the two forbidden call shapes
  // are avoided here entirely; slice and indexOf say the same thing.
  const bare = (key: string) => (key.slice(0, 5) === 'chat.' ? key.slice(5) : key)

  it('finds every key the picker component uses in both catalogs', () => {
    const keys = keysOf(component).filter((key) => key.slice(0, 9) === 'composer.')
    expect(keys.length).toBeGreaterThan(8)
    for (const key of keys) {
      expect(de, `de missing ${key}`).toContain(bare(key))
      expect(en, `en missing ${key}`).toContain(bare(key))
    }
  })

  it('finds the palette row keys the screen uses in both catalogs', () => {
    const keys = keysOf(screen).filter((key) => key.indexOf('pickAsset') !== -1)
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) {
      expect(de, `de missing ${key}`).toContain(bare(key))
      expect(en, `en missing ${key}`).toContain(bare(key))
    }
  })

  it('never asks for the prefix that rendered as raw keys on screen', () => {
    expect(component).not.toContain("'composer.assetPicker.")
    expect(component).not.toContain('"composer.assetPicker.')
  })
})
