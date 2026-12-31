import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../tests/repositoryPath'

const envSource = readFileSync(repositoryPath('apps/core/src/config/env.ts'), 'utf8')
const examples = [repositoryPath('.env.example'), repositoryPath('apps/core/.env.example')]

function schemaBooleanDefaults(): Map<string, string> {
  const defaults = new Map<string, string>()
  const matcher = /^\s+([A-Z0-9_]+): booleanFromEnv\((true|false)\)/gm
  for (const match of envSource.matchAll(matcher)) {
    defaults.set(match[1], match[2])
  }
  return defaults
}

describe('behavior-gating environment examples', () => {
  it.each(examples)(
    'documents every schema boolean with its exact default and a comment: %s',
    (path) => {
      const lines = readFileSync(path, 'utf8').split('\n')

      for (const [name, defaultValue] of schemaBooleanDefaults()) {
        const matchingLineIndexes = lines.flatMap((line, index) =>
          line === `${name}=${defaultValue}` ? [index] : []
        )

        expect(matchingLineIndexes, `${name} must appear exactly once in ${path}`).toHaveLength(1)
        expect(
          lines[matchingLineIndexes[0] - 1],
          `${name} must have a one-line comment in ${path}`
        ).toMatch(/^# \S/)
      }
    }
  )
})
