/**
 * Connector request conformance — offline report.
 *
 *   pnpm -C apps/core exec tsx src/scripts/connector-conformance.ts [--out <dir>] [--strict]
 *
 * Writes `connector-conformance.json` (machine-readable, schema sara.connector-conformance.report.v1),
 * `connector-conformance.md` (the findings table) and `question-probes.json` (NL probes per
 * capability joined to the request outcomes) into --out, default the current directory.
 * No provider call, no database. --strict exits 1 when a blocking finding (high/medium) is not in
 * the known-findings baseline, or a baseline entry no longer reproduces.
 * --write-known "<reason>" rewrites src/toolbroker/conformance/known-findings.json to the current
 * blocking set: resolved lines are dropped, existing reasons kept, new lines get <reason>. Use it
 * only to record a deliberate state (after a fix, or when accepting a finding with its reason).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  blockingFindings,
  renderFindingsMarkdown,
  runConnectorRequestConformance,
} from '../toolbroker/conformance/ConnectorRequestConformance'
import { defaultToolBrokerCapabilityAdapters } from '../toolbroker/adapters/MocoInvoiceAdapter'
import { generateQuestionProbes, requestOutcomes } from '../toolbroker/conformance/questionProbes'
import {
  KNOWN_CONNECTOR_FINDINGS,
  compareWithKnownFindings,
} from '../toolbroker/conformance/knownFindings'

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

// Refuse unknown flags: a mistyped `--write` used to run the report and silently write nothing.
const KNOWN_FLAGS = new Set(['--out', '--strict', '--write-known'])
const VALUE_FLAGS = new Set(['--out', '--write-known'])
for (let index = 2; index < process.argv.length; index += 1) {
  const flag = process.argv[index]!
  if (!KNOWN_FLAGS.has(flag)) {
    console.error(`unknown argument: ${flag} (flags: ${[...KNOWN_FLAGS].join(', ')})`)
    process.exit(2)
  }
  if (VALUE_FLAGS.has(flag)) {
    const value = process.argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      console.error(`${flag} needs a value`)
      process.exit(2)
    }
    index += 1
  }
}

const outDir = resolve(argument('--out') ?? '.')
const strict = process.argv.includes('--strict')

const report = runConnectorRequestConformance()
const baseline = compareWithKnownFindings(report)
mkdirSync(outDir, { recursive: true })
writeFileSync(
  join(outDir, 'connector-conformance.json'),
  `${JSON.stringify({ ...report, baseline }, null, 2)}\n`
)
writeFileSync(join(outDir, 'connector-conformance.md'), `${renderFindingsMarkdown(report)}\n`)
const probes = generateQuestionProbes(defaultToolBrokerCapabilityAdapters())
writeFileSync(
  join(outDir, 'question-probes.json'),
  `${JSON.stringify({ probes, request_outcomes: requestOutcomes(probes, report) }, null, 2)}\n`
)

console.log(
  JSON.stringify(
    {
      out: outDir,
      summary: report.summary,
      new_blocking: baseline.new_blocking.length,
      resolved_known: baseline.resolved.length,
    },
    null,
    2
  )
)
const writeKnownReason = argument('--write-known')
if (writeKnownReason) {
  const findings: Record<string, string> = {}
  for (const result of blockingFindings(report).sort((a, b) => a.id.localeCompare(b.id))) {
    findings[result.id] = KNOWN_CONNECTOR_FINDINGS.findings[result.id] ?? writeKnownReason
  }
  const file = resolve(__dirname, '../toolbroker/conformance/known-findings.json')
  writeFileSync(file, `${JSON.stringify({ ...KNOWN_CONNECTOR_FINDINGS, findings }, null, 2)}\n`)
  console.log(`known findings written: ${Object.keys(findings).length} -> ${file}`)
}
if (strict && (baseline.new_blocking.length > 0 || baseline.resolved.length > 0)) {
  for (const id of baseline.new_blocking) console.error(`NEW ${id}`)
  for (const id of baseline.resolved) console.error(`RESOLVED (remove from baseline) ${id}`)
  process.exitCode = 1
}
