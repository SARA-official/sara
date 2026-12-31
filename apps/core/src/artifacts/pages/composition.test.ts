/**
 * PPW-603 composition rules, proven without a database: the fake read port reproduces S1's
 * denial shape (REFERENCE_NOT_ACCESSIBLE for foreign/revoked refs) and the fake store records
 * every persisted edge — the access check, the page-as-artifact persistence and the dedup triple
 * are the contract, not the SQL.
 */

import { describe, expect, it, vi } from 'vitest'
import type { ArtifactCtx, ArtifactInstanceView, ArtifactOutputSlot } from '../ports'
import { ArtifactError } from '../types'
import type { ArtifactReceipt, CreateArtifactInput } from '../types'
import type { ArtifactPagesStore, RelationEdgeInput } from './store'
import { PageService, type PageArtifactPort, type PageCausation } from './composition'

// The PageService default wiring singleton would open the real DB module graph at import;
// composition tests always inject fakes, so both modules are replaced before evaluation.
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../service', () => ({ canonicalArtifactService: {} }))

const TENANT = '11111111-1111-4111-8111-111111111111'
const OWNER = '33333333-3333-4333-8333-333333333333'
const CHART_REV = '44444444-4444-4444-8444-444444444444'
const DIAGRAM_REV = '55555555-5555-4555-8555-555555555555'
const PAGE_REV = '66666666-6666-4666-8666-666666666666'
const MESSAGE_PART = '77777777-7777-4777-8777-777777777777'
const TOOL_CALL = '88888888-8888-4888-8888-888888888888'

const ctx: ArtifactCtx = { tenant_id: TENANT, owner_user_id: OWNER }

function view(
  artifactRef: string,
  title: string,
  revisionId: string,
  artifactType: ArtifactInstanceView['artifact_type'] = 'chart'
): ArtifactInstanceView {
  const outputs: ArtifactOutputSlot[] = []
  return {
    id: `instance-of-${artifactRef}`,
    public_id: artifactRef,
    artifact_type: artifactType,
    title,
    summary: null,
    current_revision: {
      id: revisionId,
      public_id: revisionId,
      revision_number: '2',
      source_kind: 'agent_created',
      source_schema_version: 1,
      source_json: { schema: 'vega-lite.v1' },
      outputs,
    },
  }
}

function receipt(): ArtifactReceipt {
  return {
    artifact_ref: 'art_pagepublicid00000000000',
    revision_ref: PAGE_REV,
    operation_ref: null,
    state: 'ready',
    outputs: [],
    warnings: [],
  }
}

const validSpec = {
  schema: 'page.v1',
  template: 'weekly_review',
  title: 'Week 40',
  sections: [
    { kind: 'text', text: 'Highlights' },
    { kind: 'chart', artifact_ref: 'art_chart0000000000000000000a', revision_ref: CHART_REV },
    { kind: 'diagram', artifact_ref: 'art_diagram0000000000000000b', revision_ref: DIAGRAM_REV },
    // Second chart on the SAME revision — the renders_from edge must fold to one insert.
    { kind: 'chart', artifact_ref: 'art_chart0000000000000000000a', revision_ref: CHART_REV },
  ],
}

function fakePort(options: { denyRefs?: Set<string> } = {}) {
  return {
    resolve: vi.fn(
      async (
        ref: string,
        _ctx: ArtifactCtx,
        _revisionRef?: string
      ): Promise<ArtifactInstanceView> => {
        if (options.denyRefs?.has(ref)) {
          throw new ArtifactError(
            'REFERENCE_NOT_ACCESSIBLE',
            'The reference does not resolve to an artifact of this owner in this tenant.'
          )
        }
        if (ref === 'art_chart0000000000000000000a') return view(ref, 'Latency chart', CHART_REV)
        if (ref === 'art_diagram0000000000000000b')
          return view(ref, 'Pipeline flow', DIAGRAM_REV, 'diagram')
        throw new ArtifactError('REFERENCE_NOT_ACCESSIBLE', 'unknown ref')
      }
    ),
    loadOutputBytes: vi.fn(async () => ({
      bytes: Buffer.alloc(0),
      mime: 'image/svg+xml',
      size_bytes: 0,
    })),
    createWithFirstRevision: vi.fn(
      async (_input: CreateArtifactInput, _ctx: ArtifactCtx): Promise<ArtifactReceipt> => receipt()
    ),
  } satisfies PageArtifactPort
}

function fakeStore(revisions: Record<string, { id: string; revision_number: string } | null> = {}) {
  const edges: RelationEdgeInput[] = []
  const store: ArtifactPagesStore = {
    findOwnedRevision: vi.fn(
      async (_tenantId, _artifactId, revisionId) => revisions[revisionId] ?? null
    ),
    insertRelationEdge: vi.fn(async (edge) => {
      edges.push(edge)
    }),
    findOperationByIdempotencyKey: vi.fn(async () => null),
    insertRenderRequest: vi.fn(async () => ({ kind: 'inserted', operation_id: 'op-1' }) as const),
    findOperationWithInstance: vi.fn(async () => null),
    findOutputWithParents: vi.fn(async () => null),
    findRevisionWithInstance: vi.fn(async () => null),
    listOutputSlots: vi.fn(async () => []),
    findLatestOperationForRevision: vi.fn(async () => null),
    cancelOperation: vi.fn(async () => null),
    retryOperation: vi.fn(async () => null),
  }
  return { store, edges }
}

describe('PageService.compose (PPW-603)', () => {
  it('denies the whole composition when one pinned ref is inaccessible', async () => {
    const port = fakePort({ denyRefs: new Set(['art_diagram0000000000000000b']) })
    const { store, edges } = fakeStore()
    const service = new PageService({ artifacts: port, store })

    const mismatchedSpec = {
      ...validSpec,
      sections: validSpec.sections.map((section, index) =>
        index === 2 ? { ...section, kind: 'chart' } : section
      ),
    }
    await expect(service.compose({ spec: mismatchedSpec }, ctx)).rejects.toMatchObject({
      code: 'REFERENCE_NOT_ACCESSIBLE',
    })
    expect(port.createWithFirstRevision).not.toHaveBeenCalled()
    expect(edges).toHaveLength(0)
  })

  it.each([
    {
      actualType: 'diagram' as const,
      message: 'Expected kind "diagram" for the referenced diagram artifact; received "chart".',
    },
    {
      actualType: 'page' as const,
      message:
        'A page artifact cannot be used with kind "chart"; use a chart, diagram, document or presentation artifact with its matching kind.',
    },
  ])(
    'rejects a chart section referencing an authorized $actualType before persistence',
    async ({ actualType, message }) => {
      const port = fakePort()
      port.resolve
        .mockResolvedValueOnce(view('art_chart0000000000000000000a', 'Latency chart', CHART_REV))
        .mockResolvedValueOnce(
          view('art_diagram0000000000000000b', 'Referenced child', DIAGRAM_REV, actualType)
        )
      const { store, edges } = fakeStore()
      const mismatchedSpec = {
        ...validSpec,
        sections: validSpec.sections.map((section, index) =>
          index === 2 ? { ...section, kind: 'chart' } : section
        ),
      }

      await expect(
        new PageService({ artifacts: port, store }).compose({ spec: mismatchedSpec }, ctx)
      ).rejects.toMatchObject({
        code: 'SOURCE_INVALID',
        details: { issues: [{ path: 'sections.2.kind', message }] },
      })
      expect(port.resolve).toHaveBeenCalledTimes(2)
      expect(port.resolve).toHaveBeenLastCalledWith('art_diagram0000000000000000b', ctx)
      expect(port.createWithFirstRevision).not.toHaveBeenCalled()
      expect(edges).toHaveLength(0)
    }
  )

  it('persists the page as an artifact_type page carrying the spec as source, no file outputs', async () => {
    const port = fakePort()
    const { store } = fakeStore()
    const service = new PageService({ artifacts: port, store })

    const result = await service.compose({ spec: validSpec }, ctx)

    const [input, usedCtx] = port.createWithFirstRevision.mock.calls[0] as [
      CreateArtifactInput,
      ArtifactCtx,
    ]
    expect(input.type).toBe('page')
    expect(input.title).toBe('Week 40')
    expect(input.source).toEqual(validSpec)
    expect(input.source_schema_version).toBe(1)
    expect(input.outputs).toEqual([])
    expect(usedCtx).toBe(ctx)
    expect(result.receipt.state).toBe('ready')
  })

  it('authorizes and persists an asset section with its exact pinned revision binding', async () => {
    const artifactRef = 'art_chart0000000000000000000a'
    const assetSpec = {
      ...validSpec,
      template: 'custom',
      sections: [
        {
          kind: 'asset',
          artifact_ref: artifactRef,
          revision_ref: CHART_REV,
          text: 'Signed invoice',
        },
      ],
    }
    const port = fakePort()
    const { store, edges } = fakeStore()
    const result = await new PageService({ artifacts: port, store }).compose(
      { spec: assetSpec },
      ctx
    )
    const [createInput] = port.createWithFirstRevision.mock.calls[0] as [
      CreateArtifactInput,
      ArtifactCtx,
    ]

    expect(port.resolve).toHaveBeenCalledWith(artifactRef, ctx)
    expect(createInput.source).toEqual(assetSpec)
    expect(result.render_plan.sections).toEqual([
      {
        index: 0,
        kind: 'asset',
        artifact_ref: artifactRef,
        revision_ref: CHART_REV,
        text: 'Signed invoice',
        title: 'Latency chart',
        revision_number: '2',
      },
    ])
    expect(edges.find((edge) => edge.relation_type === 'renders_from')).toMatchObject({
      from_id: PAGE_REV,
      to_id: CHART_REV,
      relation_type: 'renders_from',
    })
  })

  it('binds one renders_from edge per distinct child revision and the causative triple when given', async () => {
    const port = fakePort()
    const { store, edges } = fakeStore()
    const service = new PageService({ artifacts: port, store })
    const causation: PageCausation = { message_part_id: MESSAGE_PART, tool_call_id: TOOL_CALL }

    await service.compose({ spec: validSpec, causation }, ctx)
    expect(port.createWithFirstRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        delivery_binding: {
          message_part_id: MESSAGE_PART,
          causative_tool_call_id: TOOL_CALL,
        },
      }),
      ctx
    )

    const rendersFrom = edges.filter((edge) => edge.relation_type === 'renders_from')
    expect(rendersFrom).toHaveLength(2) // the duplicated chart revision folded to one edge
    expect(rendersFrom.map((edge) => edge.to_id).sort()).toEqual([CHART_REV, DIAGRAM_REV].sort())
    expect(
      rendersFrom.every((edge) => edge.from_id === PAGE_REV && edge.causative_tool_call_id == null)
    ).toBe(true)

    const attached = edges.find((edge) => edge.relation_type === 'attached_to')
    expect(attached).toMatchObject({
      from_kind: 'message_part',
      from_id: MESSAGE_PART,
      to_kind: 'artifact_revision',
      to_id: PAGE_REV,
      causative_tool_call_id: TOOL_CALL,
      tenant_id: TENANT,
    })
  })

  it('accepts a historical pinned revision only when the membership lookup proves it', async () => {
    const port = fakePort()
    const OTHER_REV = '99999999-9999-4999-8999-999999999999'
    const specWithHistory = {
      ...validSpec,
      sections: [
        { kind: 'chart', artifact_ref: 'art_chart0000000000000000000a', revision_ref: OTHER_REV },
      ],
    }

    const { store: denied, edges: deniedEdges } = fakeStore()
    await expect(
      new PageService({ artifacts: port, store: denied }).compose(
        {
          spec: {
            ...specWithHistory,
            sections: [{ ...specWithHistory.sections[0], kind: 'diagram' }],
          },
        },
        ctx
      )
    ).rejects.toMatchObject({ code: 'REFERENCE_NOT_ACCESSIBLE' })
    expect(port.createWithFirstRevision).not.toHaveBeenCalled()
    expect(deniedEdges).toHaveLength(0)

    const { store: proven } = fakeStore({ [OTHER_REV]: { id: OTHER_REV, revision_number: '1' } })
    const result = await new PageService({ artifacts: port, store: proven }).compose(
      { spec: specWithHistory },
      ctx
    )
    expect(result.render_plan.sections[0]).toMatchObject({
      revision_ref: OTHER_REV,
      title: 'Latency chart',
      revision_number: '1',
    })
  })

  it('refuses a spec that is not a valid page.v1 before touching the port', async () => {
    const port = fakePort()
    const { store } = fakeStore()
    await expect(
      new PageService({ artifacts: port, store }).compose(
        {
          spec: {
            schema: 'page.v1',
            template: 'custom',
            title: 'x',
            sections: [{ kind: 'chart' }],
          },
        },
        ctx
      )
    ).rejects.toMatchObject({ code: 'SOURCE_INVALID' })
    expect(port.resolve).not.toHaveBeenCalled()
  })
})
