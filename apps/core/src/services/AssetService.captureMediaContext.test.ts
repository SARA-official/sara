import { createHash } from 'node:crypto'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'

vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: () => ({}) }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: {} }))
vi.mock('./KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({}) }))

import { AssetService } from './AssetService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const OWNER = '00000000-0000-4000-8000-00000000000b'
const ASSET = '00000000-0000-4000-8000-00000000000c'
const VERSION = '00000000-0000-4000-8000-00000000000d'
const CAPTURE = '00000000-0000-4000-8000-00000000000e'
const TEXT = 'Guten Morgen zusammen.'

const promoted = {
  provenance: 'voice_input.transcription',
  provider: 'google',
  model: 'model-a',
  model_used: 'model-a',
  selected_model: 'model-a',
  fallback_used: false,
  primary_failure_reason: null,
  primary_failure_detail: null,
  language: 'de',
  request_id: 'req-1',
  asset_version_id: VERSION,
  input_char_count: TEXT.length,
  coverage_status: 'complete_for_request',
  output_truncated: false,
}
const variants = [
  { model: 'model-a', status: 'ok', text: TEXT },
  { model: 'model-b', status: 'ok', text: 'Guten Morgen, zusammen!' },
]

function service(textMetadata: Record<string, unknown>, attemptMetadata: Record<string, unknown>) {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        const statement = query.sql.toLowerCase()
        if (statement.includes('from "assets"'))
          return {
            rows: [
              {
                id: ASSET,
                work_capture_id: CAPTURE,
                mime: 'audio/webm',
                current_version: 1,
                processing_authorized_at: new Date(),
                no_ai_usage: false,
              },
            ],
          }
        if (statement.includes('from "asset_versions"'))
          return { rows: [{ id: VERSION, filename: 'note.webm', mime: 'audio/webm' }] }
        if (statement.includes('from "asset_text_extraction_attempt"'))
          return {
            rows: [
              {
                source: 'unknown',
                char_count: TEXT.length,
                status: 'completed',
                quality_state: 'usable',
                warnings_json: [],
                errors_json: [],
                page_count: null,
                metadata: attemptMetadata,
              },
            ],
          }
        if (statement.includes('from "asset_text"'))
          return {
            rows: [
              {
                asset_version_id: VERSION,
                text_plain: TEXT,
                text_source: 'unknown',
                char_count: TEXT.length,
                coverage_status: 'complete_for_request',
                content_hash: createHash('sha256').update(TEXT, 'utf8').digest('hex'),
                metadata_json: textMetadata,
              },
            ],
          }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  return new AssetService(
    new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
  )
}

const read = (assets: AssetService) =>
  runWithDatabaseTenantContext({ tenantId: TENANT, userId: OWNER }, () =>
    assets.getWorkCaptureMediaContext({ tenantId: TENANT, userId: OWNER, assetId: ASSET })
  )

describe('AssetService.getWorkCaptureMediaContext — stored voice transcript', () => {
  it('is complete for a plain transcript', async () => {
    const context = await read(service(promoted, promoted))
    expect(context).toMatchObject({ state: 'ready', coverage: 'complete', text: TEXT })
  })

  it('is complete for a compare-mode transcript: the attempt is stored without the variants (F64)', async () => {
    const context = await read(service({ ...promoted, variants }, promoted))
    expect(context).toMatchObject({ state: 'ready', coverage: 'complete', text: TEXT })
  })

  it('is complete for an older row whose attempt still carries the variants', async () => {
    const context = await read(service({ ...promoted, variants }, { ...promoted, variants }))
    expect(context).toMatchObject({ state: 'ready', coverage: 'complete' })
  })

  it('stays incomplete when anything but the variants differs', async () => {
    const context = await read(service({ ...promoted, variants }, { ...promoted, model: 'other' }))
    expect(context).toMatchObject({ state: 'incomplete', coverage: 'partial' })
  })
})
