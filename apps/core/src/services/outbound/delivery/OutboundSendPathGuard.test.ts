import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type QueryResult } from 'kysely'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import { createSdkHost } from '../../../ai-employees/canonical/sdk/sdkHost'
import { codeModeSafetyProfile } from '../../../ai-employees/canonical/sdk/sdkSurface'
import { resolveCanonicalAgentToolSurface } from '../../../ai-employees/canonical/tools/surfaces/resolver'

const sourceExtensions = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i
const testFile = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i
const allowedProviderPath = 'services/OutboundSendService.ts'

function providerSendCalls(source: string): string[] {
  const calls: string[] = []
  const providerMethods = /\b(?:messages|drafts)\s*\.\s*send\s*\(|\b(?:nodemailer|createTransport)\b/g
  for (const match of source.matchAll(providerMethods)) calls.push(match[0])

  const graphApiPost = /\.api\s*\(\s*(['"`])([\s\S]*?)\1\s*\)\s*\.post\s*\(/g
  for (const match of source.matchAll(graphApiPost)) {
    if (/\/(?:sendMail|send|reply|forward)(?:[?#]|$)/i.test(match[2])) calls.push(match[0])
  }
  return calls
}

function findSourceFiles(sourceRoot: string, matches: (source: string) => boolean): string[] {
  const findings: string[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        visit(absolute)
      } else if (entry.isFile() && sourceExtensions.test(entry.name) && !testFile.test(entry.name)) {
        if (matches(readFileSync(absolute, 'utf8'))) {
          findings.push(path.relative(sourceRoot, absolute).split(path.sep).join('/'))
        }
      }
    }
  }
  visit(sourceRoot)
  return findings.sort()
}

const findProviderSendFiles = (sourceRoot: string) =>
  findSourceFiles(sourceRoot, source => providerSendCalls(source).length > 0)
const findQueueWriters = (sourceRoot: string) =>
  findSourceFiles(sourceRoot, source => /\bINSERT\s+INTO\s+(?:public\.)?outbound_send\b|\.insertInto\(\s*['"]outbound_send['"]/i.test(source))
const findClickIssuers = (sourceRoot: string) =>
  findSourceFiles(sourceRoot, source => /\brunWithHumanSendClick\s*\(/.test(source))

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../')
const fixtureRoots: string[] = []
afterAll(() => { for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true }) })

describe('outbound provider send ownership', () => {
  it('keeps provider send calls in OutboundSendService only', () => {
    expect(findProviderSendFiles(sourceRoot)).toEqual([allowedProviderPath])
  })

  it('keeps new send rows and click issuance on their canonical paths', () => {
    expect(findQueueWriters(sourceRoot), 'outbound send row writers')
      .toEqual(['services/outbound/drafts/OutboundDraftService.ts'])
    expect(findClickIssuers(sourceRoot), 'human click issuers').toEqual(['routes/outbound-send.ts'])
  })

  it('detects a provider send added elsewhere without treating the internal route as a provider', () => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'outbound-send-path-guard-'))
    fixtureRoots.push(fixture)
    const fixtureSrc = path.join(fixture, 'apps/core/src')
    mkdirSync(path.join(fixtureSrc, 'services'), { recursive: true })
    writeFileSync(path.join(fixtureSrc, allowedProviderPath), 'await gmail.users.messages.send({})')
    writeFileSync(path.join(fixtureSrc, 'internalRoute.ts'), "fetch('/api/outbound/send')")
    writeFileSync(path.join(fixtureSrc, 'otherMailer.ts'), "await graph.api('/me/sendMail').post({})")

    expect(findProviderSendFiles(fixtureSrc)).toEqual(['otherMailer.ts', allowedProviderPath].sort())
  })
})

describe('outbound send availability at the agent and closed Code Mode boundaries', () => {
  it.each(['chat', 'task', 'routine', 'mail_routine'] as const)('keeps delivery off the %s tool surface', sourceType => {
    const { tools } = resolveCanonicalAgentToolSurface({ sourceType, capabilities: { hasActiveUser: true } })
    const names = tools.map(tool => tool.name)
    expect(names).not.toContain('email_send')
    expect(names).not.toContain('email.send')
  })

  it('refuses delivery at the real closed Code Mode host with zero adapter dispatches', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const userId = '00000000-0000-4000-8000-000000000002'
    const agentId = '00000000-0000-4000-8000-000000000005'
    const runtime = {
      sessionId: '00000000-0000-4000-8000-000000000006',
      runId: '00000000-0000-4000-8000-000000000007',
      chatThreadId: '00000000-0000-4000-8000-000000000008',
      chatTurnId: '00000000-0000-4000-8000-000000000009',
    }
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      async executeQuery<R>({ sql, parameters }: CompiledQuery): Promise<QueryResult<R>> {
        const fixture = (rows: object[]) => ({ rows: rows as R[] })
        expect(sql, 'closed Code Mode host must only read authority').toMatch(/^\s*select\b/i)
        if (sql.includes('"platform_admins"')) return fixture([])
        if (sql.includes('"user_roles"')) return fixture([{ tenant_id: tenantId, role: 'user' }])
        if (sql.includes('from "tenant"')) return fixture([{ id: tenantId }])
        if (sql.includes('"agent_session_run"')) {
          for (const id of [tenantId, userId, agentId, ...Object.values(runtime)]) expect(parameters).toContain(id)
          return fixture([{ tool_scope_snapshot_json: {
            schema: 'canonical_agent_tool_scope_snapshot.v1',
            source_type: 'chat',
            tools: ['calculate', 'get_my_capabilities', 'workspace_read', 'email.send']
              .map(name => ({ name, status: 'available' })),
            withheld_tools: [],
          } }])
        }
        if (sql.includes('FROM user_profiles AS profile')) return fixture([{ settings_time_zone: 'Europe/Vienna' }])
        throw new Error(`Unexpected SQL for TEST Code Mode host: ${sql}`)
      },
      async *streamQuery() { throw new Error('Unexpected query stream in closed Code Mode test') },
    })
    const db = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: connection => new PostgresIntrospector(connection),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const executeTool = vi.fn(async () => { throw new Error('Unexpected adapter dispatch in closed Code Mode test') })
    try {
      await db.transaction().execute(async db => {
        const host = await createSdkHost({
          db, input: { tenantId, userId, agentId, runtime, toolName: 'workspace_read', payload: {} },
        }, { executeTool }, { profile: codeModeSafetyProfile })
        const signal = new AbortController().signal
        expect(host.tools).toContain('calculate')
        expect(host.tools).not.toContain('email.send')
        await expect(host.call('email.send', {}, signal)).rejects.toThrow('SDK_OPERATION_UNAVAILABLE')
        expect(executeTool, 'closed Code Mode host dispatches').not.toHaveBeenCalled()
      })
    } finally {
      await db.destroy()
    }
  })
})
