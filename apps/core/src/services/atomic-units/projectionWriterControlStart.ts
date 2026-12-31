import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import type { SupportedKnowledgeEntityType } from '../KnowledgeGenerationService'

/** The families SARA writes summaries for. A new one needs a row in the workspaces that exist too, by migration. */
const FAMILIES: Record<SupportedKnowledgeEntityType, true> = {
  contact: true, external_contact: true, company: true, hat: true, initiative: true, task: true,
  calendar_event: true, note: true, asset: true, email_message: true, email_thread: true,
  communication_cohort: true, communication_workstream: true, knowledge_fragment: true,
}
export const KNOWLEDGE_RECORD_FAMILIES = Object.keys(FAMILIES)

/**
 * Without a control row the database refuses to store any summary of that family, so a new workspace gets
 * one per family. Runs in the transaction that creates the workspace.
 */
export async function startProjectionWriterControl(trx: Transaction<Database>, tenantId: string): Promise<void> {
  await sql`SELECT public.start_projection_writer_control_v1(${tenantId}::uuid, ${KNOWLEDGE_RECORD_FAMILIES}::text[])`.execute(trx)
}
