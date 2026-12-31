import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { createTestDb } from '../../../tests/heartbeat/test-fixtures'
import { createSemanticSourceCoverageService } from './SemanticSourceCoverageService'

describe('SemanticSourceCoverageService pending-schema compatibility', () => {
  let db: Kysely<Database>

  beforeEach(() => {
    db = createTestDb()
  })

  afterEach(async () => {
    await db.destroy()
  })

  it('keeps reads available and reports unknown coverage before checkpoint v1 is applied', async () => {
    const pendingColumns = await sql<{ column_name: string }>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'semantic_source_admission_checkpoint'
        AND column_name IN ('coverage_state', 'control_state')
    `.execute(db)
    expect(pendingColumns.rows).toEqual([])

    const service = createSemanticSourceCoverageService(db)
    await expect(service.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['SOURCE_COVERAGE_UNKNOWN'],
    })
  })
})
