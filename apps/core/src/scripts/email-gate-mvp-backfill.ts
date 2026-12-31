import { getDatabase } from '../config/database'
import { emailGateProductionService } from '../services/EmailGateProductionService'
import {
  accountEmailGateBackfillResult,
  createEmailGateBackfillCounters,
  createEmailGateBackfillProgress,
} from './email-gate-mvp-backfill-accounting'

interface Args {
  tenantId: string
  sinceDays: number
  batchSize: number
  provider: 'all' | 'google' | 'microsoft'
  mailboxId: string | null
  limit: number | null
  offset: number
  execute: boolean
}

function parseArgs(argv: string[]): Args {
  const map = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const value = argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : 'true'
    map.set(key, value)
  }

  const tenantId = map.get('tenant') || ''
  if (!tenantId) {
    throw new Error(
      'Usage: tsx src/scripts/email-gate-mvp-backfill.ts --tenant <tenant-id> [--since-days 730] [--batch-size 100] [--provider all|google|microsoft] [--mailbox <mailbox-id>] [--limit 1000] [--offset 0] [--execute]'
    )
  }

  const sinceDays = Number(map.get('since-days') || '730')
  const batchSize = Number(map.get('batch-size') || '100')
  const provider = String(map.get('provider') || 'all')
  const mailboxId = map.get('mailbox') || null
  const limitRaw = map.get('limit')
  const offset = Number(map.get('offset') || '0')
  const execute = String(map.get('execute') || 'false').toLowerCase() === 'true'

  return {
    tenantId,
    sinceDays: Number.isFinite(sinceDays) ? Math.max(1, sinceDays) : 730,
    batchSize: Number.isFinite(batchSize) ? Math.max(1, Math.min(batchSize, 500)) : 100,
    provider: ['all', 'google', 'microsoft'].includes(provider)
      ? (provider as Args['provider'])
      : 'all',
    mailboxId,
    limit: limitRaw && Number.isFinite(Number(limitRaw)) ? Math.max(1, Number(limitRaw)) : null,
    offset: Number.isFinite(offset) ? Math.max(0, offset) : 0,
    execute,
  }
}

async function countInboundCandidates(input: {
  tenantId: string
  since: Date
  mailboxId: string | null
  provider: 'all' | 'google' | 'microsoft'
}) {
  const db = getDatabase()
  let query = db
    .selectFrom('email_message')
    .select(({ fn }) => [fn.countAll<number>().as('count')])
    .where('tenant_id', '=', input.tenantId)
    .where('deleted_at', 'is', null)
    .where('direction', '=', 'inbound')
    .where((eb) =>
      eb.or([
        eb('received_at', '>=', input.since),
        eb('sent_at', '>=', input.since),
        eb('ingested_at', '>=', input.since),
      ])
    )

  if (input.mailboxId) {
    query = query.where('source_account_id', '=', input.mailboxId)
  }
  if (input.provider !== 'all') {
    query = query.where('source_provider', '=', input.provider)
  }

  const row = await query.executeTakeFirst()
  return Number(row?.count || 0)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const since = new Date(Date.now() - args.sinceDays * 24 * 3600 * 1000)

  const [summary, inboundCandidates] = await Promise.all([
    emailGateProductionService.getBackfillSummary({
      tenantId: args.tenantId,
      since,
      mailboxId: args.mailboxId,
      provider: args.provider,
    }),
    countInboundCandidates({
      tenantId: args.tenantId,
      since,
      mailboxId: args.mailboxId,
      provider: args.provider,
    }),
  ])

  if (!args.execute) {
    console.log(
      JSON.stringify(
        {
          mode: 'dry_run',
          tenant_id: args.tenantId,
          since_iso: since.toISOString(),
          provider: args.provider,
          mailbox_id: args.mailboxId,
          batch_size: args.batchSize,
          inbound_candidates: inboundCandidates,
          outbound_reference_total: summary.outbound_total,
          backfill_summary: summary,
        },
        null,
        2
      )
    )
    return
  }

  const counters = createEmailGateBackfillCounters()

  const startedAt = Date.now()
  let offset = args.offset
  const hardLimit = args.limit

  while (true) {
    const remaining =
      hardLimit == null ? args.batchSize : Math.min(args.batchSize, hardLimit - counters.scanned)
    if (remaining <= 0) break

    const batch = await emailGateProductionService.listBackfillMessages({
      tenantId: args.tenantId,
      since,
      mailboxId: args.mailboxId,
      provider: args.provider,
      direction: 'inbound',
      limit: remaining,
      offset,
    })

    if (!batch.length) break

    for (const message of batch) {
      counters.scanned += 1
      try {
        const result = await emailGateProductionService.processInboundMessage({
          tenantId: args.tenantId,
          messageId: message.id,
          workerId: `email-gate-mvp-backfill-${Date.now()}`,
        })
        accountEmailGateBackfillResult(counters, result)
      } catch (error) {
        counters.failures += 1
        console.error(
          JSON.stringify(
            {
              level: 'error',
              message_id: message.id,
              error: error instanceof Error ? error.message : String(error),
            },
            null,
            2
          )
        )
      }
    }

    offset += batch.length

    console.log(
      JSON.stringify(
        {
          mode: 'execute',
          tenant_id: args.tenantId,
          progress: createEmailGateBackfillProgress(counters, inboundCandidates),
          counters,
          elapsed_ms: Date.now() - startedAt,
        },
        null,
        2
      )
    )
  }

  console.log(
    JSON.stringify(
      {
        mode: 'execute_complete',
        tenant_id: args.tenantId,
        since_iso: since.toISOString(),
        provider: args.provider,
        mailbox_id: args.mailboxId,
        inbound_candidates: inboundCandidates,
        outbound_reference_total: summary.outbound_total,
        counters,
        elapsed_ms: Date.now() - startedAt,
        backfill_summary: summary,
      },
      null,
      2
    )
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
