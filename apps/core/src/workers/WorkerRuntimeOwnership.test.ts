import { describe, expect, it } from 'vitest'
import {
  assertEnabledQueuesAllowedForWorkerRole,
  assertInteractiveJobOwnership,
  getInteractiveWorkerQueuePlan,
  resolveWorkerRuntimeOwnership,
} from './WorkerRuntimeOwnership'
import { getRuntimeHeartbeatQueueName } from '../queues/runtimeQueueNames'

const release = 'a'.repeat(40)

function devOwnership(compatibility = false, cutover = !compatibility) {
  return resolveWorkerRuntimeOwnership({
    runtimeEnvironment: 'dev',
    workerReleaseChannel: 'dev',
    workerProcessName: 'sara-core-worker-dev',
    legacyGlobalCompatibilityEnabled: compatibility,
    productionWorkerCutoverEnabled: cutover,
  })
}

function mainOwnership() {
  return resolveWorkerRuntimeOwnership({
    runtimeEnvironment: 'production',
    workerReleaseChannel: 'main',
    workerProcessName: 'sara-core-worker-main',
    legacyGlobalCompatibilityEnabled: false,
    productionWorkerCutoverEnabled: true,
  })
}

function demoOwnership() {
  return resolveWorkerRuntimeOwnership({
    runtimeEnvironment: 'demo',
    workerReleaseChannel: 'demo',
    workerProcessName: 'sara-core-worker-demo',
    legacyGlobalCompatibilityEnabled: false,
    productionWorkerCutoverEnabled: false,
  })
}

describe('worker runtime ownership', () => {
  it('allows the exact isolated Demo Chat role only without heartbeat or background queues', () => {
    const ownership = resolveWorkerRuntimeOwnership({
      runtimeEnvironment: 'demo', workerReleaseChannel: 'demo',
      workerProcessName: 'sara-core-worker-demo-chat',
      legacyGlobalCompatibilityEnabled: false, productionWorkerCutoverEnabled: false,
    })
    const input = { ownership, configuredQueueKeys: ['ai_employee_chat'],
      enabledQueueKeys: ['ai_employee_chat'], configuredHeartbeatLanes: [], heartbeatEnabled: false,
      queueNamesByKey: { ai_employee_chat: 'queue.demo.ai_employee.chat' } }
    expect(() => assertEnabledQueuesAllowedForWorkerRole(input)).not.toThrow()
    expect(() => assertEnabledQueuesAllowedForWorkerRole({ ...input, heartbeatEnabled: true })).toThrow(/only ai_employee_chat/)
    expect(() => assertEnabledQueuesAllowedForWorkerRole({ ...input,
      enabledQueueKeys: ['ai_employee_chat', 'ai_employee'] })).toThrow(/only ai_employee_chat/)
    expect(() => assertEnabledQueuesAllowedForWorkerRole({ ...input,
      queueNamesByKey: { ai_employee_chat: 'queue.dev.ai_employee.chat' } })).toThrow(/non-demo/)
    expect(() => assertInteractiveJobOwnership({ queueName: 'queue.demo.ai_employee.chat', ownership,
      workerReleaseSha: release, data: { runtime_environment: 'demo', ingress_release_sha: release, source_type: 'chat' } })).not.toThrow()
    for (const source_type of ['task', 'chore', 'research', undefined]) {
      expect(() => assertInteractiveJobOwnership({ queueName: 'queue.demo.ai_employee.chat', ownership,
        workerReleaseSha: release, data: { runtime_environment: 'demo', ingress_release_sha: release, source_type } })).toThrow(/rejects non-Chat/)
    }
    expect(() => assertInteractiveJobOwnership({ queueName: 'queue.dev.ai_employee.run', ownership,
      workerReleaseSha: release, data: { runtime_environment: 'dev', ingress_release_sha: release } })).toThrow(/Cross-environment/)
  })

  it('contains the dedicated proactive worker to Demo wakes without heartbeat', () => {
    const ownership = resolveWorkerRuntimeOwnership({ runtimeEnvironment: 'demo', workerReleaseChannel: 'demo',
      workerProcessName: 'sara-core-worker-demo-proactive', legacyGlobalCompatibilityEnabled: false,
      productionWorkerCutoverEnabled: false })
    const input = { ownership, configuredQueueKeys: ['ai_employee_proactive'], enabledQueueKeys: ['ai_employee_proactive'],
      configuredHeartbeatLanes: [], heartbeatEnabled: false,
      queueNamesByKey: { ai_employee_proactive: 'queue.demo.ai_employee.proactive' } }
    expect(() => assertEnabledQueuesAllowedForWorkerRole(input)).not.toThrow()
    expect(() => assertEnabledQueuesAllowedForWorkerRole({ ...input, heartbeatEnabled: true })).toThrow(/only ai_employee_proactive/)
    expect(() => assertEnabledQueuesAllowedForWorkerRole({ ...input, enabledQueueKeys: ['ai_employee_chat'] }))
      .toThrow(/only ai_employee_proactive/)
    expect(() => assertEnabledQueuesAllowedForWorkerRole({ ...input, ownership: devOwnership() }))
      .toThrow(/only for Demo/)
    const job = { queueName: 'queue.demo.ai_employee.proactive', ownership, workerReleaseSha: release,
      data: { runtime_environment: 'demo' as const, ingress_release_sha: release, source_type: 'chat', reason: 'proactive_wakeup' } }
    expect(() => assertInteractiveJobOwnership(job)).not.toThrow()
    const admission = { ...job, data: { ...job.data, reason: 'proactive_admission',
      proactive_admission_id: '11111111-1111-4111-8111-111111111111' } }
    expect(() => assertInteractiveJobOwnership(admission)).not.toThrow()
    expect(() => assertInteractiveJobOwnership({ ...admission, ownership: devOwnership() })).toThrow(/Cross-environment/)
    expect(() => assertInteractiveJobOwnership({ ...admission, queueName: 'queue.demo.ai_employee.chat' }))
      .toThrow(/Chat queue rejects proactive admission/)
    expect(() => assertInteractiveJobOwnership({ ...admission, data: { ...admission.data, proactive_admission_id: undefined } }))
      .toThrow(/exact durable wake identity/)
    expect(() => assertInteractiveJobOwnership({ ...admission, data: { ...admission.data, chat_turn_id: 'another-turn' } }))
      .toThrow(/no Chat turn/)
    expect(() => assertInteractiveJobOwnership({ ...job, data: { ...admission.data, reason: 'chat_message_created' } }))
      .toThrow(/exact durable wake identity/)
    expect(() => assertInteractiveJobOwnership({ ...job, data: { ...job.data, reason: 'chat_message_created' } }))
      .toThrow(/other than proactive wakes/)
    expect(() => assertInteractiveJobOwnership({ ...job, ownership: devOwnership() })).toThrow(/Cross-environment/)
  })

  it('rejects missing, invalid, and mismatched process/channel ownership', () => {
    expect(() =>
      resolveWorkerRuntimeOwnership({
        runtimeEnvironment: 'dev',
        workerReleaseChannel: 'dev',
        workerProcessName: null,
        legacyGlobalCompatibilityEnabled: false,
        productionWorkerCutoverEnabled: false,
      })
    ).toThrow(/SARA_PROCESS_NAME/)
    expect(() =>
      resolveWorkerRuntimeOwnership({
        runtimeEnvironment: 'production',
        workerReleaseChannel: 'dev',
        workerProcessName: 'sara-core-worker-dev',
        legacyGlobalCompatibilityEnabled: false,
        productionWorkerCutoverEnabled: false,
      })
    ).toThrow(/channel\/process mismatch/)
  })

  it('keeps main disabled before the explicit production cutover', () => {
    expect(() =>
      resolveWorkerRuntimeOwnership({
        runtimeEnvironment: 'production',
        workerReleaseChannel: 'main',
        workerProcessName: 'sara-core-worker-main',
        legacyGlobalCompatibilityEnabled: false,
        productionWorkerCutoverEnabled: false,
      })
    ).toThrow(/remains disabled/)
  })

  it('accepts only the exact demo process, runtime, and release-channel tuple', () => {
    expect(demoOwnership()).toMatchObject({
      processName: 'sara-core-worker-demo',
      processRole: 'demo',
      runtimeEnvironment: 'demo',
      releaseChannel: 'demo',
      compatibilityMode: 'disabled',
    })
    expect(() =>
      resolveWorkerRuntimeOwnership({
        runtimeEnvironment: 'demo',
        workerReleaseChannel: 'dev',
        workerProcessName: 'sara-core-worker-demo',
        legacyGlobalCompatibilityEnabled: false,
        productionWorkerCutoverEnabled: false,
      })
    ).toThrow(/channel\/process mismatch/)
  })

  it('never permits the demo worker to own legacy global compatibility', () => {
    expect(() =>
      resolveWorkerRuntimeOwnership({
        runtimeEnvironment: 'demo',
        workerReleaseChannel: 'demo',
        workerProcessName: 'sara-core-worker-demo',
        legacyGlobalCompatibilityEnabled: true,
        productionWorkerCutoverEnabled: false,
      })
    ).toThrow(/Demo worker.*legacy global compatibility/)
  })

  it('preserves current dev worker ownership until production cutover', () => {
    expect(() =>
      resolveWorkerRuntimeOwnership({
        runtimeEnvironment: 'dev',
        workerReleaseChannel: 'dev',
        workerProcessName: 'sara-core-worker-dev',
        legacyGlobalCompatibilityEnabled: false,
        productionWorkerCutoverEnabled: false,
      })
    ).toThrow(/must explicitly retain legacy global compatibility/)
  })

  it('permits a distinct isolated Dev worker without transferring shared source authority', () => {
    const isolated = () =>
      resolveWorkerRuntimeOwnership({
        runtimeEnvironment: 'dev',
        workerReleaseChannel: 'dev',
        workerProcessName: 'sara-core-worker-dev-isolated',
        legacyGlobalCompatibilityEnabled: false,
        productionWorkerCutoverEnabled: false,
      })
    expect(isolated()).toMatchObject({
      processName: 'sara-core-worker-dev-isolated',
      processRole: 'dev',
      compatibilityMode: 'disabled',
    })
    expect(getInteractiveWorkerQueuePlan(isolated())).toEqual({
      aiEmployee: ['queue.dev.ai_employee.run'],
      workPlannerCoordinator: ['queue.dev.workplanner.coordinator'],
    })
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: isolated(),
        configuredQueueKeys: [],
        enabledQueueKeys: ['connector'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: false,
      })
    ).toThrow(/outside dev ownership/)
    for (const legacyGlobalCompatibilityEnabled of [true]) {
      expect(() =>
        resolveWorkerRuntimeOwnership({
          runtimeEnvironment: 'dev',
          workerReleaseChannel: 'dev',
          workerProcessName: 'sara-core-worker-dev-isolated',
          legacyGlobalCompatibilityEnabled,
          productionWorkerCutoverEnabled: false,
        })
      ).toThrow(/cannot own legacy queues/)
    }
  })

  it('enforces the dev isolated, demo non-heartbeat, and main/shared role matrices', () => {
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: devOwnership(),
        configuredQueueKeys: ['ai_employee', 'workplanner'],
        enabledQueueKeys: ['ai_employee', 'workplanner'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: false,
      })
    ).not.toThrow()
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: devOwnership(),
        configuredQueueKeys: ['ai_employee'],
        enabledQueueKeys: ['ai_employee', 'connector'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: true,
      })
    ).toThrow(/outside dev ownership/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: mainOwnership(),
        configuredQueueKeys: [],
        enabledQueueKeys: ['ai_employee', 'workplanner', 'connector'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: true,
      })
    ).not.toThrow()
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: demoOwnership(),
        configuredQueueKeys: ['ai_employee'],
        enabledQueueKeys: ['ai_employee'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: false,
      })
    ).not.toThrow()
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: demoOwnership(),
        configuredQueueKeys: ['ai_employee'],
        enabledQueueKeys: ['ai_employee', 'connector'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: true,
      })
    ).toThrow(/outside demo ownership/)
  })

  it('uses explicit per-process queue and heartbeat-lane configuration', () => {
    const allowed = {
      ownership: demoOwnership(),
      configuredQueueKeys: ['ai_employee', 'heartbeat_tick', 'artifact_render'],
      enabledQueueKeys: ['ai_employee', 'heartbeat_tick', 'artifact_render'],
      configuredHeartbeatLanes: ['artifact.render'],
      heartbeatEnabled: true,
      enabledHeartbeatLanes: ['artifact.render'],
      queueNamesByKey: {
        heartbeat_tick: 'queue.demo.heartbeat.tick.v2',
        artifact_render: 'queue.demo.heartbeat.artifact_render',
      },
    }
    expect(() => assertEnabledQueuesAllowedForWorkerRole(allowed)).not.toThrow()

    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...allowed,
        enabledQueueKeys: [...allowed.enabledQueueKeys, 'connector'],
      })
    ).toThrow(/outside demo ownership/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...allowed,
        enabledHeartbeatLanes: ['artifact.render', 'connector.fetch'],
      })
    ).toThrow(/outside demo ownership/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...allowed,
        queueNamesByKey: {
          ...allowed.queueNamesByKey,
          artifact_render: 'queue.heartbeat.artifact_render',
        },
      })
    ).toThrow(/outside demo ownership/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...allowed,
        queueNamesByKey: {
          ...allowed.queueNamesByKey,
          heartbeat_tick: 'queue.heartbeat.tick.v2',
        },
      })
    ).toThrow(/outside demo ownership/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...allowed,
        enabledQueueKeys: ['ai_employee', 'artifact_render'],
      })
    ).toThrow(/outside demo ownership/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...allowed,
        heartbeatEnabled: false,
      })
    ).toThrow(/outside demo ownership/)
  })

  it('requires every enabled Demo heartbeat queue to use its exact Demo physical namespace', () => {
    const keys = [
      'heartbeat_tick',
      'connector',
      'spam',
      'gate',
      'enrich',
      'feed',
      'asset_extract',
      'activity_aggregate',
      'object_enrich',
      'prepared_advance',
      'memory_firewall',
      'artifact_render',
    ] as const
    const kinds = [
      'tick',
      'connector',
      'spam',
      'gate',
      'enrich',
      'feed',
      'asset_extract',
      'activity_aggregate',
      'object_enrich',
      'prepared_advance',
      'memory_firewall',
      'artifact_render',
    ] as const
    const queueNamesByKey = Object.fromEntries(
      keys.map((key, index) => [key, getRuntimeHeartbeatQueueName(kinds[index], 'demo')])
    )
    const configured = {
      ownership: demoOwnership(),
      configuredQueueKeys: [...keys],
      enabledQueueKeys: [...keys],
      configuredHeartbeatLanes: [],
      heartbeatEnabled: false,
      queueNamesByKey,
    }

    expect(queueNamesByKey.prepared_advance).toBe('queue.demo.heartbeat.prepared')
    expect(() => assertEnabledQueuesAllowedForWorkerRole(configured)).not.toThrow()
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...configured,
        queueNamesByKey: {
          ...queueNamesByKey,
          prepared_advance: 'queue.heartbeat.prepared',
        },
      })
    ).toThrow(/prepared_advance:runtime-queue-name-mismatch/)
  })

  it('admits only the exact Demo Wiki input under an enabled prepared queue gate', () => {
    const configured = {
      ownership: demoOwnership(),
      configuredQueueKeys: ['prepared_advance'],
      enabledQueueKeys: ['prepared_advance'],
      configuredHeartbeatLanes: [],
      heartbeatEnabled: false,
      queueNamesByKey: {
        prepared_advance: 'queue.demo.heartbeat.prepared',
      },
    }
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...configured,
        additionalOwnedQueueNames: ['queue.demo.heartbeat.prepared.wiki'],
      })
    ).not.toThrow()
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...configured,
        additionalOwnedQueueNames: ['queue.heartbeat.prepared.wiki'],
      })
    ).toThrow(/non-demo-physical-queue/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...configured,
        enabledQueueKeys: [],
        additionalOwnedQueueNames: ['queue.demo.heartbeat.prepared.wiki'],
      })
    ).toThrow(/prepared-advance-not-enabled/)
  })

  it.each([
    ['demo', 'dispatch'],
    ['dev', 'dispatch'],
    ['demo', 'dispatch_mail'],
    ['dev', 'dispatch_mail'],
  ] as const)(
    'admits only the exact %s %s queue derived from an enabled scheduler',
    (runtime, kind) => {
      const dispatchQueue = getRuntimeHeartbeatQueueName(kind, runtime)
      const configured = {
        ownership: runtime === 'demo' ? demoOwnership() : devOwnership(),
        configuredQueueKeys: ['heartbeat_tick'],
        enabledQueueKeys: ['heartbeat_tick'],
        configuredHeartbeatLanes: ['email.gate'],
        enabledHeartbeatLanes: ['email.gate'],
        heartbeatEnabled: true,
        queueNamesByKey: { heartbeat_tick: getRuntimeHeartbeatQueueName('tick', runtime) },
        additionalOwnedQueueNames: [dispatchQueue],
      }
      expect(() => assertEnabledQueuesAllowedForWorkerRole(configured)).not.toThrow()
      expect(() =>
        assertEnabledQueuesAllowedForWorkerRole({
          ...configured,
          additionalOwnedQueueNames: [
            getRuntimeHeartbeatQueueName(kind, runtime === 'demo' ? 'dev' : 'demo'),
          ],
        })
      ).toThrow(/runtime-queue-name-mismatch/)
      expect(() =>
        assertEnabledQueuesAllowedForWorkerRole({
          ...configured,
          additionalOwnedQueueNames: [`${dispatchQueue}.unconfigured`],
        })
      ).toThrow(/runtime-queue-name-mismatch/)
      expect(() =>
        assertEnabledQueuesAllowedForWorkerRole({
          ...configured,
          heartbeatEnabled: false,
          enabledHeartbeatLanes: [],
        })
      ).toThrow(/heartbeat-dispatch-not-enabled/)
      expect(() =>
        assertEnabledQueuesAllowedForWorkerRole({
          ...configured,
          enabledQueueKeys: [],
        })
      ).toThrow(/heartbeat-dispatch-not-enabled/)
      expect(() =>
        assertEnabledQueuesAllowedForWorkerRole({
          ...configured,
          configuredQueueKeys: [],
        })
      ).toThrow(/heartbeat-dispatch-not-enabled/)
    }
  )

  it('rejects a Demo subscription whose configured queue name is outside the Demo namespace', () => {
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: demoOwnership(),
        configuredQueueKeys: ['ingest'],
        enabledQueueKeys: ['ingest'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: false,
        queueNamesByKey: { ingest: 'queue.ingest' },
      })
    ).toThrow(/ingest:non-demo-physical-queue/)
  })

  it('permits an additional heartbeat lane when that process explicitly configures it', () => {
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: devOwnership(),
        configuredQueueKeys: ['ai_employee', 'heartbeat_tick', 'connector'],
        enabledQueueKeys: ['ai_employee', 'heartbeat_tick', 'connector'],
        configuredHeartbeatLanes: ['connector.fetch'],
        heartbeatEnabled: true,
        enabledHeartbeatLanes: ['connector.fetch'],
        queueNamesByKey: {
          heartbeat_tick: 'queue.heartbeat.tick.v2',
          connector: 'queue.heartbeat.connector',
        },
      })
    ).not.toThrow()
  })

  it('owns evidence research and connector queues only at the runtime physical names', () => {
    const demoQueues = {
      ownership: demoOwnership(),
      configuredQueueKeys: ['evidence_research', 'connector'],
      enabledQueueKeys: ['evidence_research', 'connector'],
      configuredHeartbeatLanes: ['connector.fetch'],
      heartbeatEnabled: true,
      enabledHeartbeatLanes: ['connector.fetch'],
      queueNamesByKey: {
        evidence_research: 'queue.demo.evidence_research',
        connector: 'queue.demo.heartbeat.connector',
      },
    }
    expect(() => assertEnabledQueuesAllowedForWorkerRole(demoQueues)).not.toThrow()

    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...demoQueues,
        queueNamesByKey: {
          ...demoQueues.queueNamesByKey,
          evidence_research: 'queue.evidence_research',
        },
      })
    ).toThrow(/evidence_research:runtime-queue-name-mismatch/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...demoQueues,
        queueNamesByKey: {
          ...demoQueues.queueNamesByKey,
          connector: 'queue.heartbeat.connector',
        },
      })
    ).toThrow(/connector:runtime-queue-name-mismatch/)
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...demoQueues,
        enabledQueueKeys: ['evidence_research'],
      })
    ).toThrow(/heartbeat:connector\.fetch:connector-not-configured/)

    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ...demoQueues,
        ownership: devOwnership(),
        queueNamesByKey: {
          evidence_research: 'queue.evidence_research',
          connector: 'queue.heartbeat.connector',
        },
      })
    ).not.toThrow()
  })

  it('uses the configured queues and lanes for each isolated runtime', () => {
    const configured = {
      configuredQueueKeys: ['ai_employee', 'heartbeat_tick', 'artifact_render'],
      enabledQueueKeys: ['ai_employee', 'heartbeat_tick', 'artifact_render'],
      configuredHeartbeatLanes: ['artifact.render'],
      heartbeatEnabled: true,
      enabledHeartbeatLanes: ['artifact.render'],
      queueNamesByKey: {
        heartbeat_tick: 'queue.heartbeat.tick.v2',
        artifact_render: 'queue.heartbeat.artifact_render',
      },
    }
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: devOwnership(),
        ...configured,
      })
    ).not.toThrow()
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership: demoOwnership(),
        ...configured,
      })
    ).toThrow(/outside demo ownership/)
  })

  it('preserves explicit pre-cutover compatibility ownership on dev', () => {
    const ownership = devOwnership(true)
    expect(getInteractiveWorkerQueuePlan(ownership)).toEqual({
      aiEmployee: ['queue.dev.ai_employee.run', 'queue.ai_employee.run'],
      workPlannerCoordinator: ['queue.dev.workplanner.coordinator', 'queue.workplanner.run'],
    })
    expect(() =>
      assertEnabledQueuesAllowedForWorkerRole({
        ownership,
        configuredQueueKeys: ['ai_employee', 'workplanner', 'connector'],
        enabledQueueKeys: ['ai_employee', 'workplanner', 'connector'],
        configuredHeartbeatLanes: [],
        heartbeatEnabled: true,
      })
    ).not.toThrow()
  })

  it('contains interactive queues to the owning environment', () => {
    expect(getInteractiveWorkerQueuePlan(devOwnership())).toEqual({
      aiEmployee: ['queue.dev.ai_employee.run'],
      workPlannerCoordinator: ['queue.dev.workplanner.coordinator'],
    })
    expect(getInteractiveWorkerQueuePlan(mainOwnership())).toEqual({
      aiEmployee: ['queue.production.ai_employee.run'],
      workPlannerCoordinator: ['queue.production.workplanner.coordinator'],
    })
    expect(getInteractiveWorkerQueuePlan(demoOwnership())).toEqual({
      aiEmployee: ['queue.demo.ai_employee.run'],
      workPlannerCoordinator: ['queue.demo.workplanner.coordinator'],
    })
  })

  it('rejects cross-environment and payload-mismatched jobs before tenant work', () => {
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.review_center_prediction',
        data: { runtime_environment: 'demo', ingress_release_sha: release },
        ownership: devOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/Cross-environment/)
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.review_center_prediction',
        data: { runtime_environment: 'dev', ingress_release_sha: release },
        ownership: demoOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/runtime_environment mismatch/)
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.production.ai_employee.run',
        data: { runtime_environment: 'production', ingress_release_sha: release },
        ownership: devOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/Cross-environment/)
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.dev.ai_employee.run',
        data: { runtime_environment: 'production', ingress_release_sha: release },
        ownership: devOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/runtime_environment mismatch/)
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.ai_employee.run',
        data: { runtime_environment: 'demo', ingress_release_sha: release },
        ownership: devOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/Cross-environment/)
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.dev.ai_employee.run',
        data: { runtime_environment: 'dev', ingress_release_sha: release },
        ownership: demoOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/Cross-environment/)
  })

  it('accepts namespaced jobs and only explicit legacy compatibility jobs', () => {
    expect(
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.review_center_prediction',
        data: { runtime_environment: 'demo', ingress_release_sha: release },
        ownership: demoOwnership(),
        workerReleaseSha: release,
      })
    ).toMatchObject({ ingressEnvironment: 'demo', workerEnvironment: 'demo' })
    expect(
      assertInteractiveJobOwnership({
        queueName: 'queue.dev.workplanner.coordinator',
        data: { runtime_environment: 'dev', ingress_release_sha: release },
        ownership: devOwnership(),
        workerReleaseSha: 'b'.repeat(40),
      })
    ).toMatchObject({
      ingressEnvironment: 'dev',
      workerEnvironment: 'dev',
      compatibilityMode: 'disabled',
    })
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.ai_employee.run',
        data: { runtime_environment: 'production', ingress_release_sha: release },
        ownership: devOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/explicit dev compatibility/)
    expect(
      assertInteractiveJobOwnership({
        queueName: 'queue.ai_employee.run',
        data: {},
        ownership: devOwnership(true),
        workerReleaseSha: release,
      })
    ).toMatchObject({
      ingressEnvironment: null,
      compatibilityMode: 'legacy_global_app_jobs',
    })
    expect(
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.workplanner.coordinator',
        data: { runtime_environment: 'demo', ingress_release_sha: release },
        ownership: demoOwnership(),
        workerReleaseSha: 'c'.repeat(40),
      })
    ).toMatchObject({
      ingressEnvironment: 'demo',
      ingressReleaseSha: release,
      workerEnvironment: 'demo',
      workerReleaseSha: 'c'.repeat(40),
      compatibilityMode: 'disabled',
    })
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.ai_employee.run',
        data: {},
        ownership: demoOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/explicit dev compatibility/)
  })

  it('rejects missing or malformed immutable provenance on demo jobs', () => {
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.ai_employee.run',
        data: { runtime_environment: 'demo' },
        ownership: demoOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/ingress_release_sha/)
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.ai_employee.run',
        data: { runtime_environment: 'demo', ingress_release_sha: `${release}-mutable` },
        ownership: demoOwnership(),
        workerReleaseSha: release,
      })
    ).toThrow(/ingress_release_sha/)
    expect(() =>
      assertInteractiveJobOwnership({
        queueName: 'queue.demo.ai_employee.run',
        data: { runtime_environment: 'demo', ingress_release_sha: release },
        ownership: demoOwnership(),
        workerReleaseSha: 'not-a-release',
      })
    ).toThrow(/Worker release SHA/)
  })
})
