import { Kysely, type Compilable, type CompiledQuery, type QueryId, type QueryResult } from 'kysely'
import type { Database } from '../../../../config/database'
import { classifyDatabaseQuery, executeReadOnlyDatabaseQuery } from '../../../../config/database-query-access'
import {
  inspectAgentRuntimeDurabilitySchema,
  type AgentRuntimeSchemaInspection,
} from '../../runtime/schemaReadiness'
import { currentStepTimingsSnapshot, recordStepTiming } from '../../runtime/stepTimings'

type ReadinessDatabase = Pick<Kysely<Database>, 'executeQuery' | 'selectFrom'>
const schemaQueries = new WeakMap<object, Map<string, Promise<QueryResult<unknown>>>>()
const durabilityInspections = new WeakMap<object, Promise<AgentRuntimeSchemaInspection>>()

function count(metric: string): void {
  const key = `context.discovery.capabilities_schema_${metric}`
  recordStepTiming(key, (currentStepTimingsSnapshot()[key] ?? 0) + 1)
}

function elapsed(start: number): void {
  const key = 'context.discovery.capabilities_schema_probe_ms'
  recordStepTiming(key, (currentStepTimingsSnapshot()[key] ?? 0) + performance.now() - start)
}

/**
 * Process-lifetime catalog DATA only: the existing positive schema-probe grammar owns admission.
 * No query with parameters, table data, policy decisions, rollout state, or current time is cached.
 * A deploy restarts the process; transactions and injected repositories retain their exact reads.
 * The settings reader is deliberately the original bound method, never part of this cache.
 */
export function createChatCapabilitySchemaDatabase(db: Kysely<Database>): ReadinessDatabase {
  for (const metric of ['hit', 'miss', 'bypass', 'probe_calls', 'durability_probe_calls', 'probe_errors', 'probe_ms']) {
    const key = `context.discovery.capabilities_schema_${metric}`
    recordStepTiming(key, currentStepTimingsSnapshot()[key] ?? 0)
  }
  const executeQuery = async <R>(
    input: CompiledQuery<R> | Compilable<R>, queryId?: QueryId
  ): Promise<QueryResult<R>> => {
    const query = 'compile' in input ? input.compile() : input
    if (!(db instanceof Kysely) || db.isTransaction ||
        classifyDatabaseQuery(query).kind !== 'schema_probe') {
      count('bypass')
      return db.executeQuery(input, queryId)
    }
    let entries = schemaQueries.get(db)
    if (!entries) schemaQueries.set(db, entries = new Map())
    let pending = entries.get(query.sql)
    if (pending) {
      count('hit')
    } else {
      count('miss')
      count('probe_calls')
      const started = performance.now()
      pending = executeReadOnlyDatabaseQuery(db, query as CompiledQuery<unknown>).catch(error => {
        // A failed probe is unknown, never a process-lifetime missing-schema verdict.
        entries!.delete(query.sql)
        count('probe_errors')
        throw error
      }).finally(() => elapsed(started))
      entries.set(query.sql, pending)
    }
    // Each caller owns its result; no readiness consumer can mutate another turn's schema facts.
    return structuredClone(await pending) as QueryResult<R>
  }
  return { executeQuery, selectFrom: db.selectFrom.bind(db) }
}

/** Reuse the canonical census, preserving its missing-requirement diagnostics and activation gate. */
export async function inspectChatCapabilityDurabilitySchema(
  db: Kysely<Database>
): Promise<AgentRuntimeSchemaInspection> {
  if (!(db instanceof Kysely) || db.isTransaction) return inspectAgentRuntimeDurabilitySchema(db)
  let pending = durabilityInspections.get(db)
  if (pending) {
    count('hit')
  } else {
    count('miss')
    count('durability_probe_calls')
    const started = performance.now()
    pending = inspectAgentRuntimeDurabilitySchema(db).catch(error => {
      durabilityInspections.delete(db)
      count('probe_errors')
      throw error
    }).finally(() => elapsed(started))
    durabilityInspections.set(db, pending)
  }
  return structuredClone(await pending)
}
