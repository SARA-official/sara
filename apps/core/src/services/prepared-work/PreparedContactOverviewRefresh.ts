import { sql, type RawBuilder } from 'kysely'

export const CONTACT_OVERVIEW_REFRESH_VERSION = 'contact-overview.v1' as const

/** A current cache request/change is the arrival, never the contact's historical creation. */
export function preparedContactOverviewAfterCutoff(
  cutoff: Date,
  jobAlias = 'prepared_job',
  /** Match from a same-session, cutoff-qualified projection set; identity fences stay here. */
  eligibleProjection?: RawBuilder<boolean>
) {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  return sql<boolean>`(
    ${job('lane')} = 'prepared.refresh'
    AND ${job('job_version')} = ${CONTACT_OVERVIEW_REFRESH_VERSION}
    AND ${job('object_ref_id')} IS NULL
    AND ${job('source_job_table')} = 'contact_overview_projection'
    AND ${eligibleProjection ?? sql<boolean>`EXISTS (
      SELECT 1 FROM public.contact_overview_projection AS projection
      WHERE projection.tenant_id = ${job('tenant_id')}
        AND projection.id::text = ${job('source_job_id')}
        AND projection.requested_at > ${cutoff}
    )`}
  )`
}
