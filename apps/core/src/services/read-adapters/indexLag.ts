import type { ReadAdapterResult } from './ReadAdapter'

/** Progress of authorized source preparation, never a claim that the complete index is current. */
export interface ReadIndexLag {
  source: 'email'
  scope: 'authorized_mailboxes' | 'selected_messages'
  status: 'pending' | 'no_pending_jobs' | 'unavailable'
  pending_job_count: number | null
  pending_index_job_count: number | null
  pending_preparation_job_count: number | null
  source_count: number | null
  oldest_pending_at: string | null
  measured_at?: string
}

export function discloseIndexLag<T>(
  result: ReadAdapterResult<T>, lag: ReadIndexLag, directReadPerformed: boolean
): ReadAdapterResult<T> {
  result.meta.index_lag = { ...lag, direct_read_performed: directReadPerformed }
  const offset = result.meta.answerability.directive ? 1 : 0
  if (lag.status === 'pending') {
    result.meta.limitations.splice(offset, 0,
      `Search by meaning is not ready yet for ${lag.source_count} readable messages in ${lag.scope} (${lag.pending_job_count} open jobs, oldest queued at ${lag.oldest_pending_at}). Word search finds them. Measured at ${lag.measured_at ?? 'this read'}; progress may be reused for 30 seconds. This is source-scope progress, not a count of messages relevant to the question.`,
      directReadPerformed
        ? 'This read covers imported mail independently of indexing. Metadata alone does not establish content. The application displays measured index progress separately. Mention a mailbox or sync gap only if it could change this answer. Missing index evidence cannot prove absence.'
        : 'Before answering from a missing index hit, read the authorized original mail with workspace_read domain=email using the same question and only filters actually known from the request. The historical index is not evidence of absence. The application displays measured index progress separately.',
    )
    if (!directReadPerformed && !['deadline', 'timed_out'].includes(result.meta.read_outcome?.status ?? '')) result.meta.read_outcome = {
      status: 'index_lag', retryable: true, required_next_domain: 'email',
    }
  } else if (lag.status === 'unavailable') {
    result.meta.limitations.splice(offset, 0, 'Mail-index progress could not be determined. Do not claim index completeness or infer source absence. Read the authorized original mail when index evidence is missing.')
  }
  return result
}
