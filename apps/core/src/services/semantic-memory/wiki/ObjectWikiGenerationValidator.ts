import type { WikiAssignableSection } from '@sara/contracts'
import { objectWikiGroupIndex } from './ObjectWikiInputGroups'
import { isWikiThirdPartyUnit, type WikiSubjectIdentity } from './ObjectWikiAboutSubject'

import {
  OBJECT_WIKI_MAX_ITEMS,
  OBJECT_WIKI_MAX_GENERATION_UNITS,
  OBJECT_WIKI_MAX_STATEMENT_CHARS,
  OBJECT_WIKI_MAX_SUMMARY_CHARS,
  ObjectWikiGenerationOutputSchema,
  sectionForUnit,
  type ObjectWikiInput,
  type ObjectWikiInputUnit,
} from './ObjectWikiProjectionContracts'

/**
 * Validator for the model output (design section C, V1-V4). The model proposes `section`,
 * `statement`, and `unit_ids`; everything else is derived from the cited units by the renderer.
 * Per item: drop with a counted reason. Contact group-budget overflow rejects the whole output.
 *
 * Since renderer v6 the section is the SERVER's whenever the cited units agree on one home
 * (`sectionForUnit`, ObjectWikiSectionMap): a filing disagreement re-files the item instead of
 * discarding what the model wrote. Dropping an item never removes knowledge from the page — the
 * units it cited are then rendered deterministically in their own section — but it does discard
 * prose, and `llm_items_dropped` is the only place that says so.
 */
export type ObjectWikiDropReason =
  | 'uncited'
  | 'foreign_unit'
  | 'section_mismatch'
  | 'ungrounded_token'
  | 'statement_empty'
  | 'statement_too_long'
  | 'item_budget_exceeded'
  | 'duplicate_item'
  | 'summary_uncited'
  | 'summary_foreign_unit'
  | 'summary_ungrounded_token'
  | 'summary_too_long'
  | 'summary_other_subject'

export interface ObjectWikiValidatedItem {
  readonly section: WikiAssignableSection
  readonly statement: string
  /** Real unit ids (not aliases), unique and sorted. */
  readonly unit_ids: readonly string[]
}

export type ObjectWikiValidationResult =
  | {
      readonly status: 'accepted'
      readonly summary: { readonly statement: string; readonly unit_ids: readonly string[] } | null
      readonly items: readonly ObjectWikiValidatedItem[]
      readonly dropped: Readonly<Record<string, number>>
    }
  | {
      readonly status: 'rejected'
      readonly reason: 'OUTPUT_SCHEMA_INVALID' | 'NARRATIVE_GROUP_BUDGET_EXCEEDED'
      readonly detail: string
      readonly items: readonly []
      readonly summary: null
      readonly dropped: Readonly<Record<string, number>>
    }

const EMAIL_OR_URL = /(?:https?:\/\/[^\s<>"')\]]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/giu
const DIGIT_RUN = /\d(?:[\d.,'’\s]*\d)?/gu

export function validateObjectWikiGeneration(
  raw: unknown,
  input: ObjectWikiInput
): ObjectWikiValidationResult {
  const parsed = ObjectWikiGenerationOutputSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      status: 'rejected',
      reason: 'OUTPUT_SCHEMA_INVALID',
      detail: parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`)
        .join('; '),
      items: [],
      summary: null,
      dropped: {},
    }
  }

  const groups = objectWikiGroupIndex(input)
  const unitsByAlias = new Map(input.units.map((unit) => [unit.alias, groups.get(unit.unit_id)!]))
  const dropped: Record<string, number> = {}
  const drop = (reason: ObjectWikiDropReason) => {
    dropped[reason] = (dropped[reason] ?? 0) + 1
  }
  const subjectGrounding = normalizeText(input.subject.display_name)

  const items: ObjectWikiValidatedItem[] = []
  const seen = new Set<string>()
  for (const item of parsed.data.items) {
    if (items.length >= OBJECT_WIKI_MAX_ITEMS) {
      drop('item_budget_exceeded')
      continue
    }
    const cited = resolveCited(item.unit_ids, unitsByAlias)
    if (cited.status !== 'ok') {
      drop(cited.status)
      continue
    }
    const statement = item.statement.trim()
    if (!statement) {
      drop('statement_empty')
      continue
    }
    if (statement.length > OBJECT_WIKI_MAX_STATEMENT_CHARS) {
      drop('statement_too_long')
      continue
    }
    // The section is the SERVER's, not the model's, whenever the cited units agree on one home
    // (renderer v6). Dropping the item instead — measured 2026-09-05 on the
    // owner's live page: `llm_dropped={"section_mismatch":9}` — threw away nine pieces of written
    // prose over a filing disagreement the server can simply settle; the facts survived as
    // deterministic statements, but the model's wording did not, and nothing said so. A merged
    // item whose units have SEVERAL homes has no single right answer, so there the model's choice
    // still has to be one of them.
    const homeSections = new Set(
      cited.units.map((unit) => sectionForUnit(unit.unit_type, unit.label_key))
    )
    const section = homeSections.size === 1 ? [...homeSections][0]! : item.section
    if (!homeSections.has(section)) {
      drop('section_mismatch')
      continue
    }
    if (!isGrounded(statement, cited.units, subjectGrounding)) {
      drop('ungrounded_token')
      continue
    }
    const unitIds = [...new Set(cited.units.map((unit) => unit.unit_id))].sort()
    const identity = `${section} ${unitIds.join(',')} ${normalizeText(statement)}`
    if (seen.has(identity)) {
      drop('duplicate_item')
      continue
    }
    seen.add(identity)
    items.push({ section, statement, unit_ids: unitIds })
  }

  const summary = validateSummary(parsed.data.summary, unitsByAlias, subjectGrounding, drop, {
    object_ref_id: input.subject.object_ref_id,
    addresses: new Set(input.subject_addresses ?? []),
  })
  if (input.subject.object_type === 'contact') {
    // Alias resolution expands equivalent members. Count each detailed-item group once,
    // rather than counting citations, units or rendered items. Summary scope stays complete.
    const selectedGroups = new Set(
      items.flatMap((item) => item.unit_ids)
        .map((id) => groups.get(id)!)
    )
    if (selectedGroups.size > OBJECT_WIKI_MAX_GENERATION_UNITS) {
      return {
        status: 'rejected',
        reason: 'NARRATIVE_GROUP_BUDGET_EXCEEDED',
        detail: `Contact detailed items selected ${selectedGroups.size} distinct assertion groups; maximum is ${OBJECT_WIKI_MAX_GENERATION_UNITS}.`,
        items: [],
        summary: null,
        dropped,
      }
    }
  }
  return { status: 'accepted', summary, items, dropped }
}

function validateSummary(
  summary: { statement: string; unit_ids: string[] },
  unitsByAlias: ReadonlyMap<string, readonly ObjectWikiInputUnit[]>,
  subjectGrounding: string,
  drop: (reason: ObjectWikiDropReason) => void,
  subject: WikiSubjectIdentity
): { statement: string; unit_ids: readonly string[] } | null {
  const statement = summary.statement.trim()
  if (!statement) return null
  const cited = resolveCited(summary.unit_ids, unitsByAlias)
  if (cited.status !== 'ok') {
    drop(cited.status === 'uncited' ? 'summary_uncited' : 'summary_foreign_unit')
    return null
  }
  // Thread participation is not biography. Enforce the same subject boundary as the renderer:
  // a foreign person's evidence remains readable under environment, never in this overview.
  if (cited.units.some((unit) => isWikiThirdPartyUnit(unit, subject))) {
    drop('summary_other_subject')
    return null
  }
  if (statement.length > OBJECT_WIKI_MAX_SUMMARY_CHARS) {
    drop('summary_too_long')
    return null
  }
  if (!isGrounded(statement, cited.units, subjectGrounding)) {
    drop('summary_ungrounded_token')
    return null
  }
  return { statement, unit_ids: [...new Set(cited.units.map((unit) => unit.unit_id))].sort() }
}

function resolveCited(
  aliases: readonly string[],
  unitsByAlias: ReadonlyMap<string, readonly ObjectWikiInputUnit[]>
):
  | { readonly status: 'ok'; readonly units: readonly ObjectWikiInputUnit[] }
  | { readonly status: 'uncited' | 'foreign_unit' } {
  const cleaned = aliases.map((alias) => alias.trim()).filter(Boolean)
  if (cleaned.length === 0) return { status: 'uncited' }
  const units: ObjectWikiInputUnit[] = []
  for (const alias of cleaned) {
    const unit = unitsByAlias.get(alias)
    if (!unit) return { status: 'foreign_unit' }
    units.push(...unit)
  }
  return { status: 'ok', units }
}

/**
 * V3 grounding, the enforceable form of "no facts absent from cited units": every digit run of
 * length >= 2 and every e-mail/URL token in the statement must occur in the cited units' grounding
 * text. Whitespace and thousands separators are normalised on both sides; a separated date such as
 * `29.07.2026` also passes when each of its pure-digit parts is grounded. Proper nouns are not
 * checked (design section C).
 */
export function isGrounded(
  statement: string,
  cited: readonly Pick<ObjectWikiInputUnit, 'grounding_text'>[],
  subjectGrounding: string
): boolean {
  const grounding = `${cited.map((unit) => unit.grounding_text).join('\n')}\n${subjectGrounding}`
  const groundingText = normalizeText(grounding)
  const groundingDigits = digitRuns(grounding)
  const groundingDigitText = groundingDigits.join(' ')

  for (const token of statement.match(EMAIL_OR_URL) ?? []) {
    if (!groundingText.includes(normalizeText(token))) return false
  }
  for (const run of statement.match(DIGIT_RUN) ?? []) {
    const compact = run.replace(/\D/gu, '')
    if (compact.length < 2) continue
    if (groundingDigits.some((candidate) => candidate.includes(compact))) continue
    const parts = run.split(/\D+/u).filter((part) => part.length >= 2)
    if (parts.length > 0 && parts.every((part) => groundingDigitText.includes(part))) continue
    return false
  }
  return true
}

function digitRuns(text: string): string[] {
  return (text.match(DIGIT_RUN) ?? [])
    .map((run) => run.replace(/\D/gu, ''))
    .filter((run) => run.length >= 1)
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, ' ').trim()
}
