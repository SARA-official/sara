import { CANONICAL_AGENT_DOCUMENT_GUIDANCE, CANONICAL_AGENT_EVIDENCE_GUIDANCE } from '../contracts'

export function renderDocumentWorkflowGuidanceLines(
  options: {
    prefix?: string
    includeSearchClues?: boolean
    firstLineLabel?: string
  } = {}
): string[] {
  const prefix = options.prefix ?? ''
  const firstLineLabel = options.firstLineLabel ?? ''
  const searchLine = `${prefix}${firstLineLabel}${CANONICAL_AGENT_DOCUMENT_GUIDANCE.search}${
    options.includeSearchClues === false ? '' : ` ${CANONICAL_AGENT_DOCUMENT_GUIDANCE.searchClues}`
  }`
  return [searchLine, `${prefix}${CANONICAL_AGENT_DOCUMENT_GUIDANCE.readOrExtract}`]
}

export function renderEvidenceResearchGuidanceLines(
  options: {
    prefix?: string
    firstLineLabel?: string
  } = {}
): string[] {
  const prefix = options.prefix ?? ''
  const firstLineLabel = options.firstLineLabel ?? ''
  return [
    `${prefix}${firstLineLabel}${CANONICAL_AGENT_EVIDENCE_GUIDANCE.firstUse}`,
    `${prefix}${CANONICAL_AGENT_EVIDENCE_GUIDANCE.followUp}`,
  ]
}
