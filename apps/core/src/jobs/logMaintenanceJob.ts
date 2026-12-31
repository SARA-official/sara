import { sql } from 'kysely'
import { getDatabase } from '../config/database'

export interface LogMaintenanceResult {
  partitionsCreated: number
  partitionsPurged: string[]
}

export const LOG_PARTITIONED_TABLES = [
  'audit_activity',
  'audit_revisions',
  'interaction_event',
  'interaction_debug',
] as const

export const LEDGER_PARTITIONED_TABLES = ['heartbeat_tick_health'] as const
export type LedgerPartitionedTable = (typeof LEDGER_PARTITIONED_TABLES)[number]

export type LogPartitionedTable = (typeof LOG_PARTITIONED_TABLES)[number]

function toMonthStart(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${year}-${month}-01`
}

function addMonths(date: Date, months: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1))
}

export class LogMaintenanceJob {
  private readonly ensuredPartitionKeys = new Set<string>()
  private readonly ensurePartitionPromises = new Map<string, Promise<number>>()
  private readonly ensuredLedgerKeys = new Set<string>()
  private readonly ensureLedgerPromises = new Map<string, Promise<number>>()

  /**
   * Create near-future monthly partitions and apply retention windows.
   * Intended for daily scheduler usage.
   */
  async run(): Promise<LogMaintenanceResult> {
    const partitionsPurged: string[] = []

    const db = getDatabase()
    const partitionsCreated = await this.ensureCurrentPartitions()

    // Purge windows from spec.
    await sql`SELECT drop_partitions_older_than('interaction_debug', 7)`.execute(db)
    partitionsPurged.push('interaction_debug')

    await sql`SELECT drop_partitions_older_than('interaction_event', 90)`.execute(db)
    partitionsPurged.push('interaction_event')

    return {
      partitionsCreated,
      partitionsPurged,
    }
  }

  /**
   * Ensure current and near-future partitions before writing partitioned logs.
   * This protects long-running API/worker processes at month rollover even when
   * the daily maintenance job has not run yet.
   */
  async ensureCurrentPartitions(
    tables: readonly LogPartitionedTable[] = LOG_PARTITIONED_TABLES,
    now = new Date()
  ): Promise<number> {
    const normalizedTables = [...tables].sort()
    const cacheKey = `${toMonthStart(now)}:${normalizedTables.join(',')}`

    if (this.ensuredPartitionKeys.has(cacheKey)) {
      return 0
    }

    const existingPromise = this.ensurePartitionPromises.get(cacheKey)
    if (existingPromise) {
      return existingPromise
    }

    const promise = this.createCurrentAndFuturePartitions(normalizedTables, now)
      .then((partitionsCreated) => {
        this.ensuredPartitionKeys.add(cacheKey)
        return partitionsCreated
      })
      .finally(() => {
        this.ensurePartitionPromises.delete(cacheKey)
      })

    this.ensurePartitionPromises.set(cacheKey, promise)
    return promise
  }

  async ensureCurrentLedgerPartitions(
    tables: readonly LedgerPartitionedTable[] = LEDGER_PARTITIONED_TABLES,
    now = new Date()
  ): Promise<number> {
    const normalizedTables = [...tables].sort()
    const cacheKey = `${toMonthStart(now)}:${normalizedTables.join(',')}`
    if (this.ensuredLedgerKeys.has(cacheKey)) return 0
    const existing = this.ensureLedgerPromises.get(cacheKey)
    if (existing) return existing
    const promise = (async () => {
      const db = getDatabase()
      let count = 0
      for (let offset = 0; offset <= 2; offset += 1) {
        const monthStart = toMonthStart(addMonths(now, offset))
        for (const table of normalizedTables) {
          await sql`SELECT create_monthly_partition_ledger(${table}, ${monthStart}::date)`.execute(db)
          count += 1
        }
      }
      this.ensuredLedgerKeys.add(cacheKey)
      return count
    })().finally(() => this.ensureLedgerPromises.delete(cacheKey))
    this.ensureLedgerPromises.set(cacheKey, promise)
    return promise
  }

  private async createCurrentAndFuturePartitions(
    tables: readonly LogPartitionedTable[],
    now: Date
  ): Promise<number> {
    const db = getDatabase()
    let partitionsCreated = 0

    // Create current + next 2 months.
    for (let monthOffset = 0; monthOffset <= 2; monthOffset += 1) {
      const monthStart = toMonthStart(addMonths(now, monthOffset))
      for (const tableName of tables) {
        await sql`SELECT create_monthly_partition(${tableName}, ${monthStart}::date)`.execute(db)
        partitionsCreated += 1
      }
    }

    return partitionsCreated
  }
}

export const logMaintenanceJob = new LogMaintenanceJob()
