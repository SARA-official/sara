/** D10 5.60: repeated actual 429s pause only this exact route, in this process. */
export const ROUTE_BYPASSED_429_COOLDOWN = 'route_bypassed_429_cooldown'
const WINDOW_MS = 5 * 60_000
const COOLDOWN_MS = 5 * 60_000
const THRESHOLD = 3

type State = { failures: number[]; until: number | null; retryAfterUntil: number;
  probe: symbol | null; fallbackEligible: boolean }
export type Route429Bypass = { until: number; probeInFlight: boolean; fallbackEligible: boolean }
export type Route429Admission = { bypass: Route429Bypass | null; probe: symbol | null }

export function provider429RouteKey(input: {
  tenantId: string; credentialId: string | null; endpointFingerprint: string; model: string
}): string | null {
  // A legacy credential without an ID cannot safely share another credential's state.
  return input.credentialId ? JSON.stringify([
    input.tenantId, input.credentialId, input.endpointFingerprint, input.model,
  ]) : null
}

function retryAfterUntil(value: string | null, now: number): number {
  if (!value?.trim()) return 0
  const text = value.trim()
  const until = /^\d+(?:\.\d+)?$/.test(text) ? now + Number(text) * 1000 : Date.parse(text)
  // Invalid/unrepresentable headers are not dates; never cap a valid Retry-After.
  return Number.isFinite(until) && until <= 8.64e15 && until > now ? until : 0
}

export class ProviderRoute429Cooldown {
  private readonly routes = new Map<string, State>()

  admit(key: string | null, now: number): Route429Admission {
    const state = key ? this.routes.get(key) : undefined
    if (!state) return { bypass: null, probe: null }
    if (state.until === null) {
      if (!state.failures.some(at => at >= now - WINDOW_MS && at <= now)) this.routes.delete(key!)
      return { bypass: null, probe: null }
    }
    if (state.until > now || state.probe) return { bypass: {
      until: state.until, probeInFlight: state.probe !== null, fallbackEligible: state.fallbackEligible,
    }, probe: null }
    // Claim synchronously: all other callers bypass until this one probe finishes.
    state.probe = Symbol('429 recovery probe')
    return { bypass: null, probe: state.probe }
  }

  observe(key: string | null, status: number | null, retryAfter: string | null,
    fallbackEligible: boolean, now: number): void {
    if (!key) return
    // Success, other HTTP errors and transport errors cannot open/extend this cooldown.
    if (status !== 429) { this.routes.delete(key); return }
    const state = this.routes.get(key) ?? { failures: [], until: null, retryAfterUntil: 0,
      probe: null, fallbackEligible: false }
    state.failures = [...state.failures.filter(at => at >= now - WINDOW_MS && at <= now).slice(-2), now]
    state.retryAfterUntil = Math.max(state.retryAfterUntil, retryAfterUntil(retryAfter, now))
    state.fallbackEligible = fallbackEligible
    if (state.until !== null || state.failures.length >= THRESHOLD) {
      state.until = Math.max(state.until ?? 0, now + COOLDOWN_MS, state.retryAfterUntil)
    }
    this.routes.set(key, state)
  }

  releaseProbe(key: string | null, token: symbol | null): void {
    const state = key ? this.routes.get(key) : undefined
    if (state && token && state.probe === token) state.probe = null
  }
}

/** Shared across dispatcher instances, never across processes, tenants or credentials. */
export const providerRoute429Cooldown = new ProviderRoute429Cooldown()
