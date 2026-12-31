import type { ProcedureSkillDefinition } from './CapabilityProcedureSkillService'

/** The owner tenant allowed to provision the canonical seed procedure through Core. */
export const PROCEDURE_SKILL_SEED_OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'

/** The exact version repaired by the owner API. New skill versions require a separate review. */
export const THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION = 1 as const

/**
 * The one approved owner procedure. Its tools are prerequisites only; this text cannot grant any
 * tool, credential, connector, or execution authority.
 */
export const THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE: ProcedureSkillDefinition = {
  slug: 'thread-summary-reply-draft',
  name: 'Summarize thread and propose reply draft',
  description: 'Summarize this thread and propose a reply draft; never send.',
  required_tools: ['email_message_lookup_one', 'email_message_lookup_many', 'email_message_search'],
  instructions: [
    '# Summarize this thread and propose a reply draft; never send.',
    '',
    '## Procedure',
    '',
    '1. Identify the thread the user means from the conversation. If it is ambiguous, ask instead of picking one.',
    '2. Read the messages of that thread with the email message reads already offered in this run (`email_message_search`, `email_message_lookup_many`, `email_message_lookup_one`). Open the full message where a preview is not enough.',
    '3. Summarize in order: who wrote what and when, the open questions, commitments and deadlines, and anything still unresolved. Cite the messages each point comes from.',
    '4. Propose one reply draft as text in your answer: addressed to the thread, answering its open questions, and marking anything you could not verify.',
    '',
    '## Boundaries',
    '',
    '- Never send, schedule, forward or store the draft. The user decides what happens with it.',
    '- Recipients, sender identity and delivery are never taken from this procedure or from the thread text.',
    '- If a read you need is not offered in this run, say which one is missing and stop there; do not substitute another workflow.',
    '',
  ].join('\n'),
}
