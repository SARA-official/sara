import { runCanonicalAgentToolBrokerBaselineReplay } from '../ai-employees/canonical/replay/CanonicalAgentToolBrokerReplayExecutor'

async function main(): Promise<void> {
  const report = await runCanonicalAgentToolBrokerBaselineReplay()
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  if (report.summary.critical_regressions > 0 || report.summary.passed !== report.summary.total) {
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
