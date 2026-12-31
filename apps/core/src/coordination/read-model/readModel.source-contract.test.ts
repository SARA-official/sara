import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const PRODUCTION_FILES = [
  'contracts.ts',
  'fixtures.ts',
  'index.ts',
  'ordering.ts',
  'ports.ts',
  'projectors.ts',
  'service.ts',
  'taskResponsibilityReadModel.ts',
]

function source(file: string): string {
  return readFileSync(resolve(__dirname, file), 'utf8')
}

describe('P20 team coordination read-model foundation source boundary', () => {
  it.each(PRODUCTION_FILES)(
    '%s has no route, persistence, runtime, event producer, or UI wiring',
    (file) => {
      expect(source(file)).not.toMatch(
        /from ['"][^'"]*(?:fastify|routes|runtime|heartbeat|events|config\/database|kysely|apps\/web)[^'"]*['"]/i
      )
      expect(source(file)).not.toMatch(
        /insertInto|updateTable|deleteFrom|emitRuntimeEvent|registerRoute/
      )
    }
  )

  it('exposes no raw model internals or credential-bearing fields', () => {
    const contracts = source('contracts.ts')
    expect(contracts).not.toMatch(
      /rawPrompt|systemPrompt|chainOfThought|reasoningTrace|credential|accessToken|secretValue/
    )
    expect(contracts).toContain('safeDisplayText')
  })

  it('keeps capability flags derived from producer availability and false by default', () => {
    const projectors = source('projectors.ts')
    expect(projectors).toContain('producerAvailable')
    expect(projectors).toContain('producers: readonly CapabilityProducerAvailability[] = []')
    expect(projectors).not.toMatch(/reservedEvent|featureFlagEnabled/)
    expect(projectors).toContain('producer.featureEnabled')
    expect(projectors).toContain('producer.authorityReady')
    expect(projectors).toContain('producer.projectionReady')
  })

  it('keeps canonical ordering locale-independent and every unbuilt read-model subject unregistered', () => {
    for (const file of PRODUCTION_FILES) {
      expect(source(file)).not.toContain('localeCompare')
    }
    // `agent-coordination-read-model.ts` registers each subject through its own
    // independent Fastify plugin function (see that file), so this invariant is enforced per
    // subject rather than by a single whole-module reference: `server.ts` may reference the module
    // once a subject's own canonical store adapter is built, real, and verified, but never before.
    //
    // `subprocess` and `employee_mailbox` cleared that bar. Their canonical stores and real,
    // tenant-scoped, admin-gated adapters are registered independently in `server.ts`.
    // `agent_subprocess_dispatch` / `agent_subprocess_result` are
    // real tables in the committed baseline schema (`database/schema-v1/schema.sql`, not a draft
    // migration), and `coreengine/subprocessReadModelAdapter.ts` is a real, tenant-scoped,
    // admin-gated `TeamReadModelSourcePort`/`TeamReadAuthorizationPort` pair backed by it.
    // `server.ts` registers `subprocessReadModelRoutes` with that adapter, so `subprocess` is
    // removed from this list. `agent_coordination_message` and its reply-wait table likewise back
    // `coreengine/mailboxReadModelAdapter.ts`, so employee_mailbox is also no longer absent.
    // `task_responsibility` has a narrow canonical mandate-row reader. It does not stand in for
    // the full task-coordination/liveness source, so `task_coordination` remains unregistered.
    // `team_overview` and `claim_explanation` still have no canonical store adapter and must stay
    // out.
    const server = readFileSync(resolve(__dirname, '../../server.ts'), 'utf8')
    for (const subjectRegistration of [
      'teamOverviewReadModelRoutes',
      'taskCoordinationReadModelRoutes',
      'claimExplanationReadModelRoutes',
      'agentCoordinationReadModelRoutes',
    ]) {
      expect(server).not.toContain(subjectRegistration)
    }
    expect(server).toContain('subprocessReadModelRoutes')
    expect(server).toContain('employeeMailboxReadModelRoutes')
    expect(server).toContain('taskResponsibilityReadModelRoutes')
  })

  it('composes event reconnect with the canonical P08 route and defines no duplicate event route', () => {
    const contracts = source('contracts.ts')
    expect(contracts).toContain("eventTail: '/api/agent-sessions/:sessionId/events'")
    expect(contracts).toContain("TEAM_EVENT_TAIL_QUERY_KEYS = ['since', 'limit']")
    const p20Route = readFileSync(
      resolve(__dirname, '../../routes/agent-coordination-read-model.ts'),
      'utf8'
    )
    expect(p20Route).not.toContain('/api/agent-sessions/:sessionId/events')
    expect(p20Route).not.toContain("fastify.get('/events")
  })

  it('provides fixture builders only as a design handoff, without claiming UI acceptance', () => {
    const fixtures = source('fixtures.ts')
    expect(fixtures).toContain('do not constitute UI acceptance')
    expect(fixtures).toContain('buildTeamOverviewFixture')
    expect(fixtures).toContain('buildEmployeeMailboxFixture')
    expect(fixtures).toContain('buildTaskCoordinationFixture')
  })
})
