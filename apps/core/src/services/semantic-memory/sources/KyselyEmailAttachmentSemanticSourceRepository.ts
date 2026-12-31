import { semanticSourceDataCode } from '../admission/SemanticSourceFailure'
import { EmailAttachmentSemanticSourceAdapterError } from './EmailAttachmentSemanticSourceContracts'
import type { Kysely } from 'kysely'

import type { Database } from '../../../config/database'
import { deriveSemanticSourceAdmissionPolicyIdentity } from '../admission/SemanticSourceAdmissionPolicyIdentity'
import type { SemanticSourceAdmissionDatabase } from '../admission/SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from '../admission/SemanticSourceAdmissionRuleService'
import type {
  EmailAttachmentIncludeRuleScope,
  EmailAttachmentPolicySnapshot,
  EmailAttachmentSemanticSourceRecord,
  EmailAttachmentRejectedSource,
  EmailAttachmentSemanticSourceRepositoryPort,
} from './EmailAttachmentSemanticSourceContracts'
import type { CanonicalEmailSemanticSource } from './EmailSemanticSourceRegistrationService'
import { emailAttachmentEnabledIncludePredicate } from './EmailSemanticSourcePolicyMatcher'
import { mapEmailAttachmentSemanticSourceRecord } from './KyselyEmailAttachmentRowMapper'
import {
  emailAttachmentSemanticSourceBaseQuery,
  readEmailAttachmentSemanticCandidatePage,
} from './KyselyEmailAttachmentSemanticSourceQuery'

const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** Canonical, content-free Kysely read owner for attachment source and prepared-text identity. */
export class KyselyEmailAttachmentSemanticSourceRepository implements EmailAttachmentSemanticSourceRepositoryPort {
  private readonly rules: SemanticSourceAdmissionRuleService

  constructor(private readonly db: Kysely<Database>) {
    this.rules = new SemanticSourceAdmissionRuleService(
      db as unknown as Kysely<SemanticSourceAdmissionDatabase>
    )
  }

  async listCurrentPolicySnapshots(input: {
    sourceFamily: 'email_attachment'
    currentOnly: true
    enabledOnly: true
    admissionAction: 'include'
    attachmentInclusion: 'not_disabled'
    tenantIds: readonly string[] | null
    limit: number
  }): Promise<readonly EmailAttachmentPolicySnapshot[]> {
    const tenantIds = await this.rules.listCurrentEnabledIncludeTenantIds({
      sourceFamily: input.sourceFamily,
      tenantIds: input.tenantIds,
      requireAttachments: true,
      limit: input.limit,
    })
    const snapshots = await Promise.all(tenantIds.map((tenantId) => this.readPolicy(tenantId)))
    return snapshots.filter((value): value is EmailAttachmentPolicySnapshot => value !== null)
  }

  async readCandidates(input: {
    tenantId: string
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
    policyRevision: string
    policyHash: string
    eligibleRules: readonly EmailAttachmentIncludeRuleScope[]
  }): Promise<readonly (EmailAttachmentSemanticSourceRecord | EmailAttachmentRejectedSource)[]> {
    const lowerBound =
      input.cursorAt !== null && input.cursorAt > input.scanFloorAt
        ? input.cursorAt
        : input.scanFloorAt
    const changeFloorAt = lowerBound.getTime() >= Date.now() - RECENT_WINDOW_MS ? lowerBound : null
    const rows = await readEmailAttachmentSemanticCandidatePage(this.db, input, changeFloorAt)
    return Promise.all(rows.map(async row => {
      try { return await mapEmailAttachmentSemanticSourceRecord(this.db, row) }
      catch (error) {
        const code = semanticSourceDataCode(error) ??
          (error instanceof EmailAttachmentSemanticSourceAdapterError ? error.code : null)
        if (!code) throw error
        return { tenantId: row.tenant_id, sourceObjectId: row.id,
          cursorAt: row.discovery_cursor_at, skipReason: code }
      }
    }))
  }

  /** Canonical DB cursor only, even when mapping this one row fails. */
  async readResolutionCursor(input: {tenantId:string;sourceObjectId:string}) {
    const row=await emailAttachmentSemanticSourceBaseQuery(this.db).where('attachment.tenant_id','=',input.tenantId)
      .where('attachment.id','=',input.sourceObjectId).executeTakeFirst()
    return row?.discovery_cursor_at ?? null
  }

  async readCurrent(input: { tenantId: string; sourceObjectId: string }) {
    const [policy, row] = await Promise.all([
      this.readPolicy(input.tenantId),
      emailAttachmentSemanticSourceBaseQuery(this.db)
        .where('attachment.tenant_id', '=', input.tenantId)
        .where('attachment.id', '=', input.sourceObjectId)
        .where(emailAttachmentEnabledIncludePredicate())
        .executeTakeFirst(),
    ])
    if (!policy || !row) return undefined
    const source = await mapEmailAttachmentSemanticSourceRecord(this.db, row)
    return source ? { source, policy } : undefined
  }

  async readRegistrationSource(input: {
    tenantId: string
    sourceObjectId: string
  }): Promise<
    Extract<CanonicalEmailSemanticSource, { sourceFamily: 'email_attachment' }> | undefined
  > {
    const row = await emailAttachmentSemanticSourceBaseQuery(this.db)
      .where('attachment.tenant_id', '=', input.tenantId)
      .where('attachment.id', '=', input.sourceObjectId)
      .where(emailAttachmentEnabledIncludePredicate())
      .executeTakeFirst()
    if (!row) return undefined
    const record = await mapEmailAttachmentSemanticSourceRecord(this.db, row)
    if (
      record.sourceAvailability.state !== 'complete' ||
      record.sourceHash === null ||
      record.providerAttachmentId === null
    ) {
      return undefined
    }
    return {
      tenantId: record.tenantId,
      sourceFamily: 'email_attachment',
      sourceObjectType: 'email_attachment',
      sourceObjectId: record.sourceObjectId,
      sourceKind: 'provider_synced',
      sourceProvider: record.sourceProvider,
      sourceExternalId: row.attachment_source_object_id,
      sourceAccountId: record.sourceAccountId,
      workspaceId: null,
      ownerUserId: row.attachment_user_id,
      creatorUserId: null,
      visibilityScope: 'tenant',
      noAiUsage: record.noAiUsage,
      deletedAt: record.deletedAt,
      observedAt: record.cursorAt,
      sourceHash: record.sourceHash,
      providerAttachmentId: record.providerAttachmentId,
      externalContainerIds: record.parentMessage.externalContainerIds,
      parentMessageObjectId: record.parentMessage.messageObjectId,
    }
  }

  private async readPolicy(tenantId: string): Promise<EmailAttachmentPolicySnapshot | null> {
    const currentRules = await this.rules.readCurrentForTenant({ tenantId })
    const rules = currentRules.filter((rule) => rule.selector.sourceFamily === 'email_attachment')
    if (
      !rules.some(
        (rule) =>
          rule.overrides.enabled &&
          rule.overrides.admissionAction === 'include' &&
          rule.overrides.includeAttachments !== false
      )
    ) {
      return null
    }
    const identity = deriveSemanticSourceAdmissionPolicyIdentity(rules)
    return {
      tenantId,
      policyRevision: identity.revision,
      policyHash: identity.hash,
      rules: rules.map((rule) => ({
        ruleId: rule.id,
        isCurrent: rule.isCurrent,
        sourceFamily: rule.selector.sourceFamily,
        enabled: rule.overrides.enabled,
        admissionAction: rule.overrides.admissionAction,
        sourceObjectRefId: rule.selector.sourceObjectRefId,
        sourceAccountId: rule.selector.sourceAccountId,
        externalContainerId: rule.selector.externalContainerId,
        partyRole: rule.selector.partyRole,
        partyMatchType: rule.selector.partyMatchType,
        partyMatchValueNorm: rule.selector.partyMatchValueNorm,
        direction: rule.selector.direction,
        historyStartAt: rule.overrides.historyStartAt,
        historyEndAt: rule.overrides.historyEndAt,
        includeAttachments: rule.overrides.includeAttachments,
        attachmentMimeAllowlist: rule.overrides.attachmentMimeAllowlist,
        maxAttachmentBytes: rule.overrides.maxAttachmentBytes,
      })),
    }
  }
}
