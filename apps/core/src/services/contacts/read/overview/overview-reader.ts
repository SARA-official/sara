import { ContactsV2OverviewResponseSchema } from '@sara/contracts'
import type { FastifyRequest } from 'fastify'
import { performance } from 'node:perf_hooks'
import { sql, type Kysely } from 'kysely'
import type { AuthorizedContactScope } from '../scope/AuthorizedContactScope'
import { mailCoverageWire, unknownMailCoverage, type MailCoverage } from '../scope/MailCoverage'
import { getDatabase, type Database } from '../../../../config/database'
import { ContactProposalReader } from '../../work/proposal-reader'
import { ContactTaskReader } from '../../work/task-reader'
import { ContactOverviewProjectionService } from './ContactOverviewProjectionService'
import {
  ObjectWikiContactSummaryReader,
  type ContactWikiLanguage,
  type ContactWikiReader,
  type ContactWikiSummary,
} from './wiki-reader'
import type {
  ContactOverviewPhaseTimings,
  ContactOverviewScope,
  OverviewQuality,
  OverviewSource,
} from './types'

/** The part of the authorized scope the overview response states. */
function overviewScope(value: AuthorizedContactScope): ContactOverviewScope {
  return {
    tenantId: value.tenantId,
    principalId: value.principalId,
    contactId: value.contactId,
    accountIds: value.accountIds,
    permissionRevision: value.permissionRevision,
    sourceWatermark: value.sourceWatermark,
    sourceCoverage: value.sourceCoverage,
    mailCoverage: value.mailCoverage,
  }
}

type OverviewResponse = ReturnType<typeof ContactsV2OverviewResponseSchema.parse>

function combineQuality(values: readonly OverviewQuality[]): OverviewQuality {
  if (values.includes('unknown')) return 'unknown'
  if (values.includes('partial')) return 'partial'
  return 'complete'
}

function count(value: number | null, quality: OverviewQuality) {
  if (quality === 'unknown') return { value: null, relation: 'unknown' as const }
  return value === null
    ? { value: null, relation: 'unknown' as const }
    : { value, relation: quality === 'complete' ? ('exact' as const) : ('lower_bound' as const) }
}

type Count = ReturnType<typeof count>

/**
 * Each direction's share of the exchange in basis points, from two exact counts only. A lower
 * bound or an unknown count cannot state a share, and nothing exchanged has none.
 */
export function trafficRatioBps(
  inbound: Count,
  outbound: Count
): { inbound: number; outbound: number } | null {
  if (inbound.relation !== 'exact' || outbound.relation !== 'exact') return null
  const total = inbound.value + outbound.value
  if (total === 0) return null
  const outboundBps = Math.round((outbound.value * 10_000) / total)
  return { inbound: 10_000 - outboundBps, outbound: outboundBps }
}

/**
 * Where the complete, paged list of a preview lives: the contact's Data tab, whose Work card
 * reads `GET /api/contacts/:id/work` page by page; the anchor names the section (or one row).
 */
export function contactWorkHref(contactId: string, anchor: string): string {
  return `/contacts/${encodeURIComponent(contactId)}?tab=data#${anchor}`
}

/** Opens this draft in the contact page's composer, which follows `?compose=<draftId>`. */
export function contactDraftHref(contactId: string, draftId: string): string {
  return `/contacts/${encodeURIComponent(contactId)}?compose=${encodeURIComponent(draftId)}`
}

/** The composer opened without a draft lists every saved draft for the contact, paged. */
export function contactDraftsHref(contactId: string): string {
  return `/contacts/${encodeURIComponent(contactId)}?compose=new`
}

export interface ContactDraftReadItem {
  readonly id: string
  /** Empty when the draft has no subject yet. */
  readonly subject: string
  /** `To` recipients as written: `Name <address>` or the address alone. */
  readonly recipients: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ContactDraftReadResult {
  readonly items: readonly ContactDraftReadItem[]
  readonly total: number
  readonly quality: OverviewQuality
}

export interface ContactDraftReader {
  read(tenantId: string, principalId: string, contactId: string): Promise<ContactDraftReadResult>
}

interface OpenDraftRow {
  id: string
  subject: string | null
  to_addrs: unknown
  created_at: Date
  updated_at: Date
}

type OpenDraftPageRow = { total: string } & {
  [Key in keyof OpenDraftRow]: OpenDraftRow[Key] | null
}

function draftRecipients(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const { name, email } = entry as { name?: unknown; email?: unknown }
    if (typeof email !== 'string' || !email.trim()) return []
    const label = typeof name === 'string' ? name.trim() : ''
    return [label ? `${label} <${email.trim()}>` : email.trim()]
  })
}

/**
 * The principal's own unsent drafts to this contact, newest first, with an exact total: the
 * filter `OutboundDraftService.listPage` applies (state `draft`, written by the principal, this
 * contact). Row security limits `outbound_draft` to the principal's own rows as well.
 */
export class OpenDraftReader implements ContactDraftReader {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly limit = 5
  ) {}

  async read(
    tenantId: string,
    principalId: string,
    contactId: string
  ): Promise<ContactDraftReadResult> {
    const predicate = sql`tenant_id = ${tenantId}::uuid AND user_id = ${principalId}::uuid
      AND state = 'draft' AND contact_id = ${contactId}::uuid`
    // The summary remains present when the preview is empty. Keep timestamps as pg dates and
    // the exact principal/state/contact predicate on both branches, in one scoped round trip.
    const rows = await sql<OpenDraftPageRow>`WITH summary AS (
      SELECT count(*)::text AS total FROM public.outbound_draft WHERE ${predicate}
    ), page AS (
      SELECT id, subject, to_addrs, created_at, updated_at FROM public.outbound_draft
      WHERE ${predicate} ORDER BY updated_at DESC, id DESC LIMIT ${this.limit}
    ) SELECT summary.total, page.id, page.subject, page.to_addrs, page.created_at, page.updated_at
      FROM summary LEFT JOIN page ON true ORDER BY page.updated_at DESC, page.id DESC`.execute(
      this.db
    )
    return {
      items: rows.rows
        .filter((row): row is OpenDraftRow & { total: string } => row.id !== null)
        .map((row) => ({
          id: row.id,
          subject: (row.subject ?? '').trim(),
          recipients: draftRecipients(row.to_addrs),
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
        })),
      total: Number(rows.rows[0]?.total ?? 0),
      quality: 'complete',
    }
  }
}

/**
 * Everything ready on the overview, counted: proposals, open tasks and open drafts. Exact only
 * when every source is complete; a source that could not be read leaves at least the others.
 */
export function readyCount(
  parts: ReadonlyArray<{ readonly total: number; readonly quality: OverviewQuality }>
): Count {
  const known = parts.filter((part) => part.quality !== 'unknown')
  const total = known.reduce((sum, part) => sum + part.total, 0)
  if (parts.every((part) => part.quality === 'complete')) return { value: total, relation: 'exact' }
  return total > 0
    ? { value: total, relation: 'lower_bound' }
    : { value: null, relation: 'unknown' }
}

function maxIso(values: readonly (string | null)[]): string | null {
  return (
    values
      .filter((value): value is string => value !== null)
      .sort()
      .at(-1) ?? null
  )
}

export interface ContactOverviewReaderDependencies {
  readonly projection?: Pick<ContactOverviewProjectionService, 'read'>
  readonly wiki?: ContactWikiReader
  readonly proposals?: Pick<ContactProposalReader, 'read'>
  readonly tasks?: Pick<ContactTaskReader, 'read'>
  readonly drafts?: ContactDraftReader
  readonly db?: Kysely<Database>
}

export class ContactOverviewReader {
  private readonly db: Kysely<Database>
  private readonly wiki: ContactWikiReader
  private readonly projection: Pick<ContactOverviewProjectionService, 'read'>
  private readonly proposals: Pick<ContactProposalReader, 'read'>
  private readonly tasks: Pick<ContactTaskReader, 'read'>
  private readonly drafts: ContactDraftReader

  constructor(dependencies: ContactOverviewReaderDependencies = {}) {
    this.db = dependencies.db ?? getDatabase()
    this.wiki = dependencies.wiki ?? new ObjectWikiContactSummaryReader()
    this.projection = dependencies.projection ?? new ContactOverviewProjectionService(this.db)
    this.proposals = dependencies.proposals ?? new ContactProposalReader()
    this.tasks = dependencies.tasks ?? new ContactTaskReader(this.db)
    this.drafts = dependencies.drafts ?? new OpenDraftReader(this.db)
  }

  async read(
    request: FastifyRequest,
    contactId: string,
    requestId: string,
    language: ContactWikiLanguage = 'en',
    timings?: ContactOverviewPhaseTimings
  ): Promise<OverviewResponse> {
    const readerStartedAt = performance.now()
    const principalId = request.user?.id
    const tenantId = request.tenantId
    if (!principalId || !tenantId) throw new Error('AUTH_REQUIRED')
    const serverNow = new Date().toISOString()
    // The stored snapshot carries its source coverage and as-of time. Only contact authorization
    // and projection RLS run here; mail coverage and attention are computed by prepared.refresh.
    const projectionStartedAt = performance.now()
    const projection = timings
      ? await this.projection.read({ tenantId, principalId, contactId }, timings)
      : await this.projection.read({ tenantId, principalId, contactId })
    if (timings) timings.projection_total_ms = performance.now() - projectionStartedAt
    const resolvedScope: ContactOverviewScope = projection.scope
      ? overviewScope(projection.scope)
      : {
          tenantId,
          principalId,
          contactId,
          accountIds: [],
          permissionRevision: 'overview_projection_pending',
          sourceWatermark: null,
          sourceCoverage: 'unknown',
          mailCoverage: unknownMailCoverage('overview_projection_pending'),
        }
    const projectionReason = `overview_projection_${projection.state}`
    const attentionResult = projection.attention ?? {
      ...this.emptySource('contact_waiting_assessment'),
      reasonCodes: [projectionReason],
    }
    const trafficResult = projection.traffic ?? {
      ...this.emptySource('communication_metrics'),
      reasonCodes: [projectionReason],
      mailCoverage: undefined as MailCoverage | undefined,
    }
    // Wiki is supplementary: a cold/decryption-recovery read must not hold the whole overview.
    // Use it if it finishes with the other sources; otherwise state that it is still pending.
    // The dossier remains the canonical, bounded read of the complete wiki.
    let wiki: OverviewSource<ContactWikiSummary> = {
      source: 'object_wiki',
      quality: 'unknown',
      reasonCodes: ['wiki_read_pending'],
      generatedAt: null,
      sourceWatermark: null,
      projectionVersion: null,
      data: null,
    }
    void this.wiki.read({ tenantId, principalId, contactId, language }).then(
      (result) => {
        wiki = result
      },
      () => {
        wiki = { ...wiki, reasonCodes: ['wiki_unavailable'] }
      }
    )
    const workStartedAt = performance.now()
    const proposalsStartedAt = performance.now()
    const proposalsPromise = this.proposals
      .read(tenantId, contactId, undefined, undefined, principalId)
      .catch(() => ({ items: [], total: 0, quality: 'unknown' as const }))
      .finally(() => {
        if (timings) timings.proposals_ms = performance.now() - proposalsStartedAt
      })
    const tasksStartedAt = performance.now()
    const tasksPromise = this.tasks
      .read(tenantId, contactId)
      .catch(() => ({ items: [], total: 0, quality: 'unknown' as const }))
      .finally(() => {
        if (timings) timings.tasks_ms = performance.now() - tasksStartedAt
      })
    const draftsStartedAt = performance.now()
    const draftsPromise = this.drafts
      .read(tenantId, principalId, contactId)
      .catch((): ContactDraftReadResult => ({ items: [], total: 0, quality: 'unknown' as const }))
      .finally(() => {
        if (timings) timings.drafts_ms = performance.now() - draftsStartedAt
      })
    const [proposals, tasks, drafts] = await Promise.all([
      proposalsPromise,
      tasksPromise,
      draftsPromise,
    ])
    if (timings) timings.work_combined_ms = performance.now() - workStartedAt
    const assemblyStartedAt = performance.now()
    const workQuality = combineQuality([proposals.quality, tasks.quality, drafts.quality])
    const sources = [
      {
        source: 'contact_scope',
        quality: resolvedScope.sourceCoverage,
        reasonCodes:
          resolvedScope.sourceCoverage === 'complete' ? [] : ['contact_source_coverage_incomplete'],
        generatedAt: null,
        sourceWatermark: resolvedScope.sourceWatermark,
        projectionVersion: resolvedScope.permissionRevision,
        data: null,
      },
      wiki,
      attentionResult,
      trafficResult,
      {
        source: 'contacts_work',
        quality: workQuality,
        reasonCodes: workQuality === 'complete' ? [] : ['work_source_incomplete'],
        generatedAt: null,
        sourceWatermark: null,
        projectionVersion: null,
        data: null,
      },
    ] satisfies readonly OverviewSource<unknown>[]
    const quality = combineQuality(sources.map((source) => source.quality))
    const metrics = trafficResult.data
    const generatedAt = projection.asOf
    const sourceWatermark = maxIso([
      resolvedScope.sourceWatermark,
      ...sources.map((source) => source.sourceWatermark),
    ])
    const mailCoverage =
      resolvedScope.mailCoverage ??
      trafficResult.mailCoverage ??
      unknownMailCoverage('mail_coverage_unavailable')
    const inboundCount = count(metrics?.counts.inbound ?? null, trafficResult.quality)
    const outboundCount = count(metrics?.counts.outbound ?? null, trafficResult.quality)
    const data = {
      contact_id: contactId,
      projection_state: {
        attention: { state: projection.state, as_of: projection.asOf },
        traffic: { state: projection.state, as_of: projection.asOf },
      },
      summary: wiki.data?.statement ?? null,
      attention_items: (attentionResult.data ?? []).map((item) => ({
        id: item.id,
        code: item.code,
        evidence_href: item.evidenceHref,
        owner_ref: item.ownerRef,
        action: item.action
          ? { code: item.action.code, target_ref: item.action.targetRef, href: item.action.href }
          : null,
        // How SARA knows: who stated it, which rule, since when, and the messages behind it.
        ...(item.derivedBy === undefined ? {} : { derived_by: item.derivedBy }),
        ...(item.reasonCode === undefined ? {} : { reason_code: item.reasonCode }),
        ...(item.waitingSince === undefined ? {} : { waiting_since: item.waitingSince }),
        ...(item.dueAt === undefined ? {} : { due_at: item.dueAt }),
        ...(item.sourceRefs === undefined ? {} : { source_refs: [...item.sourceRefs] }),
      })),
      // What of it is this viewer's own to act on. The card prints this number, and counting the
      // listed items in the browser would count only the ones that were loaded (C070). It is
      // exact only when the sources behind the items were read completely.
      needs_you_count: count(
        (attentionResult.data ?? []).filter(
          // `ownerRef` is the principal's own id for an item that is theirs, and
          // `contact:<id>` when the contact is the one who owes an answer.
          (item) => item.action && item.ownerRef === principalId
        ).length,
        attentionResult.quality
      ),
      ready_items: [
        // What the principal already started: an unsent draft opens where it was left.
        ...drafts.items.map((draft) => ({
          id: `draft:${draft.id}`,
          code: 'outbound_draft',
          capability: 'ready' as const,
          ...(draft.subject ? { title: draft.subject } : {}),
          detail: draft.recipients.length ? draft.recipients.join(', ') : null,
          href: contactDraftHref(contactId, draft.id),
          actions: ['continue'],
          created_at: draft.createdAt,
          updated_at: draft.updatedAt,
        })),
        ...proposals.items.map((item) => ({
          id: `proposal:${item.id}`,
          code: `proposal_${item.status}`,
          capability: item.actions.length > 0 ? ('ready' as const) : ('unavailable' as const),
          title: item.title,
          detail: item.finalText ?? item.originalText,
          href: contactWorkHref(contactId, `proposal-${item.id}`),
          actions: [...item.actions],
          source_refs: [...item.sourceRefs],
          proposal_id: item.id,
          proposal_type: item.type,
          proposal_status: item.status,
          author_agent_ref: item.authorAgentRef,
          created_at: item.createdAt,
          updated_at: item.updatedAt,
          accepted_at: item.acceptedAt,
          executed_at: item.executedAt,
          version: item.version,
          // A prepared-feed identity needs a verified source mapping; proposal ID alone is not one.
          feed_item_id: null,
        })),
        ...tasks.items.map((item) => ({
          id: `task:${item.id}`,
          code: item.nextAction ? 'task_next_action' : 'task_open',
          capability: item.ready ? ('ready' as const) : ('unavailable' as const),
          title: item.title,
          detail: item.nextAction,
          href: `/tasks?task=${encodeURIComponent(item.id)}`,
          actions: item.ready ? ['inspect'] : [],
          source_refs: [`task:${item.id}`],
        })),
      ],
      traffic: {
        inbound: inboundCount,
        outbound: outboundCount,
        ratio_bps: trafficRatioBps(inboundCount, outboundCount),
      },
      quick_facts: [
        {
          code: 'proposal_count',
          value: proposals.quality === 'unknown' ? null : String(proposals.total),
        },
        {
          code: 'open_task_count',
          value: tasks.quality === 'unknown' ? null : String(tasks.total),
        },
        { code: 'wiki_source_count', value: wiki.data ? String(wiki.data.sourceCount) : null },
      ],
      previews: [
        {
          section: 'proposals',
          items: proposals.items.map((item) => ({ id: item.id, title: item.title })),
          count: count(proposals.total, proposals.quality),
          full_view_href: contactWorkHref(contactId, 'contact-proposals'),
        },
        {
          section: 'tasks',
          items: tasks.items.map((item) => ({ id: item.id, title: item.title })),
          count: count(tasks.total, tasks.quality),
          full_view_href: contactWorkHref(contactId, 'contact-tasks'),
        },
        {
          // The drafts themselves are ready items above; this row is their exact total.
          section: 'drafts',
          items: [],
          count: count(drafts.total, drafts.quality),
          full_view_href: contactDraftsHref(contactId),
        },
      ],
      ready_count: readyCount([proposals, tasks, drafts]),
    }
    const responseInput = {
      schema_version: 'sara.contacts.v2',
      request_id: requestId,
      scope: {
        tenant_id: resolvedScope.tenantId,
        workspace_id: null,
        principal_id: resolvedScope.principalId,
        perspective: 'personal',
        account_ids: resolvedScope.accountIds,
        permission_revision: resolvedScope.permissionRevision,
        applied_filters: { contact_id: contactId, mode: 'overview' },
      },
      availability: {
        state: quality === 'complete' ? 'ready' : 'degraded',
        reason_code:
          projection.state !== 'ready'
            ? projectionReason
            : quality === 'complete'
              ? null
              : 'source_coverage_incomplete',
        binding_wave: 'W03-A2',
      },
      coverage: {
        quality,
        reason_codes: [
          ...sources.flatMap((source) => source.reasonCodes),
          ...(projection.state === 'ready' ? [] : [projectionReason]),
        ],
        sources: sources.map((source) => ({ source: source.source, quality: source.quality })),
        from: null,
        to: serverNow,
        // The traffic counts below are mail; the window they hold for travels with them.
        mail: mailCoverageWire(mailCoverage),
      },
      freshness: {
        state:
          projection.state === 'pending' || projection.state === 'rebuilding'
            ? 'rebuilding'
            : projection.state === 'failed' || quality === 'unknown'
              ? 'stale'
              : 'current',
        generated_at: generatedAt,
        source_watermark: sourceWatermark,
        projection_version: projection.traffic?.projectionVersion ?? null,
      },
      server_now: serverNow,
      data,
    }
    // Keep every response check without compiling the large validator on the first read.
    const parseStartedAt = performance.now()
    const response = ContactsV2OverviewResponseSchema.parse(responseInput, { jitless: true })
    if (timings) {
      timings.schema_parse_ms = performance.now() - parseStartedAt
      timings.assembly_ms = performance.now() - assemblyStartedAt
      timings.reader_total_ms = performance.now() - readerStartedAt
    }
    return response
  }

  private emptySource(source: string): OverviewSource<null> {
    return {
      source,
      quality: 'unknown',
      reasonCodes: [`${source}_unavailable`],
      generatedAt: null,
      sourceWatermark: null,
      projectionVersion: null,
      data: null,
    }
  }
}
