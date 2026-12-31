import { createHash } from 'node:crypto'

import type { EvidenceResearchChildBinding } from '../../ai-employees/canonical/subprocess/contracts'
import type { EvidenceResearchNormalizedRequest } from '../../workplanner/EvidenceResearchPlanBuilder'
import type { EvidenceResearchFrontierTerm } from './ResearchStageContracts'
import {
  isWorkspaceIdentityTerm,
  workspaceIdentityTokens,
  type TermCardinalityPort,
} from './TermAnchoring'

/**
 * Decides which evidence-derived leads are worth an unanchored sweep.
 *
 * Frontier expansion exists to reach evidence the anchor vocabulary cannot
 * name, so its searches deliberately drop the anchor. That makes each lead a
 * fresh, unconstrained query against the whole workspace — and a broad lead is
 * therefore far more expensive than a broad planned term. Measured on the
 * 2026-08-02 canary: ten leads produced 6,527 candidates, 95% of the run,
 * while the anchored base sweep contributed 310. Three of the leads were
 * precise addresses; the sweep was carried by household-name companies and the
 * account holder's own firm.
 *
 * The division of labour mirrors TermAnchoring. Code measures what each lead
 * would match and refuses the one class that is wrong by construction — a lead
 * that names the workspace itself, whose search returns the mailbox. The model
 * judges everything else, because whether `KPMG` is the story or the noise is
 * a semantic question (CHAT-009, CHAT-011).
 */

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function stringList(value: unknown, maximum = 128): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    ),
  ].slice(0, maximum)
}

function normalizedFrontierValue(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .replace(/^[\s"'“”‘’()[\]{}.,:;!?]+|[\s"'“”‘’()[\]{}.,:;!?]+$/gu, '')
    .trim()
    .slice(0, 256)
}

/**
 * Revalidates frontier terms as they arrive from durable node input. The
 * WorkPlanner round-trips them through JSON, so nothing about their shape is
 * guaranteed by the type system; a term survives only with a usable value,
 * source refs, and a recognised reason.
 */
export function parseFrontierTermsInput(value: unknown): EvidenceResearchFrontierTerm[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): EvidenceResearchFrontierTerm[] => {
    const item = record(entry)
    const term = normalizedFrontierValue(stringValue(item.value) ?? '')
    const sourceRefs = stringList(item.source_refs, 32)
    const reason = stringValue(item.reason)
    if (
      !term ||
      sourceRefs.length === 0 ||
      !['email_address', 'identifier', 'acronym', 'named_phrase', 'filename'].includes(reason ?? '')
    ) {
      return []
    }
    return [
      {
        value: term,
        source_refs: sourceRefs,
        reason: reason as EvidenceResearchFrontierTerm['reason'],
        kind:
          item.kind === 'email_address' ||
          item.kind === 'identifier' ||
          item.kind === 'named_entity' ||
          item.kind === 'document_name'
            ? item.kind
            : reason === 'email_address'
              ? 'email_address'
              : reason === 'filename'
                ? 'document_name'
                : reason === 'named_phrase'
                  ? 'named_entity'
                  : 'identifier',
        fingerprint:
          stringValue(item.fingerprint) ??
          createHash('sha256').update(term.toLocaleLowerCase('en-US')).digest('hex').slice(0, 16),
        state: 'accepted',
      },
    ]
  })
}

export interface FrontierLeadSynthesizerPort {
  selectFrontierLeads?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    leads: Array<{
      value: string
      kind: EvidenceResearchFrontierTerm['kind']
      reason: EvidenceResearchFrontierTerm['reason']
      matches: number
    }>
    corpusSize: number
    signal: AbortSignal
  }): Promise<string[]>
}

export interface MeasuredFrontierLead {
  value: string
  kind: EvidenceResearchFrontierTerm['kind']
  reason: EvidenceResearchFrontierTerm['reason']
  /** -1 when the count could not be measured; unknown, never zero. */
  matches: number
}

/**
 * What lead selection actually did, persisted with the node so a frontier
 * sweep is a stated decision rather than something reconstructed later from a
 * candidate explosion.
 */
export interface EvidenceResearchFrontierLeadTelemetry {
  outcome:
    | 'selected'
    | 'model_declined'
    | 'model_choice_filtered'
    | 'all_leads_excluded'
    | 'no_leads'
    | 'fallback_precise_kinds'
  offered: number
  measured: MeasuredFrontierLead[]
  corpus_size: number | null
  unmeasured_lead_count: number
  /** Leads refused mechanically because they name the workspace itself. */
  excluded_identity: string[]
  model_chosen: string[]
  /** Model choices dropped because they were never offered to it. */
  filtered_out: string[]
  pursued: string[]
  error: string | null
}

export interface EvidenceResearchFrontierLeadResolution {
  leads: EvidenceResearchFrontierTerm[]
  telemetry: EvidenceResearchFrontierLeadTelemetry
}

function leadResolution(
  leads: EvidenceResearchFrontierTerm[],
  telemetry: Partial<EvidenceResearchFrontierLeadTelemetry> &
    Pick<EvidenceResearchFrontierLeadTelemetry, 'outcome' | 'offered'>
): EvidenceResearchFrontierLeadResolution {
  return {
    leads,
    telemetry: {
      measured: [],
      corpus_size: null,
      unmeasured_lead_count: 0,
      excluded_identity: [],
      model_chosen: [],
      filtered_out: [],
      pursued: leads.map((lead) => lead.value),
      error: null,
      ...telemetry,
    },
  }
}

/**
 * Lead kinds that identify one exact thing. When measurement or the model is
 * unavailable, these are still safe to pursue — an address or an order number
 * cannot sweep a workspace the way a company name can. The classification is
 * the model's own, assigned when it discovered the lead, so falling back to it
 * chooses no vocabulary (CHAT-011).
 */
const PRECISE_LEAD_KINDS: ReadonlySet<EvidenceResearchFrontierTerm['kind']> = new Set([
  'email_address',
  'identifier',
  'document_name',
])

export async function resolveFrontierLeadSelection(input: {
  kernel: TermCardinalityPort
  synthesizer: FrontierLeadSynthesizerPort
  tenantId: string
  actorUserId: string
  researchRunId: string
  question: string
  request: EvidenceResearchNormalizedRequest
  leads: EvidenceResearchFrontierTerm[]
  childBinding?: EvidenceResearchChildBinding
  signal: AbortSignal
}): Promise<EvidenceResearchFrontierLeadResolution> {
  if (input.leads.length === 0) return leadResolution([], { outcome: 'no_leads', offered: 0 })
  const offered = input.leads.length

  // The identity refusal is arithmetic, not judgement, so it must hold even
  // when measurement or the model fails below: searching a mailbox for its
  // owner returns the mailbox. A connected account address is the workspace by
  // definition; a name is the workspace when every word of it is an identity
  // token. Applied before any fallback so no failure path resurrects it.
  let identity: { emails: string[]; displayNames: string[] }
  try {
    identity = input.kernel.workspaceIdentity
      ? await input.kernel.workspaceIdentity({
          tenantId: input.tenantId,
          actorUserId: input.actorUserId,
          signal: input.signal,
        })
      : { emails: input.request.account_emails ?? [], displayNames: [] }
  } catch {
    identity = { emails: input.request.account_emails ?? [], displayNames: [] }
  }
  const identityTokens = workspaceIdentityTokens(identity.emails, identity.displayNames)
  const accountEmails = new Set(identity.emails.map((email) => email.trim().toLowerCase()))
  const excluded = input.leads.filter(
    (lead) =>
      accountEmails.has(lead.value.trim().toLowerCase()) ||
      isWorkspaceIdentityTerm(lead.value, identityTokens)
  )
  const excludedValues = new Set(excluded.map((lead) => lead.value))
  const candidates = input.leads.filter((lead) => !excludedValues.has(lead.value))
  if (candidates.length === 0) {
    return leadResolution([], {
      outcome: 'all_leads_excluded',
      offered,
      excluded_identity: [...excludedValues],
    })
  }

  const preciseFallback = () => candidates.filter((lead) => PRECISE_LEAD_KINDS.has(lead.kind))
  if (!input.synthesizer.selectFrontierLeads) {
    return leadResolution(preciseFallback(), {
      outcome: 'fallback_precise_kinds',
      offered,
      excluded_identity: [...excludedValues],
    })
  }

  try {
    const cardinality = await input.kernel.countTerms({
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      request: input.request,
      terms: candidates.map((lead) => lead.value),
      signal: input.signal,
    })
    const matchesByTerm = new Map(cardinality.map((entry) => [entry.term, entry.matches]))
    const measured: MeasuredFrontierLead[] = candidates.map((lead) => ({
      value: lead.value,
      kind: lead.kind,
      reason: lead.reason,
      matches: matchesByTerm.get(lead.value) ?? -1,
    }))
    const corpusSize = measured.reduce((max, lead) => Math.max(max, lead.matches), 0)
    const chosen = await input.synthesizer.selectFrontierLeads({
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      ...(input.childBinding ? { childBinding: input.childBinding } : {}),
      researchRunId: input.researchRunId,
      question: input.question,
      leads: measured,
      corpusSize,
      signal: input.signal,
    })
    // The model may only pursue leads it was actually shown; a hallucinated or
    // identity-excluded value cannot re-enter here.
    const pursuable = new Set(candidates.map((lead) => lead.value))
    const pursuedValues = new Set(chosen.filter((value) => pursuable.has(value)))
    const pursued = candidates.filter((lead) => pursuedValues.has(lead.value))
    return leadResolution(pursued, {
      outcome:
        pursued.length > 0
          ? 'selected'
          : chosen.length > 0
            ? 'model_choice_filtered'
            : 'model_declined',
      offered,
      measured,
      corpus_size: corpusSize,
      unmeasured_lead_count: measured.filter((lead) => lead.matches < 0).length,
      excluded_identity: [...excludedValues],
      model_chosen: chosen,
      filtered_out: chosen.filter((value) => !pursuable.has(value)),
    })
  } catch (error) {
    // Selection improves the sweep; it is never a precondition for one. But
    // the pre-regression fallback - pursue everything - is exactly the failure
    // this exists to prevent, so a failed selection narrows to the leads that
    // are precise by the model's own classification, and says so.
    return leadResolution(preciseFallback(), {
      outcome: 'fallback_precise_kinds',
      offered,
      excluded_identity: [...excludedValues],
      error: String(error instanceof Error ? error.message : error).slice(0, 500),
    })
  }
}
