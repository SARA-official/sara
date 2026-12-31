import { Client } from 'pg'
import { env } from '../config/env'
import { getSupabaseServiceClient } from '../lib/auth'
import { buildProtectedAvatarUrl, type AvatarKind } from '../services/AvatarStorageService'

const BUCKET = 'avatars'

interface AvatarRow {
  table_name: 'user_profiles' | 'contact' | 'agent' | 'agent_user_override'
  subject_kind: AvatarKind
  subject_id: string
  tenant_id: string
  avatar_url: string | null
}

interface SourceMetadata {
  contentType: string
  uploadedAt: Date
}

function adminDatabaseUrl(): string {
  return (
    process.env.SARA_STORAGE_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    env.DATABASE_URL
  )
}

function sourcePathFromAvatarUrl(value: string | null): string | null {
  if (!value || value.startsWith('/avatar/')) return null

  const markers = [
    '/storage/v1/object/public/avatars/',
    '/storage/v1/object/sign/avatars/',
    '/storage/v1/object/authenticated/avatars/',
  ]

  for (const marker of markers) {
    const idx = value.indexOf(marker)
    if (idx < 0) continue
    const rawPath = value.slice(idx + marker.length).split('?')[0] || ''
    return decodeURIComponent(rawPath)
  }

  return null
}

function filenameFromPath(path: string): string {
  return path.split('/').filter(Boolean).pop() || `avatar-${Date.now()}.webp`
}

function contentTypeFromFilename(filename: string): string {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.gif')) return 'image/gif'
  return 'image/webp'
}

async function readSourceMetadata(client: Client, sourcePath: string): Promise<SourceMetadata> {
  const result = await client.query<{
    created_at: Date
    metadata: Record<string, unknown> | null
  }>(
    `
      SELECT created_at, metadata
      FROM storage.objects
      WHERE bucket_id = $1
        AND name = $2
      LIMIT 1
    `,
    [BUCKET, sourcePath]
  )

  const row = result.rows[0]
  const metadata = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  const contentType =
    typeof metadata.mimetype === 'string'
      ? metadata.mimetype
      : contentTypeFromFilename(filenameFromPath(sourcePath))

  return {
    contentType,
    uploadedAt: row?.created_at ? new Date(row.created_at) : new Date(),
  }
}

function targetPathFor(row: AvatarRow, sourcePath: string): string {
  const filename = filenameFromPath(sourcePath)
  return `tenant/${row.tenant_id}/avatars/${row.subject_kind}/${row.subject_id}/${filename}`
}

async function copyObject(sourcePath: string, targetPath: string, contentType: string) {
  if (sourcePath === targetPath) return

  const supabase = getSupabaseServiceClient()
  const download = await supabase.storage.from(BUCKET).download(sourcePath)
  if (download.error || !download.data) {
    throw new Error(download.error?.message || `Failed to download ${sourcePath}`)
  }

  const bytes = Buffer.from(await download.data.arrayBuffer())
  const upload = await supabase.storage.from(BUCKET).upload(targetPath, bytes, {
    contentType,
    upsert: true,
    cacheControl: '300',
  })

  if (upload.error) {
    throw new Error(upload.error.message)
  }
}

async function loadRows(client: Client): Promise<AvatarRow[]> {
  const result = await client.query<AvatarRow>(`
    SELECT 'user_profiles'::text AS table_name,
           'user'::text AS subject_kind,
           user_id::text AS subject_id,
           tenant_id::text AS tenant_id,
           avatar_url
    FROM public.user_profiles
    WHERE avatar_url LIKE '%/storage/v1/object/%/avatars/%'
      AND tenant_id IS NOT NULL

    UNION ALL

    SELECT 'contact'::text AS table_name,
           'contact'::text AS subject_kind,
           id::text AS subject_id,
           tenant_id::text AS tenant_id,
           avatar_url
    FROM public.contact
    WHERE avatar_url LIKE '%/storage/v1/object/%/avatars/%'
      AND tenant_id IS NOT NULL

    UNION ALL

    SELECT 'agent'::text AS table_name,
           'agent'::text AS subject_kind,
           id::text AS subject_id,
           tenant_id::text AS tenant_id,
           avatar_url
    FROM public.agent
    WHERE avatar_url LIKE '%/storage/v1/object/%/avatars/%'
      AND tenant_id IS NOT NULL

    UNION ALL

    SELECT 'agent_user_override'::text AS table_name,
           'agent'::text AS subject_kind,
           agent_id::text AS subject_id,
           tenant_id::text AS tenant_id,
           avatar_override AS avatar_url
    FROM public.agent_user_override
    WHERE avatar_override LIKE '%/storage/v1/object/%/avatars/%'
      AND tenant_id IS NOT NULL
  `)

  return result.rows
}

async function updateReference(
  client: Client,
  row: AvatarRow,
  targetPath: string,
  contentType: string,
  uploadedAt: Date
) {
  const protectedUrl = buildProtectedAvatarUrl(
    row.subject_kind,
    row.subject_id,
    uploadedAt.getTime()
  )

  if (row.table_name === 'agent_user_override') {
    await client.query(
      `
        UPDATE public.agent_user_override
        SET avatar_override = $1,
            avatar_storage_bucket = $2,
            avatar_storage_path = $3,
            avatar_content_type = $4,
            avatar_uploaded_at = $5
        WHERE tenant_id = $6
          AND agent_id = $7
      `,
      [protectedUrl, BUCKET, targetPath, contentType, uploadedAt, row.tenant_id, row.subject_id]
    )
    return
  }

  const idColumn = row.table_name === 'user_profiles' ? 'user_id' : 'id'
  await client.query(
    `
      UPDATE public.${row.table_name}
      SET avatar_url = $1,
          avatar_storage_bucket = $2,
          avatar_storage_path = $3,
          avatar_content_type = $4,
          avatar_uploaded_at = $5
      WHERE tenant_id = $6
        AND ${idColumn} = $7
    `,
    [protectedUrl, BUCKET, targetPath, contentType, uploadedAt, row.tenant_id, row.subject_id]
  )
}

async function main() {
  const client = new Client({ connectionString: adminDatabaseUrl() })
  await client.connect()

  const rows = await loadRows(client)
  let copied = 0
  let skipped = 0
  let failed = 0

  for (const row of rows) {
    const sourcePath = sourcePathFromAvatarUrl(row.avatar_url)
    if (!sourcePath) {
      skipped += 1
      continue
    }

    const metadata = await readSourceMetadata(client, sourcePath)
    const targetPath = targetPathFor(row, sourcePath)

    try {
      await copyObject(sourcePath, targetPath, metadata.contentType)
      await updateReference(client, row, targetPath, metadata.contentType, metadata.uploadedAt)
      copied += 1
    } catch (error) {
      failed += 1
      console.error(
        `[avatar-backfill] failed table=${row.table_name} subject=${row.subject_kind}/${row.subject_id} source=${sourcePath}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  await client.end()

  console.log(
    `Private avatar backfill complete. copied=${copied} skipped=${skipped} failed=${failed}`
  )

  if (failed > 0) {
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
