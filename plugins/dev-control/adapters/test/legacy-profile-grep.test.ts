import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('legacy engine profile grep regression', () => {
  it('keeps every adapter source, fixture, and test free of superseded profile identifiers', () => {
    const adaptersRoot = resolve(__dirname, '..')
    const forbidden = [`${1}.${2}.${3}`, `${2}.${4}.${6}`]
    const occurrences = readdirSync(adaptersRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => resolve(entry.parentPath, entry.name))
      .flatMap((file) => {
        const contents = readFileSync(file, 'utf8')
        return forbidden
          .filter((profile) => contents.includes(profile))
          .map((profile) => `${file.slice(adaptersRoot.length + 1)}: ${profile}`)
      })
    expect(occurrences).toEqual([])
  })
})
