import {
  TEAM_CAPABILITIES,
  TEAM_READ_MODEL_VERSION,
  type CapabilityPresence,
  type CapabilityProducerAvailability,
  type ClaimCandidateDto,
  type ClaimCandidateProjectionSource,
  type ClaimExplanationDto,
  type CoordinationRef,
  type DelegatedWorkDto,
  type DelegatedWorkProjectionSource,
  type EmployeeMailboxDto,
  type EmployeeProjectionSource,
  type MailboxMessageProjectionSource,
  type OrderedEventTailDto,
  type ReadPageInfo,
  type RefOnlyEventProjectionSource,
  type SubprocessDetailDto,
  type SubprocessProjectionSource,
  type SubprocessTreeNodeDto,
  type TaskCoordinationDto,
  type TaskCoordinationProjectionSource,
  type TeamOverviewDto,
  TeamReadModelError,
} from './contracts'
import { canonicalReadModelJson, compareCodeUnits, sortedUniqueStrings } from './ordering'
import {
  TASK_LIVENESS_VERSION,
  classifyTaskLiveness,
  type TaskLivenessEvidence,
  type TaskLivenessProjection,
} from '../shared-work'

const COORDINATION_REF = /^[a-z][a-z0-9_]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const CLAIM_REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const ROUTING_KEY = /^[a-z0-9][a-z0-9._:-]{0,63}$/
const MAX_TASK_RELATIONS = 100
const MAX_CLAIM_FACTS = 32
const MAX_OVERVIEW_REFS = 100
const TASK_LIVENESS_EVIDENCE_KINDS = new Set([
  'active_run',
  'durable_queue',
  'claim_dispatch',
  'typed_wait',
  'monitor',
  'decision',
  'blocker',
  'deliberate_park',
  'recovery',
])

function assertRef(value: string, field: string): void {
  if (!COORDINATION_REF.test(value)) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      `${field} is not a bounded coordination ref.`
    )
  }
}

function assertTimestamp(value: string, field: string): void {
  if (
    !ISO_TIMESTAMP.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      `${field} is not a canonical ISO timestamp.`
    )
  }
}

function assertTenant(tenantId: string, sources: readonly { readonly tenantId: string }[]): void {
  if (sources.some((source) => source.tenantId !== tenantId)) {
    throw new TeamReadModelError(
      'READ_MODEL_TENANT_MISMATCH',
      'Projection sources crossed tenants.'
    )
  }
}

function dedupeExact<T>(sources: readonly T[], keyOf: (source: T) => string, field: string): T[] {
  const unique = new Map<string, { fingerprint: string; source: T }>()
  for (const source of sources) {
    const key = keyOf(source)
    const fingerprint = sourceFingerprint(source, `${field} ${key}`)
    const existing = unique.get(key)
    if (existing && existing.fingerprint !== fingerprint) {
      throw new TeamReadModelError(
        'READ_MODEL_SOURCE_CONFLICT',
        `${field} ${key} has conflicting source rows.`
      )
    }
    if (!existing) unique.set(key, { fingerprint, source })
  }
  return [...unique.values()].map(({ source }) => source)
}

function sourceFingerprint(value: unknown, field: string): string {
  try {
    return canonicalReadModelJson(value)
  } catch {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      `${field} contains an invalid JSON source value.`
    )
  }
}

function fullPageInfo(length: number): ReadPageInfo {
  return { limit: length, nextCursor: null }
}

export function projectCapabilityPresence(
  producers: readonly CapabilityProducerAvailability[] = []
): CapabilityPresence {
  const uniqueProducers = dedupeExact(
    producers,
    ({ capability, producerId }) => `${capability}\u0000${producerId}`,
    'capability producer'
  )
  return Object.fromEntries(
    TEAM_CAPABILITIES.map((capability) => [
      capability,
      uniqueProducers.some(
        (producer) =>
          producer.capability === capability &&
          producer.featureEnabled &&
          producer.authorityReady &&
          producer.producerAvailable &&
          producer.projectionReady &&
          producer.producerId.trim().length > 0
      ),
    ])
  ) as unknown as CapabilityPresence
}

function validateSubprocessGraph(
  rawSources: readonly SubprocessProjectionSource[]
): readonly SubprocessProjectionSource[] {
  const sources = dedupeExact(rawSources, ({ subprocessRef }) => subprocessRef, 'subprocess')
  const byRef = new Map(sources.map((source) => [source.subprocessRef, source]))
  for (const source of sources) {
    assertRef(source.subprocessRef, 'subprocessRef')
    assertRef(source.workRef, 'workRef')
    if (source.resultRef) assertRef(source.resultRef, 'resultRef')
    if (source.parentSubprocessRef) {
      assertRef(source.parentSubprocessRef, 'parentSubprocessRef')
      const parent = byRef.get(source.parentSubprocessRef)
      if (!parent) {
        throw new TeamReadModelError(
          'READ_MODEL_SUBPROCESS_ORPHAN',
          `Subprocess ${source.subprocessRef} has an unknown parent.`
        )
      }
      if (parent.ownerEmployeeId !== source.ownerEmployeeId) {
        throw new TeamReadModelError(
          'READ_MODEL_SUBPROCESS_OWNER_MISMATCH',
          `Subprocess ${source.subprocessRef} crossed employee ownership.`
        )
      }
    }
    if (source.deliveryState === 'delivery_blocked' && !source.deliveryBlockedReasonCode?.trim()) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Subprocess ${source.subprocessRef} omitted its delivery blocker.`
      )
    }
    if (source.deliveryState !== 'delivery_blocked' && source.deliveryBlockedReasonCode !== null) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Subprocess ${source.subprocessRef} carries a stale delivery blocker.`
      )
    }
  }

  const visiting = new Set<CoordinationRef>()
  const visited = new Set<CoordinationRef>()
  const visit = (ref: CoordinationRef): void => {
    if (visiting.has(ref)) {
      throw new TeamReadModelError(
        'READ_MODEL_SUBPROCESS_CYCLE',
        `Subprocess graph contains a cycle at ${ref}.`
      )
    }
    if (visited.has(ref)) return
    visiting.add(ref)
    const parentRef = byRef.get(ref)?.parentSubprocessRef
    if (parentRef) visit(parentRef)
    visiting.delete(ref)
    visited.add(ref)
  }
  for (const ref of byRef.keys()) visit(ref)
  return sources
}

function buildSubprocessTree(
  sources: readonly SubprocessProjectionSource[],
  parentSubprocessRef: string | null
): readonly SubprocessTreeNodeDto[] {
  return sources
    .filter((source) => source.parentSubprocessRef === parentSubprocessRef)
    .sort((left, right) => compareCodeUnits(left.subprocessRef, right.subprocessRef))
    .map((source) => ({
      kind: 'subprocess',
      subprocessRef: source.subprocessRef,
      ownerEmployeeId: source.ownerEmployeeId,
      workRef: source.workRef,
      state: source.state,
      resultRef: source.resultRef,
      deliveryState: source.deliveryState,
      deliveryBlockedReasonCode: source.deliveryBlockedReasonCode,
      children: buildSubprocessTree(sources, source.subprocessRef),
    }))
}

export function projectTeamOverview(input: {
  readonly tenantId: string
  readonly employees: readonly EmployeeProjectionSource[]
  readonly delegatedWork: readonly DelegatedWorkProjectionSource[]
  readonly subprocesses: readonly SubprocessProjectionSource[]
  readonly producers?: readonly CapabilityProducerAvailability[]
  readonly pageInfo?: ReadPageInfo
}): TeamOverviewDto {
  assertTenant(input.tenantId, [...input.employees, ...input.delegatedWork, ...input.subprocesses])
  const employees = dedupeExact(input.employees, ({ employeeId }) => employeeId, 'employee')
  const delegatedWork = dedupeExact(
    input.delegatedWork,
    ({ delegationRef }) => delegationRef,
    'delegation'
  )
  const subprocesses = validateSubprocessGraph(input.subprocesses)
  const employeeIds = new Set(employees.map(({ employeeId }) => employeeId))

  for (const employee of employees) {
    if (employee.activeWorkRefs.length > MAX_OVERVIEW_REFS) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Employee ${employee.employeeId} exceeded the active-work projection bound.`
      )
    }
    for (const activeWorkRef of employee.activeWorkRefs) assertRef(activeWorkRef, 'activeWorkRef')
  }

  for (const work of delegatedWork) {
    assertRef(work.delegationRef, 'delegationRef')
    assertRef(work.workRef, 'workRef')
    assertRef(work.parentWorkRef, 'parentWorkRef')
    if (work.resultRefs.length > MAX_OVERVIEW_REFS) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Delegated work ${work.delegationRef} exceeded the result-ref projection bound.`
      )
    }
    for (const resultRef of work.resultRefs) assertRef(resultRef, 'resultRef')
    if (!employeeIds.has(work.responsibleEmployeeId)) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Delegated work ${work.delegationRef} has no projected responsible employee.`
      )
    }
  }
  for (const subprocess of subprocesses) {
    if (!employeeIds.has(subprocess.ownerEmployeeId)) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Subprocess ${subprocess.subprocessRef} has no projected owner employee.`
      )
    }
  }

  const projectedEmployees = [...employees]
    .sort((left, right) => compareCodeUnits(left.employeeId, right.employeeId))
    .map((employee) => ({
      kind: 'employee' as const,
      employeeId: employee.employeeId,
      displayName: employee.displayName,
      roleKey: employee.roleKey,
      state: employee.state,
      activeWorkRefs: sortedUniqueStrings(employee.activeWorkRefs),
      delegatedWork: delegatedWork
        .filter(({ responsibleEmployeeId }) => responsibleEmployeeId === employee.employeeId)
        .sort((left, right) => compareCodeUnits(left.delegationRef, right.delegationRef))
        .map(
          (work): DelegatedWorkDto => ({
            kind: 'delegated_work',
            delegationRef: work.delegationRef,
            workRef: work.workRef,
            parentWorkRef: work.parentWorkRef,
            requesterEmployeeId: work.requesterEmployeeId,
            responsibleEmployeeId: work.responsibleEmployeeId,
            reviewerEmployeeId: work.reviewerEmployeeId,
            responseOwnerEmployeeId: work.responseOwnerEmployeeId,
            state: work.state,
            resultRefs: sortedUniqueStrings(work.resultRefs),
          })
        ),
      subprocesses: buildSubprocessTree(
        subprocesses.filter(({ ownerEmployeeId }) => ownerEmployeeId === employee.employeeId),
        null
      ),
    }))

  return {
    schemaVersion: TEAM_READ_MODEL_VERSION,
    tenantId: input.tenantId,
    capabilities: projectCapabilityPresence(input.producers),
    employees: projectedEmployees,
    pageInfo: input.pageInfo ?? fullPageInfo(projectedEmployees.length),
  }
}

export function projectEmployeeMailbox(input: {
  readonly tenantId: string
  readonly employeeId: string
  readonly messages: readonly MailboxMessageProjectionSource[]
  readonly pageInfo?: ReadPageInfo
}): EmployeeMailboxDto {
  assertTenant(input.tenantId, input.messages)
  const messages = dedupeExact(input.messages, ({ messageRef }) => messageRef, 'message')
  for (const message of messages) {
    assertRef(message.messageRef, 'messageRef')
    assertRef(message.conversationRef, 'conversationRef')
    if (message.relatedObjectRef) assertRef(message.relatedObjectRef, 'relatedObjectRef')
    assertTimestamp(message.createdAt, 'message.createdAt')
    if (!message.safeDisplayText.trim() || message.safeDisplayText.length > 4_000) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Message ${message.messageRef} has invalid safe display text.`
      )
    }
    if (
      message.senderEmployeeId !== input.employeeId &&
      message.recipientEmployeeId !== input.employeeId
    ) {
      throw new TeamReadModelError(
        'READ_MODEL_MAILBOX_SUBJECT_MISMATCH',
        `Message ${message.messageRef} does not belong to the requested employee mailbox.`
      )
    }
    if (message.expectsReply !== (message.replyWait !== null)) {
      throw new TeamReadModelError(
        'READ_MODEL_REPLY_WAIT_INVALID',
        `Message ${message.messageRef} has inconsistent reply-wait state.`
      )
    }
    if (message.replyWait) {
      assertRef(message.replyWait.waitRef, 'replyWait.waitRef')
      const explicitDeadline = message.replyWait.deadlineAt
      if (
        message.replyWait.escalation !== 'notify' ||
        (explicitDeadline !== null &&
          (!ISO_TIMESTAMP.test(explicitDeadline) ||
            Number.isNaN(Date.parse(explicitDeadline)) ||
            new Date(explicitDeadline).toISOString() !== explicitDeadline))
      ) {
        throw new TeamReadModelError(
          'READ_MODEL_REPLY_WAIT_INVALID',
          `Message ${message.messageRef} has a malformed explicit deadline or escalation.`
        )
      }
    }
    if (
      message.deliveryState === 'delivery_blocked' &&
      !message.deliveryBlockedReasonCode?.trim()
    ) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Message ${message.messageRef} omitted its delivery blocker.`
      )
    }
    if (
      message.deliveryState !== 'delivery_blocked' &&
      message.deliveryBlockedReasonCode !== null
    ) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Message ${message.messageRef} carries a stale delivery blocker.`
      )
    }
  }
  const conversationRefs = sortedUniqueStrings(
    messages.map(({ conversationRef }) => conversationRef)
  )
  const conversations = conversationRefs.map((conversationRef) => {
    const conversationMessages = messages
      .filter((message) => message.conversationRef === conversationRef)
      .sort((left, right) =>
        compareCodeUnits(
          `${left.createdAt}\u0000${left.messageRef}`,
          `${right.createdAt}\u0000${right.messageRef}`
        )
      )
    return {
      conversationRef,
      participantEmployeeIds: sortedUniqueStrings(
        conversationMessages.flatMap(({ senderEmployeeId, recipientEmployeeId }) => [
          senderEmployeeId,
          recipientEmployeeId,
        ])
      ),
      messages: conversationMessages.map(
        ({ tenantId: _tenantId, conversationRef: _conversationRef, ...message }) => message
      ),
    }
  })
  return {
    schemaVersion: TEAM_READ_MODEL_VERSION,
    tenantId: input.tenantId,
    employeeId: input.employeeId,
    conversations,
    pageInfo: input.pageInfo ?? fullPageInfo(conversations.length),
  }
}

export function projectTaskCoordination(
  source: TaskCoordinationProjectionSource
): TaskCoordinationDto {
  assertRef(source.taskRef, 'taskRef')
  for (const [field, values] of [
    ['delegatedChildRefs', source.delegatedChildRefs],
    ['subprocessRefs', source.subprocessRefs],
    ['waits', source.waits],
    ['results', source.results],
    ['dependencies', source.dependencies],
    ['completionBlockers', source.completionBlockers],
    ['claimBlockers', source.claimBlockers],
    ['liveness.evidence', source.liveness.evidence],
  ] as const) {
    if (values.length > MAX_TASK_RELATIONS) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        `Task ${source.taskRef} exceeded the ${field} projection bound.`
      )
    }
  }
  const waits = dedupeExact(source.waits, ({ waitRef }) => waitRef, 'wait').sort((left, right) =>
    compareCodeUnits(left.waitRef, right.waitRef)
  )
  const results = dedupeExact(source.results, ({ resultRef }) => resultRef, 'result').sort(
    (left, right) => compareCodeUnits(left.resultRef, right.resultRef)
  )
  const dependencies = dedupeExact(
    source.dependencies,
    ({ dependencyRef }) => dependencyRef,
    'dependency'
  ).sort((left, right) => compareCodeUnits(left.dependencyRef, right.dependencyRef))
  const blockers = (values: TaskCoordinationProjectionSource['completionBlockers']) =>
    dedupeExact(values, ({ code, ref }) => `${code}\u0000${ref}`, 'blocker').sort((left, right) =>
      compareCodeUnits(`${left.code}\u0000${left.ref}`, `${right.code}\u0000${right.ref}`)
    )

  for (const ref of [
    ...source.delegatedChildRefs,
    ...source.subprocessRefs,
    ...waits.map(({ waitRef }) => waitRef),
    ...results.map(({ resultRef }) => resultRef),
    ...dependencies.map(({ dependencyRef }) => dependencyRef),
    ...source.completionBlockers.map(({ ref }) => ref),
    ...source.claimBlockers.map(({ ref }) => ref),
  ]) {
    assertRef(ref, 'task coordination ref')
  }
  if (source.review) {
    assertRef(source.review.reviewRef, 'reviewRef')
    for (const ref of source.review.blockerRefs) assertRef(ref, 'review.blockerRef')
  }
  const liveness = projectTaskLiveness(
    source.liveness,
    source.tenantId,
    source.taskRef,
    source.responsibleEmployeeId
  )
  return {
    ...source,
    delegatedChildRefs: sortedUniqueStrings(source.delegatedChildRefs),
    subprocessRefs: sortedUniqueStrings(source.subprocessRefs),
    waits,
    results,
    dependencies,
    review: source.review
      ? { ...source.review, blockerRefs: sortedUniqueStrings(source.review.blockerRefs) }
      : null,
    completionBlockers: blockers(source.completionBlockers),
    claimBlockers: blockers(source.claimBlockers),
    liveness,
    schemaVersion: TEAM_READ_MODEL_VERSION,
  }
}

function projectTaskLiveness(
  source: TaskLivenessProjection,
  tenantId: string,
  taskRef: CoordinationRef,
  responsibleEmployeeId: string
): TaskLivenessProjection {
  if (source.schemaVersion !== TASK_LIVENESS_VERSION) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Task liveness source has an unsupported schema version.'
    )
  }
  if (source.tenantId !== tenantId) {
    throw new TeamReadModelError(
      'READ_MODEL_TENANT_MISMATCH',
      'Task liveness source crossed tenants.'
    )
  }
  if (source.taskRef !== taskRef) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Task liveness source does not match the task projection.'
    )
  }
  if (
    !source.responsibleEmployeeId.trim() ||
    source.responsibleEmployeeId !== responsibleEmployeeId
  ) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Task liveness source does not match the task coordination owner.'
    )
  }
  assertRef(source.responsibilityRef, 'liveness.responsibilityRef')
  assertTimestamp(source.observedAt, 'liveness.observedAt')
  if (
    !Number.isSafeInteger(source.mandateVersion) ||
    source.mandateVersion < 1 ||
    !source.responsibleEmployeeId.trim()
  ) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Task liveness source has an invalid responsibility mandate.'
    )
  }

  const evidence = dedupeExact(
    source.evidence,
    ({ kind, ref }) => `${kind}\u0000${ref}`,
    'liveness evidence'
  ).sort((left, right) =>
    compareCodeUnits(`${left.kind}\u0000${left.ref}`, `${right.kind}\u0000${right.ref}`)
  )
  const observedAt = Date.parse(source.observedAt)
  for (const item of evidence) {
    if (!TASK_LIVENESS_EVIDENCE_KINDS.has(item.kind)) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Task liveness evidence has an unsupported kind.'
      )
    }
    assertRef(item.ref, 'liveness.evidence.ref')
    if (item.kind === 'deliberate_park') {
      assertRef(item.reasonRef, 'liveness.evidence.reasonRef')
      assertTimestamp(item.reevaluateAt, 'liveness.evidence.reevaluateAt')
      if (Date.parse(item.reevaluateAt) <= observedAt) {
        throw new TeamReadModelError(
          'READ_MODEL_INVALID_SOURCE',
          'Deliberate park evidence is missing a future reevaluation.'
        )
      }
    } else if (item.reasonRef !== null || item.reevaluateAt !== null) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Only deliberate park evidence may carry a reason or reevaluation.'
      )
    }
  }
  if (source.terminal && evidence.length > 0) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Terminal task liveness must not retain continuation evidence.'
    )
  }
  if (classifyTaskLiveness(source.terminal, evidence) !== source.state) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Task liveness state does not match its continuation evidence.'
    )
  }
  return { ...source, evidence: evidence as readonly TaskLivenessEvidence[] }
}

export function projectSubprocessDetail(input: {
  readonly tenantId: string
  readonly subprocessRef: string
  readonly sources: readonly SubprocessProjectionSource[]
  readonly requesterEmployeeId: string
  readonly responseOwnerEmployeeId: string
}): SubprocessDetailDto {
  assertTenant(input.tenantId, input.sources)
  assertRef(input.subprocessRef, 'subprocessRef')
  const sources = validateSubprocessGraph(input.sources)
  const target = sources.find(({ subprocessRef }) => subprocessRef === input.subprocessRef)
  if (!target) {
    throw new TeamReadModelError(
      'READ_MODEL_NOT_FOUND',
      'Subprocess is not visible in this tenant.'
    )
  }
  if (input.responseOwnerEmployeeId !== target.ownerEmployeeId) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Subprocess result routing must terminate at its owning employee.'
    )
  }
  const node = buildSubprocessTree(sources, target.parentSubprocessRef).find(
    ({ subprocessRef }) => subprocessRef === input.subprocessRef
  )
  if (!node) {
    throw new TeamReadModelError('READ_MODEL_INVALID_SOURCE', 'Subprocess tree could not be built.')
  }
  return {
    schemaVersion: TEAM_READ_MODEL_VERSION,
    tenantId: input.tenantId,
    subprocess: node,
    requesterEmployeeId: input.requesterEmployeeId,
    responseOwnerEmployeeId: input.responseOwnerEmployeeId,
    reportingLine: [
      { kind: 'subprocess', ref: target.subprocessRef },
      { kind: 'employee', employeeId: target.ownerEmployeeId },
      { kind: 'response_owner', employeeId: input.responseOwnerEmployeeId },
    ],
  }
}

export function projectClaimExplanation(input: {
  readonly tenantId: string
  readonly employeeId: string
  readonly capabilityAvailable: boolean
  readonly candidates: readonly ClaimCandidateProjectionSource[]
  readonly pageInfo?: ReadPageInfo
}): ClaimExplanationDto {
  assertTenant(input.tenantId, input.candidates)
  const candidates = dedupeExact(input.candidates, ({ taskRef }) => taskRef, 'claim candidate')
    .map((candidate): ClaimCandidateDto => {
      assertRef(candidate.taskRef, 'taskRef')
      assertTimestamp(candidate.expectedUpdatedAt, 'claim.expectedUpdatedAt')
      if (candidate.dueAt !== null) assertTimestamp(candidate.dueAt, 'claim.dueAt')
      if (
        !Number.isInteger(candidate.priority) ||
        candidate.priority < 0 ||
        candidate.priority > 100
      ) {
        throw new TeamReadModelError(
          'READ_MODEL_INVALID_SOURCE',
          `Claim candidate ${candidate.taskRef} has an invalid priority.`
        )
      }
      for (const [field, values, pattern] of [
        ['routingKeys', candidate.routingKeys, ROUTING_KEY],
        ['eligibilityReasons', candidate.eligibilityReasons, CLAIM_REASON_CODE],
        ['blockingReasons', candidate.blockingReasons, CLAIM_REASON_CODE],
      ] as const) {
        if (values.length > MAX_CLAIM_FACTS || values.some((value) => !pattern.test(value))) {
          throw new TeamReadModelError(
            'READ_MODEL_INVALID_SOURCE',
            `Claim candidate ${candidate.taskRef} has invalid or unbounded ${field}.`
          )
        }
      }
      if (candidate.employeeId !== input.employeeId) {
        throw new TeamReadModelError(
          'READ_MODEL_INVALID_SOURCE',
          `Claim candidate ${candidate.taskRef} belongs to a different employee.`
        )
      }
      return {
        kind: 'shared_work_candidate',
        taskRef: candidate.taskRef,
        routingKeys: sortedUniqueStrings(candidate.routingKeys),
        eligibilityReasons: sortedUniqueStrings(candidate.eligibilityReasons),
        blockingReasons: sortedUniqueStrings(candidate.blockingReasons),
        priority: candidate.priority,
        dueAt: candidate.dueAt,
        expectedUpdatedAt: candidate.expectedUpdatedAt,
        claimAvailable: input.capabilityAvailable && candidate.blockingReasons.length === 0,
      }
    })
    .sort((left, right) => compareCodeUnits(left.taskRef, right.taskRef))
  return {
    schemaVersion: TEAM_READ_MODEL_VERSION,
    tenantId: input.tenantId,
    employeeId: input.employeeId,
    capabilityAvailable: input.capabilityAvailable,
    candidates,
    pageInfo: input.pageInfo ?? fullPageInfo(candidates.length),
  }
}

export function projectOrderedEventTail(input: {
  readonly tenantId: string
  readonly afterSequence: number
  readonly events: readonly RefOnlyEventProjectionSource[]
}): OrderedEventTailDto {
  assertTenant(input.tenantId, input.events)
  const bySequence = new Map<number, RefOnlyEventProjectionSource>()
  const sequenceByEventId = new Map<string, number>()
  for (const event of input.events) {
    if (event.sequence <= input.afterSequence) continue
    assertRef(event.subjectRef, 'event.subjectRef')
    assertTimestamp(event.occurredAt, 'event.occurredAt')
    const priorSequence = sequenceByEventId.get(event.eventId)
    if (priorSequence !== undefined && priorSequence !== event.sequence) {
      throw new TeamReadModelError(
        'READ_MODEL_EVENT_CONFLICT',
        'Event ID appeared at different sequences.'
      )
    }
    sequenceByEventId.set(event.eventId, event.sequence)
    const existing = bySequence.get(event.sequence)
    if (
      existing &&
      sourceFingerprint(existing, 'event replay') !== sourceFingerprint(event, 'event replay')
    ) {
      throw new TeamReadModelError('READ_MODEL_EVENT_CONFLICT', 'Sequence has conflicting events.')
    }
    bySequence.set(event.sequence, event)
  }
  const events = [...bySequence.values()].sort((left, right) => left.sequence - right.sequence)
  events.forEach((event, index) => {
    if (event.sequence !== input.afterSequence + index + 1) {
      throw new TeamReadModelError('READ_MODEL_EVENT_GAP', 'Ordered event tail contains a gap.')
    }
  })
  return {
    schemaVersion: TEAM_READ_MODEL_VERSION,
    tenantId: input.tenantId,
    afterSequence: input.afterSequence,
    events: events.map(({ tenantId: _tenantId, ...event }) => event),
    nextAfterSequence: events.at(-1)?.sequence ?? input.afterSequence,
  }
}
