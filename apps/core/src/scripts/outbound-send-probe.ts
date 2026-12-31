import { createHash, randomUUID } from 'node:crypto'
import type { OutboundCapabilitiesRead, OutboundSendStatusRead } from '@sara/contracts'

/**
 * D8 send probe: one real message, sent by the owner principal to itself through SARA's normal
 * send path, to prove that path end to end once the drain is activated.
 *
 *   (default)          dry run: prints the sending account (id, provider, state), the masked
 *                      recipient, whether the heartbeat drain is active, whether this process has
 *                      the drain flag, and whether the outbound schema is ready. Writes nothing.
 *   --send             creates exactly one draft "SARA send probe <marker>" to the account's own
 *                      address and queues it (draft → queue → heartbeat drain). The provider is
 *                      never called from here. Waits until the send is `sent` (or ends otherwise)
 *                      and prints the provider reference.
 *   --verify <marker>  read-only: was the message with that marker ingested by mail sync?
 *
 *   --tenant <uuid> --user <uuid>  the owner principal (required)
 *   --account <uuid>               one of that principal's mail accounts (default: the first
 *                                  ready one, primary first)
 *   --marker <text>                with --send: use this marker (8–64 of A–Z a–z 0–9 -)
 *   --timeout-seconds <n>          with --send: how long to wait for the drain (default 900)
 *
 * The recipient is never a constant or an argument: it is the sending account's own address,
 * read at run time. `--send` refuses when the heartbeat does not show the drain running, and
 * refuses a marker that was used before (its request IDs are derived from the marker, so even a
 * repeated call could not queue a second message).
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/outbound-send-probe.ts --tenant <uuid> --user <uuid>
 *   pnpm exec tsx src/scripts/outbound-send-probe.ts --tenant <uuid> --user <uuid> --send
 *   pnpm exec tsx src/scripts/outbound-send-probe.ts --tenant <uuid> --user <uuid> --verify <marker>
 */

export const PROBE_SUBJECT_PREFIX = 'SARA send probe'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MARKER = /^[A-Za-z0-9-]{8,64}$/
const FINAL_STATES = new Set(['sent', 'failed', 'delivery_unknown', 'cancelled'])

export interface ProbeOptions {
  mode: 'dry_run' | 'send' | 'verify'
  tenantId: string
  userId: string
  accountId: string | null
  marker: string | null
  timeoutSeconds: number
}

type Actor = { tenantId: string; userId: string }
type Sender = OutboundCapabilitiesRead['senders'][number]

export interface ProbeState {
  senders: Sender[]
  delivery: OutboundCapabilitiesRead['delivery']
  binding: OutboundCapabilitiesRead['binding']
  /** `outbound_draft` and `outbound_send` exist. */
  outboundReady: boolean
  /** `HEARTBEAT_OUTBOUND_DRAIN_ENABLED` in this process (the worker's own environment decides). */
  drainFlag: boolean
}

export interface ProbeDeps {
  readState: (actor: Actor) => Promise<ProbeState>
  /** Drafts and sends of this principal whose subject carries the marker. */
  markerUses: (actor: Actor, subject: string) => Promise<{ drafts: number; sends: number }>
  createDraft: (
    actor: Actor,
    input: {
      request_id: string
      source_account_id: string
      to_addrs: Array<{ email: string }>
      subject: string
      body_text: string
    }
  ) => Promise<{ id: string; version: number }>
  queueSend: (
    actor: Actor,
    draftId: string,
    input: { expected_version: number; request_id: string }
  ) => Promise<{ id: string }>
  sendStatus: (actor: Actor, sendId: string) => Promise<OutboundSendStatusRead>
  /** Read-only: messages of this principal whose subject carries the marker. */
  ingested: (
    actor: Actor,
    subject: string
  ) => Promise<
    Array<{
      id: string
      source_account_id: string
      direction: string | null
      occurred_at: string | null
      ingested_at: string | null
    }>
  >
  sleep: (ms: number) => Promise<void>
  now: () => number
  newMarker: () => string
  log: (line: Record<string, unknown>) => void
}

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
}

function single(argv: string[], name: string): string | null {
  const found = values(argv, name)
  if (found.length > 1) throw new Error(`--${name} may be given once`)
  return found[0] ?? null
}

const KNOWN = new Set([
  '--send',
  '--verify',
  '--tenant',
  '--user',
  '--account',
  '--marker',
  '--timeout-seconds',
  '--help',
])

export function parseProbeArgs(argv: string[]): ProbeOptions {
  for (const token of argv)
    if (token.startsWith('--') && !KNOWN.has(token.split('=')[0]!))
      // There is deliberately no --to / --recipient: the recipient is the sender's own address.
      throw new Error(`Unknown option ${token.split('=')[0]}`)
  const send = argv.includes('--send')
  const verify = single(argv, 'verify')
  if (send && verify) throw new Error('Choose either --send or --verify')
  const tenantId = single(argv, 'tenant')
  const userId = single(argv, 'user')
  if (!tenantId || !UUID.test(tenantId)) throw new Error('--tenant <uuid> is required')
  if (!userId || !UUID.test(userId)) throw new Error('--user <uuid> is required')
  const accountId = single(argv, 'account')
  if (accountId && !UUID.test(accountId)) throw new Error('--account must be a uuid')
  const marker = verify ?? single(argv, 'marker')
  if (marker && !MARKER.test(marker))
    throw new Error('A marker is 8–64 characters of A–Z, a–z, 0–9 and -')
  if (marker && !send && !verify) throw new Error('--marker needs --send')
  const timeout = single(argv, 'timeout-seconds')
  const timeoutSeconds = timeout === null ? 900 : Number(timeout)
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 3600)
    throw new Error('--timeout-seconds must be an integer between 10 and 3600')
  return {
    mode: send ? 'send' : verify ? 'verify' : 'dry_run',
    tenantId: tenantId.toLowerCase(),
    userId: userId.toLowerCase(),
    accountId: accountId?.toLowerCase() ?? null,
    marker,
    timeoutSeconds,
  }
}

/** `fabian@example.com` → `s***@e***.com`: enough to recognise, not enough to copy. */
export function maskAddress(address: string): string {
  const [local = '', domain = ''] = address.split('@')
  const dot = domain.lastIndexOf('.')
  const host = dot > 0 ? domain.slice(0, dot) : domain
  const tld = dot > 0 ? domain.slice(dot) : ''
  return `${local.slice(0, 1)}***@${host.slice(0, 1)}***${tld}`
}

export function probeSubject(marker: string): string {
  return `${PROBE_SUBJECT_PREFIX} ${marker}`
}

/** A stable UUID per marker and step, so a repeated call reuses Core's idempotency receipt. */
export function probeRequestId(marker: string, step: 'create' | 'send'): string {
  const hex = createHash('sha256').update(`sara-send-probe:${step}:${marker}`).digest('hex')
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function chooseSender(senders: Sender[], accountId: string | null): Sender | null {
  if (accountId) return senders.find((sender) => sender.account_id === accountId) ?? null
  return senders.find((sender) => sender.state === 'ready') ?? null
}

export async function runSendProbe(
  options: ProbeOptions,
  deps: ProbeDeps
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const actor = { tenantId: options.tenantId, userId: options.userId }
  const principal = { tenant_id: actor.tenantId, user_id: actor.userId }

  if (options.mode === 'verify') {
    const marker = options.marker!
    const rows = await deps.ingested(actor, probeSubject(marker))
    return {
      ok: rows.length > 0,
      report: {
        mode: 'verify',
        principal,
        marker,
        ingested: rows.length > 0,
        messages: rows.length,
        sent_copies: rows.filter((row) => row.direction === 'outbound').length,
        received_copies: rows.filter((row) => row.direction === 'inbound').length,
        accounts: [...new Set(rows.map((row) => row.source_account_id))],
        first_ingested_at:
          rows
            .map((row) => row.ingested_at)
            .filter((value): value is string => Boolean(value))
            .sort()[0] ?? null,
      },
    }
  }

  const state = await deps.readState(actor)
  const sender = chooseSender(state.senders, options.accountId)
  const recipient = sender?.address?.email ?? null
  const refusals: string[] = []
  if (!state.outboundReady) refusals.push('outbound_unavailable')
  if (!sender) refusals.push(options.accountId ? 'account_not_found' : 'no_ready_sender')
  else if (sender.state !== 'ready') refusals.push(`sender_${sender.state}`)
  else if (!recipient) refusals.push('sender_no_address')
  if (state.delivery.automatic !== 'active') refusals.push('drain_not_active')
  const base = {
    principal,
    account: sender
      ? {
          id: sender.account_id,
          provider: sender.provider,
          state: sender.state,
          recipient_masked: recipient ? maskAddress(recipient) : null,
        }
      : null,
    senders_considered: state.senders.length,
    drain: {
      heartbeat: state.delivery,
      env_flag_in_this_process: state.drainFlag,
    },
    schema: {
      outbound_tables: state.outboundReady,
      delivery_commands: state.binding.schema,
      pending_migration: state.binding.pending_migration,
    },
    send_allowed: refusals.length === 0,
    refusals,
  }
  if (options.mode === 'dry_run') return { ok: true, report: { mode: 'dry_run', ...base } }
  if (refusals.length) return { ok: false, report: { mode: 'send', ...base, outcome: 'refused' } }

  const marker = options.marker ?? deps.newMarker()
  const subject = probeSubject(marker)
  const uses = await deps.markerUses(actor, subject)
  if (uses.drafts > 0 || uses.sends > 0) {
    return {
      ok: false,
      report: {
        mode: 'send',
        ...base,
        marker,
        outcome: 'refused',
        refusals: ['marker_already_used'],
        marker_uses: uses,
      },
    }
  }
  const draft = await deps.createDraft(actor, {
    request_id: probeRequestId(marker, 'create'),
    source_account_id: sender!.account_id,
    to_addrs: [{ email: recipient! }],
    subject,
    body_text:
      `This message was sent by SARA's send probe to check the outbound mail path.\n` +
      `Marker: ${marker}\nIt went only to this mailbox's own address and needs no action.`,
  })
  const queued = await deps.queueSend(actor, draft.id, {
    expected_version: draft.version,
    request_id: probeRequestId(marker, 'send'),
  })
  deps.log({ step: 'queued', marker, draft_id: draft.id, send_id: queued.id })
  const deadline = deps.now() + options.timeoutSeconds * 1000
  let status = await deps.sendStatus(actor, queued.id)
  while (!FINAL_STATES.has(status.state) && deps.now() < deadline) {
    await deps.sleep(5_000)
    status = await deps.sendStatus(actor, queued.id)
    deps.log({ step: 'status', send_id: queued.id, state: status.state, attempts: status.attempts })
  }
  return {
    ok: status.state === 'sent',
    report: {
      mode: 'send',
      ...base,
      marker,
      draft_id: draft.id,
      send_id: queued.id,
      outcome: FINAL_STATES.has(status.state) ? status.state : 'timed_out',
      state: status.state,
      attempts: status.attempts,
      provider_reference: status.provider_reference,
      sent_at: status.sent_at,
      error: status.error
        ? { code: status.error.code, http_status: status.error.http_status }
        : null,
      next: `pnpm exec tsx src/scripts/outbound-send-probe.ts --tenant ${actor.tenantId} --user ${actor.userId} --verify ${marker}`,
    },
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/outbound-send-probe.ts --tenant <uuid> --user <uuid>\n' +
        '         [--account <uuid>] [--send [--marker <text>] [--timeout-seconds 900] | --verify <marker>]\n' +
        '  Without --send nothing is written. The recipient is always the sender account itself.\n'
    )
    return
  }
  const options = parseProbeArgs(argv)
  // Query logging goes to stdout outside production; this output is one JSON document.
  const { closeDatabase, getDatabase, suppressDatabaseQueryLog } =
    await import('../config/database')
  suppressDatabaseQueryLog()
  const { sql } = await import('kysely')
  const { runWithDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  const { OutboundCapabilityService } =
    await import('../services/outbound/capabilities/OutboundCapabilityService')
  const { isOutboundDrainActivated } =
    await import('../services/outbound/delivery/OutboundSendDrain')
  const { outboundDraftService } = await import('../services/outbound/drafts/OutboundDraftService')
  const { outboundDeliveryCommands } =
    await import('../services/outbound/delivery/OutboundDeliveryCommands')
  const db = getDatabase()
  const context = {
    tenantId: options.tenantId,
    userId: options.userId,
    tenantRole: 'worker',
    isPlatformAdmin: false,
  }
  const scoped = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext(context, work)
  const deps: ProbeDeps = {
    readState: (actor) =>
      scoped(async () => {
        const read = await new OutboundCapabilityService(db).read(actor, {})
        return {
          senders: read.senders,
          delivery: read.delivery,
          binding: read.binding,
          outboundReady: read.compose_reason_code !== 'outbound_unavailable',
          drainFlag: isOutboundDrainActivated(),
        }
      }),
    markerUses: (actor, subject) =>
      scoped(async () => {
        const result = await sql<{ drafts: string; sends: string }>`
          SELECT
            (SELECT count(*) FROM public.outbound_draft
              WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
                AND subject = ${subject})::text AS drafts,
            (SELECT count(*) FROM public.outbound_send
              WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
                AND subject = ${subject})::text AS sends
        `.execute(db)
        return {
          drafts: Number(result.rows[0]?.drafts ?? 0),
          sends: Number(result.rows[0]?.sends ?? 0),
        }
      }),
    createDraft: (actor, input) => scoped(() => outboundDraftService.create(actor, input)),
    queueSend: (actor, draftId, input) =>
      scoped(() => outboundDraftService.send(actor, draftId, input)),
    sendStatus: (actor, sendId) => scoped(() => outboundDeliveryCommands.status(actor, sendId)),
    ingested: (actor, subject) =>
      scoped(() =>
        db
          .transaction()
          .setAccessMode('read only')
          .execute(async (trx) => {
            const result = await sql<{
              id: string
              source_account_id: string
              direction: string | null
              occurred_at: Date | null
              ingested_at: Date | null
            }>`
              SELECT id, source_account_id, direction::text AS direction,
                coalesce(sent_at, received_at) AS occurred_at, ingested_at
              FROM public.email_message
              WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
                AND deleted_at IS NULL AND strpos(subject_raw, ${subject}) > 0
              ORDER BY ingested_at
            `.execute(trx)
            return result.rows.map((row) => ({
              id: row.id,
              source_account_id: row.source_account_id,
              direction: row.direction,
              occurred_at: row.occurred_at ? new Date(row.occurred_at).toISOString() : null,
              ingested_at: row.ingested_at ? new Date(row.ingested_at).toISOString() : null,
            }))
          })
      ),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    newMarker: () => randomUUID(),
    log: (line) => process.stderr.write(`${JSON.stringify(line)}\n`),
  }
  try {
    const result = await runSendProbe(options, deps)
    process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`)
    if (!result.ok) process.exitCode = 1
  } finally {
    await closeDatabase()
  }
}

if (process.argv[1] && /outbound-send-probe\.[cm]?[tj]s$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
