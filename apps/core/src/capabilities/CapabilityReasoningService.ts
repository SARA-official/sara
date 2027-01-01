import { storedThinkingParams } from '../ai-runtime/capabilities/thinkingControl'
import OpenAI from 'openai'
import {
  rethrowAIBudgetExceededError,
  unwrapAIBudgetExceededError,
} from '../ai-runtime/usage/budget'
import { env } from '../config/env'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { createProtectedProviderFetch } from '../services/TenantProviderTransport'
import type { CapabilityDataPlan, CapabilityDataPlanSignal, CapabilitySpec } from './types'
import { ownServerThinkingOff } from '../services/ModelCapabilityService'

const DATA_PLAN_VERSION: CapabilityDataPlan['version'] = '2026-05-13.v1'

const EMAIL_FIELDS = [
  'id',
  'thread_id',
  'source_provider',
  'source_account_id',
  'source_object_id',
  'provider_message_id',
  'provider_thread_id',
  'internet_message_id',
  'message_id_header',
  'from_email_norm',
  'from_name',
  'subject',
  'subject_raw',
  'subject_normalized',
  'snippet',
  'body_text',
  'body_clean_text',
  'raw_headers',
  'received_at',
  'direction',
]

const NEWSLETTER_DISCOVERY_TEMPLATE = 'email_newsletter_discovery_v1'

function recordFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : []
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
}

function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(Math.floor(number), max))
}

function textTerms(rawRequest: string): string[] {
  return unique(
    rawRequest
      .toLowerCase()
      .split(/[^a-z0-9äöüß]+/i)
      .filter((term) => term.length >= 3)
      .filter(
        (term) =>
          ![
            'all',
            'and',
            'are',
            'build',
            'emails',
            'find',
            'from',
            'mail',
            'read',
            'that',
            'the',
            'them',
            'tool',
            'which',
            'with',
          ].includes(term)
      )
  )
}

function defaultNewsletterTerms(rawRequest: string): string[] {
  return unique([
    'list-unsubscribe',
    'list-id',
    'unsubscribe',
    'abmelden',
    'abbestellen',
    'newsletter',
    'newsletters',
    'mailing list',
    'digest',
    'weekly',
    'monthly',
    'subscribe',
    'subscribed',
    'subscription',
    'manage preferences',
    'email preferences',
    ...textTerms(rawRequest).filter((term) =>
      ['newsletter', 'newsletters', 'unsubscribe', 'abmelden', 'abbestellen'].includes(term)
    ),
  ])
}

function specUsesEmail(spec: Pick<CapabilitySpec, 'required_data_sources' | 'execution_policy'>) {
  const sources = spec.required_data_sources.map((source) => source.toLowerCase())
  return (
    sources.includes('email') ||
    sources.includes('emails') ||
    sources.includes('email_message') ||
    spec.execution_policy.capability_template === NEWSLETTER_DISCOVERY_TEMPLATE
  )
}

function deterministicDataPlan(input: {
  rawRequest: string
  spec: Pick<CapabilitySpec, 'required_data_sources' | 'execution_policy'>
  model: string | null
  error: string | null
}): CapabilityDataPlan {
  const usesEmail = specUsesEmail(input.spec)
  const newsletter =
    input.spec.execution_policy.capability_template === NEWSLETTER_DISCOVERY_TEMPLATE
  const terms = newsletter
    ? defaultNewsletterTerms(input.rawRequest)
    : unique([...textTerms(input.rawRequest), ...input.spec.required_data_sources])
  const pageSize = numberInRange(
    input.spec.execution_policy.data_plan_page_size,
    Number(process.env.CAPABILITY_DATA_PLAN_PAGE_SIZE || 1000),
    100,
    2000
  )
  const maxRows = numberInRange(
    input.spec.execution_policy.data_plan_max_rows,
    Number(process.env.CAPABILITY_DATA_PLAN_MAX_ROWS || 10000),
    pageSize,
    50000
  )

  if (!usesEmail) {
    return {
      version: DATA_PLAN_VERSION,
      purpose: `Analyze provided representative items for: ${input.rawRequest}`,
      source: 'generic_items',
      source_tables: [],
      mode: 'provided_items',
      fields: ['id', 'title', 'body', 'tags'],
      signals: [
        {
          kind: 'text',
          fields: ['title', 'body', 'tags'],
          terms,
          weight: 1,
        },
      ],
      locale_terms: terms,
      dedupe: { key: 'id', fields: ['id'] },
      output: { array_key: 'candidates', unique_key: 'id' },
      coverage: {
        strategy: 'count_then_paginate',
        page_size: pageSize,
        max_rows: maxRows,
        promotion_requires_complete_scan: false,
      },
      safety: {
        read_only: true,
        tenant_scope_required: true,
        deleted_at_filter_required: false,
        no_mutation: true,
      },
      generated_by: { source: 'deterministic', model: input.model, error: input.error },
    }
  }

  const signals: CapabilityDataPlanSignal[] = [
    {
      kind: 'header',
      fields: ['raw_headers'],
      terms: newsletter ? ['list-unsubscribe', 'list-id'] : terms,
      weight: 1,
    },
    {
      kind: 'text',
      fields: [
        'subject',
        'subject_raw',
        'subject_normalized',
        'snippet',
        'body_text',
        'body_clean_text',
      ],
      terms,
      weight: 0.8,
    },
    {
      kind: 'sender_pattern',
      fields: ['from_email_norm', 'from_name'],
      terms: newsletter ? ['newsletter', 'digest', 'updates', 'no-reply', 'noreply'] : terms,
      weight: 0.5,
    },
  ]

  return {
    version: DATA_PLAN_VERSION,
    purpose: `Tenant-scoped read-only email discovery for: ${input.rawRequest}`,
    source: 'email_message',
    source_tables: ['email_message'],
    mode: 'predicate_scan',
    fields: EMAIL_FIELDS,
    signals,
    locale_terms: terms,
    dedupe: newsletter
      ? { key: 'sender_key', fields: ['from_email_norm', 'list-id'] }
      : { key: 'message_id', fields: ['id'] },
    output: newsletter
      ? { array_key: 'newsletter_candidates', unique_key: 'sender_key' }
      : { array_key: 'candidates', unique_key: 'id' },
    coverage: {
      strategy: 'count_then_paginate',
      page_size: pageSize,
      max_rows: maxRows,
      promotion_requires_complete_scan: true,
    },
    safety: {
      read_only: true,
      tenant_scope_required: true,
      deleted_at_filter_required: true,
      no_mutation: true,
    },
    generated_by: { source: 'deterministic', model: input.model, error: input.error },
  }
}

function sanitizedSignals(value: unknown, fallback: CapabilityDataPlanSignal[]) {
  const allowedFields = new Set(EMAIL_FIELDS)
  const signals = Array.isArray(value) ? value : []
  const parsed = signals.flatMap((item): CapabilityDataPlanSignal[] => {
    const record = recordFrom(item)
    const kind =
      record.kind === 'header' || record.kind === 'sender_pattern' || record.kind === 'text'
        ? record.kind
        : 'text'
    const fields = stringArray(record.fields).filter((field) => allowedFields.has(field))
    const terms = unique(stringArray(record.terms).slice(0, 40))
    if (fields.length === 0 || terms.length === 0) return []
    return [
      {
        kind,
        fields,
        terms,
        weight: numberInRange(record.weight, 1, 0, 10),
      },
    ]
  })
  return parsed.length > 0 ? parsed : fallback
}

function sanitizeModelPlan(input: {
  value: unknown
  fallback: CapabilityDataPlan
  model: string
}): CapabilityDataPlan {
  const record = recordFrom(input.value)
  const coverage = recordFrom(record.coverage)
  const output = recordFrom(record.output)
  const dedupe = recordFrom(record.dedupe)
  const fallback = input.fallback
  const signals = sanitizedSignals(record.signals, fallback.signals)
  const signalTerms = unique(signals.flatMap((signal) => signal.terms))

  return {
    ...fallback,
    purpose:
      typeof record.purpose === 'string' && record.purpose.trim()
        ? record.purpose.trim().slice(0, 600)
        : fallback.purpose,
    signals,
    locale_terms: signalTerms.length > 0 ? signalTerms : fallback.locale_terms,
    dedupe: {
      key:
        typeof dedupe.key === 'string' && dedupe.key.trim()
          ? dedupe.key.trim()
          : fallback.dedupe.key,
      fields:
        stringArray(dedupe.fields).length > 0 ? stringArray(dedupe.fields) : fallback.dedupe.fields,
    },
    output: {
      array_key:
        typeof output.array_key === 'string' && output.array_key.trim()
          ? output.array_key.trim()
          : fallback.output.array_key,
      unique_key:
        typeof output.unique_key === 'string' && output.unique_key.trim()
          ? output.unique_key.trim()
          : fallback.output.unique_key,
    },
    coverage: {
      strategy: 'count_then_paginate',
      page_size: numberInRange(coverage.page_size, fallback.coverage.page_size, 100, 2000),
      max_rows: numberInRange(
        coverage.max_rows,
        fallback.coverage.max_rows,
        fallback.coverage.page_size,
        50000
      ),
      promotion_requires_complete_scan: true,
    },
    generated_by: { source: 'model', model: input.model, error: null },
  }
}

export class CapabilityReasoningService {
  async buildDataPlan(input: {
    tenantId: string
    userId?: string | null
    rawRequest: string
    spec: CapabilitySpec
  }): Promise<CapabilityDataPlan> {
    const fallback = deterministicDataPlan({
      rawRequest: input.rawRequest,
      spec: input.spec,
      model: null,
      error: null,
    })

    if (!input.userId) return fallback

    try {
      const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
        workload: 'capability.reasoning',
        userId: input.userId,
        tenantId: input.tenantId,
        maxTokens: 2400,
      })
      if (runtime.provider !== 'openai') {
        return {
          ...fallback,
          generated_by: {
            source: 'deterministic',
            model: runtime.model,
            error: `unsupported_provider:${runtime.provider_name}`,
          },
        }
      }

      const client = new OpenAI({
        apiKey: runtime.apiKey,
        baseURL: runtime.baseURL ?? undefined,
        maxRetries: 0,
        fetch: createProtectedProviderFetch({
          tenantId: input.tenantId,
          timeoutMs: 60_000,
          accounting: {
            actorUserId: input.userId,
            servicePrincipal: 'capability-reasoning',
            workload: 'capability.reasoning',
            runtimeKey: 'capability.reasoning',
            lane: 'capability-reasoning',
            provider: runtime.provider_name,
            model: runtime.model,
            credentialId: runtime.credentialId,
          },
        }),
      })
      const completion = await unwrapAIBudgetExceededError(
        client.chat.completions.create({
          model: runtime.model,
          temperature: 0.1,
          max_tokens: runtime.maxTokens ?? 2400,
          response_format: { type: 'json_object' },
          ...(runtime.thinking
            ? storedThinkingParams({ provider: runtime.provider_name, model: runtime.model, thinking: runtime.thinking })
            : {}),
          ...(runtime.thinking && !runtime.thinking.thinking_enabled && !runtime.thinking.reasoning_enabled
            ? await ownServerThinkingOff(input.tenantId, runtime.credentialId, runtime.model) : {}),
          messages: [
            {
              role: 'system',
              content:
                'You design safe tenant-scoped read-only data plans for SARA capability builds. Return only JSON. Never propose mutations, external calls, secrets, or unbounded scans.',
            },
            {
              role: 'user',
              content: JSON.stringify({
                task: 'Create a CapabilityDataPlan for the requested reusable capability.',
                raw_request: input.rawRequest,
                required_data_sources: input.spec.required_data_sources,
                capability_template: input.spec.execution_policy.capability_template ?? null,
                allowed_sources: ['email_message', 'generic_items'],
                allowed_email_fields: EMAIL_FIELDS,
                required_shape: {
                  purpose: 'string',
                  signals:
                    'array of {kind:text|header|sender_pattern, fields:string[], terms:string[], weight:number}',
                  dedupe: '{key:string, fields:string[]}',
                  output: '{array_key:string, unique_key:string}',
                  coverage: '{page_size:number, max_rows:number}',
                },
              }),
            },
          ],
        })
      )
      const content = completion.choices[0]?.message?.content || '{}'
      return sanitizeModelPlan({
        value: JSON.parse(content),
        fallback,
        model: runtime.model,
      })
    } catch (error) {
      rethrowAIBudgetExceededError(error)
      return deterministicDataPlan({
        rawRequest: input.rawRequest,
        spec: input.spec,
        model: null,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

export const capabilityReasoningService = new CapabilityReasoningService()
