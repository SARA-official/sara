/**
 * Every adapter in this directory that stands in for a component the platform has not built yet
 * announces itself here, on **every** use rather than once at construction.
 *
 * The failure shape this exists to prevent is a stand-in that behaves like the real thing: a run
 * that looks production-shaped in the logs while an in-memory repository served the dispatch, a
 * scratch directory enforced no quota, and a release attestation was fabricated by the host that
 * consumed it. A silent stub is indistinguishable from a working platform until something depends
 * on the difference.
 *
 * The prefix is deliberately grep-able. `TD-046` in `docs/technical-debt-register.md` is the ledger
 * of which shortcuts this host takes and what each one bypasses.
 */
const ANNOUNCEMENT_PREFIX = '[PLUGIN-RUNNER-HOST][NOT-PRODUCTION]'

export const announceStandIn = (
  component: string,
  bypassed: string,
  detail: Readonly<Record<string, unknown>>
): void => {
  console.warn(`${ANNOUNCEMENT_PREFIX} ${component} — bypasses: ${bypassed}`, detail)
}
