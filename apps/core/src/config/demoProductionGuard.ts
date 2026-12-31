/**
 * Start guard: a Demo process never connects to the production database.
 *
 * Incident 10.12.2026 18:04 Vienna: a Demo worker restarted from a shell inherited DATABASE_URL to
 * the production DB (port 54322) and ran seven minutes against it. Production listens on 54322
 * (Postgres) and 54321 (auth/storage); Demo uses 55322 / 55321.
 */
const PRODUCTION_PORTS: Readonly<Record<string, string>> = Object.freeze({
  '54322': 'production database',
  '54321': 'production auth/storage',
})

const GUARDED_VARIABLES = ['DATABASE_URL', 'SUPABASE_URL'] as const

/** Returns one message per offending variable. Names the variable and port, never the URL. */
export function findDemoProductionConnections(
  runtimeEnvironment: string | undefined,
  source: Readonly<Record<string, string | undefined>>
): string[] {
  if (runtimeEnvironment !== 'demo') return []
  const violations: string[] = []
  for (const name of GUARDED_VARIABLES) {
    const raw = source[name]
    if (!raw) continue
    let port = ''
    try {
      port = new URL(raw).port
    } catch {
      continue
    }
    const target = PRODUCTION_PORTS[port]
    if (target) {
      violations.push(
        `${name} points to port ${port} (${target}); a Demo process (SARA_RUNTIME_ENVIRONMENT=demo) must not connect to production.`
      )
    }
  }
  return violations
}

/** Logs one error per offending variable and exits non-zero. Runs before any query. */
export function assertDemoNotOnProduction(
  runtimeEnvironment: string | undefined,
  source: Readonly<Record<string, string | undefined>>
): void {
  const violations = findDemoProductionConnections(runtimeEnvironment, source)
  if (violations.length === 0) return
  for (const message of violations) console.error(`❌ Demo start guard: ${message}`)
  process.exit(1)
}
