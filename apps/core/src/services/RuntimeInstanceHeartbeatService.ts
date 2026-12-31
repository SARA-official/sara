import { withChatLifecycleCheckout } from '../config/database-connection-scope'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import type { Kysely } from 'kysely'
import { getDatabase, type Database, type RuntimeInstanceRole } from '../config/database'

export type RuntimeInstanceStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'error'

export type RuntimeInstanceHeartbeatInput = {
  runtimeRole: RuntimeInstanceRole
  processName: string
  heartbeatEnabled?: boolean | null
  queues?: string[]
  config?: Record<string, unknown>
  refreshIntervalMs?: number
  instanceId?: string
}

type EventLoopDelayMonitor = Pick<IntervalHistogram, 'enable' | 'disable' | 'percentile' | 'max' | 'reset'>

type RuntimeInstanceHeartbeatDependencies = {
  db?: Kysely<Database>
  now?: () => Date
  createEventLoopDelayMonitor?: () => EventLoopDelayMonitor
}

const DEFAULT_REFRESH_INTERVAL_MS = 30_000
const EVENT_LOOP_LOG_INTERVAL_MS = 60_000
const MAX_SAFE_ERROR_LENGTH = 280
const SECRET_PATTERN =
  /(access[_-]?token|refresh[_-]?token|password|secret|client[_-]?secret|authorization|api[_-]?key)["'=:\s]+[^,\s}]+/gi

const CAPABILITY_REGISTRY_ROOT_SEGMENTS = [
  ['toolbroker', 'adapters'],
  ['toolbroker', 'capabilities'],
] as const

let capabilityRegistryDigestCache: string | null | undefined

function collectRegistryTypeScriptFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...collectRegistryTypeScriptFiles(path))
    if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.spec.ts')
    ) {
      files.push(path)
    }
  }
  return files.sort()
}

function findCapabilityRegistryAppRoot(): string | null {
  let directory = __dirname
  for (let depth = 0; depth < 5; depth += 1) {
    if (
      CAPABILITY_REGISTRY_ROOT_SEGMENTS.every(segments =>
        existsSync(join(directory, 'src', ...segments))
      )
    ) {
      return directory
    }
    directory = join(directory, '..')
  }
  return null
}

/**
 * Content digest of the capability registry sources, the same form `write-runtime-build-metadata.ts`
 * writes for bundles. Source-mode runtimes have no manifest, so the environment branch computes it
 * from the tree it runs; the registry cannot change while the process runs, hence the cache.
 */
export function getCapabilityRegistryDigest(): string | null {
  if (capabilityRegistryDigestCache !== undefined) return capabilityRegistryDigestCache
  const appRoot = findCapabilityRegistryAppRoot()
  if (!appRoot) {
    capabilityRegistryDigestCache = null
    return null
  }
  const hash = createHash('sha256')
  for (const segments of CAPABILITY_REGISTRY_ROOT_SEGMENTS) {
    for (const file of collectRegistryTypeScriptFiles(join(appRoot, 'src', ...segments))) {
      hash.update(relative(appRoot, file))
      hash.update('\0')
      hash.update(readFileSync(file))
      hash.update('\0')
    }
  }
  capabilityRegistryDigestCache = hash.digest('hex')
  return capabilityRegistryDigestCache
}

export function getRuntimeBuildMetadata(): {
  service_version: string
  build_commit: string
  build_time: string | null
  build_dirty: boolean | null
  capability_registry_digest: string | null
  metadata_source: 'bundle_manifest' | 'environment' | 'unknown'
} {
  try {
    const manifestPath =
      process.env.SARA_BUILD_METADATA_PATH || join(__dirname, 'runtime-build-metadata.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    if (
      manifest.schema === 'sara.runtime-build-metadata.v1' &&
      typeof manifest.service_version === 'string' &&
      typeof manifest.build_commit === 'string' &&
      typeof manifest.build_time === 'string'
    ) {
      return {
        service_version: manifest.service_version,
        build_commit: manifest.build_commit,
        build_time: manifest.build_time,
        build_dirty: typeof manifest.build_dirty === 'boolean' ? manifest.build_dirty : null,
        capability_registry_digest:
          typeof manifest.capability_registry_digest === 'string'
            ? manifest.capability_registry_digest
            : null,
        metadata_source: 'bundle_manifest',
      }
    }
  } catch {
    // Source-mode runtimes do not have a colocated immutable build manifest.
  }

  const hasEnvironmentMetadata = Boolean(
    process.env.BUILD_COMMIT ||
    process.env.GIT_COMMIT_SHA ||
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.BUILD_TIME ||
    process.env.BUILD_TIMESTAMP
  )
  return {
    service_version: process.env.SERVICE_VERSION || '1.0.0',
    build_commit:
      process.env.BUILD_COMMIT ||
      process.env.GIT_COMMIT_SHA ||
      process.env.VERCEL_GIT_COMMIT_SHA ||
      'unknown',
    build_time: process.env.BUILD_TIME || process.env.BUILD_TIMESTAMP || null,
    build_dirty: null,
    capability_registry_digest: getCapabilityRegistryDigest(),
    metadata_source: hasEnvironmentMetadata ? 'environment' : 'unknown',
  }
}

function uniqueQueues(queues: string[] | undefined): string[] {
  return Array.from(new Set((queues ?? []).map((queue) => queue.trim()).filter(Boolean))).sort()
}

export function sanitizeRuntimeHeartbeatError(error: unknown): {
  errorClass: string | null
  messageSafe: string | null
} {
  if (error == null) {
    return { errorClass: null, messageSafe: null }
  }

  const errorClass =
    error instanceof Error
      ? error.name || 'Error'
      : typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name || 'Error')
        : typeof error

  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : String(error)

  const messageSafe = rawMessage
    .replace(SECRET_PATTERN, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SAFE_ERROR_LENGTH)

  return {
    errorClass: errorClass.slice(0, 120),
    messageSafe: messageSafe || null,
  }
}

export class RuntimeInstanceHeartbeatService {
  private readonly db: Kysely<Database>
  private readonly now: () => Date
  private readonly createEventLoopDelayMonitor: () => EventLoopDelayMonitor
  private readonly input: Required<
    Pick<RuntimeInstanceHeartbeatInput, 'runtimeRole' | 'processName' | 'refreshIntervalMs'>
  > &
    Omit<RuntimeInstanceHeartbeatInput, 'runtimeRole' | 'processName' | 'refreshIntervalMs'>
  private readonly hostname: string
  private readonly pid: number
  private readonly instanceId: string
  private interval: NodeJS.Timeout | null = null
  private startedAt: Date | null = null
  private eventLoopDelay: EventLoopDelayMonitor | null = null
  private lastEventLoopLogAt = 0

  constructor(
    input: RuntimeInstanceHeartbeatInput,
    dependencies: RuntimeInstanceHeartbeatDependencies = {}
  ) {
    this.db = dependencies.db ?? getDatabase()
    this.now = dependencies.now ?? (() => new Date())
    this.createEventLoopDelayMonitor = dependencies.createEventLoopDelayMonitor ?? monitorEventLoopDelay
    this.hostname = os.hostname()
    this.pid = process.pid
    this.instanceId =
      input.instanceId ??
      `${input.runtimeRole}:${input.processName}:${this.hostname}:${this.pid}:${randomUUID()}`
    this.input = {
      ...input,
      refreshIntervalMs: input.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS,
    }
  }

  getRuntimeInstanceId(): string {
    return this.instanceId
  }

  async start(): Promise<void> {
    if (this.interval) {
      return
    }

    this.startedAt = this.now()
    try {
      await this.writeStatus('starting')
      await this.writeStatus('running')
      if (this.input.runtimeRole === 'core_worker') {
        try {
          this.eventLoopDelay = this.createEventLoopDelayMonitor()
          this.eventLoopDelay.enable()
          this.lastEventLoopLogAt = this.now().getTime()
        } catch (error) {
          try { this.eventLoopDelay?.disable() } catch { /* Optional probe cleanup. */ }
          this.eventLoopDelay = null
          try {
            console.warn('[runtime-heartbeat] event-loop probe failed', sanitizeRuntimeHeartbeatError(error))
          } catch { /* Optional diagnostics must not prevent startup. */ }
        }
      }

      this.interval = setInterval(() => {
        void this.refresh().catch((error) => {
          const safe = sanitizeRuntimeHeartbeatError(error)
          console.warn('[runtime-heartbeat] refresh failed', safe)
        })
      }, this.input.refreshIntervalMs)
      this.interval.unref?.()
    } catch (error) {
      try { this.eventLoopDelay?.disable() } catch { /* Preserve the startup failure. */ }
      this.eventLoopDelay = null
      throw error
    }
  }

  async refresh(): Promise<void> {
    const nowMs = this.now().getTime()
    if (this.eventLoopDelay && nowMs - this.lastEventLoopLogAt >= EVENT_LOOP_LOG_INTERVAL_MS) {
      this.lastEventLoopLogAt = nowMs
      try {
        console.info('[runtime-heartbeat] event-loop lag', {
          instance_id: this.instanceId,
          process_name: this.input.processName,
          event_loop_delay_ms: {
            p50: this.eventLoopDelay.percentile(50) / 1_000_000,
            p99: this.eventLoopDelay.percentile(99) / 1_000_000,
            max: this.eventLoopDelay.max / 1_000_000,
          },
        })
        this.eventLoopDelay.reset()
      } catch (error) {
        try {
          console.warn('[runtime-heartbeat] event-loop probe failed', sanitizeRuntimeHeartbeatError(error))
        } catch { /* Optional diagnostics must not prevent the heartbeat write. */ }
      }
    }
    await this.writeStatus('running')
  }

  async markError(error: unknown): Promise<void> {
    const safe = sanitizeRuntimeHeartbeatError(error)
    await this.writeStatus('error', {
      last_error_class: safe.errorClass,
      last_error_message_safe: safe.messageSafe,
    })
  }

  async stop(): Promise<void> {
    if (this.interval) {
      clearInterval(this.interval)
      this.interval = null
    }
    try { this.eventLoopDelay?.disable() } catch (error) {
      try {
        console.warn('[runtime-heartbeat] event-loop probe failed', sanitizeRuntimeHeartbeatError(error))
      } catch { /* Optional diagnostics must not prevent shutdown. */ }
    }
    this.eventLoopDelay = null

    if (!this.startedAt) {
      return
    }

    await this.writeStatus('stopping')
    await this.writeStatus('stopped', { stopped_at: this.now() })
  }

  private async writeStatus(
    status: RuntimeInstanceStatus,
    extra: Partial<{
      last_error_class: string | null
      last_error_message_safe: string | null
      stopped_at: Date | null
    }> = {}
  ): Promise<void> {
    const timestamp = this.now()
    const startedAt = this.startedAt ?? timestamp
    const row = {
      instance_id: this.instanceId,
      runtime_role: this.input.runtimeRole,
      process_name: this.input.processName,
      hostname: this.hostname,
      pid: this.pid,
      started_at: startedAt,
      last_seen_at: timestamp,
      status,
      heartbeat_enabled: this.input.heartbeatEnabled ?? null,
      queues: uniqueQueues(this.input.queues),
      config: {
        ...getRuntimeBuildMetadata(),
        ...(this.input.config ?? {}),
      },
      last_error_class: extra.last_error_class ?? null,
      last_error_message_safe: extra.last_error_message_safe ?? null,
      stopped_at: extra.stopped_at ?? null,
      updated_at: timestamp,
    }

    await withChatLifecycleCheckout(() => this.db
      .insertInto('runtime_instance_heartbeat')
      .values({
        ...row,
        created_at: timestamp,
      })
      .onConflict((oc) =>
        oc.column('instance_id').doUpdateSet({
          runtime_role: row.runtime_role,
          process_name: row.process_name,
          hostname: row.hostname,
          pid: row.pid,
          started_at: row.started_at,
          last_seen_at: row.last_seen_at,
          status: row.status,
          heartbeat_enabled: row.heartbeat_enabled,
          queues: row.queues,
          config: row.config,
          last_error_class: row.last_error_class,
          last_error_message_safe: row.last_error_message_safe,
          stopped_at: row.stopped_at,
          updated_at: row.updated_at,
        })
      )
      .execute())
  }
}

export function createRuntimeInstanceHeartbeat(
  input: RuntimeInstanceHeartbeatInput
): RuntimeInstanceHeartbeatService {
  return new RuntimeInstanceHeartbeatService(input)
}
