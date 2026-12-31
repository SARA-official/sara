import type { Kysely } from 'kysely'

import { timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { getDatabase, type Database } from '../../config/database'
import { TenantAccessService } from '../TenantAccessService'
import type {
  ExplicitChatStatementMaterializationInput,
  ExplicitChatStatementProposalInput,
} from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { KnowledgeRetractionService } from './KnowledgeRetractionService'

export interface RememberExplicitKnowledgeInput {
  readonly tenantId: string
  readonly userId: string
  readonly threadId: string
  readonly turnId: string
  readonly runId: string
  readonly sourceMessageId: string
  readonly currentUserMessageId?: string
  readonly sourceAuthorshipEvidence?: ExplicitChatStatementMaterializationInput['sourceAuthorshipEvidence']
  readonly proposal: ExplicitChatStatementProposalInput
  /** Server-owned scope for the classified statement; standing owner rules live on the user scope. */
  readonly memoryScope?: 'thread' | 'user'
  /** Server runtime identity; tool payload schemas must not expose or populate this object. */
  readonly classifierRuntime: {
    readonly provider: string
    readonly model: string
    readonly promptVersion: string
  }
}

export class KnowledgeRememberError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code)
    this.name = 'KnowledgeRememberError'
  }
}

/**
 * Thin authenticated entrypoint for an explicit in-turn "remember" instruction.
 * Classification is model-owned; source, actor, subject and persistence authority remain server-owned.
 */
export class KnowledgeRememberService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async authorize(tenantId: string, userId: string) {
    const context = await new TenantAccessService({ db: this.db }).resolveTenantContextFresh({
      requestedTenantId: tenantId,
      userId,
    })
    if (
      context.tenantId !== tenantId ||
      !context.memberships.some(
        (membership) =>
          membership.tenant_id === tenantId && ['admin', 'user'].includes(membership.role)
      )
    ) {
      throw new KnowledgeRememberError('KNOWLEDGE_REMEMBER_WORKSPACE_ACCESS_DENIED', 403)
    }
  }

  async remember(input: Readonly<RememberExplicitKnowledgeInput>) {
    await timeStepAwait('knowledge.remember.writer_authority', () => this.authorize(input.tenantId, input.userId))
    const { GovernedChatAtomicUnitMaterializer } = await import(
      '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
    )
    const result = await new GovernedChatAtomicUnitMaterializer(this.db).materializeExplicitStatement({
      tenantId: input.tenantId,
      requestedByUserId: input.userId,
      threadId: input.threadId,
      turnId: input.turnId,
      runId: input.runId,
      userMessageId: input.sourceMessageId,
      currentUserMessageId: input.currentUserMessageId,
      sourceAuthorshipEvidence: input.sourceAuthorshipEvidence,
      proposal: input.proposal,
      classifier: input.classifierRuntime,
      deferMemoryJudgment: true,
      ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
    })
    if (result.status === 'stored' && result.unitId && result.correctionContext?.candidates.length) {
      return { status: 'correction_required' as const, activated: false,
        stored_unit_id: result.unitId,
        rememberReceipt: result.rememberReceipt,
        ...(result.operationId ? { operation_id: result.operationId } : {}),
        correction_candidates: result.correctionContext.candidates.map(candidate => ({
          unit_id: candidate.unitId, label_key: candidate.labelKey,
          current_sentence: candidate.currentSentence })),
        correction_candidates_coverage: { status: result.correctionContext.coverage,
          omitted_count: result.correctionContext.omittedCount,
          limitations: result.correctionContext.limitations },
        next_action: { tool: 'knowledge_correct' as const,
          required: ['unit_id', 'user_quote'] as const, server_resolves_current_fence: true,
          selection_rule: 'Use a listed unit_id only when the current user explicitly corrected that exact current sentence. If no single candidate matches, do not claim that the correction was saved.',
          success_rule: 'Claim the correction only after knowledge_correct returns status=ok.' } }
    }
    return { ...result, ...(result.status === 'stored' ? {
      activated: false,
      success_rule: 'This sentence is stored as history but is not active knowledge. Do not claim that it was remembered or activated.',
    } : {}), ...(['activated', 'confirmed'].includes(result.status)
      ? { remembered_sentence: result.statement ?? input.proposal.summary.trim() } : {}) }
  }

  /**
   * Delegates the canonical AU7 correction. The Kern executor must first verify that
   * `correctionText` is the exact current-user quote from the active turn; this internal service
   * intentionally does not create a second chat-source reader.
   */
  async correct(input: {
    readonly tenantId: string
    readonly userId: string
    readonly unitId: string
    readonly requestId: string
    readonly expectedHeadVersions?: Readonly<Record<string, number>>
    readonly expectedRevision?: number | null
    readonly correctionText: string
    readonly objectType?: string
    readonly objectId?: string
    /** An AI employee correcting on the owner's behalf names itself and its approval. */
    readonly agentOrigin?: { readonly agent_label: string; readonly approval_ref: string }
  }) {
    await this.authorize(input.tenantId, input.userId)
    const retraction = new KnowledgeRetractionService(this.db)
    if (input.expectedHeadVersions === undefined && input.expectedRevision === undefined) {
      return retraction.correctCurrent(input)
    }
    return retraction.correct({ ...input, expectedHeadVersions: input.expectedHeadVersions ?? {} })
  }
}
