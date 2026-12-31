import { z } from 'zod'

import {
  c0CaseResearchObservationSchema,
  c0HarnessObservationSchema,
  c0OpportunityObservationSchema,
} from './C0ResearchEvaluationService'
import { c0OperationalEvidenceSchema } from './C0OperationalEvidence'

export const TOOL_BROKER_C0_OBSERVER_OUTPUT_SCHEMA =
  'sara.toolbroker.c0-observer-output.v1' as const
export const TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER = 'SARA_C0_OBSERVER_RESULT='

const opportunityOutputSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_C0_OBSERVER_OUTPUT_SCHEMA),
    kind: z.literal('opportunity'),
    observations: z.array(c0OpportunityObservationSchema).min(1).max(100),
    scorecard: z.unknown(),
  })
  .strict()

const caseResearchOutputSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_C0_OBSERVER_OUTPUT_SCHEMA),
    kind: z.literal('evidence_dossier_create'),
    observations: z.array(c0CaseResearchObservationSchema).min(1).max(100),
    scorecard: z.unknown(),
  })
  .strict()

const harnessOutputSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_C0_OBSERVER_OUTPUT_SCHEMA),
    kind: z.literal('harness'),
    observations: z.array(c0HarnessObservationSchema).min(1).max(100),
    operational_evidence: c0OperationalEvidenceSchema,
  })
  .strict()

export const c0ObserverOutputSchema = z.discriminatedUnion('kind', [
  opportunityOutputSchema,
  caseResearchOutputSchema,
  harnessOutputSchema,
])

export type C0ObserverOutput = z.infer<typeof c0ObserverOutputSchema>
export type C0ObserverKind = C0ObserverOutput['kind']

export function emitC0ObserverOutput(value: C0ObserverOutput): void {
  const parsed = c0ObserverOutputSchema.parse(value)
  process.stdout.write(`${TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER}${JSON.stringify(parsed)}\n`)
}

export function parseC0ObserverOutput(value: string): C0ObserverOutput {
  const markerIndex = value.lastIndexOf(TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER)
  if (markerIndex < 0) throw new Error('The C0 observer returned no result marker.')
  const payloadStart = markerIndex + TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER.length
  const lineEnd = value.indexOf('\n', payloadStart)
  const payload = value.slice(payloadStart, lineEnd < 0 ? value.length : lineEnd).trim()
  if (!payload) throw new Error('The C0 observer result marker has no payload.')
  return c0ObserverOutputSchema.parse(JSON.parse(payload))
}
