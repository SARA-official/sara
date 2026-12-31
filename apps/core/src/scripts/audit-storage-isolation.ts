import { Client } from 'pg'
import { env } from '../config/env'

interface Finding {
  check: string
  severity: 'critical' | 'warning'
  details: string
}

interface ProductStorageBucket {
  id: string
  required: boolean
  tenantSensitive: boolean
}

const PRODUCT_STORAGE_BUCKETS: ProductStorageBucket[] = [
  { id: 'assets', required: true, tenantSensitive: true },
  { id: 'avatars', required: true, tenantSensitive: true },
  { id: 'attachments', required: false, tenantSensitive: true },
  { id: 'documents', required: false, tenantSensitive: true },
]

const PRODUCT_BUCKET_IDS = PRODUCT_STORAGE_BUCKETS.map((bucket) => bucket.id)
const TENANT_PATH_PREFIX_CHECK =
  "(storage_path LIKE 'tenant/' || tenant_id || '/%' OR storage_path LIKE 'tenants/' || tenant_id || '/%')"
const LOCAL_SUPABASE_ADMIN_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

function normalizePgArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(String)
  }

  if (typeof value !== 'string') {
    return []
  }

  return value
    .replace(/^\{|\}$/g, '')
    .split(',')
    .map((item) => item.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

function adminDatabaseUrl(): string {
  const explicitUrl =
    process.env.SARA_STORAGE_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL

  if (explicitUrl) {
    return explicitUrl
  }

  if (
    env.DATABASE_URL.includes('@127.0.0.1:54322/') ||
    env.DATABASE_URL.includes('@localhost:54322/')
  ) {
    return LOCAL_SUPABASE_ADMIN_DATABASE_URL
  }

  return env.DATABASE_URL
}

function formatFinding(finding: Finding): string {
  return `[${finding.severity}] ${finding.check}: ${finding.details}`
}

function policyReferencesBucket(policyText: string, bucketId: string): boolean {
  return (
    policyText.includes(`'${bucketId}'`) ||
    policyText.includes(`"${bucketId}"`) ||
    policyText.includes(`bucket_id = ${bucketId}`) ||
    policyText.includes(`bucket_id=${bucketId}`)
  )
}

async function main() {
  const client = new Client({ connectionString: adminDatabaseUrl() })
  await client.connect()

  const findings: Finding[] = []

  const buckets = await client.query<{ id: string; public: boolean }>(
    `
      SELECT id, public
      FROM storage.buckets
      ORDER BY id
    `
  )

  const bucketById = new Map(buckets.rows.map((row) => [row.id, row]))
  for (const bucketConfig of PRODUCT_STORAGE_BUCKETS) {
    const bucket = bucketById.get(bucketConfig.id)
    if (!bucket) {
      if (bucketConfig.required) {
        findings.push({
          check: 'bucket-exists',
          severity: 'critical',
          details: `${bucketConfig.id} bucket does not exist`,
        })
      }
      continue
    }

    if (bucketConfig.tenantSensitive && bucket.public) {
      findings.push({
        check: 'bucket-private',
        severity: 'critical',
        details: `${bucketConfig.id} bucket is public`,
      })
    }
  }

  for (const bucket of buckets.rows) {
    if (!PRODUCT_BUCKET_IDS.includes(bucket.id) && bucket.public) {
      findings.push({
        check: 'unclassified-public-bucket',
        severity: 'warning',
        details: `${bucket.id} bucket is public but is not classified by the product storage audit`,
      })
    }
  }

  const publicPolicies = await client.query<{
    policyname: string
    roles: string[]
    cmd: string
    qual: string | null
    with_check: string | null
  }>(
    `
      SELECT policyname, roles, cmd, qual, with_check
      FROM pg_policies
      WHERE schemaname = 'storage'
        AND tablename = 'objects'
      ORDER BY policyname
    `
  )

  for (const policy of publicPolicies.rows) {
    const roles = normalizePgArray(policy.roles)
    const unsafeRole = roles.some((role) => ['public', 'anon', 'authenticated'].includes(role))
    const policyText = `${policy.qual || ''} ${policy.with_check || ''}`
    const broadStorageObjectPolicy = !policyText.includes('bucket_id')
    const productBucketPolicy =
      broadStorageObjectPolicy ||
      PRODUCT_BUCKET_IDS.some((bucketId) => policyReferencesBucket(policyText, bucketId))

    if (unsafeRole && productBucketPolicy) {
      findings.push({
        check: 'storage-public-policy',
        severity: 'critical',
        details: `${policy.policyname} grants ${roles.join(',')} ${policy.cmd} on product storage objects`,
      })
    }
  }

  const publicUrlLeaks = await client.query<{
    source: string
    count: string
  }>(
    `
      SELECT 'user_profiles.avatar_url' AS source, count(*)::text AS count
      FROM public.user_profiles
      WHERE avatar_url LIKE '%/storage/v1/object/public/avatars/%'

      UNION ALL

      SELECT 'contact.avatar_url' AS source, count(*)::text AS count
      FROM public.contact
      WHERE avatar_url LIKE '%/storage/v1/object/public/avatars/%'

      UNION ALL

      SELECT 'agent.avatar_url' AS source, count(*)::text AS count
      FROM public.agent
      WHERE avatar_url LIKE '%/storage/v1/object/public/avatars/%'

      UNION ALL

      SELECT 'agent_user_override.avatar_override' AS source, count(*)::text AS count
      FROM public.agent_user_override
      WHERE avatar_override LIKE '%/storage/v1/object/public/avatars/%'
    `
  )

  for (const row of publicUrlLeaks.rows) {
    const count = Number(row.count)
    if (count > 0) {
      findings.push({
        check: 'public-avatar-url',
        severity: 'critical',
        details: `${row.source} still has ${count} public avatar URL(s)`,
      })
    }
  }

  const missingStorage = await client.query<{
    source: string
    count: string
  }>(
    `
      SELECT 'user_profiles' AS source, count(*)::text AS count
      FROM public.user_profiles
      WHERE avatar_url LIKE '/avatar/user/%'
        AND coalesce(avatar_storage_path, '') NOT LIKE 'tenant/%/avatars/user/%'

      UNION ALL

      SELECT 'contact' AS source, count(*)::text AS count
      FROM public.contact
      WHERE avatar_url LIKE '/avatar/contact/%'
        AND coalesce(avatar_storage_path, '') NOT LIKE 'tenant/%/avatars/contact/%'

      UNION ALL

      SELECT 'agent' AS source, count(*)::text AS count
      FROM public.agent
      WHERE avatar_url LIKE '/avatar/agent/%'
        AND coalesce(avatar_storage_path, '') NOT LIKE 'tenant/%/avatars/agent/%'

      UNION ALL

      SELECT 'agent_user_override' AS source, count(*)::text AS count
      FROM public.agent_user_override
      WHERE avatar_override LIKE '/avatar/agent/%'
        AND coalesce(avatar_storage_path, '') NOT LIKE 'tenant/%/avatars/agent/%'
    `
  )

  for (const row of missingStorage.rows) {
    const count = Number(row.count)
    if (count > 0) {
      findings.push({
        check: 'protected-avatar-storage-path',
        severity: 'critical',
        details: `${row.source} has ${count} protected avatar URL(s) without tenant-prefixed private storage path`,
      })
    }
  }

  const legacyObjects = await client.query<{ count: string }>(
    `
      SELECT count(*)::text AS count
      FROM storage.objects
      WHERE bucket_id = 'avatars'
        AND name NOT LIKE 'tenant/%'
    `
  )

  const legacyCount = Number(legacyObjects.rows[0]?.count || 0)
  if (legacyCount > 0) {
    findings.push({
      check: 'legacy-avatar-objects',
      severity: 'warning',
      details: `${legacyCount} legacy avatar object(s) remain private for rollback/cleanup`,
    })
  }

  const nonTenantAssetPaths = await client.query<{
    source: string
    count: string
  }>(
    `
      SELECT 'asset_versions.storage_path' AS source, count(*)::text AS count
      FROM (
        SELECT av.storage_path, a.tenant_id::text AS tenant_id
        FROM public.asset_versions av
        JOIN public.assets a ON a.id = av.asset_id
        WHERE av.storage_bucket = ANY($1::text[])
      ) scoped
      WHERE NOT ${TENANT_PATH_PREFIX_CHECK}

      UNION ALL

      SELECT 'asset_derivatives.storage_path' AS source, count(*)::text AS count
      FROM (
        SELECT ad.storage_path, a.tenant_id::text AS tenant_id
        FROM public.asset_derivatives ad
        JOIN public.asset_versions av ON av.id = ad.asset_version_id
        JOIN public.assets a ON a.id = av.asset_id
        WHERE ad.storage_bucket = ANY($1::text[])
      ) scoped
      WHERE NOT ${TENANT_PATH_PREFIX_CHECK}
    `,
    [['assets', 'attachments', 'documents']]
  )

  for (const row of nonTenantAssetPaths.rows) {
    const count = Number(row.count)
    if (count > 0) {
      findings.push({
        check: 'tenant-prefixed-asset-storage-path',
        severity: 'critical',
        details: `${row.source} has ${count} object path(s) that do not match the owning asset tenant`,
      })
    }
  }

  const nonTenantStorageObjects = await client.query<{
    bucket_id: string
    count: string
  }>(
    `
      SELECT bucket_id, count(*)::text AS count
      FROM storage.objects
      WHERE bucket_id = ANY($1::text[])
        AND name NOT LIKE 'tenant/%'
        AND name NOT LIKE 'tenants/%'
      GROUP BY bucket_id
      ORDER BY bucket_id
    `,
    [['assets', 'attachments', 'documents']]
  )

  for (const row of nonTenantStorageObjects.rows) {
    const count = Number(row.count)
    if (count > 0) {
      findings.push({
        check: 'tenant-prefixed-storage-object',
        severity: 'critical',
        details: `${row.bucket_id} bucket has ${count} object(s) without a tenant-prefixed path`,
      })
    }
  }

  await client.end()

  if (findings.length === 0) {
    console.log('Storage isolation audit passed.')
    return
  }

  for (const finding of findings) {
    console.log(formatFinding(finding))
  }

  if (findings.some((finding) => finding.severity === 'critical')) {
    process.exitCode = 1
  } else {
    console.log('Storage isolation audit passed with warnings.')
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
