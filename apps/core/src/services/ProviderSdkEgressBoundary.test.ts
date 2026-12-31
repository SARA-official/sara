import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

function productionTypescriptFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name)
    if (statSync(path).isDirectory()) return productionTypescriptFiles(path)
    if (!path.endsWith('.ts') || path.endsWith('.test.ts') || path.endsWith('.spec.ts')) return []
    return [path]
  })
}

describe('provider SDK egress boundary', () => {
  it('requires every direct provider SDK client to use accounted or explicitly denied transport', () => {
    const sourceRoot = join(__dirname, '..')
    const violations = productionTypescriptFiles(sourceRoot).flatMap((path) => {
      const source = readFileSync(path, 'utf8')
      if (!/new\s+(?:OpenAI|Anthropic)\s*\(/.test(source)) return []
      if (source.includes('denyLegacyAgentProviderFetch')) {
        return []
      }
      if (
        source.includes('createProtectedProviderFetch') &&
        source.includes('unwrapAIBudgetExceededError')
      ) {
        return []
      }
      return [relative(sourceRoot, path)]
    })

    expect(violations).toEqual([])
  })
})
