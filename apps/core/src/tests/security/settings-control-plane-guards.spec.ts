import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../repositoryPath'

const routes = repositoryPath('apps/core/src/routes')
const coreSrc = path.resolve(routes, '..')

async function source(file: string): Promise<string> {
  return readFile(path.join(routes, file), 'utf8')
}

async function productionTypeScriptFiles(directory: string): Promise<string[]> {
  const files: string[] = []
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await productionTypeScriptFiles(absolute)))
    else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !/\.(?:spec|test)\.ts$/u.test(entry.name)
    ) {
      files.push(absolute)
    }
  }
  return files.sort()
}

function routeRegistrationHas(sourceText: string, route: string, guard: string): boolean {
  const at = sourceText.indexOf(`'${route}'`)
  if (at < 0) return false
  return sourceText.slice(at, at + 800).includes(guard)
}

describe('settings control-plane route guards', () => {
  it('keeps full platform diagnostics behind platform authority', async () => {
    const heartbeat = await source('heartbeat-health.ts')
    const telegram = await source('integrations-telegram.ts')
    const processes = await source('processes.ts')
    for (const route of ['/api/heartbeat/health', '/api/heartbeat/system']) {
      expect(routeRegistrationHas(heartbeat, route, 'requirePlatformDiagnostics')).toBe(true)
    }
    expect(
      routeRegistrationHas(
        telegram,
        '/api/integrations/telegram/health',
        'requirePlatformDiagnostics'
      )
    ).toBe(true)
    expect(
      routeRegistrationHas(processes, '/api/processes/overview', 'requirePlatformDiagnostics')
    ).toBe(true)
  })

  it('distinguishes read, manage, publish, evaluation, and process capabilities', async () => {
    const runtime = await source('ai-runtime-profiles.ts')
    const taskPrompt = await source('task-prompt.ts')
    const modules = await source('settings-modules.ts')
    const agentRuntime = await source('agent-runtime.ts')
    expect(
      routeRegistrationHas(runtime, '/api/ai-runtime/profiles', 'requireWorkspaceAiRuntimeRead')
    ).toBe(true)
    expect(
      routeRegistrationHas(runtime, '/api/ai-runtime/bindings', 'requireWorkspaceAiRuntimeRead')
    ).toBe(true)
    expect(
      routeRegistrationHas(taskPrompt, '/api/system/task-prompt', 'requireWorkspacePromptRead')
    ).toBe(true)
    expect(
      routeRegistrationHas(
        taskPrompt,
        '/api/system/task-prompt/publish',
        'requireWorkspacePromptPublish'
      )
    ).toBe(true)
    expect(routeRegistrationHas(modules, '/api/settings/modules', 'requireAuth')).toBe(true)
    expect(
      routeRegistrationHas(
        agentRuntime,
        '/api/system/agent-runtime/process/:sessionId',
        'requireWorkspaceRuntimeProcess'
      )
    ).toBe(true)
  })
})

describe('tenant provider egress adoption', () => {
  it('keeps compatible-provider SDK clients on the protected transport', async () => {
    const sdkCallers = [
      'services/AIService.ts',
      'capabilities/CapabilityReasoningService.ts',
      'services/KnowledgeGenerationService.ts',
      'services/KnowledgeEmbeddingBatchService.ts',
      'services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService.ts',
    ]
    for (const file of sdkCallers) {
      const text = await readFile(path.join(coreSrc, file), 'utf8')
      expect(text, file).toContain('createProtectedProviderFetch')
    }

    const directCallers: Array<[string, string]> = [
      ['ai-runtime/gateway/ProviderClientDispatcher.ts', 'providerFetch'],
      ['services/ApiKeyService.ts', 'createProtectedProviderFetch'],
      ['services/KnowledgeEmbeddingService.ts', 'providerFetch'],
      ['services/prepared-work/PreparedEmbeddingService.ts', 'providerFetch'],
    ]
    for (const [file, boundary] of directCallers) {
      const text = await readFile(path.join(coreSrc, file), 'utf8')
      expect(text, file).toContain(boundary)
    }
  })
})

describe('migration-owned settings schema', () => {
  it('keeps schema DDL out of every production request-path module', async () => {
    const findings: string[] = []
    for (const root of ['routes', 'services', 'settings']) {
      for (const file of await productionTypeScriptFiles(path.join(coreSrc, root))) {
        const text = await readFile(file, 'utf8')
        if (/\b(?:ALTER|CREATE|DROP)\s+(?:TABLE|INDEX)\b|\bADD\s+COLUMN\b/iu.test(text)) {
          findings.push(path.relative(coreSrc, file))
        }
      }
    }
    expect(findings).toEqual([])

    for (const file of ['services/ModuleSettingsService.ts', 'services/StartService.ts']) {
      const text = await readFile(path.join(coreSrc, file), 'utf8')
      expect(text, file).not.toContain('information_schema.columns')
    }

    const migration = await readFile(
      repositoryPath('database/archive/core-ts-chain-2026-05/migrations/20260421_tenant_settings_modules_v1.ts'),
      'utf8'
    )
    expect(migration).toContain('ALTER TABLE tenant')
    expect(migration).toContain('ADD COLUMN settings JSONB')
  }, 120_000)
})
