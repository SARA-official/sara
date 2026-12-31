import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { AIModelGateway } from '../../ai-runtime/gateway/AIModelGateway'
import { runtimeProfileResolver, withoutConfiguredModel } from '../../ai-runtime/profiles'
import { textBlock } from '../../ai-runtime/messages'
import { LAGEBILD_HINT_COMPOSITION_INSTRUCTION } from '../../ai-runtime/workloads/lagebildHintComposition'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { HintJudgmentService, type BriefingPromptOptions, type BriefingDecisionTrace } from './HintJudgmentService'
import { allItems } from './hints'
import { collapseTests } from './semantics'
import type { LagebildPayload, LagebildScope } from './types'
import type { HintContext } from './HintContextService'

type Fact = Record<string, any>
type HintValidationSubtype =
  | 'HINT_GROUP_SCHEMA' | 'HINT_GROUP_PARTITION' | 'HINT_GROUP_BOUNDARY'
  | 'HINT_TEMPLATE_FACTS' | 'HINT_TEMPLATE_COMPUTED_FACTS' | 'HINT_WORDING_UNSUPPORTED'
type HintCompositionFailureSubtype = HintValidationSubtype
  | 'COMPOSITION_GATEWAY_UNAVAILABLE' | 'COMPOSITION_RESPONSE_JSON_INVALID'
  | 'COMPOSITION_RESPONSE_SCHEMA_INVALID' | 'COMPOSITION_RENDER_UNAVAILABLE'
  | 'COMPOSITION_WORDING_UNAVAILABLE' | 'COMPOSITION_RESULT_STORE_UNAVAILABLE'

/** Static local validation codes only; never classify or persist provider exception text. */
class HintCompositionValidationError extends Error {
  constructor(readonly subtype: HintValidationSubtype) { super(subtype) }
}
export interface HintGroup {
  facts: string[]
  template: string
}
/** References, quantities, dates, names and reply status remain protected computed facts.
 * The LLM chooses related groups/transitions; it cannot drop or rewrite their source clauses. */
export function renderHintGroups(
  facts: Fact[],
  value: unknown
): { items: Fact[]; freeText: string } {
  const groups = (value as any)?.groups
  if (!Array.isArray(groups) || groups.length > facts.length) throw new HintCompositionValidationError('HINT_GROUP_SCHEMA')
  const used = new Set<string>(),
    sentences: string[] = [],
    items: Fact[] = []
  const byId = new Map(facts.map((fact, index) => [`fact_${index}`, fact]))
  for (const group of groups) {
    if (
      !Array.isArray(group.facts) ||
      !group.facts.length ||
      typeof group.template !== 'string' ||
      group.template.length > 1000
    )
      throw new HintCompositionValidationError('HINT_GROUP_SCHEMA')
    const members: Fact[] = group.facts.map((id: unknown) => {
      if (typeof id !== 'string' || !byId.has(id) || used.has(id))
        throw new HintCompositionValidationError('HINT_GROUP_PARTITION')
      used.add(id)
      return byId.get(id)!
    })
    if (
      members.some(
        (item) => item.type !== members[0].type || !!item.is_test !== !!members[0].is_test
      ) ||
      (members[0].type === 'mail' && members.length !== 1) ||
      (members.length > 1 &&
        !(members[0].source_refs ?? []).some((ref: string) =>
          members.every((member) => (member.source_refs ?? []).includes(ref))
        ))
    ) {
      for (const member of members) {
        items.push({
          ...member,
          fact_refs: [member.ref],
          decision_trace: [
            ...(Array.isArray(member.decision_trace) ? member.decision_trace : []),
            { stage: 'rule', method: 'split_boundary', outcome: 'kept',
              reason: 'A group crossed a protected fact boundary and was split into individual facts.' },
          ],
        })
      }
      continue
    }
    const tokens = [...group.template.matchAll(/\{\{(fact_\d+)\}\}/g)].map((match) => match[1])
    if (
      tokens.length !== group.facts.length ||
      new Set(tokens).size !== tokens.length ||
      tokens.some((id) => !group.facts.includes(id))
    )
      throw new HintCompositionValidationError('HINT_TEMPLATE_FACTS')
    const freeText = group.template.replace(/\{\{fact_\d+\}\}/g, '').trim()
    if (/\p{Number}/u.test(freeText) || freeText.includes('{{') || freeText.includes('}}'))
      throw new HintCompositionValidationError('HINT_TEMPLATE_COMPUTED_FACTS')
    sentences.push(freeText)
    const sentence = group.template.replace(/\{\{(fact_\d+)\}\}/g, (_: string, id: string) =>
      String(byId.get(id)!.sentence)
    )
    items.push({
      ...members[0],
      ref:
        members.length === 1
          ? members[0].ref
          : `lagebild_hint:group:${createHash('sha256')
              .update(
                members
                  .map((item) => String(item.ref))
                  .sort()
                  .join('|')
              )
              .digest('hex')
              .slice(0, 20)}`,
      decision_trace: members.flatMap(member => Array.isArray(member.decision_trace) ? member.decision_trace : []),
      fact_refs: members.map((item) => item.ref),
      sentence,
      source_refs: [...new Set(members.flatMap((item) => item.source_refs ?? []))],
    })
  }
  if (used.size !== facts.length) throw new HintCompositionValidationError('HINT_GROUP_PARTITION')
  return { items, freeText: sentences.filter(Boolean).join('\n') }
}
export class HintCompositionService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly gateway = new AIModelGateway(),
    private readonly judgments = new HintJudgmentService(db)
  ) {}
  async compose(
    scope: LagebildScope,
    candidates: LagebildPayload,
    contexts: HintContext[],
    calendarContext: Record<string, unknown>[] = [],
    options: BriefingPromptOptions = {}
  ): Promise<LagebildPayload> {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
      throw new Error('LAGEBILD_USER_CONTEXT_REQUIRED')
    const calendarCoverage = {
      included: calendarContext.length, available: calendarContext.length, omitted: 0, truncated: false,
      scope: 'All events in the stored authorized calendar context; not all dates in every calendar.',
      read_path: 'workspace_read domain=calendar with the required date range; follow page next, or detail the returned event reference.',
    }
    candidates = { ...candidates, calendar_context_coverage: calendarCoverage }
    const facts = allItems(candidates)
    if (!facts.length) return { ...candidates, composition: { state: 'empty' } }
    const sourceRefs = [
      ...new Set([
        ...candidates.source_refs,
        ...contexts.flatMap((item) => item.source_refs),
        ...calendarContext.flatMap((item) =>
          Array.isArray(item.source_refs)
            ? item.source_refs.filter((ref): ref is string => typeof ref === 'string')
            : []
        ),
      ]),
    ]
    const fallback = () => ({
      ...candidates,
      source_refs: sourceRefs,
      composition: { state: 'unavailable' },
      limitations: [
        ...candidates.limitations,
        'Zusammenstellung noch nicht verfügbar; die belegten Einzelfakten werden unverändert gezeigt.',
      ],
    })
    const profile = await runtimeProfileResolver.resolve({
      tenantId: scope.tenantId,
      userId: scope.userId,
      runtimeKey: 'lagebild.hint_semantics',
      sourceType: 'lagebild.hint_semantics',
    }).catch(withoutConfiguredModel)
    if (!profile.profile || profile.capability.protocol === 'typesafe_systemone') return fallback()
    const configured = options.prompts?.composition ?? profile.profile.runtime_flags?.instructions
    const instruction =
      typeof configured === 'string' && configured.trim()
        ? configured
        : LAGEBILD_HINT_COMPOSITION_INSTRUCTION
    const distinct = [
      ...new Map(
        contexts.map((item) => [
          JSON.stringify([
            item.contact?.ref,
            item.thread.ref,
            item.thread.revision,
            item.relationships.revision,
            item.response_needed,
          ]),
          item,
        ])
      ).values(),
    ]
    const context = distinct.map((item) => ({
      contact: item.contact,
      relationships: item.relationships,
      thread: item.thread,
      response_needed: item.response_needed,
    }))
    const contextCoverage = { included: context.length, available: distinct.length, omitted: 0, truncated: false,
      read_path: 'Use each thread/contact coverage.read_path and retained source reference for original authorized content; follow page next.' }
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          'today-hint-composition-v2',
          facts,
          context,
          calendarContext,
          profile.profile_id,
          profile.profile.provider,
          profile.profile.model,
          {
            temperature: profile.profile.temperature,
            top_p: profile.profile.top_p,
            max_tokens: profile.profile.max_tokens,
            presence_penalty: profile.profile.presence_penalty,
            frequency_penalty: profile.profile.frequency_penalty,
            reasoning_enabled: profile.profile.reasoning_enabled,
            reasoning_effort: profile.profile.reasoning_effort,
            thinking_enabled: profile.profile.thinking_enabled,
            thinking_config: profile.profile.thinking_config,
          },
          instruction,
          options.prompts ?? null,
        ])
      )
      .digest('hex')
    const claim = await sql<{
      id: string
    }>`INSERT INTO public.lagebild_hint_judgment(tenant_id,user_id,input_hash,status,workload)
      VALUES(${scope.tenantId}::uuid,${scope.userId}::uuid,${hash},'active','lagebild.hint_semantics')
      ON CONFLICT(tenant_id,user_id,input_hash) DO NOTHING RETURNING id`.execute(this.db)
    const render = (value: unknown) => {
      const { items } = renderHintGroups(facts, value)
      const recorded = (value as { decision_trace?: BriefingDecisionTrace[] })?.decision_trace
      if (Array.isArray(recorded)) for (const item of items)
        item.decision_trace = [...item.decision_trace, ...recorded]
      return {
        ...collapseTests(items, candidates.limitations),
        calendar_context_coverage: calendarCoverage,
        composition: { state: 'ready', fingerprint: hash },
        source_refs: sourceRefs,
      }
    }
    if (!claim.rows.length) {
      await sql`UPDATE public.lagebild_hint_judgment SET status='failed',error_code='COMPOSITION_INTERRUPTED',
        verdict=jsonb_build_object('failure_subtype','COMPOSITION_INTERRUPTED'),updated_at=now()
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND input_hash=${hash}
          AND status='active' AND created_at<now()-interval '10 minutes'`.execute(this.db)
      const saved = await sql<{
        verdict: unknown
      }>`SELECT verdict FROM public.lagebild_hint_judgment WHERE tenant_id=${scope.tenantId}::uuid
        AND user_id=${scope.userId}::uuid AND input_hash=${hash} AND workload='lagebild.hint_semantics' AND status='completed'`.execute(
        this.db
      )
      if (!saved.rows[0]?.verdict) return fallback()
      try {
        return render(saved.rows[0].verdict)
      } catch {
        return fallback()
      }
    }
    const id = claim.rows[0].id
    let failureSubtype: HintCompositionFailureSubtype = 'COMPOSITION_GATEWAY_UNAVAILABLE'
    try {
      const result = await this.gateway.generate({
        workload: 'lagebild.hint_semantics',
        resolved_profile: profile,
        fallback_model: null,
        runtime_context: {
          tenant_id: scope.tenantId,
          user_id: scope.userId,
          trace_id: randomUUID(),
          lane: 'lagebild.hint_semantics',
          metadata: { job_id: id, input_hash: hash },
        },
        messages: [
          { role: 'system', content: [textBlock(instruction)] },
          {
            role: 'user',
            content: [
              textBlock(
                JSON.stringify({
                  facts: facts.map((fact, index) => ({
                    id: `fact_${index}`,
                    type: fact.type,
                    sentence: fact.sentence,
                    source_refs: fact.source_refs,
                    is_test: !!fact.is_test,
                  })),
                  context,
                  context_coverage: contextCoverage,
                  calendar_context: calendarContext,
                  calendar_context_coverage: calendarCoverage,
                })
              ),
            ],
          },
        ],
        response_format: { type: 'json_object' },
      })
      failureSubtype = 'COMPOSITION_RESPONSE_JSON_INVALID'
      const generated = JSON.parse(result.final_text)
      failureSubtype = 'COMPOSITION_RESPONSE_SCHEMA_INVALID'
      const value = { groups: generated.groups } as { groups: unknown; decision_trace?: BriefingDecisionTrace[] }
      failureSubtype = 'COMPOSITION_RENDER_UNAVAILABLE'
      const rendered = renderHintGroups(facts, value)
      let wordingEvidence: BriefingDecisionTrace | undefined
      if (rendered.freeText) {
        failureSubtype = 'COMPOSITION_WORDING_UNAVAILABLE'
        const check = await this.judgments.judge(scope, {
          kind: 'wording',
          facts: facts.map((fact) => String(fact.sentence)),
          transitions: rendered.freeText,
        }, options)
        if (check?.kind !== 'wording' || typeof check.faithful !== 'boolean')
          throw new Error('HINT_WORDING_UNSUPPORTED') // No usable judgment: retain the unavailable-step code.
        if (check.faithful !== true)
          throw new HintCompositionValidationError('HINT_WORDING_UNSUPPORTED')
        wordingEvidence = check.evidence
      }
      value.decision_trace = [{ stage: 'llm', method: 'protected_fact_partition', outcome: 'kept',
        reason: 'Alle Quellfakten wurden genau einmal mit unveränderten geschützten Texten und zulässigen Quellenbezügen übernommen.', input_hash: hash },
        ...(wordingEvidence ? [wordingEvidence] : [])]
      failureSubtype = 'COMPOSITION_RESULT_STORE_UNAVAILABLE'
      await sql`UPDATE public.lagebild_hint_judgment SET status='completed',verdict=${JSON.stringify(value)}::jsonb,updated_at=now()
        WHERE id=${id}::uuid AND tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND status='active'`.execute(
        this.db
      )
      failureSubtype = 'COMPOSITION_RENDER_UNAVAILABLE'
      return render(value)
    } catch (error) {
      const diagnostic = { failure_subtype: error instanceof HintCompositionValidationError ? error.subtype : failureSubtype }
      await sql`UPDATE public.lagebild_hint_judgment SET status='failed',error_code='COMPOSITION_UNAVAILABLE_OR_UNSUPPORTED',
        verdict=${JSON.stringify(diagnostic)}::jsonb,updated_at=now()
        WHERE id=${id}::uuid AND tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND status='active'`.execute(
        this.db
      )
      return fallback()
    }
  }
}
