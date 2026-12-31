import { describe, expect, it, vi } from 'vitest'
import {
  MAX_SELECTED_VISUAL_PAGE_NUMBER,
  PreparedSourceChainService,
  deriveMirroredMessageEdges,
  deriveVisualEvidencePage,
  selectedVisualPageJobPayload,
} from './PreparedSourceChainService'

type WhereCall = [column: unknown, operator: unknown, value: unknown]

function whereValue(wheres: WhereCall[], column: string): unknown {
  return wheres.find(([candidate]) => candidate === column)?.[2]
}

function createSelectDb(
  resolve: (table: string, terminal: 'first' | 'many', wheres: WhereCall[]) => unknown
) {
  return {
    selectFrom: vi.fn((table: string) => {
      const wheres: WhereCall[] = []
      const query = {
        innerJoin: () => query,
        select: () => query,
        where: (column: unknown, operator: unknown, value?: unknown) => {
          wheres.push([column, operator, value])
          return query
        },
        orderBy: () => query,
        limit: () => query,
        executeTakeFirst: async () => resolve(table, 'first', wheres),
        execute: async () => resolve(table, 'many', wheres),
      }
      return query
    }),
  }
}

const sourceMessage = {
  id: '11111111-1111-4111-8111-111111111111',
  internet_message_id: '<message@example.test>',
  message_id_header: '<message@example.test>',
  subject_normalized: 'contract',
  from_email_norm: 'sender@example.test',
  to_emails_norm: ['recipient@example.test'],
  cc_emails_norm: [],
  body_hash: 'body-hash',
  direction: 'inbound' as const,
  sent_at: null,
  received_at: new Date('2026-07-09T10:00:00.000Z'),
  ingested_at: new Date('2026-07-09T10:01:00.000Z'),
  updated_at: new Date('2026-07-09T10:01:00.000Z'),
}

describe('PreparedSourceChainService derivation', () => {
  it('reports an unavailable schema as undetermined rather than measured zero', async () => {
    const service = new PreparedSourceChainService({} as never)
    Reflect.set(service, 'isSchemaReady', vi.fn().mockResolvedValue(false))

    await expect(service.getCoverageSnapshot('tenant-1')).resolves.toMatchObject({
      available: false,
      measurement_status: 'undetermined',
      prepared_chain_count: null,
      deterministic_edge_count: null,
      probabilistic_edge_count: null,
      visual_page_available_count: null,
      visual_page_pending_count: null,
    })
  })

  it('marks exact message-id mirrors deterministic', () => {
    const edges = deriveMirroredMessageEdges({
      source: sourceMessage,
      candidates: [
        {
          ...sourceMessage,
          id: '22222222-2222-4222-8222-222222222222',
        },
      ],
    })

    expect(edges).toHaveLength(1)
    expect(edges[0]).toMatchObject({
      edge_type: 'mirrored_message',
      resolution_method: 'exact_internet_message_id',
      confidence_kind: 'deterministic',
      confidence_score: 1,
      status: 'active',
    })
  })

  it('keeps heuristic mirrors probabilistic and forbids attachment attribution', () => {
    const edges = deriveMirroredMessageEdges({
      source: { ...sourceMessage, internet_message_id: null, message_id_header: null },
      candidates: [
        {
          ...sourceMessage,
          id: '33333333-3333-4333-8333-333333333333',
          internet_message_id: null,
          message_id_header: null,
          received_at: new Date('2026-07-09T10:03:00.000Z'),
        },
      ],
    })

    expect(edges).toHaveLength(1)
    expect(edges[0]).toMatchObject({
      edge_type: 'mirrored_message_candidate',
      confidence_kind: 'probabilistic',
      status: 'partial',
    })
    expect(edges[0].coverage).toMatchObject({
      attachment_claim_allowed: false,
      requires_confirmation_before_attachment_attribution: true,
    })
  })

  it('never treats a passthrough derivative as visual proof', () => {
    const page = deriveVisualEvidencePage({
      asset_id: '44444444-4444-4444-8444-444444444444',
      asset_version_id: '55555555-5555-4555-8555-555555555555',
      mime: 'application/pdf',
      source_hash: 'source-hash',
      derivative: {
        id: '66666666-6666-4666-8666-666666666666',
        variant: 'pdf_first_page_preview',
        mime: 'image/webp',
        status: 'ready',
        metadata: { mode: 'passthrough_copy' },
      },
      processing_job: null,
    })

    expect(page).toMatchObject({
      status: 'unavailable',
      reason_code: 'derivative_is_not_a_verified_visual_render',
    })
    expect(page.metadata).toMatchObject({ visual_claim_allowed: false })
  })

  it('distinguishes a queued selected PDF render from available visual evidence', () => {
    const page = deriveVisualEvidencePage({
      asset_id: '44444444-4444-4444-8444-444444444444',
      asset_version_id: '55555555-5555-4555-8555-555555555555',
      mime: 'application/pdf',
      source_hash: 'source-hash',
      derivative: null,
      processing_job: { status: 'pending', attempts: 0, max_attempts: 3 },
    })

    expect(page).toMatchObject({
      status: 'queued',
      reason_code: 'visual_preview_processing_pending',
    })
    expect(page.metadata).toMatchObject({ visual_claim_allowed: false })
  })

  it('stops a no_ai_usage root before traversing any child source', async () => {
    const db = createSelectDb(() => {
      throw new Error('blocked roots must not issue traversal queries')
    })
    const service = new PreparedSourceChainService(db as never)
    Reflect.set(
      service,
      'resolveRoot',
      vi.fn().mockResolvedValue({
        root_ref: 'object_ref:blocked-root',
        no_ai_usage: true,
        object_ref: {
          id: 'blocked-root',
          object_type: 'email_message',
          object_id: sourceMessage.id,
          source_hash: 'blocked-source-hash',
          source_version: 1,
          no_ai_usage: true,
          updated_at: new Date('2026-07-09T10:01:00.000Z'),
        },
        message_id: sourceMessage.id,
        attachment_id: null,
        asset_id: null,
        asset_version_id: null,
      })
    )
    Reflect.set(service, 'isSchemaReady', vi.fn().mockResolvedValue(false))

    const trace = await service.trace({
      tenantId: 'tenant-1',
      userId: null,
      startRef: 'object_ref:blocked-root',
    })

    expect(trace).toMatchObject({
      status: 'blocked_by_policy',
      completeness: 'unavailable',
      policy: {
        raw_source_inspected: false,
        raw_headers_inspected: false,
        raw_headers_exposed: false,
        no_ai_usage_respected: true,
      },
      edges: [],
      visual_pages: [],
      coverage: {
        no_ai_usage: true,
        source_content_exposed: false,
      },
    })
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(JSON.stringify(trace)).not.toContain('filename')
    expect(trace?.materialization.source_snapshot).toBeNull()
  })

  it('keeps mirrored attachments on each mirror message chain', async () => {
    const mirrorId = '22222222-2222-4222-8222-222222222222'
    const sourceAttachmentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const mirrorAttachmentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const rootMessage = {
      ...sourceMessage,
      internet_message_id: null,
      message_id_header: null,
    }
    const mirror = {
      ...rootMessage,
      id: mirrorId,
      received_at: new Date('2026-07-09T10:03:00.000Z'),
    }
    const attachments = new Map([
      [sourceAttachmentId, { id: sourceAttachmentId, email_message_id: sourceMessage.id }],
      [mirrorAttachmentId, { id: mirrorAttachmentId, email_message_id: mirrorId }],
    ])
    const db = createSelectDb((table, terminal, wheres) => {
      if (table === 'object_ref') {
        return {
          id: 'object-ref-1',
          object_type: 'email_message',
          object_id: sourceMessage.id,
          source_hash: 'message-source-hash',
          source_version: 1,
          no_ai_usage: false,
          updated_at: sourceMessage.updated_at,
        }
      }
      if (table === 'email_message') {
        return terminal === 'first' ? rootMessage : [mirror]
      }
      if (table === 'email_attachment' && terminal === 'many') {
        return whereValue(wheres, 'email_message_id') === sourceMessage.id
          ? [{ id: sourceAttachmentId }]
          : [{ id: mirrorAttachmentId }]
      }
      if (table === 'email_attachment') {
        const attachment = attachments.get(String(whereValue(wheres, 'id')))
        return attachment
          ? {
              ...attachment,
              filename: `${attachment.id}.pdf`,
              mime_type: 'application/pdf',
              size_bytes: 100,
              asset_id: null,
              asset_version_id: null,
              dam_ingest_status: 'pending',
              source_provider: 'imap',
              source_account_id: 'account-1',
              updated_at: sourceMessage.updated_at,
            }
          : null
      }
      if (table === 'email_attachment_source') return null
      throw new Error(`Unexpected table ${table}`)
    })
    const service = new PreparedSourceChainService(db as never)
    const buildBundle = Reflect.get(service, 'buildBundle') as (
      tenantId: string,
      start: { kind: 'email_message'; id: string },
      scope: { kind: 'owner'; userId: string; accountIds: string[] }
    ) => Promise<{
      edges: Array<{ from_ref: string; to_ref: string; status: string; coverage: object }>
    }>

    const bundle = await buildBundle.call(
      service,
      'tenant-1',
      { kind: 'email_message', id: sourceMessage.id },
      {
        kind: 'owner',
        userId: '99999999-9999-4999-8999-999999999999',
        accountIds: ['88888888-8888-4888-8888-888888888888'],
      }
    )
    const attachmentEdges = bundle.edges.filter(
      (edge) => edge.to_ref === `email_attachment:${mirrorAttachmentId}`
    )

    expect(attachmentEdges).toHaveLength(1)
    expect(attachmentEdges[0]).toMatchObject({
      from_ref: `email_message:${mirrorId}`,
      to_ref: `email_attachment:${mirrorAttachmentId}`,
      status: 'partial',
      coverage: {
        attributed_message_ref: `email_message:${mirrorId}`,
        mirror_candidate_chain: true,
        proves_transmission_from_starting_message: false,
        transmission_claim_allowed: false,
      },
    })
    expect(bundle.edges).not.toContainEqual(
      expect.objectContaining({
        from_ref: `email_message:${sourceMessage.id}`,
        to_ref: `email_attachment:${mirrorAttachmentId}`,
      })
    )
  })

  it('returns a stable current chain ref and source/version snapshot without storage paths', async () => {
    const db = createSelectDb((table) => {
      if (table !== 'prepared_source_chain') throw new Error(`Unexpected table ${table}`)
      return {
        id: 'chain-1',
        source_hash: 'prepared-hash',
        chain_version: 'prepared-source-chain.v1',
        status: 'active',
      }
    })
    const service = new PreparedSourceChainService(db as never)
    Reflect.set(service, 'isSchemaReady', vi.fn().mockResolvedValue(true))
    Reflect.set(
      service,
      'buildBundle',
      vi.fn().mockResolvedValue({
        root: {
          root_ref: 'object_ref:object-1',
          no_ai_usage: false,
          object_ref: {
            id: 'object-1',
            object_type: 'email_message',
            object_id: sourceMessage.id,
            source_hash: 'root-source-hash',
            source_version: 7,
            no_ai_usage: false,
            updated_at: sourceMessage.updated_at,
          },
          message_id: sourceMessage.id,
          attachment_id: null,
          asset_id: null,
          asset_version_id: null,
        },
        status: 'active',
        completeness: 'complete',
        source_hash: 'prepared-hash',
        edges: [],
        visual_pages: [],
        coverage: {
          raw_source_inspected: true,
          raw_headers_inspected: true,
          raw_headers_exposed: false,
        },
        limitations: [],
      })
    )

    const trace = await service.trace({
      tenantId: 'tenant-1',
      userId: null,
      startRef: 'object_ref:object-1',
    })

    expect(trace?.materialization).toEqual({
      status: 'current',
      schema_ready: true,
      prepared_chain_ref: 'prepared_source_chain:chain-1',
      source_snapshot: {
        prepared_source_hash: 'prepared-hash',
        prepared_chain_version: 'prepared-source-chain.v1',
        root_source_hash: 'root-source-hash',
        root_source_version: 7,
      },
    })
    expect(trace?.policy).toMatchObject({
      raw_source_inspected: true,
      raw_headers_inspected: true,
      raw_headers_exposed: false,
    })
    expect(JSON.stringify(trace)).not.toContain('storage_path')
    expect(JSON.stringify(trace)).not.toContain('storage_bucket')
  })

  it('accepts arbitrary bounded PDF pages and preserves exact version/page refs', async () => {
    const pageNumber = 37
    const assetVersionId = '55555555-5555-4555-8555-555555555555'
    const inserted: unknown[] = []
    const db = {
      ...createSelectDb((table) => {
        if (table === 'assets') {
          return {
            asset_id: '44444444-4444-4444-8444-444444444444',
            no_ai_usage: false,
            asset_version_id: assetVersionId,
            mime: 'application/pdf',
            version_updated_at: new Date('2026-07-09T10:00:00.000Z'),
          }
        }
        if (table === 'asset_processing_jobs') return null
        throw new Error(`Unexpected table ${table}`)
      }),
      insertInto: vi.fn(() => {
        const query = {
          values: (value: unknown) => {
            inserted.push(value)
            return query
          },
          execute: async () => undefined,
        }
        return query
      }),
    }
    const service = new PreparedSourceChainService(db as never)
    const persisted = vi.fn().mockResolvedValue(undefined)
    Reflect.set(service, 'persistVisualPage', persisted)
    Reflect.set(
      service,
      'loadVisualEvidencePage',
      vi.fn().mockImplementation((input: { pageNumber: number; sourceHash: string }) =>
        deriveVisualEvidencePage({
          asset_id: '44444444-4444-4444-8444-444444444444',
          asset_version_id: assetVersionId,
          page_number: input.pageNumber,
          mime: 'application/pdf',
          source_hash: input.sourceHash,
          derivative: null,
          processing_job: { status: 'pending', attempts: 0, max_attempts: 3 },
        })
      )
    )

    const page = await service.requestSelectedVisualPage({
      tenantId: 'tenant-1',
      assetId: '44444444-4444-4444-8444-444444444444',
      assetVersionId,
      pageNumber,
    })

    expect(selectedVisualPageJobPayload(assetVersionId, pageNumber)).toMatchObject({
      requested_page: pageNumber,
      requested_asset_version_id: assetVersionId,
    })
    expect(inserted).toHaveLength(1)
    expect(page).toMatchObject({
      ref: `visual_evidence_page:${assetVersionId}:${pageNumber}`,
      asset_version_id: assetVersionId,
      page_number: pageNumber,
      status: 'queued',
    })
    expect(persisted).toHaveBeenCalledWith('tenant-1', page)

    await expect(
      service.requestSelectedVisualPage({
        tenantId: 'tenant-1',
        assetId: '44444444-4444-4444-8444-444444444444',
        assetVersionId,
        pageNumber: MAX_SELECTED_VISUAL_PAGE_NUMBER + 1,
      })
    ).resolves.toBeNull()
  })

  it('reports page readiness without claiming inspection or signature status', () => {
    const page = deriveVisualEvidencePage({
      asset_id: '44444444-4444-4444-8444-444444444444',
      asset_version_id: '55555555-5555-4555-8555-555555555555',
      page_number: 9,
      mime: 'application/pdf',
      source_hash: 'source-hash',
      derivative: {
        id: '66666666-6666-4666-8666-666666666666',
        variant: 'pdf_page_9_preview',
        mime: 'image/webp',
        status: 'ready',
        metadata: { mode: 'rendered_page' },
      },
      processing_job: null,
    })

    expect(page).toMatchObject({
      status: 'available',
      page_number: 9,
      metadata: {
        readiness_only: true,
        visual_inspection_performed: false,
        visual_claim_allowed: false,
        signature_claim_allowed: false,
      },
    })
    expect(page.metadata).not.toHaveProperty('signature_status')
    expect(page.metadata).not.toHaveProperty('signature_present')
  })
})
