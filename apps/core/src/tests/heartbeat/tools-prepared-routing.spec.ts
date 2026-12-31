import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { loadToolDefinitions } from '../../tools/catalog'
import { repositoryPath } from '../repositoryPath'

describe('Prepared data tool routing', () => {
  it('registers prepared workspace tools as read-only', () => {
    const defs = loadToolDefinitions()
    const keys = new Set(defs.map((item) => item.tool_key))

    expect(keys.has('workspace.latest_prepared_brief')).toBe(true)
    expect(keys.has('workspace.latest_prepared_emails')).toBe(true)
    expect(keys.has('workspace.latest_prepared_schedules')).toBe(true)

    const preparedDefs = defs.filter((item) =>
      item.tool_key.startsWith('workspace.latest_prepared')
    )
    expect(preparedDefs.length).toBe(3)
    for (const tool of preparedDefs) {
      expect(tool.risk).toBe('read_only')
      expect(tool.keywords.length).toBeGreaterThan(0)
    }
  })

  it('keeps prepared tools behind rollout flags and canary checks', async () => {
    const source = await readFile(repositoryPath('apps/core/src/tools/catalog.ts'), 'utf8')
    expect(source).toContain('HEARTBEAT_TOOLS_PREPARED_ENABLED')
    expect(source).toContain('isTenantAllowedByCanary')
    expect(source).toContain("status: 'disabled'")
  })
})
