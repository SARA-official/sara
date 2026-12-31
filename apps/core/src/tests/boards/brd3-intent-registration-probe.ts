import { coreIntentSchema } from '../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../coreengine/planner/buildPlan'
import { actionPlanSchema } from '../../coreengine/planner/actionSchemas'
import { DEFAULT_POLICY_MATRIX } from '../../coreengine/policy/policyMatrix'

/**
 * The shared registration detector for the thirteen BRD3 intents.
 *
 * The frozen contract's sentence is the whole reason this exists: *"A BRD3 intent is registered in
 * **all four** places the existing seven are, or it is silently unroutable."* Silently is the hard
 * part — three of the four sites fail by doing nothing visible, so a missing registration produces
 * an intent that parses, plans, or passes policy and then simply never reaches a service.
 *
 * Every site below is measured **behaviourally**, from what the runtime does, never from a list a
 * test file keeps:
 *
 * - `intent_schema` — a discriminated union rejects an unknown discriminator, so a parse failure
 *   is the absence.
 * - `policy_matrix` — a `Record<CoreIntent['intent'], …>` keyed by the union; an absent key falls
 *   through to `computePolicyDecision`'s `fallback_missing_matrix`.
 * - `planner` / `action_schema` — `buildPlanFromIntent` throws on an unplanned intent, and the
 *   plan it returns has to survive `actionPlanSchema`.
 * - `executor` — the caller routes each intent and reports which ones did not hit the executor's
 *   `default` branch, which throws `Unhandled core action type`.
 *
 * Extracted from `brd3-schema-intent-registration.spec.ts`, which slice 5 landed with the schema
 * half of the intent set, so that the value half measures registration with the same instrument
 * rather than a second copy of it that could be weakened independently.
 */
export interface RegistrationSites {
  readonly intent_schema: ReadonlySet<string>
  readonly policy_matrix: ReadonlySet<string>
  readonly planner: ReadonlySet<string>
  readonly action_schema: ReadonlySet<string>
  readonly executor: ReadonlySet<string>
}

/**
 * For each intent, the sites that do not carry it.
 *
 * A partially registered intent is silently unroutable rather than loudly broken, which is exactly
 * the failure this detector exists to prevent — so the report is per intent and per site, and an
 * empty report is the only pass.
 */
export function missingRegistrations(
  intents: readonly string[],
  sites: RegistrationSites
): Record<string, string[]> {
  const report: Record<string, string[]> = {}
  for (const intent of intents) {
    const missing = (Object.keys(sites) as Array<keyof RegistrationSites>).filter(
      (site) => !sites[site].has(intent)
    )
    if (missing.length > 0) report[intent] = missing
  }
  return report
}

/**
 * Measure the four static sites for a set of intents, given one sample payload each.
 *
 * The executor set cannot be measured here — routing it requires stubbing the services the actions
 * call — so the caller passes in what it observed.
 */
export function measuredSites(
  intents: readonly string[],
  payloads: Readonly<Record<string, Record<string, unknown>>>,
  executorRouted: ReadonlySet<string>
): RegistrationSites {
  const intentSchema = new Set<string>()
  const planner = new Set<string>()
  const actionSchema = new Set<string>()
  const policyMatrix = new Set<string>(Object.keys(DEFAULT_POLICY_MATRIX))

  for (const intent of intents) {
    const parsed = coreIntentSchema.safeParse({ intent, payload: payloads[intent] })
    if (!parsed.success) continue
    intentSchema.add(intent)

    let plan: ReturnType<typeof buildPlanFromIntent> | null = null
    try {
      plan = buildPlanFromIntent(parsed.data)
    } catch {
      plan = null
    }
    if (!plan) continue
    if (plan.actions.length === 1 && plan.actions[0]?.type === intent) planner.add(intent)
    if (actionPlanSchema.safeParse(plan).success) actionSchema.add(intent)
  }

  return {
    intent_schema: intentSchema,
    policy_matrix: policyMatrix,
    planner,
    action_schema: actionSchema,
    executor: executorRouted,
  }
}

/**
 * Damage one registration and return the site map that results.
 *
 * The green assertion above passes for a detector that always returns `{}`, so every guard that
 * uses this module is run against every single-site removal as well. This helper is what makes
 * that the same code path rather than a second, kinder one.
 */
export function withRegistrationRemoved(
  sites: RegistrationSites,
  site: keyof RegistrationSites,
  intent: string
): RegistrationSites {
  return {
    ...sites,
    [site]: new Set([...sites[site]].filter((entry) => entry !== intent)),
  }
}

export const REGISTRATION_SITE_NAMES: readonly (keyof RegistrationSites)[] = [
  'intent_schema',
  'policy_matrix',
  'planner',
  'action_schema',
  'executor',
]
