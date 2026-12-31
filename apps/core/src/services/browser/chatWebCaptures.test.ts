import { describe, expect, it } from 'vitest'

import { descriptionMap, metadataMap } from '../../ai-employees/canonical/tools/metadata'
import type { BrowseSuccess } from './BrowserRunnerContract'
import { readBrowserSettings } from './BrowserSettings'
import { extractChatWebCaptures, WEB_BROWSE_CHAT_DISPLAY_NOTICE } from './chatWebCaptures'
import { WebBrowseService } from './WebBrowseService'

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const assetId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
const versionId = (n: number) => `11111111-1111-4111-8111-11111111111${n}`

const page = (overrides: Partial<BrowseSuccess> = {}): BrowseSuccess => ({
  status: 'ok',
  protocol_version: 1,
  operation: 'screenshot',
  requested_url: 'https://example.org/start',
  final_url: 'https://example.org/article',
  redirect_chain: ['https://example.org/start'],
  http_status: 200,
  content_type: 'text/html',
  title: 'Example article',
  text: 'Body text.',
  text_length_chars: 10,
  text_truncated: false,
  accessibility_snapshot: null,
  links: [],
  screenshot_png_base64: PNG.toString('base64'),
  pdf_base64: null,
  fetched_at: '2026-10-05T10:00:00.000Z',
  blocked_requests: [],
  warnings: [],
  chromium_sandbox: false,
  browser_version: '140.0',
  ...overrides,
})

/** The real tool result, produced by the real service against a fake runner and asset store. */
async function browseResult(response: BrowseSuccess, input: Record<string, unknown> = {}) {
  let created = 0
  const write = async (asset: { filename: string; bytes: Buffer }) => {
    created += 1
    return {
      asset_id: assetId(created),
      asset_version_id: versionId(created),
      version_number: 1,
      filename: asset.filename,
      checksum: 'sha',
      size_bytes: asset.bytes.byteLength,
      dedup_reused: false,
    }
  }
  const service = new WebBrowseService({
    runner: { browse: async () => response },
    assets: {
      createGeneratedArtifactOutputFromBuffer: write,
      createGeneratedAssetFromBuffer: write,
    },
    settings: () => readBrowserSettings({}),
  })
  return service.browse(
    { url: 'https://example.org/start', operation: response.operation, ...input },
    { tenantId: 'tenant-1', userId: 'user-1', agentId: 'agent-1' }
  )
}

describe('chat web captures (web_browse display contract)', () => {
  it('projects the screenshot of a stored tool result and leaves the capture JSON out', async () => {
    const stored = JSON.stringify(await browseResult(page()), null, 2)

    expect(extractChatWebCaptures(stored)).toEqual([
      {
        kind: 'screenshot',
        asset_id: assetId(1),
        asset_version_id: versionId(1),
        mime: 'image/png',
        size_bytes: PNG.byteLength,
        title: 'Example article',
        requested_url: 'https://example.org/start',
        final_url: 'https://example.org/article',
        fetched_at: '2026-10-05T10:00:00.000Z',
      },
    ])
  })

  it('projects a PDF capture as its own card', async () => {
    const result = await browseResult(
      page({ operation: 'pdf', screenshot_png_base64: null, pdf_base64: PNG.toString('base64') })
    )
    expect(extractChatWebCaptures(result)).toEqual([
      expect.objectContaining({ kind: 'pdf', mime: 'application/pdf', asset_id: assetId(1) }),
    ])
  })

  it('still finds the capture when the step budget kept only a prefix of the result', async () => {
    const long = 'x'.repeat(40_000)
    const stored = JSON.stringify(
      await browseResult(page({ text: long, text_length_chars: long.length }), {
        max_chars: 40_000,
      }),
      null,
      2
    )
    // The envelope `enforceCanonicalAgentToolResultBudget` leaves behind: the original survives
    // only as `truncation.preview`, a prefix of the stored JSON.
    const truncated = JSON.stringify({
      schema: 'canonical_agent_partial_tool_result.v1',
      status: 'partial',
      partial: true,
      tool: 'web_browse',
      truncation: {
        reason: 'max_result_bytes_exceeded',
        preview: stored.slice(0, 4_000),
        preview_is_prefix: true,
      },
    })

    expect(extractChatWebCaptures(truncated)).toEqual([
      expect.objectContaining({
        kind: 'screenshot',
        asset_id: assetId(1),
        final_url: 'https://example.org/article',
        fetched_at: '2026-10-05T10:00:00.000Z',
      }),
    ])
  })

  it('yields nothing for failed calls, text-only reads and malformed refs', async () => {
    expect(
      extractChatWebCaptures(JSON.stringify({ status: 'error', code: 'URL_BLOCKED' }))
    ).toEqual([])
    expect(
      extractChatWebCaptures(
        await browseResult(page({ operation: 'extract', screenshot_png_base64: null }))
      )
    ).toEqual([])
    expect(
      extractChatWebCaptures({
        status: 'ok',
        final_url: 'javascript:alert(1)',
        assets: [
          { kind: 'screenshot', asset_id: '../../etc/passwd' },
          { kind: 'screenshot', asset_id: assetId(1) },
          { kind: 'screenshot', asset_id: assetId(1) },
        ],
      })
    ).toEqual([expect.objectContaining({ asset_id: assetId(1), final_url: null })])
    expect(extractChatWebCaptures('not json')).toEqual([])
    expect(extractChatWebCaptures(null)).toEqual([])
  })

  it('tells the model that the chat shows the capture', () => {
    expect(WEB_BROWSE_CHAT_DISPLAY_NOTICE).toContain('preview cards directly below your reply')
    expect(WEB_BROWSE_CHAT_DISPLAY_NOTICE).toContain('Never say that you cannot display')
    expect(descriptionMap.web_browse).toContain('preview cards below your reply')
    expect(metadataMap.web_browse.max_result_bytes).toBeGreaterThan(0)
  })
})
