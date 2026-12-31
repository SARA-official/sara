import { describe, expect, it } from 'vitest'
import { presentDocumentReadLinks, resolveDocumentReadLinks, unissuedDocumentReadHrefs } from './references'

const asset = '7549139b-3e0d-4266-91ba-d63d94e42ba1'
const href = `/dam?asset=${asset}`
function fixture() {
  return { tenantId: 'tenant', userId: 'owner', runtime: { runId: 'run' }, referenceStore: {
    documentReferences: new Map([['datei_4', { ref: 'datei_4', assetRef: `asset:${asset}`,
      assetVersionId: 'version', tenantId: 'tenant', actorId: 'owner', runId: 'run' }]]),
  } } as any
}
describe('server-resolved document reply links', () => {
  it('builds the measured file destination from its handle in prose, lists and tables', () => {
    const markdown = '[PDF](datei_4)\n\n- [PDF](datei_4 "title")\n\n| File |\n| --- |\n| [PDF](datei_4) |'
    const resolved = resolveDocumentReadLinks(fixture(), markdown)
    expect(resolved).toBe(markdown.replaceAll('](datei_4', `](${href}`))
    expect(unissuedDocumentReadHrefs(fixture(), resolved)).toEqual([])
  })
  it('preserves code, quotes, ordinary links and labels including literal handle text', () => {
    const markdown = '`[PDF](datei_4)`\n\n> [PDF](datei_4)\n\n```md\n[PDF](datei_4)\n```\n\n[datei_4](https://example.test)\n\n[datei_4](datei_4)'
    expect(resolveDocumentReadLinks(fixture(), markdown)).toBe(markdown.slice(0, -'[datei_4](datei_4)'.length) + `[datei_4](${href})`)
  })
  it.each(['tenantId', 'userId', 'runId'])('never resolves a handle from another %s', key => {
    const input = fixture()
    if (key === 'runId') input.runtime.runId = 'foreign'
    else input[key] = 'foreign'
    const result = resolveDocumentReadLinks(input, '[PDF](datei_4)')
    expect(result).toBe('[PDF](datei_4)')
    expect(unissuedDocumentReadHrefs(input, result)).toEqual(['datei_4'])
  })
  it('leaves unknown handles and mistyped UUID links for the presentation boundary', () => {
    expect(unissuedDocumentReadHrefs(fixture(), resolveDocumentReadLinks(fixture(), '[PDF](datei_99)'))).toEqual(['datei_99'])
    expect(unissuedDocumentReadHrefs(fixture(), '[PDF](datei_invalid)')).toEqual(['datei_invalid'])
    const wrong = href.replace('3e0d', '3e1d')
    expect(resolveDocumentReadLinks(fixture(), `[PDF](${wrong})`)).toBe(`[PDF](${wrong})`)
    expect(unissuedDocumentReadHrefs(fixture(), `[PDF](${wrong})`)).toEqual([wrong])
  })
  it('keeps link labels and issued links while turning unissued destinations into text', () => {
    const wrong = href.replace('3e0d', '3e1d')
    const result = presentDocumentReadLinks(fixture(), `[Issued](datei_4) · [Unissued](datei_99) · ${wrong}`)
    expect(result).toEqual({ text: `[Issued](${href}) · Unissued · \`${wrong}\``, source_omissions: [
      { family: 'ordinal', reason: 'link_not_issued', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) },
      { family: 'url', reason: 'link_not_issued', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) },
    ] })
    expect(unissuedDocumentReadHrefs(fixture(), result.text)).toEqual([])
  })

})
