import { describe, expect, it, vi } from 'vitest'

import {
  EMAIL_ATTACHMENT_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
  EMAIL_ATOMIC_UNIT_IDEMPOTENCY_PREFIX,
  EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
  EMAIL_THREAD_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
  EmailSemanticSourceAdmissionTrigger,
} from './EmailSemanticSourceAdmissionTrigger'
import type { EmailSemanticSourceFamily } from './EmailSemanticSourceContracts'
import type {
  CanonicalEmailSemanticSource,
  RegisteredEmailSemanticObjectRef,
} from './EmailSemanticSourceRegistrationService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OBJECT_ID = '22222222-2222-4222-8222-222222222222'
const OBJECT_REF_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const JOB_ID = '66666666-6666-4666-8666-666666666666'
const REQUIREMENT_ID = '77777777-7777-4777-8777-777777777777'
const SOURCE_HASH = 'a'.repeat(64)
const POLICY_HASH = 'b'.repeat(64)
const POLICY_REVISION = 'email-policy.v1'

function source(
  sourceFamily: EmailSemanticSourceFamily = 'email_message'
): CanonicalEmailSemanticSource {
  const common = {
    tenantId: TENANT_ID,
    sourceObjectId: OBJECT_ID,
    sourceKind: 'provider_synced' as const,
    sourceProvider: 'google',
    sourceExternalId: 'provider-message-1',
    sourceAccountId: ACCOUNT_ID,
    workspaceId: null,
    ownerUserId: null,
    creatorUserId: null,
    visibilityScope: 'tenant' as const,
    noAiUsage: false,
    deletedAt: null,
    observedAt: new Date('2026-08-07T10:00:00.000Z'),
    sourceHash: SOURCE_HASH,
    externalContainerIds: ['inbox'],
    parentMessageObjectId: null,
  }
  if (sourceFamily === 'email_message') {
    return {
      ...common,
      sourceFamily,
      sourceObjectType: sourceFamily,
      providerMessageId: 'provider-message-1',
      threadObjectId: THREAD_ID,
    }
  }
  if (sourceFamily === 'email_thread') {
    return {
      ...common,
      sourceFamily,
      sourceObjectType: sourceFamily,
      providerThreadId: 'provider-thread-1',
    }
  }
  return {
    ...common,
    sourceFamily,
    sourceObjectType: sourceFamily,
    providerAttachmentId: 'provider-attachment-1',
    parentMessageObjectId: OBJECT_ID,
  }
}

function registeredSource(
  tenantId = TENANT_ID,
  sourceFamily: EmailSemanticSourceFamily = 'email_message'
) {
  const canonical = { ...source(sourceFamily), tenantId } as CanonicalEmailSemanticSource
  const objectRef: RegisteredEmailSemanticObjectRef = {
    id: OBJECT_REF_ID,
    tenantId,
    objectType: sourceFamily,
    objectId: OBJECT_ID,
    sourceHash: SOURCE_HASH,
    sourceVersion: 3,
    sourceAccountId: ACCOUNT_ID,
    noAiUsage: false,
    deletedAt: null,
    created: false,
    sourceChanged: false,
  }
  return { status: 'registered' as const, source: canonical, objectRef, idempotent: true }
}

function admission(
  policyHash = POLICY_HASH,
  admitted = true,
  sourceFamily: EmailSemanticSourceFamily = 'email_message'
) {
  return {
    admitted,
    applicable: true,
    reason: admitted ? ('effective_rule' as const) : ('hard_block' as const),
    object: {
      objectRefId: OBJECT_REF_ID,
      objectType: sourceFamily,
      objectId: OBJECT_ID,
      sourceVersion: '3',
      sourceHash: SOURCE_HASH,
      visibilityScope: 'tenant',
      deleted: false,
      noAiUsage: false,
    },
    sourceFamily,
    policyRevision: POLICY_REVISION,
    policyHash,
    decision: null,
  }
}

/**
 * The three profiles this suite actually exercises. Derived from the constants rather than
 * restated, so adding a fourth family cannot leave this behind.
 */
type EmailMaterializationProfile =
  | typeof EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE
  | typeof EMAIL_THREAD_ATOMIC_UNIT_MATERIALIZATION_PROFILE
  | typeof EMAIL_ATTACHMENT_ATOMIC_UNIT_MATERIALIZATION_PROFILE

function requirement(
  materializationProfile: EmailMaterializationProfile = EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE
) {
  return {
    id: REQUIREMENT_ID,
    tenant_id: TENANT_ID,
    object_ref_id: OBJECT_REF_ID,
    requirement_key: 'atomic_units',
    lane_id: 'prepared.atomic_unit',
    lane_variant: materializationProfile,
    source_hash: SOURCE_HASH,
    source_version: 3,
    processing_revision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
    admission_policy_revision: POLICY_REVISION,
    admission_policy_hash: POLICY_HASH,
    is_current: true,
  }
}

function envelope(attempt = 0) {
  return {
    id: JOB_ID,
    tenantId: TENANT_ID,
    objectRefId: OBJECT_REF_ID,
    requirementId: REQUIREMENT_ID,
    sourceHash: SOURCE_HASH,
    sourceVersion: 3,
    processingRevision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
    admissionPolicyRevision: POLICY_REVISION,
    admissionPolicyHash: POLICY_HASH,
    idempotencyKey: `${EMAIL_ATOMIC_UNIT_IDEMPOTENCY_PREFIX}${OBJECT_REF_ID}:3:${EMAIL_ATOMIC_UNIT_PROCESSING_REVISION}:${POLICY_HASH}`,
    attempt,
  }
}

function setup(
  options: {
    attempt?: number
    admissions?: unknown[]
    sourceFamily?: EmailSemanticSourceFamily
    materializationProfile?: EmailMaterializationProfile
  } = {}
) {
  const sourceFamily = options.sourceFamily ?? 'email_message'
  const dependencies = {
    registration: {
      register: vi.fn().mockResolvedValue(registeredSource(TENANT_ID, sourceFamily)),
    },
    admission: {
      read: vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(options.admissions?.shift() ?? admission(POLICY_HASH, true, sourceFamily))
        ),
    },
    requirements: {
      ensureGeneration: vi.fn().mockResolvedValue(requirement(options.materializationProfile)),
      markSemanticProcessingOutcome: vi.fn().mockResolvedValue(true),
    },
    ledger: { ensure: vi.fn().mockResolvedValue(envelope(options.attempt)) },
  }
  return { dependencies, trigger: new EmailSemanticSourceAdmissionTrigger(dependencies as never) }
}

const triggerInput = {
  tenantId: TENANT_ID,
  sourceFamily: 'email_message' as const,
  sourceObjectId: OBJECT_ID,
  traceId: '88888888-8888-4888-8888-888888888888',
}

describe('EmailSemanticSourceAdmissionTrigger', () => {
  it('observes matching historical work without creating a requirement or a fresh retry envelope', async () => {
    const {dependencies}=setup()
    const existing=vi.fn().mockResolvedValue(true)
    const trigger=new EmailSemanticSourceAdmissionTrigger({...dependencies,alreadyScheduled:existing} as never)
    await expect(trigger.dispatch(triggerInput)).resolves.toEqual({status:'skipped',reason:'source_already_scheduled'})
    expect(existing).toHaveBeenCalledWith(expect.objectContaining({objectRefId:OBJECT_REF_ID,sourceHash:SOURCE_HASH,sourceVersion:3}))
    expect(dependencies.requirements.ensureGeneration).not.toHaveBeenCalled()
    expect(dependencies.ledger.ensure).not.toHaveBeenCalled()
  })
  it('creates a new requirement and job for knowledge previously withheld by precheck', async () => {
    const { dependencies } = setup()
    const previousJobId = '77777777-7777-4777-8777-777777777777'
    const suffix = `:after-knowledge-precheck:${previousJobId}`
    const configVersion = EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE + suffix
    const idempotencyKey = envelope().idempotencyKey + suffix
    dependencies.ledger.ensure.mockResolvedValue({ ...envelope(), idempotencyKey })
    const trigger = new EmailSemanticSourceAdmissionTrigger({
      ...dependencies,
      alreadyScheduled: async () => ({ replayAfterPrecheckJobId: previousJobId }),
    } as never)

    await expect(trigger.dispatch(triggerInput)).resolves.toMatchObject({
      status: 'queued', preparedJobId: JOB_ID, requirementId: REQUIREMENT_ID,
    })
    expect(dependencies.requirements.ensureGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ configVersion, sourceVersion: 3 })
    )
    expect(dependencies.ledger.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        configVersion, idempotencyKey, jobVersion: EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
      })
    )
  })

  it('hands metadata its exact AU envelope only after the canonical dependent is queued', async () => {
    const fixture = setup()
    const ensure = vi.fn().mockImplementation(async (input) => {
      expect(fixture.dependencies.ledger.ensure).toHaveBeenCalledTimes(1)
      expect(fixture.dependencies.requirements.markSemanticProcessingOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ preparedJobId: JOB_ID, outcome: 'queued' }))
      expect(input).toMatchObject({ dependentPreparedJobId: JOB_ID, priorityClass: 'p2',
        objectRefId: OBJECT_REF_ID, sourceHash: SOURCE_HASH, sourceVersion: 3 })
      return true
    })
    const trigger = new EmailSemanticSourceAdmissionTrigger({ ...fixture.dependencies, metadata: { ensure } } as never)
    expect((await trigger.dispatch(triggerInput)).status).toBe('queued')
    expect(ensure).toHaveBeenCalledTimes(1)
  })

  it('preserves source_deleted without reading admission or scheduling active work', async () => {
    const fixture = setup()
    fixture.dependencies.registration.register.mockResolvedValueOnce({ status: 'skipped', reason: 'source_deleted' } as never)
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({ status: 'skipped', reason: 'source_deleted' })
    expect(fixture.dependencies.admission.read).not.toHaveBeenCalled()
    expect(fixture.dependencies.requirements.ensureGeneration).not.toHaveBeenCalled()
    expect(fixture.dependencies.ledger.ensure).not.toHaveBeenCalled()
  })
  it('retains exact current policy/source identity across requirement and Prepared Work enqueue', async () => {
    const fixture = setup()
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'queued',
      preparedJobId: JOB_ID,
      requirementId: REQUIREMENT_ID,
      policyRevision: POLICY_REVISION,
      policyHash: POLICY_HASH,
      idempotent: false,
    })
    expect(fixture.dependencies.requirements.ensureGeneration).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        objectRefId: OBJECT_REF_ID,
        requirementKey: 'atomic_units',
        laneId: 'prepared.atomic_unit',
        laneVariant: EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
        sourceVersion: 3,
        processingRevision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
        admissionPolicyRevision: POLICY_REVISION,
        admissionPolicyHash: POLICY_HASH,
        dependencyKeys: [],
      })
    )
    expect(fixture.dependencies.ledger.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceJobTable: 'email_message',
        sourceJobId: OBJECT_ID,
        sourceHash: SOURCE_HASH,
        sourceVersion: 3,
        admissionPolicyRevision: POLICY_REVISION,
        admissionPolicyHash: POLICY_HASH,
        metrics: expect.objectContaining({
          source_account_id: ACCOUNT_ID,
          external_container_ids: ['inbox'],
          parent_message_object_id: null,
        }),
      })
    )
    expect(fixture.dependencies.requirements.markSemanticProcessingOutcome).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      preparedJobId: JOB_ID,
      outcome: 'queued',
    })
  })

  it.each([
    ['email_message', EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE],
    ['email_thread', EMAIL_THREAD_ATOMIC_UNIT_MATERIALIZATION_PROFILE],
    ['email_attachment', EMAIL_ATTACHMENT_ATOMIC_UNIT_MATERIALIZATION_PROFILE],
  ] as const)('uses the exact %s materialization profile', async (sourceFamily, profile) => {
    const fixture = setup({ sourceFamily, materializationProfile: profile })
    await expect(
      fixture.trigger.dispatch({ ...triggerInput, sourceFamily })
    ).resolves.toMatchObject({ status: 'queued' })
    expect(fixture.dependencies.requirements.ensureGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ laneVariant: profile, configVersion: profile })
    )
    expect(fixture.dependencies.ledger.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceJobTable: sourceFamily,
        requirementVariant: profile,
        jobVersion: profile,
      })
    )
  })

  it('normalizes an exact ledger retry as idempotent', async () => {
    const fixture = setup({ attempt: 1 })
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toMatchObject({
      status: 'queued',
      idempotent: true,
    })
  })

  it('skips denied or inactive policy without creating a requirement or job', async () => {
    for (const result of [
      admission(POLICY_HASH, false),
      { ...admission(), admitted: false, reason: 'adapter_inactive' as const },
    ]) {
      const fixture = setup({ admissions: [result] })
      await expect(fixture.trigger.dispatch(triggerInput)).resolves.toMatchObject({
        status: 'skipped',
      })
      expect(fixture.dependencies.requirements.ensureGeneration).not.toHaveBeenCalled()
      expect(fixture.dependencies.ledger.ensure).not.toHaveBeenCalled()
    }
  })

  it('fails closed when policy changes after requirement generation', async () => {
    const fixture = setup({ admissions: [admission(), admission('c'.repeat(64))] })
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'source_or_policy_drift',
      retryable: false,
    })
    expect(fixture.dependencies.ledger.ensure).not.toHaveBeenCalled()
  })

  it('fails closed when Prepared Work resolves a different requirement identity', async () => {
    const fixture = setup()
    fixture.dependencies.ledger.ensure.mockResolvedValue({
      ...envelope(),
      requirementId: '99999999-9999-4999-8999-999999999999',
    })
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'enqueue_identity_mismatch',
      retryable: false,
    })
    expect(fixture.dependencies.requirements.markSemanticProcessingOutcome).not.toHaveBeenCalled()
  })

  it('fails closed when the admitted source identity is stale', async () => {
    const fixture = setup({
      admissions: [
        {
          ...admission(),
          object: { ...admission().object, sourceHash: 'c'.repeat(64) },
        },
      ],
    })
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'source_or_policy_drift',
      retryable: false,
    })
    expect(fixture.dependencies.requirements.ensureGeneration).not.toHaveBeenCalled()
    expect(fixture.dependencies.ledger.ensure).not.toHaveBeenCalled()
  })

  it('fails closed on a cross-tenant registration result', async () => {
    const fixture = setup()
    fixture.dependencies.registration.register.mockResolvedValue(
      registeredSource('99999999-9999-4999-8999-999999999999')
    )
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'source_or_policy_drift',
      retryable: false,
    })
    expect(fixture.dependencies.admission.read).not.toHaveBeenCalled()
    expect(fixture.dependencies.ledger.ensure).not.toHaveBeenCalled()
  })

  it('fails closed on an unknown input family or a registered family drift', async () => {
    const unknown = setup()
    await expect(
      unknown.trigger.dispatch({ ...triggerInput, sourceFamily: 'email_unknown' } as never)
    ).resolves.toEqual({
      status: 'failed',
      reason: 'source_or_policy_drift',
      retryable: false,
    })
    expect(unknown.dependencies.registration.register).not.toHaveBeenCalled()

    const drift = setup()
    drift.dependencies.registration.register.mockResolvedValue(
      registeredSource(TENANT_ID, 'email_thread')
    )
    await expect(drift.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'source_or_policy_drift',
      retryable: false,
    })
    expect(drift.dependencies.admission.read).not.toHaveBeenCalled()
    expect(drift.dependencies.ledger.ensure).not.toHaveBeenCalled()
  })

  it('normalizes missing registration, requirement errors and enqueue errors', async () => {
    const missing = setup()
    missing.dependencies.registration.register.mockResolvedValue({
      status: 'skipped',
      reason: 'source_missing',
    })
    await expect(missing.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'skipped',
      reason: 'source_missing',
    })

    const admissionFailure = setup()
    admissionFailure.dependencies.admission.read.mockRejectedValue(new Error('rule read failed'))
    await expect(admissionFailure.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'admission_failed',
      retryable: true,
    })

    const requirementFailure = setup()
    requirementFailure.dependencies.requirements.ensureGeneration.mockRejectedValue(
      new Error('stale')
    )
    await expect(requirementFailure.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'requirement_ensure_failed',
      retryable: false,
    })

    const enqueueFailure = setup()
    enqueueFailure.dependencies.ledger.ensure.mockRejectedValue(new Error('queue unavailable'))
    await expect(enqueueFailure.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'enqueue_failed',
      retryable: true,
    })
  })
})

describe('EmailSemanticSourceAdmissionTrigger and the stored mail verdict', () => {
  function gated(verdict: unknown, sourceFamily: EmailSemanticSourceFamily = 'email_message') {
    const fixture = setup({
      sourceFamily,
      ...(sourceFamily === 'email_thread'
        ? { materializationProfile: EMAIL_THREAD_ATOMIC_UNIT_MATERIALIZATION_PROFILE }
        : {}),
    })
    const inboundGate = {
      read:
        verdict instanceof Error
          ? vi.fn().mockRejectedValue(verdict)
          : vi.fn().mockResolvedValue(verdict),
    }
    const trigger = new EmailSemanticSourceAdmissionTrigger({
      ...fixture.dependencies,
      inboundGate,
    } as never)
    return { ...fixture, inboundGate, trigger }
  }

  it('schedules admitted mail', async () => {
    const fixture = gated('keep')
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toMatchObject({
      status: 'queued',
      preparedJobId: JOB_ID,
    })
    expect(fixture.inboundGate.read).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      messageId: OBJECT_ID,
      purpose: 'assessment',
    })
  })

  it.each(['pending', 'noise'])(
    'tries neither assessment nor extraction when the stored verdict is %s',
    async (verdict) => {
      const fixture = gated(verdict)
      await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({
        status: 'skipped',
        reason: 'policy_denied',
        inboundGate: verdict,
      })
      expect(fixture.dependencies.requirements.ensureGeneration).not.toHaveBeenCalled()
      expect(fixture.dependencies.ledger.ensure).not.toHaveBeenCalled()
    }
  )

  it('asks the gate only after the tenant rules admitted the mail', async () => {
    const fixture = setup({ admissions: [admission(POLICY_HASH, false)] })
    const inboundGate = { read: vi.fn().mockResolvedValue('keep') }
    const trigger = new EmailSemanticSourceAdmissionTrigger({
      ...fixture.dependencies,
      inboundGate,
    } as never)
    await expect(trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'skipped',
      reason: 'policy_denied',
    })
    expect(inboundGate.read).not.toHaveBeenCalled()
  })

  it('fails closed and retryable when the verdict cannot be read', async () => {
    const fixture = gated(new Error('database unavailable'))
    await expect(fixture.trigger.dispatch(triggerInput)).resolves.toEqual({
      status: 'failed',
      reason: 'admission_failed',
      retryable: true,
    })
    expect(fixture.dependencies.ledger.ensure).not.toHaveBeenCalled()
  })

  it('does not consult the message gate for the thread family', async () => {
    const fixture = gated('drop', 'email_thread')
    await expect(
      fixture.trigger.dispatch({ ...triggerInput, sourceFamily: 'email_thread' })
    ).resolves.toMatchObject({ status: 'queued' })
    expect(fixture.inboundGate.read).not.toHaveBeenCalled()
  })
})
