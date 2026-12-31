import { describe, expect, it, vi } from 'vitest'
import type { ObjectWikiPage } from '@sara/contracts'
import { ObjectWikiContactSummaryReader } from '../wiki-reader'

const contactId = '00000000-0000-4000-8000-000000000001'
const otherId = '00000000-0000-4000-8000-000000000002'

function page(subjectId: string): ObjectWikiPage {
  return {
    subject: { object_type: 'contact', object_id: subjectId, object_ref_id: subjectId },
    summary: { statement: 'Summary written about the page subject' },
    generation: { state: 'current', generated_at: '2026-09-19T10:00:00Z' },
    coverage: { complete: true, source_count: 3 },
    limitations: [],
    sections: [],
    projection: { projection_id: 'projection-1', head_version: 4 },
  } as unknown as ObjectWikiPage
}

function reader(result: ObjectWikiPage) {
  return new ObjectWikiContactSummaryReader({ read: vi.fn().mockResolvedValue(result) } as never)
}

const input = { tenantId: 'tenant', principalId: 'user', contactId }

describe('ObjectWikiContactSummaryReader', () => {
  it('passes on the summary of the contact asked for', async () => {
    const result = await reader(page(contactId)).read(input)
    expect(result.quality).toBe('complete')
    expect(result.data?.statement).toBe('Summary written about the page subject')
    expect(result.data?.sourceCount).toBe(3)
  })

  it('asks for the page in the requester language, and for `en` only when nobody says', async () => {
    const read = vi.fn().mockResolvedValue(page(contactId))
    const wiki = new ObjectWikiContactSummaryReader({ read } as never)
    await wiki.read({ ...input, language: 'de' })
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'de' }))
    await wiki.read(input)
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'en' }))
  })

  it('never lets a page about another contact speak for this one (ProjectMem 1213)', async () => {
    const result = await reader(page(otherId)).read(input)
    expect(result.quality).toBe('unknown')
    expect(result.reasonCodes).toEqual(['wiki_subject_mismatch'])
    expect(result.data).toBeNull()
    expect(result.projectionVersion).toBeNull()
  })
})
