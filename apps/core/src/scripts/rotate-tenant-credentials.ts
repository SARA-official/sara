import { sql } from 'kysely'

import { closeDatabase, getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { CredentialStoreSchemaCensus } from '../services/credential-encryption/CredentialStoreSchemaCensus'
import { CredentialReencryptionService } from '../services/credential-encryption/CredentialReencryptionService'
import { KyselyGeneralCredentialReencryptionRepository, parseGeneralCredentialEnvelope, type GeneralCredentialStoreKey } from '../services/credential-encryption/GeneralCredentialReencryptionAdapter'
import { KyselyTenantApiKeyReencryptionRepository, type ApiKeyCiphertextStoreKey } from '../services/credential-encryption/TenantApiKeyReencryptionAdapter'
import { createCredentialReencryptionAdapter } from '../services/credential-encryption/createCredentialReencryptionAdapter'
import { credentialStore } from '../services/credential-encryption/storeInventory'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const REVIEWER_KEY_ENVELOPE_STORE = 'review_reviewer_key_envelope.private_key'
const CHANGE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/# -]{2,119}$/u

export interface CredentialRotationOperatorOptions {
  storeKey: string
  sourceKeyVersion: string
  targetKeyVersion: string
  tenantId: string | null
  allTenants: boolean
  actorId: string | null
  changeRef: string | null
  runId: string | null
  limit: number
  includeInactive: boolean
  execute: boolean
  confirmation: string | null
  platformRowCount?: number | null
  platformRowCountSource?: string | null
  quarantineCounts?: Record<string, number>
  quarantineCountSource?: string | null
}

function readOption(argv: string[], name: string): string | null {
  const inline = argv.find((argument) => argument.startsWith(`--${name}=`))
  if (inline) return inline.slice(name.length + 3).trim() || null
  const index = argv.indexOf(`--${name}`)
  return index >= 0 ? argv[index + 1]?.trim() || null : null
}

function requireOption(argv: string[], name: string): string {
  const value = readOption(argv, name)
  if (!value) throw new Error(`--${name} is required`)
  return value
}

export function expectedCredentialRotationConfirmation(
  options: Pick<
    CredentialRotationOperatorOptions,
    'storeKey' | 'sourceKeyVersion' | 'targetKeyVersion' | 'tenantId' | 'allTenants'
  > & { includeInactive?: boolean }
): string {
  const scope = options.allTenants ? 'all-tenants' : `tenant:${options.tenantId}`
  const inactive = options.includeInactive ? ' +inactive' : ''
  return `ROTATE ${options.storeKey} ${options.sourceKeyVersion}->${options.targetKeyVersion} ${scope}${inactive}`
}

export function parseCredentialRotationOperatorArgs(
  argv: string[]
): CredentialRotationOperatorOptions {
  const tenantId = readOption(argv, 'tenant-id')
  const allTenants = argv.includes('--all-tenants')
  if (tenantId && !UUID_PATTERN.test(tenantId)) throw new Error('--tenant-id must be a UUID')
  if (tenantId && allTenants) throw new Error('choose either --tenant-id or --all-tenants')

  const sourceKeyVersion = requireOption(argv, 'source-version')
  const targetKeyVersion = requireOption(argv, 'target-version')
  if (!VERSION_PATTERN.test(sourceKeyVersion) || !VERSION_PATTERN.test(targetKeyVersion)) {
    throw new Error('source and target versions must be bounded version identifiers')
  }
  if (sourceKeyVersion === targetKeyVersion) {
    throw new Error('source and target versions must differ')
  }

  const limit = Number.parseInt(readOption(argv, 'limit') ?? '100', 10)
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error('--limit must be an integer between 1 and 500')
  }
  const actorId = readOption(argv, 'actor-id')
  const runId = readOption(argv, 'run-id')
  if (actorId && !UUID_PATTERN.test(actorId)) throw new Error('--actor-id must be a UUID')
  if (runId && !UUID_PATTERN.test(runId)) throw new Error('--run-id must be a UUID')

  const changeRef = readOption(argv, 'change-ref')
  if (changeRef && !CHANGE_REF_PATTERN.test(changeRef)) {
    throw new Error('--change-ref must be 3-120 bounded non-secret characters')
  }

  const platformCount = readOption(argv, 'platform-row-count')
  const platformSource = readOption(argv, 'platform-row-count-source')
  if (platformSource && !CHANGE_REF_PATTERN.test(platformSource)) {
    throw new Error('--platform-row-count-source must be 3-120 bounded non-secret characters')
  }
  if (platformCount && platformCount !== 'unknown' && !/^(0|[1-9][0-9]*)$/.test(platformCount)) {
    throw new Error('--platform-row-count must be a nonnegative integer or unknown')
  }
  const count = !platformCount || platformCount === 'unknown' ? null : Number(platformCount)
  if (count !== null && (!Number.isSafeInteger(count) || !platformSource)) {
    throw new Error('a safe platform row count requires --platform-row-count-source')
  }
  const quarantineSource = readOption(argv, 'quarantine-count-source')
  if (quarantineSource && !CHANGE_REF_PATTERN.test(quarantineSource)) throw new Error('invalid quarantine count source')
  const quarantineCounts: Record<string, number> = Object.create(null)
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i]
    if (argument !== '--quarantine-count' && !argument.startsWith('--quarantine-count=')) continue
    const entry = argument === '--quarantine-count' ? argv[++i] : argument.slice('--quarantine-count='.length)
    const match = entry?.match(/^([^=]+)=(0|[1-9][0-9]*)$/)
    if (!match || !UUID_PATTERN.test(match[1]) || !Number.isSafeInteger(Number(match[2])) || Object.hasOwn(quarantineCounts, match[1])) {
      throw new Error('--quarantine-count requires a unique tenant UUID=nonnegative integer')
    }
    quarantineCounts[match[1]] = Number(match[2])
  }
  if (Object.keys(quarantineCounts).length && !quarantineSource) throw new Error('quarantine counts require --quarantine-count-source')
  return {
    storeKey: requireOption(argv, 'store'),
    sourceKeyVersion,
    targetKeyVersion,
    tenantId,
    allTenants,
    actorId,
    changeRef,
    runId,
    limit,
    includeInactive: argv.includes('--include-inactive'),
    execute: argv.includes('--execute'),
    confirmation: readOption(argv, 'confirm'),
    platformRowCount: count,
    platformRowCountSource: platformSource,
    quarantineCounts,
    quarantineCountSource: quarantineSource,
  }
}

function usage(): string {
  return [
    'Dry-run plan:',
    '  pnpm -C apps/core security:credentials:rotate -- --store <key> --source-version <v1> --target-version <v2> [--tenant-id <uuid> | --all-tenants] [--include-inactive]',
    '',
    '--include-inactive also rotates inactive rows (default: they are skipped and keep the old version).',
    'Quarantine counts: repeat --quarantine-count <tenant-uuid>=<unresolved-count> with --quarantine-count-source <source>; missing tenants remain unknown.',
    'Platform-scope OAuth rows are not reachable as sara_app; provide --platform-row-count and --platform-row-count-source from a separate privileged count, or they remain unknown.',
    '',
    'Execute one bounded batch:',
    '  add --execute --actor-id <uuid> --change-ref <ticket> --confirm "<exact confirmation>"',
    '',
    'Execution also requires SARA_CREDENTIAL_ROTATION_OPERATOR_ENABLED=true.',
    '',
    `${REVIEWER_KEY_ENVELOPE_STORE} is append-only: the operator only confirms it is empty (read-only) and refuses if it is not.`,
  ].join('\n')
}

/**
 * The reviewer key envelope table is append-only (UPDATE is rejected by trigger), so it cannot be
 * re-encrypted in place. It is accepted only while empty; a populated table needs its own
 * new-envelope-version path and this operator refuses loudly. Read-only row count, no secrets.
 */
async function assertReviewerKeyEnvelopeEmpty(
  options: CredentialRotationOperatorOptions
): Promise<Record<string, unknown>> {
  const store = credentialStore(REVIEWER_KEY_ENVELOPE_STORE)
  return runWithDatabaseTenantContext(
    {
      tenantId: null,
      userId: options.actorId,
      tenantRole: 'platform_admin',
      isPlatformAdmin: true,
    },
    async () => {
      const db = getDatabase()
      await new CredentialStoreSchemaCensus(db).requireReady(store)
      const result = await sql<{ rows: string }>`
        SELECT count(*)::text AS rows FROM public.review_reviewer_key_envelope
      `.execute(db)
      const rows = Number.parseInt(result.rows[0]?.rows ?? '', 10)
      if (!Number.isInteger(rows)) throw new Error('reviewer key envelope row count is unreadable')
      if (rows > 0) {
        throw new Error(
          `${store.key} is populated (${rows} rows) and append-only: it cannot be rotated by this operator, stop and escalate`
        )
      }
      return {
        status: 'nothing_to_rotate',
        mutation: false,
        store_key: store.key,
        rows: 0,
        message: 'empty, nothing to rotate',
      }
    }
  )
}

async function inventoryStore(options: CredentialRotationOperatorOptions): Promise<Record<string, unknown>> {
  if (!options.tenantId && !options.allTenants) throw new Error('dry-run requires --tenant-id or --all-tenants')
  const store = credentialStore(options.storeKey)
  const context = (tenantId: string | null) => ({ tenantId, userId: options.actorId, tenantRole: 'platform_admin', isPlatformAdmin: false })
  const tenants = options.tenantId ? [options.tenantId] : await runWithDatabaseTenantContext(context(null), async () => {
    if (!options.actorId) throw new Error('--all-tenants requires a platform administrator --actor-id')
    const db = getDatabase()
    const authority = await sql<{ allowed: boolean }>`SELECT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = ${options.actorId}::uuid) AS allowed`.execute(db)
    if (!authority.rows[0]?.allowed) throw new Error('actor is not a platform administrator')
    const ids: string[] = []
    let afterId: string | null = null
    for (;;) {
      const page = await sql<{ id: string }>`SELECT id::text FROM public.tenant WHERE (${afterId}::uuid IS NULL OR id > ${afterId}::uuid) ORDER BY id LIMIT ${options.limit}`.execute(db)
      ids.push(...page.rows.map(row => row.id))
      if (page.rows.length < options.limit) return ids
      afterId = page.rows[page.rows.length - 1].id
    }
  })
  const schema = await runWithDatabaseTenantContext(context(null), () => new CredentialStoreSchemaCensus().inspect([store]))
  if (schema[0].state === 'invalid') throw new Error('credential store schema is not ready for inventory')
  const versions: Record<string, number> = Object.create(null)
  const perTenant: Record<string, unknown> = Object.create(null)
  const add = (counts: Record<string, number>, version: string) => { counts[version] = (counts[version] ?? 0) + 1 }
  const version = (value: string | null): string => {
    if (value === null) return 'absent'
    try { return parseGeneralCredentialEnvelope(value)?.keyVersion ?? 'unversioned' }
    catch { return 'invalid-envelope' }
  }
  for (const tenantId of tenants) {
    const counts = await runWithDatabaseTenantContext(context(tenantId), async () => {
      const db = getDatabase()
      const result: Record<string, number> = Object.create(null)
      if (schema[0].state === 'not_deployed') return result
      if (store.domain === 'api_key') return new KyselyTenantApiKeyReencryptionRepository(db, store.key as ApiKeyCiphertextStoreKey).inventory(tenantId, options.limit)
      if (store.key === REVIEWER_KEY_ENVELOPE_STORE || store.deployment === 'optional_historical') {
        let afterId: string | null = null
        const table = sql.table(`public.${store.table}`)
        for (;;) {
          const page = store.key === REVIEWER_KEY_ENVELOPE_STORE
            ? await sql<{ id: string; first: string | null; second: string | null }>`SELECT id::text, wrapping_key_version::text AS first, NULL::text AS second FROM ${table} WHERE tenant_id = ${tenantId}::uuid AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid) ORDER BY id LIMIT ${options.limit}`.execute(db)
            : store.key === 'integration_credentials.tokens'
              ? await sql<{ id: string; first: string | null; second: string | null }>`SELECT id::text, access_token_encrypted AS first, refresh_token_encrypted AS second FROM ${table} WHERE tenant_id = ${tenantId}::uuid AND (access_token_encrypted IS NOT NULL OR refresh_token_encrypted IS NOT NULL) AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid) ORDER BY id LIMIT ${options.limit}`.execute(db)
              : await sql<{ id: string; first: string | null; second: string | null }>`SELECT id::text, secret_ciphertext AS first, NULL::text AS second FROM ${table} WHERE tenant_id = ${tenantId}::uuid AND secret_ciphertext IS NOT NULL AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid) ORDER BY id LIMIT ${options.limit}`.execute(db)
          for (const row of page.rows) {
            if (store.key === REVIEWER_KEY_ENVELOPE_STORE) add(result, row.first ?? 'unversioned')
            else {
              add(result, store.key === 'integration_credentials.tokens' ? JSON.stringify([version(row.first), version(row.second)]) : version(row.first))
            }
          }
          if (page.rows.length < options.limit) return result
          afterId = page.rows[page.rows.length - 1].id
        }
      }
      const repository = new KyselyGeneralCredentialReencryptionRepository(db)
      let afterId: string | null = null
      for (;;) {
        const page = await repository.discover({ storeKey: store.key as GeneralCredentialStoreKey, tenantId, afterId, limit: options.limit })
        for (const row of page.rows) add(result, version(row.ciphertext))
        if (!page.nextCursor) return result
        afterId = page.nextCursor.after_id as string
      }
    })
    for (const [version, count] of Object.entries(counts)) versions[version] = (versions[version] ?? 0) + count
    perTenant[tenantId] = { versions: counts, quarantine_unresolved: options.quarantineCounts?.[tenantId] ?? 'unknown' }
  }
  return {
    status: 'inventory', mutation: false, store_key: store.key, schema: schema[0].state,
    completeness: 'tenant rows only; platform and quarantine counts are separately supplied or unknown',
    versions, tenants: perTenant,
    quarantine_source: options.quarantineCountSource ?? null,
    quarantine_note: 'Externally supplied counts; unknown is not zero. Counts can overlap inventoried rows.',
    platform: store.key === 'integration_oauth_client_config.client_secret'
      ? { count: options.platformRowCount ?? 'unknown', source: options.platformRowCountSource ?? null, note: 'platform rows are not reachable through sara_app' }
      : 'not separately inventoried',
  }
}

export async function runCredentialRotationOperator(
  options: CredentialRotationOperatorOptions
): Promise<Record<string, unknown>> {
  const store = credentialStore(options.storeKey)
  if (!options.execute) return inventoryStore(options)
  if (options.allTenants) throw new Error('--execute --all-tenants is not supported; run explicitly per tenant')
  if (options.storeKey === REVIEWER_KEY_ENVELOPE_STORE) return assertReviewerKeyEnvelopeEmpty(options)
  if (store.disposition !== 'reencrypt') {
    throw new Error('credential store requires provenance reconciliation, not generic rewriting')
  }
  const adapter = createCredentialReencryptionAdapter({
    storeKey: options.storeKey,
    sourceKeyVersion: options.sourceKeyVersion,
    targetKeyVersion: options.targetKeyVersion,
    includeInactive: options.includeInactive,
  })

  if (process.env.SARA_CREDENTIAL_ROTATION_OPERATOR_ENABLED !== 'true') {
    throw new Error('credential rotation operator is disabled')
  }
  if (!options.tenantId && !options.allTenants) {
    throw new Error('--execute requires --tenant-id or explicit --all-tenants')
  }
  if (!options.actorId || !options.changeRef) {
    throw new Error('--execute requires --actor-id and --change-ref')
  }
  if (options.confirmation !== expectedCredentialRotationConfirmation(options)) {
    throw new Error('credential rotation confirmation did not match exactly')
  }

  return runWithDatabaseTenantContext(
    {
      tenantId: options.tenantId,
      userId: options.actorId,
      tenantRole: 'platform_admin',
      isPlatformAdmin: true,
    },
    async () => {
      const service = new CredentialReencryptionService()
      const runId =
        options.runId ??
        (await service.createRun({
          domain: store.domain,
          storeKey: store.key,
          tenantId: options.tenantId,
          sourceKeyVersion: options.sourceKeyVersion,
          targetKeyVersion: options.targetKeyVersion,
          changeRef: options.changeRef!,
          actorId: options.actorId,
        }))
      const result = await service.runBatch({ runId, adapter, limit: options.limit })
      return {
        status: result.status,
        mutation: true,
        run_id: result.runId,
        discovered: result.discovered,
        include_inactive: options.includeInactive,
        migrated: result.migrated,
        this_batch_migrated_active: result.batchMigrated - result.batchMigratedInactive,
        this_batch_migrated_inactive: result.batchMigratedInactive,
        newly_written: result.newlyWritten,
        inactive_skipped: result.inactiveSkipped,
        quarantined: result.quarantined,
        failed: result.failed,
        has_more: result.hasMore,
      }
    }
  )
}

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  const options = parseCredentialRotationOperatorArgs(process.argv.slice(2))
  try {
    const result = await runCredentialRotationOperator(options)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } finally {
    await closeDatabase()
  }
}

const isEntrypoint = process.argv[1]
  ?.replaceAll('\\', '/')
  .endsWith('/rotate-tenant-credentials.ts')
if (isEntrypoint) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
