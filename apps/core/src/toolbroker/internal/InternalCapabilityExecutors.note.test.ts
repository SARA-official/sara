import { describe, expect, it, vi } from 'vitest'

import type { ToolBrokerIntent } from '../types'
import {
  defaultToolBrokerInternalCapabilityExecutors,
  SaraNoteRetrievalInternalExecutor,
  SARA_NOTE_RETRIEVAL_CAPABILITY_ID,
  type ToolBrokerInternalNoteGateway,
} from './InternalCapabilityExecutors'

const NOTE_ID = '11111111-1111-4111-8111-111111111111'

function noteIntent(overrides: Partial<ToolBrokerIntent> = {}): ToolBrokerIntent {
  return {
    operation: 'read',
    capability_id: SARA_NOTE_RETRIEVAL_CAPABILITY_ID,
    entity: 'note',
    mode: 'search',
    count: 2,
    coverage_goal: 'bounded',
    result_level: 'preview',
    ...overrides,
  }
}

describe('SaraNoteRetrievalInternalExecutor', () => {
  it('uses NoteService as the tenant-scoped Workspace search owner and reports every remaining page', async () => {
    const listPage = vi.fn(async () => ({
      items: [
        {
          id: NOTE_ID,
          title: 'Workspace plan',
          status: 'active',
          pinned: false,
          owner_id: '22222222-2222-4222-8222-222222222222',
          note_folder_id: null,
          preview_text: 'The bounded preview',
          word_count: 3,
          link_count: 0,
          version_count: 1,
          created_at: new Date('2026-08-23T10:00:00.000Z'),
          updated_at: new Date('2026-08-23T11:00:00.000Z'),
        },
      ],
      page_info: {
        page: 2,
        page_size: 2,
        total: 5,
        total_pages: 3,
        has_next_page: true,
        has_previous_page: true,
      },
    }))
    const gateway: ToolBrokerInternalNoteGateway = {
      listPage,
      getContentPage: vi.fn(),
    }
    const executor = new SaraNoteRetrievalInternalExecutor(gateway)
    const intent = executor.validateIntent(
      noteIntent({ query: 'plan', filters: { page: 2 }, provider: 'pipedrive' })
    )

    const result = await executor.execute({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent,
      traceId: 'trace-1',
      signal: new AbortController().signal,
    })

    expect(intent.provider).toBe('sara')
    expect(listPage).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        page: 2,
        pageSize: 2,
        search: 'plan',
        sortBy: 'updated_at',
        sortOrder: 'desc',
      })
    )
    expect(result).toMatchObject({
      status: 'partial',
      returned_count: 1,
      examined_count: 5,
      omitted_count: 4,
      has_more: true,
      complete_for_request: false,
      negative_claims_allowed: false,
      page_info: { page: 2, total: 5, total_pages: 3, has_next_page: true },
      records: [{ ref: `note:${NOTE_ID}`, preview_text: 'The bounded preview' }],
    })
  })

  it.each(['', '   ', '*'])(
    'treats the model list sentinel %j as an unfiltered search',
    (query) => {
      const executor = new SaraNoteRetrievalInternalExecutor({
        listPage: vi.fn(),
        getContentPage: vi.fn(),
      })

      expect(executor.validateIntent(noteIntent({ query })).query).toBeUndefined()
    }
  )

  it('reads exact note content in bounded pages without using a connector', async () => {
    const getContentPage = vi.fn(async () => ({
      note: {
        id: NOTE_ID,
        title: 'Long note',
        status: 'active' as const,
        pinned: true,
        owner_id: '22222222-2222-4222-8222-222222222222',
        note_folder_id: null,
        current_asset_version_id: '33333333-3333-4333-8333-333333333333',
        created_at: new Date('2026-08-23T10:00:00.000Z'),
        updated_at: new Date('2026-08-23T11:00:00.000Z'),
      },
      markdown: 'second page',
      page_info: {
        page: 2,
        page_size: 12_000,
        total: 25_000,
        total_pages: 3,
        has_next_page: true,
        has_previous_page: true,
      },
    }))
    const executor = new SaraNoteRetrievalInternalExecutor({
      listPage: vi.fn(),
      getContentPage,
    })
    const intent = executor.validateIntent(
      noteIntent({
        mode: 'read',
        count: 1,
        record_ref: `note:${NOTE_ID}`,
        filters: { page: 2 },
      })
    )

    const result = await executor.execute({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent,
      traceId: 'trace-2',
      signal: new AbortController().signal,
    })

    expect(getContentPage).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      noteId: NOTE_ID,
      page: 2,
      pageSize: 12_000,
    })
    expect(result).toMatchObject({
      status: 'partial',
      has_more: true,
      negative_claims_allowed: false,
      page_info: { page: 2, total: 3, total_pages: 3 },
      records: [{ ref: `note:${NOTE_ID}`, markdown: 'second page', content_page: 2 }],
    })
  })

  it('is registered on the canonical internal Tool Broker executor surface', () => {
    expect(
      defaultToolBrokerInternalCapabilityExecutors({}).some(
        (executor) => executor.capability_id === SARA_NOTE_RETRIEVAL_CAPABILITY_ID
      )
    ).toBe(true)
  })
})
