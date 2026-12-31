import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(path.resolve(process.cwd(), 'src/routes/hats.ts'), 'utf8')
const listHandler = source.slice(
  source.indexOf('// List all hats for a tenant'),
  source.indexOf("fastify.post(\n    '/suggestions/analyze'")
)

describe('GET /hats mandate summary ownership', () => {
  it('uses one canonical set-wise read and preserves the HatService list order', () => {
    expect(listHandler).toContain('hatContextHubService.getMandateProfileSummaries(')
    expect(listHandler).toContain('normalized.map((hat) => hat.id)')
    expect(listHandler).toContain('return normalized.map((hat) => {')
    expect(listHandler).not.toContain('hatContextHubService.getMandateProfile(')

    const listRead = listHandler.indexOf('await hatService.list(tenantId)')
    const summaryRead = listHandler.indexOf(
      'await hatContextHubService.getMandateProfileSummaries('
    )
    const orderedProjection = listHandler.indexOf('return normalized.map((hat) => {')
    expect(listRead).toBeGreaterThan(-1)
    expect(listRead).toBeLessThan(summaryRead)
    expect(summaryRead).toBeLessThan(orderedProjection)
  })
})
