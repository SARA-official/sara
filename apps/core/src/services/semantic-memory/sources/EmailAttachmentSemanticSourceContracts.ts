import type { AtomicUnitSourceDiscoveryCandidate } from '../../atomic-units/AtomicUnitSourceDiscoveryAdapter'
import type { EmailProcessingOutcome } from './EmailSemanticSourceContracts'
import type {
  EmailSemanticSourceAdmissionTriggerInput,
  EmailSemanticSourceAdmissionTriggerResult,
} from './EmailSemanticSourceAdmissionTrigger'

export interface EmailAttachmentDiscoveryScope {
  readonly tenantIds?: readonly string[] | null
  readonly sourceAccountIds?: readonly string[]
  readonly externalContainerIds?: readonly string[]
  readonly sourceObjectRefIds?: readonly string[]
}

export interface EmailAttachmentIncludeRuleScope {
  readonly ruleId: string
  readonly isCurrent: boolean
  readonly sourceFamily: string
  readonly enabled: boolean
  readonly admissionAction: 'include' | 'exclude'
  readonly sourceObjectRefId: string | null
  readonly sourceAccountId: string | null
  readonly externalContainerId: string | null
  readonly partyRole: 'any' | 'sender' | 'recipient' | 'counterparty'
  readonly partyMatchType: 'exact_email' | 'domain' | null
  readonly partyMatchValueNorm: string | null
  readonly direction: 'any' | 'inbound' | 'outbound'
  readonly historyStartAt: string | null
  readonly historyEndAt: string | null
  readonly includeAttachments: boolean | null
  readonly attachmentMimeAllowlist: readonly string[] | null
  readonly maxAttachmentBytes: number | null
}

export interface EmailAttachmentPolicySnapshot {
  readonly tenantId: string
  readonly policyRevision: string
  readonly policyHash: string
  readonly rules: readonly EmailAttachmentIncludeRuleScope[]
}

export interface EmailAttachmentParentMessageIdentity {
  readonly tenantId: string
  readonly messageObjectId: string
  readonly messageObjectRefId: string | null
  readonly sourceAccountId: string
  readonly externalContainerIds: readonly string[]
  readonly direction: 'inbound' | 'outbound'
  readonly occurredAt: Date
  readonly parties: readonly {
    readonly role: 'sender' | 'recipient' | 'counterparty'
    readonly emailNorm: string
  }[]
  readonly noAiUsage: boolean
  readonly deletedAt: Date | null
}

export interface EmailAttachmentObjectRefState {
  readonly id: string
  readonly tenantId: string
  readonly objectType: 'email_attachment'
  readonly objectId: string
  readonly sourceHash: string
  readonly sourceVersion: number
  readonly noAiUsage: boolean
  readonly deletedAt: Date | null
}

export type EmailAttachmentAssetChain =
  | {
      readonly state: 'available'
      readonly tenantId: string
      readonly assetId: string
      readonly assetVersionId: string
      readonly assetVersionNumber: number
      readonly assetVersionChecksum: string | null
      readonly assetVersionTextHash: string | null
      readonly extractedTextSource: 'native' | 'ocr' | null
    }
  | {
      readonly state: 'unavailable'
      readonly reason: 'asset_link_missing' | 'asset_version_missing' | 'extracted_text_unavailable'
    }

export type EmailAttachmentSourceAvailability =
  | { readonly state: 'complete' }
  | {
      readonly state: 'incomplete'
      readonly reason:
        | 'provider_source_missing'
        | 'parent_message_ref_missing'
        | 'asset_link_missing'
        | 'asset_version_missing'
        | 'extracted_text_unavailable'
        | 'evidence_segments_missing'
        | 'evidence_segment_limit_exceeded'
    }

export type EmailAttachmentEvidenceLocator =
  | {
      readonly kind: 'text_segment'
      readonly tenantId: string
      readonly assetVersionId: string
      readonly segmentObjectId: string
      readonly segmentIndex: number
      readonly charStart: number
      readonly charEnd: number
      readonly textHash: string
    }
  | {
      readonly kind: 'page'
      readonly tenantId: string
      readonly assetVersionId: string
      readonly pageObjectId: string
      readonly pageNumber: number
      readonly textHash: string
      readonly region?: {
        readonly x: number
        readonly y: number
        readonly width: number
        readonly height: number
      }
    }
  | {
      readonly kind: 'table'
      readonly tenantId: string
      readonly assetVersionId: string
      readonly tableObjectId: string
      readonly rowKey: string
      readonly columnKey: string
      readonly textHash: string
    }

export interface EmailAttachmentSemanticSourceRecord {
  readonly tenantId: string
  readonly sourceObjectId: string
  readonly sourceProvider: string
  readonly providerAttachmentId: string | null
  readonly attachmentChecksum: string | null
  readonly attachmentVersion: number | null
  readonly sourceAccountId: string
  readonly workspaceKey: string
  readonly scopeKind: 'tenant' | 'workspace' | 'user' | 'user_workspace'
  readonly ownerUserId: string | null
  readonly mime: string
  readonly byteSize: number
  readonly cursorAt: Date
  readonly sourceHash: string | null
  readonly noAiUsage: boolean
  readonly deletedAt: Date | null
  readonly processingOutcome: EmailProcessingOutcome
  readonly objectRef: EmailAttachmentObjectRefState | null
  readonly parentMessage: EmailAttachmentParentMessageIdentity
  readonly assetChain: EmailAttachmentAssetChain
  readonly layoutTableState: 'complete' | 'partial' | 'unavailable'
  readonly evidenceLocators: readonly EmailAttachmentEvidenceLocator[]
  readonly sourceAvailability: EmailAttachmentSourceAvailability
}

export interface EmailAttachmentSemanticSourceRepositoryPort {
  /** Reads policy metadata only; it must not read attachment content or candidates. */
  listCurrentPolicySnapshots(input: {
    readonly sourceFamily: 'email_attachment'
    readonly currentOnly: true
    readonly enabledOnly: true
    readonly admissionAction: 'include'
    readonly attachmentInclusion: 'not_disabled'
    readonly tenantIds: readonly string[] | null
    readonly limit: number
  }): Promise<readonly EmailAttachmentPolicySnapshot[]>

  /** Runs only after the adapter has established an eligible current include-rule intersection. */
  readCandidates(input: {
    readonly tenantId: string
    readonly scanFloorAt: Date
    readonly cursorAt: Date | null
    readonly cursorSourceId: string | null
    readonly limit: number
    readonly policyRevision: string
    readonly policyHash: string
    readonly eligibleRules: readonly EmailAttachmentIncludeRuleScope[]
  }): Promise<readonly (EmailAttachmentSemanticSourceRecord | EmailAttachmentRejectedSource)[]>

  /** Re-reads the complete current source/policy fence around readiness resolution. */
  readCurrent(input: { readonly tenantId: string; readonly sourceObjectId: string }): Promise<
    | {
        readonly source: EmailAttachmentSemanticSourceRecord
        readonly policy: EmailAttachmentPolicySnapshot
      }
    | undefined
  >
}

export interface EmailAttachmentPreparedAssetReadinessIdentity {
  readonly tenantId: string
  readonly assetId: string
  readonly assetVersionId: string
  readonly assetVersionNumber: number
  readonly requirement: string
  readonly sourceFingerprint: string
}

export interface EmailAttachmentPreparedAssetReadiness {
  readonly identity: EmailAttachmentPreparedAssetReadinessIdentity
  readonly state:
    | 'ready_reusable'
    | 'missing'
    | 'stale'
    | 'in_progress'
    | 'blocked_unsupported'
    | 'failed_retryable'
  readonly artifactRefs: readonly string[]
  readonly artifactFingerprint: string | null
  readonly observedSourceFingerprint: string | null
  readonly reason: string
}

export interface EmailAttachmentPreparedAssetReadinessPort {
  resolve(input: {
    readonly tenantId: string
    readonly assetId: string
    readonly assetVersionId: string
    readonly requirement: 'segments'
    readonly sourceFingerprint: string
  }): Promise<EmailAttachmentPreparedAssetReadiness>
}

export type EmailAttachmentPreparationState =
  | 'ready_reusable'
  | 'missing'
  | 'in_progress'
  | 'stale'
  | 'failed_retryable'
  | 'blocked_unsupported'
  | 'unavailable'
  | 'partial_layout_table'

export interface EmailAttachmentPreparationSnapshot {
  readonly state: EmailAttachmentPreparationState
  readonly reason: string
  readonly reusedTextSource: 'native' | 'ocr' | null
  readonly artifactRefs: readonly string[]
  readonly artifactFingerprint: string | null
  readonly layoutTableState: EmailAttachmentSemanticSourceRecord['layoutTableState']
  readonly evidenceLocators: readonly EmailAttachmentEvidenceLocator[]
}

export interface EmailAttachmentSemanticSourceTriggerInput extends EmailSemanticSourceAdmissionTriggerInput {
  readonly sourceFamily: 'email_attachment'
  readonly preparation: EmailAttachmentPreparationSnapshot
}

export interface EmailAttachmentSemanticSourceTriggerPort {
  dispatch(
    input: EmailAttachmentSemanticSourceTriggerInput
  ): Promise<EmailSemanticSourceAdmissionTriggerResult>
}

export interface EmailAttachmentRejectedSource {
  readonly tenantId: string
  readonly sourceObjectId: string
  readonly cursorAt: Date
  readonly skipReason: string
}
export type EmailAttachmentDiscoveryCandidate = AtomicUnitSourceDiscoveryCandidate & {
  readonly policy: EmailAttachmentPolicySnapshot
} & ({ readonly source: EmailAttachmentSemanticSourceRecord } | { readonly skipReason: string })

export type EmailAttachmentSemanticSourceAdapterErrorCode =
  | 'EMAIL_ATTACHMENT_POLICY_INVALID'
  | 'EMAIL_ATTACHMENT_SOURCE_INVALID'
  | 'EMAIL_ATTACHMENT_SOURCE_HASH_MISMATCH'
  | 'EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH'
  | 'EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID'
  | 'EMAIL_ATTACHMENT_READINESS_IDENTITY_MISMATCH'

export class EmailAttachmentSemanticSourceAdapterError extends Error {
  constructor(readonly code: EmailAttachmentSemanticSourceAdapterErrorCode) {
    super(code)
    this.name = 'EmailAttachmentSemanticSourceAdapterError'
  }
}
