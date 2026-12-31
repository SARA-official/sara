import { Client } from 'pg'

type Mode = 'dry-run' | 'apply'

function parseMode(argv: string[]): Mode | 'help' {
  const known = new Set(['--dry-run', '--apply', '--help'])
  const unknown = argv.find((arg) => !known.has(arg))
  if (unknown) throw new Error('Unknown option: ' + unknown)

  const apply = argv.includes('--apply')
  const dryRun = argv.includes('--dry-run')
  if (apply && dryRun) throw new Error('Choose either --dry-run or --apply.')

  return argv.includes('--help') ? 'help' : apply ? 'apply' : 'dry-run'
}

function adminDatabaseUrl(): string {
  const connectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() ||
    process.env.ADMIN_DATABASE_URL?.trim()
  if (!connectionString) {
    throw new Error(
      'Set SARA_MIGRATION_DATABASE_URL or ADMIN_DATABASE_URL to a trusted database connection.'
    )
  }
  return connectionString
}

async function assertTrustedDatabaseRole(client: Client): Promise<void> {
  const result = await client.query<{ can_bypass_rls: boolean }>(`
    SELECT (r.rolsuper OR r.rolbypassrls) AS can_bypass_rls
    FROM pg_catalog.pg_roles AS r
    WHERE r.rolname = current_user
  `)
  if (result.rows[0]?.can_bypass_rls !== true) {
    throw new Error(
      'The database role must be a superuser or have BYPASSRLS for this cross-tenant backfill.'
    )
  }
}

async function main(): Promise<void> {
  const mode = parseMode(process.argv.slice(2))
  if (mode === 'help') {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/backfill-has-attachments.ts [--dry-run | --apply]\n' +
        '  --dry-run is the default and prints the exact number of email_message rows that would change.\n' +
        '  Requires SARA_MIGRATION_DATABASE_URL or ADMIN_DATABASE_URL for trusted cross-tenant access.\n' +
        '  --apply sets has_attachments to true only when an active email_attachment row exists.\n'
    )
    return
  }

  const client = new Client({ connectionString: adminDatabaseUrl() })
  await client.connect()
  try {
    await assertTrustedDatabaseRole(client)
    if (mode === 'dry-run') {
      const result = await client.query<{ would_change: string }>(`
        SELECT count(*)::text AS would_change
        FROM public.email_message AS em
        WHERE em.source_provider IN ('microsoft', 'google', 'imap')
          AND em.deleted_at IS NULL
          AND em.sync_state = 'active'
          AND em.has_attachments IS DISTINCT FROM TRUE
          AND EXISTS (
            SELECT 1
            FROM public.email_attachment AS ea
            WHERE ea.tenant_id = em.tenant_id
              AND ea.user_id = em.user_id
              AND ea.source_provider = em.source_provider
              AND ea.source_account_id = em.source_account_id
              AND ea.email_message_id = em.id
              AND ea.deleted_at IS NULL
              AND ea.sync_state = 'active'
          )
      `)
      process.stdout.write(
        JSON.stringify(
          {
            mode,
            would_change: Number(result.rows[0]?.would_change ?? 0),
          },
          null,
          2
        ) + '\n'
      )
      return
    }

    const result = await client.query<{
      would_change: string
      changed: string
    }>(`
      WITH candidates AS MATERIALIZED (
        SELECT em.id
        FROM public.email_message AS em
        WHERE em.source_provider IN ('microsoft', 'google', 'imap')
          AND em.deleted_at IS NULL
          AND em.sync_state = 'active'
          AND em.has_attachments IS DISTINCT FROM TRUE
          AND EXISTS (
            SELECT 1
            FROM public.email_attachment AS ea
            WHERE ea.tenant_id = em.tenant_id
              AND ea.user_id = em.user_id
              AND ea.source_provider = em.source_provider
              AND ea.source_account_id = em.source_account_id
              AND ea.email_message_id = em.id
              AND ea.deleted_at IS NULL
              AND ea.sync_state = 'active'
          )
      ),
      updated AS (
        UPDATE public.email_message AS em
        SET has_attachments = TRUE
        FROM candidates
        WHERE em.id = candidates.id
          AND em.has_attachments IS DISTINCT FROM TRUE
          AND em.deleted_at IS NULL
          AND em.sync_state = 'active'
        RETURNING em.id
      )
      SELECT
        (SELECT count(*)::text FROM candidates) AS would_change,
        (SELECT count(*)::text FROM updated) AS changed
    `)
    process.stdout.write(
      JSON.stringify(
        {
          mode,
          would_change: Number(result.rows[0]?.would_change ?? 0),
          changed: Number(result.rows[0]?.changed ?? 0),
        },
        null,
        2
      ) + '\n'
    )
  } finally {
    await client.end()
  }
}

if (process.argv[1] && /backfill-has-attachments\.[cm]?[tj]s$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    process.stderr.write(
      (error instanceof Error ? error.message : String(error)) + '\n'
    )
    process.exitCode = 1
  })
}
