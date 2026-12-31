import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

const getSupabaseServiceClient = vi.hoisted(() => vi.fn())
vi.mock('../config/env', () => ({ env: {} }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient }))

import type { AssetProcessingJobType, Database } from '../config/database'
import { AssetService } from './AssetService'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const ASSET = '00000000-0000-4000-8000-00000000000b'
const VERSION = '00000000-0000-4000-8000-00000000000c'
const JOB = '00000000-0000-4000-8000-00000000000d'

function scriptedDb(mime: string) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('from "asset_versions"')) {
          return {
            rows: query.sql.includes('"storage_path"')
              ? [
                  {
                    id: VERSION,
                    storage_path: `tenant/${TENANT}/asset/${ASSET}/source`,
                    storage_bucket: 'assets',
                    mime,
                  },
                ]
              : [{ asset_id: ASSET }],
          }
        }
        if (query.sql.includes('from "asset_processing_jobs"')) {
          return { rows: [{ tenant_id: TENANT }] }
        }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('AssetService derivative placeholder truth', () => {
  it.each<[AssetProcessingJobType, string, number]>([['pdf_preview', 'application/pdf', 2]])(
    'skips %s without copying %s bytes or claiming WebP output',
    async (jobType, mime, expectedVariants) => {
      getSupabaseServiceClient.mockReset()
      const { db, queries } = scriptedDb(mime)
      const service = new AssetService(db)
      await (
        service as unknown as {
          processDerivedPlaceholderJob: (
            jobId: string,
            type: AssetProcessingJobType,
            versionId: string
          ) => Promise<void>
        }
      ).processDerivedPlaceholderJob(JOB, jobType, VERSION)

      const inserts = queries.filter((query) =>
        query.sql.includes('insert into "asset_derivatives"')
      )
      expect(inserts).toHaveLength(expectedVariants)
      for (const query of inserts) {
        expect(query.parameters).toContain('skipped')
        expect(query.parameters).toContain(null)
        expect(query.parameters).not.toContain('ready')
        expect(query.parameters).not.toContain('image/webp')
        expect(
          query.parameters.some((value) =>
            JSON.stringify(value).includes('processor_not_configured')
          )
        ).toBe(true)
      }
      expect(getSupabaseServiceClient).not.toHaveBeenCalled()
    }
  )
})
