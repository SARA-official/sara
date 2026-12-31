import { readChatEvidenceDetail } from '../../../../db/repositories/atomicUnitEvidencePeek'
import { readMailEvidenceDetailPage } from '../../../../db/repositories/atomicUnitEvidencePeek'
import type { ObjectWikiPage, WikiEvidencePeekResponse } from '@sara/contracts'
import { createHash } from 'node:crypto'
import { type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { wikiMailSourceHref } from '../ObjectWikiSourceCitationResolver'
import {
  chatMessageSourcePayload,
  hashCanonicalJson,
} from '../../../chat/ChatAtomicUnitSourceRegistrationService'

export interface EvidenceRow {
  source_version: string
  source_hash: string
  current_version: number
  current_hash: string
  evidence_role: string
  observed_at: Date | null
  source_context?: string | null
  locator_json: unknown
  body_clean_text: string | null
  body_hash: string | null
  segment_id: string | null
  segment_text: string | null
  segment_text_hash: string | null
  segment_start_char: number | null
  segment_end_char: number | null
  message_id: string | null
  message_thread_id: string | null
  message_role: 'user' | 'assistant' | 'system' | null
  message_content: string | null
  message_reasoning_content: string | null
  message_agent_session_id: string | null
  message_agent_session_run_id: string | null
  message_chat_turn_id: string | null
  message_ai_context_enabled: boolean | null
  message_ai_context_toggled_at: Date | null
  message_ai_context_toggled_by: string | null
  message_created_at: Date | null
}

export interface WikiEvidenceSourceStore {
  forReview?(unitIds: readonly string[]): WikiEvidenceSourceStore
  read(input: {
    tenantId: string
    userId: string
    unitIds: readonly string[]
    sourceType: 'email_message' | 'chat_message'
    sourceId: string
  }): Promise<EvidenceRow | null>
}

/** The user must still own the mailbox; a readable contact never grants another mailbox's text. */
export class KyselyWikiEvidenceSourceStore implements WikiEvidenceSourceStore {
  private readonly reviewMails = new Map<string, Promise<(EvidenceRow & { unit_id: string })[]>>()
  constructor(private readonly db: Kysely<Database>, private readonly reviewUnitIds?: readonly string[]) {}

  forReview(unitIds: readonly string[]): WikiEvidenceSourceStore {
    // Scope the mail snapshot to one review and actor; retain every unit-specific locator.
    return new KyselyWikiEvidenceSourceStore(this.db, unitIds)
  }

  async read(input: {
    tenantId: string
    userId: string
    unitIds: readonly string[]
    sourceType: 'email_message' | 'chat_message'
    sourceId: string
  }): Promise<EvidenceRow | null> {
    if (input.unitIds.length === 0) return null
    if (this.reviewUnitIds && input.unitIds.some((id) => !this.reviewUnitIds!.includes(id))) return null
    if (input.sourceType === 'chat_message') {
      return this.readChatMessage({ ...input, sourceType: 'chat_message' })
    }
    const key = `${input.tenantId}:${input.userId}:${input.sourceId}`
    let pending = this.reviewMails.get(key)
    if (!pending) {
      pending = collectRepositoryPages(after => readMailEvidenceDetailPage(this.db, input, this.reviewUnitIds, after)).then((result) => result.rows)
      if (this.reviewUnitIds) this.reviewMails.set(key, pending)
    }
    const rows = await pending
    return this.reviewUnitIds ? rows.find((row) => input.unitIds.includes(row.unit_id)) ?? null : rows[0] ?? null
  }

  private async readChatMessage(input: {
    tenantId: string
    userId: string
    unitIds: readonly string[]
    sourceType: 'chat_message'
    sourceId: string
  }): Promise<EvidenceRow | null> {
    const result = await readChatEvidenceDetail(this.db, input)
    return result.rows[0] ?? null
  }
}

const ROLE = new Set([
  'supporting',
  'contradicting',
  'contextual',
  'independent_confirmation',
  'visual_confirmation',
])
const MAX_PASSAGE_CODE_UNITS = 16_384

export type WikiEvidencePeekReadResult = WikiEvidencePeekResponse & {
  /** Included only for the private semantic-review call, never for the public evidence route. */
  readonly source_context?: string
}

/** Page is obtained from the canonical Wiki read for this actor on every request. */
export class WikiEvidencePeekReader {
  constructor(private readonly source: WikiEvidenceSourceStore) {}

  forReview(unitIds: readonly string[]): WikiEvidencePeekReader {
    return new WikiEvidencePeekReader(this.source.forReview?.(unitIds) ?? this.source)
  }

  async read(input: {
    page: ObjectWikiPage
    tenantId: string
    userId: string
    projectionId: string
    itemKey: string
    sourceRef: string
    includeSourceContext?: boolean
  }): Promise<WikiEvidencePeekReadResult> {
    const { page, sourceRef } = input
    if (!page.projection || page.projection.projection_id !== input.projectionId) {
      return { status: 'unavailable', reason: 'projection_changed' }
    }
    const item = page.sections
      .flatMap((section) => section.items)
      .find(
        (candidate) =>
          candidate.item_key === input.itemKey &&
          candidate.section !== 'sources' &&
          candidate.section !== 'recent_changes'
      )
    const citation = item?.sources.find((entry) => entry.source_ref === sourceRef)
    if (!item || !citation) return { status: 'unavailable', reason: 'not_cited' }
    const match =
      /^(email_message|chat_message):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(sourceRef)
    if (!match) return { status: 'unavailable', reason: 'source_unavailable' }
    const sourceType = match[1].toLowerCase() as 'email_message' | 'chat_message'
    const row = await this.source.read({
      tenantId: input.tenantId,
      userId: input.userId,
      unitIds: item.unit_ids,
      sourceType,
      sourceId: match[2],
    })
    if (!row) return { status: 'unavailable', reason: 'source_unavailable' }
    if (
      row.source_version !== String(row.current_version) ||
      row.source_hash.toLowerCase() !== row.current_hash.toLowerCase()
    ) {
      return { status: 'unavailable', reason: 'version_changed' }
    }
    const locator = row.locator_json
    if (!locator || typeof locator !== 'object' || Array.isArray(locator)) {
      return { status: 'unavailable', reason: 'passage_unavailable' }
    }
    const span = locator as Record<string, unknown>
    if (sourceType === 'chat_message') {
      if (
        !row.body_clean_text ||
        row.body_clean_text !== row.message_content ||
        !row.message_id ||
        !row.message_thread_id ||
        !row.message_role ||
        !row.message_created_at ||
        row.message_ai_context_enabled !== true ||
        !ROLE.has(row.evidence_role)
      ) {
        return { status: 'unavailable', reason: 'passage_unavailable' }
      }
      const currentPayloadHash = hashCanonicalJson(chatMessageSourcePayload({
        id: row.message_id,
        thread_id: row.message_thread_id,
        role: row.message_role,
        content: row.message_content,
        reasoning_content: row.message_reasoning_content,
        agent_session_id: row.message_agent_session_id,
        agent_session_run_id: row.message_agent_session_run_id,
        chat_turn_id: row.message_chat_turn_id,
        ai_context_enabled: row.message_ai_context_enabled,
        ai_context_toggled_at: row.message_ai_context_toggled_at,
        ai_context_toggled_by: row.message_ai_context_toggled_by,
        created_at: row.message_created_at,
      }))
      if (currentPayloadHash !== row.current_hash.toLowerCase()) {
        return { status: 'unavailable', reason: 'version_changed' }
      }
      if (span.type === 'structured_field') {
        if (!Array.isArray(span.field_path) || span.field_path.length !== 1 ||
          span.field_path[0] !== 'content') {
          return { status: 'unavailable', reason: 'passage_unavailable' }
        }
        return this.okResult(input, item.statement, citation.href, row, row.body_clean_text, {
          start: 0,
          end: row.body_clean_text.length,
        })
      }
      // Explicit chat facts carry exact original-message UTF-16 spans, not a mail segment.
      // Retain the same source/version/hash and ownership fences above; never resolve another ref.
      const segment = span.segment_ref as Record<string, unknown> | undefined
      if (span.type !== 'text_span' || !segment || typeof segment !== 'object' ||
        Array.isArray(segment) || segment.tenant_id !== input.tenantId ||
        segment.object_type !== 'chat_message' || segment.object_id !== row.message_id ||
        (span.offset_unit !== undefined && span.offset_unit !== 'utf16_code_unit') ||
        typeof span.start_offset !== 'number' || !Number.isSafeInteger(span.start_offset) ||
        typeof span.end_offset !== 'number' || !Number.isSafeInteger(span.end_offset) ||
        span.start_offset < 0 || span.end_offset <= span.start_offset ||
        span.end_offset > row.body_clean_text.length) {
        return { status: 'unavailable', reason: 'passage_unavailable' }
      }
      const passage = row.body_clean_text.slice(span.start_offset, span.end_offset)
      if (/[\uD800-\uDBFF]$/.test(passage) || /^[\uDC00-\uDFFF]/.test(passage)) {
        return { status: 'unavailable', reason: 'passage_unavailable' }
      }
      return this.okResult(input, item.statement, citation.href, row, passage, {
        start: span.start_offset,
        end: span.end_offset,
      })
    }
    const segment = span.segment_ref
    if (
      span.type !== 'text_span' ||
      !segment ||
      typeof segment !== 'object' ||
      (segment as Record<string, unknown>).object_type !== 'source_text_segment' ||
      (segment as Record<string, unknown>).tenant_id !== input.tenantId ||
      (segment as Record<string, unknown>).object_id !== row.segment_id ||
      !Number.isSafeInteger(span.start_offset) ||
      !Number.isSafeInteger(span.end_offset) ||
      typeof span.start_offset !== 'number' ||
      typeof span.end_offset !== 'number' ||
      span.start_offset < 0 ||
      span.end_offset <= span.start_offset ||
      !row.body_clean_text ||
      !row.body_hash ||
      !row.segment_text ||
      !row.segment_text_hash ||
      row.segment_start_char === null ||
      row.segment_end_char === null ||
      row.segment_start_char < 0 ||
      row.segment_end_char > row.body_clean_text.length ||
      row.segment_end_char <= row.segment_start_char ||
      row.segment_text !==
        row.body_clean_text.slice(row.segment_start_char, row.segment_end_char) ||
      hash(row.body_clean_text) !== row.body_hash.toLowerCase() ||
      hash(row.segment_text) !== row.segment_text_hash.toLowerCase() ||
      span.end_offset > row.segment_text.length ||
      span.end_offset - span.start_offset > MAX_PASSAGE_CODE_UNITS ||
      !ROLE.has(row.evidence_role)
    ) {
      return { status: 'unavailable', reason: 'passage_unavailable' }
    }
    const passage = row.segment_text.slice(span.start_offset, span.end_offset)
    if (!passage || /[\uD800-\uDBFF]$/.test(passage) || /^[\uDC00-\uDFFF]/.test(passage)) {
      return { status: 'unavailable', reason: 'passage_unavailable' }
    }
    // Reuse the current mail route after all evidence/mailbox fences passed, including for
    // stored projections whose citation predates mail links. No profile regeneration needed.
    return this.okResult(input, item.statement, wikiMailSourceHref(match[2]), row, passage, {
      start: span.start_offset,
      end: span.end_offset,
    })
  }

  private okResult(
    input: {
      projectionId: string
      itemKey: string
      sourceRef: string
      includeSourceContext?: boolean
    },
    claim: string,
    href: string | null,
    row: EvidenceRow,
    passage: string,
    offsets: { readonly start: number; readonly end: number }
  ): WikiEvidencePeekReadResult {
    return {
      status: 'ok',
      ...(input.includeSourceContext && row.source_context?.trim()
        ? { source_context: row.source_context.trim() }
        : {}),
      evidence: {
        projection_id: input.projectionId,
        item_key: input.itemKey,
        claim,
        source_ref: input.sourceRef,
        why_cited: row.evidence_role as Extract<
          WikiEvidencePeekResponse,
          { status: 'ok' }
        >['evidence']['why_cited'],
        original_passage: passage,
        locator: {
          type: 'text_span',
          start_offset: offsets.start,
          end_offset: offsets.end,
          offset_unit: 'utf16_code_unit',
        },
        source_version: row.source_version,
        source_hash: row.source_hash,
        observed_at: row.observed_at?.toISOString() ?? null,
        href,
      },
    }
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
