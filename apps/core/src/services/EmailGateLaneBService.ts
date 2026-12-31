import { hydrateEmailMessageRaw } from './EmailMessageRawService'
import { createHash } from 'crypto'
import { sql, type Kysely, type Selectable } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { env } from '../config/env'
import { createHeartbeatQueueMetricsService } from './HeartbeatQueueMetricsService'
import { createPipelineRunStore } from '../heartbeat/pipelineRunStore'
import { emailGateLaneAParsingService } from './EmailGateLaneAParsingService'
import { emailGateSemanticClient } from './EmailGateSemanticClient'
import { emailGateScopeService, type EmailGateScopeSettings } from './EmailGateScopeService'
import { mutateEmailGateSettings } from './EmailGateSettingsMutationService'
import { coerceBoolean, coerceNumber } from './emailGateSettingsCoercion'
import type { EmailGateQualificationResult } from './EmailGateLaneAService'

const USER_SETTINGS_KEY = 'email_gate_lane_b'
const LANE_VERSION = 'lane_b.v1'
const CONFIG_VERSION = 'email_gate_lane_b.v1'

/**
 * Lane B statuses that mean semantic processing FAILED rather than finished.
 *
 * `computeSemantic`'s error path stamps its `unavailable` row with the *current* config hash, so
 * a staleness check that compares hashes alone treats an outage-era failure as a current result
 * forever — that froze 7,300 emails after the 2026-08-13 semantic-service outage. Every re-walk
 * skip check must therefore pair hash equality with "and the persisted result is not a failure".
 * `pending_retry` is part of the persisted vocabulary with the same transient-failure meaning, so
 * it is included even though the current writer only ever stamps `unavailable`.
 */
import { SEMANTIC_FAILURE_STATUSES } from '../config/emailLaneRepositoryConstants'
export { SEMANTIC_FAILURE_STATUSES }

/** True when a persisted `semantic_status` denotes a failed (re-walkable) Lane B run. */
export function isSemanticFailureStatus(status: unknown): boolean {
  return (SEMANTIC_FAILURE_STATUSES as readonly string[]).includes(String(status ?? ''))
}

export interface EmailGateLaneBSettings {
  enabled: boolean
  embedding_provider: string
  embedding_model: string
  embedding_version: string
  top_hat_count: number
  route_priority_threshold: number
  route_normal_threshold: number
  route_hold_threshold: number
  cluster_margin_threshold: number
  lane_a_keep_normal_bonus: number
  lane_a_keep_high_bonus: number
  known_sender_route_bonus: number
  reply_route_bonus: number
  invitation_route_bonus: number
  transactional_route_bonus: number
  assigned_cluster_bonus: number
  high_similarity_cluster_bonus: number
  high_similarity_threshold: number
  cold_outreach_penalty: number
  newsletter_penalty: number
  low_confidence_lane_a_penalty: number
  preview_limit: number
}

export interface EmailGateLaneBResult {
  lane_version: string
  config_version: string
  config_hash: string
  semantic_status: 'pending' | 'complete' | 'pending_retry' | 'unavailable' | 'skipped'
  embedding_provider: string | null
  embedding_model: string | null
  embedding_version: string | null
  embedding_dimensions: number | null
  semantic_relevance_score: number | null
  semantic_relevance_formula_version: string
  semantic_relevance_components_json: Record<string, unknown>
  best_hat_id: string | null
  best_hat_score: number | null
  hat_scores_json: Array<Record<string, unknown>>
  semantic_tags_json: Record<string, unknown>
  cluster_status: 'uninitialized' | 'assigned' | 'unknown' | 'unavailable' | 'skipped'
  assigned_cluster_uuid: string | null
  cluster_similarity: number | null
  threshold_used: number | null
  topic_model_version_id: string | null
  route_decision: 'suppress' | 'hold' | 'normal' | 'priority' | 'manual_review'
  promoted_to_knowledge: boolean
  processed_at: string
  error_json: Record<string, unknown> | null
}

export interface EmailGateLaneBPrototypeState {
  provider: string
  model: string
  version: string
  dimensions: number
  rows: Array<{ hat_id: string; embedding: number[]; source_text: string }>
}

export interface EmailGateLaneBItem {
  id: string
  subject: string
  received_at: Date | null
  from_addr: unknown
  source_provider: string | null
  spam_state: string
  lane_a_decision: string | null
  semantic: Record<string, unknown> | null
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  if (normA <= 0 || normB <= 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

function toPgVectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => Number(value).toFixed(8)).join(',')}]`
}

function parsePgVector(value: unknown): number[] | null {
  if (!value) return null
  if (Array.isArray(value))
    return value.map((item) => Number(item)).filter((item) => !Number.isNaN(item))
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  const parts = trimmed
    .slice(1, -1)
    .split(',')
    .map((part) => Number(part.trim()))
  if (parts.some((part) => Number.isNaN(part))) return null
  return parts
}

function getSenderEmail(message: Database['email_message']): string | null {
  return (
    normalizeText(message.from_email_norm) ||
    normalizeText((message.from_addr as Record<string, unknown> | null)?.email) ||
    normalizeText((message.from_addr as Record<string, unknown> | null)?.address)
  )
}

function extractRecipients(message: Database['email_message']): number {
  const candidateArrays = [
    message.to_emails_norm,
    message.cc_emails_norm,
    message.bcc_emails_norm,
    message.to_addrs,
    message.cc_addrs,
    message.bcc_addrs,
  ]

  const seen = new Set<string>()
  for (const candidate of candidateArrays) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        if (typeof item === 'string') {
          const normalized = item.trim().toLowerCase()
          if (normalized) seen.add(normalized)
        } else if (item && typeof item === 'object') {
          const value =
            normalizeText((item as Record<string, unknown>).email) ||
            normalizeText((item as Record<string, unknown>).address)
          if (value) seen.add(value.toLowerCase())
        }
      }
    }
  }
  return seen.size
}

function hasMeetingLink(text: string): boolean {
  return /(zoom\.us|teams\.microsoft\.com|meet\.google\.com|webex|whereby)/i.test(text)
}

function buildSemanticTags(message: Database['email_message'], body: string, laneA: any) {
  const subject = normalizeText(message.subject) || ''
  const recipientCount = extractRecipients(message)
  const senderEmail = getSenderEmail(message)
  const unsubscribe = /(unsubscribe|abbestellen|abmelden)/i.test(body)
  return {
    has_meeting_link: hasMeetingLink(body),
    has_unsubscribe: unsubscribe,
    recipient_count_bucket:
      recipientCount >= 10 ? 'many' : recipientCount >= 3 ? 'small_group' : 'direct',
    from_known_sender:
      Array.isArray(laneA?.reason_codes_json) &&
      laneA.reason_codes_json.some((item: any) => item?.code === 'known_correspondent'),
    is_reply: /^(re:|aw:|wg:)/i.test(subject),
    subject_prefix: subject.split(':')[0]?.trim().toLowerCase() || null,
    contains_quote_terms: /(wrote:|schrieb:|from:|gesendet:|-----original message-----)/i.test(
      body
    ),
    contains_pricing_terms:
      /(price|pricing|kosten|angebot|invoice|billing|agb|subscription|renewal)/i.test(body),
    contains_deadline_terms: /(deadline|frist|until|bis spätestens|due date)/i.test(body),
    contains_event_terms: /(meeting|termin|einladung|invitation|calendar|event)/i.test(body),
    contains_newsletter_markers: unsubscribe || /newsletter|digest|weekly update/i.test(body),
    thread_depth_bucket: message.thread_id ? 'threaded' : 'single',
    contains_attachment: Boolean(message.has_attachments),
    mailbox_context_type: message.source_provider || 'unknown',
    sender_domain: senderEmail?.split('@')[1] || null,
  }
}

function detectColdOutreach(
  subject: string,
  body: string,
  semanticTags: Record<string, unknown>
): boolean {
  const haystack = `${subject}\n${body}`.toLowerCase()
  const outreachPattern =
    /(guest post|guest posting|backlink|link insertion|seo(?:\s|$)|programmer suggestion|improve or redesign|web design|web development|cover story|feature in|let's connect|strategy consultant introduction|featured alerts)/i

  if (!outreachPattern.test(haystack)) return false
  if (semanticTags.is_reply) return false
  if (semanticTags.from_known_sender) return false
  if (semanticTags.contains_event_terms || semanticTags.has_meeting_link) return false
  if (semanticTags.contains_pricing_terms) return false
  return true
}

function buildSemanticFallbackText(message: Database['email_message']): string | null {
  const subject = normalizeText(message.subject)
  const snippet = normalizeText(message.snippet)
  const parts: string[] = []
  if (subject) parts.push(subject)
  if (snippet && snippet.toLowerCase() !== subject?.toLowerCase()) parts.push(snippet)
  return parts.length > 0 ? parts.join('\n\n') : null
}

function buildHatTextProjection(
  hat: Pick<Selectable<Database['hats']>, 'name' | 'description' | 'prompt_fragment'>
): string {
  return [
    normalizeText(hat.name),
    normalizeText(hat.description),
    normalizeText(hat.prompt_fragment),
  ]
    .filter(Boolean)
    .join('\n')
}

export class EmailGateLaneBService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  getDefaultSettings(): EmailGateLaneBSettings {
    return {
      enabled: true,
      embedding_provider: 'sentence_transformers',
      embedding_model: '',
      embedding_version: '2026-03-22',
      top_hat_count: 5,
      route_priority_threshold: 0.78,
      route_normal_threshold: 0.55,
      route_hold_threshold: 0.38,
      cluster_margin_threshold: 0.05,
      lane_a_keep_normal_bonus: 0.05,
      lane_a_keep_high_bonus: 0.1,
      known_sender_route_bonus: 0.05,
      reply_route_bonus: 0.08,
      invitation_route_bonus: 0.07,
      transactional_route_bonus: 0.06,
      assigned_cluster_bonus: 0,
      high_similarity_cluster_bonus: 0,
      high_similarity_threshold: 0.82,
      cold_outreach_penalty: 0.18,
      newsletter_penalty: 0.08,
      low_confidence_lane_a_penalty: 0.05,
      preview_limit: 50,
    }
  }

  normalizeSettings(raw: unknown): EmailGateLaneBSettings {
    const defaults = this.getDefaultSettings()
    const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return {
      enabled: coerceBoolean(value.enabled, defaults.enabled),
      embedding_provider: normalizeText(value.embedding_provider) || defaults.embedding_provider,
      embedding_model: normalizeText(value.embedding_model) || defaults.embedding_model,
      embedding_version: normalizeText(value.embedding_version) || defaults.embedding_version,
      top_hat_count: Math.round(coerceNumber(value.top_hat_count, defaults.top_hat_count, 1, 20)),
      route_priority_threshold: coerceNumber(
        value.route_priority_threshold,
        defaults.route_priority_threshold,
        0,
        1
      ),
      route_normal_threshold: coerceNumber(
        value.route_normal_threshold,
        defaults.route_normal_threshold,
        0,
        1
      ),
      route_hold_threshold: coerceNumber(
        value.route_hold_threshold,
        defaults.route_hold_threshold,
        0,
        1
      ),
      cluster_margin_threshold: coerceNumber(
        value.cluster_margin_threshold,
        defaults.cluster_margin_threshold,
        0,
        1
      ),
      lane_a_keep_normal_bonus: coerceNumber(
        value.lane_a_keep_normal_bonus,
        defaults.lane_a_keep_normal_bonus,
        0,
        1
      ),
      lane_a_keep_high_bonus: coerceNumber(
        value.lane_a_keep_high_bonus,
        defaults.lane_a_keep_high_bonus,
        0,
        1
      ),
      known_sender_route_bonus: coerceNumber(
        value.known_sender_route_bonus,
        defaults.known_sender_route_bonus,
        0,
        1
      ),
      reply_route_bonus: coerceNumber(value.reply_route_bonus, defaults.reply_route_bonus, 0, 1),
      invitation_route_bonus: coerceNumber(
        value.invitation_route_bonus,
        defaults.invitation_route_bonus,
        0,
        1
      ),
      transactional_route_bonus: coerceNumber(
        value.transactional_route_bonus,
        defaults.transactional_route_bonus,
        0,
        1
      ),
      assigned_cluster_bonus: coerceNumber(
        value.assigned_cluster_bonus,
        defaults.assigned_cluster_bonus,
        0,
        1
      ),
      high_similarity_cluster_bonus: coerceNumber(
        value.high_similarity_cluster_bonus,
        defaults.high_similarity_cluster_bonus,
        0,
        1
      ),
      high_similarity_threshold: coerceNumber(
        value.high_similarity_threshold,
        defaults.high_similarity_threshold,
        0,
        1
      ),
      cold_outreach_penalty: coerceNumber(
        value.cold_outreach_penalty,
        defaults.cold_outreach_penalty,
        0,
        1
      ),
      newsletter_penalty: coerceNumber(value.newsletter_penalty, defaults.newsletter_penalty, 0, 1),
      low_confidence_lane_a_penalty: coerceNumber(
        value.low_confidence_lane_a_penalty,
        defaults.low_confidence_lane_a_penalty,
        0,
        1
      ),
      preview_limit: Math.round(coerceNumber(value.preview_limit, defaults.preview_limit, 10, 200)),
    }
  }

  async getSettings(input: { tenantId: string; userId: string }): Promise<EmailGateLaneBSettings> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()

    return this.normalizeSettings(row?.value)
  }

  async saveSettings(input: {
    tenantId: string
    userId: string
    settings: Partial<EmailGateLaneBSettings>
  }): Promise<EmailGateLaneBSettings> {
    return this.updateSettings(input)
  }

  async updateSettings(input: {
    tenantId: string
    userId: string
    settings: Partial<EmailGateLaneBSettings>
    expectedRevision?: string
  }): Promise<EmailGateLaneBSettings> {
    return mutateEmailGateSettings({
      db: this.db,
      tenantId: input.tenantId,
      userId: input.userId,
      settingsKey: USER_SETTINGS_KEY,
      settings: input.settings,
      expectedRevision: input.expectedRevision,
      normalizeSettings: (value) => this.normalizeSettings(value),
      getEffectiveSettings: (settings) => this.getEffectiveSettings(settings),
      getConfigHash: (settings) => this.getConfigHash(settings),
    })
  }

  getEffectiveSettings(settings: EmailGateLaneBSettings): EmailGateLaneBSettings {
    return {
      ...settings,
      assigned_cluster_bonus: 0,
      high_similarity_cluster_bonus: 0,
    }
  }

  getConfigVersion(): string {
    return CONFIG_VERSION
  }

  getConfigHash(settings: EmailGateLaneBSettings): string {
    return createHash('sha256')
      .update(JSON.stringify(this.normalizeSettings(settings)))
      .digest('hex')
  }

  private async getLatestLaneAQualification(tenantId: string, emailId: string) {
    return this.db
      .selectFrom('email_qualification')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', '=', emailId)
      .orderBy('processed_at', 'desc')
      .executeTakeFirst()
  }

  private async getLatestLaneAQualifications(tenantId: string, emailIds: string[]) {
    if (emailIds.length === 0) return []
    return this.db
      .selectFrom('email_qualification as eq')
      .selectAll('eq')
      .where('eq.tenant_id', '=', tenantId)
      .where('eq.email_id', 'in', emailIds)
      .where(
        'eq.processed_at',
        '=',
        sql<Date>`(
          SELECT MAX(eq2.processed_at)
          FROM email_qualification eq2
          WHERE eq2.tenant_id = eq.tenant_id AND eq2.email_id = eq.email_id
        )`
      )
      .execute()
  }

  private async getLatestSemanticRows(tenantId: string, emailIds: string[]) {
    if (emailIds.length === 0) return []
    return this.db
      .selectFrom('email_semantic as es')
      .selectAll('es')
      .where('es.tenant_id', '=', tenantId)
      .where('es.email_id', 'in', emailIds)
      .where(
        'es.processed_at',
        '=',
        sql<Date | null>`(
          SELECT MAX(es2.processed_at)
          FROM email_semantic es2
          WHERE es2.tenant_id = es.tenant_id AND es2.email_id = es.email_id
        )`
      )
      .execute()
  }

  private getBestHatBucket(score: number | null) {
    if (typeof score !== 'number') return 'none'
    if (score >= 0.75) return 'strong'
    if (score >= 0.5) return 'medium'
    return 'weak'
  }

  private async getPublishedTopicModel(tenantId: string) {
    return this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'published' as any)
      .orderBy('published_at', 'desc')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
  }

  private async ensureHatPrototypeEmbeddings(input: {
    tenantId: string
    settings: EmailGateLaneBSettings
    allowWrites?: boolean
  }): Promise<EmailGateLaneBPrototypeState> {
    const hats = await this.db
      .selectFrom('hats')
      .select(['id', 'name', 'description', 'prompt_fragment', 'updated_at'])
      .where('tenant_id', '=', input.tenantId)
      .orderBy('updated_at', 'desc')
      .execute()

    if (hats.length === 0) {
      return {
        provider: input.settings.embedding_provider,
        model: input.settings.embedding_model,
        version: input.settings.embedding_version,
        dimensions: 0,
        rows: [] as Array<{ hat_id: string; embedding: number[]; source_text: string }>,
      }
    }

    const projections = hats.map((hat) => buildHatTextProjection(hat))
    const missing = new Map<string, string>()
    const existingRows = await this.db
      .selectFrom('hat_prototype_embedding')
      .select(['hat_id', 'embedding', 'source_text', 'provider', 'model', 'provider_version'])
      .where('tenant_id', '=', input.tenantId)
      .where('is_active', '=', true as any)
      .where('provider', '=', input.settings.embedding_provider)
      .where('model', '=', input.settings.embedding_model)
      .where('provider_version', '=', input.settings.embedding_version)
      .execute()

    const existingByHat = new Map(existingRows.map((row) => [row.hat_id, row]))
    const activeRows: Array<{ hat_id: string; embedding: number[]; source_text: string }> = []

    hats.forEach((hat, index) => {
      const sourceText = projections[index]
      const row = existingByHat.get(hat.id)
      const parsed = parsePgVector((row as any)?.embedding)
      if (row && parsed && row.source_text === sourceText) {
        activeRows.push({ hat_id: hat.id, embedding: parsed, source_text: sourceText })
      } else {
        missing.set(hat.id, sourceText)
      }
    })

    if (missing.size > 0 && input.allowWrites === false) {
      const embedResponse = await emailGateSemanticClient.embedHatPrototypes({
        model: input.settings.embedding_model,
        texts: [...missing.values()],
      })
      let offset = 0
      for (const hat of hats) {
        const sourceText = missing.get(hat.id)
        if (!sourceText) continue
        activeRows.push({
          hat_id: hat.id,
          embedding: embedResponse.embeddings[offset] || [],
          source_text: sourceText,
        })
        offset += 1
      }
      return {
        provider: embedResponse.provider,
        model: embedResponse.model,
        version: embedResponse.version,
        dimensions: embedResponse.dimensions,
        rows: activeRows,
      }
    }

    if (missing.size > 0) {
      const embedResponse = await emailGateSemanticClient.embedHatPrototypes({
        model: input.settings.embedding_model,
        texts: [...missing.values()],
      })

      let offset = 0
      for (const hat of hats) {
        const sourceText = missing.get(hat.id)
        if (!sourceText) continue
        const vector = embedResponse.embeddings[offset] || []
        offset += 1

        const versionKey = `${hat.id}:${hat.updated_at.toISOString()}`
        let definitionVersion = await this.db
          .selectFrom('hat_definition_version')
          .select(['id'])
          .where('tenant_id', '=', input.tenantId)
          .where('hat_id', '=', hat.id)
          .where('version_key', '=', versionKey)
          .executeTakeFirst()

        if (!definitionVersion) {
          definitionVersion = await this.db
            .insertInto('hat_definition_version')
            .values({
              tenant_id: input.tenantId,
              hat_id: hat.id,
              version_key: versionKey,
              definition_json: {
                name: hat.name,
                description: hat.description,
                prompt_fragment: hat.prompt_fragment,
              } as any,
              text_projection: sourceText,
              status: 'published' as any,
              is_active: true as any,
              activated_at: new Date(),
            })
            .returning(['id'])
            .executeTakeFirstOrThrow()
        }

        await this.db
          .updateTable('hat_prototype_embedding')
          .set({ is_active: false as any, updated_at: new Date() })
          .where('tenant_id', '=', input.tenantId)
          .where('hat_id', '=', hat.id)
          .execute()

        await this.db
          .insertInto('hat_prototype_embedding')
          .values({
            tenant_id: input.tenantId,
            hat_id: hat.id,
            hat_definition_version_id: definitionVersion.id,
            provider: input.settings.embedding_provider,
            model: input.settings.embedding_model,
            provider_version: input.settings.embedding_version,
            dimensions: embedResponse.dimensions,
            embedding_tier: 'primary',
            embedding: toPgVectorLiteral(vector) as any,
            source_text: sourceText,
            is_active: true as any,
            activated_at: new Date(),
            metadata: {
              projection_source: 'hat.name+description+prompt_fragment',
            } as any,
          })
          .execute()

        activeRows.push({ hat_id: hat.id, embedding: vector, source_text: sourceText })
      }

      return {
        provider: embedResponse.provider,
        model: embedResponse.model,
        version: embedResponse.version,
        dimensions: embedResponse.dimensions,
        rows: activeRows,
      }
    }

    return {
      provider: input.settings.embedding_provider,
      model: input.settings.embedding_model,
      version: input.settings.embedding_version,
      dimensions: activeRows[0]?.embedding.length || 0,
      rows: activeRows,
    }
  }

  async previewPrototypeEmbeddings(input: {
    tenantId: string
    settings: EmailGateLaneBSettings
  }): Promise<EmailGateLaneBPrototypeState> {
    return this.ensureHatPrototypeEmbeddings({ ...input, allowWrites: false })
  }

  async previewSemantic(input: {
    tenantId: string
    userId: string
    messageId: string
    settings?: EmailGateLaneBSettings
    /** Non-persisted upstream result used by the Expert what-if pipeline. */
    laneAOverride?: EmailGateQualificationResult
    /** Preview callers must disable lazy prototype writes. Runtime persistence keeps the default. */
    allowPrototypeWrites?: boolean
    prototypeStateOverride?: EmailGateLaneBPrototypeState
    onStage?: (stage: string) => void | Promise<void>
  }): Promise<EmailGateLaneBResult> {
    const { getLaneBOwnedMessage } = await import('../db/repositories/emailMessage')
    const message = await getLaneBOwnedMessage(
      { tenantId: input.tenantId, trx: this.db }, input.userId, input.messageId
    )

    if (!message) {
      throw new Error(`Email message not found: ${input.messageId}`)
    }

    await input.onStage?.('loading lane a context')
    const settings = this.getEffectiveSettings(
      input.settings ?? (await this.getSettings({ tenantId: input.tenantId, userId: input.userId }))
    )
    const configHash = this.getConfigHash(settings)
    const laneA =
      input.laneAOverride ??
      (await this.getLatestLaneAQualification(input.tenantId, input.messageId))

    if (!laneA || laneA.gate_decision === 'drop') {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        semantic_status: 'skipped',
        embedding_provider: settings.embedding_provider,
        embedding_model: settings.embedding_model,
        embedding_version: settings.embedding_version,
        embedding_dimensions: null,
        semantic_relevance_score: null,
        semantic_relevance_formula_version: 'best_hat_score.v1',
        semantic_relevance_components_json: {
          reason: laneA ? 'lane_a_dropped' : 'lane_a_missing',
        },
        best_hat_id: null,
        best_hat_score: null,
        hat_scores_json: [],
        semantic_tags_json: {},
        cluster_status: 'skipped',
        assigned_cluster_uuid: null,
        cluster_similarity: null,
        threshold_used: null,
        topic_model_version_id: null,
        route_decision: 'hold',
        promoted_to_knowledge: false,
        processed_at: new Date().toISOString(),
        error_json: null,
      }
    }

    await input.onStage?.('building semantic input')
    const laneABody = normalizeText(laneA.body_new_only)
    const fallbackArtifacts = laneABody
      ? null
      : await emailGateLaneAParsingService.extractArtifacts(message)
    const parsedBody = normalizeText(fallbackArtifacts?.bodyNewOnly)
    const subjectSnippetFallback = buildSemanticFallbackText(message)
    const semanticBody = laneABody || parsedBody || subjectSnippetFallback

    if (!semanticBody) {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        semantic_status: 'skipped',
        embedding_provider: settings.embedding_provider,
        embedding_model: settings.embedding_model,
        embedding_version: settings.embedding_version,
        embedding_dimensions: null,
        semantic_relevance_score: null,
        semantic_relevance_formula_version: 'route_score.v2',
        semantic_relevance_components_json: {
          reason: 'semantic_body_missing',
          lane_a_body_present: Boolean(laneABody),
          parsing_fallback_attempted: Boolean(fallbackArtifacts),
          parsing_extraction_status: fallbackArtifacts?.extractionStatus || null,
          subject_snippet_fallback_attempted: Boolean(subjectSnippetFallback),
        },
        best_hat_id: null,
        best_hat_score: null,
        hat_scores_json: [],
        semantic_tags_json: {},
        cluster_status: 'skipped',
        assigned_cluster_uuid: null,
        cluster_similarity: null,
        threshold_used: null,
        topic_model_version_id: null,
        route_decision: 'hold',
        promoted_to_knowledge: false,
        processed_at: new Date().toISOString(),
        error_json: null,
      }
    }

    const semanticTags = buildSemanticTags(message, semanticBody, laneA)
    const semanticInputSource = laneABody
      ? 'lane_a_body_new_only'
      : parsedBody
        ? 'lane_b_parsing_fallback'
        : 'lane_b_subject_snippet_fallback'
    const subject = normalizeText(message.subject) || ''

    try {
      await input.onStage?.('embedding email')
      const [emailEmbedding, prototypeState, publishedTopicModel] = await Promise.all([
        emailGateSemanticClient.embedEmails({
          model: settings.embedding_model,
          texts: [semanticBody],
        }),
        input.prototypeStateOverride
          ? Promise.resolve(input.prototypeStateOverride)
          : this.ensureHatPrototypeEmbeddings({
              tenantId: input.tenantId,
              settings,
              allowWrites: input.allowPrototypeWrites,
            }),
        this.getPublishedTopicModel(input.tenantId),
      ])

      await input.onStage?.('hat ranking')
      const messageVector = emailEmbedding.embeddings[0] || []
      const hatLookup = await this.db
        .selectFrom('hats')
        .select(['id', 'name'])
        .where('tenant_id', '=', input.tenantId)
        .execute()
      const hatNames = new Map(hatLookup.map((hat) => [hat.id, hat.name]))
      const hatScores = prototypeState.rows
        .map((row) => ({
          hat_id: row.hat_id,
          hat_name: hatNames.get(row.hat_id) || 'Unknown hat',
          score: cosineSimilarity(messageVector, row.embedding),
          source_text: row.source_text,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, settings.top_hat_count)

      const bestHat = hatScores[0] || null
      const bestHatScore = bestHat ? Number(bestHat.score.toFixed(4)) : null

      await input.onStage?.('cluster assignment')
      let clusterStatus: EmailGateLaneBResult['cluster_status'] = 'uninitialized'
      let assignedClusterUuid: string | null = null
      let clusterSimilarity: number | null = null
      let thresholdUsed: number | null = null
      let topicModelVersionId: string | null = publishedTopicModel?.id || null
      const clusterRoutingAllowed = Boolean(publishedTopicModel?.routing_safe)

      if (publishedTopicModel) {
        const clusters = await this.db
          .selectFrom('topic_cluster')
          .select(['cluster_uuid', 'similarity_p10', 'thresholds_json', 'metadata'])
          .where('tenant_id', '=', input.tenantId)
          .where('topic_model_version_id', '=', publishedTopicModel.id)
          .where('cluster_status', '=', 'published' as any)
          .execute()

        if (clusters.length > 0) {
          const scores = clusters
            .map((cluster) => {
              const centroid = Array.isArray((cluster.metadata as any)?.centroid_embedding)
                ? ((cluster.metadata as any).centroid_embedding as number[])
                : null
              return {
                cluster_uuid: cluster.cluster_uuid || null,
                score: centroid ? cosineSimilarity(messageVector, centroid) : -1,
                threshold:
                  cluster.similarity_p10 ??
                  Number((cluster.thresholds_json as any)?.similarity_p10 ?? 0.4),
              }
            })
            .filter((row) => row.cluster_uuid && row.score >= 0)
            .sort((a, b) => b.score - a.score)

          if (scores.length > 0) {
            const first = scores[0]
            const second = scores[1]
            const margin = second ? first.score - second.score : first.score
            thresholdUsed = Number(first.threshold.toFixed(4))
            if (first.score >= first.threshold && margin >= settings.cluster_margin_threshold) {
              clusterStatus = 'assigned'
              assignedClusterUuid = first.cluster_uuid
              clusterSimilarity = Number(first.score.toFixed(4))
            } else {
              clusterStatus = 'unknown'
            }
          } else {
            clusterStatus = 'unknown'
          }
        }
      }

      await input.onStage?.('route decision')
      const routeComponents: Array<Record<string, unknown>> = []
      let routeScore = bestHatScore ?? 0
      routeComponents.push({
        code: 'best_hat_score',
        delta: bestHatScore ?? 0,
        value: bestHatScore,
      })

      if (laneA.gate_decision === 'keep_normal') {
        routeScore += settings.lane_a_keep_normal_bonus
        routeComponents.push({
          code: 'lane_a_keep_normal',
          delta: settings.lane_a_keep_normal_bonus,
        })
      }
      if (laneA.gate_decision === 'keep_high') {
        routeScore += settings.lane_a_keep_high_bonus
        routeComponents.push({
          code: 'lane_a_keep_high',
          delta: settings.lane_a_keep_high_bonus,
        })
      }
      if (semanticTags.from_known_sender) {
        routeScore += settings.known_sender_route_bonus
        routeComponents.push({
          code: 'known_sender',
          delta: settings.known_sender_route_bonus,
        })
      }
      if (semanticTags.is_reply) {
        routeScore += settings.reply_route_bonus
        routeComponents.push({
          code: 'reply_thread',
          delta: settings.reply_route_bonus,
        })
      }
      if (semanticTags.contains_event_terms || semanticTags.has_meeting_link) {
        routeScore += settings.invitation_route_bonus
        routeComponents.push({
          code: 'event_or_invitation',
          delta: settings.invitation_route_bonus,
        })
      }
      if (semanticTags.contains_pricing_terms) {
        routeScore += settings.transactional_route_bonus
        routeComponents.push({
          code: 'transactional_terms',
          delta: settings.transactional_route_bonus,
        })
      }
      if (clusterStatus === 'assigned' && clusterRoutingAllowed) {
        routeScore += settings.assigned_cluster_bonus
        routeComponents.push({
          code: 'assigned_cluster',
          delta: settings.assigned_cluster_bonus,
          value: clusterSimilarity,
        })
      } else if (clusterStatus === 'assigned' && !clusterRoutingAllowed) {
        routeComponents.push({
          code: 'assigned_cluster_inspection_only',
          delta: 0,
          value: clusterSimilarity,
          reason: 'published_model_not_routing_safe',
        })
      }
      if (
        clusterStatus === 'assigned' &&
        clusterRoutingAllowed &&
        typeof clusterSimilarity === 'number' &&
        clusterSimilarity >= settings.high_similarity_threshold
      ) {
        routeScore += settings.high_similarity_cluster_bonus
        routeComponents.push({
          code: 'high_similarity_cluster',
          delta: settings.high_similarity_cluster_bonus,
          value: clusterSimilarity,
        })
      }
      if (
        laneA.gate_decision === 'keep_low' &&
        !semanticTags.from_known_sender &&
        !semanticTags.is_reply &&
        !semanticTags.contains_pricing_terms &&
        !semanticTags.contains_event_terms &&
        !semanticTags.has_meeting_link
      ) {
        routeScore -= settings.low_confidence_lane_a_penalty
        routeComponents.push({
          code: 'lane_a_keep_low_guardrail',
          delta: -settings.low_confidence_lane_a_penalty,
        })
      }
      if (detectColdOutreach(subject, semanticBody, semanticTags)) {
        routeScore -= settings.cold_outreach_penalty
        routeComponents.push({
          code: 'cold_outreach_pattern',
          delta: -settings.cold_outreach_penalty,
        })
      }
      if (semanticTags.has_unsubscribe && !semanticTags.is_reply && !providerOperational) {
        routeScore -= settings.newsletter_penalty
        routeComponents.push({
          code: 'newsletter_marker',
          delta: -settings.newsletter_penalty,
        })
      }

      routeScore = Number(clamp(routeScore, 0, 1).toFixed(4))
      const routeDecision: EmailGateLaneBResult['route_decision'] =
        bestHatScore == null
          ? 'hold'
          : routeScore >= settings.route_priority_threshold
            ? 'priority'
            : routeScore >= settings.route_normal_threshold
              ? 'normal'
              : routeScore >= settings.route_hold_threshold
                ? 'hold'
                : 'suppress'

      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        semantic_status: 'complete',
        embedding_provider: emailEmbedding.provider,
        embedding_model: emailEmbedding.model,
        embedding_version: emailEmbedding.version,
        embedding_dimensions: emailEmbedding.dimensions,
        semantic_relevance_score: routeScore,
        semantic_relevance_formula_version: 'route_score.v2',
        semantic_relevance_components_json: {
          semantic_input_source: semanticInputSource,
          semantic_body_length: semanticBody.length,
          top_hat_count: settings.top_hat_count,
          lane_a_gate_decision: laneA.gate_decision,
          lane_a_trust_score: laneA.trust_score,
          lane_a_relevance_hint_score: laneA.relevance_hint_score,
          best_hat_score: bestHatScore,
          route_score: routeScore,
          cluster_routing_enabled: clusterRoutingAllowed,
          published_model_inspection_safe: Boolean(publishedTopicModel?.inspection_safe),
          published_model_routing_safe: Boolean(publishedTopicModel?.routing_safe),
          route_components: routeComponents,
        },
        best_hat_id: bestHat?.hat_id || null,
        best_hat_score: bestHatScore,
        hat_scores_json: hatScores.map((item) => ({
          hat_id: item.hat_id,
          hat_name: item.hat_name,
          score: Number(item.score.toFixed(4)),
        })),
        semantic_tags_json: semanticTags,
        cluster_status: clusterStatus,
        assigned_cluster_uuid: assignedClusterUuid,
        cluster_similarity: clusterSimilarity,
        threshold_used: thresholdUsed,
        topic_model_version_id: topicModelVersionId,
        route_decision: routeDecision,
        promoted_to_knowledge: routeDecision === 'priority',
        processed_at: new Date().toISOString(),
        error_json: null,
      }
    } catch (error: any) {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        semantic_status: 'unavailable',
        embedding_provider: settings.embedding_provider,
        embedding_model: settings.embedding_model,
        embedding_version: settings.embedding_version,
        embedding_dimensions: null,
        semantic_relevance_score: null,
        semantic_relevance_formula_version: 'route_score.v2',
        semantic_relevance_components_json: {
          lane_a_gate_decision: laneA.gate_decision,
          semantic_input_source: semanticInputSource,
        },
        best_hat_id: null,
        best_hat_score: null,
        hat_scores_json: [],
        semantic_tags_json: semanticTags,
        cluster_status: 'unavailable',
        assigned_cluster_uuid: null,
        cluster_similarity: null,
        threshold_used: null,
        topic_model_version_id: null,
        route_decision: 'manual_review',
        promoted_to_knowledge: false,
        processed_at: new Date().toISOString(),
        error_json: {
          message: error?.message || 'Semantic service unavailable',
        },
      }
    }
  }

  async persistSemantic(input: {
    tenantId: string
    userId: string
    messageId: string
    settings?: EmailGateLaneBSettings
    onStage?: (stage: string) => void | Promise<void>
  }) {
    const semantic = await this.previewSemantic(input)
    const json = (value: unknown) => JSON.stringify(value ?? {})
    await input.onStage?.('persisting semantic result')
    await this.db
      .insertInto('email_semantic')
      .values({
        tenant_id: input.tenantId,
        email_id: input.messageId,
        lane_version: semantic.lane_version,
        semantic_status: semantic.semantic_status as any,
        semantic_relevance_score: semantic.semantic_relevance_score,
        semantic_relevance_formula_version: semantic.semantic_relevance_formula_version,
        semantic_relevance_components_json: json(
          semantic.semantic_relevance_components_json
        ) as any,
        best_hat_id: semantic.best_hat_id,
        best_hat_score: semantic.best_hat_score,
        hat_scores_json: JSON.stringify(semantic.hat_scores_json) as any,
        semantic_tags_json: JSON.stringify(semantic.semantic_tags_json) as any,
        cluster_status: semantic.cluster_status as any,
        assigned_cluster_uuid: semantic.assigned_cluster_uuid,
        cluster_similarity: semantic.cluster_similarity,
        threshold_used: semantic.threshold_used,
        topic_model_version_id: semantic.topic_model_version_id,
        embedding_provider: semantic.embedding_provider,
        embedding_model: semantic.embedding_model,
        embedding_version: semantic.embedding_version,
        embedding_dimensions: semantic.embedding_dimensions,
        embedding_tier: 'primary',
        route_decision: semantic.route_decision,
        promoted_to_knowledge: semantic.promoted_to_knowledge,
        config_version: semantic.config_version,
        config_hash: semantic.config_hash,
        error_json: semantic.error_json ? (JSON.stringify(semantic.error_json) as any) : null,
        processed_at: new Date(semantic.processed_at),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'email_id', 'lane_version']).doUpdateSet({
          semantic_status: semantic.semantic_status as any,
          semantic_relevance_score: semantic.semantic_relevance_score,
          semantic_relevance_formula_version: semantic.semantic_relevance_formula_version,
          semantic_relevance_components_json: json(
            semantic.semantic_relevance_components_json
          ) as any,
          best_hat_id: semantic.best_hat_id,
          best_hat_score: semantic.best_hat_score,
          hat_scores_json: JSON.stringify(semantic.hat_scores_json) as any,
          semantic_tags_json: JSON.stringify(semantic.semantic_tags_json) as any,
          cluster_status: semantic.cluster_status as any,
          assigned_cluster_uuid: semantic.assigned_cluster_uuid,
          cluster_similarity: semantic.cluster_similarity,
          threshold_used: semantic.threshold_used,
          topic_model_version_id: semantic.topic_model_version_id,
          embedding_provider: semantic.embedding_provider,
          embedding_model: semantic.embedding_model,
          embedding_version: semantic.embedding_version,
          embedding_dimensions: semantic.embedding_dimensions,
          embedding_tier: 'primary',
          route_decision: semantic.route_decision,
          promoted_to_knowledge: semantic.promoted_to_knowledge,
          config_version: semantic.config_version,
          config_hash: semantic.config_hash,
          error_json: semantic.error_json ? (JSON.stringify(semantic.error_json) as any) : null,
          processed_at: new Date(semantic.processed_at),
          updated_at: new Date(),
        })
      )
      .execute()

    return semantic
  }

  async listItems(input: {
    tenantId: string
    userId: string
    limit?: number
    scope?: EmailGateScopeSettings
  }): Promise<EmailGateLaneBItem[]> {
    const settings = await this.getSettings(input)
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope: {
        ...scope,
        max_emails: clamp(
          Number(input.limit ?? scope.max_emails ?? settings.preview_limit),
          10,
          1000
        ),
      },
    })

    const laneARows = await this.getLatestLaneAQualifications(
      input.tenantId,
      messages.map((item) => item.id)
    )
    const laneAByEmail = new Map(laneARows.map((row: any) => [row.email_id, row]))
    const semanticRows = await this.getLatestSemanticRows(
      input.tenantId,
      messages.map((item) => item.id)
    )
    const semanticByEmail = new Map(semanticRows.map((row: any) => [row.email_id, row]))

    const currentConfigHash = this.getConfigHash(this.getEffectiveSettings(settings))
    const items = messages
      .map((item: any) => {
        const laneA = laneAByEmail.get(item.id) || null
        return {
          id: item.id,
          subject: item.subject,
          received_at: item.received_at,
          from_addr: item.from_addr,
          source_provider: item.source_provider,
          spam_state: item.spam_state,
          lane_a_decision: laneA?.gate_decision || null,
          semantic: semanticByEmail.get(item.id) || null,
        }
      })
      .filter(
        (item) =>
          item.lane_a_decision == null ||
          ['keep_low', 'keep_normal', 'keep_high'].includes(item.lane_a_decision)
      )
    if (!scope.only_stale) return items
    return items.filter((item) => {
      const semantic = item.semantic as Record<string, unknown> | null
      return (
        !semantic ||
        semantic.config_hash !== currentConfigHash ||
        // A failure row carries the current hash too — it is always stale.
        isSemanticFailureStatus(semantic.semantic_status)
      )
    })
  }

  async getItemDetail(input: { tenantId: string; userId: string; messageId: string }) {
    const { getLaneBOwnedMessage } = await import('../db/repositories/emailMessage')
    const message = await getLaneBOwnedMessage(
      { tenantId: input.tenantId, trx: this.db }, input.userId, input.messageId
    )

    if (!message) {
      throw new Error('Email not found')
    }
    await hydrateEmailMessageRaw(this.db, input.tenantId, message)

    const [laneA, semantic, pipelineRuns] = await Promise.all([
      this.getLatestLaneAQualification(input.tenantId, input.messageId),
      this.db
        .selectFrom('email_semantic')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('email_id', '=', input.messageId)
        .orderBy('processed_at', 'desc')
        .executeTakeFirst(),
      createPipelineRunStore(this.db).getByObject('email_message', input.messageId),
    ])

    return {
      message,
      lane_a: laneA,
      semantic,
      pipeline_runs: pipelineRuns,
    }
  }

  async getMetrics(input: {
    tenantId: string
    userId: string
    days?: number
    scope?: EmailGateScopeSettings
  }) {
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope,
    })
    const rows = await this.getLatestSemanticRows(
      input.tenantId,
      messages.map((row) => row.id)
    )

    const semanticStatus: Record<string, number> = {}
    const routeDecision: Record<string, number> = {}
    const clusterStatus: Record<string, number> = {}
    const bestHatBuckets = {
      strong: 0,
      medium: 0,
      weak: 0,
      none: 0,
    }

    for (const row of rows) {
      semanticStatus[row.semantic_status] = (semanticStatus[row.semantic_status] || 0) + 1
      routeDecision[row.route_decision || 'unknown'] =
        (routeDecision[row.route_decision || 'unknown'] || 0) + 1
      clusterStatus[row.cluster_status] = (clusterStatus[row.cluster_status] || 0) + 1
      if (typeof row.best_hat_score !== 'number') bestHatBuckets.none += 1
      else if (row.best_hat_score >= 0.75) bestHatBuckets.strong += 1
      else if (row.best_hat_score >= 0.5) bestHatBuckets.medium += 1
      else bestHatBuckets.weak += 1
    }

    return {
      days: input.days ?? 30,
      total: rows.length,
      semantic_status: semanticStatus,
      route_decision: routeDecision,
      cluster_status: clusterStatus,
      best_hat_score_buckets: bestHatBuckets,
    }
  }

  async getMetricDrilldown(input: {
    tenantId: string
    userId: string
    metricType: 'semantic_status' | 'route_decision' | 'cluster_status' | 'best_hat_score_bucket'
    metricValue: string
    limit?: number
    scope?: EmailGateScopeSettings
  }) {
    const items = await this.listItems({
      tenantId: input.tenantId,
      userId: input.userId,
      scope: input.scope,
    })
    const filtered = items.filter((item) => {
      const semantic = item.semantic as Record<string, unknown> | null
      if (input.metricType === 'semantic_status') {
        return String(semantic?.semantic_status || 'unknown') === input.metricValue
      }
      if (input.metricType === 'route_decision') {
        return String(semantic?.route_decision || 'unknown') === input.metricValue
      }
      if (input.metricType === 'cluster_status') {
        return String(semantic?.cluster_status || 'unknown') === input.metricValue
      }
      const score =
        typeof semantic?.best_hat_score === 'number'
          ? Number(semantic.best_hat_score)
          : semantic?.best_hat_score != null
            ? Number(semantic.best_hat_score)
            : null
      return (
        this.getBestHatBucket(Number.isFinite(score as number) ? (score as number) : null) ===
        input.metricValue
      )
    })

    return {
      metric_type: input.metricType,
      metric_value: input.metricValue,
      total: filtered.length,
      items: filtered.slice(0, input.limit ?? 200),
    }
  }

  async getRuntime(input: { tenantId: string; userId: string }) {
    const [health, queueMetrics, counts, publishedModel] = await Promise.all([
      emailGateSemanticClient.getHealth().catch((error: any) => ({
        ok: false,
        service: 'email-gate-semantic',
        models: { error: error?.message || 'unavailable' },
      })),
      createHeartbeatQueueMetricsService().getQueueDepthMetrics(),
      Promise.all([
        this.db
          .selectFrom('email_semantic')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where('tenant_id', '=', input.tenantId)
          .where('semantic_status', '=', 'pending' as any)
          .executeTakeFirst(),
        this.db
          .selectFrom('email_semantic')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where('tenant_id', '=', input.tenantId)
          .where('semantic_status', '=', 'complete' as any)
          .executeTakeFirst(),
        this.db
          .selectFrom('email_semantic')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where('tenant_id', '=', input.tenantId)
          .where('semantic_status', '=', 'pending_retry' as any)
          .executeTakeFirst(),
        this.db
          .selectFrom('email_semantic')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where('tenant_id', '=', input.tenantId)
          .where('semantic_status', '=', 'unavailable' as any)
          .executeTakeFirst(),
      ]),
      this.getPublishedTopicModel(input.tenantId),
    ])

    const semanticQueue =
      queueMetrics.find((item) => item.queue === 'queue.heartbeat.semantic') || null

    return {
      enabled: true,
      env_heartbeat_enabled: env.HEARTBEAT_ENABLED,
      semantic_service: health,
      published_model: publishedModel
        ? {
            id: publishedModel.id,
            version_key: publishedModel.version_key,
            status: publishedModel.status,
            published_at: publishedModel.published_at,
            inspection_safe: publishedModel.inspection_safe,
            routing_safe: publishedModel.routing_safe,
            critical_fail_count: publishedModel.critical_fail_count,
            warning_count: publishedModel.warning_count,
          }
        : null,
      cluster_routing_enabled: Boolean(publishedModel?.routing_safe),
      cluster_routing_reason: publishedModel
        ? publishedModel.routing_safe
          ? 'routing_safe_model'
          : 'published_model_inspection_only'
        : 'no_published_model',
      queue: semanticQueue,
      counts: {
        pending: Number(counts[0]?.count || 0),
        complete: Number(counts[1]?.count || 0),
        pending_retry: Number(counts[2]?.count || 0),
        unavailable: Number(counts[3]?.count || 0),
      },
    }
  }
}

export const emailGateLaneBService = new EmailGateLaneBService()
