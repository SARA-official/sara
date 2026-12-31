import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { loadCanonicalChatPromptLeaves, unwrapChatPromptLeaves } from './context'

vi.mock('../../../../artifacts/templates/ArtifactTemplateService', () => ({
  getArtifactTemplateService: () => ({ catalogue: async () => [] }),
}))

const tenantId = '00000000-0000-4000-8000-000000000100'
const actorId = '00000000-0000-4000-8000-000000000101'
const threadId = '00000000-0000-4000-8000-000000000102'
const humanId = '00000000-0000-4000-8000-000000000103'
const assetId = '00000000-0000-4000-8000-000000000001'
const versionId = '00000000-0000-4000-8000-000000000011'
const sourceText = '1. Scope\n2. Term\n3. Duties\n4. Payment\n5. Signature'

const human = {
  id: humanId,
  tenant_id: tenantId,
  thread_id: threadId,
  role: 'user',
  content: 'Read the contract',
  created_at: '2026-12-11T10:00:00Z',
  sources: [],
  used_snippets: [],
}

// One typed upload of the current turn: attachment row, asset text, version and the access join.
function database(withUpload: boolean) {
  const attachments = withUpload
    ? [
        {
          message_id: humanId,
          ref_id: assetId,
          asset_version_id: versionId,
          display_order: 1,
          created_at: new Date(human.created_at),
          filename_snapshot: 'owner-contract.pdf',
          mime_snapshot: 'application/pdf',
          size_bytes_snapshot: 400,
          metadata_json: {},
        },
      ]
    : []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      if (query.sql.includes('from "chat_message_attachments"')) return { rows: attachments }
      if (query.sql.includes('from "asset_text"'))
        return {
          rows: attachments.map((attachment) => ({
            asset_version_id: attachment.asset_version_id,
            text_plain: sourceText,
            char_count: sourceText.length,
            coverage_status: 'complete_for_request',
          })),
        }
      if (query.sql.includes('from "asset_processing_jobs"')) return { rows: [] }
      if (query.sql.includes('from "asset_versions" as "version"'))
        return {
          rows: attachments.map((attachment) => ({
            id: attachment.asset_version_id,
            asset_id: attachment.ref_id,
            mime: 'application/pdf',
            status: 'ready',
            no_ai_usage: false,
            asset_deleted_at: null,
            version_deleted_at: null,
          })),
        }
      if (query.sql.includes('from "chat_threads"')) return { rows: [{ visibility: 'tenant' }] }
      if (query.sql.includes('from "assets" as "asset"')) {
        return {
          rows: attachments.map((attachment) => ({
            asset_id: attachment.ref_id,
            version_id: attachment.asset_version_id,
          })),
        }
      }
      if (query.sql.includes('from "agent_session_run"'))
        return {
          rows: [
            { id: '00000000-0000-4000-8000-000000000104', tool_scope_snapshot_json: { tools: [] } },
          ],
        }
      return { rows: [] }
    },
    streamQuery: async function* () {
      yield undefined as never
    },
  })
  return new Kysely<any>({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (value) => new PostgresIntrospector(value),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function readTurnLeaves(withUpload: boolean) {
  const db = database(withUpload)
  return loadCanonicalChatPromptLeaves(db as never, {
    tenantId,
    actorUserId: actorId,
    threadId,
    messages: [human] as any,
    sourceMessageId: human.id,
    disabledRunIds: new Set<string>(),
    fileHistoryRead: (async () => []) as any,
  }).then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason) => ({ status: 'rejected' as const, reason })
  )
}

// The memory tail races the leaves through Promise.allSettled; this is that outer layer.
async function settleBesideMemoryTail(read: ReturnType<typeof readTurnLeaves>) {
  const [, leavesSettled] = await Promise.allSettled([Promise.resolve('memory tail'), read])
  return unwrapChatPromptLeaves(leavesSettled!)
}

describe('Canonical Chat prompt leaves beside the memory tail', () => {
  it('keeps the turn upload as the chat_uploads field after the double unwrap', async () => {
    const leaves = await settleBesideMemoryTail(readTurnLeaves(true))
    expect(Array.isArray(leaves.chat_uploads)).toBe(true)
    expect(leaves.chat_uploads).toHaveLength(1)
    expect(leaves.chat_uploads[0]).toMatchObject({
      asset_id: assetId,
      asset_version_id: versionId,
      filename: 'owner-contract.pdf',
      readiness: 'ready',
      text_excerpt: sourceText,
    })
  })

  it('gives a turn without upload an empty chat_uploads field, never undefined', async () => {
    const leaves = await settleBesideMemoryTail(readTurnLeaves(false))
    expect(leaves.chat_uploads).toEqual([])
  })

  it('keeps the pre-S7 throw path for a rejected leaves pair', async () => {
    const failure = new Error('prompt leaves failed')
    const read = (async () => ({ status: 'rejected' as const, reason: failure }))()
    const [, settled] = await Promise.allSettled([Promise.resolve('memory tail'), read])
    expect(() => unwrapChatPromptLeaves(settled!)).toThrow(failure)
  })

  it('keeps the pre-S7 throw path when the leaves promise itself rejects', async () => {
    const failure = new Error('prompt leaves read failed')
    const [, settled] = await Promise.allSettled([
      Promise.resolve('memory tail'),
      Promise.reject(failure),
    ])
    expect(() => unwrapChatPromptLeaves(settled!)).toThrow(failure)
  })
})
