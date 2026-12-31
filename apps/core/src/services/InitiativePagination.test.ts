import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('./logging/TelemetryService', () => ({ telemetryService: {} }))
vi.mock('./KnowledgeJobService', () => ({ getKnowledgeJobService: vi.fn() }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: {} }))
import { getDatabase } from '../config/database'
import { InitiativeService } from './InitiativeService'

it('scopes and filters before deterministic offset pagination in canonical SQL', async () => {
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const query = vi.spyOn(db.getExecutor(), 'executeQuery').mockResolvedValue({ rows: [] })
  vi.mocked(getDatabase).mockReturnValue(db as ReturnType<typeof getDatabase>)
  await new InitiativeService().list({
    tenantId: 'trusted',
    status: 'paused',
    tagId: 'tag',
    hatId: 'hat',
    limit: 201,
    offset: 200,
  })
  const compiled = query.mock.calls[0][0] as { sql: string; parameters: readonly unknown[] }
  expect(compiled.sql).toContain('"tenant_id" = $1')
  expect(compiled.sql).toContain('"status" = $3')
  expect(compiled.sql).toContain(
    '"id" in (select "initiative_id" from "initiative_tag" where "tag_id" = $4)'
  )
  expect(compiled.sql).toContain('order by "updated_at" desc, "id" asc limit $5 offset $6')
  expect(compiled.parameters).toEqual(['trusted', 'hat', 'paused', 'tag', 201, 200])
  await db.destroy()
})
