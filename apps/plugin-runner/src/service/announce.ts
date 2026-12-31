/**
 * TD-046 S3: the runner service's stand-in announcement, the counterpart of Core's
 * `runner-host/stub-announcement.ts`. Every adapter in this service that stands in for a component
 * the platform has not built yet says so on every use, with the same grep-able prefix, so a
 * development run can never read as a production one in the logs.
 */
const ANNOUNCEMENT_PREFIX = '[PLUGIN-RUNNER-SERVICE][NOT-PRODUCTION]'

export type StandInSink = (line: string) => void

let sink: StandInSink = (line) => process.stderr.write(line)

/** Test seam: where announcements go (default: stderr, one JSON-bearing line each). */
export const setStandInSink = (next: StandInSink): void => {
  sink = next
}

export const announceStandIn = (
  component: string,
  bypassed: string,
  detail: Readonly<Record<string, unknown>>
): void => {
  sink(`${ANNOUNCEMENT_PREFIX} ${component} — bypasses: ${bypassed} ${JSON.stringify(detail)}\n`)
}
