/**
 * Read-only dry run of the rule-based waiting assessor (decision D3).
 *
 * It prints exactly what the heartbeat lane `contacts.waiting_assessor` WOULD write, with the
 * reasoning behind every conversation: which message it read, when that message arrived, which
 * rule fired and which words matched. It has no apply path at all — this script can never write
 * an assessment, and it opens its transactions read-only.
 *
 *   --tenant <uuid> --user <uuid>   the mailbox owner to plan for (repeatable as a pair)
 *   --contact <uuid>[,..]           only these contacts (otherwise the lane's own discovery)
 *   --limit <n>                     contacts per owner, 1..200 (default 25)
 *   --owners <n>                    mailbox owners, 1..50 (default 5); ignored with --tenant
 *   --explain                       one line per conversation, not only the per-contact summary
 *   --assume-coverage-since <iso>   DIAGNOSTIC: pretend the mailboxes are complete from that
 *                                   instant, to see what the rules would say while a mailbox is
 *                                   behind. Never writes, and the lane itself refuses it.
 *   --json                          machine-readable output instead of the text report
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/contacts-waiting-assessor.ts --tenant <uuid> --user <uuid> --explain
 */

function values(argv: string[], name: string): string[] {
  const found: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (token === `--${name}`) {
      const next = argv[index + 1]
      if (!next || next.startsWith('--')) throw new Error(`--${name} needs a value`)
      found.push(next)
      index += 1
    } else if (token.startsWith(`--${name}=`)) found.push(token.slice(name.length + 3))
  }
  return found
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean)
}

function integer(argv: string[], name: string, fallback: number): number {
  const [raw] = values(argv, name)
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed)) throw new Error(`--${name} must be an integer`)
  return parsed
}

export interface WaitingAssessorDryRunOptions {
  readonly tenantIds: readonly string[]
  readonly userIds: readonly string[]
  readonly contactIds: readonly string[]
  readonly limit: number
  readonly owners: number
  readonly explain: boolean
  readonly assumeCoverageSince: string | null
  readonly json: boolean
}

const KNOWN = new Set([
  '--tenant',
  '--user',
  '--contact',
  '--limit',
  '--owners',
  '--explain',
  '--assume-coverage-since',
  '--json',
  '--help',
])

export function parseWaitingAssessorArgs(argv: string[]): WaitingAssessorDryRunOptions {
  for (const token of argv)
    if (token.startsWith('--') && !KNOWN.has(token.split('=')[0]!))
      throw new Error(`Unknown option ${token}`)
  const tenantIds = values(argv, 'tenant')
  const userIds = values(argv, 'user')
  if (tenantIds.length !== userIds.length) throw new Error('--tenant and --user are given as pairs')
  const [since] = values(argv, 'assume-coverage-since')
  if (since !== undefined && !Number.isFinite(Date.parse(since)))
    throw new Error('--assume-coverage-since must be an ISO instant')
  return {
    tenantIds,
    userIds,
    contactIds: values(argv, 'contact'),
    limit: Math.max(1, Math.min(integer(argv, 'limit', 25), 200)),
    owners: Math.max(1, Math.min(integer(argv, 'owners', 5), 50)),
    explain: argv.includes('--explain'),
    assumeCoverageSince: since ? new Date(since).toISOString() : null,
    json: argv.includes('--json'),
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/contacts-waiting-assessor.ts [--tenant <uuid> --user <uuid>]\n' +
        '         [--contact <uuid>[,..]] [--limit 25] [--owners 5] [--explain]\n' +
        '         [--assume-coverage-since <iso>] [--json]\n' +
        '  Read-only: this script has no apply path and never writes an assessment.\n'
    )
    return
  }
  const options = parseWaitingAssessorArgs(argv)
  const { closeDatabase, getDatabase, suppressDatabaseQueryLog } =
    await import('../config/database')
  suppressDatabaseQueryLog()
  const { runWithDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  const { WaitingAssessorService, readWaitingAssessorSchema } =
    await import('../services/contacts/attention/WaitingAssessorService')
  const { discoverWaitingAssessorActors } =
    await import('../services/contacts/attention/WaitingAssessorLane')
  const db = getDatabase()
  const platform = {
    tenantId: null,
    userId: null,
    tenantRole: 'platform_worker',
    isPlatformAdmin: true,
  } as const
  try {
    const schema = await runWithDatabaseTenantContext(platform, () => readWaitingAssessorSchema(db))
    const service = new WaitingAssessorService(db)
    const actors = options.tenantIds.length
      ? options.tenantIds.map((tenantId, index) => ({
          tenant_id: tenantId,
          user_id: options.userIds[index]!,
        }))
      : await runWithDatabaseTenantContext(platform, () =>
          discoverWaitingAssessorActors(db, options.owners)
        )
    const report: Record<string, unknown>[] = []
    const totals = {
      contacts: 0,
      would_insert: 0,
      would_close: 0,
      unchanged: 0,
      waiting_on_us: 0,
      waiting_on_them: 0,
      none: 0,
      unknown_conversations: 0,
      manual_conversations: 0,
    }
    const unknownReasons = new Map<string, number>()
    for (const actor of actors) {
      const context = {
        tenantId: actor.tenant_id,
        userId: actor.user_id,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      }
      const contacts = options.contactIds.length
        ? [...options.contactIds]
        : await runWithDatabaseTenantContext(context, () =>
            service.discoverContacts(actor.tenant_id, actor.user_id, options.limit)
          )
      for (const contactId of contacts) {
        const plan = await runWithDatabaseTenantContext(context, () =>
          service.planContact(actor.tenant_id, actor.user_id, contactId, {
            assumeCoverageSince: options.assumeCoverageSince ?? undefined,
          })
        )
        totals.contacts += 1
        totals.waiting_on_us += plan.counts.us
        totals.waiting_on_them += plan.counts.them
        totals.none += plan.counts.none
        totals.unknown_conversations += plan.counts.unknown
        totals.manual_conversations += plan.counts.manual
        if (plan.unchanged) totals.unchanged += 1
        for (const thread of plan.threads) {
          if (thread.action === 'insert' || thread.action === 'supersede') totals.would_insert += 1
          if (thread.action === 'supersede' || thread.action === 'close') totals.would_close += 1
          if (thread.outcome?.value === null)
            unknownReasons.set(
              thread.outcome.reasonCode,
              (unknownReasons.get(thread.outcome.reasonCode) ?? 0) + 1
            )
        }
        // Conversations the run never looked at have no per-conversation reason; they are counted
        // here so the unknown total always reconciles with the reasons below it.
        const beyondBound = plan.threadsTotal - plan.threadsRead
        if (beyondBound > 0)
          unknownReasons.set(
            'conversations_beyond_run_bound',
            (unknownReasons.get('conversations_beyond_run_bound') ?? 0) + beyondBound
          )
        report.push({
          tenant_id: plan.tenantId,
          principal_id: plan.principalId,
          contact_id: plan.contactId,
          time_zone: plan.timeZone,
          mail_coverage: {
            quality: plan.mailCoverage.quality,
            since: plan.mailCoverage.since,
            reason_code: plan.mailCoverage.reasonCode,
          },
          conversations_total: plan.threadsTotal,
          conversations_read: plan.threadsRead,
          counts: plan.counts,
          coverage: plan.coverage,
          reason_code: plan.reasonCode,
          unchanged: plan.unchanged,
          ...(options.explain
            ? {
                conversations: plan.threads.map((thread) => ({
                  thread_id: thread.threadId,
                  action: thread.action,
                  value: thread.outcome?.value ?? null,
                  reason_code: thread.outcome?.reasonCode ?? null,
                  message: thread.outcome?.decidingMessageId ?? null,
                  message_at: thread.outcome?.decidingMessageAt ?? null,
                  pattern: thread.outcome?.matchedPattern ?? null,
                  elapsed_working_days: thread.outcome?.elapsedWorkingDays ?? null,
                  waiting_since: thread.outcome?.waitingSince ?? null,
                  next_due_at: thread.outcome?.nextDueAt ?? null,
                })),
              }
            : {}),
        })
      }
    }
    const document = {
      mode: 'dry_run_read_only',
      schema_ready: schema.ready,
      schema_missing: schema.missing,
      assume_coverage_since: options.assumeCoverageSince,
      owners: actors.length,
      totals,
      unknown_reasons: Object.fromEntries([...unknownReasons].sort()),
      contacts: report,
    }
    if (options.json) {
      process.stdout.write(`${JSON.stringify(document, null, 2)}\n`)
      return
    }
    const lines: string[] = [
      `waiting assessor dry run (read-only, nothing is written)`,
      `  migration applied: ${schema.ready ? 'yes' : `no - ${schema.missing.join(', ')}`}`,
      `  mailbox owners: ${actors.length}   contacts planned: ${totals.contacts}`,
      `  would insert ${totals.would_insert} assessment(s), close ${totals.would_close}, leave ${totals.unchanged} contact(s) unchanged`,
      `  conversations: waiting on us ${totals.waiting_on_us}, on them ${totals.waiting_on_them}, nobody ${totals.none}, unknown ${totals.unknown_conversations}, manual ${totals.manual_conversations}`,
    ]
    if (unknownReasons.size) {
      lines.push('  why unknown:')
      for (const [reason, count] of [...unknownReasons].sort())
        lines.push(`    ${reason}: ${count}`)
    }
    for (const entry of report) {
      lines.push(
        `  contact ${String(entry.contact_id)} coverage=${String(entry.coverage)}` +
          ` conversations=${String(entry.conversations_read)}/${String(entry.conversations_total)}` +
          ` ${JSON.stringify(entry.counts)}${entry.reason_code ? ` reason=${String(entry.reason_code)}` : ''}`
      )
      const conversations = entry.conversations as Array<Record<string, unknown>> | undefined
      for (const conversation of conversations ?? [])
        lines.push(
          `      ${String(conversation.action)} ${String(conversation.value ?? 'unknown')}` +
            ` ${String(conversation.reason_code)}` +
            `${conversation.pattern ? ` pattern=${String(conversation.pattern)}` : ''}` +
            `${conversation.message ? ` message=${String(conversation.message)} at=${String(conversation.message_at)}` : ''}` +
            `${conversation.elapsed_working_days === null || conversation.elapsed_working_days === undefined ? '' : ` working_days=${String(conversation.elapsed_working_days)}`}`
        )
    }
    process.stdout.write(`${lines.join('\n')}\n`)
  } finally {
    await closeDatabase()
  }
}

if (process.argv[1] && /contacts-waiting-assessor\.[cm]?[tj]s$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
