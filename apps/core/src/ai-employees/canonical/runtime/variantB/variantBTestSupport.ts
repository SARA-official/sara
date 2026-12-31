import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as minimalPrompt from './minimalPrompt'
import * as onDemandRead from './onDemandRead'
import * as turnStart from './turnStart'
import * as measurementContract from './measurementContract'

/**
 * Test-only support for the Variant B red contract tests.
 *
 * The production contract modules are imported statically with literal specifiers so the
 * plugin-platform runtime-loader boundary stays literal (RUNTIME_LOADER_TARGET_LITERAL_REQUIRED).
 * No provider/network call is made.
 */
export function loadVariantBFixture<T = any>(name: string): T {
  return JSON.parse(readFileSync(join(__dirname, '__fixtures__', name), 'utf8')) as T
}

const VARIANT_B_MODULES: Record<string, unknown> = {
  minimalPrompt,
  onDemandRead,
  turnStart,
  measurementContract,
}

export async function loadVariantBModule<T = any>(moduleName: string): Promise<T> {
  if (!Object.prototype.hasOwnProperty.call(VARIANT_B_MODULES, moduleName)) {
    throw new Error(`VARIANT_B_API_MISSING: expected production module ./${moduleName}`)
  }
  return VARIANT_B_MODULES[moduleName] as T
}

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export async function flushTasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

export function requiredMetricsRun(
  fixture: { required_metrics: string[] },
  input: {
    id: string
    arm: 'A' | 'B' | 'C'
    prompt_case: string
    account: 'test' | 'owner'
    e2e_ms: number
    main_calls: number
    output_tokens: number
    overrides?: Record<string, unknown>
  },
): {
  id: string
  arm: 'A' | 'B' | 'C'
  prompt_case: string
  account: 'test' | 'owner'
  metrics: Record<string, unknown>
} {
  const metrics: Record<string, unknown> = {}
  for (const metric of fixture.required_metrics) {
    if (['image_facts', 'rule1_ok', 'rules_used', 'agreements_used', 'rls_s83_noai_source_ok', 's18_jev_receipts_ok'].includes(metric)) {
      metrics[metric] = true
    } else {
      metrics[metric] = 1
    }
  }
  metrics.e2e_ms = input.e2e_ms
  metrics.main_calls = input.main_calls
  metrics.output_tokens = input.output_tokens
  Object.assign(metrics, input.overrides ?? {})
  return {
    id: input.id,
    arm: input.arm,
    prompt_case: input.prompt_case,
    account: input.account,
    metrics,
  }
}
