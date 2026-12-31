import { describe, expect, it } from 'vitest'
import {
  getCommunicationRebuildQueueName,
  getReviewCenterPredictionJobId,
  getReviewCenterPredictionQueueName,
  getProposalReviewPredictionJobId,
  getActionApprovalPredictionJobId,
  getRuntimeQueueName,
  getRuntimeHeartbeatQueueName,
  getRuntimeInteractiveQueueNames,
  LEGACY_INTERACTIVE_QUEUE_NAMES,
  resolveInteractiveObserverQueueNames,
  resolveInteractiveProducerQueueName,
  resolveAiEmployeeProducerQueueName,
  resolvePreparedAdvanceQueuePlan,
  withIngressRuntimeProvenance,
} from './runtimeQueueNames'

describe('runtime interactive queue names', () => {
  it('splits only Demo Chat runs and preserves every other source/environment input', () => {
    for (const sourceType of ['task', 'chore', 'research', undefined] as const) {
      expect(resolveAiEmployeeProducerQueueName({ runtimeEnvironment: 'demo', sourceType,
        productionWorkerCutoverEnabled: false })).toBe('queue.demo.ai_employee.run')
    }
    expect(resolveAiEmployeeProducerQueueName({ runtimeEnvironment: 'demo', sourceType: 'chat',
      productionWorkerCutoverEnabled: false })).toBe('queue.demo.ai_employee.chat')
    expect(resolveAiEmployeeProducerQueueName({ runtimeEnvironment: 'dev', sourceType: 'chat',
      productionWorkerCutoverEnabled: false })).toBe('queue.dev.ai_employee.run')
    expect(resolveAiEmployeeProducerQueueName({ runtimeEnvironment: 'production', sourceType: 'chat',
      productionWorkerCutoverEnabled: false })).toBe('queue.ai_employee.run')
  })

  it('routes the proactive lane only in Demo, with unchanged source and environment fallbacks', () => {
    for (const runtimeEnvironment of ['demo', 'dev', 'production'] as const) {
      const base = { runtimeEnvironment, sourceType: 'chat' as const, productionWorkerCutoverEnabled: false }
      expect(resolveAiEmployeeProducerQueueName({ ...base, lane: 'proactive' })).toBe(
        runtimeEnvironment === 'demo' ? 'queue.demo.ai_employee.proactive' : resolveAiEmployeeProducerQueueName(base))
      expect(resolveAiEmployeeProducerQueueName({ ...base, sourceType: 'task', lane: 'proactive' })).toBe(
        resolveAiEmployeeProducerQueueName({ ...base, sourceType: 'task' }))
    }
  })

  it('preserves every established Dev/Main queue and namespaces only Demo names', () => {
    const expected = {
      tick: 'queue.heartbeat.tick.v2',
      artifact_render: 'queue.heartbeat.artifact_render',
      connector: 'queue.heartbeat.connector',
      spam: 'queue.heartbeat.spam',
      gate: 'queue.heartbeat.gate',
      enrich: 'queue.heartbeat.enrich',
      feed: 'queue.heartbeat.feed',
      asset_extract: 'queue.heartbeat.asset_extract',
      activity_aggregate: 'queue.heartbeat.activity_aggregate',
      object_enrich: 'queue.heartbeat.object_enrich',
      prepared_advance: 'queue.heartbeat.prepared',
      prepared_advance_wiki: 'queue.heartbeat.prepared.wiki',
      memory_firewall: 'queue.heartbeat.memory_firewall',
    } as const

    for (const runtimeEnvironment of ['dev', 'production'] as const) {
      for (const [kind, queueName] of Object.entries(expected) as Array<
        [keyof typeof expected, (typeof expected)[keyof typeof expected]]
      >) {
        expect(
          getRuntimeHeartbeatQueueName(kind, runtimeEnvironment),
          `${runtimeEnvironment}:${kind}`
        ).toBe(queueName)
      }
    }
    for (const [kind, queueName] of Object.entries(expected) as Array<
      [keyof typeof expected, (typeof expected)[keyof typeof expected]]
    >) {
      expect(getRuntimeHeartbeatQueueName(kind, 'demo'), `demo:${kind}`).toBe(
        queueName.replace('queue.', 'queue.demo.')
      )
    }
    expect(getRuntimeHeartbeatQueueName('prepared_advance', 'demo')).toBe(
      'queue.demo.heartbeat.prepared'
    )
    expect(getRuntimeHeartbeatQueueName('prepared_advance_wiki', 'demo')).toBe(
      'queue.demo.heartbeat.prepared.wiki'
    )
  })

  it('isolates Demo only with at least two total prepared slots', () => {
    expect(resolvePreparedAdvanceQueuePlan('demo', 1)).toEqual({
      isolated: false,
      totalConcurrency: 1,
      inputs: [
        { kind: 'shared', queueName: 'queue.demo.heartbeat.prepared', concurrency: 1 },
      ],
    })
    expect(resolvePreparedAdvanceQueuePlan('demo', 2)).toEqual({
      isolated: true,
      totalConcurrency: 2,
      inputs: [
        { kind: 'ordinary', queueName: 'queue.demo.heartbeat.prepared', concurrency: 1 },
        { kind: 'wiki', queueName: 'queue.demo.heartbeat.prepared.wiki', concurrency: 1 },
      ],
    })
    expect(resolvePreparedAdvanceQueuePlan('demo', 8).inputs).toEqual([
      { kind: 'ordinary', queueName: 'queue.demo.heartbeat.prepared', concurrency: 7 },
      { kind: 'wiki', queueName: 'queue.demo.heartbeat.prepared.wiki', concurrency: 1 },
    ])
    expect(resolvePreparedAdvanceQueuePlan('dev', 2)).toEqual({
      isolated: false,
      totalConcurrency: 2,
      inputs: [{ kind: 'shared', queueName: 'queue.heartbeat.prepared', concurrency: 2 }],
    })
    expect(resolvePreparedAdvanceQueuePlan('production', 2).isolated).toBe(false)
    for (const invalid of [0, 9, 1.5, Number.NaN]) {
      expect(() => resolvePreparedAdvanceQueuePlan('demo', invalid)).toThrow(/1 through 8/)
    }
  })

  it('isolates Demo evidence research while preserving Dev/Main queue names', () => {
    expect(getRuntimeQueueName('demo', 'evidence_research')).toBe('queue.demo.evidence_research')
    expect(getRuntimeQueueName('dev', 'evidence_research')).toBe('queue.evidence_research')
    expect(getRuntimeQueueName('production', 'evidence_research')).toBe('queue.evidence_research')
  })

  it('isolates communication rebuild in Demo while preserving App/Dev queue names', () => {
    expect(getCommunicationRebuildQueueName('demo')).toBe('queue.demo.communication.rebuild')
    expect(getCommunicationRebuildQueueName('dev')).toBe('queue.communication.rebuild')
    expect(getCommunicationRebuildQueueName('production')).toBe('queue.communication.rebuild')
  })

  it('isolates Review Center prediction jobs by runtime environment', () => {
    expect(getReviewCenterPredictionQueueName('demo')).toBe('queue.demo.review_center_prediction')
    expect(getReviewCenterPredictionQueueName('dev')).toBe('queue.dev.review_center_prediction')
    expect(getReviewCenterPredictionQueueName('production')).toBe(
      'queue.production.review_center_prediction'
    )
  })

  it('binds a Review Center prediction job to its exact source hash and reviewer', () => {
    const identity = {
      tenantId: 'tenant-a',
      reviewItemId: 'item-a',
      expectedRevision: 2,
      expectedSourceHash: 'a'.repeat(64),
      reviewerId: 'reviewer-a',
    }
    const jobId = getReviewCenterPredictionJobId(identity)
    expect(getReviewCenterPredictionJobId(identity)).toBe(jobId)
    expect(
      getReviewCenterPredictionJobId({ ...identity, expectedSourceHash: 'b'.repeat(64) })
    ).not.toBe(jobId)
    expect(getReviewCenterPredictionJobId({ ...identity, reviewerId: 'reviewer-b' })).not.toBe(
      jobId
    )
  })

  it('binds a proposal prediction job to tenant, viewer, proposal, and exact snapshot hash', () => {
    const identity = {
      tenantId: 'tenant-a',
      userId: 'viewer-a',
      proposalId: 'proposal-a',
      expectedSourceHash: 'a'.repeat(64),
    }
    const jobId = getProposalReviewPredictionJobId(identity)
    expect(getProposalReviewPredictionJobId(identity)).toBe(jobId)
    expect(
      getProposalReviewPredictionJobId({ ...identity, expectedSourceHash: 'b'.repeat(64) })
    ).not.toBe(jobId)
    expect(getProposalReviewPredictionJobId({ ...identity, userId: 'viewer-b' })).not.toBe(jobId)
    expect(getProposalReviewPredictionJobId({ ...identity, proposalId: 'proposal-b' })).not.toBe(
      jobId
    )
  })

  it('binds an approval prediction job to tenant, viewer, action, and exact snapshot hash', () => {
    const identity = {
      tenantId: 'tenant-a',
      userId: 'viewer-a',
      actionLogId: 'action-a',
      expectedSourceHash: 'a'.repeat(64),
    }
    const jobId = getActionApprovalPredictionJobId(identity)
    expect(getActionApprovalPredictionJobId(identity)).toBe(jobId)
    expect(
      getActionApprovalPredictionJobId({ ...identity, expectedSourceHash: 'b'.repeat(64) })
    ).not.toBe(jobId)
    expect(getActionApprovalPredictionJobId({ ...identity, userId: 'viewer-b' })).not.toBe(jobId)
    expect(getActionApprovalPredictionJobId({ ...identity, actionLogId: 'action-b' })).not.toBe(
      jobId
    )
  })

  it('provides distinct production, dev, and demo namespaces for all Wave-0 lanes', () => {
    expect(getRuntimeInteractiveQueueNames('production')).toEqual({
      ai_employee: 'queue.production.ai_employee.run',
      ai_employee_chat: 'queue.production.ai_employee.chat',
      ai_employee_proactive: 'queue.production.ai_employee.proactive',
      workplanner_coordinator: 'queue.production.workplanner.coordinator',
      workplanner_database: 'queue.production.workplanner.database',
      workplanner_preparation: 'queue.production.workplanner.preparation',
      workplanner_model: 'queue.production.workplanner.model',
      workplanner_synthesis: 'queue.production.workplanner.synthesis',
    })
    expect(getRuntimeInteractiveQueueNames('dev')).toEqual({
      ai_employee: 'queue.dev.ai_employee.run',
      ai_employee_chat: 'queue.dev.ai_employee.chat',
      ai_employee_proactive: 'queue.dev.ai_employee.proactive',
      workplanner_coordinator: 'queue.dev.workplanner.coordinator',
      workplanner_database: 'queue.dev.workplanner.database',
      workplanner_preparation: 'queue.dev.workplanner.preparation',
      workplanner_model: 'queue.dev.workplanner.model',
      workplanner_synthesis: 'queue.dev.workplanner.synthesis',
    })
    expect(getRuntimeInteractiveQueueNames('demo')).toEqual({
      ai_employee: 'queue.demo.ai_employee.run',
      ai_employee_chat: 'queue.demo.ai_employee.chat',
      ai_employee_proactive: 'queue.demo.ai_employee.proactive',
      workplanner_coordinator: 'queue.demo.workplanner.coordinator',
      workplanner_database: 'queue.demo.workplanner.database',
      workplanner_preparation: 'queue.demo.workplanner.preparation',
      workplanner_model: 'queue.demo.workplanner.model',
      workplanner_synthesis: 'queue.demo.workplanner.synthesis',
    })
  })

  it('keeps production producers on consumed legacy queues before cutover', () => {
    expect(
      resolveInteractiveProducerQueueName({
        runtimeEnvironment: 'production',
        kind: 'ai_employee',
        productionWorkerCutoverEnabled: false,
      })
    ).toBe(LEGACY_INTERACTIVE_QUEUE_NAMES.ai_employee)
    expect(
      resolveInteractiveProducerQueueName({
        runtimeEnvironment: 'production',
        kind: 'workplanner_coordinator',
        productionWorkerCutoverEnabled: false,
      })
    ).toBe(LEGACY_INTERACTIVE_QUEUE_NAMES.workplanner_coordinator)
  })

  it('uses dev and demo namespaces immediately and production namespaces only after cutover', () => {
    expect(
      resolveInteractiveProducerQueueName({
        runtimeEnvironment: 'dev',
        kind: 'ai_employee',
        productionWorkerCutoverEnabled: false,
      })
    ).toBe('queue.dev.ai_employee.run')
    expect(
      resolveInteractiveProducerQueueName({
        runtimeEnvironment: 'demo',
        kind: 'ai_employee',
        productionWorkerCutoverEnabled: false,
      })
    ).toBe('queue.demo.ai_employee.run')
    expect(
      resolveInteractiveProducerQueueName({
        runtimeEnvironment: 'production',
        kind: 'workplanner_coordinator',
        productionWorkerCutoverEnabled: true,
      })
    ).toBe('queue.production.workplanner.coordinator')
  })

  it('selects observer queues for isolated, compatibility, and cutover states', () => {
    const observe = (
      runtimeEnvironment: 'production' | 'dev' | 'demo',
      productionWorkerCutoverEnabled: boolean,
      legacyGlobalCompatibilityEnabled: boolean
    ) =>
      resolveInteractiveObserverQueueNames({
        runtimeEnvironment,
        kind: 'ai_employee',
        productionWorkerCutoverEnabled,
        legacyGlobalCompatibilityEnabled,
      })

    expect(observe('dev', false, false)).toEqual(['queue.dev.ai_employee.run'])
    expect(observe('dev', false, true)).toEqual([
      'queue.dev.ai_employee.run',
      'queue.ai_employee.run',
    ])
    expect(observe('production', false, false)).toEqual(['queue.ai_employee.run'])
    expect(observe('production', true, false)).toEqual(['queue.production.ai_employee.run'])
    expect(observe('demo', false, false)).toEqual(['queue.demo.ai_employee.run'])
    expect(() => observe('demo', false, true)).toThrow(/Demo.*legacy global compatibility/)
  })

  it('accepts the exact source-mode launcher SHA and rejects decorated display identities', () => {
    const sourceModeHeadSha = 'e26bc70ccc661ff92f146b4c5384789784d5e093'
    expect(
      withIngressRuntimeProvenance(
        { tenant_id: 'tenant-1', run_id: 'run-1' },
        { runtimeEnvironment: 'dev', ingressReleaseSha: sourceModeHeadSha }
      )
    ).toEqual({
      runtime_environment: 'dev',
      ingress_release_sha: sourceModeHeadSha,
      tenant_id: 'tenant-1',
      run_id: 'run-1',
    })
    expect(() =>
      withIngressRuntimeProvenance(
        { tenant_id: 'tenant-1' },
        {
          runtimeEnvironment: 'dev',
          ingressReleaseSha: `${sourceModeHeadSha}-demo-mutable`,
        }
      )
    ).toThrow(/release SHA/)
  })

  it('stamps demo jobs with an exact immutable ingress identity', () => {
    expect(
      withIngressRuntimeProvenance(
        { tenant_id: 'tenant-demo', run_id: 'run-demo' },
        { runtimeEnvironment: 'demo', ingressReleaseSha: 'd'.repeat(40) }
      )
    ).toEqual({
      runtime_environment: 'demo',
      ingress_release_sha: 'd'.repeat(40),
      tenant_id: 'tenant-demo',
      run_id: 'run-demo',
    })
  })
})
