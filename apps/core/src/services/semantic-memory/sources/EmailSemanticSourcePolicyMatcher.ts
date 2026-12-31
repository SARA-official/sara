import { sql, type RawBuilder } from 'kysely'

import type { SemanticSourceAdmissionRule } from '../admission/SemanticSourceAdmissionContracts'
import { deriveSemanticSourceAdmissionPolicyIdentity } from '../admission/SemanticSourceAdmissionPolicyIdentity'
import type { AtomicUnitSourceAdmissionPolicySnapshot } from '../../atomic-units/AtomicUnitSourceDiscoveryAdapter'

export interface EmailSemanticPolicyCandidate {
  readonly sourceFamily: 'email_message' | 'email_thread' | 'email_attachment'
  readonly sourceObjectRefId: string | null
  readonly sourceAccountId: string
  readonly externalContainerIds: readonly string[]
  readonly direction: 'inbound' | 'outbound'
  readonly occurredAt: Date
  readonly parties: readonly {
    readonly role: 'sender' | 'recipient' | 'counterparty'
    readonly emailNorm: string
  }[]
  readonly attachment: { readonly mime: string; readonly byteSize: number } | null
}

export function deriveEmailAdmissionPolicySnapshot(
  rules: readonly SemanticSourceAdmissionRule[],
  sourceFamily: EmailSemanticPolicyCandidate['sourceFamily'],
  options: { requireAttachments?: boolean } = {}
): AtomicUnitSourceAdmissionPolicySnapshot | null {
  const familyRules = rules.filter((rule) => rule.selector.sourceFamily === sourceFamily)
  const included = familyRules.filter(
    (rule) =>
      rule.isCurrent &&
      rule.overrides.enabled &&
      rule.overrides.admissionAction === 'include' &&
      (options.requireAttachments !== true || rule.overrides.includeAttachments !== false)
  )
  if (included.length === 0) return null
  const identity = deriveSemanticSourceAdmissionPolicyIdentity(familyRules)
  const starts = included.flatMap((rule) =>
    rule.overrides.historyStartAt === null ? [] : [new Date(rule.overrides.historyStartAt)]
  )
  const ends = included.flatMap((rule) =>
    rule.overrides.historyEndAt === null ? [] : [new Date(rule.overrides.historyEndAt)]
  )
  return {
    revision: identity.revision,
    hash: identity.hash,
    historyStartAt:
      starts.length === 0
        ? null
        : new Date(Math.min(...starts.map((instant) => instant.getTime()))),
    historyEndAt:
      ends.length === 0 ? null : new Date(Math.max(...ends.map((instant) => instant.getTime()))),
    unboundedHistory: included.some((rule) => rule.overrides.historyStartAt === null),
  }
}

/** Exact defensive mirror of the SQL discovery predicate for one enabled include rule. */
export function matchesEmailSemanticIncludeRule(
  rule: SemanticSourceAdmissionRule,
  candidate: EmailSemanticPolicyCandidate
): boolean {
  const selector = rule.selector
  const overrides = rule.overrides
  if (
    !rule.isCurrent ||
    !overrides.enabled ||
    overrides.admissionAction !== 'include' ||
    selector.sourceFamily !== candidate.sourceFamily ||
    (selector.sourceAccountId !== null && selector.sourceAccountId !== candidate.sourceAccountId) ||
    (selector.sourceObjectRefId !== null &&
      selector.sourceObjectRefId !== candidate.sourceObjectRefId) ||
    (selector.externalContainerId !== null &&
      !candidate.externalContainerIds.includes(selector.externalContainerId)) ||
    (selector.direction !== 'any' && selector.direction !== candidate.direction) ||
    (overrides.historyStartAt !== null &&
      candidate.occurredAt < new Date(overrides.historyStartAt)) ||
    (overrides.historyEndAt !== null && candidate.occurredAt > new Date(overrides.historyEndAt)) ||
    !matchesParty(rule, candidate.parties)
  ) {
    return false
  }
  if (candidate.sourceFamily !== 'email_attachment') return true
  if (!candidate.attachment || overrides.includeAttachments === false) return false
  if (
    overrides.attachmentMimeAllowlist !== null &&
    !overrides.attachmentMimeAllowlist.includes(candidate.attachment.mime)
  ) {
    return false
  }
  return (
    overrides.maxAttachmentBytes === null ||
    candidate.attachment.byteSize <= overrides.maxAttachmentBytes
  )
}

/** Exact current enabled-include predicate for canonical message aliases used by the repository. */
export function emailMessageEnabledIncludePredicate(): RawBuilder<boolean> {
  return sql<boolean>`COALESCE((
    SELECT rule.admission_action = 'include'
    FROM public.semantic_source_admission_rule AS rule
    WHERE rule.tenant_id = message.tenant_id
      AND rule.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
      AND rule.owner_user_id IS NULL
      AND rule.is_current = TRUE
      AND rule.enabled = TRUE
      AND rule.source_family = 'email_message'
      AND (rule.source_account_id IS NULL OR rule.source_account_id = message.source_account_id)
      AND (rule.source_object_ref_id IS NULL OR rule.source_object_ref_id = object.id)
      AND (
        rule.external_container_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.email_message_container AS policy_link
          INNER JOIN public.external_container AS policy_container
            ON policy_container.id = policy_link.external_container_id
          WHERE policy_link.email_message_id = message.id
            AND policy_container.tenant_id = message.tenant_id
            AND policy_container.source_account_id = message.source_account_id
            AND policy_container.product = 'mail'
            AND policy_container.deleted_at IS NULL
            AND policy_container.id = rule.external_container_id
        )
      )
      AND (rule.direction = 'any' OR rule.direction = message.direction)
      AND (
        rule.history_start_at IS NULL
        OR COALESCE(message.sent_at, message.received_at, message.ingested_at) >= rule.history_start_at
      )
      AND (
        rule.history_end_at IS NULL
        OR COALESCE(message.sent_at, message.received_at, message.ingested_at) <= rule.history_end_at
      )
      AND ${messagePartyPredicate()}
    ORDER BY ${ruleSpecificity()} DESC, rule.priority DESC,
      CASE WHEN rule.admission_action = 'exclude' THEN 0 ELSE 1 END ASC,
      rule.revision DESC, rule.id ASC
    LIMIT 1
  ), FALSE)`
}

export function emailThreadEnabledIncludePredicate(): RawBuilder<boolean> {
  return sql<boolean>`COALESCE((
    SELECT rule.admission_action = 'include'
    FROM public.semantic_source_admission_rule AS rule
    WHERE rule.tenant_id = thread.tenant_id
      AND rule.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
      AND rule.owner_user_id IS NULL
      AND rule.is_current = TRUE
      AND rule.enabled = TRUE
      AND rule.source_family = 'email_thread'
      AND (rule.source_account_id IS NULL OR rule.source_account_id = thread.source_account_id)
      AND (rule.source_object_ref_id IS NULL OR rule.source_object_ref_id = object.id)
      AND (
        rule.external_container_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.email_message AS policy_message
          INNER JOIN public.email_message_container AS policy_link
            ON policy_link.email_message_id = policy_message.id
          INNER JOIN public.external_container AS policy_container
            ON policy_container.id = policy_link.external_container_id
          WHERE policy_message.tenant_id = thread.tenant_id
            AND policy_message.thread_id = thread.id
            AND policy_message.source_account_id = thread.source_account_id
            AND policy_container.tenant_id = thread.tenant_id
            AND policy_container.source_account_id = thread.source_account_id
            AND policy_container.product = 'mail'
            AND policy_container.deleted_at IS NULL
            AND policy_container.id = rule.external_container_id
        )
      )
      AND (rule.direction = 'any' OR rule.direction = thread.last_direction)
      AND (rule.history_start_at IS NULL OR thread.last_message_at >= rule.history_start_at)
      AND (rule.history_end_at IS NULL OR thread.last_message_at <= rule.history_end_at)
      AND ${threadPartyPredicate()}
    ORDER BY ${ruleSpecificity()} DESC, rule.priority DESC,
      CASE WHEN rule.admission_action = 'exclude' THEN 0 ELSE 1 END ASC,
      rule.revision DESC, rule.id ASC
    LIMIT 1
  ), FALSE)`
}

export function emailAttachmentEnabledIncludePredicate(): RawBuilder<boolean> {
  return sql<boolean>`COALESCE((
    SELECT (
      rule.admission_action = 'include'
      AND rule.include_attachments IS DISTINCT FROM FALSE
      AND (
        rule.attachment_mime_allowlist IS NULL
        OR LOWER(attachment.mime_type) = ANY(rule.attachment_mime_allowlist)
      )
      AND (rule.max_attachment_bytes IS NULL OR attachment.size_bytes <= rule.max_attachment_bytes)
    )
    FROM public.semantic_source_admission_rule AS rule
    WHERE rule.tenant_id = attachment.tenant_id
      AND rule.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
      AND rule.owner_user_id IS NULL
      AND rule.is_current = TRUE
      AND rule.enabled = TRUE
      AND rule.source_family = 'email_attachment'
      AND (rule.source_account_id IS NULL OR rule.source_account_id = attachment.source_account_id)
      AND (
        rule.source_object_ref_id IS NULL
        OR rule.source_object_ref_id = attachment_object.id
      )
      AND (
        rule.external_container_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.email_message_container AS policy_link
          INNER JOIN public.external_container AS policy_container
            ON policy_container.id = policy_link.external_container_id
          WHERE policy_link.email_message_id = message.id
            AND policy_container.tenant_id = message.tenant_id
            AND policy_container.source_account_id = message.source_account_id
            AND policy_container.product = 'mail'
            AND policy_container.deleted_at IS NULL
            AND policy_container.id = rule.external_container_id
        )
      )
      AND (rule.direction = 'any' OR rule.direction = message.direction)
      AND (
        rule.history_start_at IS NULL
        OR COALESCE(message.sent_at, message.received_at, message.ingested_at) >= rule.history_start_at
      )
      AND (
        rule.history_end_at IS NULL
        OR COALESCE(message.sent_at, message.received_at, message.ingested_at) <= rule.history_end_at
      )
      AND ${messagePartyPredicate()}
    ORDER BY ${ruleSpecificity()} DESC, rule.priority DESC,
      CASE WHEN rule.admission_action = 'exclude' THEN 0 ELSE 1 END ASC,
      rule.revision DESC, rule.id ASC
    LIMIT 1
  ), FALSE)`
}

function matchesParty(
  rule: SemanticSourceAdmissionRule,
  parties: EmailSemanticPolicyCandidate['parties']
): boolean {
  if (rule.selector.partyRole === 'any') return true
  return parties.some((party) => {
    if (party.role !== rule.selector.partyRole) return false
    if (rule.selector.partyMatchType === 'exact_email') {
      return party.emailNorm === rule.selector.partyMatchValueNorm
    }
    return (
      rule.selector.partyMatchType === 'domain' &&
      party.emailNorm.slice(party.emailNorm.lastIndexOf('@') + 1) ===
        rule.selector.partyMatchValueNorm
    )
  })
}

function messagePartyPredicate(): RawBuilder<boolean> {
  return sql<boolean>`(
    rule.party_role = 'any'
    OR (
      rule.party_role = 'sender'
      AND ${emailMatches(sql`message.from_email_norm`)}
    )
    OR (
      rule.party_role = 'recipient'
      AND ${recipientMatches()}
    )
    OR (
      rule.party_role = 'counterparty'
      AND (
        (
          ${emailMatches(sql`message.from_email_norm`)}
          AND ${emailIsNotMailboxOwned(
            sql`message.from_email_norm`,
            sql`message.tenant_id`,
            sql`message.source_account_id`
          )}
        )
        OR ${recipientMatches(true)}
      )
    )
  )`
}

function threadPartyPredicate(): RawBuilder<boolean> {
  return sql<boolean>`(
    rule.party_role = 'any'
    OR (
      rule.party_role = 'sender'
      AND ${emailMatches(sql`thread.last_sender`)}
    )
    OR (
      rule.party_role = 'counterparty'
      AND ${emailMatches(sql`thread.last_sender`)}
      AND ${emailIsNotMailboxOwned(
        sql`thread.last_sender`,
        sql`thread.tenant_id`,
        sql`thread.source_account_id`
      )}
    )
    OR EXISTS (
      SELECT 1 FROM public.thread_participant AS policy_party
      WHERE policy_party.thread_id = thread.id
        AND (
          (rule.party_role = 'sender' AND policy_party.role = 'sender')
          OR (rule.party_role = 'recipient' AND policy_party.role <> 'sender')
          OR (
            rule.party_role = 'counterparty'
            AND ${emailIsNotMailboxOwned(
              sql`policy_party.email_norm`,
              sql`thread.tenant_id`,
              sql`thread.source_account_id`
            )}
          )
        )
        AND ${emailMatches(sql`policy_party.email_norm`)}
    )
  )`
}

function recipientMatches(excludeMailboxOwned = false): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(
      COALESCE(to_jsonb(message.to_emails_norm), '[]'::jsonb)
      || COALESCE(to_jsonb(message.cc_emails_norm), '[]'::jsonb)
      || COALESCE(to_jsonb(message.bcc_emails_norm), '[]'::jsonb)
    ) AS policy_recipient(email_norm)
    WHERE ${emailMatches(sql`policy_recipient.email_norm`)}
      ${
        excludeMailboxOwned
          ? sql`AND ${emailIsNotMailboxOwned(
              sql`policy_recipient.email_norm`,
              sql`message.tenant_id`,
              sql`message.source_account_id`
            )}`
          : sql``
      }
  )`
}

function emailIsNotMailboxOwned(
  email: RawBuilder<unknown>,
  tenantId: RawBuilder<unknown>,
  sourceAccountId: RawBuilder<unknown>
): RawBuilder<boolean> {
  return sql<boolean>`NOT EXISTS (
    SELECT 1
    FROM public.integration_account AS policy_account
    WHERE policy_account.id = ${sourceAccountId}
      AND policy_account.tenant_id = ${tenantId}
      AND LOWER(policy_account.account_email) = ${email}
    UNION ALL
    SELECT 1
    FROM public.mailbox_identity_profile AS policy_identity
    WHERE policy_identity.tenant_id = ${tenantId}
      AND policy_identity.source_account_id = ${sourceAccountId}
      AND policy_identity.is_owned_reply_identity = TRUE
      AND policy_identity.identity_email_norm = ${email}
  )`
}

function ruleSpecificity(): RawBuilder<number> {
  return sql<number>`CASE
    WHEN rule.source_object_ref_id IS NOT NULL
      AND rule.source_account_id IS NOT NULL
      AND rule.external_container_id IS NOT NULL
      AND rule.party_match_type = 'exact_email' THEN 14
    WHEN rule.source_account_id IS NOT NULL
      AND rule.external_container_id IS NOT NULL
      AND rule.party_match_type = 'exact_email' THEN 13
    WHEN rule.source_account_id IS NOT NULL
      AND rule.external_container_id IS NOT NULL
      AND rule.party_match_type = 'domain' THEN 12
    WHEN rule.source_account_id IS NOT NULL AND rule.party_match_type = 'exact_email' THEN 11
    WHEN rule.source_account_id IS NOT NULL AND rule.party_match_type = 'domain' THEN 10
    WHEN rule.external_container_id IS NOT NULL AND rule.party_match_type = 'exact_email' THEN 9
    WHEN rule.external_container_id IS NOT NULL AND rule.party_match_type = 'domain' THEN 8
    WHEN rule.party_match_type = 'exact_email' THEN 7
    WHEN rule.party_match_type = 'domain' THEN 6
    WHEN rule.source_account_id IS NOT NULL AND rule.external_container_id IS NOT NULL THEN 5
    WHEN rule.external_container_id IS NOT NULL THEN 4
    WHEN rule.source_account_id IS NOT NULL THEN 3
    ELSE 2
  END`
}

function emailMatches(email: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`(
    (rule.party_match_type = 'exact_email' AND ${email} = rule.party_match_value_norm)
    OR (
      rule.party_match_type = 'domain'
      AND split_part(${email}, '@', 2) = rule.party_match_value_norm
    )
  )`
}
