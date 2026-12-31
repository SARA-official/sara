/** Server-only AU7 policy; not a model contract or a second mutation path. */
export const OWN_STATEMENT_WITHDRAWAL_REVISION = 'wiki-item-actions-own-chat-statement-v1'
export const OWN_RUN_FACT_WITHDRAWAL_REVISION = 'wiki-item-actions-own-chat-and-run-fact-v1'
export const OWN_RUN_FACT_WITHDRAWAL_REVERT_REVISION = `${OWN_RUN_FACT_WITHDRAWAL_REVISION}-revert`
export const OWN_STATEMENT_WITHDRAWAL_FAMILIES = [
  'contact', 'initiative', 'company', 'user', 'tenant', 'chat_thread', 'email_thread',
] as const

/** A separate revision; withdrawal-only decisions retain their meaning. */
export const OWN_SOURCE_FACT_CORRECTION_REVISION = 'wiki-item-actions-owner-source-fact-correction-v1'
export const OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION = `${OWN_SOURCE_FACT_CORRECTION_REVISION}-revert`
export const OWNER_SOURCE_FACT_CORRECTION_SCOPE = {
  consumerId: 'object-wiki',
  objectFamily: 'user', profileId: 'object_wiki.v1', labelKey: 'chat.source_fact',
  sourceClass: 'current-policy-visible-lineage', capabilityId: 'semantics.wiki.edit', capabilityVersion: '1.0.0',
} as const

export const CHAT_AGREEMENT_CORRECTION_REVISION = 'chat-agreement-correction-v1'
export const CHAT_AGREEMENT_CORRECTION_REVERT_REVISION = `${CHAT_AGREEMENT_CORRECTION_REVISION}-revert`
