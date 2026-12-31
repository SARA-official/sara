import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../services/AssetService', () => ({
  assetService: { readPersistedVersion: vi.fn(async () => null) },
}))

import { ArtifactError, type ArtifactTaskResultRow } from '../artifacts/types'
import type { ArtifactCtx, ArtifactInstanceView } from '../artifacts/ports'
import {
  attachArtifactRefViewsToResults,
  loadTaskArtifactRefPresentation,
  parseTaskArtifactRefPayload,
  projectTaskArtifactRefPresentation,
  TASK_ARTIFACT_REF_SCHEMA,
  type TaskArtifactRefPayload,
  type TaskArtifactRefPresentation,
} from './taskArtifactBridge'

const ARTIFACT_REF = 'art_abcdefghjkmnpqrstuvwxyz23'
const REVISION_ID = '20000000-0000-4000-8000-000000000001'
const SLOT_ID = '30000000-0000-4000-8000-000000000001'

const ctx: ArtifactCtx = {
  tenant_id: '10000000-0000-4000-8000-000000000001',
  owner_user_id: '40000000-0000-4000-8000-000000000004',
}

function bridgeRow(contentJson: unknown): ArtifactTaskResultRow {
  return {
    id: '50000000-0000-4000-8000-000000000001',
    tenant_id: ctx.tenant_id,
    result_type: 'artifact_ref',
    title: 'Supplier comparison chart',
    content: null,
    content_json: contentJson,
    status: 'final',
  }
}

function artifactView(revisionId: string = REVISION_ID): ArtifactInstanceView {
  return {
    id: '60000000-0000-4000-8000-000000000001',
    public_id: ARTIFACT_REF,
    artifact_type: 'chart',
    title: 'Supplier comparison',
    summary: 'Three suppliers, one cheaper.',
    current_revision: {
      id: revisionId,
      // DDL-Wahrheit: artifact_revision trägt keine public_id-Spalte (Main-Klarstellung).
      public_id: revisionId,
      revision_number: '2',
      source_kind: 'artifact_create',
      source_schema_version: 1,
      source_json: { spec: 'vega-lite' },
      outputs: [
        {
          id: SLOT_ID,
          format: 'svg',
          role: 'default',
          state: 'ready',
          asset_version_id: '70000000-0000-4000-8000-000000000001',
          byte_sha256: 'a'.repeat(64),
          mime: 'image/svg+xml',
          size_bytes: 1024,
        },
      ],
    },
  }
}

describe('PPW-301 bridge payload parsing', () => {
  it('parses the closed v1 shape and normalizes required outputs', () => {
    const parsed = parseTaskArtifactRefPayload({
      schema: TASK_ARTIFACT_REF_SCHEMA,
      artifact_ref: ` ${ARTIFACT_REF} `,
      revision_ref: ` ${REVISION_ID} `,
      required_outputs: ['SVG', 'pdf', 42, '', null],
    })
    expect(parsed).toEqual({
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_ID,
      required_outputs: ['svg', 'pdf'],
    })
  })

  it('rejects any other schema, missing references, and non-object content', () => {
    expect(
      parseTaskArtifactRefPayload({
        schema: 'other.v1',
        artifact_ref: ARTIFACT_REF,
        revision_ref: REVISION_ID,
      })
    ).toBeNull()
    expect(
      parseTaskArtifactRefPayload({ schema: TASK_ARTIFACT_REF_SCHEMA, revision_ref: REVISION_ID })
    ).toBeNull()
    expect(
      parseTaskArtifactRefPayload({ schema: TASK_ARTIFACT_REF_SCHEMA, artifact_ref: ARTIFACT_REF })
    ).toBeNull()
    expect(parseTaskArtifactRefPayload(null)).toBeNull()
    expect(parseTaskArtifactRefPayload([])).toBeNull()
    expect(parseTaskArtifactRefPayload('artifact')).toBeNull()
  })
})

describe('PPW-301 presentation projection', () => {
  const payload: TaskArtifactRefPayload = {
    artifact_ref: ARTIFACT_REF,
    revision_ref: REVISION_ID,
    required_outputs: ['svg'],
  }

  it('lifts title and revision from the pinned current revision', () => {
    expect(projectTaskArtifactRefPresentation(payload, artifactView())).toMatchObject({
      availability: 'available',
      title: 'Supplier comparison',
      artifact_type: 'chart',
      revision_ref: REVISION_ID,
      revision_number: '2',
      outputs: [{ format: 'svg', role: 'default', state: 'ready' }],
    })
  })

  it('reads a missing view or a non-pinned current revision as the neutral unavailable marker', () => {
    expect(projectTaskArtifactRefPresentation(payload, null)).toEqual({
      availability: 'unavailable',
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_ID,
    })
    expect(
      projectTaskArtifactRefPresentation(
        payload,
        artifactView('90000000-0000-4000-8000-000000000009')
      )
    ).toMatchObject({ availability: 'unavailable' })
  })
})

describe('PPW-301 load with an injected fake resolver service', () => {
  it('resolves the reference through the injected read port and projects it', async () => {
    const service = { resolve: vi.fn(async () => artifactView()) }
    const view = await loadTaskArtifactRefPresentation(
      bridgeRow({
        schema: TASK_ARTIFACT_REF_SCHEMA,
        artifact_ref: ARTIFACT_REF,
        revision_ref: REVISION_ID,
      }),
      ctx,
      service
    )
    expect(service.resolve).toHaveBeenCalledWith(ARTIFACT_REF, ctx, REVISION_ID)
    expect(view.availability).toBe('available')
  })

  it('fails soft into the neutral marker for every ArtifactError code', async () => {
    for (const code of ['OWNER_CONTEXT_REQUIRED', 'REFERENCE_NOT_ACCESSIBLE'] as const) {
      const service = {
        resolve: vi.fn(async () => {
          throw new ArtifactError(code, 'injected refusal')
        }),
      }
      const view = await loadTaskArtifactRefPresentation(
        bridgeRow({
          schema: TASK_ARTIFACT_REF_SCHEMA,
          artifact_ref: ARTIFACT_REF,
          revision_ref: REVISION_ID,
        }),
        ctx,
        service
      )
      expect(view).toEqual({
        availability: 'unavailable',
        artifact_ref: ARTIFACT_REF,
        revision_ref: REVISION_ID,
      })
    }
  })

  it('never calls the resolver for a malformed payload', async () => {
    const service = { resolve: vi.fn(async () => artifactView()) }
    const view = await loadTaskArtifactRefPresentation(
      bridgeRow({ schema: 'task-artifact-ref.v0' }),
      ctx,
      service
    )
    expect(view).toEqual({
      availability: 'invalid_payload',
      artifact_ref: null,
      revision_ref: null,
    })
    expect(service.resolve).not.toHaveBeenCalled()
  })

  it('lets unexpected errors travel unchanged', async () => {
    const service = {
      resolve: vi.fn(async () => {
        throw new Error('connection reset')
      }),
    }
    await expect(
      loadTaskArtifactRefPresentation(
        bridgeRow({
          schema: TASK_ARTIFACT_REF_SCHEMA,
          artifact_ref: ARTIFACT_REF,
          revision_ref: REVISION_ID,
        }),
        ctx,
        service
      )
    ).rejects.toThrow('connection reset')
  })
})

describe('PPW-301 load-time lift for prompt/context rows', () => {
  interface TestRow extends ArtifactTaskResultRow {
    artifact_ref_view?: TaskArtifactRefPresentation
  }

  function row(id: string, resultType: string, contentJson: unknown): TestRow {
    return {
      id,
      tenant_id: ctx.tenant_id,
      result_type: resultType,
      title: `row-${id}`,
      content: resultType === 'artifact_ref' ? null : 'plain prose',
      content_json: contentJson,
      status: 'final',
    }
  }

  it('attaches views only to artifact_ref rows and passes other rows through unchanged', async () => {
    const artifactRow = row('1', 'artifact_ref', {
      schema: TASK_ARTIFACT_REF_SCHEMA,
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_ID,
    })
    const markdownRow = row('2', 'markdown', null)
    const service = { resolve: vi.fn(async () => artifactView()) }

    const attached = await attachArtifactRefViewsToResults(
      [artifactRow, markdownRow],
      { tenantId: ctx.tenant_id, ownerUserId: ctx.owner_user_id },
      service
    )

    expect(attached[0]?.artifact_ref_view).toMatchObject({
      availability: 'available',
      title: 'Supplier comparison',
      revision_number: '2',
    })
    expect(attached[1]).toBe(markdownRow)
  })

  it('reads with the run human as owner and marks an ownerless run unavailable', async () => {
    const artifactRow = row('1', 'artifact_ref', {
      schema: TASK_ARTIFACT_REF_SCHEMA,
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_ID,
    })
    const service = {
      resolve: vi.fn(async () => {
        throw new ArtifactError('OWNER_CONTEXT_REQUIRED', 'injected refusal')
      }),
    }

    const attached = await attachArtifactRefViewsToResults(
      [artifactRow],
      { tenantId: ctx.tenant_id, ownerUserId: null, agentId: 'agent-1' },
      service
    )

    expect(attached[0]?.artifact_ref_view).toMatchObject({ availability: 'unavailable' })
  })
})
