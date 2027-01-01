import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import { getDatabase, type Database } from '../config/database'
import type { ProviderModelCapability } from '../ai-runtime/capabilities/types'
import { buildChatModelSelection, getCapabilityByModel, parseChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import { FOSS_CUSTOM_MODEL_CATALOG, FOSS_CUSTOM_PROVIDER_TYPE, FOSS_LOCAL_MODEL_CATALOG } from './FossLocalProviderPolicy'

export type ModelCapability = 'sees_images' | 'tools' | 'context_window' | 'thinking'
export type ModelCapabilityValue = boolean | number | 'unknown'
export type ModelCapabilitySource = 'api' | 'docs' | 'probe'
export interface ModelCapabilityProbeApplicability {
  state: 'applicable' | 'not_applicable' | 'unknown'
  reason: string
}
export interface ModelCapabilityObservation {
  value: ModelCapabilityValue
  source: ModelCapabilitySource | null
  observedAt: string | null
  evidenceRef?: string
  probeApplicability?: ModelCapabilityProbeApplicability
}

function probeApplicabilityFromEvidenceRef(evidenceRef: string): ModelCapabilityProbeApplicability | undefined {
  const match = evidenceRef.match(/(?:^|#)probe-applicability:(applicable|not_applicable|unknown):([a-z0-9_-]+)$/)
  if (!match) return undefined
  return { state: match[1] as ModelCapabilityProbeApplicability['state'], reason: match[2] }
}

const identitySchema = z.object({ tenantId: z.string().uuid(), provider: z.string().trim().min(1),
  model: z.string().trim().min(1), capability: z.enum(['sees_images', 'tools', 'context_window', 'thinking']) })
const observationSchema = identitySchema.extend({ value: z.union([z.boolean(), z.number().int().positive(), z.literal('unknown')]),
  source: z.enum(['api', 'docs', 'probe']).nullable(), observedAt: z.string().datetime({ offset: true }).nullable(), evidenceRef: z.string().min(1) })

/** Exact tenant/provider/native-model fact. Reads never discover models or invoke a provider. */
export async function getModelCapability(input: {
  tenantId: string; provider: string; model: string; capability: ModelCapability
}, db: Kysely<Database> = getDatabase()): Promise<ModelCapabilityObservation> {
  const key = identitySchema.parse(input)
  const row = await db.selectFrom('model_capability_observation')
    .select(['value_json', 'source', 'observed_at', 'evidence_ref'])
    .where('tenant_id', '=', key.tenantId).where('provider', '=', key.provider)
    .where('model', '=', key.model).where('capability', '=', key.capability)
    .orderBy(sql`COALESCE(observed_at, created_at)`, 'desc').orderBy('id', 'desc').limit(1)
    .executeTakeFirst()
  if (!row) return { value: 'unknown', source: null, observedAt: null }
  const value = observationSchema.parse({ ...key, value: row.value_json, source: row.source,
    observedAt: row.observed_at?.toISOString() ?? null, evidenceRef: 'persisted-observation' })
  if (value.value !== 'unknown' && (key.capability === 'context_window' ? typeof value.value !== 'number' : typeof value.value !== 'boolean')) {
    throw new Error('Stored model capability has an invalid value type.')
  }
  return { value: value.value, source: value.source, observedAt: value.observedAt,
    evidenceRef: row.evidence_ref, probeApplicability: probeApplicabilityFromEvidenceRef(row.evidence_ref) }
}

/** The only capability writer. Appends evidence; no update/delete or second current-facts store. */
export interface RecordModelCapabilityObservationInput {
  tenantId: string; provider: string; model: string; capability: ModelCapability;
  value: ModelCapabilityValue; source: ModelCapabilitySource | null; observedAt: string | null; evidenceRef: string
}

export async function recordModelCapabilityObservation(input: RecordModelCapabilityObservationInput,
  db: Kysely<Database> = getDatabase()): Promise<void> {
  await recordModelCapabilityObservations([input], db)
}

/** Batch form of the same writer for a complete provider catalog, with identical validation. */
export async function recordModelCapabilityObservations(inputs: readonly RecordModelCapabilityObservationInput[],
  db: Kysely<Database> = getDatabase()): Promise<void> {
  const facts = inputs.map(input => {
    const fact = observationSchema.parse(input)
    if (fact.value !== 'unknown') {
      if (fact.source === null || fact.observedAt === null) throw new Error('Known model capability requires source and date.')
      if (fact.capability === 'context_window' ? typeof fact.value !== 'number' : typeof fact.value !== 'boolean') {
        throw new Error('Model capability value has an invalid type.')
      }
    }
    return { tenant_id: fact.tenantId, provider: fact.provider, model: fact.model, capability: fact.capability,
      value_json: sql<boolean | number | 'unknown'>`${JSON.stringify(fact.value)}::jsonb`,
      source: fact.source, observed_at: fact.observedAt === null ? null : new Date(fact.observedAt), evidence_ref: fact.evidenceRef }
  })
  if (facts.length) await db.insertInto('model_capability_observation').values(facts).execute()
}

/** Latest facts for settings cards and catalog ingestion; history is not a second model list. */
type ModelFacts = { model: string; capabilities: Record<ModelCapability, ModelCapabilityObservation> }

export async function listModelCapabilities(input: { tenantId: string; provider: string },
  db: Kysely<Database> = getDatabase()): Promise<ModelFacts[]> {
  const scope = identitySchema.pick({ tenantId: true, provider: true }).parse(input)
  return (await listProviderCapabilities(scope.tenantId, [scope.provider], db)).get(scope.provider) ?? []
}

/** One tenant-scoped latest-fact lookup for all providers requested by this catalog read. */
export async function listProviderCapabilities(tenantId: string, providers: readonly string[], db: Kysely<Database>): Promise<Map<string, ModelFacts[]>> {
  identitySchema.shape.tenantId.parse(tenantId)
  const names = [...new Set(providers.map(p => identitySchema.shape.provider.parse(p)))]
  if (!names.length) return new Map()
  const rows = await db
    // Keep the history scan on narrow index keys before reading each latest detail.
    .with((cte) => cte('capability_keys').materialized(), (qb) => qb
      .selectFrom('model_capability_observation')
      .select(['model', 'capability', 'provider'])
      .distinct()
      .where('tenant_id', '=', tenantId)
      .where('provider', 'in', names)
      .where('capability', 'in', identitySchema.shape.capability.options))
    .selectFrom('capability_keys')
    .crossJoinLateral((eb) => eb
      .selectFrom('model_capability_observation')
      .select(['model', 'capability', 'value_json', 'source', 'observed_at', 'evidence_ref'])
      .where('tenant_id', '=', tenantId)
      .whereRef('provider', '=', 'capability_keys.provider')
      .whereRef('model', '=', 'capability_keys.model')
      .whereRef('capability', '=', 'capability_keys.capability')
      .orderBy(sql`COALESCE(observed_at, created_at)`, 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .as('latest'))
    .select('capability_keys.provider')
    .selectAll('latest')
    .orderBy('latest.model')
    .orderBy('latest.capability')
    .execute()
  const byProvider = new Map<string, Map<string, Record<ModelCapability, ModelCapabilityObservation>>>()
  for (const row of rows) {
    const models = byProvider.get(row.provider) ?? new Map<string, Record<ModelCapability, ModelCapabilityObservation>>()
    byProvider.set(row.provider, models)
    const fact = observationSchema.parse({ tenantId, provider: row.provider, model: row.model, capability: row.capability,
      value: row.value_json, source: row.source, observedAt: row.observed_at?.toISOString() ?? null, evidenceRef: 'persisted-observation' })
    if (fact.value !== 'unknown' && (fact.capability === 'context_window' ? typeof fact.value !== 'number' : typeof fact.value !== 'boolean')) throw new Error('Stored model capability has an invalid value type.')
    const caps = models.get(row.model) ?? { sees_images: { value: 'unknown', source: null, observedAt: null },
      tools: { value: 'unknown', source: null, observedAt: null }, context_window: { value: 'unknown', source: null, observedAt: null },
      thinking: { value: 'unknown', source: null, observedAt: null } }
    caps[fact.capability] = { value: fact.value, source: fact.source, observedAt: fact.observedAt,
      evidenceRef: row.evidence_ref, probeApplicability: probeApplicabilityFromEvidenceRef(row.evidence_ref) }
    models.set(row.model, caps)
  }
  return new Map([...byProvider].map(([provider, models]) =>
    [provider, [...models].map(([model, capabilities]) => ({ model, capabilities }))] as const))
}

/**
 * Rebind one server-approved runtime capability to the latest facts in the canonical observation
 * store. Unknown observations leave the reviewed/protocol defaults untouched; they are never
 * converted into positive support. The selector remains a stable identity and carries no facts.
 */
export async function hydrateObservedModelCapability(input: {
  tenantId: string
  provider: string
  nativeModel: string
  capability: ProviderModelCapability
}, db: Kysely<Database> = getDatabase()): Promise<{
  capability: ProviderModelCapability
  observedSeesImages: boolean | null
}> {
  const [seesImages, tools, contextWindow, thinking] = await Promise.all(
    (['sees_images', 'tools', 'context_window', 'thinking'] as const).map(capability =>
      getModelCapability({
        tenantId: input.tenantId,
        provider: input.provider,
        model: input.nativeModel,
        capability,
      }, db)
    )
  )
  const anthropicThinking =
    thinking.value === true && input.capability.protocol === 'anthropic_messages'
  // Only Ollama's native /api/show writes this evidence. Such a model thinks unless told not to, and Ollama's
  // /v1 path takes reasoning_effort "none" for that: https://docs.ollama.com/api/openai-compatibility
  const ollamaThinking = thinking.value === true && input.capability.protocol === 'openai_chat_completions' &&
    /\/api\/show(?:[#&]|$)/.test(thinking.evidenceRef ?? '')
  return {
    observedSeesImages: typeof seesImages.value === 'boolean' ? seesImages.value : null,
    capability: {
      ...input.capability,
      ...(typeof seesImages.value === 'boolean' ? { seesImages: seesImages.value } : {}),
      ...(typeof tools.value === 'boolean' ? { supportsTools: tools.value } : {}),
      ...(typeof contextWindow.value === 'number' ? { contextWindow: contextWindow.value } : {}),
      ...(typeof thinking.value === 'boolean' ? { supportsThinking: thinking.value } : {}),
      ...(anthropicThinking ? {
        thinkingParamLocation: 'thinking' as const,
        supportedThinkingModes: ['enabled', 'disabled'],
      } : {}),
      ...(ollamaThinking ? {
        thinkingParamLocation: 'reasoning_effort_off' as const,
        supportedThinkingModes: ['enabled', 'disabled'],
      } : {}),
    },
  }
}

/**
 * A selection that names a model on the operator's own server (FOSS local or custom endpoint) carries
 * no registry facts. This is the one place that adds what was observed on that server, so chat, Today
 * and chat settings see the same model. Every other model is returned unchanged.
 */
export async function withEndpointModelFacts(tenantId: string, capability: ProviderModelCapability,
  db: Kysely<Database> = getDatabase()): Promise<ProviderModelCapability> {
  if (process.env.SARA_DEPLOYMENT_MODE !== 'foss') return capability
  const selected = parseChatModelSelection(capability.model)
  if (selected?.provider !== 'openai' || selected.protocol !== 'openai_chat_completions') return capability
  const keys = await db.selectFrom('tenant_api_keys').select(['id', 'auth_mode'])
    .where('tenant_id', '=', tenantId).where('is_active', '=', true)
    .where(eb => eb.or([eb('auth_mode', '=', 'none'), eb('provider_type', '=', FOSS_CUSTOM_PROVIDER_TYPE)])).execute()
  const key = keys.find(row => buildChatModelSelection({ ...selected, credentialId: row.id }).selectionModel === capability.model)
  if (!key) return capability
  const provider = key.auth_mode === 'none' ? FOSS_LOCAL_MODEL_CATALOG : FOSS_CUSTOM_MODEL_CATALOG
  const [{ capability: observed }, snapshot] = await Promise.all([
    hydrateObservedModelCapability({ tenantId, capability, nativeModel: selected.nativeModel, provider }, db),
    getModelCatalogSnapshot({ tenantId, provider, credentialId: key.id }, db),
  ])
  const window = observed.contextWindow
  const maximum = snapshot?.models.find(model => model.id === selected.nativeModel)?.max_output_tokens ?? undefined
  // Thinking is taken over only where the request can also switch it off.
  return { ...capability,
    ...(window ? { contextWindow: window, outputCeilingTokens: Math.min(window, maximum ?? window) } : {}),
    ...(maximum ? { maxOutputTokens: maximum } : {}),
    ...(observed.thinkingParamLocation === 'reasoning_effort_off' ? { supportsThinking: true,
      thinkingParamLocation: observed.thinkingParamLocation, supportedThinkingModes: observed.supportedThinkingModes } : {}) }
}

/**
 * The same facts for a call without a resolved profile: `reasoning_effort: "none"` for a thinking model on the
 * operator's own Ollama server, else nothing. Only for a caller whose profile, stored choice or own purpose
 * already says thinking off.
 */
export async function ownServerThinkingOff(tenantId: string, credentialId: string | null | undefined, model: string,
  db: Kysely<Database> = getDatabase()): Promise<Record<string, unknown>> {
  if (process.env.SARA_DEPLOYMENT_MODE !== 'foss' || !credentialId) return {}
  const capability = getCapabilityByModel(buildChatModelSelection({ credentialId, provider: 'openai',
    protocol: 'openai_chat_completions', nativeModel: model }).selectionModel)
  if (!capability) return {}
  const observed = await withEndpointModelFacts(tenantId, capability, db)
  return observed.thinkingParamLocation === 'reasoning_effort_off' ? { reasoning_effort: 'none' } : {}
}


// Membership is not a model capability: it is a complete credential-scoped API observation.
// The same history/index/RLS owns it; an empty list is authoritative, an error retains the list.
const catalogModelSchema = z.object({
  id: z.string().min(1), name: z.string().min(1),
  modality: z.enum(['text', 'image', 'audio', 'video', 'embedding', 'unknown']),
  max_output_tokens: z.number().int().positive().nullable(),
  effort_levels: z.array(z.string().min(1)).nullable(),
  effort_default: z.string().nullable(),
  capabilities: z.object({ sees_images: z.boolean().nullable(), tools: z.boolean().nullable(),
    context_window: z.number().int().positive().nullable(), thinking: z.boolean().nullable() }),
})
const catalogSnapshotSchema = z.object({
  version: z.literal(1), credential_id: z.string().uuid(),
  status: z.enum(['ready', 'unavailable']), checked_at: z.string().datetime({ offset: true }),
  listed_at: z.string().datetime({ offset: true }).nullable(),
  models: z.array(catalogModelSchema),
})
export type ModelCatalogSnapshot = z.infer<typeof catalogSnapshotSchema>

export async function getModelCatalogSnapshot(input: {
  tenantId: string; provider: string; credentialId: string
}, db: Kysely<Database> = getDatabase()): Promise<ModelCatalogSnapshot | null> {
  return (await getModelCatalogSnapshots(input.tenantId, [input], db)).get(input.credentialId) ?? null
}

/** Credentials are tenant-unique. Match the exact provider pair before selecting the latest row. */
export async function getModelCatalogSnapshots(tenantId: string,
  keys: readonly { provider: string; credentialId: string }[], db: Kysely<Database>) {
  identitySchema.shape.tenantId.parse(tenantId)
  const snapshots = new Map<string, ModelCatalogSnapshot>()
  if (!keys.length) return snapshots
  const pairs = z.array(z.object({ provider: z.string().min(1), credentialId: z.string().uuid() })).parse(keys)
  const rows = await db.selectFrom('model_capability_observation')
    .select(['model', 'value_json'])
    .distinctOn(['provider', 'model'])
    .where('tenant_id', '=', tenantId)
    .where('capability', '=', 'catalog')
    .where(eb => eb.or(pairs.map(pair => eb.and([
      eb('provider', '=', pair.provider), eb('model', '=', pair.credentialId),
    ]))))
    .orderBy('provider').orderBy('model')
    .orderBy(sql`COALESCE(observed_at, created_at)`, 'desc').orderBy('id', 'desc')
    .execute()
  for (const row of rows) snapshots.set(row.model, catalogSnapshotSchema.parse(row.value_json))
  return snapshots
}

export async function recordModelCatalogSnapshot(input: {
  tenantId: string; provider: string; snapshot: ModelCatalogSnapshot
}, db: Kysely<Database> = getDatabase()): Promise<void> {
  const scope = identitySchema.pick({ tenantId: true, provider: true }).parse(input)
  const snapshot = catalogSnapshotSchema.parse(input.snapshot)
  if (snapshot.status === 'ready' && snapshot.listed_at !== snapshot.checked_at) {
    throw new Error('Successful catalog must carry its complete list date')
  }
  if (snapshot.models.some(model => model.effort_default !== null && !model.effort_levels?.includes(model.effort_default))) {
    throw new Error('Provider catalog effort default is not among its supported levels')
  }
  if (new Set(snapshot.models.map(model => model.id)).size !== snapshot.models.length) {
    throw new Error('Duplicate model in complete provider catalog')
  }
  await db.insertInto('model_capability_observation').values({
    tenant_id: scope.tenantId, provider: scope.provider, model: snapshot.credential_id,
    capability: 'catalog', value_json: sql<Record<string, unknown>>`${JSON.stringify(snapshot)}::jsonb`,
    source: 'api', observed_at: new Date(snapshot.checked_at), evidence_ref: 'provider:GET/models',
  }).execute()
}
