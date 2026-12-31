import { createHash } from 'crypto'
import { type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { emailGateSemanticClient } from './EmailGateSemanticClient'
import { emailGateScopeService, type EmailGateScopeSettings } from './EmailGateScopeService'
import { coerceBoolean, coerceNumber } from './emailGateSettingsCoercion'

const USER_SETTINGS_KEY = 'email_gate_lane_c'
const CONFIG_VERSION = 'email_gate_lane_c.v1'

export interface EmailGateLaneCSettings {
  enabled: boolean
  topic_provider: string
  topic_model_name: string
  spacy_model: string
  language_mode: 'segmented' | 'mixed'
  min_total_docs: number
  min_docs_per_language: number
  min_mean_text_length: number
  max_duplicate_ratio: number
  cluster_margin_threshold: number
  corpus_preview_limit: number
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function countWordLikeTokens(text: string): number {
  return (text.match(/\b[\p{L}\p{N}][\p{L}\p{N}'’._-]*\b/gu) || []).length
}

function isLowSignalLaneCDocument(doc: { subject: string; text: string; token_count: number }) {
  const normalized = doc.text.toLowerCase().replace(/\s+/g, ' ').trim()
  const noSubject = doc.subject.trim().toLowerCase() === '(no subject)'
  if (doc.token_count <= 3) return true
  if (
    /^(liebe gr[üu]ße|beste gr[üu]ße|mit freundlichen gr[üu]ßen|regards|best regards|thanks|thank you|lg)[,!]?\s+[a-zäöüß .-]+$/i.test(
      normalized
    )
  ) {
    return true
  }
  if (noSubject && doc.token_count < 12) return true
  return false
}

interface LaneCCorpusDocument {
  email_id: string
  language: string
  subject: string
  text: string
  text_length: number
  token_count: number
  dedup_status: string | null
}

interface LaneCCorpusBuildResult {
  allDocs: LaneCCorpusDocument[]
  eligibleDocs: LaneCCorpusDocument[]
  trainableDocs: LaneCCorpusDocument[]
  sourceLanguageCounts: Record<string, number>
  eligibleLanguageCounts: Record<string, number>
  trainingLanguageCounts: Record<string, number>
  excludedLowVolumeLanguages: Record<string, number>
  excludedUnknownLanguageDocs: number
  excluded_missing_body: number
  excluded_duplicates: number
  excluded_low_signal: number
}

interface LaneCClusterQualitySummary {
  cluster_uuid: string | null
  label: string | null
  doc_count: number
  stopword_ratio: number
  top_terms_raw: string[]
  top_terms_filtered: string[]
  top_terms_meaningful: string[]
  label_distinctiveness_score: number
  warnings: string[]
}

interface LaneCInspectionPoint {
  email_id: string
  subject: string
  language: string
  topic_id: number
  cluster_uuid: string | null
  is_outlier: boolean
  x: number
  y: number
}

const COMMON_FUNCTION_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'das',
  'dem',
  'den',
  'der',
  'die',
  'ein',
  'eine',
  'for',
  'from',
  'here',
  'if',
  'in',
  'it',
  'its',
  'is',
  'ist',
  'es',
  'mehr',
  'mit',
  'not',
  'of',
  'on',
  'or',
  'our',
  'sein',
  'sie',
  'that',
  'the',
  'their',
  'them',
  'they',
  'this',
  'to',
  'und',
  'us',
  'von',
  'we',
  'were',
  'will',
  'with',
  'you',
  'your',
  'zu',
])

const GENERIC_EMAIL_NOISE_TERMS = new Set([
  'account',
  'browser',
  'click',
  'contact',
  'customer',
  'dear',
  'email',
  'fw',
  'fwd',
  'hello',
  'hi',
  'manage',
  'message',
  'notification',
  'policy',
  'preferences',
  'privacy',
  'regards',
  'reply',
  'service',
  'services',
  'support',
  'team',
  'terms',
  'thank',
  'thanks',
  'unsubscribe',
  'update',
  'user',
  'view',
])

function normalizeKeywordTerm(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const value = entry.trim().toLowerCase()
    return value || null
  }
  if (entry && typeof entry === 'object') {
    const row = entry as Record<string, unknown>
    const value =
      normalizeText(row.term) ||
      normalizeText(row.keyword) ||
      normalizeText(row.label) ||
      normalizeText(row.value)
    return value ? value.toLowerCase() : null
  }
  return null
}

function isMeaningfulTopicTerm(term: string): boolean {
  const value = term.trim().toLowerCase()
  if (!value) return false
  if (value.length <= 2) return false
  if (/^\d+$/.test(value)) return false
  if (COMMON_FUNCTION_WORDS.has(value)) return false
  if (GENERIC_EMAIL_NOISE_TERMS.has(value)) return false
  return true
}

function summarizeClusterQuality(cluster: Record<string, unknown>): LaneCClusterQualitySummary {
  const metadata = ((cluster.metadata as Record<string, unknown> | null) || {}) as Record<
    string,
    unknown
  >
  const rawTerms = [
    ...(Array.isArray(cluster.keywords_json) ? cluster.keywords_json : []),
    ...(Array.isArray(metadata.top_terms) ? metadata.top_terms : []),
  ]
    .map(normalizeKeywordTerm)
    .filter((value): value is string => Boolean(value))
  const uniqueTerms = [...new Set(rawTerms)]
  const stopwordCount = uniqueTerms.filter((term) => COMMON_FUNCTION_WORDS.has(term)).length
  const stopwordRatio =
    uniqueTerms.length > 0 ? Number((stopwordCount / uniqueTerms.length).toFixed(4)) : 1
  const filteredTerms = uniqueTerms.filter((term) => !COMMON_FUNCTION_WORDS.has(term))
  const meaningfulTerms = filteredTerms.filter(isMeaningfulTopicTerm)
  const labelDistinctivenessScore =
    filteredTerms.length > 0 ? Number((Math.min(meaningfulTerms.length, 4) / 4).toFixed(4)) : 0
  const warnings: string[] = []
  if (stopwordRatio >= 0.35) warnings.push('stopword_dominant')
  if (meaningfulTerms.length < 3) warnings.push('low_distinctiveness')
  if (meaningfulTerms.length < 2) warnings.push('very_low_distinctiveness')
  if (
    (typeof metadata.doc_count === 'number' ? metadata.doc_count : 0) >= 50 &&
    meaningfulTerms.length < 4
  ) {
    warnings.push('large_cluster_low_signal')
  }
  return {
    cluster_uuid: typeof cluster.cluster_uuid === 'string' ? cluster.cluster_uuid : null,
    label: typeof cluster.label === 'string' ? cluster.label : null,
    doc_count:
      typeof metadata.doc_count === 'number'
        ? metadata.doc_count
        : typeof metadata.document_count === 'number'
          ? metadata.document_count
          : typeof metadata.size === 'number'
            ? metadata.size
            : 0,
    stopword_ratio: stopwordRatio,
    top_terms_raw: uniqueTerms.slice(0, 10),
    top_terms_filtered: filteredTerms.slice(0, 10),
    top_terms_meaningful: meaningfulTerms.slice(0, 10),
    label_distinctiveness_score: labelDistinctivenessScore,
    warnings,
  }
}

function deriveSafetyFallback(
  model: Record<string, any>,
  clusterQuality: LaneCClusterQualitySummary[]
): {
  inspection_safe: boolean
  routing_safe: boolean
  critical_fail_count: number
  warning_count: number
  stopword_fail_count: number
  validation_result_json: Record<string, unknown>
} {
  const stopwordFailCount = clusterQuality.filter((cluster) =>
    cluster.warnings.includes('stopword_dominant')
  ).length
  const lowDistinctivenessCount = clusterQuality.filter((cluster) =>
    cluster.warnings.includes('low_distinctiveness')
  ).length
  const veryLowDistinctivenessCount = clusterQuality.filter((cluster) =>
    cluster.warnings.includes('very_low_distinctiveness')
  ).length
  const largeLowSignalCount = clusterQuality.filter((cluster) =>
    cluster.warnings.includes('large_cluster_low_signal')
  ).length
  const validationStatus = String(model.validation_json?.validation_status || 'failed')
  const outlierRatio = Number(model.validation_json?.outlier_ratio ?? 0)
  const criticalChecks: string[] = []
  const warnings: string[] = []
  if (validationStatus !== 'ok') criticalChecks.push('service_validation_failed')
  if (clusterQuality.length === 0) criticalChecks.push('no_clusters')
  if (stopwordFailCount > 0) criticalChecks.push('stopword_dominant_clusters')
  if (largeLowSignalCount > 0) criticalChecks.push('large_low_signal_clusters')
  if (outlierRatio > 0.35) warnings.push('high_outlier_ratio')
  if (lowDistinctivenessCount > 0) warnings.push('low_distinctiveness_clusters')
  if (veryLowDistinctivenessCount > 0) warnings.push('very_low_distinctiveness_clusters')
  const inspectionSafe = validationStatus === 'ok' && clusterQuality.length > 0
  const routingSafe = inspectionSafe && criticalChecks.length === 0
  return {
    inspection_safe: inspectionSafe,
    routing_safe: routingSafe,
    critical_fail_count: criticalChecks.length,
    warning_count: warnings.length,
    stopword_fail_count: stopwordFailCount,
    validation_result_json: {
      inspection_safe: inspectionSafe,
      routing_safe: routingSafe,
      critical_checks: criticalChecks,
      warnings,
      cluster_quality: clusterQuality,
      compared_previous_version_id: model.compared_previous_version_id || null,
      quality_counts: {
        stopword_fail_count: stopwordFailCount,
        low_distinctiveness_count: lowDistinctivenessCount,
        very_low_distinctiveness_count: veryLowDistinctivenessCount,
        large_low_signal_count: largeLowSignalCount,
      },
    },
  }
}

function stripHeavyValidationPayload(value: Record<string, unknown> | null | undefined) {
  if (!value || typeof value !== 'object') return value || null
  const next = { ...value }
  delete (next as Record<string, unknown>).inspection_points
  return next
}

export class EmailGateLaneCService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async failAbandonedValidatingModels(tenantId: string) {
    const abandonedBefore = new Date(Date.now() - 10 * 60 * 1000)
    await this.db
      .updateTable('topic_model_version')
      .set({
        status: 'failed' as any,
        inspection_safe: false as any,
        routing_safe: false as any,
        critical_fail_count: 1,
        warning_count: 0,
        stopword_fail_count: 0,
        validation_result_json: {
          inspection_safe: false,
          routing_safe: false,
          critical_checks: ['training_abandoned'],
          warnings: [],
        } as any,
        error_json: {
          message: 'Lane C training or validation did not finalize within the expected window',
          reason: 'training_abandoned',
        } as any,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'validating' as any)
      .where('updated_at', '<', abandonedBefore)
      .where((eb) => eb.or([eb('last_job_id', 'is', null), eb('validation_json', '=', {} as any)]))
      .execute()
  }

  getDefaultSettings(): EmailGateLaneCSettings {
    return {
      enabled: false,
      topic_provider: 'bertopic',
      topic_model_name: 'bertopic-bge-small-v1',
      spacy_model: 'en_core_web_sm',
      language_mode: 'segmented',
      min_total_docs: 150,
      min_docs_per_language: 25,
      min_mean_text_length: 120,
      max_duplicate_ratio: 0.35,
      cluster_margin_threshold: 0.05,
      corpus_preview_limit: 200,
    }
  }

  normalizeSettings(raw: unknown): EmailGateLaneCSettings {
    const defaults = this.getDefaultSettings()
    const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return {
      enabled: coerceBoolean(value.enabled, defaults.enabled),
      topic_provider:
        typeof value.topic_provider === 'string' ? value.topic_provider : defaults.topic_provider,
      topic_model_name:
        typeof value.topic_model_name === 'string'
          ? value.topic_model_name
          : defaults.topic_model_name,
      spacy_model: typeof value.spacy_model === 'string' ? value.spacy_model : defaults.spacy_model,
      language_mode: value.language_mode === 'mixed' ? 'mixed' : defaults.language_mode,
      min_total_docs: coerceNumber(value.min_total_docs, defaults.min_total_docs, 10, 100000),
      min_docs_per_language: coerceNumber(
        value.min_docs_per_language,
        defaults.min_docs_per_language,
        5,
        100000
      ),
      min_mean_text_length: coerceNumber(
        value.min_mean_text_length,
        defaults.min_mean_text_length,
        20,
        10000
      ),
      max_duplicate_ratio: coerceNumber(
        value.max_duplicate_ratio,
        defaults.max_duplicate_ratio,
        0,
        1
      ),
      cluster_margin_threshold: coerceNumber(
        value.cluster_margin_threshold,
        defaults.cluster_margin_threshold,
        0,
        1
      ),
      corpus_preview_limit: coerceNumber(
        value.corpus_preview_limit,
        defaults.corpus_preview_limit,
        50,
        5000
      ),
    }
  }

  async getSettings(input: { tenantId: string; userId: string }): Promise<EmailGateLaneCSettings> {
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
    settings: Partial<EmailGateLaneCSettings>
  }) {
    const current = await this.getSettings(input)
    const next = this.normalizeSettings({ ...current, ...input.settings })
    const existing = await this.db
      .selectFrom('user_settings')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('user_settings')
        .set({ value: next as any, updated_at: new Date() })
        .where('id', '=', existing.id)
        .execute()
    } else {
      await this.db
        .insertInto('user_settings')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          key: USER_SETTINGS_KEY,
          value: next as any,
        })
        .execute()
    }
    return next
  }

  getConfigVersion(): string {
    return CONFIG_VERSION
  }

  getConfigHash(settings: EmailGateLaneCSettings): string {
    return createHash('sha256')
      .update(JSON.stringify(this.normalizeSettings(settings)))
      .digest('hex')
  }

  private async getPreviousModelId(tenantId: string, currentModelId: string) {
    const previous = await this.db
      .selectFrom('topic_model_version')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '!=', currentModelId)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    return previous?.id || null
  }

  private async buildValidationState(input: {
    tenantId: string
    modelId: string
    serviceValidation: Record<string, unknown> | null
  }) {
    const [clusters, previousModelId] = await Promise.all([
      this.db
        .selectFrom('topic_cluster')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('topic_model_version_id', '=', input.modelId)
        .execute(),
      this.getPreviousModelId(input.tenantId, input.modelId),
    ])

    const clusterQuality = clusters.map((cluster) =>
      summarizeClusterQuality(cluster as unknown as Record<string, unknown>)
    )
    const stopwordFailCount = clusterQuality.filter((cluster) =>
      cluster.warnings.includes('stopword_dominant')
    ).length
    const lowDistinctivenessCount = clusterQuality.filter((cluster) =>
      cluster.warnings.includes('low_distinctiveness')
    ).length
    const veryLowDistinctivenessCount = clusterQuality.filter((cluster) =>
      cluster.warnings.includes('very_low_distinctiveness')
    ).length
    const largeLowSignalCount = clusterQuality.filter((cluster) =>
      cluster.warnings.includes('large_cluster_low_signal')
    ).length
    const outlierRatio = Number(input.serviceValidation?.outlier_ratio ?? 0)
    const validationStatus = String(input.serviceValidation?.validation_status || 'failed')

    const criticalChecks: string[] = []
    const warnings: string[] = []
    if (validationStatus !== 'ok') criticalChecks.push('service_validation_failed')
    if (clusterQuality.length === 0) criticalChecks.push('no_clusters')
    if (stopwordFailCount > 0) criticalChecks.push('stopword_dominant_clusters')
    if (largeLowSignalCount > 0) criticalChecks.push('large_low_signal_clusters')
    if (outlierRatio > 0.35) warnings.push('high_outlier_ratio')
    if (lowDistinctivenessCount > 0) warnings.push('low_distinctiveness_clusters')
    if (veryLowDistinctivenessCount > 0) warnings.push('very_low_distinctiveness_clusters')

    const inspectionSafe = validationStatus === 'ok' && clusterQuality.length > 0
    const routingSafe = inspectionSafe && criticalChecks.length === 0

    return {
      inspection_safe: inspectionSafe,
      routing_safe: routingSafe,
      critical_fail_count: criticalChecks.length,
      warning_count: warnings.length,
      stopword_fail_count: stopwordFailCount,
      compared_previous_version_id: previousModelId,
      operator_review_required: true,
      operator_review_completed_at: null,
      operator_review_completed_by: null,
      validation_result_json: {
        inspection_safe: inspectionSafe,
        routing_safe: routingSafe,
        critical_checks: criticalChecks,
        warnings,
        cluster_quality: clusterQuality,
        compared_previous_version_id: previousModelId,
        quality_counts: {
          stopword_fail_count: stopwordFailCount,
          low_distinctiveness_count: lowDistinctivenessCount,
          very_low_distinctiveness_count: veryLowDistinctivenessCount,
          large_low_signal_count: largeLowSignalCount,
        },
      },
    }
  }

  private async buildCorpus(input: {
    tenantId: string
    userId: string
    scope?: EmailGateScopeSettings
  }): Promise<LaneCCorpusBuildResult> {
    const settings = await this.getSettings(input)
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope,
    })
    const emailIds = messages.map((row) => row.id)
    const rows = emailIds.length
      ? await this.db
          .selectFrom('email_qualification as eq')
          .innerJoin('email_message as em', 'em.id', 'eq.email_id')
          .where((eb) =>
            eb(
              'eq.processed_at',
              '=',
              eb
                .selectFrom('email_qualification as eq2')
                .select((innerEb) => innerEb.fn.max('eq2.processed_at').as('latest_processed_at'))
                .whereRef('eq2.email_id', '=', 'eq.email_id')
                .where('eq2.tenant_id', '=', input.tenantId)
            )
          )
          .select([
            'eq.email_id',
            'eq.language',
            'eq.body_new_only',
            'eq.dedup_status',
            'eq.gate_decision',
            'eq.processed_at',
            'em.subject',
          ])
          .where('eq.tenant_id', '=', input.tenantId)
          .where('eq.email_id', 'in', emailIds)
          .where('eq.gate_decision', 'in', ['keep_low', 'keep_normal', 'keep_high'] as any)
          .orderBy('eq.processed_at', 'desc')
          .execute()
      : []

    const allDocs = rows.map((row) => {
      const text = normalizeText(row.body_new_only) || ''
      const tokenCount = countWordLikeTokens(text)
      return {
        email_id: row.email_id,
        language: row.language || 'unknown',
        subject: row.subject || '(no subject)',
        text,
        text_length: text.length,
        token_count: tokenCount,
        dedup_status: row.dedup_status,
      } satisfies LaneCCorpusDocument
    })

    const docsWithBody = allDocs.filter((row) => row.text_length > 0)
    const nonDuplicateDocs = docsWithBody.filter(
      (row) => row.dedup_status !== 'duplicate' && row.dedup_status !== 'near_duplicate'
    )
    const eligibleDocs = nonDuplicateDocs.filter(
      (row) =>
        !isLowSignalLaneCDocument({
          subject: row.subject,
          text: row.text,
          token_count: row.token_count,
        })
    )

    const sourceLanguageCounts: Record<string, number> = {}
    const eligibleLanguageCounts: Record<string, number> = {}
    for (const row of allDocs) {
      sourceLanguageCounts[row.language] = (sourceLanguageCounts[row.language] || 0) + 1
    }
    for (const row of eligibleDocs) {
      eligibleLanguageCounts[row.language] = (eligibleLanguageCounts[row.language] || 0) + 1
    }

    const excludedLowVolumeLanguages: Record<string, number> = {}
    const trainingLanguageCounts: Record<string, number> = {}
    let excludedUnknownLanguageDocs = 0
    let trainableDocs = eligibleDocs

    if (settings.language_mode === 'segmented') {
      const trainableLanguages = new Set<string>()
      for (const [language, count] of Object.entries(eligibleLanguageCounts)) {
        if (language === 'unknown') {
          excludedUnknownLanguageDocs += count
          continue
        }
        if (count >= settings.min_docs_per_language) {
          trainableLanguages.add(language)
          trainingLanguageCounts[language] = count
        } else {
          excludedLowVolumeLanguages[language] = count
        }
      }
      trainableDocs = eligibleDocs.filter((row) => trainableLanguages.has(row.language))
    } else {
      trainableDocs = eligibleDocs
      for (const [language, count] of Object.entries(eligibleLanguageCounts)) {
        trainingLanguageCounts[language] = count
      }
      excludedUnknownLanguageDocs = eligibleLanguageCounts.unknown || 0
    }

    return {
      allDocs,
      eligibleDocs,
      trainableDocs,
      sourceLanguageCounts,
      eligibleLanguageCounts,
      trainingLanguageCounts,
      excludedLowVolumeLanguages,
      excludedUnknownLanguageDocs,
      excluded_missing_body: allDocs.filter((row) => row.text_length === 0).length,
      excluded_duplicates: allDocs.filter(
        (row) => row.dedup_status === 'duplicate' || row.dedup_status === 'near_duplicate'
      ).length,
      excluded_low_signal: nonDuplicateDocs.filter((row) =>
        isLowSignalLaneCDocument({
          subject: row.subject,
          text: row.text,
          token_count: row.token_count,
        })
      ).length,
    }
  }

  async getReadiness(input: { tenantId: string; userId: string; scope?: EmailGateScopeSettings }) {
    const corpus = await this.buildCorpus(input)
    let totalLength = 0
    for (const row of corpus.trainableDocs) {
      totalLength += row.text_length
    }

    const meanTextLength =
      corpus.trainableDocs.length > 0 ? totalLength / corpus.trainableDocs.length : 0
    const duplicateRatio =
      corpus.allDocs.length > 0 ? corpus.excluded_duplicates / corpus.allDocs.length : 0
    const settings = await this.getSettings(input)
    const readinessWarnings: string[] = []
    if (duplicateRatio > settings.max_duplicate_ratio) {
      readinessWarnings.push('high_duplicate_ratio_excluded_from_training')
    }
    const readiness = {
      total_docs: corpus.allDocs.length,
      docs_with_body: corpus.allDocs.length - corpus.excluded_missing_body,
      eligible_docs: corpus.eligibleDocs.length,
      training_docs: corpus.trainableDocs.length,
      source_docs_by_language: corpus.sourceLanguageCounts,
      eligible_docs_by_language: corpus.eligibleLanguageCounts,
      training_docs_by_language: corpus.trainingLanguageCounts,
      excluded_low_volume_languages: corpus.excludedLowVolumeLanguages,
      excluded_unknown_language_docs: corpus.excludedUnknownLanguageDocs,
      docs_by_language: corpus.trainingLanguageCounts,
      mean_text_length: Number(meanTextLength.toFixed(1)),
      duplicate_ratio: Number(duplicateRatio.toFixed(4)),
      excluded_missing_body: corpus.excluded_missing_body,
      excluded_duplicates: corpus.excluded_duplicates,
      excluded_low_signal: corpus.excluded_low_signal,
      warnings: readinessWarnings,
      thresholds: {
        min_total_docs: settings.min_total_docs,
        min_docs_per_language: settings.min_docs_per_language,
        min_mean_text_length: settings.min_mean_text_length,
        max_duplicate_ratio: settings.max_duplicate_ratio,
      },
      ready:
        corpus.trainableDocs.length >= settings.min_total_docs &&
        meanTextLength >= settings.min_mean_text_length,
    }

    return readiness
  }

  async previewCorpus(input: { tenantId: string; userId: string; scope?: EmailGateScopeSettings }) {
    const settings = await this.getSettings(input)
    const corpus = await this.buildCorpus(input)

    const previewPayload = {
      documents: corpus.trainableDocs.slice(0, settings.corpus_preview_limit).map((row) => ({
        email_id: row.email_id,
        language: row.language,
        subject: row.subject,
        text_length: row.text_length,
        dedup_status: row.dedup_status,
      })),
      config: settings,
    }

    const semanticPreview = await emailGateSemanticClient
      .previewCorpus(previewPayload)
      .catch((error: any) => ({
        service_status: 'unavailable',
        error: error?.message || 'unavailable',
      }))

    return {
      corpus: previewPayload.documents,
      corpus_summary: {
        total_docs: corpus.allDocs.length,
        eligible_docs: corpus.eligibleDocs.length,
        training_docs: corpus.trainableDocs.length,
        excluded_low_volume_languages: corpus.excludedLowVolumeLanguages,
        excluded_unknown_language_docs: corpus.excludedUnknownLanguageDocs,
        excluded_missing_body: corpus.excluded_missing_body,
        excluded_duplicates: corpus.excluded_duplicates,
      },
      service_preview: semanticPreview,
    }
  }

  async listModels(input: { tenantId: string }) {
    const models = await this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .orderBy('created_at', 'desc')
      .execute()

    const clusters = await this.db
      .selectFrom('topic_cluster')
      .select([
        'topic_model_version_id',
        'cluster_uuid',
        'label',
        'keywords_json',
        'similarity_p10',
        'thresholds_json',
        'metadata',
      ])
      .where('tenant_id', '=', input.tenantId)
      .execute()

    const counts = new Map<string, number>()
    const clusterSummaries = new Map<string, Array<Record<string, unknown>>>()
    const clusterQualityByModel = new Map<string, LaneCClusterQualitySummary[]>()
    for (const cluster of clusters) {
      if (!cluster.topic_model_version_id) continue
      counts.set(
        cluster.topic_model_version_id,
        (counts.get(cluster.topic_model_version_id) || 0) + 1
      )
      const existingQuality = clusterQualityByModel.get(cluster.topic_model_version_id) || []
      existingQuality.push(summarizeClusterQuality(cluster as unknown as Record<string, unknown>))
      clusterQualityByModel.set(cluster.topic_model_version_id, existingQuality)
      const metadata = (cluster.metadata as Record<string, unknown> | null) || {}
      const keywordsSource = Array.isArray(cluster.keywords_json)
        ? cluster.keywords_json
        : Array.isArray(metadata.top_terms)
          ? metadata.top_terms
          : Array.isArray(metadata.keywords)
            ? metadata.keywords
            : []
      const keywords = keywordsSource
        .map((entry) => {
          if (typeof entry === 'string') return entry
          if (entry && typeof entry === 'object') {
            const row = entry as Record<string, unknown>
            if (typeof row.term === 'string') return row.term
            if (typeof row.keyword === 'string') return row.keyword
            if (typeof row.label === 'string') return row.label
          }
          return null
        })
        .filter((entry): entry is string => Boolean(entry))
      const summary = {
        cluster_uuid: cluster.cluster_uuid,
        label:
          (typeof cluster.label === 'string' && cluster.label) ||
          (typeof metadata.label === 'string' && metadata.label) ||
          (typeof metadata.topic_label === 'string' && metadata.topic_label) ||
          (typeof metadata.topic_id === 'number' ? `Topic ${metadata.topic_id}` : null) ||
          cluster.cluster_uuid,
        doc_count:
          typeof metadata.doc_count === 'number'
            ? metadata.doc_count
            : typeof metadata.document_count === 'number'
              ? metadata.document_count
              : typeof metadata.size === 'number'
                ? metadata.size
                : 0,
        keywords: keywords.slice(0, 6),
        similarity_p10:
          cluster.similarity_p10 ??
          Number((cluster.thresholds_json as Record<string, unknown> | null)?.similarity_p10 ?? 0),
      }
      const existing = clusterSummaries.get(cluster.topic_model_version_id) || []
      existing.push(summary)
      clusterSummaries.set(cluster.topic_model_version_id, existing)
    }

    return models.map((model) => {
      const clusterQuality = clusterQualityByModel.get(model.id) || []
      const derivedSafety = deriveSafetyFallback(
        model as unknown as Record<string, any>,
        clusterQuality
      )
      const hasStoredValidationResult =
        model.validation_result_json && Object.keys(model.validation_result_json).length > 0
      return {
        ...model,
        validation_json: stripHeavyValidationPayload(
          model.validation_json as Record<string, unknown> | null | undefined
        ),
        inspection_safe: hasStoredValidationResult
          ? model.inspection_safe
          : derivedSafety.inspection_safe,
        routing_safe: hasStoredValidationResult ? model.routing_safe : derivedSafety.routing_safe,
        critical_fail_count: hasStoredValidationResult
          ? model.critical_fail_count
          : derivedSafety.critical_fail_count,
        warning_count: hasStoredValidationResult
          ? model.warning_count
          : derivedSafety.warning_count,
        stopword_fail_count: hasStoredValidationResult
          ? model.stopword_fail_count
          : derivedSafety.stopword_fail_count,
        validation_result_json: hasStoredValidationResult
          ? model.validation_result_json
          : derivedSafety.validation_result_json,
        cluster_count: counts.get(model.id) || 0,
        clusters: clusterSummaries.get(model.id) || [],
      }
    })
  }

  async getModelDetail(input: { tenantId: string; modelId: string }) {
    const model = await this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.modelId)
      .executeTakeFirst()

    if (!model) return null

    const clusters = await this.db
      .selectFrom('topic_cluster')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('topic_model_version_id', '=', input.modelId)
      .orderBy('similarity_p10 desc')
      .execute()

    const clusterQuality = clusters.map((cluster) =>
      summarizeClusterQuality(cluster as unknown as Record<string, unknown>)
    )
    const derivedSafety = deriveSafetyFallback(
      model as unknown as Record<string, any>,
      clusterQuality
    )
    const hasStoredValidationResult =
      model.validation_result_json && Object.keys(model.validation_result_json).length > 0
    const validationJson = (model.validation_json as Record<string, unknown> | null) || {}
    const rawPoints = Array.isArray(validationJson.inspection_points)
      ? (validationJson.inspection_points as LaneCInspectionPoint[])
      : []
    const clusterByTopicId = new Map<
      number,
      { cluster_uuid: string | null; label: string | null }
    >()
    for (const cluster of clusters) {
      const metadata = (cluster.metadata as Record<string, unknown> | null) || {}
      const topicId =
        typeof metadata.topic_id === 'number'
          ? metadata.topic_id
          : typeof metadata.topic_id === 'string'
            ? Number(metadata.topic_id)
            : null
      if (topicId == null || Number.isNaN(topicId)) continue
      clusterByTopicId.set(topicId, {
        cluster_uuid: typeof cluster.cluster_uuid === 'string' ? cluster.cluster_uuid : null,
        label: typeof cluster.label === 'string' ? cluster.label : null,
      })
    }
    const points = rawPoints.map((point) => {
      const mapped =
        typeof point.topic_id === 'number' ? clusterByTopicId.get(point.topic_id) : undefined
      return {
        ...point,
        cluster_uuid: point.cluster_uuid || mapped?.cluster_uuid || null,
        cluster_label: mapped?.label || (point.is_outlier ? 'Outlier' : `Topic ${point.topic_id}`),
      }
    })
    const clusterMembers = (clusters || []).map((cluster) => {
      const metadata = (cluster.metadata as Record<string, unknown> | null) || {}
      const topicId =
        typeof metadata.topic_id === 'number'
          ? metadata.topic_id
          : typeof metadata.topic_id === 'string'
            ? Number(metadata.topic_id)
            : null
      const memberPoints = points
        .filter(
          (point) => point.cluster_uuid === cluster.cluster_uuid || point.topic_id === topicId
        )
        .slice(0, 20)
      return {
        cluster_uuid: cluster.cluster_uuid,
        label: cluster.label,
        topic_id: topicId,
        members: memberPoints,
      }
    })

    return {
      ...model,
      validation_json: validationJson,
      inspection_safe: hasStoredValidationResult
        ? model.inspection_safe
        : derivedSafety.inspection_safe,
      routing_safe: hasStoredValidationResult ? model.routing_safe : derivedSafety.routing_safe,
      critical_fail_count: hasStoredValidationResult
        ? model.critical_fail_count
        : derivedSafety.critical_fail_count,
      warning_count: hasStoredValidationResult ? model.warning_count : derivedSafety.warning_count,
      stopword_fail_count: hasStoredValidationResult
        ? model.stopword_fail_count
        : derivedSafety.stopword_fail_count,
      validation_result_json: hasStoredValidationResult
        ? model.validation_result_json
        : derivedSafety.validation_result_json,
      cluster_quality: clusterQuality,
      clusters: clusters.map((cluster) => {
        const metadata = (cluster.metadata as Record<string, unknown> | null) || {}
        const quality = clusterQuality.find((entry) => entry.cluster_uuid === cluster.cluster_uuid)
        return {
          cluster_uuid: cluster.cluster_uuid,
          label: cluster.label,
          similarity_p10: cluster.similarity_p10,
          similarity_p50: cluster.similarity_p50,
          similarity_p90: cluster.similarity_p90,
          metadata,
          keywords: Array.isArray(cluster.keywords_json) ? cluster.keywords_json : [],
          quality,
        }
      }),
      inspection: {
        points,
        cluster_members: clusterMembers,
      },
    }
  }

  async getRuntime(input: { tenantId: string; userId: string; scope?: EmailGateScopeSettings }) {
    const [health, readiness, models] = await Promise.all([
      emailGateSemanticClient.getHealth().catch((error: any) => ({
        ok: false,
        service: 'email-gate-semantic',
        models: { error: error?.message || 'unavailable' },
      })),
      this.getReadiness(input),
      this.listModels({ tenantId: input.tenantId }),
    ])

    return {
      semantic_service: health,
      readiness,
      published_model: models.find((model: any) => model.status === 'published') || null,
      model_count: models.length,
    }
  }

  async train(input: { tenantId: string; userId: string; scope?: EmailGateScopeSettings }) {
    await this.failAbandonedValidatingModels(input.tenantId)
    const settings = await this.getSettings(input)
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const readiness = await this.getReadiness(input)
    const corpus = await this.buildCorpus(input)
    const created = await this.db
      .insertInto('topic_model_version')
      .values({
        tenant_id: input.tenantId,
        version_key: `lane_c_${Date.now()}`,
        provider: settings.topic_provider,
        model_name: settings.topic_model_name,
        config_json: { settings, scope } as any,
        readiness_json: readiness as any,
        corpus_stats_json: {
          total_docs: readiness.total_docs,
          eligible_docs: readiness.eligible_docs,
          training_docs: (readiness as any).training_docs,
          docs_by_language: readiness.docs_by_language,
          mean_text_length: readiness.mean_text_length,
          excluded_missing_body: readiness.excluded_missing_body,
          excluded_duplicates: readiness.excluded_duplicates,
          excluded_low_volume_languages: (readiness as any).excluded_low_volume_languages,
          excluded_unknown_language_docs: (readiness as any).excluded_unknown_language_docs,
        } as any,
        thresholds_json: readiness.thresholds as any,
        status: readiness.ready ? ('validating' as any) : ('failed' as any),
        inspection_safe: false as any,
        routing_safe: false as any,
        validation_result_json: {
          inspection_safe: false,
          routing_safe: false,
          critical_checks: readiness.ready ? [] : ['corpus_not_ready'],
          warnings: [],
        } as any,
        critical_fail_count: readiness.ready ? 0 : 1,
        warning_count: 0,
        stopword_fail_count: 0,
        operator_review_required: true as any,
        error_json: readiness.ready ? null : ({ reason: 'corpus_not_ready' } as any),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    if (readiness.ready) {
      try {
        const training = await emailGateSemanticClient
          .trainTopics({
            tenant_id: input.tenantId,
            version_key: created.version_key,
            settings,
            documents: corpus.trainableDocs.map((doc) => ({
              email_id: doc.email_id,
              language: doc.language,
              subject: doc.subject,
              text: doc.text,
            })),
          })
          .catch((error: any) => ({
            job_id: null,
            model_id: null,
            status: 'failed',
            metadata: { error: error?.message || 'unavailable' },
            validation: {
              validation_status: 'unavailable',
              error: error?.message || 'unavailable',
            },
            clusters: [],
          }))

        await this.db
          .deleteFrom('topic_cluster')
          .where('tenant_id', '=', input.tenantId)
          .where('topic_model_version_id', '=', created.id)
          .execute()

        if (Array.isArray(training.clusters) && training.clusters.length > 0) {
          await this.db
            .insertInto('topic_cluster')
            .values(
              training.clusters.map((cluster: any) => ({
                tenant_id: input.tenantId,
                topic_model_version_id: created.id,
                cluster_key: `${created.version_key}:${String(cluster.cluster_key || cluster.label || cluster.cluster_uuid || 'cluster')}`,
                cluster_uuid: String(
                  cluster.cluster_uuid ||
                    `${created.version_key}:${String(cluster.cluster_key || cluster.label || 'cluster')}`
                ),
                label: cluster.label ? String(cluster.label) : null,
                cluster_status: 'draft' as any,
                keywords_json: JSON.stringify(cluster.keywords || []) as any,
                thresholds_json: JSON.stringify({
                  similarity_p10: cluster.similarity_p10,
                  similarity_p50: cluster.similarity_p50,
                  similarity_p90: cluster.similarity_p90,
                }) as any,
                similarity_p10:
                  typeof cluster.similarity_p10 === 'number' ? cluster.similarity_p10 : null,
                similarity_p50:
                  typeof cluster.similarity_p50 === 'number' ? cluster.similarity_p50 : null,
                similarity_p90:
                  typeof cluster.similarity_p90 === 'number' ? cluster.similarity_p90 : null,
                metadata: JSON.stringify({
                  centroid_embedding: cluster.centroid_embedding || [],
                  doc_count: cluster.doc_count || 0,
                  topic_id: cluster.topic_id,
                  representative_subjects: cluster.representative_subjects || [],
                  top_terms_raw: cluster.top_terms_raw || [],
                }) as any,
              }))
            )
            .execute()
        }

        const derivedValidation = await this.buildValidationState({
          tenantId: input.tenantId,
          modelId: created.id,
          serviceValidation: (training.validation || {}) as Record<string, unknown>,
        })

        await this.db
          .updateTable('topic_model_version')
          .set({
            last_job_id: training.job_id,
            validation_json: {
              ...(training.validation || {}),
              ...(training.metadata || {}),
              service_model_id: training.model_id,
              cluster_count: Array.isArray(training.clusters) ? training.clusters.length : 0,
              inspection_points: Array.isArray((training as any).points)
                ? (training as any).points
                : [],
            } as any,
            inspection_safe: derivedValidation.inspection_safe as any,
            routing_safe: derivedValidation.routing_safe as any,
            validation_result_json: derivedValidation.validation_result_json as any,
            critical_fail_count: derivedValidation.critical_fail_count,
            warning_count: derivedValidation.warning_count,
            stopword_fail_count: derivedValidation.stopword_fail_count,
            compared_previous_version_id: derivedValidation.compared_previous_version_id,
            operator_review_required: derivedValidation.operator_review_required as any,
            status:
              training.status === 'failed'
                ? ('failed' as any)
                : (training.validation as any)?.validation_status === 'ok'
                  ? ('validating' as any)
                  : ('failed' as any),
            error_json:
              training.status === 'failed'
                ? ({ message: (training.metadata as any)?.error || 'training_failed' } as any)
                : null,
            updated_at: new Date(),
          })
          .where('id', '=', created.id)
          .execute()
      } catch (error: any) {
        await this.db
          .updateTable('topic_model_version')
          .set({
            status: 'failed' as any,
            inspection_safe: false as any,
            routing_safe: false as any,
            critical_fail_count: 1,
            warning_count: 0,
            stopword_fail_count: 0,
            validation_result_json: {
              inspection_safe: false,
              routing_safe: false,
              critical_checks: ['training_pipeline_failed'],
              warnings: [],
            } as any,
            error_json: {
              message: error?.message || 'training_pipeline_failed',
            } as any,
            updated_at: new Date(),
          })
          .where('id', '=', created.id)
          .execute()
      }
    }

    return this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('id', '=', created.id)
      .executeTakeFirstOrThrow()
  }

  async validateModel(input: { tenantId: string; modelId: string }) {
    const model = await this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.modelId)
      .executeTakeFirstOrThrow()

    const readiness = model.readiness_json as Record<string, unknown>
    const serviceModelId =
      typeof (model.validation_json as any)?.service_model_id === 'string'
        ? ((model.validation_json as any).service_model_id as string)
        : input.modelId
    const validation = await emailGateSemanticClient
      .validateTopicModel({
        model_id: serviceModelId,
        version_key: model.version_key,
      })
      .catch((error: any) => ({
        validation_status: 'unavailable',
        error: error?.message || 'unavailable',
      }))

    const derivedValidation = await this.buildValidationState({
      tenantId: input.tenantId,
      modelId: input.modelId,
      serviceValidation: validation,
    })

    await this.db
      .updateTable('topic_model_version')
      .set({
        validation_json: {
          ...(model.validation_json as any),
          ...validation,
          readiness,
        } as any,
        inspection_safe: derivedValidation.inspection_safe as any,
        routing_safe: derivedValidation.routing_safe as any,
        validation_result_json: derivedValidation.validation_result_json as any,
        critical_fail_count: derivedValidation.critical_fail_count,
        warning_count: derivedValidation.warning_count,
        stopword_fail_count: derivedValidation.stopword_fail_count,
        compared_previous_version_id: derivedValidation.compared_previous_version_id,
        operator_review_required: derivedValidation.operator_review_required as any,
        status:
          validation.validation_status === 'ok'
            ? ('validating' as any)
            : validation.validation_status === 'failed'
              ? ('failed' as any)
              : model.status,
        updated_at: new Date(),
      })
      .where('id', '=', input.modelId)
      .execute()

    return this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('id', '=', input.modelId)
      .executeTakeFirstOrThrow()
  }

  async publishModel(input: { tenantId: string; modelId: string }) {
    const model = await this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.modelId)
      .executeTakeFirstOrThrow()

    if (!model.inspection_safe) {
      throw new Error('Model is not inspection-safe and cannot be published')
    }

    await this.db
      .updateTable('topic_model_version')
      .set({ status: 'archived' as any, archived_at: new Date(), updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'published' as any)
      .execute()

    await this.db
      .updateTable('topic_cluster')
      .set({ cluster_status: 'archived' as any, updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('cluster_status', '=', 'published' as any)
      .execute()

    await this.db
      .updateTable('topic_model_version')
      .set({ status: 'published' as any, published_at: new Date(), updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.modelId)
      .execute()

    await this.db
      .updateTable('topic_cluster')
      .set({ cluster_status: 'published' as any, published_at: new Date(), updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('topic_model_version_id', '=', input.modelId)
      .execute()

    return this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('id', '=', input.modelId)
      .executeTakeFirstOrThrow()
  }

  async archiveModel(input: { tenantId: string; modelId: string }) {
    await this.db
      .updateTable('topic_model_version')
      .set({ status: 'archived' as any, archived_at: new Date(), updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.modelId)
      .execute()

    await this.db
      .updateTable('topic_cluster')
      .set({ cluster_status: 'archived' as any, updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('topic_model_version_id', '=', input.modelId)
      .execute()

    return this.db
      .selectFrom('topic_model_version')
      .selectAll()
      .where('id', '=', input.modelId)
      .executeTakeFirstOrThrow()
  }
}

export const emailGateLaneCService = new EmailGateLaneCService()
