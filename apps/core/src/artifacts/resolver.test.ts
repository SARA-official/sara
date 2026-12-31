/**
 * resolveArtifactResultReference unit tests — the task_result seam of identity §5. The fake
 * reader records the reference handed to the scope-checking resolve() and every rejection path
 * is asserted through the thrown ArtifactError's code.
 */

import { describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../services/AssetService', () => ({
  assetService: { readPersistedVersion: vi.fn(async () => null) },
}))

import { ARTIFACT_RESULT_TYPE, resolveArtifactResultReference } from './resolver'
import type { ArtifactReferenceReader } from './resolver'
import type { ArtifactInstanceView } from './ports'
import type { ArtifactCtx, ArtifactTaskResultRow } from './types'
import { ArtifactError } from './types'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'

const ctx: ArtifactCtx = { tenant_id: TENANT, owner_user_id: OWNER }

const view: ArtifactInstanceView = {
  id: 'instance-uuid',
  public_id: 'art_demo0demo0demo0demo0de',
  artifact_type: 'chart',
  title: 'Umsatz Q3',
  summary: null,
  current_revision: {
    id: 'revision-uuid',
    public_id: 'revision-uuid',
    revision_number: '1',
    source_kind: 'agent_created',
    source_schema_version: 1,
    source_json: { mark: 'bar' },
    outputs: [],
  },
}

const result = (overrides: Partial<ArtifactTaskResultRow> = {}): ArtifactTaskResultRow => ({
  id: 'result-1',
  tenant_id: TENANT,
  result_type: ARTIFACT_RESULT_TYPE,
  title: 'Artifact erstellt',
  content: null,
  content_json: { artifact_ref: view.public_id },
  status: 'final',
  ...overrides,
})

function fakeReader(resolveImpl?: ArtifactReferenceReader['resolve']): {
  reader: ArtifactReferenceReader
  resolve: Mock<
    Parameters<ArtifactReferenceReader['resolve']>,
    ReturnType<ArtifactReferenceReader['resolve']>
  >
} {
  const resolve = vi.fn<
    Parameters<ArtifactReferenceReader['resolve']>,
    ReturnType<ArtifactReferenceReader['resolve']>
  >(resolveImpl ?? (async (ref: string) => ({ ...view, public_id: `echo:${ref}` })))
  return { reader: { resolve }, resolve }
}

describe('resolveArtifactResultReference', () => {
  it('routes the content_json reference to the scope-checking resolver', async () => {
    const { reader, resolve } = fakeReader()
    const resolved = await resolveArtifactResultReference(result(), ctx, reader)
    expect(resolve).toHaveBeenCalledWith(view.public_id, ctx)
    expect(resolved.public_id).toBe(`echo:${view.public_id}`)
  })

  it('falls back to the trimmed content text when content_json carries no member', async () => {
    const { reader, resolve } = fakeReader()
    await resolveArtifactResultReference(
      result({ content_json: null, content: `  ${view.public_id}  ` }),
      ctx,
      reader
    )
    expect(resolve).toHaveBeenCalledWith(view.public_id, ctx)
  })

  it('forwards an explicit revision pin and refuses non-string pins without resolving the head', async () => {
    const { reader, resolve } = fakeReader()
    const revisionRef = '33333333-3333-4333-8333-333333333333'
    await resolveArtifactResultReference(
      result({ content_json: { artifact_ref: view.public_id, revision_ref: ` ${revisionRef} ` } }),
      ctx,
      reader
    )
    expect(resolve).toHaveBeenCalledWith(view.public_id, ctx, revisionRef)
    resolve.mockClear()
    for (const revision_ref of [null, undefined, 42]) {
      await expect(
        resolveArtifactResultReference(
          result({ content_json: { artifact_ref: view.public_id, revision_ref } }),
          ctx,
          reader
        )
      ).rejects.toMatchObject({ code: 'REFERENCE_NOT_ACCESSIBLE' })
    }
    expect(resolve).not.toHaveBeenCalled()
  })

  it('refuses non-artifact_ref results, foreign tenants and empty references', async () => {
    const { reader } = fakeReader()
    for (const row of [
      result({ result_type: 'link' }),
      result({ tenant_id: '99999999-9999-4999-9999-999999999999' }),
      result({ content_json: {} }),
      result({ content_json: { artifact_ref: '   ' } }),
    ]) {
      let caught: unknown
      try {
        await resolveArtifactResultReference(row, ctx, reader)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ArtifactError)
      expect((caught as ArtifactError).code).toBe('REFERENCE_NOT_ACCESSIBLE')
    }
  })

  it('propagates the resolver scope error untouched', async () => {
    const { reader } = fakeReader(async () => {
      throw new ArtifactError('REFERENCE_NOT_ACCESSIBLE', 'not yours')
    })
    await expect(resolveArtifactResultReference(result(), ctx, reader)).rejects.toMatchObject({
      code: 'REFERENCE_NOT_ACCESSIBLE',
    })
  })

  it('carries the type discriminator constant', () => {
    expect(ARTIFACT_RESULT_TYPE).toBe('artifact_ref')
  })
})
