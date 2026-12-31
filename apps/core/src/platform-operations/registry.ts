import type {
  PlatformOperationCategory,
  PlatformOperationFutureAction,
  PlatformOperationRegistryEntry,
  PlatformOperationScope,
} from './types'

const restartWorker: PlatformOperationFutureAction = {
  id: 'restart_worker',
  label: 'Restart worker',
  risk: 'high',
  requiresApproval: true,
  implemented: false,
}

const retryFailed: PlatformOperationFutureAction = {
  id: 'retry_failed',
  label: 'Retry failed work',
  risk: 'medium',
  requiresApproval: true,
  implemented: false,
}

const continueImport: PlatformOperationFutureAction = {
  id: 'continue_import',
  label: 'Continue import',
  risk: 'medium',
  requiresApproval: true,
  implemented: false,
}

const reconnectAccount: PlatformOperationFutureAction = {
  id: 'reconnect_account',
  label: 'Reconnect account',
  risk: 'medium',
  requiresApproval: true,
  implemented: false,
}

const pauseProcessing: PlatformOperationFutureAction = {
  id: 'pause_processing',
  label: 'Pause processing',
  risk: 'high',
  requiresApproval: true,
  implemented: false,
}

const resumeProcessing: PlatformOperationFutureAction = {
  id: 'resume_processing',
  label: 'Resume processing',
  risk: 'medium',
  requiresApproval: true,
  implemented: false,
}

const clearStaleActiveJob: PlatformOperationFutureAction = {
  id: 'clear_stale_active_job',
  label: 'Clear stale active job',
  risk: 'high',
  requiresApproval: true,
  implemented: false,
}

const releaseExpiredLease: PlatformOperationFutureAction = {
  id: 'release_expired_lease',
  label: 'Release expired lease',
  risk: 'high',
  requiresApproval: true,
  implemented: false,
}

const markAbandoned: PlatformOperationFutureAction = {
  id: 'mark_abandoned',
  label: 'Mark abandoned',
  risk: 'critical',
  requiresApproval: true,
  implemented: false,
}

export const platformOperationsRegistry: PlatformOperationRegistryEntry[] = [
  {
    id: 'runtime.web',
    label: 'Web runtime',
    description: 'Next.js frontend process serving the public app on the canonical web port.',
    scope: 'platform',
    category: 'runtime',
    ownerService: 'PM2 sara-web / apps/web',
    currentApiSurfaces: ['/health', '/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['runtime.web'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [],
    notes:
      'Future admin UI should show status only; restarts remain operator-controlled until an approved action path exists.',
  },
  {
    id: 'runtime.core',
    label: 'Core API runtime',
    description: 'Fastify backend API process and the canonical owner of business behavior.',
    scope: 'platform',
    category: 'runtime',
    ownerService: 'PM2 sara-core-dev / apps/core',
    currentApiSurfaces: ['/health', '/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['runtime.core'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [],
    notes:
      'A green health response proves connectivity only; process ledgers and queues still decide operational state.',
  },
  {
    id: 'runtime.worker',
    label: 'Core worker runtime',
    description: 'BullMQ and Heartbeat worker process that advances background work.',
    scope: 'platform',
    category: 'runtime',
    ownerService: 'PM2 sara-core-worker-dev / apps/core/src/workers',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['runtime.worker'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [restartWorker],
    notes:
      'Restart must stay explicit because queued work, leases, and active jobs can disagree after overload.',
  },
  {
    id: 'runtime.redis',
    label: 'Redis and BullMQ',
    description: 'Queue transport and job state for asynchronous processing.',
    scope: 'platform',
    category: 'runtime',
    ownerService: 'Redis / BullMQ',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['runtime.redis'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'read_only_now',
    futureActions: [clearStaleActiveJob],
    notes:
      'The registry should not expose raw job payloads; only counts and sanitized state belong in admin surfaces.',
  },
  {
    id: 'runtime.postgres',
    label: 'Postgres runtime',
    description: 'Primary durable data store and RLS boundary for tenant data.',
    scope: 'platform',
    category: 'runtime',
    ownerService: 'Postgres / Kysely database service',
    currentApiSurfaces: ['/health', '/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['runtime.postgres'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'read_only_now',
    futureActions: [],
    notes:
      'Runtime paths must keep using the restricted app role; privileged DB operations are outside this registry.',
  },
  {
    id: 'runtime.caddy',
    label: 'Caddy proxy',
    description: 'Public domain routing to web, core, auth, and storage-compatible endpoints.',
    scope: 'platform',
    category: 'runtime',
    ownerService: 'Caddy',
    currentApiSurfaces: [],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['runtime.caddy'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'read_only_now',
    futureActions: [],
    notes:
      'Proxy changes should remain manual/operator owned until a deployment-control system exists.',
  },
  {
    id: 'heartbeat.scheduler',
    label: 'Heartbeat scheduler',
    description: 'Periodic background scheduler that dispatches registered lanes.',
    scope: 'platform',
    category: 'heartbeat',
    ownerService: 'Heartbeat tick worker',
    currentApiSurfaces: ['/api/heartbeat/health', '/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['heartbeat.tick'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [pauseProcessing, resumeProcessing],
    notes:
      'The intended cadence is one canonical Heartbeat tick every 60 seconds; ad-hoc cron-like behavior should be converged here.',
  },
  {
    id: 'heartbeat.connector_fetch',
    label: 'Connector fetch lane',
    description: 'Near-live provider account polling for enabled integration accounts.',
    scope: 'account',
    category: 'heartbeat',
    ownerService: 'Connector fetch executor',
    currentApiSurfaces: ['/api/processes/overview', '/api/integrations/*/status'],
    currentUiSurfaces: ['/operations/processes', '/settings/integrations'],
    relatedProcessFamilies: ['heartbeat.connector_fetch'],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [reconnectAccount, releaseExpiredLease],
    notes: 'Future controls must distinguish account reconnection from platform worker recovery.',
  },
  {
    id: 'heartbeat.feed_materialize',
    label: 'Feed materialization lane',
    description: 'Builds prepared feed rows from email and communication inputs.',
    scope: 'tenant',
    category: 'communication',
    ownerService: 'Feed materialize executor',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['heartbeat.feed_materialize', 'email.prepared_feed'],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [retryFailed, releaseExpiredLease],
    notes:
      'This lane was a load source during Winfred onboarding and should be visible before being actionable.',
  },
  {
    id: 'heartbeat.asset_extract',
    label: 'Asset extraction lane',
    description: 'Dispatches native text extraction and OCR jobs from asset processing ledgers.',
    scope: 'tenant',
    category: 'asset',
    ownerService: 'AssetExtractLane / AssetService',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['heartbeat.asset_extract', 'asset.extract', 'asset.processing'],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [retryFailed, releaseExpiredLease, pauseProcessing, resumeProcessing],
    notes: 'Admin UI should show job_type breakdown before exposing any recovery controls.',
  },
  {
    id: 'heartbeat.object_enrich',
    label: 'Object enrichment lane',
    description: 'Runs deterministic and AI-backed enrichment jobs for prepared objects.',
    scope: 'tenant',
    category: 'knowledge',
    ownerService: 'Object enrich executor / object_enrichment_job',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes', '/operations/capabilities'],
    relatedProcessFamilies: ['heartbeat.object_enrich', 'knowledge.job'],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [retryFailed, releaseExpiredLease],
    notes:
      'Do not conflate object enrichment backlog with provider imports; it is downstream processing.',
  },
  {
    id: 'import.email',
    label: 'Email imports',
    description: 'Explicit user-triggered historical email imports and their durable sync runs.',
    scope: 'account',
    category: 'import',
    ownerService: 'Import services / sync_run',
    currentApiSurfaces: ['/api/integrations/*/sync', '/api/processes/overview'],
    currentUiSurfaces: ['/operations/imports', '/operations/processes'],
    relatedProcessFamilies: ['import.email', 'import.google', 'import.imap', 'import.microsoft'],
    supportsTenantScope: true,
    visibility: 'tenant_admin_visible',
    mode: 'future_actionable',
    futureActions: [continueImport, retryFailed, reconnectAccount],
    notes: 'Future admin views should separate selected-account imports from all-account imports.',
  },
  {
    id: 'import.contacts',
    label: 'Contact imports',
    description: 'Contact candidate import, review, and acceptance pipeline.',
    scope: 'tenant',
    category: 'import',
    ownerService: 'Contact import services',
    currentApiSurfaces: ['/api/contacts/import', '/api/processes/overview'],
    currentUiSurfaces: ['/contacts/import'],
    relatedProcessFamilies: ['import.contacts'],
    supportsTenantScope: true,
    visibility: 'tenant_admin_visible',
    mode: 'read_only_now',
    futureActions: [],
    notes:
      'Contact lookup refresh should eventually be triggered after contacts are added, but not from this registry slice.',
  },
  {
    id: 'import.calendar',
    label: 'Calendar imports',
    description: 'Calendar sync and calendar-derived communication objects.',
    scope: 'account',
    category: 'import',
    ownerService: 'Calendar integration services',
    currentApiSurfaces: ['/api/integrations/*/sync', '/api/processes/overview'],
    currentUiSurfaces: ['/operations/imports', '/settings/integrations'],
    relatedProcessFamilies: ['import.calendar'],
    supportsTenantScope: true,
    visibility: 'tenant_admin_visible',
    mode: 'future_actionable',
    futureActions: [retryFailed, reconnectAccount],
    notes: 'Calendar import state should not be shown as email import progress.',
  },
  {
    id: 'asset.processing',
    label: 'Asset processing backlog',
    description:
      'Attachment ingest, image transforms, OCR, PDF previews, and text extraction jobs.',
    scope: 'tenant',
    category: 'asset',
    ownerService: 'DamJobRunnerService / AssetService',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['asset.processing', 'asset.extract'],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [retryFailed, pauseProcessing, resumeProcessing, markAbandoned],
    notes:
      'The API process currently owns part of this work; future cleanup should move all heavy processing behind worker/Heartbeat ownership.',
  },
  {
    id: 'knowledge.jobs',
    label: 'Knowledge jobs',
    description: 'Knowledge refresh and embedding-related job processing.',
    scope: 'tenant',
    category: 'knowledge',
    ownerService: 'KnowledgeJobService / learner worker',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes', '/operations/runtime'],
    relatedProcessFamilies: ['knowledge.job', 'embedding.registry', 'learner.job'],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [retryFailed, pauseProcessing, resumeProcessing],
    notes: 'Keep generated knowledge state separate from source import completeness.',
  },
  {
    id: 'communication.rebuild',
    label: 'Communication rebuild',
    description: 'Rebuilds communication projections and threads from imported source material.',
    scope: 'tenant',
    category: 'communication',
    ownerService: 'CommunicationRebuildJobService',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes', '/operations/communication'],
    relatedProcessFamilies: ['communication.rebuild', 'email.thread_refresh'],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'future_actionable',
    futureActions: [retryFailed, pauseProcessing, resumeProcessing],
    notes:
      'Thread refresh can lag behind raw email import; admin views must present that as downstream state.',
  },
  {
    id: 'admin.tenant_pressure',
    label: 'Tenant pressure summary',
    description:
      'Cross-tenant operational pressure: import size, backlog, failures, and oldest pending work.',
    scope: 'tenant',
    category: 'admin',
    ownerService: 'ProcessOverviewService',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: [
      'import.email',
      'asset.processing',
      'knowledge.job',
      'communication.rebuild',
    ],
    supportsTenantScope: true,
    visibility: 'platform_admin_only',
    mode: 'read_only_now',
    futureActions: [],
    notes: 'This is the natural bridge from the registry to a future over-tenant admin panel.',
  },
  {
    id: 'legacy.one_off_imports',
    label: 'Legacy one-off imports',
    description:
      'Stopped or transitional PM2 one-off import helpers retained for audit visibility.',
    scope: 'platform',
    category: 'legacy',
    ownerService: 'PM2 one-off scripts',
    currentApiSurfaces: ['/api/processes/overview'],
    currentUiSurfaces: ['/operations/processes'],
    relatedProcessFamilies: ['legacy.one_off_gmail_continue', 'legacy.one_off_imap_continue'],
    supportsTenantScope: false,
    visibility: 'platform_admin_only',
    mode: 'deprecated',
    futureActions: [markAbandoned],
    notes:
      'Do not build new controls against one-off helpers; move remaining behavior into the canonical import/Heartbeat paths.',
  },
]

export function getPlatformOperationsRegistry(): PlatformOperationRegistryEntry[] {
  return platformOperationsRegistry
}

export function summarizePlatformOperationsRegistry(entries: PlatformOperationRegistryEntry[]) {
  const byCategory = emptyCountMap<PlatformOperationCategory>([
    'runtime',
    'heartbeat',
    'import',
    'asset',
    'knowledge',
    'communication',
    'admin',
    'legacy',
  ])
  const byScope = emptyCountMap<PlatformOperationScope>(['platform', 'tenant', 'account', 'object'])
  let futureActionable = 0

  for (const entry of entries) {
    byCategory[entry.category] += 1
    byScope[entry.scope] += 1
    if (entry.mode === 'future_actionable') {
      futureActionable += 1
    }
  }

  return {
    total: entries.length,
    by_category: byCategory,
    by_scope: byScope,
    future_actionable: futureActionable,
  }
}

function emptyCountMap<T extends string>(keys: readonly T[]): Record<T, number> {
  return keys.reduce(
    (acc, key) => {
      acc[key] = 0
      return acc
    },
    {} as Record<T, number>
  )
}
