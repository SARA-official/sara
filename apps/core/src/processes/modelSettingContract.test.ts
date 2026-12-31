import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AIModelGateway } from '../ai-runtime/gateway/AIModelGateway'
import { runtimeProfileResolver } from '../ai-runtime/profiles'
import { AI_WORKLOAD_CATALOG, type AIWorkloadKey } from '../ai-runtime/workloads/catalog'
import type { AIWorkloadDefinition } from '../ai-runtime/workloads/types'
import { FUNCTION_DEFINITIONS } from '../services/ProcessCatalogService'
import { DEFAULT_MODEL_WORKLOAD, workloadSettingKey } from './modelWork'

/**
 * The control on `/automations` must edit the row a call reads. A call that names its workload is
 * resolved through the catalog, so it cannot differ. These are the places that resolve a stored
 * setting by a key of their own: each names the workload whose control it belongs to.
 */
const RESOLVED_BY_KEY: Readonly<Record<string, ReadonlyArray<AIWorkloadKey | typeof DEFAULT_MODEL_WORKLOAD>>> = {
  'ai-employees/canonical/runtime/readWorkingSummary.ts': ['chat.memory_pass'],
  'processes/pipelineMonitoring.ts': ['prepared.embedding.chunk'],
  'routes/chat/stream.ts': ['chat.memory_pass'],
  'services/AIModelRuntimeResolver.ts': [DEFAULT_MODEL_WORKLOAD],
  'services/BResultService.ts': ['today.system_c'],
  'services/MailAttachmentBackfillService.ts': ['document.page_read'],
  'services/atomic-units/textJudgment.ts': ['chat.utility'],
  'services/chat/chatSemanticMessages.ts': ['chat.memory_pass', 'chat.tool_intent_normalizer'],
  'services/chat/memory-pass/ChatMemoryPassModel.ts': ['chat.memory_pass'],
  'services/document-ocr/imagePageRead.ts': ['document.page_read'],
  'services/lagebild/BriefingStarterService.ts': ['lagebild.hint_semantics'],
  'services/lagebild/HintCompositionService.ts': ['lagebild.hint_semantics'],
  'services/lagebild/HintJudgmentService.ts': ['lagebild.hint_judgment'],
  'services/read-adapters/KnowledgeAtomicReadGateway.ts': ['prepared.embedding.query'],
  'services/today/SystemCService.ts': ['today.system_c'],
}

const SOURCE = join(__dirname, '..')
/** Not a resolution of its own: the resolver itself, the settings page, tools and the model playground. */
const IGNORED = /^(ai-runtime\/|playground\/|scripts\/|tests\/)/

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path)
    return path.endsWith('.ts') && !/\.(test|spec|d)\.ts$/.test(path) ? [path] : []
  })
}

/** Keys passed as a literal to a profile resolver, with the call's own argument object only. */
function resolvedKeys(text: string): string[] {
  const keys: string[] = []
  for (const call of text.matchAll(
    /\.(?:resolve|resolveOptional|resolveBound|resolveEmbedding)\(\{|\bresolve(?:Optional)?RuntimeProfile\(\{/g
  )) {
    let depth = 1, end = call.index + call[0].length
    while (depth > 0 && end < text.length) {
      if (text[end] === '{') depth += 1
      if (text[end] === '}') depth -= 1
      end += 1
    }
    const key = /\bruntimeKey:\s*(?:[^,\n]*\|\|\s*)?'([^']+)'/.exec(text.slice(call.index, end))?.[1]
    if (key) keys.push(key)
  }
  return [...new Set(keys)]
}

describe('the control of a piece of work edits the setting its calls read', () => {
  const found = Object.fromEntries(sources(SOURCE)
    .map(path => [relative(SOURCE, path), readFileSync(path, 'utf8')] as const)
    .filter(([file]) => !IGNORED.test(file))
    .flatMap(([file, text]) => {
      const keys = resolvedKeys(text)
      return keys.length ? [[file, keys.sort()] as const] : []
    }))

  it('knows every place that resolves a stored setting by a key of its own', () => {
    // A new place lands here first: name the workload it belongs to, or let the workload resolve it.
    expect(Object.keys(found).sort()).toEqual(Object.keys(RESOLVED_BY_KEY).sort())
  })

  it('uses the key the control edits', () => {
    const controlled = (workload: AIWorkloadKey | typeof DEFAULT_MODEL_WORKLOAD) =>
      workload === DEFAULT_MODEL_WORKLOAD ? workload : workloadSettingKey(workload)
    for (const [file, workloads] of Object.entries(RESOLVED_BY_KEY)) {
      expect(found[file], file).toEqual(workloads.map(controlled).sort())
    }
  })

  it('reads the chat from the one stored profile its control edits', () => {
    expect(workloadSettingKey('chat.primary')).toBe('chat_preset.auto')
    const presets = readFileSync(join(SOURCE, 'routes/chat/chatEnginePresets.ts'), 'utf8')
    expect(presets).toContain('getProfileByKey(input.tenantId, CHAT_SETTING_PROFILE_KEY)')
    // Every other workload is resolved through its runtime key, so only the chat may name a profile.
    expect(Object.values(AI_WORKLOAD_CATALOG as Record<string, AIWorkloadDefinition>)
      .filter(row => row.setting_profile_key).map(row => row.key)).toEqual(['chat.primary'])
  })

  it('keeps one entry per setting, so two controls never edit the same row unnoticed', () => {
    // The presentation outline names a stored profile of its own; the default is only what it follows.
    const editors = FUNCTION_DEFINITIONS.filter(entry => entry.id !== 'audio.presentation' && entry.model_adjust.mode === 'link' &&
      entry.model_adjust.href === `/automations?process=${entry.id}` && entry.workload)
      .map(entry => entry.workload === DEFAULT_MODEL_WORKLOAD ? DEFAULT_MODEL_WORKLOAD
        : workloadSettingKey(entry.workload as AIWorkloadKey))
    expect(editors.filter((key, index) => editors.indexOf(key) !== index)).toEqual([])
  })

  it('follows the named workload, whatever older runtime key a caller still writes into its context', async () => {
    const resolve = vi.spyOn(runtimeProfileResolver, 'resolve').mockRejectedValue(new Error('stop here'))
    try {
      await expect(new AIModelGateway().generate({ workload: 'chat.utility', fallback_model: null,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
        runtime_context: { tenant_id: 't', user_id: 'u', trace_id: 'x', runtime_key: 'global.default', lane: 'chat' },
      })).rejects.toThrow('stop here')
      expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ runtimeKey: 'chat.utility' }))
    } finally { resolve.mockRestore() }
  })
})
