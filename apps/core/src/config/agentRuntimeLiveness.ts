/** No-heartbeat grace, not a maximum duration for an actively leased run. */
export const DEFAULT_AGENT_RUNTIME_ABANDON_AFTER_MINUTES = 90
export function agentRuntimeAbandonAfterMinutes(): number {
  const value = Number(process.env.AGENT_RUNTIME_ABANDON_AFTER_MINUTES)
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647
    ? value : DEFAULT_AGENT_RUNTIME_ABANDON_AFTER_MINUTES
}
