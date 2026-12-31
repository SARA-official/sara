/**
 * Job Type Processors
 *
 * These legacy processors are kept for import compatibility. They must not
 * report fake success for unimplemented queue paths.
 */

import { Job } from 'bullmq'
import type { IngestJobData, WriterJobData, LearnerJobData } from '../queues'

type DisabledResult = {
  success: false
  disabled: true
  error: string
}

function disabledLegacyJob(job: Job, message: string): DisabledResult {
  job.updateProgress(100)
  job.log(message)

  return {
    success: false,
    disabled: true,
    error: message,
  }
}

/**
 * Email Sync Job Processor
 * Processes incoming email webhooks and normalizes them
 */
export async function processEmailSyncJob(job: Job<IngestJobData>): Promise<{
  success: boolean
  interaction_id?: string
  disabled?: boolean
  error?: string
}> {
  return disabledLegacyJob(
    job,
    'email sync normalization is not implemented in this legacy queue path'
  )
}

/**
 * WhatsApp Sync Job Processor
 * Processes incoming WhatsApp messages
 */
export async function processWhatsAppSyncJob(job: Job<IngestJobData>): Promise<{
  success: boolean
  interaction_id?: string
  disabled?: boolean
  error?: string
}> {
  return disabledLegacyJob(
    job,
    'WhatsApp message normalization is not implemented in this legacy queue path'
  )
}

/**
 * LinkedIn Sync Job Processor
 * Processes incoming LinkedIn messages
 */
export async function processLinkedInSyncJob(job: Job<IngestJobData>): Promise<{
  success: boolean
  interaction_id?: string
  disabled?: boolean
  error?: string
}> {
  return disabledLegacyJob(
    job,
    'LinkedIn message normalization is not implemented in this legacy queue path'
  )
}

/**
 * Calendar Sync Job Processor
 * Processes calendar events
 */
export async function processCalendarSyncJob(job: Job<IngestJobData>): Promise<{
  success: boolean
  event_id?: string
  disabled?: boolean
  error?: string
}> {
  return disabledLegacyJob(
    job,
    'calendar event normalization is not implemented in this legacy queue path'
  )
}

/**
 * Proposal Generation Job Processor
 * Runs Writer Agent to generate AI proposals
 */
export async function processProposalGenJob(job: Job<WriterJobData>): Promise<{
  success: boolean
  proposal_id: string
  tokens_used?: number
  disabled?: boolean
  error?: string
}> {
  const proposalId = job.data.proposal_id
  return {
    ...disabledLegacyJob(job, 'proposal generation is not implemented in this legacy queue path'),
    proposal_id: proposalId,
  }
}

/**
 * Diff Calculation Job Processor
 * Calculates diffs between entity states
 */
export async function processDiffCalculationJob(job: Job<LearnerJobData>): Promise<{
  success: boolean
  diff_id?: string
  disabled?: boolean
  error?: string
}> {
  return disabledLegacyJob(job, 'diff calculation is not implemented in this legacy queue path')
}

/**
 * Embedding Generation Job Processor
 * Generates embeddings for RAG
 */
export async function processEmbeddingGenJob(job: Job<LearnerJobData>): Promise<{
  success: boolean
  embedding_id?: string
  disabled?: boolean
  error?: string
}> {
  return disabledLegacyJob(job, 'embedding generation is not implemented in this legacy queue path')
}

/**
 * Snapshot Creation Job Processor
 * Creates snapshots for entities
 */
export async function processSnapshotCreationJob(job: Job<LearnerJobData>): Promise<{
  success: boolean
  snapshot_id?: string
  disabled?: boolean
  error?: string
}> {
  return disabledLegacyJob(job, 'snapshot creation is not implemented in this legacy queue path')
}
