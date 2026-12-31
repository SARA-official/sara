/**
 * Contacts read performance rig (W09-A1-T04, C072).
 *
 * ── The command to run ────────────────────────────────────────────────────────────────────────
 *
 *   cd apps/core && CONTACTS_PERF_DATABASE_URL='postgres://USER:PW@HOST:PORT/DB' \
 *     npx tsx src/scripts/contacts-perf-rig.ts --all --out=/tmp/contacts-perf.json
 *
 * That one command seeds 10,000 contacts, measures, tops the seed up to 100,000, measures again,
 * and writes a single JSON file with both scales. The message volume stays at 1,000,000 across
 * both, on purpose: holding it constant is what makes the two scales a measurement of the contact
 * count rather than of two different things at once. `--all` is the whole run; the phases exist
 * separately for a re-measure without re-seeding:
 *
 *   --seed --scale=10000        seed only, into an empty database
 *   --measure --scale=10000     measure only, against data already seeded at that scale
 *   --scale=100000              either phase at the larger scale
 *   --samples=40                samples per read (default 25, plus 3 warm-up runs that are dropped).
 *                               p95 is the ceil(0.95 * N)-th sample, so at the default it is the
 *                               second-highest of 25 — at 15 it would be the maximum.
 *   --out=<path>                where the JSON report goes (default ./contacts-perf-<stamp>.json)
 *   --force                     seed although the target already holds contacts
 *
 * ── Which database ────────────────────────────────────────────────────────────────────────────
 *
 * `CONTACTS_PERF_DATABASE_URL` is a separate variable from `DATABASE_URL` on purpose: this rig
 * writes millions of rows and runs `EXPLAIN (ANALYZE, BUFFERS)`, which the plan allows only on an
 * isolated environment ("EXPLAIN ANALYZE nur auf isolierter/sicher freigegebener Umgebung",
 * `20-backend/16-workers-performance.md`). It must be an isolated Schema V1 database with the
 * repository's migrations applied and nothing else in it. The rig refuses to start when the
 * variable is missing, when it is the same string as `DATABASE_URL`, and — for the seeding phase —
 * when the target already contains contacts and `--force` was not given.
 *
 * It sets `process.env.DATABASE_URL` to the same isolated URL before importing any Core module,
 * because two of the measured reads (`GET /api/contacts/:id/details` and
 * `GET /api/contacts/unmatched`) reach for the shared `getDatabase()` singleton rather than
 * accepting an injected instance. Without that assignment those two would connect somewhere else.
 *
 * ── What it produces ──────────────────────────────────────────────────────────────────────────
 *
 * One JSON document per run, holding for every read: p50, p95, min, max, the samples it was
 * computed from, the SQL statement count (from the same `measureDbStatements` the budget tests
 * use), the budget from `contacts-perf-budgets.ts`, and whether the read is inside it. Plus
 * `EXPLAIN (ANALYZE, BUFFERS)` for the three slowest statements of the run, so a number that
 * disappoints comes with the plan that produced it rather than with a guess. Two runs of the file
 * are directly comparable: same keys, same scenarios, same units (milliseconds).
 *
 * ── What it deliberately does not do ──────────────────────────────────────────────────────────
 *
 * It does not go through HTTP. Fastify's routing and serialization are real cost, but they are the
 * same for every read and would add noise to the thing being compared. It measures the readers, so
 * a change in a reader shows up undiluted. It also never writes to the database it measures after
 * the seeding phase: every measured read is a read.
 */

import { writeFileSync } from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { performance } from 'node:perf_hooks'
import { PostgresQueryCompiler, type KyselyPlugin } from 'kysely'
import pg from 'pg'
import {
  CONTACT_READ_BUDGETS,
  CONTACT_PERF_LARGE_LOAD,
  CONTACT_PERF_REFERENCE_LOAD,
  type ContactReadBudget,
} from './contacts-perf-budgets'

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Arguments and guards
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Options {
  seed: boolean
  measure: boolean
  scales: number[]
  samples: number
  out: string
  force: boolean
}

function parseOptions(argv: readonly string[]): Options {
  const flag = (name: string) => argv.includes(`--${name}`)
  const value = (name: string): string | null => {
    const prefix = `--${name}=`
    return argv.find((item) => item.startsWith(prefix))?.slice(prefix.length) ?? null
  }
  const all = flag('all')
  const scale = value('scale')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return {
    seed: all || flag('seed'),
    measure: all || flag('measure'),
    scales: all
      ? [CONTACT_PERF_REFERENCE_LOAD.contacts, CONTACT_PERF_LARGE_LOAD.contacts]
      : [Number.parseInt(scale ?? String(CONTACT_PERF_REFERENCE_LOAD.contacts), 10)],
    samples: Number.parseInt(value('samples') ?? '25', 10),
    out: value('out') ?? `./contacts-perf-${stamp}.json`,
    force: flag('force'),
  }
}

function connectionString(): string {
  const url = process.env.CONTACTS_PERF_DATABASE_URL?.trim()
  if (!url) {
    throw new Error(
      'CONTACTS_PERF_DATABASE_URL is not set. This rig seeds millions of rows and runs ' +
        'EXPLAIN (ANALYZE, BUFFERS); point it at an isolated Schema V1 database, never at a ' +
        'shared one. See the header of this file for the command.'
    )
  }
  if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim() === url) {
    throw new Error(
      'CONTACTS_PERF_DATABASE_URL is the same database as DATABASE_URL. The rig writes; refusing ' +
        'to run against the database this process would otherwise serve.'
    )
  }
  return url
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Fixed identifiers, so a re-seed is recognisable and a measure phase can find its own data
// ─────────────────────────────────────────────────────────────────────────────────────────────

const ids = {
  tenant: '00000000-0000-4000-8000-00000000f001',
  otherTenant: '00000000-0000-4000-8000-00000000f002',
  principal: '00000000-0000-4000-8000-00000000f011',
  colleague: '00000000-0000-4000-8000-00000000f012',
  principalProfile: '00000000-0000-4000-8000-00000000f021',
  colleagueProfile: '00000000-0000-4000-8000-00000000f022',
  accountGoogle: '00000000-0000-4000-8000-00000000f031',
  accountMicrosoft: '00000000-0000-4000-8000-00000000f032',
  accountImap: '00000000-0000-4000-8000-00000000f033',
  colleagueAccount: '00000000-0000-4000-8000-00000000f034',
  hat: '00000000-0000-4000-8000-00000000f041',
} as const

const principalEmail = 'principal@perf.invalid'

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Seeding
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The shape of the seed, and why each number is what it is.
 *
 * The plan's reference load is 10,000 contacts and 1,000,000 messages with several accounts,
 * several tenants and differing visibility. A uniform seed would measure the wrong thing: real
 * mailboxes are extremely skewed — a handful of contacts carry most of the traffic — and a
 * planner given a uniform distribution picks plans that do not survive the real one. So messages
 * are assigned with `power(random(), 3)`, which puts roughly 60 % of them on the first 5 % of
 * contacts. Addresses, labels and companies follow the proportions the owner tenant actually
 * shows on Demo, rounded: most contacts have exactly one address, a minority two, a few none at
 * all — and "none" has to exist, because a contact without an address is the case where every
 * mail metric must read "unknown" rather than 0.
 */
const distribution = {
  addressesNone: 0.03,
  addressesTwo: 0.12,
  labelledShare: 0.4,
  labels: 12,
  companies: 300,
  companyShare: 0.55,
  favouriteShare: 0.02,
  taskShare: 0.1,
  otherTenantShare: 0.1,
  messagesPerRun: 1_000_000,
  messagesPerThread: 4,
} as const

async function seed(client: pg.Client, scale: number, force: boolean): Promise<void> {
  const existing = await client.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM contact WHERE tenant_id = $1',
    [ids.tenant]
  )
  const seeded = Number(existing.rows[0]?.count ?? '0')
  if (seeded >= scale && !force) {
    console.log(`[seed] ${seeded} contacts already present for the rig tenant; nothing to do.`)
    return
  }
  const foreign = await client.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM contact WHERE tenant_id <> $1 AND tenant_id <> $2',
    [ids.tenant, ids.otherTenant]
  )
  if (Number(foreign.rows[0]?.count ?? '0') > 0 && !force) {
    throw new Error(
      `The target database holds ${foreign.rows[0]?.count} contacts that this rig did not create. ` +
        'That is not an isolated database. Pass --force only if you are certain.'
    )
  }

  console.log(`[seed] seeding ${scale} contacts and ${distribution.messagesPerRun} messages …`)
  const started = performance.now()
  await client.query('BEGIN')
  try {
    await client.query(
      `INSERT INTO tenant (id, name, status) VALUES ($1, 'Contacts perf rig', 'active'),
         ($2, 'Contacts perf rig (other tenant)', 'active')
       ON CONFLICT DO NOTHING`,
      [ids.tenant, ids.otherTenant]
    )
    await client.query(
      `INSERT INTO user_profiles (id, user_id, tenant_id, email, full_name)
       VALUES ($1, $2, $3, $4, 'Perf Principal'), ($5, $6, $3, 'colleague@perf.invalid', 'Perf Colleague')
       ON CONFLICT DO NOTHING`,
      [
        ids.principalProfile,
        ids.principal,
        ids.tenant,
        principalEmail,
        ids.colleagueProfile,
        ids.colleague,
      ]
    )
    // Three mailboxes for the principal and one for a colleague: the colleague's mail must never
    // appear in the principal's reads, and the scope filter is part of what is being measured.
    await client.query(
      `INSERT INTO integration_account
         (id, tenant_id, user_id, provider, account_label, provider_account_id, status,
          account_email, last_full_sync_at, last_delta_sync_at)
       VALUES
         ($1, $5, $6, 'google', 'Google', 'perf-google', 'active', $8, now() - interval '2 hours', now() - interval '1 hour'),
         ($2, $5, $6, 'microsoft', 'Microsoft', 'perf-ms', 'active', 'principal.ms@perf.invalid', now() - interval '3 hours', now() - interval '1 hour'),
         ($3, $5, $6, 'imap', 'IMAP', 'perf-imap', 'active', 'principal.imap@perf.invalid', now() - interval '4 hours', now() - interval '2 hours'),
         ($4, $5, $7, 'google', 'Colleague', 'perf-colleague', 'active', 'colleague@perf.invalid', now(), now())
       ON CONFLICT DO NOTHING`,
      [
        ids.accountGoogle,
        ids.accountMicrosoft,
        ids.accountImap,
        ids.colleagueAccount,
        ids.tenant,
        ids.principal,
        ids.colleague,
        principalEmail,
      ]
    )
    await client.query(
      `INSERT INTO hats (id, tenant_id, name) VALUES ($1, $2, 'Perf rig')
       ON CONFLICT DO NOTHING`,
      [ids.hat, ids.tenant]
    )
    await client.query(
      `INSERT INTO contact_view_preference (tenant_id, user_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [ids.tenant, ids.principal]
    )

    // Contacts. One statement, server side: a client-side loop at 100,000 rows is the slowest
    // part of a rig that is supposed to measure the database.
    await client.query(
      `INSERT INTO contact (id, tenant_id, first_name, last_name, contacts, created_at, updated_at)
       SELECT
         ('00000001-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
         $1::uuid,
         (ARRAY['Ada','Grace','Alan','Edsger','Barbara','Donald','Frances','Ken','Margaret','Linus'])[1 + (g % 10)],
         'Surname' || lpad(g::text, 6, '0'),
         CASE
           WHEN (g % 100) < $3 THEN '{}'::jsonb
           WHEN (g % 100) < $3 + $4 THEN jsonb_build_object(
             'email', 'contact' || g || '@perf.invalid',
             'emails', jsonb_build_array('contact' || g || '.alt@perf.invalid'))
           ELSE jsonb_build_object('email', 'contact' || g || '@perf.invalid')
         END,
         now() - (g % 900) * interval '1 day',
         now() - (g % 400) * interval '1 day'
       FROM generate_series(1, $2::int) g
       ON CONFLICT DO NOTHING`,
      [
        ids.tenant,
        scale,
        Math.round(distribution.addressesNone * 100),
        Math.round(distribution.addressesTwo * 100),
      ]
    )
    // A second tenant with its own contacts, sharing address shapes: every read must stay inside
    // the measured tenant, and a plan that ignores tenant_id shows up as a slower read here.
    await client.query(
      `INSERT INTO contact (id, tenant_id, first_name, last_name, contacts)
       SELECT ('00000002-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid,
         'Other', 'Tenant' || g, jsonb_build_object('email', 'contact' || g || '@perf.invalid')
       FROM generate_series(1, $2::int) g
       ON CONFLICT DO NOTHING`,
      [ids.otherTenant, Math.round(scale * distribution.otherTenantShare)]
    )

    // Canonical channels for the contacts that have an address.
    await client.query(
      `WITH inserted AS (
         INSERT INTO contact_point (id, tenant_id, type, value_norm, value_raw)
         SELECT ('00000003-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid, 'email',
           'contact' || g || '@perf.invalid', 'Contact ' || g || ' <contact' || g || '@perf.invalid>'
         FROM generate_series(1, $2::int) g
         WHERE (g % 100) >= $3
         ON CONFLICT DO NOTHING
         RETURNING id, value_norm, value_raw
       )
       INSERT INTO contact_channel_link
         (tenant_id, person_id, contact_point_id, type, value_raw, is_primary)
       SELECT $1::uuid,
         ('00000001-0000-4000-8000-' ||
           lpad(split_part(split_part(i.value_norm, 'contact', 2), '@', 1), 12, '0'))::uuid,
         i.id, 'email', i.value_raw, true
       FROM inserted i
       ON CONFLICT DO NOTHING`,
      [ids.tenant, scale, Math.round(distribution.addressesNone * 100)]
    )

    await client.query(
      `INSERT INTO contact_label (id, tenant_id, name, name_norm, color_key, sort_order, created_by)
       SELECT ('00000004-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid,
         'Label ' || g, 'label ' || g, 'blue', g, $2::uuid
       FROM generate_series(1, $3::int) g
       ON CONFLICT DO NOTHING`,
      [ids.tenant, ids.principal, distribution.labels]
    )
    await client.query(
      `INSERT INTO contact_label_membership (tenant_id, contact_id, label_id, source, actor_id)
       SELECT $1::uuid,
         ('00000001-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
         ('00000004-0000-4000-8000-' || lpad((1 + (g % $4))::text, 12, '0'))::uuid,
         'manual', $2::uuid
       FROM generate_series(1, $3::int) g
       WHERE (g % 100) < $5
       ON CONFLICT DO NOTHING`,
      [
        ids.tenant,
        ids.principal,
        scale,
        distribution.labels,
        Math.round(distribution.labelledShare * 100),
      ]
    )

    await client.query(
      `INSERT INTO company (id, tenant_id, name)
       SELECT ('00000005-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid, 'Company ' || g
       FROM generate_series(1, $2::int) g
       ON CONFLICT DO NOTHING`,
      [ids.tenant, distribution.companies]
    )
    await client.query(
      `INSERT INTO contact_company (tenant_id, contact_id, company_id, is_current, is_primary)
       SELECT $1::uuid,
         ('00000001-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
         ('00000005-0000-4000-8000-' || lpad((1 + (g % $3))::text, 12, '0'))::uuid,
         true, true
       FROM generate_series(1, $2::int) g
       WHERE (g % 100) < $4
       ON CONFLICT DO NOTHING`,
      [ids.tenant, scale, distribution.companies, Math.round(distribution.companyShare * 100)]
    )
    await client.query(
      `INSERT INTO contact_favourite (tenant_id, user_id, contact_id, is_favourite)
       SELECT $1::uuid, $2::uuid, ('00000001-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, true
       FROM generate_series(1, $3::int) g
       WHERE (g % 100) < $4
       ON CONFLICT DO NOTHING`,
      [ids.tenant, ids.principal, scale, Math.round(distribution.favouriteShare * 100)]
    )
    await client.query(
      `INSERT INTO task (id, tenant_id, hat_id, title, status, person_id)
       SELECT ('00000006-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid, $2::uuid,
         'Follow up ' || g, CASE WHEN g % 3 = 0 THEN 'done' ELSE 'backlog' END,
         ('00000001-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid
       FROM generate_series(1, $3::int) g
       WHERE (g % 100) < $4
       ON CONFLICT DO NOTHING`,
      [ids.tenant, ids.hat, scale, Math.round(distribution.taskShare * 100)]
    )

    // Threads, then messages. `power(random(), 3)` is the skew: most traffic on few contacts.
    const threads = Math.round(distribution.messagesPerRun / distribution.messagesPerThread)
    await client.query(
      `INSERT INTO email_thread
         (id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
          last_message_at, message_count)
       SELECT ('00000007-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid, $2::uuid,
         (ARRAY['google','microsoft','imap']::provider_enum[])[1 + (g % 3)],
         (ARRAY[$3::uuid, $4::uuid, $5::uuid])[1 + (g % 3)],
         'thread-' || g, now() - (g % 700) * interval '1 hour', $7::int
       FROM generate_series(1, $6::int) g
       ON CONFLICT DO NOTHING`,
      [
        ids.tenant,
        ids.principal,
        ids.accountGoogle,
        ids.accountMicrosoft,
        ids.accountImap,
        threads,
        distribution.messagesPerThread,
      ]
    )
    await client.query(
      `INSERT INTO email_message
         (id, tenant_id, user_id, source_provider, source_account_id, source_object_id, thread_id,
          subject, subject_raw, from_email_norm, to_emails_norm, direction, sent_at, received_at,
          internet_message_id, is_auto_generated)
       SELECT ('00000008-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid, $2::uuid,
         (ARRAY['google','microsoft','imap']::provider_enum[])[1 + (g % 3)],
         (ARRAY[$3::uuid, $4::uuid, $5::uuid])[1 + (g % 3)],
         'message-' || g,
         ('00000007-0000-4000-8000-' || lpad((1 + (g % $7))::text, 12, '0'))::uuid,
         'Subject ' || g, 'Subject ' || g,
         CASE WHEN g % 2 = 0
           THEN 'contact' || (1 + floor(power(random(), 3) * $8)::int) || '@perf.invalid'
           ELSE $9 END,
         CASE WHEN g % 2 = 0 THEN jsonb_build_array($9)
           ELSE jsonb_build_array('contact' || (1 + floor(power(random(), 3) * $8)::int) || '@perf.invalid') END,
         CASE WHEN g % 2 = 0 THEN 'inbound' ELSE 'outbound' END,
         now() - (g % 20000) * interval '1 minute',
         now() - (g % 20000) * interval '1 minute',
         'imid-' || g || '@perf.invalid',
         g % 37 = 0
       FROM generate_series(1, $6::int) g
       ON CONFLICT DO NOTHING`,
      [
        ids.tenant,
        ids.principal,
        ids.accountGoogle,
        ids.accountMicrosoft,
        ids.accountImap,
        distribution.messagesPerRun,
        threads,
        scale,
        principalEmail,
      ]
    )
    // Thread participants carry the address the unmatched-review read joins on.
    await client.query(
      `INSERT INTO thread_participant (id, thread_id, email_norm, role, message_count)
       SELECT gen_random_uuid(),
         ('00000007-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
         'contact' || (1 + floor(power(random(), 3) * $2)::int) || '@perf.invalid',
         'to', $3::int
       FROM generate_series(1, $1::int) g
       ON CONFLICT DO NOTHING`,
      [threads, scale, distribution.messagesPerThread]
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
  // Without this the planner is working from the statistics of an empty table and every number
  // the rig produces afterwards is about the wrong plan.
  console.log('[seed] ANALYZE …')
  await client.query('ANALYZE')
  console.log(`[seed] done in ${Math.round(performance.now() - started)} ms`)
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Measuring
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Sample {
  id: string
  endpoint: string
  scenario: string
  samples: number[]
  p50: number
  p95: number
  min: number
  max: number
  statements: number
  budgetStatements: number
  budgetP95Ms: number | null
  withinStatementBudget: boolean
  withinLatencyBudget: boolean | null
  error: string | null
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (!sorted.length) return Number.NaN
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)
  return sorted[Math.max(index, 0)]!
}

/** Every statement the run issued, so the slowest can be explained afterwards. */
const captured: Array<{ read: string; sql: string; parameters: readonly unknown[] }> = []

/**
 * Which read is currently being recorded, or `null` for "record nothing". Only the first warm-up
 * run of each read records: fifteen copies of the same statement would say nothing more, and the
 * recording itself compiles the query a second time, which the measured runs must not pay for.
 */
let recordingRead: string | null = null

const captureCompiler = new PostgresQueryCompiler()

/**
 * Records the compiled SQL of every statement, so `EXPLAIN (ANALYZE, BUFFERS)` can be run on the
 * real text with the real parameters. It only sees statements issued through the Kysely instance
 * it is attached to, which is every read except the two that bind the `getDatabase()` singleton
 * themselves (`detail.identity`, `review.unmatched`); those are measured but not explained, and
 * the report says so.
 */
const capturePlugin: KyselyPlugin = {
  transformQuery(args) {
    if (recordingRead) {
      try {
        const compiled = captureCompiler.compileQuery(args.node, args.queryId)
        captured.push({
          read: recordingRead,
          sql: compiled.sql,
          parameters: compiled.parameters,
        })
      } catch {
        // A node this compiler cannot render is simply not explained; it is never fatal.
      }
    }
    return args.node
  },
  async transformResult(args) {
    return args.result
  },
}

async function measureAll(
  options: Options,
  scale: number
): Promise<{
  results: Sample[]
  slowest: Array<{ read: string; sql: string; parameters: readonly unknown[] }>
}> {
  // Imported here, after DATABASE_URL has been pointed at the isolated database.
  const { getDatabase } = await import('../config/database')
  const { measureDbStatements } = await import('../config/db-statement-counter')
  const { runWithDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  const { clearMailCoverageMemo } = await import('../services/contacts/read/scope/MailCoverage')
  const { ContactListReadService } =
    await import('../services/contacts/read/list/ContactListReadService')
  const { ContactCommunicationReadService } =
    await import('../services/contacts/communication/ContactCommunicationReadService')
  const { ContactCommunicationMetricsService } =
    await import('../services/contacts/read/metrics/communicationMetrics')
  const { ContactOverviewReader } =
    await import('../services/contacts/read/overview/overview-reader')
  const { ContactRelationshipsReadService } =
    await import('../services/contacts/relations/ContactRelationshipsReadService')
  const { ContactDocumentsReadService, ContactEmailDocumentsReader } =
    await import('../services/contacts/relations/ContactDocumentsReadService')
  const { ContactTimelineReader } = await import('../services/contacts/activity/timeline-reader')
  const { ContactCalendarReader } = await import('../services/contacts/activity/calendar-reader')
  const { ContactLinkedNotesReader } =
    await import('../services/contacts/activity/linked-notes-reader')
  const { ContactLinkedRecordsReader } =
    await import('../services/contacts/activity/linked-records-reader')
  const { ContactClosedTasksReader } =
    await import('../services/contacts/activity/closed-tasks-reader')
  const { ContactHistoryReadService } =
    await import('../services/contacts/provenance/ContactHistoryReadService')
  const { contactsIdentityService } = await import('../services/contacts/identity/service')
  const { contactDetailAccess } = await import('../services/contacts/identity/access')
  const { contactCandidateService } = await import('../services/contacts/candidates/service')

  const db = getDatabase().withPlugin(capturePlugin)
  const request = {
    id: 'perf-rig',
    tenantId: ids.tenant,
    tenantRole: 'user',
    user: { id: ids.principal, tenant_role: 'user' },
  } as never
  // Contact 7: a low index, so the skewed seed gave it a lot of mail, and `7 % 100 >= 3`, so it
  // is not one of the 3 % that deliberately have no address at all.
  const contactId = `00000001-0000-4000-8000-${'7'.padStart(12, '0')}`
  const list = new ContactListReadService(db, {
    cursorSecret: Buffer.from(
      process.env.CONTACTS_CURSOR_SECRET ?? 'contacts-perf-rig-list-cursor-secret-material-32'
    ),
  })
  const communication = new ContactCommunicationReadService(
    db,
    Buffer.from(process.env.CONTACTS_LIST_CURSOR_SECRET ?? 'contacts-perf-rig-cursor-secret-32b!')
  )

  const reads: Array<[id: string, run: () => Promise<unknown>]> = [
    ['list.page', () => list.read(request, { page: 1, page_size: 50 })],
    [
      'list.page.filtered',
      () =>
        list.read(request, {
          page: 20,
          page_size: 50,
          search: 'Surname0',
          view: 'label',
          label_ids: [`00000004-0000-4000-8000-${'1'.padStart(12, '0')}`],
        }),
    ],
    ['list.facets', () => list.readFacets(request, { facet: 'label' })],
    [
      'list.selection',
      () =>
        (
          list as unknown as {
            selectionTargets: (request: unknown, input: unknown) => Promise<unknown>
          }
        ).selectionTargets(request, { view: 'all' }),
    ],
    [
      'detail.identity',
      () =>
        contactsIdentityService.getDetails(
          contactId,
          ids.tenant,
          ids.principal,
          'perf-rig',
          contactDetailAccess(request)
        ),
    ],
    [
      'detail.overview',
      () =>
        // The object-wiki projection is a separate store with its own budget. Stubbing it here
        // keeps the rig's number comparable with the enforced statement budget; the wiki read is
        // real cost on top of it and is measured where it is implemented.
        new ContactOverviewReader({
          db,
          wiki: {
            read: async () => ({
              source: 'object_wiki' as const,
              quality: 'unknown' as const,
              reasonCodes: ['wiki_measured_separately'],
              generatedAt: null,
              sourceWatermark: null,
              projectionVersion: null,
              data: null,
            }),
          },
        }).read(request, contactId, 'perf-rig'),
    ],
    [
      'detail.history',
      () => new ContactHistoryReadService(db).read(request, contactId, { limit: 30 }),
    ],
    [
      'communication.page',
      () => communication.read(request, contactId, { section: 'messages', limit: 25 } as never),
    ],
    [
      'communication.derived',
      () => communication.read(request, contactId, { section: 'cohorts', limit: 25 } as never),
    ],
    [
      'communication.connections',
      () => communication.read(request, contactId, { section: 'connections', limit: 25 } as never),
    ],
    [
      'communication.metrics',
      () => new ContactCommunicationMetricsService(db).read(request, contactId, new Date()),
    ],
    [
      'relations.relationships',
      () => new ContactRelationshipsReadService(db).read(request, contactId, { limit: 30 }),
    ],
    [
      'relations.documents',
      () => new ContactDocumentsReadService(db).read(request, contactId, { limit: 25 }),
    ],
    [
      'relations.email_documents',
      () => new ContactEmailDocumentsReader(db).read(request, contactId, { limit: 25 } as never),
    ],
    [
      'activity.timeline',
      () => new ContactTimelineReader(db).read(request, contactId, { limit: 25 }),
    ],
    [
      'activity.calendar',
      () =>
        new ContactCalendarReader(db).read(request, contactId, {
          when: 'past',
          limit: 25,
        } as never),
    ],
    [
      'activity.linked_notes',
      () => new ContactLinkedNotesReader(db).read(request, contactId, { limit: 25 }),
    ],
    [
      'activity.linked_records',
      () => new ContactLinkedRecordsReader(db).read(request, contactId, { limit: 25 }),
    ],
    [
      'activity.closed_tasks',
      () => new ContactClosedTasksReader(db).read(request, contactId, { limit: 25 }),
    ],
    [
      'review.unmatched',
      () =>
        contactCandidateService.list({
          tenantId: ids.tenant,
          actorId: ids.principal,
          status: 'pending',
          page: 1,
          pageSize: 50,
        }),
    ],
  ]

  const byId = new Map<string, ContactReadBudget>(
    CONTACT_READ_BUDGETS.map((entry) => [entry.id, entry])
  )
  const results: Sample[] = []
  for (const [id, run] of reads) {
    const budget = byId.get(id)
    if (!budget) throw new Error(`No budget declared for ${id}; add it to contacts-perf-budgets.ts`)
    const durations: number[] = []
    let statements = 0
    let error: string | null = null
    const once = async () =>
      runWithDatabaseTenantContext(
        { tenantId: ids.tenant, userId: ids.principal, tenantRole: 'user', isPlatformAdmin: false },
        async () => {
          // Cold per request, exactly as the budget tests measure it.
          clearMailCoverageMemo()
          const started = performance.now()
          const measured = await measureDbStatements(run)
          return { ms: performance.now() - started, statements: measured.snapshot.total }
        }
      )
    try {
      recordingRead = id
      await once()
      recordingRead = null
      for (let index = 0; index < 2; index += 1) await once()
      for (let index = 0; index < options.samples; index += 1) {
        const outcome = await once()
        durations.push(outcome.ms)
        statements = outcome.statements
      }
    } catch (caught) {
      recordingRead = null
      error = caught instanceof Error ? caught.message : String(caught)
      console.error(`[measure] ${id} failed: ${error}`)
    }
    const sorted = [...durations].sort((left, right) => left - right)
    const p95 = percentile(sorted, 0.95)
    results.push({
      id,
      endpoint: budget.endpoint,
      scenario: budget.scenario,
      samples: sorted.map((value) => Math.round(value * 100) / 100),
      p50: Math.round(percentile(sorted, 0.5) * 100) / 100,
      p95: Math.round(p95 * 100) / 100,
      min: Math.round((sorted[0] ?? Number.NaN) * 100) / 100,
      max: Math.round((sorted.at(-1) ?? Number.NaN) * 100) / 100,
      statements,
      budgetStatements: budget.statements,
      budgetP95Ms: budget.p95Ms,
      withinStatementBudget: statements <= budget.statements,
      withinLatencyBudget: budget.p95Ms === null ? null : p95 <= budget.p95Ms,
      error,
    })
    console.log(
      `[measure] ${scale.toLocaleString('en-US')} · ${id.padEnd(26)} ` +
        `p50 ${results.at(-1)!.p50}ms p95 ${results.at(-1)!.p95}ms ` +
        `${statements} statements (budget ${budget.statements})`
    )
  }

  // The three slowest reads by p95; their statements are what gets explained. Eight per read is
  // the cap, because EXPLAIN ANALYZE runs the statement and the heaviest reads have many.
  const slowest = results
    .filter((result) => !result.error)
    .sort((left, right) => right.p95 - left.p95)
    .slice(0, 3)
    .flatMap((result) => captured.filter((entry) => entry.read === result.id).slice(0, 8))
  return { results, slowest }
}

interface ExplainedStatement {
  read: string
  sql: string
  plan: string | null
  execution_ms: number | null
  planning_ms: number | null
  error: string | null
}

const numberAfter = (plan: string, label: string): number | null => {
  const match = new RegExp(`${label}: ([0-9.]+) ms`).exec(plan)
  return match ? Number(match[1]) : null
}

/**
 * `EXPLAIN (ANALYZE, BUFFERS)` for the statements behind the three slowest reads, keeping the
 * three with the longest measured execution time. It executes each statement, which is why the
 * rig refuses to run anywhere but an isolated database.
 *
 * A statement the rig cannot explain (a `SET`, or a parameter type Postgres will not infer
 * outside its original context) is reported with its error rather than dropped: a missing plan is
 * information too.
 */
async function explainSlowest(
  client: pg.Client,
  candidates: ReadonlyArray<{ read: string; sql: string; parameters: readonly unknown[] }>
): Promise<ExplainedStatement[]> {
  const explained: ExplainedStatement[] = []
  for (const entry of candidates) {
    if (!/^\s*(with|select)/i.test(entry.sql)) continue
    try {
      const result = await client.query<{ 'QUERY PLAN': string }>({
        text: `EXPLAIN (ANALYZE, BUFFERS) ${entry.sql}`,
        values: [...entry.parameters],
      })
      const plan = result.rows.map((row) => row['QUERY PLAN']).join('\n')
      explained.push({
        read: entry.read,
        sql: entry.sql,
        plan,
        execution_ms: numberAfter(plan, 'Execution Time'),
        planning_ms: numberAfter(plan, 'Planning Time'),
        error: null,
      })
    } catch (caught) {
      explained.push({
        read: entry.read,
        sql: entry.sql,
        plan: null,
        execution_ms: null,
        planning_ms: null,
        error: caught instanceof Error ? caught.message : String(caught),
      })
    }
  }
  return explained
    .sort((left, right) => (right.execution_ms ?? -1) - (left.execution_ms ?? -1))
    .slice(0, 3)
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2))
  const url = connectionString()
  // Before any Core import: the two reads that bind `getDatabase()` must land here.
  process.env.DATABASE_URL = url
  delete process.env.SARA_UNIT_TESTS

  const client = new pg.Client({ connectionString: url })
  await client.connect()
  const server = await client.query<{ version: string; settings: string }>(
    `SELECT version() AS version,
       (SELECT jsonb_object_agg(name, setting)::text FROM pg_settings
        WHERE name IN ('shared_buffers','work_mem','effective_cache_size','max_parallel_workers_per_gather','random_page_cost')) AS settings`
  )

  const report: Record<string, unknown> = {
    schema: 'sara.contacts.perf-rig.v1',
    generated_at: new Date().toISOString(),
    // The hardware and load a number is only meaningful with; the plan asks for both.
    host: {
      platform: process.platform,
      node: process.version,
      cpus: cpus().length,
      total_memory_bytes: totalmem(),
    },
    postgres: {
      version: server.rows[0]?.version ?? null,
      settings: server.rows[0]?.settings ? JSON.parse(server.rows[0].settings) : null,
    },
    distribution,
    budgets_source: 'apps/core/src/scripts/contacts-perf-budgets.ts',
    scales: [] as unknown[],
  }

  for (const scale of options.scales) {
    if (options.seed) await seed(client, scale, options.force)
    if (!options.measure) continue
    captured.length = 0
    const { results, slowest } = await measureAll(options, scale)
    const plans = await explainSlowest(client, slowest)
    ;(report.scales as unknown[]).push({
      contacts: scale,
      messages: distribution.messagesPerRun,
      samples_per_read: options.samples,
      reads: results,
      slowest_explained: plans,
      not_explained: ['detail.identity', 'review.unmatched'],
      failing_statement_budgets: results
        .filter((result) => !result.withinStatementBudget)
        .map((r) => r.id),
      failing_latency_budgets: results
        .filter((result) => result.withinLatencyBudget === false)
        .map((result) => result.id),
    })
  }

  await client.end()
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`[rig] report written to ${options.out}`)
}

// `tsx src/scripts/contacts-perf-rig.ts` runs it; an import (the budget test imports the budgets
// module, not this one) does not.
const invokedDirectly = process.argv[1]?.endsWith('contacts-perf-rig.ts') === true
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}

export { distribution, ids as contactsPerfRigIds, parseOptions }
