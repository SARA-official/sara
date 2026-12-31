import type {
  SemanticSourceAdmissionRule,
  SemanticSourceFamily,
} from './SemanticSourceAdmissionContracts'
import type { SemanticSourceAdmissionDecision } from './SemanticSourceAdmissionEvaluator'

export interface SemanticSourceAdmissionObjectSnapshot {
  readonly objectRefId: string
  readonly objectType: string
  readonly objectId: string
  readonly sourceVersion: string
  readonly sourceHash: string
  readonly visibilityScope: string
  readonly deleted: boolean
  readonly noAiUsage: boolean
  readonly ownerUserId?: string | null
  readonly aiContextEnabled?: boolean | null
  readonly workCaptureOwnerId?: string | null
  readonly sourceProvider?: string | null
  readonly sourceAccountId?: string | null
}

export interface SemanticSourceAdmissionChatSnapshot {
  readonly role: 'user' | 'assistant' | 'system'
  readonly aiContextEnabled: boolean
  readonly occurredAt: Date
  readonly ownerUserId?: string
  readonly deleted?: boolean
}

export type SemanticSourceAdmissionEmailFamily = Exclude<SemanticSourceFamily, 'chat'>

export interface SemanticSourceAdmissionEmailSnapshot {
  readonly tenantId: string
  readonly sourceFamily: SemanticSourceAdmissionEmailFamily
  readonly sourceObjectRefId: string
  readonly sourceAccountId: string
  readonly externalContainerIds: readonly string[]
  readonly direction: 'inbound' | 'outbound' | null
  readonly occurredAt: Date | null
  readonly senderEmailNorms: readonly string[]
  readonly recipientEmailNorms: readonly string[]
  readonly mailboxOwnedEmailNorms: readonly string[]
  readonly sourceDeleted: boolean
  readonly sourceNoAiUsage: boolean
  /** Existing native row rejected by the canonical correspondence predicate. */
  readonly contentUnavailable?: boolean
  /** Existing native row omitted by the strict, live correspondence predicate. */
  readonly excludedFromLiveCorrespondence?: boolean
  readonly accountStatus: 'active' | 'revoked' | 'error' | 'paused'
  /** Whose mailbox it is, and whether the account was deleted or its mail removed from SARA. */
  readonly accountOwnerUserId?: string | null
  readonly accountGone?: boolean
  readonly attachment: {
    readonly parentMessageId: string
    readonly parentMessageObjectRefId: string | null
    readonly mimeType: string | null
    readonly sizeBytes: number | null
  } | null
}

export interface SemanticSourceAdmissionReadRepository {
  readObject(input: {
    tenantId: string
    objectRefId: string
  }): Promise<SemanticSourceAdmissionObjectSnapshot | undefined>
  readChatSource(input: {
    tenantId: string
    messageId: string
  }): Promise<SemanticSourceAdmissionChatSnapshot | undefined>
  admitsProactiveWakeQuotes?(input: {
    tenantId: string
    userId: string
    messageId: string
    quotes: readonly string[]
  }): Promise<boolean>
  readChatProgramLineage?(input: { tenantId: string; userId: string; runId: string; lineage: unknown }): Promise<boolean>
  readChatThreadOwner?(input: {
    tenantId: string
    threadId: string
  }): Promise<string | undefined>
  readEmailSource(input: {
    tenantId: string
    objectRefId: string
    objectId: string
    sourceFamily: SemanticSourceAdmissionEmailFamily
  }): Promise<SemanticSourceAdmissionEmailSnapshot | undefined>
  /** Only a genuinely missing native row in the actor's own active, retained mailbox qualifies. */
  allowsMissingEmailSource?(input: {
    tenantId: string
    userId: string
    objectRefId: string
    sourceFamily: 'email_message' | 'email_thread'
  }): Promise<boolean>
  /** Re-read exact owner form bytes and authenticated ownership; absent means deny. */
  readOwnerFormSource?(input: { tenantId: string; objectRefId: string }): Promise<{
    sourceVersion: string; sourceHash: string
  } | undefined>
  readCurrentRules(input: { tenantId: string }): Promise<readonly SemanticSourceAdmissionRule[]>
}

export type SemanticSourceReadState = 'available' | 'no_longer_available' | 'blocked'

export interface SemanticSourceAdmissionReadOptions {
  /**
   * For showing finished knowledge to a person, nothing else. The start and end date of an
   * including rule say which sources are processed, not how long their knowledge may be read.
   * Everything that processes sources leaves this out and keeps the dates. All other checks and the
   * policy identity are the same either way.
   */
  readonly ignoreHistoryWindow?: boolean
}

export interface SemanticSourceAdmissionReadInput {
  readonly wakeSource?: Pick<SemanticSourceAdmissionObjectSnapshot, 'sourceVersion' | 'sourceHash'>
  readonly tenantId: string
  readonly objectRefId: string
  readonly userId?: string | null
  readonly policySnapshot?: Readonly<Record<string, unknown>>
}

export interface SemanticSourceAdmissionReadResult {
  readonly admitted: boolean
  readonly sourceState: SemanticSourceReadState
  readonly origin: { readonly occurredAt: Date | null; readonly sender: string | null } | null
  readonly chatOwnerUserId?: string | null
  readonly nativeSourceMissing?: boolean
  readonly applicable: boolean
  readonly reason:
    | 'object_policy_only'
    | 'legacy_chat_policy'
    | 'owner_form_policy'
    | 'effective_rule'
    | 'hard_block'
    | 'adapter_inactive'
  readonly object: SemanticSourceAdmissionObjectSnapshot
  readonly sourceFamily: SemanticSourceFamily | null
  readonly policyRevision: string
  readonly policyHash: string
  readonly decision: SemanticSourceAdmissionDecision | null
}
