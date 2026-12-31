import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

function readRoute(name: string): string {
  return fs.readFileSync(path.join(__dirname, name), 'utf8')
}

describe('REL-M05 bounded operator list contracts', () => {
  it('preserves the uConnector record query pagination envelope on GET', () => {
    const source = readRoute('uconnector.ts')
    expect(source).toMatch(
      /connections\/:id\/resources\/:resourceKey\/records[\s\S]*?reply\.send\([\s\S]*?universalConnectorService\.queryRecords/
    )
    expect(source).not.toMatch(
      /connections\/:id\/resources\/:resourceKey\/records[\s\S]*?queryRecords[\s\S]{0,120}?\.records/
    )
  })

  it('reports whether either capped settings-log list has more rows', () => {
    const source = readRoute('settings-logs.ts')
    expect(source).toContain('.limit(automationLimit + 1)')
    expect(source).toContain('.limit(proposalLimit + 1)')
    expect(source).toContain('automationHasMore')
    expect(source).toContain('proposalHasMore')
    expect(source).toContain('page_info:')
  })
})
