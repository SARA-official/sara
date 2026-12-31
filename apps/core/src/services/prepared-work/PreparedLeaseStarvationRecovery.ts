/** One-time 8.22 incident recovery, authorized by the maintainer 2026-10-23 06:02Z.
 * The fixed cohort is the 61 observed representation jobs plus the one explicit AU7 replay.
 * This is not a retry policy: remove the call after this cohort is settled.
 */
export const LEASE_STARVATION_RECOVERY_TENANT_ID = '00000000-0000-4000-8000-000000000001'
export const LEASE_STARVATION_RECOVERY_REASON = 'lease_starvation_recovery'
export const LEASE_STARVATION_RECOVERY_JOB_IDS: readonly string[] = Object.freeze([
  '0cd4ed29-6b3e-419f-aa33-f3630e3d2cc5',
  'cb619ca0-581a-467d-8dc3-436294713bed',
  'f575415f-50a0-47cc-a9b3-97607f8cb945',
  '2b8267c9-8e1d-4b16-b552-c0ace8b7709d',
  '0cdaa36c-7d59-4c4e-910b-1662ebe66d6c',
  'bbdc00b2-9801-4f12-bea1-fca7baf3ca9f',
  '5c020f83-b99e-4e6a-8423-831e29132c78',
  '455f2a42-96ed-4441-bc30-29a7b7b977fc',
  '1d2dd084-3dde-4152-9a30-192ef0283096',
  '71aaa6e2-5ff5-432f-b81f-57077e27e225',
  'dd7ed152-6c33-4f13-9472-6c81a238b7c8',
  'ced32e21-4ad9-4e79-860a-b28a15f0cfe8',
  'f24a07a4-3407-464b-a7b0-8d140efcc93e',
  'c9a83b86-0833-4125-8b49-5b5c79f8f3b8',
  '3a936e17-a97e-4643-a865-ce7641bc5a7b',
  '57f9a081-4ada-4a83-8585-26bf1ce01fb8',
  '1ca9a26c-1688-4d5f-af47-69861b54d297',
  '1e394d6a-91e4-476d-bb2c-e62ab6b52eca',
  '3e2501cb-df93-4f1e-8956-813ca47aac67',
  '9426a14a-1848-4a39-8fa0-cad01cef6ba3',
  '1971c646-bb69-4ccf-a7e2-18674cad9301',
  'f3ea1c8d-0e28-4b43-b587-155c9c6fdabd',
  'ae70f41a-8204-43f2-a405-1de9ef300308',
  '0535e117-1c3d-427a-a135-ae5ede3cf939',
  '7c48b6b1-23ce-4a18-85b9-34c3bf69d596',
  '4e1a70b2-a682-4bc1-9c73-dea795e8aa9a',
  '7ad89817-b689-4c23-8b83-abd13e5731d0',
  'c9839e36-d0b4-46dc-8784-dc4a4948c5b1',
  '502fe3a2-af3a-4758-99b5-f0bf0abb463e',
  'ee61d9ea-b25d-4523-be13-cac70051e777',
  '113c78f6-66c8-4f7a-816b-ea0c243121b7',
  '0266f8cd-1792-4175-afa2-760e04be4ca4',
  '757f7973-c137-4f7e-b277-a8eb242c6edf',
  'f4bc053c-bc62-48b6-a0b3-adce8477c938',
  'f3f64b74-6ad4-493f-85bc-417e13fd767c',
  'fab8776b-4691-4242-b480-a1bd273de6ea',
  '029cca44-edce-4788-85d4-bbd23bf27d99',
  'ebd7977e-3a8c-461f-847c-44e8ba5d99b3',
  '870086ef-ec3a-44f4-9a88-fbd691b29858',
  '2c2e8536-01a8-4855-a4aa-e3dab3879d8c',
  '35468b01-d97f-47d8-a8ab-c14f3e6ab8a4',
  '2ddfd901-f0aa-4ea5-94db-ca829caaa819',
  '2b901aef-48ee-4936-9dba-6923f6c2a018',
  '82911fcf-105b-4ed9-9027-de23c9db3949',
  '1c1ddfbd-9323-4842-b46c-80d300264bc9',
  '0137b758-9139-4ceb-bcce-3be71e257a2d',
  '58063d90-cb17-4faf-8ee8-168570918d4f',
  '901ba52a-f812-4c24-8ded-0f7ccc292ddc',
  '3ee3bd72-f1a8-4444-918a-269fa2bec887',
  '0c9d8412-6a89-4eb4-9208-68d7cdb9f689',
  'f2beadd8-183e-4eca-a2e4-73ced65b7794',
  'a385c31c-0770-4c54-9883-0b381a14b414',
  'a66e15ce-909b-4d1f-bcd1-d36664ad7bd8',
  '481d065e-907b-4ad7-9c40-9c61d8d3f69f',
  '5915968d-ac9b-4cbc-970a-7c74f60cd15a',
  '3c6bb006-d5b7-42d1-b365-f4b1ccae030b',
  '8372db0f-d341-4f83-99da-94a7191b5432',
  'bb131fdf-99ae-43bd-9b7d-f568e5ae0768',
  'b35e7820-da13-4d60-af05-fca745a4b92f',
  'f7873f77-af27-4b54-ac2e-92efd01aaf50',
  'f45ad062-a7cb-46ce-8cd1-2c23713a8b91',
  '6df9d883-da41-4e5b-ba26-f29cd1ef37b1',
])
const cohort = new Set(LEASE_STARVATION_RECOVERY_JOB_IDS)

export interface LeaseStarvationQueueJob {
  data: {
    tenant_id?: string
    prepared_job_id?: string
    prepared_lane?: string
    prepared_work_lease_generation?: number
    lease_until?: string
    prepared_work_envelope?: { id?: string; tenantId?: string; jobVersion?: string; sourceHash?: string }
  }
  processedOn?: number
  finishedOn?: number
  failedReason?: string
  returnvalue?: { error?: unknown } | null
  getState(): Promise<string>
}
export interface LeaseStarvationRecoveryQueue {
  getJob(id: string): Promise<LeaseStarvationQueueJob | undefined>
}
export interface LeaseStarvationRecoveryCandidate {
  id: string
  tenant_id: string
  lane: string
  job_version: string
  source_hash: string
  attempt: number
  max_attempts: number
  lease_generation: string
  error_json: Record<string, unknown> | null
}
export interface LeaseStarvationAttemptProof {
  leaseGeneration: number
  queueJobId: string
  reason: 'PREPARED_LEASE_LOST' | 'PREPARED_WORK_LEASE_EXPIRED'
  processedOn: number
  finishedOn: number
  leaseUntil: string
  normalizedFromExpiredStart: boolean
}

export function isLeaseStarvationError(error: Record<string, unknown> | null): boolean {
  return error?.code === 'PREPARED_WORK_LEASE_EXPIRED' ||
    (error?.code === 'PREPARED_PIPELINE_EXECUTION_FAILED' && error.message === 'PREPARED_LEASE_LOST')
}

/** Missing or mixed history is not evidence of infrastructure-only failure. */
export async function proveLeaseStarvationAttempts(
  job: LeaseStarvationRecoveryCandidate, queue: LeaseStarvationRecoveryQueue
): Promise<{ proofs: LeaseStarvationAttemptProof[]; denied?: string }> {
  const denied = (reason: string) => ({ proofs: [], denied: reason })
  if (job.tenant_id !== LEASE_STARVATION_RECOVERY_TENANT_ID || !cohort.has(job.id))
    return denied('outside_incident_cohort')
  if (job.lane !== 'prepared.embedding' ||
    !['prepared.atomic-representation.v1', 'prepared.atomic-correction-representation.v1'].includes(job.job_version))
    return denied('outside_incident_job_kind')
  const generation = Number(job.lease_generation)
  if (!Number.isSafeInteger(job.attempt) || job.attempt < 1 || job.attempt !== job.max_attempts ||
    !Number.isSafeInteger(generation) || generation !== job.attempt)
    return denied('incomplete_attempt_history')
  if (!isLeaseStarvationError(job.error_json)) return denied('terminal_error_not_lease_only')
  const proofs: LeaseStarvationAttemptProof[] = []
  for (let leaseGeneration = 1; leaseGeneration <= generation; leaseGeneration += 1) {
    const queueJobId = `prepared-advance-${job.id}-lease-${leaseGeneration}`
    const queued = await queue.getJob(queueJobId)
    if (!queued || await queued.getState() !== 'failed') return denied('missing_terminal_attempt')
    const data = queued.data, envelope = data.prepared_work_envelope
    if (data.tenant_id !== job.tenant_id || data.prepared_job_id !== job.id ||
      data.prepared_lane !== job.lane || data.prepared_work_lease_generation !== leaseGeneration ||
      envelope?.id !== job.id || envelope.tenantId !== job.tenant_id ||
      envelope.jobVersion !== job.job_version || envelope.sourceHash !== job.source_hash)
      return denied('attempt_identity_mismatch')
    const processedOn = queued.processedOn, finishedOn = queued.finishedOn
    const leaseUntil = data.lease_until, expiry = leaseUntil ? Date.parse(leaseUntil) : NaN
    if (!Number.isFinite(processedOn) || !Number.isFinite(finishedOn) || !Number.isFinite(expiry) ||
      processedOn! <= 0 || finishedOn! < processedOn!) return denied('invalid_attempt_timing')
    const failure = queued.failedReason?.trim()
    const returned = typeof queued.returnvalue?.error === 'string' ? queued.returnvalue.error : null
    let reason: LeaseStarvationAttemptProof['reason'], normalizedFromExpiredStart = false
    if (failure === 'PREPARED_LEASE_LOST' || failure === 'PREPARED_WORK_LEASE_EXPIRED') {
      if (returned && returned !== failure) return denied('mixed_attempt_error')
      reason = failure
    } else if (failure === 'no result' && processedOn! >= expiry && !returned) {
      // The executor could not find its running fence after recovery had already expired it.
      // The authoritative queue timing proves expiry before any business execution could start.
      reason = 'PREPARED_WORK_LEASE_EXPIRED'
      normalizedFromExpiredStart = true
    } else if (!failure && (returned === 'PREPARED_LEASE_LOST' || returned === 'PREPARED_WORK_LEASE_EXPIRED')) {
      reason = returned
    } else return denied('attempt_error_not_lease_only')
    proofs.push({ leaseGeneration, queueJobId, reason, processedOn: processedOn!, finishedOn: finishedOn!,
      leaseUntil: leaseUntil!, normalizedFromExpiredStart })
  }
  return { proofs }
}
