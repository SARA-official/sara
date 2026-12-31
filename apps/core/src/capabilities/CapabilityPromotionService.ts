import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import type { CapabilityPromotionLevel } from './types'
import { jsonb, sha256 } from './utils'
import { env } from '../config/env'
import { getToolDefinition } from '../tools/catalog'
import { z } from 'zod'
import { sql, type Kysely, type Transaction } from 'kysely'
import {
  capabilityArtifactService,
  ImmutableArtifactContentConflictError,
} from './CapabilityArtifactService'
import { artifactRef } from './utils'

export const CHAT_PROCEDURE_SELECTION_SCHEMA = 'sara.chat-procedure-skill-selection.v1' as const
export const CHAT_PROCEDURE_SELECTION_PROMOTION_EVIDENCE_SCHEMA =
  'sara.chat-procedure-skill-selection-promotion.v1' as const
export const CHAT_PROCEDURE_SELECTION_DEACTIVATION_EVIDENCE_SCHEMA =
  'sara.chat-procedure-skill-selection-deactivation.v1' as const
export const CHAT_PROCEDURE_SELECTION_ENTRYPOINT = 'chat-procedure-skill-selection.json' as const
export const CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG = 'chat-procedure-skill-selection' as const
export const CHAT_PROCEDURE_SELECTION_CAPABILITY_NAME = 'Chat procedure skill selection' as const
export const CHAT_PROCEDURE_SELECTION_CAPABILITY_DESCRIPTION =
  'Versioned tenant selection of exact Chat procedure skills.' as const
export const CHAT_PROCEDURE_SELECTION_MAX_BYTES = 16_384
export const CHAT_PROCEDURE_SELECTION_MAX_SKILLS = 16
const CHAT_PROCEDURE_SELECTION_MAX_ORPHAN_VERSION_SLOTS = 16

const chatProcedureSkillRefSchema = z
  .object({
    skill_id: z.string().uuid(),
    version: z.number().int().positive(),
  })
  .strict()

const chatProcedureSelectionSchema = z
  .object({
    schema: z.literal(CHAT_PROCEDURE_SELECTION_SCHEMA),
    skills: z.array(chatProcedureSkillRefSchema).min(1).max(CHAT_PROCEDURE_SELECTION_MAX_SKILLS),
  })
  .strict()

const chatProcedureSelectionPromotionEvidenceSchema = z
  .object({
    schema: z.literal(CHAT_PROCEDURE_SELECTION_PROMOTION_EVIDENCE_SCHEMA),
    selection_schema: z.literal(CHAT_PROCEDURE_SELECTION_SCHEMA),
    selector_artifact_id: z.string().uuid(),
    selector_content_hash: z.string().regex(/^[a-f0-9]{64}$/u),
    skill_refs: z
      .array(chatProcedureSkillRefSchema)
      .min(1)
      .max(CHAT_PROCEDURE_SELECTION_MAX_SKILLS),
  })
  .strict()

export interface ChatProcedureSkillRef {
  skill_id: string
  version: number
}

export interface ActiveChatProcedureSelection {
  promotion_id: string
  capability_id: string
  capability_version_id: string
  selector_artifact_id: string
  selector_content_hash: string
  skill_refs: ChatProcedureSkillRef[]
}

export interface ProvisionedChatProcedureSelection {
  action: 'created' | 'unchanged'
  capability_id: string
  capability_version_id: string
  selector_artifact_id: string
  version: number
  selector_content_hash: string
  selector_content_ref: string
  skill_refs: ChatProcedureSkillRef[]
}

export type ChatProcedureSelectionPromotionErrorCode =
  | 'CHAT_PROCEDURE_SELECTION_INVALID'
  | 'CHAT_PROCEDURE_SELECTION_CONTENT_UNAVAILABLE'
  | 'CHAT_PROCEDURE_SELECTION_CONTENT_HASH_MISMATCH'
  | 'CHAT_PROCEDURE_SELECTION_ACTIVE_POINTER_AMBIGUOUS'

export class ChatProcedureSelectionPromotionError extends Error {
  constructor(
    readonly code: ChatProcedureSelectionPromotionErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ChatProcedureSelectionPromotionError'
  }
}

export function serializeChatProcedureSelection(
  skillRefs: readonly ChatProcedureSkillRef[]
): string {
  const selection = chatProcedureSelectionSchema.parse({
    schema: CHAT_PROCEDURE_SELECTION_SCHEMA,
    skills: skillRefs,
  })
  const uniqueSkillIds = new Set(selection.skills.map((ref) => ref.skill_id))
  if (uniqueSkillIds.size !== selection.skills.length) {
    throw new ChatProcedureSelectionPromotionError(
      'CHAT_PROCEDURE_SELECTION_INVALID',
      'A chat procedure selection cannot select multiple versions of the same skill.'
    )
  }
  return JSON.stringify(selection)
}

function toolKeyFor(input: { tenantId: string; slug: string; version: number }): string {
  const tenantPart = input.tenantId.replace(/-/g, '').slice(0, 12)
  const slugPart = input.slug.replace(/[^a-z0-9_]+/gi, '_').replace(/^_+|_+$/g, '')
  return `capability_${tenantPart}_${slugPart}_v${input.version}`.toLowerCase()
}

function recordFromUnknown(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringFromUnknown(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function stringArrayFromUnknown(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

function isSideEffectingLevel(sideEffectLevel: string): boolean {
  return sideEffectLevel !== 'none' && sideEffectLevel !== 'read_only'
}

function isNonEmptyRecord(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  )
}

function isEmptyRecord(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  )
}

function isEmptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0
}

function isChatProcedureSelectionPolicy(value: unknown): boolean {
  const policy = recordFromUnknown(value)
  return (
    policy.artifact_contract === CHAT_PROCEDURE_SELECTION_SCHEMA &&
    policy.data_only === true &&
    policy.surface === 'chat' &&
    policy.production_mutations === false &&
    policy.provisioning_path === 'capability_engine' &&
    policy.provisioned_by_principal_type === 'human' &&
    z.string().uuid().safeParse(policy.provisioned_by_principal_id).success
  )
}

function isChatProcedureSelectionCapability(capability: Database['capabilities']): boolean {
  return (
    capability.slug === CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG &&
    capability.name === CHAT_PROCEDURE_SELECTION_CAPABILITY_NAME &&
    capability.description === CHAT_PROCEDURE_SELECTION_CAPABILITY_DESCRIPTION &&
    capability.owner_scope === 'tenant_private' &&
    capability.capability_type === 'workflow' &&
    capability.created_from_demand_id === null &&
    capability.created_from_agent_run_id === null &&
    capability.created_by_principal_type === 'human' &&
    z.string().uuid().safeParse(capability.created_by_principal_id).success &&
    ['draft', 'active'].includes(capability.status)
  )
}

function allowsTenantPrivatePromotion(value: unknown): boolean {
  const policy = recordFromUnknown(value)
  return stringArrayFromUnknown(policy.allowed_levels).includes('tenant_private')
}

function parseChatProcedureSelectionContent(content: string): ChatProcedureSkillRef[] {
  if (Buffer.byteLength(content, 'utf8') > CHAT_PROCEDURE_SELECTION_MAX_BYTES) {
    throw new ChatProcedureSelectionPromotionError(
      'CHAT_PROCEDURE_SELECTION_INVALID',
      `The chat procedure selection exceeds ${CHAT_PROCEDURE_SELECTION_MAX_BYTES} bytes.`
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    throw new ChatProcedureSelectionPromotionError(
      'CHAT_PROCEDURE_SELECTION_INVALID',
      'The chat procedure selection is not valid JSON.'
    )
  }
  const selection = chatProcedureSelectionSchema.safeParse(parsed)
  if (!selection.success) {
    throw new ChatProcedureSelectionPromotionError(
      'CHAT_PROCEDURE_SELECTION_INVALID',
      'The chat procedure selection does not match the data-only selection contract.'
    )
  }
  const uniqueSkillIds = new Set(selection.data.skills.map((ref) => ref.skill_id))
  if (uniqueSkillIds.size !== selection.data.skills.length) {
    throw new ChatProcedureSelectionPromotionError(
      'CHAT_PROCEDURE_SELECTION_INVALID',
      'The chat procedure selection contains more than one version of the same skill.'
    )
  }
  return selection.data.skills
}

type ChatProcedureSelectionArtifact = Pick<
  Database['capability_artifacts'],
  | 'id'
  | 'tenant_id'
  | 'capability_id'
  | 'capability_version_id'
  | 'attempt_id'
  | 'artifact_type'
  | 'language'
  | 'runtime'
  | 'content_ref'
  | 'content_hash'
  | 'entrypoint'
  | 'dependencies'
  | 'input_schema'
  | 'output_schema'
  | 'permissions_requested'
>

interface ValidatedChatProcedureSelection {
  artifact: ChatProcedureSelectionArtifact
  contentHash: string
  skillRefs: ChatProcedureSkillRef[]
}

interface ChatProcedureSelectionPointer {
  promotion_id: string
  capability_id: string
  capability_version_id: string
  evidence: unknown
}

export class CapabilityPromotionService {
  private db: Kysely<Database>
  private tsCoreToolPromotionEnabled: boolean
  private readArtifactContent: (contentRef: string) => Promise<string | null>
  private storeImmutableArtifactContent: typeof capabilityArtifactService.storeImmutableArtifactContent

  constructor(deps?: {
    db?: Kysely<Database>
    tsCoreToolPromotionEnabled?: boolean
    readArtifactContent?: (contentRef: string) => Promise<string | null>
    storeImmutableArtifactContent?: typeof capabilityArtifactService.storeImmutableArtifactContent
  }) {
    this.db = deps?.db ?? getDatabase()
    this.tsCoreToolPromotionEnabled =
      deps?.tsCoreToolPromotionEnabled ?? env.CAPABILITY_TS_CORE_TOOL_PROMOTION_ENABLED
    this.readArtifactContent =
      deps?.readArtifactContent ??
      ((contentRef) => capabilityArtifactService.readArtifactContent(contentRef))
    this.storeImmutableArtifactContent =
      deps?.storeImmutableArtifactContent ??
      ((input) => capabilityArtifactService.storeImmutableArtifactContent(input))
  }

  private async validateChatProcedureSelection(
    db: Kysely<Database> | Transaction<Database>,
    capability: Database['capabilities'],
    version: Database['capability_versions']
  ): Promise<ValidatedChatProcedureSelection> {
    if (
      !isChatProcedureSelectionCapability(capability) ||
      version.runtime_type !== 'workflow' ||
      version.artifact_type !== 'prompt_template' ||
      !['promotion_candidate', 'private_active'].includes(version.status) ||
      version.side_effect_level !== 'none' ||
      version.autonomy_level !== 'analyze_only' ||
      !isEmptyList(version.required_tools) ||
      !isEmptyList(version.required_permissions) ||
      !isEmptyList(version.required_data_sources) ||
      !isChatProcedureSelectionPolicy(version.execution_policy) ||
      !allowsTenantPrivatePromotion(version.promotion_policy) ||
      !isEmptyRecord(version.input_schema) ||
      !isEmptyRecord(version.output_schema)
    ) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_INVALID',
        'The capability version is not a tenant-private data-only Chat procedure selection.'
      )
    }

    const artifacts = await db
      .selectFrom('capability_artifacts')
      .select([
        'id',
        'tenant_id',
        'capability_id',
        'capability_version_id',
        'attempt_id',
        'artifact_type',
        'language',
        'runtime',
        'content_ref',
        'content_hash',
        'entrypoint',
        'dependencies',
        'input_schema',
        'output_schema',
        'permissions_requested',
      ])
      .where('tenant_id', '=', capability.tenant_id)
      .where('capability_id', '=', capability.id)
      .where('capability_version_id', '=', version.id)
      .execute()
    if (artifacts.length !== 1) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_INVALID',
        'The Chat procedure selection version must contain exactly one artifact.'
      )
    }
    const artifact = artifacts[0]!
    const expectedRef = artifactRef({
      tenantId: capability.tenant_id,
      capabilityId: capability.id,
      version: Number(version.version),
      attemptNumber: 0,
      entrypoint: CHAT_PROCEDURE_SELECTION_ENTRYPOINT,
    })
    if (
      artifact.attempt_id !== null ||
      artifact.artifact_type !== 'prompt_template' ||
      artifact.language !== 'json' ||
      artifact.runtime !== null ||
      artifact.entrypoint !== CHAT_PROCEDURE_SELECTION_ENTRYPOINT ||
      artifact.content_ref !== expectedRef ||
      !isEmptyList(artifact.dependencies) ||
      !isEmptyList(artifact.permissions_requested) ||
      !isEmptyRecord(artifact.input_schema) ||
      !isEmptyRecord(artifact.output_schema)
    ) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_INVALID',
        'The Chat procedure selection artifact is not an inert JSON-only selector.'
      )
    }

    let content: string | null
    try {
      content = await this.readArtifactContent(artifact.content_ref)
    } catch {
      content = null
    }
    if (content === null) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_CONTENT_UNAVAILABLE',
        'The Chat procedure selection content is unavailable.'
      )
    }
    const contentHash = sha256(content)
    if (artifact.content_hash !== contentHash) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_CONTENT_HASH_MISMATCH',
        'The Chat procedure selection bytes do not match the artifact content hash.'
      )
    }
    return {
      artifact,
      contentHash,
      skillRefs: parseChatProcedureSelectionContent(content),
    }
  }

  private selectorPromotionQuery(db: Kysely<Database> | Transaction<Database>) {
    return (
      db
        .selectFrom('capability_promotions as p')
        .innerJoin('capabilities as c', (join) =>
          join.onRef('c.id', '=', 'p.capability_id').onRef('c.tenant_id', '=', 'p.tenant_id')
        )
        .select([
          'p.id as promotion_id',
          'p.capability_id as capability_id',
          'p.capability_version_id as capability_version_id',
          'p.evidence as evidence',
        ])
        .where('p.status', '=', 'applied')
        .where('p.to_level', '=', 'tenant_private')
        // Stable capability identity and the independently persisted promotion markers select
        // candidates. Full capability/version/evidence policy remains validation below: filtering on
        // mutable target metadata here would turn a drifted APPLIED pointer into false absence.
        .where(
          sql<boolean>`(
          c.slug = ${CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG}
          OR p.evidence ->> 'schema' = ${CHAT_PROCEDURE_SELECTION_PROMOTION_EVIDENCE_SCHEMA}
          OR p.evidence ->> 'selection_schema' = ${CHAT_PROCEDURE_SELECTION_SCHEMA}
        )`
        )
    )
  }

  private async resolveChatProcedureSelectionPointer(
    db: Kysely<Database> | Transaction<Database>,
    tenantId: string,
    pointer: ChatProcedureSelectionPointer
  ): Promise<ActiveChatProcedureSelection> {
    const [capability, version] = await Promise.all([
      db
        .selectFrom('capabilities')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', pointer.capability_id)
        .executeTakeFirst(),
      db
        .selectFrom('capability_versions')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', pointer.capability_id)
        .where('id', '=', pointer.capability_version_id)
        .executeTakeFirst(),
    ])
    if (!capability || !version) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_INVALID',
        'The APPLIED Chat procedure selection pointer no longer resolves to its exact version.'
      )
    }
    const validated = await this.validateChatProcedureSelection(db, capability, version)
    const evidence = chatProcedureSelectionPromotionEvidenceSchema.safeParse(pointer.evidence)
    if (
      !evidence.success ||
      evidence.data.selector_artifact_id !== validated.artifact.id ||
      evidence.data.selector_content_hash !== validated.contentHash ||
      JSON.stringify(evidence.data.skill_refs) !== JSON.stringify(validated.skillRefs)
    ) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_INVALID',
        'The APPLIED Chat procedure selection pointer does not match its exact artifact.'
      )
    }
    return {
      promotion_id: pointer.promotion_id,
      capability_id: pointer.capability_id,
      capability_version_id: pointer.capability_version_id,
      selector_artifact_id: validated.artifact.id,
      selector_content_hash: validated.contentHash,
      skill_refs: validated.skillRefs,
    }
  }

  private async requestChatProcedureSelectionPromotion(input: {
    tenantId: string
    capabilityId: string
    capabilityVersionId: string
    toLevel: CapabilityPromotionLevel
    reason: string
    requestedByRunId?: string | null
    approvedByPrincipalType?: 'human' | 'agent' | 'system' | null
    approvedByPrincipalId?: string | null
  }) {
    return this.db.transaction().execute(async (trx) => {
      // One tenant row serializes promotions even when two competing selector capabilities exist.
      await trx
        .selectFrom('tenant')
        .select('id')
        .where('id', '=', input.tenantId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      const [capability, version] = await Promise.all([
        trx
          .selectFrom('capabilities')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.capabilityId)
          .executeTakeFirst(),
        trx
          .selectFrom('capability_versions')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.capabilityVersionId)
          .where('capability_id', '=', input.capabilityId)
          .executeTakeFirst(),
      ])
      if (!capability || !version) throw new Error('capability_or_version_not_found')

      const priorPointers = await this.selectorPromotionQuery(trx)
        .where('p.tenant_id', '=', input.tenantId)
        .forUpdate()
        .execute()
      if (priorPointers.length > 1) {
        throw new ChatProcedureSelectionPromotionError(
          'CHAT_PROCEDURE_SELECTION_ACTIVE_POINTER_AMBIGUOUS',
          'More than one APPLIED Chat procedure selection pointer exists for this tenant.'
        )
      }
      if (priorPointers[0]) {
        await this.resolveChatProcedureSelectionPointer(trx, input.tenantId, priorPointers[0])
      }
      let validated: ValidatedChatProcedureSelection | null = null
      let refusal: ChatProcedureSelectionPromotionError | null = null
      try {
        if (
          input.toLevel !== 'tenant_private' ||
          input.approvedByPrincipalType !== 'human' ||
          !stringFromUnknown(input.approvedByPrincipalId)
        ) {
          throw new ChatProcedureSelectionPromotionError(
            'CHAT_PROCEDURE_SELECTION_INVALID',
            'A Chat procedure selection requires an explicit human tenant-private promotion.'
          )
        }
        validated = await this.validateChatProcedureSelection(trx, capability, version)
      } catch (error) {
        if (!(error instanceof ChatProcedureSelectionPromotionError)) throw error
        refusal = error
      }

      const now = new Date()
      const status: 'applied' | 'rejected' = validated ? 'applied' : 'rejected'
      if (validated && priorPointers.length > 0) {
        // `approved` retains the human approval and its original approved_at timestamp while
        // removing only APPLIED-pointer semantics. The new row below is the sole active pointer.
        await trx
          .updateTable('capability_promotions')
          .set({ status: 'approved' })
          .where(
            'id',
            'in',
            priorPointers.map((pointer) => pointer.promotion_id)
          )
          .execute()
      }
      const evidence = validated
        ? {
            schema: CHAT_PROCEDURE_SELECTION_PROMOTION_EVIDENCE_SCHEMA,
            selection_schema: CHAT_PROCEDURE_SELECTION_SCHEMA,
            selector_artifact_id: validated.artifact.id,
            selector_content_hash: validated.contentHash,
            skill_refs: validated.skillRefs,
          }
        : {
            schema: CHAT_PROCEDURE_SELECTION_PROMOTION_EVIDENCE_SCHEMA,
            selection_schema: CHAT_PROCEDURE_SELECTION_SCHEMA,
            refusal_code: refusal?.code ?? 'CHAT_PROCEDURE_SELECTION_INVALID',
          }
      const promotion = await trx
        .insertInto('capability_promotions')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          capability_id: capability.id,
          capability_version_id: version.id,
          from_level: priorPointers.length > 0 ? 'tenant_private' : 'demand_only',
          to_level: 'tenant_private',
          requested_by_agent_run_id: input.requestedByRunId ?? null,
          approved_by_principal_type: validated ? 'human' : null,
          approved_by_principal_id: validated ? (input.approvedByPrincipalId ?? null) : null,
          promotion_reason: input.reason,
          evidence: jsonb(evidence),
          status,
          created_at: now,
          approved_at: validated ? now : null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      if (validated) {
        await Promise.all([
          trx
            .updateTable('capability_versions')
            .set({ status: 'private_active', updated_at: now })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', version.id)
            .execute(),
          trx
            .updateTable('capabilities')
            .set({ status: 'active', current_version_id: version.id, updated_at: now })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', capability.id)
            .execute(),
        ])
      }
      return promotion
    })
  }

  /**
   * Creates the sole server-owned, versioned selector artifact for a tenant. Provisioning never
   * activates a selector: the returned exact version must still pass the separate human promotion
   * path before it can become the APPLIED pointer.
   */
  async provisionChatProcedureSelection(input: {
    tenantId: string
    skillRefs: readonly ChatProcedureSkillRef[]
    createdByPrincipalType: 'human' | 'agent' | 'system'
    createdByPrincipalId: string | null
  }): Promise<ProvisionedChatProcedureSelection> {
    if (
      input.createdByPrincipalType !== 'human' ||
      !z.string().uuid().safeParse(input.createdByPrincipalId).success
    ) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_INVALID',
        'Provisioning a Chat procedure selection requires an explicit human principal.'
      )
    }
    const content = serializeChatProcedureSelection(input.skillRefs)
    const contentHash = sha256(content)

    return this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('tenant')
        .select('id')
        .where('id', '=', input.tenantId)
        .forUpdate()
        .executeTakeFirstOrThrow()

      let capability = await trx
        .selectFrom('capabilities')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('slug', '=', CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG)
        .executeTakeFirst()
      const existingCapability = capability !== undefined
      if (capability && !isChatProcedureSelectionCapability(capability)) {
        throw new ChatProcedureSelectionPromotionError(
          'CHAT_PROCEDURE_SELECTION_INVALID',
          'The reserved Chat procedure selection capability slug is already in use.'
        )
      }

      const now = new Date()
      if (!capability) {
        capability = await trx
          .insertInto('capabilities')
          .values({
            id: crypto.randomUUID(),
            tenant_id: input.tenantId,
            slug: CHAT_PROCEDURE_SELECTION_CAPABILITY_SLUG,
            name: CHAT_PROCEDURE_SELECTION_CAPABILITY_NAME,
            description: CHAT_PROCEDURE_SELECTION_CAPABILITY_DESCRIPTION,
            capability_type: 'workflow',
            owner_scope: 'tenant_private',
            current_version_id: null,
            status: 'draft',
            created_from_demand_id: null,
            created_from_agent_run_id: null,
            created_by_principal_type: 'human',
            created_by_principal_id: input.createdByPrincipalId,
            created_at: now,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
      }

      const versions = await trx
        .selectFrom('capability_versions')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('capability_id', '=', capability.id)
        .orderBy('version', 'asc')
        .execute()
      if (
        (existingCapability && versions.length === 0) ||
        versions.some(
          (version) =>
            version.runtime_type !== 'workflow' ||
            version.artifact_type !== 'prompt_template' ||
            !isChatProcedureSelectionPolicy(version.execution_policy)
        )
      ) {
        throw new ChatProcedureSelectionPromotionError(
          'CHAT_PROCEDURE_SELECTION_INVALID',
          'The reserved Chat procedure selection capability contains a foreign version.'
        )
      }

      const matchingArtifacts = await trx
        .selectFrom('capability_artifacts as a')
        .innerJoin('capability_versions as v', (join) =>
          join
            .onRef('v.id', '=', 'a.capability_version_id')
            .onRef('v.capability_id', '=', 'a.capability_id')
            .onRef('v.tenant_id', '=', 'a.tenant_id')
        )
        .select([
          'a.id as artifact_id',
          'a.content_ref as content_ref',
          'v.id as version_id',
          'v.version as version',
        ])
        .where('a.tenant_id', '=', input.tenantId)
        .where('a.capability_id', '=', capability.id)
        .where('a.content_hash', '=', contentHash)
        .execute()
      if (matchingArtifacts.length > 1) {
        throw new ChatProcedureSelectionPromotionError(
          'CHAT_PROCEDURE_SELECTION_INVALID',
          'The Chat procedure selection bytes resolve to more than one version.'
        )
      }
      if (matchingArtifacts.length === 1) {
        const match = matchingArtifacts[0]!
        const version = versions.find((candidate) => candidate.id === match.version_id)
        if (!version) {
          throw new ChatProcedureSelectionPromotionError(
            'CHAT_PROCEDURE_SELECTION_INVALID',
            'The existing Chat procedure selection artifact has no exact version.'
          )
        }
        const validated = await this.validateChatProcedureSelection(trx, capability, version)
        if (JSON.stringify(validated.skillRefs) !== JSON.stringify(input.skillRefs)) {
          throw new ChatProcedureSelectionPromotionError(
            'CHAT_PROCEDURE_SELECTION_INVALID',
            'The existing Chat procedure selection hash resolves to different refs.'
          )
        }
        return {
          action: 'unchanged',
          capability_id: capability.id,
          capability_version_id: version.id,
          selector_artifact_id: validated.artifact.id,
          version: Number(version.version),
          selector_content_hash: validated.contentHash,
          selector_content_ref: match.content_ref,
          skill_refs: validated.skillRefs,
        }
      }

      const firstVersionNumber =
        versions.reduce((highest, version) => Math.max(highest, Number(version.version)), 0) + 1
      let version: Database['capability_versions'] | null = null
      let stored: Awaited<
        ReturnType<typeof capabilityArtifactService.storeImmutableArtifactContent>
      > | null = null
      let versionNumber = firstVersionNumber
      for (
        let slot = 0;
        slot < CHAT_PROCEDURE_SELECTION_MAX_ORPHAN_VERSION_SLOTS;
        slot += 1, versionNumber += 1
      ) {
        const candidateVersion = await trx
          .insertInto('capability_versions')
          .values({
            id: crypto.randomUUID(),
            tenant_id: input.tenantId,
            capability_id: capability.id,
            version: versionNumber,
            status: 'promotion_candidate',
            runtime_type: 'workflow',
            artifact_type: 'prompt_template',
            input_schema: jsonb({}),
            output_schema: jsonb({}),
            required_tools: [],
            required_permissions: [],
            required_data_sources: [],
            risk_level: 'low',
            side_effect_level: 'none',
            autonomy_level: 'analyze_only',
            execution_policy: jsonb({
              artifact_contract: CHAT_PROCEDURE_SELECTION_SCHEMA,
              data_only: true,
              surface: 'chat',
              production_mutations: false,
              provisioning_path: 'capability_engine',
              provisioned_by_principal_type: 'human',
              provisioned_by_principal_id: input.createdByPrincipalId,
            }),
            sandbox_policy: jsonb({}),
            evaluator_policy: jsonb({}),
            promotion_policy: jsonb({ allowed_levels: ['tenant_private'] }),
            score_overall: null,
            score_success: null,
            score_safety: null,
            score_reusability: null,
            score_cost_efficiency: null,
            score_determinism: null,
            score_maintainability: null,
            created_at: now,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        try {
          stored = await this.storeImmutableArtifactContent({
            tenantId: input.tenantId,
            capabilityId: capability.id,
            version: versionNumber,
            entrypoint: CHAT_PROCEDURE_SELECTION_ENTRYPOINT,
            content,
          })
          version = candidateVersion
          break
        } catch (error) {
          if (!(error instanceof ImmutableArtifactContentConflictError)) throw error
          // A file can outlive a rolled-back transaction. Its bytes remain immutable and
          // authoritative for that filesystem slot, so only the uncommitted row is discarded.
          // The next bounded slot is used rather than overwriting or deleting the orphan.
          await trx
            .deleteFrom('capability_versions')
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', candidateVersion.id)
            .execute()
        }
      }
      if (!version || !stored) {
        throw new ChatProcedureSelectionPromotionError(
          'CHAT_PROCEDURE_SELECTION_CONTENT_UNAVAILABLE',
          'No safe immutable artifact version slot is available for the Chat procedure selection.'
        )
      }
      const artifact = await trx
        .insertInto('capability_artifacts')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          capability_id: capability.id,
          capability_version_id: version.id,
          attempt_id: null,
          artifact_type: 'prompt_template',
          language: 'json',
          runtime: null,
          content_ref: stored.contentRef,
          content_hash: stored.contentHash,
          entrypoint: CHAT_PROCEDURE_SELECTION_ENTRYPOINT,
          dependencies: jsonb([]),
          input_schema: jsonb({}),
          output_schema: jsonb({}),
          permissions_requested: [],
          static_analysis_result: jsonb({ data_only: true }),
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      return {
        action: 'created',
        capability_id: capability.id,
        capability_version_id: version.id,
        selector_artifact_id: artifact.id,
        version: versionNumber,
        selector_content_hash: stored.contentHash,
        selector_content_ref: stored.contentRef,
        skill_refs: [...input.skillRefs],
      }
    })
  }

  /**
   * Resolves the single APPLIED selector pointer for a tenant. It never substitutes a latest
   * capability version or artifact, and any duplicate pointer or content drift fails closed.
   */
  async getActiveChatProcedureSelection(
    tenantId: string
  ): Promise<ActiveChatProcedureSelection | null> {
    const pointers = await this.selectorPromotionQuery(this.db)
      .where('p.tenant_id', '=', tenantId)
      .limit(2)
      .execute()
    if (pointers.length === 0) return null
    if (pointers.length !== 1) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_ACTIVE_POINTER_AMBIGUOUS',
        'More than one APPLIED Chat procedure selection pointer exists for this tenant.'
      )
    }
    return this.resolveChatProcedureSelectionPointer(this.db, tenantId, pointers[0]!)
  }

  /**
   * Turns the selector off without a raw database edit. The former pointer remains an approved
   * historical record, and the new APPLIED `tenant_private -> demand_only` row is the audit event.
   * Reapplying the still-versioned selector later goes through the full byte and policy checks.
   */
  async deactivateActiveChatProcedureSelection(input: {
    tenantId: string
    reason: string
    approvedByPrincipalType: 'human' | 'agent' | 'system'
    approvedByPrincipalId: string | null
    requestedByRunId?: string | null
  }) {
    if (
      input.approvedByPrincipalType !== 'human' ||
      !stringFromUnknown(input.approvedByPrincipalId)
    ) {
      throw new ChatProcedureSelectionPromotionError(
        'CHAT_PROCEDURE_SELECTION_INVALID',
        'Deactivating a Chat procedure selection requires an explicit human principal.'
      )
    }
    return this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('tenant')
        .select('id')
        .where('id', '=', input.tenantId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      const pointers = await this.selectorPromotionQuery(trx)
        .where('p.tenant_id', '=', input.tenantId)
        .forUpdate()
        .execute()
      if (pointers.length === 0) return null
      if (pointers.length !== 1) {
        throw new ChatProcedureSelectionPromotionError(
          'CHAT_PROCEDURE_SELECTION_ACTIVE_POINTER_AMBIGUOUS',
          'More than one APPLIED Chat procedure selection pointer exists for this tenant.'
        )
      }
      const pointer = pointers[0]!
      const active = await this.resolveChatProcedureSelectionPointer(trx, input.tenantId, pointer)
      const now = new Date()
      await trx
        .updateTable('capability_promotions')
        .set({ status: 'approved' })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', pointer.promotion_id)
        .where('status', '=', 'applied')
        .executeTakeFirstOrThrow()
      return trx
        .insertInto('capability_promotions')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          capability_id: pointer.capability_id,
          capability_version_id: pointer.capability_version_id,
          from_level: 'tenant_private',
          to_level: 'demand_only',
          requested_by_agent_run_id: input.requestedByRunId ?? null,
          approved_by_principal_type: 'human',
          approved_by_principal_id: input.approvedByPrincipalId,
          promotion_reason: input.reason,
          evidence: jsonb({
            schema: CHAT_PROCEDURE_SELECTION_DEACTIVATION_EVIDENCE_SCHEMA,
            selection_schema: CHAT_PROCEDURE_SELECTION_SCHEMA,
            deactivated_promotion_id: pointer.promotion_id,
            selector_artifact_id: active.selector_artifact_id,
            selector_content_hash: active.selector_content_hash,
            skill_refs: active.skill_refs,
          }),
          status: 'applied',
          created_at: now,
          approved_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
    })
  }

  async requestPromotion(input: {
    tenantId: string
    capabilityId: string
    capabilityVersionId: string
    toLevel: CapabilityPromotionLevel
    reason: string
    evidence?: Record<string, unknown>
    requestedByRunId?: string | null
    approvedByPrincipalType?: 'human' | 'agent' | 'system' | null
    approvedByPrincipalId?: string | null
  }) {
    const [capability, version, evaluations, latestGeneratedCodeTest] = await Promise.all([
      this.db
        .selectFrom('capabilities')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.capabilityId)
        .executeTakeFirst(),
      this.db
        .selectFrom('capability_versions')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.capabilityVersionId)
        .where('capability_id', '=', input.capabilityId)
        .executeTakeFirst(),
      this.db
        .selectFrom('capability_evaluations')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('capability_version_id', '=', input.capabilityVersionId)
        .orderBy('created_at', 'desc')
        .execute(),
      this.db
        .selectFrom('capability_tests')
        .select(['id', 'passed', 'test_type', 'error'])
        .where('tenant_id', '=', input.tenantId)
        .where('capability_id', '=', input.capabilityId)
        .where('capability_version_id', '=', input.capabilityVersionId)
        .where('test_type', 'in', ['sandbox_execution', 'unit_test'])
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
    ])

    if (!capability || !version) {
      throw new Error('capability_or_version_not_found')
    }

    if (
      input.toLevel === 'tenant_private' &&
      version.artifact_type === 'prompt_template' &&
      recordFromUnknown(version.execution_policy).artifact_contract ===
        CHAT_PROCEDURE_SELECTION_SCHEMA
    ) {
      return this.requestChatProcedureSelectionPromotion(input)
    }

    const latestEvaluationByType = new Map<string, (typeof evaluations)[number]>()
    for (const evaluation of evaluations) {
      if (!latestEvaluationByType.has(evaluation.evaluator_type)) {
        latestEvaluationByType.set(evaluation.evaluator_type, evaluation)
      }
    }
    const requiredEvaluators = stringArrayFromUnknown(
      recordFromUnknown(version.evaluator_policy).required
    )
    const requiredEvaluatorsPassed =
      requiredEvaluators.length === 0 ||
      requiredEvaluators.every((type) => latestEvaluationByType.get(type)?.passed === true)
    const latestGeneratedCodePassed = latestGeneratedCodeTest?.passed === true
    const exactVersionPromotionReady =
      version.status === 'promotion_candidate' &&
      requiredEvaluatorsPassed &&
      latestGeneratedCodePassed

    const readonlyPromotion =
      input.toLevel === 'private_readonly' &&
      exactVersionPromotionReady &&
      version.side_effect_level === 'read_only' &&
      Number(version.score_overall || 0) >= 0.75 &&
      Number(version.score_safety || 0) >= 0.9 &&
      evaluations.some(
        (item) =>
          item.evaluator_type === 'promotion_evaluator' &&
          item.passed &&
          item.promotion_recommendation === 'private_readonly'
      )

    const tsCandidatePromotion =
      this.tsCoreToolPromotionEnabled &&
      input.toLevel === 'core_tool_candidate' &&
      exactVersionPromotionReady &&
      version.runtime_type === 'ts_core_tool' &&
      version.artifact_type === 'typescript_tool' &&
      Number(version.score_overall || 0) >= 0.75 &&
      Number(version.score_safety || 0) >= 0.7 &&
      evaluations.some(
        (item) =>
          item.evaluator_type === 'promotion_evaluator' &&
          item.passed &&
          item.promotion_recommendation === 'ts_core_candidate'
      )

    const evidence = recordFromUnknown(input.evidence)
    const activeToolKey = stringFromUnknown(evidence.core_tool_key)
    const activeSchemaHash = stringFromUnknown(evidence.schema_hash)
    const reviewedRepoPath = stringFromUnknown(evidence.reviewed_repo_path)
    const activeToolDef = activeToolKey ? getToolDefinition(activeToolKey) : undefined
    const activeToolSchemaHash = activeToolDef
      ? sha256(JSON.stringify(z.toJSONSchema(activeToolDef.schema)))
      : null
    const dryRunTestId = stringFromUnknown(evidence.dry_run_test_id)
    const sideEffectingActiveTool = isSideEffectingLevel(version.side_effect_level)
    const sideEffectLevelAllowsLive =
      version.side_effect_level !== 'financial' && version.side_effect_level !== 'legal'
    const dryRunTest = dryRunTestId
      ? await this.db
          .selectFrom('capability_tests')
          .select(['id', 'passed', 'test_type'])
          .where('tenant_id', '=', input.tenantId)
          .where('capability_id', '=', capability.id)
          .where('capability_version_id', '=', version.id)
          .where('id', '=', dryRunTestId)
          .executeTakeFirst()
      : null
    const sideEffectEvidenceReady =
      !sideEffectingActiveTool ||
      (sideEffectLevelAllowsLive &&
        Boolean(dryRunTest?.passed && dryRunTest.test_type === 'side_effect_test') &&
        evaluations.some(
          (item) => item.evaluator_type === 'side_effect_evaluator' && item.passed
        ) &&
        isNonEmptyRecord(evidence.rollback_metadata) &&
        isNonEmptyRecord(evidence.verification_metadata))
    const activePromotion =
      this.tsCoreToolPromotionEnabled &&
      input.toLevel === 'core_tool_active' &&
      version.runtime_type === 'ts_core_tool' &&
      version.artifact_type === 'typescript_tool' &&
      Boolean(activeToolDef) &&
      Boolean(reviewedRepoPath) &&
      Boolean(activeSchemaHash && activeSchemaHash === activeToolSchemaHash) &&
      sideEffectEvidenceReady

    const now = new Date()
    const status: 'applied' | 'rejected' =
      readonlyPromotion || tsCandidatePromotion || activePromotion ? 'applied' : 'rejected'
    const promotion = await this.db
      .insertInto('capability_promotions')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        capability_id: capability.id,
        capability_version_id: version.id,
        from_level: 'demand_only',
        to_level: input.toLevel,
        requested_by_agent_run_id: input.requestedByRunId ?? null,
        approved_by_principal_type:
          status === 'applied' ? (input.approvedByPrincipalType ?? 'human') : null,
        approved_by_principal_id:
          status === 'applied' ? (input.approvedByPrincipalId ?? null) : null,
        promotion_reason: input.reason,
        evidence: jsonb(input.evidence ?? {}),
        status,
        created_at: now,
        approved_at: status === 'applied' ? now : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    if (!readonlyPromotion && !tsCandidatePromotion && !activePromotion) {
      return promotion
    }

    if (tsCandidatePromotion || activePromotion) {
      await Promise.all([
        this.db
          .updateTable('capability_versions')
          .set({
            status: activePromotion ? 'global_active' : 'promotion_candidate',
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', version.id)
          .execute(),
        this.db
          .updateTable('capabilities')
          .set({
            status: 'active',
            current_version_id: version.id,
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', capability.id)
          .execute(),
      ])
      return promotion
    }

    const toolKey = toolKeyFor({
      tenantId: input.tenantId,
      slug: capability.slug,
      version: version.version,
    })
    const schemaJson = version.input_schema || {}
    await this.db
      .insertInto('tool_catalog')
      .values({
        tool_key: toolKey,
        status: 'active',
        tenant_id: input.tenantId,
        catalog_source: 'capability',
        owner_scope: capability.owner_scope,
        created_from_capability_id: capability.id,
        created_from_capability_version_id: version.id,
        display_name: capability.name,
        description: capability.description,
        category: 'capability',
        tier_default: 'tier2',
        risk_level: 'read_only',
        intent_family: `capability.${capability.slug}`,
        schema_json: jsonb(schemaJson),
        schema_hash: sha256(JSON.stringify(schemaJson)),
        keywords: [
          capability.name,
          capability.slug.replace(/-/g, ' '),
          ...(Array.isArray(version.required_data_sources) ? version.required_data_sources : []),
        ],
        negative_keywords: ['delete', 'send', 'merge', 'unsubscribe'],
        requires: jsonb({
          capability_id: capability.id,
          capability_version_id: version.id,
          promotion_id: promotion.id,
        }),
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column('tool_key').doUpdateSet({
          status: 'active',
          display_name: capability.name,
          description: capability.description,
          schema_json: jsonb(schemaJson),
          schema_hash: sha256(JSON.stringify(schemaJson)),
          updated_at: now,
        })
      )
      .execute()

    await Promise.all([
      this.db
        .updateTable('capability_versions')
        .set({
          status: 'private_active',
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', version.id)
        .execute(),
      this.db
        .updateTable('capabilities')
        .set({
          status: 'active',
          current_version_id: version.id,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', capability.id)
        .execute(),
    ])

    return promotion
  }
}

export const capabilityPromotionService = new CapabilityPromotionService()
