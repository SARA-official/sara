import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const coreRoot = join(__dirname, '..')
const service = readFileSync(join(__dirname, 'AgentSessionService.ts'), 'utf8')
const operatorRoute = readFileSync(join(coreRoot, 'routes/agent-runtime.ts'), 'utf8')
const taskRoute = readFileSync(join(coreRoot, 'routes/tasks.ts'), 'utf8')
const sessionRepository = readFileSync(join(coreRoot, 'db/repositories/agentSession.ts'), 'utf8')
const tenantRepositoryBase = readFileSync(join(coreRoot, 'db/base.ts'), 'utf8')

function sourceBody(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start)
  const endIndex = source.indexOf(end, startIndex)
  expect(startIndex).toBeGreaterThan(-1)
  expect(endIndex).toBeGreaterThan(startIndex)
  return source.slice(startIndex, endIndex)
}

function methodBody(start: string, end: string): string {
  return sourceBody(service, start, end)
}

describe('AgentSessionService CoreEngine no-bypass compatibility boundary', () => {
  it('retires the legacy model loop and delegates its compatibility entry point to the canonical strategy', () => {
    const processSession = methodBody('  async processSession(', '  async processDueSessions(')

    expect(processSession).toContain('resolveRunnableAgentLoopVersionId(')
    expect(processSession).toContain('return getAgentLoopStrategy(versionId).execute({')
    expect(processSession).not.toContain('taskslabService.evaluateTask(')
    expect(processSession).not.toContain('coreEngine.execute(')
    expect(processSession).not.toContain('createAsk(')
    expect(processSession).not.toContain('WaitRequestService')
  })

  it('fails closed without tenant context or canonical strategy availability and has no native fallback', () => {
    const processSession = methodBody('  async processSession(', '  async processDueSessions(')

    expect(processSession).toContain("throw new OperationError('Tenant context is required'")
    expect(processSession).toContain('getProcessSessionIdentityForSessionService({ tenantId }, sessionId)')
    const identityRead = sourceBody(sessionRepository,
      'export function getProcessSessionIdentityForSessionService(',
      'export function listTaskLivenessSessionsPageForSessionService(')
    expect(identityRead).toContain("tenantSelect(scope, 'agent_session')")
    expect(identityRead).toContain(".where('id', '=', sessionId)")
    const tenantSelect = sourceBody(tenantRepositoryBase,
      'export function tenantSelect<', 'export function tenantUpdate<')
    expect(tenantSelect).toContain('const condition = tenantCondition(scope, table)')
    expect(tenantSelect).toContain('return query.where(condition)')
    const tenantCondition = sourceBody(tenantRepositoryBase,
      'function tenantCondition(', 'export function tenantSelect<')
    expect(tenantCondition).toContain('!scope.tenantId || scope.tenantId !== scope.tenantId.trim()')
    expect(tenantCondition).toContain('sql.ref(`${table}.tenant_id`)} = ${scope.tenantId}')
    expect(processSession).toContain(
      'resolveRunnableAgentLoopVersionId(session.agent_loop_version)'
    )
    expect(processSession).not.toContain('catch (')
    expect(processSession).not.toContain('isTaskSessionsCanonicalLoopEnabledForTenant')
  })

  it('keeps the only AgentSessionService Ask writer recovery-only', () => {
    expect(service).not.toContain('async createAsk(params:')
    expect(service.match(/this\.createAskInTransaction\(/g)).toHaveLength(1)
    expect(service).toContain('async createRecoveryAskInTransaction(')
    expect(service).toContain('Recovery-only persistence seam')
  })
})

describe('task and operator runtime entry points', () => {
  it('routes operator processing through the one canonical compatibility facade for every tenant', () => {
    expect(operatorRoute).toContain(
      "return agentSessionService.processSession(sessionId, tenantId, 'manual')"
    )
    expect(operatorRoute).not.toContain('isTaskSessionsCanonicalLoopEnabledForTenant')
    expect(operatorRoute).not.toContain('getAgentLoopStrategy')
  })

  it('routes every resolved task Ask through canonical re-entry without a legacy processSession fallback', () => {
    expect(taskRoute).toContain(
      'await processAiEmployeeRuntimeReentry({ tenantId: params.tenantId })'
    )
    expect(taskRoute).not.toContain('agentSessionService.processSession(')
    expect(taskRoute).not.toContain('isTaskSessionsCanonicalLoopEnabledForTenant')
    expect(taskRoute).toContain('The sessions are already due (`next_recheck_at = now`)')
  })
})
