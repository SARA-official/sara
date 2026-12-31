import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

describe('EmailGatePage configuration ownership', () => {
  it('links to canonical settings owners and does not keep A, B, or D mutation clients', async () => {
    const source = await readFile(
      path.resolve(process.cwd(), 'src/components/settings/EmailGatePage.tsx'),
      'utf8'
    )

    expect(source).toContain('href="/settings/inbound-email/rules"')
    expect(source).toContain('href="/settings/inbound-email/expert"')
    expect(source).not.toContain('updateEmailGateLaneASettings')
    expect(source).not.toContain('updateEmailGateLaneBSettings')
    expect(source).not.toContain('updateEmailGateLaneDSettings')
    expect(source).toContain('previewEmailGateLaneA')
    expect(source).toContain('replayEmailGateLaneB')
    expect(source).toContain('getEmailGateLaneDMetricDrilldown')
    expect(source).toContain('publishEmailGateLaneCModel')
    expect(source).toContain('const EMPTY_RUN_STATUS')
  })

  it('uses the runtime queue name when gate queue metrics are unavailable', async () => {
    const source = await readFile(
      path.resolve(process.cwd(), 'src/components/settings/EmailGatePage.tsx'),
      'utf8'
    )

    expect(source).toContain('runtime?.queue_name')
    expect(source).toContain('laneDRuntime?.queue_name')
    expect(source).not.toContain("'queue.heartbeat.gate'")
  })
})
