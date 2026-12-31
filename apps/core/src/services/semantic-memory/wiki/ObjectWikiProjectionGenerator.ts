import { OBJECT_WIKI_GENERATION_SCHEMA } from '@sara/contracts'

import { isWikiThirdPartyUnit, normalizeWikiAddress, wikiUnitAttribution, type WikiSubjectIdentity } from './ObjectWikiAboutSubject'
import { expandObjectWikiUnitIds, objectWikiGroupIndex, objectWikiGroupRepresentatives } from './ObjectWikiInputGroups'
import {
  OBJECT_WIKI_MAX_GENERATION_UNITS,
  OBJECT_WIKI_MAX_STATEMENT_CHARS,
  OBJECT_WIKI_MAX_SUMMARY_CHARS,
  OBJECT_WIKI_MODEL_MAX_TOKENS,
  objectWikiPromptVersionFor,
  WIKI_ASSIGNABLE_SECTIONS,
  type ObjectWikiFamilyVocabulary,
  type ObjectWikiInput,
  type ObjectWikiInputUnit,
} from './ObjectWikiProjectionContracts'
import { describeWikiSectionRule } from './ObjectWikiSectionMap'
import { CONTACT_PROFILE_INSTRUCTIONS } from './ContactWikiProjection'
import { validateObjectWikiGeneration } from './ObjectWikiGenerationValidator'

/**
 * The model port is injected: `semantic-memory` modules must not import the AI runtime (F0
 * architecture fence), so the workload resolution and provider transport live in the composition
 * root (`services/atomic-units/ObjectWikiProjectionRuntime.ts`). This module owns the prompt and
 * the shape of an attempt; it never touches the served page.
 */
export type ObjectWikiModelCompletion =
  | {
      readonly status: 'ok'
      readonly content: string
      readonly provider: string
      readonly model: string
    }
  | {
      readonly status: 'unavailable'
      /**
       * `MODEL_OUTPUT_TRUNCATED` is the completion the provider stopped at the output cap
       * (`finish_reason: 'length'`). It is kept apart from `MODEL_FAILED` because a truncated
       * completion can still be parseable JSON, and a page built from one is a page missing
       * whatever the model had not written yet -- which must never settle as 'current'.
       */
      readonly reason:
        | 'WORKLOAD_DISABLED'
        | 'MODEL_FAILED'
        | 'MODEL_OUTPUT_TRUNCATED'
        /** The tenant's enforced AI budget refused the call; no provider request was sent. */
        | 'AI_BUDGET_EXHAUSTED'
      readonly detail: string
      readonly provider: string | null
      readonly model: string | null
    }

/** A source was withdrawn while the model was failing. No other model may get the text, and a repeat would not either. */
export class ObjectWikiSourceWithdrawnError extends Error {
  constructor() { super('OBJECT_WIKI_SOURCE_WITHDRAWN') }
}

export interface ObjectWikiModelPort {
  complete(input: {
    readonly tenantId: string
    readonly userId: string
    readonly system: string
    readonly user: string
    readonly maxTokens: number
    /** Runs again before a retry or a fallback model gets the text; throws when a source was withdrawn. */
    readonly recheckSource?: () => Promise<void>
  }): Promise<ObjectWikiModelCompletion>
}

export type ObjectWikiGenerationAttempt =
  | {
      readonly status: 'ok'
      readonly raw: unknown
      readonly model: { readonly provider: string; readonly name: string }
      readonly prompt_version: string
    }
  | {
      readonly status: 'unavailable'
      readonly reason:
        | 'WORKLOAD_DISABLED'
        | 'MODEL_FAILED'
        | 'MODEL_OUTPUT_TRUNCATED'
        | 'MODEL_OUTPUT_INVALID'
        | 'AI_BUDGET_EXHAUSTED'
      readonly detail: string
      readonly model: { readonly provider: string; readonly name: string } | null
      readonly prompt_version: string
    }

export interface ObjectWikiGenerationContext {
  readonly tenantId: string
  readonly userId: string
  readonly recheckSource?: () => Promise<void>
}

export class ObjectWikiProjectionGenerator {
  constructor(private readonly port: ObjectWikiModelPort) {}

  async generate(
    input: ObjectWikiInput,
    vocabulary: ObjectWikiFamilyVocabulary,
    context: ObjectWikiGenerationContext
  ): Promise<ObjectWikiGenerationAttempt> {
    // Freeze both prompt messages, including their date, across the one possible repair.
    const prompt = buildObjectWikiPrompt(input, vocabulary)
    const first = await this.generateOnce(input, context, prompt)
    if (input.subject.object_type !== 'contact' || first.status !== 'ok') return first
    const validation = validateObjectWikiGeneration(first.raw, input)
    if (validation.status !== 'rejected') return first
    // One bounded repair with the identical complete input and the exact canonical feedback.
    // The caller validates again; neither the response nor the evidence pool is sliced.
    return this.generateOnce(input, context, prompt,
      { reason: validation.reason, detail: validation.detail })
  }

  private async generateOnce(
    input: ObjectWikiInput,
    context: ObjectWikiGenerationContext,
    prompt: { readonly system: string; readonly user: string },
    feedback?: { readonly reason: string; readonly detail: string }
  ): Promise<ObjectWikiGenerationAttempt> {
    const system = feedback ? [prompt.system,
      'Your previous response was rejected by the canonical validator. Return a corrected complete JSON page.',
      `Exact validator feedback: ${JSON.stringify(feedback)}`,
      `Across ALL detailed items, count the union of cited DATA.units aliases: at most ${OBJECT_WIKI_MAX_GENERATION_UNITS} distinct groups in total, not per section. Condense related statements within the selected groups; never attach unused aliases to a catch-all item. Summary references are separate. All remaining originals stay accessible through all entries; do not imply the condensed page is the complete evidence pool.`,
    ].join('\n') : prompt.system
    const promptVersion = objectWikiPromptVersionFor(input.subject.object_type)
    let completion: ObjectWikiModelCompletion
    try {
      completion = await this.port.complete({
        tenantId: context.tenantId,
        userId: context.userId,
        system,
        user: prompt.user,
        maxTokens: OBJECT_WIKI_MODEL_MAX_TOKENS,
        recheckSource: context.recheckSource,
      })
    } catch (error) {
      if (error instanceof ObjectWikiSourceWithdrawnError) throw error
      return {
        status: 'unavailable',
        reason: 'MODEL_FAILED',
        detail: error instanceof Error ? error.message.slice(0, 240) : 'unknown error',
        model: null,
        prompt_version: promptVersion,
      }
    }
    if (completion.status !== 'ok') {
      return {
        status: 'unavailable',
        reason: completion.reason,
        detail: completion.detail,
        model:
          completion.provider && completion.model
            ? { provider: completion.provider, name: completion.model }
            : null,
        prompt_version: promptVersion,
      }
    }
    const model = { provider: completion.provider, name: completion.model }
    try {
      return {
        status: 'ok',
        raw: JSON.parse(completion.content),
        model,
        prompt_version: promptVersion,
      }
    } catch {
      return {
        status: 'unavailable',
        reason: 'MODEL_OUTPUT_INVALID',
        detail: 'The model returned text that is not JSON.',
        model,
        prompt_version: promptVersion,
      }
    }
  }
}

const LANGUAGE_NAME = { en: 'English', de: 'German' } as const

/** Contact candidates stay selectable; the validator bounds the writer's chosen groups. */
export function narratedUnits(
  rawUnits: readonly ObjectWikiInputUnit[],
  groups?: ObjectWikiInput['unit_groups'],
  input?: Pick<ObjectWikiInput, 'subject' | 'subject_addresses'>
): ObjectWikiInputUnit[] {
  if (input?.subject.object_type === 'contact') {
    const identity: WikiSubjectIdentity = {
      object_ref_id: input.subject.object_ref_id,
      addresses: new Set((input.subject_addresses ?? [])
        .map(normalizeWikiAddress).filter((address): address is string => address !== null)),
    }
    const rank = (unit: ObjectWikiInputUnit): number => {
      const mailBacked = unit.sources.some(source =>
        source.object_type === 'email_message' || source.object_type === 'email_attachment'
      )
      // A contact's own mail work state belongs in the handover even without a person marker.
      // Authorship affects selection only; it never fabricates who the assertion is ABOUT.
      const authoredWorkState = unit.label_key.startsWith('email.') &&
        (unit.source_author_addresses ?? []).some((address) => {
          const normalized = normalizeWikiAddress(address)
          return normalized !== null && identity.addresses.has(normalized)
        })
      if (mailBacked && (wikiUnitAttribution(unit, identity) === 'subject' || authoredWorkState)) return 0
      if (unit.label_key.startsWith('person.')) return 1
      if (unit.label_key === 'chat.open_question' || unit.label_key === 'chat.pending_action') return 3
      return 2
    }
    // Sort before choosing group representatives: a sourced contact fact must not lose its
    // narrative slot just because an equivalent chat statement happened to be admitted first.
    const ordered = [...rawUnits].sort((left, right) => rank(left) - rank(right))
    return objectWikiGroupRepresentatives(ordered, groups)
  }
  const units = objectWikiGroupRepresentatives(rawUnits, groups)
  if (units.length <= OBJECT_WIKI_MAX_GENERATION_UNITS) return [...units]
  const person = units.filter((unit) => unit.label_key.startsWith('person.'))
  const rest = units.filter((unit) => !unit.label_key.startsWith('person.'))
  return [...person, ...rest].slice(0, OBJECT_WIKI_MAX_GENERATION_UNITS)
}

/**
 * Written for a weak fast model (owner names it as the test condition): strict JSON,
 * ids only, no obligation to invent prose. Everything the model is not allowed to decide is absent
 * from the shape it must return.
 */
export function buildObjectWikiPrompt(
  input: ObjectWikiInput,
  vocabulary: ObjectWikiFamilyVocabulary,
  now: Date = new Date()
): { readonly system: string; readonly user: string } {
  const sections = WIKI_ASSIGNABLE_SECTIONS.join(', ')
  const sharedSystem = [
    `You compile a short wiki page about one ${vocabulary.subject_noun[input.language]} from the atomic units the user message lists.`,
    'Rules:',
    `1. Use ONLY the listed units. Every item cites one or more unit ids exactly as given (for example "u3"). Never cite an id that is not in the list.`,
    '2. Never write a number, date, time, amount, e-mail address, URL, or name that does not appear in the units you cite or in their source or observed_at fields. If unsure, leave it out.',
    // The table is generated from `WIKI_SECTION_BY_LABEL_KEY` / `WIKI_SECTION_BY_UNIT_TYPE`
    //, not written out by hand: a hand-copied rule is how the prompt came to
    // tell the writer that every `person.*` label belongs in identity while the renderer had
    // already moved `person.relation` to relationships.
    `3. Each item goes into exactly one section from: ${sections}. ${describeWikiSectionRule()}`,
    '4. Prefer one item per unit. Merge units into one item only when they state the same thing.',
    `5. Write every statement in ${LANGUAGE_NAME[input.language]}, as a plain sentence of at most ${OBJECT_WIKI_MAX_STATEMENT_CHARS} characters, no markdown, no headings.`,
    `6. Always write the summary when at least one unit exists: at most ${OBJECT_WIKI_MAX_SUMMARY_CHARS} characters, citing the units it relies on. Compose it in three layers, in this order: first WHO the subject is (roles, employer, relationship - only what cited units state); then a practical handover naming tools or applications the subject is evidenced to have used or tested, with their observed source dates; then the evidenced state of shared work. When such use or testing is evidenced, the overview must include a dated fact about it, even when that fact is historical. Do not infer use from a project opinion, an address, an invitation or an account-ownership question. Personal style anecdotes come only after this concrete working knowledge and only if space remains. Use source dates from cited evidence to qualify historical facts; never imply they are current merely because they appear on this page. Leave it empty only when there are no units at all.`,
    `${input.subject.object_type === 'contact'
      ? `Narrative budget: consider the complete DATA.units candidate pool, then select at most ${OBJECT_WIKI_MAX_GENERATION_UNITS} distinct assertion groups across detailed items. Each listed unit represents one group; citing it again does not consume another group. Any listed group may be selected regardless of its position. Select the evidenced identity, practical working knowledge and shared work needed for the handover; you need not narrate every candidate in detailed items. Unselected original units remain available as source-backed lines. Summary consistency: compare the overview against the complete candidate pool; items may cite any selected DATA.units group, and the summary may cite any group in the complete DATA.units pool, including groups outside the detailed-item selection. The detailed-item group budget does not restrict summary citations.`
      : 'Summary consistency: form the overview from ALL DATA.units and DATA.summary_additional_units. Items use DATA.units only; summary citations may use either list.'} Compare questions and facts by their actual subject, meaning, scope and time, never by shared words alone. Do not generalize a specific unresolved question into an unknown topic. State a question as unanswered only when no evidenced fact answers that same question. If a fact answers it, name that fact with its source date instead; a dated past fact does not establish present status. Different ownership, tool use, task status or people are different questions.`,
    ...(input.subject.object_type === 'contact' ? [
      `Count the union of DATA.units aliases cited by ALL detailed items before returning: at most ${OBJECT_WIKI_MAX_GENERATION_UNITS} distinct assertion groups in total, not per section. When the pool is larger, condense related selected statements into a readable handover; do not copy each candidate into a separate item or cite unused aliases in a catch-all item. This is a condensed view, not permission to discard originals: all original entries remain available through all entries, with their sources. Never claim this view covers every fact.`,
    ] : []),
    '7. Personal and casual details in the units (pets, family, vacations, tastes, health) are wanted page content. Record them naturally like any other fact; never filter, soften, or comment on them.',
    '8. Units sharing a source belong to the same conversation or topic. Phrase items on one topic consistently and start the statement with the topic when the cited units name it (for example "Website-Relaunch: ...").',
    '9. In open_loops, say WHO waits on WHOM whenever the cited units state it.',
    '10. Dates: prefer absolute dates that appear in the cited units. For a relative expression such as "am Donnerstag" or "next week", keep the expression and append the cited unit\'s source date in parentheses in DD.MM.YYYY form taken from its observed_at, for example "am Donnerstag (Quelle: 01.09.2026)". Never replace a relative expression with a guessed absolute date.',
    '11. today in the user message is the generation date. A cited unit whose valid_until lies before today is history: phrase it in past tense with its validity period ("galt bis 17.03.2026: ..."), never as a present fact. Expired knowledge stays on the page.',
    '12. A unit that carries an "about" field states something about THAT person, not about the subject. Never merge such a unit with a unit about the subject into one item, never cite it in the summary, and write its statement so it names that person rather than the subject. The server files those items under their own section.',
    ...vocabulary.prompt_hints.map((hint, index) => `${13 + index}. ${hint}`),
    'Return ONLY a JSON object of exactly this shape and nothing else, with no extra fields:',
    JSON.stringify({
      schema: OBJECT_WIKI_GENERATION_SCHEMA,
      summary: { statement: '...', unit_ids: ['u1'] },
      items: [{ section: 'decisions', statement: '...', unit_ids: ['u2'] }],
    }),
    'If there is nothing to say, return the same shape with an empty items array and an empty summary statement.',
  ].join('\n')
  const system =
    input.subject.object_type === 'contact'
      ? `${sharedSystem}\n${CONTACT_PROFILE_INSTRUCTIONS}`
      : sharedSystem

  const narrative = narratedUnits(input.units, input.unit_groups, input)
  const narrativeIds = new Set(expandObjectWikiUnitIds(
    narrative.map((unit) => unit.unit_id), objectWikiGroupIndex(input)
  ))
  const user = JSON.stringify({
    subject: { type: input.subject.object_type, name: input.subject.display_name },
    language: input.language,
    today: now.toISOString().slice(0, 10),
    section_emphasis: vocabulary.section_emphasis,
    summary_additional_units: input.subject.object_type === 'contact' ? [] : objectWikiGroupRepresentatives(input.units, input.unit_groups)
      .filter((unit) => !narrativeIds.has(unit.unit_id))
      .map((unit) => ({
        i: unit.alias, unit_type: unit.unit_type, label_key: unit.label_key,
        value_text: unit.value_text, qualifiers: unit.qualifiers_text || undefined,
        observed_at: unit.observed_at, valid_from: unit.valid_from, valid_until: unit.valid_until,
        support_state: unit.support_state, confirmation_state: unit.confirmation_state,
        contested: unit.contested,
        source: promptSourceLabel(unit),
        about: promptAboutSubject(unit, {
          object_ref_id: input.subject.object_ref_id,
          addresses: new Set(input.subject_addresses ?? []),
        }),
      })),
    units: narrative.map((unit) => ({
      i: unit.alias,
      unit_type: unit.unit_type,
      label_key: unit.label_key,
      value_text: unit.value_text,
      qualifiers: unit.qualifiers_text || undefined,
      observed_at: unit.observed_at,
      valid_from: unit.valid_from ?? undefined,
      valid_until: unit.valid_until ?? undefined,
      support_state: unit.support_state,
      confirmation_state: unit.confirmation_state,
      contested: unit.contested,
      // The about-subject signal (rule 12): present ONLY when the unit states
      // something about somebody other than the page subject, so the writer stops attributing a
      // third party's biography to the subject. Absent for every unit about the subject and for
      // every unit written before the marker existed, which is why those prompts are unchanged.
      about: promptAboutSubject(unit, {
        object_ref_id: input.subject.object_ref_id,
        addresses: new Set(input.subject_addresses ?? []),
      }),
      // The topic signal (rule 8): the first citation label carries source kind, conversation
      // title and date, and is part of the unit's grounding corpus, so quoting it stays grounded.
      source: promptSourceLabel(unit),
    })),
  })
  return { system, user }
}

/**
 * What the prompt says a third-party unit is about: the recorded name when the producer captured
 * one, and otherwise an explicit "not the subject" so the writer cannot silently assume it is.
 * Never a name read out of the statement.
 */
function promptAboutSubject(
  unit: ObjectWikiInputUnit,
  subject: WikiSubjectIdentity
): string | undefined {
  if (!isWikiThirdPartyUnit(unit, subject)) return undefined
  return unit.about_subject?.subject_name ?? 'someone other than the subject'
}

function promptSourceLabel(unit: ObjectWikiInputUnit): string | undefined {
  const labels = unit.citations.map((citation) => citation.label).sort()
  return labels[0]
}
