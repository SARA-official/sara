import { mkdir, writeFile } from 'fs/promises'
import path from 'path'
import { Client } from 'pg'
import { env } from '../config/env'
import { getSupabaseServiceClient } from '../lib/auth'

interface LegacyAvatarObject {
  id: string
  bucket_id: string
  name: string
  owner: string | null
  metadata: Record<string, unknown> | null
  created_at: string | Date | null
  updated_at: string | Date | null
  last_accessed_at: string | Date | null
}

interface AvatarReference {
  source: string
  subject_id: string
  value: string
  object_name: string
}

const BUCKET = 'avatars'
const LOCAL_SUPABASE_ADMIN_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
const DEFAULT_BACKUP_DIR = '/srv/sara/sara-backup'

function adminDatabaseUrl(): string {
  const explicitUrl =
    process.env.SARA_STORAGE_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL

  if (explicitUrl) return explicitUrl

  if (
    env.DATABASE_URL.includes('@127.0.0.1:54322/') ||
    env.DATABASE_URL.includes('@localhost:54322/')
  ) {
    return LOCAL_SUPABASE_ADMIN_DATABASE_URL
  }

  return env.DATABASE_URL
}

function isExecuteMode(): boolean {
  return process.argv.includes('--execute')
}

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function normalizeDate(value: string | Date | null): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

async function loadLegacyObjects(client: Client): Promise<LegacyAvatarObject[]> {
  const result = await client.query<LegacyAvatarObject>(
    `
      SELECT
        id::text,
        bucket_id,
        name,
        owner::text,
        metadata,
        created_at,
        updated_at,
        last_accessed_at
      FROM storage.objects
      WHERE bucket_id = $1
        AND name NOT LIKE 'tenant/%'
      ORDER BY name
    `,
    [BUCKET]
  )
  return result.rows
}

async function loadReferences(client: Client): Promise<AvatarReference[]> {
  const result = await client.query<AvatarReference>(
    `
      WITH legacy AS (
        SELECT name
        FROM storage.objects
        WHERE bucket_id = $1
          AND name NOT LIKE 'tenant/%'
      )
      SELECT 'user_profiles.avatar_storage_path' AS source, up.id::text AS subject_id, up.avatar_storage_path AS value, legacy.name AS object_name
      FROM public.user_profiles up
      JOIN legacy ON up.avatar_storage_path = legacy.name
      WHERE coalesce(up.avatar_storage_bucket, $1) = $1

      UNION ALL

      SELECT 'user_profiles.avatar_url' AS source, up.id::text AS subject_id, up.avatar_url AS value, legacy.name AS object_name
      FROM public.user_profiles up
      JOIN legacy ON position(legacy.name in coalesce(up.avatar_url, '')) > 0

      UNION ALL

      SELECT 'contact.avatar_storage_path' AS source, c.id::text AS subject_id, c.avatar_storage_path AS value, legacy.name AS object_name
      FROM public.contact c
      JOIN legacy ON c.avatar_storage_path = legacy.name
      WHERE coalesce(c.avatar_storage_bucket, $1) = $1

      UNION ALL

      SELECT 'contact.avatar_url' AS source, c.id::text AS subject_id, c.avatar_url AS value, legacy.name AS object_name
      FROM public.contact c
      JOIN legacy ON position(legacy.name in coalesce(c.avatar_url, '')) > 0

      UNION ALL

      SELECT 'agent.avatar_storage_path' AS source, a.id::text AS subject_id, a.avatar_storage_path AS value, legacy.name AS object_name
      FROM public.agent a
      JOIN legacy ON a.avatar_storage_path = legacy.name
      WHERE coalesce(a.avatar_storage_bucket, $1) = $1

      UNION ALL

      SELECT 'agent.avatar_url' AS source, a.id::text AS subject_id, a.avatar_url AS value, legacy.name AS object_name
      FROM public.agent a
      JOIN legacy ON position(legacy.name in coalesce(a.avatar_url, '')) > 0

      UNION ALL

      SELECT 'agent_user_override.avatar_storage_path' AS source, auo.id::text AS subject_id, auo.avatar_storage_path AS value, legacy.name AS object_name
      FROM public.agent_user_override auo
      JOIN legacy ON auo.avatar_storage_path = legacy.name
      WHERE coalesce(auo.avatar_storage_bucket, $1) = $1

      UNION ALL

      SELECT 'agent_user_override.avatar_override' AS source, auo.id::text AS subject_id, auo.avatar_override AS value, legacy.name AS object_name
      FROM public.agent_user_override auo
      JOIN legacy ON position(legacy.name in coalesce(auo.avatar_override, '')) > 0

      ORDER BY source, subject_id, object_name
    `,
    [BUCKET]
  )
  return result.rows
}

async function writeManifest(input: {
  execute: boolean
  objects: LegacyAvatarObject[]
  references: AvatarReference[]
  deleted: string[]
  failures: Array<{ name: string; message: string }>
}): Promise<string> {
  const root = process.env.SARA_BACKUP_DIR || DEFAULT_BACKUP_DIR
  const manifestDir = path.join(root, `legacy-avatar-cleanup-${timestampSlug()}`)
  await mkdir(manifestDir, { recursive: true })

  const manifestPath = path.join(manifestDir, 'manifest.json')
  await writeFile(
    manifestPath,
    JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        mode: input.execute ? 'execute' : 'dry-run',
        bucket: BUCKET,
        object_count: input.objects.length,
        reference_count: input.references.length,
        deleted_count: input.deleted.length,
        failure_count: input.failures.length,
        objects: input.objects.map((object) => ({
          ...object,
          created_at: normalizeDate(object.created_at),
          updated_at: normalizeDate(object.updated_at),
          last_accessed_at: normalizeDate(object.last_accessed_at),
        })),
        references: input.references,
        deleted: input.deleted,
        failures: input.failures,
      },
      null,
      2
    )
  )

  return manifestPath
}

async function deleteObjects(names: string[]): Promise<{
  deleted: string[]
  failures: Array<{ name: string; message: string }>
}> {
  if (names.length === 0) {
    return { deleted: [], failures: [] }
  }

  const supabase = getSupabaseServiceClient()
  const { data, error } = await supabase.storage.from(BUCKET).remove(names)

  if (error) {
    return {
      deleted: [],
      failures: names.map((name) => ({ name, message: error.message })),
    }
  }

  const removed = new Set((data || []).map((row: any) => String(row.name || row.id || '')))
  return {
    deleted: names.filter((name) => removed.size === 0 || removed.has(name)),
    failures: [],
  }
}

async function main() {
  const execute = isExecuteMode()
  const client = new Client({ connectionString: adminDatabaseUrl() })
  await client.connect()

  try {
    const objects = await loadLegacyObjects(client)
    const references = await loadReferences(client)

    if (references.length > 0) {
      const manifestPath = await writeManifest({
        execute,
        objects,
        references,
        deleted: [],
        failures: [],
      })
      console.error(
        `Legacy avatar cleanup aborted: ${references.length} DB reference(s) still point at legacy object paths. Manifest: ${manifestPath}`
      )
      process.exitCode = 1
      return
    }

    const result = execute
      ? await deleteObjects(objects.map((object) => object.name))
      : { deleted: [], failures: [] }

    const manifestPath = await writeManifest({
      execute,
      objects,
      references,
      deleted: result.deleted,
      failures: result.failures,
    })

    if (result.failures.length > 0) {
      console.error(
        `Legacy avatar cleanup completed with ${result.failures.length} failure(s). Manifest: ${manifestPath}`
      )
      process.exitCode = 1
      return
    }

    console.log(
      execute
        ? `Legacy avatar cleanup deleted ${result.deleted.length} object(s). Manifest: ${manifestPath}`
        : `Legacy avatar cleanup dry-run found ${objects.length} unreferenced object(s). Manifest: ${manifestPath}`
    )
  } finally {
    await client.end()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
