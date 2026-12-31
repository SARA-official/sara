import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * Source contract for SET-005 ("named AI workloads MUST resolve provider, model, effort, and
 * policy through the canonical workload resolver"), which until now had no mechanical enforcement
 * at the place it actually breaks: the provider call.
 *
 * On 2026-08-19 a service acquired a literal `claude-haiku-4-5-20251001` model id by
 * copying a neighbouring service's override mechanism without its settings lookup. Every check
 * this repository had at the time — the approved-model gate, the workload catalog, the runtime
 * profile registry — sits on the *settings* path, so a service that never touched settings passed
 * all of them. This test sits on the other path: it reads the source of every provider call in
 * `apps/core/src` and asks where its model came from.
 *
 * Two things fail it:
 *   1. a model id written into code (a literal, a template, or an environment read) reaching a
 *      provider call or an `overrideModel`;
 *   2. a provider call whose model expression is not the one this inventory records — which is
 *      what a new service, or a service quietly re-plumbed around the resolver, looks like.
 *
 * Fixing a failure by editing the inventory is legitimate exactly when the new expression is the
 * resolver's own output. It is not a way to register a new way of choosing a model: the policy in
 * `modelPolicy.ts` is where that is decided.
 */

const CORE_SRC = resolve(__dirname, '../..')

/** Where a seam's model value comes from. There is deliberately no category for a code literal. */
type ModelProvenance =
  /** A property of the object `PersistentAIWorkloadResolver` returned. The only shape a service
   *  may use. */
  | 'resolved_runtime'
  /** `AIService` itself, forwarding the resolved model it was constructed with to the provider
   *  SDK. It is the adapter under the resolver, not a caller of it. */
  | 'ai_service_adapter'
  /** Pre-resolver agent code whose provider fetch is hard-denied. Kept in the inventory rather
   *  than ignored so that re-enabling it fails this test instead of silently shipping.
   *  No entry currently carries it: the last two holders (`agents/PlannerAgent.ts` and
   *  `agents/WriterAgent.ts`) were deleted as dead code on 2026-09-05. The category and its
   *  test below are retained so that the next denied-legacy seam is checked on arrival. */
  | 'denied_legacy'

interface InventoryEntry {
  file: string
  expressions: readonly string[]
  provenance: ModelProvenance
  reason?: string
}

/**
 * Every provider call in `apps/core/src` that carries a model, and where that model comes from.
 * Committed so a change to any of them is a reviewable diff rather than an invisible drift.
 */
const SEAM_INVENTORY: readonly InventoryEntry[] = [
  {
    file: 'ai-employees/canonical/runtime/loop.ts',
    expressions: ['resolvedModelRuntime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'capabilities/CapabilityReasoningService.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'routes/chat/stream.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'routes/integrations-telegram.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  { file: 'routes/notes.ts', expressions: ['runtime.model'], provenance: 'resolved_runtime' },
  {
    file: 'services/AIService.ts',
    expressions: [
      'this.model',
      'this.model',
      'this.model',
      'this.model',
      'this.model',
      'this.model',
    ],
    provenance: 'ai_service_adapter',
  },
  {
    file: 'services/EmailTriageService.ts',
    expressions: ['runtimeAuth.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/HatContextHubService.ts',
    expressions: ['runtimeAuth.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/HatDiscoveryService.ts',
    expressions: ['input.runtimeAuth.model', 'input.runtimeAuth.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/HatMailSuggestionService.ts',
    expressions: ['runtimeAuth.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/KnowledgeGenerationService.ts',
    expressions: ['input.generationAuth.model'],
    provenance: 'resolved_runtime',
  },
  {
    // AU6 object wiki composition root. Resolves through PersistentAIWorkloadResolver on the
    // `semantic_memory.wiki_projection` workload (legacyRuntimeKey `knowledge.generation`) and
    // passes only `.execution` to the provider call.
    file: 'services/atomic-units/ObjectWikiProjectionRuntime.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/chat/ChatThreadTitleService.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/evidence-research/EvidenceResearchModelRuntime.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/prepared-metadata/ObjectPromptRunService.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/prepared-metadata/PreparedMetadataPromptRuntimeService.ts',
    expressions: ['input.runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/prepared-work/EmailAtomicUnitSemanticExtractor.ts',
    expressions: ['input.runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService.ts',
    expressions: ['runtime.model'],
    provenance: 'resolved_runtime',
  },
  {
    file: 'services/review-center/ReviewCenterPredictionService.ts',
    expressions: ['execution.model'],
    provenance: 'resolved_runtime',
  },
]

/**
 * Files allowed to contain literal model ids because declaring them is their whole job: the
 * approved-model registry, the built-in runtime profiles, the environment schema's defaults, the
 * resolver's list of ids it refuses, and the seed migrations.
 *
 * The environment schema lives in `config/env-loader.ts`, not `config/env.ts`: the two were split
 * so that a caller which must not validate at import time can reach the loader without pulling
 * `env.ts`'s eager `export const env = loadEnv()`. The defaults moved with the schema; nothing
 * about which ids are declared changed.
 */
const MODEL_ID_DECLARATION_FILES = new Set([
  'ai-runtime/capabilities/providerCapabilities.ts',
  'ai-runtime/capabilities/modelRegistry.ts',
  'ai-runtime/capabilities/voiceInputModelRegistry.ts',
  'ai-runtime/profiles/RuntimeProfileService.ts',
  'ai-runtime/profiles/RuntimeProfileResolver.ts',
  'ai-runtime/testHelpers.ts',
  'config/env-loader.ts',
  'services/AIModelRuntimeResolver.ts',
])

/** Only these may name the former tenant model settings. */
const TENANT_MODEL_SETTING_READERS = new Set([
  // Removes the stored copies from before 2026-12-29.
  'routes/user.ts',
  'settings/paretoRegistry.ts',
])

const MODEL_ID_LITERAL =
  /^['"`](?:claude-|gpt-|o[1-9]-|deepseek-|gemini-|glm-|qwen|grok-|llama|mistral-)/i

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === 'migrations' || entry === '__tests__' || entry === 'tests') continue
      out.push(...listSourceFiles(full))
      continue
    }
    if (!/\.tsx?$/.test(entry)) continue
    if (/\.test\.tsx?$/.test(entry) || /\.integration\.tsx?$/.test(entry)) continue
    out.push(full)
  }
  return out
}

/** Blanks out comments so a documented example is never mistaken for a call site. */
function stripComments(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const two = source.slice(i, i + 2)
    if (two === '//') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? source.length : end
      continue
    }
    if (two === '/*') {
      const end = source.indexOf('*/', i + 2)
      const skipped = source.slice(i, end === -1 ? source.length : end + 2)
      out += skipped.replace(/[^\n]/g, ' ')
      i = end === -1 ? source.length : end + 2
      continue
    }
    const ch = source[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      out += ch
      i++
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\') {
          out += source.slice(i, i + 2)
          i += 2
          continue
        }
        out += source[i]
        i++
      }
      out += source[i] ?? ''
      i++
      continue
    }
    out += ch
    i++
  }
  return out
}

const SEAM_CALL =
  /(createAIService|chat\.completions\.create|messages\.create|responses\.create)\s*\(\s*\{/g

function readPropertyExpression(source: string, at: number): string {
  const rest = source.slice(at)
  let depth = 0
  for (let k = 0; k < rest.length; k++) {
    const ch = rest[k]!
    if ('{(['.includes(ch)) depth++
    else if ('})]'.includes(ch)) {
      if (depth === 0) return rest.slice(0, k).trim()
      depth--
    } else if ((ch === ',' || ch === '\n') && depth === 0) {
      return rest.slice(0, k).trim()
    }
  }
  return rest.trim()
}

function propertyAtTopLevel(body: string, property: string): string[] {
  const found: string[] = []
  let depth = 1
  for (let i = 0; i < body.length && depth > 0; i++) {
    const ch = body[i]!
    if ('{(['.includes(ch)) depth++
    else if ('})]'.includes(ch)) depth--
    else if (
      depth === 1 &&
      body.startsWith(`${property}:`, i) &&
      !/[\w$.]/.test(body[i - 1] ?? ' ')
    ) {
      found.push(readPropertyExpression(body, i + property.length + 1))
    }
  }
  return found
}

interface Seam {
  file: string
  line: number
  call: string
  model: string | null
}

function collectSeamsIn(source: string): Array<Omit<Seam, 'file'>> {
  const seams: Array<Omit<Seam, 'file'>> = []
  SEAM_CALL.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SEAM_CALL.exec(source))) {
    const body = source.slice(match.index + match[0].length)
    const models = propertyAtTopLevel(body, 'model')
    seams.push({
      line: source.slice(0, match.index).split('\n').length,
      call: match[1]!,
      model: models[0] ?? null,
    })
  }
  return seams
}

function collectSeams(): Seam[] {
  const seams: Seam[] = []
  for (const path of listSourceFiles(CORE_SRC)) {
    const file = relative(CORE_SRC, path).split(sep).join('/')
    for (const seam of collectSeamsIn(stripComments(readFileSync(path, 'utf8')))) {
      seams.push({ file, ...seam })
    }
  }
  return seams
}

function collectOverrideModelExpressionsIn(source: string): string[] {
  const found: string[] = []
  const pattern = /(?<![\w$.])overrideModel:/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source))) {
    found.push(readPropertyExpression(source, match.index + match[0].length))
  }
  return found
}

function collectOverrideModelExpressions(): Array<{ file: string; expression: string }> {
  const found: Array<{ file: string; expression: string }> = []
  for (const path of listSourceFiles(CORE_SRC)) {
    const file = relative(CORE_SRC, path).split(sep).join('/')
    const source = stripComments(readFileSync(path, 'utf8'))
    for (const expression of collectOverrideModelExpressionsIn(source)) {
      found.push({ file, expression })
    }
  }
  return found
}

describe('model-resolution contract (SET-005)', () => {
  const seams = collectSeams()

  it('finds the provider-call seams it is supposed to be guarding', () => {
    // A scanner that silently matched nothing would pass every assertion below.
    expect(seams.length).toBeGreaterThanOrEqual(20)
    expect(seams.filter((seam) => seam.model === null)).toEqual([])
    expect(seams.map((seam) => seam.file)).toContain('services/chat/ChatThreadTitleService.ts')
  })

  it('never passes a model id written in code to a provider call', () => {
    const literals = seams.filter(
      (seam) =>
        /^['"`]/.test(seam.model ?? '') ||
        MODEL_ID_LITERAL.test(seam.model ?? '') ||
        /(?:^|[^\w$])env\./.test(seam.model ?? '')
    )
    expect(
      literals.map((seam) => `${seam.file}:${seam.line} model: ${seam.model}`),
      'A model id in code bypasses every settings-side gate. Declare the workload in ' +
        'AI_WORKLOAD_CATALOG and pass the resolver output.'
    ).toEqual([])
  })

  it('never builds an overrideModel out of a code literal or an environment read', () => {
    const offenders = collectOverrideModelExpressions().filter(
      ({ expression }) =>
        /^['"`]/.test(expression) ||
        MODEL_ID_LITERAL.test(expression) ||
        /(?:^|[^\w$])env\./.test(expression)
    )
    expect(
      offenders.map(({ file, expression }) => `${file}: overrideModel: ${expression}`)
    ).toEqual([])
  })

  /*
   * 's pin was not a literal at the call site: it was `overrideModel: CHAT_TITLE_MODEL`,
   * with the literal one screenful away in a module constant. Naming the constant is what made it
   * read like the settings-backed neighbours it was copied from. So the shape is banned
   * independently of how the model id happens to be spelled — a value the resolver produced is
   * always a property of a resolution result, never a module constant.
   */
  it('never routes a module constant into a model override or a provider call', () => {
    const offenders: string[] = []
    for (const path of listSourceFiles(CORE_SRC)) {
      const file = relative(CORE_SRC, path).split(sep).join('/')
      const source = stripComments(readFileSync(path, 'utf8'))
      const candidates = [
        ...collectOverrideModelExpressionsIn(source).map((expression) => ({
          expression,
          where: 'overrideModel',
        })),
        ...collectSeamsIn(source).map((seam) => ({
          expression: seam.model ?? '',
          where: 'model',
        })),
      ]
      for (const { expression, where } of candidates) {
        if (!/^[A-Za-z_$][\w$]*$/.test(expression)) continue
        const declaration = new RegExp(
          `(?:const|let|var)\\s+${expression}\\s*(?::[^=]+)?=\\s*(['"\`])`
        ).exec(source)
        if (declaration) {
          offenders.push(`${file}: ${where}: ${expression} (declared from a string literal)`)
        }
      }
    }
    expect(
      offenders,
      'Naming a constant does not make it a setting. A model comes from the resolver, so it is ' +
        'always a property of a resolution result — never a module-level constant.'
    ).toEqual([])
  })

  it('matches the committed seam inventory exactly', () => {
    const actual = new Map<string, string[]>()
    for (const seam of seams) {
      actual.set(seam.file, [...(actual.get(seam.file) ?? []), seam.model ?? '<missing>'])
    }
    const expected = new Map(
      SEAM_INVENTORY.map((entry) => [entry.file, [...entry.expressions] as string[]])
    )

    const render = (map: Map<string, string[]>) =>
      [...map.entries()]
        .map(([file, expressions]) => `${file}: ${[...expressions].sort().join(', ')}`)
        .sort()

    expect(
      render(actual),
      'A provider call appeared, disappeared, or changed where its model comes from. If a new ' +
        'service is calling a model, it must resolve it through persistentAIWorkloadResolver and ' +
        'pass that result — then record it here.'
    ).toEqual(render(expected))
  })

  it('lets only the resolver output reach a service-owned provider call', () => {
    const byFile = new Map(SEAM_INVENTORY.map((entry) => [entry.file, entry]))
    for (const seam of seams) {
      const entry = byFile.get(seam.file)
      expect(entry, `${seam.file} has a provider call but no inventory entry`).toBeDefined()
      if (entry?.provenance !== 'resolved_runtime') continue
      expect(
        seam.model,
        `${seam.file}:${seam.line} must pass the resolver's own model, not its own candidate`
      ).toMatch(/^(?!this\.)[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.model$/)
    }
  })

  // Inert since 2026-09-05: no inventory entry has `denied_legacy` provenance any more, so this
  // iterates an empty set and cannot fail. It is kept because it re-arms itself the moment a
  // denied-legacy entry is added back, which is exactly when the assertion is needed.
  it('keeps the denied-legacy exemptions denied', () => {
    for (const entry of SEAM_INVENTORY.filter((item) => item.provenance === 'denied_legacy')) {
      const source = readFileSync(join(CORE_SRC, entry.file), 'utf8')
      expect(source, `${entry.file} is exempt only while its runtime stays disabled`).toContain(
        'legacyRuntimeEnabled = false'
      )
      expect(source).toContain('denyLegacyAgentProviderFetch')
    }
  })

  it('keeps literal model ids inside the files whose job is to declare them', () => {
    const offenders: string[] = []
    for (const path of listSourceFiles(CORE_SRC)) {
      const file = relative(CORE_SRC, path).split(sep).join('/')
      if (MODEL_ID_DECLARATION_FILES.has(file)) continue
      const source = stripComments(readFileSync(path, 'utf8'))
      const pattern =
        /['"`](?:claude-[a-z0-9.-]+|gpt-[a-z0-9.-]+|deepseek-[a-z0-9.-]+|gemini-[a-z0-9.-]+|glm-[0-9][a-z0-9.-]*|grok-[a-z0-9.-]+|mistral-[a-z0-9.-]+)['"`]/gi
      for (const hit of source.match(pattern) ?? []) offenders.push(`${file}: ${hit}`)
    }
    expect(
      offenders,
      'A model id belongs in the approved-model registry or a runtime profile, never in a service.'
    ).toEqual([])
  })

  it('keeps every second default model out of the services', () => {
    const offenders: string[] = []
    for (const path of listSourceFiles(CORE_SRC)) {
      const file = relative(CORE_SRC, path).split(sep).join('/')
      if (TENANT_MODEL_SETTING_READERS.has(file)) continue
      const source = stripComments(readFileSync(path, 'utf8'))
      if (/\bauxiliaryModel\b|\bauxiliary_model\b|\bknowledge_generation_model\b|\bai_runtime\.default_model\b/.test(source))
        offenders.push(file)
    }
    expect(
      offenders,
      'The runtime profiles are the only source of a primary model. A workload without its own ' +
        'setting follows `global.default`; no other tenant setting may name a model.'
    ).toEqual([])
  })
})
