/**
 * The ratchet. Every blocking (high/medium) conformance finding that exists on `dev` is listed in
 * `known-findings.json` with the reason it is still open. CI fails on a blocking finding that is NOT
 * listed (a regression or a new adapter that drops a filter) and on a listed one that no longer
 * reproduces (the fix landed — remove the line so it cannot silently come back).
 *
 * Expires when the list is empty: then the test asserts zero blocking findings directly.
 */
import knownFindings from './known-findings.json'
import { blockingFindings, type ConformanceReport } from './ConnectorRequestConformance'

export interface KnownFindingsFile {
  reviewed: string
  note: string
  findings: Record<string, string>
}

export const KNOWN_CONNECTOR_FINDINGS = knownFindings as KnownFindingsFile

export function compareWithKnownFindings(
  report: ConformanceReport,
  known: KnownFindingsFile = KNOWN_CONNECTOR_FINDINGS
): { new_blocking: string[]; resolved: string[]; still_open: string[] } {
  const blocking = new Set(blockingFindings(report).map((result) => result.id))
  const listed = new Set(Object.keys(known.findings))
  return {
    new_blocking: [...blocking].filter((id) => !listed.has(id)).sort(),
    resolved: [...listed].filter((id) => !blocking.has(id)).sort(),
    still_open: [...listed].filter((id) => blocking.has(id)).sort(),
  }
}
