import { randomUUID } from 'node:crypto'

import { CANONICAL_APPLICATION_ROUTES, COMPATIBILITY_ROUTE_ALIASES } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../config/database'

export type CompatibilityResult = 'redirected' | 'served' | 'rejected' | 'not_found'

export interface CompatibilityEventInput {
  tenantId: string | null
  actorUserId: string | null
  sourceKind: 'route'
  sourceId: string
  targetId: string
  clientVersion: string
  result: CompatibilityResult
  failureCode?: string | null
  requestId?: string | null
}

export interface CompatibilitySummaryRow {
  sourceKind: 'route' | 'api' | 'setting_key'
  sourceId: string
  targetId: string
  clientVersion: string
  result: CompatibilityResult
  eventCount: number
  lastUsedAt: Date
}

export interface CompatibilityTelemetryRepository {
  insert(input: CompatibilityEventInput & { id: string }): Promise<void>
  summarize(input: { from: Date; to: Date }): Promise<CompatibilitySummaryRow[]>
}

const routeAliasById = new Map(COMPATIBILITY_ROUTE_ALIASES.map((entry) => [entry.id, entry]))
const canonicalRouteIds = new Set<string>(CANONICAL_APPLICATION_ROUTES.map((entry) => entry.id))
const identifierPattern = /^[a-z][a-z0-9._:-]{1,119}$/u
const failureCodePattern = /^[A-Z][A-Z0-9_]{1,79}$/u

export class CompatibilityTelemetryValidationError extends Error {
  readonly code = 'INVALID_COMPATIBILITY_EVENT'
}

function boundedIdentifier(value: string, label: string): string {
  const normalized = value.trim()
  if (!identifierPattern.test(normalized)) {
    throw new CompatibilityTelemetryValidationError(`${label} is not a registered identifier`)
  }
  return normalized
}

class KyselyCompatibilityTelemetryRepository implements CompatibilityTelemetryRepository {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async insert(input: CompatibilityEventInput & { id: string }): Promise<void> {
    await sql`
      INSERT INTO compatibility_access_event (
        id, tenant_id, actor_user_id, source_kind, source_id, target_id,
        client_version, result, failure_code, request_id
      ) VALUES (
        ${input.id}::uuid,
        ${input.tenantId}::uuid,
        ${input.actorUserId}::uuid,
        ${input.sourceKind},
        ${input.sourceId},
        ${input.targetId},
        ${input.clientVersion},
        ${input.result},
        ${input.failureCode ?? null},
        ${input.requestId ?? null}
      )
    `.execute(this.db)
  }

  async summarize(input: { from: Date; to: Date }): Promise<CompatibilitySummaryRow[]> {
    const result = await sql<{
      source_kind: CompatibilitySummaryRow['sourceKind']
      source_id: string
      target_id: string
      client_version: string
      result: CompatibilityResult
      event_count: string | number | bigint
      last_used_at: Date
    }>`
      SELECT
        source_kind,
        source_id,
        target_id,
        client_version,
        result,
        COUNT(*) AS event_count,
        MAX(created_at) AS last_used_at
      FROM compatibility_access_event
      WHERE created_at >= ${input.from}
        AND created_at < ${input.to}
      GROUP BY source_kind, source_id, target_id, client_version, result
      ORDER BY source_kind, source_id, target_id, client_version, result
    `.execute(this.db)

    return result.rows.map((row) => ({
      sourceKind: row.source_kind,
      sourceId: row.source_id,
      targetId: row.target_id,
      clientVersion: row.client_version,
      result: row.result,
      eventCount: Number(row.event_count),
      lastUsedAt: row.last_used_at,
    }))
  }
}

export class CompatibilityTelemetryService {
  constructor(
    private readonly repository: CompatibilityTelemetryRepository = new KyselyCompatibilityTelemetryRepository()
  ) {}

  async record(input: CompatibilityEventInput): Promise<string> {
    const sourceId = boundedIdentifier(input.sourceId, 'source_id')
    const targetId = boundedIdentifier(input.targetId, 'target_id')
    const routeAlias = routeAliasById.get(sourceId)
    if (!routeAlias || routeAlias.targetRouteId !== targetId || !canonicalRouteIds.has(targetId)) {
      throw new CompatibilityTelemetryValidationError(
        'source_id and target_id must match the canonical compatibility registry'
      )
    }
    const clientVersion = input.clientVersion.trim()
    if (clientVersion.length < 1 || clientVersion.length > 80) {
      throw new CompatibilityTelemetryValidationError('client_version is invalid')
    }
    const failureCode = input.failureCode?.trim() || null
    if (failureCode && !failureCodePattern.test(failureCode)) {
      throw new CompatibilityTelemetryValidationError('failure_code is invalid')
    }

    const id = randomUUID()
    await this.repository.insert({
      ...input,
      id,
      sourceId,
      targetId,
      clientVersion,
      failureCode,
    })
    return id
  }

  async summarize(input: { from: Date; to: Date }): Promise<CompatibilitySummaryRow[]> {
    return this.repository.summarize(input)
  }
}

export const compatibilityTelemetryService = new CompatibilityTelemetryService()
